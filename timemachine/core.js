/* TimeMachine core.js - settings, data sets, column lists and pure helpers (no DOM, no network).
   Loads first. No modules: files share the one global TM (and TM_LOADED). */
var TM_LOADED = [];
var TM = {};
TM.SELF = [];

TM.VERSION = '0.5.2';
TM.REQUIRED_FILES = ['core.js', 'bookmarklet.js', 'parse.js', 'csv.js', 'report.js', 'run.js', 'app.js', 'main.js'];
TM.MIN_BM_VERSION = 2;

TM.SETTINGS = {
  weeksBack: 1,          /* previous week */
  weeksAhead: 4,         /* next four weeks */
  parallel: 4,           /* requests at a time */
  weeklyTimeoutMs: 240000,
  timeoutMs: 90000,
  retries: 2,
  maxFailsInARow: 30,
  miniCount: 10,         /* quick test: about this many of each kind */
  downloadGapMs: 2500,   /* Safari can drop a download that follows another one too quickly, so downloads are spaced out */
  filePrefix: 'WS TimeMachine'
};
TM.UI = { updateLabel: 'Update TimeMachine Backup', cancelLabel: 'Cancel' };

/* ---------- small helpers ---------- */
TM.pad2 = function (n) { return (n < 10 ? '0' : '') + n; };
TM.isoOf = function (d) { return d.getFullYear() + '-' + TM.pad2(d.getMonth() + 1) + '-' + TM.pad2(d.getDate()); };
TM.mdyOf = function (d) { return TM.pad2(d.getMonth() + 1) + '/' + TM.pad2(d.getDate()) + '/' + d.getFullYear(); };
TM.mdyOfIso = function (iso) { return iso.slice(5, 7) + '/' + iso.slice(8, 10) + '/' + iso.slice(0, 4); };
TM.norm = function (s) { return String(s == null ? '' : s).toLowerCase().replace(/\s+/g, ' ').trim(); };
TM.stripHtml = function (s) { return String(s == null ? '' : s).replace(/<[^>]*>/g, ' ').replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/\s+/g, ' ').trim(); };
TM.uniq = function (a) { var seen = {}, out = []; a.forEach(function (x) { var k = String(x); if (!seen[k]) { seen[k] = 1; out.push(x); } }); return out; };
TM.fmtNum = function (n) { return String(n).replace(/\B(?=(\d{3})+(?!\d))/g, ','); };
TM.formatDuration = function (ms) { var s = Math.round(ms / 1000), m = Math.floor(s / 60); return m < 1 ? s + ' s' : m + ' min ' + (s % 60) + ' s'; };
TM.DOW = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];

/* a spread-out sample of n items; when keyFn is given, one item of each kind comes first (so a quick test sees every status) */
TM.sample = function (items, n, keyFn) {
  var out = [], chosen = {}, seen = {}, rest = [], i, j, k, need, step;
  if (items.length <= n) { return items.slice(); }
  for (i = 0; i < items.length && out.length < n; i++) {
    k = keyFn ? keyFn(items[i]) : '';
    if (!seen[k]) { seen[k] = 1; chosen[i] = 1; out.push(items[i]); }
  }
  for (i = 0; i < items.length; i++) { if (!chosen[i]) { rest.push(i); } }
  need = n - out.length;
  if (need > 0 && rest.length) {
    step = rest.length / need;
    for (j = 0; j < need; j++) { chosen[rest[Math.min(rest.length - 1, Math.floor(j * step + step / 2))]] = 1; }
  }
  return items.filter(function (x, idx) { return chosen[idx]; });
};

/* ---------- the true location (Stonebridge North or Stonebridge South), found in the client and caregiver lists ----------
   WellSky's list answers carry several columns; one of them holds BOTH Stonebridge North and Stonebridge South
   (a column that says Stonebridge South for everybody is just the company's domain). The tool finds that column itself. */
TM.listKeys = function (rows) {
  var seen = {}, out = [];
  rows.forEach(function (r) { Object.keys(r).forEach(function (k) { if (!seen[k]) { seen[k] = 1; out.push(k); } }); });
  return out;
};
TM.detectLocation = function (rows) {
  var best = null;
  TM.listKeys(rows).forEach(function (key) {
    var shown = {}, counts = {}, order = [], filled = 0, hit = 0, i, v, n;
    for (i = 0; i < rows.length; i++) {
      v = TM.stripHtml(rows[i][key]);
      if (!v) { continue; }
      filled++;
      if (!/\bstonebridge\s+(north|south)\b/i.test(v)) { continue; }
      hit++; n = TM.norm(v);
      if (!counts[n]) { counts[n] = 0; shown[n] = v; order.push(n); }
      counts[n]++;
    }
    if (order.length >= 2 && hit >= filled * 0.9 && (!best || hit > best.hit)) {
      best = { key: key, hit: hit, filled: filled,
        summary: order.sort(function (a, b) { return counts[b] - counts[a]; }).map(function (k) { return shown[k] + ' x' + counts[k]; }).join(', ') };
    }
  });
  return best;
};
/* for each column: how many different values it holds (names of columns and counts only, never values) */
TM.listKeyStats = function (rows) {
  return TM.listKeys(rows).map(function (key) {
    var seen = {}, n = 0, f = 0;
    rows.forEach(function (r) { var v = TM.norm(TM.stripHtml(r[key])); if (v) { f++; if (!seen[v]) { seen[v] = 1; n++; } } });
    return { key: key, distinct: n, filled: f };
  });
};

