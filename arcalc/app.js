/* arCalc - Bad Debt Expense calculator. Browser-only. Client names and payers never leave the WellSky page;
   the bookmarklet sends this page only invoice dates and outstanding amounts. */
(function () {
  'use strict';
  var APP_URL = location.origin + location.pathname;
  var EMBEDDED = new URLSearchParams(location.search).get('embed') === '1';
  var BOOKMARKLET_VERSION = 1;
  var DAY = 86400000;
  /* Accrual % per 30-day bucket of invoice age at the end of the as-of month:
     0-30, 31-60, 61-90, ... 331-360, 361+ days. Same as the BD Projection spreadsheet. */
  var ACCRUAL = [0, 0, 0.05, 0.10, 0.20, 0.30, 0.40, 0.50, 0.60, 0.70, 0.80, 0.90, 1.00];
  var MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
  var $ = function (id) { return document.getElementById(id); };
  var state = { parentOrigin: null, connected: false, bmVersion: 0, data: null, running: false };

  /* =====================================================================
     Bookmarklet - this function runs on the WellSky page, NOT in this app.
     It is converted to text with toString(), so it must be self-contained.
     Note: WellSky replaces window.URL on some pages, so this never uses new URL().
     ===================================================================== */
  function arcBookmarklet(APP) {
    if (!/clearcareonline\.com$/i.test(location.hostname)) {
      alert('Open WellSky first, then click arCalc.');
      return;
    }
    if (window.__arcCleanup) { window.__arcCleanup(); }
    var REPORT = '/reports/receivablesgrouped/';
    var anchor = document.createElement('a');
    anchor.href = APP;
    var appOrigin = anchor.protocol + '//' + anchor.host;
    var wrap = document.createElement('div');
    wrap.style.cssText = 'position:fixed;inset:0;z-index:2147483647;background:rgba(11,33,42,.6);display:flex;align-items:center;justify-content:center;padding:2vh 2vw;box-sizing:border-box;';
    var frame = document.createElement('iframe');
    frame.src = APP + (APP.indexOf('?') > -1 ? '&' : '?') + 'embed=1';
    frame.title = 'arCalc';
    frame.style.cssText = 'width:100%;height:100%;max-width:900px;border:0;border-radius:16px;background:#F0F6F8;box-shadow:0 24px 70px rgba(0,0,0,.4);';
    wrap.appendChild(frame);
    document.body.appendChild(wrap);
    var prevOverflow = document.documentElement.style.overflow;
    document.documentElement.style.overflow = 'hidden';
    var busy = false;
    /* Keep-alive: an ordinary read every 10 minutes so WellSky doesn't log out an idle tab. */
    var keepAlive = setInterval(function () {
      if (busy) { return; }
      fetch(location.origin + '/api/reports/recent/data?report_type=standard', {
        credentials: 'include', headers: { 'X-Requested-With': 'XMLHttpRequest' }
      }).catch(function () { });
    }, 600000);
    function post(msg) {
      if (frame.contentWindow) { frame.contentWindow.postMessage(msg, appOrigin); }
    }
    function hello() { post({ type: 'arc-hello', origin: location.origin, version: 1 }); }
    function cleanup() {
      clearInterval(keepAlive);
      window.removeEventListener('message', onMsg);
      document.removeEventListener('keydown', onKey);
      wrap.remove();
      document.documentElement.style.overflow = prevOverflow;
      window.__arcCleanup = null;
    }
    function onKey(e) { if (e.key === 'Escape') { cleanup(); } }
    window.__arcCleanup = cleanup;
    frame.addEventListener('load', hello);
    document.addEventListener('keydown', onKey);
    function sleep(ms) { return new Promise(function (r) { setTimeout(r, ms); }); }
    function progress(text, pct) { post({ type: 'arc-progress', text: text, pct: pct }); }
    function json(t) { try { return JSON.parse(t); } catch (e) { return null; } }
    async function req(method, path, body) {
      var init = { method: method, credentials: 'include', headers: { 'X-Requested-With': 'XMLHttpRequest' } };
      if (body != null) {
        init.body = body;
        init.headers['Content-Type'] = 'application/x-www-form-urlencoded; charset=UTF-8';
      }
      var r = await fetch(location.origin + path, init);
      return { status: r.status, text: await r.text() };
    }
    function money(t) {
      var s = String(t == null ? '' : t).trim();
      if (!s) { return null; }
      var neg = /^\(.*\)$/.test(s) || /^-/.test(s);
      var n = parseFloat(s.replace(/[^0-9.]/g, ''));
      if (isNaN(n)) { return null; }
      return neg ? -n : n;
    }
    function mdy(t) {
      var m = /^(\d{1,2})\/(\d{1,2})\/(\d{4})$/.exec(String(t == null ? '' : t).trim());
      return m ? Date.UTC(+m[3], +m[1] - 1, +m[2]) : null;
    }
    function enc(pairs) {
      return pairs.map(function (p) { return encodeURIComponent(p[0]) + '=' + encodeURIComponent(p[1]); }).join('&');
    }
    async function runReport() {
      var t0 = Date.now();
      progress('Preparing the report...', 3);
      var pg = await req('GET', REPORT);
      if (pg.status !== 200) { throw new Error('The report page returned HTTP ' + pg.status + '. Are you still logged in?'); }
      var doc = new DOMParser().parseFromString(pg.text, 'text/html');
      var form = null;
      Array.prototype.forEach.call(doc.querySelectorAll('form'), function (f) {
        if (!form && f.querySelector('[name=report_type]') && f.querySelector('[name=select_all_ids]')) { form = f; }
      });
      if (!form) { throw new Error('The Receivables report form was not found. WellSky may have changed the page.'); }
      var csrfEl = form.querySelector('[name=csrfmiddlewaretoken]');
      var csrf = csrfEl ? csrfEl.value : '';
      if (!csrf) { throw new Error('WellSky\u2019s security token was not found on the report page.'); }
      var ids = [];
      Array.prototype.forEach.call(form.querySelectorAll('input[type=checkbox][name=clients]'), function (c) {
        if (/^\d+$/.test(c.value)) { ids.push(c.value); }
      });
      if (!ids.length) { throw new Error('No clients were found in the report form.'); }
      /* Same fields the Run Report button sends: all locations, status All, every client. */
      var body = enc([
        ['csrfmiddlewaretoken', csrf], ['report_type', REPORT], ['location', ''],
        ['status', '3'], ['select_all', 'on'], ['return_type', 'html'], ['email', ''],
        ['select_all_ids', JSON.stringify(ids)]
      ]);
      progress('Starting the report in WellSky...', 8);
      var start = await req('POST', REPORT, body);
      var sj = json(start.text);
      if (!sj || !sj.id) {
        var why = sj && sj.errors ? JSON.stringify(sj.errors).slice(0, 200) : 'HTTP ' + start.status;
        throw new Error('WellSky did not start the report: ' + why);
      }
      var id = String(sj.id);
      if (!/^\d+$/.test(id)) { throw new Error('WellSky returned an unexpected report id.'); }
      var gd = json((await req('POST', '/reports/get_data/' + id + '/', body)).text);
      var status = gd ? gd.status : sj.status;
      var waitStart = Date.now();
      while (status === 1) {
        var secs = Math.round((Date.now() - waitStart) / 1000);
        if (secs > 180) { throw new Error('The report is still running after 3 minutes. Try again in a few minutes.'); }
        progress('WellSky is building the report... ' + secs + 's', 10 + Math.min(75, Math.round(secs / 30 * 75)));
        await sleep(2000);
        var pj = json((await req('GET', '/reports/get_data/' + id + '/')).text);
        if (pj) { status = pj.status; }
      }
      if (status !== 2) { throw new Error('The report ended with an unexpected status (' + status + ').'); }
      progress('Reading the report...', 90);
      var disp = await req('GET', '/reports/display/' + id + '/');
      if (disp.status !== 200) { throw new Error('The finished report returned HTTP ' + disp.status + '.'); }
      var rdoc = new DOMParser().parseFromString(disp.text, 'text/html');
      var scope = rdoc.querySelector('#the_report') || rdoc;
      var rows = [], seen = {}, dups = 0, skipped = 0, grand = null;
      Array.prototype.forEach.call(scope.querySelectorAll('table'), function (tb) {
        var trCount = tb.querySelectorAll('tr').length;
        Array.prototype.forEach.call(tb.querySelectorAll('tr'), function (tr) {
          var c = Array.prototype.map.call(tr.children, function (x) { return (x.textContent || '').replace(/\s+/g, ' ').trim(); });
          if (c.length === 8 && mdy(c[3]) !== null) {
            var out = money(c[7]);
            if (out === null) { skipped++; return; }
            if (seen[c[2]]) { dups++; }
            seen[c[2]] = 1;
            rows.push([mdy(c[3]), out]);
          } else if (c.length === 4 && c[0] === '' && /^\$/.test(c[1]) && /^\$/.test(c[3])) {
            if (trCount <= 3) { grand = money(c[3]); }
          } else if (c.join('').trim() !== '' && c[0] !== '' && !/^payer$/i.test(c[0])) {
            skipped++;
          }
        });
      });
      if (!rows.length) { throw new Error('The report finished, but no invoices were found in it.'); }
      progress('Calculating...', 100);
      return { type: 'arc-data', reportId: id, rows: rows, grand: grand, dups: dups, skipped: skipped, seconds: Math.round((Date.now() - t0) / 1000) };
    }
    async function onMsg(e) {
      if (e.origin !== appOrigin || e.source !== frame.contentWindow) { return; }
      var msg = e.data || {};
      if (msg.type === 'arc-ready') { hello(); }
      else if (msg.type === 'arc-close') { cleanup(); }
      else if (msg.type === 'arc-run') {
        if (busy) { return; }
        busy = true;
        try { post(await runReport()); }
        catch (err) { post({ type: 'arc-error', message: String((err && err.message) || err) }); }
        busy = false;
      }
    }
    window.addEventListener('message', onMsg);
  }

  /* =====================================================================
     Calculation
     ===================================================================== */
  function bucketOf(ageDays) {
    if (ageDays <= 30) { return 0; }
    return Math.min(12, Math.floor((ageDays - 1) / 30));
  }
  // rows: [invoiceDateUTC, outstanding]. Ages are measured to the end of the as-of month.
  function badDebtRequired(rows, eomUtc) {
    var bal = [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0], after = 0, totalOutstanding = 0;
    rows.forEach(function (r) {
      var age = Math.round((eomUtc - r[0]) / DAY);
      if (age < 0) { after++; return; }
      bal[bucketOf(age)] += r[1];
      totalOutstanding += r[1];
    });
    var required = 0;
    bal.forEach(function (b, i) { required += b * ACCRUAL[i]; });
    return { required: required, after: after, totalOutstanding: totalOutstanding };
  }

  /* =====================================================================
     Helpers
     ===================================================================== */
  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  }
  function money(n) {
    var cents = Math.round(n * 100);
    var s = (Math.abs(cents) / 100).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
    return (cents < 0 ? '-$' : '$') + s;
  }
  // Returns { value } for a valid amount, { empty: true } for blank, { invalid: true } otherwise.
  function readAmount(raw) {
    var s = String(raw || '').trim();
    if (!s) { return { empty: true, value: 0 }; }
    var neg = /^\(.*\)$/.test(s) || /^-/.test(s) || /^\$\s*-/.test(s);
    var core = s.replace(/^\(|\)$/g, '').replace(/^-/, '').replace(/^\$\s*-?/, '').replace(/,/g, '').trim();
    if (!/^\d+(\.\d+)?$|^\.\d+$/.test(core)) { return { invalid: true, value: 0 }; }
    var n = parseFloat(core);
    return { value: neg ? -n : n };
  }
  function eomOf(ym) { return Date.UTC(ym.y, ym.m + 1, 0); }
  function selectedMonth() {
    var v = $('asOf').value;
    var m = /^(\d{4})-(\d{1,2})$/.exec(v || '');
    var now = new Date();
    return m ? { y: +m[1], m: +m[2] - 1 } : { y: now.getFullYear(), m: now.getMonth() };
  }
  function monthLabel(ym) { return MONTHS[ym.m] + ' ' + ym.y; }
  function fillMonths() {
    var now = new Date();
    var html = '';
    for (var i = 0; i < 13; i++) {
      var d = new Date(now.getFullYear(), now.getMonth() - i, 1);
      var ym = { y: d.getFullYear(), m: d.getMonth() };
      html += '<option value="' + ym.y + '-' + (ym.m + 1) + '">' + esc(monthLabel(ym)) + (i === 0 ? ' (this month)' : '') + '</option>';
    }
    $('asOf').innerHTML = html;
  }
  async function copyText(text) {
    try { await navigator.clipboard.writeText(text); return true; }
    catch (e) {
      var ta = document.createElement('textarea');
      ta.value = text;
      ta.style.cssText = 'position:fixed;left:-9999px;top:0;';
      document.body.appendChild(ta);
      ta.select();
      var ok = false;
      try { ok = document.execCommand('copy'); } catch (e2) { ok = false; }
      ta.remove();
      return ok;
    }
  }
  function bookmarkletCode() {
    return 'javascript:' + encodeURIComponent('(' + arcBookmarklet.toString() + ')(' + JSON.stringify(APP_URL) + ');void 0;');
  }

  /* =====================================================================
     Rendering
     ===================================================================== */
  function render() {
    var ym = selectedMonth();
    var now = new Date();
    var isPast = ym.y * 12 + ym.m < now.getFullYear() * 12 + now.getMonth();
    $('monthNote').textContent = isPast
      ? 'WellSky\u2019s report always shows today\u2019s balances, so an earlier month only leaves out invoices dated after ' + monthLabel(ym) + '.'
      : '';
    $('monthNote').classList.toggle('hidden', !isPast);

    var n = readAmount($('qbN').value), s = readAmount($('qbS').value);
    $('qbN').classList.toggle('invalid', !!n.invalid);
    $('qbS').classList.toggle('invalid', !!s.invalid);
    var bad = [];
    if (n.invalid) { bad.push('SBN'); }
    if (s.invalid) { bad.push('SBS'); }
    $('qbError').textContent = bad.length ? 'Check the ' + bad.join(' and ') + ' amount. Use a number like -732.87.' : '';

    var d = state.data;
    var res = d ? badDebtRequired(d.rows, eomOf(ym)) : null;
    $('rWell').textContent = res ? money(res.required) : '\u2014';
    $('rN').textContent = n.invalid ? '?' : (n.empty ? '\u2014' : money(n.value));
    $('rS').textContent = s.invalid ? '?' : (s.empty ? '\u2014' : money(s.value));

    var ready = res && !n.invalid && !s.invalid;
    $('rTotal').textContent = ready ? money(res.required + n.value + s.value) : '\u2014';
    var note = '';
    if (!res) { note = 'Click Get fresh data to calculate.'; }
    else if (n.invalid || s.invalid) { note = 'Fix the QuickBooks amount to see the total.'; }
    else if (n.empty || s.empty) { note = 'QuickBooks amount not entered yet (counted as $0.00).'; }
    else { note = 'As of the end of ' + monthLabel(ym) + '.'; }
    $('totalNote').textContent = note;
    $('copyResult').disabled = !ready;

    var warn = [];
    if (d) {
      if (d.grand == null) {
        warn.push('WellSky\u2019s grand total was not found in the report, so the invoices could not be double-checked.');
      } else {
        var sum = d.rows.reduce(function (a, r) { return a + r[1]; }, 0);
        if (Math.abs(sum - d.grand) >= 0.005) {
          warn.push('The invoices add up to ' + money(sum) + ', but WellSky\u2019s report total is ' + money(d.grand) + '. Don\u2019t use this result until that is explained.');
        }
      }
      if (d.dups) { warn.push(d.dups + ' invoice number(s) appear more than once in the report.'); }
      if (d.skipped) { warn.push(d.skipped + ' row(s) in the report could not be read and were left out.'); }
    }
    $('warnings').innerHTML = warn.map(function (w) { return '<p>&#9888;&#xFE0F; ' + esc(w) + '</p>'; }).join('');
    $('warnings').classList.toggle('hidden', !warn.length);
    $('sourceNote').textContent = d
      ? 'From WellSky\u2019s Receivables (by Due Date) report run ' + d.ranAt.toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' }) +
        ' (' + d.rows.length.toLocaleString('en-US') + ' invoices). Click Get fresh data again for newer numbers.'
      : '';
  }

  function resultText() {
    var ym = selectedMonth();
    var res = badDebtRequired(state.data.rows, eomOf(ym));
    var n = readAmount($('qbN').value), s = readAmount($('qbS').value);
    return [
      'Bad Debt Expense - as of the end of ' + monthLabel(ym),
      'WellSky Bad Debt Required\t' + money(res.required),
      'SBN QuickBooks\t' + money(n.value),
      'SBS QuickBooks\t' + money(s.value),
      'Total Bad Debt Expense\t' + money(res.required + n.value + s.value)
    ].join('\n');
  }

  /* =====================================================================
     Wiring
     ===================================================================== */
  function wireStandalone() {
    var bm = $('bookmarklet');
    bm.setAttribute('href', bookmarkletCode());
    bm.addEventListener('click', function (e) {
      e.preventDefault();
      $('copyStatus').textContent = 'Drag this button to your bookmarks bar, then click it while you are on a WellSky page.';
    });
    $('copyBookmarklet').addEventListener('click', async function () {
      var ok = await copyText(bookmarkletCode());
      $('copyStatus').textContent = ok ? 'Bookmarklet code copied.' : 'Could not copy automatically. Right-click the button above and copy the link instead.';
    });
  }

  function wireEmbedded() {
    document.body.classList.add('embedded');
    $('setupView').classList.add('hidden');
    ['runView', 'qbView', 'resultView', 'closeBtn'].forEach(function (id) { $(id).classList.remove('hidden'); });
    fillMonths();
    function send(msg) {
      if (state.parentOrigin) { window.parent.postMessage(msg, state.parentOrigin); }
    }
    function setProgress(text, pct) {
      $('progressWrap').classList.remove('hidden');
      $('progressText').textContent = text;
      $('progressBar').style.width = Math.max(0, Math.min(100, pct || 0)) + '%';
    }
    function running(on) {
      state.running = on;
      $('runBtn').disabled = on || !state.connected;
      $('runBtn').textContent = on ? 'Running...' : (state.data ? 'Get fresh data again' : 'Get fresh data');
    }
    window.addEventListener('message', function (e) {
      if (e.source !== window.parent) { return; }
      var msg = e.data || {};
      if (msg.type === 'arc-hello') {
        if (!/^https:\/\/[a-z0-9-]+\.clearcareonline\.com$/i.test(e.origin)) { return; }
        state.parentOrigin = e.origin;
        state.connected = true;
        state.bmVersion = msg.version || 1;
        if (!state.running) {
          $('runStatus').textContent = state.data ? '' : 'Takes about 30 seconds. WellSky adds the run to its Recent Reports list.';
          running(false);
        }
        return;
      }
      if (e.origin !== state.parentOrigin) { return; }
      if (msg.type === 'arc-progress') {
        setProgress(msg.text, msg.pct);
      } else if (msg.type === 'arc-error') {
        running(false);
        $('progressWrap').classList.add('hidden');
        $('runStatus').textContent = 'Error: ' + msg.message;
      } else if (msg.type === 'arc-data') {
        var rows = (Array.isArray(msg.rows) ? msg.rows : []).filter(function (r) {
          return Array.isArray(r) && isFinite(r[0]) && isFinite(r[1]);
        });
        state.data = {
          rows: rows, grand: typeof msg.grand === 'number' ? msg.grand : null,
          dups: msg.dups || 0, skipped: msg.skipped || 0, reportId: msg.reportId, ranAt: new Date()
        };
        running(false);
        $('progressWrap').classList.add('hidden');
        $('runStatus').textContent = 'Done in ' + (msg.seconds || 0) + ' seconds.';
        render();
      }
    });
    $('runBtn').addEventListener('click', function () {
      if (state.running || !state.connected) { return; }
      $('runStatus').textContent = '';
      running(true);
      setProgress('Starting...', 1);
      send({ type: 'arc-run' });
    });
    $('asOf').addEventListener('change', render);
    $('qbN').addEventListener('input', render);
    $('qbS').addEventListener('input', render);
    $('copyResult').addEventListener('click', async function () {
      if (!state.data) { return; }
      var ok = await copyText(resultText());
      $('copyResultStatus').textContent = ok ? 'Result copied.' : 'Could not copy automatically.';
      setTimeout(function () { $('copyResultStatus').textContent = ''; }, 3000);
    });
    $('closeBtn').addEventListener('click', function () { send({ type: 'arc-close' }); });
    render();
    window.parent.postMessage({ type: 'arc-ready' }, '*');
    setTimeout(function () {
      if (!state.connected) {
        $('runStatus').textContent = 'Could not connect to WellSky. Close this window and click the arCalc bookmark again from a WellSky page.';
      }
    }, 6000);
  }

  if (EMBEDDED) { wireEmbedded(); } else { wireStandalone(); }
})();
