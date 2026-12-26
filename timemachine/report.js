/* TimeMachine report.js - a masked report of a run, printed to the browser console by the bookmarklet.
   It holds counts, timings and sanity checks only: no names, phone numbers, addresses, emails or dates of birth. */

TM.report = function (res) {
  var S = TM.SETTINGS, out = [], stats = res.stats || {}, full = res.full || {}, sum = 0, nAll = 0, total = 0;
  function add(s) { out.push(String(s)); }
  Object.keys(stats).forEach(function (k) { sum += stats[k].ms; nAll += stats[k].n; });
  var overallAvg = nAll ? sum / nAll : 1000;
  function avg(kind) { var s = stats[kind]; return s && s.n ? s.ms / s.n : 0; }
  function minutes(kind, n) { return n * (avg(kind) || overallAvg) / (kind === 'weekly page' ? 1 : S.parallel) / 60000; }
  function filled(rows, key) { return rows.filter(function (r) { return r[key] !== undefined && r[key] !== null && r[key] !== ''; }).length; }
  function count(rows, fn) { return rows.filter(fn).length; }
  function hist(rows, key, fn) {
    var c = {};
    rows.forEach(function (r) {
      var v = r[key];
      if (v === undefined || v === null || v === '') { return; }
      String(v).split('; ').forEach(function (x) { x = fn ? fn(x) : x; c[x] = (c[x] || 0) + 1; });
    });
    return Object.keys(c).sort(function (a, b) { return c[b] - c[a]; }).slice(0, 8).map(function (k) { return k + ' x' + c[k]; }).join(', ');
  }

  add('=== TIMEMACHINE ' + (res.mini ? 'QUICK TEST' : 'RUN') + ' REPORT ===  version ' + TM.VERSION);
  add('Took ' + TM.formatDuration(res.elapsedMs || 0) + ' | ' + res.requests + ' requests (' + res.failures + ' failed) | ' + S.parallel + ' at a time' +
    (res.fatal ? ' | STOPPED: ' + res.fatal : '') + (res.cancelled ? ' | cancelled by you' : ''));

  add('--- how long each kind of request took (this is what the projection below uses)');
  Object.keys(stats).sort().forEach(function (k) {
    add('  ' + k + ': ' + stats[k].n + ' requests, average ' + Math.round(stats[k].ms / Math.max(1, stats[k].n)) + ' ms, slowest ' + stats[k].max + ' ms');
  });

  if (res.loc) {
    add('--- the true location column in the client and caregiver lists (the one that holds BOTH Stonebridge North and Stonebridge South)');
    ['clients', 'caregivers'].forEach(function (k) {
      var d = res.loc[k], st = (res.locStats && res.locStats[k]) || [], few;
      if (d) { add('  ' + k + ': list column "' + d.key + '" -> ' + d.summary); return; }
      few = st.filter(function (s) { return s.distinct >= 2 && s.distinct <= 8; }).map(function (s) { return s.key + ' (' + s.distinct + ' different values)'; });
      add('  ' + k + ': NOT FOUND. List columns with 2 to 8 different values: ' + (few.join(', ') || '(none)') + '. All columns: ' + st.map(function (s) { return s.key; }).join(', '));
    });
  }

  if (res.mini) {
    add('--- projected time for a FULL run (these speeds x the real counts from the weekly schedule; an estimate)');
    function line(label, items) {
      var m = 0, txt = [];
      items.forEach(function (p) { if (p[1]) { m += minutes(p[0], p[1]); txt.push(TM.fmtNum(p[1]) + ' ' + p[0] + 's'); } });
      if (txt.length) { total += m; add('  ' + label + ': ' + txt.join(', ') + ' = about ' + Math.max(1, Math.round(m)) + ' min'); }
    }
    if (full.clients) { line('Clients', [['details page', full.clients.pages], ['birth date page', full.clients.assess]]); }
    if (full.caregivers) { line('Caregivers', [['details page', full.caregivers.pages]]); }
    ['future', 'past'].forEach(function (id) {
      var f = full[id];
      if (f) { line(id === 'future' ? 'Future shifts' : 'Past visits', [['visit form', f.visitForms], ['task log', f.taskLogs], ['shift form', f.shiftForms], ['rate lookup', f.lookups]]); }
    });
    if (full.future || full.past) { var wk = (full.future && full.past) ? 6 : (full.future ? 5 : 2); line('Weekly pages (read once, shared)', [['weekly page', wk]]); }
    add('  TOTAL: about ' + Math.round(total) + ' min');
  }

  (res.datasets || []).forEach(function (d) {
    var rows = d.rows, n = rows.length, cols = d.cols, i, chunk, pieces, sr = d.saveResult, saveTxt = '';
    if (sr) { saveTxt = sr.ok === false ? 'FAILED' : 'ok' + (sr.bytes ? ' (' + Math.max(1, Math.round(sr.bytes / 1024)) + ' KB)' : ''); }
    add('--- ' + d.label + ': ' + n + ' rows' + (d.partial ? ' (PARTIAL: ' + d.reason + ')' : '') + (sr ? ' | save: ' + saveTxt : ''));
    pieces = cols.map(function (c) { return c.title + ' ' + filled(rows, c.key) + '/' + n; });
    for (i = 0; i < pieces.length; i += 7) { add('  filled: ' + pieces.slice(i, i + 7).join(', ')); }
    ['status', 'rawStatus', 'billMethod', 'payMethod', 'rateSource', 'state', 'location'].forEach(function (k) {
      var has = cols.some(function (c) { return c.key === k; });
      if (has) { chunk = hist(rows, k); if (chunk) { add('  ' + k + ': ' + chunk); } }
    });
    if (d.id === 'past' || d.id === 'future') {
      var pairs = {};
      rows.forEach(function (r) { var k = (r.rawStatus || '(none)') + ' -> ' + (r.status || '(none)'); pairs[k] = (pairs[k] || 0) + 1; });
      add('  schedule tile status -> Status column: ' + Object.keys(pairs).sort(function (a, b) { return pairs[b] - pairs[a]; }).map(function (k) { return k + ' x' + pairs[k]; }).join(', '));
    }
    if (cols.some(function (c) { return c.key === 'recurrence'; })) {
      chunk = hist(rows, 'recurrence', function (x) { return x.replace(/\d{1,2}\/\d{1,2}\/\d{4}/g, 'DATE'); });
      if (chunk) { add('  recurrence: ' + chunk); }
    }
    ['billRate', 'payRate'].forEach(function (k) {
      var v = rows.map(function (r) { return r[k]; }).filter(function (x) { return typeof x === 'number'; });
      if (v.length) { add('  ' + k + ': ' + v.length + ' amounts, lowest ' + Math.min.apply(null, v).toFixed(2) + ', highest ' + Math.max.apply(null, v).toFixed(2)); }
    });
    if (d.id === 'clients') { add('  checks: no phone at all ' + count(rows, function (r) { return !r.home && !r.mobile && !r.work; }) + ', no street ' + count(rows, function (r) { return !r.street; }) + ', no date of birth ' + count(rows, function (r) { return r.dob === undefined || r.dob === ''; }) + ', no location ' + count(rows, function (r) { return !r.location; })); }
    if (d.id === 'caregivers') { add('  checks: no mobile ' + count(rows, function (r) { return !r.mobile; }) + ', no email ' + count(rows, function (r) { return !r.email; }) + ', no street ' + count(rows, function (r) { return !r.street; }) + ', no location ' + count(rows, function (r) { return !r.location; })); }
    if (d.id === 'future') {
      add('  checks: end not after start ' + count(rows, function (r) { return typeof r.end === 'number' && typeof r.start === 'number' && r.end <= r.start; }) +
        ', Scheduled with no caregiver ' + count(rows, function (r) { return r.status === 'Scheduled' && !r.caregiverId; }) +
        ', Scheduled with no bill rate (not billable excluded) ' + count(rows, function (r) { return r.status === 'Scheduled' && !r.billRate && r.billMethod !== 'Not Billable'; }) +
        ', with a caregiver but no pay rate (not payable excluded) ' + count(rows, function (r) { return !!r.caregiverId && !r.payRate && r.payMethod !== 'Not Payable'; }));
    }
    if (d.id === 'past') {
      add('  checks: end not after start ' + count(rows, function (r) { return typeof r.end === 'number' && typeof r.start === 'number' && r.end <= r.start; }) +
        ', Completed with no clock in or clock out ' + count(rows, function (r) { return r.status === 'Completed' && (!r.clockIn || !r.clockOut); }) +
        ', In Progress with no clock in ' + count(rows, function (r) { return r.status === 'In Progress' && !r.clockIn; }) +
        ', In Progress with a clock out ' + count(rows, function (r) { return r.status === 'In Progress' && !!r.clockOut; }) +
        ', Not Complete with a clock time ' + count(rows, function (r) { return r.status === 'Not Complete' && (!!r.clockIn || !!r.clockOut); }) +
        ', clock out before clock in ' + count(rows, function (r) { return typeof r.clockOut === 'number' && typeof r.clockIn === 'number' && r.clockOut < r.clockIn; }) +
        ', Completed with no task rows ' + count(rows, function (r) { return r.status === 'Completed' && !r.tasksDone && !r.tasksNot && !r.tasksNotMarked; }));
    }
    (d.flags || []).forEach(function (f) { add('  flag: ' + f.text + ' (' + f.n + ')' + (f.ex && f.ex.length ? ' e.g. id ' + f.ex.join(', ') : '')); });
  });
  add('=== END OF REPORT ===');
  return out;
};

