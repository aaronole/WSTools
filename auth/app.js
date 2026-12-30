/* billPrep - pre-billing authorization check. Browser-only. No patient or employee data is stored or sent anywhere. */
(function () {
  'use strict';
  var DEFAULT_WELLSKY = 'https://stonebridgesouth.clearcareonline.com';
  var APP_URL = location.origin + location.pathname;
  var EMBEDDED = new URLSearchParams(location.search).get('embed') === '1';
  var TOOL_NAME = 'billPrep';
  var BOOKMARKLET_VERSION = 3;
  /* Pacing for WellSky requests while preparing and applying fixes. */
  var REQUEST_TIMEOUT_MS = 180000;  /* wait up to 3 minutes for any one WellSky answer */
  var READ_TRIES = 3;               /* read-only requests (carelog form, auth lookup) are retried */
  var PREPARE_POOL = 2;             /* carelogs loaded at the same time while preparing */
  var STEP_GAP_MS = 1000;           /* pause between the check, the save and the reload of one carelog */
  var CARELOG_GAP_MS = 2000;        /* pause between carelogs */
  var LATE_SAVE_WAIT_MS = 20000;    /* if WellSky doesn't answer a save, wait this long before re-reading the carelog */
  /* Aide auths: picked automatically for Missing Auth when exactly one of several auths matches. */
  var AIDE_AUTH = /HHA|PCS|Respite/i;
  var $ = function (id) { return document.getElementById(id); };
  var state = {
    report: null,
    selectedRN: new Set(),
    rnTagged: {},
    wellskyOrigin: DEFAULT_WELLSKY,
    parentOrigin: null,
    connected: false,
    bmVersion: 0,
    fixes: null,
    preparing: false,
    applying: false,
    stopRequested: false,
    log: []
  };
  /* =====================================================================
     Bookmarklet - this function runs on the WellSky page, NOT in this app.
     It is converted to text with toString(), so it must be self-contained.
     ===================================================================== */
  function sbarBookmarklet(APP) {
    if (!/clearcareonline\.com$/i.test(location.hostname)) {
      alert('Open WellSky first, then click billPrep.');
      return;
    }
    if (window.__sbarCleanup) { window.__sbarCleanup(); }
    /* WellSky replaces the global URL on some pages, so parse with a link element. */
    var parser = document.createElement('a');
    parser.href = APP;
    var appOrigin = parser.protocol + '//' + parser.host;
    var RN_TAG = '386803';
    var KEEPALIVE_MS = 8 * 60 * 1000;
    var wrap = document.createElement('div');
    wrap.style.cssText = 'position:fixed;inset:0;z-index:2147483647;background:rgba(11,33,42,.6);display:flex;align-items:center;justify-content:center;padding:2vh 2vw;box-sizing:border-box;';
    var frame = document.createElement('iframe');
    frame.src = APP + (APP.indexOf('?') > -1 ? '&' : '?') + 'embed=1';
    frame.title = 'billPrep';
    frame.style.cssText = 'width:100%;height:100%;max-width:1400px;border:0;border-radius:16px;background:#F0F6F8;box-shadow:0 24px 70px rgba(0,0,0,.4);';
    wrap.appendChild(frame);
    document.body.appendChild(wrap);
    var prevOverflow = document.documentElement.style.overflow;
    document.documentElement.style.overflow = 'hidden';
    var prevTitle = document.title;
    document.title = 'billPrep';
    var lastActivity = Date.now();
    function post(msg) {
      if (frame.contentWindow) { frame.contentWindow.postMessage(msg, appOrigin); }
    }
    function hello() { post({ type: 'sbar-hello', origin: location.origin, version: 3 }); }
    /* Keep-alive: an ordinary read at least every 8 minutes, even in a background tab. */
    async function keepAlive() {
      lastActivity = Date.now();
      try {
        await fetch(location.origin + '/search/profiles?q=zzzz&_=' + Date.now(), {
          credentials: 'include',
          headers: { 'Accept': 'application/json, text/javascript, */*; q=0.01', 'X-Requested-With': 'XMLHttpRequest' }
        });
      } catch (e) { }
    }
    var pingTimer = setInterval(function () {
      if (Date.now() - lastActivity >= KEEPALIVE_MS - 5000) { keepAlive(); }
    }, 60000);
    function onVisible() { if (!document.hidden && Date.now() - lastActivity > KEEPALIVE_MS) { keepAlive(); } }
    document.addEventListener('visibilitychange', onVisible);
    function cleanup() {
      clearInterval(pingTimer);
      document.removeEventListener('visibilitychange', onVisible);
      window.removeEventListener('message', onMsg);
      document.removeEventListener('keydown', onKey);
      wrap.remove();
      document.documentElement.style.overflow = prevOverflow;
      document.title = prevTitle;
      window.__sbarCleanup = null;
    }
    function onKey(e) { if (e.key === 'Escape') { cleanup(); } }
    window.__sbarCleanup = cleanup;
    frame.addEventListener('load', hello);
    document.addEventListener('keydown', onKey);
    function sleep(ms) { return new Promise(function (r) { setTimeout(r, ms); }); }
    function progress(text, pct) { post({ type: 'sbar-progress', text: text, pct: pct }); }
    async function pool(items, size, fn) {
      var next = 0;
      var workers = [];
      for (var w = 0; w < Math.min(size, items.length); w++) {
        workers.push((async function () {
          while (next < items.length) { var k = next++; await fn(items[k], k); }
        })());
      }
      await Promise.all(workers);
    }
    function textOf(html) {
      var t = document.createElement('textarea');
      t.innerHTML = String(html || '').replace(/<[^>]*>/g, ' ');
      return t.value.replace(/\s+/g, ' ').trim();
    }
    /* Caregivers with WellSky's RN tag (active list). Only IDs and names are passed to the tool. */
    async function rnTagList(origin) {
      var cols = ['caregiver', 'rating', 'email', 'mobile', 'location', 'home', 'city', 'work', 'job', 'clients',
        'eligible-to-rehire', 'deactivation-reason', 'care-manager', 'profile-id', 'careacademy-status'];
      var p = new URLSearchParams();
      p.append('sEcho', '1');
      p.append('iColumns', String(cols.length));
      p.append('sColumns', '');
      p.append('iDisplayStart', '0');
      p.append('iDisplayLength', '-1');
      cols.forEach(function (c, i) { p.append('mDataProp_' + i, c); });
      p.append('sSearch', '');
      p.append('bRegex', 'false');
      cols.forEach(function (c, i) {
        p.append('sSearch_' + i, '');
        p.append('bRegex_' + i, 'false');
        p.append('bSearchable_' + i, 'true');
        p.append('bSortable_' + i, 'true');
      });
      p.append('iSortCol_0', '0');
      p.append('sSortDir_0', 'asc');
      p.append('iSortingCols', '1');
      p.append('status_filter', '');
      p.append('tags_filter', RN_TAG);
      p.append('employment_screening_filter', '');
      p.append('column_filters', '');
      p.append('_', String(Date.now()));
      var r = await fetch(origin + '/caregivers/json?' + p.toString(), {
        credentials: 'include',
        headers: { 'Accept': 'application/json, text/javascript, */*; q=0.01', 'X-Requested-With': 'XMLHttpRequest' }
      });
      if (!r.ok) { throw new Error('HTTP ' + r.status); }
      var j = await r.json();
      if (!j || !Array.isArray(j.aaData)) { throw new Error('unexpected answer'); }
      return j.aaData.map(function (row) {
        var html = String(row.caregiver || '');
        var cg = (html.match(/\/caregivers\/(\d+)/) || [])[1] || '';
        var pid = String(row['profile-id'] || (html.match(/data-profile_id="(\d+)"/) || [])[1] || '');
        return { pid: /^\d+$/.test(pid) ? pid : '', cg: cg, name: textOf(html) };
      });
    }
    async function collect(from, to) {
      var origin = location.origin;
      progress('Loading the client list from Billing...', 2);
      var page = await fetch(origin + '/accounting/billing/', { credentials: 'include' });
      if (!page.ok) { throw new Error('The Billing page returned HTTP ' + page.status + '.'); }
      var pageHtml = await page.text();
      var ids = [];
      var re = /new PatientGroup\('(\d+)'/g, m;
      while ((m = re.exec(pageHtml))) { if (ids.indexOf(m[1]) < 0) { ids.push(m[1]); } }
      if (!ids.length) { throw new Error('No clients were found on the Billing page. Make sure you are logged in to WellSky.'); }
      var batches = [];
      for (var i = 0; i < ids.length; i += 12) { batches.push(ids.slice(i, i + 12)); }
      async function getBatch(batch) {
        var p = new URLSearchParams();
        p.append('from_date', from);
        p.append('to_date', to);
        p.append('billing_type', '');
        batch.forEach(function (id) { p.append('ids[]', id); });
        p.append('filter_by_clients', 'false');
        p.append('_', String(Date.now()));
        var r = await fetch(origin + '/accounting/billing/patient/?' + p.toString(), {
          credentials: 'include',
          headers: { 'Accept': 'application/json, text/javascript, */*; q=0.01', 'X-Requested-With': 'XMLHttpRequest' }
        });
        if (!r.ok) { throw new Error('HTTP ' + r.status); }
        var ct = r.headers.get('content-type') || '';
        if (ct.indexOf('json') < 0) { throw new Error('WellSky did not return report data. Are you still logged in?'); }
        var j = await r.json();
        if (j.success === false) { throw new Error((j.errors || []).join('; ') || 'WellSky reported an error.'); }
        return j;
      }
      var groups = {};
      var pendingCarelogs = [];
      var pendingItems = [];
      var done = 0;
      await pool(batches, 4, async function (batch) {
        var attempt = 0, j = null, lastErr = null;
        while (attempt < 4) {
          attempt++;
          try {
            j = await getBatch(batch);
            lastErr = null;
            (j.groups || []).forEach(function (g) { groups[g.id] = g.table_html || ''; });
            if (!(j.pending_carelogs_ids || []).length && !(j.pending_items_ids || []).length) { break; }
          } catch (err) {
            lastErr = err;
          }
          await sleep(1500 * attempt);
        }
        if (lastErr) { throw lastErr; }
        if (j) {
          (j.pending_carelogs_ids || []).forEach(function (x) { pendingCarelogs.push(String(x)); });
          (j.pending_items_ids || []).forEach(function (x) { pendingItems.push(String(x)); });
        }
        done++;
        progress('Loading carelogs: ' + done + ' of ' + batches.length + ' client batches', 5 + Math.round(55 * done / batches.length));
      });
      var htmls = Object.keys(groups).map(function (k) { return groups[k]; }).filter(function (h) { return h.indexOf('carelog_') > -1; });
      var urls = [];
      var ure = /data-ptip-url="([^"]+)"/g;
      htmls.forEach(function (h) {
        var mm;
        while ((mm = ure.exec(h))) { if (urls.indexOf(mm[1]) < 0) { urls.push(mm[1]); } }
      });
      var auths = {};
      var failed = 0;
      var adone = 0;
      await pool(urls, 6, async function (u) {
        var text = '';
        for (var a = 0; a < 3 && !text; a++) {
          try {
            var r = await fetch(origin + u + (u.indexOf('?') > -1 ? '&' : '?') + '_=' + Date.now(), {
              credentials: 'include',
              headers: { 'Accept': 'text/html, */*; q=0.01', 'X-Requested-With': 'XMLHttpRequest' }
            });
            if (r.ok) {
              var t = await r.text();
              if (!/<html|<form|<body/i.test(t)) { text = t; }
            }
          } catch (e) { }
          if (!text) { await sleep(800); }
        }
        if (text) { auths[u] = text; } else { failed++; }
        adone++;
        if (adone % 10 === 0 || adone === urls.length) {
          progress('Loading auth details: ' + adone + ' of ' + urls.length, 60 + Math.round(36 * adone / urls.length));
        }
      });
      progress('Loading the RN tag...', 97);
      var rnTag = { ok: false, list: [], error: '' };
      for (var t = 0; t < 2 && !rnTag.ok; t++) {
        try { rnTag.list = await rnTagList(origin); rnTag.ok = true; rnTag.error = ''; }
        catch (e) { rnTag.error = String((e && e.message) || e); await sleep(1500); }
      }
      progress('Building report...', 100);
      lastActivity = Date.now();
      return {
        groups: htmls, auths: auths, failedAuths: failed,
        pendingCarelogs: pendingCarelogs, pendingItems: pendingItems,
        rnTag: rnTag,
        from: from, to: to, origin: origin
      };
    }
    async function onMsg(e) {
      if (e.origin !== appOrigin || e.source !== frame.contentWindow) { return; }
      var msg = e.data || {};
      if (msg.type === 'sbar-ready') { hello(); }
      else if (msg.type === 'sbar-close') { cleanup(); }
      else if (msg.type === 'sbar-run') {
        try {
          var data = await collect(msg.from, msg.to);
          data.type = 'sbar-data';
          post(data);
        } catch (err) {
          post({ type: 'sbar-error', message: String((err && err.message) || err) });
        }
      }
      else if (msg.type === 'sbar-request') {
        var out = { type: 'sbar-response', id: msg.id };
        try {
          var method = msg.method === 'POST' ? 'POST' : 'GET';
          var path = String(msg.path || '');
          var allowed = method === 'GET'
            ? (/^\/carelogs\/edit-carelog\/\d+\/\?_=\d+$/.test(path) ||
               /^\/scheduling\/client-rate-info\/\d+\/\?_from=[^&#]+&_to=[^&#]+&carelog=\d+$/.test(path))
            : /^\/carelogs\/edit-carelog\/\d+\/$/.test(path);
          if (!allowed) { throw new Error('Blocked request: ' + path); }
          var headers = { 'Accept': 'application/json, text/javascript, */*; q=0.01', 'X-Requested-With': 'XMLHttpRequest' };
          var init = { method: method, credentials: 'include', headers: headers };
          if (method === 'POST') {
            headers['Content-Type'] = 'application/x-www-form-urlencoded; charset=UTF-8';
            headers['X-CSRFToken'] = String(msg.csrf || '');
            init.body = String(msg.body || '');
          }
          lastActivity = Date.now();
          var resp = await fetch(location.origin + path, init);
          var text = await resp.text();
          try {
            var parsed = JSON.parse(text);
            if (parsed && typeof parsed === 'object' && 'firebase_token' in parsed) {
              delete parsed.firebase_token;
              text = JSON.stringify(parsed);
            }
          } catch (x) { }
          out.status = resp.status;
          out.text = text;
        } catch (err2) {
          out.error = String((err2 && err2.message) || err2);
        }
        post(out);
      }
    }
    window.addEventListener('message', onMsg);
  }
  /* =====================================================================
     Manual-fallback copy helper (paste into the console on the Billing page)
     ===================================================================== */
  function sbarCopyHelper() {
    (async function () {
      var cells = Array.prototype.slice.call(document.querySelectorAll('td.auth[data-ptip-url]'));
      var urls = [];
      cells.forEach(function (c) { var u = c.getAttribute('data-ptip-url'); if (urls.indexOf(u) < 0) { urls.push(u); } });
      var map = {}, next = 0, done = 0;
      console.log('Fetching details for ' + urls.length + ' auths...');
      async function worker() {
        while (next < urls.length) {
          var u = urls[next++];
          try {
            var r = await fetch(u, { credentials: 'include', headers: { 'X-Requested-With': 'XMLHttpRequest' } });
            map[u] = r.ok ? await r.text() : '';
          } catch (e) { map[u] = ''; }
          done++;
          if (done % 25 === 0) { console.log('Auth details: ' + done + ' / ' + urls.length); }
        }
      }
      await Promise.all([worker(), worker(), worker(), worker(), worker(), worker()]);
      cells.forEach(function (c) { c.setAttribute('data-sbar-auth', map[c.getAttribute('data-ptip-url')] || ''); });
      var html = Array.prototype.map.call(document.querySelectorAll('table.group'), function (t) { return t.outerHTML; }).join('\n');
      var b = document.createElement('button');
      b.textContent = 'Copy report HTML';
      b.style.cssText = 'position:fixed;top:16px;right:16px;z-index:2147483647;padding:14px 20px;background:#1C5063;color:#fff;border:0;border-radius:10px;font:600 15px system-ui,sans-serif;cursor:pointer;box-shadow:0 6px 20px rgba(0,0,0,.3);';
      b.onclick = async function () {
        try { await navigator.clipboard.writeText(html); b.textContent = 'Copied! Paste it into billPrep'; }
        catch (e) { b.textContent = 'Copy failed - click again'; return; }
        setTimeout(function () { b.remove(); }, 2500);
      };
      document.body.appendChild(b);
      console.log('Done - click the blue button at the top right of the page.');
    })();
  }
  /* =====================================================================
     Dates
     ===================================================================== */
  function pad(n) { return (n < 10 ? '0' : '') + n; }
  function toISO(d) { return d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate()); }
  function fromISO(s) {
    var m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(s || '');
    return m ? new Date(+m[1], +m[2] - 1, +m[3]) : null;
  }
  function isoToWellSky(s) { var d = fromISO(s); return d ? pad(d.getMonth() + 1) + '/' + pad(d.getDate()) + '/' + d.getFullYear() : ''; }
  function fmt(d) { return d ? pad(d.getMonth() + 1) + '/' + pad(d.getDate()) + '/' + d.getFullYear() : ''; }
  function parseMDY(s) {
    var m = /^(\d{1,2})\/(\d{1,2})\/(\d{2,4})$/.exec((s || '').trim());
    if (!m) { return null; }
    var y = +m[3]; if (y < 100) { y += 2000; }
    return new Date(y, +m[1] - 1, +m[2]);
  }
  // Previous full Sunday-Saturday week.
  function previousWeek() {
    var today = new Date();
    today.setHours(0, 0, 0, 0);
    var start = new Date(today);
    start.setDate(today.getDate() - today.getDay() - 7);
    var end = new Date(start);
    end.setDate(start.getDate() + 6);
    return { from: toISO(start), to: toISO(end) };
  }
  function setDefaultDates(fromId, toId) {
    var w = previousWeek();
    $(fromId).value = w.from;
    $(toId).value = w.to;
  }
  function readRange(fromId, toId) {
    var f = $(fromId).value, t = $(toId).value;
    var fd = fromISO(f), td = fromISO(t);
    if (!fd || !td) { return { error: 'Pick both a From and a To date.' }; }
    if (fd > td) { return { error: 'The From date must be on or before the To date.' }; }
    return { from: fd, to: td, fromIso: f, toIso: t };
  }
  // Carelog dates have no year (e.g. "12/14"), so infer it from the report range.
  function carelogDate(month, day, range) {
    var years = [range.from.getFullYear(), range.to.getFullYear()];
    var best = null, bestDist = Infinity;
    years.forEach(function (y) {
      var d = new Date(y, month - 1, day);
      var dist = d < range.from ? range.from - d : (d > range.to ? d - range.to : 0);
      if (dist < bestDist) { best = d; bestDist = dist; }
    });
    return best;
  }
  /* =====================================================================
     Parsing
     ===================================================================== */
  function clean(s) { return (s || '').replace(/\s+/g, ' ').trim(); }
  function num(s) { var n = parseFloat(clean(s).replace(/[^0-9.\-]/g, '')); return isFinite(n) ? n : 0; }
  function parseAuth(raw) {
    if (!raw || !raw.trim()) { return null; }
    var doc = new DOMParser().parseFromString('<div>' + raw.replace(/<br\s*\/?>/gi, '\n') + '</div>', 'text/html');
    var lines = (doc.body.textContent || '').split('\n').map(clean).filter(Boolean);
    var text = lines.join('\n');
    var info = { number: '', from: null, to: null, payer: '', rate: '' };
    var m;
    if ((m = /Auth\s*#\s*(\S+)/i.exec(text))) { info.number = m[1]; }
    if ((m = /from\s+(\d{1,2}\/\d{1,2}\/\d{2,4})\s*-\s*(\d{1,2}\/\d{1,2}\/\d{2,4})/i.exec(text))) {
      info.from = parseMDY(m[1]);
      info.to = parseMDY(m[2]);
    }
    lines.forEach(function (l) {
      var x;
      if ((x = /^Paid by\s+(.+)$/i.exec(l))) { info.payer = x[1]; }
      if ((x = /^At a rate of\s+(.+)$/i.exec(l))) { info.rate = x[1]; }
    });
    if (!info.number && !info.from && !info.rate) { return null; }
    return info;
  }
  function parseTables(tables, authLookup, range) {
    var rows = [];
    var stats = { authMissingDetails: 0, notBillable: 0 };
    Array.prototype.forEach.call(tables, function (table) {
      var titleEl = table.querySelector('.group-title');
      var clientName = titleEl ? clean(titleEl.textContent) : '';
      var link = table.querySelector('tr.title a[href*="/clients/"]') || table.querySelector('a[href*="/clients/"]');
      var cm = link ? /\/clients\/(\d+)/.exec(link.getAttribute('href')) : null;
      var clientId = cm ? cm[1] : '';
      Array.prototype.forEach.call(table.querySelectorAll('tr.carelog'), function (tr) {
        var idm = /carelog_(\d+)/.exec(tr.className);
        var notBillable = tr.classList.contains('not-billable');
        if (notBillable) { stats.notBillable++; }
        var cgLink = tr.querySelector('td.name a[href*="/profile/"]');
        var cgm = cgLink ? /\/profile\/(\d+)/.exec(cgLink.getAttribute('href') || '') : null;
        var dateText = clean((tr.querySelector('td.date') || {}).textContent);
        var dm = /^(\d{1,2})\/(\d{1,2})\s*(.*)$/.exec(dateText);
        var reg = num((tr.querySelector('td.regular') || {}).textContent);
        var ot = num((tr.querySelector('td.ot') || {}).textContent);
        var dot = num((tr.querySelector('td.dot') || {}).textContent);
        var authTd = tr.querySelector('td.auth');
        var authUrl = authTd ? authTd.getAttribute('data-ptip-url') : null;
        var auth = authUrl ? parseAuth(authLookup(authTd, authUrl)) : null;
        if (authUrl && !auth) { stats.authMissingDetails++; }
        rows.push({
          clientName: clientName,
          clientId: clientId,
          caregiver: cgLink ? clean(cgLink.textContent) : '(no caregiver)',
          cgId: cgm ? cgm[1] : '',
          carelogId: idm ? idm[1] : '',
          notBillable: notBillable,
          date: dm ? carelogDate(+dm[1], +dm[2], range) : null,
          time: dm ? dm[3] : dateText,
          hours: Math.round((reg + ot + dot) * 10000) / 10000,
          hasAuth: !!authUrl,
          auth: auth,
          authShort: authTd ? clean(authTd.textContent) : '',
          rateCell: clean((tr.querySelector('td.rate') || {}).textContent)
        });
      });
    });
    return { rows: rows, stats: stats };
  }
  /* =====================================================================
     Checks
     ===================================================================== */
  function isRN(r) { return !!(r.auth && /EVAL|T1001/i.test(r.auth.rate)); }
  function isOutside(r) {
    if (!r.auth || !r.auth.from || !r.auth.to || !r.date) { return false; }
    return r.date < r.auth.from || r.date > r.auth.to;
  }
  function isMissing(r) { return !r.hasAuth && !r.notBillable; }
  function partialIssue(r) {
    if (!r.auth) { return null; }
    var svc = r.auth.rate + ' ' + r.auth.payer;
    var h = r.hours;
    if (/S9122/i.test(svc)) {
      return Math.abs(h - Math.round(h)) > 1e-6 ? 'Must be whole hours' : null;
    }
    if (/T1019/i.test(svc) || /\bVA\b/i.test(svc)) {
      return Math.abs(h * 4 - Math.round(h * 4)) > 1e-6 ? 'Must be in 0.25-hour units' : null;
    }
    return null;
  }
  function byClientDate(a, b) {
    return a.clientName.localeCompare(b.clientName) || ((a.date || 0) - (b.date || 0)) || a.caregiver.localeCompare(b.caregiver);
  }
  function buildReport(parsed, meta) {
    var rows = parsed.rows;
    var rn = rows.filter(isRN).sort(byClientDate);
    var outside = rows.filter(isOutside).sort(byClientDate);
    var missing = rows.filter(isMissing).sort(byClientDate);
    var partial = rows.filter(function (r) { return partialIssue(r); }).sort(byClientDate);
    partial.forEach(function (r) { r.issue = partialIssue(r); });
    return { rows: rows, rn: rn, outside: outside, missing: missing, partial: partial, stats: parsed.stats, meta: meta };
  }
  /* RN tag: caregivers WITHOUT WellSky's RN tag start out selected for correction on the RN tab. */
  function nameKey(s) { return clean(s).toLowerCase(); }
  function applyRnDefaults(rep) {
    state.selectedRN = new Set();
    state.rnTagged = {};
    var tag = rep.meta.rnTag;
    if (!tag || !tag.ok) { return; }
    var ids = {}, names = {};
    (tag.list || []).forEach(function (c) {
      if (c.pid) { ids[c.pid] = 1; }
      if (c.cg) { ids[c.cg] = 1; }
      var n = clean(c.name);
      if (!n) { return; }
      names[nameKey(n)] = 1;
      var parts = n.split(',');
      if (parts.length > 1) { names[nameKey(clean(parts.slice(1).join(',')) + ' ' + clean(parts[0]))] = 1; }
    });
    var seen = {};
    rep.rn.forEach(function (r) {
      if (seen[r.caregiver]) { return; }
      seen[r.caregiver] = 1;
      if (r.caregiver === '(no caregiver)') { return; }
      if ((r.cgId && ids[r.cgId]) || names[nameKey(r.caregiver)]) { state.rnTagged[r.caregiver] = true; }
      else { state.selectedRN.add(r.caregiver); }
    });
  }
  /* =====================================================================
     Rendering
     ===================================================================== */
  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  }
  function hrs(h) { return (Math.round(h * 100) / 100).toString(); }
  function authCell(r) { return r.auth ? (r.auth.number ? '#' + r.auth.number : r.authShort) : r.authShort; }
  function authRange(r) { return r.auth && r.auth.from ? fmt(r.auth.from) + ' &ndash; ' + fmt(r.auth.to) : ''; }
  function table(rows, kind) {
    if (!rows.length) { return '<div class="empty">No carelogs found for this check. &#x1F389;</div>'; }
    var head = ['Client', 'Caregiver', 'Date', 'Time', 'Hours'];
    if (kind === 'missing') { head.push('Rate'); }
    else { head.push('Auth', 'Auth Dates', 'Rate / Service'); }
    if (kind === 'partial') { head.push('Issue'); }
    var body = rows.map(function (r) {
      var cells = [
        esc(r.clientName),
        esc(r.caregiver) + (kind === 'rn' && state.rnTagged[r.caregiver] ? ' <span class="muted">(RN)</span>' : ''),
        '<span class="' + (kind === 'outside' ? 'flag' : '') + '">' + esc(fmt(r.date)) + '</span>',
        esc(r.time),
        '<span class="' + (kind === 'partial' ? 'flag' : '') + '">' + esc(hrs(r.hours)) + '</span>'
      ];
      if (kind === 'missing') {
        cells.push(esc(r.rateCell));
      } else {
        cells.push(esc(authCell(r)), authRange(r), esc(r.auth ? r.auth.rate : r.rateCell));
      }
      if (kind === 'partial') { cells.push('<span class="pill">' + esc(r.issue) + '</span>'); }
      return '<tr>' + cells.map(function (c, i) { return '<td' + (i === 2 || i === 4 || i === 6 ? ' class="nowrap"' : '') + '>' + c + '</td>'; }).join('') + '</tr>';
    }).join('');
    return '<table class="report"><thead><tr>' + head.map(function (h) { return '<th>' + h + '</th>'; }).join('') +
      '</tr></thead><tbody>' + body + '</tbody></table>';
  }
  function rnFiltered() {
    var rep = state.report;
    if (!state.selectedRN.size) { return rep.rn; }
    return rep.rn.filter(function (r) { return state.selectedRN.has(r.caregiver); });
  }
  function renderRN() {
    var rep = state.report;
    var counts = {};
    rep.rn.forEach(function (r) { counts[r.caregiver] = (counts[r.caregiver] || 0) + 1; });
    var names = Object.keys(counts).sort();
    var html = '<button type="button" class="chip' + (state.selectedRN.size ? '' : ' active') + '" data-cg="" aria-pressed="' + !state.selectedRN.size + '">All<span class="n">' + rep.rn.length + '</span></button>';
    html += names.map(function (n) {
      var on = state.selectedRN.has(n);
      return '<button type="button" class="chip' + (on ? ' active' : '') + '" data-cg="' + esc(n) + '" aria-pressed="' + on + '">' +
        esc(n) + (state.rnTagged[n] ? ' (RN)' : '') + '<span class="n">' + counts[n] + '</span></button>';
    }).join('');
    $('rnChips').innerHTML = names.length ? html : '';
    $('table-rn').innerHTML = table(rnFiltered(), 'rn');
    updateOpenButton();
  }
  function problemClients() {
    var rep = state.report;
    var list = rep.missing.concat(rep.outside, rep.partial, state.selectedRN.size ? rnFiltered() : []);
    var seen = {}, ids = [];
    list.forEach(function (r) { if (r.clientId && !seen[r.clientId]) { seen[r.clientId] = 1; ids.push(r.clientId); } });
    return ids;
  }
  function updateOpenButton() {
    var n = problemClients().length;
    $('openClients').textContent = 'Open client profiles (' + n + ')';
    $('openClients').disabled = n === 0;
  }
  function showTab(name) {
    Array.prototype.forEach.call(document.querySelectorAll('.tab'), function (t) {
      var on = t.getAttribute('data-tab') === name;
      t.classList.toggle('active', on);
      t.setAttribute('aria-selected', on);
    });
    ['rn', 'outside', 'missing', 'partial', 'fix'].forEach(function (k) { $('panel-' + k).classList.toggle('hidden', k !== name); });
  }
  function pendingWarning(rep) {
    var ids = rep.meta.pendingCarelogs || [];
    var items = rep.meta.pendingItems || [];
    var out = [];
    if (ids.length) {
      var byId = {};
      rep.rows.forEach(function (r) { byId[r.carelogId] = r; });
      var links = ids.map(function (id) {
        var r = byId[id];
        if (r && r.clientId) {
          var label = r.clientName + ' \u2013 ' + r.caregiver + ' \u2013 ' + fmt(r.date);
          return '<a href="' + esc(state.wellskyOrigin + '/clients/' + r.clientId + '/') + '" target="_blank" rel="noopener">' + esc(label) + '</a>';
        }
        return esc('Carelog ' + id);
      });
      out.push('WellSky still lists ' + ids.length + ' carelog(s) as pending after several retries. They are usually carelogs WellSky can\u2019t finish calculating (for example a rate or pay setup problem), so re-running won\u2019t clear them. Open and check: ' + links.join(', '));
    }
    if (items.length) {
      out.push('WellSky still lists ' + items.length + ' expense/mileage item(s) as pending. These aren\u2019t carelogs and don\u2019t affect this report.');
    }
    return out;
  }
  function rnTagNote(rep) {
    var tag = rep.meta.rnTag;
    if (!rep.rn.length || !tag || !tag.ok) { return ''; }
    var names = {};
    rep.rn.forEach(function (r) { if (r.caregiver !== '(no caregiver)') { names[r.caregiver] = 1; } });
    var total = Object.keys(names).length;
    var tagged = Object.keys(state.rnTagged).length;
    return state.selectedRN.size + ' of ' + total + ' caregiver' + (total === 1 ? '' : 's') +
      ' on RN carelogs don\u2019t have WellSky\u2019s RN tag, so they start out selected.' +
      (tagged ? ' ' + tagged + ' with the RN tag show \u201C(RN)\u201D and start unselected.' : '');
  }
  function renderReport(rep) {
    state.report = rep;
    applyRnDefaults(rep);
    state.fixes = null;
    state.log = [];
    $('reportView').classList.remove('hidden');
    $('reportTitle').textContent = 'Report: ' + fmt(rep.meta.from) + ' \u2013 ' + fmt(rep.meta.to);
    $('reportSummary').textContent = rep.rows.length + ' carelogs reviewed' +
      (rep.stats.notBillable ? ' (' + rep.stats.notBillable + ' non-billable skipped for Missing Auth)' : '');
    $('openStatus').textContent = '';
    $('count-rn').textContent = rep.rn.length;
    $('count-outside').textContent = rep.outside.length;
    $('count-missing').textContent = rep.missing.length;
    $('count-partial').textContent = rep.partial.length;
    $('table-outside').innerHTML = table(rep.outside, 'outside');
    $('table-missing').innerHTML = table(rep.missing, 'missing');
    $('table-partial').innerHTML = table(rep.partial, 'partial');
    renderRN();
    $('rnTagNote').textContent = rnTagNote(rep);
    $('fixStatus').textContent = '';
    $('confirmBar').classList.add('hidden');
    $('logWrap').classList.add('hidden');
    $('changeLog').value = '';
    renderFix();
    var warnHtml = pendingWarning(rep);
    var warn = [];
    if (rep.meta.failedAuths) { warn.push(rep.meta.failedAuths + ' auth detail request(s) failed.'); }
    if (rep.stats.authMissingDetails) { warn.push(rep.stats.authMissingDetails + ' carelog(s) have an auth but no readable auth details, so they could not be checked for RN, Outside Range, or Partial Units.'); }
    if (rep.meta.rnTag && !rep.meta.rnTag.ok && rep.rn.length) { warn.push('The RN tag could not be loaded from WellSky (' + rep.meta.rnTag.error + '), so no caregivers are pre-selected on RN Carelogs. Select the non-nurses yourself.'); }
    if (!rep.rows.length) { warn.push('No carelogs were found for this date range.'); }
    var all = warnHtml.concat(warn.map(esc));
    $('warnings').innerHTML = all.map(function (w) { return '<p>&#9888;&#xFE0F; ' + w + '</p>'; }).join('');
    $('warnings').classList.toggle('hidden', !all.length);
    showTab('rn');
    $('reportView').scrollIntoView({ behavior: 'smooth', block: 'start' });
  }
  /* =====================================================================
     WellSky requests (sent through the bookmarklet in the WellSky tab)
     ===================================================================== */
  var pendingReqs = {};
  var reqSeq = 0;
  function wsRequest(method, path, body, csrf) {
    return new Promise(function (resolve, reject) {
      if (!state.parentOrigin) { reject(new Error('Not connected to WellSky.')); return; }
      var id = 'r' + (++reqSeq) + '_' + Date.now();
      var timer = setTimeout(function () {
        delete pendingReqs[id];
        var err = new Error('WellSky did not answer within ' + Math.round(REQUEST_TIMEOUT_MS / 60000) + ' minutes');
        err.timeout = true;
        reject(err);
      }, REQUEST_TIMEOUT_MS);
      pendingReqs[id] = function (msg) {
        clearTimeout(timer);
        delete pendingReqs[id];
        if (msg.error) { reject(new Error(msg.error)); } else { resolve(msg); }
      };
      window.parent.postMessage({ type: 'sbar-request', id: id, method: method, path: path, body: body || '', csrf: csrf || '' }, state.parentOrigin);
    });
  }
  function sleepApp(ms) { return new Promise(function (r) { setTimeout(r, ms); }); }
  /* Retries a read-only request a few times, waiting a little longer each time. */
  async function withRetry(fn, tries) {
    var last = null;
    for (var a = 1; a <= tries; a++) {
      try { return await fn(); }
      catch (e) {
        last = e;
        if (a < tries) { await sleepApp(4000 * a); }
      }
    }
    throw last;
  }
  function parseJSON(text) { try { return JSON.parse(text); } catch (e) { return null; } }
  function describe(j) {
    if (!j) { return 'no response'; }
    var e = j.errors || j.error || j.message || j;
    return (typeof e === 'string' ? e : JSON.stringify(e)).slice(0, 300);
  }
  function parseEditForm(html) {
    var doc = new DOMParser().parseFromString(html.replace(/<br\s*\/?>/gi, '\n'), 'text/html');
    var form = doc.querySelector('.carelog-form form');
    if (!form) { throw new Error('Carelog form not found.'); }
    var enabled = [], disabled = [];
    Array.prototype.forEach.call(form.querySelectorAll('input[name], select[name], textarea[name]'), function (el) {
      var box = el.type === 'checkbox' || el.type === 'radio';
      if (box && !el.checked) { return; }
      var v = box ? (el.getAttribute('value') || 'on') : el.value;
      (el.disabled ? disabled : enabled).push([el.name, v]);
    });
    var all = enabled.concat(disabled);
    function val(n) {
      for (var i = 0; i < all.length; i++) { if (all[i][0] === n) { return all[i][1]; } }
      return '';
    }
    function flag(re) { var m = html.match(re); return m ? m[1] : ''; }
    var first = doc.querySelector('.change-list p');
    return {
      enabled: enabled,
      disabled: disabled,
      val: val,
      token: val('csrfmiddlewaretoken'),
      billFinalized: flag(/var BILL_FINALIZED\s*=\s*(true|false)/),
      rateName: flag(/CLIENT_RATES\s*=\s*\[\{[\s\S]*?rate_name:\s*'([^']*)'/),
      latestChange: first ? clean(first.textContent) : ''
    };
  }
  async function loadFormOnce(carelogId) {
    var res = await wsRequest('GET', '/carelogs/edit-carelog/' + carelogId + '/?_=' + Date.now());
    if (res.status !== 200) { throw new Error('Carelog form returned HTTP ' + res.status + '.'); }
    var j = parseJSON(res.text);
    if (!j || typeof j.html !== 'string') { throw new Error('WellSky did not return the carelog form. Are you still logged in?'); }
    return parseEditForm(j.html);
  }
  function loadForm(carelogId) { return withRetry(function () { return loadFormOnce(carelogId); }, READ_TRIES); }
  async function postCarelog(carelogId, body, token) {
    var res = await wsRequest('POST', '/carelogs/edit-carelog/' + carelogId + '/', body, token);
    var j = parseJSON(res.text);
    if (j && typeof j === 'object') { delete j.firebase_token; }
    if (res.status !== 200) { throw new Error('HTTP ' + res.status + (j ? ': ' + describe(j) : '')); }
    if (!j) { throw new Error('WellSky returned an unexpected response.'); }
    return j;
  }
  function extractAuthOptions(data) {
    var out = [], seen = {};
    (function walk(v, depth) {
      if (!v || depth > 8) { return; }
      if (Array.isArray(v)) { v.forEach(function (x) { walk(x, depth + 1); }); return; }
      if (typeof v === 'object') {
        var id = v.rate_id != null ? String(v.rate_id) : (v.id != null ? String(v.id) : (v.value != null ? String(v.value) : ''));
        if (/^athz-\d+$/.test(id) && !seen[id]) {
          seen[id] = 1;
          out.push({ id: id, label: clean(String(v.name || v.rate_name || v.label || v.text || id)) });
        }
        Object.keys(v).forEach(function (k) { walk(v[k], depth + 1); });
      }
    })(data, 0);
    return out;
  }
  async function loadAuthOptionsOnce(row) {
    var d = encodeURIComponent(fmt(row.date));
    var res = await wsRequest('GET', '/scheduling/client-rate-info/' + row.clientId + '/?_from=' + d + '&_to=' + d + '&carelog=' + row.carelogId);
    if (res.status !== 200) { throw new Error('Auth lookup returned HTTP ' + res.status + '.'); }
    var j = parseJSON(res.text);
    if (!j) { throw new Error('Auth lookup did not return data.'); }
    return extractAuthOptions(j);
  }
  function loadAuthOptions(row) { return withRetry(function () { return loadAuthOptionsOnce(row); }, READ_TRIES); }
  // True if an auth-lookup label like "Auth: #H3975382 - MCAID - S9122 HHA" is for this auth number.
  function labelHasAuthNumber(label, number) {
    if (!label || !number) { return false; }
    var safe = String(number).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    return new RegExp('#\\s*' + safe + '(?![A-Za-z0-9])', 'i').test(label);
  }
  /* =====================================================================
     Rounding (official times, seconds ignored, > half rounds up, min 1 unit)
     ===================================================================== */
  function toSecUTC(d, t) {
    var dm = /^(\d{1,2})\/(\d{1,2})\/(\d{4})$/.exec((d || '').trim());
    var tm = /^(\d{1,2}):(\d{2})(?::(\d{2}))?\s*([AP]M)$/i.exec((t || '').trim());
    if (!dm || !tm) { return null; }
    var h = (+tm[1]) % 12;
    if (tm[4].toUpperCase() === 'PM') { h += 12; }
    return Date.UTC(+dm[3], +dm[1] - 1, +dm[2], h, +tm[2], +(tm[3] || 0)) / 1000;
  }
  function fmtDateUTC(s) { var d = new Date(s * 1000); return pad(d.getUTCMonth() + 1) + '/' + pad(d.getUTCDate()) + '/' + d.getUTCFullYear(); }
  function fmtTimeUTC(s) {
    var d = new Date(s * 1000), h = d.getUTCHours();
    return pad(h % 12 || 12) + ':' + pad(d.getUTCMinutes()) + ':' + pad(d.getUTCSeconds()) + ' ' + (h < 12 ? 'AM' : 'PM');
  }
  function officialMinutes(f) {
    var s = toSecUTC(f.val('date_start'), f.val('time_start'));
    var e = toSecUTC(f.val('date_end'), f.val('time_end'));
    if (s === null || e === null || e < s) { return null; }
    return Math.floor(e / 60) - Math.floor(s / 60);
  }
  function unitFromText(t) {
    if (/S9122/i.test(t || '')) { return 60; }
    if (/T1019|\bVA\b/i.test(t || '')) { return 15; }
    return null;
  }
  function roundedHours(mins, unit) {
    var units = Math.max(1, Math.floor(mins / unit) + ((mins % unit) * 2 > unit ? 1 : 0));
    return units * unit / 60;
  }
  function hoursString(h) { return String(Number(h.toFixed(2))); }
  /* =====================================================================
     Fixes
     ===================================================================== */
  function fixCandidates() {
    var rep = state.report;
    if (!rep) { return []; }
    var map = {}, list = [];
    function add(r, kind) {
      if (!r.carelogId) { return; }
      var it = map[r.carelogId];
      if (!it) {
        it = { key: r.carelogId, row: r, kinds: {}, options: [], choice: '', autoId: '', currentRate: '', checked: false, state: 'pending', message: '', lastError: '', form: null, result: null };
        map[r.carelogId] = it;
        list.push(it);
      }
      it.kinds[kind] = true;
    }
    rep.missing.forEach(function (r) { add(r, 'missing'); });
    rep.outside.forEach(function (r) { add(r, 'outside'); });
    rep.partial.forEach(function (r) { add(r, 'partial'); });
    if (state.selectedRN.size) { rnFiltered().forEach(function (r) { add(r, 'rn'); }); }
    list.forEach(function (it) {
      it.needsAuth = !!(it.kinds.missing || it.kinds.outside || it.kinds.rn);
      it.needsHours = !!it.kinds.partial;
    });
    return list.sort(function (a, b) { return byClientDate(a.row, b.row); });
  }
  function planFor(it) {
    var r = it.row, f = it.form;
    if (!f) { return { error: 'Not loaded' }; }
    var plan = { clientRate: '', authLabel: '', hours: null, hoursStr: null, already: false };
    if (it.needsAuth) {
      var opt = null;
      it.options.forEach(function (o) { if (o.id === it.choice) { opt = o; } });
      if (!opt) { return { error: 'Choose an auth' }; }
      plan.clientRate = opt.id;
      plan.authLabel = opt.label;
    } else {
      if (!it.currentRate) { return { error: 'Current auth not found' }; }
      plan.clientRate = it.currentRate;
    }
    if (it.needsHours) {
      var unit = it.needsAuth
        ? (unitFromText(plan.authLabel) || unitFromText(f.rateName))
        : (unitFromText(r.auth ? r.auth.rate + ' ' + r.auth.payer : '') || unitFromText(f.rateName));
      if (!unit) { return { error: 'Unknown service type for rounding' }; }
      if (f.officialMins == null) { return { error: 'Could not read official times' }; }
      var h = roundedHours(f.officialMins, unit);
      if (Math.abs(h - Number(f.currentHours)) < 1e-6) { plan.already = true; }
      else { plan.hours = h; plan.hoursStr = hoursString(h); }
    }
    if (!it.needsAuth && plan.hours == null) { return { error: 'Already correct', noop: true }; }
    return plan;
  }
  function isSelectable(it) { return it.state === 'ready' && !planFor(it).error; }
  function selectedFixes() {
    return (state.fixes || []).filter(function (it) { return it.checked && isSelectable(it); });
  }
  function findFix(key) {
    var list = state.fixes || [];
    for (var i = 0; i < list.length; i++) { if (list[i].key === key) { return list[i]; } }
    return null;
  }
  async function prepareItem(it) {
    var r = it.row;
    var f = await loadForm(r.carelogId);
    it.form = { currentHours: f.val('bill_total_hours'), officialMins: officialMinutes(f), rateName: f.rateName };
    if (f.billFinalized !== 'false') { it.state = 'blocked'; it.message = 'Billing finalized'; return; }
    if (!r.clientId || !r.date) { it.state = 'blocked'; it.message = 'Missing client or date'; return; }
    var all = await loadAuthOptions(r);
    var currentNum = r.auth ? r.auth.number : '';
    if (it.needsAuth) {
      var opts = all.filter(function (o) { return !(currentNum && labelHasAuthNumber(o.label, currentNum)); });
      if (it.kinds.rn) { opts = opts.filter(function (o) { return !/EVAL|T1001/i.test(o.label); }); }
      it.options = opts;
      if (!opts.length) {
        it.state = 'blocked';
        it.message = it.kinds.rn ? 'No aide auth covers this date' : 'No auth covers this date';
        return;
      }
      if (opts.length === 1) {
        it.choice = opts[0].id;
      } else if (it.kinds.missing) {
        /* Several auths: pick the aide auth (HHA, PCS or Respite) when exactly one matches. */
        var aide = opts.filter(function (o) { return AIDE_AUTH.test(o.label); });
        if (aide.length === 1) { it.choice = aide[0].id; it.autoId = aide[0].id; }
      }
    } else {
      var cur = null;
      all.forEach(function (o) { if (currentNum && labelHasAuthNumber(o.label, currentNum)) { cur = o; } });
      if (!cur) {
        it.state = 'blocked';
        it.message = 'Current auth ' + (currentNum ? '#' + currentNum + ' ' : '') + 'not found in WellSky for this date';
        return;
      }
      it.currentRate = cur.id;
    }
    it.state = 'ready';
    it.checked = !planFor(it).error;
  }
  async function poolApp(items, size, fn) {
    var next = 0, workers = [];
    for (var w = 0; w < Math.min(size, items.length); w++) {
      workers.push((async function () {
        while (next < items.length) { var k = next++; await fn(items[k], k); }
      })());
    }
    await Promise.all(workers);
  }
  async function prepareFixes() {
    if (state.preparing || state.applying) { return; }
    var items = fixCandidates();
    if (!items.length) { return; }
    state.fixes = items;
    state.preparing = true;
    $('confirmBar').classList.add('hidden');
    items.forEach(function (it) { it.state = 'loading'; });
    $('fixStatus').textContent = 'Loading carelog details: 0 of ' + items.length + '...';
    renderFix();
    var done = 0;
    await poolApp(items, PREPARE_POOL, async function (it) {
      try { await prepareItem(it); }
      catch (e) { it.state = 'blocked'; it.message = 'Could not load: ' + ((e && e.message) || e); }
      done++;
      $('fixStatus').textContent = 'Loading carelog details: ' + done + ' of ' + items.length + '...';
      if (done % 5 === 0 || done === items.length) { renderFix(); }
    });
    state.preparing = false;
    var ready = items.filter(isSelectable).length;
    var choose = items.filter(function (it) { return it.state === 'ready' && planFor(it).error === 'Choose an auth'; }).length;
    var already = items.filter(function (it) { return it.state === 'ready' && planFor(it).noop; }).length;
    var blocked = items.filter(function (it) { return it.state === 'blocked'; }).length;
    var parts = [ready + ' ready'];
    if (choose) { parts.push(choose + ' need an auth choice'); }
    if (already) { parts.push(already + ' already correct'); }
    if (blocked) { parts.push(blocked + ' can\u2019t be fixed automatically'); }
    $('fixStatus').textContent = parts.join(' \u00b7 ') + '. Nothing has been saved.';
    renderFix();
  }
  function buildBody(f, changes) {
    var p = new URLSearchParams();
    var hasNotes = false;
    f.enabled.forEach(function (pair) {
      var n = pair[0], v = pair[1];
      if (n === 'notes') { hasNotes = true; }
      if (n === 'client_rate') { v = changes.clientRate; }
      if (changes.hoursStr != null) {
        if (n === 'bill_total_hours') { v = changes.hoursStr; }
        if (n === 'bill_official_end_date') { v = changes.endDate; }
        if (n === 'bill_official_end_time') { v = changes.endTime; }
      }
      p.append(n, v);
    });
    if (!hasNotes) { p.append('notes', ''); }
    f.disabled.forEach(function (pair) { p.append(pair[0], pair[1]); });
    return p.toString();
  }
  /* A "saved" error means the carelog may have changed in WellSky, so it is not offered for retry. */
  function savedError(msg) { var e = new Error(msg); e.saved = true; return e; }
  async function applyOne(it, say) {
    var id = it.row.carelogId;
    say('checking the carelog');
    var f1 = await loadForm(id);
    if (f1.billFinalized !== 'false') { throw new Error('Billing finalized'); }
    if (f1.val('bill_total_hours') !== it.form.currentHours) {
      throw new Error('Bill hours changed since preview (' + it.form.currentHours + ' \u2192 ' + f1.val('bill_total_hours') + '). Prepare fixes again.');
    }
    if (officialMinutes(f1) !== it.form.officialMins) { throw new Error('Official times changed since preview. Prepare fixes again.'); }
    var plan = planFor(it);
    if (plan.error) { throw new Error(plan.error); }
    if (!f1.token) { throw new Error('No form token found.'); }
    var changes = { clientRate: plan.clientRate, hoursStr: null };
    if (plan.hours != null) {
      var bs = toSecUTC(f1.val('bill_official_start_date'), f1.val('bill_official_start_time'));
      if (bs === null) { throw new Error('Could not read the billing start time.'); }
      var be = bs + Math.round(plan.hours * 3600);
      changes.hoursStr = plan.hoursStr;
      changes.endDate = fmtDateUTC(be);
      changes.endTime = fmtTimeUTC(be);
    }
    var body = buildBody(f1, changes);
    /* 1. WellSky's own check (validate only - never saves, so it is safe to retry). */
    await sleepApp(STEP_GAP_MS);
    say('WellSky is checking the change');
    var v;
    try { v = await withRetry(function () { return postCarelog(id, body + '&validate_only=true', f1.token); }, 2); }
    catch (e) { throw new Error('WellSky check step: ' + e.message + ' (client_rate sent: ' + plan.clientRate + ')'); }
    if (v.success !== true) { throw new Error('WellSky check failed: ' + describe(v) + ' (client_rate sent: ' + plan.clientRate + ')'); }
    if (v.show_reason_code_dialog) { throw new Error('WellSky is asking for a reason code. Fix this one manually.'); }
    /* 2. Save (sent once, never retried). */
    await sleepApp(STEP_GAP_MS);
    say('saving');
    var s = null, saveProblem = '', saveTimedOut = false;
    try { s = await postCarelog(id, body, f1.token); }
    catch (e) { saveProblem = e.message; saveTimedOut = !!e.timeout; }
    if (s && s.success !== true) { saveProblem = 'WellSky answered: ' + describe(s); }
    var saveConfirmed = !saveProblem;
    if (saveTimedOut) {
      say('WellSky is slow to answer - waiting before re-reading the carelog');
      await sleepApp(LATE_SAVE_WAIT_MS);
    }
    /* 3. Reload and compare. */
    await sleepApp(STEP_GAP_MS);
    say('re-reading the carelog to verify');
    var f2;
    try { f2 = await loadForm(id); }
    catch (e) {
      throw savedError((saveConfirmed ? 'Saved, but could not reload to verify: ' : 'Save not confirmed and could not reload to verify: ') + e.message);
    }
    var problems = [];
    var unchanged = ['patient', 'status', 'date_start', 'time_start', 'date_end', 'time_end',
      'bill_official_start_date', 'bill_official_start_time',
      'pay_total_hours', 'pay_official_start_date', 'pay_official_start_time', 'pay_official_end_date', 'pay_official_end_time',
      'caregiver', 'pay_rate_method', 'caregiver_rate', 'pay_rate_custom_amount'];
    if (changes.hoursStr == null) { unchanged.push('bill_total_hours', 'bill_official_end_date', 'bill_official_end_time'); }
    unchanged.forEach(function (n) {
      if (f2.val(n) !== f1.val(n)) { problems.push(n + ' changed (' + f1.val(n) + ' \u2192 ' + f2.val(n) + ')'); }
    });
    if (problems.length) { throw savedError('Unexpected change after saving: ' + problems.join('; ')); }
    var hoursOk = true, hoursUntouched = false;
    if (changes.hoursStr != null) {
      hoursOk = Math.abs(Number(f2.val('bill_total_hours')) - plan.hours) < 1e-6 &&
        f2.val('bill_official_end_date') === changes.endDate && f2.val('bill_official_end_time') === changes.endTime;
      hoursUntouched = f2.val('bill_total_hours') === f1.val('bill_total_hours') &&
        f2.val('bill_official_end_date') === f1.val('bill_official_end_date') && f2.val('bill_official_end_time') === f1.val('bill_official_end_time');
    }
    var authOk = true, authUntouched = false, authBefore = '', authAfter = '';
    if (it.needsAuth) {
      var cr1 = f1.val('client_rate'), cr2 = f2.val('client_rate');
      var histNew = !!f2.latestChange && f2.latestChange !== f1.latestChange;
      var hm = histNew ? /Authorization:\s*(.*?)\s*=>\s*(Auth:\s*#\S+|None)/i.exec(f2.latestChange) : null;
      if (hm) { authBefore = hm[1]; authAfter = hm[2]; }
      if (hm && /^None$/i.test(hm[2])) { throw savedError('The carelog\u2019s auth is now None.'); }
      var histNum = hm ? (/#\s*(\S+)/.exec(hm[2]) || [])[1] : '';
      authOk = cr2 === plan.clientRate || (!!histNum && labelHasAuthNumber(plan.authLabel, histNum));
      authUntouched = !authOk && !!cr2 && cr2 === cr1 && cr1 !== plan.clientRate;
    }
    var hoursPart = changes.hoursStr != null;
    var res = {
      authBefore: authBefore, authAfter: authAfter || (authOk && it.needsAuth ? plan.authLabel : ''),
      hoursBefore: f1.val('bill_total_hours'), hoursAfter: f2.val('bill_total_hours'),
      confirmed: true, note: ''
    };
    if (saveConfirmed) {
      if (hoursPart && !hoursOk) { throw savedError('Saved, but bill hours are ' + f2.val('bill_total_hours') + ' (expected ' + plan.hoursStr + ').'); }
      if (it.needsAuth && authUntouched) { throw savedError('Saved, but the carelog still shows the old auth.'); }
      if (it.needsAuth && !authOk) {
        /* WellSky didn't show the auth change, but nothing contradicts it - that's fine. */
        res.confirmed = false;
        res.note = 'auth change not shown by WellSky; everything else matches';
      }
      return res;
    }
    /* Save wasn't confirmed: accept it only if the reloaded carelog shows every intended change. */
    var showsChange = (!hoursPart || hoursOk) && (!it.needsAuth || authOk);
    if (showsChange) {
      res.note = 'WellSky didn\u2019t confirm the save (' + saveProblem + '), but the reloaded carelog matches';
      return res;
    }
    var nothingChanged = (!hoursPart || hoursUntouched) && (!it.needsAuth || authUntouched || !authOk);
    if (!saveTimedOut && nothingChanged) { throw new Error(saveProblem); }
    throw savedError('WellSky didn\u2019t confirm the save (' + saveProblem + ') and the carelog doesn\u2019t show the change yet. It may still finish - check it in WellSky.');
  }
  function issueText(it) {
    var out = [];
    if (it.kinds.missing) { out.push('Missing auth'); }
    if (it.kinds.outside) { out.push('Outside range'); }
    if (it.kinds.rn) { out.push('RN auth'); }
    if (it.kinds.partial) { out.push(it.row.issue || 'Partial units'); }
    return out.join(', ');
  }
  function logLine(status, it, res, extra) {
    var r = it.row;
    var plan = planFor(it);
    var parts = [status, fmt(r.date), r.clientName, r.caregiver, r.time, 'Carelog ' + r.carelogId];
    if (it.needsAuth) {
      var before = res && res.authBefore ? res.authBefore : (r.hasAuth ? authCell(r) : 'None');
      var after = res && res.authAfter ? res.authAfter : (plan.authLabel || '?');
      parts.push('Auth: ' + before + ' -> ' + after);
    }
    if (res && res.hoursBefore !== res.hoursAfter) {
      parts.push('Bill hours: ' + hrs(Number(res.hoursBefore)) + ' -> ' + hrs(Number(res.hoursAfter)));
    } else if (!res && plan.hoursStr) {
      parts.push('Bill hours: ' + hrs(Number(it.form.currentHours)) + ' -> ' + plan.hoursStr + ' (planned)');
    }
    if (extra) { parts.push(extra); }
    return parts.join(' | ');
  }
  function writeLog() {
    $('changeLog').value = state.log.join('\n');
    $('logWrap').classList.toggle('hidden', !state.log.length);
  }
  async function runApply(list) {
    if (!list.length || state.applying) { return; }
    state.applying = true;
    state.stopRequested = false;
    $('closeBtn').disabled = true;
    $('stopBtn').disabled = false;
    $('stopBtn').textContent = 'Stop after this carelog';
    var rep = state.report;
    state.log.push(TOOL_NAME + ' change log \u2014 ' + new Date().toLocaleString() + ' \u2014 report ' + fmt(rep.meta.from) + ' to ' + fmt(rep.meta.to));
    renderFix();
    var saved = 0, pausedOn = null, stopped = false;
    for (var i = 0; i < list.length; i++) {
      var it = list[i];
      if (state.stopRequested) { stopped = true; break; }
      it.state = 'saving';
      it.lastError = '';
      var label = 'Carelog ' + (i + 1) + ' of ' + list.length;
      $('fixStatus').textContent = label + ': starting...';
      renderFix();
      try {
        var res = await applyOne(it, function (text) { $('fixStatus').textContent = label + ': ' + text + '...'; });
        it.state = 'done';
        it.checked = false;
        it.result = res;
        saved++;
        state.log.push(logLine(res.confirmed ? 'VERIFIED' : 'SAVED', it, res, res.note ? 'Note: ' + res.note : ''));
      } catch (e) {
        var msg = (e && e.message) || String(e);
        it.checked = false;
        if (e && e.saved) {
          it.state = 'failed';
          it.message = msg;
          state.log.push(logLine('CHECK MANUALLY', it, null, 'Problem: ' + msg));
        } else {
          it.state = 'ready';
          it.lastError = msg;
          state.log.push(logLine('NOT SAVED', it, null, 'Problem: ' + msg));
        }
        pausedOn = it;
        break;
      }
      renderFix();
      writeLog();
      if (i + 1 < list.length) { await sleepApp(CARELOG_GAP_MS); }
    }
    var left = list.filter(function (x) { return x.checked && isSelectable(x); }).length;
    if (pausedOn && left) { state.log.push('PAUSED after a problem. ' + left + ' carelog(s) are still selected - click Apply selected to continue.'); }
    else if (stopped && left) { state.log.push('STOPPED by user. ' + left + ' carelog(s) are still selected - click Apply selected to continue.'); }
    state.log.push('');
    state.applying = false;
    $('closeBtn').disabled = false;
    var status = saved + ' carelog(s) saved.';
    if (pausedOn) {
      status += ' Paused on ' + pausedOn.row.clientName + ' (' + fmt(pausedOn.row.date) + ') \u2014 see its status below.';
      if (left) { status += ' The other ' + left + ' are still selected; click Apply selected to continue.'; }
    } else if (stopped && left) {
      status += ' Stopped. ' + left + ' still selected; click Apply selected to continue.';
    } else {
      status += ' Re-run the report to confirm they no longer appear.';
    }
    $('fixStatus').textContent = status;
    writeLog();
    renderFix();
  }
  function authFixCell(it) {
    var r = it.row;
    var current = r.hasAuth ? authCell(r) : 'None';
    if (!it.needsAuth) { return esc(current) + ' <span class="muted">(keep)</span>'; }
    if (it.state === 'done' && it.result && it.result.authAfter) {
      return esc(it.result.authBefore || current) + ' &rarr; <strong>' + esc(it.result.authAfter) + '</strong>';
    }
    if (!it.form || it.state === 'loading') { return esc(current) + ' &rarr; &hellip;'; }
    if (!it.options.length) { return esc(current) + ' &rarr; <span class="flag">none available</span>'; }
    if (it.options.length === 1 || it.state !== 'ready' || state.applying) {
      var sel = null;
      it.options.forEach(function (o) { if (o.id === it.choice) { sel = o; } });
      if (sel) { return esc(current) + ' &rarr; <strong>' + esc(sel.label) + '</strong>'; }
    }
    var opts = '<option value="">Choose an auth&hellip;</option>' + it.options.map(function (o) {
      return '<option value="' + esc(o.id) + '"' + (o.id === it.choice ? ' selected' : '') + '>' + esc(o.label) + '</option>';
    }).join('');
    var dis = (state.applying || state.preparing || it.state !== 'ready') ? ' disabled' : '';
    var note = it.autoId && it.choice === it.autoId ? ' <span class="muted">(aide auth picked)</span>' : '';
    return esc(current) + ' &rarr; <select class="fix-select" data-key="' + esc(it.key) + '" aria-label="Choose auth"' + dis + '>' + opts + '</select>' + note;
  }
  function hoursFixCell(it) {
    if (!it.form) { return esc(hrs(it.row.hours)); }
    var cur = hrs(Number(it.form.currentHours));
    if (it.state === 'done' && it.result) {
      return it.result.hoursBefore !== it.result.hoursAfter
        ? esc(hrs(Number(it.result.hoursBefore))) + ' &rarr; <strong>' + esc(hrs(Number(it.result.hoursAfter))) + '</strong>'
        : esc(cur);
    }
    if (!it.needsHours) { return esc(cur) + ' <span class="muted">(keep)</span>'; }
    var plan = planFor(it);
    if (plan.hoursStr) { return esc(cur) + ' &rarr; <strong>' + esc(plan.hoursStr) + '</strong>'; }
    if (plan.already || plan.noop) { return esc(cur) + ' <span class="muted">(already correct)</span>'; }
    return esc(cur) + ' &rarr; ?';
  }
  function pill(kind, text) { return '<span class="pill pill-' + kind + ' pill-wrap">' + esc(text) + '</span>'; }
  function statusPill(it) {
    switch (it.state) {
      case 'loading': return pill('muted', 'Loading\u2026');
      case 'blocked': return pill('bad', it.message);
      case 'saving': return pill('warn', 'Saving\u2026');
      case 'done':
        if (it.result && !it.result.confirmed) { return pill('ok', 'Saved \u2713 (auth change not shown by WellSky)'); }
        if (it.result && it.result.note) { return pill('ok', 'Verified \u2713 (WellSky was slow to confirm)'); }
        return pill('ok', 'Verified \u2713');
      case 'failed': return pill('bad', 'Check manually: ' + it.message);
      case 'skipped': return pill('muted', 'Not attempted');
      case 'ready':
        var p = planFor(it);
        if (p.noop) { return pill('muted', 'Already correct'); }
        if (p.error) { return pill('warn', p.error); }
        if (it.lastError) { return pill('bad', 'Not saved: ' + it.lastError + ' \u2014 tick it to try again'); }
        return pill('ok', 'Ready');
      default: return pill('muted', '\u2014');
    }
  }
  function fixTable(items) {
    if (!items.length) { return '<div class="empty">No carelogs need fixes. &#x1F389;</div>'; }
    var head = ['<span class="sr-only">Select</span>', 'Client', 'Caregiver', 'Date', 'Time', 'Issue', 'Auth', 'Bill Hours', 'Status'];
    var busy = state.applying || state.preparing;
    var body = items.map(function (it) {
      var r = it.row;
      var sel = isSelectable(it);
      var cb = '<input type="checkbox" class="fix-check" data-key="' + esc(it.key) + '"' +
        (it.checked && sel ? ' checked' : '') + (sel && !busy ? '' : ' disabled') +
        ' aria-label="Select carelog for ' + esc(r.clientName) + ' on ' + esc(fmt(r.date)) + '">';
      var cells = [cb, esc(r.clientName), esc(r.caregiver), esc(fmt(r.date)), esc(r.time), esc(issueText(it)), authFixCell(it), hoursFixCell(it), statusPill(it)];
      return '<tr class="state-' + it.state + '">' + cells.map(function (c, i) {
        return '<td' + (i === 0 ? ' class="col-check"' : (i === 3 || i === 7 ? ' class="nowrap"' : '')) + '>' + c + '</td>';
      }).join('') + '</tr>';
    }).join('');
    return '<table class="report fix-table"><thead><tr>' + head.map(function (h) { return '<th>' + h + '</th>'; }).join('') +
      '</tr></thead><tbody>' + body + '</tbody></table>';
  }
  function updateApplyBtn() {
    var n = selectedFixes().length;
    var busy = state.applying || state.preparing;
    $('applyBtn').textContent = 'Apply selected (' + n + ')';
    $('applyBtn').disabled = busy || n === 0 || !$('confirmBar').classList.contains('hidden');
    $('selectAll').disabled = busy;
    $('selectNone').disabled = busy;
    $('stopBtn').classList.toggle('hidden', !state.applying);
  }
  function renderFix() {
    if (!state.report) { return; }
    var cands = state.fixes || fixCandidates();
    $('count-fix').textContent = cands.length;
    var notice = '';
    if (!EMBEDDED) { notice = 'Fixes can only be applied when billPrep is opened with the bookmarklet inside WellSky.'; }
    else if (state.bmVersion < BOOKMARKLET_VERSION) { notice = 'Your billPrep bookmark is out of date. Delete it and drag the new billPrep bookmark from the WSTools home page to apply fixes.'; }
    $('fixNotice').textContent = notice;
    $('fixNotice').classList.toggle('hidden', !notice);
    $('prepareBtn').disabled = !!notice || state.preparing || state.applying || !cands.length;
    $('prepareBtn').textContent = state.fixes ? 'Prepare fixes again' : 'Prepare fixes';
    if (!state.fixes) {
      $('table-fix').innerHTML = cands.length
        ? '<div class="empty">' + cands.length + ' carelog' + (cands.length === 1 ? '' : 's') + ' can be reviewed for fixes. Click <strong>Prepare fixes</strong> to load the proposed changes. Nothing is saved yet.</div>'
        : '<div class="empty">No carelogs need fixes. &#x1F389;</div>';
      $('applyBar').classList.add('hidden');
      return;
    }
    $('table-fix').innerHTML = fixTable(state.fixes);
    $('applyBar').classList.toggle('hidden', state.preparing);
    updateApplyBtn();
  }
  /* =====================================================================
     Clipboard
     ===================================================================== */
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
    return 'javascript:' + encodeURIComponent('(' + sbarBookmarklet.toString() + ')(' + JSON.stringify(APP_URL) + ');void 0;');
  }
  /* =====================================================================
     Wiring
     ===================================================================== */
  function wireCommon() {
    Array.prototype.forEach.call(document.querySelectorAll('.tab'), function (t) {
      t.addEventListener('click', function () { showTab(t.getAttribute('data-tab')); });
    });
    $('rnChips').addEventListener('click', function (e) {
      var chip = e.target.closest('.chip');
      if (!chip) { return; }
      if (state.applying || state.preparing) { return; }
      var cg = chip.getAttribute('data-cg');
      if (!cg) { state.selectedRN.clear(); }
      else if (state.selectedRN.has(cg)) { state.selectedRN.delete(cg); }
      else { state.selectedRN.add(cg); }
      if (state.fixes) {
        state.fixes = null;
        $('confirmBar').classList.add('hidden');
        $('fixStatus').textContent = 'Caregiver selection changed. Click Prepare fixes to reload the proposed changes.';
      }
      renderRN();
      renderFix();
    });
    $('openClients').addEventListener('click', function () {
      var ids = problemClients();
      var blocked = 0;
      ids.forEach(function (id) {
        var w = window.open(state.wellskyOrigin + '/clients/' + id + '/', '_blank');
        if (!w) { blocked++; }
      });
      $('openStatus').textContent = blocked
        ? blocked + ' of ' + ids.length + ' tabs were blocked. Allow pop-ups for this site and try again.'
        : 'Opened ' + ids.length + ' client profile' + (ids.length === 1 ? '' : 's') + '.';
    });
    $('prepareBtn').addEventListener('click', prepareFixes);
    $('table-fix').addEventListener('change', function (e) {
      if (state.applying || state.preparing) { return; }
      var el = e.target;
      var it = findFix(el.getAttribute('data-key'));
      if (!it) { return; }
      if (el.classList.contains('fix-check')) {
        it.checked = el.checked;
        updateApplyBtn();
      } else if (el.classList.contains('fix-select')) {
        it.choice = el.value;
        it.checked = !planFor(it).error;
        renderFix();
      }
    });
    $('selectAll').addEventListener('click', function () {
      (state.fixes || []).forEach(function (it) { if (isSelectable(it)) { it.checked = true; } });
      renderFix();
    });
    $('selectNone').addEventListener('click', function () {
      (state.fixes || []).forEach(function (it) { it.checked = false; });
      renderFix();
    });
    $('applyBtn').addEventListener('click', function () {
      var list = selectedFixes();
      if (!list.length) { return; }
      $('confirmText').textContent = 'Save ' + list.length + ' carelog' + (list.length === 1 ? '' : 's') +
        ' in WellSky? Each one is checked by WellSky first, then saved and reloaded to verify. If one has a problem, the run pauses there and the rest stay selected so you can continue.';
      $('confirmYes').textContent = 'Save ' + list.length + ' carelog' + (list.length === 1 ? '' : 's');
      $('confirmBar').classList.remove('hidden');
      updateApplyBtn();
      $('confirmYes').focus();
    });
    $('confirmNo').addEventListener('click', function () {
      $('confirmBar').classList.add('hidden');
      updateApplyBtn();
    });
    $('confirmYes').addEventListener('click', function () {
      $('confirmBar').classList.add('hidden');
      runApply(selectedFixes());
    });
    $('stopBtn').addEventListener('click', function () {
      state.stopRequested = true;
      $('stopBtn').disabled = true;
      $('stopBtn').textContent = 'Stopping after this carelog\u2026';
    });
    $('copyLog').addEventListener('click', async function () {
      var ok = await copyText($('changeLog').value);
      $('logStatus').textContent = ok ? 'Change log copied.' : 'Could not copy automatically. Select the text and copy it.';
    });
  }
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
    $('copyHelper').addEventListener('click', async function () {
      var ok = await copyText('(' + sbarCopyHelper.toString() + ')();');
      $('helperStatus').textContent = ok ? 'Copy helper copied. Paste it into the console on the Billing page and press Enter.' : 'Could not copy the helper.';
    });
    setDefaultDates('manualFrom', 'manualTo');
    $('manualRun').addEventListener('click', function () {
      var range = readRange('manualFrom', 'manualTo');
      if (range.error) { $('manualStatus').textContent = range.error; return; }
      var raw = $('htmlInput').value;
      if (!raw.trim()) { $('manualStatus').textContent = 'Paste the Billing HTML first.'; return; }
      var doc = new DOMParser().parseFromString(raw, 'text/html');
      var tables = doc.querySelectorAll('table.group');
      if (!tables.length) { $('manualStatus').textContent = 'No Billing tables were found in that HTML.'; return; }
      var parsed = parseTables(tables, function (td) { return td.getAttribute('data-sbar-auth') || ''; }, range);
      $('manualStatus').textContent = '';
      state.wellskyOrigin = DEFAULT_WELLSKY;
      renderReport(buildReport(parsed, { from: range.from, to: range.to, pendingCarelogs: [], pendingItems: [], failedAuths: 0, rnTag: null }));
    });
  }
  function wireEmbedded() {
    document.body.classList.add('embedded');
    $('setupView').classList.add('hidden');
    $('manualView').classList.add('hidden');
    $('runView').classList.remove('hidden');
    $('closeBtn').classList.remove('hidden');
    setDefaultDates('fromDate', 'toDate');
    function send(msg) {
      if (state.parentOrigin) { window.parent.postMessage(msg, state.parentOrigin); }
    }
    function setProgress(text, pct) {
      $('progressWrap').classList.remove('hidden');
      $('progressText').textContent = text;
      $('progressBar').style.width = Math.max(0, Math.min(100, pct || 0)) + '%';
    }
    function running(on) {
      $('runBtn').disabled = on || !state.connected || state.applying;
      $('fromDate').disabled = on;
      $('toDate').disabled = on;
      $('runBtn').textContent = on ? 'Running...' : 'Run Report';
    }
    var currentRange = null;
    window.addEventListener('message', function (e) {
      if (e.source !== window.parent) { return; }
      var msg = e.data || {};
      if (msg.type === 'sbar-hello') {
        if (!/^https:\/\/[a-z0-9-]+\.clearcareonline\.com$/i.test(e.origin)) { return; }
        state.parentOrigin = e.origin;
        state.wellskyOrigin = e.origin;
        state.connected = true;
        state.bmVersion = msg.version || 1;
        $('runStatus').textContent = '';
        running(false);
        renderFix();
        return;
      }
      if (e.origin !== state.parentOrigin) { return; }
      if (msg.type === 'sbar-response') {
        var handler = pendingReqs[msg.id];
        if (handler) { handler(msg); }
      } else if (msg.type === 'sbar-progress') {
        setProgress(msg.text, msg.pct);
      } else if (msg.type === 'sbar-error') {
        running(false);
        $('progressWrap').classList.add('hidden');
        $('runStatus').textContent = 'Error: ' + msg.message;
      } else if (msg.type === 'sbar-data') {
        var auths = msg.auths || {};
        var doc = new DOMParser().parseFromString('<div>' + (msg.groups || []).join('\n') + '</div>', 'text/html');
        var parsed = parseTables(doc.querySelectorAll('table.group'), function (td, url) { return auths[url] || ''; }, currentRange);
        running(false);
        $('progressWrap').classList.add('hidden');
        $('runStatus').textContent = '';
        renderReport(buildReport(parsed, {
          from: currentRange.from, to: currentRange.to,
          pendingCarelogs: msg.pendingCarelogs || [], pendingItems: msg.pendingItems || [],
          failedAuths: msg.failedAuths || 0,
          rnTag: msg.rnTag || { ok: false, list: [], error: 'your bookmark is out of date' }
        }));
      }
    });
    $('runBtn').addEventListener('click', function () {
      if (state.applying || state.preparing) { return; }
      var range = readRange('fromDate', 'toDate');
      if (range.error) { $('runStatus').textContent = range.error; return; }
      currentRange = range;
      $('runStatus').textContent = '';
      $('reportView').classList.add('hidden');
      running(true);
      setProgress('Starting...', 1);
      send({ type: 'sbar-run', from: isoToWellSky(range.fromIso), to: isoToWellSky(range.toIso) });
    });
    $('closeBtn').addEventListener('click', function () {
      if (state.applying) { return; }
      send({ type: 'sbar-close' });
    });
    window.parent.postMessage({ type: 'sbar-ready' }, '*');
    setTimeout(function () {
      if (!state.connected) {
        $('runStatus').textContent = 'Could not connect to WellSky. Close this window and click the billPrep bookmark again from a WellSky page.';
      }
    }, 6000);
  }
  wireCommon();
  if (EMBEDDED) { wireEmbedded(); } else { wireStandalone(); }
})();
