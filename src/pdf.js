// Just enough PDF reading to pull the text out of Airbnb's earnings report, with no extra packages.
// Handles compressed (FlateDecode) streams, Type0/Identity-H fonts with a ToUnicode map, and simple fonts.
// Returns the page text as lines, top to bottom, with cells on a line separated by " | ".
import zlib from 'node:zlib';

export function objects(buf) {
  const s = buf.toString('latin1');
  const out = new Map();
  const re = /(\d+)\s+0\s+obj\b/g; let m;
  while ((m = re.exec(s))) {
    const start = m.index + m[0].length;
    const end = s.indexOf('endobj', start);
    if (end < 0) break;
    let dict = s.slice(start, end), stream = null;
    const si = dict.search(/\bstream\r?\n/);
    if (si >= 0) {
      const head = dict.slice(0, si);
      const dataStart = start + si + dict.slice(si).match(/^stream\r?\n/)[0].length;
      const len = Number(head.match(/\/Length\s+(\d+)(?!\s+\d+\s+R)/)?.[1]);
      const es = s.lastIndexOf('endstream', end);
      let data = buf.subarray(dataStart, Number.isFinite(len) && len > 0 ? dataStart + len : es);
      if (/\/FlateDecode/.test(head)) { try { data = zlib.inflateSync(data); } catch { try { data = zlib.inflateSync(data, { finishFlush: zlib.constants.Z_SYNC_FLUSH }); } catch { data = Buffer.alloc(0); } } }
      dict = head; stream = data;
    }
    out.set(Number(m[1]), { dict, stream });
    re.lastIndex = end;
  }
  return out;
}

const ref = (dict, key) => Number(dict.match(new RegExp(`/${key}\\s+(\\d+)\\s+0\\s+R`))?.[1]) || null;

// ToUnicode CMap -> Map(code -> string), plus the code width in bytes.
function cmap(text) {
  const map = new Map(); let bytes = 1;
  const hex = (h) => { let s = ''; for (let i = 0; i + 4 <= h.length; i += 4) s += String.fromCharCode(parseInt(h.slice(i, i + 4), 16)); return s; };
  for (const block of text.matchAll(/beginbfchar([\s\S]*?)endbfchar/g)) {
    for (const [, a, b] of block[1].matchAll(/<([0-9a-fA-F]+)>\s*<([0-9a-fA-F]+)>/g)) { map.set(parseInt(a, 16), hex(b)); bytes = Math.max(bytes, a.length / 2); }
  }
  for (const block of text.matchAll(/beginbfrange([\s\S]*?)endbfrange/g)) {
    for (const [, a, b, rest] of block[1].matchAll(/<([0-9a-fA-F]+)>\s*<([0-9a-fA-F]+)>\s*(<[0-9a-fA-F]+>|\[[^\]]*\])/g)) {
      const lo = parseInt(a, 16), hi = parseInt(b, 16); bytes = Math.max(bytes, a.length / 2);
      if (rest[0] === '[') { [...rest.matchAll(/<([0-9a-fA-F]+)>/g)].forEach(([, d], i) => map.set(lo + i, hex(d))); continue; }
      const dst = rest.slice(1, -1), base = parseInt(dst.slice(-4), 16), prefix = hex(dst.slice(0, -4));
      for (let c = lo; c <= hi && c - lo < 65536; c++) map.set(c, prefix + String.fromCharCode(base + c - lo));
    }
  }
  return { map, bytes };
}

// PDF string literal "(...)" -> bytes
function literalBytes(s) {
  const out = [];
  for (let i = 0; i < s.length; i++) {
    let c = s[i];
    if (c !== '\\') { out.push(s.charCodeAt(i) & 255); continue; }
    c = s[++i];
    const esc = { n: 10, r: 13, t: 9, b: 8, f: 12, '(': 40, ')': 41, '\\': 92 };
    if (c in esc) out.push(esc[c]);
    else if (/[0-7]/.test(c)) { let o = c; while (o.length < 3 && /[0-7]/.test(s[i + 1])) o += s[++i]; out.push(parseInt(o, 8) & 255); }
    else if (c === '\r') { if (s[i + 1] === '\n') i++; }
    else if (c !== '\n' && c !== undefined) out.push(c.charCodeAt(0) & 255);
  }
  return out;
}

