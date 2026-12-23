import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { loadConfig } from '../src/config.js';
import { createApp } from '../src/server.js';
import { parseConfirmation, parsePayout, parseCancellation, grossFromPayout, appsScript } from '../src/gmailsync.js';

// Made-up emails in the shape of Airbnb's host emails (plain-text version, as Gmail gives it).
const $ = (c) => `$${(c / 100).toFixed(2)}`;
const confirmation = (code, guest, inn, out, nightly, nights, cleaning, fee) => {
  const room = nightly * nights, total = room + cleaning, host = Math.round(total * 0.155);
  return { subject: `Reservation confirmed - ${guest} arrives ${inn.split(', ')[1]}`, from: 'Airbnb <automated@airbnb.com>', body: `%opentrack%
NEW BOOKING CONFIRMED! ${guest.toUpperCase()} ARRIVES.

https://www.airbnb.com/hosting/reservations/details/${code}?isPending=true ${guest}

                    Identity verified · 3 reviews

Check-in Checkout

${inn} ${out}

1:00 PM 11:00 AM

GUESTS

4 adults

CONFIRMATION CODE
${code}

GUEST PAID

${$(nightly)} x ${nights} nights ${$(room)}

Short-stay cleaning fee ${$(cleaning)}

Guest service fee ${$(fee)}

TOTAL (USD) ${$(total + fee)}

HOST PAYOUT

${nights} nights room fee ${$(room)}

Short-stay cleaning fee ${$(cleaning)}

Host service fee (15.5%) -${$(host)}

YOU EARN ${$(total - host)}

View earningsView earnings
[https://www.airbnb.com/users/transaction_history]
` };
};
const payout = (id, items) => ({ subject: `We sent a payout of ${$(items.reduce((t, i) => t + i.cents, 0))} USD`, from: 'automated@airbnb.com', body: `%opentrack%
$1.00 USD was sent today

Bank account

Test Owner, Checking 0000 (USD)

Payout ID

${id}

Details

${items.map(i => `${i.name} ${$(i.cents)} USD

Home • ${i.dates}

Test Listing (1)

${i.code}
`).join('\n')}
Total paid: $1.00 USD

Get help with payouts
` });

test('reads Airbnb booking, payout and cancellation emails', () => {
  const c = parseConfirmation(confirmation('HMTEST0001', 'Pat Example', 'Sat, Dec 5', 'Mon, Dec 7', 14950, 2, 20000, 0), '2026-10-20');
  assert.deepEqual(c, { code: 'HMTEST0001', guest: 'Pat Example', checkIn: '2026-12-05', checkOut: '2026-12-07', nights: 2,
    guestPaid: 49900, guestFee: 0, hostFee: 7735, hostRate: 0.155, payout: 42165 });
  // No year in the email: a date earlier in the year than the booking is next year.
  assert.equal(parseConfirmation(confirmation('HMTEST0002', 'Sam', 'Wed, Jan 13', 'Fri, Jan 15', 15750, 2, 20000, 0), '2026-12-22').checkIn, '2027-01-13');
  assert.equal(parseConfirmation(confirmation('HMTEST0003', 'Sam', 'Wed, Jan 13, 2027', 'Fri, Jan 15, 2027', 15750, 2, 20000, 0), '2026-12-22').checkOut, '2027-01-15');
  const p = parsePayout(payout('M-TESTPAYOUT1', [{ name: 'Pat Example', cents: 81373, dates: '12/18/2026 - 12/21/2026', code: 'HMTEST0004' }, { name: 'Lee Sample', cents: 42165, dates: '12/05/2026 - 12/07/2026', code: 'HMTEST0001' }]));
  assert.deepEqual(p, { id: 'M-TESTPAYOUT1', items: [
    { name: 'Pat Example', cents: 81373, code: 'HMTEST0004', checkIn: '2026-12-18', checkOut: '2026-12-21', kind: 'stay' },
    { name: 'Lee Sample', cents: 42165, code: 'HMTEST0001', checkIn: '2026-12-05', checkOut: '2026-12-07', kind: 'stay' }] });
  assert.deepEqual(parseCancellation({ subject: 'Canceled: Reservation HMTEST0009 for August 24 - 31', body: '' }), { code: 'HMTEST0009' });
  assert.equal(parseConfirmation({ subject: 'Reservation reminder: Pat is coming soon!', body: 'Pat arrives' }, '2026-12-01'), null);
  // Payout -> what the guest paid, with Airbnb's 15.5% rounded to the cent.
  assert.ok(Math.abs(grossFromPayout(42165, 0.155) - 49900) <= 1);
  assert.ok(Math.abs(grossFromPayout(43517, 0.155) - 51500) <= 1);
  assert.match(appsScript('https://x.test/airbnb/gmail?key=abc'), /const APP_URL = 'https:\/\/x\.test\/airbnb\/gmail\?key=abc'/);
});

