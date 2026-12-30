/* mockUp file writers: one-page-per-caregiver PDF, and .xlsx read/write (no libraries). */
'use strict';
var PDF_W = 792, PDF_H = 612, PDF_M = 30;
var W_REG = [278, 278, 355, 556, 556, 889, 667, 191, 333, 333, 389, 584, 278, 333, 278, 278,
 556, 556, 556, 556, 556, 556, 556, 556, 556, 556, 278, 278, 584, 584, 584, 556, 1015,
 667, 667, 722, 722, 667, 611, 778, 722, 278, 500, 667, 556, 833, 722, 778, 667, 778, 722, 667, 611, 722, 667, 944, 667, 667, 611,
 278, 278, 278, 469, 556, 333,
 556, 556, 500, 556, 556, 278, 556, 556, 222, 222, 500, 222, 833, 556, 556, 556, 556, 333, 500, 278, 556, 500, 722, 500, 500, 500,
 334, 260, 334, 584];
var W_BOLD = [278, 333, 474, 556, 556, 889, 722, 238, 333, 333, 389, 584, 278, 333, 278, 278,
 556, 556, 556, 556, 556, 556, 556, 556, 556, 556, 333, 333, 584, 584, 584, 611, 975,
 722, 722, 722, 722, 667, 611, 778, 722, 278, 556, 722, 611, 833, 722, 778, 667, 778, 722, 667, 611, 722, 667, 944, 667, 667, 611,
 333, 278, 333, 584, 556, 333,
 556, 611, 556, 611, 556, 333, 611, 611, 278, 278, 556, 278, 889, 611, 611, 611, 611, 389, 556, 333, 611, 556, 778, 556, 556, 500,
 389, 280, 389, 584];
