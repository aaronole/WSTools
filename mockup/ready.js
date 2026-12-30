/* mockUp Ready step: preview, PDFs, and the Save/Load key. */
'use strict';
PDF_COLORS.ong = { bg: '#59368D', fg: '#FFFFFF', mute: '#E3D6F2' };
function scheduleModel(cg) {
 var days = derive(cg), orig = 0, add = 0;
 var model = { name: cgName(cg), week: weekLabel(false) + (state.ongoing ? ' (ongoing every week)' : ''), days: [], missing: 0, ong: 0 };
 days.forEach(function (rows, di) {
  var items = rows.map(function (r) {
   var s = r.shift, isAdded = s.kind === 'open';
   var h = hoursOf(r.time ? r.time.start : null, r.time ? r.time.end : null);
   if (isAdded) { add += h; } else { orig += hoursOf(s.start, s.end); }
   if (isAdded && !r.time) { model.missing++; }
   var extra = [];
   if (isAdded && s.visits > 1) { extra.push('Visit ' + s.visit + ' of ' + s.visits); }
   if (isAdded && r.ong) { extra.push(repText(s) || 'Every week'); model.ong++; }
   return {
    time: rangeText(r.time),
    orig: (!isAdded && r.edited && s.start != null) ? fmt12(s.start) + ' \u2013 ' + fmt12(s.end) : '',
    client: clientShort(s.clientId),
    city: infoOf(s.clientId).city,
    visit: extra.join(' \u00B7 '),
    cls: isAdded ? (r.hp ? 'hp' : (r.ong ? 'ong' : 'added')) : 'sched'
   };
  });
  model.days.push({ label: DOW[di] + ' ' + monthDay(state.week.dates[di]), items: items });
 });
 model.orig = orig;
 model.add = add;
 model.total = orig + add;
 model.totalText = 'Total: ' + fmtHrs(orig + add) + ' hrs (Original ' + fmtHrs(orig) + ' + Additional ' + fmtHrs(add) + ')';
 return model;
}
function viewReady(root) {
 state.picked.forEach(ensurePlan);
 ui.sendRoot = el('div', { class: 'mk-send' });
 root.appendChild(ui.sendRoot);
 renderReady();
 loadClientsForPicked();
}
function renderReady() {
 if (!ui.sendRoot) { return; }
 clearNode(ui.sendRoot);
 var models = state.picked.map(scheduleModel);
 var tbd = models.reduce(function (n, m) { return n + m.missing; }, 0);
 if (tbd) {
  ui.sendRoot.appendChild(el('p', { class: 'notice', text: plural(tbd, 'added shift') + ' still ' + (tbd === 1 ? 'has' : 'have') + ' no time and will print as \u201CTime TBD\u201D. Go Back to Review to set ' + (tbd === 1 ? 'it' : 'them') + '.' }));
 }
 if (state.ongoing) {
  ui.sendRoot.appendChild(el('p', { class: 'hint', text: 'Ongoing mock: the week shown is an example. Purple shifts repeat every week from that day on once you approve them.' }));
 }
 var top = el('div', { class: 'mk-send-top mk-ready-top' }, [
  el('button', { type: 'button', class: 'btn btn-primary', id: 'saveKeyBtn', text: 'Save key (.xlsx)', title: 'A checkpoint of every mock, so you can pick up where you left off later', onclick: saveKey })
 ]);
 if (models.length > 1) {
  top.appendChild(el('button', { type: 'button', class: 'btn btn-primary', text: 'Save all (.pdf)', onclick: function () { savePdf(models, state.ongoing ? 'Ongoing schedules.pdf' : 'Schedules.pdf'); } }));
 }
 ui.sendRoot.appendChild(top);
 models.forEach(function (m) {
  ui.sendRoot.appendChild(el('section', { class: 'card mk-sendcard' }, [
   el('div', { class: 'mk-send-top' }, [el('button', { type: 'button', class: 'btn btn-primary', text: 'Save as PDF', onclick: function () { savePdf([m], m.name + (state.ongoing ? ' ongoing schedule.pdf' : ' schedule.pdf')); } })]),
   previewEl(m)
  ]));
 });
}
function previewEl(m) {
 var grid = el('div', { class: 'mk-pv-grid' });
 m.days.forEach(function (d) {
  var col = el('div', { class: 'mk-pv-col' }, [el('div', { class: 'mk-pv-head', text: d.label })]);
  d.items.forEach(function (it) {
   col.appendChild(el('div', { class: 'mk-pv-tile ' + it.cls }, [
    it.orig ? el('div', { class: 'mk-pv-orig', text: it.orig }) : null,
    el('div', { class: 'mk-pv-time', text: it.time }),
    el('div', { text: it.client }),
    it.city ? el('div', { class: 'mk-pv-city', text: it.city }) : null,
    it.visit ? el('div', { class: 'mk-pv-city', text: it.visit }) : null
   ]));
  });
  grid.appendChild(col);
 });
 return el('div', { class: 'mk-pv' }, [
  el('div', { class: 'mk-pv-top' }, [
   el('div', {}, [el('div', { class: 'mk-pv-name', text: m.name }), el('div', { class: 'mk-pv-week', text: 'Week of ' + m.week })]),
   el('div', { class: 'mk-pv-brand' }, [el('div', { text: 'STONEBRIDGE HOME CARE' }), el('div', { class: 'mk-pv-total', text: m.totalText })])
  ]),
  grid,
  el('div', { class: 'mk-pv-legend' }, [
   el('span', {}, [el('i', { class: 'mk-sw sched' }), ' Scheduled shifts']),
   el('span', {}, [el('i', { class: 'mk-sw added' }), ' Added shifts']),
   m.ong ? el('span', {}, [el('i', { class: 'mk-sw ong' }), ' Added ongoing (every week)']) : null,
   el('span', {}, [el('i', { class: 'mk-sw hp' }), ' High Priority']),
   el('em', { text: 'Hours count a 1-hour minimum for each shift.' })
  ])
 ]);
}
var KEY_COLS = ['Day', 'Date', 'Type', 'Client', 'City', 'Start', 'End', 'Visit', 'High Priority', 'Manual Time',
 'Original Date', 'Original Start', 'Original End', 'Shift ID', 'Client ID', 'Order', 'Ongoing'];
