/* PayPrep - pre-payroll check. Browser-only. No patient or employee data is stored or sent anywhere except WellSky. */
(function () {
  'use strict';
  var DEFAULT_WELLSKY = 'https://stonebridgesouth.clearcareonline.com';
  var APP_URL = location.origin + location.pathname;
  var EMBEDDED = new URLSearchParams(location.search).get('embed') === '1';
  var LONG_MIN = 60;            /* Long Shifts: clock time at least this many minutes longer than scheduled */
  var OVERLAP_PAID_HOURS = 1;   /* Overlaps: flagged when either carelog is paid MORE than this many hours */
  var $ = function (id) { return document.getElementById(id); };
  var state = {
    report: null,
    wellskyOrigin: DEFAULT_WELLSKY,
    parentOrigin: null,
    connected: false,
    bmVersion: 0
  };

  /* =====================================================================
     Bookmarklet - this function runs on the WellSky page, NOT in this app.
     It is converted to text with toString(), so it must be self-contained.
     Version 1 is READ-ONLY: it reads the Payroll report and nothing else.
     ===================================================================== */
  function ppBookmarklet(APP) {
    if (!/clearcareonline\.com$/i.test(location.hostname)) {
      alert('Open WellSky first, then click PayPrep.');
      return;
    }
    if (window.__ppCleanup) { window.__ppCleanup(); }
    var appOrigin = new URL(APP).origin;
    var wrap = document.createElement('div');
    wrap.style.cssText = 'position:fixed;inset:0;z-index:2147483647;background:rgba(11,33,42,.6);display:flex;align-items:center;justify-content:center;padding:2vh 2vw;box-sizing:border-box;';
    var frame = document.createElement('iframe');
    frame.src = APP + (APP.indexOf('?') > -1 ? '&' : '?') + 'embed=1';
    frame.title = 'PayPrep';
    frame.style.cssText = 'width:100%;height:100%;max-width:1400px;border:0;border-radius:16px;background:#F0F6F8;box-shadow:0 24px 70px rgba(0,0,0,.4);';
    wrap.appendChild(frame);
    document.body.appendChild(wrap);
    var prevOverflow = document.documentElement.style.overflow;
    document.documentElement.style.overflow = 'hidden';
    function post(msg) {
      if (frame.contentWindow) { frame.contentWindow.postMessage(msg, appOrigin); }
    }
    function hello() { post({ type: 'pp-hello', origin: location.origin, version: 1 }); }
    function cleanup() {
      window.removeEventListener('message', onMsg);
      document.removeEventListener('keydown', onKey);
      wrap.remove();
      document.documentElement.style.overflow = prevOverflow;
      window.__ppCleanup = null;
    }
    function onKey(e) { if (e.key === 'Escape') { cleanup(); } }
    window.__ppCleanup = cleanup;
    frame.addEventListener('load', hello);
    document.addEventListener('keydown', onKey);
    function sleep(ms) { return new Promise(function (r) { setTimeout(r, ms); }); }
    function progress(text, pct) { post({ type: 'pp-progress', text: text, pct: pct }); }
    async function pool(items, size, fn) {
      var next = 0;
      var workers = [];
      for (var w = 0; w < Math.min(size, items.length); w++) {
        workers.push((async function () {
          while (next < items.length) { var k = next++; await fn(items[k], k); }
        })());
      }
      await Promise.all(workers);
    }
    /* Keep only what PayPrep needs. Contact info and notes are dropped here and never reach the tool. */
    function slim(g) {
      var d = g.table_dict || {};
      var grp = d.group || {};
      var o = grp.obj || {};
      var url = String(o.get_absolute_url || '');
      var rows = (grp.rows || []).filter(function (r) { return r && r.is_carelog; }).map(function (r) {
        var c = r.carelog || {};
        var ob = r.obj || {};
        return {
          id: String(ob.id || String(r.id || '').replace(/\D/g, '')),
          client: String(r.name || ''),
          rate: String(r.rate_amount || ''),
          total: String(r.total_amount || ''),
          reg: String(r.reg_formatted || ''),
          otF: String(r.ot_formatted || ''),
          dotF: String(r.dot_formatted || ''),
          ot: Number(r.ot) || 0,
          dot: Number(r.dot) || 0,
          clockIn: String(c.clock_in_localized || ''),
          clockOut: String(c.clock_out_localized || ''),
          scheduled: String(c.scheduled_tooltip || ''),
          notPayable: !!r.not_payable,
          pending: !!(c.is_pending_carelog_pay || r.is_pending_calculation),
          cancelled: !!ob['shift.is_cancelled']
        };
      });
      return {
        id: String(g.id),
        name: String(o.name || ''),
        url: /^\/caregivers\/\d+\/$/.test(url) ? url : '',
        hasData: Array.isArray(grp.rows),
        totalReg: String(grp.total_reg || ''),
        totalOt: String(grp.total_ot || ''),
        totalDot: String(grp.total_dot || ''),
        totalAmount: String(grp.total_amount || ''),
        rows: rows
      };
    }
    async function collect(from, to) {
      var origin = location.origin;
      progress('Loading the caregiver list from Payroll...', 2);
      var page = await fetch(origin + '/accounting/payroll/', { credentials: 'include' });
      if (!page.ok) { throw new Error('The Payroll page returned HTTP ' + page.status + '.'); }
      var pageHtml = await page.text();
      var ids = [];
      var re = /new\s+CaregiverGroup\('(\d+)'/g, m;
      while ((m = re.exec(pageHtml))) { if (ids.indexOf(m[1]) < 0) { ids.push(m[1]); } }
      if (!ids.length) { throw new Error('No caregivers were found on the Payroll page. Make sure you are logged in to WellSky.'); }
      var batches = [];
      for (var i = 0; i < ids.length; i += 12) { batches.push(ids.slice(i, i + 12)); }
      async function getBatch(batch) {
        var p = new URLSearchParams();
        p.append('from_date', from);
        p.append('to_date', to);
        p.append('billing_type', '');
        batch.forEach(function (id) { p.append('ids[]', id); });
        p.append('filter_by_clients', 'false');
        p.append('_', String(Date.now()));
        var r = await fetch(origin + '/accounting/billing/caregiver/?' + p.toString(), {
          credentials: 'include',
          headers: { 'Accept': 'application/json, text/javascript, */*; q=0.01', 'X-Requested-With': 'XMLHttpRequest' }
        });
        if (!r.ok) { throw new Error('HTTP ' + r.status); }
        var ct = r.headers.get('content-type') || '';
        if (ct.indexOf('json') < 0) { throw new Error('WellSky did not return payroll data. Are you still logged in?'); }
        var j = await r.json();
        if (j.success === false) { throw new Error((j.errors || []).join('; ') || 'WellSky reported an error.'); }
        return j;
      }
      var groups = {};
      var pending = [];
      var done = 0;
      await pool(batches, 4, async function (batch) {
        var attempt = 0, j = null, lastErr = null;
        while (attempt < 4) {
          attempt++;
          try {
            j = await getBatch(batch);
            lastErr = null;
            (j.groups || []).forEach(function (g) { groups[String(g.id)] = slim(g); });
            if (!(j.pending_carelogs_ids || []).length) { break; }
          } catch (err) {
            lastErr = err;
          }
          await sleep(1500 * attempt);
        }
        if (lastErr) { throw lastErr; }
        if (j) { (j.pending_carelogs_ids || []).forEach(function (x) { pending.push(String(x)); }); }
        done++;
        progress('Loading payroll: ' + done + ' of ' + batches.length + ' caregiver batches', 5 + Math.round(93 * done / batches.length));
      });
      progress('Building report...', 100);
      return {
        groups: Object.keys(groups).map(function (k) { return groups[k]; }),
        pending: pending,
        caregiverCount: ids.length
      };
    }
    async function onMsg(e) {
      if (e.origin !== appOrigin || e.source !== frame.contentWindow) { return; }
      var msg = e.data || {};
      if (msg.type === 'pp-ready') { hello(); }
      else if (msg.type === 'pp-close') { cleanup(); }
      else if (msg.type === 'pp-run') {
        var dateRe = /^\d{2}\/\d{2}\/\d{4}$/;
        if (!dateRe.test(String(msg.from)) || !dateRe.test(String(msg.to))) {
          post({ type: 'pp-error', message: 'Invalid date range.' });
          return;
        }
        try {
          var data = await collect(String(msg.from), String(msg.to));
          data.type = 'pp-data';
          post(data);
        } catch (err) {
          post({ type: 'pp-error', message: String((err && err.message) || err) });
        }
      }
    }
    window.addEventListener('message', onMsg);
  }

  /* =====================================================================
     Dates
     ===================================================================== */
  function pad(n) { return (n < 10 ? '0' : '') + n; }
  function toISO(d) { return d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate()); }
  function fromISO(s) {
    var m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(s || '');
    return m ? new Date(+m[1], +m[2] - 1, +m[3]) : null;
  }
  function isoToWellSky(s) { var d = fromISO(s); return d ? pad(d.getMonth() + 1) + '/' + pad(d.getDate()) + '/' + d.getFullYear() : ''; }
  function fmt(d) { return d ? pad(d.getMonth() + 1) + '/' + pad(d.getDate()) + '/' + d.getFullYear() : ''; }
  function fmtT(d) {
    if (!d) { return ''; }
    var h = d.getHours(), m = d.getMinutes();
    return (h % 12 || 12) + (m ? ':' + pad(m) : '') + (h < 12 ? 'a' : 'p');
  }
  function dayOf(d) { return d ? new Date(d.getFullYear(), d.getMonth(), d.getDate()) : null; }
  // Previous full Sunday-Saturday week.
  function previousWeek() {
    var today = new Date();
    today.setHours(0, 0, 0, 0);
    var start = new Date(today);
    start.setDate(today.getDate() - today.getDay() - 7);
    var end = new Date(start);
    end.setDate(start.getDate() + 6);
    return { from: toISO(start), to: toISO(end) };
  }
  function setDefaultDates(fromId, toId) {
    var w = previousWeek();
    $(fromId).value = w.from;
    $(toId).value = w.to;
  }
  function readRange(fromId, toId) {
    var f = $(fromId).value, t = $(toId).value;
    var fd = fromISO(f), td = fromISO(t);
    if (!fd || !td) { return { error: 'Pick both a From and a To date.' }; }
    if (fd > td) { return { error: 'The From date must be on or before the To date.' }; }
    return { from: fd, to: td, fromIso: f, toIso: t };
  }
  // Carelog dates have no year (e.g. "12/20"), so infer it from the report range.
  function carelogDate(month, day, range) {
    var years = [range.from.getFullYear(), range.to.getFullYear()];
    var best = null, bestDist = Infinity;
    years.forEach(function (y) {
      var d = new Date(y, month - 1, day);
      var dist = d < range.from ? range.from - d : (d > range.to ? d - range.to : 0);
      if (dist < bestDist) { best = d; bestDist = dist; }
    });
    return best;
  }

  /* =====================================================================
     Parsing
     ===================================================================== */
  var MONTHS = { jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6, jul: 7, aug: 8, sep: 9, oct: 10, nov: 11, dec: 12 };
  function clean(s) { return (s || '').replace(/\s+/g, ' ').trim(); }
  function num(s) { var n = parseFloat(clean(String(s == null ? '' : s)).replace(/[^0-9.\-]/g, '')); return isFinite(n) ? n : 0; }
  function money(s) {
    var t = clean(s);
    if (!t) { return null; }
    var n = parseFloat(t.replace(/[^0-9.\-]/g, ''));
    return isFinite(n) ? n : null;
  }
  function at(day, h, m) { var d = new Date(day); d.setHours(h, m, 0, 0); return d; }
  function to24(h, ap) { h = h % 12; if (/p/i.test(ap)) { h += 12; } return h; }
  // "12/20 6p", "7:30p", "12/21 12:15a"
  function parseClock(s, range, baseDay) {
    var m = /^(?:(\d{1,2})\/(\d{1,2})\s+)?(\d{1,2})(?::(\d{2}))?\s*([ap])m?$/i.exec(clean(s));
    if (!m) { return null; }
    var day = m[1] ? carelogDate(+m[1], +m[2], range) : baseDay;
    if (!day) { return null; }
    return at(day, to24(+m[3], m[5]), +(m[4] || 0));
  }
  // "Scheduled: Dec 20 06:00 PM - Dec 20 07:30 PM"
  function parseScheduled(s, range) {
    var re = /([A-Za-z]{3})[a-z]*\.?\s+(\d{1,2}),?\s+(\d{1,2}):(\d{2})\s*([AP])M/gi;
    var found = [], m;
    while ((m = re.exec(s || '')) && found.length < 2) { found.push(m); }
    if (found.length < 2) { return null; }
    function mk(x) {
      var mo = MONTHS[x[1].toLowerCase()];
      return mo ? at(carelogDate(mo, +x[2], range), to24(+x[3], x[5]), +x[4]) : null;
    }
    var st = mk(found[0]), en = mk(found[1]);
    if (!st || !en) { return null; }
    if (en <= st) { en = new Date(en.getTime() + 86400000); }
    return { start: st, end: en };
  }
  function buildRows(groups, range) {
    var rows = [];
    groups.forEach(function (g) {
      g.rows.forEach(function (x) {
        var sched = parseScheduled(x.scheduled, range);
        var start = parseClock(x.clockIn, range, null);
        var end = null;
        if (start && clean(x.clockOut)) {
          end = parseClock(x.clockOut, range, dayOf(start));
          if (end && end <= start && x.clockOut.indexOf('/') < 0) { end = new Date(end.getTime() + 86400000); }
        }
        rows.push({
          cg: g.name, cgUrl: g.url, id: x.id, client: x.client,
          clockIn: x.clockIn, clockOut: x.clockOut, start: start, end: end, sched: sched,
          date: start ? dayOf(start) : (sched ? dayOf(sched.start) : null),
          paid: num(x.reg) + (num(x.otF) || x.ot) + (num(x.dotF) || x.dot),
          rate: x.rate, rateNum: money(x.rate), total: x.total, totalNum: money(x.total),
          notPayable: x.notPayable, pending: x.pending, cancelled: x.cancelled
        });
      });
    });
    return rows;
  }

  /* =====================================================================
     Checks
     ===================================================================== */
  function incompleteIssue(r) {
    var i = clean(r.clockIn), o = clean(r.clockOut);
    if (!i && !o) { return 'No clock-in or clock-out'; }
    if (!i) { return 'No clock-in'; }
    if (!o) { return 'No clock-out'; }
    if (!r.start || !r.end) { return 'Clock times unreadable'; }
    if (r.pending) { return 'Pay still calculating'; }
    return null;
  }
  function payIssue(r) {
    if (r.notPayable || r.cancelled) { return null; }
    if (r.rateNum === null) { return 'No pay rate'; }
    if (r.rateNum === 0) { return '$0 pay rate'; }
    if (!r.totalNum) { return '$0 total pay'; }
    return null;
  }
  function overMinutes(r) {
    if (!r.start || !r.end || !r.sched) { return null; }
    return Math.round(((r.end - r.start) - (r.sched.end - r.sched.start)) / 60000);
  }
  function findOverlaps(rows) {
    var byCg = {};
    rows.forEach(function (r) {
      if (!r.start || !r.end || r.cancelled) { return; }
      var k = r.cgUrl || r.cg;
      (byCg[k] = byCg[k] || []).push(r);
    });
    var out = [];
    Object.keys(byCg).forEach(function (k) {
      var list = byCg[k].sort(function (a, b) { return a.start - b.start; });
      for (var i = 0; i < list.length; i++) {
        for (var j = i + 1; j < list.length && list[j].start < list[i].end; j++) {
          var a = list[i], b = list[j];
          var mins = Math.round((Math.min(a.end, b.end) - b.start) / 60000);
          if (mins > 0 && Math.max(a.paid, b.paid) > OVERLAP_PAID_HOURS) { out.push({ a: a, b: b, mins: mins }); }
        }
      }
    });
    return out.sort(function (x, y) { return x.a.cg.localeCompare(y.a.cg) || (x.a.start - y.a.start); });
  }
  function findOvertime(groups) {
    return groups.map(function (g) {
      var reg = num(g.totalReg), ot = num(g.totalOt), dot = num(g.totalDot);
      return { name: g.name, url: g.url, reg: reg, ot: ot, dot: dot, total: reg + ot + dot, amount: g.totalAmount, count: g.rows.length };
    }).filter(function (x) { return x.ot + x.dot > 0; })
      .sort(function (a, b) { return b.total - a.total; });
  }
  function byCgDate(a, b) {
    return a.cg.localeCompare(b.cg) || ((a.date || 0) - (b.date || 0)) || ((a.start || 0) - (b.start || 0));
  }
  function buildReport(data, range) {
    var groups = data.groups || [];
    var rows = buildRows(groups, range);
    var incomplete = rows.filter(function (r) { r.inc = incompleteIssue(r); return !!r.inc; }).sort(byCgDate);
    var pay = rows.filter(function (r) { r.payIssue = payIssue(r); return !!r.payIssue; }).sort(byCgDate);
    var long = rows.filter(function (r) { r.over = overMinutes(r); return r.over != null && r.over >= LONG_MIN; }).sort(byCgDate);
    return {
      range: range, rows: rows, groups: groups,
      incomplete: incomplete, pay: pay, long: long,
      overlap: findOverlaps(rows), ot: findOvertime(groups),
      skipped: rows.filter(function (r) { return r.notPayable || r.cancelled; }).length,
      noData: groups.filter(function (g) { return !g.hasData; }).length,
      pending: data.pending || [],
      caregiverCount: data.caregiverCount || 0
    };
  }

  /* =====================================================================
     Rendering
     ===================================================================== */
  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  }
  function hrs(h) { return String(Math.round(h * 100) / 100); }
  function dur(min) {
    var h = Math.floor(min / 60), m = min % 60;
    return ((h ? h + 'h ' : '') + (m ? m + 'm' : '')).trim() || '0m';
  }
  function cgLink(name, url) {
    var label = name || '(no caregiver)';
    return url ? '<a href="' + esc(state.wellskyOrigin + url) + '" target="_blank" rel="noopener">' + esc(label) + '</a>' : esc(label);
  }
  function clockText(r) { return esc((clean(r.clockIn) || '\u2014') + ' \u2013 ' + (clean(r.clockOut) || '\u2014')); }
  function schedText(r) { return r.sched ? esc(fmtT(r.sched.start) + ' \u2013 ' + fmtT(r.sched.end)) : '\u2014'; }
  function pill(kind, text) { return '<span class="pill pill-' + kind + '">' + esc(text) + '</span>'; }
  function table(rows, cols, emptyText) {
    if (!rows.length) { return '<div class="empty">' + (emptyText || 'Nothing found for this check.') + ' &#x1F389;</div>'; }
    var head = cols.map(function (c) { return '<th>' + c.h + '</th>'; }).join('');
    var body = rows.map(function (r) {
      return '<tr>' + cols.map(function (c) { return '<td' + (c.nowrap ? ' class="nowrap"' : '') + '>' + c.f(r) + '</td>'; }).join('') + '</tr>';
    }).join('');
    return '<table class="report"><thead><tr>' + head + '</tr></thead><tbody>' + body + '</tbody></table>';
  }
  var COL = {
    cg: { h: 'Caregiver', f: function (r) { return cgLink(r.cg, r.cgUrl); } },
    client: { h: 'Client', f: function (r) { return esc(r.client); } },
    date: { h: 'Date', nowrap: true, f: function (r) { return esc(fmt(r.date)); } },
    clock: { h: 'Clock In &ndash; Out', nowrap: true, f: clockText },
    sched: { h: 'Scheduled', nowrap: true, f: schedText },
    paid: { h: 'Paid Hrs', nowrap: true, f: function (r) { return esc(hrs(r.paid)); } }
  };
  function showTab(name) {
    Array.prototype.forEach.call(document.querySelectorAll('.tab'), function (t) {
      var on = t.getAttribute('data-tab') === name;
      t.classList.toggle('active', on);
      t.setAttribute('aria-selected', on);
    });
    ['incomplete', 'pay', 'long', 'overlap', 'ot'].forEach(function (k) { $('panel-' + k).classList.toggle('hidden', k !== name); });
  }
  function renderReport(rep) {
    state.report = rep;
    $('reportView').classList.remove('hidden');
    $('reportTitle').textContent = 'Report: ' + fmt(rep.range.from) + ' \u2013 ' + fmt(rep.range.to);
    $('reportSummary').textContent = rep.rows.length + ' carelogs from ' + rep.groups.length + ' caregivers reviewed' +
      (rep.skipped ? ' (' + rep.skipped + ' not-payable or cancelled skipped for Missing Pay)' : '');
    $('count-incomplete').textContent = rep.incomplete.length;
    $('count-pay').textContent = rep.pay.length;
    $('count-long').textContent = rep.long.length;
    $('count-overlap').textContent = rep.overlap.length;
    $('count-ot').textContent = rep.ot.length;
    $('hint-long').textContent = 'Carelogs whose clock time is at least ' + dur(LONG_MIN) + ' longer than scheduled.';
    $('hint-overlap').textContent = 'Same caregiver, overlapping clock times, where at least one carelog is paid more than ' + OVERLAP_PAID_HOURS + ' hour' + (OVERLAP_PAID_HOURS === 1 ? '' : 's') + '.';
    $('table-incomplete').innerHTML = table(rep.incomplete, [COL.cg, COL.client, COL.date, COL.clock, COL.sched,
      { h: 'Issue', f: function (r) { return pill('bad', r.inc); } }]);
    $('table-pay').innerHTML = table(rep.pay, [COL.cg, COL.client, COL.date, COL.clock, COL.paid,
      { h: 'Rate', nowrap: true, f: function (r) { return esc(clean(r.rate) || '\u2014'); } },
      { h: 'Total', nowrap: true, f: function (r) { return esc(clean(r.total) || '\u2014'); } },
      { h: 'Issue', f: function (r) { return pill('bad', r.payIssue); } }]);
    $('table-long').innerHTML = table(rep.long, [COL.cg, COL.client, COL.date, COL.sched, COL.clock, COL.paid,
      { h: 'Over By', nowrap: true, f: function (r) { return '<span class="flag">+' + esc(dur(r.over)) + '</span>'; } }]);
    function side(r) {
      return esc(r.client) + '<span class="pp-sub">' + clockText(r) + ' &middot; ' + esc(hrs(r.paid)) + ' hrs paid</span>';
    }
    $('table-overlap').innerHTML = table(rep.overlap, [
      { h: 'Caregiver', f: function (x) { return cgLink(x.a.cg, x.a.cgUrl); } },
      { h: 'Date', nowrap: true, f: function (x) { return esc(fmt(x.a.date)); } },
      { h: 'First Carelog', f: function (x) { return side(x.a); } },
      { h: 'Second Carelog', f: function (x) { return side(x.b); } },
      { h: 'Overlap', nowrap: true, f: function (x) { return '<span class="flag">' + esc(dur(x.mins)) + '</span>'; } }]);
    $('table-ot').innerHTML = table(rep.ot, [
      { h: 'Caregiver', f: function (x) { return cgLink(x.name, x.url); } },
      { h: 'Total Hours', nowrap: true, f: function (x) { return '<strong>' + esc(hrs(x.total)) + '</strong>'; } },
      { h: 'Regular', nowrap: true, f: function (x) { return esc(hrs(x.reg)); } },
      { h: 'OT', nowrap: true, f: function (x) { return '<span class="flag">' + esc(hrs(x.ot)) + '</span>'; } },
      { h: 'DOT', nowrap: true, f: function (x) { return esc(x.dot ? hrs(x.dot) : '\u2014'); } },
      { h: 'Carelogs', nowrap: true, f: function (x) { return esc(x.count); } },
      { h: 'Total Pay', nowrap: true, f: function (x) { return esc(x.amount); } }], 'No caregivers hit overtime.');
    var warn = [];
    if (rep.pending.length) { warn.push('WellSky still lists ' + rep.pending.length + ' carelog(s) as pending after several retries. Their pay may not be calculated yet, so check them on the Payroll page.'); }
    if (rep.noData) { warn.push(rep.noData + ' caregiver group(s) came back without carelog data and could not be checked.'); }
    if (!rep.rows.length) { warn.push('No carelogs were found for this date range.'); }
    $('warnings').innerHTML = warn.map(function (w) { return '<p>&#9888;&#xFE0F; ' + esc(w) + '</p>'; }).join('');
    $('warnings').classList.toggle('hidden', !warn.length);
    showTab('incomplete');
    $('reportView').scrollIntoView({ behavior: 'smooth', block: 'start' });
  }

  /* =====================================================================
     Clipboard / bookmarklet
     ===================================================================== */
  async function copyText(text) {
    try { await navigator.clipboard.writeText(text); return true; }
    catch (e) {
      var ta = document.createElement('textarea');
      ta.value = text;
      ta.style.cssText = 'position:fixed;left:-9999px;top:0;';
      document.body.appendChild(ta);
      ta.select();
      var ok = false;
      try { ok = document.execCommand('copy'); } catch (e2) { ok = false; }
      ta.remove();
      return ok;
    }
  }
  function bookmarkletCode() {
    return 'javascript:' + encodeURIComponent('(' + ppBookmarklet.toString() + ')(' + JSON.stringify(APP_URL) + ');void 0;');
  }

  /* =====================================================================
     Wiring
     ===================================================================== */
  function wireCommon() {
    Array.prototype.forEach.call(document.querySelectorAll('.tab'), function (t) {
      t.addEventListener('click', function () { showTab(t.getAttribute('data-tab')); });
    });
  }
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
  function wireEmbedded() {
    document.body.classList.add('embedded');
    $('setupView').classList.add('hidden');
    $('runView').classList.remove('hidden');
    $('closeBtn').classList.remove('hidden');
    setDefaultDates('fromDate', 'toDate');
    function send(msg) {
      if (state.parentOrigin) { window.parent.postMessage(msg, state.parentOrigin); }
    }
    function setProgress(text, pct) {
      $('progressWrap').classList.remove('hidden');
      $('progressText').textContent = text;
      $('progressBar').style.width = Math.max(0, Math.min(100, pct || 0)) + '%';
    }
    function running(on) {
      $('runBtn').disabled = on || !state.connected;
      $('fromDate').disabled = on;
      $('toDate').disabled = on;
      $('runBtn').textContent = on ? 'Running...' : 'Run Report';
    }
    var currentRange = null;
    window.addEventListener('message', function (e) {
      if (e.source !== window.parent) { return; }
      var msg = e.data || {};
      if (msg.type === 'pp-hello') {
        if (!/^https:\/\/[a-z0-9-]+\.clearcareonline\.com$/i.test(e.origin)) { return; }
        state.parentOrigin = e.origin;
        state.wellskyOrigin = e.origin;
        state.connected = true;
        state.bmVersion = msg.version || 1;
        $('runStatus').textContent = '';
        running(false);
        return;
      }
      if (e.origin !== state.parentOrigin) { return; }
      if (msg.type === 'pp-progress') {
        setProgress(msg.text, msg.pct);
      } else if (msg.type === 'pp-error') {
        running(false);
        $('progressWrap').classList.add('hidden');
        $('runStatus').textContent = 'Error: ' + msg.message;
      } else if (msg.type === 'pp-data') {
        running(false);
        $('progressWrap').classList.add('hidden');
        $('runStatus').textContent = '';
        try {
          renderReport(buildReport(msg, currentRange));
        } catch (err) {
          $('runStatus').textContent = 'Could not build the report: ' + ((err && err.message) || err);
        }
      }
    });
    $('runBtn').addEventListener('click', function () {
      var range = readRange('fromDate', 'toDate');
      if (range.error) { $('runStatus').textContent = range.error; return; }
      currentRange = range;
      $('runStatus').textContent = '';
      $('reportView').classList.add('hidden');
      running(true);
      setProgress('Starting...', 1);
      send({ type: 'pp-run', from: isoToWellSky(range.fromIso), to: isoToWellSky(range.toIso) });
    });
    $('closeBtn').addEventListener('click', function () { send({ type: 'pp-close' }); });
    window.parent.postMessage({ type: 'pp-ready' }, '*');
    setTimeout(function () {
      if (!state.connected) {
        $('runStatus').textContent = 'Could not connect to WellSky. Close this window and click the PayPrep bookmark again from a WellSky page.';
      }
    }, 6000);
  }
  wireCommon();
  if (EMBEDDED) { wireEmbedded(); } else { wireStandalone(); }
})();
