// Writes text on top of an existing PDF page, with no extra packages. The original file is kept
// byte for byte and the new text is added as an "incremental update" at the end, the same way
// Acrobat saves a filled-in form, so the city's form looks exactly as they sent it.
import zlib from 'node:zlib';
import { objects } from './pdf.js';

// Helvetica's character widths (1/1000 of the font size), for right-aligning and measuring text.
const W = [278, 278, 355, 556, 556, 889, 667, 191, 333, 333, 389, 584, 278, 333, 278, 278, 556, 556, 556, 556, 556, 556, 556, 556, 556, 556,
  278, 278, 584, 584, 584, 556, 1015, 667, 667, 722, 722, 667, 611, 778, 722, 278, 500, 667, 556, 833, 722, 778, 667, 778, 722, 667, 611, 722,
  667, 944, 667, 667, 611, 278, 278, 278, 469, 556, 333, 556, 556, 500, 556, 556, 278, 556, 556, 222, 222, 500, 222, 833, 556, 556, 556, 556,
  333, 500, 278, 556, 500, 722, 500, 500, 500, 334, 260, 334, 584];
export const textWidth = (s, size) => [...String(s)].reduce((t, c) => t + (W[c.charCodeAt(0) - 32] ?? 556), 0) * size / 1000;

const ascii = (s) => String(s).replace(/[‘’]/g, "'").replace(/[“”]/g, '"').replace(/[–—]/g, '-').replace(/[^\x20-\x7e]/g, '?');
const pdfStr = (s) => '(' + ascii(s).replace(/[\\()]/g, (c) => '\\' + c) + ')';
const num = (n) => (Math.round(n * 100) / 100).toString();

// The balanced "<< ... >>" starting at i (which must point at "<<"). Returns its end index (after ">>").
function dictEnd(s, i) {
  let depth = 0;
  for (let j = i; j < s.length - 1; j++) {
    if (s[j] === '<' && s[j + 1] === '<') { depth++; j++; }
    else if (s[j] === '>' && s[j + 1] === '>') { depth--; j++; if (!depth) return j + 1; }
    else if (s[j] === '(') { let d = 1; j++; while (j < s.length && d) { if (s[j] === '\\') j++; else if (s[j] === '(') d++; else if (s[j] === ')') d--; j++; } j--; }
  }
  return -1;
}
// The value of /Key in a dictionary's text: { start, end, text } or null.
function entry(dict, key) {
  const m = new RegExp(`/${key}(?![A-Za-z0-9])\\s*`).exec(dict);
  if (!m) return null;
  const start = m.index, v = m.index + m[0].length;
  let end;
  if (dict.startsWith('<<', v)) end = dictEnd(dict, v);
  else if (dict[v] === '[') end = dict.indexOf(']', v) + 1;
  else { const r = /^\d+\s+\d+\s+R/.exec(dict.slice(v)) || /^[^\s\/>\]]+/.exec(dict.slice(v)); end = v + (r ? r[0].length : 0); }
  return { start, end, value: dict.slice(v, end) };
}
const refNum = (v) => Number(/^(\d+)\s+\d+\s+R/.exec(v || '')?.[1]) || null;
const inner = (d) => { const t = d.trim(); return t.startsWith('<<') ? t.slice(2, dictEnd(t, 0) - 2) : t; };

// The pages in reading order (object numbers), following the catalog's page tree.
function pageOrder(objs, rootNum) {
  const out = [];
  const walk = (n, depth) => {
    const o = objs.get(n); if (!o || depth > 20) return;
    if (/\/Type\s*\/Page(?![a-z])/.test(o.dict)) { out.push(n); return; }
    const kids = entry(o.dict, 'Kids')?.value || '';
    for (const [, k] of kids.matchAll(/(\d+)\s+\d+\s+R/g)) walk(Number(k), depth + 1);
  };
  const root = objs.get(rootNum);
  walk(refNum(entry(root?.dict || '', 'Pages')?.value), 0);
  return out;
}

