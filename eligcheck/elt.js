/* eligCheck - Utah Eligibility Lookup Tool (elt.medicaid.utah.gov).
   Takes a table of First name, Last name and Medicaid ID and adds Eligible, Payer, Benefit Type and Program (CSV). */
(function () {
  'use strict';
  var EC = window.EligCheck, F = EC.files;
  var $ = EC.$, clean = EC.clean, uniq = EC.uniq, cut = EC.cut, pl = EC.pl, pad2 = EC.pad2;
  var padId = EC.padId, stripSD = EC.stripSD, HAS_SD = EC.HAS_SD, maskId = EC.maskId, sleep = EC.sleep;

  var RESULTS_PATH = '/EligibilityLookupTool/Results';
  var OUT_COLS = ['Eligible', 'Payer', 'Benefit Type', 'Program', 'Note'];

  var header = [], rows = [], cols = { f: 0, l: 1, i: 2 };
  var running = false, stopFlag = false, runInfo = null, started = false;
  var isCheck = function (r) { return !!(r.res && r.res.eligible === 'Check'); };
  var inQueue = function (r) { return !r.res || isCheck(r); };

  /* ===================================================================== input: First name, Last name, Medicaid ID */
  function buildRows(grid) {
    if (!grid.length) { throw new Error('No rows found. Paste a table with First name, Last name and Medicaid ID columns.'); }
    var head = grid[0].map(function (c) { return clean(c).toLowerCase(); });
    function find(re) { return head.findIndex(function (c) { return re.test(c); }); }
    var iF = find(/first|fname/), iL = find(/last|lname|surname/), iI = find(/medicaid|member.*id|\bid\b|^id$|recipient|ssn/);
    var hasHeader = iF >= 0 && iL >= 0 && iI >= 0 && iF !== iL && iF !== iI && iL !== iI;
    var hdr, data;
    if (hasHeader) {
      hdr = grid[0].map(clean); data = grid.slice(1);
    } else {
      if (grid[0].length < 3) { throw new Error('Need at least 3 columns: First name, Last name, Medicaid ID.'); }
      if (!/\d/.test(grid[0][2] || '')) { throw new Error('I could not recognize the header row. Use headers like "First Name", "Last Name", "Medicaid ID" (any order), or no header with columns in that order.'); }
      iF = 0; iL = 1; iI = 2;
      hdr = ['First Name', 'Last Name', 'Medicaid ID'];
      for (var i = 3; i < grid[0].length; i++) { hdr.push('Column ' + (i + 1)); }
      data = grid;
    }
    var width = hdr.length;
    var out = data.map(function (cells, k) {
      var c = cells.slice(0, width);
      while (c.length < width) { c.push(''); }
      var raw = clean(c[iI]).replace(/\s+/g, '');
      var id = padId(raw);
      c[iI] = id;
      var first = stripSD(c[iF]), last = stripSD(c[iL]);
      return { n: k + 1, cells: c, first: first, last: last, id: id, padded: id !== raw, sd: first !== clean(c[iF]) || last !== clean(c[iL]), res: null, tr: null, qtr: null };
    });
    return { header: hdr, rows: out, hasHeader: hasHeader, cols: { f: iF, l: iL, i: iI } };
  }

  /* ===================================================================== reading ELT's answer */
  function parseResponse(html) {
    var doc = new DOMParser().parseFromString(html, 'text/html');
    var text = clean(doc.body ? doc.body.textContent : html), found = {};
    function add(label, value) { if (label) { (found[label] = found[label] || []).push(value); } }
    function norm(s) { return clean(s).replace(/:$/, '').trim().toLowerCase(); }
    function val(cell) {
      var c = cell.cloneNode(true);
      [].slice.call(c.querySelectorAll('br')).forEach(function (b) { b.replaceWith(doc.createTextNode(' ; ')); });
      return clean(c.textContent).replace(/^[;\s]+|[;\s]+$/g, '');
    }
    [].slice.call(doc.querySelectorAll('table')).forEach(function (table) {
      var headers = null;
      [].slice.call(table.rows).forEach(function (r) {
        var cells = [].slice.call(r.cells);
        var ths = cells.filter(function (c) { return c.tagName === 'TH'; }), tds = cells.filter(function (c) { return c.tagName === 'TD'; });
        if (ths.length && !tds.length) { headers = cells.map(function (c) { return norm(c.textContent); }); return; }
        if (ths.length && tds.length) {
          cells.forEach(function (c, i) { if (c.tagName === 'TH' && cells[i + 1] && cells[i + 1].tagName === 'TD') { add(norm(c.textContent), val(cells[i + 1])); } });
          return;
        }
        if (headers) { cells.forEach(function (c, i) { if (headers[i]) { add(headers[i], val(c)); } }); }
      });
    });
    function one(k) { return uniq(found[k] || []); }
    var pm = /regarding the problem:\s*(.*?)\s*(?:This was the search|$)/i.exec(text);
    return { benefit: one('benefit type'), program: one('eligibility program type'), payer: one('health plan'), problem: pm ? clean(pm[1]) : '', text: text };
  }

  function evaluate(p) {
    var r = { eligible: '', payer: '', benefit: '', program: '', note: '', sys: false };
    function j(a) { return a.join(' ; '); }
    var notes = [];
    if (p.benefit.length && !p.problem) {
      r.eligible = 'Yes';
      r.benefit = j(p.benefit); r.program = j(p.program); r.payer = j(p.payer);
      if (!p.program.length) { notes.push('Program label not found'); }
      if (p.benefit.length > 1 || p.program.length > 1 || p.payer.length > 1) { notes.push('Multiple coverage values - review'); }
    } else if (p.problem) {
      r.eligible = /not eligible/i.test(p.problem) ? 'No' : 'Check';
      notes.push(cut(p.problem, 160));
    } else if (/not eligible/i.test(p.text)) {
      r.eligible = 'No'; notes.push('Not eligible (no detail message)');
    } else {
      r.eligible = 'Check'; r.sys = true; notes.push('Unrecognized response');
    }
    r.note = notes.join('; ');
    return r;
  }
  function sysErr(msg) { return { eligible: 'Check', payer: '', benefit: '', program: '', note: msg, sys: true }; }

  /* the same request the Submit button sends, made through the bookmark with your own ELT session */
  async function lookup(row, p) {
    if (!row.id) { return { eligible: 'Check', payer: '', benefit: '', program: '', note: 'Missing Medicaid ID', sys: false }; }
    var body = new URLSearchParams();
    body.set('provider_id', p.prov);
    body.set('service_date', p.date);
    body.set('member_id_or_ssn', row.id);
    body.set('member_f_name', row.first);
    body.set('member_l_name', row.last);
    body.set('birthday_date', '');
    var res;
    try { res = await EC.request('fetch', { path: RESULTS_PATH, method: 'POST', body: body.toString() }, 60000); }
    catch (e) { return sysErr('Request failed: ' + (e && e.message ? e.message : e)); }
    if (!res.ok) { return sysErr('HTTP ' + res.status); }
    if (res.redirected && !/\/EligibilityLookupTool\//i.test(res.path)) { return sysErr('Redirected - session may have expired'); }
    try { return evaluate(parseResponse(res.text)); } catch (e) { return sysErr('Parse error: ' + e); }
  }

  /* ===================================================================== screen */
  function say(t, err) { EC.say($('e-msg'), t, err); }

  function renderRow(r) {
    if (!r.tr) {
      r.tr = document.createElement('tr');
      for (var k = 0; k < 8; k++) { r.tr.appendChild(document.createElement('td')); }
      r.tr.children[0].className = 'num';
      $('e-body').appendChild(r.tr);
    }
    var x = r.res || {}, c = r.tr.children;
    c[0].textContent = r.n;
    c[1].textContent = (r.first + ' ' + r.last).trim();
    c[2].textContent = maskId(r.id);
    c[3].textContent = x.eligible || ''; c[3].className = x.eligible ? 'res-' + x.eligible : '';
    c[4].textContent = x.payer || ''; c[5].textContent = x.benefit || '';
    c[6].textContent = x.program || ''; c[7].textContent = x.note || '';
  }
  function keepVisible(tr) {
    var w = $('e-body').closest('.table-wrap');
    if (!tr || !w) { return; }
    var b = tr.offsetTop + tr.offsetHeight + 4;
    if (b > w.scrollTop + w.clientHeight) { w.scrollTop = b - w.clientHeight; }
  }

  function setQNote(r) { if (r.qtr) { r.qtr.lastChild.textContent = r.res ? r.res.note || '' : ''; } }
  function editField(r, k, inp) {
    if (running) { inp.value = r[k]; return; }
    if (k === 'id') { r.id = padId(clean(inp.value).replace(/\s+/g, '')); r.cells[cols.i] = r.id; inp.value = r.id; }
    else {
      var idx = k === 'first' ? cols.f : cols.l, had = HAS_SD.test(r.cells[idx]);   /* keep the (SD) marker in the CSV if the original had it */
      r[k] = stripSD(inp.value); r.cells[idx] = had ? clean(r[k] + ' (SD)') : r[k]; inp.value = r[k];
    }
    renderRow(r);
  }
  function buildQueueRow(r) {
    var tr = document.createElement('tr');
    var num = document.createElement('td'); num.className = 'num'; num.textContent = r.n; tr.appendChild(num);
    [['first', 'First name'], ['last', 'Last name'], ['id', 'Medicaid ID']].forEach(function (p) {
      var td = document.createElement('td'), inp = document.createElement('input');
      inp.type = 'text'; inp.className = 'cell-input'; inp.value = r[p[0]]; inp.autocomplete = 'off'; inp.spellcheck = false;
      inp.setAttribute('aria-label', p[1] + ', row ' + r.n);
      inp.addEventListener('change', function () { editField(r, p[0], inp); });
      td.appendChild(inp); tr.appendChild(td);
    });
    var note = document.createElement('td'); note.className = 'qnote'; tr.appendChild(note);
    r.qtr = tr; setQNote(r);
    return tr;
  }
  function syncQueue() {
    var body = $('e-qbody'), frag = document.createDocumentFragment();
    body.textContent = '';
    rows.forEach(function (r) { r.qtr = null; if (inQueue(r)) { frag.appendChild(buildQueueRow(r)); } });
    body.appendChild(frag);
  }

  function refresh() {
    var n = rows.length;
    function cnt(k) { return rows.filter(function (r) { return r.res && r.res.eligible === k; }).length; }
    var yes = cnt('Yes'), no = cnt('No'), chk = cnt('Check'), unrun = rows.filter(function (r) { return !r.res; }).length, todo = chk + unrun;

    var done = runInfo ? runInfo.done : yes + no, total = runInfo ? runInfo.total : n;
    $('e-bar').style.width = total ? Math.round(100 * done / total) + '%' : '0%';
    $('e-progtext').textContent = runInfo ? 'Looked up ' + done + ' of ' + total + '\u2026' : '';

    var counts = $('e-counts');
    counts.textContent = '';
    if (n) {
      [['Rows', n, 'pill-muted'], ['Yes', yes, 'pill-ok'], ['No', no, 'pill-bad'], ['Check', chk, 'pill-warn'], ['Not run', unrun, 'pill-muted']].forEach(function (p) {
        counts.appendChild(EC.el('span', { class: 'pill ' + p[2], text: p[0] + ': ' + p[1] }));
      });
    }
    $('e-qtitle').textContent = '3 \u00B7 Rows to run / fix' + (n ? ' (' + todo + ')' : '');
    $('e-qwrap').classList.toggle('hidden', !todo);
    $('e-qwrap').style.opacity = running ? '.55' : '';
    $('e-qwrap').style.pointerEvents = running ? 'none' : '';
    $('e-qempty').classList.toggle('hidden', !!todo);
    $('e-qempty').textContent = n ? 'Every row has a Yes or No result. Download your CSV below.' : 'Load your table above to get started.';
    $('e-run').textContent = 'Run lookups' + (todo ? ' (' + todo + ')' : '');
    $('e-run').disabled = running || !todo;
    $('e-stop').disabled = !running;
    $('e-reset').disabled = running || !(yes + no + chk);
    $('e-csv').disabled = !n; $('e-copy').disabled = !n;
    $('e-load').disabled = running;
  }

  async function loadFrom(text) {
    if (rows.some(function (r) { return r.res; }) && !(await EC.confirm($('e-load').parentNode, 'Loading a new table replaces the current results. Continue?', 'Replace results'))) { return; }
    try {
      var out = buildRows(EC.parseDelimited(text));
      header = out.header; rows = out.rows; cols = out.cols;
      $('e-body').textContent = '';
      rows.forEach(renderRow); syncQueue();
      var miss = rows.filter(function (r) { return !r.id; }).length, pad = rows.filter(function (r) { return r.padded; }).length, sd = rows.filter(function (r) { return r.sd; }).length;
      var odd = rows.filter(function (r) { return r.id && !/^\d{10}$/.test(r.id); }).length;
      $('e-loadmsg').textContent = rows.length + ' rows loaded (' + (out.hasHeader ? 'header row found' : 'no header - used First, Last, ID order') + ')'
        + (sd ? ' \u00B7 "(SD)" removed from ' + sd + ' names for lookup' : '')
        + (pad ? ' \u00B7 ' + pad + ' IDs padded to 10 digits' : '')
        + (odd ? ' \u00B7 ' + odd + ' IDs are not 10 digits (sent as-is)' : '')
        + (miss ? ' \u00B7 ' + miss + ' missing an ID' : '');
      say('');
    } catch (e) { $('e-loadmsg').textContent = ''; say(e.message || String(e), true); }
    refresh();
  }

  async function run() {
    if (running) { return; }
    if (!rows.length) { say('Load a table first.', true); return; }
    var prov = clean($('e-prov').value), date = EC.isoToMDY($('e-date').value);
    if (!prov || !date) { say('Provider ID and service date are both required.', true); return; }
    var delay = Math.max(0.5, parseFloat($('e-delay').value) || 1.5);
    var todo = rows.filter(inQueue);
    if (!todo.length) { say('Nothing to run. Every row has a Yes or No result.'); return; }
    running = true; stopFlag = false; runInfo = { done: 0, total: todo.length };
    say('Running\u2026'); refresh();
    var streak = [], stoppedBy = '', hard = false;
    for (var n = 0; n < todo.length; n++) {
      if (stopFlag) { stoppedBy = 'Stopped.'; break; }
      var r = todo[n];
      r.res = await lookup(r, { prov: prov, date: date });
      runInfo.done++;
      renderRow(r); keepVisible(r.tr);
      if (r.res.eligible === 'Check') { setQNote(r); } else if (r.qtr) { r.qtr.remove(); r.qtr = null; }
      refresh();
      if (r.res.sys) { streak.push(r); } else { streak = []; }
      if (streak.length >= 3) {
        var why = uniq(streak.map(function (x) { return x.res.note; }));
        stoppedBy = 'Stopped after 3 unreadable responses in a row. Reason' + (why.length > 1 ? 's' : '') + ': ' + why.map(function (w) { return cut(w, 150); }).join(' | ')
          + '. Those rows are still in the top table with the reason. To retry: refresh ELT, log in if needed, and click Run lookups.';
        hard = true; break;
      }
      if (n < todo.length - 1) { await sleep(delay * 1000 + Math.random() * 400); }
    }
    running = false; runInfo = null; refresh();
    var chk = rows.filter(isCheck).length, unrun = rows.filter(function (x) { return !x.res; }).length, parts = [];
    if (unrun) { parts.push(pl(unrun, 'row') + ' not run yet'); }
    if (chk) { parts.push(pl(chk, 'row') + ' need' + (chk === 1 ? 's' : '') + ' checking'); }
    if (stoppedBy) { say(stoppedBy + (hard || !parts.length ? '' : ' ' + parts.join(', ') + ' - see the top table.'), hard); }
    else if (!parts.length) { say('All rows resolved. Download your CSV.'); }
    else { say('Run finished: ' + parts.join(', ') + '. ' + (chk ? 'Fix the highlighted rows in the top table and click Run lookups again.' : '')); }
  }

  /* ===================================================================== output */
  function toCsv() {
    var lines = [header.concat(OUT_COLS)];
    rows.forEach(function (r) {
      var x = r.res || {};
      lines.push(r.cells.concat([x.eligible || '', x.payer || '', x.benefit || '', x.program || '', x.note || '']));
    });
    return F.csv(lines);
  }
  function downloadCsv() {
    var d = new Date();
    var name = 'ELT_Eligibility_' + d.getFullYear() + '-' + pad2(d.getMonth() + 1) + '-' + pad2(d.getDate()) + '_' + pad2(d.getHours()) + pad2(d.getMinutes()) + '.csv';
    F.download(new Blob(['\uFEFF' + toCsv()], { type: 'text/csv;charset=utf-8' }), name);
    $('e-outmsg').textContent = 'Saved ' + name;
  }
  async function copyCsv() {
    var ok = await EC.copyText(toCsv());
    $('e-outmsg').textContent = ok ? 'CSV copied to clipboard.' : 'Copy failed - use Download CSV.';
  }

  /* ===================================================================== start */
  async function start() {
    if (started) { return; }
    started = true;
    $('e-date').value = EC.mdyToISO(EC.todayMDY());

    /* Service date and Provider ID start with whatever is typed in ELT's own form */
    try {
      var snap = await EC.request('forms', {}, 20000);
      var form = (snap.forms || []).map(function (h) { return new DOMParser().parseFromString('<!doctype html><body>' + h, 'text/html').querySelector('form'); })
        .filter(function (f) { return f && (f.id === 'elt-form' || f.querySelector('[name="member_id_or_ssn"]')); })[0];
      if (form) {
        var pv = form.elements.provider_id, sv = form.elements.service_date;
        if (pv && clean(pv.value)) { $('e-prov').value = clean(pv.value); }
        var iso = sv ? EC.mdyToISO(sv.value) : '';
        if (iso) { $('e-date').value = iso; }
      }
    } catch (e) { /* the fields can be filled in by hand */ }

    $('e-load').addEventListener('click', function () { loadFrom($('e-paste').value); });
    $('e-file-btn').addEventListener('click', function () { $('e-file').click(); });
    $('e-file').addEventListener('change', function (e) {
      var f = e.target.files && e.target.files[0];
      if (!f) { return; }
      var fr = new FileReader();
      fr.onload = function () { $('e-paste').value = String(fr.result); loadFrom(String(fr.result)); };
      fr.readAsText(f);
      e.target.value = '';
    });
    $('e-run').addEventListener('click', run);
    $('e-stop').addEventListener('click', function () { stopFlag = true; say('Stopping after the current lookup\u2026'); });
    $('e-reset').addEventListener('click', async function () {
      if (!(await EC.confirm($('e-reset').parentNode, 'Clear all results and put every row back in the top table?', 'Clear results'))) { return; }
      rows.forEach(function (r) { r.res = null; renderRow(r); });
      syncQueue(); say('Results cleared.'); refresh();
    });
    $('e-csv').addEventListener('click', downloadCsv);
    $('e-copy').addEventListener('click', copyCsv);
    refresh();
  }

  EC.sites.elt = { start: start };
})();