var WIN_ANSI = { 0x2013: 150, 0x2014: 151, 0x2018: 145, 0x2019: 146, 0x201C: 147, 0x201D: 148, 0x2022: 149, 0x2026: 133 };
function pdfChar(ch) {
 var c = ch.charCodeAt(0);
 if (WIN_ANSI[c]) { return String.fromCharCode(WIN_ANSI[c]); }
 return c < 256 ? ch : '?';
}
function pdfStr(s) { return String(s).split('').map(pdfChar).join(''); }
function textW(s, size, bold) {
 var t = bold ? W_BOLD : W_REG, w = 0;
 pdfStr(s).split('').forEach(function (ch) {
  var c = ch.charCodeAt(0);
  w += (c >= 32 && c <= 126) ? t[c - 32] : (c === 183 ? 278 : 556);
 });
 return w * size / 1000;
}
function pdfEsc(s) { return pdfStr(s).replace(/\\/g, '\\\\').replace(/\(/g, '\\(').replace(/\)/g, '\\)'); }
function rgbOf(hex) {
 var n = parseInt(hex.replace('#', ''), 16);
 return [(n >> 16) & 255, (n >> 8) & 255, n & 255].map(function (v) { return (v / 255).toFixed(3); }).join(' ');
}
function num(n) { return (Math.round(n * 100) / 100).toString(); }
function pRect(x, y, w, h, fill, stroke, lw) {
 var s = 'q ';
 if (fill) { s += rgbOf(fill) + ' rg '; }
 if (stroke) { s += rgbOf(stroke) + ' RG ' + (lw || 0.5) + ' w '; }
 return s + num(x) + ' ' + num(PDF_H - y - h) + ' ' + num(w) + ' ' + num(h) + ' re ' + (fill && stroke ? 'B' : (fill ? 'f' : 'S')) + ' Q\n';
}
function pLine(x1, y1, x2, y2, color, lw) {
 return 'q ' + rgbOf(color) + ' RG ' + (lw || 0.5) + ' w ' + num(x1) + ' ' + num(PDF_H - y1) + ' m ' + num(x2) + ' ' + num(PDF_H - y2) + ' l S Q\n';
}
function pText(str, x, y, size, color, bold, italic) {
 var f = bold ? '/F2' : (italic ? '/F3' : '/F1');
 return 'BT ' + f + ' ' + num(size) + ' Tf ' + rgbOf(color) + ' rg ' + num(x) + ' ' + num(PDF_H - y) + ' Td (' + pdfEsc(str) + ') Tj ET\n';
}
function wrapText(str, size, bold, maxW) {
 var words = String(str).split(/\s+/).filter(Boolean), lines = [], cur = '';
 words.forEach(function (w) {
  var test = cur ? cur + ' ' + w : w;
  if (textW(test, size, bold) <= maxW) { cur = test; return; }
  if (cur) { lines.push(cur); cur = ''; }
  while (textW(w, size, bold) > maxW && w.length > 1) {
   var k = w.length - 1;
   while (k > 1 && textW(w.slice(0, k), size, bold) > maxW) { k--; }
   lines.push(w.slice(0, k));
   w = w.slice(k);
  }
  cur = w;
 });
 if (cur) { lines.push(cur); }
 return lines.length ? lines : [''];
}
var PDF_COLORS = {
 sched: { bg: '#E3E6E8', fg: '#26323A', mute: '#5B6870' },
 added: { bg: '#1C5063', fg: '#FFFFFF', mute: '#D5E5EB' },
 hp: { bg: '#9B1C1C', fg: '#FFFFFF', mute: '#F3D3D3' }
};
function pdfLayout(model, f, colW) {
 var pad = 3.2, tw = colW - 4 - pad * 2;
 var cols = model.days.map(function (d) {
  var h = 0;
  var tiles = d.items.map(function (it) {
   var lines = [];
   if (it.orig) { lines.push({ t: it.orig, size: f - 1.5, kind: 'orig' }); }
   lines.push({ t: it.time, size: f, bold: true, kind: 'main' });
   wrapText(it.client, f, false, tw).forEach(function (t) { lines.push({ t: t, size: f, kind: 'main' }); });
   if (it.city) { wrapText(it.city, f - 1, false, tw).forEach(function (t) { lines.push({ t: t, size: f - 1, kind: 'mute' }); }); }
   if (it.visit) { lines.push({ t: it.visit, size: f - 1.5, kind: 'mute', italic: true }); }
   var th = pad * 2 + lines.reduce(function (a, l) { return a + l.size * 1.22; }, 0);
   h += th + 2.5;
   return { it: it, lines: lines, h: th };
  });
  return { tiles: tiles, h: h };
 });
 return { cols: cols, maxH: cols.reduce(function (m, c) { return Math.max(m, c.h); }, 0), pad: pad };
}
function pdfPageOps(model) {
 var ops = '', BLUE = '#1C5063', nameSize = 20;
 while (nameSize > 12 && textW(model.name, nameSize, true) > 440) { nameSize -= 1; }
 ops += pText(model.name, PDF_M, PDF_M + 18, nameSize, BLUE, true);
 ops += pText('Week of ' + model.week, PDF_M, PDF_M + 33, 10.5, '#557079', false);
 var brand = 'STONEBRIDGE HOME CARE';
 ops += pText(brand, PDF_W - PDF_M - textW(brand, 10, true), PDF_M + 14, 10, BLUE, true);
 ops += pText(model.totalText, PDF_W - PDF_M - textW(model.totalText, 9, false), PDF_M + 28, 9, '#26323A', false);
 ops += pLine(PDF_M, PDF_M + 42, PDF_W - PDF_M, PDF_M + 42, BLUE, 1.5);
 var y0 = PDF_M + 52, y1 = PDF_H - PDF_M - 20, colW = (PDF_W - PDF_M * 2) / 7, headH = 17;
 var avail = y1 - y0 - headH - 3, tileW = colW - 4 - 3.2 * 2, widest = 0;
 model.days.forEach(function (d) { d.items.forEach(function (it) { widest = Math.max(widest, textW(it.time, 1, true)); }); });
 var f = 11;
 while (f > 4.5 && widest * f > tileW) { f -= 0.5; }
 var lay = pdfLayout(model, f, colW);
 while (f > 4.5 && lay.maxH > avail) { f -= 0.5; lay = pdfLayout(model, f, colW); }
 model.days.forEach(function (d, i) {
  var x = PDF_M + i * colW;
  ops += pRect(x + 1, y0, colW - 2, y1 - y0, null, '#D3E2E8', 0.5);
  ops += pRect(x + 1, y0, colW - 2, headH, BLUE, null);
  ops += pText(d.label, x + (colW - textW(d.label, 9, true)) / 2, y0 + 11.5, 9, '#FFFFFF', true);
  var y = y0 + headH + 3;
  lay.cols[i].tiles.forEach(function (t) {
   var c = PDF_COLORS[t.it.cls];
   ops += pRect(x + 2, y, colW - 4, t.h, c.bg, null);
   var ty = y + lay.pad;
   t.lines.forEach(function (l) {
    ty += l.size * 1.22;
    var color = l.kind === 'main' ? c.fg : c.mute, tx = x + 2 + lay.pad;
    ops += pText(l.t, tx, ty - l.size * 0.25, l.size, color, !!l.bold, !!l.italic);
    if (l.kind === 'orig') {
     var yy = ty - l.size * 0.25 - l.size * 0.3;
     ops += pLine(tx, yy, tx + textW(l.t, l.size, false), yy, color, 0.6);
    }
   });
   y += t.h + 2.5;
  });
 });
 var ly = PDF_H - PDF_M - 6, lx = PDF_M;
 [['sched', 'Scheduled shifts'], ['added', 'Added shifts'], ['hp', 'High Priority']].forEach(function (k) {
  ops += pRect(lx, ly - 8, 9, 9, PDF_COLORS[k[0]].bg, null);
  ops += pText(k[1], lx + 13, ly, 8, '#26323A', false);
  lx += 13 + textW(k[1], 8, false) + 16;
 });
 var note = 'Hours count a 1-hour minimum for each shift.';
 ops += pText(note, PDF_W - PDF_M - textW(note, 8, false), ly, 8, '#557079', false, true);
 return ops;
}
function buildPdf(models) {
 var objs = [], n = models.length, kids = [], i;
 for (i = 0; i < n; i++) { kids.push((6 + i * 2) + ' 0 R'); }
 objs[1] = '<< /Type /Catalog /Pages 2 0 R >>';
 objs[2] = '<< /Type /Pages /Kids [' + kids.join(' ') + '] /Count ' + n + ' >>';
 objs[3] = '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>';
 objs[4] = '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold /Encoding /WinAnsiEncoding >>';
 objs[5] = '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Oblique /Encoding /WinAnsiEncoding >>';
 for (i = 0; i < n; i++) {
  var content = pdfPageOps(models[i]);
  objs[6 + i * 2] = '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ' + PDF_W + ' ' + PDF_H + '] /Resources << /Font << /F1 3 0 R /F2 4 0 R /F3 5 0 R >> >> /Contents ' + (7 + i * 2) + ' 0 R >>';
  objs[7 + i * 2] = '<< /Length ' + content.length + ' >>\nstream\n' + content + 'endstream';
 }
 var out = '%PDF-1.4\n%\u00E2\u00E3\u00CF\u00D3\n', offs = [];
 for (i = 1; i < objs.length; i++) {
  offs[i] = out.length;
  out += i + ' 0 obj\n' + objs[i] + '\nendobj\n';
 }
 var xref = out.length;
 out += 'xref\n0 ' + objs.length + '\n0000000000 65535 f \n';
 for (i = 1; i < objs.length; i++) { out += ('0000000000' + offs[i]).slice(-10) + ' 00000 n \n'; }
 out += 'trailer\n<< /Size ' + objs.length + ' /Root 1 0 R >>\nstartxref\n' + xref + '\n%%EOF';
 var bytes = new Uint8Array(out.length);
 for (i = 0; i < out.length; i++) { bytes[i] = out.charCodeAt(i) & 255; }
 return bytes;
}
function savePdf(models, filename) { downloadBytes(buildPdf(models), filename, 'application/pdf'); }
var CRC_TABLE = (function () {
 var t = [], c, n, k;
 for (n = 0; n < 256; n++) {
  c = n;
  for (k = 0; k < 8; k++) { c = (c & 1) ? (0xEDB88320 ^ (c >>> 1)) : (c >>> 1); }
  t[n] = c >>> 0;
 }
 return t;
})();
function crc32(bytes) {
 var c = 0xFFFFFFFF;
 for (var i = 0; i < bytes.length; i++) { c = CRC_TABLE[(c ^ bytes[i]) & 255] ^ (c >>> 8); }
 return (c ^ 0xFFFFFFFF) >>> 0;
}
function utf8(s) { return new TextEncoder().encode(s); }
function concatBytes(parts) {
 var total = 0;
 parts.forEach(function (p) { total += p.length; });
 var out = new Uint8Array(total), o = 0;
 parts.forEach(function (p) { out.set(p, o); o += p.length; });
 return out;
}
function zipStore(files) {
 var parts = [], central = [], offset = 0, now = new Date();
 var dosTime = (now.getHours() << 11) | (now.getMinutes() << 5) | (now.getSeconds() >> 1);
 var dosDate = ((now.getFullYear() - 1980) << 9) | ((now.getMonth() + 1) << 5) | now.getDate();
 files.forEach(function (f) {
  var name = utf8(f.name), data = f.data, crc = crc32(data);
  var lh = new DataView(new ArrayBuffer(30));
  lh.setUint32(0, 0x04034b50, true); lh.setUint16(4, 20, true); lh.setUint16(6, 0x0800, true); lh.setUint16(8, 0, true);
  lh.setUint16(10, dosTime, true); lh.setUint16(12, dosDate, true); lh.setUint32(14, crc, true);
  lh.setUint32(18, data.length, true); lh.setUint32(22, data.length, true);
  lh.setUint16(26, name.length, true); lh.setUint16(28, 0, true);
  parts.push(new Uint8Array(lh.buffer), name, data);
  var ch = new DataView(new ArrayBuffer(46));
  ch.setUint32(0, 0x02014b50, true); ch.setUint16(4, 20, true); ch.setUint16(6, 20, true); ch.setUint16(8, 0x0800, true); ch.setUint16(10, 0, true);
  ch.setUint16(12, dosTime, true); ch.setUint16(14, dosDate, true); ch.setUint32(16, crc, true);
  ch.setUint32(20, data.length, true); ch.setUint32(24, data.length, true); ch.setUint16(28, name.length, true);
  ch.setUint32(42, offset, true);
  central.push(new Uint8Array(ch.buffer), name);
  offset += 30 + name.length + data.length;
 });
 var cdSize = 0;
 central.forEach(function (p) { cdSize += p.length; });
 var end = new DataView(new ArrayBuffer(22));
 end.setUint32(0, 0x06054b50, true); end.setUint16(8, files.length, true); end.setUint16(10, files.length, true);
 end.setUint32(12, cdSize, true); end.setUint32(16, offset, true);
 return concatBytes(parts.concat(central, [new Uint8Array(end.buffer)]));
}
function xmlEsc(s) {
 return String(s).replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/g, '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}
function colName(i) {
 var s = '';
 i++;
 while (i > 0) { var m = (i - 1) % 26; s = String.fromCharCode(65 + m) + s; i = Math.floor((i - 1) / 26); }
 return s;
}
function sheetXml(rows, widths, freezeRow) {
 var x = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">';
 if (freezeRow) {
  x += '<sheetViews><sheetView workbookViewId="0"><pane ySplit="' + freezeRow + '" topLeftCell="A' + (freezeRow + 1) + '" activePane="bottomLeft" state="frozen"/></sheetView></sheetViews>';
 }
 x += '<cols>' + widths.map(function (w, i) { return '<col min="' + (i + 1) + '" max="' + (i + 1) + '" width="' + w + '" customWidth="1"/>'; }).join('') + '</cols><sheetData>';
 rows.forEach(function (row, ri) {
  var cells = '';
  row.forEach(function (c, ci) {
   if (c == null || c === '') { return; }
   var v = (typeof c === 'object') ? c.v : c, s = (typeof c === 'object' && c.s) ? ' s="' + c.s + '"' : '', ref = colName(ci) + (ri + 1);
   if (typeof v === 'number') { cells += '<c r="' + ref + '"' + s + '><v>' + v + '</v></c>'; }
   else { cells += '<c r="' + ref + '"' + s + ' t="inlineStr"><is><t xml:space="preserve">' + xmlEsc(v) + '</t></is></c>'; }
  });
  x += '<row r="' + (ri + 1) + '">' + cells + '</row>';
 });
 return x + '</sheetData></worksheet>';
}
var XLSX_STYLES = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">' +
 '<fonts count="4"><font><sz val="11"/><name val="Calibri"/></font><font><b/><sz val="11"/><color rgb="FFFFFFFF"/><name val="Calibri"/></font>' +
 '<font><b/><sz val="14"/><color rgb="FF1C5063"/><name val="Calibri"/></font><font><b/><sz val="11"/><name val="Calibri"/></font></fonts>' +
 '<fills count="3"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill>' +
 '<fill><patternFill patternType="solid"><fgColor rgb="FF1C5063"/><bgColor indexed="64"/></patternFill></fill></fills>' +
 '<borders count="1"><border><left/><right/><top/><bottom/><diagonal/></border></borders>' +
 '<cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>' +
 '<cellXfs count="4"><xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/>' +
 '<xf numFmtId="0" fontId="1" fillId="2" borderId="0" xfId="0" applyFont="1" applyFill="1"/>' +
 '<xf numFmtId="0" fontId="2" fillId="0" borderId="0" xfId="0" applyFont="1"/>' +
 '<xf numFmtId="0" fontId="3" fillId="0" borderId="0" xfId="0" applyFont="1"/></cellXfs>' +
 '<cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles></styleSheet>';
function buildXlsx(sheets) {
 var NS = 'http://schemas.openxmlformats.org/', XH = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n', files = [];
 files.push({ name: '[Content_Types].xml', data: utf8(XH + '<Types xmlns="' + NS + 'package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>' +
  sheets.map(function (s, i) { return '<Override PartName="/xl/worksheets/sheet' + (i + 1) + '.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>'; }).join('') +
  '<Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/></Types>') });
 files.push({ name: '_rels/.rels', data: utf8(XH + '<Relationships xmlns="' + NS + 'package/2006/relationships"><Relationship Id="rId1" Type="' + NS + 'officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/></Relationships>') });
 files.push({ name: 'xl/workbook.xml', data: utf8(XH + '<workbook xmlns="' + NS + 'spreadsheetml/2006/main" xmlns:r="' + NS + 'officeDocument/2006/relationships"><sheets>' +
  sheets.map(function (s, i) { return '<sheet name="' + xmlEsc(s.name) + '" sheetId="' + (i + 1) + '" r:id="rId' + (i + 1) + '"/>'; }).join('') + '</sheets></workbook>') });
 files.push({ name: 'xl/_rels/workbook.xml.rels', data: utf8(XH + '<Relationships xmlns="' + NS + 'package/2006/relationships">' +
  sheets.map(function (s, i) { return '<Relationship Id="rId' + (i + 1) + '" Type="' + NS + 'officeDocument/2006/relationships/worksheet" Target="worksheets/sheet' + (i + 1) + '.xml"/>'; }).join('') +
  '<Relationship Id="rId' + (sheets.length + 1) + '" Type="' + NS + 'officeDocument/2006/relationships/styles" Target="styles.xml"/></Relationships>') });
 files.push({ name: 'xl/styles.xml', data: utf8(XLSX_STYLES) });
 sheets.forEach(function (s, i) { files.push({ name: 'xl/worksheets/sheet' + (i + 1) + '.xml', data: utf8(sheetXml(s.rows, s.widths, s.freezeRow)) }); });
 return zipStore(files);
}
async function inflateRaw(bytes) {
 if (typeof DecompressionStream === 'undefined') { throw new Error('This browser cannot open compressed .xlsx files.'); }
 var stream = new Blob([bytes]).stream().pipeThrough(new DecompressionStream('deflate-raw'));
 return new Uint8Array(await new Response(stream).arrayBuffer());
}
async function unzip(buf) {
 var u8 = new Uint8Array(buf), dv = new DataView(u8.buffer, u8.byteOffset, u8.byteLength), eocd = -1, i;
 for (i = u8.length - 22; i >= Math.max(0, u8.length - 65557); i--) {
  if (dv.getUint32(i, true) === 0x06054b50) { eocd = i; break; }
 }
 if (eocd < 0) { throw new Error('That file is not a valid .xlsx file.'); }
 var count = dv.getUint16(eocd + 10, true), p = dv.getUint32(eocd + 16, true), files = {};
 for (var n = 0; n < count; n++) {
  if (dv.getUint32(p, true) !== 0x02014b50) { throw new Error('That file is not a valid .xlsx file.'); }
  var method = dv.getUint16(p + 10, true), csize = dv.getUint32(p + 20, true);
  var nlen = dv.getUint16(p + 28, true), elen = dv.getUint16(p + 30, true), clen = dv.getUint16(p + 32, true), lho = dv.getUint32(p + 42, true);
  files[new TextDecoder().decode(u8.subarray(p + 46, p + 46 + nlen))] = { method: method, csize: csize, lho: lho };
  p += 46 + nlen + elen + clen;
 }
 return {
  get: async function (name) {
   var f = files[name];
   if (!f) { return null; }
   var ln = dv.getUint16(f.lho + 26, true), le = dv.getUint16(f.lho + 28, true);
   var data = u8.subarray(f.lho + 30 + ln + le, f.lho + 30 + ln + le + f.csize);
   if (f.method === 0) { return data; }
   if (f.method === 8) { return inflateRaw(data); }
   throw new Error('That .xlsx file uses a compression method mockUp cannot read.');
  }
 };
}
function colIndex(ref) {
 var letters = String(ref).replace(/[0-9]/g, ''), n = 0;
 for (var i = 0; i < letters.length; i++) { n = n * 26 + (letters.charCodeAt(i) - 64); }
 return n - 1;
}
function rowIndex(ref) { return Number(String(ref).replace(/[^0-9]/g, '')) - 1; }
function xmlDoc(text) { return new DOMParser().parseFromString(text, 'application/xml'); }
function textOf(node) {
 var out = '';
 Array.prototype.forEach.call(node.getElementsByTagName('t'), function (t) {
  if (t.parentNode && t.parentNode.nodeName === 'rPh') { return; }
  out += t.textContent;
 });
 return out;
}
async function readXlsx(buf) {
 var zip = await unzip(buf), td = new TextDecoder();
 async function text(name) { var d = await zip.get(name); return d ? td.decode(d) : null; }
 var wbText = await text('xl/workbook.xml');
 if (!wbText) { throw new Error('That file is not an Excel workbook.'); }
 var relsText = await text('xl/_rels/workbook.xml.rels'), rels = {};
 if (relsText) {
  Array.prototype.forEach.call(xmlDoc(relsText).getElementsByTagName('Relationship'), function (r) { rels[r.getAttribute('Id')] = r.getAttribute('Target'); });
 }
 var shared = [], ssText = await text('xl/sharedStrings.xml');
 if (ssText) { Array.prototype.forEach.call(xmlDoc(ssText).getElementsByTagName('si'), function (si) { shared.push(textOf(si)); }); }
 var sheets = [], sheetNodes = xmlDoc(wbText).getElementsByTagName('sheet');
 for (var si = 0; si < sheetNodes.length; si++) {
  var node = sheetNodes[si];
  var rid = node.getAttribute('r:id') || node.getAttributeNS('http://schemas.openxmlformats.org/officeDocument/2006/relationships', 'id');
  var target = rels[rid] || ('worksheets/sheet' + (si + 1) + '.xml');
  var path = target.charAt(0) === '/' ? target.slice(1) : 'xl/' + target;
  var sx = await text(path), rows = [];
  if (sx) {
   Array.prototype.forEach.call(xmlDoc(sx).getElementsByTagName('c'), function (c) {
    var ref = c.getAttribute('r');
    if (!ref) { return; }
    var t = c.getAttribute('t'), vNode = c.getElementsByTagName('v')[0], v;
    if (t === 'inlineStr') { v = textOf(c); }
    else if (t === 's') { v = vNode ? (shared[Number(vNode.textContent)] || '') : ''; }
    else if (t === 'str') { v = vNode ? vNode.textContent : ''; }
    else if (t === 'b') { v = vNode && vNode.textContent === '1' ? 'TRUE' : 'FALSE'; }
    else if (t === 'e') { v = ''; }
    else { v = vNode ? (isNaN(Number(vNode.textContent)) ? vNode.textContent : Number(vNode.textContent)) : ''; }
    var r = rowIndex(ref), ci = colIndex(ref);
    (rows[r] = rows[r] || [])[ci] = v;
   });
  }
  sheets.push({ name: node.getAttribute('name') || ('Sheet' + (si + 1)), rows: rows });
 }
 return sheets;
}
MK_LOADED.push('files.js');