function decode(bytes, font) {
  if (!font) return String.fromCharCode(...bytes);
  let s = '';
  for (let i = 0; i < bytes.length; i += font.bytes) {
    let code = 0; for (let k = 0; k < font.bytes; k++) code = code * 256 + (bytes[i + k] ?? 0);
    s += font.map.get(code) ?? (font.bytes === 1 ? String.fromCharCode(code) : '');
  }
  return s;
}

// Tokenizes a content stream and records each piece of text with its position.
function runContent(content, fonts) {
  const s = content.toString('latin1');
  const items = [], stack = [];
  let tm = [1, 0, 0, 1, 0, 0], lm = [1, 0, 0, 1, 0, 0], leading = 0, font = null, size = 1;
  // The graphics transform (cm, saved and restored by q/Q), so dx/dy are where text lands on the page.
  let ctm = [1, 0, 0, 1, 0, 0]; const saved = [];
  const mul = (a, b) => [a[0] * b[0] + a[1] * b[2], a[0] * b[1] + a[1] * b[3], a[2] * b[0] + a[3] * b[2], a[2] * b[1] + a[3] * b[3], a[4] * b[0] + a[5] * b[2] + b[4], a[4] * b[1] + a[5] * b[3] + b[5]];
  const setLine = (tx, ty) => { lm = [lm[0], lm[1], lm[2], lm[3], lm[4] + tx * lm[0] + ty * lm[2], lm[5] + tx * lm[1] + ty * lm[3]]; tm = lm.slice(); };
  const show = (str) => { if (str) { items.push({ x: tm[4], y: tm[5], dx: tm[4] * ctm[0] + tm[5] * ctm[2] + ctm[4], dy: tm[4] * ctm[1] + tm[5] * ctm[3] + ctm[5], size: size * Math.abs(tm[3] || tm[0] || 1), text: str }); tm = tm.slice(); tm[4] += str.length * size * 0.5 * tm[0]; } };
  let i = 0;
  while (i < s.length) {
    const c = s[i];
    if (/\s/.test(c)) { i++; continue; }
    if (c === '%') { while (i < s.length && s[i] !== '\n' && s[i] !== '\r') i++; continue; }
    if (c === '(') {
      let depth = 1, j = i + 1;
      while (j < s.length && depth) { if (s[j] === '\\') j++; else if (s[j] === '(') depth++; else if (s[j] === ')') depth--; j++; }
      stack.push({ str: literalBytes(s.slice(i + 1, j - 1)) }); i = j; continue;
    }
    if (c === '<' && s[i + 1] === '<') { i += 2; stack.push('<<'); continue; }
    if (c === '>' && s[i + 1] === '>') { i += 2; continue; }
    if (c === '<') {
      const j = s.indexOf('>', i); const hx = s.slice(i + 1, j).replace(/\s/g, '');
      const b = []; for (let k = 0; k < hx.length; k += 2) b.push(parseInt((hx.slice(k, k + 2) + '0').slice(0, 2), 16));
      stack.push({ str: b }); i = j + 1; continue;
    }
    if (c === '[') { stack.push('['); i++; continue; }
    if (c === ']') { const arr = []; while (stack.length && stack[stack.length - 1] !== '[') arr.unshift(stack.pop()); stack.pop(); stack.push({ arr }); i++; continue; }
    if (c === '/') { let j = i + 1; while (j < s.length && !/[\s\/\[\]()<>{}%]/.test(s[j])) j++; stack.push({ name: s.slice(i + 1, j) }); i = j; continue; }
    let j = i; while (j < s.length && !/[\s\/\[\]()<>{}%]/.test(s[j])) j++;
    if (j === i) { i++; continue; }
    const tok = s.slice(i, j); i = j;
    if (/^[-+]?(\d+\.?\d*|\.\d+)$/.test(tok)) { stack.push(Number(tok)); continue; }
    const nums = (n) => stack.slice(-n).map(Number);
    switch (tok) {
      case 'q': saved.push(ctm); break;
      case 'Q': ctm = saved.pop() || [1, 0, 0, 1, 0, 0]; break;
      case 'cm': ctm = mul(nums(6), ctm); break;
      case 'BT': tm = [1, 0, 0, 1, 0, 0]; lm = tm.slice(); break;
      case 'Tf': { const [nm, sz] = stack.slice(-2); font = fonts.get(nm?.name) || null; size = Number(sz) || 1; break; }
      case 'Tm': { tm = nums(6); lm = tm.slice(); break; }
      case 'Td': { const [a, b] = nums(2); setLine(a, b); break; }
      case 'TD': { const [a, b] = nums(2); leading = -b; setLine(a, b); break; }
      case 'TL': leading = nums(1)[0]; break;
      case 'T*': setLine(0, -leading); break;
      case 'Tj': { const t = stack[stack.length - 1]; if (t?.str) show(decode(t.str, font)); break; }
      case "'": case '"': { setLine(0, -leading); const t = stack[stack.length - 1]; if (t?.str) show(decode(t.str, font)); break; }
      case 'TJ': {
        const t = stack[stack.length - 1]; let str = '';
        for (const p of t?.arr || []) { if (p?.str) str += decode(p.str, font); else if (typeof p === 'number' && p < -250) str += ' '; }
        show(str); break;
      }
    }
    stack.length = 0;
  }
  return items;
}

