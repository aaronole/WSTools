/* eligCheck - builds the files you download: zip, XLSX and PDF. No libraries; everything is made in the browser. */
(function () {
  'use strict';
  var EC = window.EligCheck;
  var pad2 = EC.pad2;

  /* ===================================================================== download */
  function download(blob, name) {
    var a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = name;
    document.body.appendChild(a);
    a.click();
    setTimeout(function () { URL.revokeObjectURL(a.href); a.remove(); }, 1500);
  }

  /* ===================================================================== zip (stored, no compression) */
  var CRC = (function () {
    var t = new Uint32Array(256);
    for (var n = 0; n < 256; n++) {
      var c = n;
      for (var k = 0; k < 8; k++) { c = c & 1 ? 0xEDB88320 ^ (c >>> 1) : c >>> 1; }
      t[n] = c >>> 0;
    }
    return t;
  })();
  function crc32(u8) {
    var c = 0xFFFFFFFF;
    for (var i = 0; i < u8.length; i++) { c = CRC[(c ^ u8[i]) & 255] ^ (c >>> 8); }
    return (c ^ 0xFFFFFFFF) >>> 0;
  }

  /* files: [{ name: 'Folder/file.pdf', data: Uint8Array }] */
  function zip(files, mime) {
    var enc8 = new TextEncoder(), now = new Date();
    var dt = ((now.getHours() << 11) | (now.getMinutes() << 5) | (now.getSeconds() >> 1)) & 0xFFFF;
    var dd = (((now.getFullYear() - 1980) << 9) | ((now.getMonth() + 1) << 5) | now.getDate()) & 0xFFFF;
    var parts = [], central = [], off = 0;
    files.forEach(function (f) {
      var nm = enc8.encode(f.name), crc = crc32(f.data), sz = f.data.length;
      var lh = new DataView(new ArrayBuffer(30));
      lh.setUint32(0, 0x04034b50, true); lh.setUint16(4, 20, true); lh.setUint16(6, 0x0800, true); lh.setUint16(8, 0, true);
      lh.setUint16(10, dt, true); lh.setUint16(12, dd, true);
      lh.setUint32(14, crc, true); lh.setUint32(18, sz, true); lh.setUint32(22, sz, true);
      lh.setUint16(26, nm.length, true); lh.setUint16(28, 0, true);
      parts.push(new Uint8Array(lh.buffer), nm, f.data);
      var ch = new DataView(new ArrayBuffer(46));
      ch.setUint32(0, 0x02014b50, true); ch.setUint16(4, 20, true); ch.setUint16(6, 20, true); ch.setUint16(8, 0x0800, true);
      ch.setUint16(10, 0, true); ch.setUint16(12, dt, true); ch.setUint16(14, dd, true);
      ch.setUint32(16, crc, true); ch.setUint32(20, sz, true); ch.setUint32(24, sz, true);
      ch.setUint16(28, nm.length, true); ch.setUint32(42, off, true);
      central.push(new Uint8Array(ch.buffer), nm);
      off += 30 + nm.length + sz;
    });
    var cdSize = central.reduce(function (a, b) { return a + b.length; }, 0);
    var end = new DataView(new ArrayBuffer(22));
    end.setUint32(0, 0x06054b50, true); end.setUint16(8, files.length, true); end.setUint16(10, files.length, true);
    end.setUint32(12, cdSize, true); end.setUint32(16, off, true);
    return new Blob(parts.concat(central, [new Uint8Array(end.buffer)]), { type: mime || 'application/zip' });
  }

  /* ===================================================================== xlsx */
  var XML_HEAD = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n';
  function xmlEsc(s) {
    return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')
      .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/g, '');
  }
  function colName(i) {
    var s = '', n = i + 1;
    while (n > 0) { var m = (n - 1) % 26; s = String.fromCharCode(65 + m) + s; n = Math.floor((n - 1) / 26); }
    return s;
  }

  /* rowsOut: array of rows. A cell is text, or { d: excelDateSerial } for a real date. Text keeps leading zeros (Medicaid IDs). */
  function xlsx(rowsOut, widths) {
    var NS = 'http://schemas.openxmlformats.org/spreadsheetml/2006/main';
    var sheet = XML_HEAD + '<worksheet xmlns="' + NS + '"><sheetViews><sheetView workbookViewId="0"/></sheetViews><sheetFormatPr defaultRowHeight="15"/><cols>'
      + widths.map(function (w, i) { return '<col min="' + (i + 1) + '" max="' + (i + 1) + '" width="' + w + '" customWidth="1"/>'; }).join('')
      + '</cols><sheetData>';
    rowsOut.forEach(function (cells, ri) {
      sheet += '<row r="' + (ri + 1) + '">';
      cells.forEach(function (c, ci) {
        if (c == null || c === '') { return; }
        var ref = colName(ci) + (ri + 1);
        sheet += typeof c === 'object'
          ? '<c r="' + ref + '" s="1"><v>' + c.d + '</v></c>'
          : '<c r="' + ref + '" t="inlineStr"><is><t xml:space="preserve">' + xmlEsc(c) + '</t></is></c>';
      });
      sheet += '</row>';
    });
    sheet += '</sheetData></worksheet>';
    var te = new TextEncoder();
    var files = [
      ['[Content_Types].xml', XML_HEAD + '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/><Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/><Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/></Types>'],
      ['_rels/.rels', XML_HEAD + '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/></Relationships>'],
      ['xl/workbook.xml', XML_HEAD + '<workbook xmlns="' + NS + '" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="Eligibility" sheetId="1" r:id="rId1"/></sheets></workbook>'],
      ['xl/_rels/workbook.xml.rels', XML_HEAD + '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/><Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/></Relationships>'],
      ['xl/styles.xml', XML_HEAD + '<styleSheet xmlns="' + NS + '"><fonts count="1"><font><sz val="11"/><name val="Calibri"/></font></fonts><fills count="2"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill></fills><borders count="1"><border><left/><right/><top/><bottom/><diagonal/></border></borders><cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs><cellXfs count="2"><xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/><xf numFmtId="14" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1"/></cellXfs><cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles></styleSheet>'],
      ['xl/worksheets/sheet1.xml', sheet]
    ].map(function (f) { return { name: f[0], data: te.encode(f[1]) }; });
    return zip(files, 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
  }

  /* ===================================================================== csv */
  function csvCell(v) {
    v = String(v == null ? '' : v);
    return /[",\r\n]/.test(v) ? '"' + v.replace(/"/g, '""') + '"' : v;
  }
  function csv(rows) { return rows.map(function (r) { return r.map(csvCell).join(','); }).join('\r\n'); }

  /* ===================================================================== pdf (text and lines only; standard fonts) */
  /* character widths (1/1000 em) for ASCII 32-126: Times, Times Bold, Helvetica */
  var WID = {
    T: [250,333,408,500,500,833,778,180,333,333,500,564,250,333,250,278,500,500,500,500,500,500,500,500,500,500,278,278,564,564,564,444,921,722,667,667,722,611,556,722,722,333,389,722,611,889,722,722,556,722,667,556,611,722,722,944,722,722,611,333,278,333,469,500,333,444,500,444,500,444,333,500,500,278,278,500,278,778,500,500,500,500,333,389,278,500,500,722,500,500,444,480,200,480,541],
    TB: [250,333,555,500,500,1000,833,278,333,333,500,570,250,333,250,278,500,500,500,500,500,500,500,500,500,500,333,333,570,570,570,500,930,722,667,722,722,667,611,778,778,389,500,778,667,944,722,778,611,778,722,556,667,722,722,1000,722,722,667,333,278,333,581,500,333,500,556,444,556,444,333,500,556,278,333,556,278,833,556,500,556,556,444,389,333,556,500,722,500,500,444,394,220,394,520],
    H: [278,278,355,556,556,889,667,191,333,333,389,584,278,333,278,278,556,556,556,556,556,556,556,556,556,556,278,278,584,584,584,556,1015,667,667,722,722,667,611,778,722,278,500,667,556,833,722,778,667,778,722,667,611,722,667,944,667,667,611,278,278,278,469,556,333,556,556,500,556,556,278,556,556,222,222,500,222,833,556,556,556,556,333,500,278,556,500,722,500,500,500,334,260,334,584]
  };
  var CP = { 0x2018: 0x91, 0x2019: 0x92, 0x201c: 0x93, 0x201d: 0x94, 0x2013: 0x96, 0x2014: 0x97, 0x2022: 0x95, 0x2026: 0x85 };
  /* keep only characters the standard PDF fonts can draw */
  function enc(s) {
    var o = '';
    for (var ch of String(s)) {
      var c = ch.codePointAt(0);
      o += (c >= 32 && c < 127) || (c >= 160 && c < 256) ? ch : (CP[c] ? String.fromCharCode(CP[c]) : (c === 9 ? ' ' : '?'));
    }
    return o;
  }
  function tw(s, size, f) {
    var t = WID[f] || WID.T, w = 0;
    for (var ch of enc(s)) { var c = ch.charCodeAt(0); w += c >= 32 && c <= 126 ? t[c - 32] : 500; }
    return w * size / 1000;
  }
  function wrap(s, maxW, size, f) {
    var words = enc(s).split(' ').filter(Boolean), lines = [], cur = '';
    function push(l) { if (l) { lines.push(l); } }
    words.forEach(function (w) {
      while (tw(w, size, f) > maxW) {
        var k = w.length;
        while (k > 1 && tw(w.slice(0, k), size, f) > maxW) { k--; }
        push(cur); cur = ''; push(w.slice(0, k)); w = w.slice(k);
      }
      var t = cur ? cur + ' ' + w : w;
      if (tw(t, size, f) <= maxW) { cur = t; } else { push(cur); cur = w; }
    });
    push(cur);
    return lines.length ? lines : [''];
  }
  function esc(s) { return enc(s).replace(/[\\()]/g, function (m) { return '\\' + m; }); }
  function num(n) { return String(Math.round(n * 100) / 100); }

  /* A letter-size page builder. Positions are in points, measured from the TOP-left of the page. */
  function Pdf() {
    var PW = 612, PH = 792, pages = [], cur = '';
    var FN = { H: 'F1', T: 'F3', TB: 'F4' };
    function op(x, top, s, f, size, color) {
      return 'BT /' + FN[f] + ' ' + size + ' Tf ' + (color || [0, 0, 0]).join(' ') + ' rg ' + num(x) + ' ' + num(PH - top) + ' Td (' + esc(s) + ') Tj ET\n';
    }
    return {
      PW: PW, PH: PH,
      page: function () { if (cur) { pages.push(cur); } cur = ''; },
      text: function (x, top, s, o) {
        o = o || {};
        var f = o.f || 'T', size = o.size || 10, xx = x;
        if (o.align === 'right') { xx = x - tw(s, size, f); } else if (o.align === 'center') { xx = x - tw(s, size, f) / 2; }
        cur += op(xx, top, s, f, size, o.color);
      },
      line: function (x1, y1, x2, y2, c, lw) {
        cur += (lw || 0.5) + ' w ' + (c || [0, 0, 0]).join(' ') + ' RG ' + num(x1) + ' ' + num(PH - y1) + ' m ' + num(x2) + ' ' + num(PH - y2) + ' l S\n';
      },
      /* h: { left, right, footLeft } text for the page header and footer */
      build: function (h) {
        if (cur) { pages.push(cur); cur = ''; }
        var n = pages.length, objs = ['', ''];
        function add(s) { objs.push(s); return objs.length; }
        add('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>');
        add('<< /Type /Font /Subtype /Type1 /BaseFont /Times-Roman /Encoding /WinAnsiEncoding >>');
        add('<< /Type /Font /Subtype /Type1 /BaseFont /Times-Bold /Encoding /WinAnsiEncoding >>');
        var kids = [];
        pages.forEach(function (p, i) {
          var pg = 'Page ' + (i + 1) + ' of ' + n;
          var body = p + op(24.7, 8.5, h.left, 'H', 8) + op(585.7 - tw(h.right, 8, 'H'), 8.5, h.right, 'H', 8)
            + op(24.7, 787.3, h.footLeft, 'H', 8) + op(596.5 - tw(pg, 8, 'H'), 787.3, pg, 'H', 8);
          var cid = add('<< /Length ' + body.length + ' >>\nstream\n' + body + 'endstream');
          kids.push(add('<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ' + PW + ' ' + PH + '] /Resources << /Font << /F1 3 0 R /F3 4 0 R /F4 5 0 R >> >> /Contents ' + cid + ' 0 R >>'));
        });
        objs[0] = '<< /Type /Catalog /Pages 2 0 R >>';
        objs[1] = '<< /Type /Pages /Kids [' + kids.map(function (k) { return k + ' 0 R'; }).join(' ') + '] /Count ' + n + ' >>';
        var out = '%PDF-1.4\n', offs = [];
        objs.forEach(function (o, i) { offs.push(out.length); out += (i + 1) + ' 0 obj\n' + o + '\nendobj\n'; });
        var xr = out.length;
        out += 'xref\n0 ' + (objs.length + 1) + '\n0000000000 65535 f \n' + offs.map(function (o) { return String(o).padStart(10, '0') + ' 00000 n \n'; }).join('')
          + 'trailer\n<< /Size ' + (objs.length + 1) + ' /Root 1 0 R >>\nstartxref\n' + xr + '\n%%EOF\n';
        var u8 = new Uint8Array(out.length);
        for (var i = 0; i < out.length; i++) { u8[i] = out.charCodeAt(i) & 255; }
        return u8;
      }
    };
  }

  EC.files = { download: download, zip: zip, xlsx: xlsx, csv: csv, Pdf: Pdf, tw: tw, wrap: wrap, pad2: pad2 };
})();
