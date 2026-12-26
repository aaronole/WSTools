/* TimeMachine parse.js - turns WellSky answers into plain rows. Needs DOMParser (any browser). */

TM.dom = function (html) { return new DOMParser().parseFromString(String(html == null ? '' : html), 'text/html'); };
TM.attr = function (el, n) { var v = el ? el.getAttribute(n) : null; return v == null ? '' : String(v); };
TM.ownText = function (el) {
  var out = [], c = el.childNodes, i;
  for (i = 0; i < c.length; i++) { if (c[i].nodeType === 3) { out.push(c[i].textContent); } }
  return out.join(' ').replace(/\s+/g, ' ').trim();
};
/* all text under el, skipping script and style */
TM.textOf = function (el) {
  var out = [];
  (function walk(n) {
    var c = n.childNodes, i, t;
    for (i = 0; i < c.length; i++) {
      if (c[i].nodeType === 3) { out.push(c[i].textContent); }
      else if (c[i].nodeType === 1) { t = c[i].tagName.toLowerCase(); if (t !== 'script' && t !== 'style') { walk(c[i]); } }
    }
  })(el);
  return out.join('').replace(/\s+/g, ' ').trim();
};
/* a form's current values by field name (radio = the checked one, select = the selected option) */
TM.formValues = function (doc) {
  var out = {}, els = doc.querySelectorAll('input, select, textarea'), i, j, e, n, tag, ty, opts, pick;
  for (i = 0; i < els.length; i++) {
    e = els[i]; n = e.getAttribute('name');
    if (!n || n === 'csrfmiddlewaretoken') { continue; }
    tag = e.tagName.toLowerCase(); ty = String(e.getAttribute('type') || '').toLowerCase();
    if (ty === 'radio') { if (e.hasAttribute('checked')) { out[n] = TM.attr(e, 'value'); } else if (!(n in out)) { out[n] = ''; } continue; }
    if (n in out) { continue; }
    if (tag === 'select') {
      opts = e.querySelectorAll('option'); pick = null;
      for (j = 0; j < opts.length; j++) { if (opts[j].hasAttribute('selected')) { pick = opts[j]; break; } }
      if (!pick && opts.length) { pick = opts[0]; }
      out[n] = pick ? (pick.hasAttribute('value') ? TM.attr(pick, 'value') : TM.textOf(pick)) : '';
    } else if (ty === 'checkbox') { out[n] = e.hasAttribute('checked') ? 'on' : ''; }
    else if (tag === 'textarea') { out[n] = TM.textOf(e); }
    else { out[n] = TM.attr(e, 'value'); }
  }
  return out;
};
/* the words shown in a select box right now (for example "Not Complete") */
TM.selectedLabel = function (doc, name) {
  var sels = doc.querySelectorAll('select'), i, j, opts, pick = null;
  for (i = 0; i < sels.length; i++) {
    if (TM.attr(sels[i], 'name') !== name) { continue; }
    opts = sels[i].querySelectorAll('option');
    for (j = 0; j < opts.length; j++) { if (opts[j].hasAttribute('selected')) { pick = opts[j]; break; } }
    if (!pick && opts.length) { pick = opts[0]; }
    return pick ? TM.textOf(pick) : '';
  }
  return '';
};
/* WellSky sometimes wraps a page in JSON {title, html}; return the html either way */
TM.htmlOf = function (text) {
  var j = null;
  try { j = JSON.parse(text); } catch (e) { j = null; }
  return (j && typeof j === 'object' && typeof j.html === 'string') ? j.html : String(text == null ? '' : text);
};
TM.jsonOf = function (text) { try { return JSON.parse(text); } catch (e) { return null; } };

/* ---------- the weekly schedule: one tile per div._event ---------- */
TM.parseWeekly = function (html, week) {
  var doc = TM.dom(html), rows = doc.querySelectorAll('tr.sched_row'), tiles = [], r, k, row, evs, ev, clientId, rowName, link, a, pop, url, m, raw, c;
  for (r = 0; r < rows.length; r++) {
    row = rows[r]; clientId = TM.attr(row, 'data-client-id');
    link = row.querySelector('a[href*="/clients/"]'); rowName = link ? TM.ownText(link) : '';
    evs = row.querySelectorAll('div._event');
    for (k = 0; k < evs.length; k++) {
      ev = evs[k]; raw = TM.tileClass(TM.attr(ev, 'class'));
      a = ev.querySelector('a[href*="/caregivers/"]'); pop = ev.querySelector('[data-ptip-url]'); url = TM.attr(pop, 'data-ptip-url');
      c = a ? /\/caregivers\/(\d+)\//.exec(TM.attr(a, 'href')) : null;
      tiles.push({
        week: week, type: TM.attr(ev, 'data-event-type'), rawClass: raw, id: TM.attr(ev, 'data-event-id'),
        clientId: clientId, rowName: rowName, cgId: c ? c[1] : '', cgName: a ? TM.ownText(a) : '',
        start: TM.parseTileTime(TM.attr(ev, 'data-start')), end: TM.parseTileTime(TM.attr(ev, 'data-end')),
        shiftId: '', carelogId: ''
      });
      m = /[?&]shift=(\d+)/.exec(url); tiles[tiles.length - 1].shiftId = m ? m[1] : '';
      m = /[?&]carelog=(\d+)/.exec(url); tiles[tiles.length - 1].carelogId = m ? m[1] : '';
      if (tiles[tiles.length - 1].type === 'shift') { tiles[tiles.length - 1].shiftId = tiles[tiles.length - 1].id; }
      else if (tiles[tiles.length - 1].type === 'care_log') { tiles[tiles.length - 1].carelogId = tiles[tiles.length - 1].id; }
    }
  }
  return { tiles: tiles, rows: rows.length };
};

