/* TimeMachine run.js - the capture. One data set at a time; each finished data set is handed to opts.save()
   (which writes its own CSV file) before the next one starts.
   io = { read(path, ms), extract(path, ms), progress(fraction, text), dataset(label, i, n), log(text), stopped() }
   read and extract always RESOLVE: { status, text | data, err? }.   status 0 = no answer, -1 = refused. */

TM.delay = function (ms) { return new Promise(function (r) { setTimeout(r, ms); }); };

/* runs worker(item) over items, n at a time; ctl = { stop(), tick(done), fail(error, item) } */
TM.pool = function (items, n, worker, ctl) {
  return new Promise(function (resolve) {
    var i = 0, active = 0, done = 0, total = items.length;
    function launch() {
      while (active < n && i < total && !ctl.stop()) {
        (function (item) {
          var p;
          active++;
          try { p = Promise.resolve(worker(item)); } catch (e) { p = Promise.reject(e); }
          p.then(null, function (e) { ctl.fail(e, item); }).then(function () { active--; done++; ctl.tick(done); launch(); });
        })(items[i++]);
      }
      if (active === 0 && (i >= total || ctl.stop())) { resolve(); }
    }
    launch();
  });
};

TM.listPath = function (base, cols, start, len) {
  var q = [['draw', '1'], ['sEcho', '1'], ['start', String(start)], ['length', String(len)], ['iDisplayStart', String(start)], ['iDisplayLength', String(len)],
    ['iColumns', String(cols.length)], ['sColumns', ''], ['search[value]', ''], ['search[regex]', 'false'], ['sSearch', '']], i;
  for (i = 0; i < cols.length; i++) {
    q.push(['mDataProp_' + i, cols[i]], ['columns[' + i + '][data]', cols[i]], ['columns[' + i + '][name]', ''], ['columns[' + i + '][searchable]', 'true'],
      ['columns[' + i + '][orderable]', 'true'], ['columns[' + i + '][search][value]', ''], ['columns[' + i + '][search][regex]', 'false']);
  }
  q.push(['status_filter', ''], ['tags_filter', ''], ['employment_screening_filter', ''], ['column_filters', '']);
  return base + '?' + q.map(function (p) { return encodeURIComponent(p[0]) + '=' + encodeURIComponent(p[1]); }).join('&');
};
TM.ymdhm = function (t) { return '' + t.y + TM.pad2(t.mo) + TM.pad2(t.d) + TM.pad2(t.hh) + TM.pad2(t.mi); };
/* tile classes whose visit might have tasks to read (cancelled visits and plain shifts never do) */
TM.WORKED = { COMPLETED: 1, MISSED_CLOCK_OUT: 1, MISSED_CLOCK_IN: 1, IN_PROGRESS: 1 };