/* ---------- the 6-week window: previous week, this week, next four (Sunday-Saturday) ---------- */
TM.weekRange = function (runDate) {
  var s = TM.SETTINGS;
  var sunThis = new Date(runDate.getFullYear(), runDate.getMonth(), runDate.getDate() - runDate.getDay());
  var start = new Date(sunThis.getFullYear(), sunThis.getMonth(), sunThis.getDate() - 7 * s.weeksBack);
  var totalWeeks = s.weeksBack + 1 + s.weeksAhead;
  var end = new Date(start.getFullYear(), start.getMonth(), start.getDate() + 7 * totalWeeks - 1);
  var weeks = [], days = [], i;
  for (i = -s.weeksBack; i <= s.weeksAhead; i++) { weeks.push(i); }
  for (i = 0; i < 7 * totalWeeks; i++) { days.push(TM.isoOf(new Date(start.getFullYear(), start.getMonth(), start.getDate() + i))); }
  return { start: start, end: end, startIso: TM.isoOf(start), endIso: TM.isoOf(end), startMdy: TM.mdyOf(start), endMdy: TM.mdyOf(end), weeks: weeks, days: days };
};

/* "2026-12-14 08:30:00-0700". WellSky tile clocks are the agency's local time, so the offset is
   ignored for "has it started yet" (wallMs); ms (offset applied) is kept for reference only. */
TM.parseTileTime = function (str) {
  var m = /^(\d{4})-(\d{2})-(\d{2})(?: |T)(\d{2}):(\d{2})(?::(\d{2}))?\s*([+-]\d{4})?$/.exec(String(str || '').trim());
  if (!m) { return null; }
  var y = +m[1], mo = +m[2], d = +m[3], hh = +m[4], mi = +m[5], ss = m[6] ? +m[6] : 0, ms;
  if (m[7]) {
    var sign = m[7].charAt(0) === '-' ? -1 : 1;
    ms = Date.UTC(y, mo - 1, d, hh, mi, ss) - sign * (+m[7].slice(1, 3) * 60 + +m[7].slice(3, 5)) * 60000;
  } else { ms = new Date(y, mo - 1, d, hh, mi, ss).getTime(); }
  return { y: y, mo: mo, d: d, hh: hh, mi: mi, ss: ss, iso: m[1] + '-' + m[2] + '-' + m[3], ms: ms, wallMs: Date.UTC(y, mo - 1, d, hh, mi, ss) };
};
TM.nowWallMs = function (d) { return Date.UTC(d.getFullYear(), d.getMonth(), d.getDate(), d.getHours(), d.getMinutes(), d.getSeconds()); };

/* Excel-style serial numbers (days since 1899-12-30) for wall-clock times: no time zone, no daylight-saving surprises */
TM.excelSerial = function (y, mo, d, hh, mi, ss) {
  var days = Math.round((Date.UTC(y, mo - 1, d) - Date.UTC(1899, 11, 30)) / 86400000);
  return days + (((hh || 0) * 60 + (mi || 0)) * 60 + (ss || 0)) / 86400;
};
TM.serialOfTile = function (t) { return t ? TM.excelSerial(t.y, t.mo, t.d, t.hh, t.mi, t.ss) : ''; };
TM.serialOfMdy = function (mdy, time12) {
  var m = /^(\d{1,2})\/(\d{1,2})\/(\d{4})$/.exec(String(mdy || '').trim());
  if (!m) { return ''; }
  var hh = 0, mi = 0, ss = 0;
  if (time12) {
    var t = /^(\d{1,2}):(\d{2})(?::(\d{2}))?\s*([AaPp])\.?[Mm]\.?$/.exec(String(time12).trim());
    if (t) { hh = +t[1] % 12 + (/[Pp]/.test(t[4]) ? 12 : 0); mi = +t[2]; ss = t[3] ? +t[3] : 0; }
  }
  return TM.excelSerial(+m[3], +m[1], +m[2], hh, mi, ss);
};
TM.serialParts = function (s) {
  var days = Math.floor(s + 1e-9), secs = Math.round((s - days) * 86400), d;
  if (secs >= 86400) { days += 1; secs -= 86400; }
  d = new Date(Date.UTC(1899, 11, 30) + days * 86400000);
  return { y: d.getUTCFullYear(), mo: d.getUTCMonth() + 1, d: d.getUTCDate(), hh: Math.floor(secs / 3600), mi: Math.floor((secs % 3600) / 60), ss: secs % 60 };
};
TM.fmtDate = function (s) {
  if (typeof s !== 'number' || isNaN(s)) { return ''; }
  var p = TM.serialParts(s);
  return TM.pad2(p.mo) + '/' + TM.pad2(p.d) + '/' + p.y;
};
TM.fmtDateTime = function (s) {
  if (typeof s !== 'number' || isNaN(s)) { return ''; }
  var p = TM.serialParts(s), h = p.hh % 12 || 12;
  return p.mo + '/' + p.d + '/' + p.y + ' ' + h + ':' + TM.pad2(p.mi) + ':' + TM.pad2(p.ss) + ' ' + (p.hh >= 12 ? 'PM' : 'AM');
};

