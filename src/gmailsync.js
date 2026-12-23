// Airbnb's emails, sent to the app by a small Google Apps Script in the owner's own Gmail, so
// income and lodging tax fill themselves in without monthly uploads:
// - "Reservation confirmed": what the guest paid (nightly rate, cleaning fee, guest service fee,
//   total), Airbnb's host fee and the guest's name.
// - "We sent a payout": each stay's payout. It reflects any later changes to the stay, so it
//   becomes the income entry; the guest-paid amount is the payout plus Airbnb's host fee.
// - "Canceled: Reservation ...": the stay is marked cancelled.
// - The City of South Lake Tahoe's quarterly TOT email: its PDF is saved as that quarter's form.
// Email bodies are read and dropped; only the figures above are kept.
import crypto from 'node:crypto';
import { todayIn, addDays, isDate } from './dates.js';
import { parseCents } from './finance.js';

const MON = { jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6, jul: 7, aug: 8, sep: 9, oct: 10, nov: 11, dec: 12 };
const pad = (n) => String(n).padStart(2, '0');
const money = (s) => parseCents(String(s).replace(/USD/i, '').trim());
const CODE = /\b(HM[A-Z0-9]{8})\b/;

// "Sat, Dec 5" or "Wed, Jan 13, 2027" -> YYYY-MM-DD. Without a year, the first such date on or after `from`.
function shortDate(s, from) {
  const m = /([A-Z][a-z]{2})[a-z]*\.? (\d{1,2})(?:, (\d{4}))?/.exec(s || '');
  if (!m || !MON[m[1].toLowerCase()]) return null;
  if (m[3]) return `${m[3]}-${pad(MON[m[1].toLowerCase()])}-${pad(m[2])}`;
  let y = Number(from.slice(0, 4));
  let d = `${y}-${pad(MON[m[1].toLowerCase()])}-${pad(m[2])}`;
  if (d < addDays(from, -2)) d = `${y + 1}${d.slice(4)}`;
  return d;
}

// The host's "Reservation confirmed" email.
export function parseConfirmation({ subject = '', body = '' }, emailDay) {
  if (!/reservation confirmed/i.test(subject) && !/NEW BOOKING CONFIRMED/i.test(body)) return null;
  const code = /CONFIRMATION CODE\s+([A-Z0-9]{8,12})/i.exec(body)?.[1];
  const paid = /GUEST PAID([\s\S]*?)HOST PAYOUT([\s\S]*?)(?:View earnings|YOU EARN[^\n]*)/i.exec(body);
  if (!code || !paid) return null;
  const total = /TOTAL \(USD\)\s*\$([\d,]+\.\d\d)/i.exec(paid[1])?.[1];
  const earn = /YOU EARN\s*\$([\d,]+\.\d\d)/i.exec(body)?.[1];
  const hostFee = /Host service fee[^\n$]*-?\$([\d,]+\.\d\d)/i.exec(paid[2])?.[1];
  const rate = /Host service fee \(([\d.]+)%\)/i.exec(paid[2])?.[1];
  const guestFee = /Guest service fee\s*\$([\d,]+\.\d\d)/i.exec(paid[1])?.[1];
  const nights = /x (\d+) nights?/i.exec(paid[1])?.[1];
  const dates = /Check-in\s+Checkout\s+([A-Z][a-z]{2}, [A-Z][a-z]{2} \d{1,2}(?:, \d{4})?)\s+([A-Z][a-z]{2}, [A-Z][a-z]{2} \d{1,2}(?:, \d{4})?)/.exec(body);
  if (!total) return null;
  const checkIn = dates ? shortDate(dates[1], emailDay) : null;
  const checkOut = dates ? shortDate(dates[2], checkIn || emailDay) : null;
  const guest = /Reservation confirmed - (.+?) arrives/i.exec(subject)?.[1]?.trim() || null;
  return {
    code, guest, checkIn, checkOut, nights: nights ? Number(nights) : null,
    guestPaid: money(total), guestFee: guestFee ? money(guestFee) : null,
    hostFee: hostFee ? money(hostFee) : null, hostRate: rate ? Number(rate) / 100 : null, payout: earn ? money(earn) : null,
  };
}