var KEY_WIDTHS = [7, 12, 11, 20, 18, 11, 11, 9, 13, 12, 13, 14, 14, 14, 12, 8, 10];
function sheetName(base, used) {
 var n = String(base || 'Caregiver').replace(/[\[\]:*?\/\\]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 31) || 'Caregiver';
 var out = n, k = 2;
 while (used.indexOf(out.toLowerCase()) > -1) {
  var suf = ' (' + k++ + ')';
  out = n.slice(0, 31 - suf.length) + suf;
 }
 used.push(out.toLowerCase());
 return out;
}
function keySheet(cg, used) {
 var dates = state.week.dates, days = derive(cg), m = scheduleModel(cg);
 var rows = [
  [{ v: KEY_TITLE, s: 2 }],
  [{ v: 'Week start', s: 3 }, dates[0]],
  [{ v: 'Week end', s: 3 }, dates[6]],
  [{ v: 'Caregiver', s: 3 }, cgName(cg)],
  [{ v: 'Caregiver ID', s: 3 }, String(cg)],
  [{ v: 'Hours', s: 3 }, m.totalText.replace(/^Total: /, '')],
  [{ v: 'Mode', s: 3 }, state.ongoing ? 'Ongoing' : 'Week'],
  [],
  KEY_COLS.map(function (c) { return { v: c, s: 1 }; })
 ];
 days.forEach(function (list, di) {
  list.forEach(function (r) {
   var s = r.shift, isAdded = s.kind === 'open', ed = getEdit(cg, r.id);
   rows.push([
    DOW[di], dates[di], isAdded ? 'Added' : 'Scheduled', clientShort(s.clientId), infoOf(s.clientId).city,
    r.time ? fmt12(r.time.start) : '', r.time ? fmt12(r.time.end) : '',
    s.visits > 1 ? s.visit + ' of ' + s.visits : '',
    (isAdded && ed && ed.hp) ? 'Yes' : '', (ed && ed.time) ? 'Yes' : '',
    s.date, s.start != null ? fmt12(s.start) : '', s.end != null ? fmt12(s.end) : '',
    r.id, String(s.clientId), state.plan[cg][di].indexOf(r.id),
    (isAdded && r.ong) ? 'Yes' : ''
   ]);
  });
 });
 return { name: sheetName(cgShort(cg), used), rows: rows, widths: KEY_WIDTHS, freezeRow: 9 };
}
function keyFilename() {
 var d = state.week.dates, names = state.picked.map(cgShort);
 var head = monthDayYear(d[0]) + ' - ' + monthDayYear(d[6]) + (state.ongoing ? ' - mockUp Ongoing Key - ' : ' - mockUp Key - ');
 var list = names.join(', '), room = 170 - head.length;
 if (list.length > room) {
  var out = [], len = 0;
  for (var i = 0; i < names.length; i++) {
   if (len + names[i].length + 2 > room - 12) { break; }
   out.push(names[i]);
   len += names[i].length + 2;
  }
  list = out.join(', ') + ' +' + (names.length - out.length) + ' more';
 }
 return (head + list).replace(/[\\\/:*?"<>|]/g, '') + '.xlsx';
}
function saveKey() {
 if (!state.picked.length || !state.week) { return; }
 var used = [];
 var sheets = state.picked.map(function (cg) { return keySheet(cg, used); });
 downloadBytes(buildXlsx(sheets), keyFilename(), 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
}
function parseTimeCell(v) {
 if (typeof v === 'number') { return (v >= 0 && v < 1) ? Math.round(v * 1440) : null; }
 var m = String(v == null ? '' : v).trim().match(/^(\d{1,2}):(\d{2})(?::\d{2})?\s*([AaPp])\.?[Mm]?\.?$/);
 if (!m) { return null; }
 var h = Number(m[1]) % 12;
 if (/p/i.test(m[3])) { h += 12; }
 return h * 60 + Number(m[2]);
}
function parseDateCell(v) {
 if (typeof v === 'number') {
  var d = new Date(Date.UTC(1899, 11, 30) + Math.round(v) * 86400000);
  return d.getUTCFullYear() + '-' + pad(d.getUTCMonth() + 1) + '-' + pad(d.getUTCDate());
 }
 var s = String(v == null ? '' : v).trim();
 if (/^\d{4}-\d{2}-\d{2}/.test(s)) { return s.slice(0, 10); }
 return mdyToIso(s);
}
function parseKeySheet(sheet) {
 var meta = {}, hdr = -1, r;
 for (r = 0; r < Math.min(sheet.rows.length, 20); r++) {
  var row = sheet.rows[r] || [], label = String(row[0] == null ? '' : row[0]).trim().toLowerCase();
  if (label === 'day') { hdr = r; break; }
  if (label) { meta[label] = row[1]; }
 }
 if (hdr < 0 || meta['caregiver id'] == null || meta['week start'] == null) { return null; }
 var cols = {};
 (sheet.rows[hdr] || []).forEach(function (h, i) { cols[String(h == null ? '' : h).trim().toLowerCase()] = i; });
 function cell(row, name) { var i = cols[name]; return i == null || row[i] == null ? '' : row[i]; }
 var rows = [];
 for (r = hdr + 1; r < sheet.rows.length; r++) {
  var rw = sheet.rows[r];
  if (!rw) { continue; }
  var shiftId = String(cell(rw, 'shift id')).trim();
  if (!shiftId) { continue; }
  rows.push({
   type: String(cell(rw, 'type')).trim().toLowerCase() === 'added' ? 'added' : 'scheduled',
   date: parseDateCell(cell(rw, 'date')), shiftId: shiftId,
   client: String(cell(rw, 'client')).trim(), city: String(cell(rw, 'city')).trim(),
   start: parseTimeCell(cell(rw, 'start')), end: parseTimeCell(cell(rw, 'end')),
   hp: /^y/i.test(String(cell(rw, 'high priority'))), manual: /^y/i.test(String(cell(rw, 'manual time'))),
   ong: /^y/i.test(String(cell(rw, 'ongoing'))),
   order: Number(cell(rw, 'order')) || 0
  });
 }
 return {
  name: sheet.name, cgId: String(meta['caregiver id']).trim(), cgName: String(meta['caregiver'] == null ? sheet.name : meta['caregiver']).trim(),
  weekStart: parseDateCell(meta['week start']), mode: /ongoing/i.test(String(meta['mode'] == null ? '' : meta['mode'])) ? 'ongoing' : 'week', rows: rows
 };
}
function whyGone(shiftId) {
 var other = state.shiftById['e' + String(shiftId).slice(1)];
 if (other) { return 'now on ' + cgName(other.cg) + '\u2019s WellSky schedule'; }
 return 'no longer an open shift (it was cancelled or changed)';
}
function applyKey(parsed, fileName) {
 var problems = [], loaded = 0;
 state.picked = []; state.plan = {}; state.edits = {}; state.gone = {};
 parsed.forEach(function (ks) {
  var cg = ks.cgId;
  if (!state.cgById[cg]) { problems.push('\u201C' + ks.cgName + '\u201D is not an active caregiver in WellSky anymore, so that mock was skipped.'); return; }
  if (state.picked.indexOf(cg) > -1) { problems.push('\u201C' + ks.cgName + '\u201D appears on more than one sheet; only the first was used.'); return; }
  state.picked.push(cg);
  loaded++;
  ensurePlan(cg);
  var added = [];
  ks.rows.forEach(function (r) {
   if (r.type === 'added') { added.push(r); return; }
   var s = state.shiftById[r.shiftId];
   if (!s || s.kind !== 'existing' || s.cg !== cg) {
    problems.push(cgName(cg) + ': a scheduled shift for ' + (r.client || 'a client') + ' (' + (r.date || '?') + ') is no longer on their WellSky schedule, so it was skipped.');
    return;
   }
   if (r.manual && r.start != null && r.end != null && (r.start !== s.start || r.end !== s.end)) { setEdit(cg, r.shiftId).time = { start: r.start, end: r.end }; }
  });
  added.sort(function (a, b) { return a.order - b.order; });
  added.forEach(function (r) {
   var s = state.shiftById[r.shiftId], di = state.week.dates.indexOf(r.date);
   if (!s || s.kind !== 'open') {
    state.gone[cg] = goneFor(cg).concat([{
     id: r.shiftId, di: di > -1 ? di : 0, order: r.order, client: r.client || 'Client', city: r.city,
     time: (r.start != null && r.end != null) ? fmt12(r.start) + ' \u2013 ' + fmt12(r.end) : '', reason: whyGone(r.shiftId)
    }]);
    return;
   }
   if (di < 0) { di = s.di; }
   var list = state.plan[cg][di];
   if (list.indexOf(r.shiftId) > -1) { return; }
   list.splice(Math.min(r.order, list.length), 0, r.shiftId);
   if (r.hp) { setEdit(cg, r.shiftId).hp = true; }
   if (r.ong && !state.ongoing) { setEdit(cg, r.shiftId).ong = true; }
   if (r.manual && r.start != null && r.end != null) { setEdit(cg, r.shiftId).time = { start: r.start, end: r.end }; }
  });
 });
 state.activeCg = state.picked[0] || null;
 state.keyReport = { file: fileName, loaded: loaded, problems: problems };
}
/* Ongoing keys load into Ongoing mode (next week as the example week). A repeating shift keeps its id from week to week,
   so an ongoing key still matches later on, as long as WellSky's series has not changed. */
async function loadKey(file) {
 var st = $('selStatus');
 function say(t) { if (st) { st.textContent = t; } }
 state.keyMsg = '';
 try {
  say('Reading ' + file.name + '\u2026');
  var sheets = await readXlsx(await file.arrayBuffer());
  var parsed = sheets.map(parseKeySheet).filter(Boolean);
  if (!parsed.length) { throw new Error('That file does not look like a mockUp key (no caregiver sheets were found).'); }
  var ong = parsed.some(function (p) { return p.mode === 'ongoing'; }), target;
  if (ong) {
   if (!recOk()) { throw new Error('That is an Ongoing key. Ongoing needs the newest mockUp bookmark: delete yours and drag the new mockUp button from the WSTools home page.'); }
   target = ONGOING_WEEKS;
  } else {
   var start = parsed[0].weekStart;
   if (!start || parsed.some(function (p) { return p.weekStart !== start; })) { throw new Error('The sheets in that key are not all for the same week.'); }
   var diff = dayDiff(state.week.dates[0], start);
   target = state.weeks + diff / 7;
   if (diff % 7 !== 0 || target < 0 || target > 2 || (state.bmVersion < BOOKMARK_VERSION && target !== DEFAULT_WEEKS)) {
    var why = (state.bmVersion < BOOKMARK_VERSION && target >= 0 && target <= 2)
     ? 'Your mockUp bookmark is an older version, so only Next week can be loaded.'
     : 'mockUp can only load this week, next week, or two weeks out.';
    throw new Error('That key is for the week of ' + rangeLabel(start) + '. ' + why);
   }
  }
  if (hasMocks() && !confirm('Loading a key replaces the mocks you have now. Continue?')) { refreshSelect(); return; }
  var prevOng = state.ongoing;
  state.ongoing = ong;
  if (target !== state.weeks) {
   say(ong ? 'That is an Ongoing key. Loading next week from WellSky\u2026' : 'That key is for the week of ' + rangeLabel(parsed[0].weekStart) + '. Loading that week from WellSky\u2026');
   var prev = state.weeks;
   state.weeks = target;
   try {
    await loadAll();
    renderSelChips();
    refreshSelect();
    await loadOpenInfo();
   } catch (e) { state.weeks = prev; state.ongoing = prevOng; throw e; }
  }
  state.cgKind = ong ? 'ong' : 'all';
  state.openKind = 'all';
  applyKey(parsed, file.name);
  renderSelChips();
  refreshSelect();
  loadClientsForPicked();
 } catch (e) {
  state.dataReady = !!state.week && state.dataReady;
  state.keyMsg = 'Could not load that key: ' + e.message;
  refreshSelect();
 }
}
MK_LOADED.push('ready.js');