/* Midnight rule (Aaron): a visit that starts on day X and ends at exactly 12:00 AM on day X+1 really
   ends at 11:59:59 PM on day X. A visit that STARTS at midnight is the second half of a split shift
   and is left alone. */
TM.fixEndSerial = function (startSerial, endSerial) {
  if (startSerial === '' || endSerial === '' || isNaN(startSerial) || isNaN(endSerial)) { return { serial: endSerial, fixed: false }; }
  var eps = 1e-7, startDay = Math.floor(startSerial + eps);
  if (Math.abs(endSerial - Math.round(endSerial)) < eps && Math.round(endSerial) === startDay + 1) { return { serial: startDay + 86399 / 86400, fixed: true }; }
  return { serial: endSerial, fixed: false };
};

/* ---------- status ----------
   A visit (care log) takes its status from WellSky's own Status box on the visit form, word for word
   (Complete, Not Complete, In Progress, Cancelled ...). Only a shift with no visit (scheduled, open,
   cancelled) falls back to the colour class of its tile on the schedule. */
TM.statusFromLabel = function (label) {
  var t = String(label == null ? '' : label).replace(/\s+/g, ' ').trim(), n = t.toLowerCase(), m;
  if (!t) { return ''; }
  if (/^not\s*complete/.test(n)) { return 'Not Complete'; }
  if (/^complete/.test(n)) { return 'Completed'; }
  if (/in\s*progress/.test(n)) { return 'In Progress'; }
  m = /^cancel\w*\s+by\s+(\w+)/.exec(n);
  if (m) { return 'Cancelled by ' + m[1].charAt(0).toUpperCase() + m[1].slice(1); }
  if (/^cancel/.test(n)) { return 'Cancelled'; }
  return t;
};
TM.STATUS_OF_CLASS = {
  COMPLETED: 'Completed', MISSED_CLOCK_IN: 'Not Complete', MISSED_CLOCK_OUT: 'In Progress', IN_PROGRESS: 'In Progress',
  SCHEDULED: 'Scheduled', OPEN_SHIFT: 'Open', CANCELLED_BY_CLIENT: 'Cancelled by Client',
  CANCELLED_BY_CAREGIVER: 'Cancelled by Caregiver', CANCELLED_BY_OFFICE: 'Cancelled by Office'
};
TM.tileClass = function (classList) {
  var names = String(classList || '').split(/\s+/), i;
  for (i = 0; i < names.length; i++) { if (TM.STATUS_OF_CLASS.hasOwnProperty(names[i])) { return names[i]; } }
  return '';
};
/* startWallMs / nowWallMs are both wall-clock (see parseTileTime and nowWallMs).
   formLabel = the text of the visit form's Status box, when there is a visit form. */
TM.statusOf = function (rawClass, startWallMs, nowWallMs, formLabel) {
  var past = startWallMs <= nowWallMs, st = TM.STATUS_OF_CLASS[rawClass], fromForm = TM.statusFromLabel(formLabel);
  if (fromForm) { return { status: fromForm, flag: '', source: 'form' }; }
  if (!st) { return { status: 'Unknown', flag: 'unknown WellSky status "' + rawClass + '"', source: 'tile' }; }
  if (rawClass === 'SCHEDULED' && past) { return { status: 'Not Complete', flag: 'still SCHEDULED after its start time (no clock in)', source: 'tile' }; }
  if (rawClass === 'OPEN_SHIFT' && past) { return { status: 'Open', flag: 'open shift whose start has passed', source: 'tile' }; }
  if (formLabel !== undefined && /^(COMPLETED|MISSED_CLOCK_IN|MISSED_CLOCK_OUT|IN_PROGRESS)$/.test(rawClass)) {
    return { status: st, flag: 'status taken from the schedule tile (the visit form had no status)', source: 'tile' };
  }
  return { status: st, flag: '', source: 'tile' };
};

