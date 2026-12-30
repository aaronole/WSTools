/* mockUp screens: header and steps, Select, Build (with dragging), Review. */
'use strict';
var KINDS = [{ k: 'all', name: 'All' }, { k: 'one', name: 'One-time' }, { k: 'ong', name: 'Ongoing' }];
function kindChips(cur, onPick, label) {
 var g = el('div', { class: 'chips mk-kind-chips', role: 'group', 'aria-label': label });
 KINDS.forEach(function (x) {
  g.appendChild(el('button', { type: 'button', class: 'chip' + (cur === x.k ? ' active' : ''), 'aria-pressed': cur === x.k ? 'true' : 'false', text: x.name,
   onclick: function () { onPick(x.k); } }));
 });
 return g;
}
function kindMatch(kind, ong) { return kind === 'all' || (kind === 'ong' ? ong : !ong); }
function tileOng(cg, s, id) { return s.kind === 'open' ? wantsOngoing(cg, id) : isOng(s); }
function updateHeader() {
 var idx = STEPS.indexOf(state.step), ol = $('steps');
 clearNode(ol);
 STEPS.forEach(function (s, i) {
  ol.appendChild(el('li', { class: 'mk-step ' + (i === idx ? 'current' : (i < idx ? 'done' : 'todo')), 'aria-current': i === idx ? 'step' : null },
   [el('span', { class: 'mk-step-n', text: String(i + 1) }), ' ' + STEP_LABELS[s]]));
 });
 $('backBtn').disabled = idx === 0;
 var nx = $('nextBtn');
 nx.removeAttribute('title');
 if (state.step === 'ready') { nx.textContent = 'START OVER'; nx.disabled = false; return; }
 nx.textContent = 'Next';
 if (state.step === 'select') { nx.disabled = !(state.picked.length && state.dataReady); }
 else if (state.step === 'build' && goneCount() > 0) { nx.disabled = true; nx.title = 'Remove the unavailable shifts first'; }
 else { nx.disabled = false; }
}
function saveScroll() {
 if (state.step === 'build' && ui.openBody && ui.cgBody) {
  state.scroll.build = { open: [ui.openBody.scrollTop, ui.openBody.scrollLeft], cg: [ui.cgBody.scrollTop, ui.cgBody.scrollLeft] };
 }
}
function go(step) {
 saveScroll();
 clearDrop();
 state.step = step;
 state.editing = null;
 var root = $('stepRoot');
 clearNode(root);
 ui = {};
 $('main').classList.toggle('mk-fit', step === 'build');
 $('main').scrollTop = 0;
 if (step === 'select') { viewSelect(root); }
 else if (step === 'build') { viewBuild(root); }
 else if (step === 'review') { viewReview(root); }
 else { viewReady(root); }
 updateHeader();
}
function goNext() {
 var i = STEPS.indexOf(state.step);
 if (state.step === 'ready') { startOver(); return; }
 if (state.step === 'select' && !(state.picked.length && state.dataReady)) { return; }
 if (state.step === 'build' && goneCount() > 0) { flash('Remove the unavailable shifts (red) first.'); return; }
 go(STEPS[i + 1]);
}
function goBack() { var i = STEPS.indexOf(state.step); if (i > 0) { go(STEPS[i - 1]); } }
function startOver() {
 if (!confirm('Start over? This clears the caregivers you picked and every mock schedule.')) { return; }
 state.picked = []; state.plan = {}; state.edits = {}; state.gone = {}; state.keyReport = null;
 state.area = REGIONS[0]; state.multi = false; state.activeCg = null; state.editing = null; state.scroll = {};
 state.openKind = 'all'; state.cgKind = state.ongoing ? 'ong' : 'all';
 go('select');
}
function refreshView() {
 if (dragging) { refreshPending = true; return; }
 if (state.step === 'build') { renderOpen(); renderCg(); }
 else if (state.step === 'review') { if (!state.editing) { renderReview(); } }
 else if (state.step === 'ready') { renderReady(); }
 else { refreshSelect(); }
}
function debounce(fn, ms) { var t = null; return function () { clearTimeout(t); t = setTimeout(fn, ms); }; }
function loadClientsForPicked() {
 ensureInfo(pickedExistingClientIds(), debounce(refreshView, 250));
 loadRec(pickedExistingShifts(), recProgress);
}
function viewSelect(root) {
 var weekSel = el('select', { class: 'mk-week-select', id: 'weekSel', 'aria-label': 'Week' });
 var loadBtn = el('button', { type: 'button', class: 'btn btn-ghost btn-sm', id: 'loadKeyBtn', text: 'Load key (.xlsx)' });
 var fileIn = el('input', { type: 'file', id: 'keyFile', class: 'mk-file', tabindex: '-1', 'aria-hidden': 'true', accept: '.xlsx,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' });
 var weekNote = el('p', { class: 'hint', id: 'weekNote' });
 var chips = el('div', { class: 'mk-chips', id: 'selChips' });
 var input = el('input', { type: 'text', class: 'mk-input', id: 'selInput', placeholder: 'Search for a caregiver\u2026', autocomplete: 'off', 'aria-label': 'Search for a caregiver' });
 var list = el('ul', { class: 'mk-combo-list hidden', id: 'selList', role: 'listbox' });
 var box = el('div', { class: 'mk-combo' }, [el('div', { class: 'mk-combo-box' }, [chips, input]), list]);
 var caption = el('p', { class: 'mk-caption', id: 'selCaption' });
 var status = el('p', { class: 'hint status-line', id: 'selStatus', 'aria-live': 'polite' });
 var report = el('div', { id: 'keyReport' });
 var reload = el('button', { type: 'button', class: 'link-btn mk-reload', id: 'selReload', text: 'Reload from WellSky' });
 root.appendChild(el('section', { class: 'card mk-select' }, [
  el('div', { class: 'mk-select-top' }, [
   el('div', { class: 'mk-week' }, [el('label', { class: 'mk-label', for: 'weekSel', text: 'Week' }), weekSel]),
   el('div', { class: 'mk-select-keys' }, [loadBtn, fileIn])
  ]),
  weekNote,
  el('p', { class: 'mk-label mk-label-gap', text: 'Caregivers' }),
  box, caption, status, report,
  el('div', { class: 'mk-reload-row' }, [reload])
 ]));
 weekSel.addEventListener('change', function () { changeWeek(weekSel.value === 'ong' ? 'ong' : Number(weekSel.value)); });
 loadBtn.addEventListener('click', function () { fileIn.click(); });
 fileIn.addEventListener('change', function () {
  var f = fileIn.files && fileIn.files[0];
  fileIn.value = '';
  if (f) { loadKey(f); }
 });
 input.addEventListener('input', renderSelList);
 input.addEventListener('focus', renderSelList);
 input.addEventListener('blur', function () { setTimeout(function () { list.classList.add('hidden'); }, 150); });
 input.addEventListener('keydown', function (e) {
  if (e.key === 'Enter') {
   e.preventDefault();
   var first = list.querySelector('li[data-id]');
   if (first) { pickCg(first.getAttribute('data-id')); }
  } else if (e.key === 'Backspace' && !input.value && state.picked.length) {
   unpickCg(state.picked[state.picked.length - 1]);
  } else if (e.key === 'Escape') { list.classList.add('hidden'); }
 });
 reload.addEventListener('click', function () { reloadAll(null); });
 renderSelChips();
 refreshSelect();
}
function renderSelChips() {
 var chips = $('selChips');
 if (!chips) { return; }
 clearNode(chips);
 state.picked.forEach(function (id) {
  chips.appendChild(el('span', { class: 'mk-chip' }, [cgName(id),
   el('button', { type: 'button', class: 'mk-chip-x', 'aria-label': 'Remove ' + cgName(id), text: '\u2715', onclick: function () { unpickCg(id); } })]));
 });
}
function renderSelList() {
 var list = $('selList'), input = $('selInput');
 if (!list || !input) { return; }
 var q = input.value.trim().toLowerCase();
 var matches = state.caregivers.filter(function (c) {
  return state.picked.indexOf(c.id) < 0 && (!q || c.display.toLowerCase().indexOf(q) > -1 || c.name.toLowerCase().indexOf(q) > -1);
 });
 clearNode(list);
 matches.slice(0, 60).forEach(function (c) {
  list.appendChild(el('li', { 'data-id': c.id, role: 'option', class: 'mk-opt', text: c.display, onmousedown: function (e) { e.preventDefault(); pickCg(c.id); } }));
 });
 if (!matches.length) { list.appendChild(el('li', { class: 'mk-opt mk-opt-empty', text: state.caregivers.length ? 'No caregivers match.' : 'No caregivers loaded yet.' })); }
 else if (matches.length > 60) { list.appendChild(el('li', { class: 'mk-opt mk-opt-empty', text: 'Keep typing to narrow the list (' + matches.length + ' match).' })); }
 list.classList.remove('hidden');
}
function pickCg(id) {
 if (state.picked.indexOf(id) < 0) { state.picked.push(id); }
 var input = $('selInput');
 if (input) { input.value = ''; input.focus(); }
 renderSelChips(); renderSelList(); updateHeader();
}
function unpickCg(id) {
 state.picked = state.picked.filter(function (x) { return x !== id; });
 if (state.activeCg === id) { state.activeCg = state.picked[0] || null; }
 renderSelChips();
 if (!$('selList').classList.contains('hidden')) { renderSelList(); }
 updateHeader();
}
function fillWeekOptions() {
 var sel = $('weekSel');
 if (!sel) { return; }
 var oldBookmark = state.bmVersion < BOOKMARK_VERSION;
 clearNode(sel);
 WEEK_OPTIONS.forEach(function (o) {
  var label = o.name;
  if (state.week) { label += ' (' + rangeLabel(isoAddDays(state.week.dates[0], 7 * (o.n - state.weeks))) + ')'; }
  sel.appendChild(el('option', { value: String(o.n), selected: !state.ongoing && o.n === state.weeks, disabled: oldBookmark && o.n !== DEFAULT_WEEKS, text: label }));
 });
 var ongLabel = 'Ongoing (repeating shifts)';
 if (state.week) { ongLabel += ' \u00B7 starting ' + rangeLabel(isoAddDays(state.week.dates[0], 7 * (ONGOING_WEEKS - state.weeks))); }
 sel.appendChild(el('option', { value: 'ong', selected: state.ongoing, disabled: !recOk(), text: ongLabel }));
 sel.value = state.ongoing ? 'ong' : String(state.weeks);
 var note = $('weekNote');
 if (note) {
  if (oldBookmark) {
   note.textContent = 'Your mockUp bookmark is an older version, so only Next week can be loaded. Delete it and drag the new mockUp button from the WSTools home page to unlock This week, Two weeks out and Ongoing.';
  } else if (!recOk()) {
   note.textContent = 'Ongoing schedules and repeating shifts need the newest mockUp bookmark. Delete yours and drag the new mockUp button from the WSTools home page.';
  } else if (state.ongoing) {
   note.textContent = 'Ongoing: only repeating open shifts are offered, using next week as the example week. Approving gives the caregiver each shift every week from that day on.';
  } else {
   note.textContent = '';
  }
 }
}
function renderKeyReport() {
 var box = $('keyReport');
 if (!box) { return; }
 clearNode(box);
 var r = state.keyReport;
 if (!r) { return; }
 var kids = [el('p', { class: 'mk-keyline', text: 'Loaded ' + plural(r.loaded, 'mock') + ' from \u201C' + r.file + '\u201D.' })];
 var gone = goneCount();
 if (gone) {
  kids.push(el('p', { class: 'mk-keybad', text: '\u26A0 ' + plural(gone, 'saved shift is', 'saved shifts are') + ' no longer available. They show in red on the Build tab and must be removed before you can continue.' }));
 }
 state.picked.forEach(function (cg) {
  goneFor(cg).forEach(function (g) {
   kids.push(el('p', { class: 'mk-keybad mk-keyitem', text: cgName(cg) + ': ' + g.client + (g.city ? ' (' + g.city + ')' : '') + ', ' + DOW[g.di] + ' ' + monthDay(state.week.dates[g.di]) + (g.time ? ', ' + g.time : '') + ' \u2014 ' + g.reason + '.' }));
  });
 });
 r.problems.forEach(function (p) { kids.push(el('p', { class: 'mk-keywarn', text: p })); });
 box.appendChild(el('div', { class: 'notice mk-keybox' }, kids));
}
function refreshSelect() {
 var cap = $('selCaption'), st = $('selStatus');
 if (!cap || !st) { return; }
 fillWeekOptions();
 cap.textContent = '';
 cap.appendChild(document.createTextNode(plural(state.caregivers.length, 'caregiver') + (state.ongoing ? ' \u00B7 ongoing schedules starting the week of ' : ' for the week of ')));
 cap.appendChild(el('strong', { text: weekLabel(true) }));
 if (state.keyMsg) { st.textContent = state.keyMsg; }
 else if (state.loadError) { st.textContent = 'Could not load: ' + state.loadError; }
 else if (!state.dataReady) {
  st.textContent = state.infoTotal
   ? 'Loading open shifts\u2026 looked up ' + state.infoDone + ' of ' + plural(state.infoTotal, 'client') + ' that ' + (state.infoTotal === 1 ? 'has' : 'have') + ' open shifts.'
   : 'Loading open shifts\u2026';
 } else { st.textContent = 'Open shifts are ready.' + recStatus(); }
 var busy = !state.dataReady && !state.loadError, sel = $('weekSel'), lb = $('loadKeyBtn');
 if (sel) { sel.disabled = busy; }
 if (lb) { lb.disabled = !state.dataReady; lb.title = state.dataReady ? '' : 'Available once WellSky finishes loading'; }
 renderKeyReport();
 updateHeader();
}
async function reloadAll(newWeeks) {
 var prevWeeks = state.weeks, prevReady = state.dataReady;
 if (newWeeks != null) { state.weeks = newWeeks; }
 state.dataReady = false; state.loadError = ''; state.keyMsg = ''; state.infoTotal = 0;
 var st = $('selStatus'), sel = $('weekSel'), lb = $('loadKeyBtn');
 if (st) { st.textContent = 'Loading from WellSky\u2026'; }
 if (sel) { sel.disabled = true; }
 if (lb) { lb.disabled = true; }
 updateHeader();
 try {
  await loadAll();
  renderSelChips();
  refreshSelect();
  await loadOpenInfo();
 } catch (e) {
  state.weeks = prevWeeks;
  state.dataReady = prevReady && !!state.week;
  state.loadError = e.message;
 }
 refreshSelect();
}
/* v is 0, 1, 2 (a week) or 'ong' (Ongoing: repeating shifts only, using next week as the example week). */
async function changeWeek(v) {
 var ong = v === 'ong', w = ong ? ONGOING_WEEKS : v;
 if (ong === state.ongoing && w === state.weeks) { return; }
 if (hasMocks() && !confirm('Changing the week clears the mocks you have built. Continue?')) { fillWeekOptions(); return; }
 var prevOng = state.ongoing;
 state.ongoing = ong;
 state.cgKind = ong ? 'ong' : 'all';
 state.openKind = 'all';
 if (w === state.weeks && state.week) { clearMocks(); refreshSelect(); return; }
 await reloadAll(w);
 if (state.loadError) { state.ongoing = prevOng; state.cgKind = prevOng ? 'ong' : 'all'; refreshSelect(); }
}
function viewBuild(root) {
 state.picked.forEach(ensurePlan);
 if (state.picked.indexOf(state.activeCg) < 0) { state.activeCg = state.picked[0]; }
 ui.openHead = el('div', { class: 'mk-panel-head' });
 ui.openBody = el('div', { class: 'mk-panel-body' });
 ui.openFoot = el('div', { class: 'mk-panel-foot' });
 ui.cgHead = el('div', { class: 'mk-panel-head mk-cg-head' });
 ui.cgBody = el('div', { class: 'mk-panel-body' });
 root.appendChild(el('section', { class: 'mk-panel mk-open', 'aria-label': 'Open shifts' }, [ui.openHead, ui.openBody, ui.openFoot]));
 root.appendChild(el('section', { class: 'mk-panel mk-cgpanel', 'aria-label': 'Caregiver week' }, [ui.cgHead, ui.cgBody]));
 renderOpen();
 renderCg();
 var sc = state.scroll.build;
 if (sc) {
  ui.openBody.scrollTop = sc.open[0]; ui.openBody.scrollLeft = sc.open[1];
  ui.cgBody.scrollTop = sc.cg[0]; ui.cgBody.scrollLeft = sc.cg[1];
 }
 loadClientsForPicked();
}
function visibleOpens() {
 var kind = state.ongoing ? 'ong' : (recOk() ? state.openKind : 'all');
 return state.opens.filter(function (o) {
  return infoOf(o.clientId).regions.indexOf(state.area) > -1 && (state.multi || addCount(o.id) === 0) && kindMatch(kind, isOng(o));
 });
}
function missingAreaClients() {
 if (!state.dataReady) { return []; }
 var seen = {}, out = [];
 state.opens.forEach(function (o) {
  if (seen[o.clientId]) { return; }
  seen[o.clientId] = 1;
  var info = infoOf(o.clientId);
  if (!info.regions.length) { out.push(clientShort(o.clientId) + (info.failed ? ' (page did not load)' : '')); }
 });
 return out.sort();
}
function dayHead(di) { return el('div', { class: 'mk-dayhead' }, [el('strong', { text: DOW[di].toUpperCase() }), ' ' + monthDay(state.week.dates[di])]); }
function visitBadge(s, withTimes) {
 if (s.visits < 2) { return null; }
 var t = withTimes && s.start != null && s.end != null ? ' \u00B7 ' + fmtShort(s.start) + '\u2013' + fmtShort(s.end) : '';
 return el('span', { class: 'mk-visit', text: 'Visit ' + s.visit + ' of ' + s.visits + t });
}
function repBadge(text) { return text ? el('span', { class: 'mk-rep', text: text }) : null; }
function renderOpen() {
 if (!ui.openBody) { return; }
 var sT = ui.openBody.scrollTop, sL = ui.openBody.scrollLeft;
 clearNode(ui.openHead);
 ui.openHead.appendChild(el('h2', { class: 'mk-panel-title', text: state.ongoing ? 'Ongoing open shifts' : 'Open shifts' }));
 var right = el('div', { class: 'mk-head-right' }), missing = missingAreaClients();
 if (recOk() && state.recDone < state.recTotal) {
  right.appendChild(el('span', { class: 'mk-recnote', 'aria-live': 'polite', text: 'Checking repeats\u2026 ' + state.recDone + ' of ' + state.recTotal }));
 }
 if (missing.length) {
  right.appendChild(el('details', { class: 'mk-warn' }, [
   el('summary', { text: '\u26A0 ' + plural(missing.length, 'client') + ' missing an area tag' }),
   el('div', { class: 'mk-warn-body' }, [el('p', { text: missing.join(', ') }), el('p', { class: 'hint', text: 'Their open shifts are hidden from the lists.' })])
  ]));
 }
 if (recOk() && !state.ongoing) {
  right.appendChild(kindChips(state.openKind, function (k) { state.openKind = k; renderOpen(); }, 'Show open shifts'));
 }
 var areas = el('div', { class: 'chips mk-area-chips', role: 'group', 'aria-label': 'Area' });
 REGIONS.forEach(function (r) {
  areas.appendChild(el('button', { type: 'button', class: 'chip' + (state.area === r ? ' active' : ''), 'aria-pressed': state.area === r ? 'true' : 'false', text: r,
   onclick: function () { state.area = r; renderOpen(); } }));
 });
 right.appendChild(areas);
 ui.openHead.appendChild(right);
 var vis = visibleOpens(), byDay = [[], [], [], [], [], [], []];
 vis.forEach(function (o) { byDay[o.di].push(o); });
 var grid = el('div', { class: 'mk-grid' });
 byDay.forEach(function (list, di) {
  list.sort(function (a, b) { return byStart(a, b) || clientShort(a.clientId).localeCompare(clientShort(b.clientId)); });
  var col = el('div', { class: 'mk-daycol' }, [dayHead(di)]), wrap = el('div', { class: 'mk-daylist' });
  if (!list.length) { wrap.appendChild(el('div', { class: 'mk-none', text: '\u2014' })); }
  list.forEach(function (o) { wrap.appendChild(openTile(o)); });
  col.appendChild(wrap);
  grid.appendChild(col);
 });
 clearNode(ui.openBody);
 ui.openBody.appendChild(grid);
 ui.openBody.scrollTop = sT; ui.openBody.scrollLeft = sL;
 ui.shownCount = vis.length;
 renderOpenFoot();
}
function openTile(o) {
 var cnt = addCount(o.id), info = infoOf(o.clientId), ong = isOng(o);
 var tile = el('div', { class: 'mk-tile mk-otile' + (cnt ? ' used' : '') + (ong ? ' ong' : ''), tabindex: '0', role: 'button', title: 'Click to add to ' + cgName(state.activeCg) + ', or drag onto a day below' }, [
  el('div', { class: 'mk-client', text: clientShort(o.clientId) }),
  el('div', { class: 'mk-city', text: info.city }),
  visitBadge(o, true),
  ong ? repBadge(repText(o)) : null,
  cnt ? el('span', { class: 'mk-count', text: String(cnt), title: 'On ' + plural(cnt, 'mock schedule') }) : null
 ]);
 function add() {
  if (!state.activeCg) { return; }
  if (addShift(state.activeCg, o.id, o.di, null)) { renderOpen(); renderCg(); }
 }
 tile.addEventListener('click', function () { if (!suppressClick) { add(); } });
 tile.addEventListener('keydown', function (e) { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); add(); } });
 bindDrag(tile, 'open', o.id);
 return tile;
}
function renderOpenFoot() {
 if (!ui.openFoot) { return; }
 clearNode(ui.openFoot);
 var cb = el('input', { type: 'checkbox', id: 'multiCb', checked: state.multi, onchange: function (e) { state.multi = e.target.checked; renderOpen(); } });
 ui.openFoot.appendChild(el('label', { class: 'mk-toggle', for: 'multiCb' }, [cb, ' Add Shifts to Multiple Schedules']));
 ui.openFoot.appendChild(el('span', { class: 'mk-key' }, [el('i', { class: 'mk-sw open' }), ' Open  ',
  recOk() ? el('i', { class: 'mk-sw ongopen' }) : null, recOk() ? ' Ongoing (repeats)  ' : null,
  el('i', { class: 'mk-sw used' }), ' Already on a mock schedule (number = how many)']));
 if (state.flash) { ui.openFoot.appendChild(el('span', { class: 'mk-flash', role: 'alert', text: state.flash })); }
 ui.openFoot.appendChild(el('span', { class: 'mk-foot-right', text: (ui.shownCount || 0) + ' shown \u00B7 click a shift to add it, or drag it onto a day below' }));
}
function hoursBadge(cg) {
 var h = cgHours(cg), over = h.total >= HOURS_LIMIT;
 return el('span', { class: 'mk-hours' + (over ? ' over' : ''), title: 'Scheduled ' + fmtHrs(h.sched) + ' + Added ' + fmtHrs(h.added), text: (over ? '\u26A0 ' : '') + fmtHrs(h.total) + ' hrs' });
}
function cgSwitcher(extras) {
 var many = state.picked.length > 1;
 function step(dir) {
  var i = state.picked.indexOf(state.activeCg);
  state.activeCg = state.picked[(i + dir + state.picked.length) % state.picked.length];
  refreshView();
 }
 return el('div', { class: 'mk-switch' }, [
  el('button', { type: 'button', class: 'mk-arrow', 'aria-label': 'Previous caregiver', disabled: !many, text: '\u2039', onclick: function () { step(-1); } }),
  el('h2', { class: 'mk-cgname', text: cgName(state.activeCg) }),
  el('button', { type: 'button', class: 'mk-arrow', 'aria-label': 'Next caregiver', disabled: !many, text: '\u203A', onclick: function () { step(1); } })
 ].concat(extras || []));
}
function pillsRow(badgeFn) {
 var row = el('div', { class: 'mk-pills' });
 state.picked.forEach(function (id) {
  var b = badgeFn(id);
  row.appendChild(el('button', { type: 'button', class: 'mk-pill' + (id === state.activeCg ? ' on' : ''), 'aria-pressed': id === state.activeCg ? 'true' : 'false',
   onclick: function () { state.activeCg = id; refreshView(); } }, [cgName(id)].concat(b || [])));
 });
 return row;
}
function renderCg() {
 if (!ui.cgBody || !state.activeCg) { return; }
 var cg = state.activeCg, sT = ui.cgBody.scrollTop, sL = ui.cgBody.scrollLeft;
 clearDrop();
 clearNode(ui.cgHead);
 var extras = [hoursBadge(cg)], g = goneCount();
 if (g) { extras.push(el('span', { class: 'mk-flash mk-gonenote', text: '\u26A0 ' + plural(g, 'saved shift is', 'saved shifts are') + ' no longer available. Remove the red tiles to continue.' })); }
 ui.cgHead.appendChild(cgSwitcher(extras));
 var side = el('div', { class: 'mk-head-right' }, [pillsRow(function (id) {
  var out = [], n = addedCount(id), gn = goneFor(id).length;
  if (n) { out.push(el('span', { class: 'mk-plus', text: '+' + n })); }
  if (gn) { out.push(el('span', { class: 'mk-miss', title: 'Unavailable saved shifts', text: '\u26A0 ' + gn })); }
  return out;
 })]);
 if (recOk()) { side.appendChild(el('div', { class: 'mk-kind-row' }, [el('span', { class: 'mk-kind-label', text: 'Highlight' }), kindChips(state.cgKind, function (k) { state.cgKind = k; renderCg(); }, 'Highlight shifts')])); }
 ui.cgHead.appendChild(side);
 var grid = el('div', { class: 'mk-grid' });
 for (var di = 0; di < 7; di++) { grid.appendChild(cgDay(cg, di)); }
 clearNode(ui.cgBody);
 ui.cgBody.appendChild(grid);
 ui.cgBody.scrollTop = sT; ui.cgBody.scrollLeft = sL;
 updateHeader();
}
function dropTiles(list) {
 return Array.prototype.filter.call(list.children, function (c) {
  return c.classList.contains('mk-tile') && !c.classList.contains('mk-gone') && !c.classList.contains('mk-dragsrc-gone');
 });
}
function dropIndex(list, clientY) {
 var y = clientY - (list.getBoundingClientRect().top + list.clientTop), idx = 0;
 dropTiles(list).forEach(function (t) { if (y > t.offsetTop + t.offsetHeight / 2) { idx++; } });
 return idx;
}
function makeGhost() {
 var s = shiftOf(drag.id), info = infoOf(s.clientId);
 var g = el('div', { class: 'mk-ghost', 'aria-hidden': 'true' }, [
  el('div', { class: 'mk-client', text: clientShort(s.clientId) }),
  info.city ? el('div', { class: 'mk-city', text: info.city }) : null,
  visitBadge(s, false)
 ]);
 g.style.height = Math.round(drag.h) + 'px';
 return g;
}
function showDrop(list, idx) {
 if (dropState && dropState.list !== list) { clearDrop(); }
 if (dropState && dropState.idx === idx) { return; }
 var tiles = dropTiles(list), ghost = dropState ? dropState.ghost : makeGhost();
 if (!dropState) { list.appendChild(ghost); list.classList.add('over'); }
 var gap = 6, h = ghost.offsetHeight, top = 6;
 if (idx < tiles.length) { top = tiles[idx].offsetTop; }
 else if (tiles.length) { top = tiles[tiles.length - 1].offsetTop + tiles[tiles.length - 1].offsetHeight + gap; }
 ghost.style.top = top + 'px';
 tiles.forEach(function (t, i) { t.style.transform = i >= idx ? 'translateY(' + (h + gap) + 'px)' : ''; });
 list.style.paddingBottom = (6 + h + gap) + 'px';
 dropState = { list: list, idx: idx, ghost: ghost };
}
function clearDrop() {
 if (!dropState) { return; }
 var list = dropState.list;
 Array.prototype.forEach.call(list.querySelectorAll('.mk-tile'), function (t) { t.style.transform = ''; });
 if (dropState.ghost.parentNode) { dropState.ghost.parentNode.removeChild(dropState.ghost); }
 list.style.paddingBottom = '';
 list.classList.remove('over');
 dropState = null;
}
function listAt(x, y) {
 if (!ui.cgBody || state.step !== 'build') { return null; }
 var r = ui.cgBody.getBoundingClientRect();
 if (x < r.left || x > r.right || y < r.top || y > r.bottom) { return null; }
 var lists = ui.cgBody.querySelectorAll('.mk-drop');
 for (var i = 0; i < lists.length; i++) {
  var c = lists[i].parentNode.getBoundingClientRect();
  if (x >= c.left && x <= c.right) { return lists[i]; }
 }
 return null;
}
function bindDrag(tile, kind, id) {
 tile.addEventListener('pointerdown', function (e) {
  if (drag || e.pointerType === 'touch') { return; }
  if (e.pointerType === 'mouse' && e.button !== 0) { return; }
  if (e.target.closest && e.target.closest('.mk-x')) { return; }
  drag = { kind: kind, id: id, src: tile, pid: e.pointerId, sx: e.clientX, sy: e.clientY, x: e.clientX, y: e.clientY, started: false, float: null, scroller: null };
 });
}
function beginDrag() {
 var src = drag.src, r = src.getBoundingClientRect(), f = src.cloneNode(true);
 Array.prototype.forEach.call(f.querySelectorAll('.mk-x, .mk-count'), function (n) { n.parentNode.removeChild(n); });
 f.classList.add('mk-float');
 f.removeAttribute('title');
 f.removeAttribute('tabindex');
 f.setAttribute('aria-hidden', 'true');
 f.style.width = r.width + 'px';
 document.body.appendChild(f);
 drag.float = f; drag.w = r.width; drag.h = r.height;
 drag.offX = Math.min(Math.max(drag.sx - r.left, 0), r.width);
 drag.offY = Math.min(Math.max(drag.sy - r.top, 0), r.height);
 src.classList.add(drag.kind === 'move' ? 'mk-dragsrc-gone' : 'mk-dragsrc-hide');
 document.body.classList.add('mk-dragging');
 drag.started = true;
 dragging = { kind: drag.kind, id: drag.id };
 drag.scroller = setInterval(autoScroll, 30);
}
function updateDrag() {
 if (!drag || !drag.started) { return; }
 drag.float.style.transform = 'translate(' + Math.round(drag.x - drag.offX) + 'px,' + Math.round(drag.y - drag.offY) + 'px)';
 var list = listAt(drag.x, drag.y);
 if (list) { showDrop(list, dropIndex(list, drag.y)); } else { clearDrop(); }
}
function autoScroll() {
 if (!drag || !drag.started || !ui.cgBody) { return; }
 var p = ui.cgBody, r = p.getBoundingClientRect();
 if (drag.x < r.left || drag.x > r.right || drag.y < r.top - 10 || drag.y > r.bottom + 10) { return; }
 var edge = 46, vy = 0, vx = 0;
 if (drag.y < r.top + edge) { vy = -Math.ceil((r.top + edge - drag.y) / 3); }
 else if (drag.y > r.bottom - edge) { vy = Math.ceil((drag.y - (r.bottom - edge)) / 3); }
 if (drag.x < r.left + edge) { vx = -Math.ceil((r.left + edge - drag.x) / 3); }
 else if (drag.x > r.right - edge) { vx = Math.ceil((drag.x - (r.right - edge)) / 3); }
 vy = Math.max(-26, Math.min(26, vy));
 vx = Math.max(-26, Math.min(26, vx));
 var bt = p.scrollTop, bl = p.scrollLeft;
 if (vy) { p.scrollTop += vy; }
 if (vx) { p.scrollLeft += vx; }
 if (p.scrollTop !== bt || p.scrollLeft !== bl) { updateDrag(); }
}
function finishDrag(doDrop) {
 var d = drag;
 if (!d) { return; }
 var target = (doDrop && dropState) ? { list: dropState.list, idx: dropState.idx } : null;
 if (d.scroller) { clearInterval(d.scroller); }
 if (d.float && d.float.parentNode) { d.float.parentNode.removeChild(d.float); }
 d.src.classList.remove('mk-dragsrc-gone');
 d.src.classList.remove('mk-dragsrc-hide');
 document.body.classList.remove('mk-dragging');
 clearDrop();
 drag = null;
 dragging = null;
 if (d.started) { suppressClick = true; setTimeout(function () { suppressClick = false; }, 0); }
 if (d.started && target && state.activeCg) {
  var di = Number(target.list.getAttribute('data-di'));
  if (d.kind === 'move') { moveShift(state.activeCg, d.id, di, target.idx); renderCg(); }
  else if (addShift(state.activeCg, d.id, di, target.idx)) { renderOpen(); renderCg(); }
 }
 if (refreshPending) { refreshPending = false; refreshView(); }
}
function onPointerMove(e) {
 if (!drag || e.pointerId !== drag.pid) { return; }
 drag.x = e.clientX;
 drag.y = e.clientY;
 if (!drag.started) {
  if (Math.hypot(drag.x - drag.sx, drag.y - drag.sy) < 5) { return; }
  beginDrag();
 }
 updateDrag();
}
function onPointerUp(e) {
 if (!drag || e.pointerId !== drag.pid) { return; }
 if (!drag.started) { drag = null; return; }
 finishDrag(true);
}
function onPointerCancel(e) {
 if (!drag || e.pointerId !== drag.pid) { return; }
 if (!drag.started) { drag = null; return; }
 finishDrag(false);
}
function onDragKey(e) {
 if (e.key === 'Escape' && drag && drag.started) { e.preventDefault(); e.stopPropagation(); finishDrag(false); }
}
function cgDay(cg, di) {
 var list = el('div', { class: 'mk-daylist mk-drop', 'data-di': String(di) });
 goneFor(cg).filter(function (g) { return g.di === di; }).forEach(function (g) {
  list.appendChild(el('div', { class: 'mk-tile mk-gone' }, [
   el('div', { class: 'mk-gone-title', text: 'No longer available' }),
   el('div', { class: 'mk-client', text: g.client }),
   g.city ? el('div', { class: 'mk-city', text: g.city }) : null,
   g.time ? el('div', { class: 'mk-city', text: g.time }) : null,
   el('div', { class: 'mk-gone-why', text: g.reason }),
   el('button', { type: 'button', class: 'btn btn-sm mk-gone-btn', text: 'Remove from mock',
    onclick: function () { state.gone[cg] = goneFor(cg).filter(function (x) { return x !== g; }); renderCg(); } })
  ]));
 });
 state.plan[cg][di].forEach(function (id) {
  var s = shiftOf(id), info = infoOf(s.clientId), line = clientShort(s.clientId) + (info.city ? ' \u00B7 ' + info.city : '');
  var ong = tileOng(cg, s, id), dim = recOk() && !kindMatch(state.cgKind, ong) ? ' mk-dim' : '';
  if (s.kind === 'existing') {
   list.appendChild(el('div', { class: 'mk-tile mk-sched' + (ong ? ' rec' : '') + dim, title: ong ? 'Repeats in WellSky' : null }, [
    el('div', { class: 'mk-time', text: s.start != null ? fmt12(s.start) + ' \u2013 ' + fmt12(s.end) : 'Time TBD' }),
    el('div', { class: 'mk-sub', text: line })
   ]));
  } else {
   var tile = el('div', { class: 'mk-tile mk-added' + (ong ? ' ong' : '') + dim }, [
    el('div', { class: 'mk-client', text: clientShort(s.clientId) }),
    el('div', { class: 'mk-city', text: info.city }),
    visitBadge(s, false),
    ong ? repBadge(repText(s)) : null,
    s.di !== di ? el('div', { class: 'mk-moved', text: 'moved from ' + DOW[s.di] }) : null,
    el('button', { type: 'button', class: 'mk-x', 'aria-label': 'Remove ' + clientShort(s.clientId), text: '\u00D7',
     onclick: function (e) { e.stopPropagation(); removeShift(cg, id); renderOpen(); renderCg(); } })
   ]);
   bindDrag(tile, 'move', id);
   list.appendChild(tile);
  }
 });
 return el('div', { class: 'mk-daycol' }, [dayHead(di), list]);
}
function viewReview(root) {
 state.picked.forEach(ensurePlan);
 if (state.picked.indexOf(state.activeCg) < 0) { state.activeCg = state.picked[0]; }
 ui.rvHead = el('div', { class: 'mk-panel-head mk-cg-head' });
 ui.rvBody = el('div', { class: 'mk-review-body' });
 var foot = el('div', { class: 'mk-panel-foot mk-legend' }, [
  el('span', {}, [el('i', { class: 'mk-sw sched' }), ' Scheduled']),
  recOk() ? el('span', {}, [el('i', { class: 'mk-sw rec' }), ' Scheduled, repeats']) : null,
  el('span', {}, [el('i', { class: 'mk-sw added' }), ' Added']),
  recOk() ? el('span', {}, [el('i', { class: 'mk-sw ong' }), ' Added ongoing (every week)']) : null,
  el('span', {}, [el('i', { class: 'mk-sw hp' }), ' High Priority']),
  el('span', {}, [el('i', { class: 'mk-dot' }), ' No time yet']),
  el('span', { class: 'mk-foot-right', text: 'Click any time to change it.' })
 ]);
 root.appendChild(el('section', { class: 'mk-panel mk-review' }, [ui.rvHead, ui.rvBody, foot]));
 renderReview();
 loadClientsForPicked();
}
function renderReview() {
 if (!ui.rvBody || !state.activeCg) { return; }
 var cg = state.activeCg;
 clearNode(ui.rvHead);
 ui.rvHead.appendChild(cgSwitcher(null));
 ui.rvHead.appendChild(pillsRow(function (id) {
  var n = missingTimes(id);
  return n ? [el('span', { class: 'mk-miss', title: plural(n, 'added shift') + ' without a time', text: '\u25CF ' + n })] : null;
 }));
 var grid = el('div', { class: 'mk-grid' });
 derive(cg).forEach(function (rows, di) {
  var list = el('div', { class: 'mk-daylist' });
  if (!rows.length) { list.appendChild(el('div', { class: 'mk-none', text: '\u2014' })); }
  rows.forEach(function (r) { list.appendChild(reviewTile(cg, r)); });
  grid.appendChild(el('div', { class: 'mk-daycol' }, [dayHead(di), list]));
 });
 clearNode(ui.rvBody);
 ui.rvBody.appendChild(grid);
}
function timeSelect(value, onchange, label) {
 var vals = [];
 for (var t = EDIT_FIRST; t <= EDIT_LAST; t += 15) { vals.push(t); }
 if (vals.indexOf(value) < 0) { vals.push(value); vals.sort(function (a, b) { return a - b; }); }
 var sel = el('select', { class: 'mk-select-time', 'aria-label': label });
 vals.forEach(function (v) { sel.appendChild(el('option', { value: String(v), selected: v === value, text: fmt12(v) })); });
 sel.addEventListener('change', function () { onchange(Number(sel.value)); });
 return sel;
}
function openEditor(cg, row) {
 var s = row.shift;
 var start = row.time ? row.time.start : (s.start != null ? s.start : 9 * 60);
 var end = row.time ? row.time.end : (s.end != null ? s.end : start + 60);
 state.editing = { cg: cg, id: row.id, start: start, end: end };
 renderReview();
}
function editorBox(cg, row) {
 var ed = state.editing, dur = el('p', { class: 'mk-dur' }), err = el('p', { class: 'mk-err' });
 var save = el('button', { type: 'button', class: 'btn btn-primary btn-sm', text: 'Save' }), selS, selE;
 function sync() {
  selS.value = String(ed.start);
  selE.value = String(ed.end);
  var ok = ed.end > ed.start;
  dur.textContent = ok ? durText(ed.end - ed.start) + ' long' : '';
  err.textContent = ok ? '' : 'End must be after start';
  save.disabled = !ok;
 }
 selS = timeSelect(ed.start, function (v) {
  var len = ed.end > ed.start ? ed.end - ed.start : 60;
  ed.start = v;
  ed.end = Math.min(v + len, EDIT_LAST);
  if (!Array.prototype.some.call(selE.options, function (o) { return Number(o.value) === ed.end; })) {
   selE.appendChild(el('option', { value: String(ed.end), text: fmt12(ed.end) }));
  }
  sync();
 }, 'Start time');
 selE = timeSelect(ed.end, function (v) { ed.end = v; sync(); }, 'End time');
 save.addEventListener('click', function () { saveEdit(); });
 sync();
 return el('div', { class: 'mk-editor' }, [
  el('label', { class: 'mk-ed-field' }, ['Start', selS]),
  el('label', { class: 'mk-ed-field' }, ['End', selE]),
  dur, err,
  el('div', { class: 'mk-ed-actions' }, [save, el('button', { type: 'button', class: 'btn btn-ghost btn-sm', text: 'Cancel', onclick: function () { state.editing = null; renderReview(); } })])
 ]);
}
function saveEdit() {
 var ed = state.editing;
 if (!ed || !(ed.end > ed.start)) { return; }
 var rec = setEdit(ed.cg, ed.id), auto = null;
 rec.time = null;
 derive(ed.cg).forEach(function (d) { d.forEach(function (r) { if (r.id === ed.id) { auto = r.time; } }); });
 var same = auto && auto.start === ed.start && auto.end === ed.end;
 rec.time = same ? null : { start: ed.start, end: ed.end };
 tidyEdit(ed.cg, ed.id);
 state.editing = null;
 renderReview();
}
function reviewTile(cg, r) {
 var s = r.shift, info = infoOf(s.clientId), isAdded = s.kind === 'open';
 var cls = 'mk-rtile ' + (isAdded ? (r.hp ? 'hp' : (r.ong ? 'ong' : 'added')) : 'sched' + (r.rec ? ' rec' : ''));
 var editing = state.editing && state.editing.cg === cg && state.editing.id === r.id, kids = [];
 if (r.edited && !isAdded && s.start != null) { kids.push(el('div', { class: 'mk-orig', text: fmt12(s.start) + ' \u2013 ' + fmt12(s.end) })); }
 if (editing) { kids.push(editorBox(cg, r)); }
 else {
  kids.push(el('button', { type: 'button', class: 'mk-timebtn' + (r.time ? '' : ' tbd'), title: 'Change the time', onclick: function () { openEditor(cg, r); } },
   [r.time ? null : el('i', { class: 'mk-dot' }), r.time ? rangeText(r.time) : 'Time TBD']));
 }
 kids.push(el('div', { class: 'mk-client', text: clientShort(s.clientId) }));
 if (info.city) { kids.push(el('div', { class: 'mk-city', text: info.city })); }
 if (isAdded && s.visits > 1) { kids.push(el('div', { class: 'mk-visit', text: 'Visit ' + s.visit + ' of ' + s.visits })); }
 if (!isAdded && r.rec && r.edited) { kids.push(el('div', { class: 'mk-city', text: 'Repeats in WellSky: the new time is for this day only' })); }
 if (isAdded && r.rec && recOk()) {
  if (state.ongoing) {
   kids.push(el('div', { class: 'mk-visit', text: 'Ongoing \u00B7 ' + repText(s) }));
  } else {
   kids.push(el('label', { class: 'mk-hp mk-ongcb', title: 'Give the caregiver this shift every week from this day on (otherwise only this one day)' }, [
    el('input', { type: 'checkbox', checked: r.ong, onchange: function (e) { setEdit(cg, r.id).ong = e.target.checked; tidyEdit(cg, r.id); renderReview(); } }),
    ' Add ongoing'
   ]));
  }
 }
 if (isAdded) {
  kids.push(el('label', { class: 'mk-hp' }, [
   el('input', { type: 'checkbox', checked: r.hp, onchange: function (e) { setEdit(cg, r.id).hp = e.target.checked; tidyEdit(cg, r.id); renderReview(); } }),
   ' High Priority'
  ]));
 }
 return el('div', { class: cls }, kids);
}
MK_LOADED.push('app.js');