// marks: [{ x, y, text, size = 9, bold, align: 'left'|'right'|'center' } | { ellipse: { cx, cy, rx, ry } }], in page points.
// pageIndex counts from 0. Returns the new PDF as a Buffer. Throws when the file can't be updated.
export function stampPdf(buf, marks, pageIndex = 0) {
  const s = buf.toString('latin1');
  const sx = s.lastIndexOf('startxref');
  const prev = Number(/startxref\s+(\d+)/.exec(s.slice(sx))?.[1]);
  if (sx < 0 || !Number.isFinite(prev)) throw new Error('No cross-reference table');
  // Trailer: classic ("trailer << >>") or a cross-reference stream (PDF 1.5+).
  const tIdx = s.lastIndexOf('trailer', sx);
  const xrefStream = !(tIdx > s.lastIndexOf('endobj', sx) && tIdx > 0);
  let trailer;
  if (!xrefStream) trailer = s.slice(s.indexOf('<<', tIdx), dictEnd(s, s.indexOf('<<', tIdx)));
  else { const head = s.slice(prev, prev + 4000); trailer = head.slice(head.indexOf('<<'), dictEnd(head, head.indexOf('<<'))); }
  const size = Number(entry(trailer, 'Size')?.value);
  const root = refNum(entry(trailer, 'Root')?.value);
  if (!size || !root) throw new Error('Unreadable trailer');
  const objs = objects(buf);
  const pageNum = pageOrder(objs, root)[pageIndex];
  const page = pageNum && objs.get(pageNum);
  if (!page) throw new Error('Page not found');
  if (page.stream) throw new Error('Unexpected page');

  // Our fonts, and the page's resources with them added.
  let next = size;
  const fontReg = next++, fontBold = next++, before = next++, after = next++;
  const ours = `/CLHelv ${fontReg} 0 R /CLHelvB ${fontBold} 0 R`;
  let pageDict = page.dict.trim();
  pageDict = pageDict.slice(0, dictEnd(pageDict, pageDict.indexOf('<<')));
  let resText = entry(pageDict, 'Resources')?.value;
  for (let p = pageDict, d = 0; !resText && d < 20; d++) { // inherited from the page tree
    const parent = objs.get(refNum(entry(p, 'Parent')?.value));
    if (!parent) break;
    resText = entry(parent.dict, 'Resources')?.value; p = parent.dict;
  }
  if (refNum(resText)) resText = objs.get(refNum(resText))?.dict || '';
  let res = inner(resText || '<< >>');
  const font = entry(res, 'Font');
  if (!font) res += ` /Font << ${ours} >>`;
  else {
    const fontDict = refNum(font.value) ? inner(objs.get(refNum(font.value))?.dict || '') : inner(font.value);
    res = res.slice(0, font.start) + `/Font << ${fontDict} ${ours} >>` + res.slice(font.end);
  }
  // Contents: wrap the original in q ... Q so its drawing settings can't shift our text.
  const contents = entry(pageDict, 'Contents')?.value || '';
  const oldRefs = [...contents.matchAll(/(\d+)\s+(\d+)\s+R/g)].map(m => `${m[1]} ${m[2]} R`);
  let body = pageDict.slice(2, -2);
  const drop = (d, key) => { const e = entry(d, key); return e ? d.slice(0, e.start) + d.slice(e.end) : d; };
  body = drop(drop(body, 'Resources'), 'Contents');
  const newPage = `<<${body} /Resources << ${res} >> /Contents [${before} 0 R ${oldRefs.join(' ')} ${after} 0 R] >>`;

  // The drawing itself.
  const ops = ['Q', '0 0 0 rg 0 0 0 RG'];
  for (const m of marks) {
    if (m.ellipse) {
      const { cx, cy, rx, ry } = m.ellipse, k = 0.5523;
      ops.push(`0.8 w ${num(cx + rx)} ${num(cy)} m ${num(cx + rx)} ${num(cy + ry * k)} ${num(cx + rx * k)} ${num(cy + ry)} ${num(cx)} ${num(cy + ry)} c`
        + ` ${num(cx - rx * k)} ${num(cy + ry)} ${num(cx - rx)} ${num(cy + ry * k)} ${num(cx - rx)} ${num(cy)} c`
        + ` ${num(cx - rx)} ${num(cy - ry * k)} ${num(cx - rx * k)} ${num(cy - ry)} ${num(cx)} ${num(cy - ry)} c`
        + ` ${num(cx + rx * k)} ${num(cy - ry)} ${num(cx + rx)} ${num(cy - ry * k)} ${num(cx + rx)} ${num(cy)} c S`);
      continue;
    }
    if (m.text == null || m.text === '') continue;
    const sz = m.size || 9, w = textWidth(ascii(m.text), sz);
    const x = m.align === 'right' ? m.x - w : m.align === 'center' ? m.x - w / 2 : m.x;
    ops.push(`BT /${m.bold ? 'CLHelvB' : 'CLHelv'} ${num(sz)} Tf 1 0 0 1 ${num(x)} ${num(m.y)} Tm ${pdfStr(m.text)} Tj ET`);
  }
  const stream = (n, text) => {
    const data = zlib.deflateSync(Buffer.from(text, 'latin1'));
    return Buffer.concat([Buffer.from(`${n} 0 obj\n<< /Length ${data.length} /Filter /FlateDecode >>\nstream\n`, 'latin1'), data, Buffer.from('\nendstream\nendobj\n', 'latin1')]);
  };
  const fontObj = (n, name) => Buffer.from(`${n} 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /${name} /Encoding /WinAnsiEncoding >>\nendobj\n`, 'latin1');
  const parts = [
    [pageNum, Buffer.from(`${pageNum} 0 obj\n${newPage}\nendobj\n`, 'latin1')],
    [fontReg, fontObj(fontReg, 'Helvetica')],
    [fontBold, fontObj(fontBold, 'Helvetica-Bold')],
    [before, stream(before, 'q\n')],
    [after, stream(after, ops.join('\n') + '\n')],
  ];
  // Append: objects, then a cross-reference section pointing at them, then the trailer.
  let offset = buf.length + (buf[buf.length - 1] === 10 ? 0 : 1);
  const chunks = [buf]; if (buf[buf.length - 1] !== 10) chunks.push(Buffer.from('\n'));
  const where = new Map();
  for (const [n, b] of parts) { where.set(n, offset); chunks.push(b); offset += b.length; }
  const keep = (k) => entry(trailer, k) ? ` /${k} ${entry(trailer, k).value}` : '';
  if (!xrefStream) {
    const nums = [...where.keys()].sort((a, b) => a - b);
    let xref = 'xref\n';
    for (let i = 0; i < nums.length;) {
      let j = i; while (j + 1 < nums.length && nums[j + 1] === nums[j] + 1) j++;
      xref += `${nums[i]} ${j - i + 1}\n` + nums.slice(i, j + 1).map(n => `${String(where.get(n)).padStart(10, '0')} 00000 n \n`).join('');
      i = j + 1;
    }
    xref += `trailer\n<< /Size ${next}${keep('Root')}${keep('Info')}${keep('ID')} /Prev ${prev} >>\nstartxref\n${offset}\n%%EOF\n`;
    chunks.push(Buffer.from(xref, 'latin1'));
  } else {
    const xn = next++; where.set(xn, offset);
    const nums = [...where.keys()].sort((a, b) => a - b);
    const index = [], rows = [];
    for (let i = 0; i < nums.length;) {
      let j = i; while (j + 1 < nums.length && nums[j + 1] === nums[j] + 1) j++;
      index.push(nums[i], j - i + 1);
      for (const n of nums.slice(i, j + 1)) { const r = Buffer.alloc(7); r[0] = 1; r.writeUInt32BE(where.get(n), 1); rows.push(r); }
      i = j + 1;
    }
    const data = Buffer.concat(rows);
    chunks.push(Buffer.from(`${xn} 0 obj\n<< /Type /XRef /Size ${next} /W [1 4 2] /Index [${index.join(' ')}]${keep('Root')}${keep('Info')}${keep('ID')} /Prev ${prev} /Length ${data.length} >>\nstream\n`, 'latin1'),
      data, Buffer.from(`\nendstream\nendobj\nstartxref\n${offset}\n%%EOF\n`, 'latin1'));
  }
  return Buffer.concat(chunks);
}