export function isPdf(buf) { return buf && buf.subarray(0, 1024).toString('latin1').includes('%PDF-'); }

// Each page's text pieces with their position (PDF points, from the bottom left).
export function pdfPages(buf) {
  const objs = objects(buf);
  const get = (n) => objs.get(n);
  const fontOf = (n) => {
    const f = get(n); if (!f) return null;
    const tu = ref(f.dict, 'ToUnicode');
    if (tu && get(tu)?.stream) return cmap(get(tu).stream.toString('latin1'));
    return null;
  };
  // Font resources: name -> decoder. Inline (<< /F1 16 0 R >>) or by reference.
  const fontsIn = (resDict) => {
    const fonts = new Map();
    let fd = resDict.match(/\/Font\s*<<([\s\S]*?)>>/)?.[1];
    if (!fd) { const r = ref(resDict, 'Font'); fd = r && get(r)?.dict; }
    for (const [, nm, n] of (fd || '').matchAll(/\/([^\s\/]+)\s+(\d+)\s+0\s+R/g)) fonts.set(nm, fontOf(Number(n)));
    return fonts;
  };
  const pageObjs = [...objs.entries()].filter(([, o]) => /\/Type\s*\/Page\b/.test(o.dict)).sort((a, b) => a[0] - b[0]);
  const pages = [];
  for (const [, page] of pageObjs) {
    let res = page.dict.match(/\/Resources\s*(<<[\s\S]*>>)/)?.[1] || '';
    const rr = ref(page.dict, 'Resources'); if (rr) res = get(rr)?.dict || res;
    const fonts = fontsIn(res);
    const cRefs = page.dict.match(/\/Contents\s*\[([^\]]*)\]/)?.[1];
    const ids = cRefs ? [...cRefs.matchAll(/(\d+)\s+0\s+R/g)].map(m => Number(m[1])) : [ref(page.dict, 'Contents')].filter(Boolean);
    const content = Buffer.concat(ids.flatMap(n => [get(n)?.stream || Buffer.alloc(0), Buffer.from('\n')])); // streams end on a token boundary
    pages.push(runContent(content, fonts).filter(t => t.text.trim()));
  }
  return pages;
}

export function pdfText(buf) {
  const lines = [];
  for (const items of pdfPages(buf)) {
    // Group into lines by height on the page, then left to right.
    items.sort((a, b) => b.y - a.y || a.x - b.x);
    const rows = [];
    for (const it of items) {
      const row = rows.find(r => Math.abs(r.y - it.y) < 2.5);
      if (row) row.items.push(it); else rows.push({ y: it.y, items: [it] });
    }
    rows.sort((a, b) => b.y - a.y);
    for (const r of rows) lines.push(r.items.sort((a, b) => a.x - b.x).map(t => t.text.replace(/\s+/g, ' ').trim()).join(' | '));
  }
  return lines;
}