// "We sent a payout": one or more stays, each with its amount, dates and confirmation code.
export function parsePayout({ subject = '', body = '' }) {
  if (!/sent a payout/i.test(subject) && !/was sent today/i.test(body)) return null;
  const id = /Payout ID\s+([A-Z0-9-]{6,})/i.exec(body)?.[1] || null;
  const details = body.split(/\n\s*Details\s*\n/i)[1]?.split(/\n\s*Total paid/i)[0];
  if (!details) return null;
  const items = [];
  const re = /^\s*(.+?)\s+(-?\$[\d,]+\.\d\d)\s*USD\s*$([\s\S]*?)(?=^\s*.+?\s+-?\$[\d,]+\.\d\d\s*USD\s*$|(?![\s\S]))/gm;
  let m;
  while ((m = re.exec(details))) {
    const rest = m[3];
    const d = /(\d{2})\/(\d{2})\/(\d{4})\s*-\s*(\d{2})\/(\d{2})\/(\d{4})/.exec(rest);
    items.push({
      name: m[1].trim(), cents: parseCents(m[2]), code: CODE.exec(rest)?.[1] || null,
      checkIn: d ? `${d[3]}-${d[1]}-${d[2]}` : null, checkOut: d ? `${d[6]}-${d[4]}-${d[5]}` : null,
      kind: /^\s*Home\b/m.test(rest) ? 'stay' : 'other',
    });
  }
  return items.length ? { id, items } : null;
}

export function parseCancellation({ subject = '', body = '' }) {
  const m = /Canceled: Reservation (HM[A-Z0-9]+)/i.exec(subject) || (/RESERVATION CANCELED/i.test(body) ? CODE.exec(body) : null);
  return m ? { code: m[1] } : null;
}

// Guest total T where T minus Airbnb's fee (rounded to the cent) is this payout.
export function grossFromPayout(payout, rate) {
  const guess = Math.round(payout / (1 - rate));
  for (let d = 0; d <= 3; d++) for (const t of [guess - d, guess + d]) if (t - Math.round(t * rate + 1e-7) === payout) return t; // can be a cent off: two totals can give the same payout
  return guess;
}

// The Apps Script the owner pastes into script.google.com once.
export function appsScript(url) {
  return `// Cleaning Link: sends Airbnb booking and payout emails, and the city's lodging tax form, to your app.
// Runs every hour in your own Google account. Nothing is changed in your Gmail.
const APP_URL = '${url}';

function syncCleaningLink() {
  const props = PropertiesService.getScriptProperties();
  const last = Number(props.getProperty('last') || 0);
  const since = last ? ' after:' + Math.floor(last / 1000 - 3 * 86400) : ' newer_than:400d';
  const queries = [
    'from:automated@airbnb.com (subject:"Reservation confirmed" OR subject:"sent a payout" OR subject:"Canceled: Reservation")',
    'from:cityofslt.us has:attachment',
  ];
  const started = Date.now();
  for (const q of queries) {
    for (let start = 0; start < 2000; start += 40) {
      const threads = GmailApp.search(q + since, start, 40);
      if (!threads.length) break;
      const emails = [];
      threads.forEach(function (t) {
        t.getMessages().forEach(function (m) {
          const e = { id: m.getId(), date: m.getDate().toISOString(), from: m.getFrom(), subject: m.getSubject(), body: m.getPlainBody().slice(0, 60000), files: [] };
          if (/cityofslt/i.test(e.from)) m.getAttachments().forEach(function (a) {
            if (/pdf/i.test(a.getContentType()) || /\\.pdf$/i.test(a.getName())) e.files.push({ name: a.getName(), data: Utilities.base64Encode(a.getBytes()) });
          });
          emails.push(e);
        });
      });
      const res = UrlFetchApp.fetch(APP_URL, { method: 'post', contentType: 'application/json', payload: JSON.stringify({ emails: emails }), muteHttpExceptions: true });
      if (res.getResponseCode() !== 200) throw new Error('Cleaning Link answered ' + res.getResponseCode() + ': ' + res.getContentText().slice(0, 200));
      if (threads.length < 40) break;
    }
  }
  props.setProperty('last', String(started));
}

// Run this once. It checks every hour from now on, and does a first check right away.
function setUp() {
  ScriptApp.getProjectTriggers().forEach(function (t) { ScriptApp.deleteTrigger(t); });
  ScriptApp.newTrigger('syncCleaningLink').timeBased().everyHours(1).create();
  syncCleaningLink();
}
`;
}

