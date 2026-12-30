/* mockUp: Approve mock. Updates WellSky's real schedule so it matches the mock: assigns the added shifts to the caregiver and changes the times that were edited.
 Safety: every shift is checked (read-only) first, you confirm once, then shifts are saved one at a time, each is re-read to verify, it stops at the first problem, and at the end the caregiver's whole week is compared with the mock.
 WellSky's own conflict, overtime and authorization warnings are never overridden.
 Repeating shifts (recorded Dec 30 2026), done the way WellSky's own menu does them:
 - One day only ("Edit this shift"): POST /scheduling/create-clone/SERIES/?original_date=MM/DD/YYYY answers "__YYYYMMDDHH__NEWID__shift".
   That day leaves the series at once and becomes its own open shift (even if nothing else is saved), which is then assigned like any other.
 - Ongoing ("Edit this shift and all following"): POST /scheduling/slice-shift/SERIES/ (start_time, end_time, start_date, end_date, timezone)
   answers {shift_id: NEWSERIES, success: true}. The old series ends before that day; the new open series starts that day and is then
   assigned (its repeat settings and end date are kept). Earlier weeks are never touched.
 Cancelled by Office shifts (recorded Jan 2027): the edit form has no status field (status lives in the shift pop-up: 110 Open, 170 Cancelled
 by Office). Putting a caregiver on the shift un-cancels it, so after saving, the schedule page must show it as Scheduled for that caregiver,
 or the run stops with CHECK MANUALLY. */
'use strict';
var apSt = {};
var AP_OVERRIDES = ['override_conflicts', 'override_auths', 'override_ot', 'override_adhoc_carelog_conflict'];
function apGet(cg) {
 return apSt[cg] || (apSt[cg] = { phase: 'idle', ops: [], log: [], busy: false, error: '', stopReq: false, cur: -1, summary: '', summaryBad: false });
}
function apLog(s, line) { s.log.push(new Date().toLocaleTimeString() + ' ' + line); }
function apMdy(iso) { var p = iso.split('-'); return p[1] + '/' + p[2] + '/' + p[0]; }
function apClock(min) {
 var m = ((min % 1440) + 1440) % 1440, h = Math.floor(m / 60);
 return pad(h % 12 || 12) + ':' + pad(m % 60) + ' ' + (h < 12 ? 'AM' : 'PM');
}
function apParseClock(t) {
 var m = String(t == null ? '' : t).trim().match(/^(\d{1,2}):(\d{2})\s*([AaPp])\.?[Mm]\.?$/);
 if (!m) { return null; }
 var h = Number(m[1]) % 12;
 if (/p/i.test(m[3])) { h += 12; }
 return h * 60 + Number(m[2]);
}
function apDay(iso, min) { return isoAddDays(iso, Math.floor(min / 1440)); }
function apYmdhm(iso, min) {
 var m = ((min % 1440) + 1440) % 1440;
 return apDay(iso, min).replace(/-/g, '') + pad(Math.floor(m / 60)) + pad(m % 60);
}
function apVal(pairs, name) {
 for (var i = 0; i < pairs.length; i++) { if (pairs[i][0] === name) { return pairs[i][1]; } }
 return null;
}
function apSet(pairs, name, value) {
 for (var i = 0; i < pairs.length; i++) { if (pairs[i][0] === name) { pairs[i][1] = value; return; } }
 pairs.push([name, value]);
}
function apFormPairs(form) {
 var pairs = [];
 Array.prototype.forEach.call(form.querySelectorAll('input, select, textarea'), function (e) {
  var n = e.getAttribute('name');
  if (!n || e.disabled) { return; }
  var tag = e.tagName, t = (e.getAttribute('type') || '').toLowerCase();
  if (tag === 'INPUT') {
   if (/^(submit|button|image|reset|file)$/.test(t)) { return; }
   if (t === 'checkbox' || t === 'radio') {
    if (e.checked) { pairs.push([n, e.getAttribute('value') == null ? 'on' : e.getAttribute('value')]); }
    return;
   }
   pairs.push([n, e.value]);
  } else if (tag === 'SELECT') {
   if (e.multiple) {
    Array.prototype.forEach.call(e.options, function (o) { if (o.selected) { pairs.push([n, o.value]); } });
   } else { pairs.push([n, e.value]); }
  } else { pairs.push([n, e.value]); }
 });
 return pairs;
}
function apCloneId(text, iso) {
 var m = clean(text).replace(/^"|"$/g, '').match(/^__(\d{8})\d{2}__(\d+)__shift$/);
 return m && m[1] === iso.replace(/-/g, '') ? m[2] : '';
}
function apOverlap(a, b) { return a.start < b.end && b.start < a.end; }
function apOps(cg) {
 ensurePlan(cg);
 var ops = [];
 derive(cg).forEach(function (rows, di) {
  rows.forEach(function (r) {
   var s = r.shift, k = s.eventId + '@' + s.date, sp = state.splits[k];
   var base = { cg: cg, id: r.id, origKey: k, eventId: sp || s.eventId, wasSplit: !!sp, newId: '', clientId: s.clientId, date: s.date, di: di,
    orig: { start: s.start, end: s.end }, to: r.time, hp: r.hp, series: false, rec: r.rec, cancelled: !!s.cancelled, status: 'pending', note: '' };
   if (s.kind === 'open') {
    base.kind = 'assign';
    base.series = !!r.ong;
    if (s.start == null || s.end == null) { base.blocked = 'WellSky shows no times for this shift'; }
    else if (!r.time) { base.blocked = 'no time set (set one on the Review tab)'; }
    else if (s.di !== di) { base.blocked = 'moved from ' + DOW[s.di] + ' to ' + DOW[di] + ' (drag it back, or move it in WellSky by hand)'; }
    ops.push(base);
   } else if (r.edited && r.time && s.start != null && (r.time.start !== s.start || r.time.end !== s.end)) {
    base.kind = 'retime';
    ops.push(base);
   }
  });
 });
 return ops;
}
function apOrder(cg, ops) {
 var out = [];
 for (var di = 0; di < 7; di++) {
  var list = ops.filter(function (o) { return o.di === di; });
  if (!list.length) { continue; }
  var cur = (state.plan[cg][di] || []).map(shiftOf).filter(function (s) { return s.kind === 'existing' && s.start != null; })
   .map(function (s) { return { id: s.id, start: s.start, end: s.end }; });
  while (list.length) {
   var pick = -1;
   for (var k = 0; k < list.length && pick < 0; k++) {
    var o = list[k];
    if (!o.to || !cur.some(function (c) { return c.id !== o.id && apOverlap(c, o.to); })) { pick = k; }
   }
   if (pick < 0) { pick = 0; }
   var o2 = list.splice(pick, 1)[0];
   out.push(o2);
   if (o2.to) {
    var f = cur.filter(function (c) { return c.id === o2.id; })[0];
    if (f) { f.start = o2.to.start; f.end = o2.to.end; } else { cur.push({ id: o2.id, start: o2.to.start, end: o2.to.end }); }
   }
  }
 }
 return out;
}
async function apJson(path) {
 var r = await wsGet(path), j = parseJSON(r.text);
 var ok = r.status === 200 && j && typeof j === 'object' && j.success !== false && !(Array.isArray(j.errors) && j.errors.length);
 return { ok: !!ok, j: j || {}, status: r.status };
}
function apEditUrl(op, times, id) {
 return '/scheduling/edit-shift/' + op.clientId + '/' + (id || op.eventId) + '/?start=' + apYmdhm(op.date, times.start) + '&end=' + apYmdhm(op.date, times.end);
}
function apReadForm(text) {
 var doc = new DOMParser().parseFromString(text, 'text/html');
 var form = doc.querySelector('form#edit_shift') || doc.querySelector('form[action*="/scheduling/edit-shift/"]');
 return form ? { form: form, pairs: apFormPairs(form) } : null;
}
async function apWeekNow() {
 try {
  var r = await wsGet(weekPath(state.weeks));
  return r.status === 200 ? parseWeek(r.text) : null;
 } catch (e) { return null; }
}
/* Is this shift still on the schedule page on this day, under this id? (Catches a day that was already split off.) */
function apFind(wk, op, id) {
 var list = op.kind === 'assign' ? wk.opens : (wk.existing[op.cg] || []);
 return list.some(function (x) { return String(x.eventId) === String(id || op.eventId) && x.date === op.date; });
}
/* Read-only check of one change. after = false: the shift as it is now (a repeating shift is checked as its series).
   after = true: the new one-day shift or new series that WellSky just made (op.newId). */
