/* WS Messenger - browser-only. Caregiver data and messages stay in the browser and WellSky; nothing is stored or sent anywhere else. */
(function () {
  'use strict';

  var DEFAULT_WELLSKY = 'https://stonebridgesouth.clearcareonline.com';
  var APP_URL = location.origin + location.pathname;
  var EMBEDDED = new URLSearchParams(location.search).get('embed') === '1';
  var LATEST_BOOKMARK = 3;        /* oldest bookmarklet version that has every feature this app uses (version 4 only removed the keep-alive ping) */
  var POOL_SIZE = 6;
  var PAGE_SIZE = 100;
  var DEFAULT_DAYS_BACK = 6;      /* default range: 6 days ago through today */
  var AUTO_MS = 60000;            /* auto-refresh waits this long after the previous check finishes while this tab is in front */
  var AUTO_HIDDEN_MS = 600000;    /* ...and this long (10 minutes) while this tab is in the background */

  /* Text length. WellSky sends "Subject: message" and cuts long texts off, sometimes a few
     characters early, so messages are split SPLIT_MARGIN characters before the limit (415 - 15 = 400). */
  var SMS_LIMIT = 415;
  var SPLIT_MARGIN = 15;
  var SPLIT_AT = SMS_LIMIT - SPLIT_MARGIN;
  var MIN_ROOM = 30;              /* smallest message room per text (a long subject can leave too little) */
  var PART_GAP_MS = 1500;         /* pause between the parts of a split message */

  /* WellSky tag IDs (Caregivers > Tags). */
  var AREAS = [
    { key: '386825', label: 'Utah County' },
    { key: '386826', label: 'Salt Lake County' },
    { key: '386827', label: 'Weber/Davis' },
    { key: '386828', label: 'Cache/Box Elder' }
  ];
  var NO_AREA = 'none';
  var RN_TAG = '386803';
  var BL_TAG = '424475';          /* "BL Aide": caregivers hired for one specific client; left out of mass messages unless "Include BL Aides" is on */

  /* Scheduling team - always added to Reply To so replies are emailed to everyone. */
  var REPLY_TO = [
    { id: '35421257', name: 'Aaron Oleson' },
    { id: '35235568', name: 'Rebecca Oleson' },
    { id: '35776502', name: 'Cynthia Broadhead' },
    { id: '36441945', name: 'Paul Rodriguez' },
    { id: '39070594', name: 'Archie Manzo' },
    { id: '38313786', name: 'Lee Alo' },
    { id: '38152006', name: 'Alexzandra Cruz' }
  ];

  /* Profiles that are not real people (compliance bot). Left out of the New Message list. */
  var HIDDEN_FROM_COMPOSE = ['Arya Caregiver'];

  /* Automatic WellSky alerts that are hidden from conversations (matched on the message subject). */
  var ALERT_SUBJECTS = [
    /^cancel+ed shift\b/i,
    /^shift cancel+ed\b/i,
    /^clock(ed)?[\s-]*(in|out)\b/i,
    /^missed\b.*\bclock/i,
    /^(late|early)\b.*\bclock/i,
    /\bfor shift scheduled at\b/i
  ];

  var LIST_COLS = ['caregiver', 'rating', 'email', 'mobile', 'location', 'home', 'city', 'work', 'job', 'clients',
    'eligible-to-rehire', 'deactivation-reason', 'care-manager', 'profile-id', 'careacademy-status'];

  var $ = function (id) { return document.getElementById(id); };

  var state = {
    parentOrigin: null,
    wellskyOrigin: DEFAULT_WELLSKY,
    bmVersion: 1,
    connected: false,
    started: false,
    caregivers: [],
    byPid: {},
    byCg: {},
    cache: null,          /* { key, follow, fromIso, toIso, threads, loadedFull, checkedFrom } */
    threads: {},          /* same object as cache.threads */
    dismissed: {},        /* pid -> id of the caregiver message marked "response not needed" */
    inboxLoaded: false,
    loadingInbox: false,
    autoTimer: null,
    lastCheckAt: 0,       /* when the last inbox check finished (the auto-refresh timing counts from here) */
    activePid: null,
    threadSig: '',
    threadPid: null,
    inboxFilter: 'all',
    inboxSearch: '',
    areaSel: new Set(),
    includeRN: false,
    includeBL: false,
    clientSel: [],
    nameSearch: '',
    manualOn: new Set(),
    manualOff: new Set(),
    sending: false
  };

  /* =====================================================================
     Bookmarklet - this function runs on the WellSky page, NOT in this app.
     It is converted to text with toString(), so it must be self-contained.
     ===================================================================== */
  function wsmBookmarklet(APP) {
    if (!/clearcareonline\.com$/i.test(location.hostname)) {
      alert('Open WellSky first, then click WS Messenger.');
      return;
    }
    if (window.__wsmCleanup) { window.__wsmCleanup(); }
    var TITLE = 'WS Messenger';
    var appOrigin = new URL(APP).origin;
    var wrap = document.createElement('div');
    wrap.style.cssText = 'position:fixed;inset:0;z-index:2147483647;background:rgba(11,33,42,.6);display:flex;align-items:center;justify-content:center;padding:2vh 2vw;box-sizing:border-box;';
    var frame = document.createElement('iframe');
    frame.src = APP + (APP.indexOf('?') > -1 ? '&' : '?') + 'embed=1';
    frame.title = TITLE;
    frame.style.cssText = 'width:100%;height:100%;max-width:1400px;border:0;border-radius:16px;background:#F0F6F8;box-shadow:0 24px 70px rgba(0,0,0,.4);';
    wrap.appendChild(frame);
    document.body.appendChild(wrap);
    var prevOverflow = document.documentElement.style.overflow;
    document.documentElement.style.overflow = 'hidden';

    /* Tab title and icon: changed while the tool is open, put back when it closes. */
    var prevTitle = document.title;
    var head = document.head || document.documentElement;
    var oldIcons = Array.prototype.map.call(
      document.querySelectorAll('link[rel~="icon"], link[rel="shortcut icon"], link[rel="apple-touch-icon"], link[rel="apple-touch-icon-precomposed"]'),
      function (l) { return { el: l, parent: l.parentNode, next: l.nextSibling }; }
    );
    oldIcons.forEach(function (o) { o.el.remove(); });
    var toolIcon = document.createElement('link');
    toolIcon.rel = 'icon';
    toolIcon.type = 'image/png';
    toolIcon.href = new URL('../favicon.png', APP).href;
    head.appendChild(toolIcon);
    document.title = TITLE;
    var titleWatch = null;
    try {
      var titleEl = document.querySelector('title');
      if (titleEl) {
        titleWatch = new MutationObserver(function () { if (document.title !== TITLE) { document.title = TITLE; } });
        titleWatch.observe(titleEl, { childList: true, characterData: true, subtree: true });
      }
    } catch (e) { }

    function post(msg) {
      if (frame.contentWindow) { frame.contentWindow.postMessage(msg, appOrigin); }
    }
    function hello() {
      post({ type: 'wsm-hello', origin: location.origin, version: 4 });
    }

    function cleanup() {
      window.removeEventListener('message', onMsg);
      if (titleWatch) { titleWatch.disconnect(); }
      toolIcon.remove();
      oldIcons.forEach(function (o) {
        if (o.parent) { o.parent.insertBefore(o.el, o.next && o.next.parentNode === o.parent ? o.next : null); }
      });
      document.title = prevTitle;
      wrap.remove();
      document.documentElement.style.overflow = prevOverflow;
      window.__wsmCleanup = null;
    }
    function csrf() {
      var m = document.cookie.match(/(?:^|;\s*)csrftoken=([^;]+)/);
      if (m) { return decodeURIComponent(m[1]); }
      var i = document.querySelector('input[name=csrfmiddlewaretoken]');
      return i ? i.value : '';
    }
    window.__wsmCleanup = cleanup;
    frame.addEventListener('load', hello);

    /* Small saved data kept on the WellSky page: the message cache stays in memory only,
       and "response not needed" marks (caregiver ID + message ID only) use localStorage. */
    function storeRequest(msg) {
      var out = { type: 'wsm-store-response', id: msg.id };
      try {
        var key = String(msg.key || '');
        if (key !== 'cache' && key !== 'dismissed') { throw new Error('Unknown store key.'); }
        if (msg.type === 'wsm-store-get') {
          if (key === 'cache') { out.data = window.__wsmMem || null; }
          else {
            var raw = localStorage.getItem('wsm-dismissed-v1');
            out.data = raw ? JSON.parse(raw) : null;
          }
        } else if (key === 'cache') {
          window.__wsmMem = msg.data || null;
        } else {
          var clean = {};
          var n = 0;
          var src = msg.data || {};
          Object.keys(src).forEach(function (pid) {
            if (n < 3000 && /^\d+$/.test(pid) && /^\d+$/.test(String(src[pid]))) { clean[pid] = String(src[pid]); n++; }
          });
          localStorage.setItem('wsm-dismissed-v1', JSON.stringify(clean));
        }
      } catch (err) {
        out.error = String((err && err.message) || err);
      }
      post(out);
    }

    async function onMsg(e) {
      if (e.origin !== appOrigin || e.source !== frame.contentWindow) { return; }
      var msg = e.data || {};
      if (msg.type === 'wsm-ready') { hello(); return; }
      if (msg.type === 'wsm-close') { cleanup(); return; }
      if (msg.type === 'wsm-store-get' || msg.type === 'wsm-store-set') { storeRequest(msg); return; }
      if (msg.type !== 'wsm-request') { return; }
      var out = { type: 'wsm-response', id: msg.id };
      try {
        var method = msg.method === 'POST' ? 'POST' : 'GET';
        var path = String(msg.path || '');
        var mode = '';
        if (method === 'GET' && /^\/caregivers\/json\?[A-Za-z0-9_%.\-=&,+*]*$/.test(path)) { mode = 'get'; }
        else if (method === 'POST' && /^\/activity\/activity-data\/\d+\/$/.test(path)) { mode = 'form'; }
        else if (method === 'POST' && path === '/activity/send-email/') { mode = 'multipart'; }
        if (!mode) { throw new Error('Blocked request: ' + method + ' ' + path); }
        var headers = { 'Accept': 'application/json, text/javascript, */*; q=0.01', 'X-Requested-With': 'XMLHttpRequest' };
        var init = { method: method, credentials: 'include', headers: headers };
        if (method === 'POST') {
          var token = csrf();
          if (!token) { throw new Error('Could not find the WellSky security token. Reload WellSky and try again.'); }
          headers['X-CSRFToken'] = token;
          if (mode === 'multipart') {
            var fd = new FormData();
            fd.append('csrfmiddlewaretoken', token);
            (msg.pairs || []).forEach(function (p) { fd.append(String(p[0]), String(p[1])); });
            init.body = fd;
          } else {
            headers['Content-Type'] = 'application/x-www-form-urlencoded; charset=UTF-8';
            init.body = String(msg.body || '') + '&csrfmiddlewaretoken=' + encodeURIComponent(token);
          }
        }
        var resp = await fetch(location.origin + path, init);
        out.status = resp.status;
        out.text = await resp.text();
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
  function parseJSON(t) { try { return JSON.parse(t); } catch (e) { return null; } }
  function htmlRoot(s) {
    var doc = new DOMParser().parseFromString('<div id="r">' + (s == null ? '' : String(s)) + '</div>', 'text/html');
    return doc.getElementById('r');
  }
  function pad(n) { return (n < 10 ? '0' : '') + n; }
  function isoOf(d) { return d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate()); }
  function isoToMDY(iso) { var p = iso.split('-'); return p[1] + '/' + p[2] + '/' + p[0]; }
  function areaLabel(key) {
    for (var i = 0; i < AREAS.length; i++) { if (AREAS[i].key === key) { return AREAS[i].label; } }
    return 'No area tag';
  }
  function plural(n, one, many) { return n + ' ' + (n === 1 ? one : (many || one + 's')); }
  function sleep(ms) { return new Promise(function (r) { setTimeout(r, ms); }); }

  /* "Caregiver, Arya" and "Arya Caregiver" give the same key. */
  function nameKey(s) {
    return String(s || '').toLowerCase().replace(/[^a-z0-9 ]/g, ' ').split(/\s+/).filter(Boolean).sort().join(' ');
  }
  var HIDDEN_KEYS = HIDDEN_FROM_COMPOSE.map(nameKey);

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
  function clear(node) { while (node.firstChild) { node.removeChild(node.firstChild); } }

  var MONTHS = { jan: 0, feb: 1, mar: 2, apr: 3, may: 4, jun: 5, jul: 6, aug: 7, sep: 8, oct: 9, nov: 10, dec: 11 };
  function fmtTime(d) {
    if (!d) { return ''; }
    var now = new Date();
    var h = d.getHours();
    var t = (h % 12 || 12) + ':' + pad(d.getMinutes()) + (h < 12 ? 'a' : 'p');
    if (isoOf(d) === isoOf(now)) { return t; }
    return (d.getMonth() + 1) + '/' + d.getDate() + ' ' + t;
  }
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
  async function copyText(text) {
    try { await navigator.clipboard.writeText(text); return true; } catch (e) {
      var ta = document.createElement('textarea');
      ta.value = text;
      document.body.appendChild(ta);
      ta.select();
      var ok = false;
      try { ok = document.execCommand('copy'); } catch (e2) { ok = false; }
      ta.remove();
      return ok;
    }
  }

  /* =====================================================================
     Splitting long messages
     ===================================================================== */
  /* Returns { parts: [text, ...], prefix, room } or { error, parts }.
     prefix = characters WellSky adds in front ("Subject: "); room = message characters allowed per text. */
  function splitMessage(subject, text) {
    var prefix = subject ? subject.length + 2 : 0;
    var room = SPLIT_AT - prefix;
    if (prefix + text.length <= SPLIT_AT) { return { parts: [text], prefix: prefix, room: room }; }
    if (room < MIN_ROOM) {
      return { error: 'The subject is too long to split this message. Shorten the subject (it is repeated on every text).', parts: [text], prefix: prefix, room: room };
    }
    var parts = [];
    var rest = text;
    while (rest.length > room) {
      var cut = -1;
      for (var i = room; i > Math.floor(room / 2); i--) {
        if (/\s/.test(rest.charAt(i))) { cut = i; break; }
      }
      if (cut < 0) {
        cut = room;
        var code = rest.charCodeAt(cut - 1);
        if (code >= 0xD800 && code <= 0xDBFF) { cut--; }
      }
      parts.push(rest.slice(0, cut).trim());
      rest = rest.slice(cut).trim();
    }
    if (rest) { parts.push(rest); }
    return { parts: parts, prefix: prefix, room: room };
  }
  function renderSplit(box, subject, text) {
    clear(box);
    var plan = splitMessage(subject, text);
    if (plan.error) {
      box.classList.remove('hidden');
      box.appendChild(el('p', { class: 'split-title', text: plan.error }));
      return plan;
    }
    if (plan.parts.length < 2) { box.classList.add('hidden'); return plan; }
    box.classList.remove('hidden');
    var n = plan.parts.length;
    box.appendChild(el('p', { class: 'split-title', text: 'Too long for one text, so it will be sent as ' + n + ' texts, one after another:' }));
    plan.parts.forEach(function (p, i) {
      box.appendChild(el('div', { class: 'split-part' }, [
        el('span', { class: 'split-label', text: 'Text ' + (i + 1) + ' of ' + n + ' \u00B7 ' + (plan.prefix + p.length) + ' characters' }),
        el('span', { class: 'split-body' }, [
          subject ? el('span', { class: 'split-subject', text: subject + ': ' }) : null,
          p
        ])
      ]));
    });
    return plan;
  }
  function charLine(subject, text, plan) {
    var n = (subject ? subject.length + 2 : 0) + text.length;
    var s = n + ' characters (texts show as \u201CSubject: message\u201D)';
    if (plan && plan.parts.length > 1) { s += ' \u00B7 sends as ' + plan.parts.length + ' texts'; }
    return s;
  }

  /* =====================================================================
     Messages to and from the bookmarklet in the WellSky tab
     ===================================================================== */
  var pendingReqs = {};
  var reqSeq = 0;

  function bridge(payload, timeoutMs) {
    return new Promise(function (resolve, reject) {
      if (!state.parentOrigin) { reject(new Error('Not connected to WellSky.')); return; }
      var id = 'm' + (++reqSeq) + '_' + Date.now();
      var timer = setTimeout(function () {
        delete pendingReqs[id];
        reject(new Error('WellSky did not respond in time.'));
      }, timeoutMs || 60000);
      pendingReqs[id] = function (msg) {
        clearTimeout(timer);
        delete pendingReqs[id];
        if (msg.error) { reject(new Error(msg.error)); } else { resolve(msg); }
      };
      var out = { id: id };
      Object.keys(payload).forEach(function (k) { out[k] = payload[k]; });
      window.parent.postMessage(out, state.parentOrigin);
    });
  }
  function wsRequest(opts) {
    return bridge({ type: 'wsm-request', method: opts.method, path: opts.path, body: opts.body || '', pairs: opts.pairs || null });
  }

  /* Saved data lives on the WellSky page (needs bookmarklet version 2 or newer). */
  async function storeGet(key) {
    if (state.bmVersion < 2) { return null; }
    try { var r = await bridge({ type: 'wsm-store-get', key: key }, 5000); return r.data || null; } catch (e) { return null; }
  }
  function storeSet(key, data) {
    if (state.bmVersion < 2) { return; }
    bridge({ type: 'wsm-store-set', key: key, data: data }, 8000).catch(function () { });
  }

  /* ---------- Caregiver list ---------- */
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
    var r = await wsRequest({ method: 'GET', path: listPath(tag) });
    var j = parseJSON(r.text);
    if (r.status !== 200 || !j || !Array.isArray(j.aaData)) {
      throw new Error('WellSky did not return the caregiver list (HTTP ' + r.status + '). Are you still logged in?');
    }
    return j.aaData;
  }
  function parseCaregiver(row) {
    var cell = htmlRoot(row.caregiver);
    var a = cell.querySelector('a');
    var href = a ? (a.getAttribute('href') || '') : '';
    var cg = (href.match(/\/caregivers\/(\d+)/) || [])[1] || '';
    var pid = String(row['profile-id'] || (a && a.getAttribute('data-profile_id')) || '');
    var name = clean(a ? a.textContent : cell.textContent);
    var parts = name.split(',');
    var display = parts.length > 1 ? clean(parts.slice(1).join(',')) + ' ' + clean(parts[0]) : name;
    var mobileHtml = String(row.mobile || '');
    var clients = Array.prototype.map.call(htmlRoot(row.clients).querySelectorAll('a'), function (x) { return clean(x.textContent); })
      .filter(function (x) { return x; });
    return {
      pid: pid, cg: cg, name: name, display: display,
      location: clean(row.location), city: clean(row.city),
      mobile: clean(htmlRoot(mobileHtml).textContent),
      textable: /send-email/.test(mobileHtml),
      hideCompose: HIDDEN_KEYS.indexOf(nameKey(name)) > -1,
      clients: clients, area: NO_AREA, rn: false, bl: false
    };
  }
  async function loadCaregivers(progress) {
    progress('Loading caregivers...', 10);
    var rows = await fetchList('');
    var list = rows.map(parseCaregiver).filter(function (c) { return /^\d+$/.test(c.pid); });
    var byPid = {};
    var byCg = {};
    list.forEach(function (c) { byPid[c.pid] = c; if (c.cg) { byCg[c.cg] = c.pid; } });
    var tags = AREAS.map(function (a) { return a.key; }).concat([RN_TAG, BL_TAG]);
    for (var i = 0; i < tags.length; i++) {
      progress('Loading tags (' + (i + 1) + ' of ' + tags.length + ')...', 25 + Math.round(70 * (i + 1) / tags.length));
      var tagRows = await fetchList(tags[i]);
      tagRows.forEach(function (row) {
        var c = byPid[String(row['profile-id'])];
        if (!c) { return; }
        if (tags[i] === RN_TAG) { c.rn = true; }
        else if (tags[i] === BL_TAG) { c.bl = true; }
        else { c.area = tags[i]; }
      });
    }
    list.sort(function (x, y) { return x.name.localeCompare(y.name); });
    state.caregivers = list;
    state.byPid = byPid;
    state.byCg = byCg;
  }

  /* ---------- Activity (messages) ---------- */
  function activityBody(start, end, offset) {
    var p = new URLSearchParams();
    p.append('sEcho', '1');
    p.append('iColumns', '2');
    p.append('sColumns', '');
    p.append('iDisplayStart', String(offset));
    p.append('iDisplayLength', String(PAGE_SIZE));
    p.append('mDataProp_0', 'date');
    p.append('mDataProp_1', 'description');
    p.append('sSearch', '');
    p.append('bRegex', 'false');
    p.append('sSearch_0', '');
    p.append('bRegex_0', 'false');
    p.append('bSearchable_0', 'true');
    p.append('sSearch_1', '');
    p.append('bRegex_1', 'false');
    p.append('bSearchable_1', 'true');
    p.append('iSortCol_0', '0');
    p.append('sSortDir_0', 'desc');
    p.append('iSortingCols', '1');
    p.append('bSortable_0', 'true');
    p.append('bSortable_1', 'false');
    p.append('profiles', '');
    p.append('tags', '8,11');
    p.append('startDate', start);
    p.append('endDate', end);
    return p.toString();
  }
  function isAlert(subject) {
    var s = clean(subject);
    for (var i = 0; i < ALERT_SUBJECTS.length; i++) { if (ALERT_SUBJECTS[i].test(s)) { return true; } }
    return false;
  }
  function parseActivity(row) {
    var dateCell = htmlRoot(row.date);
    var a = dateCell.querySelector('a');
    var href = a ? (a.getAttribute('href') || '') : '';
    var id = (href.match(/view-email\/(\d+)/) || [])[1];
    if (!id) { return null; }
    var subject = clean(a.getAttribute('title'));
    if (isAlert(subject)) { return null; }

    var dateText = clean(a.textContent);
    var root = htmlRoot(row.description);
    var tagEl = root.querySelector('.tag');
    var tagText = tagEl ? clean(tagEl.textContent) : '';
    var dir = /message in/i.test(tagText) ? 'in' : (/message out/i.test(tagText) ? 'out' : '');
    if (!dir) { return null; }

    var status = '';
    var statusKind = 'muted';
    var stateEl = root.querySelector('.tag-state');
    if (stateEl) {
      var stateClass = String(stateEl.className || '');
      Array.prototype.forEach.call(stateEl.querySelectorAll('.tiptext'), function (t) { t.remove(); });
      status = clean(stateEl.textContent);
      var probe = status + ' ' + stateClass;
      if (/fail|bounc|undeliver|reject|error|invalid/i.test(probe)) { statusKind = 'bad'; }
      else if (/deliver|open|read|click|sent|receiv/i.test(probe)) { statusKind = 'ok'; }
    }

    var relatedCount = 0;
    var createdBy = '';
    var at = null;
    Array.prototype.forEach.call(root.querySelectorAll('.smaller'), function (s) {
      var t = clean(s.textContent);
      if (/^related to:/i.test(t)) {
        return;   /* "Related to" is only WellSky's internal tagging (e.g. which client a text was about), not a group */
      } else {
        var c = t.match(/created by (.+?) on ([a-z]{3})[a-z]* (\d{1,2}), (\d{4}) (\d{1,2}):(\d{2}) ?(am|pm)/i);
        if (c) {
          createdBy = c[1];
          var h = Number(c[5]) % 12 + (/pm/i.test(c[7]) ? 12 : 0);
          var mo = MONTHS[c[2].toLowerCase()];
          if (mo != null) { at = new Date(Number(c[4]), mo, Number(c[3]), h, Number(c[6])); }
        }
      }
    });
    if (!at) {
      var dm = dateText.match(/(\d{1,2})\/(\d{1,2})\/(\d{4})/);
      if (dm) { at = new Date(Number(dm[3]), Number(dm[1]) - 1, Number(dm[2]), 12, 0); }
    }

    Array.prototype.forEach.call(root.querySelectorAll('.tag, .tag-state, .smaller, a.more'), function (x) { x.remove(); });
    Array.prototype.forEach.call(root.querySelectorAll('br'), function (b) { b.replaceWith('\n'); });
    var body = String(root.textContent || '').replace(/\r\n?/g, '\n').replace(/[ \t]{2,}/g, ' ').replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
    if (subject && body.indexOf(subject + ':') === 0) { body = body.slice(subject.length + 1).trim(); }

    return {
      id: id, subject: subject, body: body, dir: dir, at: at,
      createdBy: createdBy, status: status, statusKind: statusKind, relatedCount: relatedCount
    };
  }
  function sortMsgs(msgs) {
    msgs.sort(function (x, y) { return (x.at ? x.at.getTime() : 0) - (y.at ? y.at.getTime() : 0) || Number(x.id) - Number(y.id); });
    return msgs;
  }
  async function fetchActivity(pid, startMDY, endMDY) {
    var msgs = [];
    var offset = 0;
    for (var page = 0; page < 20; page++) {
      var r = await wsRequest({ method: 'POST', path: '/activity/activity-data/' + pid + '/', body: activityBody(startMDY, endMDY, offset) });
      var j = parseJSON(r.text);
      if (r.status !== 200 || !j || !Array.isArray(j.aaData)) {
        throw new Error('Activity request failed (HTTP ' + r.status + ').');
      }
      j.aaData.forEach(function (row) { var m = parseActivity(row); if (m) { msgs.push(m); } });
      var total = Number(j.iTotalDisplayRecords || 0);
      offset += j.aaData.length;
      if (!j.aaData.length || offset >= total) { break; }
    }
    var seen = {};
    msgs = msgs.filter(function (m) { if (seen[m.id]) { return false; } seen[m.id] = 1; return true; });
    return sortMsgs(msgs);
  }
  function mergeMsgs(oldMsgs, newMsgs) {
    var byId = {};
    (oldMsgs || []).forEach(function (m) { byId[m.id] = m; });
    newMsgs.forEach(function (m) { byId[m.id] = m; });
    return sortMsgs(Object.keys(byId).map(function (k) { return byId[k]; }));
  }

  /* ---------- Sending ---------- */
  async function sendText(pids, subject, message) {
    var pairs = [['preferred_method', '2']];
    pids.forEach(function (p) { pairs.push(['recipient_profiles', p]); });
    pids.forEach(function (p) { pairs.push(['msg_modes', p + '|off|on']); });
    pairs.push(['to', '']);
    REPLY_TO.forEach(function (r) { pairs.push(['reply_to', r.id]); });
    pairs.push(['subject', subject]);
    pairs.push(['message', message]);
    pairs.push(['shift_id', '']);
    var r = await wsRequest({ method: 'POST', path: '/activity/send-email/', pairs: pairs });
    var t = clean(r.text).replace(/^"|"$/g, '');
    if (r.status === 200 && /^ok$/i.test(t)) { return; }
    var err = new Error('WellSky did not confirm the send (HTTP ' + r.status + '): ' + (t.slice(0, 200) || 'empty response') +
      '. Check the caregiver activity in WellSky before sending again.');
    err.uncertain = true;
    throw err;
  }

  /* Sends the parts one at a time and stops at the first one WellSky does not confirm. */
  async function sendParts(pids, subject, parts, onPart) {
    for (var i = 0; i < parts.length; i++) {
      if (onPart) { onPart(i + 1, parts.length); }
      try {
        await sendText(pids, subject, parts[i]);
      } catch (err) {
        if (parts.length > 1) {
          err.message = 'Text ' + (i + 1) + ' of ' + parts.length + ' was not confirmed' +
            (i === 1 ? ' (text 1 was sent)' : (i > 1 ? ' (texts 1 to ' + i + ' were sent)' : '')) + '. ' + err.message;
        }
        throw err;
      }
      if (i < parts.length - 1) { await sleep(PART_GAP_MS); }
    }
  }

  /* =====================================================================
     Inbox: cached history + incremental refresh
     ===================================================================== */
  function todayInfo() { var d = new Date(); var iso = isoOf(d); return { iso: iso, mdy: isoToMDY(iso) }; }

  /* A range that ends today is "following today": its key doesn't include the end date. */
  function rangeKey(fromIso, toIso) { return fromIso + '|' + (toIso === todayInfo().iso ? 'today' : toIso); }
  function readInboxRange() {
    var f = $('inboxFrom').value;
    var t = $('inboxTo').value;
    if (!f || !t) { return { error: 'Pick both dates.' }; }
    if (f > t) { return { error: 'The From date is after the To date.' }; }
    return { fromIso: f, toIso: t, from: isoToMDY(f), to: isoToMDY(t), follow: t === todayInfo().iso, key: rangeKey(f, t) };
  }
  function setDefaultRange() {
    var now = new Date();
    $('inboxTo').value = isoOf(now);
    $('inboxFrom').value = isoOf(new Date(now.getFullYear(), now.getMonth(), now.getDate() - DEFAULT_DAYS_BACK));
  }
  function setInboxProgress(text, pct) {
    $('inboxProgress').classList.remove('hidden');
    $('inboxProgressText').textContent = text;
    $('inboxBar').style.width = Math.max(0, Math.min(100, pct || 0)) + '%';
  }
  function setInboxStatus(text) { $('inboxStatus').textContent = text; }

  function saveCache() {
    if (state.cache) { storeSet('cache', state.cache); }
  }

  /* Auto-refresh is always on. After each check it waits about a minute while this tab is in front, or
     10 minutes while the tab is in the background, so the inbox stays current and WellSky keeps seeing
     regular activity from this tab. Switching tabs re-times the next check from when the last one finished. */
  function autoDelay() { return document.hidden ? AUTO_HIDDEN_MS : AUTO_MS; }
  function scheduleAuto(delay) {
    clearTimeout(state.autoTimer);
    state.autoTimer = null;
    if (state.inboxLoaded) { state.autoTimer = setTimeout(autoTick, delay == null ? autoDelay() : Math.max(0, delay)); }
  }
  async function autoTick() {
    clearTimeout(state.autoTimer);   /* also covers being called straight from onVisibility while a timer is still waiting */
    state.autoTimer = null;
    if (!state.inboxLoaded) { return; }
    if (state.loadingInbox) { scheduleAuto(); return; }
    await refreshInbox({ auto: true });
  }
  function onVisibility() {
    var wait;
    if (!state.inboxLoaded || state.loadingInbox) { return; }   /* a check that is running schedules the next one itself */
    wait = autoDelay() - (Date.now() - state.lastCheckAt);
    if (wait <= 0) { autoTick(); } else { scheduleAuto(wait); }
  }
  async function refreshInbox(opts) {
    try { await doRefresh(opts || {}); } finally { state.lastCheckAt = Date.now(); scheduleAuto(); }
  }
  async function doRefresh(opts) {
    if (state.loadingInbox || !state.caregivers.length) { return; }
    var cache = state.cache;
    var want = readInboxRange();
    var mode;
    if (opts.auto) {
      if (!cache || !cache.follow) { return; }
      mode = 'inc';
    } else {
      if (want.error) { setInboxStatus(want.error); return; }
      mode = (!cache || opts.full || cache.key !== want.key) ? 'full' : 'inc';
      if (mode === 'inc' && !cache.follow) {
        setInboxStatus('This date range ends before today, so there is nothing newer to check. Use Full refresh to re-check it.');
        return;
      }
    }

    var started = Date.now();
    var today = todayInfo();
    var pids = state.caregivers.map(function (c) { return c.pid; });
    var failed = 0;
    var done = 0;
    state.loadingInbox = true;
    $('checkBtn').disabled = true;
    $('fullBtn').disabled = true;
    $('checkBtn').textContent = 'Refreshing...';

    try {
      if (mode === 'full') {
        var fresh = { key: want.key, follow: want.follow, fromIso: want.fromIso, toIso: want.toIso, threads: {}, loadedFull: {}, checkedFrom: today.mdy };
        var sameRange = !!(cache && cache.key === want.key);
        setInboxProgress('Checking messages: 0 of ' + pids.length + ' caregivers', 1);
        setInboxStatus('');
        await pool(pids, POOL_SIZE, async function (pid) {
          try {
            fresh.threads[pid] = await fetchActivity(pid, want.from, want.to);
            fresh.loadedFull[pid] = true;
          } catch (e) {
            failed++;
            if (sameRange && cache.threads[pid]) { fresh.threads[pid] = cache.threads[pid]; }
          }
          done++;
          setInboxProgress('Checking messages: ' + done + ' of ' + pids.length + ' caregivers', Math.round(100 * done / pids.length));
        });
        if (failed === pids.length) { throw new Error('Could not reach WellSky.'); }
        state.cache = fresh;
      } else {
        if (cache.toIso !== today.iso) {
          if ($('inboxTo').value === cache.toIso) { $('inboxTo').value = today.iso; }
          cache.toIso = today.iso;
        }
        setInboxStatus('Checking for new messages...');
        var updates = {};
        await pool(pids, POOL_SIZE, async function (pid) {
          try {
            var full = !cache.loadedFull[pid];
            var msgs = await fetchActivity(pid, full ? isoToMDY(cache.fromIso) : cache.checkedFrom, today.mdy);
            updates[pid] = { msgs: msgs, full: full };
          } catch (e) { failed++; }
        });
        if (failed === pids.length) { throw new Error('Could not reach WellSky.'); }
        Object.keys(updates).forEach(function (pid) {
          var u = updates[pid];
          cache.threads[pid] = u.full ? u.msgs : mergeMsgs(cache.threads[pid], u.msgs);
          if (u.full) { cache.loadedFull[pid] = true; }
        });
        if (!failed) { cache.checkedFrom = today.mdy; }
      }

      state.threads = state.cache.threads;
      state.inboxLoaded = true;
      $('inboxProgress').classList.add('hidden');
      var secs = Math.max(1, Math.round((Date.now() - started) / 1000));
      var c2 = state.cache;
      setInboxStatus('Updated ' + fmtTime(new Date()) + ' (' + secs + 's) \u00B7 showing ' + isoToMDY(c2.fromIso) + ' to ' + (c2.follow ? 'today' : isoToMDY(c2.toIso)) +
        (c2.follow ? ' \u00B7 checks again about a minute after each update (every 10 minutes while this tab is in the background)' : '') +
        (failed ? ' \u00B7 ' + plural(failed, 'caregiver') + ' could not be checked and will be retried' : '') +
        (state.bmVersion < LATEST_BOOKMARK ? ' \u00B7 Update your WS Messenger bookmark (see the setup page) to get the latest features.' : ''));
      renderInbox();
      if (state.activePid) { renderThread(); }
      saveCache();
    } catch (err) {
      $('inboxProgress').classList.add('hidden');
      setInboxStatus((err && err.message) || 'Something went wrong.');
    } finally {
      state.loadingInbox = false;
      $('checkBtn').disabled = false;
      $('fullBtn').disabled = false;
      $('checkBtn').textContent = 'Refresh';
    }
  }

  /* ---------- Message reactions ---------- */
  /* Phones turn a reaction into a text, for example:
       Liked "Aaron O., Stonebridge Home Care: Subject Message text..."     (iPhone)
       Reacted 😂 to "..."  or  😂 to "..."                                  (newer iPhone / Android)
       Removed a like from "..."                                            (iPhone, reaction taken back)
     These are matched back to the text that was reacted to and shown as an emoji on that text instead of
     as a new message. A text only counts as a reaction when the quoted part follows, so a real reply that
     happens to start with "Liked" is left alone. */
  var REACTION_WORDS = {
    'liked': '\uD83D\uDC4D', 'loved': '\u2764\uFE0F', 'disliked': '\uD83D\uDC4E',
    'laughed at': '\uD83D\uDE02', 'emphasized': '\u203C\uFE0F', 'questioned': '\u2753'
  };
  var REMOVED_WORDS = {
    'like': '\uD83D\uDC4D', 'heart': '\u2764\uFE0F', 'love': '\u2764\uFE0F', 'dislike': '\uD83D\uDC4E',
    'laugh': '\uD83D\uDE02', 'haha': '\uD83D\uDE02', 'exclamation mark': '\u203C\uFE0F', 'exclamation point': '\u203C\uFE0F',
    'emphasis': '\u203C\uFE0F', 'question mark': '\u2753', 'question': '\u2753'
  };
  var RX_WORD = /^(liked|loved|disliked|laughed at|emphasized|questioned)\s+(?=["\u201C\u201D\u201E\u00AB])/i;
  var RX_REMOVED_WORD = /^removed\s+(?:an?\s+)?([a-z]+(?: [a-z]+)?)\s+from\s+(?=["\u201C\u201D\u201E\u00AB])/i;
  var RX_EMOJI_TO = null;
  var RX_REMOVED_EMOJI = null;
  var NORM_RX = /[^a-z0-9]+/g;
  try {
    var PICT = '\\p{Extended_Pictographic}[\\p{Extended_Pictographic}\\uFE0F\\u200D\\u{1F3FB}-\\u{1F3FF}]*';
    var QUOTE_AHEAD = '(?=["\\u201C\\u201D\\u201E\\u00AB])';
    RX_EMOJI_TO = new RegExp('^(?:reacted(?:\\s+with)?\\s+)?(' + PICT + ')\\s+to\\s+' + QUOTE_AHEAD, 'iu');
    RX_REMOVED_EMOJI = new RegExp('^removed\\s+(?:an?\\s+)?(' + PICT + ')\\s+(?:reaction\\s+)?from\\s+' + QUOTE_AHEAD, 'iu');
    NORM_RX = new RegExp('[^\\p{L}\\p{N}]+', 'gu');
  } catch (e) { /* older browser: emoji-style reactions are not recognized, word-style ones still are */ }

  /* Returns { emoji, remove, quote } when the text is a reaction, otherwise null. */
  function parseReaction(body) {
    var text = String(body || '').replace(/^\s+/, '');
    if (!text) { return null; }
    var m, emoji, remove = false;
    if ((m = RX_WORD.exec(text))) { emoji = REACTION_WORDS[m[1].toLowerCase()]; }
    else if ((m = RX_REMOVED_WORD.exec(text))) {
      emoji = REMOVED_WORDS[m[1].toLowerCase()];
      remove = true;
      if (!emoji) { return null; }
    }
    else if (RX_EMOJI_TO && (m = RX_EMOJI_TO.exec(text))) { emoji = m[1]; }
    else if (RX_REMOVED_EMOJI && (m = RX_REMOVED_EMOJI.exec(text))) { emoji = m[1]; remove = true; }
    else { return null; }
    var quote = text.slice(m[0].length).replace(/^["\u201C\u201D\u201E\u00AB]\s*/, '').replace(/\s*["\u201C\u201D\u00BB]\s*$/, '');
    if (!clean(quote)) { return null; }
    return { emoji: emoji, remove: remove, quote: quote };
  }

  /* The result is remembered on the message, so texts saved before this existed are checked the first time they are used. */
  function reactionOf(m) {
    if (!m || m.dir !== 'in') { return null; }
    if (m.reaction === undefined) { m.reaction = parseReaction(m.body); }
    return m.reaction;
  }
  function normKey(s) { return String(s || '').toLowerCase().replace(NORM_RX, ' ').trim(); }

  function hasKey(hay, needle, wholeEnd) {
    var from = 0;
    var at;
    while ((at = hay.indexOf(needle, from)) > -1) {
      var end = at + needle.length;
      var startOk = at === 0 || hay.charAt(at - 1) === ' ';
      var endOk = !wholeEnd || end === hay.length || hay.charAt(end) === ' ';
      if (startOk && endOk) { return true; }
      from = at + 1;
    }
    return false;
  }

  /* Finds which of our earlier texts the reaction quotes. If several match, the longest match wins and the newest breaks ties. */
  function findReactionTarget(msgs, idx, r) {
    var q = normKey(r.quote);
    if (!q) { return -1; }
    var tail = q.slice(-40).trim();
    var best = -1;
    var bestLen = 0;
    for (var i = idx - 1; i >= 0; i--) {
      var m = msgs[i];
      if (m.dir !== 'out') { continue; }
      var body = normKey(m.body);
      var head = (body || normKey(m.subject)).slice(0, 40).trim();
      var full = normKey((m.subject || '') + ' ' + (m.body || ''));
      var score = 0;
      if (head && hasKey(q, head, (body || head).length <= 40)) { score = head.length; }
      else if (tail.length >= 12 && full.indexOf(tail) > -1) { score = tail.length; }
      if (score > bestLen) { best = i; bestLen = score; }
    }
    return best;
  }

  /* Turns a message list into what is shown: reactions become emoji on the text they belong to.
     A reaction whose text is not in the loaded date range is kept as a small note instead. */
  function buildThread(msgs) {
    var entries = [];
    var slot = {};
    msgs.forEach(function (m, i) {
      var r = reactionOf(m);
      if (!r) {
        var e = { m: m, reactions: [] };
        entries.push(e);
        slot[m.id] = e;
        return;
      }
      var t = findReactionTarget(msgs, i, r);
      var target = t > -1 ? slot[msgs[t].id] : null;
      if (target) {
        if (r.remove) { target.reactions = target.reactions.filter(function (x) { return x !== r.emoji; }); }
        else { target.reactions = [r.emoji]; }
      } else if (!r.remove) {
        entries.push({ m: m, loose: r });
      }
    });
    return entries;
  }
  function reactionNote(en) {
    var q = String(en.loose.quote || '').replace(/^[^\n:]{1,60}:\s*\n/, '');
    q = clean(q);
    if (q.length > 70) { q = q.slice(0, 70) + '\u2026'; }
    return el('p', { class: 'reaction-note', text: en.loose.emoji + ' Reacted to \u201C' + q + '\u201D \u00B7 ' + fmtTime(en.m.at) });
  }

  /* ---------- Conversation state ---------- */
  /* Reactions are not messages: they never count as the last message or make a conversation "need a reply". */
  function lastMsg(pid) {
    var t = state.threads[pid];
    if (!t) { return null; }
    for (var i = t.length - 1; i >= 0; i--) {
      if (!reactionOf(t[i])) { return t[i]; }
    }
    return null;
  }
  function lastIn(pid) { var m = lastMsg(pid); return m && m.dir === 'in' ? m : null; }
  function isDismissed(pid) { var m = lastIn(pid); return !!(m && state.dismissed[pid] === m.id); }
  function needsReply(pid) { var m = lastIn(pid); return !!(m && state.dismissed[pid] !== m.id); }

  function saveDismissed() {
    var keep = {};
    Object.keys(state.dismissed).forEach(function (pid) { if (state.byPid[pid]) { keep[pid] = state.dismissed[pid]; } });
    state.dismissed = keep;
    storeSet('dismissed', keep);
  }
  function toggleDismiss() {
    var pid = state.activePid;
    var m = lastIn(pid);
    if (!pid || !m) { return; }
    if (state.dismissed[pid] === m.id) { delete state.dismissed[pid]; } else { state.dismissed[pid] = m.id; }
    saveDismissed();
    renderInbox();
    updateThreadHeader();
  }

  function renderInbox() {
    var list = $('convoList');
    var keepTop = list.scrollTop;
    clear(list);
    var q = state.inboxSearch.toLowerCase();
    var match = function (c) { return !q || c.name.toLowerCase().indexOf(q) > -1 || c.display.toLowerCase().indexOf(q) > -1; };

    var withMsgs = state.caregivers.filter(function (c) { return lastMsg(c.pid); });
    var needs = withMsgs.filter(function (c) { return needsReply(c.pid); });
    $('needsN').textContent = needs.length;
    $('count-inbox').textContent = needs.length;

    var shown = (state.inboxFilter === 'reply' ? needs : withMsgs).filter(match);
    shown.sort(function (x, y) {
      var a = lastMsg(x.pid).at, b = lastMsg(y.pid).at;
      return (b ? b.getTime() : 0) - (a ? a.getTime() : 0);
    });

    if (!state.inboxLoaded) {
      list.appendChild(el('p', { class: 'empty', text: state.loadingInbox ? 'Checking messages...' : 'Click Refresh to load conversations.' }));
    } else if (!shown.length && !q) {
      list.appendChild(el('p', { class: 'empty', text: state.inboxFilter === 'reply' ? 'Nothing needs a reply.' : 'No messages in this date range.' }));
    }
    shown.forEach(function (c) { list.appendChild(convoItem(c)); });

    if (q) {
      var others = state.caregivers.filter(function (c) { return match(c) && shown.indexOf(c) < 0; });
      if (others.length) {
        list.appendChild(el('p', { class: 'list-label', text: 'Start a conversation' }));
        others.forEach(function (c) { list.appendChild(convoItem(c)); });
      } else if (!shown.length) {
        list.appendChild(el('p', { class: 'empty', text: 'No caregivers match.' }));
      }
    }
    list.scrollTop = keepTop;
  }
  function convoItem(c) {
    var m = lastMsg(c.pid);
    var reply = needsReply(c.pid);
    var snippet = m ? (m.dir === 'out' ? 'You: ' : '') + (m.body || m.subject) : (c.textable ? 'No messages in range' : 'No text link in WellSky');
    return el('button', {
      type: 'button',
      class: 'convo-item' + (state.activePid === c.pid ? ' active' : '') + (reply ? ' needs' : ''),
      onclick: function () { openThread(c.pid); }
    }, [
      el('span', { class: 'convo-top' }, [
        el('span', { class: 'convo-name', text: c.display }),
        el('span', { class: 'convo-time', text: m ? fmtTime(m.at) : '' })
      ]),
      el('span', { class: 'convo-snippet', text: snippet }),
      el('span', { class: 'convo-tags' }, [
        reply ? el('span', { class: 'pill pill-warn', text: 'Needs reply' }) : null,
        isDismissed(c.pid) ? el('span', { class: 'pill pill-muted', text: 'No reply needed' }) : null,
        el('span', { class: 'pill pill-muted', text: areaLabel(c.area) }),
        c.rn ? el('span', { class: 'pill pill-muted', text: 'RN' }) : null
      ])
    ]);
  }

  async function openThread(pid) {
    state.activePid = pid;
    $('replyStatus').textContent = '';
    renderInbox();
    renderThread();
    if (!state.threads[pid]) { await refreshThread(); }
  }
  function cacheRangeMDY() {
    var c = state.cache;
    if (c) { return { from: isoToMDY(c.fromIso), to: c.follow ? todayInfo().mdy : isoToMDY(c.toIso) }; }
    var r = readInboxRange();
    return r.error ? null : { from: r.from, to: r.to };
  }
  async function refreshThread() {
    var pid = state.activePid;
    if (!pid) { return; }
    var range = cacheRangeMDY();
    if (!range) { $('replyStatus').textContent = 'Pick both dates.'; return; }
    $('threadRefresh').disabled = true;
    $('threadRefresh').textContent = 'Refreshing...';
    try {
      state.threads[pid] = await fetchActivity(pid, range.from, range.to);
      if (state.cache) { state.cache.loadedFull[pid] = true; }
      saveCache();
    } catch (e) {
      $('replyStatus').textContent = 'Could not load messages: ' + e.message;
    }
    $('threadRefresh').disabled = false;
    $('threadRefresh').textContent = 'Refresh';
    if (state.activePid === pid) { renderThread(); }
    renderInbox();
  }
  function updateThreadHeader() {
    var pid = state.activePid;
    var m = pid ? lastIn(pid) : null;
    var btn = $('threadDismiss');
    btn.classList.toggle('hidden', !m);
    if (m) { btn.textContent = state.dismissed[pid] === m.id ? 'Needs reply again' : 'Response not needed'; }
  }
  function renderThread() {
    var c = state.byPid[state.activePid];
    $('threadEmpty').classList.toggle('hidden', !!c);
    $('threadView').classList.toggle('hidden', !c);
    if (!c) { return; }
    $('threadName').textContent = c.display;
    var sub = [areaLabel(c.area)];
    if (c.rn) { sub.push('RN'); }
    if (c.city) { sub.push(c.city); }
    if (c.mobile) { sub.push(c.mobile); }
    $('threadSub').textContent = sub.join(' \u00B7 ');
    $('threadOpen').setAttribute('href', state.wellskyOrigin + '/caregivers/' + c.cg + '/');
    $('threadOpen').classList.toggle('hidden', !c.cg);
    updateThreadHeader();

    var msgs = state.threads[c.pid];
    var sig = c.pid + '|' + (c.textable ? 1 : 0) + '|' + (msgs ? msgs.map(function (m) { return m.id + ':' + m.status; }).join(',') : 'loading');
    var box = $('threadMsgs');
    var scrollTo = null;
    if (sig !== state.threadSig) {
      var samePid = state.threadPid === c.pid;
      var nearBottom = box.scrollHeight - box.scrollTop - box.clientHeight < 80;
      var prevTop = box.scrollTop;
      clear(box);
      if (!c.textable) {
        box.appendChild(el('p', { class: 'notice', text: 'WellSky shows this mobile number as plain text instead of a text link, so this caregiver may not be able to receive texts.' }));
      }
      if (!msgs) {
        box.appendChild(el('p', { class: 'empty', text: 'Loading messages...' }));
      } else if (!msgs.length) {
        box.appendChild(el('p', { class: 'empty', text: 'No messages in this date range.' }));
      } else {
        buildThread(msgs).forEach(function (en) {
          if (en.loose) { box.appendChild(reactionNote(en)); return; }
          var m = en.m;
          var meta = [fmtTime(m.at)];
          if (m.dir === 'out' && m.createdBy) { meta.push(m.createdBy); }
          box.appendChild(el('div', { class: 'bubble ' + m.dir + (en.reactions.length ? ' has-react' : '') }, [
            m.subject ? el('span', { class: 'bubble-subject', text: m.subject }) : null,
            el('span', { class: 'bubble-body', text: m.body || '(no text)' }),
            el('span', { class: 'bubble-meta' }, [
              meta.join(' \u00B7 '),
              m.dir === 'out' && m.status ? el('span', { class: 'pill pill-' + m.statusKind, text: m.status }) : null
            ]),
            en.reactions.length ? el('span', { class: 'bubble-reactions', title: 'Reaction from the caregiver', text: en.reactions.join('') }) : null
          ]));
        });
      }
      scrollTo = (!samePid || nearBottom) ? -1 : prevTop;   /* -1 = newest message; applied after the reply box is sized */
      state.threadSig = sig;
      state.threadPid = c.pid;
    }

    if (!$('replySubject').value || $('replySubject').getAttribute('data-for') !== c.pid) {
      var lastOut = (msgs || []).filter(function (m) { return m.dir === 'out' && m.subject; }).pop();
      $('replySubject').value = lastOut ? lastOut.subject : 'Stonebridge Home Care';
      $('replySubject').setAttribute('data-for', c.pid);
      $('replyText').value = '';
    }
    updateReplyUI();
    if (scrollTo !== null) { box.scrollTop = scrollTo < 0 ? box.scrollHeight : scrollTo; }
  }
  function updateReplyUI() {
    var s = $('replySubject').value.trim();
    var t = $('replyText').value.trim();
    var plan = renderSplit($('replySplit'), s, t);
    $('replyCount').textContent = charLine(s, t, plan);
    $('replySend').disabled = state.sending || !s || !t || !state.activePid || !!plan.error;
    if (!state.sending) { $('replySend').textContent = plan.parts.length > 1 ? 'Send ' + plan.parts.length + ' texts' : 'Send text'; }
  }
  async function sendReply() {
    var pid = state.activePid;
    var c = state.byPid[pid];
    var s = $('replySubject').value.trim();
    var t = $('replyText').value.trim();
    if (!c || !s || !t || state.sending) { return; }
    var plan = splitMessage(s, t);
    if (plan.error) { $('replyStatus').textContent = plan.error; return; }
    state.sending = true;
    $('replySend').disabled = true;
    $('replyStatus').textContent = '';
    try {
      await sendParts([pid], s, plan.parts, function (i, n) {
        $('replySend').textContent = n > 1 ? 'Sending ' + i + ' of ' + n + '...' : 'Sending...';
      });
      $('replyText').value = '';
      $('replyStatus').textContent = 'Sent to ' + c.display + (plan.parts.length > 1 ? ' as ' + plan.parts.length + ' texts' : '') + '.';
      setTimeout(function () { if (state.activePid === pid) { refreshThread(); } }, 1500);
    } catch (e) {
      $('replyStatus').textContent = 'Not confirmed: ' + e.message;
    }
    state.sending = false;
    updateReplyUI();
  }

  /* =====================================================================
     New Message (mass / group)
     ===================================================================== */
  function filtered() {
    var q = state.nameSearch.toLowerCase();
    return state.caregivers.filter(function (c) {
      if (c.hideCompose) { return false; }
      if (state.areaSel.size && !state.areaSel.has(c.area)) { return false; }
      if (!state.includeRN && c.rn) { return false; }
      if (!state.includeBL && c.bl) { return false; }
      if (state.clientSel.length && !c.clients.some(function (x) { return state.clientSel.indexOf(x) > -1; })) { return false; }
      if (q && c.name.toLowerCase().indexOf(q) < 0 && c.display.toLowerCase().indexOf(q) < 0) { return false; }
      return true;
    });
  }
  function isSelected(c) {
    if (state.manualOn.has(c.pid)) { return true; }
    if (state.manualOff.has(c.pid)) { return false; }
    return c.textable;
  }
  function recipients() { return filtered().filter(isSelected); }

  function renderCompose() {
    var pool0 = state.caregivers.filter(function (c) { return !c.hideCompose; });
    var base = pool0.filter(function (c) { return (state.includeRN || !c.rn) && (state.includeBL || !c.bl); });
    var areaChips = $('areaChips');
    clear(areaChips);
    areaChips.appendChild(el('button', {
      type: 'button', class: 'chip' + (state.areaSel.size ? '' : ' active'),
      onclick: function () { state.areaSel.clear(); renderCompose(); }
    }, ['All', el('span', { class: 'n', text: String(base.length) })]));
    AREAS.map(function (a) { return a.key; }).concat([NO_AREA]).forEach(function (key) {
      var n = base.filter(function (c) { return c.area === key; }).length;
      if (key === NO_AREA && !n) { return; }
      areaChips.appendChild(el('button', {
        type: 'button', class: 'chip' + (state.areaSel.has(key) ? ' active' : ''),
        'aria-pressed': state.areaSel.has(key) ? 'true' : 'false',
        onclick: function () {
          if (state.areaSel.has(key)) { state.areaSel.delete(key); } else { state.areaSel.add(key); }
          renderCompose();
        }
      }, [areaLabel(key), el('span', { class: 'n', text: String(n) })]));
    });

    var optChips = $('optChips');
    clear(optChips);
    var rnCount = pool0.filter(function (c) { return c.rn; }).length;
    optChips.appendChild(el('button', {
      type: 'button', class: 'chip' + (state.includeRN ? ' active' : ''),
      'aria-pressed': state.includeRN ? 'true' : 'false',
      onclick: function () { state.includeRN = !state.includeRN; renderCompose(); }
    }, [(state.includeRN ? '\u2713 ' : '') + 'Include RNs', el('span', { class: 'n', text: String(rnCount) })]));
    var blCount = pool0.filter(function (c) { return c.bl; }).length;
    optChips.appendChild(el('button', {
      type: 'button', class: 'chip' + (state.includeBL ? ' active' : ''),
      'aria-pressed': state.includeBL ? 'true' : 'false',
      onclick: function () { state.includeBL = !state.includeBL; renderCompose(); }
    }, [(state.includeBL ? '\u2713 ' : '') + 'Include BL Aides', el('span', { class: 'n', text: String(blCount) })]));

    var clientChips = $('clientChips');
    clear(clientChips);
    state.clientSel.forEach(function (name) {
      clientChips.appendChild(el('button', {
        type: 'button', class: 'chip active', title: 'Remove',
        onclick: function () { state.clientSel = state.clientSel.filter(function (x) { return x !== name; }); renderCompose(); }
      }, ['Sees ' + name + ' \u2715']));
    });

    var rows = filtered();
    var sel = rows.filter(isSelected);
    $('recipSummary').textContent = sel.length + ' of ' + rows.length + ' shown selected';
    $('count-compose').textContent = sel.length;

    var wrap = $('recipTable');
    clear(wrap);
    if (!rows.length) {
      wrap.appendChild(el('p', { class: 'empty', text: 'No caregivers match these filters.' }));
    } else {
      var tbody = el('tbody');
      rows.forEach(function (c) {
        var checked = isSelected(c);
        tbody.appendChild(el('tr', null, [
          el('td', { class: 'col-check' }, [el('input', {
            type: 'checkbox', class: 'fix-check', checked: checked, 'aria-label': 'Select ' + c.display,
            onchange: function (e) {
              if (e.target.checked) { state.manualOff.delete(c.pid); if (!c.textable) { state.manualOn.add(c.pid); } }
              else { state.manualOn.delete(c.pid); if (c.textable) { state.manualOff.add(c.pid); } }
              renderCompose();
            }
          })]),
          el('td', { class: 'nowrap', text: c.display }),
          el('td', { class: 'nowrap', text: areaLabel(c.area) }),
          el('td', { text: c.city }),
          el('td', { text: c.clients.join(', ') }),
          el('td', null, [
            c.rn ? el('span', { class: 'pill pill-muted', text: 'RN' }) : null,
            c.bl ? el('span', { class: 'pill pill-muted', text: 'BL Aide' }) : null,
            !c.textable ? el('span', { class: 'pill pill-warn', title: 'WellSky shows this mobile number as plain text instead of a text link. Not selected by default.', text: 'No text link' }) : null
          ])
        ]));
      });
      wrap.appendChild(el('table', { class: 'report fix-table' }, [
        el('thead', null, [el('tr', null, ['', 'Caregiver', 'Area', 'City', 'Clients', 'Notes'].map(function (h) { return el('th', { text: h }); }))]),
        tbody
      ]));
    }
    updateMassUI();
  }
  function updateMassUI() {
    var n = recipients().length;
    var s = $('massSubject').value.trim();
    var t = $('massText').value.trim();
    var plan = renderSplit($('massSplit'), s, t);
    $('massCount').textContent = charLine(s, t, plan);
    if (!state.sending) { $('massSend').textContent = 'Send to ' + plural(n, 'caregiver'); }
    $('massSend').disabled = state.sending || !n || !s || !t || !!plan.error;
    if (!n || !s || !t || plan.error) { $('massConfirm').classList.add('hidden'); }
  }
  async function sendMass() {
    var list = recipients();
    var s = $('massSubject').value.trim();
    var t = $('massText').value.trim();
    if (!list.length || !s || !t || state.sending) { return; }
    var plan = splitMessage(s, t);
    if (plan.error) { $('massStatus').textContent = plan.error; return; }
    $('massConfirm').classList.add('hidden');
    state.sending = true;
    $('massSend').disabled = true;
    $('massStatus').textContent = '';
    var count = plan.parts.length;
    try {
      await sendParts(list.map(function (c) { return c.pid; }), s, plan.parts, function (i, n) {
        $('massSend').textContent = n > 1 ? 'Sending ' + i + ' of ' + n + '...' : 'Sending...';
      });
      $('massStatus').textContent = 'Sent to ' + plural(list.length, 'caregiver') + (count > 1 ? ' (' + count + ' texts each)' : '') + ' at ' + fmtTime(new Date()) + '.';
      $('massText').value = '';
      $('massSubject').value = '';
    } catch (e) {
      $('massStatus').textContent = 'Not confirmed: ' + e.message;
    }
    state.sending = false;
    updateMassUI();
  }
  function addClient() {
    var v = clean($('clientInput').value);
    if (!v) { return; }
    var all = clientNames();
    var hit = all.filter(function (x) { return x.toLowerCase() === v.toLowerCase(); })[0];
    if (!hit) { $('clientHint').textContent = 'No client named \u201C' + v + '\u201D on the caregiver list.'; return; }
    $('clientHint').textContent = '';
    if (state.clientSel.indexOf(hit) < 0) { state.clientSel.push(hit); }
    $('clientInput').value = '';
    renderCompose();
  }
  function clientNames() {
    var set = {};
    state.caregivers.forEach(function (c) { c.clients.forEach(function (x) { set[x] = 1; }); });
    return Object.keys(set).sort();
  }

  /* =====================================================================
     Wiring
     ===================================================================== */
  /* Inbox tab: the date range + refresh buttons sit in the tabs row and the page fits the window.
     New Message tab: those controls hide and the page scrolls normally. */
  function showTab(name) {
    Array.prototype.forEach.call(document.querySelectorAll('.tab'), function (t) {
      var on = t.getAttribute('data-tab') === name;
      t.classList.toggle('active', on);
      t.setAttribute('aria-selected', on ? 'true' : 'false');
    });
    var inbox = name === 'inbox';
    $('panel-inbox').classList.toggle('hidden', !inbox);
    $('panel-compose').classList.toggle('hidden', inbox);
    $('inboxTools').classList.toggle('hidden', !inbox);
    $('appView').classList.toggle('fit', inbox);
    if (inbox && state.activePid) {
      var box = $('threadMsgs');
      box.scrollTop = box.scrollHeight;
    }
  }

  function bookmarkletCode() {
    return 'javascript:' + encodeURIComponent('(' + wsmBookmarklet.toString() + ')(' + JSON.stringify(APP_URL) + ');void 0;');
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

  async function start() {
    if (state.started) { return; }
    state.started = true;
    $('connectProgress').classList.remove('hidden');
    try {
      await loadCaregivers(function (text, pct) {
        $('connectStatus').textContent = text;
        $('connectBar').style.width = pct + '%';
      });
    } catch (e) {
      state.started = false;
      $('connectProgress').classList.add('hidden');
      $('connectStatus').textContent = 'Error: ' + e.message;
      return;
    }
    $('connectView').classList.add('hidden');
    $('appView').classList.remove('hidden');
    var dl = $('clientList');
    clientNames().forEach(function (n) { dl.appendChild(el('option', { value: n })); });
    renderCompose();

    state.dismissed = (await storeGet('dismissed')) || {};

    /* Reuse messages saved from an earlier window on this WellSky page, if they cover the same range. */
    var saved = await storeGet('cache');
    var want = readInboxRange();
    if (saved && !want.error && saved.key === want.key && saved.threads && typeof saved.threads === 'object' && saved.loadedFull && saved.checkedFrom) {
      state.cache = saved;
      state.threads = saved.threads;
      state.inboxLoaded = true;
      setInboxStatus('Showing saved messages. Checking for new ones...');
    }
    renderInbox();
    refreshInbox({});
  }

  function wireEmbedded() {
    document.body.classList.add('embedded');
    $('setupView').classList.add('hidden');
    $('connectView').classList.remove('hidden');
    $('closeBtn').classList.remove('hidden');

    setDefaultRange();
    $('teamNote').textContent = 'Replies are emailed to the scheduling team: ' + REPLY_TO.map(function (r) { return r.name; }).join(', ') + '.';
    $('replyTeam').textContent = 'Replies are emailed to the scheduling team (' + REPLY_TO.length + ').';

    Array.prototype.forEach.call(document.querySelectorAll('.tab'), function (t) {
      t.addEventListener('click', function () { showTab(t.getAttribute('data-tab')); });
    });
    Array.prototype.forEach.call(document.querySelectorAll('#inboxChips .chip'), function (ch) {
      ch.addEventListener('click', function () {
        state.inboxFilter = ch.getAttribute('data-filter');
        Array.prototype.forEach.call(document.querySelectorAll('#inboxChips .chip'), function (x) { x.classList.toggle('active', x === ch); });
        renderInbox();
      });
    });
    $('checkBtn').addEventListener('click', function () { refreshInbox({}); });
    $('fullBtn').addEventListener('click', function () { refreshInbox({ full: true }); });
    document.addEventListener('visibilitychange', onVisibility);
    $('convoSearch').addEventListener('input', function () { state.inboxSearch = $('convoSearch').value.trim(); renderInbox(); });
    $('threadRefresh').addEventListener('click', refreshThread);
    $('threadDismiss').addEventListener('click', toggleDismiss);
    $('replySubject').addEventListener('input', updateReplyUI);
    $('replyText').addEventListener('input', updateReplyUI);
    $('replySend').addEventListener('click', sendReply);

    $('nameSearch').addEventListener('input', function () { state.nameSearch = $('nameSearch').value.trim(); renderCompose(); });
    $('clientInput').addEventListener('change', addClient);
    $('clientInput').addEventListener('keydown', function (e) { if (e.key === 'Enter') { e.preventDefault(); addClient(); } });
    $('selAll').addEventListener('click', function () {
      filtered().forEach(function (c) { state.manualOff.delete(c.pid); });
      renderCompose();
    });
    $('selNone').addEventListener('click', function () {
      filtered().forEach(function (c) { state.manualOn.delete(c.pid); state.manualOff.add(c.pid); });
      renderCompose();
    });
    $('massSubject').addEventListener('input', updateMassUI);
    $('massText').addEventListener('input', updateMassUI);
    $('massSend').addEventListener('click', function () {
      var n = recipients().length;
      if (!n) { return; }
      var plan = splitMessage($('massSubject').value.trim(), $('massText').value.trim());
      if (plan.error) { return; }
      $('massConfirmText').textContent = 'Text ' + plural(n, 'caregiver') + '? This sends right away through WellSky. Replies will be emailed to the scheduling team.' +
        (plan.parts.length > 1 ? ' Your message is longer than one text, so each caregiver will get ' + plan.parts.length + ' texts, sent one after another.' : '');
      $('massConfirm').classList.remove('hidden');
    });
    $('massNo').addEventListener('click', function () { $('massConfirm').classList.add('hidden'); });
    $('massYes').addEventListener('click', sendMass);

    $('closeBtn').addEventListener('click', function () {
      if (state.sending) { return; }
      var draft = $('replyText').value.trim() || $('massText').value.trim();
      if (draft && !confirm('Close WS Messenger? Your unsent message will be lost.')) { return; }
      if (state.parentOrigin) { window.parent.postMessage({ type: 'wsm-close' }, state.parentOrigin); }
    });

    window.addEventListener('message', function (e) {
      if (e.source !== window.parent) { return; }
      var msg = e.data || {};
      if (msg.type === 'wsm-hello') {
        if (!/^https:\/\/[a-z0-9-]+\.clearcareonline\.com$/i.test(e.origin)) { return; }
        state.parentOrigin = e.origin;
        state.wellskyOrigin = e.origin;
        state.bmVersion = Number(msg.version) || 1;
        state.connected = true;
        start();
        return;
      }
      if (e.origin !== state.parentOrigin) { return; }
      if (msg.type === 'wsm-response' || msg.type === 'wsm-store-response') {
        var handler = pendingReqs[msg.id];
        if (handler) { handler(msg); }
      }
    });

    window.parent.postMessage({ type: 'wsm-ready' }, '*');
    setTimeout(function () {
      if (!state.connected) {
        $('connectStatus').textContent = 'Could not connect to WellSky. Close this window and click the WS Messenger bookmark again from a WellSky page.';
      }
    }, 6000);
  }

  if (EMBEDDED) { wireEmbedded(); } else { wireStandalone(); }
})();