/* ---------- rates ---------- */
TM.BILL_METHOD = { '1': 'Hourly', '2': 'Per Visit', '3': 'Live In', '4': 'Not Billable' };
TM.PAY_METHOD = { '1': 'Hourly', '2': 'Per Visit', '3': 'Live In', '4': 'Not Payable' };
TM.methodName = function (code, kind) {
  var c = String(code == null ? '' : code), map = kind === 'pay' ? TM.PAY_METHOD : TM.BILL_METHOD;
  return map.hasOwnProperty(c) ? map[c] : (c ? 'Unknown (' + c + ')' : '');
};
TM.rateName = function (formText, label) {
  var m = new RegExp(label + ':\\s*([^$]{1,90}?)\\s*(?:Bill\\b|Pay\\b|\\$)', 'i').exec(String(formText || ''));
  return m ? m[1].trim() : '';
};
TM.policyAmount = function (list, name) {
  var n = TM.norm(name);
  if (!n) { return { amount: '', note: 'no rate name on the form' }; }
  var hits = (list || []).filter(function (p) { return TM.norm(p.name) === n; });
  if (hits.length !== 1) { return { amount: '', note: hits.length ? hits.length + ' policies share the rate name' : 'no policy with that rate name' }; }
  var a = parseFloat(hits[0].base_amount);
  return isNaN(a) ? { amount: '', note: 'policy amount is not a number' } : { amount: a, note: '' };
};
TM.customAmount = function (v) {
  var t = String(v == null ? '' : v).trim();
  if (!/^-?\d{1,6}(\.\d{1,4})?$/.test(t)) { return ''; }
  var a = parseFloat(t);
  return a > 0 ? a : '';
};

/* ---------- recurrence text (from the shift form; future shifts only) ---------- */
TM.recurrenceText = function (f) {
  var freq = String(f.frequency == null ? '' : f.frequency), n = parseInt(f.interval, 10) || 1;
  var until = f.until ? ' until ' + f.until : '';
  var dt = /^(\d{1,2})\/(\d{1,2})\/(\d{4})$/.exec(String(f.dateMdy || '')), dow = '', dom = 0, nth = 0;
  if (dt) { var dd = new Date(+dt[3], +dt[1] - 1, +dt[2]); dow = TM.DOW[dd.getDay()]; dom = dd.getDate(); nth = Math.ceil(dom / 7); }
  var ord = ['', '1st', '2nd', '3rd', '4th', '5th'];
  if (freq === '10') { return 'N/A (single instance)'; }
  if (freq === '3') { return 'Daily, every ' + (n === 1 ? 'day' : n + ' days') + until; }
  if (freq === '2') { return 'Weekly' + (dow ? ' on ' + dow : '') + ', every ' + (n === 1 ? 'week' : n + ' weeks') + until; }
  if (freq === '1') {
    var by = String(f.repeatBy) === '1' && dow ? 'the ' + ord[nth] + ' ' + dow : (dom ? 'day ' + dom : 'the same day');
    return 'Monthly on ' + by + ', every ' + (n === 1 ? 'month' : n + ' months') + until;
  }
  return freq ? 'Unknown repeat code ' + freq : 'N/A (no repeat information)';
};

/* ---------- tasks (daily care log: the icon in the last cell of each task row) ---------- */
TM.taskState = function (iconSrc) {
  var m = /([A-Za-z0-9_-]+)\.(?:png|gif|svg|jpe?g)(?:\?|$)/i.exec(String(iconSrc || '')), base = m ? m[1].toLowerCase() : '';
  if (base === 'check') { return { state: 'Completed', flag: '' }; }
  if (base === 'no_check') { return { state: 'Not Completed', flag: '' }; }
  if (base === 'no_change') { return { state: 'Not Marked', flag: '' }; }   /* the dash icon */
  return { state: 'Unknown', flag: 'unknown task icon "' + base + '"' };
};

/* ---------- contact details ---------- */
TM.phone = function (raw) {
  var t = TM.stripHtml(raw);
  if (!t) { return ''; }
  var d = t.replace(/\D/g, ''), hasExt = /(^|[^a-z])(x|ext)\.?\s*\d/i.test(t);
  if (d.length === 11 && d.charAt(0) === '1') { d = d.slice(1); }
  if (d.length === 10 && !hasExt) { return d.slice(0, 3) + '-' + d.slice(3, 6) + '-' + d.slice(6); }
  return t;
};
TM.parseCityLine = function (line) {
  var m = /^(.+?),\s*([A-Za-z]{2})\s+(\d{5})(?:-(\d{4}))?$/.exec(String(line || '').replace(/\s+/g, ' ').trim());
  return m ? { city: m[1], state: m[2].toUpperCase(), zip: m[3] + (m[4] ? '-' + m[4] : '') } : { city: '', state: '', zip: '' };
};
TM.addressParts = function (streetLines, cityLine) {
  var lines = (streetLines || []).map(function (s) { return String(s).replace(/\s+/g, ' ').trim(); }).filter(function (s) { return s; });
  var c = TM.parseCityLine(cityLine);
  return { street: lines[0] || '', street2: lines.slice(1).join(' '), city: c.city, state: c.state, zip: c.zip };
};