async function apCheck(op, after, wk) {
 var res = { problems: [], pairs: null, over: {}, repeating: false, freq: '', until: '' };
 function bad(m) { res.problems.push(m); }
 var id = after ? op.newId : op.eventId, o = op.orig;
 if (!after && wk && !apFind(wk, op)) {
  bad(op.kind === 'assign' ? 'WellSky no longer shows this open shift on this day (it was assigned, split off or changed). Reload from WellSky and rebuild'
   : 'this shift is no longer on this caregiver\u2019s schedule for this day');
  return res;
 }
 var r = await wsGet(apEditUrl(op, o, id));
 if (r.status !== 200) { bad('WellSky did not open the edit form (HTTP ' + r.status + ')'); return res; }
 var f = apReadForm(r.text);
 if (!f) { bad('the edit form was not in WellSky\u2019s answer'); return res; }
 var pairs = f.pairs;
 res.pairs = pairs;
 if (apVal(pairs, 'client') !== String(op.clientId) || apVal(pairs, 'shift') !== String(id)) { bad('WellSky\u2019s form is for a different client or shift'); }
 var freq = apVal(pairs, 'frequency') || '';
 res.freq = freq;
 res.until = apVal(pairs, 'repeat_until') || '';
 res.repeating = freq !== '10';
 if (res.repeating) {
  if (!/^[123]$/.test(freq)) { bad('this shift repeats in a way mockUp does not handle; change it in WellSky by hand'); }
  else if (!recOk()) { bad('this is a repeating shift; delete your mockUp bookmark and drag the new one from the WSTools home page to handle repeating shifts'); }
  else if (op.kind === 'retime' && state.ongoing) { bad('in Ongoing mode mockUp does not change the times of repeating shifts; change it in WellSky by hand'); }
  else if (!op.series && (after || op.wasSplit)) { bad('WellSky still shows this day as part of a repeating series'); }
  else if (after && (freq !== op.freq0 || res.until !== op.until0)) { bad('the new series does not repeat the same way as the old one'); }
 } else if (op.series) {
  bad(after ? 'WellSky did not keep this shift repeating after the split' : 'this shift does not repeat in WellSky, so it cannot be added as ongoing (turn off Add ongoing on Review)');
 }
 if (apVal(pairs, 'all_day') !== null) { bad('this shift is marked all day'); }
 /* A series' form does not reliably show the day that was clicked, so its date is only checked once it is its own shift or new series. */
 var checkDate = !res.repeating || after || op.wasSplit;
 if ((checkDate && (apVal(pairs, 'date_start') !== apMdy(op.date) || apVal(pairs, 'date_end') !== apMdy(apDay(op.date, o.end)))) ||
   apParseClock(apVal(pairs, 'time_start')) !== o.start % 1440 || apParseClock(apVal(pairs, 'time_end')) !== o.end % 1440) {
  bad('WellSky shows different times than the schedule you loaded (it changed). Reload from WellSky and rebuild');
 }
 var options = Array.prototype.map.call(f.form.querySelectorAll('select[name="caregiver"] option'), function (x) { return x.value; });
 if (options.indexOf(String(op.cg)) < 0) { bad('this caregiver is not in WellSky\u2019s list for this shift'); }
 var assigned = apVal(pairs, 'caregiver');
 if (op.kind === 'assign') {
  if (assigned) { bad('this shift is no longer open (someone is already assigned)'); }
 } else {
  if (assigned !== String(op.cg)) { bad('this shift is no longer on this caregiver\u2019s schedule'); }
  if (apVal(pairs, 'caregiver_rate_type') !== '1' || apVal(pairs, 'shift_caregiver_default_rate_set') !== '1' || apVal(pairs, 'caregiver_rate_custom_amount')) {
   bad('this shift has a custom pay rate; change its time in WellSky by hand');
  }
 }
 if (res.problems.length) { return res; }
 var d = apMdy(op.date), to = (res.repeating && op.series && /^\d{2}\/\d{2}\/\d{4}$/.test(res.until)) ? res.until : d;
 var cr = await apJson('/scheduling/client-rate-info/' + op.clientId + '/?_from=' + d + '&_to=' + to + '&shift=' + id);
 if (!cr.ok || typeof cr.j.rate_id !== 'string' || !/^[\w\-]{3,40}$/.test(cr.j.rate_id)) { bad('WellSky did not give this shift\u2019s client rate'); return res; }
 res.over.clientRate = cr.j.rate_id;
 var withAuth = op.kind === 'assign' && /^athz-\d+$/.test(cr.j.rate_id);
 var gr = await apJson('/scheduling/caregiver-rate-info/' + op.cg + '/' + (withAuth ? cr.j.rate_id + '/' : ''));
 var first = gr.ok && Array.isArray(gr.j.rates) && gr.j.rates.length ? String(gr.j.rates[0].rate_id) : '';
 if (!gr.ok || !/^\d{4,12}$/.test(first)) { bad('WellSky did not give this caregiver\u2019s pay rates'); return res; }
 if (gr.j.rate_id != null) { bad('this caregiver has a special default pay rate; assign them in WellSky by hand'); return res; }
 res.over.caregiverRate = first;
 if (op.kind === 'assign') {
  if (!/^\d+(\.\d+)?$/.test(String(gr.j.amount))) { bad('WellSky did not give this caregiver\u2019s pay amount'); return res; }
  res.over.amount = String(gr.j.amount);
  var ag = await apJson('/scheduling/agency-rate-info/');
  if (!ag.ok || !Array.isArray(ag.j.rates) || !ag.j.rates.length || String(ag.j.rates[0].rate_id) !== first) { bad('the default pay rate in WellSky is not what mockUp expected'); }
 }
 return res;
}
function apPayload(op, pairs, over) {
 var p = pairs.filter(function (x) { return x[0] !== 'csrfmiddlewaretoken'; }).map(function (x) { return [x[0], x[1]]; });
 AP_OVERRIDES.forEach(function (n) { apSet(p, n, 'False'); });
 apSet(p, 'date_start', apMdy(op.date));
 apSet(p, 'time_start', apClock(op.to.start));
 apSet(p, 'date_end', apMdy(apDay(op.date, op.to.end)));
 apSet(p, 'time_end', apClock(op.to.end));
 apSet(p, 'client_rate', over.clientRate);
 apSet(p, 'caregiver_rate', over.caregiverRate);
 if (op.kind === 'assign') {
  apSet(p, 'caregiver', String(op.cg));
  apSet(p, 'caregiver_rate_type', '1');
  apSet(p, 'shift_caregiver_default_rate_set', '0');
  apSet(p, 'caregiver_rate_custom_amount', over.amount);
 }
 return p;
}
/* Splits a repeating shift the way WellSky's menu does. Throws (stopping the run) if WellSky does not confirm it. */
async function apSplit(s, op) {
 var r, t;
 if (op.series) {
  r = await bridge({ type: 'mk-write', kind: 'slice', path: '/scheduling/slice-shift/' + op.eventId + '/', pairs: [
   ['start_time', apClock(op.orig.start)], ['end_time', apClock(op.orig.end)],
   ['start_date', apMdy(op.date)], ['end_date', apMdy(apDay(op.date, op.orig.end))], ['timezone', '']
  ] });
  var j = parseJSON(r.text);
  var nid = (j && j.success === true && !(Array.isArray(j.errors) && j.errors.length) && j.shift_id != null) ? String(j.shift_id) : '';
  if (!(r.status === 200 && /^\d+$/.test(nid) && nid !== String(op.eventId))) {
   op.status = 'bad';
   op.note = 'WellSky did not confirm starting a new series from this day (HTTP ' + r.status + '): ' + (clean(r.text).slice(0, 200) || 'empty answer');
   apLog(s, 'CHECK MANUALLY | ' + apOpLine(op) + ' | ' + op.note);
   apStop(s, op.note + '. Check this shift\u2019s series in WellSky; nothing else was changed.');
  }
  op.newId = nid;
  apLog(s, 'NEW SERIES | ' + apOpLine(op) + ' | WellSky ended the old series before this day and started a new open series here');
 } else {
  r = await bridge({ type: 'mk-write', kind: 'clone', path: '/scheduling/create-clone/' + op.eventId + '/?original_date=' + apMdy(op.date), pairs: [] });
  t = r.status === 200 ? apCloneId(r.text, op.date) : '';
  if (!t || t === String(op.eventId)) {
   op.status = 'bad';
   op.note = 'WellSky did not confirm splitting this day off its series (HTTP ' + r.status + '): ' + (clean(r.text).slice(0, 200) || 'empty answer');
   apLog(s, 'CHECK MANUALLY | ' + apOpLine(op) + ' | ' + op.note);
   apStop(s, op.note + '. Check this day in WellSky; nothing else was changed.');
  }
  op.newId = t;
  apLog(s, 'SPLIT OFF | ' + apOpLine(op) + ' | this day is now its own shift in WellSky (the rest of the series is unchanged)');
 }
 state.splits[op.origKey] = op.newId;
}
/* When WellSky has a warning (conflict, overtime...) it answers with the edit form again, now showing "override" checkboxes.
   (Recorded Dec 30 2026.) mockUp never ticks those, so it names the warning and stops. */
