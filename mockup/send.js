/* mockUp: Send to caregiver. Uploads the schedule PDF to the caregiver's Files in WellSky, then prepares a text for you to check and confirm. Also holds the shared action buttons on the Ready tab. */
'use strict';
var MK_BM_WRITE = 3;
var SD_LIMIT = 400;
var SD_REPLY_TO = ['35421257', '35235568', '35776502', '36441945', '39070594', '38313786', '38152006'];
var MK_ACTIONS = [];
var sdSt = {};
var sdProfiles = null;
function mkNeed(cond, message) { if (!cond) { throw new Error(message); } }
function mkBmOk() { return state.bmVersion >= MK_BM_WRITE; }
function mkBox(actId, cg) {
 return document.querySelector('.mk-act-box[data-act="' + actId + '"][data-cg="' + cg + '"]');
}
function mkBanner(list) {
 var main = $('main');
 if (!main) { return; }
 main.insertBefore(el('div', { class: 'notice', role: 'alert' }, [
  el('strong', { text: 'mockUp found a problem with its own files: ' }),
  list.join('; ') + '. A file was probably cut off or has a typo from copying. Re-paste the file(s) named above.'
 ]), main.firstChild);
}
function mkLogBox(lines) {
 return el('pre', { class: 'mk-act-log', text: lines.join('\n') });
}
function mkCopyBtn(getText) {
 var b = el('button', { type: 'button', class: 'btn btn-ghost btn-sm', text: 'Copy log' });
 b.addEventListener('click', async function () {
  var ok = await copyText(getText());
  b.textContent = ok ? 'Copied' : 'Could not copy';
  setTimeout(function () { b.textContent = 'Copy log'; }, 2000);
 });
 return b;
}
var mkRenderReady0 = renderReady;
renderReady = function () {
 mkRenderReady0();
 if (!ui.sendRoot) { return; }
 var cards = ui.sendRoot.querySelectorAll('.mk-sendcard');
 state.picked.forEach(function (cg, i) { if (cards[i]) { mkAttach(cards[i], cg); } });
};
function mkAttach(card, cg) {
 var top = card.querySelector('.mk-send-top');
 if (!top) { return; }
 var panels = el('div', { class: 'mk-act-panels' });
 MK_ACTIONS.forEach(function (a) {
  var why = !mkBmOk() ? 'Delete your mockUp bookmark and drag the new mockUp button from the WSTools home page. This needs the newer bookmark.' : a.why(cg);
  top.appendChild(el('button', {
   type: 'button', class: 'btn btn-primary mk-act-btn', 'data-act': a.id, text: a.label,
   disabled: !!why, title: why || '', onclick: function () { a.open(cg); }
  }));
  panels.appendChild(el('div', { class: 'mk-act-box hidden', 'data-act': a.id, 'data-cg': cg }));
 });
 top.insertAdjacentElement('afterend', panels);
 MK_ACTIONS.forEach(function (a) { a.draw(cg); });
}
function sdGet(cg) {
 return sdSt[cg] || (sdSt[cg] = { phase: 'idle', log: [], subject: '', message: '', defSubject: '', defMessage: '', busy: false, upload: null, error: '', where: '', uncertain: false });
}
function sdLog(s, line) { s.log.push(new Date().toLocaleTimeString() + '  ' + line); }
function sdSafeName(str) {
 return String(str || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/[^\w .\-()]/g, '').replace(/\s+/g, ' ').trim();
}
function sdFileName(cg) {
 var d = state.week.dates;
 var base = sdSafeName(cgName(cg)).slice(0, 60) || 'Caregiver';
 return base + (state.ongoing ? ' ongoing schedule from ' + monthDay(d[0]) : ' schedule ' + monthDay(d[0]) + ' - ' + monthDay(d[6])) + '.pdf';
}
function sdFirst(cg) {
 var c = state.cgById[cg], p = c ? c.name.split(',') : [];
 return p.length > 1 ? clean(p.slice(1).join(',')).split(' ')[0] : (c ? c.name : '');
}
function sdLen(subject, message) {
 var s = String(subject).trim(), m = String(message).trim();
 return (s ? s.length + 2 : 0) + m.length;
}
function sdRange() { return rangeLabel(state.week.dates[0]).replace(' \u2013 ', ' - '); }
function sdWeekWords() {
 return state.weeks === 0 ? 'this week' : (state.weeks === 1 ? 'next week' : 'the week of ' + sdRange());
}
function sdDefaults(cg, s) {
 var subject, message;
 if (state.ongoing) {
  subject = 'Ongoing Schedule from ' + monthDay(state.week.dates[0]);
  message = 'Hey ' + sdFirst(cg) + '! Here\'s a potential ongoing schedule (the purple shifts repeat every week) starting ' + sdWeekWords() + ', can you take a look and let us know if you\'d be able to help these patients?';
 } else {
  subject = 'Mock Schedule ' + sdRange();
  message = 'Hey ' + sdFirst(cg) + '! Here\'s a potential schedule for ' + sdWeekWords() + ', can you take a look and let us know if you\'d be able to help these patients?';
  if (scheduleModel(cg).ong) { message += ' The purple shifts would be ongoing (every week).'; }
 }
 if (!s.subject || s.subject === s.defSubject) { s.subject = subject; }
 if (!s.message || s.message === s.defMessage) { s.message = message; }
 s.defSubject = subject;
 s.defMessage = message;
}
async function sdProfile(cg) {
 if (!sdProfiles) {
  var r = await wsGet(listPath()), j = parseJSON(r.text);
  mkNeed(r.status === 200 && j && Array.isArray(j.aaData), 'WellSky did not return the caregiver list (HTTP ' + r.status + ').');
  var map = {};
  j.aaData.forEach(function (row) {
   var cell = htmlRoot(row.caregiver), a = cell.querySelector('a');
   var id = ((a ? a.getAttribute('href') || '' : '').match(/\/caregivers\/(\d+)/) || [])[1];
   var pid = String(row['profile-id'] || (a && a.getAttribute('data-profile_id')) || '');
   var mobile = String(row.mobile || '');
   if (id && /^\d+$/.test(pid)) { map[id] = { pid: pid, textable: /send-email/.test(mobile), mobile: clean(htmlRoot(mobile).textContent) }; }
  });
  sdProfiles = map;
 }
 return sdProfiles[cg] || null;
}
async function sdForm(pid) {
 var r = await wsGet('/activity/send-email/?open=true&loadRecipientsSeparately=false&ids=' + pid + '&method=both');
 mkNeed(r.status === 200, 'WellSky did not open the message window (HTTP ' + r.status + ').');
 var doc = new DOMParser().parseFromString(r.text, 'text/html');
 var sel = doc.querySelector('select[name="recipient_profiles"]');
 var opts = sel ? Array.prototype.slice.call(sel.options) : [];
 var chosen = opts.filter(function (o) { return o.selected; });
 if (!chosen.length && opts.length === 1) { chosen = opts; }
 mkNeed(chosen.length === 1 && chosen[0].value === pid, 'The message window is not set up for this caregiver, so nothing was uploaded or sent.');
 var names = Array.prototype.map.call(doc.querySelectorAll('input[type=checkbox]'), function (c) { return c.getAttribute('name') || ''; })
  .filter(function (n) { return /^profilefile-\d+$/.test(n); });
 var um = r.text.match(/\/profile\/upload-file\/(\d+)\//);
 return { names: names, uploadId: um ? um[1] : null };
}
async function sdPrepare(cg) {
 var s = sdGet(cg);
 if (s.busy) { return; }
 s.busy = true; s.phase = 'preparing'; s.error = ''; s.where = 'prepare'; s.uncertain = false; s.log = [];
 sdDraw(cg);
 try {
  var prof = await sdProfile(cg);
  mkNeed(prof, 'Could not find this caregiver\u2019s profile in WellSky\u2019s caregiver list.');
  var model = scheduleModel(cg);
  var bytes = buildPdf([model]), crc = crc32(bytes), name = sdFileName(cg);
  s.prof = prof; s.fileName = name; s.fileSize = bytes.length; s.missing = model.missing;
  if (s.pdfUrl) { URL.revokeObjectURL(s.pdfUrl); }
  s.pdfUrl = URL.createObjectURL(new Blob([bytes], { type: 'application/pdf' }));
  sdLog(s, 'Built the PDF (' + Math.round(bytes.length / 1024) + ' KB) for ' + cgName(cg));
  var before = await sdForm(prof.pid);
  sdLog(s, 'Opened the message window: ' + before.names.length + ' file(s) already listed');
  if (s.upload && s.upload.crc === crc && s.upload.pid === prof.pid && before.names.indexOf(s.upload.key) > -1) {
   sdLog(s, 'This PDF is already in their Files, so it is being reused');
  } else {
   var uid = before.uploadId || prof.pid;
   sdLog(s, 'Uploading to their Files (' + (before.uploadId ? 'address found on the message window' : 'profile address') + ')');
   var data = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
   var r = await bridge({ type: 'mk-write', kind: 'upload', path: '/profile/upload-file/' + uid + '/', pairs: [], file: { name: name, data: data } });
   sdLog(s, 'WellSky answered HTTP ' + r.status + ' (' + String(r.text || '').length + ' characters)');
   mkNeed(r.status === 200, 'WellSky did not accept the upload (HTTP ' + r.status + '). Nothing was texted.');
   var key = null;
   for (var i = 0; i < 4 && !key; i++) {
    var after = await sdForm(prof.pid);
    var added = after.names.filter(function (n) { return before.names.indexOf(n) < 0; });
    if (added.length > 1) { throw new Error('WellSky now lists more than one new file, so mockUp cannot tell which is the schedule. Nothing was texted. Check the caregiver\u2019s Files.'); }
    if (added.length === 1) { key = added[0]; } else { await sleep(700); }
   }
   mkNeed(key, 'The PDF was sent to WellSky but did not appear in the message window\u2019s file list. Nothing was texted. Check the caregiver\u2019s Files.');
   s.upload = { crc: crc, pid: prof.pid, key: key };
   sdLog(s, 'The PDF is in their Files and can be attached');
  }
  sdDefaults(cg, s);
  s.phase = 'ready';
 } catch (e) {
  s.phase = 'error'; s.error = e.message;
  sdLog(s, 'STOPPED: ' + e.message);
 }
 s.busy = false;
 sdDraw(cg);
}
async function sdSend(cg) {
 var s = sdGet(cg);
 if (s.busy || s.phase !== 'ready') { return; }
 var subject = s.subject.trim(), message = s.message.trim();
 if (!subject || !message || sdLen(subject, message) > SD_LIMIT || !s.upload) { return; }
 s.busy = true; s.phase = 'sending'; s.where = 'send';
 sdLog(s, 'Sending the text (' + sdLen(subject, message) + ' characters) with the PDF attached');
 sdDraw(cg);
 try {
  var pid = s.prof.pid;
  var pairs = [['preferred_method', '2'], ['recipient_profiles', pid], ['msg_modes', pid + '|off|on'], ['to', '']];
  SD_REPLY_TO.forEach(function (id) { pairs.push(['reply_to', id]); });
  pairs.push(['subject', subject], ['message', message], ['attachments', s.upload.key], ['shift_id', '']);
  var r = await bridge({ type: 'mk-write', kind: 'message', path: '/activity/send-email/', pairs: pairs });
  var t = clean(r.text).replace(/^"|"$/g, '');
  if (r.status === 200 && /^ok$/i.test(t)) {
   s.phase = 'sent'; s.sentAt = new Date();
   sdLog(s, 'WellSky confirmed the send');
  } else {
   s.phase = 'error'; s.uncertain = true;
   s.error = 'WellSky did not confirm the send (HTTP ' + r.status + '): ' + (t.slice(0, 200) || 'empty response') + '. Check the caregiver\u2019s activity in WellSky before sending again.';
   sdLog(s, 'NOT CONFIRMED: ' + s.error);
  }
 } catch (e) {
  s.phase = 'error'; s.uncertain = true;
  s.error = e.message + ' Check the caregiver\u2019s activity in WellSky before sending again.';
  sdLog(s, 'NOT CONFIRMED: ' + s.error);
 }
 s.busy = false;
 sdDraw(cg);
}
function sdOpen(cg) {
 var s = sdGet(cg);
 if (s.busy) { return; }
 if (s.phase === 'sent' || s.phase === 'ready') { sdDraw(cg); return; }
 sdPrepare(cg);
}
function sdDraw(cg) {
 var box = mkBox('send', cg);
 if (!box) { return; }
 var s = sdGet(cg);
 clearNode(box);
 box.classList.toggle('hidden', s.phase === 'idle');
 if (s.phase === 'idle') { return; }
 var close = el('button', { type: 'button', class: 'mk-act-x', 'aria-label': 'Close', text: '\u00D7', onclick: function () { if (!s.busy) { s.phase = 'idle'; sdDraw(cg); } } });
 box.appendChild(el('div', { class: 'mk-act-head' }, [el('strong', { text: 'Send schedule to ' + cgName(cg) }), close]));
 if (s.phase === 'preparing' || s.phase === 'sending') {
  box.appendChild(el('p', { class: 'hint', text: s.phase === 'preparing' ? 'Preparing: uploading the schedule PDF to their Files in WellSky\u2026 Nothing is texted yet.' : 'Sending\u2026' }));
  box.appendChild(mkLogBox(s.log));
  return;
 }
 if (s.phase === 'error') {
  box.appendChild(el('p', { class: 'mk-act-bad', text: s.error }));
  box.appendChild(mkLogBox(s.log));
  var row = el('div', { class: 'mk-act-actions' });
  if (!s.uncertain) { row.appendChild(el('button', { type: 'button', class: 'btn btn-primary btn-sm', text: s.where === 'send' ? 'Back to the message' : 'Try again', onclick: function () { if (s.where === 'send') { s.phase = 'ready'; sdDraw(cg); } else { sdPrepare(cg); } } })); }
  row.appendChild(mkCopyBtn(function () { return 'mockUp send log - ' + cgName(cg) + '\n' + s.log.join('\n'); }));
  row.appendChild(el('button', { type: 'button', class: 'btn btn-ghost btn-sm', text: 'Close', onclick: function () { s.phase = 'idle'; sdDraw(cg); } }));
  box.appendChild(row);
  return;
 }
 if (s.phase === 'sent') {
  box.appendChild(el('p', { class: 'mk-act-ok', text: 'Sent to ' + cgName(cg) + ' at ' + s.sentAt.toLocaleTimeString() + ' with the schedule attached. WellSky confirmed it.' }));
  box.appendChild(el('div', { class: 'mk-act-actions' }, [
   el('button', { type: 'button', class: 'btn btn-ghost btn-sm', text: 'Send another copy', onclick: function () { s.phase = 'ready'; sdDraw(cg); } }),
   el('button', { type: 'button', class: 'btn btn-ghost btn-sm', text: 'Close', onclick: function () { s.phase = 'idle'; sdDraw(cg); } })
  ]));
  return;
 }
 var prof = s.prof;
 box.appendChild(el('p', { class: 'hint', text: 'The schedule is uploaded and attached. Nothing has been texted yet. Check it, edit it if you like, then send.' }));
 if (!prof.textable) {
  box.appendChild(el('p', { class: 'notice', text: 'WellSky shows this caregiver\u2019s mobile number as plain text instead of a text link, so they may not be able to receive texts.' }));
 }
 if (s.missing) { box.appendChild(el('p', { class: 'notice', text: plural(s.missing, 'added shift') + ' still ' + (s.missing === 1 ? 'has' : 'have') + ' no time and print as \u201CTime TBD\u201D in this PDF.' })); }
 box.appendChild(el('dl', { class: 'mk-act-facts' }, [
  el('dt', { text: 'To' }), el('dd', { text: cgName(cg) + (prof.mobile ? ' \u00B7 ' + prof.mobile : '') + ' (text message)' }),
  el('dt', { text: 'Attached' }), el('dd', {}, [s.fileName + ' (' + Math.max(1, Math.round(s.fileSize / 1024)) + ' KB) \u00B7 ', el('a', { href: s.pdfUrl, target: '_blank', rel: 'noopener', text: 'open it to check' })]),
  el('dt', { text: 'Replies' }), el('dd', { text: 'Emailed to the scheduling team (' + SD_REPLY_TO.length + ')' })
 ]));
 var subj = el('input', { type: 'text', class: 'mk-act-input', maxlength: '120', 'aria-label': 'Subject' });
 subj.value = s.subject;
 var msg = el('textarea', { class: 'mk-act-text', rows: '4', 'aria-label': 'Message' });
 msg.value = s.message;
 var count = el('p', { class: 'hint' });
 var send = el('button', { type: 'button', class: 'btn btn-primary', text: 'Send text now', onclick: function () { sdSend(cg); } });
 function upd() {
  s.subject = subj.value; s.message = msg.value;
  var n = sdLen(s.subject, s.message), over = n > SD_LIMIT;
  count.textContent = n + ' of ' + SD_LIMIT + ' characters (texts show as \u201CSubject: message\u201D)' + (over ? ' \u2014 too long for one text' : '');
  count.className = 'hint' + (over ? ' mk-act-bad' : '');
  send.disabled = over || !s.subject.trim() || !s.message.trim();
 }
 subj.addEventListener('input', upd);
 msg.addEventListener('input', upd);
 box.appendChild(el('label', { class: 'mk-act-field' }, ['Subject', subj]));
 box.appendChild(el('label', { class: 'mk-act-field' }, ['Message', msg]));
 box.appendChild(count);
 box.appendChild(el('div', { class: 'mk-act-actions' }, [
  send,
  el('button', { type: 'button', class: 'btn btn-ghost', text: 'Cancel', onclick: function () { s.phase = 'idle'; sdDraw(cg); } })
 ]));
 box.appendChild(el('p', { class: 'hint', text: 'Cancel leaves the PDF in their Files in WellSky; delete it there if you do not want it.' }));
 upd();
}
MK_ACTIONS.push({ id: 'send', label: 'Send to caregiver', open: sdOpen, draw: sdDraw, why: function () { return ''; } });
(function () {
 var bad = [];
 if (sdSafeName('Jos\u00E9 O\'Brien') !== 'Jose OBrien') { bad.push('send.js name check'); }
 if (sdLen(' Hi ', ' there ') !== 9) { bad.push('send.js length check'); }
 if (typeof mkBmOk !== 'function' || MK_ACTIONS.length !== 1) { bad.push('send.js actions'); }
 if (bad.length) { mkBanner(bad); }
})();
MK_LOADED.push('send.js');
