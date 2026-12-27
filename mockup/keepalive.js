/* MockUp: keeps the WellSky login alive while MockUp is open, even when its tab is in the background.
 WellSky logs you out after 30 idle minutes (a warning shows at 25). Two things stop that clock:
  1. Ordinary requests to WellSky. MockUp makes one small read (a client page) whenever nothing else has run for 10 minutes.
  2. Activity on the WellSky page itself. Clicks inside MockUp happen in a frame and never reach that page, so MockUp tells
     the bookmarklet (mk-activity), which resets WellSky's own idle clock. Needs bookmarklet version 4; an older bookmark
     still gets the 10-minute reads.
 A bare "ping" does not count, which is why this uses real reads. */
'use strict';
var KA_MS = 600000;
var KA_RETRY_MS = 60000;
var KA_TELL_MS = 30000;
var kaTimer = null;
var kaLastOk = Date.now();
var kaLastTell = 0;
var kaRunning = false;
function kaOk(r) { return !!r && (r.status === 200 || !!(r.data && r.data.status === 200)); }
var kaBridge0 = bridge;
bridge = function (payload, timeoutMs) {
 return kaBridge0(payload, timeoutMs).then(function (r) {
  if (kaOk(r)) { kaLastOk = Date.now(); }
  return r;
 });
};
function kaTell(note) {
 try {
  if (state.parentOrigin) { window.parent.postMessage({ type: 'mk-activity', note: note }, state.parentOrigin); }
 } catch (e) { }
}
function kaReady() { return EMBEDDED && !!state.parentOrigin && !!state.week && Object.keys(state.clients).length > 0; }
async function kaRun(why) {
 if (kaRunning) { return; }
 kaRunning = true;
 var note = why;
 try {
  var id = Object.keys(state.clients)[0];
  var r = await kaBridge0({ type: 'mk-client', client: id }, 45000);
  if (kaOk(r)) { kaLastOk = Date.now(); note += ' read ok'; } else { note += ' read failed'; }
 } catch (e) {
  note += ' read failed ' + String((e && e.message) || e).slice(0, 30);
 }
 kaTell(note);
 kaRunning = false;
}
function kaSchedule(ms) {
 clearTimeout(kaTimer);
 kaTimer = setTimeout(kaTick, Math.max(5000, ms));
}
async function kaTick() {
 kaTimer = null;
 var wait = KA_RETRY_MS;
 if (kaReady()) {
  if (Date.now() - kaLastOk >= KA_MS - 1000) { await kaRun('timer'); }
  wait = kaLastOk + KA_MS - Date.now();
  if (wait <= 0) { wait = KA_RETRY_MS; }
 }
 kaSchedule(wait);
}
function kaUser() {
 var now = Date.now();
 if (now - kaLastTell < KA_TELL_MS) { return; }
 kaLastTell = now;
 kaTell('user');
}
function kaVisible() {
 if (document.hidden) { return; }
 kaTell('tab visible');
 if (kaReady() && Date.now() - kaLastOk >= KA_MS) { clearTimeout(kaTimer); kaTick(); }
}
if (EMBEDDED) {
 ['pointerdown', 'pointermove', 'keydown', 'wheel', 'scroll', 'touchstart'].forEach(function (n) {
  document.addEventListener(n, kaUser, { capture: true, passive: true });
 });
 document.addEventListener('visibilitychange', kaVisible);
 kaSchedule(KA_RETRY_MS);
}
(function () {
 var bad = [];
 if (!kaOk({ status: 200 }) || !kaOk({ data: { status: 200 } }) || kaOk({ status: 500 }) || kaOk({ data: { status: 404 } }) || kaOk(null)) { bad.push('keepalive.js check'); }
 if (typeof kaBridge0 !== 'function' || bridge === kaBridge0) { bad.push('keepalive.js wrapper'); }
 if (bad.length && typeof mkBanner === 'function') { mkBanner(bad); }
})();
MK_LOADED.push('keepalive.js');