/* ---------- a past visit's form: /carelogs/edit-carelog/ID/ ---------- */
TM.parseCarelog = function (text) {
  var doc = TM.dom(TM.htmlOf(text)), f = TM.formValues(doc);
  if (f.date_start === undefined && f.status === undefined) { return null; }
  return {
    statusCode: f.status || '', statusLabel: TM.selectedLabel(doc, 'status'),
    dateStart: f.date_start || '', timeStart: f.time_start || '', dateEnd: f.date_end || '', timeEnd: f.time_end || '',
    billMethod: f.bill_rate_method || '', billAmount: f.bill_rate_custom_amount || '', payMethod: f.pay_rate_method || '', payAmount: f.pay_rate_custom_amount || ''
  };
};

/* ---------- a shift's form: /scheduling/edit-shift/CLIENT/SHIFT/ (future shifts only) ---------- */
TM.parseShiftForm = function (text) {
  var doc = TM.dom(TM.htmlOf(text)), f = TM.formValues(doc), lis = doc.querySelectorAll('li.task'), tasks = [], i, t, txt;
  if (f.date_start === undefined && f.frequency === undefined) { return null; }
  for (i = 0; i < lis.length; i++) { t = TM.textOf(lis[i]); if (t && tasks.indexOf(t) < 0) { tasks.push(t); } }
  txt = TM.textOf(doc.body);
  return {
    frequency: f.frequency || '', interval: f.interval || '', until: f.repeat_until || '', repeatBy: f.repeat_by || '', dateMdy: f.date_start || '',
    billType: f.client_rate_type || '', payType: f.caregiver_rate_type || '', billCustom: f.client_rate_custom_amount || '', payCustom: f.caregiver_rate_custom_amount || '',
    billRateName: TM.rateName(txt, 'Bill Rate'), payRateName: TM.rateName(txt, 'Pay Rate'), tasks: tasks
  };
};

/* ---------- the daily care log: one div.day_schedule per visit, one tr.task_record per task ---------- */
TM.parseDailyLog = function (html) {
  var doc = TM.dom(html), blocks = doc.querySelectorAll('div.day_schedule'), out = [], b, els, i, j, a, ids, rows, rr, imgs, title, cells, ts, vals, m, re = /\d{5,}/g;
  for (b = 0; b < blocks.length; b++) {
    ids = {}; els = blocks[b].querySelectorAll('*');
    for (i = 0; i < els.length; i++) {
      a = els[i].attributes;
      for (j = 0; j < a.length; j++) {
        if (a[j].name === 'href' || a[j].name === 'id' || a[j].name === 'ng-click') { re.lastIndex = 0; while ((m = re.exec(String(a[j].value)))) { ids[m[0]] = 1; } }
      }
    }
    rows = blocks[b].querySelectorAll('tr.task_record'); vals = [];
    for (rr = 0; rr < rows.length; rr++) {
      cells = rows[rr].querySelectorAll('td'); title = rows[rr].querySelector('.task_title');
      imgs = rows[rr].querySelectorAll('img');
      ts = TM.taskState(imgs.length ? TM.attr(imgs[imgs.length - 1], 'src') : '');
      vals.push({ title: title ? TM.textOf(title) : (cells.length > 1 ? TM.textOf(cells[1]) : ''), state: ts.state, flag: ts.flag });
    }
    out.push({ ids: ids, tasks: vals });
  }
  return out;
};

/* ---------- the two lists (DataTables answers) ----------
   Every column WellSky sends is kept (not only the ones we ask for by name), so the tool can find the
   true location column itself. Rows that arrive as plain lists keep their extra cells as col15, col16 ... */
