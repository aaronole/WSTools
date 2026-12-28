/* PayPrep - pre-payroll check for WellSky. Browser-only: visit and caregiver data stay in this browser and WellSky. */
(function () {
  'use strict';
  var DEFAULT_WELLSKY = 'https://stonebridgesouth.clearcareonline.com';
  var APP_URL = location.origin + location.pathname;
  var EMBEDDED = new URLSearchParams(location.search).get('embed') === '1';
  var BOOKMARKLET_VERSION = 1;
  var PAPER_TAG = '424509';            /* "Paper Timecards" caregiver tag: their visits always go to manual review */
  var SMS_LIMIT = 400;                 /* "Subject: message" must fit in one text */
  var KEEPALIVE_MS = 600000;           /* an ordinary WellSky read at least every 10 minutes */
  var NB_WARN_SEC = 3600;              /* Not Billable fix: warn when clock-in is over 1 hour from the scheduled start */
  var MAX_DAYS = 21;
  var TRAINING_CLIENT = /^office\s+training$/i;    /* "Office Training" is not a real client */
  var TRAINING_RATE = /^training hourly \(rn\)/i;  /* Office Training paid at this rate may stay under 1 hour */
  var NOTE_TASK = /^general comment/i;             /* "General comment or change of condition" holds caregiver notes; it is not a real task */
  /* Scheduling team - always in Reply To so replies are emailed to everyone. */
  var REPLY_TO = ['35421257', '35235568', '35776502', '36441945', '39070594', '38313786', '38152006'];
  var LIST_COLS = ['caregiver', 'rating', 'email', 'mobile', 'location', 'home', 'city', 'work', 'job', 'clients',
    'eligible-to-rehire', 'deactivation-reason', 'care-manager', 'profile-id', 'careacademy-status'];
  var DOW = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
  var $ = function (id) { return document.getElementById(id); };
  var state = {
    wellskyOrigin: DEFAULT_WELLSKY,
    parentOrigin: null,
    connected: false,
    bmVersion: 0,
    running: false,
    applying: false,
    stopRequested: false,
    data: null,
    cards: {},
    log: [],
    lastOk: Date.now(),
    kaBusy: false,
    lastTell: 0
  };
  /* =====================================================================
     Bookmarklet - this function runs on the WellSky page, NOT in this app.
     It is converted to text with toString(), so it must be self-contained.
     ===================================================================== */
  function ppBookmarklet(APP) {
    if (!/clearcareonline\.com$/i.test(location.hostname)) {
      alert('Open WellSky first, then click PayPrep.');
      return;
    }
    if (window.__ppCleanup) { window.__ppCleanup(); }
    var appOrigin = new URL(APP).origin;
    var wrap = document.createElement('div');
    wrap.style.cssText = 'position:fixed;inset:0;z-index:2147483647;background:rgba(11,33,42,.6);display:flex;align-items:center;justify-content:center;padding:2vh 2vw;box-sizing:border-box;';
    var frame = document.createElement('iframe');
    frame.src = APP + (APP.indexOf('?') > -1 ? '&' : '?') + 'embed=1';
    frame.title = 'PayPrep';
    frame.style.cssText = 'width:100%;height:100%;max-width:1400px;border:0;border-radius:16px;background:#F0F6F8;box-shadow:0 24px 70px rgba(0,0,0,.4);';
    wrap.appendChild(frame);
    document.body.appendChild(wrap);
    var prevOverflow = document.documentElement.style.overflow;
    document.documentElement.style.overflow = 'hidden';
    function post(msg) { if (frame.contentWindow) { frame.contentWindow.postMessage(msg, appOrigin); } }
    function hello() { post({ type: 'pp-hello', origin: location.origin, version: 1 }); }
    function cleanup() {
      window.removeEventListener('message', onMsg);
      document.removeEventListener('keydown', onKey);
      wrap.remove();
      document.documentElement.style.overflow = prevOverflow;
      window.__ppCleanup = null;
    }
    function onKey(e) { if (e.key === 'Escape') { cleanup(); } }
    window.__ppCleanup = cleanup;
    frame.addEventListener('load', hello);
    document.addEventListener('keydown', onKey);
    /* The only pages this bookmarklet may READ. */
    var GET_OK = [
      /^\/accounting\/payroll\/$/,
      /^\/accounting\/billing\/caregiver\/\?from_date=\d{2}%2F\d{2}%2F\d{4}&to_date=\d{2}%2F\d{2}%2F\d{4}&billing_type=(&ids%5B%5D=\d+){1,12}&filter_by_clients=false&_=\d+$/,
      /^\/dashboard\/live\/weekly\/\?weeks=-?\d{1,2}&reloading=true$/,
      /^\/carelogs\/edit-carelog\/\d+\/\?_=\d+$/,
      /^\/scheduling\/caregiver-rate-info\/\d+\/\?_=\d+$/,
      /^\/agency\/ajax-patient-daily-logs\/\d+\/\?date=\d{2}%2F\d{2}%2F\d{4}&_=\d+$/,
      /^\/caregivers\/json\?[A-Za-z0-9_%.\-=&,+*]*$/
    ];
    var NAME_OK = /^[A-Za-z0-9_\-]{1,60}$/;
    function csrf() {
      var m = document.cookie.match(/(?:^|;\s*)csrftoken=([^;]+)/);
      if (m) { return decodeURIComponent(m[1]); }
      var i = document.querySelector('input[name=csrfmiddlewaretoken]');
      return i ? i.value : '';
    }
    function need(cond, message) { if (!cond) { throw new Error(message); } }
    /* WRITE 1 of 2: one text message (SMS only, one caregiver, no attachments). */
    async function sendText(rawPairs) {
      var token = csrf();
      need(token, 'Could not find the WellSky security token. Reload WellSky and try again.');
      need(Array.isArray(rawPairs) && rawPairs.length <= 40, 'Blocked request: too many fields.');
      var pairs = rawPairs.map(function (p) {
        need(Array.isArray(p) && p.length === 2 && NAME_OK.test(String(p[0])) && String(p[1]).length <= 2000, 'Blocked request: bad field.');
        return [String(p[0]), String(p[1])];
      });
      function vals(n) { return pairs.filter(function (p) { return p[0] === n; }).map(function (p) { return p[1]; }); }
      var allowed = ['preferred_method', 'recipient_profiles', 'msg_modes', 'to', 'reply_to', 'subject', 'message', 'shift_id'];
      pairs.forEach(function (p) { need(allowed.indexOf(p[0]) > -1, 'Blocked request: field ' + p[0]); });
      var rp = vals('recipient_profiles'), mm = vals('msg_modes');
      need(vals('preferred_method').join() === '2', 'Blocked request: texts only.');
      need(rp.length === 1 && /^\d+$/.test(rp[0]) && mm.length === 1 && mm[0] === rp[0] + '|off|on', 'Blocked request: one recipient, text only.');
      need(vals('to').join('') === '' && vals('shift_id').join('') === '', 'Blocked request: extra fields.');
      need(vals('reply_to').every(function (v) { return /^\d+$/.test(v); }), 'Blocked request: reply-to.');
      need(vals('subject').length === 1 && vals('message').length === 1 && vals('message')[0].length <= 600, 'Blocked request: message.');
      var fd = new FormData();
      fd.append('csrfmiddlewaretoken', token);
      pairs.forEach(function (p) { fd.append(p[0], p[1]); });
      var resp = await fetch(location.origin + '/activity/send-email/', {
        method: 'POST', credentials: 'include', body: fd,
        headers: { 'Accept': '*/*', 'X-Requested-With': 'XMLHttpRequest', 'X-CSRFToken': token }
      });
      return { status: resp.status, text: await resp.text() };
    }
    /* WellSky logs you out after 30 idle minutes, counted on this page. Clicks inside PayPrep never reach it,
       so PayPrep tells us (pp-activity) and we reset that idle clock. Nothing is sent to WellSky. */
    function poke() {
      try {
        var ss = window.sessionSecurity;
        if (ss && typeof ss.activity === 'function') { ss.activity(); }
        else { document.dispatchEvent(new MouseEvent('mousemove', { bubbles: true })); }
      } catch (e) { }
    }
    async function onMsg(e) {
      if (e.origin !== appOrigin || e.source !== frame.contentWindow) { return; }
      var msg = e.data || {};
      if (msg.type === 'pp-ready') { hello(); return; }
      if (msg.type === 'pp-close') { cleanup(); return; }
      if (msg.type === 'pp-activity') { poke(); return; }
      if (msg.type !== 'pp-request' && msg.type !== 'pp-send') { return; }
      var out = { type: 'pp-response', id: msg.id };
      try {
        if (msg.type === 'pp-send') {
          var w = await sendText(msg.pairs);
          out.status = w.status;
          out.text = w.text;
        } else {
          var method = msg.method === 'POST' ? 'POST' : 'GET';
          var path = String(msg.path || '');
          /* WRITE 2 of 2: one carelog save (the same full form WellSky's own Save sends). */
          var ok = method === 'GET'
            ? GET_OK.some(function (re) { return re.test(path); })
            : /^\/carelogs\/edit-carelog\/\d+\/$/.test(path);
          if (!ok) { throw new Error('Blocked request: ' + method + ' ' + path.split('?')[0]); }
          var headers = { 'Accept': 'application/json, text/javascript, text/html, */*; q=0.01', 'X-Requested-With': 'XMLHttpRequest' };
          var init = { method: method, credentials: 'include', headers: headers };
          if (method === 'POST') {
            var body = String(msg.body || '');
            need(body.length < 30000, 'Blocked request: body too large.');
            headers['Content-Type'] = 'application/x-www-form-urlencoded; charset=UTF-8';
            headers['X-CSRFToken'] = csrf() || String(msg.csrf || '');
            init.body = body;
          }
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
        }
      } catch (err) {
        out.error = String((err && err.message) || err);
      }
      post(out);
    }
    window.addEventListener('message', onMsg);
  }
  /* =====================================================================
     Helpers
     ===================================================================== */
  function clean(s) { return String(s == null ? '' : s).replace(/\s+/g, ' ').trim(); }
  function num(s) { var n = parseFloat(clean(s).replace(/[^0-9.\-]/g, '')); return isFinite(n) ? n : 0; }
  function parseJSON(t) { try { return JSON.parse(t); } catch (e) { return null; } }
  function htmlRoot(s) {
    var doc = new DOMParser().parseFromString('<div id="r">' + (s == null ? '' : String(s)) + '</div>', 'text/html');
    return doc.getElementById('r');
  }
  function pad(n) { return (n < 10 ? '0' : '') + n; }
  function plural(n, one, many) { return n + ' ' + (n === 1 ? one : (many || one + 's')); }
  function sleep(ms) { return new Promise(function (r) { setTimeout(r, ms); }); }
  function el(tag, props, kids) {
    var n = document.createElement(tag);
    if (props) {
      Object.keys(props).forEach(function (k) {
        var v = props[k];
        if (v == null || v === false) { return; }
        if (k === 'class') { n.className = v; }
        else if (k === 'text') { n.textContent = v; }
        else if (k === 'checked' || k === 'disabled' || k === 'value') { n[k] = v; }
        else if (k.slice(0, 2) === 'on') { n.addEventListener(k.slice(2), v); }
        else { n.setAttribute(k, v === true ? '' : String(v)); }
      });
    }
    (kids || []).forEach(function (c) {
      if (c == null || c === false) { return; }
      n.appendChild(typeof c === 'string' ? document.createTextNode(c) : c);
    });
    return n;
  }
  function clearNode(node) { while (node.firstChild) { node.removeChild(node.firstChild); } }
  async function pool(items, size, fn) {
    var next = 0, workers = [];
    for (var w = 0; w < Math.min(size, items.length); w++) {
      workers.push((async function () {
        while (next < items.length) { var k = next++; await fn(items[k], k); }
      })());
    }
    await Promise.all(workers);
  }
  async function copyText(text) {
    try { await navigator.clipboard.writeText(text); return true; } catch (e) {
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
  /* "Last, First" -> { name: "First Last", short: "First L.", first: "First" } */
  function personNames(raw) {
    var parts = clean(raw).split(','), last = clean(parts[0]), first = clean(parts.slice(1).join(','));
    return {
      name: first ? first + ' ' + last : last,
      short: first ? first + (last ? ' ' + last.charAt(0).toUpperCase() + '.' : '') : last,
      first: first ? first.split(' ')[0] : last.split(' ')[0]
    };
  }
  function isTrainingClient(name) { return TRAINING_CLIENT.test(clean(name)); }
  /* =====================================================================
     Dates and times
     ===================================================================== */
  function toISO(d) { return d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate()); }
  function fromISO(s) {
    var m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(s || '');
    return m ? new Date(+m[1], +m[2] - 1, +m[3]) : null;
  }
  function isoToMDY(s) { var p = String(s).split('-'); return p.length === 3 ? p[1] + '/' + p[2] + '/' + p[0] : ''; }
  function mdyToIso(s) {
    var m = String(s || '').match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})/);
    return m ? m[3] + '-' + pad(+m[1]) + '-' + pad(+m[2]) : '';
  }
  function dayLabel(iso) {
    var d = fromISO(iso);
    return d ? DOW[d.getDay()] + ' ' + (d.getMonth() + 1) + '/' + d.getDate() : iso;
  }
  /* Previous full Sunday-Saturday week. */
  function previousWeek() {
    var today = new Date();
    today.setHours(0, 0, 0, 0);
    var start = new Date(today);
    start.setDate(today.getDate() - today.getDay() - 7);
    var end = new Date(start);
    end.setDate(start.getDate() + 6);
    return { from: toISO(start), to: toISO(end) };
  }
  /* WellSky form dates and times ("12/24/2026", "02:37 PM" or "02:37:00 PM") as seconds, read as UTC so no time zone shifts. */
  function toSec(d, t) {
    var dm = /^(\d{1,2})\/(\d{1,2})\/(\d{4})$/.exec(clean(d));
    var tm = /^(\d{1,2}):(\d{2})(?::(\d{2}))?\s*([AP]M)$/i.exec(clean(t));
    if (!dm || !tm) { return null; }
    var h = (+tm[1]) % 12;
    if (tm[4].toUpperCase() === 'PM') { h += 12; }
    return Date.UTC(+dm[3], +dm[1] - 1, +dm[2], h, +tm[2], +(tm[3] || 0)) / 1000;
  }
  function fmtDate(s) { var d = new Date(s * 1000); return pad(d.getUTCMonth() + 1) + '/' + pad(d.getUTCDate()) + '/' + d.getUTCFullYear(); }
  function fmtHM(s) {
    var d = new Date(s * 1000), h = d.getUTCHours();
    return pad(h % 12 || 12) + ':' + pad(d.getUTCMinutes()) + ' ' + (h < 12 ? 'AM' : 'PM');
  }
  function fmtHMS(s) {
    var d = new Date(s * 1000), h = d.getUTCHours();
    return pad(h % 12 || 12) + ':' + pad(d.getUTCMinutes()) + ':' + pad(d.getUTCSeconds()) + ' ' + (h < 12 ? 'AM' : 'PM');
  }
  function shortTime(s) {
    var d = new Date(s * 1000), h = d.getUTCHours(), m = d.getUTCMinutes();
    return (h % 12 || 12) + (m ? ':' + pad(m) : '') + (h < 12 ? 'a' : 'p');
  }
  function minText(min) {
    var m = ((min % 1440) + 1440) % 1440, h = Math.floor(m / 60);
    return (h % 12 || 12) + (m % 60 ? ':' + pad(m % 60) : '') + (h < 12 ? 'a' : 'p');
  }
  function hoursStr(h) { return String(Number(h.toFixed(3))); }
  function hrsText(h) { return String(Math.round(h * 100) / 100) + ' h'; }
  function durText(sec) {
    var m = Math.round(sec / 60), h = Math.floor(m / 60), r = m % 60;
    return (h ? h + ' hr' : '') + (h && r ? ' ' : '') + (r ? r + ' min' : '') || '0 min';
  }
  /* "2026-12-14 08:30:00-0700" -> wall-clock parts (the offset is ignored). */
  function parseEvt(s) {
    var m = String(s || '').match(/^(\d{4})-(\d{2})-(\d{2})(?: |T)(\d{2}):(\d{2})/);
    return m ? { iso: m[1] + '-' + m[2] + '-' + m[3], min: Number(m[4]) * 60 + Number(m[5]) } : null;
  }
  /* =====================================================================
     WellSky requests (sent through the bookmarklet in the WellSky tab)
     ===================================================================== */
  var pendingReqs = {};
  var reqSeq = 0;
  function bridge(payload, timeoutMs) {
    return new Promise(function (resolve, reject) {
      if (!state.parentOrigin) { reject(new Error('Not connected to WellSky.')); return; }
      var id = 'p' + (++reqSeq) + '_' + Date.now();
      var timer = setTimeout(function () {
        delete pendingReqs[id];
        reject(new Error('WellSky did not respond in time.'));
      }, timeoutMs || 90000);
      pendingReqs[id] = function (msg) {
        clearTimeout(timer);
        delete pendingReqs[id];
        if (msg.error) { reject(new Error(msg.error)); return; }
        if (msg.status === 200) { state.lastOk = Date.now(); }
        resolve(msg);
      };
      var out = { id: id };
      Object.keys(payload).forEach(function (k) { out[k] = payload[k]; });
      window.parent.postMessage(out, state.parentOrigin);
    });
  }
  function wsGet(path, timeoutMs) { return bridge({ type: 'pp-request', method: 'GET', path: path }, timeoutMs); }
  function wsPost(path, body, csrf) { return bridge({ type: 'pp-request', method: 'POST', path: path, body: body, csrf: csrf || '' }); }
  function describe(j) {
    if (!j) { return 'no response'; }
    var e = j.errors || j.error || j.message || j;
    return (typeof e === 'string' ? e : JSON.stringify(e)).slice(0, 300);
  }
  async function getWithRetry(path, timeoutMs) {
    var last = null;
    for (var a = 1; a <= 3; a++) {
      try {
        var r = await wsGet(path, timeoutMs);
        if (r.status === 401 || r.status === 403) { throw Object.assign(new Error('WellSky answered HTTP ' + r.status + '. Are you still logged in?'), { fatal: true }); }
        if (r.status === 200) { return r; }
        last = new Error('HTTP ' + r.status);
      } catch (e) {
        if (e.fatal) { throw e; }
        last = e;
      }
      await sleep(1000 * a);
    }
    throw last;
  }
  /* ---------- Carelog form ---------- */
  function parseEditForm(html) {
    var doc = new DOMParser().parseFromString(String(html).replace(/<br\s*\/?>/gi, '\n'), 'text/html');
    var form = doc.querySelector('.carelog-form form');
    if (!form) {
      var probe = doc.querySelector('[name="pay_rate_method"]');
      form = probe ? probe.closest('form') : null;
    }
    if (!form) { throw new Error('Carelog form not found.'); }
    var enabled = [], disabled = [], names = {};
    Array.prototype.forEach.call(form.querySelectorAll('input[name], select[name], textarea[name]'), function (x) {
      names[x.name] = true;
      var box = x.type === 'checkbox' || x.type === 'radio';
      if (box && !x.checked) { return; }
      var v = box ? (x.getAttribute('value') || 'on') : x.value;
      (x.disabled ? disabled : enabled).push([x.name, v]);
    });
    var all = enabled.concat(disabled);
    function val(n) {
      for (var i = 0; i < all.length; i++) { if (all[i][0] === n) { return all[i][1]; } }
      return '';
    }
    function flag(re) { var m = String(html).match(re); return m ? m[1] : ''; }
    function picked(n) {
      var s = form.querySelector('select[name="' + n + '"]');
      var o = s ? s.querySelector('option[selected]') : null;
      return o ? clean(o.textContent) : '';
    }
    return {
      enabled: enabled,
      disabled: disabled,
      val: val,
      has: function (n) { return !!names[n]; },
      token: val('csrfmiddlewaretoken'),
      statusLabel: picked('status'),
      rateLabel: picked('caregiver_rate'),
      payFinalized: flag(/var PAY_FINALIZED\s*=\s*(true|false)/),
      billFinalized: flag(/var BILL_FINALIZED\s*=\s*(true|false)/)
    };
  }
  async function loadForm(carelogId) {
    var res = await wsGet('/carelogs/edit-carelog/' + carelogId + '/?_=' + Date.now());
    if (res.status !== 200) { throw new Error('Carelog form returned HTTP ' + res.status + '.'); }
    var j = parseJSON(res.text);
    var html = j && typeof j.html === 'string' ? j.html : res.text;
    if (!/name="?pay_rate_method/.test(html)) { throw new Error('WellSky did not return the carelog form. Are you still logged in?'); }
    return parseEditForm(html);
  }
  async function postCarelog(carelogId, body, token) {
    var res = await wsPost('/carelogs/edit-carelog/' + carelogId + '/', body, token);
    var j = parseJSON(res.text);
    if (j && typeof j === 'object') { delete j.firebase_token; }
    if (res.status !== 200) { throw new Error('HTTP ' + res.status + (j ? ': ' + describe(j) : '')); }
    if (!j) { throw new Error('WellSky returned an unexpected response.'); }
    return j;
  }
  /* Full form, as WellSky's own Save sends it, with only the planned fields changed. */
  function buildBody(f, overrides) {
    var p = new URLSearchParams(), used = {}, hasNotes = false;
    function add(pair) {
      var n = pair[0], v = pair[1];
      if (n === 'notes') { hasNotes = true; }
      if (Object.prototype.hasOwnProperty.call(overrides, n)) { v = overrides[n]; used[n] = true; }
      p.append(n, v);
    }
    f.enabled.forEach(add);
    if (!hasNotes) { p.append('notes', ''); }
    f.disabled.forEach(add);
    var missing = Object.keys(overrides).filter(function (n) { return !used[n]; });
    if (missing.length) { throw new Error('The visit form has no ' + missing.join(', ') + ' field.'); }
    return p.toString();
  }
  /* ---------- Caregiver Hourly ---------- */
  var chCache = {};
  async function caregiverHourly(cgFormId) {
    if (!/^\d+$/.test(String(cgFormId || ''))) { throw new Error('No caregiver on the visit form.'); }
    if (chCache[cgFormId]) { return chCache[cgFormId]; }
    var r = await getWithRetry('/scheduling/caregiver-rate-info/' + cgFormId + '/?_=' + Date.now());
    var j = parseJSON(r.text);
    var hits = ((j && j.rates) || []).filter(function (x) {
      return /^caregiver hourly\b/i.test(clean(x.name || x.rate_name)) && String(x.rate_type) === '1';
    });
    if (hits.length !== 1) { throw new Error(hits.length ? 'More than one Caregiver Hourly rate' : 'Caregiver Hourly rate not found'); }
    chCache[cgFormId] = String(hits[0].rate_id);
    return chCache[cgFormId];
  }
  /* ---------- Daily care log (task marks and caregiver notes) ---------- */
  /* One task row: optional time cell, the task name (a link) followed by any caregiver comment, and the mark icon last. */
  function parseTaskRow(tr) {
    var cells = Array.prototype.slice.call(tr.querySelectorAll('td'));
    var last = cells.length ? cells[cells.length - 1] : null;
    var img = last ? last.querySelector('img') : null;
    var m = (img ? img.getAttribute('src') || '' : '').match(/(no_check|no_change|check)\.png/i);
    var k = m ? m[1].toLowerCase() : '';
    var mark = k === 'check' ? 'done' : (k === 'no_check' ? 'notDone' : 'unmarked');
    var mid = cells.slice(0, -1), time = '';
    if (mid.length > 1 && /\d{1,2}:\d{2}\s*[ap]/i.test(clean(mid[0].textContent))) { time = clean(mid.shift().textContent); }
    var a = null;
    mid.some(function (c) { a = c.querySelector('a'); return !!a; });
    var text = clean(mid.map(function (c) { return c.textContent; }).join(' '));
    var name = a ? clean(a.textContent) : text;
    var comment = '';
    if (a && name) { comment = clean(text.indexOf(name) === 0 ? text.slice(name.length) : text.replace(name, '')); }
    return { time: time, name: name, mark: mark, comment: comment, isNote: NOTE_TASK.test(name) };
  }
  /* Counts real tasks only. The General comment row and any comment typed on a task count as caregiver notes. */
  function readTasks(block) {
    var rows = Array.prototype.map.call(block.querySelectorAll('tr.task_record'), parseTaskRow);
    var c = { done: 0, notDone: 0, unmarked: 0, total: 0, notes: [], rows: rows };
    function note(s) { if (s && c.notes.indexOf(s) < 0) { c.notes.push(s); } }
    rows.forEach(function (t) {
      if (t.isNote) {
        if (t.comment) { note(t.comment); } else if (t.mark === 'done') { note('(General comment is marked, but no text was found)'); }
        return;
      }
      c.total++;
      c[t.mark]++;
      note(t.comment);
    });
    return c;
  }
  /* The task block for one visit: climb from the element that mentions the carelog to the nearest single div.tasks. */
  function findTaskBlock(doc, carelogId, visitsThatDay) {
    var id = String(carelogId);
    var hits = Array.prototype.filter.call(doc.querySelectorAll('*'), function (x) {
      return Array.prototype.some.call(x.attributes, function (a) { return a.value.indexOf(id) > -1; });
    });
    for (var i = 0; i < hits.length; i++) {
      var inside = hits[i].closest('div.tasks');
      if (inside) { return inside; }
      var node = hits[i];
      for (var up = 0; up < 8 && node; up++) {
        var found = node.querySelectorAll('div.tasks');
        if (found.length === 1) { return found[0]; }
        if (found.length > 1) { break; }
        node = node.parentElement;
      }
    }
    var all = doc.querySelectorAll('div.tasks');
    return all.length === 1 && visitsThatDay === 1 ? all[0] : null;
  }
  async function loadDailyLog(clientId, dateIso) {
    var r = await getWithRetry('/agency/ajax-patient-daily-logs/' + clientId + '/?date=' + encodeURIComponent(isoToMDY(dateIso)) + '&_=' + Date.now());
    return new DOMParser().parseFromString(r.text, 'text/html');
  }
  /* Aaron's clock-out rules. */
  function decideClockout(c) {
    var marked = c.done + c.notDone, hasNote = !!(c.notes && c.notes.length);
    if (!c.total) { return { manual: hasNote ? 'No tasks on this visit, but the caregiver left a note' : 'No task list was found for this visit' }; }
    if (c.unmarked && marked) { return { manual: 'Some tasks are marked and some are not (' + c.done + ' completed, ' + c.notDone + ' not completed, ' + c.unmarked + ' unmarked)' }; }
    if (c.unmarked) { return hasNote ? { manual: 'No tasks are marked, but the caregiver left a note', canMessage: true } : { follow: true }; }
    if (c.done >= 3) { return { mode: 'complete' }; }
    if (!c.done) { return { mode: 'notBillable' }; }
    return { manual: 'Only ' + c.done + ' task' + (c.done === 1 ? '' : 's') + ' marked Completed' };
  }
  /* =====================================================================
     Loading (read-only)
     ===================================================================== */
  function listPath(tag) {
    var p = new URLSearchParams();
    p.append('sEcho', '1');
    p.append('iColumns', String(LIST_COLS.length));
    p.append('sColumns', '');
    p.append('iDisplayStart', '0');
    p.append('iDisplayLength', '-1');
    LIST_COLS.forEach(function (c, i) { p.append('mDataProp_' + i, c); });
    p.append('sSearch', '');
    p.append('bRegex', 'false');
    LIST_COLS.forEach(function (c, i) {
      p.append('sSearch_' + i, '');
      p.append('bRegex_' + i, 'false');
      p.append('bSearchable_' + i, 'true');
      p.append('bSortable_' + i, 'true');
    });
    p.append('iSortCol_0', '0');
    p.append('sSortDir_0', 'asc');
    p.append('iSortingCols', '1');
    p.append('status_filter', '');
    p.append('tags_filter', tag || '');
    p.append('employment_screening_filter', '');
    p.append('column_filters', '');
    p.append('_', String(Date.now()));
    return '/caregivers/json?' + p.toString();
  }
  async function fetchList(tag) {
    var r = await getWithRetry(listPath(tag));
    var j = parseJSON(r.text);
    if (!j || !Array.isArray(j.aaData)) { throw new Error('WellSky did not return the caregiver list. Are you still logged in?'); }
    return j.aaData;
  }
  function parseCaregiver(row) {
    var cell = htmlRoot(row.caregiver), a = cell.querySelector('a');
    var href = a ? (a.getAttribute('href') || '') : '';
    var nm = personNames(a ? a.textContent : cell.textContent);
    var mobileHtml = String(row.mobile || '');
    return {
      cg: (href.match(/\/caregivers\/(\d+)/) || [])[1] || '',
      pid: String(row['profile-id'] || (a && a.getAttribute('data-profile_id')) || ''),
      name: nm.name, first: nm.first,
      mobile: clean(htmlRoot(mobileHtml).textContent),
      textable: /send-email/.test(mobileHtml)
    };
  }
  async function loadPayroll(range, progress) {
    var page = await getWithRetry('/accounting/payroll/', 120000);
    var ids = [], re = /new\s+CaregiverGroup\(\s*['"]?(\d+)/g, m;
    while ((m = re.exec(page.text))) { if (ids.indexOf(m[1]) < 0) { ids.push(m[1]); } }
    if (!ids.length) { throw new Error('No caregivers were found on the Payroll page. Make sure you are logged in to WellSky.'); }
    var batches = [];
    for (var i = 0; i < ids.length; i += 12) { batches.push(ids.slice(i, i + 12)); }
    var groups = {}, pending = 0, done = 0;
    await pool(batches, 4, async function (batch) {
      var last = null, left = 0;
      for (var a = 1; a <= 4; a++) {
        var p = new URLSearchParams();
        p.append('from_date', isoToMDY(range.fromIso));
        p.append('to_date', isoToMDY(range.toIso));
        p.append('billing_type', '');
        batch.forEach(function (id) { p.append('ids[]', id); });
        p.append('filter_by_clients', 'false');
        p.append('_', String(Date.now()));
        try {
          var r = await getWithRetry('/accounting/billing/caregiver/?' + p.toString(), 120000);
          var j = parseJSON(r.text);
          if (!j || j.success === false) { throw new Error(j ? describe(j) : 'WellSky did not return payroll data.'); }
          (j.groups || []).forEach(function (g) { groups[g.id] = g; });
          last = null;
          left = (j.pending_carelogs_ids || []).length;
          if (!left && !(j.pending_items_ids || []).length) { break; }
        } catch (e) {
          if (e.fatal) { throw e; }
          last = e;
        }
        await sleep(1500 * a);
      }
      if (last) { throw last; }
      pending += left;
      done++;
      progress('Loading payroll: ' + done + ' of ' + batches.length + ' caregiver batches', 10 + Math.round(25 * done / batches.length));
    });
    var rows = [];
    Object.keys(groups).forEach(function (gid) {
      var grp = groups[gid].table_dict && groups[gid].table_dict.group;
      if (!grp) { return; }
      var obj = grp.obj || {};
      var keys = [obj.caregiver && obj.caregiver.id, obj.id].filter(function (x) { return x != null && x !== ''; }).map(String);
      var cgName = personNames(obj.name || '');
      (grp.rows || []).forEach(function (r) {
        if (!r || !r.obj || !r.obj.id) { return; }
        var link = htmlRoot(r.name).querySelector('a[href*="/clients/"]');
        var client = personNames(link ? link.textContent : htmlRoot(r.name).textContent);
        rows.push({
          carelogId: String(r.obj.id),
          isVisit: r.is_carelog === true && r.is_travel !== true,
          cgKeys: keys,
          cgFormId: obj.caregiver && obj.caregiver.id != null ? String(obj.caregiver.id) : '',
          cgName: cgName.name,
          clientName: client.name, clientShort: client.short,
          clientId: link ? ((link.getAttribute('href') || '').match(/\/clients\/(\d+)/) || [])[1] || '' : '',
          when: clean(r.carelog && r.carelog.clock_in_localized),
          hours: num(r.reg_formatted) + (Number(r.ot) || 0) + (Number(r.dot) || 0),
          rate: num(r.rate_amount),
          total: num(r.total_amount),
          notPayable: r.not_payable === true || String(r.rate_type) === '4',
          pendingCalc: r.is_pending_calculation === true,
          locked: !!(r.finalized || r.exported || r.excel_exported || r.in_closed_financial_period || (r.obj && r.obj.pay_finalized))
        });
      });
    });
    return { rows: rows, pending: pending };
  }
  /* Live View weeks (relative to this week) that cover the range. */
  function weekOffsets(range) {
    var today = new Date();
    today.setHours(0, 0, 0, 0);
    var thisSun = new Date(today);
    thisSun.setDate(today.getDate() - today.getDay());
    var out = [];
    var d = new Date(range.from);
    d.setDate(d.getDate() - d.getDay());
    while (d <= range.to) {
      var n = Math.round((d - thisSun) / (7 * 86400000));
      if (n <= 0 && out.indexOf(n) < 0) { out.push(n); }
      d.setDate(d.getDate() + 7);
    }
    return out;
  }
  function parseTiles(html) {
    var doc = new DOMParser().parseFromString(html, 'text/html');
    var rows = doc.querySelectorAll('tr.sched_row');
    if (!rows.length) { throw new Error('No clients were found on the Live View page. Make sure you are logged in to WellSky.'); }
    var out = [];
    Array.prototype.forEach.call(rows, function (row) {
      var cid = row.getAttribute('data-client-id') || '';
      var a = row.querySelector('.person-name a');
      var client = personNames(a ? a.textContent : '');
      Array.prototype.forEach.call(row.querySelectorAll('._event'), function (ev) {
        var id = ev.getAttribute('data-event-id') || '';
        var type = ev.getAttribute('data-event-type') || '';
        if (!id) { return; }
        var s = parseEvt(ev.getAttribute('data-start')), e = parseEvt(ev.getAttribute('data-end'));
        var cgA = ev.querySelector('a.name[href*="/caregivers/"]') || ev.querySelector('a[href*="/caregivers/"]');
        var cgName = personNames(cgA ? cgA.textContent : '');
        out.push({
          id: id, type: type, cls: ' ' + ev.className + ' ',
          clientId: cid, clientName: client.name, clientShort: client.short,
          cg: cgA ? ((cgA.getAttribute('href') || '').match(/\/caregivers\/(\d+)/) || [])[1] || '' : '',
          cgName: cgA ? cgName.name : '',
          dateIso: s ? s.iso : '', startMin: s ? s.min : null, endMin: e ? e.min : null
        });
      });
    });
    return out;
  }
  async function loadTiles(range, progress) {
    var weeks = weekOffsets(range), seen = {}, out = [];
    for (var i = 0; i < weeks.length; i++) {
      progress('Loading Live View (week ' + (i + 1) + ' of ' + weeks.length + '). This page is slow, often 30\u201360 seconds...', 36 + Math.round(16 * i / weeks.length));
      var r = await getWithRetry('/dashboard/live/weekly/?weeks=' + weeks[i] + '&reloading=true', 240000);
      parseTiles(r.text).forEach(function (t) {
        var k = t.type + ':' + t.id;
        if (!seen[k]) { seen[k] = 1; out.push(t); }
      });
    }
    return out;
  }
  function tileStarted(t, now) {
    if (!t.dateIso || t.startMin == null) { return false; }
    var d = fromISO(t.dateIso);
    d.setMinutes(t.startMin);
    return d.getTime() < now;
  }
  function tileTime(t) { return t.startMin == null ? '' : minText(t.startMin) + (t.endMin == null ? '' : '\u2013' + minText(t.endMin)); }
  /* =====================================================================
     The review run: read everything, then propose fixes. Nothing is saved here.
     ===================================================================== */
  function byCgDate(a, b) {
    return String(a.cgName).localeCompare(String(b.cgName)) || String(a.dateIso).localeCompare(String(b.dateIso)) || String(a.carelogId).localeCompare(String(b.carelogId));
  }
  function fromTile(t) {
    return {
      carelogId: t.type === 'care_log' ? t.id : '', shiftId: t.type === 'shift' ? t.id : '',
      cg: t.cg, cgName: t.cgName, clientId: t.clientId, clientName: t.clientName, clientShort: t.clientShort,
      dateIso: t.dateIso, timeText: tileTime(t)
    };
  }
  function addManual(d, base, area, reason, canMessage) {
    var m = Object.assign({}, base, { key: 'm' + (d.manual.length + 1), area: area, reason: reason, canMessage: !!canMessage });
    d.manual.push(m);
    return m;
  }
  function addFollow(d, base, type) {
    var cgInfo = d.cgByCg[base.cg];
    var f = Object.assign({}, base, {
      key: 'f' + (d.follow.length + 1), type: type,
      status: d.skipMsg ? 'skipped' : (cgInfo && /^\d+$/.test(cgInfo.pid) ? 'to-message' : 'no-profile')
    });
    d.follow.push(f);
    return f;
  }
  async function planClock(d, v, mode, counts) {
    var f = v.f, base = v.base, id = base.carelogId;
    var c0 = toSec(f.val('date_start'), f.val('time_start'));
    var s0 = toSec(f.val('sched_date_start'), f.val('sched_time_start'));
    var s1 = toSec(f.val('sched_date_end'), f.val('sched_time_end'));
    if (c0 == null) { addManual(d, base, 'Clock-outs', 'Missed clock-out, but PayPrep could not read the clock-in time'); return; }
    if (f.payFinalized === 'true' || f.billFinalized === 'true') { addManual(d, base, 'Clock-outs', 'Missed clock-out, but billing or payroll is already finalized'); return; }
    var len, warn = '';
    if (mode === 'complete') {
      if (s0 == null || s1 == null || s1 <= s0 || s1 - s0 > 16 * 3600) { addManual(d, base, 'Clock-outs', 'Tasks are complete, but PayPrep could not read the scheduled time'); return; }
      len = s1 - s0;
    } else {
      len = 3600;
      if (s0 != null && Math.abs(c0 - s0) > NB_WARN_SEC) {
        warn = 'Clock-in was ' + durText(Math.abs(c0 - s0)) + (c0 < s0 ? ' before' : ' after') + ' the scheduled start';
      }
    }
    var needed = ['date_end', 'time_end', 'bill_total_hours', 'bill_official_start_date', 'bill_official_start_time',
      'bill_official_end_date', 'bill_official_end_time', 'pay_total_hours', 'pay_official_start_date', 'pay_official_start_time',
      'pay_official_end_date', 'pay_official_end_time', 'bill_rate_method', 'pay_rate_method', 'caregiver_rate', 'pay_rate_custom_amount'];
    var missing = needed.filter(function (n) { return !f.has(n); });
    if (missing.length) { addManual(d, base, 'Clock-outs', 'The visit form has no ' + missing.join(', ') + ' field'); return; }
    function officialStart(dn, tn) { var x = toSec(f.val(dn), f.val(tn)); return x != null && Math.abs(x - c0) < 60 ? x : c0; }
    var bs = officialStart('bill_official_start_date', 'bill_official_start_time');
    var ps = officialStart('pay_official_start_date', 'pay_official_start_time');
    /* Office Training paid at Training Hourly (RN) may stay under 1 hour. */
    var training = isTrainingClient(base.clientName) && TRAINING_RATE.test(f.rateLabel);
    var end = c0 + len, payH = training ? len / 3600 : Math.max(1, len / 3600);
    var o = {
      date_end: fmtDate(end), time_end: fmtHM(end),
      bill_total_hours: hoursStr(len / 3600),
      bill_official_start_date: fmtDate(bs), bill_official_start_time: fmtHMS(bs),
      bill_official_end_date: fmtDate(bs + len), bill_official_end_time: fmtHMS(bs + len),
      pay_total_hours: hoursStr(payH),
      pay_official_start_date: fmtDate(ps), pay_official_start_time: fmtHMS(ps),
      pay_official_end_date: fmtDate(ps + payH * 3600), pay_official_end_time: fmtHMS(ps + payH * 3600)
    };
    if (mode === 'notBillable') { o.bill_rate_method = '4'; }
    var payRate = f.val('pay_rate_method') === '4' || !f.val('caregiver_rate');
    if (payRate) {
      try { var ch = await caregiverHourly(f.val('caregiver')); } catch (e) {
        if (e.fatal) { throw e; }
        addManual(d, base, 'Clock-outs', 'Missed clock-out with no pay rate, and ' + e.message);
        return;
      }
      o.pay_rate_method = '1';
      o.caregiver_rate = ch;
      o.pay_rate_custom_amount = '0.00';
    }
    d.clock.push(Object.assign({}, base, {
      key: 'c' + id, kind: 'clock', mode: mode, counts: counts, warn: warn,
      plan: { overrides: o, endSec: end, len: len, payH: payH, payRate: payRate, payRateWas: f.val('pay_rate_method') === '4' ? 'Not Payable' : 'blank', billStart: bs, payStart: ps },
      snap: { c0: c0 }, clockIn: shortTime(c0),
      checked: true, state: 'ready', message: '', result: null
    }));
  }
  async function planPay(d, job) {
    var r = job.r, base = job.base, f;
    try { f = await loadForm(r.carelogId); } catch (e) {
      if (e.fatal) { throw e; }
      addManual(d, base, 'Pay', 'Pay problem, but the visit could not be opened: ' + e.message);
      return;
    }
    base.dateIso = mdyToIso(f.val('date_start')) || base.dateIso;
    var a = toSec(f.val('date_start'), f.val('time_start')), b = toSec(f.val('date_end'), f.val('time_end'));
    if (a != null && b != null) { base.timeText = shortTime(a) + '\u2013' + shortTime(b); }
    /* Office Training paid at Training Hourly (RN): under 1 hour is fine, so skip it. */
    if (job.training && TRAINING_RATE.test(f.rateLabel)) { d.stats.trainingSkipped++; return; }
    if (job.hold) { addManual(d, base, 'Pay', job.hold); return; }
    if (f.payFinalized === 'true') { addManual(d, base, 'Pay', 'Pay problem, but payroll for this visit is already finalized'); return; }
    var curH = num(f.val('pay_total_hours')), method = f.val('pay_rate_method');
    var needH = curH < 1 - 1e-6;
    var needRate = job.noRate || method === '4' || !f.val('caregiver_rate');
    if (job.under && !needH) { addManual(d, base, 'Pay', 'Payroll shows ' + hrsText(r.hours) + ' but the visit form shows ' + hrsText(curH)); return; }
    if (!needH && !needRate) { return; }
    var o = {};
    if (needH) {
      var ps = toSec(f.val('pay_official_start_date'), f.val('pay_official_start_time'));
      if (ps == null) { addManual(d, base, 'Pay', 'Pay hours are under 1, but PayPrep could not read the pay start time'); return; }
      o.pay_total_hours = '1';
      o.pay_official_end_date = fmtDate(ps + 3600);
      o.pay_official_end_time = fmtHMS(ps + 3600);
    }
    if (needRate) {
      try { var ch = await caregiverHourly(f.val('caregiver')); } catch (e) {
        if (e.fatal) { throw e; }
        addManual(d, base, 'Pay', 'Pay rate is missing, and ' + e.message);
        return;
      }
      o.pay_rate_method = '1';
      o.caregiver_rate = ch;
      o.pay_rate_custom_amount = '0.00';
    }
    var missing = Object.keys(o).filter(function (n) { return !f.has(n); });
    if (missing.length) { addManual(d, base, 'Pay', 'The visit form has no ' + missing.join(', ') + ' field'); return; }
    d.pay.push(Object.assign({}, base, {
      key: 'p' + r.carelogId, kind: 'pay', needH: needH, needRate: needRate,
      curH: curH, notPayable: method === '4', rateNow: r.rate,
      plan: { overrides: o },
      snap: { payHours: f.val('pay_total_hours'), payMethod: method, cgRate: f.val('caregiver_rate') },
      checked: true, state: 'ready', message: '', result: null
    }));
  }
  async function runReview(range, skipMsg, progress) {
    var now = Date.now();
    var d = {
      range: range, skipMsg: skipMsg, cgByCg: {}, paper: {}, paperCount: 0, dayCount: {},
      clock: [], pay: [], manual: [], follow: [], info: [], warnings: [], stats: { trainingSkipped: 0 }, kaId: ''
    };
    function isPaper(keys) { return keys.some(function (k) { return k && d.paper[String(k)]; }); }
    progress('Loading caregivers...', 2);
    (await fetchList('')).forEach(function (row) { var c = parseCaregiver(row); if (c.cg) { d.cgByCg[c.cg] = c; } });
    progress('Loading the Paper Timecards tag...', 6);
    (await fetchList(PAPER_TAG)).forEach(function (row) {
      var c = parseCaregiver(row);
      if (c.cg) { d.paper[c.cg] = 1; d.paperCount++; }
      if (c.pid) { d.paper[c.pid] = 1; }
    });
    progress('Loading payroll...', 9);
    var pay = await loadPayroll(range, progress);
    if (pay.pending) { d.warnings.push('WellSky still lists ' + plural(pay.pending, 'visit') + ' as pending after several retries, so ' + (pay.pending === 1 ? 'it was' : 'they were') + ' not checked for pay problems.'); }
    var onPayroll = {};
    pay.rows.forEach(function (r) { onPayroll[r.carelogId] = 1; if (!d.kaId && r.isVisit) { d.kaId = r.carelogId; } });
    var tiles = await loadTiles(range, progress);
    var inRange = tiles.filter(function (t) {
      return t.dateIso >= range.fromIso && t.dateIso <= range.toIso && tileStarted(t, now) &&
        !/ CANCEL/.test(t.cls) && t.cls.indexOf(' OPEN_SHIFT ') < 0;
    });
    inRange.forEach(function (t) {
      if (t.type === 'care_log') { var k = t.clientId + '|' + t.dateIso; d.dayCount[k] = (d.dayCount[k] || 0) + 1; }
    });
    var toOpen = inRange.filter(function (t) { return t.type === 'care_log' && !onPayroll[t.id]; });
    inRange.filter(function (t) { return t.type === 'shift' && t.cg; }).forEach(function (t) {
      var base = fromTile(t);
      if (isPaper([t.cg])) { addManual(d, base, 'Clock-outs', 'Paper Timecards caregiver: shift was never clocked in'); }
      else { addFollow(d, base, 'noClockIn'); }
    });
    var inProg = [], opened = 0;
    progress('Checking ' + plural(toOpen.length, 'visit') + ' that are not on payroll...', 55);
    await pool(toOpen, 4, async function (t) {
      var base = fromTile(t), f;
      try { f = await loadForm(t.id); } catch (e) {
        if (e.fatal) { throw e; }
        addManual(d, base, 'Clock-outs', 'Visit is not on payroll and could not be opened: ' + e.message);
        return;
      } finally {
        opened++;
        if (opened % 5 === 0 || opened === toOpen.length) { progress('Checking visits not on payroll: ' + opened + ' of ' + toOpen.length, 55 + Math.round(20 * opened / Math.max(1, toOpen.length))); }
      }
      if (!d.kaId) { d.kaId = t.id; }
      var label = f.statusLabel, ts = clean(f.val('time_start')), te = clean(f.val('time_end'));
      base.dateIso = mdyToIso(f.val('date_start')) || base.dateIso;
      if (/^cancel/i.test(label)) { return; }
      var paper = isPaper([t.cg, f.val('caregiver')]);
      if (/not\s*complete/i.test(label) || !ts) {
        if (paper) { addManual(d, base, 'Clock-outs', 'Paper Timecards caregiver: visit was never clocked in'); }
        else { addFollow(d, base, 'noClockIn'); }
      } else if (!te) {
        base.timeText = 'In ' + shortTime(toSec(f.val('date_start'), ts) || 0) + ', no clock-out';
        if (paper) { addManual(d, base, 'Clock-outs', 'Paper Timecards caregiver: missed clock-out'); }
        else { inProg.push({ t: t, f: f, base: base }); }
      } else {
        d.info.push(Object.assign(base, { reason: 'Complete in WellSky (' + (label || 'no status label') + ') but not on this payroll' }));
      }
    });
    var days = {};
    inProg.forEach(function (v) { var k = v.t.clientId + '|' + v.base.dateIso; (days[k] = days[k] || []).push(v); });
    var dayKeys = Object.keys(days), dayDone = 0;
    await pool(dayKeys, 4, async function (k) {
      var list = days[k], v0 = list[0], doc = null, err = '';
      var count = d.dayCount[k] || 0;
      if (/^\d+$/.test(v0.t.clientId)) {
        try { doc = await loadDailyLog(v0.t.clientId, v0.base.dateIso); } catch (e) {
          if (e.fatal) { throw e; }
          err = e.message;
        }
      } else { err = 'no client id'; }
      for (var i = 0; i < list.length; i++) {
        var v = list[i];
        if (!doc) { addManual(d, v.base, 'Clock-outs', 'Missed clock-out, but the daily care log could not be loaded (' + err + ')'); continue; }
        var block = findTaskBlock(doc, v.base.carelogId, count);
        if (!block) { addManual(d, v.base, 'Clock-outs', 'Missed clock-out, but PayPrep could not find this visit\u2019s tasks in the daily care log'); continue; }
        var counts = readTasks(block), dec = decideClockout(counts);
        if (dec.follow) { addFollow(d, v.base, 'missedOut'); continue; }
        if (dec.manual) { addManual(d, v.base, 'Clock-outs', 'Missed clock-out. ' + dec.manual, dec.canMessage); continue; }
        await planClock(d, v, dec.mode, counts);
      }
      dayDone++;
      progress('Reading task lists: ' + dayDone + ' of ' + dayKeys.length, 76 + Math.round(10 * dayDone / Math.max(1, dayKeys.length)));
    });
    var payJobs = [];
    var visits = pay.rows.filter(function (r) { return r.isVisit; });
    d.stats.payVisits = visits.length;
    visits.forEach(function (r) {
      var md = /^(\d{1,2})\/(\d{1,2})/.exec(r.when), guess = '';
      if (md) {
        var y = range.from.getFullYear();
        if (+md[1] < range.from.getMonth() + 1) { y = range.to.getFullYear(); }
        guess = y + '-' + pad(+md[1]) + '-' + pad(+md[2]);
      }
      var base = {
        carelogId: r.carelogId, shiftId: '', cg: d.cgByCg[r.cgFormId] ? r.cgFormId : '', cgKeys: r.cgKeys, cgName: r.cgName,
        clientId: r.clientId, clientName: r.clientName, clientShort: r.clientShort, dateIso: guess, timeText: r.when.replace(/^\d{1,2}\/\d{1,2}\s*/, '')
      };
      var under = r.hours < 1 - 1e-6, noRate = r.notPayable || r.rate === 0;
      if (!under && !noRate) {
        if (r.total === 0) { addManual(d, base, 'Pay', 'Total pay is $0 even though the pay hours and rate look right'); }
        return;
      }
      var what = [under ? 'pay hours ' + hrsText(r.hours) : '', noRate ? (r.notPayable ? 'Not Payable' : 'pay rate $0') : ''].filter(Boolean).join(', ');
      var hold = isPaper(r.cgKeys) ? 'Paper Timecards caregiver: ' + what
        : (r.pendingCalc ? 'WellSky is still calculating pay for this visit (' + what + ')'
          : (r.locked ? 'Payroll for this visit is already finalized or exported (' + what + ')' : ''));
      /* Office Training under 1 hour: open the visit to check for the Training Hourly (RN) rate before flagging anything. */
      var training = under && !noRate && isTrainingClient(r.clientName);
      if (hold && !training) { addManual(d, base, 'Pay', hold); }
      else { payJobs.push({ r: r, base: base, under: under, noRate: noRate, training: training, hold: hold }); }
    });
    progress('Preparing pay fixes for ' + plural(payJobs.length, 'visit') + '...', 88);
    await pool(payJobs, 3, function (job) { return planPay(d, job); });
    d.stats.tiles = inRange.length;
    d.stats.notOnPayroll = toOpen.length;
    d.clock.sort(byCgDate);
    d.pay.sort(byCgDate);
    d.manual.sort(byCgDate);
    d.follow.sort(byCgDate);
    d.info.sort(byCgDate);
    if (!d.paperCount) { d.warnings.push('No caregivers have the Paper Timecards tag (' + PAPER_TAG + '), so no visits were sent straight to manual review for it.'); }
    progress('Done.', 100);
    return d;
  }
  /* =====================================================================
     Applying approved fixes: check with WellSky, save, reload, verify. Stops at the first problem.
     ===================================================================== */
  function savedError(msg) { var e = new Error(msg); e.saved = true; return e; }
  function near(a, b) { return Math.abs(Number(a) - Number(b)) < 0.006; }
  function verify(it, f1, f2) {
    var o = it.plan.overrides, p = [];
    function same(n) { if (f2.val(n) !== f1.val(n)) { p.push(n + ' changed (' + (f1.val(n) || 'blank') + ' \u2192 ' + (f2.val(n) || 'blank') + ')'); } }
    function sameTime(dn, tn) { if (toSec(f2.val(dn), f2.val(tn)) !== toSec(f1.val(dn), f1.val(tn))) { p.push(dn.replace(/_date$/, '') + ' changed'); } }
    function isTime(dn, tn, label) {
      if (toSec(f2.val(dn), f2.val(tn)) !== toSec(o[dn], o[tn])) { p.push(label + ' is ' + (clean(f2.val(dn) + ' ' + f2.val(tn)) || 'blank')); }
    }
    ['patient', 'caregiver', 'client_rate'].forEach(same);
    sameTime('date_start', 'time_start');
    if (it.kind === 'clock') {
      isTime('date_end', 'time_end', 'clock-out');
      /* Billing end and bill hours are not checked: WellSky may set its own billing time (for example 1 hour),
         and Aaron confirmed that is normal. */
      isTime('pay_official_end_date', 'pay_official_end_time', 'pay end');
      if (o.bill_rate_method && f2.val('bill_rate_method') !== o.bill_rate_method) { p.push('bill method is ' + f2.val('bill_rate_method') + ', not Not Billable (4)'); }
      if (!o.bill_rate_method) { same('bill_rate_method'); }
    } else {
      sameTime('date_end', 'time_end');
      ['bill_total_hours', 'bill_rate_method', 'status'].forEach(same);
      sameTime('bill_official_start_date', 'bill_official_start_time');
      sameTime('bill_official_end_date', 'bill_official_end_time');
      if (o.pay_official_end_date) { isTime('pay_official_end_date', 'pay_official_end_time', 'pay end'); }
    }
    if (o.pay_total_hours && !near(f2.val('pay_total_hours'), o.pay_total_hours)) { p.push('pay hours are ' + f2.val('pay_total_hours')); }
    if (!o.pay_total_hours) { same('pay_total_hours'); }
    if (o.pay_rate_method) {
      if (f2.val('pay_rate_method') !== '1') { p.push('pay method is ' + f2.val('pay_rate_method') + ', not Hourly (1)'); }
      if (f2.val('caregiver_rate') !== o.caregiver_rate) { p.push('pay rate is not Caregiver Hourly'); }
      if (!(num(f2.val('pay_rate_custom_amount')) > 0)) { p.push('pay rate amount is still $' + (f2.val('pay_rate_custom_amount') || '0')); }
    } else {
      same('pay_rate_method');
      same('caregiver_rate');
    }
    return p;
  }
  async function applyOne(it) {
    var id = it.carelogId;
    var f1 = await loadForm(id);
    if (f1.payFinalized === 'true') { throw new Error('Payroll was finalized since the review.'); }
    if (it.kind === 'clock') {
      if (clean(f1.val('time_end'))) { throw new Error('This visit has a clock-out now (' + f1.val('time_end') + '). Run PayPrep again.'); }
      if (toSec(f1.val('date_start'), f1.val('time_start')) !== it.snap.c0) { throw new Error('The clock-in changed since the review. Run PayPrep again.'); }
    } else if (f1.val('pay_total_hours') !== it.snap.payHours || f1.val('pay_rate_method') !== it.snap.payMethod || f1.val('caregiver_rate') !== it.snap.cgRate) {
      throw new Error('Pay hours or pay rate changed since the review. Run PayPrep again.');
    }
    if (!f1.token) { throw new Error('No form token found.'); }
    var body = buildBody(f1, it.plan.overrides);
    var v;
    try { v = await postCarelog(id, body + '&validate_only=true', f1.token); }
    catch (e) { throw new Error('WellSky check step: ' + e.message); }
    if (v.success !== true) { throw new Error('WellSky check failed: ' + describe(v)); }
    if (v.show_reason_code_dialog) { throw new Error('WellSky is asking for a reason code. Fix this one by hand.'); }
    var s;
    try { s = await postCarelog(id, body, f1.token); }
    catch (e) { throw savedError('Save step: ' + e.message + '. It may or may not have saved.'); }
    if (s.success !== true) { throw savedError('Save step did not report success: ' + describe(s) + '. It may or may not have saved.'); }
    var f2;
    try { f2 = await loadForm(id); }
    catch (e) { throw savedError('Saved, but could not reload to verify: ' + e.message); }
    var problems = verify(it, f1, f2);
    if (problems.length) { throw savedError('Saved, but verification found: ' + problems.join('; ')); }
    return {
      timeEnd: f2.val('time_end'), payHours: f2.val('pay_total_hours'),
      payAmount: f2.val('pay_rate_custom_amount'), billMethod: f2.val('bill_rate_method')
    };
  }
  function changeText(it) {
    var o = it.plan.overrides, out = [];
    if (it.kind === 'clock') {
      out.push('Clock-out ' + shortTime(it.plan.endSec) + ' (' + durText(it.plan.len) + (it.mode === 'complete' ? ', the scheduled length' : '') + ')');
      if (o.bill_rate_method === '4') { out.push('Not Billable'); }
      if (it.plan.payH > it.plan.len / 3600 + 1e-6) { out.push('pay hours 1'); }
    } else if (it.needH) {
      out.push('Pay hours ' + hrsText(it.curH) + ' \u2192 1 h');
    }
    if (o.pay_rate_method) { out.push('pay rate ' + (it.kind === 'pay' ? (it.notPayable ? 'Not Payable' : '$' + (it.rateNow || 0).toFixed(2)) : it.plan.payRateWas) + ' \u2192 Caregiver Hourly'); }
    return out.join(' \u00b7 ');
  }
  function logLine(status, it, res, err) {
    var parts = [status, it.kind === 'clock' ? 'Clock-out' : 'Pay', it.dateIso ? isoToMDY(it.dateIso) : '', it.cgName, it.clientName, it.timeText, 'Carelog ' + it.carelogId, changeText(it)];
    if (res && res.payAmount && it.plan.overrides.pay_rate_method) { parts.push('pay rate now $' + res.payAmount); }
    if (err) { parts.push('Error: ' + err); }
    return parts.filter(Boolean).join(' | ');
  }
  async function runApply(kind) {
    var list = (kind === 'clock' ? state.data.clock : state.data.pay).filter(function (it) { return it.checked && it.state === 'ready'; });
    if (!list.length || state.applying) { return; }
    state.applying = true;
    state.stopRequested = false;
    renderAll();
    state.log.push('PayPrep change log \u2014 ' + new Date().toLocaleString() + ' \u2014 ' + (kind === 'clock' ? 'Clock-outs' : 'Pay') + ' \u2014 week ' + isoToMDY(state.data.range.fromIso) + ' to ' + isoToMDY(state.data.range.toIso));
    var verified = 0;
    for (var i = 0; i < list.length; i++) {
      var it = list[i];
      if (state.stopRequested) {
        for (var k = i; k < list.length; k++) { list[k].state = 'skipped'; }
        state.log.push('STOPPED by user. ' + plural(list.length - i, 'visit') + ' not attempted.');
        break;
      }
      it.state = 'saving';
      setFixStatus(kind, 'Saving ' + (i + 1) + ' of ' + list.length + '...');
      renderFix(kind);
      try {
        it.result = await applyOne(it);
        it.state = 'done';
        verified++;
        state.log.push(logLine('VERIFIED', it, it.result, ''));
      } catch (e) {
        var msg = (e && e.message) || String(e);
        it.state = 'failed';
        it.message = msg;
        it.saved = !!(e && e.saved);
        state.log.push(logLine(e && e.saved ? 'CHECK MANUALLY' : 'FAILED - NOT SAVED', it, null, msg));
        for (var j = i + 1; j < list.length; j++) { list[j].state = 'skipped'; }
        if (i + 1 < list.length) { state.log.push('STOPPED after a problem. ' + plural(list.length - i - 1, 'visit') + ' not attempted.'); }
        break;
      }
      renderFix(kind);
      writeLog();
      await sleep(350);
    }
    list.forEach(function (x) { if (x.state === 'skipped') { x.state = 'ready'; x.notAttempted = true; } });
    state.log.push('');
    state.applying = false;
    setFixStatus(kind, verified + ' of ' + list.length + ' saved and verified.' + (verified < list.length ? ' See the Review tab for anything that needs a look.' : ''));
    writeLog();
    renderAll();
  }
  /* =====================================================================
     Rendering
     ===================================================================== */
  var KINDS = { clock: 'Clock-outs', pay: 'Pay' };
  function pill(kind, text, title) { return el('span', { class: 'pill pill-' + kind + ' pill-wrap', text: text, title: title || null }); }
  function cgLink(it) {
    if (!it.cg) { return it.cgName || '(no caregiver)'; }
    return el('a', { href: state.wellskyOrigin + '/caregivers/' + it.cg + '/', target: '_blank', rel: 'noopener', text: it.cgName || 'Caregiver' });
  }
  function clientLink(it) {
    if (!it.clientId) { return it.clientName || ''; }
    return el('a', { href: state.wellskyOrigin + '/clients/' + it.clientId + '/', target: '_blank', rel: 'noopener', text: it.clientName || 'Client' });
  }
  function table(head, rows, cls) {
    return el('table', { class: 'report ' + (cls || '') }, [
      el('thead', null, [el('tr', null, head.map(function (h) { return el('th', null, [h]); }))]),
      el('tbody', null, rows)
    ]);
  }
  function td(kids, cls) { return el('td', cls ? { class: cls } : null, Array.isArray(kids) ? kids : [kids]); }
  function statusPill(it) {
    switch (it.state) {
      case 'saving': return pill('warn', 'Saving\u2026');
      case 'done': return pill('ok', 'Verified \u2713');
      case 'failed': return pill('bad', (it.saved ? 'Check by hand: ' : 'Not saved: ') + it.message);
      default: return it.notAttempted ? pill('muted', 'Not attempted') : pill('ok', 'Ready');
    }
  }
  function taskText(c) {
    if (!c) { return ''; }
    return c.done + ' completed' + (c.notDone ? ', ' + c.notDone + ' not completed' : '');
  }
  function fixRows(kind) {
    var items = kind === 'clock' ? state.data.clock : state.data.pay;
    var busy = state.applying || state.running;
    return items.map(function (it) {
      var sel = it.state === 'ready';
      var cb = el('input', {
        type: 'checkbox', class: 'fix-check', 'data-key': it.key, checked: it.checked && sel, disabled: !sel || busy,
        'aria-label': 'Approve the fix for ' + it.cgName + ' on ' + dayLabel(it.dateIso)
      });
      var change = [el('strong', { text: changeText(it) })];
      if (it.warn) { change.push(el('br')); change.push(pill('warn', '\u26A0 ' + it.warn)); }
      var cells = kind === 'clock'
        ? [td(cb, 'col-check'), td(cgLink(it)), td(clientLink(it)), td(dayLabel(it.dateIso), 'nowrap'), td(it.timeText, 'nowrap'), td(taskText(it.counts)), td(change), td(statusPill(it))]
        : [td(cb, 'col-check'), td(cgLink(it)), td(clientLink(it)), td(dayLabel(it.dateIso), 'nowrap'), td(it.timeText, 'nowrap'),
          td([it.needH ? 'Pay hours ' + hrsText(it.curH) : '', it.needH && it.needRate ? el('br') : null, it.needRate ? (it.notPayable ? 'Not Payable' : 'Pay rate $' + (it.rateNow || 0).toFixed(2)) : '']),
          td(change), td(statusPill(it))];
      return el('tr', { class: 'state-' + it.state }, cells);
    });
  }
  function renderFix(kind) {
    if (!state.data) { return; }
    var items = kind === 'clock' ? state.data.clock : state.data.pay;
    var wrap = $('table-' + kind);
    clearNode(wrap);
    if (!items.length) {
      wrap.appendChild(el('div', { class: 'empty', text: kind === 'clock' ? 'No clock-outs can be fixed automatically. Anything that needs a look is on the Review tab.' : 'No pay problems to fix. \uD83C\uDF89' }));
    } else {
      var head = kind === 'clock'
        ? [el('span', { class: 'sr-only', text: 'Approve' }), 'Caregiver', 'Client', 'Date', 'Visit', 'Tasks', 'Proposed change', 'Status']
        : [el('span', { class: 'sr-only', text: 'Approve' }), 'Caregiver', 'Client', 'Date', 'Time', 'Problem', 'Proposed change', 'Status'];
      wrap.appendChild(table(head, fixRows(kind), 'fix-table'));
    }
    var ready = items.filter(function (it) { return it.state === 'ready'; });
    var n = ready.filter(function (it) { return it.checked; }).length;
    var busy = state.applying || state.running;
    var confirmOpen = !$('confirm-' + kind).classList.contains('hidden');
    $('applyBar-' + kind).classList.toggle('hidden', !items.length);
    $('apply-' + kind).textContent = 'Apply selected (' + n + ')';
    $('apply-' + kind).disabled = busy || !n || confirmOpen || !canWrite();
    $('all-' + kind).disabled = busy || !ready.length;
    $('none-' + kind).disabled = busy || !ready.length;
    $('stop-' + kind).classList.toggle('hidden', !state.applying);
    $('count-' + kind).textContent = ready.length;
    var notice = canWrite() ? '' : (!EMBEDDED ? 'Fixes can only be applied when PayPrep is opened with the bookmarklet inside WellSky.' : 'Your PayPrep bookmark is out of date. Re-install it from the PayPrep page to apply fixes.');
    $('notice-' + kind).textContent = notice;
    $('notice-' + kind).classList.toggle('hidden', !notice);
  }
  function canWrite() { return EMBEDDED && state.bmVersion >= BOOKMARKLET_VERSION; }
  function setFixStatus(kind, text) { $('status-' + kind).textContent = text; }
  function writeLog() {
    var text = state.log.join('\n');
    Array.prototype.forEach.call(document.querySelectorAll('.pp-log'), function (t) { t.value = text; });
    Array.prototype.forEach.call(document.querySelectorAll('.pp-logwrap'), function (w) { w.classList.toggle('hidden', !state.log.length); });
  }
  /* ---------- Messages ---------- */
  function cardItems(cg) { return state.data.follow.filter(function (f) { return f.cg === cg && f.status === 'to-message'; }); }
  function listWords(arr) {
    var parts = arr.map(function (f) { return (f.clientShort || 'your client') + ' on ' + dayLabel(f.dateIso); });
    if (parts.length < 2) { return parts.join(''); }
    return parts.slice(0, -1).join(', ') + ' and ' + parts[parts.length - 1];
  }
  function defaultText(cg, items) {
    var c = state.data.cgByCg[cg] || {};
    var outs = items.filter(function (f) { return f.type === 'missedOut'; });
    var ins = items.filter(function (f) { return f.type === 'noClockIn'; });
    var parts = [];
    if (outs.length) {
      parts.push('It looks like you didn\u2019t clock out of your shift' + (outs.length > 1 ? 's' : '') + ' with ' + listWords(outs) +
        '. What time did you finish, and which tasks did you complete?');
    }
    if (ins.length) {
      parts.push((outs.length ? 'Also, our' : 'Our') + ' system shows you didn\u2019t clock in for your shift' + (ins.length > 1 ? 's' : '') + ' with ' + listWords(ins) +
        '. Were you able to make ' + (ins.length > 1 ? 'those shifts' : 'it') + '? If so, what time did you start and finish?');
    }
    return {
      subject: outs.length && ins.length ? 'Shift check' : (outs.length ? 'Missed clock-out' : 'Missed clock-in'),
      message: 'Hey ' + (c.first || 'there') + '! ' + parts.join(' ')
    };
  }
  function getCard(cg) {
    var s = state.cards[cg] || (state.cards[cg] = { phase: 'ready', subject: '', message: '', defSubject: '', defMessage: '', error: '' });
    var items = cardItems(cg);
    if (items.length && s.phase !== 'sending') {
      var t = defaultText(cg, items);
      if (!s.subject || s.subject === s.defSubject) { s.subject = t.subject; }
      if (!s.message || s.message === s.defMessage) { s.message = t.message; }
      s.defSubject = t.subject;
      s.defMessage = t.message;
    }
    return s;
  }
  function msgLen(s) { var a = clean(s.subject), b = String(s.message).trim(); return (a ? a.length + 2 : 0) + b.length; }
  async function sendCard(cg) {
    var s = getCard(cg), c = state.data.cgByCg[cg], items = cardItems(cg);
    if (s.phase === 'sending' || !items.length || !c) { return; }
    var subject = clean(s.subject), message = String(s.message).trim();
    if (!subject || !message || msgLen(s) > SMS_LIMIT) { return; }
    s.phase = 'sending';
    s.error = '';
    renderMessages();
    var pairs = [['preferred_method', '2'], ['recipient_profiles', c.pid], ['msg_modes', c.pid + '|off|on'], ['to', '']];
    REPLY_TO.forEach(function (id) { pairs.push(['reply_to', id]); });
    pairs.push(['subject', subject], ['message', message], ['shift_id', '']);
    try {
      var r = await bridge({ type: 'pp-send', pairs: pairs }, 60000);
      var t = clean(r.text).replace(/^"|"$/g, '');
      if (r.status === 200 && /^ok$/i.test(t)) {
        var at = new Date();
        items.forEach(function (f) { f.status = 'messaged'; f.sentAt = at; });
        s.phase = 'ready';
        s.subject = ''; s.message = ''; s.defSubject = ''; s.defMessage = '';
        s.lastSent = 'Texted ' + c.name + ' at ' + at.toLocaleTimeString() + '. WellSky confirmed it.';
        state.log.push('TEXTED | ' + c.name + ' | ' + subject + ': ' + message);
      } else {
        s.phase = 'error';
        s.error = 'WellSky did not confirm the text (HTTP ' + r.status + '): ' + (t.slice(0, 200) || 'empty response') + '. Check the caregiver\u2019s activity in WellSky before sending again.';
      }
    } catch (e) {
      s.phase = 'error';
      s.error = e.message + ' Check the caregiver\u2019s activity in WellSky before sending again.';
    }
    writeLog();
    renderAll();
  }
  function renderMessages() {
    var box = $('msgList');
    clearNode(box);
    var d = state.data;
    if (d.skipMsg) {
      box.appendChild(el('div', { class: 'empty', text: 'Messaging caregivers was skipped for this run. Visits that would have been texted are on the Review tab under Waiting on caregivers.' }));
      $('count-msg').textContent = 0;
      return;
    }
    var cgs = [];
    d.follow.forEach(function (f) { if (cgs.indexOf(f.cg) < 0 && (f.status === 'to-message' || (state.cards[f.cg] && state.cards[f.cg].lastSent))) { cgs.push(f.cg); } });
    var pendingCount = cgs.filter(function (cg) { return cardItems(cg).length; }).length;
    $('count-msg').textContent = pendingCount;
    if (!cgs.length) {
      box.appendChild(el('div', { class: 'empty', text: 'No caregivers need a text. \uD83C\uDF89' }));
      return;
    }
    cgs.forEach(function (cg) { box.appendChild(messageCard(cg)); });
  }
  function messageCard(cg) {
    var c = state.data.cgByCg[cg] || { name: 'Caregiver' }, s = getCard(cg), items = cardItems(cg);
    var card = el('div', { class: 'pp-card' });
    card.appendChild(el('div', { class: 'pp-card-head' }, [
      el('strong', { text: c.name }),
      el('span', { class: 'muted', text: c.mobile ? ' \u00b7 ' + c.mobile : '' })
    ]));
    if (s.lastSent) { card.appendChild(el('p', { class: 'pp-ok', text: s.lastSent })); }
    if (!items.length) { return card; }
    card.appendChild(el('ul', { class: 'pp-items' }, items.map(function (f) {
      return el('li', { text: (f.type === 'missedOut' ? 'Missed clock-out' : 'No clock-in') + ' \u00b7 ' + f.clientName + ' \u00b7 ' + dayLabel(f.dateIso) + (f.timeText ? ' \u00b7 ' + f.timeText : '') });
    })));
    if (c.textable === false) { card.appendChild(el('p', { class: 'notice', text: 'WellSky shows this caregiver\u2019s mobile number as plain text instead of a text link, so they may not be able to receive texts.' })); }
    if (s.phase === 'error') { card.appendChild(el('p', { class: 'pp-bad', text: s.error })); }
    var busy = s.phase === 'sending';
    var subj = el('input', { type: 'text', class: 'pp-input', maxlength: '80', 'aria-label': 'Subject for ' + c.name, disabled: busy });
    subj.value = s.subject;
    var msg = el('textarea', { class: 'pp-text', rows: '4', 'aria-label': 'Message for ' + c.name, disabled: busy });
    msg.value = s.message;
    var count = el('p', { class: 'hint' });
    var send = el('button', { type: 'button', class: 'btn btn-primary', text: busy ? 'Sending\u2026' : 'Send', onclick: function () { sendCard(cg); } });
    var reset = el('button', { type: 'button', class: 'btn btn-ghost', text: 'Reset text', disabled: busy, onclick: function () { s.subject = ''; s.message = ''; renderMessages(); } });
    function upd() {
      s.subject = subj.value;
      s.message = msg.value;
      var n = msgLen(s), over = n > SMS_LIMIT;
      count.textContent = n + ' of ' + SMS_LIMIT + ' characters (texts show as \u201CSubject: message\u201D)' + (over ? ' \u2014 too long for one text' : '');
      count.className = 'hint' + (over ? ' pp-bad' : '');
      send.disabled = busy || over || !clean(s.subject) || !String(s.message).trim() || !EMBEDDED;
    }
    subj.addEventListener('input', upd);
    msg.addEventListener('input', upd);
    card.appendChild(el('label', { class: 'pp-field' }, ['Subject', subj]));
    card.appendChild(el('label', { class: 'pp-field' }, ['Message', msg]));
    card.appendChild(count);
    card.appendChild(el('div', { class: 'pp-actions' }, [send, reset, el('span', { class: 'hint', text: 'Replies are emailed to the scheduling team.' })]));
    upd();
    return card;
  }
  /* ---------- View shift (read-only popup) ---------- */
  var MARKS = { done: '\u2713 Completed', notDone: '\u2717 Not completed', unmarked: '\u2013 Not marked' };
  var modal = { node: null, seq: 0, back: null };
  function addModalStyle() {
    if ($('ppModalStyle')) { return; }
    var css = '.pp-modal{position:fixed;inset:0;z-index:1000;background:rgba(11,33,42,.55);display:flex;align-items:flex-start;justify-content:center;padding:4vh 12px;overflow:auto;box-sizing:border-box}' +
      '.pp-modal-box{background:#fff;color:#16323c;border-radius:14px;width:100%;max-width:860px;padding:18px 20px;box-shadow:0 20px 60px rgba(0,0,0,.35);box-sizing:border-box}' +
      '.pp-modal-head{display:flex;gap:12px;align-items:flex-start;justify-content:space-between}' +
      '.pp-modal-head h3{margin:0;font-size:1.1rem;color:#1C5063}' +
      '.pp-modal h4{margin:16px 0 6px;color:#1C5063}' +
      '.pp-facts{display:grid;grid-template-columns:max-content 1fr;gap:4px 14px;margin:12px 0 0}' +
      '.pp-facts dt{font-weight:600;margin:0}.pp-facts dd{margin:0}' +
      '.pp-mark{white-space:nowrap;font-weight:600}.pp-mark-done{color:#2e7d32}.pp-mark-notDone{color:#c62828}.pp-mark-unmarked{color:#6b7780}' +
      '.pp-note{background:rgba(28,80,99,.08);border-left:3px solid #1C5063;padding:6px 10px;margin:6px 0;border-radius:6px}' +
      '.pp-modal .table-wrap{overflow-x:auto}' +
      '@media (prefers-color-scheme: dark){.pp-modal-box{background:#132a33;color:#e4eef1}.pp-modal-head h3,.pp-modal h4{color:#8fd0e2}' +
      '.pp-mark-done{color:#81c784}.pp-mark-notDone{color:#ef9a9a}.pp-mark-unmarked{color:#a9b6bc}.pp-note{background:rgba(143,208,226,.1);border-left-color:#8fd0e2}}';
    document.head.appendChild(el('style', { id: 'ppModalStyle', text: css }));
  }
  function modalKey(e) { if (e.key === 'Escape') { closeShift(); } }
  function closeShift() {
    modal.seq++;
    document.removeEventListener('keydown', modalKey);
    if (modal.node) { modal.node.remove(); modal.node = null; }
    if (modal.back && document.body.contains(modal.back)) { try { modal.back.focus(); } catch (e) { } }
    modal.back = null;
  }
  function factList(pairs) {
    var dl = el('dl', { class: 'pp-facts' });
    pairs.forEach(function (p) { dl.appendChild(el('dt', { text: p[0] })); dl.appendChild(el('dd', { text: p[1] })); });
    return dl;
  }
  async function shiftDetails(it) {
    var out = [];
    if (!it.carelogId) {
      out.push(factList([['Scheduled', it.timeText || '(not shown)'], ['Shift', it.shiftId || '']]));
      out.push(el('p', { text: 'This shift has no visit in WellSky (the caregiver never clocked in), so there are no tasks or notes to show.' }));
      return out;
    }
    var f = await loadForm(it.carelogId);
    var dateIso = mdyToIso(f.val('date_start')) || it.dateIso;
    var s0 = toSec(f.val('sched_date_start'), f.val('sched_time_start')), s1 = toSec(f.val('sched_date_end'), f.val('sched_time_end'));
    var c0 = toSec(f.val('date_start'), f.val('time_start')), c1 = toSec(f.val('date_end'), f.val('time_end'));
    out.push(factList([
      ['Status', f.statusLabel || '(none selected)'],
      ['Scheduled', s0 != null && s1 != null ? shortTime(s0) + '\u2013' + shortTime(s1) + ' (' + durText(s1 - s0) + ')' : '(not shown)'],
      ['Clock-in', c0 != null ? fmtDate(c0) + ' ' + shortTime(c0) : 'none'],
      ['Clock-out', c1 != null ? fmtDate(c1) + ' ' + shortTime(c1) : 'none'],
      ['Pay', (f.rateLabel || '(no pay rate)') + ' \u00b7 ' + (f.val('pay_total_hours') || '0') + ' h'],
      ['Carelog', it.carelogId]
    ]));
    if (!/^\d+$/.test(String(it.clientId || ''))) {
      out.push(el('p', { class: 'hint', text: 'No client is linked to this visit, so its daily care log can\u2019t be loaded.' }));
      return out;
    }
    var doc = await loadDailyLog(it.clientId, dateIso);
    var count = (state.data && state.data.dayCount && state.data.dayCount[it.clientId + '|' + dateIso]) || 0;
    var block = findTaskBlock(doc, it.carelogId, count);
    if (!block) {
      out.push(el('p', { class: 'hint', text: 'PayPrep could not find this visit\u2019s tasks in the daily care log for ' + isoToMDY(dateIso) + '.' }));
      return out;
    }
    var c = readTasks(block);
    out.push(el('h4', { text: 'Caregiver notes (' + c.notes.length + ')' }));
    out.push(c.notes.length
      ? el('div', null, c.notes.map(function (n) { return el('p', { class: 'pp-note', text: n }); }))
      : el('p', { class: 'hint', text: 'No caregiver notes on this visit.' }));
    out.push(el('h4', { text: 'Tasks: ' + c.done + ' completed, ' + c.notDone + ' not completed, ' + c.unmarked + ' not marked' }));
    var rows = c.rows.filter(function (t) { return !t.isNote; });
    out.push(rows.length
      ? el('div', { class: 'table-wrap' }, [table(['Time', 'Task', 'Mark', 'Comment'], rows.map(function (t) {
        return el('tr', null, [td(t.time || '', 'nowrap'), td(t.name || '(unnamed task)'), td(el('span', { class: 'pp-mark pp-mark-' + t.mark, text: MARKS[t.mark] })), td(t.comment || '')]);
      }))])
      : el('p', { class: 'hint', text: 'This visit has no tasks.' }));
    return out;
  }
  async function viewShift(it, btn) {
    closeShift();
    addModalStyle();
    modal.back = btn || null;
    var seq = modal.seq;
    var body = el('div', { 'aria-live': 'polite' }, [el('p', { class: 'hint', text: 'Loading the visit from WellSky\u2026' })]);
    var closeB = el('button', { type: 'button', class: 'btn btn-ghost', text: 'Close', onclick: closeShift });
    var title = (it.cgName || 'Caregiver') + ' \u00b7 ' + (it.clientName || 'Client') + ' \u00b7 ' + dayLabel(it.dateIso) + (it.timeText ? ' \u00b7 ' + it.timeText : '');
    var box = el('div', { class: 'pp-modal-box', role: 'dialog', 'aria-modal': 'true', 'aria-labelledby': 'ppModalTitle' }, [
      el('div', { class: 'pp-modal-head' }, [el('h3', { id: 'ppModalTitle', text: title }), closeB]),
      body
    ]);
    var node = el('div', { class: 'pp-modal' }, [box]);
    node.addEventListener('click', function (e) { if (e.target === node) { closeShift(); } });
    modal.node = node;
    document.body.appendChild(node);
    document.addEventListener('keydown', modalKey);
    closeB.focus();
    var content;
    try { content = await shiftDetails(it); } catch (e) {
      content = [el('p', { class: 'pp-bad', text: 'Could not load this visit: ' + ((e && e.message) || e) })];
    }
    if (seq !== modal.seq) { return; }
    clearNode(body);
    content.forEach(function (n) { body.appendChild(n); });
  }
  function viewButton(it) {
    return el('button', {
      type: 'button', class: 'btn btn-ghost btn-sm', text: 'View shift', disabled: !state.connected,
      'aria-label': 'View the shift for ' + (it.cgName || 'caregiver') + ' on ' + dayLabel(it.dateIso),
      onclick: function (e) { viewShift(it, e.currentTarget); }
    });
  }
  /* ---------- Review ---------- */
  function messageInstead(key) {
    var d = state.data, m = null;
    d.manual.forEach(function (x) { if (x.key === key) { m = x; } });
    if (!m || m.moved) { return; }
    m.moved = true;
    addFollow(d, m, 'missedOut');
    renderAll();
    showTab('msg');
  }
  function followStatus(f) {
    switch (f.status) {
      case 'messaged': return pill('ok', 'Texted ' + f.sentAt.toLocaleTimeString());
      case 'skipped': return pill('muted', 'Messaging skipped: follow up by hand');
      case 'no-profile': return pill('warn', 'No WellSky profile to text: follow up by hand');
      default: return pill('warn', 'Not texted yet (Messages tab)');
    }
  }
  function renderReview() {
    var d = state.data, box = $('reviewBody');
    clearNode(box);
    var failed = d.clock.concat(d.pay).filter(function (it) { return it.state === 'failed'; });
    var manual = d.manual.filter(function (m) { return !m.moved; });
    var mrows = failed.map(function (it) {
      return el('tr', null, [td(KINDS[it.kind]), td(cgLink(it)), td(clientLink(it)), td(dayLabel(it.dateIso), 'nowrap'), td(it.timeText, 'nowrap'), td(it.carelogId),
        td(pill('bad', (it.saved ? 'Saved, but check by hand: ' : 'Fix failed, not saved: ') + it.message)), td(viewButton(it))]);
    }).concat(manual.map(function (m) {
      var acts = [viewButton(m)];
      if (m.canMessage && !d.skipMsg && d.cgByCg[m.cg] && /^\d+$/.test(d.cgByCg[m.cg].pid)) {
        acts.push(el('button', { type: 'button', class: 'btn btn-ghost btn-sm', text: 'Text caregiver instead', onclick: function () { messageInstead(m.key); } }));
      }
      return el('tr', null, [td(m.area), td(cgLink(m)), td(clientLink(m)), td(dayLabel(m.dateIso), 'nowrap'), td(m.timeText, 'nowrap'), td(m.carelogId || (m.shiftId ? 'shift ' + m.shiftId : '')), td(m.reason), td(acts, 'nowrap')]);
    }));
    box.appendChild(el('h3', { text: 'Needs manual review (' + mrows.length + ')' }));
    box.appendChild(mrows.length
      ? el('div', { class: 'table-wrap' }, [table(['Area', 'Caregiver', 'Client', 'Date', 'Time', 'Carelog', 'Why', ''], mrows)])
      : el('div', { class: 'empty', text: 'Nothing needs manual review. \uD83C\uDF89' }));
    var frows = d.follow.map(function (f) {
      return el('tr', null, [td(cgLink(f)), td(clientLink(f)), td(dayLabel(f.dateIso), 'nowrap'), td(f.timeText, 'nowrap'),
        td(f.type === 'missedOut' ? 'Missed clock-out, no tasks marked' : 'Never clocked in'), td(followStatus(f)), td(viewButton(f))]);
    });
    box.appendChild(el('h3', { text: 'Waiting on caregivers (' + frows.length + ')' }));
    box.appendChild(el('p', { class: 'hint', text: 'These visits are on hold. Nothing was changed in WellSky. Fix them by hand once the caregiver answers.' }));
    box.appendChild(frows.length
      ? el('div', { class: 'table-wrap' }, [table(['Caregiver', 'Client', 'Date', 'Time', 'What happened', 'Status', ''], frows)])
      : el('div', { class: 'empty', text: 'No visits are waiting on caregivers.' }));
    if (d.info.length) {
      box.appendChild(el('h3', { text: 'Complete but not on payroll (' + d.info.length + ')' }));
      box.appendChild(el('p', { class: 'hint', text: 'For information only. These visits look complete but did not appear on the payroll report for this week.' }));
      box.appendChild(el('div', { class: 'table-wrap' }, [table(['Caregiver', 'Client', 'Date', 'Carelog', 'Note'], d.info.map(function (x) {
        return el('tr', null, [td(cgLink(x)), td(clientLink(x)), td(dayLabel(x.dateIso), 'nowrap'), td(x.carelogId), td(x.reason)]);
      }))]));
    }
    $('count-review').textContent = mrows.length + d.follow.filter(function (f) { return f.status !== 'messaged'; }).length;
  }
  function renderAll() {
    if (!state.data) { return; }
    renderFix('clock');
    renderFix('pay');
    renderMessages();
    renderReview();
    writeLog();
    $('runBtn').disabled = state.running || state.applying || !state.connected;
    $('closeBtn').disabled = state.applying;
  }
  function showTab(name) {
    Array.prototype.forEach.call(document.querySelectorAll('.tab'), function (t) {
      var on = t.getAttribute('data-tab') === name;
      t.classList.toggle('active', on);
      t.setAttribute('aria-selected', on ? 'true' : 'false');
    });
    ['clock', 'pay', 'msg', 'review'].forEach(function (k) { $('panel-' + k).classList.toggle('hidden', k !== name); });
  }
  function renderReport(d) {
    state.data = d;
    state.cards = {};
    $('reportView').classList.remove('hidden');
    $('reportTitle').textContent = 'Week of ' + isoToMDY(d.range.fromIso) + ' \u2013 ' + isoToMDY(d.range.toIso);
    $('reportSummary').textContent = plural(d.stats.payVisits, 'visit') + ' on payroll and ' + plural(d.stats.notOnPayroll, 'visit') +
      ' not on payroll were checked.' + (d.stats.trainingSkipped ? ' ' + plural(d.stats.trainingSkipped, 'Office Training shift') + ' paid Training Hourly (RN) under 1 hour ' + (d.stats.trainingSkipped === 1 ? 'was' : 'were') + ' left as is.' : '') +
      ' Nothing has been saved.';
    $('warnings').innerHTML = '';
    d.warnings.forEach(function (w) { $('warnings').appendChild(el('p', { text: '\u26A0\uFE0F ' + w })); });
    $('warnings').classList.toggle('hidden', !d.warnings.length);
    ['clock', 'pay'].forEach(function (k) { setFixStatus(k, ''); $('confirm-' + k).classList.add('hidden'); });
    renderAll();
    showTab(d.clock.length || !d.pay.length ? 'clock' : 'pay');
  }
  /* =====================================================================
     Wiring
     ===================================================================== */
  var HINTS = {
    clock: 'Visits with a clock-in but no clock-out, where the task marks follow the rules: all tasks marked with at least 3 completed get clocked out at the scheduled length; all tasks marked Not Completed get clocked out 1 hour after clock-in and set to Not Billable. No tasks marked and no caregiver note: the caregiver gets a text (Messages tab). Everything else is on the Review tab. ',
    pay: 'Visits on payroll (Travel Time excluded) with pay hours under 1 or no pay rate (Not Payable or $0). Pay hours become 1, and the pay rate becomes Caregiver Hourly. Office Training shifts paid Training Hourly (RN) may stay under 1 hour. '
  };
  function buildFixPanel(kind) {
    var p = $('panel-' + kind);
    p.appendChild(el('p', { class: 'hint' }, [HINTS[kind], el('strong', { text: 'Nothing is saved' }), ' until you click Apply and confirm. Each visit is checked by WellSky, saved, and reloaded to verify. The run stops at the first problem.']));
    p.appendChild(el('p', { id: 'notice-' + kind, class: 'notice hidden', role: 'status' }));
    p.appendChild(el('div', { class: 'table-wrap', id: 'table-' + kind }));
    p.appendChild(el('div', { id: 'applyBar-' + kind, class: 'apply-bar hidden' }, [
      el('button', { type: 'button', id: 'all-' + kind, class: 'btn btn-ghost', text: 'Select all', onclick: function () { selectAll(kind, true); } }),
      el('button', { type: 'button', id: 'none-' + kind, class: 'btn btn-ghost', text: 'Clear selection', onclick: function () { selectAll(kind, false); } }),
      el('span', { class: 'spacer' }),
      el('button', { type: 'button', id: 'stop-' + kind, class: 'btn btn-ghost hidden', text: 'Stop after this visit', onclick: function (e) { state.stopRequested = true; e.target.disabled = true; e.target.textContent = 'Stopping after this visit\u2026'; } }),
      el('button', { type: 'button', id: 'apply-' + kind, class: 'btn btn-primary', text: 'Apply selected (0)', disabled: true, onclick: function () { openConfirm(kind); } })
    ]));
    p.appendChild(el('div', { id: 'confirm-' + kind, class: 'confirm-bar hidden', role: 'alertdialog', 'aria-labelledby': 'confirmText-' + kind }, [
      el('p', { id: 'confirmText-' + kind }),
      el('div', { class: 'confirm-actions' }, [
        el('button', { type: 'button', class: 'btn btn-ghost', text: 'Cancel', onclick: function () { $('confirm-' + kind).classList.add('hidden'); renderFix(kind); } }),
        el('button', { type: 'button', id: 'confirmYes-' + kind, class: 'btn btn-danger', text: 'Save', onclick: function () { $('confirm-' + kind).classList.add('hidden'); runApply(kind); } })
      ])
    ]));
    p.appendChild(el('p', { id: 'status-' + kind, class: 'hint status-line', 'aria-live': 'polite' }));
    p.appendChild(el('div', { class: 'pp-logwrap log-wrap hidden' }, [
      el('h3', { text: 'Change log' }),
      el('textarea', { class: 'pp-log', readonly: true, spellcheck: 'false', 'aria-label': 'Change log' }),
      el('div', { class: 'log-actions' }, [el('button', { type: 'button', class: 'btn btn-primary pp-copylog', text: 'Copy change log' })])
    ]));
    $('table-' + kind).addEventListener('change', function (e) {
      if (state.applying || !e.target.classList.contains('fix-check')) { return; }
      var key = e.target.getAttribute('data-key');
      (kind === 'clock' ? state.data.clock : state.data.pay).forEach(function (it) { if (it.key === key) { it.checked = e.target.checked; } });
      renderFix(kind);
    });
  }
  function selectAll(kind, on) {
    if (state.applying) { return; }
    (kind === 'clock' ? state.data.clock : state.data.pay).forEach(function (it) { if (it.state === 'ready') { it.checked = on; } });
    renderFix(kind);
  }
  function openConfirm(kind) {
    var n = (kind === 'clock' ? state.data.clock : state.data.pay).filter(function (it) { return it.checked && it.state === 'ready'; }).length;
    if (!n) { return; }
    $('confirmText-' + kind).textContent = 'Save ' + plural(n, 'visit') + ' in WellSky? Each one is checked by WellSky first, then saved and reloaded to verify. The run stops at the first problem.';
    $('confirmYes-' + kind).textContent = 'Save ' + plural(n, 'visit');
    $('confirm-' + kind).classList.remove('hidden');
    renderFix(kind);
    $('confirmYes-' + kind).focus();
  }
  function bookmarkletCode() {
    return 'javascript:' + encodeURIComponent('(' + ppBookmarklet.toString() + ')(' + JSON.stringify(APP_URL) + ');void 0;');
  }
  /* Keep-alive: an ordinary WellSky read when nothing else has gone out for 10 minutes (a bare ping does not count). */
  function keepAlive() {
    setInterval(async function () {
      if (!state.connected || state.kaBusy || state.running || state.applying) { return; }
      if (Date.now() - state.lastOk < KEEPALIVE_MS - 1000) { return; }
      state.kaBusy = true;
      try {
        var id = state.data && state.data.kaId;
        await wsGet(id ? '/carelogs/edit-carelog/' + id + '/?_=' + Date.now() : '/accounting/payroll/', 120000);
      } catch (e) { }
      state.kaBusy = false;
    }, 60000);
    function tell() {
      var now = Date.now();
      if (!state.parentOrigin || now - state.lastTell < 30000) { return; }
      state.lastTell = now;
      window.parent.postMessage({ type: 'pp-activity' }, state.parentOrigin);
    }
    ['pointerdown', 'pointermove', 'keydown', 'wheel', 'scroll', 'touchstart'].forEach(function (n) {
      document.addEventListener(n, tell, { capture: true, passive: true });
    });
  }
  function readRange() {
    var f = $('fromDate').value, t = $('toDate').value;
    var fd = fromISO(f), tdt = fromISO(t);
    if (!fd || !tdt) { return { error: 'Pick both a From and a To date.' }; }
    if (fd > tdt) { return { error: 'The From date must be on or before the To date.' }; }
    if ((tdt - fd) / 86400000 + 1 > MAX_DAYS) { return { error: 'Pick ' + MAX_DAYS + ' days or fewer.' }; }
    if (fd > new Date()) { return { error: 'The From date is in the future.' }; }
    return { from: fd, to: tdt, fromIso: f, toIso: t };
  }
  function setProgress(text, pct) {
    $('progressWrap').classList.remove('hidden');
    $('progressText').textContent = text;
    $('progressBar').style.width = Math.max(0, Math.min(100, pct || 0)) + '%';
  }
  async function startRun() {
    if (state.running || state.applying) { return; }
    var range = readRange();
    if (range.error) { $('runStatus').textContent = range.error; return; }
    if (state.data && state.log.length && !confirm('Run PayPrep again? The current results will be replaced (copy the change log first if you need it).')) { return; }
    closeShift();
    state.running = true;
    $('runStatus').textContent = '';
    $('runBtn').disabled = true;
    $('runBtn').textContent = 'Running...';
    $('reportView').classList.add('hidden');
    setProgress('Starting...', 1);
    try {
      var d = await runReview(range, $('skipMsg').checked, setProgress);
      state.running = false;
      renderReport(d);
      $('progressWrap').classList.add('hidden');
    } catch (e) {
      state.running = false;
      $('progressWrap').classList.add('hidden');
      $('runStatus').textContent = 'Error: ' + ((e && e.message) || e) + ' Nothing was changed in WellSky.';
    }
    $('runBtn').textContent = 'Run PayPrep';
    $('runBtn').disabled = !state.connected;
  }
  function wireEmbedded() {
    document.body.classList.add('embedded');
    $('setupView').classList.add('hidden');
    $('runView').classList.remove('hidden');
    $('closeBtn').classList.remove('hidden');
    var w = previousWeek();
    $('fromDate').value = w.from;
    $('toDate').value = w.to;
    buildFixPanel('clock');
    buildFixPanel('pay');
    Array.prototype.forEach.call(document.querySelectorAll('.tab'), function (t) {
      t.addEventListener('click', function () { showTab(t.getAttribute('data-tab')); });
    });
    document.addEventListener('click', async function (e) {
      if (!e.target.classList || !e.target.classList.contains('pp-copylog')) { return; }
      var ok = await copyText(state.log.join('\n'));
      e.target.textContent = ok ? 'Copied' : 'Could not copy';
      setTimeout(function () { e.target.textContent = 'Copy change log'; }, 2000);
    });
    $('runBtn').addEventListener('click', startRun);
    $('closeBtn').addEventListener('click', function () {
      if (state.applying) { return; }
      var unsent = state.data && state.data.follow.some(function (f) { return f.status === 'to-message'; });
      if (unsent && !confirm('Some caregivers have not been texted yet. Close PayPrep anyway?')) { return; }
      if (state.parentOrigin) { window.parent.postMessage({ type: 'pp-close' }, state.parentOrigin); }
    });
    window.addEventListener('message', function (e) {
      if (e.source !== window.parent) { return; }
      var msg = e.data || {};
      if (msg.type === 'pp-hello') {
        if (!/^https:\/\/[a-z0-9-]+\.clearcareonline\.com$/i.test(e.origin)) { return; }
        state.parentOrigin = e.origin;
        state.wellskyOrigin = e.origin;
        state.connected = true;
        state.bmVersion = Number(msg.version) || 1;
        $('runStatus').textContent = '';
        $('runBtn').disabled = state.running || state.applying;
        renderAll();
        return;
      }
      if (e.origin !== state.parentOrigin) { return; }
      if (msg.type === 'pp-response') {
        var h = pendingReqs[msg.id];
        if (h) { h(msg); }
      }
    });
    keepAlive();
    window.parent.postMessage({ type: 'pp-ready' }, '*');
    setTimeout(function () {
      if (!state.connected) { $('runStatus').textContent = 'Could not connect to WellSky. Close this window and click the PayPrep bookmark again from a WellSky page.'; }
    }, 6000);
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
  }
  /* Start-up self-check: if a line was lost while copying, say which part, instead of misbehaving later. */
  function selfCheck() {
    var bad = [];
    function t(ok, name) { if (!ok) { bad.push(name); } }
    var s = toSec('12/24/2026', '02:37 PM');
    t(s !== null && fmtHM(s) === '02:37 PM' && fmtHMS(s + 3600) === '03:37:00 PM' && fmtDate(s) === '12/24/2026', 'time helpers');
    t(toSec('12/21/2026', '08:48:17 PM') - toSec('12/21/2026', '07:09:59 PM') === 5898, 'seconds');
    t(fmtDate(toSec('12/26/2026', '11:30 PM') + 3600) === '12/27/2026', 'midnight');
    t(decideClockout({ done: 5, notDone: 1, unmarked: 0, total: 6, notes: [] }).mode === 'complete', 'rule: 3+ completed');
    t(decideClockout({ done: 0, notDone: 4, unmarked: 0, total: 4, notes: ['x'] }).mode === 'notBillable', 'rule: none completed');
    t(!!decideClockout({ done: 2, notDone: 3, unmarked: 0, total: 5, notes: [] }).manual, 'rule: 1-2 completed');
    t(!!decideClockout({ done: 3, notDone: 0, unmarked: 1, total: 4, notes: [] }).manual, 'rule: some unmarked');
    t(decideClockout({ done: 0, notDone: 0, unmarked: 4, total: 4, notes: [] }).follow === true, 'rule: none marked, no note');
    t(decideClockout({ done: 0, notDone: 0, unmarked: 4, total: 4, notes: ['x'] }).canMessage === true, 'rule: none marked, with note');
    var blk = htmlRoot('<div class="tasks"><table>' +
      '<tr class="task_record"><td>6:47 p.m.</td><td><a href="#">Dress the client</a><div><b>Ann</b>: Not home</div></td><td><img src="/x/no_check.png"></td></tr>' +
      '<tr class="task_record"><td>6:48 p.m.</td><td><a href="#">General comment or change of condition</a><div><b>Ann</b>: Not home</div></td><td><img src="/x/check.png"></td></tr>' +
      '<tr class="task_record"><td></td><td><a href="#">Empty trash</a></td><td><img src="/x/check.png"></td></tr>' +
      '<tr class="task_record"><td></td><td><a href="#">Nail care</a></td><td><img src="no_change.png"></td></tr></table></div>');
    var c = readTasks(blk);
    t(c.done === 1 && c.notDone === 1 && c.unmarked === 1 && c.total === 3 && c.notes.length === 1 && c.notes[0] === 'Ann: Not home' && c.rows[0].time === '6:47 p.m.', 'task marks and notes');
    t(isTrainingClient(personNames('Office Training').name) && isTrainingClient(personNames('Training, Office').name) && !isTrainingClient('Mary Smith') &&
      TRAINING_RATE.test('Training Hourly (RN) - $25.00') && !TRAINING_RATE.test('Caregiver Hourly - $0.00'), 'Office Training rule');
    var f = { enabled: [['a', '1'], ['pay_total_hours', '0.417']], disabled: [['b', '2']] };
    t(buildBody(f, { pay_total_hours: '1' }) === 'a=1&pay_total_hours=1&notes=&b=2', 'form body');
    var pn = personNames('Smith, Mary Ann');
    t(pn.name === 'Mary Ann Smith' && pn.short === 'Mary Ann S.' && pn.first === 'Mary', 'names');
    t(/^\d{4}-\d{2}-\d{2}$/.test(previousWeek().from) && fromISO(previousWeek().from).getDay() === 0, 'default week');
    if (bad.length) {
      var main = $('main');
      main.insertBefore(el('div', { class: 'notice', role: 'alert' }, [
        el('strong', { text: 'PayPrep found a problem with its own code: ' }),
        bad.join('; ') + '. A line was probably cut off or mistyped while copying. Re-paste payprep/app.js, or send this exact message to Aaron\u2019s assistant.'
      ]), main.firstChild);
    }
    return bad;
  }
  selfCheck();
  if (EMBEDDED) { wireEmbedded(); } else { wireStandalone(); }
})();