/* ---------- list columns (same names the WellSky pages send) ---------- */
TM.CLIENT_LIST_COLS = ['name', 'home', 'mobile', 'work', 'location', 'caregivers', 'city', 'primary-manager', 'secondary-manager', 'marketer', 'last-visited', 'family-login', 'community', 'deactivation-reason', 'profile-id'];
TM.CAREGIVER_LIST_COLS = ['caregiver', 'rating', 'email', 'mobile', 'location', 'home', 'city', 'work', 'job', 'clients', 'eligible-to-rehire', 'deactivation-reason', 'care-manager', 'profile-id', 'careacademy-status'];

/* ---------- the data sets: each one is read, then saved to its own CSV file, before the next one starts ---------- */
TM.col = function (key, title, type) { return { key: key, title: title, type: type || 'text' }; };
TM.CLIENT_COLS = [
  TM.col('name', 'Client'), TM.col('clientId', 'Client ID'), TM.col('profileId', 'Profile ID'), TM.col('street', 'Street'), TM.col('street2', 'Street 2'),
  TM.col('city', 'City'), TM.col('state', 'State'), TM.col('zip', 'ZIP'), TM.col('home', 'Home Phone'), TM.col('mobile', 'Mobile Phone'),
  TM.col('work', 'Work Phone'), TM.col('email', 'Email'), TM.col('dob', 'Date of Birth', 'date'), TM.col('location', 'Location')
];
TM.CAREGIVER_COLS = [
  TM.col('name', 'Caregiver'), TM.col('caregiverId', 'Caregiver ID'), TM.col('profileId', 'Profile ID'), TM.col('street', 'Street'), TM.col('street2', 'Street 2'),
  TM.col('city', 'City'), TM.col('state', 'State'), TM.col('zip', 'ZIP'), TM.col('mobile', 'Mobile Phone'), TM.col('home', 'Home Phone'),
  TM.col('work', 'Work Phone'), TM.col('email', 'Email'), TM.col('location', 'Location')
];
/* (the schedule tile's raw colour class is no longer a column; the Status column is the one to use) */
TM.FUTURE_COLS = [
  TM.col('week', 'Week Of', 'date'), TM.col('client', 'Client'), TM.col('clientId', 'Client ID'), TM.col('caregiver', 'Caregiver'), TM.col('caregiverId', 'Caregiver ID'),
  TM.col('start', 'Start', 'datetime'), TM.col('end', 'End', 'datetime'), TM.col('status', 'Status'),
  TM.col('billMethod', 'Bill Method'), TM.col('billRate', 'Bill Rate', 'money'), TM.col('billRateName', 'Bill Rate Name'),
  TM.col('payMethod', 'Pay Method'), TM.col('payRate', 'Pay Rate', 'money'), TM.col('payRateName', 'Pay Rate Name'), TM.col('rateSource', 'Rate Source'),
  TM.col('tasksToDo', 'Tasks To Complete'), TM.col('recurrence', 'Recurrence'), TM.col('shiftId', 'Shift ID'), TM.col('flags', 'Flags')
];
TM.PAST_COLS = [
  TM.col('week', 'Week Of', 'date'), TM.col('client', 'Client'), TM.col('clientId', 'Client ID'), TM.col('caregiver', 'Caregiver'), TM.col('caregiverId', 'Caregiver ID'),
  TM.col('start', 'Start', 'datetime'), TM.col('end', 'End', 'datetime'), TM.col('clockIn', 'Clock In', 'datetime'), TM.col('clockOut', 'Clock Out', 'datetime'),
  TM.col('status', 'Status'), TM.col('billMethod', 'Bill Method'), TM.col('billRate', 'Bill Rate', 'money'),
  TM.col('payMethod', 'Pay Method'), TM.col('payRate', 'Pay Rate', 'money'), TM.col('rateSource', 'Rate Source'),
  TM.col('tasksDone', 'Tasks Completed'), TM.col('tasksNot', 'Tasks Not Completed'), TM.col('tasksNotMarked', 'Tasks Not Marked'),
  TM.col('carelogId', 'Carelog ID'), TM.col('shiftId', 'Shift ID'), TM.col('flags', 'Flags')
];
TM.LOG_COLS = [TM.col('time', 'Time'), TM.col('level', 'Level'), TM.col('msg', 'Message')];

TM.DATASETS = [
  { id: 'clients', label: 'Clients', file: 'Clients', cols: TM.CLIENT_COLS, about: 'Name, address, phone numbers, email, date of birth, location' },
  { id: 'caregivers', label: 'Caregivers', file: 'Caregivers', cols: TM.CAREGIVER_COLS, about: 'Name, address, phone numbers, email, location' },
  { id: 'future', label: 'Future shifts', file: 'Future Shifts', cols: TM.FUTURE_COLS, about: 'From now through the end of the 4th week ahead: bill and pay rates, tasks to complete, recurrence' },
  { id: 'past', label: 'Past visits', file: 'Past Visits', cols: TM.PAST_COLS, about: 'Last week and this week so far: status, clock times, rates, completed and not completed tasks' }
];
TM.RUNLOG = { id: 'runlog', label: 'Run Log', file: 'Run Log', cols: TM.LOG_COLS };
TM.fileFor = function (ds, o) {
  o = o || {};
  return TM.SETTINGS.filePrefix + (o.mini ? ' QUICK TEST' : '') + ' - ' + ds.file + (o.partial ? ' (PARTIAL)' : (o.check ? ' (CHECK)' : '')) + '.csv';
};

