import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { loadConfig } from '../src/config.js';
import { createApp } from '../src/server.js';
import { pdfText, isPdf } from '../src/pdf.js';
import { readEarningsReport } from '../src/finance.js';

// Builds a PDF laid out like Airbnb's earnings report: compressed page streams, an Identity-H font with
// its own glyph numbering (so the text can only be read through the ToUnicode map), lines placed by Tm.
function airbnbPdf({ period, gross, adj, fees, withheld = '$0.00', total, types, nights = '15' }) {
  const code = (ch) => ch.charCodeAt(0) + 0x40; // glyph ids aren't the characters
  const hex = (t) => '<' + [...t].map(ch => code(ch).toString(16).padStart(4, '0')).join('') + '>';
  let y = 740;
  const line = (...cells) => { y -= 14; return cells.map((c, i) => `BT\n/F1 7.5 Tf\n1 0 0 1 ${36 + i * 90} ${y} Tm\n${hex(c)} Tj\nET`).join('\n'); };
  const page1 = [line('Host name: Test Host'), line(period), line('Earnings report'), line('1', '2', '3'),
    line('Summary', 'Gross earnings', 'Adjustments', 'Service fees', 'Tax withheld', 'Total (USD)'),
    line('Earnings', gross, adj, fees, withheld, total), line('Performance stats'), line('Nights booked', 'Avg night stay'), line(nights, '3.8'),
    line('Earnings types'), line('Types', 'Total (USD)'), ...types.flatMap(([n, v]) => [line(n, v), line('7')]), line('Payout methods')].join('\n');
  const page2 = line('1 Adjustments can be reservation changes, cancellations, and more.');
  const chars = [...new Set([...page1.matchAll(/<([0-9a-f]+)>/g)].flatMap(m => m[1].match(/.{4}/g)))];
  const cmap = `begincmap\n${chars.length} beginbfchar\n${chars.map(c => `<${c}> <${(parseInt(c, 16) - 0x40).toString(16).padStart(4, '0')}>`).join('\n')}\nendbfchar\nendcmap`;
  const objs = [];
  const stream = (dict, data) => { const z = zlib.deflateSync(Buffer.from(data, 'latin1')); return Buffer.concat([Buffer.from(`<< ${dict} /Length ${z.length} /Filter /FlateDecode >>\nstream\n`), z, Buffer.from('\nendstream')]); };
  objs[1] = '<< /Type /Catalog /Pages 2 0 R >>';
  objs[2] = '<< /Type /Pages /Kids [3 0 R 4 0 R] /Count 2 >>';
  objs[3] = '<< /Type /Page /Parent 2 0 R /Contents 5 0 R /Resources 7 0 R >>';
  objs[4] = '<< /Type /Page /Parent 2 0 R /Contents 6 0 R /Resources 7 0 R >>';
  objs[5] = stream('', page1); objs[6] = stream('', page2);
  objs[7] = '<< /Font 8 0 R >>'; objs[8] = '<< /F1 9 0 R >>';
  objs[9] = '<< /Type /Font /Subtype /Type0 /BaseFont /Cereal /Encoding /Identity-H /ToUnicode 10 0 R >>';
  objs[10] = stream('', cmap);
  const parts = [Buffer.from('%PDF-1.4\n')];
  for (let i = 1; i < objs.length; i++) parts.push(Buffer.from(`${i} 0 obj\n`), Buffer.isBuffer(objs[i]) ? objs[i] : Buffer.from(objs[i]), Buffer.from('\nendobj\n'));
  parts.push(Buffer.from('trailer << /Root 1 0 R >>\n%%EOF\n'));
  return Buffer.concat(parts);
}

const NOV = { period: 'November 1, 2026 – November 30, 2026', gross: '$3,335.00', adj: '-$300.00', fees: '-$516.93', total: '$2,518.07',
  types: [['Homes', '$2,818.07'], ['Resolutions', '-$300.00']] };

test("Reads Airbnb's monthly earnings report PDF", () => {
  const pdf = airbnbPdf(NOV);
  assert.ok(isPdf(pdf));
  const lines = pdfText(pdf);
  assert.ok(lines.includes('Earnings | $3,335.00 | -$300.00 | -$516.93 | $0.00 | $2,518.07'), lines.join('\n'));
  const r = readEarningsReport(lines);
  assert.deepEqual({ ...r }, { start: '2026-11-01', end: '2026-11-30', label: 'November 2026', gross: 333500, adjustments: -30000, fees: 51693,
    withheld: 0, total: 251807, nights: 15, rent: 281807, other: -30000, otherNames: ['Resolutions'] });
  assert.equal(readEarningsReport(['Some other PDF', 'Invoice total | $5.00']), null);
});

