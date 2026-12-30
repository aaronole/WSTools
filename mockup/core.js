/* mockUp core: settings, state, helpers, WellSky data loading, repeating-shift details, schedule fitting. */
'use strict';
var MK_LOADED = window.MK_LOADED = window.MK_LOADED || [];
var DEFAULT_WELLSKY = 'https://stonebridgesouth.clearcareonline.com';
var APP_URL = location.origin + location.pathname;
var EMBEDDED = new URLSearchParams(location.search).get('embed') === '1';
var BOOKMARK_VERSION = 2;
var BM_REC = 4;
var POOL_SIZE = 6;
var HOURS_LIMIT = 38;
var MIN_HOURS = 1;
var GAP_UTAH_ONLY = 15;
var GAP_OTHER = 30;
var EDIT_FIRST = 4 * 60;
var EDIT_LAST = 23 * 60 + 45;
var REGIONS = ['Utah County', 'Salt Lake County', 'Weber/Davis/Logan'];
var WEEK_OPTIONS = [{ n: 0, name: 'This week' }, { n: 1, name: 'Next week' }, { n: 2, name: 'Two weeks out' }];
var DEFAULT_WEEKS = 1;
var ONGOING_WEEKS = 1;
var HIDDEN_FROM_LIST = ['Arya Caregiver'];
var LIST_COLS = ['caregiver', 'rating', 'email', 'mobile', 'location', 'home', 'city', 'work', 'job', 'clients',
 'eligible-to-rehire', 'deactivation-reason', 'care-manager', 'profile-id', 'careacademy-status'];
