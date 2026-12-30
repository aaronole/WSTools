/* mockUp start-up: wiring, and a quick self-check that every file was pasted completely and correctly. */
'use strict';
var EXPECTED_FILES = ['core.js', 'bookmarklet.js', 'files.js', 'app.js', 'ready.js'];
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
  $('connectStatus').textContent = 'Loading caregivers and the schedule\u2026';
  $('connectBar').style.width = '30%';
  await loadAll();
  $('connectBar').style.width = '100%';
 } catch (e) {
  state.started = false;
  $('connectProgress').classList.add('hidden');
  $('connectStatus').textContent = 'Error: ' + e.message + ' ';
  $('connectStatus').appendChild(el('button', { type: 'button', class: 'link-btn', text: 'Try again', onclick: start }));
  return;
 }
 $('connectView').classList.add('hidden');
 $('stepRoot').classList.remove('hidden');
 $('steps').classList.remove('hidden');
 $('actions').classList.remove('hidden');
 go('select');
 loadOpenInfo().then(refreshSelect).catch(function (e) { state.loadError = e.message; refreshSelect(); });
}
function wireEmbedded() {
 document.body.classList.add('embedded');
 $('setupView').classList.add('hidden');
 $('connectView').classList.remove('hidden');
 $('closeBtn').classList.remove('hidden');
 $('backBtn').addEventListener('click', goBack);
 $('nextBtn').addEventListener('click', goNext);
 $('closeBtn').addEventListener('click', function () {
  if (state.picked.length && state.step !== 'select' && !confirm('Close mockUp? Your mock schedules will be lost (use Save key on the Ready tab to keep them).')) { return; }
  if (state.parentOrigin) { window.parent.postMessage({ type: 'mk-close' }, state.parentOrigin); }
 });
 window.addEventListener('message', function (e) {
  if (e.source !== window.parent) { return; }
  var msg = e.data || {};
  if (msg.type === 'mk-hello') {
   if (!/^https:\/\/[a-z0-9-]+\.clearcareonline\.com$/i.test(e.origin)) { return; }
   state.parentOrigin = e.origin;
   state.wellskyOrigin = e.origin;
   state.bmVersion = Number(msg.version) || 1;
   state.connected = true;
   start();
   return;
  }
  if (e.origin !== state.parentOrigin) { return; }
  if (msg.type === 'mk-response') {
   var handler = pendingReqs[msg.id];
   if (handler) { handler(msg); }
  }
 });
 window.parent.postMessage({ type: 'mk-ready' }, '*');
 setTimeout(function () {
  if (!state.connected) {
   $('connectStatus').textContent = 'Could not connect to WellSky. Close this window and click the mockUp bookmark again from a WellSky page.';
  }
 }, 6000);
}
async function selfCheck() {
 var bad = [];
 function eq(name, got, want) { if (JSON.stringify(got) !== JSON.stringify(want)) { bad.push(name + ' (got ' + JSON.stringify(got) + ')'); } }
 EXPECTED_FILES.forEach(function (f) { if (MK_LOADED.indexOf(f) < 0) { bad.push(f + ' did not load'); } });
 if (bad.length) { return bad; }
 try {
  eq('parseEvt', parseEvt('2026-12-28 10:15:00-0700'), { iso: '2026-12-28', min: 615 });
  eq('evtTimes', evtTimes('2026-12-28 10:15:00-0700', '2026-12-28 11:15:00-0700'), { start: 615, end: 675 });
  eq('fmt12', [fmt12(765), fmtShort(540), fmtShort(555)], ['12:45 PM', '9a', '9:15a']);
  eq('mdyToIso', [mdyToIso('01/02/2027'), isoAddDays('2026-12-27', 6)], ['2027-01-02', '2027-01-02']);
  eq('personNames', personNames('Last, First').short, 'First L.');
  eq('regionsFromTags', regionsFromTags(['Cache/Box Elder Counties', 'Utah County']), ['Weber/Davis/Logan', 'Utah County']);
  eq('weekPath', weekPath(2), '/dashboard/live/weekly/?weeks=2&reloading=true');
  eq('hoursOf', [hoursOf(540, 570), hoursOf(540, 630)], [1, 1.5]);
  var fit = fitDay([{ id: 'a', anchor: { start: 600, end: 660 }, os: 600, oe: 660, g: 15 }, { id: 'x', anchor: null, os: 900, oe: 960, g: 15 }, { id: 'b', anchor: { start: 840, end: 900 }, os: 840, oe: 900, g: 15 }]);
  eq('fitDay', fit.x, { start: 765, end: 825 });
  eq('parseBubble', parseBubble(JSON.stringify({ shift_id: 5, repeats: true, parent_shift_id: null, bubble_html: '<p>Schedule: Repeats weekly on starting on Jan 04, 2027 until Feb 19, 2027 from 09:30 AM</p>' }), '5'), { repeats: true, parent: '', every: 'weekly', until: '2027-02-19' });
  eq('parseBubble other id', parseBubble(JSON.stringify({ shift_id: 6, repeats: false }), '5'), null);
  eq('bubblePath', bubblePath({ eventId: '5', rs: '2027-01-11 09:30:00-0700', re: '2027-01-11 10:30:00-0700' }), '/dashboard/bubble/?id=5&type=shift&start=2027-01-11%2009%3A30%3A00-0700&end=2027-01-11%2010%3A30%3A00-0700&view_by=caregiver');
  eq('uniqueId', [uniqueId({}, 'o', '5', '2027-01-11'), uniqueId({ o5: 1 }, 'o', '5', '2027-01-13')], ['o5', 'o5-20270113']);
  eq('crc32', crc32(utf8('123456789')), 0xCBF43926);
  eq('pdf header', String.fromCharCode.apply(null, buildPdf([{ name: 'T', week: 'W', totalText: 'x', days: [0, 1, 2, 3, 4, 5, 6].map(function () { return { label: 'd', items: [] }; }) }]).slice(0, 8)), '%PDF-1.4');
  eq('time cells', [parseTimeCell('1:00 PM'), parseTimeCell('12:15 AM'), parseDateCell('2026-12-28')], [780, 15, '2026-12-28']);
  var back1 = await readXlsx(buildXlsx([{ name: 'S', rows: [[{ v: 'Day', s: 1 }, 'a & b'], [1.5, 'x']], widths: [10, 10], freezeRow: 1 }]).buffer);
  eq('xlsx round trip', back1[0].rows, [['Day', 'a & b'], [1.5, 'x']]);
 } catch (e) { bad.push('a check crashed: ' + e.message); }
 return bad;
}
function showCheckBanner(bad) {
 var box = el('div', { class: 'notice', role: 'alert' }, [
  el('strong', { text: 'mockUp found a problem with its own files: ' }),
  bad.join('; ') + '. A file was probably cut off or has a typo from copying. Re-paste the file(s) named above, or tell Aaron\u2019s assistant exactly what this says.'
 ]);
 var main = $('main');
 main.insertBefore(box, main.firstChild);
}
document.addEventListener('pointermove', onPointerMove);
document.addEventListener('pointerup', onPointerUp);
document.addEventListener('pointercancel', onPointerCancel);
document.addEventListener('keydown', onDragKey, true);
if (EMBEDDED) { wireEmbedded(); } else { wireStandalone(); }
window.MK_READY = true;
selfCheck().then(function (bad) { window.MK_CHECK = bad; if (bad.length) { showCheckBanner(bad); } });
MK_LOADED.push('main.js');
