import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { loadConfig } from '../src/config.js';
import { createApp } from '../src/server.js';
import { quarterInfo, quarterOf, lateCharges, readCityForm, fillCityForm, businessDay15 } from '../src/lodgingtax.js';
import { pdfPages } from '../src/pdf.js';
import { stampPdf } from '../src/pdfstamp.js';

// A made-up stand-in for the city's quarterly form: same labels and layout idea (a page flipped
// with "1 0 0 1 0 792 cm" like the real one), fake account, PIN and owner.
function cityForm({ period = '12/31/2026', xrefStream = false } = {}) {
  const t = (x, y, s, size = 7) => `BT /F1 ${size} Tf 1 0 0 1 ${x} ${y} Tm (${s}) Tj ET`;
  const rows = [['1', -361], ['2a', -391], ['2b', -404], ['2c', -419], ['3', -433], ['4', -450], ['5', -467], ['6', -484], ['7', -500],
    ['8a', -522], ['8b', -536], ['8c', -551], ['9', -566], ['10', -582]];
  const lines = [
    t(108, -60, 'Transient Occupancy Tax'), t(108, -70, `Return for Period Ending: ${period}`),
    t(108, -80, 'VHR Permit #: 900001'), t(480, -80, '900001'), t(560, -80, '111222'), t(420, -90, 'Account Number'), t(540, -90, 'PIN'),
    t(84, -160, '123 TEST LANE VACATION RENTAL', 11), t(330, -160, 'For your records:'),
    t(330, -173, 'Transient Occupancy Tax Paid (Line 5 + 6) '), t(472, -173, '$'),
    t(330, -187, 'Penalties & Interest Paid (Line 10)'), t(447, -187, '$'),
    t(330, -203, 'TOTAL PAID (Line 11)'), t(447, -203, '$'), t(330, -218, 'Date Paid'), t(443, -217, 'Check #'),
    t(27, -351, 'City of South Lake Tahoe Transient Occupancy Tax'), t(410, -351, `Period Ending: ${period}`),
    ...rows.flatMap(([n, y]) => [t(414, y, n), t(414 + n.length * 4, y, '.'), t(420 + n.length * 2, y, '$')]),
    t(37, -361, 'GROSS RENT FOR OCCUPANCY OF ROOMS'),
    t(220, -600, '11a'), t(235, -600, '#'), t(288, -600, '11b'), t(303, -600, '#'), t(359, -600, '11c'), t(374, -600, '#'),
    t(247, -611, 'Month '), t(268, -611, '1'), t(315, -611, 'Month '), t(336, -611, '2'), t(386, -611, 'Month '), t(407, -611, '3'),
    t(27, -626, 'List websites displaying rental calendar:', 8), t(27, -652, 'List Property Manager or others who make reservations:', 8),
    t(287, -742, 'Title: (Circle One) Owner , Partner, Agent, Trustee'),
  ];
  const content = zlib.deflateSync(Buffer.from('1 0 0 1 0 792 cm\n' + lines.join('\n')));
  const objs = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 /MediaBox [0 0 612 792] >>',
    '<< /Type /Page /Parent 2 0 R /Resources << /Font << /F1 5 0 R >> >> /Contents [4 0 R] >>',
    null,
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
  ];
  const parts = [Buffer.from('%PDF-1.7\n')]; const offs = [];
  let len = parts[0].length;
  objs.forEach((o, i) => {
    const b = o == null
      ? Buffer.concat([Buffer.from(`${i + 1} 0 obj\n<< /Length ${content.length} /Filter /FlateDecode >>\nstream\n`), content, Buffer.from('\nendstream\nendobj\n')])
      : Buffer.from(`${i + 1} 0 obj\n${o}\nendobj\n`);
    offs.push(len); parts.push(b); len += b.length;
  });
  if (!xrefStream) {
    parts.push(Buffer.from(`xref\n0 ${objs.length + 1}\n0000000000 65535 f \n${offs.map(o => `${String(o).padStart(10, '0')} 00000 n \n`).join('')}trailer\n<< /Size ${objs.length + 1} /Root 1 0 R >>\nstartxref\n${len}\n%%EOF\n`));
  } else {
    const n = objs.length + 1, rows = [Buffer.from([0, 0, 0, 0, 0, 255, 255])];
    for (const o of [...offs, len]) { const r = Buffer.alloc(7); r[0] = 1; r.writeUInt32BE(o, 1); rows.push(r); }
    const data = Buffer.concat(rows);
    parts.push(Buffer.from(`${n} 0 obj\n<< /Type /XRef /Size ${n + 1} /W [1 4 2] /Root 1 0 R /Length ${data.length} >>\nstream\n`), data, Buffer.from(`\nendstream\nendobj\nstartxref\n${len}\n%%EOF\n`));
  }
  return Buffer.concat(parts);
}
const near = (items, x, y, re) => items.find(it => re.test(it.text) && Math.abs(it.dy - y) < 4 && (x == null || Math.abs(it.dx - x) < 90));