/* ---------- self-check (main.js runs every function in TM.SELF at start-up and names anything wrong) ---------- */
TM.selfTest = function () {
  var bad = [];
  var t = function (name, got, want) { if (JSON.stringify(got) !== JSON.stringify(want)) { bad.push('core.js ' + name + ': got ' + JSON.stringify(got) + ', wanted ' + JSON.stringify(want)); } };
  try {
    var r = TM.weekRange(new Date(2026, 11, 24, 12, 0));
    t('range', [r.startIso, r.endIso, r.days.length, r.weeks], ['2026-12-13', '2027-01-23', 42, [-1, 0, 1, 2, 3, 4]]);
    t('range on a Sunday', TM.weekRange(new Date(2026, 11, 20, 9, 0)).startIso, '2026-12-13');
    t('range on a Saturday', TM.weekRange(new Date(2026, 11, 26, 23, 0)).endIso, '2027-01-23');
    var p = TM.parseTileTime('2026-12-14 08:30:00-0700');
    t('tile time', [p.iso, p.ms, p.wallMs], ['2026-12-14', Date.UTC(2026, 11, 14, 15, 30, 0), Date.UTC(2026, 11, 14, 8, 30, 0)]);
    t('tile wall ms ignores a wrong offset', TM.parseTileTime('2026-07-14 08:30:00-0700').wallMs, Date.UTC(2026, 6, 14, 8, 30, 0));
    t('now wall', TM.nowWallMs(new Date(2026, 11, 24, 17, 5, 9)), Date.UTC(2026, 11, 24, 17, 5, 9));
    t('serials', [TM.serialOfTile(p), TM.excelSerial(2026, 12, 14, 23, 59, 59), TM.serialOfMdy('04/08/1969'), TM.serialOfMdy('12/14/2026', '08:33 PM')],
      [46370 + 8.5 / 24, 46370 + 86399 / 86400, 25301, 46370 + (20 * 60 + 33) / 1440]);
    t('serials at midnight and noon', [TM.serialOfMdy('12/22/2026', '12:00:00 AM'), TM.serialOfMdy('12/22/2026', '12:00:00 PM')], [46378, 46378.5]);
    t('format date', [TM.fmtDate(25301), TM.fmtDate(''), TM.fmtDate(46370.4)], ['04/08/1969', '', '12/14/2026']);
    t('format date and time', [TM.fmtDateTime(46370 + 8.5 / 24), TM.fmtDateTime(46370 + 86399 / 86400), TM.fmtDateTime(46371), TM.fmtDateTime(46370.5)],
      ['12/14/2026 8:30:00 AM', '12/14/2026 11:59:59 PM', '12/15/2026 12:00:00 AM', '12/14/2026 12:00:00 PM']);
    var s1 = 46370 + 8.5 / 24;
    t('midnight end fixed', TM.fixEndSerial(s1, 46371), { serial: 46370 + 86399 / 86400, fixed: true });
    t('midnight end fixed, late start', TM.fixEndSerial(46370 + 23.5 / 24, 46371).fixed, true);
    t('part B left alone', TM.fixEndSerial(46371, 46371 + 1 / 24), { serial: 46371 + 1 / 24, fixed: false });
    t('same-day end left alone', TM.fixEndSerial(s1, 46370 + 10 / 24).fixed, false);
    t('end at 12:01 AM left alone', TM.fixEndSerial(s1, 46371 + 1 / 1440).fixed, false);
    t('two days later left alone', TM.fixEndSerial(s1, 46372).fixed, false);
    t('blank end left alone', TM.fixEndSerial(s1, ''), { serial: '', fixed: false });
    t('midnight end from carelog text', TM.fixEndSerial(TM.serialOfMdy('12/21/2026', '11:35 PM'), TM.serialOfMdy('12/22/2026', '12:00:00 AM')), { serial: 46377 + 86399 / 86400, fixed: true });
    var now = Date.UTC(2026, 11, 24, 17, 0, 0), before = now - 3600000, after = now + 3600000;
    t('status words from the visit form', [TM.statusFromLabel('Not Complete'), TM.statusFromLabel('  not  complete '), TM.statusFromLabel('Complete'), TM.statusFromLabel('In Progress'),
      TM.statusFromLabel('Cancelled by Client'), TM.statusFromLabel('cancelled by office'), TM.statusFromLabel(''), TM.statusFromLabel('Something New')],
      ['Not Complete', 'Not Complete', 'Completed', 'In Progress', 'Cancelled by Client', 'Cancelled by Office', '', 'Something New']);
    t('the visit form decides, whatever the tile class says', [TM.statusOf('MISSED_CLOCK_OUT', before, now, 'Not Complete').status, TM.statusOf('MISSED_CLOCK_OUT', before, now, 'In Progress').status,
      TM.statusOf('COMPLETED', before, now, 'Not Complete').status, TM.statusOf('IN_PROGRESS', before, now, 'Complete').status], ['Not Complete', 'In Progress', 'Not Complete', 'Completed']);
    t('form status needs no flag', TM.statusOf('MISSED_CLOCK_OUT', before, now, 'Not Complete'), { status: 'Not Complete', flag: '', source: 'form' });
    t('visit with no form status falls back to the tile and says so', TM.statusOf('MISSED_CLOCK_OUT', before, now, '').flag.indexOf('taken from the schedule tile') > 0, true);
    t('shift tiles (no visit form asked)', [TM.statusOf('SCHEDULED', after, now).status, TM.statusOf('SCHEDULED', before, now).status, TM.statusOf('OPEN_SHIFT', after, now).status,
      TM.statusOf('CANCELLED_BY_OFFICE', before, now).status, TM.statusOf('MISSED_CLOCK_IN', before, now).status, TM.statusOf('WHATEVER', now, now).status],
      ['Scheduled', 'Not Complete', 'Open', 'Cancelled by Office', 'Not Complete', 'Unknown']);
    t('a shift that never started is flagged', TM.statusOf('SCHEDULED', before, now).flag.indexOf('still SCHEDULED') === 0, true);
    t('tile class', TM.tileClass('_event SCHEDULED extra'), 'SCHEDULED');
    t('method', [TM.methodName('2', 'bill'), TM.methodName('4', 'bill'), TM.methodName('4', 'pay')], ['Per Visit', 'Not Billable', 'Not Payable']);
    var txt = 'Bill Method: Per Visit Bill Rate: MCAID - T1021 HHA Bill Amount: $0.00 Pay Method: Hourly Pay Rate: Caregiver Hourly Pay Amount: $0.00';
    t('rate names', [TM.rateName(txt, 'Bill Rate'), TM.rateName(txt, 'Pay Rate')], ['MCAID - T1021 HHA', 'Caregiver Hourly']);
    var pol = [{ name: 'MCAID - T1021 HHA', base_amount: '79.96' }, { name: 'Dup', base_amount: '1' }, { name: 'dup', base_amount: '2' }];
    t('policy', [TM.policyAmount(pol, 'mcaid - t1021  hha'), TM.policyAmount(pol, 'Nope').amount, TM.policyAmount(pol, 'DUP').amount], [{ amount: 79.96, note: '' }, '', '']);
    t('custom amount', [TM.customAmount(''), TM.customAmount('0.00'), TM.customAmount('21.50')], ['', '', 21.5]);
    t('recurrence', [TM.recurrenceText({ frequency: '10' }), TM.recurrenceText({ frequency: '2', interval: '1', until: '02/02/2027', dateMdy: '12/28/2026' }), TM.recurrenceText({ frequency: '2', interval: '2', dateMdy: '12/30/2026' }),
      TM.recurrenceText({ frequency: '3', interval: '1' }), TM.recurrenceText({ frequency: '1', interval: '1', repeatBy: '1', dateMdy: '12/14/2026' }), TM.recurrenceText({ frequency: '1', interval: '1', repeatBy: '0', dateMdy: '12/14/2026' })],
      ['N/A (single instance)', 'Weekly on Mon, every week until 02/02/2027', 'Weekly on Wed, every 2 weeks', 'Daily, every day', 'Monthly on the 2nd Mon, every month', 'Monthly on day 14, every month']);
    t('task icons', [TM.taskState('/static/img/check.png').state, TM.taskState('x/no_check.gif?v=2').state, TM.taskState('no_change.png').state, TM.taskState('what.png').state], ['Completed', 'Not Completed', 'Not Marked', 'Unknown']);
    t('phone', [TM.phone('8015551234'), TM.phone('(801) 555-1234'), TM.phone('<a href="#">1-801-555-1234</a>'), TM.phone('801-555-1234 x5'), TM.phone('')], ['801-555-1234', '801-555-1234', '801-555-1234', '801-555-1234 x5', '']);
    t('city line', [TM.parseCityLine('Orem, UT 84057'), TM.parseCityLine('Salt Lake City, ut 84101-1234').zip], [{ city: 'Orem', state: 'UT', zip: '84057' }, '84101-1234']);
    t('address', TM.addressParts(['123 N Main St', 'Apt 4'], 'Orem, UT 84057'), { street: '123 N Main St', street2: 'Apt 4', city: 'Orem', state: 'UT', zip: '84057' });
    t('mdy of iso and number format', [TM.mdyOfIso('2027-01-05'), TM.fmtNum(6329)], ['01/05/2027', '6,329']);
    var nums = []; for (var q = 1; q <= 30; q++) { nums.push(q); }
    t('sample size', [TM.sample(nums, 10).length, TM.sample([1, 2, 3], 10).length], [10, 3]);
    var kinds = ['a', 'a', 'a', 'b', 'a', 'a', 'c', 'a', 'a', 'a', 'a', 'a'], pick = TM.sample(kinds, 5, function (x) { return x; });
    t('sample includes every kind', [pick.length, pick.indexOf('b') >= 0, pick.indexOf('c') >= 0], [5, true, true]);
    /* the true location: the column with BOTH Stonebridge North and Stonebridge South; a column that is South for everybody is only the domain */
    var lrows = [
      { domain: 'Stonebridge South', mix: '<span>Stonebridge North</span>', city: 'Orem', ws: 'Stonebridge South' },
      { domain: 'Stonebridge South', mix: 'Stonebridge South', city: 'Provo', ws: 'Stonebridge South' },
      { domain: 'Stonebridge South', mix: 'Stonebridge South', city: '', ws: '' },
      { domain: 'Stonebridge South', mix: '', city: 'Ogden', ws: 'Stonebridge South' }];
    var det = TM.detectLocation(lrows);
    t('finds the column with both locations (and ignores the all-South one)', det && [det.key, det.summary], ['mix', 'Stonebridge South x2, Stonebridge North x1']);
    t('no mixed column means nothing is found', TM.detectLocation([{ a: 'Stonebridge South' }, { a: 'Stonebridge South' }, { a: '' }]), null);
    t('a few stray values do not hide the column (90% rule)', (function () { var rs = [], i; for (i = 0; i < 10; i++) { rs.push({ k: i % 2 ? 'Stonebridge North' : 'Stonebridge South' }); } rs.push({ k: 'Utah' }); return TM.detectLocation(rs).key; })(), 'k');
    t('too many other values mean it is not the location column', TM.detectLocation([{ k: 'Stonebridge North' }, { k: 'Stonebridge South' }, { k: 'x' }, { k: 'y' }, { k: 'z' }]), null);
    t('column statistics hold counts only', TM.listKeyStats(lrows).filter(function (s) { return s.key === 'mix'; })[0], { key: 'mix', distinct: 2, filled: 3 });
    t('file names', [TM.fileFor(TM.DATASETS[2]), TM.fileFor(TM.DATASETS[0], { mini: true }), TM.fileFor(TM.DATASETS[3], { partial: true }), TM.fileFor(TM.RUNLOG, { check: true })],
      ['WS TimeMachine - Future Shifts.csv', 'WS TimeMachine QUICK TEST - Clients.csv', 'WS TimeMachine - Past Visits (PARTIAL).csv', 'WS TimeMachine - Run Log (CHECK).csv']);
    t('button words', [TM.UI.updateLabel, TM.UI.cancelLabel], ['Update TimeMachine Backup', 'Cancel']);
    t('downloads are spaced out', TM.SETTINGS.downloadGapMs >= 1500, true);
    var keysOf = function (cols) { return cols.map(function (c) { return c.key; }); };
    t('Location is on Clients and Caregivers only', [keysOf(TM.CLIENT_COLS).indexOf('location') >= 0, keysOf(TM.CAREGIVER_COLS).indexOf('location') >= 0, keysOf(TM.FUTURE_COLS).indexOf('location') >= 0, keysOf(TM.PAST_COLS).indexOf('location') >= 0], [true, true, false, false]);
    t('there is no Branch column anywhere', keysOf(TM.CLIENT_COLS).concat(keysOf(TM.CAREGIVER_COLS), keysOf(TM.FUTURE_COLS), keysOf(TM.PAST_COLS)).indexOf('branch'), -1);
    t('the WellSky Status column is gone from both shift files (Status is the only status column)', [keysOf(TM.FUTURE_COLS).indexOf('rawStatus'), keysOf(TM.PAST_COLS).indexOf('rawStatus'), keysOf(TM.FUTURE_COLS).indexOf('status') >= 0, keysOf(TM.PAST_COLS).indexOf('status') >= 0], [-1, -1, true, true]);
    t('no column titled WellSky Status anywhere', TM.FUTURE_COLS.concat(TM.PAST_COLS).filter(function (c) { return /wellsky status/i.test(c.title); }).length, 0);
    t('past visits carry no rate names and no recurrence', keysOf(TM.PAST_COLS).filter(function (k) { return /RateName|recurrence/.test(k); }), []);
    t('future shifts keep recurrence', keysOf(TM.FUTURE_COLS).indexOf('recurrence') >= 0, true);
    TM.DATASETS.concat([TM.RUNLOG]).forEach(function (ds) {
      var keys = {};
      if (!ds.cols.length) { bad.push('core.js data set without columns: ' + ds.id); }
      ds.cols.forEach(function (c) { if (!c.key || !c.title || !c.type) { bad.push('core.js column without key/title/type in ' + ds.id); } if (keys[c.key]) { bad.push('core.js duplicate column ' + c.key + ' in ' + ds.id); } keys[c.key] = 1; });
    });
  } catch (e) { bad.push('core.js crashed in its self-check: ' + e); }
  return bad;
};
TM.SELF.push(TM.selfTest);
TM_LOADED.push('core.js');