TM.parseList = function (text, cols) {
  var j = TM.jsonOf(text), data, total, cell = function (v) { return (v == null || typeof v === 'object') ? '' : String(v); };
  if (!j || typeof j !== 'object') { return { ok: false, rows: [], total: null }; }
  data = j.data || j.aaData; total = j.recordsTotal !== undefined ? j.recordsTotal : (j.iTotalRecords !== undefined ? j.iTotalRecords : null);
  if (!Array.isArray(data)) { return { ok: false, rows: [], total: null }; }
  return { ok: true, total: total === null ? null : +total, rows: data.map(function (row) {
    var o = {};
    if (Array.isArray(row)) { row.forEach(function (v, i) { if (i >= cols.length) { o['col' + i] = cell(v); } }); }
    else { Object.keys(row).forEach(function (k) { o[k] = cell(row[k]); }); }
    cols.forEach(function (c, i) { var v = Array.isArray(row) ? row[i] : row[c]; o[c] = v == null ? '' : String(v); });
    return o;
  }) };
};
TM.clientFromRow = function (o) {
  var m = /\/clients\/(\d+)\//.exec(o.name);
  return { clientId: m ? m[1] : '', name: TM.stripHtml(o.name), profileId: TM.stripHtml(o['profile-id']).replace(/\D/g, ''),
    home: TM.phone(o.home), mobile: TM.phone(o.mobile), work: TM.phone(o.work), city: TM.stripHtml(o.city) };
};
TM.caregiverFromRow = function (o) {
  var m = /\/caregivers\/(\d+)\//.exec(o.caregiver);
  return { caregiverId: m ? m[1] : '', name: TM.stripHtml(o.caregiver), profileId: TM.stripHtml(o['profile-id']).replace(/\D/g, ''),
    email: TM.stripHtml(o.email), mobile: TM.phone(o.mobile), home: TM.phone(o.home), work: TM.phone(o.work), city: TM.stripHtml(o.city) };
};

/* ---------- the rate-policy lookup ---------- */
TM.parsePolicies = function (text) {
  var j = TM.jsonOf(text);
  if (!j || !j.data || !Array.isArray(j.data.client_rate_policies)) { return null; }
  var keep = function (l) { return (Array.isArray(l) ? l : []).map(function (p) { return { id: String(p.id), name: String(p.name || ''), base_amount: p.base_amount }; }); };
  return { client: keep(j.data.client_rate_policies), caregiver: keep(j.data.caregiver_rate_policies), version: String(j.data.version || '') };
};
/* one line that changes when any rate id or amount changes (used to compare two lists) */
TM.policySignature = function (list) {
  return (list || []).map(function (p) { return p.id + '=' + parseFloat(p.base_amount); }).sort().join('|');
};