/* what kind of WellSky request a path is (for the timing report) */
TM.kindOf = function (path) {
  if (/\/dashboard\/live\/weekly\//.test(path)) { return 'weekly page'; }
  if (/\/carelogs\/edit-carelog\//.test(path)) { return 'visit form'; }
  if (/\/scheduling\/edit-shift\//.test(path)) { return 'shift form'; }
  if (/\/agency\/ajax-patient-daily-logs\//.test(path)) { return 'task log'; }
  if (/\/scheduling\/fetch-iris-rates-policy\//.test(path)) { return 'rate lookup'; }
  if (/\/(?:clients|caregivers)\/json\?/.test(path)) { return 'list page'; }
  if (/\/assessment\/$/.test(path)) { return 'birth date page'; }
  return 'details page';
};

/* a counter of things worth a flag, e.g. "visit has no linked shift (3)" */
TM.newFlags = function () {
  var f = { counts: {}, order: [], fixes: 0, partialReason: '' };
  f.add = function (text, id) {
    var c = f.counts[text];
    if (!c) { c = f.counts[text] = { n: 0, ex: [] }; f.order.push(text); }
    c.n++;
    if (id && c.ex.length < 5 && c.ex.indexOf(String(id)) < 0) { c.ex.push(String(id)); }
  };
  f.list = function () { return f.order.map(function (tx) { return { text: tx, n: f.counts[tx].n, ex: f.counts[tx].ex }; }); };
  return f;
};

TM.capture = function (io, opts) {
  opts = opts || {};
  var S = TM.SETTINGS, mini = !!opts.mini, N = S.miniCount, runDate = opts.runDate || new Date(), nowWall = TM.nowWallMs(runDate), t0 = Date.now();
  var range = TM.weekRange(runDate);
  var pastWeeks = range.weeks.filter(function (w) { return w <= 0; }), futureWeeks = range.weeks.filter(function (w) { return w >= 0; });
  var chosen = TM.DATASETS.filter(function (d) { return (opts.datasets || []).indexOf(d.id) >= 0; });
  var DSW = { clients: 2, caregivers: 1, future: 5, past: 4 }, dsTotal = 0;
  chosen.forEach(function (d) { dsTotal += DSW[d.id]; });
  var log = [], fatal = '', consec = 0, requests = 0, failures = 0, stats = {}, full = {}, results = [];
  var L = { ready: false, clients: [], caregivers: [], byClient: {}, byCg: {}, loc: { clients: null, caregivers: null }, keyStats: { clients: [], caregivers: [] } }, W = {};
  var CL = {}, SF = {}, TK = {}, TD = {}, R = { ref: '', bill: {}, pay: {}, specific: {}, verified: {}, unverified: {} };
  var cur = { done: 0, share: 0, sum: 1, acc: 0 }, curF = TM.newFlags(), PS = {};

  function note(level, msg) { if (log.length < 3000) { log.push({ time: Date.now() - t0, level: level, msg: msg }); } }
  function say(msg) { if (io.log) { io.log(msg); } }
  function stopped() { return !!fatal || io.stopped(); }

  /* ---------- asking WellSky (through io), with timing, retries and login-lost detection ---------- */
  function request(kind, path, timeoutMs) {
    var tries = 0, e, ask = kind === 'extract' ? io.extract : io.read, k = TM.kindOf(path);
    function attempt() {
      var t1;
      if (stopped()) { return Promise.reject({ stopped: true }); }
      tries++; requests++; t1 = Date.now();
      return ask.call(io, path, timeoutMs || S.timeoutMs).then(function (r) {
        var st = stats[k] || (stats[k] = { n: 0, ms: 0, max: 0 }), dt = Date.now() - t1;
        if (r.status !== -1) { st.n++; st.ms += dt; if (dt > st.max) { st.max = dt; } }
        if (requests % 250 === 0) { say('requests so far: ' + requests + ' (' + failures + ' failed), ' + TM.formatDuration(Date.now() - t0)); }
        if (r.status === 401 || r.status === 403) { e = new Error('WellSky refused a request (HTTP ' + r.status + '). You may have been logged out.'); e.fatal = true; throw e; }
        if (r.status === -1) { e = new Error('the bookmarklet refused a path that TimeMachine asked for (' + (r.err || 'not allowed') + ')'); e.fatal = true; throw e; }
        if (r.status === 0 || r.status >= 500) {
          if (tries <= S.retries) { return TM.delay(opts.retryDelayMs === undefined ? 1500 * tries : opts.retryDelayMs).then(attempt); }
          throw new Error('HTTP ' + r.status + (r.err ? ' (' + r.err + ')' : ''));
        }
        if (r.status >= 400) { throw new Error('HTTP ' + r.status); }
        consec = 0;
        return r;
      });
    }
    return attempt();
  }

  /* ---------- progress: the bar covers all chosen data sets; each data set is split into weighted phases ---------- */
  function overall(frac) { return Math.min(0.999, cur.done + cur.share * Math.max(0, Math.min(1, frac))); }
  function runPhase(label, items, worker, par, w) {
    var base = cur.acc, total = items.length;
    cur.acc += w;
    if (!total || stopped()) { return Promise.resolve(); }
    say(label + ': ' + TM.fmtNum(total) + ' to do');
    io.progress(overall(base / cur.sum), label + ': 0 of ' + TM.fmtNum(total));
    return TM.pool(items, par || S.parallel, worker, {
      stop: stopped,
      tick: function (done) { io.progress(overall((base + w * done / total) / cur.sum), label + ': ' + TM.fmtNum(done) + ' of ' + TM.fmtNum(total)); },
      fail: function (e, item) {
        var msg;
        if (e && e.stopped) { return; }
        failures++; consec++;
        msg = (e && e.message) ? e.message : String(e);
        if (e && e.fatal) { fatal = msg; }
        else if (consec >= S.maxFailsInARow) { fatal = 'Too many requests failed in a row (last: ' + msg + ')'; }
        else { curF.add(label + ' failed: ' + msg, ''); }
      }
    }).then(function () { say(label + ' finished'); });
  }

  /* ---------- the client and caregiver lists (cheap; needed for names in every data set) ---------- */
  function loadList(kind) {
    var cols = kind === 'clients' ? TM.CLIENT_LIST_COLS : TM.CAREGIVER_LIST_COLS, rows = [], pages = 0;
    function next() {
      return request('read', TM.listPath('/' + kind + '/json', cols, rows.length, 100)).then(function (r) {
        var p = TM.parseList(r.text, cols);
        if (!p.ok) { throw new Error('the ' + kind + ' list was not understood'); }
        rows = rows.concat(p.rows); pages++;
        if (!p.rows.length || (p.total !== null && rows.length >= p.total) || pages > 20) { return rows; }
        return next();
      });
    }
    return next();
  }
  function locNote(label, d) {
    if (d) { note('info', label + ' location: found in the list column "' + d.key + '" (' + d.summary + ').'); say(label + ' location column: "' + d.key + '"'); }
    else { note('warn', label + ' location: no list column holds both Stonebridge North and Stonebridge South, so the Location column is blank.'); say(label + ' location column: NOT FOUND'); }
  }
  function ensureLists() {
    if (L.ready || stopped()) { return Promise.resolve(); }
    io.progress(0, 'Reading the client and caregiver lists');
    return Promise.all([loadList('clients'), loadList('caregivers')]).then(function (all) {
      var s1 = {}, s2 = {}, dc = TM.detectLocation(all[0]), dg = TM.detectLocation(all[1]);
      L.loc = { clients: dc, caregivers: dg };
      L.keyStats = { clients: TM.listKeyStats(all[0]), caregivers: TM.listKeyStats(all[1]) };
      L.clients = all[0].map(function (o) { var c = TM.clientFromRow(o); c.location = dc ? TM.stripHtml(o[dc.key]) : ''; return c; })
        .filter(function (c) { if (!c.clientId || s1[c.clientId]) { return false; } s1[c.clientId] = 1; L.byClient[c.clientId] = c; return true; });
      L.caregivers = all[1].map(function (o) { var c = TM.caregiverFromRow(o); c.location = dg ? TM.stripHtml(o[dg.key]) : ''; return c; })
        .filter(function (c) { if (!c.caregiverId || s2[c.caregiverId]) { return false; } s2[c.caregiverId] = 1; L.byCg[c.caregiverId] = c; return true; });
      L.ready = true;
      note('info', 'Read ' + L.clients.length + ' active clients and ' + L.caregivers.length + ' active caregivers.');
      locNote('Client', dc); locNote('Caregiver', dg);
      say('lists read: ' + L.clients.length + ' clients, ' + L.caregivers.length + ' caregivers');
    }, function (e) {
      if (e && e.stopped) { return; }
      fatal = (e && e.fatal) ? e.message : 'The client and caregiver lists could not be read (' + ((e && e.message) || e) + ').';
    });
  }

  /* ---------- the weekly schedule (each week is read once and shared by the shift data sets) ---------- */
  function ensureWeeks(list) {
    var need = list.filter(function (w) { return !W.hasOwnProperty(w); });
    return runPhase('Reading the weekly schedule', need, function (w) {
      return request('read', '/dashboard/live/weekly/?weeks=' + w + '&reloading=true', S.weeklyTimeoutMs).then(function (r) {
        var p = TM.parseWeekly(r.text, w);
        if (!p.rows) { throw new Error('week ' + w + ' had no client rows (page not understood)'); }
        W[w] = p.tiles;
      });
    }, 1, 1);
  }
  function tilesIn(weeks) {
    var seen = {}, out = [];
    weeks.forEach(function (w) {
      (W[w] || []).forEach(function (t) {
        var k = t.type + '|' + t.id + '|' + (t.start ? t.start.iso + t.start.hh + t.start.mi : '');
        if (!seen[k]) { seen[k] = 1; out.push(t); }
      });
    });
    return out;
  }
  /* how big a full run of this data set would be (for the quick-test projection) */
  function countFull(id, tiles, isFuture) {
    var ids = {}, dates = {}, cls = {}, cgs = {}, care = 0, days = {};
    tiles.forEach(function (t) {
      var sid = t.type === 'shift' ? t.id : t.shiftId;
      if (isFuture && sid) { ids[sid] = 1; }
      if (isFuture && t.type === 'shift' && t.start) { dates[t.start.iso] = 1; }
      if (isFuture && t.type === 'shift' && t.clientId) { cls[t.clientId] = 1; }
      if (isFuture && t.type === 'shift' && t.cgId) { cgs[t.cgId] = 1; }
      if (t.type === 'care_log') { care++; if (TM.WORKED[t.rawClass] && t.start) { days[t.clientId + '|' + t.start.iso] = 1; } }
    });
    full[id] = { tiles: tiles.length, visitForms: care, taskLogs: Object.keys(days).length, shiftForms: Object.keys(ids).length,
      lookups: Object.keys(dates).length + Object.keys(cls).length + 2 * Object.keys(cgs).length };
  }

  /* ---------- past visits: the visit form (status, clock times, bill and pay) and the task log ---------- */
  function loadCarelogs(tiles) {
    var seen = {}, items = [];
    tiles.forEach(function (t) { if (t.type === 'care_log' && t.carelogId && !seen[t.carelogId] && !CL[t.carelogId]) { seen[t.carelogId] = 1; items.push(t.carelogId); } });
    return runPhase('Reading visit details', items, function (id) {
      return request('read', '/carelogs/edit-carelog/' + id + '/?_=' + Date.now()).then(function (r) {
        var p = TM.parseCarelog(r.text);
        if (!p) { throw new Error('visit form was not understood'); }
        CL[id] = p;
      });
    }, S.parallel, 2);
  }
  function loadDaily(tiles) {
    var groups = {}, items = [];
    tiles.forEach(function (t) {
      var k;
      if (t.type !== 'care_log' || !TM.WORKED[t.rawClass] || !t.start) { return; }
      k = t.clientId + '|' + t.start.iso;
      if (!groups[k]) { groups[k] = { client: t.clientId, iso: t.start.iso, tiles: [] }; items.push(groups[k]); }
      groups[k].tiles.push(t);
    });
    return runPhase('Reading task logs', items, function (g) {
      return request('read', '/agency/ajax-patient-daily-logs/' + g.client + '/?date=' + encodeURIComponent(TM.mdyOfIso(g.iso)) + '&_=' + Date.now()).then(function (r) {
        var blocks = TM.parseDailyLog(r.text);
        g.tiles.forEach(function (t) {
          var hit = null, i;
          for (i = 0; i < blocks.length; i++) { if (blocks[i].ids[t.carelogId]) { hit = blocks[i]; break; } }
          if (!hit && g.tiles.length === 1 && blocks.length === 1) { hit = blocks[0]; curF.add('task block matched by position (no visit id in it)', t.carelogId); }
          TK[t.carelogId] = hit ? hit.tasks : null;
        });
        TD[g.client + '|' + g.iso] = true;
      });
    }, S.parallel, 1);
  }

  /* ---------- future shifts: the shift form (rates, recurrence, tasks to complete) ---------- */
  function loadShiftForms(tiles) {
    var seen = {}, items = [];
    tiles.forEach(function (t) {
      var id = t.type === 'shift' ? t.id : t.shiftId;
      if (!id || seen[id] || SF[id]) { return; }
      seen[id] = 1;
      if (!t.start || !t.end) { curF.add('shift details skipped: tile has no start or end time', id); return; }
      items.push({ id: id, client: t.clientId, start: t.start, end: t.end });
    });
    return runPhase('Reading shift details', items, function (it) {
      return request('read', '/scheduling/edit-shift/' + it.client + '/' + it.id + '/?start=' + TM.ymdhm(it.start) + '&end=' + TM.ymdhm(it.end) + '&_=' + Date.now()).then(function (r) {
        var p = TM.parseShiftForm(r.text);
        if (!p) { throw new Error('shift form was not understood'); }
        SF[it.id] = p;
      });
    }, S.parallel, 3);
  }

  /* ---------- future shifts: rate amounts from the rate-policy lookup ---------- */
  function plan(t, f, kind) {
    var type = kind === 'bill' ? f.billType : f.payType, custom = TM.customAmount(kind === 'bill' ? f.billCustom : f.payCustom), name = kind === 'bill' ? f.billRateName : f.payRateName;
    if (kind === 'pay' && !t.cgId) { return { mode: 'open' }; }
    if (custom) { return { mode: 'custom', amount: custom }; }
    if (type === '4') { return { mode: 'none' }; }
    if (!type) { return { mode: 'unknown' }; }
    if (!name) { return { mode: 'noname' }; }
    return { mode: 'lookup', name: name };
  }
  function lookup(client, iso, cg) {
    return request('read', '/scheduling/fetch-iris-rates-policy/?_from=' + encodeURIComponent(TM.mdyOfIso(iso)) + '&client_id=' + client + (cg ? '&caregiver_id=' + cg : '') + '&_=' + Date.now()).then(function (r) {
      var p = TM.parsePolicies(r.text);
      if (!p) { throw new Error('rate lookup was not understood'); }
      R.bill[client + '|' + iso] = p.client;
      if (cg) { R.pay[cg + '|' + iso] = p.caregiver; }
      return p;
    });
  }
  function ensureRates(tiles) {
    var needBill = [], needPay = [], byClient = {}, payBy = {}, refDates;
    tiles.forEach(function (t) {
      var f = (t.type === 'shift' && t.start) ? SF[t.id] : null;
      if (!f) { return; }
      if (plan(t, f, 'bill').mode === 'lookup') { needBill.push(t); }
      if (plan(t, f, 'pay').mode === 'lookup') { needPay.push(t); }
    });
    if (!R.ref && needBill.length) { R.ref = needBill[0].clientId; }
    refDates = TM.uniq(needBill.map(function (t) { return t.start.iso; })).filter(function (d) { return !R.bill[R.ref + '|' + d]; }).sort();
    needBill.forEach(function (t) { (byClient[t.clientId] = byClient[t.clientId] || []).push(t.start.iso); });
    needPay.forEach(function (t) { (payBy[t.cgId] = payBy[t.cgId] || []).push({ date: t.start.iso, client: t.clientId }); });
    Object.keys(payBy).forEach(function (g) { payBy[g].sort(function (x, y) { return x.date < y.date ? -1 : (x.date > y.date ? 1 : 0); }); });

    return runPhase('Looking up bill rates', refDates, function (date) { return lookup(R.ref, date, ''); }, S.parallel, 0.2).then(function () {
      var items = Object.keys(byClient).filter(function (c) { return c !== R.ref && !R.verified[c]; }).map(function (c) { return { c: c, date: byClient[c].slice().sort()[0] }; });
      return runPhase('Checking each client\'s rate list', items, function (v) {
        return lookup(v.c, v.date, '').then(function (p) {
          var ref = R.bill[R.ref + '|' + v.date];
          R.verified[v.c] = true;
          if (!ref) { R.unverified[v.c] = true; }
          else if (TM.policySignature(ref) !== TM.policySignature(p.client)) { R.specific[v.c] = true; }
        }, function (e) { R.unverified[v.c] = true; throw e; });
      }, S.parallel, 0.4);
    }).then(function () {
      var items = [];
      Object.keys(R.specific).forEach(function (c) {
        TM.uniq(byClient[c] || []).forEach(function (date) { if (!R.bill[c + '|' + date]) { items.push({ c: c, g: '', date: date }); } });
      });
      Object.keys(payBy).forEach(function (g) {
        var a = payBy[g], first = a[0], last = a[a.length - 1];
        if (!R.pay[g + '|' + first.date]) { items.push({ c: first.client, g: g, date: first.date }); }
        if (last.date !== first.date && !R.pay[g + '|' + last.date]) { items.push({ c: last.client, g: g, date: last.date }); }
      });
      return runPhase('Looking up pay and client-specific rates', items, function (it) { return lookup(it.c, it.date, it.g); }, S.parallel, 0.3);
    }).then(function () {
      var items = [];
      Object.keys(payBy).forEach(function (g) {
        var a = payBy[g], f = R.pay[g + '|' + a[0].date], l = R.pay[g + '|' + a[a.length - 1].date];
        if (f && l && TM.policySignature(f) === TM.policySignature(l)) { PS[g] = { constant: f }; return; }
        PS[g] = { constant: null };
        if (!f || !l) { return; }
        TM.uniq(a.map(function (x) { return x.date; })).forEach(function (d) {
          if (!R.pay[g + '|' + d]) { items.push({ c: a.filter(function (x) { return x.date === d; })[0].client, g: g, date: d }); }
        });
      });
      return runPhase('Looking up changing pay rates', items, function (it) { return lookup(it.c, it.date, it.g); }, S.parallel, 0.1);
    }).then(function () {
      var nSpec = Object.keys(R.specific).length;
      if (nSpec) { note('info', nSpec + ' client(s) have their own rate list; those were looked up date by date.'); }
    });
  }

  /* ---------- one row per tile ---------- */
  function weekSerial(w) { var s = range.start; return TM.excelSerial(s.getFullYear(), s.getMonth() + 1, s.getDate() + 7 * (w + 1), 0, 0, 0); }
  function shiftRow(t, F, isFuture) {
    var flags = [], row, st, startS, endS, fx, cl, sf, pl, list, pa, iso, src = [], tasks, c, g, co, ts = { Completed: [], 'Not Completed': [], 'Not Marked': [] };
    function fl(text) { flags.push(text); F.add(text, t.shiftId || t.id); }
    c = L.byClient[t.clientId]; g = t.cgId ? L.byCg[t.cgId] : null;
    if (!c) { fl('client is not on the active client list'); }
    startS = TM.serialOfTile(t.start); endS = TM.serialOfTile(t.end);
    fx = TM.fixEndSerial(startS, endS); if (fx.fixed) { F.fixes++; }
    cl = (t.type === 'care_log') ? CL[t.carelogId] : null;
    /* a visit takes its status straight from the Status box on its visit form; a shift with no visit uses its schedule tile */
    if (!t.start) { st = { status: 'Unknown', flag: 'tile has no start time' }; }
    else if (t.type === 'care_log') { st = TM.statusOf(t.rawClass, t.start.wallMs, nowWall, cl ? cl.statusLabel : ''); }
    else { st = TM.statusOf(t.rawClass, t.start.wallMs, nowWall); }
    if (st.flag && !(t.type === 'care_log' && !cl)) { fl(st.flag); }
    row = { week: weekSerial(t.week), client: c ? c.name : t.rowName, clientId: t.clientId, caregiver: g ? g.name : t.cgName, caregiverId: t.cgId,
      start: startS, end: fx.serial, status: st.status, rawStatus: t.rawClass, carelogId: t.carelogId, shiftId: t.shiftId };
    if (t.cgId && !g) { fl('caregiver is not on the active caregiver list'); }
    sf = (isFuture && t.shiftId) ? SF[t.shiftId] : null; iso = t.start ? t.start.iso : '';

    if (t.type === 'care_log') {
      if (!cl) { fl('visit details could not be read'); }
      else {
        /* clock times: only a Completed visit has both; an In Progress visit has only a clock in; a Not Complete visit has neither */
        if ((st.status === 'Completed' || st.status === 'In Progress') && cl.dateStart && cl.timeStart) { row.clockIn = TM.serialOfMdy(cl.dateStart, cl.timeStart); }
        if (st.status === 'Completed' && row.clockIn !== undefined && cl.dateEnd && cl.timeEnd) {
          co = TM.fixEndSerial(row.clockIn, TM.serialOfMdy(cl.dateEnd, cl.timeEnd)); row.clockOut = co.serial; if (co.fixed) { F.fixes++; }
        }
        row.billMethod = TM.methodName(cl.billMethod, 'bill'); row.billRate = TM.customAmount(cl.billAmount);
        row.payMethod = TM.methodName(cl.payMethod, 'pay'); row.payRate = TM.customAmount(cl.payAmount); src.push('Bill and pay: visit form');
      }
      if (TM.WORKED[t.rawClass]) {
        tasks = TK[t.carelogId];
        if (tasks) { tasks.forEach(function (x) { if (x.flag) { fl(x.flag); } (ts[x.state] || (ts[x.state] = [])).push(x.title); }); }
        else if (TD[t.clientId + '|' + iso]) { fl('no task block for this visit in the daily care log'); }
        else { fl('tasks could not be read'); }
        row.tasksDone = ts.Completed.join('; '); row.tasksNot = ts['Not Completed'].join('; '); row.tasksNotMarked = ts['Not Marked'].join('; ');
      }
    } else if (isFuture) {
      if (!sf) { fl('shift details could not be read'); }
      else {
        row.tasksToDo = sf.tasks.join('; ');
        row.billMethod = TM.methodName(sf.billType, 'bill'); row.payMethod = TM.methodName(sf.payType, 'pay'); row.billRateName = sf.billRateName; row.payRateName = sf.payRateName;
        pl = plan(t, sf, 'bill');
        if (pl.mode === 'custom') { row.billRate = pl.amount; src.push('Bill: custom amount on the shift'); }
        else if (pl.mode === 'none') { src.push('Bill: not billable'); }
        else if (pl.mode === 'lookup') {
          list = R.bill[(R.specific[t.clientId] ? t.clientId : R.ref) + '|' + iso];
          if (!list) { fl('bill rate lookup unavailable for this date'); }
          else { pa = TM.policyAmount(list, pl.name); row.billRate = pa.amount; if (pa.note) { fl('bill rate: ' + pa.note); } else { src.push('Bill: rate lookup'); } if (R.unverified[t.clientId]) { fl('client rate list was not verified'); } }
        } else if (pl.mode === 'noname') { fl('bill rate name not found on the shift form'); }
        pl = plan(t, sf, 'pay');
        if (pl.mode === 'custom') { row.payRate = pl.amount; src.push('Pay: custom amount on the shift'); }
        else if (pl.mode === 'none') { src.push('Pay: not payable'); }
        else if (pl.mode === 'lookup') {
          list = (PS[t.cgId] && PS[t.cgId].constant) ? PS[t.cgId].constant : R.pay[t.cgId + '|' + iso];
          if (!list) { fl('pay rate lookup unavailable for this date'); }
          else { pa = TM.policyAmount(list, pl.name); row.payRate = pa.amount; if (pa.note) { fl('pay rate: ' + pa.note); } else { src.push('Pay: rate lookup'); } }
        } else if (pl.mode === 'noname') { fl('pay rate name not found on the shift form'); }
      }
    }
    row.rateSource = src.join('; ');
    if (isFuture) {
      if (!t.shiftId) { row.recurrence = 'N/A (no linked shift)'; }
      else if (sf) { row.recurrence = TM.recurrenceText({ frequency: sf.frequency, interval: sf.interval, until: sf.until, repeatBy: sf.repeatBy, dateMdy: t.start ? TM.mdyOfIso(t.start.iso) : sf.dateMdy }); }
    }
    row.flags = flags.join('; ');
    return row;
  }

  /* ---------- the four data sets ---------- */
  /* each client needs two WellSky pages (the profile page for address and email, the care plan page for the date of birth),
     so a client is ONE item here and the progress counts clients, not pages */
  function doClients(F) {
    var list = mini ? TM.sample(L.clients, N) : L.clients.slice(), X = {};
    full.clients = { pages: L.clients.length, assess: L.clients.length };
    return runPhase('Reading client details', list, function (c) {
      var id = c.clientId, first = null;
      X[id] = {};
      return request('extract', '/clients/' + id + '/').then(function (r) {
        if (!r.data) { throw new Error('client details page was not understood'); }
        X[id].page = r.data;
      }).then(null, function (e) { first = e; }).then(function () {
        return request('extract', '/clients/' + id + '/assessment/').then(function (r) {
          if (!r.data) { throw new Error('client birth date page was not understood'); }
          X[id].dob = r.data.dob || '';
        });
      }).then(function () { if (first) { throw first; } });
    }, S.parallel, 1).then(function () {
      var rows = list.map(function (c) {
        var x = X[c.clientId] || {}, p = x.page || {}, a = TM.addressParts(p.street || [], p.cityLine || '');
        return { name: c.name, clientId: c.clientId, profileId: c.profileId, street: a.street, street2: a.street2, city: a.city || c.city, state: a.state, zip: a.zip,
          home: c.home, mobile: c.mobile, work: c.work, email: p.email || '', dob: x.dob ? TM.serialOfMdy(x.dob) : '', location: c.location };
      });
      if (!mini) { note('info', 'Clients without a date of birth: ' + rows.filter(function (r) { return r.dob === ''; }).length + '. Clients without a street address: ' + rows.filter(function (r) { return !r.street; }).length + '.'); }
      return { rows: rows };
    });
  }
  function doCaregivers(F) {
    var list = mini ? TM.sample(L.caregivers, N) : L.caregivers.slice(), X = {};
    full.caregivers = { pages: L.caregivers.length };
    return runPhase('Reading caregiver details', list, function (g) {
      return request('extract', '/caregivers/' + g.caregiverId + '/').then(function (r) {
        if (!r.data) { throw new Error('caregiver page was not understood'); }
        X[g.caregiverId] = r.data;
      });
    }, S.parallel, 1).then(function () {
      var rows = list.map(function (g) {
        var p = X[g.caregiverId] || {}, a = TM.addressParts(p.street || [], p.cityLine || '');
        return { name: g.name, caregiverId: g.caregiverId, profileId: g.profileId, street: a.street, street2: a.street2, city: a.city || g.city, state: a.state, zip: a.zip,
          mobile: g.mobile, home: g.home, work: g.work, email: g.email || p.email || '', location: g.location };
      });
      if (!mini) { note('info', 'Caregivers without a street address: ' + rows.filter(function (r) { return !r.street; }).length + '.'); }
      return { rows: rows };
    });
  }
  /* future shifts read the shift form and the rate lookup; past visits read only the visit form and the task log */
  function doShifts(F, id, weeks, isFuture) {
    return ensureWeeks(weeks).then(function () {
      var missing = weeks.filter(function (w) { return !W[w]; }), tiles, chain;
      if (stopped()) { return null; }
      if (missing.length) { F.partialReason = 'only ' + (weeks.length - missing.length) + ' of ' + weeks.length + ' weeks of the schedule could be read'; }
      tiles = tilesIn(weeks).filter(function (t) { var fut = !t.start || t.start.wallMs > nowWall; return isFuture ? fut : !fut; });
      countFull(id, tiles, isFuture);
      if (mini) { tiles = TM.sample(tiles, N, function (t) { return t.rawClass; }); }
      chain = isFuture ? loadShiftForms(tiles).then(function () { return ensureRates(tiles); }) : loadCarelogs(tiles).then(function () { return loadDaily(tiles); });
      return chain.then(function () {
        var rows = tiles.map(function (t) { return shiftRow(t, F, isFuture); });
        rows.sort(function (a, b) { return (a.start - b.start) || (a.client < b.client ? -1 : (a.client > b.client ? 1 : 0)) || (a.caregiver < b.caregiver ? -1 : 1); });
        return { rows: rows };
      });
    });
  }

  /* ---------- finishing a data set: log it, hand it to save(), then free what it used ---------- */
  function finishDataset(ds, rows, F) {
    var partial = !!fatal || !!F.partialReason, reason = fatal || F.partialReason, flags = F.list();
    if (F.fixes) { note('info', '[' + ds.label + '] Midnight rule applied to ' + F.fixes + ' end time(s): 12:00 AM the next day shown as 11:59:59 PM.'); }
    flags.forEach(function (f) { note(/failed/.test(f.text) ? 'error' : 'warn', '[' + ds.label + '] ' + f.text + ' (' + f.n + ')' + (f.ex.length ? ' - for example id ' + f.ex.join(', ') : '')); });
    if (partial) { note('error', '[' + ds.label + '] PARTIAL: ' + reason); }
    return { id: ds.id, label: ds.label, file: ds.file, cols: ds.cols, rows: rows, partial: partial, reason: reason, flags: flags, fixes: F.fixes };
  }
  function saveIt(ds) {
    if (!opts.save) { return Promise.resolve(); }
    return Promise.resolve().then(function () { return opts.save(ds); }).then(function (sr) { ds.saveResult = sr || {}; }, function (e) { ds.saveResult = { ok: false, err: String((e && e.message) || e) }; });
  }
  function runDataset(ds, i) {
    var F = TM.newFlags(), p;
    curF = F; PS = {};
    cur = { done: cur.done, share: DSW[ds.id] / dsTotal, sum: (ds.id === 'clients' || ds.id === 'caregivers') ? 1 : (ds.id === 'past' ? 4 : 8), acc: 0 };
    if (io.dataset) { io.dataset(ds.label, i + 1, chosen.length); }
    say('starting ' + ds.label);
    if (ds.id === 'clients') { p = doClients(F); }
    else if (ds.id === 'caregivers') { p = doCaregivers(F); }
    else if (ds.id === 'future') { p = doShifts(F, 'future', futureWeeks, true); }
    else { p = doShifts(F, 'past', pastWeeks, false); }
    return p.then(function (res) {
      var out;
      if (!res || (io.stopped() && !fatal)) { return null; }
      out = finishDataset(ds, res.rows, F);
      results.push(out);
      cur.done += cur.share;
      return saveIt(out).then(function () { say(ds.label + ' ' + (out.saveResult && out.saveResult.ok === false ? 'could not be saved' : 'saved') + ': ' + out.rows.length + ' rows' + (out.partial ? ' (partial)' : '')); });
    });
  }

  function logRows() {
    var head = [], fin = new Date(), hm = function (d) { return TM.isoOf(d) + ' ' + TM.pad2(d.getHours()) + ':' + TM.pad2(d.getMinutes()); };
    head.push({ time: '', level: 'info', msg: 'WS TimeMachine ' + TM.VERSION + (mini ? ' (QUICK TEST: about ' + N + ' of each)' : '') });
    head.push({ time: '', level: 'info', msg: 'Run started ' + hm(runDate) + ', finished ' + hm(fin) + ', took ' + TM.formatDuration(Date.now() - t0) });
    head.push({ time: '', level: 'info', msg: 'Schedule range ' + range.startMdy + ' - ' + range.endMdy + ' (previous week, this week, next 4 weeks)' });
    results.forEach(function (r) { head.push({ time: '', level: r.partial ? 'warn' : 'info', msg: r.label + ': ' + r.rows.length + ' rows' + (r.partial ? ' (PARTIAL: ' + r.reason + ')' : '') }); });
    head.push({ time: '', level: 'info', msg: 'Requests to WellSky: ' + requests + ' (' + failures + ' failed)' });
    head.push({ time: '', level: 'info', msg: 'Past visit status is WellSky\'s own status from the visit form. Task icons: check = Completed, X = Not Completed, dash = Not Marked' });
    head.push({ time: '', level: 'info', msg: 'PRIVACY: the other WS TimeMachine files contain client and caregiver information (PHI). Keep them on this computer; never email, upload, or commit them.' });
    return head.concat(log.map(function (e) { return { time: TM.formatDuration(e.time), level: e.level, msg: e.msg }; }));
  }

  function summary() {
    return { cancelled: io.stopped() && !fatal, fatal: fatal, datasets: results, stats: stats, requests: requests, failures: failures, elapsedMs: Date.now() - t0, full: full, mini: mini,
      loc: L.ready ? L.loc : null, locStats: L.keyStats };
  }

  /* the order is the order of importance if WellSky is down: contacts first, then what is coming up, then history */
  return ensureLists().then(function () {
    return chosen.reduce(function (p, ds, i) { return p.then(function () { if (stopped()) { return null; } return runDataset(ds, i); }); }, Promise.resolve());
  }).then(function () {
    var out = summary();
    if (!results.length || !opts.save) { return out; }
    return saveIt({ id: 'runlog', label: 'Run Log', file: 'Run Log', cols: TM.LOG_COLS, rows: logRows(), partial: false, reason: '', flags: [] }).then(function () { return out; });
  }, function (e) {
    var out;
    note('error', 'Unexpected problem: ' + ((e && e.message) || e));
    fatal = fatal || ('Unexpected problem: ' + ((e && e.message) || e));
    out = summary();
    return out;
  });
};

TM.runSelfTest = function () {
  var bad = [];
  var t = function (name, got, want) { if (JSON.stringify(got) !== JSON.stringify(want)) { bad.push('run.js ' + name + ': got ' + JSON.stringify(got) + ', wanted ' + JSON.stringify(want)); } };
  try {
    var p = TM.listPath('/clients/json', ['a', 'b'], 100, 100);
    t('list path start', /[?&]start=100&length=100&/.test(p), true);
    t('list path columns', /mDataProp_1=b&columns%5B1%5D%5Bdata%5D=b/.test(p), true);
    t('ymdhm', TM.ymdhm({ y: 2026, mo: 12, d: 4, hh: 8, mi: 5 }), '202612040805');
    t('request kinds', [TM.kindOf('/carelogs/edit-carelog/1/?_=1'), TM.kindOf('/clients/5/assessment/'), TM.kindOf('/clients/5/'), TM.kindOf('/clients/json?x=1')], ['visit form', 'birth date page', 'details page', 'list page']);
    var f = TM.newFlags(); f.add('a', 1); f.add('a', 2); f.add('b', 3);
    t('flags', f.list(), [{ text: 'a', n: 2, ex: ['1', '2'] }, { text: 'b', n: 1, ex: ['3'] }]);
    var order = [], ctl = { stop: function () { return false; }, tick: function () { }, fail: function () { } };
    TM.pool([1, 2, 3], 2, function (x) { order.push(x); return Promise.resolve(); }, ctl);
    t('pool starts work at once', order.length, 2);
  } catch (e) { bad.push('run.js crashed in its self-check: ' + e); }
  return bad;
};
TM.SELF.push(TM.runSelfTest);
TM_LOADED.push('run.js');
