// City of South Lake Tahoe lodging tax (Transient Occupancy Tax, "TOT"), filed every quarter.
// Airbnb collects this tax only for unincorporated El Dorado County, not inside the city, so the
// owner files and pays it. The app works out each quarter's return from the income and stays it
// already has, fills in the city's PDF form, keeps a log of what was paid, and sends reminders.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { prettyDate, todayIn, addDays, isDate } from './dates.js';
import { pdfPages, pdfText, isPdf } from './pdf.js';
import { stampPdf, textWidth } from './pdfstamp.js';
import { layout, header, h, usd, guestLabel, receiptStrip, receiptInputs, UPLOAD_JS } from './views.js';
import { parseCents } from './finance.js';

// From the city's form: Line 5 is 10% of taxable rent, Line 6 (Measure P) is 2%. Late: 10% after the
// due date, another 10% after the 15th of the second month, and 1.5% interest per month or part of one.
export const TOT = {
  rate: 0.10, measureP: 0.02, penalty: 0.10, interest: 0.015,
  portal: 'https://southlaketahoe.hdlgov.com', phone: '(530) 542-6012', email: 'revenue@cityofslt.gov',
  payee: 'City of South Lake Tahoe',
};
const MONTH = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
const SHORT = MONTH.map(m => m.slice(0, 3));
// Quarters before this one were filed before the app tracked lodging tax: shown as "not logged" rather than past due.
const TRACKED_FROM = '2026-Q4';
const METHODS = ['Online (bank account)', 'Online (card)', 'Check', 'In person'];

// ---------- Quarters and due dates ----------

const pad = (n) => String(n).padStart(2, '0');
const lastDay = (y, m) => new Date(Date.UTC(y, m, 0)).getUTCDate(); // m is 1-12
const dow = (date) => new Date(date + 'T12:00:00Z').getUTCDay();
const nthWeekday = (y, m, wd, n) => { const first = dow(`${y}-${pad(m)}-01`); return `${y}-${pad(m)}-${pad(1 + ((wd - first + 7) % 7) + (n - 1) * 7)}`; };
const lastWeekday = (y, m, wd) => { const d = `${y}-${pad(m)}-${pad(lastDay(y, m))}`; return addDays(d, -((dow(d) - wd + 7) % 7)); };

// City holidays that close the Revenue office (observed on Friday/Monday when they fall on a weekend).
export function isHoliday(date) {
  const y = Number(date.slice(0, 4));
  const fixed = [[1, 1], [3, 31], [7, 4], [11, 11], [12, 24], [12, 25], [12, 31]].map(([m, d]) => {
    const x = `${y}-${pad(m)}-${pad(d)}`; const w = dow(x);
    return w === 6 ? addDays(x, -1) : w === 0 ? addDays(x, 1) : x;
  });
  const floating = [nthWeekday(y, 1, 1, 3), nthWeekday(y, 2, 1, 3), lastWeekday(y, 5, 1), nthWeekday(y, 9, 1, 1),
    nthWeekday(y, 11, 4, 4), addDays(nthWeekday(y, 11, 4, 4), 1)];
  return fixed.includes(date) || floating.includes(date);
}
// The 15th of the month, or the next business day when that's a weekend or holiday.
export function businessDay15(y, m) {
  if (m > 12) { y++; m -= 12; }
  let d = `${y}-${pad(m)}-15`;
  while (dow(d) === 0 || dow(d) === 6 || isHoliday(d)) d = addDays(d, 1);
  return d;
}

export const quarterOf = (date) => `${date.slice(0, 4)}-Q${Math.floor((Number(date.slice(5, 7)) - 1) / 3) + 1}`;
export function quarterInfo(key) {
  const m = /^(\d{4})-Q([1-4])$/.exec(key || '');
  if (!m) return null;
  const y = Number(m[1]), q = Number(m[2]), m1 = (q - 1) * 3 + 1;
  const months = [0, 1, 2].map(i => `${y}-${pad(m1 + i)}`);
  return {
    key, year: y, q, months,
    monthNames: months.map(k => MONTH[Number(k.slice(5)) - 1]),
    start: `${months[0]}-01`, end: `${months[2]}-${pad(lastDay(y, m1 + 2))}`,
    label: `${SHORT[m1 - 1]}–${SHORT[m1 + 1]} ${y}`, name: `Q${q} ${y}`,
    due: businessDay15(y, m1 + 3), secondPenalty: businessDay15(y, m1 + 4),
  };
}
export const prevQuarter = (key) => { const i = quarterInfo(key); return i.q === 1 ? `${i.year - 1}-Q4` : `${i.year}-Q${i.q - 1}`; };
export const nextQuarter = (key) => { const i = quarterInfo(key); return i.q === 4 ? `${i.year + 1}-Q1` : `${i.year}-Q${i.q + 1}`; };

// Penalties and interest if paid on `paidOn` (the city counts the day it receives payment).
export function lateCharges(subtotal, info, paidOn) {
  if (!paidOn || paidOn <= info.due) return { first: 0, second: 0, interest: 0, months: 0, total: 0 };
  const first = Math.round(subtotal * TOT.penalty);
  const second = paidOn > info.secondPenalty ? Math.round(subtotal * TOT.penalty) : 0;
  // Months or part of a month from the due date: 1 the day after it, 2 a month after that, ...
  let months = 0, d = info.due;
  while (d < paidOn) {
    months++;
    const y = Number(info.due.slice(0, 4)), m = Number(info.due.slice(5, 7)) + months, yy = y + Math.floor((m - 1) / 12), mm = ((m - 1) % 12) + 1;
    d = `${yy}-${pad(mm)}-${pad(Math.min(Number(info.due.slice(8)), lastDay(yy, mm)))}`;
  }
  const interest = Math.round(subtotal * TOT.interest * months);
  return { first, second, interest, months, total: first + second + interest };
}

// ---------- The city's form ----------