export function createGmailSync({ db, config, fin, tax }) {
  const now = () => new Date().toISOString();
  const meta = (k) => db.prepare('SELECT value FROM meta WHERE key = ?').get(k)?.value ?? null;
  const setMeta = (k, v) => db.prepare('INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)').run(k, String(v));
  function key() {
    let k = meta('gmail:key');
    if (!k) { k = crypto.randomBytes(18).toString('hex'); setMeta('gmail:key', k); }
    return k;
  }
  const resetKey = () => { db.prepare("DELETE FROM meta WHERE key = 'gmail:key'").run(); return key(); };
  const checkKey = (given) => { const k = meta('gmail:key'); return !!k && typeof given === 'string' && given.length === k.length && crypto.timingSafeEqual(Buffer.from(given), Buffer.from(k)); };
  const url = () => `${(config.baseUrl || '').replace(/\/$/, '')}/airbnb/gmail?key=${key()}`;
  const status = () => { try { return JSON.parse(meta('gmail:status') || 'null'); } catch { return null; } };

  const stayCode = (b) => (b?.description || '').match(/details\/([A-Z0-9]{6,})/)?.[1] || null;
  function stayFor(code, checkIn) {
    const all = db.prepare("SELECT * FROM bookings WHERE source IS NULL OR source = 'airbnb'").all();
    return (code && all.find(b => stayCode(b) === code)) || (checkIn && all.find(b => b.check_in === checkIn && b.status === 'active')) || (checkIn && all.find(b => b.check_in === checkIn)) || null;
  }
  const reservation = (code) => db.prepare('SELECT * FROM airbnb_reservations WHERE code = ?').get(code) || null;

  function saveConfirmation(r, emailDate) {
    const have = reservation(r.code);
    if (have) {
      db.prepare(`UPDATE airbnb_reservations SET guest_name=COALESCE(?, guest_name), check_in=COALESCE(?, check_in), check_out=COALESCE(?, check_out), nights=COALESCE(?, nights),
        guest_paid_cents=?, guest_fee_cents=?, host_fee_cents=?, host_rate=?, payout_cents=?, updated_at=? WHERE code=?`)
        .run(r.guest, r.checkIn, r.checkOut, r.nights, r.guestPaid, r.guestFee, r.hostFee, r.hostRate, r.payout, now(), r.code);
    } else {
      db.prepare(`INSERT INTO airbnb_reservations (code, guest_name, check_in, check_out, nights, guest_paid_cents, guest_fee_cents, host_fee_cents, host_rate, payout_cents, status, booked_at, updated_at)
        VALUES (?,?,?,?,?,?,?,?,?,?, 'confirmed', ?, ?)`).run(r.code, r.guest, r.checkIn, r.checkOut, r.nights, r.guestPaid, r.guestFee, r.hostFee, r.hostRate, r.payout, emailDate, now());
    }
    const stay = stayFor(r.code, r.checkIn);
    if (stay && r.guest && !stay.guest_name) db.prepare('UPDATE bookings SET guest_name = ? WHERE uid = ?').run(r.guest.slice(0, 60), stay.uid);
  }

  // A stay's payout becomes its income entry: what Airbnb paid, plus Airbnb's host fee, so
  // received + fee = what the guest paid. Skipped when Airbnb's CSV already has that stay.
  function savePayout(p, day, out) {
    for (const it of p.items) {
      if (it.cents == null) continue;
      const ref = `airbnb-payout:${p.id || day}:${it.code || it.name}:${it.cents}`;
      if (db.prepare('SELECT 1 FROM money WHERE ext_ref = ?').get(ref)) { out.already++; continue; }
      const res = it.code ? reservation(it.code) : null;
      const stay = it.kind === 'stay' ? stayFor(it.code, it.checkIn || res?.check_in) : null;
      if (it.code && db.prepare("SELECT 1 FROM money WHERE kind='income' AND source='airbnb_csv' AND note LIKE ?").get(`%${it.code}%`)) { out.already++; continue; }
      let fee = null;
      if (it.kind === 'stay' && it.cents > 0) {
        if (res && res.payout_cents === it.cents && res.host_fee_cents != null) fee = res.host_fee_cents;
        else {
          const rate = res?.host_rate ?? (res?.host_fee_cents && res?.guest_paid_cents ? res.host_fee_cents / res.guest_paid_cents : 0.155);
          fee = grossFromPayout(it.cents, rate) - it.cents;
        }
      }
      const row = { kind: 'income', date: day, amount_cents: it.cents, fee_cents: fee, category: it.kind === 'stay' ? 'rent' : 'other_income', party: 'Airbnb',
        booking_uid: stay?.uid || null, note: [it.kind === 'stay' ? '' : it.name, it.code ? `Confirmation ${it.code}` : '', p.id ? `Payout ${p.id}` : ''].filter(Boolean).join(' · '),
        method: 'Bank transfer', source: 'airbnb_email', ext_ref: ref };
      const manual = stay && row.category === 'rent' ? db.prepare("SELECT * FROM money WHERE kind='income' AND category='rent' AND booking_uid=? AND source='manual' ORDER BY id LIMIT 1").get(stay.uid) : null;
      if (manual) {
        db.prepare("UPDATE money SET date=?, amount_cents=?, fee_cents=?, source='airbnb_email', ext_ref=?, note=?, updated_at=? WHERE id=?").run(day, it.cents, fee, ref, row.note, now(), manual.id);
        out.payouts++;
      } else {
        fin.add(row, 'Gmail');
        fin.absorbIntoReport(day, row.category, it.cents, fee || 0);
        out.payouts++;
      }
      if (res && res.status !== 'paid') db.prepare("UPDATE airbnb_reservations SET status='paid', updated_at=? WHERE code=?").run(now(), res.code);
    }
  }

  // { emails: [{ id, date, from, subject, body, files: [{ name, data (base64) }] }] }
  function receive(payload) {
    const out = { received: 0, bookings: 0, payouts: 0, cancellations: 0, forms: 0, already: 0, ignored: 0 };
    for (const e of (payload?.emails || []).slice(0, 500)) {
      out.received++;
      const id = String(e.id || '').slice(0, 64);
      if (!id) { out.ignored++; continue; }
      if (db.prepare('SELECT 1 FROM gmail_seen WHERE msg_id = ?').get(id)) { out.already++; continue; }
      const when = isNaN(Date.parse(e.date)) ? new Date() : new Date(e.date);
      const day = todayIn(config.timezone, when);
      let kind = 'ignored';
      if (/cityofslt/i.test(e.from || '') && tax) {
        for (const f of e.files || []) {
          let buf; try { buf = Buffer.from(String(f.data || ''), 'base64'); } catch { continue; }
          const r = tax.saveTemplate(buf, 'Gmail', { onlyIfNewer: true });
          if (!r.error) { kind = 'form'; out.forms++; }
        }
      } else if (/airbnb\.com/i.test(e.from || '')) {
        const c = parseConfirmation(e, day);
        const p = !c && parsePayout(e);
        const x = !c && !p && parseCancellation(e);
        if (c) { saveConfirmation(c, e.date); kind = 'booking'; out.bookings++; }
        else if (p) { savePayout(p, day, out); kind = 'payout'; }
        else if (x) { db.prepare("UPDATE airbnb_reservations SET status='cancelled', updated_at=? WHERE code=?").run(now(), x.code); kind = 'cancellation'; out.cancellations++; }
      }
      if (kind === 'ignored') out.ignored++;
      db.prepare('INSERT OR IGNORE INTO gmail_seen (msg_id, kind, at) VALUES (?, ?, ?)').run(id, kind, now());
    }
    setMeta('gmail:status', JSON.stringify({ at: now(), ...out }));
    return out;
  }

  // Stays checked in during a period: what the guest paid by their booking email, for comparing.
  const reservationsBetween = (start, end) => db.prepare("SELECT * FROM airbnb_reservations WHERE check_in BETWEEN ? AND ? AND status != 'cancelled' ORDER BY check_in").all(start, end);

  const counts = () => Object.fromEntries(['booking', 'payout', 'form'].map(k => [k + 's', db.prepare('SELECT COUNT(*) n FROM gmail_seen WHERE kind = ?').get(k).n]));

  return { counts, key, resetKey, checkKey, url, status, receive, reservation, reservationsBetween, script: () => appsScript(url()) };
}