function apRefusal(r) {
 if (r.status !== 200 || !/<form/i.test(String(r.text))) { return ''; }
 var doc = new DOMParser().parseFromString(r.text, 'text/html'), why = [];
 if (doc.querySelector('input[type="checkbox"][name="override_conflicts"]')) { why.push('a scheduling conflict'); }
 if (doc.querySelector('input[type="checkbox"][name="override_ot"]')) { why.push('overtime'); }
 if (doc.querySelector('input[type="checkbox"][name="override_auths"]')) { why.push('an authorization'); }
 if (doc.querySelector('input[type="checkbox"][name="override_adhoc_carelog_conflict"]')) { why.push('a carelog conflict'); }
 var msgs = Array.prototype.map.call(doc.querySelectorAll('.errorlist li, .error, .errors li, .alert'), function (n) { return clean(n.textContent); })
  .filter(function (x, i, a) { return x && x.length < 200 && a.indexOf(x) === i; }).slice(0, 3);
 if (!why.length && !msgs.length) { return ''; }
 return 'WellSky did not save it because it warned about ' + (why.length ? why.join(' and ') : 'something') + (msgs.length ? ' (' + msgs.join('; ') + ')' : '') +
  '. mockUp never overrides WellSky\u2019s warnings; fix it in the mock or in WellSky, then check again';
}
async function apVerifyWeek(op) {
 var wk = null, status = 0, id = op.newId || op.eventId;
 try {
  var r = await wsGet(weekPath(state.weeks));
  status = r.status;
  wk = r.status === 200 ? parseWeek(r.text) : null;
 } catch (e) { wk = null; }
 if (!wk) { return { bad: true, note: 'WellSky said OK, but the schedule page could not be read to confirm it (HTTP ' + status + ')' }; }
 var t = (wk.existing[op.cg] || []).filter(function (x) { return String(x.eventId) === String(id) && x.date === op.date; })[0];
 if (t && t.start === op.to.start && t.end === op.to.end) { return { bad: false, note: 'verified on the schedule page' }; }
 return { bad: true, note: 'WellSky said OK, but the schedule page does not show this change' };
}
async function apVerify(op, series) {
 var f = null, id = op.newId || op.eventId;
 try {
  var r = await wsGet(apEditUrl(op, op.to, id));
  f = r.status === 200 ? apReadForm(r.text) : null;
 } catch (e) { f = null; }
 if (!f) { return apVerifyWeek(op); }
 var p = f.pairs, wrong = [];
 if (apVal(p, 'caregiver') !== String(op.cg)) { wrong.push('caregiver'); }
 if (apParseClock(apVal(p, 'time_start')) !== op.to.start % 1440 || apParseClock(apVal(p, 'time_end')) !== op.to.end % 1440) { wrong.push('time'); }
 if (apVal(p, 'date_start') !== apMdy(op.date)) { wrong.push('date'); }
 if (op.kind === 'assign' && apVal(p, 'caregiver_rate_type') !== '1') { wrong.push('pay rate type'); }
 if (series) {
  if (apVal(p, 'frequency') !== op.freq0) { wrong.push('how it repeats'); }
  if ((apVal(p, 'repeat_until') || '') !== op.until0) { wrong.push('the series end date'); }
 } else if (apVal(p, 'frequency') !== '10') { wrong.push('it repeats'); }
 if (wrong.length) { return { bad: true, note: 'WellSky saved it, but it does not match: ' + wrong.join(', ') }; }
 return { bad: false, note: series ? 'verified (repeats every week from this day)' : 'verified' };
}
function apKey(s) { return s.start + '-' + s.end + '|' + s.clientId; }
function apShiftText(s, di, clients) {
 var c = clients[s.clientId], n = c ? c.short : 'client';
 return DOW[di] + ' ' + (s.start == null ? 'no time' : fmt12(s.start) + ' \u2013 ' + fmt12(s.end)) + ' ' + n;
}
/* Matches by shift id + day, following any day or series that WellSky split off during the run. */
async function apFinal(cg, ops, s) {
 var r = await wsGet(weekPath(state.weeks));
 var wk = r.status === 200 ? parseWeek(r.text) : null;
 if (!wk) { apLog(s, 'FULL SCHEDULE CHECK FAILED: could not read the schedule page (HTTP ' + r.status + ')'); return false; }
 var want = {}, got = {}, wantInfo = {}, problems = [];
 derive(cg).forEach(function (rows, di) {
  rows.forEach(function (x) {
   if (x.time) {
    var k = (state.splits[x.shift.eventId + '@' + x.shift.date] || x.shift.eventId) + '@' + x.shift.date;
    want[k] = apKey({ start: x.time.start, end: x.time.end, clientId: x.shift.clientId });
    wantInfo[k] = apShiftText({ start: x.time.start, end: x.time.end, clientId: x.shift.clientId }, di, wk.clients);
   }
  });
 });
 (wk.existing[cg] || []).forEach(function (t) { got[t.eventId + '@' + t.date] = { key: apKey(t), text: apShiftText(t, t.di, wk.clients) }; });
 Object.keys(want).forEach(function (k) {
  if (!got[k]) { problems.push('MISSING from WellSky: ' + wantInfo[k]); }
  else if (got[k].key !== want[k]) { problems.push('DIFFERENT in WellSky: mock has ' + wantInfo[k] + ', WellSky has ' + got[k].text); }
 });
 Object.keys(got).forEach(function (k) { if (!want[k]) { problems.push('EXTRA in WellSky (not in the mock): ' + got[k].text); } });
 ops.forEach(function (op) {
  var id = String(op.newId || op.eventId);
  if (op.status === 'ok' && op.kind === 'assign' && wk.opens.some(function (o) { return String(o.eventId) === id && o.date === op.date; })) { problems.push('STILL OPEN in WellSky: ' + apOpLine(op)); }
 });
 var count = Object.keys(want).length;
 if (!problems.length) {
  apLog(s, 'FULL SCHEDULE CHECK: ' + cgName(cg) + '\u2019s week in WellSky matches the mock exactly (' + plural(count, 'shift') + ', every time and client)');
  return true;
 }
 problems.forEach(function (p) { apLog(s, 'FULL SCHEDULE CHECK FAILED | ' + p); });
 return false;
}
function apTag(op) { return (op.series ? ' (ongoing)' : (op.rec ? ' (this day only)' : '')) + (op.cancelled ? ' (was cancelled by office)' : ''); }
function apOpLine(op) {
 var city = infoOf(op.clientId).city;
 return DOW[op.di] + ' ' + apMdy(op.date) + ' | ' + clientShort(op.clientId) + (city ? ' (' + city + ')' : '') + ' | ' + rangeText(op.to) + ' | ' + (op.kind === 'assign' ? 'assign to ' + cgName(op.cg) : 'change time') + apTag(op);
}
function apOpText(op) {
 var city = infoOf(op.clientId).city, who = clientShort(op.clientId) + (city ? ' (' + city + ')' : '');
 var day = DOW[op.di] + ' ' + monthDay(op.date);
 if (op.kind === 'assign') {
  var moved = op.to && (op.to.start !== op.orig.start || op.to.end !== op.orig.end);
  var when = op.series ? 'every ' + DOW[op.di] + ' from ' + monthDay(op.date) : day;
  return 'Assign ' + who + ' \u00B7 ' + when + ' \u00B7 ' + (op.to ? rangeText(op.to) : 'Time TBD') + (moved ? ' (the open shift was ' + rangeText(op.orig) + ')' : '') +
   (op.series ? ' \u2014 ongoing' : (op.rec ? ' \u2014 this day only; the rest of the series stays open' : '')) +
   (op.cancelled ? ' \u2014 was cancelled by office; assigning it puts it back on the schedule' : '');
 }
 return 'Change the time of ' + who + ' \u00B7 ' + day + ' \u00B7 ' + rangeText(op.orig) + ' to ' + rangeText(op.to) + (op.rec ? ' \u2014 this day only' : '');
}
async function apCheckAll(cg) {
 var s = apGet(cg);
 if (s.busy) { return; }
 s.busy = true; s.phase = 'checking'; s.error = ''; s.log = []; s.cur = -1;
 s.ops = apOrder(cg, apOps(cg));
 s.ops.forEach(function (o) { if (o.blocked) { o.status = 'blocked'; o.note = o.blocked; } });
 apDraw(cg);
 try {
  var todo = s.ops.filter(function (o) { return !o.blocked; });
  var wk = todo.length ? await apWeekNow() : null;
  if (todo.length && !wk) { throw new Error('Could not read the schedule page from WellSky. Nothing was changed.'); }
  await pool(todo, 2, async function (o) {
   o.status = 'checking';
   apDraw(cg);
   try {
    var c = await apCheck(o, false, wk);
    o.status = c.problems.length ? 'blocked' : 'ready';
    o.note = c.problems.join('; ');
   } catch (e) { o.status = 'blocked'; o.note = e.message; }
   apDraw(cg);
  });
  s.phase = 'review';
 } catch (e) { s.phase = 'stopped'; s.error = e.message; }
 s.busy = false;
 apDraw(cg);
}
function apStop(s, message) {
 var e = new Error(message);
 e.apStop = true;
 throw e;
}
async function apRun(cg) {
 var s = apGet(cg);
 if (s.busy) { return; }
 s.busy = true; s.stopReq = false; s.phase = 'applying'; s.error = ''; s.summaryBad = false;
 if (!s.log.length || s.log[0].indexOf('mockUp approve') < 0) { s.log.unshift('mockUp approve log - ' + cgName(cg) + ' - ' + (state.ongoing ? 'ongoing, starting the week of ' : 'week of ') + rangeLabel(state.week.dates[0]) + ' - ' + new Date().toLocaleString()); }
 apDraw(cg);
 try {
  var wk = await apWeekNow();
  if (!wk) { apStop(s, 'Could not read the schedule page from WellSky to start. Nothing was changed.'); }
  for (var i = 0; i < s.ops.length; i++) {
   var op = s.ops[i];
   if (op.status === 'ok') { continue; }
   op.status = 'running'; s.cur = i;
   apDraw(cg);
   var chk = await apCheck(op, false, wk);
   if (chk.problems.length) { op.status = 'bad'; op.note = chk.problems.join('; '); apLog(s, 'STOPPED BEFORE SAVING | ' + apOpLine(op) + ' | ' + op.note); apStop(s, 'Stopped before saving: ' + op.note + '.'); }
   op.newId = '';
   if (chk.repeating) {
    op.freq0 = chk.freq; op.until0 = chk.until;
    if (op.wasSplit) { op.newId = String(op.eventId); } else { await apSplit(s, op); }
    chk = await apCheck(op, true, null);
    if (chk.problems.length) {
     op.status = 'bad';
     op.note = (op.wasSplit ? '' : (op.series ? 'WellSky started a new open series from this day, but it was not assigned: ' : 'this day is now its own shift in WellSky (still ' + (op.kind === 'assign' ? 'open' : 'at its old time') + '), but it was not changed: ')) + chk.problems.join('; ');
     apLog(s, 'NOT SAVED | ' + apOpLine(op) + ' | ' + op.note);
     apStop(s, op.note + '. Nothing else was changed.');
    }
   }
   var series = chk.repeating, id = op.newId || op.eventId;
   var r = await bridge({ type: 'mk-write', kind: series ? 'series' : 'shift', path: '/scheduling/edit-shift/' + op.clientId + '/' + id + '/', pairs: apPayload(op, chk.pairs, chk.over) });
   var t = clean(r.text).replace(/<[^>]*>/g, ' ').replace(/^"|"$/g, '').trim();
   if (!(r.status === 200 && /^ok$/i.test(t))) {
    op.status = 'bad'; op.note = apRefusal(r) || ('WellSky did not accept it (HTTP ' + r.status + '): ' + (t.slice(0, 200) || 'empty answer'));
    if (op.newId && !op.wasSplit) { op.note += '. This day was already split off its series in WellSky and is still ' + (op.kind === 'assign' ? 'open' : 'at its old time'); }
    apLog(s, 'NOT SAVED | ' + apOpLine(op) + ' | ' + op.note);
    apStop(s, op.note + '. Nothing else was changed.');
   }
   var v = await apVerify(op, series);
   if (v.bad) { op.status = 'bad'; op.note = v.note; apLog(s, 'CHECK MANUALLY | ' + apOpLine(op) + ' | ' + v.note); apStop(s, v.note + '. Check this shift in WellSky; nothing else was changed.'); }
   /* A cancelled shift's edit form has no status, so the schedule page must now show it as Scheduled for this caregiver. */
   if (op.cancelled) {
    var vw = await apVerifyWeek(op);
    if (vw.bad) {
     op.status = 'bad';
     op.note = 'WellSky saved ' + cgName(op.cg) + ' on this shift, but the schedule page does not show it as Scheduled for them (it may still say Cancelled by Office). Set its status to Scheduled in WellSky';
     apLog(s, 'CHECK MANUALLY | ' + apOpLine(op) + ' | ' + op.note);
     apStop(s, op.note + '. Nothing else was changed.');
    }
    v.note += '; no longer cancelled (shows as Scheduled)';
   }
   op.status = 'ok'; op.note = v.note;
   apLog(s, 'OK | ' + apOpLine(op) + ' | ' + v.note);
   if (s.stopReq && i < s.ops.length - 1) { s.phase = 'stopped'; s.error = 'Stopped as you asked. The shifts above are saved; the rest were not touched.'; s.busy = false; apDraw(cg); return; }
  }
  var okAll = await apFinal(cg, s.ops, s);
  s.phase = 'done';
  s.summaryBad = !okAll;
  s.summary = okAll ? 'All ' + plural(s.ops.length, 'shift') + ' updated. ' + cgName(cg) + '\u2019s whole week in WellSky was checked and matches the mock.' : 'The shifts were saved, but the final check of the whole week found something that does not match the mock. See the log.';
 } catch (e) {
  s.phase = 'stopped';
  s.error = e.apStop ? e.message : 'Stopped: ' + e.message + ' Check the shift in WellSky before trying again.';
  if (!e.apStop) { apLog(s, 'ERROR | ' + e.message); }
 }
 s.busy = false;
 apDraw(cg);
}
function apOpen(cg) {
 var s = apGet(cg);
 if (s.busy) { return; }
 if (s.phase === 'idle' || s.phase === 'stopped' || s.phase === 'review') { apCheckAll(cg); } else { apDraw(cg); }
}
function apDraw(cg) {
 var box = mkBox('approve', cg);
 if (!box) { return; }
 var s = apGet(cg);
 clearNode(box);
 box.classList.toggle('hidden', s.phase === 'idle');
 if (s.phase === 'idle') { return; }
 box.appendChild(el('div', { class: 'mk-act-head' }, [
  el('strong', { text: 'Approve mock for ' + cgName(cg) }),
  el('button', { type: 'button', class: 'mk-act-x', 'aria-label': 'Close', text: '\u00D7', onclick: function () { if (!s.busy) { s.phase = 'idle'; apDraw(cg); } } })
 ]));
 var intro = { checking: 'Checking each shift in WellSky (nothing is changed yet)\u2026', applying: 'Updating WellSky, one shift at a time. Please keep this window open.' }[s.phase];
 if (intro) { box.appendChild(el('p', { class: 'hint', text: intro })); }
 var list = el('ul', { class: 'mk-act-list' });
 s.ops.forEach(function (op) {
  var mark = { pending: '\u2022', checking: '\u2026', ready: '\u2713', blocked: '\u2717', running: '\u25B6', ok: '\u2713', bad: '\u2717' }[op.status];
  var done = op.status === 'ok';
  list.appendChild(el('li', { class: 'mk-act-item ' + (op.status === 'blocked' || op.status === 'bad' ? 'bad' : (done ? 'ok' : '')) + (op.series ? ' ong' : '') }, [
   el('span', { class: 'mk-act-mark', text: mark }),
   el('span', {}, [apOpText(op), (op.note && op.status !== 'ready') ? el('em', { class: 'mk-act-why', text: ' \u2014 ' + op.note }) : null])
  ]));
 });
 if (!s.ops.length) { list.appendChild(el('li', { class: 'mk-act-item', text: 'Nothing to update: this mock has no added shifts or changed times.' })); }
 box.appendChild(list);
 var row = el('div', { class: 'mk-act-actions' });
 if (s.phase === 'review') {
  var blocked = s.ops.filter(function (o) { return o.status === 'blocked'; }).length;
  var assigns = s.ops.filter(function (o) { return o.kind === 'assign'; }).length, retimes = s.ops.length - assigns;
  var ongoing = s.ops.filter(function (o) { return o.series; }).length, oneDay = s.ops.filter(function (o) { return o.rec && !o.series && !o.wasSplit; }).length;
  var cancelled = s.ops.filter(function (o) { return o.cancelled; }).length;
  if (blocked) {
   box.appendChild(el('p', { class: 'mk-act-bad', text: plural(blocked, 'shift') + ' cannot be updated automatically. Fix ' + (blocked === 1 ? 'it' : 'them') + ' (on the Build or Review tab, or in WellSky) and check again. Nothing has been changed.' }));
   row.appendChild(el('button', { type: 'button', class: 'btn btn-primary', text: 'Check again', onclick: function () { apCheckAll(cg); } }));
  } else if (s.ops.length) {
   box.appendChild(el('p', { text: 'Ready: ' + (assigns ? plural(assigns, 'shift') + ' will be assigned to ' + cgName(cg) : '') + (assigns && retimes ? ' and ' : '') + (retimes ? plural(retimes, 'time') + ' will be changed' : '') + ' in WellSky. This changes the real schedule.' }));
   if (ongoing) { box.appendChild(el('p', { class: 'mk-act-ong', text: plural(ongoing, 'shift') + ' will be ongoing: WellSky ends each series before that day and starts a new one there, assigned to ' + cgName(cg) + ' every week until the series\u2019 end date. Earlier weeks are not changed.' })); }
   if (oneDay) { box.appendChild(el('p', { class: 'hint', text: plural(oneDay, 'repeating shift') + ' will change for that one day only (WellSky splits the day off its series first; the rest of the series is not changed).' })); }
   if (cancelled) { box.appendChild(el('p', { class: 'hint', text: plural(cancelled, 'shift is', 'shifts are') + ' Cancelled by Office in WellSky. Assigning ' + cgName(cg) + ' puts ' + (cancelled === 1 ? 'it' : 'them') + ' back on the schedule; mockUp then checks the schedule page shows ' + (cancelled === 1 ? 'it' : 'each one') + ' as Scheduled and stops if not.' })); }
   if (s.ops.some(function (o) { return o.hp; })) { box.appendChild(el('p', { class: 'hint', text: 'High Priority marks are only in mockUp; WellSky has no place for them.' })); }
   row.appendChild(el('button', { type: 'button', class: 'btn btn-danger', text: 'Update WellSky now', onclick: function () {
    if (confirm('Update the real WellSky schedule for ' + cgName(cg) + '?\n\n' + s.ops.length + ' shift' + (s.ops.length === 1 ? '' : 's') + ' will be saved, one at a time.' +
      (ongoing ? '\n' + ongoing + ' of them will be ongoing (every week from that day on).' : '') +
      (cancelled ? '\n' + cancelled + ' of them ' + (cancelled === 1 ? 'is' : 'are') + ' Cancelled by Office and will be put back on the schedule.' : '') + ' WellSky\u2019s own conflict and overtime warnings are not overridden.')) { apRun(cg); }
   } }));
  }
  row.appendChild(el('button', { type: 'button', class: 'btn btn-ghost', text: 'Cancel', onclick: function () { s.phase = 'idle'; apDraw(cg); } }));
 } else if (s.phase === 'applying') {
  row.appendChild(el('button', { type: 'button', class: 'btn btn-ghost btn-sm', text: 'Stop after this shift', onclick: function () { s.stopReq = true; this.disabled = true; this.textContent = 'Stopping\u2026'; } }));
 } else if (s.phase === 'done') {
  box.appendChild(el('p', { class: s.summaryBad ? 'mk-act-bad' : 'mk-act-ok', text: s.summary }));
  box.appendChild(el('p', { class: 'hint', text: 'To see the updated schedule here, save a key first if you need one, then use Reload from WellSky on the Select tab (that clears the mocks in mockUp).' }));
 } else if (s.phase === 'stopped') {
  box.appendChild(el('p', { class: 'mk-act-bad', text: s.error }));
  row.appendChild(el('button', { type: 'button', class: 'btn btn-primary btn-sm', text: 'Check again', onclick: function () { apCheckAll(cg); } }));
 }
 if (s.phase === 'done' || s.phase === 'stopped') {
  row.appendChild(mkCopyBtn(function () { return s.log.join('\n'); }));
  row.appendChild(el('button', { type: 'button', class: 'btn btn-ghost btn-sm', text: 'Close', onclick: function () { s.phase = 'idle'; apDraw(cg); } }));
 }
 if (row.childNodes.length) { box.appendChild(row); }
 if (s.log.length && (s.phase === 'done' || s.phase === 'stopped')) { box.appendChild(mkLogBox(s.log)); }
}
MK_ACTIONS.push({
 id: 'approve', label: 'Approve mock', open: apOpen, draw: apDraw,
 why: function (cg) { return apOps(cg).length ? '' : 'Nothing to update: this mock has no added shifts or changed times.'; }
});
(function () {
 var bad = [];
 function eq(name, got, want) { if (JSON.stringify(got) !== JSON.stringify(want)) { bad.push('approve.js ' + name + ' (got ' + JSON.stringify(got) + ')'); } }
 eq('clock', [apClock(525), apClock(600), apClock(0), apClock(780), apClock(1440 + 30)], ['08:45 AM', '10:00 AM', '12:00 AM', '01:00 PM', '12:30 AM']);
 eq('parse', [apParseClock('08:45 AM'), apParseClock('12:00 AM'), apParseClock('1:00 pm')], [525, 0, 780]);
 eq('ymdhm', [apYmdhm('2027-01-07', 525), apYmdhm('2027-01-07', 1500)], ['202701070845', '202701080100']);
 eq('mdy', apMdy('2027-01-07'), '01/07/2027');
 eq('refusal', [apRefusal({ status: 200, text: '<form><input type="checkbox" name="override_conflicts"><input type="checkbox" name="override_ot"></form>' }).indexOf('a scheduling conflict and overtime') > 0, apRefusal({ status: 200, text: 'ok' })], [true, '']);
 eq('clone id', [apCloneId('__2027011115__308148121__shift', '2027-01-11'), apCloneId('"__2027011115__308148121__shift"', '2027-01-11'), apCloneId('__2027011115__308148121__shift', '2027-01-12'), apCloneId('<html>', '2027-01-11')], ['308148121', '308148121', '', '']);
 var doc = new DOMParser().parseFromString('<form><input type="hidden" name="a" value="1"><input type="checkbox" name="b"><input type="checkbox" name="c" checked><input type="radio" name="r" value="1"><input type="radio" name="r" value="2" checked><select name="s"><option value="">-</option><option value="9" selected>n</option></select><select name="t"></select><input type="submit" value="x"></form>', 'text/html');
 eq('form', apFormPairs(doc.querySelector('form')), [['a', '1'], ['c', 'on'], ['r', '2'], ['s', '9'], ['t', '']]);
 var p = [['x', '1']];
 apSet(p, 'x', '2'); apSet(p, 'y', '3');
 eq('set', p, [['x', '2'], ['y', '3']]);
 if (typeof MK_ACTIONS === 'undefined' || MK_ACTIONS.length !== 2) { bad.push('approve.js actions'); }
 if (bad.length) { mkBanner(bad); }
})();
MK_LOADED.push('approve.js');