// What the city's PDF says: the period it's for, the account number and the online-filing PIN.
export function readCityForm(buf) {
  let lines;
  try { lines = pdfText(buf); } catch { return null; }
  const flat = lines.map(l => l.replace(/ \| /g, '')).join('\n');
  if (!/Transient Occupancy Tax/i.test(flat)) return null;
  const per = /Period Ending:\s*(\d{1,2})\/(\d{1,2})\/(\d{4})/i.exec(flat);
  if (!per) return null;
  const end = `${per[3]}-${pad(per[1])}-${pad(per[2])}`;
  const key = quarterOf(end);
  if (quarterInfo(key).end !== end) return null;
  // "VHR Permit #: 900001 | 900001 | 111222" above "Account Number | PIN"
  const row = lines.find(l => /Permit/i.test(l) && (l.match(/\b\d{4,}\b/g) || []).length >= 3);
  const nums = row ? row.match(/\b\d{4,}\b/g) : [];
  const account = nums[0] || /Account (?:No\.?|Number)[:\s|]*(\d{4,})/i.exec(flat)?.[1] || /Permit #:\s*(\d{4,})/i.exec(flat)?.[1] || null;
  const pin = nums.length >= 3 ? nums[nums.length - 1] : null;
  const property = lines.find(l => /VACATION RENTAL/i.test(l))?.replace(/ \| /g, ' ').replace(/\s+For your records:.*/i, '').trim() || null;
  return { key, end, account, pin, property };
}

const money2 = (c) => (c / 100).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const plain = (c) => (c / 100).toFixed(2);