TM.reportSelfTest = function () {
  var bad = [];
  try {
    var rows = [{ name: 'Someone', status: 'Scheduled', rawStatus: 'SCHEDULED', billRate: 79.96, start: 46370.4, end: 46370.45, caregiverId: '9', billMethod: 'Per Visit' }, { name: 'Other', status: 'Open', rawStatus: 'OPEN_SHIFT', start: 46371, end: 46371.1 }];
    var lines = TM.report({ mini: true, datasets: [{ id: 'future', label: 'Future shifts', cols: TM.FUTURE_COLS, rows: rows, partial: false, reason: '', flags: [{ text: 'a flag', n: 2, ex: ['5'] }], saveResult: { ok: true, bytes: 20480 } }],
      stats: { 'shift form': { n: 2, ms: 2000, max: 1500 } }, full: { future: { tiles: 100, visitForms: 0, taskLogs: 0, shiftForms: 80, lookups: 30 } }, requests: 2, failures: 0, elapsedMs: 5000,
      loc: { clients: { key: 'community', summary: 'Stonebridge South x3, Stonebridge North x2' }, caregivers: null }, locStats: { clients: [], caregivers: [{ key: 'a', distinct: 3, filled: 9 }, { key: 'b', distinct: 90, filled: 90 }] } });
    var text = lines.join('\n');
    if (text.indexOf('QUICK TEST REPORT') < 0 || text.indexOf('Future shifts: 2 rows') < 0 || text.indexOf('TOTAL: about') < 0 || text.indexOf('flag: a flag (2)') < 0) { bad.push('report.js: the report is missing a section'); }
    if (text.indexOf('save: ok (20 KB)') < 0) { bad.push('report.js: the report does not show the saved file size'); }
    if (text.indexOf('SCHEDULED -> Scheduled x1') < 0) { bad.push('report.js: the report does not compare tile status with the Status column'); }
    if (text.indexOf('clients: list column "community" -> Stonebridge South x3, Stonebridge North x2') < 0) { bad.push('report.js: the report does not name the location column'); }
    if (text.indexOf('caregivers: NOT FOUND') < 0 || text.indexOf('a (3 different values)') < 0) { bad.push('report.js: the report does not explain a missing location column'); }
    if (text.indexOf('Someone') >= 0 || text.indexOf('Other') >= 0) { bad.push('report.js: a name leaked into the report'); }
  } catch (e) { bad.push('report.js crashed in its self-check: ' + e); }
  return bad;
};
TM.SELF.push(TM.reportSelfTest);
TM_LOADED.push('report.js');