test('Uploading the monthly PDF fills in income and fees, never twice, and nets out stays already entered', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cl-pdf-'));
  const app = createApp(loadConfig({ DOTENV: '0', DB_FILE: ':memory:', DATA_DIR: dir, DRY_RUN: '1', ADMIN_PASSWORD: 'pw',
    APPROVERS: 'Mark:+12075550000:,Danielle:+18315550000:', CLEANER: 'Jenn:', CLEANING_FEE: '0', TIMEZONE: 'America/Los_Angeles' }));
  await new Promise(r => app.server.listen(0, r));
  const base = `http://127.0.0.1:${app.server.address().port}`;
  const auth = { Authorization: 'Basic ' + Buffer.from('x:pw').toString('base64'), Cookie: 'who=Mark' };
  const up = (buf) => { const f = new FormData(); f.append('report', new Blob([buf], { type: 'application/pdf' }), 'Get PDF report.pdf'); return fetch(base + '/payments/import', { method: 'POST', headers: auth, body: f, redirect: 'manual' }); };
  const flash = (r) => decodeURIComponent(new URL(r.headers.get('location'), base).searchParams.get('flash') || '');
  try {
    app.db.prepare(`INSERT INTO bookings (uid, check_in, check_out, summary, status, first_seen, last_seen, source) VALUES ('n@airbnb', '2026-11-05', '2026-11-08', 'Reserved', 'active', '2026-01-01', '2026-01-01', 'airbnb')`).run();
    const page = await (await fetch(base + '/payments?year=2026', { headers: auth })).text();
    assert.match(page, /accept="application\/pdf,\.pdf,text\/csv,\.csv"/);
    assert.match(page, /1 stay with no income entered yet/);

    let r = await up(airbnbPdf(NOV));
    assert.equal(flash(r), "Imported Airbnb's November 2026 report: $3,335.00 earned, $516.93 in Airbnb fees, -$300.00 in resolutions, $2,518.07 paid out.");
    const rows = () => app.db.prepare("SELECT date, amount_cents, fee_cents, category, source FROM money ORDER BY id").all().map(x => ({ ...x }));
    assert.deepEqual(rows(), [
      { date: '2026-11-30', amount_cents: 281807, fee_cents: 51693, category: 'rent', source: 'airbnb_pdf' },
      { date: '2026-11-30', amount_cents: -30000, fee_cents: null, category: 'other_income', source: 'airbnb_pdf' }]);
    const html = await (await fetch(base + '/payments?year=2026', { headers: auth })).text();
    assert.doesNotMatch(html, /with no income entered yet/);
    assert.match(html, /In Airbnb's monthly report/);
    assert.match(html, /Income<\/span><b>\$3,035\.00/);

    // Same report again: nothing changes.
    r = await up(airbnbPdf(NOV));
    assert.match(flash(r), /already imported\. Nothing changed/);
    assert.equal(rows().length, 2);

    // A stay typed in by hand for November is netted out, so the month still matches Airbnb.
    app.db.prepare("INSERT INTO money (kind, date, amount_cents, fee_cents, category, party, booking_uid, source, created_at, updated_at) VALUES ('income','2026-11-08',100000,15000,'rent',NULL,'n@airbnb','manual','x','x')").run();
    r = await up(airbnbPdf(NOV));
    const pdfRent = app.db.prepare("SELECT * FROM money WHERE ext_ref='airbnb-pdf:2026-11-01:2026-11-30:rent'").get();
    assert.equal(pdfRent.amount_cents, 181807); assert.equal(pdfRent.fee_cents, 36693);
    assert.match(pdfRent.note, /the part not already entered stay by stay/);

    // A PDF that isn't Airbnb's report is refused; the CSV route still answers for CSVs.
    const other = Buffer.from('%PDF-1.4\n1 0 obj\n<< /Type /Catalog >>\nendobj\n%%EOF');
    assert.match(flash(await up(other)), /doesn't look like Airbnb's earnings report/);
  } finally { app.stop(); }
});