test('quarters, due dates and late charges', () => {
  const q = quarterInfo('2026-Q4');
  assert.deepEqual([q.start, q.end, q.due, q.secondPenalty, q.label], ['2026-10-01', '2026-12-31', '2027-01-15', '2027-02-16', 'Oct–Dec 2026']);
  assert.equal(quarterOf('2027-02-03'), '2027-Q1');
  assert.equal(quarterInfo('2027-Q1').due, '2027-04-15');
  assert.equal(businessDay15(2029, 1), '2029-01-16');   // Jan 15, 2029 is Martin Luther King Jr. Day
  assert.equal(businessDay15(2028, 10), '2028-10-16');  // a Sunday
  assert.equal(businessDay15(2026, 8), '2026-08-17');   // a Saturday
  assert.deepEqual(lateCharges(100000, q, '2027-01-15'), { first: 0, second: 0, interest: 0, months: 0, total: 0 });
  assert.deepEqual(lateCharges(100000, q, '2027-01-20'), { first: 10000, second: 0, interest: 1500, months: 1, total: 11500 });
  assert.deepEqual(lateCharges(100000, q, '2027-03-01'), { first: 10000, second: 10000, interest: 3000, months: 2, total: 23000 });
});

test("reads and fills in the city's form, with either kind of PDF cross-reference", () => {
  for (const xrefStream of [false, true]) {
    const buf = cityForm({ xrefStream });
    const f = readCityForm(buf);
    assert.deepEqual([f.key, f.account, f.pin], ['2026-Q4', '900001', '111222']);
    const R = { info: quarterInfo('2026-Q4'), line1: 144200, ded30: 0, dedFed: 0, dedOther: 0, line3: 0, line4: 144200, line5: 14420, line6: 2884, line7: 17304,
      late: { first: 0, second: 0, interest: 0, total: 0 }, line10: 17304, nights: [3, 4, 0], paid: { date: '2027-01-08', cents: 17304, ref: 'ABC123' }, paidLate: 0 };
    const { pdf, missing } = fillCityForm(buf, R, { websites: 'airbnb.com', manager: 'None' });
    assert.deepEqual(missing, []);
    assert.ok(pdf.subarray(0, buf.length).equals(buf), 'the original bytes are kept');
    const items = pdfPages(pdf)[0];
    assert.ok(near(items, 500, 792 - 361, /^1,442\.00$/), 'line 1 right-aligned on its row');
    assert.ok(near(items, 500, 792 - 484, /^28\.84$/));
    assert.ok(near(items, 500, 792 - 582, /^173\.04$/));
    assert.ok(near(items, 500, 792 - 522, /^0\.00$/));
    assert.ok(near(items, 260, 792 - 599, /^3$/) && near(items, 330, 792 - 599, /^4$/) && near(items, 400, 792 - 599, /^0$/), 'nights over Month 1-3');
    assert.ok(near(items, null, 792 - 638.5, /^airbnb\.com$/));
    assert.ok(near(items, null, 792 - 173, /^173\.04$/) && near(items, null, 792 - 218, /^01\/08\/2027$/) && near(items, null, 792 - 217, /^ABC123$/), 'For your records stub');
    // Filling again (a corrected return) works on an already-filled file too.
    assert.ok(pdfPages(stampPdf(pdf, [{ x: 10, y: 10, text: 'again' }]))[0].some(it => it.text === 'again'));
  }
  const none = fillCityForm(cityForm(), { info: quarterInfo('2026-Q4'), line1: 0, ded30: 0, dedFed: 0, dedOther: 0, line3: 0, line4: 0, line5: 0, line6: 0, line7: 0,
    late: { first: 0, second: 0, interest: 0, total: 0 }, line10: 0, nights: [0, 0, 0] }, {});
  const items = pdfPages(none.pdf)[0];
  assert.ok(near(items, 500, 792 - 361, /^NONE$/) && near(items, 500, 792 - 582, /^NONE$/), 'no rent: NONE on lines 1 and 10');
  assert.equal(readCityForm(Buffer.from('%PDF-1.4\nnot a form')), null);
  assert.equal(readCityForm(cityForm({ period: '11/30/2026' })), null, 'only quarter ends');
});