test('Gmail link: bookings and payouts fill in income and guest names; the city form arrives on its own', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cl-gm-'));
  const app = createApp(loadConfig({ DOTENV: '0', DB_FILE: ':memory:', DATA_DIR: dir, DRY_RUN: '1', ADMIN_PASSWORD: 'pw', BASE_URL: 'https://app.test',
    APPROVERS: 'Mark:+12075550000:,Danielle:+18315550000:', CLEANER: 'Jenn:', TIMEZONE: 'America/Los_Angeles' }), { clock: () => Date.parse('2027-01-05T18:00:00Z') });
  await new Promise(r => app.server.listen(0, r));
  const base = `http://127.0.0.1:${app.server.address().port}`;
  const auth = { Authorization: 'Basic ' + Buffer.from('x:pw').toString('base64'), Cookie: 'who=Mark' };
  const stay = (uid, inn, out, code) => app.db.prepare(`INSERT INTO bookings (uid, check_in, check_out, summary, description, status, first_seen, last_seen, source)
    VALUES (?, ?, ?, 'Reserved', ?, 'active', '2026-01-01', '2026-01-01', 'airbnb')`).run(uid, inn, out, `Reservation URL: https://www.airbnb.com/hosting/reservations/details/${code}`);
  try {
    stay('a@airbnb', '2026-12-05', '2026-12-07', 'HMTEST0001');
    stay('b@airbnb', '2026-12-18', '2026-12-21', 'HMTEST0004');
    // Airbnb's December report was already uploaded (rent $1,235.38 paid out, $226.62 fees).
    app.fin.add({ kind: 'income', date: '2026-12-31', amount_cents: 123538, fee_cents: 22662, category: 'rent', party: 'Airbnb', source: 'airbnb_pdf', ext_ref: 'airbnb-pdf:2026-12-01:2026-12-31:rent' }, 't');

    const page = await (await fetch(base + '/taxes', { headers: auth })).text();
    assert.match(page, /Not set up/);
    const key = app.gmail.key();
    assert.ok(page.includes(`https://app.test/airbnb/gmail?key=${key}`), 'the script shown has the link');
    assert.match(page, /class="tab on" href="\/taxes">Taxes/);

    const post = (body, k = key) => fetch(`${base}/airbnb/gmail?key=${k}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    assert.equal((await post({ emails: [] }, 'wrong')).status, 403);
    const emails = [
      { id: 'm1', date: '2026-10-21T03:45:15Z', ...confirmation('HMTEST0001', 'Pat Example', 'Sat, Dec 5', 'Mon, Dec 7', 14950, 2, 20000, 0) },
      { id: 'm2', date: '2026-12-19T19:32:59Z', ...payout('M-TESTPAYOUT1', [{ name: 'Lee Sample', cents: 81373, dates: '12/18/2026 - 12/21/2026', code: 'HMTEST0004' }]) },
      { id: 'm3', date: '2026-12-06T19:33:23Z', ...payout('M-TESTPAYOUT2', [{ name: 'Pat Example', cents: 42165, dates: '12/05/2026 - 12/07/2026', code: 'HMTEST0001' }]) },
      { id: 'm4', date: '2026-12-19T20:36:25Z', subject: 'Canceled: Reservation HMTEST0009 for August 24 - 31', from: 'automated@airbnb.com', body: 'RESERVATION CANCELED' },
      { id: 'm5', date: '2026-12-21T21:53:15Z', subject: 'Reservation reminder: Pat is coming soon!', from: 'automated@airbnb.com', body: 'Pat arrives' },
    ];
    let r = await (await post({ emails })).json();
    assert.deepEqual([r.bookings, r.payouts, r.cancellations, r.ignored], [1, 2, 1, 1]);
    // The same emails again (the script overlaps a few days) change nothing.
    r = await (await post({ emails })).json();
    assert.equal(r.already, 5);

    assert.equal(app.db.prepare("SELECT guest_name FROM bookings WHERE uid='a@airbnb'").get().guest_name, 'Pat Example');
    const rows = app.db.prepare("SELECT * FROM money WHERE source='airbnb_email' ORDER BY date").all();
    assert.deepEqual(rows.map(m => [m.date, m.amount_cents, m.fee_cents, m.booking_uid]), [['2026-12-06', 42165, 7735, 'a@airbnb'], ['2026-12-19', 81373, grossFromPayout(81373, 0.155) - 81373, 'b@airbnb']]);
    // The monthly report's row gave way, so December isn't counted twice.
    assert.equal(app.db.prepare("SELECT COUNT(*) n FROM money WHERE source='airbnb_pdf'").get().n, 0);
    const R = app.tax.compute('2026-Q4');
    assert.equal(R.line1, 49900 + grossFromPayout(81373, 0.155));
    assert.deepEqual(R.missing, []);

    // The city's quarterly email: its PDF becomes the quarter's form, with the account and PIN.
    const form = fs.readFileSync(new URL('./fixtures/city-form-synthetic.pdf', import.meta.url));
    r = await (await post({ emails: [{ id: 'c1', date: '2026-12-23T18:10:57Z', from: 'revenue@cityofslt.us', subject: 'Quarterly TOT return attached', body: 'Attached is your quarterly TOT return form',
      files: [{ name: 'Quarter 4.pdf', data: form.toString('base64') }] }] })).json();
    assert.equal(r.forms, 1);
    assert.ok(app.tax.compute('2026-Q4').template);
    assert.equal(app.tax.settings().pin, '111222');
    assert.match(await (await fetch(base + '/taxes', { headers: auth })).text(), /Connected[\s\S]*read 1 booking emails and 2 payouts, and 1 city form/);
  } finally { app.stop(); }
});
