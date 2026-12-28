/* PayPrep - pre-payroll check for WellSky. Browser-only: visit and caregiver data stay in this browser and WellSky. */
(function () {
  'use strict';
  var DEFAULT_WELLSKY = 'https://stonebridgesouth.clearcareonline.com';
  var APP_URL = location.origin + location.pathname;
  var EMBEDDED = new URLSearchParams(location.search).get('embed') === '1';
  var BOOKMARKLET_VERSION = 2;          /* version the current bookmarklet reports */
  var FIX_MIN_VERSION = 1;              /* clock-out and pay fixes work with bookmark version 1 or newer */
  var TASK_MIN_VERSION = 2;             /* marking tasks needs bookmark version 2 */
  var PAPER_TAG = '424509';            /* "Paper Timecards" caregiver tag: their visits always go to manual review */
  var SMS_LIMIT = 400;                 /* "Subject: message" must fit in one text */
  var KEEPALIVE_MS = 600000;           /* an ordinary WellSky read at least every 10 minutes */
  var NB_WARN_SEC = 3600;              /* Not Billable fix: warn when clock-in is over 1 hour from the scheduled start */
  var MAX_DAYS = 21;
  var TRAINING_CLIENT = /^office\s+training$/i;    /* "Office Training" is not a real client */
  var TRAINING_RN = /^training hourly \(rn\)/i;     /* entered by hand as finished shifts: left alone (no clock-out fix, no text, may stay under 1 hour) */
  var TRAINING_AIDE = /^training hourly \(aide\)/i; /* regular rules; a missed clock-out is clocked out 1 hour after clock-in */
  var NOTE_TASK = /^general comment/i;             /* "General comment or change of condition" holds caregiver notes; it is not a real task */
  var REFUSED = 'client refused';                  /* WellSky needs a comment on every Not Completed task */
  var MSG_SUBJECT = 'URGENT - missing notes';      /* default subject of the caregiver text */
  /* Scheduling team - always in Reply To so replies are emailed to everyone. */
  var REPLY_TO = ['35421257', '35235568', '35776502', '36441945', '39070594', '38313786', '38152006'];
  var LIST_COLS = ['caregiver', 'rating', 'email', 'mobile', 'location', 'home', 'city', 'work', 'job', 'clients',
    'eligible-to-rehire', 'deactivation-reason', 'care-manager', 'profile-id', 'careacademy-status'];
  var DOW = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
  var DOW_FULL = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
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
    function hello() { post({ type: 'pp-hello', origin: location.origin, version: 2 }); }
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
      /^\/api\/tasklogs\/\d+$/,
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
    /* WRITE 1 of 3: one text message (SMS only, one caregiver, no attachments). */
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
    /* WRITE 3 of 3: one task mark on one visit, the same JSON WellSky's own task popup sends
       (Test 23): Completed, or Not Completed with the comment "client refused". Nothing else. */
    async function putTask(path, raw) {
      var m = /^\/api\/tasklogs\/(\d+)\?carelogid=(\d+)$/.exec(String(path || ''));
      need(m, 'Blocked request: task path.');
      need(typeof raw === 'string' && raw.length < 3000, 'Blocked request: task body.');
      var j = JSON.parse(raw);
      need(j && typeof j === 'object' && !Array.isArray(j), 'Blocked request: task body.');
      var keys = ['id', 'title', 'is_complete', 'logged_at', 'carelog', 'general_comment', 'comments', 'status'];
      Object.keys(j).forEach(function (k) { need(keys.indexOf(k) > -1, 'Blocked request: task field ' + k); });
      need(String(j.id) === m[1] && String(j.carelog) === m[2], 'Blocked request: the task does not belong to this visit.');
      need(j.general_comment === false, 'Blocked request: General comment rows are not changed.');
      need(/^\d{2}:\d{2} [AP]M$/.test(String(j.logged_at)), 'Blocked request: task time.');
      need(j.status === '1' && Array.isArray(j.comments), 'Blocked request: task fields.');
      if (j.is_complete === true) {
        need(j.comments.length === 0, 'Blocked request: comments on a Completed task.');
      } else {
        need(j.is_complete === null && j.comments.length === 1, 'Blocked request: task mark.');
        var c = j.comments[0];
        Object.keys(c).forEach(function (k) { need(['tasklog', 'show_in_family_room', 'comment'].indexOf(k) > -1, 'Blocked request: comment field ' + k); });
        need(String(c.tasklog) === m[1] && c.comment === 'client refused' && c.show_in_family_room === true, 'Blocked request: comment.');
      }
      var token = csrf();
      need(token, 'Could not find the WellSky security token. Reload WellSky and try again.');
      var resp = await fetch(location.origin + path, {
        method: 'PUT', credentials: 'include', body: raw,
        headers: { 'Accept': 'application/json, text/plain, */*', 'Content-Type': 'application/json;charset=UTF-8', 'X-CSRFToken': token, 'X-Requested-With': 'XMLHttpRequest' }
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
      if (msg.type !== 'pp-request' && msg.type !== 'pp-send' && msg.type !== 'pp-task') { return; }
      var out = { type: 'pp-response', id: msg.id };
      try {
        if (msg.type === 'pp-send') {
          var w = await sendText(msg.pairs);
          out.status = w.status;
          out.text = w.text;
        } else if (msg.type === 'pp-task') {
          var tk = await putTask(msg.path, msg.body);
          out.status = tk.status;
          out.text = tk.text;
        } else {
          var method = msg.method === 'POST' ? 'POST' : 'GET';
          var path = String(msg.path || '');
          /* WRITE 2 of 3: one carelog save (the same full form WellSky's own Save sends). */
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
  /* Office Training pay-rate group: 'rn', 'aide' or 'other'. */
  function trainingKind(rateLabel) { return TRAINING_RN.test(clean(rateLabel)) ? 'rn' : (TRAINING_AIDE.test(clean(rateLabel)) ? 'aide' : 'other'); }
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
  /* "Sunday 12/20" for caregiver texts. */
  function dayWords(iso) {
    var d = fromISO(iso);
    return d ? DOW_FULL[d.getDay()] + ' ' + (d.getMonth() + 1) + '/' + d.getDate() : (iso || 'your shift date');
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
  /* Same as toSec, but also takes "2026-12-20" dates and 24-hour times (used only for the scheduled time). */
  function looseSec(d, t) {
    var s = toSec(d, t);
    if (s != null) { return s; }
    var dd = clean(d), iso = /^\d{4}-\d{2}-\d{2}/.test(dd) ? dd.slice(0, 10) : mdyToIso(dd);
    var tm = /^(\d{1,2}):(\d{2})(?::\d{2})?$/.exec(clean(t));
    if (iso && tm) { return isoTimeToSec(iso, pad(+tm[1]) + ':' + tm[2]); }
    if (iso && /^(\d{1,2}):(\d{2})/.test(clean(t))) { return toSec(isoToMDY(iso), clean(t)); }
    return null;
  }
  /* "2026-12-21" + "19:05" (a time box) -> seconds, same UTC convention as toSec. */
  function isoTimeToSec(iso, hm) {
    var d = /^(\d{4})-(\d{2})-(\d{2})$/.exec(iso || ''), t = /^(\d{1,2}):(\d{2})/.exec(hm || '');
    return d && t ? Date.UTC(+d[1], +d[2] - 1, +d[3], +t[1], +t[2]) / 1000 : null;
  }
  function secToIso(s) { var d = new Date(s * 1000); return d.getUTCFullYear() + '-' + pad(d.getUTCMonth() + 1) + '-' + pad(d.getUTCDate()); }
  function secToHM24(s) { var d = new Date(s * 1000); return pad(d.getUTCHours()) + ':' + pad(d.getUTCMinutes()); }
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
    var e = j.errors || j.error || j.message || j.detail || j;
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
    var st = form.querySelector('select[name="status"]');
    return {
      enabled: enabled,
      disabled: disabled,
      val: val,
      has: function (n) { return !!names[n]; },
      token: val('csrfmiddlewaretoken'),
      statusLabel: picked('status'),
      statusOptions: st ? Array.prototype.map.call(st.querySelectorAll('option'), function (o) { return { value: o.getAttribute('value') || '', label: clean(o.textContent) }; }) : [],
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
  function needsRate(f) { return f.val('pay_rate_method') === '4' || !f.val('caregiver_rate'); }
  /* Clock-out (and, for a visit never clocked in, clock-in) fields for a visit from c0 lasting len seconds.
     Pay hours are never under 1. Official start times are kept if they match the clock-in. */
  function clockOverrides(f, c0, len, opts) {
    opts = opts || {};
    function officialStart(dn, tn) { var x = toSec(f.val(dn), f.val(tn)); return x != null && Math.abs(x - c0) < 60 ? x : c0; }
    var bs = officialStart('bill_official_start_date', 'bill_official_start_time');
    var ps = officialStart('pay_official_start_date', 'pay_official_start_time');
    var end = c0 + len, payH = Math.max(1, len / 3600);
    var o = {};
    if (opts.setStart) { o.date_start = fmtDate(c0); o.time_start = fmtHM(c0); }
    o.date_end = fmtDate(end);
    o.time_end = fmtHM(end);
    o.bill_total_hours = hoursStr(len / 3600);
    o.bill_official_start_date = fmtDate(bs); o.bill_official_start_time = fmtHMS(bs);
    o.bill_official_end_date = fmtDate(bs + len); o.bill_official_end_time = fmtHMS(bs + len);
    o.pay_total_hours = hoursStr(payH);
    o.pay_official_start_date = fmtDate(ps); o.pay_official_start_time = fmtHMS(ps);
    o.pay_official_end_date = fmtDate(ps + payH * 3600); o.pay_official_end_time = fmtHMS(ps + payH * 3600);
    if (opts.notBillable) { o.bill_rate_method = '4'; }
    return { o: o, end: end, payH: payH, bs: bs, ps: ps };
  }
  var CLOCK_FIELDS = ['date_end', 'time_end', 'bill_total_hours', 'bill_official_start_date', 'bill_official_start_time',
    'bill_official_end_date', 'bill_official_end_time', 'pay_total_hours', 'pay_official_start_date', 'pay_official_start_time',
    'pay_official_end_date', 'pay_official_end_time', 'bill_rate_method', 'pay_rate_method', 'caregiver_rate', 'pay_rate_custom_amount'];
  /* ---------- Daily care log (task marks and caregiver notes) ---------- */
  /* One task row (Test 23): time cell; a cell with a delete link, the task name link (id ends "-description") and any
     comments as <strong>name</strong>: <span id="...-comment">text</span>; and the mark icon last. The row id is "task_<tasklog id>". */
  function parseTaskRow(tr) {
    var cells = Array.prototype.slice.call(tr.querySelectorAll('td'));
    var last = cells.length ? cells[cells.length - 1] : null;
    var img = last ? last.querySelector('img') : null;
    var m = (img ? img.getAttribute('src') || '' : '').match(/(no_check|no_change|check)\.png/i);
    var k = m ? m[1].toLowerCase() : '';
    var mark = k === 'check' ? 'done' : (k === 'no_check' ? 'notDone' : 'unmarked');
    var idm = /^task_(\d+)$/.exec(tr.getAttribute('id') || '');
    var mid = cells.slice(0, -1), time = '';
    if (mid.length > 1 && /\d{1,2}:\d{2}\s*[ap]/i.test(clean(mid[0].textContent))) { time = clean(mid.shift().textContent); }
    function isDelete(a) { return /-delete$/.test(a.getAttribute('id') || '') || a.classList.contains('show_on_hover'); }
    var a = null;
    mid.some(function (c) { a = c.querySelector('a[id$="-description"]'); return !!a; });
    if (!a) {
      mid.some(function (c) {
        a = Array.prototype.filter.call(c.querySelectorAll('a'), function (x) { return !isDelete(x); })[0] || null;
        return !!a;
      });
    }
    var name = a ? clean(a.textContent) : '';
    var comments = [];
    mid.forEach(function (c) {
      Array.prototype.forEach.call(c.querySelectorAll('span[id$="-comment"]'), function (sp) {
        var t = clean(sp.textContent), who = '', prev = sp.previousElementSibling;
        if (prev && /^(strong|b)$/i.test(prev.tagName)) { who = clean(prev.textContent); }
        if (t) { comments.push(who ? who + ': ' + t : t); }
      });
    });
    if (!comments.length) {
      var rest = mid.map(function (c) {
        var cl = c.cloneNode(true);
        Array.prototype.forEach.call(cl.querySelectorAll('a'), function (x) { if (isDelete(x) || (a && clean(x.textContent) === name)) { x.remove(); } });
        return cl.textContent;
      }).join(' ');
      rest = clean(rest);
      if (!a) { name = rest; rest = ''; }
      if (rest) { comments.push(rest); }
    }
    return { id: idm ? idm[1] : '', time: time, name: name, mark: mark, comment: comments.join(' \u00b7 '), comments: comments, isNote: NOTE_TASK.test(name) };
  }
  /* Counts real tasks only. The General comment row and any comment typed on a task count as caregiver notes. */
  function readTasks(block) {
    var rows = Array.prototype.map.call(block.querySelectorAll('tr.task_record'), parseTaskRow);
    var c = { done: 0, notDone: 0, unmarked: 0, total: 0, notes: [], rows: rows };
    function note(s) { if (s && c.notes.indexOf(s) < 0) { c.notes.push(s); } }
    rows.forEach(function (t) {
      if (t.isNote) {
        if (t.comments.length) { t.comments.forEach(note); } else if (t.mark === 'done') { note('(General comment is marked, but no text was found)'); }
        return;
      }
      c.total++;
      c[t.mark]++;
      t.comments.forEach(note);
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
  /* schedStart/schedEnd: the Live View tile's times (minutes after midnight), kept as a fallback for the scheduled time. */
  function fromTile(t) {
    return {
      carelogId: t.type === 'care_log' ? t.id : '', shiftId: t.type === 'shift' ? t.id : '',
      cg: t.cg, cgName: t.cgName, clientId: t.clientId, clientName: t.clientName, clientShort: t.clientShort,
      dateIso: t.dateIso, timeText: tileTime(t), schedStart: t.startMin, schedEnd: t.endMin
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
  /* mode: 'complete' (scheduled length), 'notBillable' (1 hour, Not Billable) or 'training' (Office Training at
     Training Hourly (Aide): 1 hour, billing left alone). */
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
    var missing = CLOCK_FIELDS.filter(function (n) { return !f.has(n); });
    if (missing.length) { addManual(d, base, 'Clock-outs', 'The visit form has no ' + missing.join(', ') + ' field'); return; }
    var co = clockOverrides(f, c0, len, { notBillable: mode === 'notBillable' });
    var o = co.o;
    var payRate = needsRate(f);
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
      plan: { overrides: o, endSec: co.end, len: len, payH: co.payH, payRate: payRate, payRateWas: f.val('pay_rate_method') === '4' ? 'Not Payable' : 'blank', billStart: co.bs, payStart: co.ps },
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
    if (job.training && TRAINING_RN.test(f.rateLabel)) { d.stats.trainingSkipped++; return; }
    if (job.hold) { addManual(d, base, 'Pay', job.hold); return; }
    if (f.payFinalized === 'true') { addManual(d, base, 'Pay', 'Pay problem, but payroll for this visit is already finalized'); return; }
    var curH = num(f.val('pay_total_hours')), method = f.val('pay_rate_method');
    var needH = curH < 1 - 1e-6;
    var needRate = job.noRate || needsRate(f);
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
      clock: [], pay: [], manual: [], follow: [], info: [], warnings: [], stats: { trainingSkipped: 0, trainingLeft: 0 }, kaId: ''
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
      else if (isTrainingClient(t.clientName)) { addManual(d, base, 'Clock-outs', 'Office Training shift was never clocked in, and it has no visit, so PayPrep cannot see its pay rate'); }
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
      var noIn = /not\s*complete/i.test(label) || !ts;
      /* Office Training: (RN) is left alone; (Aide) follows the regular rules; any other pay rate goes to manual review. */
      var tk = isTrainingClient(t.clientName) ? trainingKind(f.rateLabel) : '';
      if ((noIn || !te) && tk === 'rn') { d.stats.trainingLeft++; return; }
      if ((noIn || !te) && tk === 'other') {
        addManual(d, base, 'Clock-outs', 'Office Training ' + (noIn ? 'visit was never clocked in' : 'missed clock-out') + ', pay rate ' + (f.rateLabel ? '\u201C' + f.rateLabel + '\u201D' : '(none)'));
        return;
      }
      if (noIn) {
        if (paper) { addManual(d, base, 'Clock-outs', 'Paper Timecards caregiver: visit was never clocked in'); }
        else { addFollow(d, base, 'noClockIn'); }
      } else if (!te) {
        base.timeText = 'In ' + shortTime(toSec(f.val('date_start'), ts) || 0) + ', no clock-out';
        if (paper) { addManual(d, base, 'Clock-outs', 'Paper Timecards caregiver: missed clock-out'); }
        else { inProg.push({ t: t, f: f, base: base, training: tk === 'aide' }); }
      } else {
        d.info.push(Object.assign(base, { reason: 'Complete in WellSky (' + (label || 'no status label') + ') but not on this payroll' }));
      }
    });
    /* Office Training (Aide): no tasks to read, clocked out 1 hour after clock-in. */
    var trainingAide = inProg.filter(function (v) { return v.training; });
    inProg = inProg.filter(function (v) { return !v.training; });
    for (var ti = 0; ti < trainingAide.length; ti++) { await planClock(d, trainingAide[ti], 'training', null); }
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
    if (o.date_start) { isTime('date_start', 'time_start', 'clock-in'); } else { sameTime('date_start', 'time_start'); }
    if (it.kind === 'clock') {
      isTime('date_end', 'time_end', 'clock-out');
      /* Billing end and bill hours are not checked: WellSky may set its own billing time (for example 1 hour),
         and Aaron confirmed that is normal. */
      isTime('pay_official_end_date', 'pay_official_end_time', 'pay end');
      if (o.bill_rate_method && f2.val('bill_rate_method') !== o.bill_rate_method) { p.push('bill method is ' + f2.val('bill_rate_method') + ', not Not Billable (4)'); }
      if (!o.bill_rate_method) { same('bill_rate_method'); }
      if (o.status && !/^complete/i.test(f2.statusLabel)) { p.push('status is ' + (f2.statusLabel || 'blank') + ', not Complete'); }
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
  /* validate_only, save, reload, verify. f1 is the form as just loaded. */
  async function saveCarelog(it, f1) {
    var id = it.carelogId;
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
      timeEnd: f2.val('time_end'), payHours: f2.val('pay_total_hours'), status: f2.statusLabel,
      payAmount: f2.val('pay_rate_custom_amount'), billMethod: f2.val('bill_rate_method')
    };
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
    return saveCarelog(it, f1);
  }
  function changeText(it) {
    var o = it.plan.overrides, out = [];
    if (it.kind === 'clock') {
      out.push('Clock-out ' + shortTime(it.plan.endSec) + ' (' + durText(it.plan.len) + (it.mode === 'complete' ? ', the scheduled length' : (it.mode === 'training' ? ', Office Training (Aide)' : '')) + ')');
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
        ? [td(cb, 'col-check'), td(cgLink(it)), td(clientLink(it)), td(dayLabel(it.dateIso), 'nowrap'), td(it.timeText, 'nowrap'), td(it.mode === 'training' ? 'Office Training' : taskText(it.counts)), td(change), td(statusPill(it))]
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
  function canWrite() { return EMBEDDED && state.bmVersion >= FIX_MIN_VERSION; }
  function canEditTasks() { return EMBEDDED && state.bmVersion >= TASK_MIN_VERSION; }
  function setFixStatus(kind, text) { $('status-' + kind).textContent = text; }
  function writeLog() {
    var text = state.log.join('\n');
    Array.prototype.forEach.call(document.querySelectorAll('.pp-log'), function (t) { t.value = text; });
    Array.prototype.forEach.call(document.querySelectorAll('.pp-logwrap'), function (w) { w.classList.toggle('hidden', !state.log.length); });
  }
  /* ---------- Messages ---------- */
  function cardItems(cg) { return state.data.follow.filter(function (f) { return f.cg === cg && f.status === 'to-message'; }); }
  /* "A", "A and B", "A, B and C" */
  function joinAnd(list) {
    if (list.length < 2) { return list.join(''); }
    return list.slice(0, -1).join(', ') + ' and ' + list[list.length - 1];
  }
  function startKey(f) { return f.schedStart == null ? 1e9 : f.schedStart; }
  /* The default text. Shifts are grouped by date (dates in order), and clients on the same date are listed by scheduled time.
     items: [{ clientShort, dateIso, schedStart }] */
  function missingText(first, items) {
    var sorted = items.slice().sort(function (a, b) {
      return String(a.dateIso).localeCompare(String(b.dateIso)) || (startKey(a) - startKey(b)) || String(a.carelogId || a.shiftId || '').localeCompare(String(b.carelogId || b.shiftId || ''));
    });
    var groups = [];
    sorted.forEach(function (f) {
      var g = groups[groups.length - 1];
      if (!g || g.iso !== f.dateIso) { g = { iso: f.dateIso, names: [] }; groups.push(g); }
      var nm = f.clientShort || f.clientName || 'your client';
      if (g.names.indexOf(nm) < 0) { g.names.push(nm); }
    });
    var start = 'Hey ' + (first || 'there') + '! It looks like we\'re missing a clock-in/out or tasks for your ';
    var end = ' Please let us know asap so we can process payroll in time! :)';
    var oneOrSame = 'Were you able to help them or should it be cancelled?';
    if (groups.length === 1) {
      var g0 = groups[0], who = joinAnd(g0.names) + ' on ' + dayWords(g0.iso) + '.';
      if (sorted.length === 1) { return start + 'shift with ' + who + ' ' + oneOrSame + end; }
      if (g0.names.length === 1) { return start + 'shifts with ' + who + ' ' + oneOrSame + end; }
      return start + 'shifts with ' + who + ' Were you able to help all of them or are there any that should be cancelled?' + end;
    }
    var parts = groups.map(function (g) { return joinAnd(g.names) + ' on ' + dayWords(g.iso); });
    var list = parts.length === 2 ? parts[0] + ' and ' + parts[1] : parts.slice(0, -1).join(', ') + ', and ' + parts[parts.length - 1];
    return start + 'shifts with ' + list + '. ' + oneOrSame + end;
  }
  function defaultText(cg, items) {
    var c = state.data.cgByCg[cg] || {};
    return { subject: MSG_SUBJECT, message: missingText(c.first, items) };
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
  /* =====================================================================
     View shift: tasks, caregiver notes, marking tasks and finishing the visit
     ===================================================================== */
  var MARKS = { done: '\u2713 Completed', notDone: '\u2717 Not completed', unmarked: '\u2013 Not marked' };
  var WANT = { done: 'Completed', notDone: 'Not completed (' + REFUSED + ')' };
  var modal = { node: null, body: null, seq: 0, back: null, busy: false, it: null, flash: null };
  function nowWallSec() { var n = new Date(); return Date.UTC(n.getFullYear(), n.getMonth(), n.getDate(), n.getHours(), n.getMinutes(), n.getSeconds()) / 1000; }
  function addModalStyle() {
    if ($('ppModalStyle')) { return; }
    var css = '.pp-modal{position:fixed;inset:0;z-index:1000;background:rgba(11,33,42,.55);display:flex;align-items:flex-start;justify-content:center;padding:4vh 12px;overflow:auto;box-sizing:border-box}' +
      '.pp-modal-box{background:#fff;color:#16323c;border-radius:14px;width:100%;max-width:900px;padding:18px 20px;box-shadow:0 20px 60px rgba(0,0,0,.35);box-sizing:border-box}' +
      '.pp-modal-head{display:flex;gap:12px;align-items:flex-start;justify-content:space-between}' +
      '.pp-modal-head h3{margin:0;font-size:1.1rem;color:#1C5063}' +
      '.pp-modal h4{margin:18px 0 6px;color:#1C5063}' +
      '.pp-facts{display:grid;grid-template-columns:max-content 1fr;gap:4px 14px;margin:12px 0 0}' +
      '.pp-facts dt{font-weight:600;margin:0}.pp-facts dd{margin:0;overflow-wrap:anywhere}' +
      '.pp-mark{white-space:nowrap;font-weight:600}.pp-mark-done{color:#2e7d32}.pp-mark-notDone{color:#c62828}.pp-mark-unmarked{color:#6b7780}' +
      '.pp-note{background:rgba(28,80,99,.08);border-left:3px solid #1C5063;padding:6px 10px;margin:6px 0;border-radius:6px;overflow-wrap:anywhere}' +
      '.pp-modal .table-wrap{overflow-x:auto}' +
      '.pp-modal select,.pp-modal input[type=time]{font:inherit;padding:4px 6px;border:1px solid #9fb3ba;border-radius:6px;background:#fff;color:inherit;max-width:100%}' +
      '.pp-modal :focus-visible{outline:2px solid #1C5063;outline-offset:2px}' +
      '.pp-row{display:flex;flex-wrap:wrap;gap:10px 18px;align-items:center;margin:8px 0}' +
      '.pp-row label{display:inline-flex;gap:6px;align-items:center}' +
      '.pp-section{border-top:1px solid rgba(28,80,99,.2);margin-top:16px}' +
      '.pp-confirm{border:1px solid rgba(198,40,40,.4);background:rgba(198,40,40,.05);border-radius:10px;padding:10px 14px;margin-top:12px}' +
      '.pp-confirm ul,.pp-flash ul{margin:6px 0 8px 18px;padding:0}' +
      '.pp-flash{border-radius:10px;padding:8px 14px;margin:12px 0 0;border:1px solid rgba(28,80,99,.3)}' +
      '.pp-flash p{margin:4px 0}' +
      '@media (prefers-color-scheme: dark){.pp-modal-box{background:#132a33;color:#e4eef1}.pp-modal-head h3,.pp-modal h4{color:#8fd0e2}' +
      '.pp-mark-done{color:#81c784}.pp-mark-notDone{color:#ef9a9a}.pp-mark-unmarked{color:#a9b6bc}.pp-note{background:rgba(143,208,226,.1);border-left-color:#8fd0e2}' +
      '.pp-modal select,.pp-modal input[type=time]{background:#0d1f26;border-color:#4b6a75}.pp-modal :focus-visible{outline-color:#8fd0e2}}';
    document.head.appendChild(el('style', { id: 'ppModalStyle', text: css }));
  }
  function modalKey(e) { if (e.key === 'Escape') { closeShift(); } }
  function closeShift() {
    if (modal.busy) { return; }
    modal.seq++;
    document.removeEventListener('keydown', modalKey);
    if (modal.node) { modal.node.remove(); modal.node = null; }
    if (modal.back && document.body.contains(modal.back)) { try { modal.back.focus(); } catch (e) { } }
    modal.back = null;
    modal.it = null;
    modal.flash = null;
  }
  function factList(pairs) {
    var dl = el('dl', { class: 'pp-facts' });
    pairs.forEach(function (p) { dl.appendChild(el('dt', { text: p[0] })); dl.appendChild(el('dd', { text: p[1] })); });
    return dl;
  }
  /* Scheduled start and end. The visit form's scheduled fields first; when the form doesn't have them (for example a visit
     that was never clocked in), the times on the visit's Live View tile. */
  function schedTimes(f, it) {
    var a = looseSec(f.val('sched_date_start'), f.val('sched_time_start'));
    var b = looseSec(f.val('sched_date_end') || f.val('sched_date_start'), f.val('sched_time_end'));
    if (a != null && b != null) { return { s0: a, s1: b > a ? b : b + 86400, from: 'form' }; }
    if (it && it.schedStart != null && /^\d{4}-\d{2}-\d{2}$/.test(it.dateIso || '')) {
      var s0 = isoTimeToSec(it.dateIso, pad(Math.floor(it.schedStart / 60) % 24) + ':' + pad(it.schedStart % 60));
      var s1 = it.schedEnd == null ? null : isoTimeToSec(it.dateIso, pad(Math.floor(it.schedEnd / 60) % 24) + ':' + pad(it.schedEnd % 60));
      if (s1 != null && s1 <= s0) { s1 += 86400; }
      return { s0: s0, s1: s1, from: 'Live View' };
    }
    return { s0: a, s1: b, from: a != null ? 'form' : '' };
  }
  /* Everything the popup shows, read fresh from WellSky. */
  async function loadShift(it) {
    var s = { it: it };
    if (!it.carelogId) { return s; }
    var f = s.f = await loadForm(it.carelogId);
    var label = f.statusLabel, ts = clean(f.val('time_start')), te = clean(f.val('time_end'));
    s.noIn = /not\s*complete/i.test(label) || !ts;
    s.noOut = s.noIn || !te;
    var sc = schedTimes(f, it);
    s.s0 = sc.s0;
    s.s1 = sc.s1;
    s.schedFrom = sc.from;
    s.c0 = s.noIn ? null : toSec(f.val('date_start'), ts);
    s.c1 = s.noOut ? null : toSec(f.val('date_end'), te);
    s.dateIso = (s.c0 != null ? secToIso(s.c0) : '') || (s.s0 != null ? secToIso(s.s0) : '') || mdyToIso(f.val('date_start')) || it.dateIso;
    s.locked = f.payFinalized === 'true' || f.billFinalized === 'true';
    if (!/^\d+$/.test(String(it.clientId || ''))) { s.noClient = true; return s; }
    var doc = await loadDailyLog(it.clientId, s.dateIso);
    var count = (state.data && state.data.dayCount && state.data.dayCount[it.clientId + '|' + s.dateIso]) || 0;
    s.block = findTaskBlock(doc, it.carelogId, count);
    if (s.block) { s.counts = readTasks(s.block); }
    return s;
  }
  /* The clock fields that finish a visit: clock-out (and clock-in when it never started), pay hours at least 1,
     Caregiver Hourly if the pay rate is missing, Not Billable if chosen, and status Complete for a Not Complete visit. */
  async function completionOverrides(f, clock, noIn) {
    var need = CLOCK_FIELDS.concat(noIn ? ['date_start', 'time_start'] : []);
    var missing = need.filter(function (n) { return !f.has(n); });
    if (missing.length) { throw new Error('The visit form has no ' + missing.join(', ') + ' field.'); }
    var o = clockOverrides(f, clock.cIn, clock.len, { setStart: noIn, notBillable: clock.nb }).o;
    if (needsRate(f)) {
      o.pay_rate_method = '1';
      o.caregiver_rate = await caregiverHourly(f.val('caregiver'));
      o.pay_rate_custom_amount = '0.00';
    }
    if (noIn && !/^complete/i.test(f.statusLabel)) {
      var opt = f.statusOptions.filter(function (x) { return /^complete$/i.test(x.label); })[0];
      if (!opt || !f.has('status')) { throw new Error('PayPrep could not find a \u201CComplete\u201D status on this visit form.'); }
      o.status = opt.value;
    }
    return o;
  }
  async function getTasklog(id) {
    var r = await getWithRetry('/api/tasklogs/' + id);
    var j = parseJSON(r.text);
    if (!j || String(j.id) !== String(id)) { throw new Error('WellSky did not return task ' + id + '.'); }
    return j;
  }
  /* One task mark, exactly like WellSky's task popup (Test 23): GET the task, check it, PUT it back changed. */
  async function saveTask(carelogId, t, want, loggedAt) {
    var nm = '\u201C' + (t.name || 'task') + '\u201D';
    var tl = await getTasklog(t.id);
    if (String(tl.carelog) !== String(carelogId)) { throw new Error(nm + ' belongs to a different visit in WellSky.'); }
    if (tl.general_comment !== false) { throw new Error(nm + ' is a General comment row.'); }
    if ((tl.comments || []).length) { throw new Error(nm + ' already has comments in WellSky. Mark it there.'); }
    var cur = tl.is_complete === true ? 'done' : (tl.is_complete === false ? 'notDone' : 'unmarked');
    if (cur !== t.mark) { throw new Error(nm + ' changed in WellSky since this visit was read. Open it again.'); }
    var body = {
      id: tl.id, title: tl.title, is_complete: want === 'done' ? true : null, logged_at: loggedAt, carelog: tl.carelog,
      general_comment: false, comments: want === 'done' ? [] : [{ tasklog: tl.id, show_in_family_room: true, comment: REFUSED }], status: '1'
    };
    var r = await bridge({ type: 'pp-task', path: '/api/tasklogs/' + tl.id + '?carelogid=' + carelogId, body: JSON.stringify(body) }, 60000);
    if (r.status === 401 || r.status === 403) { throw Object.assign(new Error('WellSky answered HTTP ' + r.status + ' for ' + nm + '. Are you still logged in?'), { fatal: true }); }
    var j = parseJSON(r.text);
    if (r.status !== 200) { throw new Error(nm + ': HTTP ' + r.status + (j ? ': ' + describe(j) : '')); }
    if (!j || j.is_complete !== (want === 'done') || j.logged_at !== loggedAt) {
      throw savedError(nm + ': WellSky answered, but not with the expected mark and time (is_complete ' + (j ? j.is_complete : '?') + ', time ' + (j ? j.logged_at : '?') + ')');
    }
  }
  /* After saving, read the daily care log again and check each changed task's mark (and the comment on Not completed). */
  async function verifyTasks(s, changes) {
    var doc = await loadDailyLog(s.it.clientId, s.dateIso);
    var count = (state.data && state.data.dayCount && state.data.dayCount[s.it.clientId + '|' + s.dateIso]) || 0;
    var block = findTaskBlock(doc, s.it.carelogId, count);
    if (!block) { return ['the visit\u2019s tasks could not be found to check them']; }
    var byId = {}, p = [];
    readTasks(block).rows.forEach(function (t) { if (t.id) { byId[t.id] = t; } });
    changes.forEach(function (ch) {
      var t = byId[ch.t.id], nm = '\u201C' + ch.t.name + '\u201D';
      if (!t) { p.push(nm + ' is missing'); return; }
      if (t.mark !== ch.want) { p.push(nm + ' shows ' + MARKS[t.mark]); return; }
      if (ch.want === 'notDone' && !t.comments.some(function (c) { return /client refused/i.test(c); })) { p.push(nm + ' has no \u201Cclient refused\u201D comment'); }
    });
    return p;
  }
  function itemLabel(it, dateIso) { return [isoToMDY(dateIso || it.dateIso), it.cgName, it.clientName, 'Carelog ' + it.carelogId].filter(Boolean).join(' | '); }
  function payWhat(o) {
    return [o.pay_total_hours ? 'pay hours 1' : '', o.pay_rate_method ? 'pay rate Caregiver Hourly' : ''].filter(Boolean).join(' \u00b7 ');
  }
  /* The saving steps shared by View shift and the Review checklist. Tasks are saved first, then the visit is checked by
     WellSky, saved, reloaded and verified, then the task marks are read back from the daily care log.
     p = { changes: [{ t, want }], clock: { cIn, len, nb } or null, pay: { overrides, snap } or null, loggedAt }.
     Each finished step adds a line to lines. Throws at the first problem. */
  async function saveShiftPlan(s, p, say, lines) {
    var it = s.it, id = it.carelogId;
    say('Checking the visit in WellSky\u2026');
    var f1 = await loadForm(id);
    if (f1.payFinalized === 'true') { throw new Error('Payroll for this visit is finalized.'); }
    if (p.clock) {
      var ts1 = clean(f1.val('time_start')), noIn1 = /not\s*complete/i.test(f1.statusLabel) || !ts1;
      if (noIn1 !== s.noIn || (!noIn1 && clean(f1.val('time_end'))) || (!s.noIn && toSec(f1.val('date_start'), ts1) !== s.c0)) {
        throw new Error('This visit changed in WellSky since it was read. Open it again.');
      }
      await completionOverrides(f1, p.clock, s.noIn);
    }
    if (p.pay) {
      var sn = p.pay.snap;
      if (f1.val('pay_total_hours') !== sn.payHours || f1.val('pay_rate_method') !== sn.payMethod || f1.val('caregiver_rate') !== sn.cgRate || clean(f1.val('time_end')) !== sn.timeEnd) {
        throw new Error('Pay or clock-out changed in WellSky since this visit was read. Open it again.');
      }
    }
    for (var i = 0; i < p.changes.length; i++) {
      var ch = p.changes[i];
      say('Saving task ' + (i + 1) + ' of ' + p.changes.length + '\u2026');
      await saveTask(id, ch.t, ch.want, p.loggedAt);
      lines.push('\u2713 \u201C' + ch.t.name + '\u201D marked ' + WANT[ch.want] + ' at ' + p.loggedAt);
      state.log.push('TASK SAVED | ' + itemLabel(it, s.dateIso) + ' | \u201C' + ch.t.name + '\u201D \u2192 ' + WANT[ch.want] + ' at ' + p.loggedAt);
      writeLog();
      await sleep(250);
    }
    if (p.clock) {
      say('Finishing the visit: WellSky check, save, reload\u2026');
      var f2 = await loadForm(id);
      var o = await completionOverrides(f2, p.clock, s.noIn);
      var item = { carelogId: id, kind: 'clock', plan: { overrides: o } };
      var res = await saveCarelog(item, f2);
      var what = (s.noIn ? 'clock-in ' + shortTime(p.clock.cIn) + ', ' : '') + 'clock-out ' + shortTime(p.clock.cIn + p.clock.len) + ' (' + durText(p.clock.len) + ')' +
        ' \u00b7 pay hours ' + o.pay_total_hours + (o.bill_rate_method === '4' ? ' \u00b7 Not Billable' : '') + (o.pay_rate_method ? ' \u00b7 pay rate Caregiver Hourly' : '');
      lines.push('\u2713 Visit saved and verified: ' + what + (res.status ? ' \u00b7 status ' + res.status : ''));
      state.log.push('VERIFIED | Complete visit | ' + itemLabel(it, s.dateIso) + ' | ' + what + (res.payAmount && o.pay_rate_method ? ' | pay rate now $' + res.payAmount : ''));
    } else if (p.pay) {
      say('Saving pay: WellSky check, save, reload\u2026');
      var f3 = await loadForm(id);
      var res3 = await saveCarelog({ carelogId: id, kind: 'pay', plan: { overrides: p.pay.overrides } }, f3);
      var what3 = payWhat(p.pay.overrides);
      lines.push('\u2713 Visit saved and verified: ' + what3);
      state.log.push('VERIFIED | Pay | ' + itemLabel(it, s.dateIso) + ' | ' + what3 + (res3.payAmount && p.pay.overrides.pay_rate_method ? ' | pay rate now $' + res3.payAmount : ''));
    }
    if (p.changes.length) {
      say('Checking the task marks in the daily care log\u2026');
      var probs = await verifyTasks(s, p.changes);
      if (probs.length) { throw savedError('Saved, but the daily care log shows: ' + probs.join('; ')); }
      lines.push('\u2713 Task marks checked in the daily care log');
    }
  }
  async function runShiftSave(s, p, statusNode) {
    if (modal.busy || state.applying) { return; }
    var it = s.it, lines = [], ok = true;
    modal.busy = true;
    state.applying = true;
    renderAll();
    Array.prototype.forEach.call(modal.body.querySelectorAll('input, select, button'), function (x) { x.disabled = true; });
    function say(t) { statusNode.textContent = t; }
    state.log.push('PayPrep change log \u2014 ' + new Date().toLocaleString() + ' \u2014 View shift \u2014 ' + itemLabel(it, s.dateIso));
    try {
      await saveShiftPlan(s, p, say, lines);
      it.popupFixed = p.clock ? 'Finished in PayPrep ' + new Date().toLocaleTimeString() : 'Tasks updated in PayPrep ' + new Date().toLocaleTimeString();
      if (p.clock && it.status) { it.status = 'fixed'; }
    } catch (e) {
      ok = false;
      var msg = (e && e.message) || String(e);
      lines.push((e && e.saved ? '\u26A0 Check by hand: ' : '\u2717 Stopped, not saved: ') + msg);
      state.log.push((e && e.saved ? 'CHECK MANUALLY' : 'FAILED - NOT SAVED') + ' | View shift | ' + itemLabel(it, s.dateIso) + ' | Error: ' + msg);
      if (lines.length > 1) { it.popupFixed = 'Partly updated in PayPrep: check by hand'; }
    }
    state.log.push('');
    modal.flash = { ok: ok, lines: lines };
    modal.busy = false;
    state.applying = false;
    writeLog();
    renderAll();
    await refreshShift(it);
  }
  /* Builds the popup body: facts, notes, task marks with controls, and (when a clock time is missing) the finish-visit section. */
  function renderShift(s) {
    var it = s.it, out = [];
    if (modal.flash) {
      out.push(el('div', { class: 'pp-flash ' + (modal.flash.ok ? 'pp-ok' : 'pp-bad'), role: 'status' }, modal.flash.lines.map(function (l) { return el('p', { text: l }); })));
      modal.flash = null;
    }
    if (!it.carelogId) {
      out.push(factList([['Scheduled', it.timeText || '(not shown)'], ['Shift', it.shiftId || '']]));
      out.push(el('p', { text: 'This shift has no visit in WellSky (the caregiver never clocked in), so there are no tasks or notes, and PayPrep can\u2019t finish it. Open the shift in WellSky to add the visit.' }));
      return out;
    }
    var f = s.f;
    out.push(factList([
      ['Status', f.statusLabel || '(none selected)'],
      ['Scheduled', s.s0 != null && s.s1 != null ? shortTime(s.s0) + '\u2013' + shortTime(s.s1) + ' (' + durText(s.s1 - s.s0) + ')' + (s.schedFrom === 'Live View' ? ' (from Live View)' : '') : '(not shown)'],
      ['Clock-in', s.c0 != null ? fmtDate(s.c0) + ' ' + shortTime(s.c0) : 'none'],
      ['Clock-out', s.c1 != null ? fmtDate(s.c1) + ' ' + shortTime(s.c1) : 'none'],
      ['Pay', (f.rateLabel || '(no pay rate)') + ' \u00b7 ' + (f.val('pay_total_hours') || '0') + ' h'],
      ['Carelog', it.carelogId]
    ]));
    if (s.locked) { out.push(el('p', { class: 'notice', text: 'Billing or payroll for this visit is finalized, so PayPrep won\u2019t change it.' })); }
    var rows = s.counts ? s.counts.rows.filter(function (t) { return !t.isNote; }) : [];
    if (s.noClient) { out.push(el('p', { class: 'hint', text: 'No client is linked to this visit, so its daily care log can\u2019t be loaded.' })); }
    else if (!s.block) { out.push(el('p', { class: 'hint', text: 'PayPrep could not find this visit\u2019s tasks in the daily care log for ' + isoToMDY(s.dateIso) + '.' })); }
    else {
      var c = s.counts;
      out.push(el('h4', { text: 'Notes and task comments (' + c.notes.length + ')' }));
      out.push(c.notes.length
        ? el('div', null, c.notes.map(function (n) { return el('p', { class: 'pp-note', text: n }); }))
        : el('p', { class: 'hint', text: 'No notes or task comments on this visit.' }));
    }
    var editTasks = canEditTasks() && !s.locked && !!s.block;
    var canClock = canWrite() && !s.locked;
    var needClock = s.noIn || s.noOut;
    var ed = { marks: {}, outTouched: false, nbTouched: false };
    var selects = [];
    var head = el('h4');
    out.push(head);
    if (s.block && EMBEDDED && !canEditTasks()) { out.push(el('p', { class: 'notice', text: 'To mark tasks from PayPrep, re-install the PayPrep bookmark (version 2) from the PayPrep page.' })); }
    var completeAll = el('button', { type: 'button', class: 'btn btn-ghost btn-sm', text: 'Complete all unmarked', disabled: !editTasks || !rows.some(function (t) { return t.mark === 'unmarked' && t.id; }) });
    if (rows.length) {
      out.push(el('div', { class: 'pp-row' }, [completeAll, el('span', { class: 'hint', text: 'Not completed adds the comment \u201C' + REFUSED + '\u201D, which WellSky requires.' })]));
      out.push(el('div', { class: 'table-wrap' }, [table(['Time', 'Task', 'Mark now', 'Change to', 'Comment'], rows.map(function (t) {
        var sel = el('select', { 'aria-label': 'Change the mark for ' + (t.name || 'task'), disabled: !editTasks || !t.id, title: t.id ? null : 'PayPrep could not read this task\u2019s ID' }, [
          el('option', { value: '', text: 'No change' }),
          t.mark !== 'done' ? el('option', { value: 'done', text: 'Completed' }) : null,
          t.mark !== 'notDone' ? el('option', { value: 'notDone', text: 'Not completed' }) : null
        ]);
        sel.addEventListener('change', function () { if (sel.value) { ed.marks[t.id] = sel.value; } else { delete ed.marks[t.id]; } update(); });
        selects.push({ t: t, sel: sel });
        return el('tr', null, [td(t.time || '', 'nowrap'), td(t.name || '(unnamed task)'), td(el('span', { class: 'pp-mark pp-mark-' + t.mark, text: MARKS[t.mark] })), td(sel), td(t.comment || '')]);
      }))]));
    } else if (s.block) {
      out.push(el('p', { class: 'hint', text: 'This visit has no tasks.' }));
    }
    completeAll.addEventListener('click', function () {
      selects.forEach(function (x) { if (x.t.mark === 'unmarked' && !x.sel.disabled) { x.sel.value = 'done'; ed.marks[x.t.id] = 'done'; } });
      update();
    });
    var doClock = null, inInput = null, outInput = null, nbBox = null, ruleLine = el('p', { class: 'hint' });
    if (needClock) {
      out.push(el('div', { class: 'pp-section' }, [el('h4', { text: s.noIn ? 'Finish this visit (no clock-in or clock-out yet)' : 'Finish this visit (no clock-out yet)' })]));
      if (!canClock && EMBEDDED && !s.locked) { out.push(el('p', { class: 'notice', text: 'Your PayPrep bookmark is out of date. Re-install it from the PayPrep page to save visits.' })); }
      doClock = el('input', { type: 'checkbox', checked: canClock, disabled: !canClock });
      inInput = s.noIn ? el('input', { type: 'time', 'aria-label': 'Clock-in time', disabled: !canClock }) : null;
      /* The clock-in starts out as the scheduled start; change it if the caregiver started at a different time. */
      if (inInput && s.s0 != null) { inInput.value = secToHM24(s.s0); }
      outInput = el('input', { type: 'time', 'aria-label': 'Clock-out time', disabled: !canClock });
      nbBox = el('input', { type: 'checkbox', disabled: !canClock });
      out.push(el('div', { class: 'pp-row' }, [el('label', null, [doClock, s.noIn ? 'Add the clock-in and clock-out' : 'Add the clock-out'])]));
      var times = [];
      times.push(s.noIn ? el('label', null, ['Clock-in ' + dayLabel(s.dateIso), inInput]) : el('span', { text: 'Clock-in ' + dayLabel(s.dateIso) + ' ' + shortTime(s.c0) }));
      times.push(el('label', null, ['Clock-out', outInput]));
      times.push(el('label', null, [nbBox, 'Not Billable']));
      out.push(el('div', { class: 'pp-row' }, times));
      if (s.noIn) {
        out.push(el('p', { class: 'hint', text: s.s0 != null
          ? 'Clock-in is filled in with the scheduled start (' + shortTime(s.s0) + (s.schedFrom === 'Live View' ? ', from Live View' : '') + '). Change it if the caregiver started at a different time.'
          : 'PayPrep couldn\u2019t find the scheduled start for this visit, so type the clock-in.' }));
      }
      out.push(ruleLine);
      if (inInput) { inInput.addEventListener('input', update); }
      outInput.addEventListener('input', function () { ed.outTouched = true; update(); });
      nbBox.addEventListener('change', function () { ed.nbTouched = true; update(); });
      doClock.addEventListener('change', update);
    }
    var timeLine = el('p', { class: 'hint' });
    var problem = el('p', { class: 'pp-bad', 'aria-live': 'polite' });
    var saveBtn = el('button', { type: 'button', class: 'btn btn-primary', text: 'Save to WellSky\u2026' });
    var confirmBox = el('div', { class: 'pp-confirm hidden', role: 'alertdialog', 'aria-label': 'Confirm saving' });
    var statusNode = el('p', { class: 'hint status-line', 'aria-live': 'polite' });
    out.push(el('div', { class: 'pp-section' }, [timeLine, problem, el('div', { class: 'pp-row' }, [saveBtn]), confirmBox, statusNode]));
    function schedLen() { return s.s0 != null && s.s1 != null && s.s1 > s.s0 && s.s1 - s.s0 <= 16 * 3600 ? s.s1 - s.s0 : null; }
    function planned() {
      var c = { done: 0, notDone: 0, unmarked: 0, total: rows.length };
      rows.forEach(function (t) { c[ed.marks[t.id] || t.mark]++; });
      return c;
    }
    function inSec() { return s.noIn ? (inInput && inInput.value ? isoTimeToSec(s.dateIso, inInput.value) : null) : s.c0; }
    function outSec() {
      var a = inSec();
      if (a == null || !outInput || !outInput.value) { return null; }
      var b = isoTimeToSec(secToIso(a), outInput.value);
      return b <= a ? b + 86400 : b;
    }
    function allNotDone(c) { return !!(c.total && !c.unmarked && !c.done); }
    function plan() {
      var changes = Object.keys(ed.marks).map(function (id) { return { t: rows.filter(function (r) { return r.id === id; })[0], want: ed.marks[id] }; });
      var clock = null, err = '';
      if (needClock && doClock && doClock.checked && !doClock.disabled) {
        var a = inSec(), b = outSec();
        if (a == null) { err = 'Pick a clock-in time.'; }
        else if (b == null) { err = 'Pick a clock-out time.'; }
        else if (b - a > 16 * 3600) { err = 'The visit would be over 16 hours.'; }
        else if (b > nowWallSec()) { err = 'The clock-out is in the future.'; }
        else { clock = { cIn: a, len: b - a, nb: !!(nbBox && nbBox.checked) }; }
      }
      var ts = s.c1 != null ? s.c1 : (needClock ? outSec() : null);
      if (!err && changes.length && ts == null) { err = 'Pick a clock-out time so the tasks have a time.'; }
      if (!err && !changes.length && !clock) { err = needClock || rows.length ? 'Nothing to save yet.' : ''; }
      return { ok: !err && (changes.length > 0 || !!clock), error: err, changes: changes, clock: clock, pay: null, loggedAt: ts != null ? fmtHM(ts) : '' };
    }
    function update() {
      var c = planned();
      head.textContent = 'Tasks: ' + c.done + ' completed, ' + c.notDone + ' not completed, ' + c.unmarked + ' not marked' + (Object.keys(ed.marks).length ? ' (with your changes)' : '');
      if (needClock) {
        var a = inSec();
        if (!ed.outTouched && a != null) { outInput.value = secToHM24(a + (allNotDone(c) ? 3600 : (schedLen() || 3600))); }
        if (!ed.nbTouched) { nbBox.checked = allNotDone(c); }
        var rule;
        if (!c.total) { rule = 'No tasks, so pick the clock-out yourself.'; }
        else if (c.unmarked) { rule = c.unmarked + ' task' + (c.unmarked === 1 ? ' is' : 's are') + ' still unmarked.'; }
        else if (c.done >= 3) { rule = 'Rule: 3 or more completed, so clock out at the scheduled length.'; }
        else if (!c.done) { rule = 'Rule: none completed, so clock out 1 hour after clock-in and set Not Billable.'; }
        else { rule = 'Only ' + c.done + ' completed: the rules don\u2019t decide this one, so check the clock-out.'; }
        var b = outSec();
        ruleLine.textContent = rule + (a != null && b != null && b > a ? ' Visit length ' + durText(b - a) + '; pay hours ' + hoursStr(Math.max(1, (b - a) / 3600)) + (needsRate(f) ? '; pay rate becomes Caregiver Hourly' : '') + '.' : '');
      }
      var p = plan();
      timeLine.textContent = p.changes.length ? 'Tasks will be logged at ' + (p.loggedAt || '(pick a clock-out)') + (s.c1 != null ? ', the visit\u2019s clock-out.' : ', the proposed clock-out.') : '';
      problem.textContent = p.error;
      problem.className = /^Nothing to save/.test(p.error) ? 'hint' : 'pp-bad';
      saveBtn.disabled = !p.ok || modal.busy;
      confirmBox.classList.add('hidden');
    }
    saveBtn.addEventListener('click', function () {
      var p = plan();
      if (!p.ok) { return; }
      var steps = p.changes.map(function (ch) { return 'Mark \u201C' + ch.t.name + '\u201D ' + WANT[ch.want] + ' at ' + p.loggedAt; });
      if (p.clock) {
        var o = clockOverrides(f, p.clock.cIn, p.clock.len, {}).o;
        if (s.noIn) { steps.push('Clock-in ' + fmtDate(p.clock.cIn) + ' ' + shortTime(p.clock.cIn)); }
        steps.push('Clock-out ' + fmtDate(p.clock.cIn + p.clock.len) + ' ' + shortTime(p.clock.cIn + p.clock.len) + ' (' + durText(p.clock.len) + '), pay hours ' + o.pay_total_hours);
        if (p.clock.nb) { steps.push('Not Billable'); }
        if (needsRate(f)) { steps.push('Pay rate \u2192 Caregiver Hourly'); }
        if (s.noIn) { steps.push('Status \u2192 Complete'); }
      }
      clearNode(confirmBox);
      confirmBox.appendChild(el('p', null, [el('strong', { text: 'Save these changes in WellSky?' }), ' Tasks are saved first, then the visit is checked by WellSky, saved and reloaded to verify. PayPrep stops at the first problem.']));
      confirmBox.appendChild(el('ul', null, steps.map(function (x) { return el('li', { text: x }); })));
      confirmBox.appendChild(el('div', { class: 'pp-row' }, [
        el('button', { type: 'button', class: 'btn btn-ghost', text: 'Cancel', onclick: function () { confirmBox.classList.add('hidden'); saveBtn.focus(); } }),
        el('button', { type: 'button', class: 'btn btn-danger', text: 'Save ' + plural(steps.length, 'change'), onclick: function () { runShiftSave(s, p, statusNode); } })
      ]));
      confirmBox.classList.remove('hidden');
      confirmBox.querySelector('.btn-danger').focus();
    });
    update();
    return out;
  }
  async function refreshShift(it) {
    if (!modal.body || modal.it !== it) { return; }
    var seq = modal.seq;
    clearNode(modal.body);
    modal.body.appendChild(el('p', { class: 'hint', text: 'Loading the visit from WellSky\u2026' }));
    var content;
    try { content = renderShift(await loadShift(it)); } catch (e) {
      content = [el('p', { class: 'pp-bad', text: 'Could not load this visit: ' + ((e && e.message) || e) })];
    }
    if (seq !== modal.seq) { return; }
    clearNode(modal.body);
    content.forEach(function (n) { modal.body.appendChild(n); });
  }
  async function viewShift(it, btn) {
    if (modal.busy || bulk.running) { return; }
    closeShift();
    addModalStyle();
    modal.back = btn || null;
    modal.it = it;
    var body = el('div');
    var closeB = el('button', { type: 'button', class: 'btn btn-ghost', text: 'Close', onclick: closeShift });
    var title = (it.cgName || 'Caregiver') + ' \u00b7 ' + (it.clientName || 'Client') + ' \u00b7 ' + dayLabel(it.dateIso) + (it.timeText ? ' \u00b7 ' + it.timeText : '');
    var box = el('div', { class: 'pp-modal-box', role: 'dialog', 'aria-modal': 'true', 'aria-labelledby': 'ppModalTitle' }, [
      el('div', { class: 'pp-modal-head' }, [el('h3', { id: 'ppModalTitle', text: title }), closeB]),
      body
    ]);
    var node = el('div', { class: 'pp-modal' }, [box]);
    node.addEventListener('click', function (e) { if (e.target === node) { closeShift(); } });
    modal.node = node;
    modal.body = body;
    document.body.appendChild(node);
    document.addEventListener('keydown', modalKey);
    closeB.focus();
    await refreshShift(it);
  }
  function viewButton(it) {
    return el('button', {
      type: 'button', class: 'btn btn-ghost btn-sm', text: 'View shift', disabled: !state.connected || bulk.running,
      'aria-label': 'View the shift for ' + (it.cgName || 'caregiver') + ' on ' + dayLabel(it.dateIso),
      onclick: function (e) { viewShift(it, e.currentTarget); }
    });
  }
  /* =====================================================================
     Review checklist: "Complete all tasks + clock-in/out" for the selected shifts.
     For each one: every unmarked task -> Completed, a missing clock-in -> the scheduled start, a missing clock-out ->
     the scheduled length after the clock-in, pay hours at least 1, Caregiver Hourly if the pay rate is missing.
     Uses the same save steps as View shift. One shift at a time; stops at the first problem.
     ===================================================================== */
  var bulk = { running: false, stop: false, confirm: false, status: '' };
  var bulkUi = null;
  function isFinished(it) { return it.status === 'fixed' || /^Finished/.test(it.popupFixed || ''); }
  function reviewItems() {
    var d = state.data;
    return d.clock.concat(d.pay).filter(function (it) { return it.state === 'failed'; })
      .concat(d.manual.filter(function (m) { return !m.moved; }))
      .concat(d.follow);
  }
  function bulkWhyNot(it) {
    if (!it.carelogId) { return 'This shift has no visit in WellSky (never clocked in), so there is nothing to complete. Open the shift in WellSky.'; }
    if (isFinished(it)) { return 'Already finished in PayPrep.'; }
    return '';
  }
  function bulkSelected() {
    var seen = {};
    return reviewItems().filter(function (it) {
      if (!it.bulkSel || bulkWhyNot(it) || seen[it.carelogId]) { return false; }
      seen[it.carelogId] = 1;
      return true;
    });
  }
  function bulkReady() { return canEditTasks() && state.connected; }
  function bulkBox(it) {
    var why = bulkWhyNot(it);
    var cb = el('input', {
      type: 'checkbox', class: 'bulk-check', checked: !why && !!it.bulkSel, disabled: !!why || bulk.running || state.applying || !bulkReady(),
      title: why || null, 'aria-label': 'Select ' + (it.cgName || 'caregiver') + ' with ' + (it.clientName || 'client') + ' on ' + dayLabel(it.dateIso)
    });
    cb.addEventListener('change', function () { it.bulkSel = cb.checked; bulk.confirm = false; renderBulkBar(); });
    return cb;
  }
  function bulkPill(it) {
    switch (it.bulkState) {
      case 'waiting': return [el('br'), pill('muted', 'Waiting in the checklist run')];
      case 'saving': return [el('br'), pill('warn', 'Completing\u2026')];
      case 'nothing': return [el('br'), pill('ok', 'Nothing to change: tasks, clock times and pay were already done')];
      case 'failed': return [el('br'), pill('bad', it.bulkMsg || 'Problem')];
      case 'skipped': return [el('br'), pill('muted', 'Not attempted')];
      default: return [];
    }
  }
  /* What the checklist will save for one shift (read fresh by loadShift). null = nothing to change. Throws if PayPrep shouldn't do it. */
  async function bulkPlan(s) {
    var it = s.it, f = s.f;
    if (!f) { throw new Error('No visit in WellSky.'); }
    if (s.locked) { throw new Error('Billing or payroll for this visit is finalized.'); }
    var tk = isTrainingClient(it.clientName) ? trainingKind(f.rateLabel) : '';
    if (tk === 'rn') { throw new Error('Office Training paid Training Hourly (RN) is entered by hand, so PayPrep leaves it alone.'); }
    if (s.noClient) { throw new Error('No client is linked to this visit, so its tasks can\u2019t be loaded.'); }
    if (!s.block) { throw new Error('PayPrep could not find this visit\u2019s tasks in the daily care log. Use View shift.'); }
    var rows = s.counts.rows.filter(function (t) { return !t.isNote; });
    var todo = rows.filter(function (t) { return t.mark === 'unmarked'; });
    if (todo.some(function (t) { return !t.id; })) { throw new Error('PayPrep could not read the ID of a task on this visit. Use View shift.'); }
    var notDone = rows.filter(function (t) { return t.mark === 'notDone'; }).length;
    if (rows.length && notDone === rows.length) { throw new Error('Every task is marked Not completed (the Not Billable rule applies). Use View shift.'); }
    var changes = todo.map(function (t) { return { t: t, want: 'done' }; });
    var clock = null, pay = null, endSec;
    if (s.noIn || s.noOut) {
      if (s.s0 == null || s.s1 == null) { throw new Error('PayPrep could not read the scheduled time. Use View shift.'); }
      var len = s.s1 - s.s0;
      if (!(len > 0) || len > 16 * 3600) { throw new Error('The scheduled time looks wrong (' + durText(Math.abs(len)) + '). Use View shift.'); }
      var cIn = s.noIn ? s.s0 : s.c0;
      if (cIn + len > nowWallSec()) { throw new Error('The clock-out would be in the future.'); }
      clock = { cIn: cIn, len: len, nb: false };
      endSec = cIn + len;
    } else {
      endSec = s.c1;
      var o = {}, curH = num(f.val('pay_total_hours'));
      if (curH < 1 - 1e-6) {
        var ps = toSec(f.val('pay_official_start_date'), f.val('pay_official_start_time'));
        if (ps == null) { throw new Error('Pay hours are under 1, but PayPrep could not read the pay start time.'); }
        o.pay_total_hours = '1';
        o.pay_official_end_date = fmtDate(ps + 3600);
        o.pay_official_end_time = fmtHMS(ps + 3600);
      }
      if (needsRate(f)) {
        o.pay_rate_method = '1';
        o.caregiver_rate = await caregiverHourly(f.val('caregiver'));
        o.pay_rate_custom_amount = '0.00';
      }
      var missing = Object.keys(o).filter(function (n) { return !f.has(n); });
      if (missing.length) { throw new Error('The visit form has no ' + missing.join(', ') + ' field.'); }
      if (Object.keys(o).length) {
        pay = { overrides: o, snap: { payHours: f.val('pay_total_hours'), payMethod: f.val('pay_rate_method'), cgRate: f.val('caregiver_rate'), timeEnd: clean(f.val('time_end')) } };
      }
    }
    if (!changes.length && !clock && !pay) { return null; }
    return { changes: changes, clock: clock, pay: pay, loggedAt: fmtHM(endSec) };
  }
  async function runBulk() {
    var list = bulkSelected();
    if (!list.length || bulk.running || state.applying || !bulkReady()) { return; }
    closeShift();
    bulk.running = true;
    bulk.stop = false;
    bulk.confirm = false;
    state.applying = true;
    reviewItems().forEach(function (x) { if (list.indexOf(x) < 0 && x.bulkState !== 'failed') { x.bulkState = ''; } });
    list.forEach(function (x) { x.bulkState = 'waiting'; x.bulkMsg = ''; });
    state.log.push('PayPrep change log \u2014 ' + new Date().toLocaleString() + ' \u2014 Review checklist: Complete all tasks + clock-in/out \u2014 ' + plural(list.length, 'shift'));
    renderAll();
    var done = 0, problem = false;
    for (var i = 0; i < list.length; i++) {
      var it = list[i], n = i + 1;
      if (bulk.stop) {
        for (var k = i; k < list.length; k++) { list[k].bulkState = 'skipped'; }
        state.log.push('STOPPED by user. ' + plural(list.length - i, 'shift') + ' not attempted.');
        break;
      }
      it.bulkState = 'saving';
      bulk.status = 'Shift ' + n + ' of ' + list.length + ': reading it from WellSky\u2026';
      renderReview();
      var lines = [], s = null;
      try {
        s = await loadShift(it);
        var p = await bulkPlan(s);
        if (!p) {
          it.bulkState = 'nothing';
          it.bulkSel = false;
          state.log.push('NOTHING TO CHANGE | Checklist | ' + itemLabel(it, s.dateIso));
        } else {
          await saveShiftPlan(s, p, function (t) { bulk.status = 'Shift ' + n + ' of ' + list.length + ': ' + t; renderBulkBar(); }, lines);
          it.bulkState = 'done';
          it.bulkSel = false;
          it.popupFixed = 'Finished in PayPrep (checklist) ' + new Date().toLocaleTimeString();
          if (it.status) { it.status = 'fixed'; }
          done++;
        }
      } catch (e) {
        var msg = (e && e.message) || String(e);
        var partial = !!(e && e.saved) || lines.length > 0;
        it.bulkState = 'failed';
        it.bulkMsg = (partial ? 'Partly saved, check by hand: ' : 'Not saved: ') + msg;
        if (partial) { it.popupFixed = 'Partly updated in PayPrep: check by hand'; }
        state.log.push((partial ? 'CHECK MANUALLY' : 'FAILED - NOT SAVED') + ' | Checklist | ' + itemLabel(it, s ? s.dateIso : '') + ' | Error: ' + msg);
        for (var j = i + 1; j < list.length; j++) { list[j].bulkState = 'skipped'; }
        if (i + 1 < list.length) { state.log.push('STOPPED after a problem. ' + plural(list.length - i - 1, 'shift') + ' not attempted.'); }
        problem = true;
        break;
      }
      writeLog();
      await sleep(350);
    }
    state.log.push('');
    bulk.running = false;
    bulk.stop = false;
    state.applying = false;
    bulk.status = done + ' of ' + plural(list.length, 'shift') + ' completed and verified.' + (problem ? ' Stopped at a problem: see the red note in the list below.' : '');
    writeLog();
    renderAll();
  }
  function bulkSelectAll(on) {
    if (bulk.running || state.applying) { return; }
    reviewItems().forEach(function (it) { if (!bulkWhyNot(it)) { it.bulkSel = on; } });
    bulk.confirm = false;
    renderReview();
  }
  function buildBulkBar(box) {
    var ui = bulkUi = {};
    ui.notice = el('p', { class: 'notice hidden', role: 'status' });
    ui.all = el('button', { type: 'button', class: 'btn btn-ghost', text: 'Select all', onclick: function () { bulkSelectAll(true); } });
    ui.none = el('button', { type: 'button', class: 'btn btn-ghost', text: 'Clear selection', onclick: function () { bulkSelectAll(false); } });
    ui.stop = el('button', { type: 'button', class: 'btn btn-ghost hidden', text: 'Stop after this shift', onclick: function () { bulk.stop = true; renderBulkBar(); } });
    ui.go = el('button', { type: 'button', class: 'btn btn-primary', text: 'Complete all tasks + clock-in/out (0)', onclick: function () {
      bulk.confirm = true;
      renderBulkBar();
      if (bulkUi && bulkUi.yes) { bulkUi.yes.focus(); }
    } });
    ui.confirm = el('div', { class: 'confirm-bar hidden', role: 'alertdialog', 'aria-label': 'Confirm the checklist' });
    ui.status = el('p', { class: 'hint status-line', 'aria-live': 'polite' });
    box.appendChild(el('p', { class: 'hint' }, [
      'Checklist: tick the shifts below, then ', el('strong', { text: 'Complete all tasks + clock-in/out' }),
      '. For each shift PayPrep marks every unmarked task Completed, adds a missing clock-in at the scheduled start and a missing clock-out at the scheduled length after the clock-in, and makes sure pay is at least 1 hour (Caregiver Hourly if the pay rate is missing). Tasks already marked Not completed are left as they are. Nothing is saved until you confirm.'
    ]));
    box.appendChild(ui.notice);
    box.appendChild(el('div', { class: 'apply-bar' }, [ui.all, ui.none, el('span', { class: 'spacer' }), ui.stop, ui.go]));
    box.appendChild(ui.confirm);
    box.appendChild(ui.status);
    renderBulkBar();
  }
  function renderBulkBar() {
    var ui = bulkUi;
    if (!ui || !state.data) { return; }
    var sel = bulkSelected(), n = sel.length;
    var eligible = reviewItems().filter(function (it) { return !bulkWhyNot(it); }).length;
    var busy = bulk.running || state.applying;
    ui.go.textContent = 'Complete all tasks + clock-in/out (' + n + ')';
    ui.go.disabled = busy || !n || bulk.confirm || !bulkReady();
    ui.all.disabled = busy || !eligible || !bulkReady();
    ui.none.disabled = busy || !n;
    ui.stop.classList.toggle('hidden', !bulk.running);
    ui.stop.disabled = bulk.stop;
    ui.stop.textContent = bulk.stop ? 'Stopping after this shift\u2026' : 'Stop after this shift';
    var notice = bulkReady() ? '' : (!EMBEDDED ? 'The checklist only works when PayPrep is opened with the bookmarklet inside WellSky.'
      : (state.connected ? 'To use the checklist, re-install the PayPrep bookmark (version 2) from the PayPrep page.' : 'Not connected to WellSky.'));
    ui.notice.textContent = notice;
    ui.notice.classList.toggle('hidden', !notice);
    ui.status.textContent = bulk.status;
    clearNode(ui.confirm);
    ui.yes = null;
    var show = bulk.confirm && n > 0 && !busy;
    ui.confirm.classList.toggle('hidden', !show);
    if (!show) { return; }
    ui.confirm.appendChild(el('p', null, [el('strong', { text: 'Complete ' + plural(n, 'shift') + ' in WellSky?' }),
      ' Each shift is read again first. Its tasks are saved, then the visit is checked by WellSky, saved and reloaded to verify. One shift at a time; PayPrep stops at the first problem.']));
    ui.confirm.appendChild(el('ul', null, sel.map(function (it) { return el('li', { text: [it.cgName, it.clientName, dayLabel(it.dateIso), it.timeText].filter(Boolean).join(' \u00b7 ') }); })));
    ui.yes = el('button', { type: 'button', class: 'btn btn-danger', text: 'Complete ' + plural(n, 'shift'), onclick: runBulk });
    ui.confirm.appendChild(el('div', { class: 'confirm-actions' }, [
      el('button', { type: 'button', class: 'btn btn-ghost', text: 'Cancel', onclick: function () { bulk.confirm = false; renderBulkBar(); ui.go.focus(); } }),
      ui.yes
    ]));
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
      case 'fixed': return pill('ok', f.popupFixed || 'Finished in PayPrep');
      case 'messaged': return pill('ok', 'Texted ' + f.sentAt.toLocaleTimeString());
      case 'skipped': return pill('muted', 'Messaging skipped: follow up by hand');
      case 'no-profile': return pill('warn', 'No WellSky profile to text: follow up by hand');
      default: return pill('warn', 'Not texted yet (Messages tab)');
    }
  }
  function fixedPill(it) { return it.popupFixed ? [el('br'), pill(/^Finished/.test(it.popupFixed) ? 'ok' : 'warn', it.popupFixed)] : []; }
  function renderReview() {
    var d = state.data, box = $('reviewBody');
    clearNode(box);
    buildBulkBar(box);
    var failed = d.clock.concat(d.pay).filter(function (it) { return it.state === 'failed'; });
    var manual = d.manual.filter(function (m) { return !m.moved; });
    var open = 0;
    var mrows = failed.map(function (it) {
      if (!/^Finished/.test(it.popupFixed || '')) { open++; }
      return el('tr', null, [td(bulkBox(it), 'col-check'), td(KINDS[it.kind]), td(cgLink(it)), td(clientLink(it)), td(dayLabel(it.dateIso), 'nowrap'), td(it.timeText, 'nowrap'), td(it.carelogId),
        td([pill('bad', (it.saved ? 'Saved, but check by hand: ' : 'Fix failed, not saved: ') + it.message)].concat(fixedPill(it)).concat(bulkPill(it))), td(viewButton(it))]);
    }).concat(manual.map(function (m) {
      if (!/^Finished/.test(m.popupFixed || '')) { open++; }
      var acts = [viewButton(m)];
      if (m.canMessage && !d.skipMsg && d.cgByCg[m.cg] && /^\d+$/.test(d.cgByCg[m.cg].pid)) {
        acts.push(el('button', { type: 'button', class: 'btn btn-ghost btn-sm', text: 'Text caregiver instead', disabled: bulk.running, onclick: function () { messageInstead(m.key); } }));
      }
      return el('tr', null, [td(bulkBox(m), 'col-check'), td(m.area), td(cgLink(m)), td(clientLink(m)), td(dayLabel(m.dateIso), 'nowrap'), td(m.timeText, 'nowrap'), td(m.carelogId || (m.shiftId ? 'shift ' + m.shiftId : '')),
        td([m.reason].concat(fixedPill(m)).concat(bulkPill(m))), td(acts, 'nowrap')]);
    }));
    var selHead = function () { return el('span', { class: 'sr-only', text: 'Select' }); };
    box.appendChild(el('h3', { text: 'Needs manual review (' + mrows.length + ')' }));
    box.appendChild(el('p', { class: 'hint', text: 'View shift shows the visit\u2019s tasks and caregiver notes, and lets you mark tasks and add a missing clock-in or clock-out. Nothing is saved until you confirm in the popup.' }));
    box.appendChild(mrows.length
      ? el('div', { class: 'table-wrap' }, [table([selHead(), 'Area', 'Caregiver', 'Client', 'Date', 'Time', 'Carelog', 'Why', ''], mrows)])
      : el('div', { class: 'empty', text: 'Nothing needs manual review. \uD83C\uDF89' }));
    var frows = d.follow.map(function (f) {
      return el('tr', null, [td(bulkBox(f), 'col-check'), td(cgLink(f)), td(clientLink(f)), td(dayLabel(f.dateIso), 'nowrap'), td(f.timeText, 'nowrap'),
        td(f.type === 'missedOut' ? 'Missed clock-out, no tasks marked' : 'Never clocked in'), td([followStatus(f)].concat(f.status === 'fixed' ? [] : fixedPill(f)).concat(bulkPill(f))), td(viewButton(f))]);
    });
    box.appendChild(el('h3', { text: 'Waiting on caregivers (' + frows.length + ')' }));
    box.appendChild(el('p', { class: 'hint', text: 'These visits are on hold. Nothing was changed in WellSky. Once the caregiver answers, use View shift (or the checklist above) to mark the tasks and finish the visit.' }));
    box.appendChild(frows.length
      ? el('div', { class: 'table-wrap' }, [table([selHead(), 'Caregiver', 'Client', 'Date', 'Time', 'What happened', 'Status', ''], frows)])
      : el('div', { class: 'empty', text: 'No visits are waiting on caregivers.' }));
    if (d.info.length) {
      box.appendChild(el('h3', { text: 'Complete but not on payroll (' + d.info.length + ')' }));
      box.appendChild(el('p', { class: 'hint', text: 'For information only. These visits look complete but did not appear on the payroll report for this week.' }));
      box.appendChild(el('div', { class: 'table-wrap' }, [table(['Caregiver', 'Client', 'Date', 'Carelog', 'Note'], d.info.map(function (x) {
        return el('tr', null, [td(cgLink(x)), td(clientLink(x)), td(dayLabel(x.dateIso), 'nowrap'), td(x.carelogId), td(x.reason)]);
      }))]));
    }
    $('count-review').textContent = open + d.follow.filter(function (f) { return f.status !== 'messaged' && f.status !== 'fixed'; }).length;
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
    bulk.status = '';
    bulk.confirm = false;
    $('reportView').classList.remove('hidden');
    $('reportTitle').textContent = 'Week of ' + isoToMDY(d.range.fromIso) + ' \u2013 ' + isoToMDY(d.range.toIso);
    var extra = [];
    if (d.stats.trainingSkipped) { extra.push(plural(d.stats.trainingSkipped, 'Office Training shift') + ' paid Training Hourly (RN) under 1 hour ' + (d.stats.trainingSkipped === 1 ? 'was' : 'were') + ' left as is.'); }
    if (d.stats.trainingLeft) { extra.push(plural(d.stats.trainingLeft, 'Office Training visit') + ' paid Training Hourly (RN) with a missing clock-in or clock-out ' + (d.stats.trainingLeft === 1 ? 'was' : 'were') + ' left as is (they are entered by hand).'); }
    $('reportSummary').textContent = plural(d.stats.payVisits, 'visit') + ' on payroll and ' + plural(d.stats.notOnPayroll, 'visit') +
      ' not on payroll were checked. ' + extra.join(' ') + (extra.length ? ' ' : '') + 'Nothing has been saved.';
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
    clock: 'Visits with a clock-in but no clock-out, where the task marks follow the rules: all tasks marked with at least 3 completed get clocked out at the scheduled length; all tasks marked Not Completed get clocked out 1 hour after clock-in and set to Not Billable. Office Training paid Training Hourly (Aide) gets clocked out 1 hour after clock-in; Training Hourly (RN) is left alone; any other Office Training rate goes to Review. No tasks marked and no caregiver note: the caregiver gets a text (Messages tab). Everything else is on the Review tab. ',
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
    t(isoTimeToSec('2026-12-21', '19:05') === toSec('12/21/2026', '07:05 PM') && secToHM24(toSec('12/21/2026', '07:05 AM')) === '07:05' && secToIso(s) === '2026-12-24', 'time boxes');
    t(looseSec('2026-12-21', '19:05') === toSec('12/21/2026', '07:05 PM') && looseSec('12/21/2026', '7:05 PM') === toSec('12/21/2026', '07:05 PM') && looseSec('', '') === null, 'scheduled time formats');
    var sc = schedTimes({ val: function () { return ''; } }, { schedStart: 450, schedEnd: 570, dateIso: '2026-12-20' });
    var sc2 = schedTimes({ val: function (n) { return { sched_date_start: '12/20/2026', sched_time_start: '08:00 AM', sched_date_end: '12/20/2026', sched_time_end: '10:00 AM' }[n] || ''; } }, { schedStart: 450, schedEnd: 570, dateIso: '2026-12-20' });
    t(sc.from === 'Live View' && fmtHM(sc.s0) === '07:30 AM' && fmtHM(sc.s1) === '09:30 AM' && fmtDate(sc.s0) === '12/20/2026' &&
      sc2.from === 'form' && fmtHM(sc2.s0) === '08:00 AM' && sc2.s1 - sc2.s0 === 7200, 'scheduled time');
    t(decideClockout({ done: 5, notDone: 1, unmarked: 0, total: 6, notes: [] }).mode === 'complete', 'rule: 3+ completed');
    t(decideClockout({ done: 0, notDone: 4, unmarked: 0, total: 4, notes: ['x'] }).mode === 'notBillable', 'rule: none completed');
    t(!!decideClockout({ done: 2, notDone: 3, unmarked: 0, total: 5, notes: [] }).manual, 'rule: 1-2 completed');
    t(!!decideClockout({ done: 3, notDone: 0, unmarked: 1, total: 4, notes: [] }).manual, 'rule: some unmarked');
    t(decideClockout({ done: 0, notDone: 0, unmarked: 4, total: 4, notes: [] }).follow === true, 'rule: none marked, no note');
    t(decideClockout({ done: 0, notDone: 0, unmarked: 4, total: 4, notes: ['x'] }).canMessage === true, 'rule: none marked, with note');
    var blk = htmlRoot('<div class="tasks"><table>' +
      '<tr class="task_record" id="task_11"><td>6:47 p.m.</td><td><a href="#">Dress the client</a><div><b>Ann</b>: Not home</div></td><td><img src="/x/no_check.png"></td></tr>' +
      '<tr class="task_record"><td>6:48 p.m.</td><td><a href="#">General comment or change of condition</a><div><b>Ann</b>: Not home</div></td><td><img src="/x/check.png"></td></tr>' +
      '<tr class="task_record"><td></td><td><a href="#">Empty trash</a></td><td><img src="/x/check.png"></td></tr>' +
      '<tr class="task_record"><td></td><td><a href="#">Nail care</a></td><td><img src="no_change.png"></td></tr>' +
      '<tr class="task_record" id="task_4794424752"><td id="d-0-time">6:30 a.m.</td><td id="d-0-comment"><div class="task_title"><a id="d-0-delete" href="" class="show_on_hover">x</a> <a id="d-0-description" class="link_no_color" href="">Skin Care</a></div> <strong id="d-0-name">Aaron</strong>: <span id="d-0-comment">client refused</span></td><td class="icon"><img src="no_check.png"></td></tr>' +
      '<tr class="task_record" id="task_4794424753"><td id="d-1-time">6:31 a.m.</td><td id="d-1-comment"><div class="task_title"><a id="d-1-delete" href="" class="show_on_hover">x</a> <a id="d-1-description" class="link_no_color" href="">General comment or change of condition</a></div> <strong id="d-1-name">Jo</strong>: <span id="d-1-comment">Client was asleep</span></td><td class="icon"><img src="check.png"></td></tr>' +
      '</table></div>');
    var c = readTasks(blk);
    t(c.done === 1 && c.notDone === 2 && c.unmarked === 1 && c.total === 4 && c.rows[0].time === '6:47 p.m.' && c.rows[0].id === '11' && c.rows[0].comment === 'Ann: Not home', 'task marks (old layout)');
    t(c.rows[4].name === 'Skin Care' && c.rows[4].id === '4794424752' && c.rows[4].mark === 'notDone' && c.rows[4].comment === 'Aaron: client refused' && c.rows[5].isNote, 'task marks (WellSky layout)');
    t(c.notes.length === 3 && c.notes.indexOf('Jo: Client was asleep') > -1, 'caregiver notes');
    t(isTrainingClient(personNames('Office Training').name) && isTrainingClient(personNames('Training, Office').name) && !isTrainingClient('Mary Smith') &&
      trainingKind('Training Hourly (RN) - $25.00') === 'rn' && trainingKind('Training Hourly (Aide) - $15.00') === 'aide' && trainingKind('Caregiver Hourly - $0.00') === 'other' && trainingKind('') === 'other', 'Office Training rule');
    var ff = { val: function (n) { return { pay_official_start_date: '12/21/2026', pay_official_start_time: '07:00:20 PM' }[n] || ''; } };
    var co = clockOverrides(ff, toSec('12/21/2026', '07:00 PM'), 1800, { setStart: true, notBillable: true }).o;
    t(co.time_start === '07:00 PM' && co.time_end === '07:30 PM' && co.bill_total_hours === '0.5' && co.pay_total_hours === '1' &&
      co.pay_official_start_time === '07:00:20 PM' && co.pay_official_end_time === '08:00:20 PM' && co.bill_rate_method === '4', 'clock fields');
    var f = { enabled: [['a', '1'], ['pay_total_hours', '0.417']], disabled: [['b', '2']] };
    t(buildBody(f, { pay_total_hours: '1' }) === 'a=1&pay_total_hours=1&notes=&b=2', 'form body');
    var pn = personNames('Smith, Mary Ann');
    t(pn.name === 'Mary Ann Smith' && pn.short === 'Mary Ann S.' && pn.first === 'Mary', 'names');
    t(/^\d{4}-\d{2}-\d{2}$/.test(previousWeek().from) && fromISO(previousWeek().from).getDay() === 0, 'default week');
    var tail = ' Please let us know asap so we can process payroll in time! :)';
    t(missingText('Ann', [{ clientShort: 'Bob S.', dateIso: '2026-12-20', schedStart: 600 }]) ===
      'Hey Ann! It looks like we\'re missing a clock-in/out or tasks for your shift with Bob S. on Sunday 12/20. Were you able to help them or should it be cancelled?' + tail, 'message text (one shift)');
    t(missingText('Ann', [{ clientShort: 'Cy D.', dateIso: '2026-12-20', schedStart: 900 }, { clientShort: 'Bob S.', dateIso: '2026-12-20', schedStart: 480 }, { clientShort: 'Eve F.', dateIso: '2026-12-20', schedStart: 1200 }]) ===
      'Hey Ann! It looks like we\'re missing a clock-in/out or tasks for your shifts with Bob S., Cy D. and Eve F. on Sunday 12/20. Were you able to help all of them or are there any that should be cancelled?' + tail, 'message text (one day)');
    t(missingText('Ann', [{ clientShort: 'D4', dateIso: '2026-12-23', schedStart: 60 }, { clientShort: 'C3', dateIso: '2026-12-21', schedStart: 900 }, { clientShort: 'B2', dateIso: '2026-12-21', schedStart: 480 }, { clientShort: 'A1', dateIso: '2026-12-20', schedStart: 600 }]) ===
      'Hey Ann! It looks like we\'re missing a clock-in/out or tasks for your shifts with A1 on Sunday 12/20, B2 and C3 on Monday 12/21, and D4 on Wednesday 12/23. Were you able to help them or should it be cancelled?' + tail, 'message text (several days)');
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