/* ---------- self-check (runs in the real browser at start-up) ---------- */
TM.parseSelfTest = function () {
  var bad = [];
  var t = function (name, got, want) { if (JSON.stringify(got) !== JSON.stringify(want)) { bad.push('parse.js ' + name + ': got ' + JSON.stringify(got) + ', wanted ' + JSON.stringify(want)); } };
  try {
    var wk = '<table><tr class="sched_row" data-client-id="5001"><td><a href="/clients/5001/">Doe, Jane</a></td><td class="day-data">' +
      '<div class="_event COMPLETED" data-event-id="11111" data-event-type="care_log" data-start="2026-12-14 08:30:00-0700" data-end="2026-12-15 00:00:00-0700">' +
      '<div class="title"><a class="name" href="/caregivers/901/">Roe, Jim<span class="time">8:30-9:30a</span></a></div>' +
      '<div class="_pop_note" data-ptip-url="/scheduling/note/get/?carelog=11111&amp;shift=22222&amp;date=1"></div></div>' +
      '<div class="_event OPEN_SHIFT" data-event-id="33333" data-event-type="shift" data-start="2026-12-27 09:00:00-0700" data-end="2026-12-27 10:00:00-0700"><div class="title"><a class="name">Open Shift</a></div></div>' +
      '</td></tr></table>';
    var w = TM.parseWeekly(wk, -1);
    t('weekly rows', w.rows, 1); t('weekly tiles', w.tiles.length, 2);
    t('weekly tile 1', [w.tiles[0].type, w.tiles[0].rawClass, w.tiles[0].id, w.tiles[0].clientId, w.tiles[0].cgId, w.tiles[0].cgName, w.tiles[0].shiftId, w.tiles[0].carelogId, w.tiles[0].rowName],
      ['care_log', 'COMPLETED', '11111', '5001', '901', 'Roe, Jim', '22222', '11111', 'Doe, Jane']);
    t('weekly tile 2', [w.tiles[1].rawClass, w.tiles[1].cgId, w.tiles[1].shiftId, w.tiles[1].start.iso], ['OPEN_SHIFT', '', '33333', '2026-12-27']);
    var cl = TM.parseCarelog(JSON.stringify({ title: 'x', html: '<select name="status"><option value="20">In Progress</option><option value="30">Complete</option><option value="40" selected>Not Complete</option></select><input name="date_start" value="12/14/2026"><input name="time_start" value="08:33 AM"><select name="bill_rate_method"><option value="2" selected>Per Visit</option></select><input name="bill_rate_custom_amount" value="79.96">' }));
    t('carelog', [cl.statusCode, cl.statusLabel, cl.dateStart, cl.timeStart, cl.billMethod, cl.billAmount], ['40', 'Not Complete', '12/14/2026', '08:33 AM', '2', '79.96']);
    t('carelog without a selected status shows the first choice', TM.parseCarelog('<select name="status"><option value="30">Complete</option></select><input name="date_start" value="1/1/2026">').statusLabel, 'Complete');
    var sf = TM.parseShiftForm('<form><input name="date_start" value="12/28/2026"><select name="frequency"><option value="10">None</option><option value="2" selected>Weekly</option></select><input name="repeat_until" value="02/02/2027">' +
      '<input type="radio" name="client_rate_type" value="1"><input type="radio" name="client_rate_type" value="2" checked><input type="radio" name="caregiver_rate_type" value="1" checked>' +
      '<ul><li class="task">Bathing<a class="edit-task" href="/x/"></a></li><li class="task">Meals</li><li class="task">Meals</li></ul>' +
      '<div>Bill Method: Per Visit Bill Rate: MCAID - T1021 HHA Bill Amount: $0.00 Pay Method: Hourly Pay Rate: Caregiver Hourly Pay Amount: $0.00</div><script>var x = "Bill Rate: nope $";</script></form>');
    t('shift form', [sf.frequency, sf.until, sf.billType, sf.payType, sf.billRateName, sf.payRateName, sf.tasks], ['2', '02/02/2027', '2', '1', 'MCAID - T1021 HHA', 'Caregiver Hourly', ['Bathing', 'Meals']]);
    t('shift form empty', TM.parseShiftForm('<p>nothing</p>'), null);
    var dl = TM.parseDailyLog('<div class="day_schedule"><h3><a href="/carelogs/edit-carelog/11111/" ng-click="open(11111)">9:00AM</a></h3><div class="tasks"><table class="tasklog-data"><tr><th>Time</th></tr>' +
      '<tr class="task_record"><td>9:05</td><td><a class="task_title">Bathing</a></td><td class="icon"><img src="/static/check.png"></td></tr>' +
      '<tr class="task_record"><td>9:10</td><td><a class="task_title">Meals</a></td><td class="icon"><img src="/static/no_check.png"></td></tr>' +
      '<tr class="task_record"><td>9:15</td><td><a class="task_title">Laundry</a></td><td class="icon"><img src="/static/no_change.png"></td></tr></table></div></div>');
    t('daily blocks', dl.length, 1); t('daily ids', !!dl[0].ids['11111'], true);
    t('daily tasks', dl[0].tasks.map(function (x) { return x.title + ':' + x.state; }), ['Bathing:Completed', 'Meals:Not Completed', 'Laundry:Not Marked']);
    var pl = TM.parseList(JSON.stringify({ draw: 1, recordsTotal: 2, data: [{ name: '<a href="/clients/5001/">Doe, Jane</a>', home: '(801) 555-1234', mobile: '', city: 'Orem', location: 'Stonebridge South', 'profile-id': '700001', branch_x: 'Stonebridge North' }] }), TM.CLIENT_LIST_COLS);
    var cr = TM.clientFromRow(pl.rows[0]);
    t('list', [pl.ok, pl.total, cr.clientId, cr.name, cr.home, cr.city, cr.profileId], [true, 2, '5001', 'Doe, Jane', '801-555-1234', 'Orem', '700001']);
    t('a list answer keeps every column, even ones we did not ask for', pl.rows[0].branch_x, 'Stonebridge North');
    var pr = TM.parseList(JSON.stringify({ data: [['a', 'b', 'Stonebridge South', 'z']] }), ['x', 'y']).rows[0];
    t('plain-list rows keep their extra cells', [pr.x, pr.y, pr.col2, pr.col3], ['a', 'b', 'Stonebridge South', 'z']);
    var pp = TM.parsePolicies(JSON.stringify({ data: { client_rate_policies: [{ id: 'A', name: 'N', base_amount: '79.96' }], caregiver_rate_policies: [], version: 9 } }));
    t('policies', [pp.client.length, pp.version, TM.policySignature(pp.client)], [1, '9', 'A=79.96']);
  } catch (e) { bad.push('parse.js crashed in its self-check: ' + e); }
  return bad;
};
TM.SELF.push(TM.parseSelfTest);
TM_LOADED.push('parse.js');