var DOW = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
var MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
var STEPS = ['select', 'build', 'review', 'ready'];
var STEP_LABELS = { select: 'Select', build: 'Build', review: 'Review', ready: 'Ready' };
var KEY_TITLE = 'mockUp key';
var $ = function (id) { return document.getElementById(id); };
var state = {
 parentOrigin: null, wellskyOrigin: DEFAULT_WELLSKY, bmVersion: 0, connected: false, started: false, loadError: '',
 weeks: DEFAULT_WEEKS, ongoing: false, caregivers: [], cgById: {}, week: null,
 existingByCg: {}, shiftById: {}, opens: [], clients: {}, info: {}, infoBusy: {}, infoDone: 0, infoTotal: 0,
 rec: {}, recBusy: {}, recDone: 0, recTotal: 0, gen: 0, splits: {}, openKind: 'all', cgKind: 'all',
 dataReady: false, step: 'select', picked: [], plan: {}, edits: {}, gone: {}, keyReport: null, keyMsg: '',
 area: REGIONS[0], multi: false, activeCg: null, editing: null, flash: '', scroll: {}
};
var ui = {};
var dragging = null;
var drag = null;
var dropState = null;
var refreshPending = false;
var suppressClick = false;
function clean(s) { return String(s == null ? '' : s).replace(/\s+/g, ' ').trim(); }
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
   else if (k === 'checked' || k === 'disabled' || k === 'value' || k === 'selected') { n[k] = v; }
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
  document.body.appendChild(ta);
  ta.select();
  var ok = false;
  try { ok = document.execCommand('copy'); } catch (e2) { ok = false; }
  ta.remove();
  return ok;
 }
}
function nameKey(s) {
 return String(s || '').toLowerCase().replace(/[^a-z0-9 ]/g, ' ').split(/\s+/).filter(Boolean).sort().join(' ');
}
var HIDDEN_KEYS = HIDDEN_FROM_LIST.map(nameKey);
function downloadBytes(bytes, filename, mime) {
 var url = URL.createObjectURL(new Blob([bytes], { type: mime }));
 var a = el('a', { href: url, download: filename });
 document.body.appendChild(a);
 a.click();
 a.remove();
 setTimeout(function () { URL.revokeObjectURL(url); }, 60000);
}
function isoParts(iso) { var p = String(iso).split('-'); return { y: +p[0], m: +p[1], d: +p[2] }; }
function dayDiff(a, b) {
 var x = isoParts(a), y = isoParts(b);
 return Math.round((Date.UTC(y.y, y.m - 1, y.d) - Date.UTC(x.y, x.m - 1, x.d)) / 86400000);
}
function isoAddDays(iso, n) {
 var p = isoParts(iso), d = new Date(Date.UTC(p.y, p.m - 1, p.d + n));
 return d.getUTCFullYear() + '-' + pad(d.getUTCMonth() + 1) + '-' + pad(d.getUTCDate());
}
function todayIso() { var d = new Date(); return d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate()); }
function mdyToIso(s) {
 var m = String(s || '').match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})/);
 return m ? m[3] + '-' + pad(+m[1]) + '-' + pad(+m[2]) : '';
}
function monthDay(iso) { var p = isoParts(iso); return MONTHS[p.m - 1] + ' ' + p.d; }
function monthDayYear(iso) { return monthDay(iso) + ' ' + isoParts(iso).y; }
function rangeLabel(startIso) { return monthDay(startIso) + ' \u2013 ' + monthDay(isoAddDays(startIso, 6)); }
function weekLabel(upper) {
 if (!state.week) { return ''; }
 var s = rangeLabel(state.week.dates[0]);
 return upper ? s.toUpperCase() : s;
}
function fmt12(min) {
 var m = ((min % 1440) + 1440) % 1440, h = Math.floor(m / 60);
 return (h % 12 || 12) + ':' + pad(m % 60) + ' ' + (h < 12 ? 'AM' : 'PM');
}
function fmtShort(min) {
 var m = ((min % 1440) + 1440) % 1440, h = Math.floor(m / 60);
 return (h % 12 || 12) + (m % 60 ? ':' + pad(m % 60) : '') + (h < 12 ? 'a' : 'p');
}
function rangeText(t) { return t ? fmt12(t.start) + ' \u2013 ' + fmt12(t.end) : 'Time TBD'; }
function hoursOf(s, e) {
 if (s == null || e == null || !(e > s)) { return 0; }
 return Math.max(MIN_HOURS, (e - s) / 60);
}
function fmtHrs(h) { return String(Math.round(h * 100) / 100); }
function durText(min) {
 var h = Math.floor(min / 60), m = min % 60, out = [];
 if (h) { out.push(h + ' hr'); }
 if (m) { out.push(m + ' min'); }
 return out.join(' ') || '0 min';
}
var pendingReqs = {};
var reqSeq = 0;
function bridge(payload, timeoutMs) {
 return new Promise(function (resolve, reject) {
  if (!state.parentOrigin) { reject(new Error('Not connected to WellSky.')); return; }
  var id = 'm' + (++reqSeq) + '_' + Date.now();
  var timer = setTimeout(function () {
   delete pendingReqs[id];
   reject(new Error('WellSky did not respond in time.'));
  }, timeoutMs || 90000);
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
function wsGet(path) { return bridge({ type: 'mk-request', path: path }); }
function weekPath(n) { return '/dashboard/live/weekly/?weeks=' + n + '&reloading=true'; }
function listPath() {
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
 p.append('tags_filter', '');
 p.append('employment_screening_filter', '');
 p.append('column_filters', '');
 p.append('_', String(Date.now()));
 return '/caregivers/json?' + p.toString();
}
function parseCaregiver(row) {
 var cell = htmlRoot(row.caregiver), a = cell.querySelector('a');
 var href = a ? (a.getAttribute('href') || '') : '';
 var id = (href.match(/\/caregivers\/(\d+)/) || [])[1] || '';
 var name = clean(a ? a.textContent : cell.textContent), parts = name.split(',');
 var display = parts.length > 1 ? clean(parts.slice(1).join(',')) + ' ' + clean(parts[0]) : name;
 return { id: id, name: name, display: display };
}
async function loadCaregivers() {
 var r = await wsGet(listPath()), j = parseJSON(r.text);
 if (r.status !== 200 || !j || !Array.isArray(j.aaData)) {
  throw new Error('WellSky did not return the caregiver list (HTTP ' + r.status + '). Are you still logged in?');
 }
 var list = j.aaData.map(parseCaregiver).filter(function (c) {
  return /^\d+$/.test(c.id) && HIDDEN_KEYS.indexOf(nameKey(c.name)) < 0;
 });
 list.sort(function (x, y) { return x.name.localeCompare(y.name); });
 var by = {};
 list.forEach(function (c) { by[c.id] = c; });
 return { list: list, by: by };
}
function personNames(raw) {
 var parts = clean(raw).split(','), last = clean(parts[0]), first = clean(parts.slice(1).join(','));
 return {
  name: first ? first + ' ' + last : last,
  short: first ? first + (last ? ' ' + last.charAt(0).toUpperCase() + '.' : '') : last
 };
}
function parseEvt(s) {
 var m = String(s || '').match(/^(\d{4})-(\d{2})-(\d{2})(?: |T)(\d{2}):(\d{2})/);
 return m ? { iso: m[1] + '-' + m[2] + '-' + m[3], min: Number(m[4]) * 60 + Number(m[5]) } : null;
}
function evtTimes(sAttr, eAttr) {
 var s = parseEvt(sAttr), e = parseEvt(eAttr);
 if (!s || !e) { return { start: null, end: null }; }
 var end = e.min + 1440 * dayDiff(s.iso, e.iso);
 if (!(end > s.min)) { return { start: null, end: null }; }
 return { start: s.min, end: end };
}
function byStart(a, b) { return (a.start == null ? 1e9 : a.start) - (b.start == null ? 1e9 : b.start); }
/* A repeating shift keeps ONE event id for every day it happens. The first day keeps the plain id (so older keys still
   match); a second day of the same id in the same week gets the date added ("o123-20270113").
   The same tile drawn twice (same id AND same start, e.g. a shift that runs past midnight) is only counted once, as before. */
function uniqueId(byId, prefix, eid, iso, rs) {
 var seen = byId.__seen || (Object.defineProperty(byId, '__seen', { value: {}, enumerable: false }), byId.__seen);
 var k = prefix + eid + '|' + rs;
 if (seen[k]) { return ''; }
 seen[k] = 1;
 var id = prefix + eid;
 if (!byId[id]) { return id; }
 id = prefix + eid + '-' + iso.replace(/-/g, '');
 return byId[id] ? '' : id;
}
/* Partial weeks: mid-week, WellSky may show only the days that are left. The plan always keeps the full Sunday-Saturday
   week; each day column is placed by its own date, and any day the page leaves out simply stays empty. */
function cellIso(td) {
 var v = String(td.getAttribute('data-start') || '');
 var ymd = v.match(/^(\d{4})-(\d{2})-(\d{2})/);
 return mdyToIso(v) || (ymd ? ymd[1] + '-' + ymd[2] + '-' + ymd[3] : '');
}
function weekColumns(row) {
 var tds = row.querySelectorAll('td.day-data'), isos = [], sunday = '';
 Array.prototype.forEach.call(tds, function (td) {
  var iso = cellIso(td);
  isos.push(iso);
  if (iso && !sunday) { var p = isoParts(iso); sunday = isoAddDays(iso, -new Date(Date.UTC(p.y, p.m - 1, p.d)).getUTCDay()); }
 });
 if (!sunday) { throw new Error('The schedule page did not show any days this tool could read (' + tds.length + ' day columns found).'); }
 var cols = isos.map(function (iso, ci) {
  if (iso) { var d = dayDiff(sunday, iso); return d >= 0 && d < 7 ? d : null; }
  return tds.length === 7 ? ci : null;
 });
 var dates = [];
 for (var i = 0; i < 7; i++) { dates.push(isoAddDays(sunday, i)); }
 return { dates: dates, cols: cols };
}
/* Open shifts = OPEN_SHIFT tiles plus CANCELLED_BY_OFFICE tiles with no caregiver (the office cancels unfilled shifts
   ahead of time). Those are marked cancelled: true; past days are skipped. Cancelled by client or caregiver stay hidden. */
function parseWeek(html) {
 var doc = new DOMParser().parseFromString(html, 'text/html');
 var rows = doc.querySelectorAll('tr.sched_row');
 if (!rows.length) { throw new Error('No clients were found on the schedule page. Make sure you are logged in to WellSky.'); }
 var wk = weekColumns(rows[0]);
 var dates = wk.dates, today = todayIso();
 var out = { dates: dates, existing: {}, byId: {}, opens: [], clients: {} };
 Array.prototype.forEach.call(rows, function (row) {
  var cid = row.getAttribute('data-client-id') || '';
  var a = row.querySelector('.person-name a'), nm = personNames(a ? a.textContent : '');
  out.clients[cid] = { id: cid, name: nm.name, short: nm.short };
  Array.prototype.forEach.call(row.querySelectorAll('td.day-data'), function (td, ci) {
   var di = wk.cols[ci];
   if (di == null) { return; }
   Array.prototype.forEach.call(td.querySelectorAll('._event'), function (ev) {
    var cl = ' ' + ev.className + ' ';
    var eid = ev.getAttribute('data-event-id') || '';
    if (!/^\d+$/.test(eid)) { return; }
    var cgLink = ev.querySelector('a.name[href*="/caregivers/"]');
    var cg = cgLink ? ((cgLink.getAttribute('href') || '').match(/\/caregivers\/(\d+)/) || [])[1] : '';
    var byOffice = cl.indexOf(' CANCELLED_BY_OFFICE ') > -1 && !cg;
    if (/ CANCELLED/.test(cl) && !byOffice) { return; }
    if (byOffice && dates[di] < today) { return; }
    var rs = ev.getAttribute('data-start') || '', re = ev.getAttribute('data-end') || '';
    var t = evtTimes(rs, re);
    if (cl.indexOf(' OPEN_SHIFT ') > -1 || byOffice) {
     var oid = uniqueId(out.byId, 'o', eid, dates[di], rs);
     if (!oid) { return; }
     var o = { id: oid, kind: 'open', eventId: eid, date: dates[di], di: di, start: t.start, end: t.end, rs: rs, re: re, clientId: cid, visit: 1, visits: 1, cancelled: byOffice };
     out.byId[oid] = o;
     out.opens.push(o);
    } else if (cg) {
     var sid = uniqueId(out.byId, 'e', eid, dates[di], rs);
     if (!sid) { return; }
     var s = { id: sid, kind: 'existing', eventId: eid, cg: cg, date: dates[di], di: di, start: t.start, end: t.end, rs: rs, re: re, clientId: cid };
     out.byId[sid] = s;
     (out.existing[cg] = out.existing[cg] || []).push(s);
    }
   });
  });
 });
 var groups = {};
 out.opens.forEach(function (o) { var k = o.clientId + '|' + o.date; (groups[k] = groups[k] || []).push(o); });
 Object.keys(groups).forEach(function (k) {
  var g = groups[k].slice().sort(byStart);
  g.forEach(function (o, i) { o.visit = i + 1; o.visits = g.length; });
 });
 return out;
}
async function loadWeek() {
 var r = await wsGet(weekPath(state.weeks));
 if (r.status !== 200 || String(r.text).indexOf('sched_row') < 0) {
  throw new Error('WellSky did not return that week\u2019s schedule (HTTP ' + r.status + '). Are you still logged in?');
 }
 return parseWeek(r.text);
}
function regionsFromTags(tags) {
 var out = [];
 (tags || []).forEach(function (t) {
  var r = null;
  if (/utah county/i.test(t)) { r = REGIONS[0]; }
  else if (/salt lake/i.test(t)) { r = REGIONS[1]; }
  else if (/weber|davis|cache|box elder|logan/i.test(t)) { r = REGIONS[2]; }
  if (r && out.indexOf(r) < 0) { out.push(r); }
 });
 return out;
}
function infoOf(cid) { return state.info[cid] || { regions: [], city: '', pending: true }; }
async function fetchInfo(cid) {
 for (var attempt = 0; attempt < 2; attempt++) {
  try {
   var r = await bridge({ type: 'mk-client', client: cid }, 45000), d = r.data || {};
   if (d.status === 200) { return { regions: regionsFromTags(d.tags), city: clean(d.city), tags: d.tags || [], failed: false }; }
  } catch (e) { /* try again */ }
  await sleep(600);
 }
 return { regions: [], city: '', failed: true };
}
async function ensureInfo(ids, onProgress) {
 var todo = ids.filter(function (id) { return id && !state.info[id] && !state.infoBusy[id]; });
 todo = todo.filter(function (id, i) { return todo.indexOf(id) === i; });
 if (!todo.length) { return; }
 todo.forEach(function (id) { state.infoBusy[id] = true; });
 await pool(todo, POOL_SIZE, async function (id) {
  state.info[id] = await fetchInfo(id);
  delete state.infoBusy[id];
  if (onProgress) { onProgress(); }
 });
}
/* ---------- Repeating shifts ----------
   WellSky's shift pop-up (the same one the weekly page opens) says whether a shift repeats:
   GET /dashboard/bubble/?id=EVENT&type=shift&start=DATA-START&end=DATA-END&view_by=caregiver
   -> JSON with shift_id, repeats (true = part of a series), parent_shift_id (set on a day split off a series) and
   bubble_html ("Repeats weekly ... until Feb 19, 2027"). Read-only; needs bookmark version 4. */
function recOk() { return state.bmVersion >= BM_REC; }
function recOf(s) { return s ? (state.rec[s.id] || null) : null; }
function isOng(s) { var r = recOf(s); return !!(r && r.repeats); }
function bubblePath(s) {
 return '/dashboard/bubble/?id=' + s.eventId + '&type=shift&start=' + encodeURIComponent(s.rs) + '&end=' + encodeURIComponent(s.re) + '&view_by=caregiver';
}
function monIso(mon, d, y) { var i = MONTHS.indexOf(mon); return i < 0 ? '' : y + '-' + pad(i + 1) + '-' + pad(Number(d)); }
function parseBubble(text, eventId) {
 var j = parseJSON(text);
 if (!j || typeof j !== 'object' || String(j.shift_id) !== String(eventId) || typeof j.repeats !== 'boolean') { return null; }
 var t = typeof j.bubble_html === 'string' ? clean(htmlRoot(j.bubble_html).textContent) : '';
 var ev = t.match(/Repeats\s+([a-z]+)/i), un = t.match(/until\s+([A-Z][a-z]{2})[a-z]*\.?\s+(\d{1,2}),\s+(\d{4})/);
 return { repeats: j.repeats, parent: j.parent_shift_id ? String(j.parent_shift_id) : '', every: ev ? ev[1].toLowerCase() : '', until: un ? monIso(un[1], un[2], un[3]) : '' };
}
function repText(s) {
 var r = recOf(s);
 if (!r || !r.repeats) { return ''; }
 var every = r.every === 'daily' ? 'Every day' : (r.every === 'monthly' ? 'Every month' : 'Every week');
 return every + (r.until ? ' until ' + monthDay(r.until) : '');
}
async function loadRec(list, onProgress) {
 if (!recOk()) { return; }
 var gen = state.gen;
 var todo = (list || []).filter(function (s) { return s && s.rs && s.re && !state.rec[s.id] && !state.recBusy[s.id]; });
 if (!todo.length) { return; }
 todo.forEach(function (s) { state.recBusy[s.id] = true; });
 state.recTotal += todo.length;
 await pool(todo, POOL_SIZE, async function (s) {
  var got = null;
  for (var a = 0; a < 2 && !got; a++) {
   try {
    var r = await wsGet(bubblePath(s));
    if (r.status === 200) { got = parseBubble(r.text, s.eventId); }
   } catch (e) { got = null; }
   if (!got && a === 0) { await sleep(500); }
  }
  if (gen !== state.gen) { return; }
  state.rec[s.id] = got || { failed: true };
  delete state.recBusy[s.id];
  state.recDone++;
  if (onProgress) { onProgress(); }
 });
}
var recProgress = (function () {
 var t = null;
 return function () {
  clearTimeout(t);
  t = setTimeout(function () { if (typeof refreshView === 'function') { refreshView(); } }, 300);
 };
})();
function recStatus() {
 if (!recOk()) { return ''; }
 if (state.recDone < state.recTotal) { return ' Checking which shifts repeat: ' + state.recDone + ' of ' + state.recTotal + '.'; }
 return state.recTotal ? ' Repeating (ongoing) shifts are marked in purple.' : '';
}
function openClientIds() {
 var seen = {};
 state.opens.forEach(function (o) { seen[o.clientId] = 1; });
 return Object.keys(seen);
}
function pickedExistingClientIds() {
 var seen = {};
 state.picked.forEach(function (cg) { (state.existingByCg[cg] || []).forEach(function (s) { seen[s.clientId] = 1; }); });
 return Object.keys(seen);
}
function pickedExistingShifts() {
 var out = [];
 state.picked.forEach(function (cg) { out = out.concat(state.existingByCg[cg] || []); });
 return out;
}
function clearMocks() {
 state.plan = {};
 state.edits = {};
 state.gone = {};
 state.keyReport = null;
}
async function loadAll() {
 state.dataReady = false;
 state.loadError = '';
 var res = await Promise.all([loadCaregivers(), loadWeek()]);
 state.caregivers = res[0].list;
 state.cgById = res[0].by;
 var wk = res[1];
 state.gen++;
 state.week = { dates: wk.dates };
 state.existingByCg = wk.existing;
 state.shiftById = wk.byId;
 state.opens = wk.opens;
 state.clients = wk.clients;
 state.picked = state.picked.filter(function (id) { return state.cgById[id]; });
 clearMocks();
 state.info = {};
 state.infoBusy = {};
 state.infoDone = 0;
 state.infoTotal = openClientIds().length;
 state.rec = {};
 state.recBusy = {};
 state.recDone = 0;
 state.recTotal = 0;
 state.splits = {};
}
async function loadOpenInfo() {
 var ids = openClientIds();
 state.infoDone = 0;
 state.infoTotal = ids.length;
 loadRec(state.opens, recProgress);
 await ensureInfo(ids, function () { state.infoDone++; if (state.step === 'select') { refreshSelect(); } });
 state.dataReady = true;
}
function shiftOf(id) { return state.shiftById[id]; }
function cgName(id) { var c = state.cgById[id]; return c ? c.display : 'caregiver'; }
function cgShort(id) {
 var c = state.cgById[id];
 if (!c) { return 'caregiver'; }
 var p = c.name.split(',');
 if (p.length < 2) { return c.name; }
 var first = clean(p.slice(1).join(',')), last = clean(p[0]);
 return first + (last ? ' ' + last.charAt(0).toUpperCase() : '');
}
function clientShort(cid) { var c = state.clients[cid]; return c ? c.short : ''; }
function ensurePlan(cg) {
 if (state.plan[cg]) { return; }
 var days = [[], [], [], [], [], [], []];
 (state.existingByCg[cg] || []).slice().sort(byStart).forEach(function (s) { days[s.di].push(s.id); });
 state.plan[cg] = days;
}
function planHas(cg, id) { ensurePlan(cg); return state.plan[cg].some(function (d) { return d.indexOf(id) > -1; }); }
function findInPlan(cg, id) {
 ensurePlan(cg);
 for (var d = 0; d < 7; d++) {
  var i = state.plan[cg][d].indexOf(id);
  if (i > -1) { return { di: d, idx: i }; }
 }
 return null;
}
function addCount(id) {
 var n = 0;
 state.picked.forEach(function (cg) { if (planHas(cg, id)) { n++; } });
 return n;
}
function addedCount(cg) {
 ensurePlan(cg);
 var n = 0;
 state.plan[cg].forEach(function (d) { d.forEach(function (id) { if (shiftOf(id).kind === 'open') { n++; } }); });
 return n;
}
function goneFor(cg) { return state.gone[cg] || []; }
function goneCount() {
 var n = 0;
 state.picked.forEach(function (cg) { n += goneFor(cg).length; });
 return n;
}
function hasMocks() {
 return state.picked.some(function (cg) {
  return (state.plan[cg] && addedCount(cg) > 0) || (state.edits[cg] && Object.keys(state.edits[cg]).length > 0) || goneFor(cg).length > 0;
 });
}
function flash(msg) {
 state.flash = msg;
 if (state.step === 'build') { renderOpenFoot(); }
 setTimeout(function () {
  if (state.flash === msg) { state.flash = ''; if (state.step === 'build') { renderOpenFoot(); } }
 }, 3500);
}
function addShift(cg, id, di, idx) {
 ensurePlan(cg);
 if (planHas(cg, id)) { flash('Already on ' + cgName(cg) + '\u2019s schedule.'); return false; }
 var list = state.plan[cg][di];
 if (idx == null || idx > list.length) { idx = list.length; }
 list.splice(idx, 0, id);
 return true;
}
function removeShift(cg, id) {
 var f = findInPlan(cg, id);
 if (f) { state.plan[cg][f.di].splice(f.idx, 1); }
}
function moveShift(cg, id, di, idx) {
 var f = findInPlan(cg, id);
 if (!f) { return; }
 state.plan[cg][f.di].splice(f.idx, 1);
 state.plan[cg][di].splice(Math.max(0, Math.min(idx, state.plan[cg][di].length)), 0, id);
}
function cgHours(cg) {
 ensurePlan(cg);
 var sched = 0, added = 0;
 state.plan[cg].forEach(function (d) {
  d.forEach(function (id) {
   var s = shiftOf(id), h = hoursOf(s.start, s.end);
   if (s.kind === 'existing') { sched += h; } else { added += h; }
  });
 });
 return { sched: sched, added: added, total: sched + added };
}
function gapFor(regions) { return (regions.length === 1 && regions[0] === REGIONS[0]) ? GAP_UTAH_ONLY : GAP_OTHER; }
function fitRun(run, lo, hi) {
 var n = run.length, lens = run.map(function (r) { return r.oe - r.os; });
 function between(i) { return Math.max(run[i].g, run[i + 1].g); }
 var total = 0, i;
 for (i = 0; i < n; i++) { total += lens[i]; }
 for (i = 0; i < n - 1; i++) { total += between(i); }
 function lay(start) {
  var out = [], cur = start;
  for (var k = 0; k < n; k++) {
   out.push({ start: cur, end: cur + lens[k] });
   if (k < n - 1) { cur = cur + lens[k] + between(k); }
  }
  return out;
 }
 var out2, k2, s, e;
 if (lo != null && hi != null) {
  var early = lo + run[0].g, lateEnd = hi - run[n - 1].g;
  if (total > lateEnd - early) { return null; }
  var dl = Math.abs(run[0].os - lo), dr = Math.abs(hi - run[n - 1].os);
  return lay(dl <= dr ? early : lateEnd - total);
 }
 if (hi != null) {
  out2 = new Array(n);
  var limit = hi - run[n - 1].g;
  for (k2 = n - 1; k2 >= 0; k2--) {
   e = Math.min(run[k2].oe, limit);
   s = e - lens[k2];
   out2[k2] = { start: s, end: e };
   if (k2 > 0) { limit = s - between(k2 - 1); }
  }
  return out2[0].start < 0 ? null : out2;
 }
 out2 = [];
 var cur2 = lo != null ? Math.max(run[0].os, lo + run[0].g) : run[0].os;
 for (k2 = 0; k2 < n; k2++) {
  s = k2 === 0 ? cur2 : Math.max(run[k2].os, out2[k2 - 1].end + between(k2 - 1));
  out2.push({ start: s, end: s + lens[k2] });
 }
 return out2[n - 1].end > 1440 ? null : out2;
}
function fitDay(items) {
 var res = {}, seq = [];
 items.forEach(function (it) {
  if (it.anchor) { res[it.id] = it.anchor; seq.push({ fixed: it }); }
  else if (it.os == null || it.oe == null || !(it.oe > it.os)) { res[it.id] = null; }
  else { seq.push({ auto: it }); }
 });
 var i = 0, lo = null;
 while (i < seq.length) {
  if (seq[i].fixed) { lo = seq[i].fixed.anchor.end; i++; continue; }
  var run = [];
  while (i < seq.length && seq[i].auto) { run.push(seq[i].auto); i++; }
  var hi = i < seq.length ? seq[i].fixed.anchor.start : null;
  var out = fitRun(run, lo, hi);
  run.forEach(function (it, k) { res[it.id] = out ? out[k] : null; });
 }
 return res;
}
function getEdit(cg, id) { return state.edits[cg] && state.edits[cg][id] ? state.edits[cg][id] : null; }
function setEdit(cg, id) {
 state.edits[cg] = state.edits[cg] || {};
 state.edits[cg][id] = state.edits[cg][id] || { time: null, hp: false, ong: false };
 return state.edits[cg][id];
}
function tidyEdit(cg, id) {
 var e = getEdit(cg, id);
 if (e && !e.time && !e.hp && !e.ong) { delete state.edits[cg][id]; }
}
/* An added shift is "ongoing" (the caregiver takes the whole series from that day on) when WellSky says it repeats AND
   either mockUp is in Ongoing mode or "Add ongoing" was ticked on Review. Otherwise only that one day is assigned. */
function wantsOngoing(cg, id) {
 var s = shiftOf(id);
 if (!s || s.kind !== 'open' || !isOng(s) || !recOk()) { return false; }
 if (state.ongoing) { return true; }
 var e = getEdit(cg, id);
 return !!(e && e.ong);
}
function derive(cg) {
 ensurePlan(cg);
 var days = [];
 for (var di = 0; di < 7; di++) {
  var ids = state.plan[cg][di];
  var fitItems = ids.map(function (id) {
   var s = shiftOf(id), ed = getEdit(cg, id), anchor = null;
   if (ed && ed.time) { anchor = ed.time; }
   else if (s.kind === 'existing' && s.start != null) { anchor = { start: s.start, end: s.end }; }
   return { id: id, anchor: anchor, os: s.start, oe: s.end, g: gapFor(infoOf(s.clientId).regions) };
  });
  var times = fitDay(fitItems);
  var rows = ids.map(function (id, pos) {
   var s = shiftOf(id), ed = getEdit(cg, id);
   return { id: id, shift: s, pos: pos, time: times[id] || null, edited: !!(ed && ed.time), hp: !!(ed && ed.hp && s.kind === 'open'), ong: wantsOngoing(cg, id), rec: isOng(s) };
  });
  var timed = rows.filter(function (r) { return r.time; }).sort(function (a, b) { return (a.time.start - b.time.start) || (a.pos - b.pos); });
  rows.filter(function (r) { return !r.time; }).forEach(function (r) { timed.splice(Math.min(r.pos, timed.length), 0, r); });
  days.push(timed);
 }
 return days;
}
function missingTimes(cg) {
 var n = 0;
 derive(cg).forEach(function (d) { d.forEach(function (r) { if (r.shift.kind === 'open' && !r.time) { n++; } }); });
 return n;
}
MK_LOADED.push('core.js');