// Where each answer goes on the form, found from the form's own labels so a slightly moved
// layout next quarter still lines up. Returns the marks to stamp and the labels it couldn't find.
export function formMarks(buf, R, settings = {}) {
  const items = pdfPages(buf)[0] || [];
  const t = (it) => it.text.trim();
  const sameRow = (a, b) => Math.abs(a.dy - b.dy) < 3;
  const marks = [], missing = [];
  const none = !R.line1;
  const right = (label, cents, bold) => {
    const li = items.findIndex(it => t(it) === label && it.dx > 300);
    const dollar = li >= 0 && items.slice(li, li + 4).find(it => t(it) === '$' && sameRow(it, items[li]));
    if (!dollar) { missing.push(label); return; }
    const text = none && (label === '1' || label === '10') ? 'NONE' : money2(cents);
    marks.push({ x: dollar.dx + 81, y: dollar.dy, text, align: 'right', bold, size: 9 });
  };
  right('1', R.line1, true); right('2a', R.ded30); right('2b', R.dedFed); right('2c', R.dedOther); right('3', R.line3);
  right('4', R.line4); right('5', R.line5, true); right('6', R.line6, true); right('7', R.line7, true);
  right('8a', R.late.first); right('8b', R.late.second); right('8c', R.late.interest); right('9', R.late.total); right('10', R.line10, true);
  // Nights per month, centered over "Month 1/2/3"
  const monthLabels = items.filter(it => t(it) === 'Month' && it.dy < 300).sort((a, b) => a.dx - b.dx);
  ['11a', '11b', '11c'].forEach((lab, i) => {
    const ml = monthLabels[i];
    if (!ml) { missing.push(lab); return; }
    marks.push({ x: ml.dx + 13, y: ml.dy + 12, text: String(R.nights[i]), align: 'center', bold: true, size: 9 });
  });
  const below = (re, text) => {
    const it = items.find(x => re.test(t(x)));
    if (!it) { missing.push(String(re)); return; }
    if (text) marks.push({ x: it.dx + 3, y: it.dy - 12.5, text, size: 8.5 });
  };
  below(/^List websites/i, settings.websites);
  below(/^List Property Manager/i, settings.manager);
  // Title: circle "Owner"
  const title = items.find(x => /^Title:.*Owner/.test(t(x)));
  if (title) {
    const pre = title.text.slice(0, title.text.indexOf('Owner'));
    const x0 = title.dx + textWidth(pre, title.size), w = textWidth('Owner', title.size);
    marks.push({ ellipse: { cx: x0 + w / 2, cy: title.dy + title.size * 0.35, rx: w / 2 + 2, ry: title.size * 0.8 } });
  }
  // "For your records" stub at the top, once it's paid
  if (R.paid) {
    const stub = (re, text) => {
      const it = items.find(x => re.test(t(x)) && x.dy > 500);
      const dollar = it && items.find(x => t(x) === '$' && sameRow(x, it) && x.dx > it.dx);
      if (dollar) marks.push({ x: dollar.dx + 9, y: dollar.dy, text, size: 9 });
    };
    stub(/^Transient Occupancy Tax Paid/, money2(R.line7));
    stub(/^Penalties & Interest Paid/, money2(R.paidLate));
    stub(/^TOTAL PAID/, money2(R.paid.cents));
    const dp = items.find(x => /^te Paid|^Date Paid/.test(t(x)) && x.dy > 500);
    if (dp) marks.push({ x: dp.dx + 30, y: dp.dy, text: R.paid.date.slice(5, 7) + '/' + R.paid.date.slice(8) + '/' + R.paid.date.slice(0, 4), size: 9 });
    const ck = items.find(x => /^k #|^Check #/.test(t(x)) && x.dy > 500);
    if (ck && R.paid.ref) marks.push({ x: ck.dx + 14, y: ck.dy, text: R.paid.ref.slice(0, 24), size: 8 });
  }
  return { marks, missing };
}

export function fillCityForm(buf, R, settings) {
  const { marks, missing } = formMarks(buf, R, settings);
  if (missing.filter(m => /^\d/.test(m)).length > 4) throw new Error("The form's layout changed too much to fill it in safely.");
  return { pdf: stampPdf(buf, marks, 0), missing };
}

// ---------- The money ----------

export function createLodgingTax({ db, config, clock = () => Date.now() }) {
  const dir = path.join(config.dataDir, 'tot');
  const now = () => new Date(clock()).toISOString();
  const today = () => todayIn(config.timezone, new Date(clock()));
  const meta = (k) => db.prepare('SELECT value FROM meta WHERE key = ?').get(k)?.value ?? null;
  const setMeta = (k, v) => v == null ? db.prepare('DELETE FROM meta WHERE key = ?').run(k) : db.prepare('INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)').run(k, String(v));

  const settings = () => ({
    account: meta('tot:account'), pin: meta('tot:pin'),
    websites: meta('tot:websites') ?? 'airbnb.com',
    manager: meta('tot:manager') ?? 'None. Owner manages it; guests book and pay through Airbnb (airbnb.com).',
  });
  function saveSettings(form) {
    const clip = (k, n) => String(form.get(k) ?? '').trim().slice(0, n);
    if (form.get('account') != null) setMeta('tot:account', clip('account', 20) || null);
    if (form.get('pin') != null) setMeta('tot:pin', clip('pin', 20) || null);
    if (form.get('websites') != null) setMeta('tot:websites', clip('websites', 120));
    if (form.get('manager') != null) setMeta('tot:manager', clip('manager', 160));
  }

  const row = (key) => db.prepare('SELECT * FROM tot_returns WHERE period = ?').get(key) || null;
  function ensure(key) {
    if (!row(key)) db.prepare('INSERT INTO tot_returns (period, created_at, updated_at) VALUES (?, ?, ?)').run(key, now(), now());
    return row(key);
  }

  // Everything for one quarter's return. Amounts in cents.
  function compute(key, asOf = today()) {
    const info = quarterInfo(key);
    const r = row(key) || {};
    const income = db.prepare("SELECT * FROM money WHERE kind='income' AND category='rent' AND date BETWEEN ? AND ? ORDER BY date, id").all(info.start, info.end);
    const autoGross = income.reduce((t, m) => t + m.amount_cents + (m.fee_cents || 0), 0);
    const bookings = db.prepare("SELECT * FROM bookings WHERE status='active' AND (source IS NULL OR source != 'personal') ORDER BY check_in").all();
    // Nights rented in each month of the quarter (a stay over a month end counts in both).
    const nightsIn = (b, from, to) => {
      const a = b.check_in > from ? b.check_in : from, z = b.check_out < to ? b.check_out : to;
      return Math.max(0, Math.round((new Date(z + 'T12:00:00Z') - new Date(a + 'T12:00:00Z')) / 864e5));
    };
    const autoNights = info.months.map(mk => {
      const from = `${mk}-01`, to = addDays(`${mk}-${pad(lastDay(Number(mk.slice(0, 4)), Number(mk.slice(5))))}`, 1);
      return bookings.reduce((t, b) => t + nightsIn(b, from, to), 0);
    });
    const stays = bookings.filter(b => b.check_in <= info.end && b.check_out > info.start).map(b => {
      const rows = income.filter(m => m.booking_uid === b.uid);
      return { b, rows, gross: rows.reduce((t, m) => t + m.amount_cents + (m.fee_cents || 0), 0), nights: nightsIn(b, info.start, addDays(info.end, 1)), long: nightsIn(b, b.check_in, b.check_out) > 30 };
    });
    const reports = db.prepare("SELECT DISTINCT ext_ref FROM money WHERE source='airbnb_pdf'").all().map(m => m.ext_ref.split(':')).map(([, s, e]) => ({ s, e }));
    const inReport = (d) => reports.some(p => d >= p.s && d <= p.e);
    const missing = stays.filter(s => s.b.check_in >= info.start && s.b.check_in <= asOf && !s.rows.length && !inReport(s.b.check_in)
      && !db.prepare("SELECT 1 FROM money WHERE kind='income' AND booking_uid=?").get(s.b.uid));
    const monthsReported = info.months.map(mk => reports.some(p => p.s <= `${mk}-01` && p.e >= `${mk}-28`));
    const n = (v, d) => v == null ? d : v;
    const line1 = n(r.gross_cents, autoGross);
    const ded30 = r.ded30_cents || 0, dedFed = r.dedfed_cents || 0, dedOther = r.dedother_cents || 0;
    const line3 = ded30 + dedFed + dedOther, line4 = Math.max(0, line1 - line3);
    const line5 = Math.round(line4 * TOT.rate), line6 = Math.round(line4 * TOT.measureP), line7 = line5 + line6;
    const paid = r.paid_on ? { date: r.paid_on, cents: r.paid_cents, method: r.method, ref: r.confirmation, by: r.paid_by, moneyId: r.money_id } : null;
    const late = lateCharges(line7, info, paid ? paid.date : (asOf > info.due && key >= TRACKED_FROM ? asOf : null));
    const nights = [n(r.nights1, autoNights[0]), n(r.nights2, autoNights[1]), n(r.nights3, autoNights[2])];
    const ended = asOf > info.end;
    const status = paid ? 'paid' : !ended ? 'open' : key < TRACKED_FROM ? 'unlogged' : asOf > info.due ? 'late' : 'due';
    return {
      key, info, row: r, income, autoGross, autoNights, nights, stays, missing, monthsReported,
      line1, ded30, dedFed, dedOther, line3, line4, line5, line6, line7, late, line10: line7 + late.total,
      overridden: { gross: r.gross_cents != null, nights: [r.nights1, r.nights2, r.nights3].map(v => v != null) },
      paid, paidLate: paid ? Math.max(0, (paid.cents || 0) - line7) : 0, status, ended,
      daysToDue: Math.round((new Date(info.due + 'T12:00:00Z') - new Date(asOf + 'T12:00:00Z')) / 864e5),
      template: r.template_file ? path.join(dir, r.template_file) : null,
    };
  }

  // Quarters to show: from the first stay or income on record (or the first one logged), to this quarter.
  function quarters(asOf = today()) {
    const firsts = [
      db.prepare("SELECT MIN(check_in) d FROM bookings WHERE status='active' AND (source IS NULL OR source != 'personal')").get().d,
      db.prepare("SELECT MIN(date) d FROM money WHERE kind='income'").get().d,
      db.prepare('SELECT MIN(period) p FROM tot_returns').get().p ? quarterInfo(db.prepare('SELECT MIN(period) p FROM tot_returns').get().p).start : null,
    ].filter(d => d && d <= asOf);
    const cur = quarterOf(asOf);
    let k = firsts.length ? quarterOf(firsts.sort()[0]) : cur;
    const out = [];
    while (k <= cur && out.length < 60) { out.push(k); k = nextQuarter(k); }
    return out.reverse();
  }
  // The return to act on now: the latest finished quarter that isn't paid, else the oldest unpaid one.
  function current(asOf = today()) {
    const unpaid = quarters(asOf).map(k => compute(k, asOf)).filter(R => R.ended && !R.paid && R.status !== 'unlogged');
    return unpaid.find(R => R.key === prevQuarter(quarterOf(asOf))) || unpaid[unpaid.length - 1] || null;
  }

  function saveTemplate(buf, by) {
    if (!isPdf(buf)) return { error: "That isn't a PDF. Upload the return form the city emailed you." };
    const f = readCityForm(buf);
    if (!f) return { error: "This doesn't look like the City of South Lake Tahoe TOT return. Upload the PDF attached to the city's quarterly email." };
    fs.mkdirSync(dir, { recursive: true });
    const file = `${f.key}-${crypto.randomBytes(6).toString('hex')}.pdf`;
    fs.writeFileSync(path.join(dir, file), buf);
    const old = ensure(f.key).template_file;
    db.prepare('UPDATE tot_returns SET template_file=?, template_by=?, updated_at=? WHERE period=?').run(file, by, now(), f.key);
    if (old) try { fs.unlinkSync(path.join(dir, old)); } catch {}
    if (f.account) setMeta('tot:account', f.account);
    if (f.pin) setMeta('tot:pin', f.pin);
    return { form: f };
  }

  function saveNumbers(key, form) {
    ensure(key);
    const cents = (k) => { const v = String(form.get(k) ?? '').trim(); return v === '' ? null : parseCents(v); };
    const int = (k) => { const v = String(form.get(k) ?? '').trim(); return /^\d{1,3}$/.test(v) ? Number(v) : null; };
    for (const k of ['gross', 'ded30', 'dedfed', 'dedother']) {
      const v = String(form.get(k) ?? '').trim();
      if (v !== '' && (parseCents(v) == null || parseCents(v) < 0)) return { error: 'Enter amounts like 1234.56.' };
    }
    db.prepare('UPDATE tot_returns SET gross_cents=?, ded30_cents=?, dedfed_cents=?, dedother_cents=?, nights1=?, nights2=?, nights3=?, note=?, updated_at=? WHERE period=?')
      .run(cents('gross'), cents('ded30'), cents('dedfed'), cents('dedother'), int('nights1'), int('nights2'), int('nights3'),
        String(form.get('note') ?? '').trim().slice(0, 500) || null, now(), key);
    return {};
  }

  // Logged as paid: also an expense on Payments (Property & occupancy taxes), so the CPA sees it.
  function markPaid(key, { date, cents, method, ref, by, paidBy }) {
    const R = compute(key);
    ensure(key);
    const note = `Lodging tax (TOT + Measure P), ${R.info.label}${ref ? ` · confirmation ${ref}` : ''}`;
    let moneyId = R.row.money_id && db.prepare('SELECT id FROM money WHERE id = ?').get(R.row.money_id)?.id;
    if (moneyId) {
      db.prepare('UPDATE money SET date=?, amount_cents=?, note=?, method=?, paid_by=?, updated_at=? WHERE id=?')
        .run(date, cents, note, /check/i.test(method || '') ? 'Check' : /card/i.test(method || '') ? 'Card' : 'Bank transfer', paidBy, now(), moneyId);
    } else {
      const r = db.prepare(`INSERT INTO money (kind, date, amount_cents, category, party, note, method, paid_by, source, ext_ref, created_by, created_at, updated_at)
        VALUES ('expense', ?, ?, 'taxes', ?, ?, ?, ?, 'tot', ?, ?, ?, ?)`).run(date, cents, TOT.payee, note,
        /check/i.test(method || '') ? 'Check' : /card/i.test(method || '') ? 'Card' : 'Bank transfer', paidBy, `tot:${key}`, by, now(), now());
      moneyId = Number(r.lastInsertRowid);
    }
    db.prepare('UPDATE tot_returns SET paid_on=?, paid_cents=?, method=?, confirmation=?, paid_by=?, money_id=?, updated_at=? WHERE period=?')
      .run(date, cents, method, ref || null, paidBy, moneyId, now(), key);
    return moneyId;
  }
  function markUnpaid(key) {
    const r = row(key);
    if (!r) return;
    if (r.money_id) {
      for (const rc of db.prepare('SELECT * FROM receipts WHERE money_id = ?').all(r.money_id)) {
        db.prepare('DELETE FROM receipts WHERE id = ?').run(rc.id);
        try { fs.unlinkSync(path.join(config.dataDir, 'receipts', rc.file)); } catch {}
      }
      db.prepare('DELETE FROM money WHERE id = ?').run(r.money_id);
    }
    db.prepare('UPDATE tot_returns SET paid_on=NULL, paid_cents=NULL, method=NULL, confirmation=NULL, paid_by=NULL, money_id=NULL, updated_at=? WHERE period=?').run(now(), key);
  }

  function filledPdf(key) {
    const R = compute(key);
    if (!R.template || !fs.existsSync(R.template)) return { error: 'no-template', R };
    return { ...fillCityForm(fs.readFileSync(R.template), R, settings()), R };
  }

  // Reminders, from 9 AM local, for the quarter that just ended: when it's ready, a week before
  // it's due, and on the due date. Each goes once, and stops as soon as it's logged as paid.
  function dueAlerts(now = new Date(clock())) {
    const hour = Number(new Intl.DateTimeFormat('en-US', { timeZone: config.timezone, hour: 'numeric', hourCycle: 'h23' }).format(now));
    if (hour < 9) return [];
    const asOf = todayIn(config.timezone, now);
    const R = compute(prevQuarter(quarterOf(asOf)), asOf);
    if (R.paid || !R.ended) return [];
    const stage = asOf >= R.info.due ? 'due' : R.daysToDue <= 7 ? 'week' : 'ready';
    const k = `alert:tot:${R.key}:${stage}`;
    if (meta(k)) return [];
    setMeta(k, now.toISOString());
    const amt = R.line1 ? usd(R.line10) : 'no rent, but the return is still required';
    const when = `${prettyDate(R.info.due)}`;
    const body = stage === 'ready' ? `Your ${R.info.label} lodging tax return is ready: ${amt}, due ${when}.`
      : stage === 'week' ? `Lodging tax for ${R.info.label} is due ${when} (${R.daysToDue} day${R.daysToDue === 1 ? '' : 's'}): ${amt}.`
      : asOf === R.info.due ? `Lodging tax for ${R.info.label} is due today: ${amt}. File online by end of day to avoid the 10% penalty.`
      : `Lodging tax for ${R.info.label} is past due (was ${when}). Now ${amt} with penalties.`;
    return [{ key: R.key, stage, title: stage === 'ready' ? 'Lodging tax return ready' : 'Lodging tax due', body, url: `/taxes/${R.key}` }];
  }

  return { dir, today, settings, saveSettings, compute, quarters, current, saveTemplate, saveNumbers, markPaid, markUnpaid, filledPdf, dueAlerts, row };
}

// ---------- Pages ----------

const STATUS = {
  paid: (R) => `<span class="tag ok">Paid ${h(prettyDate(R.paid.date))}</span>`,
  open: () => '<span class="tag none">Quarter in progress</span>',
  due: (R) => `<span class="tag warnbg">Due ${h(prettyDate(R.info.due))}</span>`,
  late: () => '<span class="tag bad">Past due</span>',
  unlogged: () => '<span class="tag none">Not logged</span>',
};
const COPY_JS = `<script>document.querySelectorAll('button.copy').forEach(b=>b.addEventListener('click',async()=>{const v=b.dataset.v;try{await navigator.clipboard.writeText(v)}catch{const t=document.createElement('textarea');t.value=v;document.body.appendChild(t);t.select();document.execCommand('copy');t.remove()}const o=b.textContent;b.textContent='Copied';setTimeout(()=>b.textContent=o,1500);}));</script>`;
const copyBtn = (v) => `<button type="button" class="copy ghost small" data-v="${h(v)}">Copy</button>`;
const TAX_CSS = `<style>.tag.ok{background:var(--chip);color:var(--chip-ink)}.tag.warnbg{background:var(--pending);color:var(--pending-ink)}.tag.bad{background:var(--tight);color:#fff}
.lines td{padding:6px 4px}.lines .ln{color:#667;width:2.6em}.lines .num{white-space:nowrap}.lines tr.big td{font-weight:700}.steps{padding-left:20px}.steps li{margin:8px 0}
.copyrow{display:flex;gap:8px;align-items:center;justify-content:flex-end}</style>`;

// The small card on Payments (and Waiting on you) for the return that needs doing.
export function taxCard(tax, asOf, { compact = false, R = tax.current(asOf) } = {}) {
  const open = tax.compute(quarterOf(asOf), asOf);
  if (!R) {
    if (compact) return '';
    return `<div class="card" id="lodging-tax"><div class="row" style="justify-content:space-between"><h2 style="margin:0">Lodging tax</h2><a class="btn ghost small" href="/taxes">Open</a></div>
<p class="sub" style="margin-bottom:0">All returns are paid. ${h(open.info.label)} so far: ${usd(open.line7)} to set aside, due ${h(prettyDate(open.info.due))}.</p></div>`;
  }
  const when = R.status === 'late' ? `was due ${prettyDate(R.info.due)}` : R.daysToDue === 0 ? 'due today' : `due ${prettyDate(R.info.due)} (${R.daysToDue} day${R.daysToDue === 1 ? '' : 's'})`;
  if (compact && R.status !== 'late' && R.daysToDue > 14) return '';
  return `<div class="card" id="lodging-tax" style="border-left:4px solid ${R.status === 'late' ? 'var(--tight)' : 'var(--s-pending)'}"><div class="row" style="justify-content:space-between"><h2 style="margin:0">Lodging tax: ${h(R.info.label)}</h2>${STATUS[R.status](R)}</div>
<p style="margin:8px 0"><b>${usd(R.line10)}</b> ${h(when)}. ${R.line1 ? `${usd(R.line1)} rent, ${R.nights.reduce((a, b) => a + b, 0)} nights.` : 'No rent this quarter, but the return is still required.'}</p>
${R.missing.length ? `<p class="missing-text">${R.missing.length} stay${R.missing.length === 1 ? ' has' : 's have'} no income entered yet, so this is too low. Import Airbnb's report first.</p>` : ''}
<a class="btn" href="/taxes/${R.key}">File it</a></div>`;
}

export function taxesPage({ config, db, who, tax, flash = '' }) {
  const asOf = tax.today();
  const list = tax.quarters(asOf).map(k => tax.compute(k, asOf));
  const cur = tax.current(asOf);
  const open = list.find(R => !R.ended);
  const year = asOf.slice(0, 4);
  const paidYear = list.filter(R => R.paid && R.paid.date.startsWith(year)).reduce((t, R) => t + (R.paid.cents || 0), 0);
  const owed = list.filter(R => R.status === 'due' || R.status === 'late').reduce((t, R) => t + R.line10, 0);
  const rows = list.map(R => `<tr><td><a href="/taxes/${R.key}"><b>${h(R.info.label)}</b></a><div class="sub">Due ${h(prettyDate(R.info.due))}, ${R.info.due.slice(0, 4)}</div></td>
<td class="num">${R.ended ? usd(R.line10) : `${usd(R.line7)}<div class="sub">so far</div>`}</td>
<td class="num">${STATUS[R.status](R)}${R.paid ? `<div class="sub">${usd(R.paid.cents)}${R.paid.ref ? ` · #${h(R.paid.ref)}` : ''}</div>` : ''}</td></tr>`).join('');
  return layout('Lodging tax', `${header({ config, db, who, active: 'payments' })}${TAX_CSS}
${flash ? `<div class="flash">${h(flash)}</div>` : ''}
<p class="sub noprint"><a href="/payments">&larr; Payments</a></p>
${cur ? taxCard(tax, asOf, { R: cur }) : ''}
<div class="card"><h2 style="margin-top:0">Lodging tax (TOT)</h2>
<div class="kpis">${`<div class="kpi"><span>Paid in ${h(year)}</span><b>${usd(paidYear)}</b></div>`}<div class="kpi ${owed ? 'bad' : ''}"><span>Owed now</span><b>${usd(owed)}</b></div>${open ? `<div class="kpi"><span>${h(open.info.label)} so far</span><b>${usd(open.line7)}</b></div>` : ''}</div>
<p class="sub">The City of South Lake Tahoe charges 12% of what guests pay for the stay (10% TOT plus 2% Measure P), including cleaning and pet fees. Airbnb doesn't collect it inside the city, so you file every quarter, by the 15th of the month after it ends, even with no rentals.</p>
${list.some(R => R.status === 'unlogged') ? '<p class="sub">Paid an earlier quarter before this was in the app? Open it and log the payment so your records are complete.</p>' : ''}
<table><tr><th>Quarter</th><th class="num">Tax</th><th class="num">Status</th></tr>${rows}</table></div>
${settingsCard(tax.settings())}${COPY_JS}`);
}

function settingsCard(s) {
  return `<div class="card noprint" id="settings"><details><summary><b>Your city account</b> <span class="sub">${s.account ? `Account ${h(s.account)}` : 'Not set yet'}</span></summary>
<p class="sub">Filled in from the city's form when you upload it. Used for online filing and on the form.</p>
<form method="post" action="/taxes/settings" class="form-grid">
<label>Account number<input name="account" value="${h(s.account || '')}" inputmode="numeric"></label>
<label>Online filing PIN<input name="pin" value="${h(s.pin || '')}" inputmode="numeric" autocomplete="off"></label>
<label style="grid-column:1/-1">Websites showing your calendar<input name="websites" value="${h(s.websites)}"></label>
<label style="grid-column:1/-1">Property manager or others who take bookings and collect rent<input name="manager" value="${h(s.manager)}"></label>
<div><button>Save</button></div></form></details></div>`;
}

export function quarterPage({ config, db, who, tax, key, flash = '', error = '' }) {
  const R = tax.compute(key);
  const s = tax.settings();
  const I = R.info;
  const line = (n, label, cents, opts = {}) => `<tr class="${opts.big ? 'big' : ''}"><td class="ln">${n}</td><td>${label}${opts.sub ? `<div class="sub">${opts.sub}</div>` : ''}</td>
<td class="num">${opts.text ?? usd(cents)}</td><td class="noprint" style="width:1%">${opts.nocopy ? '' : copyBtn(opts.copy ?? plain(cents))}</td></tr>`;
  const nightsTotal = R.nights.reduce((a, b) => a + b, 0);
  const grossSub = R.overridden.gross ? `You typed this in. From your income it's ${usd(R.autoGross)}.`
    : `${R.income.length} income entr${R.income.length === 1 ? 'y' : 'ies'} dated ${prettyDate(I.start)} to ${prettyDate(I.end)}: the nightly rate plus cleaning and pet fees, before Airbnb's host fee. Your listing uses Airbnb's host-only fee, so guests pay no extra service fee and this is exactly what guests paid (the "Guest paid" total on Airbnb's booking emails).`;
  const late = R.late.total ? `<tr><td colspan="4" class="sub">${R.paid ? 'Paid' : `Penalties if paid today, ${h(prettyDate(tax.today()))}:`} ${R.late.months} month${R.late.months === 1 ? '' : 's'} late. The city's site works these out too; go with their total if it differs.</td></tr>` : '';
  const stayRows = R.stays.map(st => `<tr><td><b>${h(guestLabel(st.b))}</b>${st.long ? ' <span class="tag warnbg">over 30 nights</span>' : ''}<div class="sub">${h(prettyDate(st.b.check_in))} to ${h(prettyDate(st.b.check_out))} · ${st.nights} night${st.nights === 1 ? '' : 's'} this quarter</div></td>
<td class="num">${st.rows.length ? usd(st.gross) : R.missing.includes(st) ? `<a class="btn ghost small" href="/money/new?kind=income&stay=${encodeURIComponent(st.b.uid)}">Add amount</a>` : '<span class="sub">In a monthly report</span>'}</td></tr>`).join('');
  const monthOthers = R.income.filter(m => !m.booking_uid);
  const paidForm = `<form method="post" action="/taxes/${key}/paid" enctype="multipart/form-data" class="form-grid" data-upload>
<label>Date paid<input type="date" name="date" value="${h(R.paid?.date || tax.today())}" required></label>
<label>Amount paid<input name="amount" value="${h(plain(R.paid?.cents ?? R.line10))}" inputmode="decimal" required></label>
<label>How<select name="method">${METHODS.map(m => `<option ${m === (R.paid?.method || METHODS[0]) ? 'selected' : ''}>${h(m)}</option>`).join('')}</select></label>
<label>Confirmation or check #<input name="ref" value="${h(R.paid?.ref || '')}"></label>
<label>Paid by<select name="paid_by">${config.approvers.map(a => `<option ${a.name === (R.paid?.by || who) ? 'selected' : ''}>${h(a.name)}</option>`).join('')}</select></label>
<div style="grid-column:1/-1">${receiptInputs("The city's receipt or confirmation (photo or PDF)")}</div>
<div><button>${R.paid ? 'Save changes' : 'Log as filed and paid'}</button></div></form>`;

  return layout(`Lodging tax ${I.label}`, `${header({ config, db, who, active: 'payments' })}${TAX_CSS}
${flash ? `<div class="flash">${h(flash)}</div>` : ''}${error ? `<div class="flash" style="background:var(--w-missing);color:var(--w-missing-ink)">${h(error)}</div>` : ''}
<p class="sub noprint"><a href="/taxes">&larr; All quarters</a></p>
<div class="card"><div class="row" style="justify-content:space-between"><h2 style="margin:0">${h(I.label)} lodging tax</h2>${STATUS[R.status](R)}</div>
<p style="margin:8px 0">${R.paid ? `Paid <b>${usd(R.paid.cents)}</b> on ${h(prettyDate(R.paid.date))}${R.paid.method ? ` (${h(R.paid.method)})` : ''}${R.paid.ref ? `, confirmation ${h(R.paid.ref)}` : ''}.`
    : R.ended ? `<b>${usd(R.line10)}</b> due ${h(prettyDate(I.due))}, ${I.due.slice(0, 4)}. The city must <i>receive</i> it by then; postmarks don't count.`
    : `This quarter isn't over yet. So far: <b>${usd(R.line7)}</b>. The return is due ${h(prettyDate(I.due))}, ${I.due.slice(0, 4)}.`}</p>
${R.missing.length ? `<p class="missing-text">${R.missing.length} stay${R.missing.length === 1 ? '' : 's'} below ${R.missing.length === 1 ? 'has' : 'have'} no income entered yet, so Line 1 is too low. <a href="/payments#import">Import Airbnb's monthly report</a> for ${h(I.monthNames.filter((m, i) => !R.monthsReported[i]).join(', ') || 'these months')}, or tap Add amount.</p>` : ''}
<table class="lines">
${line('1', 'Gross rent', R.line1, { big: true, sub: grossSub, text: R.line1 ? usd(R.line1) : 'NONE', copy: R.line1 ? plain(R.line1) : '0.00' })}
${line('2a', 'Stays over 30 nights (tax not collected)', R.ded30)}
${line('2b', 'Foreign dignitaries / federal employees', R.dedFed)}
${line('2c', 'Other deductions', R.dedOther)}
${line('3', 'Total deductions', R.line3)}
${line('4', 'Taxable rent', R.line4)}
${line('5', 'Tax (10%)', R.line5, { big: true })}
${line('6', 'Measure P (2%)', R.line6, { big: true })}
${line('7', 'Subtotal', R.line7, { big: true })}
${R.late.total || R.paidLate ? `${line('8a', 'First penalty (10%)', R.late.first)}${line('8b', 'Second penalty (10%)', R.late.second)}${line('8c', `Interest (1.5% × ${R.late.months} mo)`, R.late.interest)}${line('9', 'Penalties and interest', R.late.total)}${late}` : `<tr><td class="ln">8–9</td><td>Penalties and interest<div class="sub">None if paid by ${h(prettyDate(I.due))}</div></td><td class="num">$0.00</td><td></td></tr>`}
${line('10', 'Total due', R.line10, { big: true })}
${R.nights.map((n, i) => line(`11${'abc'[i]}`, `Nights rented in ${I.monthNames[i]}`, 0, { text: String(n), copy: String(n), sub: R.overridden.nights[i] ? `You typed this in. The calendar shows ${R.autoNights[i]}.` : '' })).join('')}
<tr><td></td><td class="sub" colspan="3">${nightsTotal} nights this quarter, from the stays on the calendar (your own stays aren't counted).</td></tr>
</table>
<details class="noprint" style="margin-top:10px"><summary>Change a number</summary>
<form method="post" action="/taxes/${key}/numbers" class="form-grid" style="margin-top:8px">
<label>Line 1 gross rent<input name="gross" value="${R.overridden.gross ? plain(R.line1) : ''}" placeholder="${plain(R.autoGross)} (from income)" inputmode="decimal"></label>
<label>2a over 30 nights<input name="ded30" value="${R.ded30 ? plain(R.ded30) : ''}" inputmode="decimal"></label>
<label>2b dignitaries / federal<input name="dedfed" value="${R.dedFed ? plain(R.dedFed) : ''}" inputmode="decimal"></label>
<label>2c other<input name="dedother" value="${R.dedOther ? plain(R.dedOther) : ''}" inputmode="decimal"></label>
${[0, 1, 2].map(i => `<label>Nights in ${I.monthNames[i]}<input name="nights${i + 1}" value="${R.overridden.nights[i] ? R.nights[i] : ''}" placeholder="${R.autoNights[i]} (calendar)" inputmode="numeric"></label>`).join('')}
<label style="grid-column:1/-1">Note<input name="note" value="${h(R.row.note || '')}"></label>
<div><button>Save</button></div><p class="sub" style="grid-column:1/-1;margin:0">Leave a box empty to use the app's number. Deductions need documents uploaded with the return.</p></form></details></div>

${!R.paid && R.ended ? `<div class="card noprint"><h2 style="margin-top:0">File and pay online</h2>
<ol class="steps">
<li><a class="btn" href="${TOT.portal}" target="_blank" rel="noopener">Open southlaketahoe.hdlgov.com</a></li>
<li>Sign in with your account number and PIN:<div class="copyrow" style="justify-content:flex-start;margin-top:6px">${s.account ? `Account <b>${h(s.account)}</b> ${copyBtn(s.account)}` : '<span class="sub">Account number not set yet.</span>'} ${s.pin ? `&nbsp; PIN <b>${h(s.pin)}</b> ${copyBtn(s.pin)}` : ''}</div>${!s.account || !s.pin ? '<div class="sub">Upload the city\'s form below and these fill in on their own, or add them under Your city account.</div>' : ''}</li>
<li>Enter the numbers above. Each line has a Copy button.</li>
<li>Pay ${usd(R.line10)} at checkout, then come back and log it below.</li>
</ol></div>` : ''}

<div class="card noprint"><h2 style="margin-top:0">The city's form</h2>
${R.template ? `<p>Your ${h(I.label)} form is filled in with the numbers above${R.paid ? ' and the payment' : ''}. Keep it for your records, or sign and mail it with a check if you're not filing online.</p>
<div class="row"><a class="btn" href="/taxes/${key}/form.pdf" target="_blank">Open filled form (PDF)</a><a class="btn ghost" href="/taxes/${key}/form.pdf?download=1">Download</a></div>`
    : `<p class="sub">The city emails a new form each quarter. Upload this quarter's and the app fills it in for you.</p>`}
<form method="post" action="/taxes/upload" enctype="multipart/form-data" style="margin-top:10px"><label class="btn ${R.template ? 'ghost' : ''}" style="display:inline-block;margin:0">${R.template ? 'Replace with a new copy' : 'Upload the city\'s PDF'}<input type="file" name="form" accept="application/pdf,.pdf" hidden onchange="this.form.submit()"></label></form></div>

<div class="card noprint" id="paid"><h2 style="margin-top:0">${R.paid ? 'Payment' : 'Log it once it\'s paid'}</h2>
${R.paid ? `${receiptStrip(db.prepare('SELECT * FROM receipts WHERE money_id = ?').all(R.paid.moneyId || 0), { deletable: true, back: `/taxes/${key}` })}<p class="sub">Also listed on Payments under Property &amp; occupancy taxes, for your CPA.</p>` : '<p class="sub">This adds the payment to Payments as a property &amp; occupancy tax expense, so it\'s in your CPA package.</p>'}
${paidForm}
${R.paid ? `<form method="post" action="/taxes/${key}/unpaid" onsubmit="return confirm('Remove this payment? It comes off Payments too.')" style="margin-top:8px"><button class="ghost">Not paid after all</button></form>` : ''}</div>

<div class="card"><h2 style="margin-top:0">Stays this quarter</h2>
${stayRows ? `<table>${stayRows}</table>` : '<p class="sub">No stays this quarter.</p>'}
${monthOthers.length ? `<div class="h3">Income not tied to one stay</div><table>${monthOthers.map(m => `<tr><td>${h(prettyDate(m.date))}<div class="sub">${h(m.note || '')}</div></td><td class="num">${usd(m.amount_cents + (m.fee_cents || 0))}</td></tr>`).join('')}</table>` : ''}
<p class="sub" style="margin-bottom:0">Damage claims and other non-rent income aren't taxed and aren't counted. Questions: ${h(TOT.phone)} or ${h(TOT.email)}.</p></div>
${UPLOAD_JS}${COPY_JS}`);
}

// ---------- Routes ----------

export function taxRoutes({ db, config, tax, fin, readForm }) {
  return async function route({ req, res, p, url, who, send, redirect }) {
    const by = who || 'someone';
    if (req.method === 'GET' && p === '/taxes') { send(res, 200, taxesPage({ config, db, who, tax, flash: url.searchParams.get('flash') || '' })); return true; }
    let m = p.match(/^\/taxes\/(\d{4}-Q[1-4])$/);
    if (req.method === 'GET' && m) { send(res, 200, quarterPage({ config, db, who, tax, key: m[1], flash: url.searchParams.get('flash') || '' })); return true; }
    m = p.match(/^\/taxes\/(\d{4}-Q[1-4])\/form\.pdf$/);
    if (req.method === 'GET' && m) {
      let out;
      try { out = tax.filledPdf(m[1]); } catch (e) { out = { error: e.message }; }
      if (out.error) { send(res, 404, layout('Form', `<div class="card"><p>${out.error === 'no-template' ? "Upload this quarter's form from the city first." : `Couldn't fill in the form: ${h(out.error)}`}</p><a class="btn" href="/taxes/${m[1]}">Back</a></div>`)); return true; }
      const name = `SLT-TOT-${m[1]}${out.R.paid ? '-paid' : ''}.pdf`;
      send(res, 200, out.pdf, 'application/pdf', { 'Content-Disposition': `${url.searchParams.get('download') ? 'attachment' : 'inline'}; filename="${name}"`, 'Cache-Control': 'no-store' });
      return true;
    }
    if (req.method !== 'POST' || !/^\/taxes(\/|$)/.test(p)) return false;
    let form;
    try { form = await readForm(req); } catch { send(res, 413, 'That upload is too big.', 'text/plain'); return true; }
    if (p === '/taxes/settings') { tax.saveSettings(form); redirect(res, '/taxes?flash=Saved.#settings'); return true; }
    if (p === '/taxes/upload') {
      const f = form.files[0];
      const r = f ? tax.saveTemplate(f.data, by) : { error: 'Choose the PDF first.' };
      if (r.error) { redirect(res, `/taxes?flash=${encodeURIComponent(r.error)}`); return true; }
      const I = quarterInfo(r.form.key);
      redirect(res, `/taxes/${r.form.key}?flash=${encodeURIComponent(`Got the city's ${I.label} form${r.form.account ? ` for account ${r.form.account}` : ''}. It's filled in below.`)}`);
      return true;
    }
    m = p.match(/^\/taxes\/(\d{4}-Q[1-4])\/(numbers|paid|unpaid)$/);
    if (!m) return false;
    const [, key, act] = m;
    if (act === 'numbers') {
      const r = tax.saveNumbers(key, form);
      if (r.error) { send(res, 400, quarterPage({ config, db, who, tax, key, error: r.error })); return true; }
      redirect(res, `/taxes/${key}?flash=Saved.`); return true;
    }
    if (act === 'unpaid') { tax.markUnpaid(key); redirect(res, `/taxes/${key}?flash=${encodeURIComponent('Payment removed.')}`); return true; }
    const date = form.get('date'), cents = parseCents(form.get('amount'));
    if (!isDate(date || '') || cents == null || cents < 0) { send(res, 400, quarterPage({ config, db, who, tax, key, error: 'Enter the date and the amount paid.' })); return true; }
    const paidBy = config.approvers.find(a => a.name === form.get('paid_by'))?.name || null;
    const method = METHODS.includes(form.get('method')) ? form.get('method') : null;
    const moneyId = tax.markPaid(key, { date, cents, method, ref: String(form.get('ref') || '').trim().slice(0, 40), by, paidBy });
    const { saved } = fin.saveReceipts(form.files.filter(f => f.field === 'receipt'), { moneyId, by });
    redirect(res, `/taxes/${key}?flash=${encodeURIComponent(`Logged ${usd(cents)} paid on ${prettyDate(date)}${saved.length ? ' with the receipt' : ''}. It's on Payments too.`)}`);
    return true;
  };
}