test('Lodging tax: works out the quarter, fills the form, logs the payment, reminds until paid', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cl-tot-'));
  let now = Date.parse('2027-01-05T18:00:00Z');
  const app = createApp(loadConfig({ DOTENV: '0', DB_FILE: ':memory:', DATA_DIR: dir, DRY_RUN: '1', ADMIN_PASSWORD: 'pw',
    APPROVERS: 'Mark:+12075550000:,Danielle:+18315550000:', CLEANER: 'Jenn:', CLEANING_FEE: '0', TIMEZONE: 'America/Los_Angeles' }), { clock: () => now });
  await new Promise(r => app.server.listen(0, r));
  const base = `http://127.0.0.1:${app.server.address().port}`;
  const auth = { Authorization: 'Basic ' + Buffer.from('x:pw').toString('base64'), Cookie: 'who=Mark' };
  const get = async (p) => (await fetch(base + p, { headers: auth })).text();
  const send = (p, body) => fetch(base + p, { method: 'POST', headers: auth, body: body instanceof FormData ? body : new URLSearchParams(body), redirect: 'manual' });
  const flash = (r) => decodeURIComponent(new URL(r.headers.get('location'), base).searchParams.get('flash') || '');
  const stay = (uid, inn, out, source = 'airbnb') => app.db.prepare(`INSERT INTO bookings (uid, check_in, check_out, summary, status, first_seen, last_seen, source)
    VALUES (?, ?, ?, 'Reserved', 'active', '2026-01-01', '2026-01-01', ?)`).run(uid, inn, out, source);
  const money = (date, amount, fee, category = 'rent', uid = null) => app.fin.add({ kind: 'income', date, amount_cents: amount, fee_cents: fee, category, party: 'Airbnb', booking_uid: uid }, 'test');
  try {
    stay('a@airbnb', '2026-10-10', '2026-10-13');
    stay('b@airbnb', '2026-11-28', '2026-12-02');
    stay('c@airbnb', '2026-12-26', '2026-12-28');         // no income entered yet
    stay('p@personal', '2026-12-20', '2026-12-22', 'personal');
    money('2026-10-11', 90000, 2700, 'rent', 'a@airbnb');
    money('2026-11-29', 50000, 1500, 'rent', 'b@airbnb');
    money('2026-12-05', 20000, null, 'other_income');     // a damage claim isn't rent
    money('2026-09-30', 10000, 300);                      // last quarter

    const R = app.tax.compute('2026-Q4');
    assert.deepEqual([R.line1, R.line4, R.line5, R.line6, R.line7, R.line10], [144200, 144200, 14420, 2884, 17304, 17304]);
    assert.deepEqual(R.nights, [3, 3, 3]);                 // Oct 3; Nov 28-30; Dec 1 + Dec 26-27
    assert.equal(R.status, 'due');
    assert.deepEqual(R.missing.map(s => s.b.uid), ['c@airbnb']);

    // Payments and Waiting on you point to it; the page has each line ready to copy.
    assert.match(await get('/payments'), /Lodging tax: Oct–Dec 2026[\s\S]*\$173\.04/);
    assert.match(await get('/inbox'), /Lodging tax: Oct–Dec 2026/);
    // Payments: the year's true profit counts the quarter's tax even before it's paid.
    let pay = await get('/payments?year=2026');
    const net2026 = app.fin.year('2026').net;
    assert.match(pay, /Lodging tax for 2026's stays: <b>\$173\.04<\/b> \(\$173\.04 still to pay\)/);
    assert.ok(pay.includes(`<b class="good">$${((net2026 - 17304) / 100).toLocaleString('en-US', { minimumFractionDigits: 2 })}</b>`), 'true profit = cash profit minus tax owed');
    let page = await get('/taxes/2026-Q4');
    assert.match(page, /data-v="1442\.00"/);
    assert.match(page, /data-v="173\.04"/);
    assert.match(page, /1 stay has no income yet/);
    assert.match(page, /southlaketahoe\.hdlgov\.com/);
    assert.match(page, /Upload the city's PDF/);
    assert.match(page, /stepn">1<\/span>Open the city's site/);
    assert.match(await get('/taxes'), /Oct–Dec 2026[\s\S]*Jul–Sep 2026/);

    // No form yet: a clear message, not a broken file.
    assert.match(await get('/taxes/2026-Q4/form.pdf'), /Upload this quarter/);
    // Uploading the city's form files it under its quarter and remembers the account and PIN.
    let fd = new FormData(); fd.append('form', new Blob([cityForm()], { type: 'application/pdf' }), 'Quarter 4.pdf');
    let r = await send('/taxes/upload', fd);
    assert.match(r.headers.get('location'), /^\/taxes\/2026-Q4/);
    assert.match(flash(r), /account 900001/);
    page = await get('/taxes/2026-Q4');
    assert.match(page, /data-v="111222"/);
    fd = new FormData(); fd.append('form', new Blob([Buffer.from('%PDF-1.4\nnope')], { type: 'application/pdf' }), 'x.pdf');
    assert.match(flash(await send('/taxes/upload', fd)), /doesn't look like/);

    // A number typed in by hand wins over the app's (e.g. after adding the missing stay's income).
    r = await send('/taxes/2026-Q4/numbers', { gross: '1,642.00', nights3: '' });
    assert.equal(app.tax.compute('2026-Q4').line10, 19704);
    let res = await fetch(base + '/taxes/2026-Q4/form.pdf', { headers: auth });
    assert.equal(res.headers.get('content-type'), 'application/pdf');
    let items = pdfPages(Buffer.from(await res.arrayBuffer()))[0];
    assert.ok(items.some(it => it.text === '1,642.00') && items.some(it => it.text === '197.04'));

    // Reminders: once when ready, a week before, on the day; none after it's paid.
    now = Date.parse('2027-01-01T18:00:00Z');
    let a = await app.lodgingTaxAlerts();
    assert.deepEqual(a.sent, ['2026-Q4:ready']);
    assert.deepEqual((await app.lodgingTaxAlerts()).sent, []);
    now = Date.parse('2027-01-08T18:00:00Z');
    assert.deepEqual((await app.lodgingTaxAlerts()).sent, ['2026-Q4:week']);
    const texts = app.db.prepare("SELECT body FROM outbox WHERE body LIKE '%Lodging tax%'").all();
    assert.ok(texts.some(t => /due Fri, Jan 15 \(7 days\): \$197\.04/.test(t.body)), JSON.stringify(texts));

    // Logging the payment: shows as paid, adds a tax expense with the receipt, fills the "For your records" stub.
    fd = new FormData();
    for (const [k, v] of Object.entries({ date: '2027-01-09', amount: '197.04', method: 'Online (bank account)', ref: 'HDL-555', paid_by: 'Mark' })) fd.append(k, v);
    fd.append('receipt', new Blob([Buffer.from('%PDF-1.4\n% receipt\n')], { type: 'application/pdf' }), 'confirmation.pdf');
    r = await send('/taxes/2026-Q4/paid', fd);
    assert.match(flash(r), /Logged \$197\.04 paid on Sat, Jan 9 with the receipt/);
    const exp = app.db.prepare("SELECT * FROM money WHERE ext_ref = 'tot:2026-Q4'").get();
    assert.deepEqual([exp.kind, exp.category, exp.amount_cents, exp.date, exp.party], ['expense', 'taxes', 19704, '2027-01-09', 'City of South Lake Tahoe']);
    assert.equal(app.db.prepare('SELECT COUNT(*) n FROM receipts WHERE money_id = ?').get(exp.id).n, 1);
    assert.match(await get('/payments?year=2027'), /Property &amp; occupancy taxes/);
    // Paid in January: 2027's cash totals have it, but true profit puts it back in 2026 (not counted twice).
    assert.equal(app.tax.yearSummary('2026').forYear, 19704);
    assert.equal(app.tax.yearSummary('2027').inCash, 19704);
    pay = await get('/payments?year=2027');
    const Y27 = app.fin.year('2027');
    assert.ok(pay.includes(`$${((Y27.net + 19704) / 100).toLocaleString('en-US', { minimumFractionDigits: 2 })}</b>`), 'true profit 2027 adds back tax that belongs to 2026');
    assert.match(pay, /counts in that year there|tax paid in a later year/);
    assert.match(await get('/taxes'), /Paid Sat, Jan 9[\s\S]*HDL-555/);
    items = pdfPages(Buffer.from(await (await fetch(base + '/taxes/2026-Q4/form.pdf', { headers: auth })).arrayBuffer()))[0];
    assert.ok(items.some(it => it.text === '01/09/2027') && items.some(it => it.text === 'HDL-555'));
    now = Date.parse('2027-01-15T18:00:00Z');
    assert.deepEqual((await app.lodgingTaxAlerts()).sent, []);
    assert.doesNotMatch(await get('/inbox'), /Lodging tax/);

    // Paying again edits the same expense; "not paid after all" removes it.
    fd = new FormData(); for (const [k, v] of Object.entries({ date: '2027-01-10', amount: '197.04', method: 'Online (card)', ref: 'HDL-556', paid_by: 'Mark' })) fd.append(k, v);
    await send('/taxes/2026-Q4/paid', fd);
    assert.equal(app.db.prepare("SELECT COUNT(*) n FROM money WHERE ext_ref = 'tot:2026-Q4'").get().n, 1);
    await send('/taxes/2026-Q4/unpaid', {});
    assert.equal(app.db.prepare("SELECT COUNT(*) n FROM money WHERE ext_ref = 'tot:2026-Q4'").get().n, 0);
    now = Date.parse('2027-01-20T18:00:00Z');
    const L = app.tax.compute('2026-Q4');
    assert.equal(L.status, 'late');
    assert.deepEqual([L.late.first, L.late.second, L.late.interest, L.line10], [1970, 0, 296, 21970]);
  } finally { app.stop(); }
});
