/* mockUp bookmarklet (version 4): runs on the WellSky page, not in this app. It is turned into text, so it must stay self-contained.
   v4: reads the shift pop-up (does a shift repeat?) and allows the two writes WellSky uses for repeating shifts
   (split off one day; start a new series from a day). */
'use strict';
function mkBookmarklet(APP) {
 if (!/clearcareonline\.com$/i.test(location.hostname)) {
  alert('Open WellSky first, then click mockUp.');
  return;
 }
 if (window.__mkCleanup) { window.__mkCleanup(); }
 var appOrigin = new URL(APP).origin;
 var wrap = document.createElement('div');
 wrap.style.cssText = 'position:fixed;inset:0;z-index:2147483647;background:rgba(11,33,42,.6);display:flex;align-items:center;justify-content:center;padding:2vh 2vw;box-sizing:border-box;';
 var frame = document.createElement('iframe');
 frame.src = APP + (APP.indexOf('?') > -1 ? '&' : '?') + 'embed=1';
 frame.title = 'mockUp';
 frame.style.cssText = 'width:100%;height:100%;max-width:1500px;border:0;border-radius:16px;background:#F0F6F8;box-shadow:0 24px 70px rgba(0,0,0,.4);';
 wrap.appendChild(frame);
 document.body.appendChild(wrap);
 var prevOverflow = document.documentElement.style.overflow;
 document.documentElement.style.overflow = 'hidden';
 function post(msg) { if (frame.contentWindow) { frame.contentWindow.postMessage(msg, appOrigin); } }
 function hello() { post({ type: 'mk-hello', origin: location.origin, version: 4 }); }
 function cleanup() {
  window.removeEventListener('message', onMsg);
  document.removeEventListener('keydown', onKey);
  wrap.remove();
  document.documentElement.style.overflow = prevOverflow;
  window.__mkCleanup = null;
 }
 function onKey(e) { if (e.key === 'Escape') { cleanup(); } }
 window.__mkCleanup = cleanup;
 frame.addEventListener('load', hello);
 document.addEventListener('keydown', onKey);
 var ALLOWED = [
  /^\/caregivers\/json\?[A-Za-z0-9_%.\-=&,+*]*$/,
  /^\/dashboard\/live\/weekly\/\?weeks=[012]&reloading=true$/,
  /^\/dashboard\/bubble\/\?id=\d+&type=shift&start=[0-9A-Za-z%.\-]+&end=[0-9A-Za-z%.\-]+&view_by=caregiver$/,
  /^\/activity\/send-email\/\?open=true&loadRecipientsSeparately=false&ids=\d+&method=both$/,
  /^\/scheduling\/edit-shift\/\d+\/\d+\/\?start=\d{12}&end=\d{12}$/,
  /^\/scheduling\/client-rate-info\/\d+\/\?_from=\d{2}\/\d{2}\/\d{4}&_to=\d{2}\/\d{2}\/\d{4}&shift=\d+$/,
  /^\/scheduling\/caregiver-rate-info\/\d+\/(athz-\d+\/)?$/,
  /^\/scheduling\/agency-rate-info\/$/
 ];
 var CITY = /^([A-Za-z][A-Za-z .'\-]{1,40}),\s*[A-Z]{2}\s+\d{5}(-\d{4})?$/;
 var NAME_OK = /^[A-Za-z0-9_\-]{1,60}$/;
 var MDY = /^\d{2}\/\d{2}\/\d{4}$/;
 var CLOCK = /^\d{2}:\d{2} (AM|PM)$/;
 function csrf() {
  var m = document.cookie.match(/(?:^|;\s*)csrftoken=([^;]+)/);
  if (m) { return decodeURIComponent(m[1]); }
  var i = document.querySelector('input[name=csrfmiddlewaretoken]');
  return i ? i.value : '';
 }
 function need(cond, message) { if (!cond) { throw new Error(message); } }
 /* The only things this bookmarklet may WRITE (each one is checked field by field):
  upload  = one PDF into a caregiver's Files
  message = one text message (SMS only) with at most one attached file
  shift   = one edit of one shift that does NOT repeat (frequency 10)
  clone   = split ONE day off a repeating shift (WellSky's "Edit this shift"); no fields
  slice   = end a repeating shift before one day and start a new series from that day ("Edit this shift and all following")
  series  = one edit of a repeating series that assigns a caregiver (frequency 1-3)
  WellSky's own conflict, overtime and authorization warnings are never overridden. */
 async function write(msg) {
  var kind = String(msg.kind || ''), path = String(msg.path || ''), token = csrf();
  need(token, 'Could not find the WellSky security token. Reload WellSky and try again.');
  var pairs = Array.isArray(msg.pairs) ? msg.pairs : [];
  need(pairs.length <= 150, 'Blocked request: too many fields.');
  pairs = pairs.map(function (p) {
   need(Array.isArray(p) && p.length === 2 && NAME_OK.test(String(p[0])) && String(p[1]).length <= 2000, 'Blocked request: bad field.');
   return [String(p[0]), String(p[1])];
  });
  function vals(n) { return pairs.filter(function (p) { return p[0] === n; }).map(function (p) { return p[1]; }); }
  function urlBody() {
   var body = new URLSearchParams();
   body.append('csrfmiddlewaretoken', token);
   pairs.forEach(function (p) { if (p[0] !== 'csrfmiddlewaretoken') { body.append(p[0], p[1]); } });
   headers['Content-Type'] = 'application/x-www-form-urlencoded; charset=UTF-8';
   return body.toString();
  }
  var headers = { 'Accept': '*/*', 'X-Requested-With': 'XMLHttpRequest', 'X-CSRFToken': token };
  var init = { method: 'POST', credentials: 'include', headers: headers };
  var fd;
  if (kind === 'upload') {
   need(/^\/profile\/upload-file\/\d+\/$/.test(path), 'Blocked request: ' + path);
   var f = msg.file;
   need(f && f.data instanceof ArrayBuffer && f.data.byteLength > 100 && f.data.byteLength <= 3145728, 'Blocked request: bad file.');
   need(/^[\w .\-()]{1,120}\.pdf$/i.test(String(f.name)), 'Blocked request: bad file name.');
   need(String.fromCharCode.apply(null, new Uint8Array(f.data, 0, 5)) === '%PDF-', 'Blocked request: not a PDF.');
   fd = new FormData();
   fd.append('csrfmiddlewaretoken', token);
   fd.append('userfile', new Blob([f.data], { type: 'application/pdf' }), String(f.name));
   init.body = fd;
  } else if (kind === 'message') {
   need(path === '/activity/send-email/', 'Blocked request: ' + path);
   var allowed = ['preferred_method', 'recipient_profiles', 'msg_modes', 'to', 'reply_to', 'subject', 'message', 'attachments', 'shift_id'];
   pairs.forEach(function (p) { need(allowed.indexOf(p[0]) > -1, 'Blocked request: field ' + p[0]); });
   var rp = vals('recipient_profiles'), mm = vals('msg_modes'), at = vals('attachments');
   need(vals('preferred_method').join() === '2', 'Blocked request: texts only.');
   need(rp.length === 1 && /^\d+$/.test(rp[0]) && mm.length === 1 && mm[0] === rp[0] + '|off|on', 'Blocked request: one recipient, text only.');
   need(at.length <= 1 && at.every(function (a) { return /^profilefile-\d+$/.test(a); }), 'Blocked request: attachment.');
   need(vals('to').join('') === '' && vals('shift_id').join('') === '', 'Blocked request: extra fields.');
   need(vals('reply_to').every(function (v) { return /^\d+$/.test(v); }), 'Blocked request: reply-to.');
   need(vals('subject').length === 1 && vals('message').length === 1 && vals('message')[0].length <= 600, 'Blocked request: message.');
   fd = new FormData();
   fd.append('csrfmiddlewaretoken', token);
   pairs.forEach(function (p) { fd.append(p[0], p[1]); });
   init.body = fd;
  } else if (kind === 'shift' || kind === 'series') {
   var m = path.match(/^\/scheduling\/edit-shift\/(\d+)\/(\d+)\/$/);
   need(m, 'Blocked request: ' + path);
   need(vals('client')[0] === m[1] && vals('shift')[0] === m[2], 'Blocked request: shift does not match.');
   pairs.forEach(function (p) {
    need(!/^override_/.test(p[0]) || p[1] === 'False', 'Blocked request: WellSky\u2019s warnings may not be overridden.');
   });
   var fq = vals('frequency');
   if (kind === 'shift') {
    need(fq.length === 1 && fq[0] === '10', 'Blocked request: this shift repeats.');
   } else {
    var ru = vals('repeat_until');
    need(fq.length === 1 && /^[123]$/.test(fq[0]), 'Blocked request: not a repeating shift.');
    need(ru.length <= 1 && (ru.join('') === '' || MDY.test(ru[0])), 'Blocked request: series end date.');
    need(vals('caregiver').length === 1 && /^\d+$/.test(vals('caregiver')[0]), 'Blocked request: a series edit must assign a caregiver.');
   }
   init.body = urlBody();
  } else if (kind === 'clone') {
   need(/^\/scheduling\/create-clone\/\d+\/\?original_date=\d{2}\/\d{2}\/\d{4}$/.test(path), 'Blocked request: ' + path);
   need(pairs.length === 0, 'Blocked request: extra fields.');
   init.body = urlBody();
  } else if (kind === 'slice') {
   need(/^\/scheduling\/slice-shift\/\d+\/$/.test(path), 'Blocked request: ' + path);
   need(pairs.map(function (p) { return p[0]; }).join(',') === 'start_time,end_time,start_date,end_date,timezone', 'Blocked request: fields.');
   need(CLOCK.test(vals('start_time')[0]) && CLOCK.test(vals('end_time')[0]) && MDY.test(vals('start_date')[0]) && MDY.test(vals('end_date')[0]) && vals('timezone')[0] === '', 'Blocked request: bad values.');
   init.body = urlBody();
  } else {
   throw new Error('Blocked request.');
  }
  var resp = await fetch(location.origin + path, init);
  return { status: resp.status, text: await resp.text() };
 }
 async function clientInfo(id) {
  var r = await fetch(location.origin + '/clients/' + id + '/', {
   credentials: 'include',
   headers: { 'Accept': 'text/html, */*; q=0.01', 'X-Requested-With': 'XMLHttpRequest' }
  });
  var out = { status: r.status, tags: [], hasTags: false, city: '' };
  if (!r.ok) { return out; }
  var doc = new DOMParser().parseFromString(await r.text(), 'text/html');
  var ps = doc.querySelectorAll('p');
  for (var i = 0; i < ps.length; i++) {
   var t = (ps[i].textContent || '').replace(/\s+/g, ' ').trim();
   var m = t.match(/^Tags:\s*(.*)$/i);
   if (m) {
    out.hasTags = true;
    out.tags = m[1].split(',').map(function (x) { return x.trim(); }).filter(Boolean);
    break;
   }
  }
  function findCity(root) {
   var w = doc.createTreeWalker(root, NodeFilter.SHOW_TEXT), n;
   while ((n = w.nextNode())) {
    var tag = n.parentElement ? n.parentElement.tagName : '';
    if (tag === 'SCRIPT' || tag === 'STYLE') { continue; }
    var mm = n.nodeValue.replace(/\s+/g, ' ').trim().match(CITY);
    if (mm) { return mm[1].trim(); }
   }
   return '';
  }
  var left = doc.querySelector('.left-column');
  out.city = (left && findCity(left)) || (doc.body ? findCity(doc.body) : '');
  return out;
 }
 async function onMsg(e) {
  if (e.origin !== appOrigin || e.source !== frame.contentWindow) { return; }
  var msg = e.data || {};
  if (msg.type === 'mk-ready') { hello(); return; }
  if (msg.type === 'mk-close') { cleanup(); return; }
  if (msg.type !== 'mk-request' && msg.type !== 'mk-client' && msg.type !== 'mk-write') { return; }
  var out = { type: 'mk-response', id: msg.id };
  try {
   if (msg.type === 'mk-client') {
    if (!/^\d+$/.test(String(msg.client))) { throw new Error('Blocked request.'); }
    out.data = await clientInfo(String(msg.client));
   } else if (msg.type === 'mk-write') {
    var w = await write(msg);
    out.status = w.status;
    out.text = w.text;
   } else {
    var path = String(msg.path || '');
    if (!ALLOWED.some(function (re) { return re.test(path); })) { throw new Error('Blocked request: ' + path); }
    var resp = await fetch(location.origin + path, {
     method: 'GET',
     credentials: 'include',
     headers: { 'Accept': 'application/json, text/javascript, text/html, */*; q=0.01', 'X-Requested-With': 'XMLHttpRequest' }
    });
    out.status = resp.status;
    out.text = await resp.text();
   }
  } catch (err) {
   out.error = String((err && err.message) || err);
  }
  post(out);
 }
 window.addEventListener('message', onMsg);
}
function bookmarkletCode() {
 return 'javascript:' + encodeURIComponent('(' + mkBookmarklet.toString() + ')(' + JSON.stringify(APP_URL) + ');void 0;');
}
MK_LOADED.push('bookmarklet.js');
