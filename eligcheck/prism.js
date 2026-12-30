/* eligCheck - PRISM (prism.health.utah.gov) Member Eligibility Inquiry.
   Looks up a list of Medicaid IDs, works out whether each client is eligible and who the payer is, compares that with the
   payer on file, and makes (1) an XLSX in the tracking sheet's own layout, (2) a zip with each eligible client's printout,
   and (3) an email to the scheduling team listing the clients who are not eligible. */
(function () {
  'use strict';
  var EC = window.EligCheck, F = EC.files;
  var $ = EC.$, clean = EC.clean, uniq = EC.uniq, cut = EC.cut, pl = EC.pl, pad2 = EC.pad2, MONTHS = EC.MONTHS;
  var padId = EC.padId, stripSD = EC.stripSD, HAS_SD = EC.HAS_SD, maskId = EC.maskId, shapeOf = EC.shapeOf, sleep = EC.sleep;
  var VERSION = 'v5';

  /* ===================================================================== settings you may want to change */
  var PROVIDER_ID = '1417341777';            /* Servicing Provider NPI / Provider ID */
  var FILTER_BY_TEXT = 'Member ID';          /* the "Filter By" dropdown choice */
  var FILTER_BY_VALUE = '20';                /* its value in PRISM (used if the page's own dropdown can't be read) */
  var LOOKUP_PATH = '/evoBrix/CNSIControlServlet';
  var GRID_IDS = ['pgProvMedicaid_Grid1_tbrow', 'pgProvMedicaid_Grid2_tbrow'];
  /* A client is ELIGIBLE when the Benefit Plans grid has a Traditional row; the payer is that row's Provider/Plan Name. */
  function isTraditional(r) { return /^traditional\b/i.test(r.plan) || /^traditional$/i.test(r.type); }
  /* Column positions in the authorization specialist's tracking sheet (a 10th column is just carried along). */
  var COL = { last: 0, first: 1, loc: 2, id: 3, dob: 4, cur: 5, ep: 6, ok: 7, date: 8 };
  var LAYOUT_NAMES = 'Last Name, First Name, Location, Medicaid ID, DOB, Current Payer, Eligibility Payer, Eligible, Date Eligibility Checked';
  /* PRISM payer names that need translating. match: how PRISM spells it (any capitalization).
     show: what the results table displays. sheet: what goes in the spreadsheet (and is also compared with the payer on file). */
  var PAYER_MAP = [
    { match: /^fee[\s-]*for[\s-]*service\b/i, show: 'Utah Medicaid', sheet: 'Utah Medicaid' },
    { match: /^uni\s+home\s+proj/i, show: 'UNI Home Program', sheet: 'Healthy U' }
  ];
  function mapPayer(raw) {
    var t = clean(raw), m = PAYER_MAP.filter(function (x) { return x.match.test(t); })[0];
    return { raw: t, show: m ? m.show : t, sheet: m ? m.sheet : t };
  }
  /* The "Send Eligibility Update" email */
  var EMAIL_TO = 'scheduling@stonebridgesouth.com';
  var EMAIL_CC = ['sarah.johnson@forged2gether.com', 'lean.fajardo@forged2gether.com'];
  var EMAIL_SUBJECT = 'Eligibility Update for';   /* the service month is added after this */
  var EMAIL_DWS_LINE = 'Clients will need to call Department of Workforce Services to discuss their eligibility, 801-526-0950.';
  var EMAIL_FIRST_RUN_MAX = 5;     /* up to this many rows already carrying Eligible + Date Checked still counts as the first run of the month */
  var SPEND_RE = /spend\s*-?\s*down/i;
  var NUM_WORDS = ['zero', 'one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine', 'ten', 'eleven', 'twelve', 'thirteen',
    'fourteen', 'fifteen', 'sixteen', 'seventeen', 'eighteen', 'nineteen', 'twenty'];

  /* ===================================================================== state */
  var rows = [], ncol = 9;
  var running = false, stopFlag = false, runInfo = null, ctxFailed = false, ctxDiag = null;
  var filters = { inelig: false, newp: false };
  var onlyInelig = false;          /* the "Only check ineligible clients" box */
  var started = false;
  function isCheck(r) { return !!(r.res && r.res.eligible === 'Check'); }
  /* with "Only check ineligible clients" on, rows already marked Yes (with a date) are left alone and not looked up */
  function skipped(r) { return onlyInelig && !r.res && r.pre.elig === 'Yes' && r.pre.hasDate; }
  function inQueue(r) { return (!r.res && !skipped(r)) || isCheck(r); }
  function hasPdf(r) { return !!(r.res && r.res.eligible === 'Yes' && r.cap); }

  /* ===================================================================== payer comparison */
  var PSTOP = ['of', 'the', 'inc', 'llc', 'co', 'corp', 'and', 'utah', 'ut'];
  function ptoks(s) {
    return clean(s).normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^a-z0-9 ]+/g, ' ').split(' ')
      .filter(function (t) { return t && PSTOP.indexOf(t) === -1; });
  }
  function tokMatch(a, b) { return a === b || (Math.min(a.length, b.length) >= 4 && (a.indexOf(b) === 0 || b.indexOf(a) === 0)); }
  function samePayer(onFile, prism) {
    var A = ptoks(onFile), B = ptoks(prism);
    if (!A.length || !B.length) { return false; }
    var sa = A.join(''), sb = B.join('');
    if (sa === sb) { return true; }
    var sh = sa.length <= sb.length ? sa : sb, lo = sa.length <= sb.length ? sb : sa;
    if (sh.length >= 5 && lo.indexOf(sh) !== -1) { return true; }
    var short = A.length <= B.length ? A : B, long = A.length <= B.length ? B : A;
    return short.every(function (t) { return long.some(function (u) { return tokMatch(t, u); }); });
  }

  /* ===================================================================== input: the tracking sheet's rows */
  /* The sheet has 9 columns (sometimes a 10th with an occasional entry), always in the same order, and the header row is
     not copied with the data. Inputs are taken from those positions; every column is carried through to the output.
     "pre" remembers what the pasted row already said about eligibility, so it can be skipped or compared later. */
  function buildRows(grid) {
    if (!grid.length) { throw new Error('No rows found. Paste the rows from your tracking sheet.'); }
    var h0 = grid[0].map(function (c) { return clean(c).toLowerCase(); });
    var hasHeader = /last/.test(h0[0] || '') && /first/.test(h0[1] || '');
    var data = hasHeader ? grid.slice(1) : grid;
    if (!data.length) { throw new Error('Only a header row was found. Paste the data rows from your tracking sheet.'); }
    var width = Math.max.apply(null, data.map(function (r) { return r.length; }));
    if (width < 6) { throw new Error('I found ' + width + ' columns. Paste the rows with the columns in this order: ' + LAYOUT_NAMES + ' (9 columns, or 10 with the extra column).'); }
    var idLooks = data.filter(function (r) { return /\d{4,}/.test(r[COL.id] || ''); }).length;
    if (idLooks < Math.ceil(data.length / 2)) { throw new Error('Column 4 does not look like Medicaid IDs. Expected columns: ' + LAYOUT_NAMES + ' (9 columns, or 10 with the extra column).'); }
    var n = Math.max(width, 9);
    var out = data.map(function (cells, k) {
      var c = cells.slice(0, n);
      while (c.length < n) { c.push(''); }
      var raw = clean(c[COL.id]).replace(/\s+/g, '');
      var id = padId(raw);
      c[COL.id] = id;
      var first = stripSD(c[COL.first]), last = stripSD(c[COL.last]);
      var pe = clean(c[COL.ok]), pd = clean(c[COL.date]);
      return {
        n: k + 1, cells: c, first: first, last: last, id: id, padded: id !== raw,
        sd: first !== clean(c[COL.first]) || last !== clean(c[COL.last]),
        onFile: clean(c[COL.cur]) || clean(c[COL.ep]), res: null, cap: null, tr: null, qtr: null,
        pre: { elig: /^y/i.test(pe) ? 'Yes' : (/^n/i.test(pe) ? 'No' : ''), hasDate: !!pd, filled: !!pe && !!pd }
      };
    });
    return { rows: out, hasHeader: hasHeader, ncol: n };
  }

  /* ===================================================================== reading PRISM pages */
  function parseHtml(text) { return new DOMParser().parseFromString(text, 'text/html'); }

  function readGrid(d, id, titleRe) {
    var t = d.getElementById(id);
    if (!t) { t = [].slice.call(d.querySelectorAll('table')).filter(function (x) { return !x.querySelector('table') && titleRe.test(clean(x.textContent).slice(0, 300)); })[0]; }
    if (!t) { return null; }
    var trs = [].slice.call(t.rows);
    var hr = trs.filter(function (r) { return [].slice.call(r.cells).filter(function (c) { return c.tagName === 'TH'; }).length >= 3; })[0];
    var heads = hr ? [].slice.call(hr.cells).map(function (c) { return clean(c.textContent).replace(/activate to sort.*$/i, '').replace(/[\u25B2\u25BC]/g, '').trim(); }) : [];
    var data = trs.filter(function (r) { return r !== hr && [].slice.call(r.cells).filter(function (c) { return c.tagName === 'TD'; }).length >= 3; })
      .map(function (r) { return [].slice.call(r.cells).map(function (c) { return clean(c.textContent); }); });
    return { heads: heads, data: data, noRec: /no records found/i.test(t.textContent), el: t };
  }
  function hasNextPage(d, g) {
    var box = d.getElementById('pgProvMedicaid_Grid1_widjetbox') || (g && g.el && g.el.closest('.widget-box'));
    if (!box) { return false; }
    return [].slice.call(box.querySelectorAll('button,a,input')).some(function (e) {
      return /^\s*next\s*$/i.test(e.value || e.textContent || '') && !e.disabled && !/disabled/i.test(e.className || '') && e.getAttribute('aria-disabled') !== 'true';
    });
  }
  function readHeader(d) {
    var pairs = [], seen = {};
    function add(l, v) {
      l = clean(l); v = clean(v);
      var k = l.toLowerCase() + '|' + v;
      if (!l || seen[k]) { return; }
      seen[k] = 1; pairs.push([l, v]);
    }
    [].slice.call(d.querySelectorAll('td[id]')).forEach(function (td) {
      if (!/^C\d+$/.test(td.id)) { return; }
      var m = /^([^:]{1,40}):\s*(.*)$/.exec(clean(td.textContent));
      if (m) { add(m[1], m[2]); }
    });
    [].slice.call(d.querySelectorAll('label[id^="lbl_"]')).forEach(function (l) {
      var v = d.getElementById(l.id.slice(4));
      if (v && v !== l) { add(l.textContent, v.textContent); }
    });
    return pairs;
  }
  function benefitRows(g) {
    function ix(re) { return g.heads.findIndex(function (h) { return re.test(h); }); }
    var ip = ix(/benefit plan name/i), it = ix(/benefit type/i), iv = ix(/provider\/plan|provider/i);
    return g.data.map(function (r) { return { plan: ip >= 0 ? r[ip] || '' : '', type: it >= 0 ? r[it] || '' : '', provider: iv >= 0 ? r[iv] || '' : '' }; });
  }
  var MSG_SEL = '.MessageError,.MessageWarning,.MessageInfo,.MessageSuccess,[class*="Message"],[class*="message"],.alert,[role=alert],[class*="error-msg"]';
  function readMessages(doc) {
    var out = [];
    try {
      [].slice.call(doc.querySelectorAll(MSG_SEL)).forEach(function (e) {
        if (e.querySelector(MSG_SEL)) { return; }
        var t = clean(e.textContent);
        if (t.length >= 3 && t.length <= 300 && out.indexOf(t) === -1) { out.push(t); }
      });
    } catch (e) { /* ignore */ }
    return out;
  }
  function visibleText(doc) {
    try {
      var b = doc.body.cloneNode(true);
      [].slice.call(b.querySelectorAll('script,style,noscript')).forEach(function (n) { n.remove(); });
      return clean(b.textContent);
    } catch (e) { return ''; }
  }

  /* what the bookmark reads from a rendered result page */
  function readCapture(html) {
    var d = parseHtml(html);
    var g1 = readGrid(d, GRID_IDS[0], /Benefit Plan Name/i), g2 = readGrid(d, GRID_IDS[1], /Services Applicable|Patient Pay/i);
    return { d: d, g1: g1, g2: g2 };
  }

  function classify(row, cap) {
    var list = benefitRows(cap.g1), trad = list.filter(isTraditional);
    var r = { eligible: '', payer: '', payerSheet: '', same: '', note: '', sys: false };
    if (trad.length) {
      /* payer = the Traditional row's Provider/Plan Name, translated through PAYER_MAP */
      var mapped = uniq(trad.map(function (x) { return clean(x.provider); })).map(mapPayer);
      var showNames = uniq(mapped.map(function (m) { return m.show; })), sheetNames = uniq(mapped.map(function (m) { return m.sheet; }));
      r.eligible = 'Yes'; r.payer = showNames.join(' ; '); r.payerSheet = sheetNames.join(' ; ');
      var notes = [];
      if (!showNames.length) { notes.push('Traditional row has no Provider/Plan Name'); }
      if (showNames.length > 1) { notes.push('Several Traditional rows with different plans - review'); }
      var ok = !!row.onFile && mapped.some(function (m) { return [m.sheet, m.show, m.raw].some(function (v) { return samePayer(row.onFile, v); }); });
      r.same = ok ? 'Yes' : 'No';
      if (!ok) { notes.push(row.onFile ? 'New payer (on file: ' + row.onFile + ')' : 'No payer on file'); }
      r.note = notes.join('; ');
    } else if (cap.g1.hasNext) {
      r.eligible = 'Check'; r.note = 'Benefit plans continue on another page - check in PRISM';
    } else {
      var names = uniq(list.map(function (x) { return clean(x.plan); }));
      r.eligible = 'No';
      r.note = names.length ? 'No Traditional benefit plan (' + cut(names.join(', '), 120) + ')' : 'No benefit plans found';
    }
    return r;
  }

  /* ===================================================================== the lookup request */
  /* The same fields a click on Submit sends. Provider ID and Filter By are built in, so the form's own state does not
     matter, and when the page underneath is not the inquiry page, that page is fetched in the background through PRISM's
     own menu link. All requests go through the bookmark, which uses your own PRISM session. */
  function formFrom(html) { return parseHtml('<!doctype html><body>' + html).querySelector('form'); }

  function collect(form, submitter, submitValue) {
    var out = [];
    [].slice.call(form.elements).forEach(function (el) {
      var tag = el.tagName, type = (el.type || '').toLowerCase();
      if (tag === 'FIELDSET' || tag === 'OBJECT' || tag === 'OUTPUT') { return; }
      if (el === submitter) { out.push([el.name || el.id, submitValue != null ? submitValue : el.value]); return; }
      var name = el.name;
      if (!name || el.disabled) { return; }
      if (/^(submit|button|image|reset|file)$/.test(type) || tag === 'BUTTON') { return; }
      if (type === 'checkbox' || type === 'radio') { if (el.checked) { out.push([name, el.value === '' ? 'on' : el.value]); } return; }
      if (tag === 'SELECT') { [].slice.call(el.options).forEach(function (o) { if (o.selected && !o.disabled) { out.push([name, o.value]); } }); return; }
      out.push([name, el.value == null ? '' : el.value]);
    });
    return out;
  }
  function ctxFromForm(form, source) {
    var sub = form.querySelector('#Submit') || form.querySelector('[name="Submit_ACTBUT"]');
    if (!sub) { return null; }
    var entries = collect(form, sub), nm = sub.name || sub.id;
    if (!entries.some(function (e) { return e[0] === nm; })) { entries.push([nm, sub.value]); }
    var fv = FILTER_BY_VALUE, sel = form.elements.identifierTypeCid;
    if (sel && sel.options) {
      var o = [].slice.call(sel.options).filter(function (x) { return clean(x.textContent).toLowerCase() === FILTER_BY_TEXT.toLowerCase(); })[0];
      if (o && o.value) { fv = o.value; }
    }
    return { action: form.getAttribute('action') || LOOKUP_PATH, entries: entries, filterVal: fv, source: source };
  }
  async function post(path, entries) {
    return EC.request('fetch', { path: path, method: 'POST', body: new URLSearchParams(entries).toString() }, 60000);
  }

  async function getContext() {
    var diag = { source: '', links: 0, cands: 0, tried: [] };
    ctxDiag = diag;
    var snap;
    try { snap = await EC.request('forms', {}, 20000); } catch (e) { return { ok: false, msg: 'Could not read the PRISM page underneath (' + (e && e.message ? e.message : e) + '). Close eligCheck and click the bookmark again.' }; }
    var forms = (snap.forms || []).map(formFrom).filter(Boolean);
    var live = forms.filter(function (f) { return f.querySelector('[name="identifier"]'); })[0];
    if (live) {
      var c = ctxFromForm(live, 'this page');
      if (c) { diag.source = 'this page'; return { ok: true, ctx: c }; }
      diag.liveFormProblem = 'inquiry form found but no Submit button';
    }
    diag.source = 'menu';
    function tokenOf(o) { var m = /menuAction\(\s*(['"])(.*?)\1/.exec(o || ''); return m ? m[2] : ''; }
    var cands = (snap.links || []).map(function (a) { return { t: clean(a.t), tok: tokenOf(a.o) }; }).filter(function (x) { return x.tok && /eligibility inquiry/i.test(x.t); });
    cands.sort(function (x, y) { return (/^eligibility inquiry$/i.test(y.t) ? 1 : 0) - (/^eligibility inquiry$/i.test(x.t) ? 1 : 0); });
    diag.links = (snap.links || []).length; diag.cands = cands.length;
    var mform = forms.filter(function (f) { return f.querySelector('[name="PGMENUFRM_ACTBUT"]'); })[0] || forms.filter(function (f) { return f.id === 'PG_FRM_TEMP'; })[0];
    var btn = mform && (mform.querySelector('#PGMENUFRM_ACTBUT') || mform.querySelector('[name="PGMENUFRM_ACTBUT"]'));
    diag.menuForm = !!mform; diag.menuButton = !!btn;
    var hint = ' Open Member \u203A Eligibility Inquiry in PRISM once, then click Run lookups again.';
    if (!cands.length || !mform || !btn) {
      return { ok: false, msg: 'Could not open the Eligibility Inquiry page in the background from this page (' + (!cands.length ? 'no Eligibility Inquiry menu link found' : 'the menu form was not found') + ').' + hint };
    }
    for (var i = 0; i < Math.min(2, cands.length); i++) {
      var t = { text: cut(cands[i].t, 40) };
      diag.tried.push(t);
      try {
        var res = await post(mform.getAttribute('action') || LOOKUP_PATH, collect(mform, btn, cands[i].tok));
        t.http = res.status; t.redirected = res.redirected;
        if (!res.ok) { continue; }
        var doc = parseHtml(res.text);
        t.title = clean(doc.title || ''); t.msgs = readMessages(doc).slice(0, 3);
        var f = [].slice.call(doc.querySelectorAll('[name="identifier"]')).map(function (e) { return e.form; }).filter(Boolean)[0];
        t.hasForm = !!f;
        if (f) { var c2 = ctxFromForm(f, 'menu'); if (c2) { return { ok: true, ctx: c2 }; } t.noSubmit = true; }
      } catch (e) { t.err = String((e && e.message) || e).slice(0, 100); }
    }
    return { ok: false, msg: 'PRISM did not open the Eligibility Inquiry page when asked in the background.' + hint };
  }

  function buildBody(ctx, id, date) {
    var force = [['identifierTypeCid', ctx.filterVal], ['prvdrNpi', PROVIDER_ID], ['identifier', id]];
    var forced = {}; force.forEach(function (p) { forced[p[0]] = p[1]; });
    var blank = ['ssn', 'lastName', 'firstName', 'birthDate', 'zipCode', 'maCaseNumber'], dates = ['fromDate', 'endDate'];
    var drop = ['searchByServiceType', 'srcAssociatedServiceTypes', 'dstAssociatedServiceTypes'];   /* plain Member ID lookups never use the service-type search */
    var out = [], seen = {};
    ctx.entries.forEach(function (e) {
      var k = e[0], v = e[1];
      if (drop.indexOf(k) !== -1) { return; }
      if (forced.hasOwnProperty(k)) { if (!seen[k]) { out.push([k, forced[k]]); seen[k] = 1; } return; }
      if (blank.indexOf(k) !== -1) { out.push([k, '']); return; }
      if (dates.indexOf(k) !== -1) { out.push([k, date]); seen[k] = 1; return; }
      out.push([k, v]);
    });
    force.forEach(function (p) { if (!seen[p[0]]) { out.push([p[0], p[1]]); } });
    dates.forEach(function (k) { if (!seen[k]) { out.push([k, date]); } });
    return { entries: out, names: out.map(function (e) { return e[0]; }) };
  }

  async function lookup(row, p) {
    var dg = { n: row.n, step: 'start', t0: performance.now(), idLen: String(row.id || '').length, idDigits: /^\d+$/.test(row.id || ''), dateShape: shapeOf(p.date), source: p.ctx.source };
    /* sys = true means "this looks like a session / connection problem" (three in a row stops the run) */
    function fail(msg, sys, safe) {
      dg.ms = Math.round(performance.now() - dg.t0); dg.reasonSafe = safe || msg;
      return { eligible: 'Check', payer: '', same: '', note: msg, sys: !!sys, diag: dg };
    }
    if (!row.id) { return { eligible: 'Check', payer: '', same: '', note: 'Missing Medicaid ID', sys: false }; }
    dg.step = 'build the request';
    var body = buildBody(p.ctx, row.id, p.date); dg.fields = body.names.join(',');
    var res;
    dg.step = 'send the request';
    try {
      res = await post(p.ctx.action, body.entries);
      dg.http = res.status; dg.ctype = res.ctype || ''; dg.redirected = res.redirected; dg.finalPath = res.path || ''; dg.bytes = res.bytes;
      if (!res.ok) { return fail('HTTP ' + res.status, true); }
    } catch (e) { return fail('Request failed: ' + (e && e.message ? e.message : e), true); }
    if (res.redirected && !/CNSIControlServlet/i.test(res.path)) { return fail('Redirected away from the lookup (' + cut(dg.finalPath, 50) + ') - session may have expired', true); }
    dg.step = 'parse the response';
    var raw = res.text, doc;
    try { doc = parseHtml(raw); } catch (e) { return fail('Could not read response', true); }
    dg.title = clean(doc.title || '');
    var msgs = readMessages(doc); dg.msgs = msgs.slice(0, 4);
    dg.hasInquiryForm = !!doc.querySelector('[name="identifier"]');
    dg.hasGridMarkup = !!doc.getElementById(GRID_IDS[0]);
    if (!/eligibility summary/i.test(dg.title)) {
      dg.step = 'check the page type';
      var m0 = msgs[0];
      if (m0 && !/session|time.?out|timed out|log ?in|logged|expired|sign in/i.test(m0)) { return fail('PRISM said: ' + cut(m0, 160), false, 'PRISM said: (see messages below)'); }
      return fail('Unrecognized page' + (dg.title ? ' ("' + cut(dg.title, 40) + '")' : '') + (m0 ? ' - PRISM said: ' + cut(m0, 120) : '') + ' - session may have expired', true,
        'Unrecognized page (see title and messages below) - session may have expired');
    }
    if (msgs.some(function (m) { return /not matched to member/i.test(m); }) || /NOT MATCHED TO MEMBER/i.test(visibleText(doc))) {
      return { eligible: 'Check', payer: '', same: '', note: 'Member ID not matched to a member on file', sys: false };
    }
    dg.step = 'load the benefit grid';
    var rr;
    try { rr = await EC.request('render', { html: raw, ids: GRID_IDS, wait: 25000 }, 70000); }
    catch (e) { dg.err = String((e && e.message) || e).slice(0, 120); return fail('Could not read the benefit grid: ' + dg.err, true); }
    var cap = rr.html ? readCapture(rr.html) : null;
    var ready = !!(rr.ok && cap && cap.g1 && cap.g1.heads.length >= 3 && (cap.g1.data.length || cap.g1.noRec));
    if (!ready) {
      var info = rr.info || {};
      var summ = function (g) { return g ? { heads: g.heads.length, rows: g.data.length, noRec: !!g.noRec } : null; };
      info.g1 = cap ? summ(cap.g1) : null; info.g2 = cap ? summ(cap.g2) : null;
      dg.grid = info;
      return fail('Benefit grid did not load in time (waited ' + Math.round((info.waitedMs || 0) / 1000) + 's)', true);
    }
    var data = {
      header: readHeader(cap.d),
      g1: { heads: cap.g1.heads, data: cap.g1.data, noRec: cap.g1.noRec, hasNext: hasNextPage(cap.d, cap.g1) },
      g2: cap.g2 ? { heads: cap.g2.heads, data: cap.g2.data, noRec: cap.g2.noRec } : { heads: [], data: [], noRec: true }
    };
    dg.step = 'check the member';
    var hid = (data.header.filter(function (x) { return /^member id$/i.test(x[0]); })[0] || [])[1];
    function strip(s) { return String(s || '').replace(/\D/g, '').replace(/^0+/, ''); }
    if (hid && strip(hid) && strip(hid) !== strip(row.id)) { return fail('PRISM showed a different Member ID than the one requested', false); }
    dg.step = 'classify';
    var out;
    try { out = classify(row, data); } catch (e) { dg.err = String((e && e.message) || e).slice(0, 120); return fail('Parse error: ' + dg.err, true); }
    if (out.eligible === 'Yes') { out.cap = data; }
    /* does PRISM itself mention a spenddown for this client? (the benefit plan rows or a message on the page) */
    if (out.eligible === 'No') { out.spend = SPEND_RE.test(data.g1.data.map(function (r) { return r.join(' '); }).join(' ') + ' ' + msgs.join(' ')); }
    return out;
  }

  /* ===================================================================== the printout PDF */
  /* Times-style letter page laid out like PRISM's own printout (built from the data, so it is close but not identical) */
  function makePdf(row, cap, ctx) {
    var d = F.Pdf(), T = 'T', B = 'TB', tw = F.tw, wrap = F.wrap;
    function normL(s) { return clean(s).toLowerCase().replace(/:\s*$/, ''); }
    function val(k) { var p = cap.header.filter(function (x) { return normL(x[0]) === k.toLowerCase(); })[0]; return p ? p[1] : ''; }
    function fitSize(s, f, size, maxW) { var z = size; while (z > 6.5 && tw(s, z, f) > maxW) { z -= 0.25; } return z; }
    d.page();

    /* member line */
    var S1 = 10.7, b1 = 45.2, first = val('first'), mid = val('middle'), last = val('last');
    d.text(45.6, b1, 'Member ID:', { f: B, size: S1 }); d.text(110.5, b1, val('member id') || row.id, { f: T, size: S1 });
    d.text(210.2, b1, 'First:', { f: B, size: S1 }); d.text(238.8, b1, first, { f: T, size: fitSize(first, T, S1, 108) });
    d.text(353.9, b1, 'Middle:', { f: B, size: S1 });
    if (mid) { d.text(353.9 + tw('Middle:', S1, B) + 6, b1, mid, { f: T, size: fitSize(mid, T, S1, 48) }); }
    d.text(450.5, b1, 'Last:', { f: B, size: S1 }); d.text(479.9, b1, last, { f: T, size: fitSize(last, T, S1, 566 - 479.9) });

    /* notice */
    ['Information contained in this response is for eligibility verification only and does not guarantee benefit coverage. See provider manuals and administrative rules',
      'available through www.medicaid.utah.gov/ For code specific requirements refer to the Coverage and Reimbursement Lookup Tool at',
      'https://health.utah.gov/stplan/lookup/CoverageLookup.php'].forEach(function (t, i) { d.text(306, 84.4 + i * 16.25, t, { f: T, size: 7.5, align: 'center' }); });

    /* field rows */
    var FS = 10.5, G = 9.5, GAP = 58;
    function pairRow(top, items) {
      var x = 45.6;
      items.forEach(function (it) {
        var lsz = it.small ? 7.8 : FS;
        d.text(x, top, it.label, { f: B, size: lsz });
        var vx = x + tw(it.label, lsz, B) + G, v = it.value || '';
        d.text(vx, top, v, { f: T, size: FS });
        x = vx + tw(v, FS, T) + GAP;
      });
    }
    pairRow(169.5, [{ label: 'INQUIRY DATE RANGE:', value: val('inquiry date range') || ctx.range }, { label: 'COMMERCIAL / OTHER:', value: val('commercial / other'), small: true }]);
    pairRow(193.6, [{ label: 'GENDER:', value: val('gender') }, { label: 'PROVIDER RESTRICTION:', value: val('provider restriction') }]);
    pairRow(217.5, [{ label: 'DATE OF BIRTH:', value: val('date of birth') }, { label: 'COST SHARE MET:', value: val('cost share met') }]);
    pairRow(241.5, [{ label: 'CASE NUMBER:', value: val('case number') }, { label: 'CAP AMOUNT REMAINING($):', value: val('cap amount remaining($)') }]);
    pairRow(265.5, [{ label: 'COUNTY OF RESIDENCE:', value: val('county of residence') }, { label: 'Copay Exemption Indicator:', value: val('copay exemption indicator') }]);
    pairRow(289.4, [{ label: 'CITIZENSHIP:', value: val('citizenship') }, { label: 'PHONE:', value: val('phone') }]);
    var leave = "Leave of Absence Days Used for the Current Calendar Year (as of Today's System Date):";
    d.text(45.6, 317.2, leave, { f: B, size: FS });
    var lv = (cap.header.filter(function (x) { return /leave of absence/i.test(x[0]); })[0] || [])[1];
    if (lv) { d.text(45.6 + tw(leave, FS, B) + 6, 317.2, lv, { f: T, size: FS }); }

    /* tables */
    var X0 = 38.6, TS = 7.3, LH = 11, LIMIT = 752, GREY = [0.8, 0.8, 0.8], RED = [0.8, 0.05, 0.05], y = 0;
    function sum(a) { return a.reduce(function (p, q) { return p + q; }, 0); }
    function heading(text, base) { d.text(37.9, base, text, { f: B, size: 12.2 }); y = base + 13; }
    function newPage() { d.page(); y = 40; }
    function grid(widths, top, bottom) {
      var x = X0;
      widths.forEach(function (w) { d.line(x, top, x, bottom, GREY, 0.5); x += w; });
      d.line(x, top, x, bottom, GREY, 0.5); d.line(X0, bottom, X0 + sum(widths), bottom, GREY, 0.5);
    }
    function headRow(heads, widths) {
      var lines = heads.map(function (h, i) { return wrap(h, widths[i] - 5, TS, B); });
      var n = Math.max.apply(null, lines.map(function (l) { return l.length; })), h = n * LH + 4.2;
      d.line(X0, y, X0 + sum(widths), y, GREY, 0.5);
      var x = X0;
      lines.forEach(function (ls, i) {
        ls.forEach(function (ln, k) { d.text(x + 2.5, y + h - 5.3 - (ls.length - 1 - k) * LH, ln, { f: B, size: TS }); });
        x += widths[i];
      });
      grid(widths, y, y + h); y += h;
    }
    function table(heads, trs, widths, emptyMsg) {
      headRow(heads, widths);
      if (!trs.length) {
        var s = sum(widths);
        d.text(X0 + s / 2, y + 11.5, emptyMsg, { f: B, size: 8, color: RED, align: 'center' });
        d.line(X0, y, X0, y + 17, GREY, 0.5); d.line(X0 + s, y, X0 + s, y + 17, GREY, 0.5); d.line(X0, y + 17, X0 + s, y + 17, GREY, 0.5); y += 17;
        return;
      }
      trs.forEach(function (r) {
        var lines = r.map(function (c, i) { return wrap(c, widths[i] - 5, TS, T); });
        var n = Math.max(1, Math.max.apply(null, lines.map(function (l) { return l.length; }))), h = n * LH + 5.8;
        if (y + h > LIMIT) { newPage(); headRow(heads, widths); }
        var x = X0;
        lines.forEach(function (ls, i) {
          ls.forEach(function (ln, k) { d.text(x + 2.5, y + 10.8 + k * LH, ln, { f: T, size: TS }); });
          x += widths[i];
        });
        grid(widths, y, y + h); y += h;
      });
    }
    var WS = [110.6, 61.1, 96, 65.7, 44, 50.3, 42.5, 43.2], TOTAL = sum(WS);
    heading('BENEFIT PLANS', 356.4);
    var heads1 = cap.g1.heads;
    table(heads1, cap.g1.data, heads1.length === WS.length ? WS : heads1.map(function () { return TOTAL / heads1.length; }), 'No Records Found!');
    y += 16;
    if (y + 60 > LIMIT) { newPage(); }
    heading('PATIENT PAY', y + 10);
    var heads2 = cap.g2.heads.length ? cap.g2.heads : ['Services Applicable', 'Patient Pay Amount', 'PPA Start Date', 'PPA End Date'];
    table(heads2, cap.g2.data, heads2.map(function () { return TOTAL / heads2.length; }), 'No Records Found!');

    var dt = new Date(), hr = dt.getHours(), ap = hr >= 12 ? 'PM' : 'AM';
    hr = hr % 12 || 12;
    return d.build({
      left: 'Eligibility Summary',
      right: (dt.getMonth() + 1) + '/' + dt.getDate() + '/' + String(dt.getFullYear()).slice(-2) + ', ' + hr + ':' + pad2(dt.getMinutes()) + ' ' + ap,
      footLeft: 'https://prism.health.utah.gov' + LOOKUP_PATH
    });
  }

  /* "LEPITAK" -> "Lepitak", "O'NEIL-SMITH" -> "O'Neil-Smith", "MCDONALD" -> "McDonald" */
  function nameCase(s) {
    s = clean(s).toLowerCase();
    s = s.replace(/(^|[\s'\u2019\-.])([a-z\u00e0-\u00ff])/g, function (m, a, b) { return a + b.toUpperCase(); });
    s = s.replace(/\bMc([a-z])/g, function (m, a) { return 'Mc' + a.toUpperCase(); });
    return s.replace(/\b(Ii|Iii|Iv)\b/g, function (m) { return m.toUpperCase(); });
  }
  function fileSafe(s) { return clean(s).replace(/[\\/:*?"<>|\u0000-\u001f]/g, '').replace(/[. ]+$/, ''); }

  /* ===================================================================== the XLSX output row */
  /* Same columns as the pasted row. Only the payer columns (when the payer changed), Eligible and the date checked are
     replaced, and only for clients that now have a Yes or No result (skipped and unresolved rows stay exactly as pasted).
     The payer goes in as the spreadsheet name (PAYER_MAP "sheet"); the date checked is the day the lookup was actually
     run, whatever the service date is. */
  function outputRow(r) {
    var c = r.cells.slice(), x = r.res, done = !!(x && (x.eligible === 'Yes' || x.eligible === 'No')), ser = 0;
    if (done) {
      var pay = x.payerSheet || x.payer;
      if (x.eligible === 'Yes' && x.same === 'No' && pay) { c[COL.cur] = pay; c[COL.ep] = pay; }
      c[COL.ok] = x.eligible;
      var p = EC.parseMDY(x.checked) || EC.parseMDY(EC.todayMDY());
      ser = EC.serial(p.y, p.m, p.d);
    }
    return c.map(function (v, i) {
      if (done && i === COL.date) { return { d: ser }; }
      if ((i === COL.dob || i === COL.date) && v) { var q = EC.parseMDY(v); if (q) { return { d: EC.serial(q.y, q.m, q.d) }; } }
      return v;
    });
  }

  /* ===================================================================== the eligibility update email */
  /* The clients listed are the ones whose Eligible column will say No in the XLSX: the result of this run where there is one,
     otherwise what was pasted. "Reason" comes from PRISM first (a spenddown mentioned there), then from (SD) in the pasted
     name, otherwise "not sure". */
  function finalElig(r) {
    var x = r.res;
    return x && (x.eligible === 'Yes' || x.eligible === 'No') ? x.eligible : r.pre.elig;
  }
  function reasonFor(r) {
    if (r.res && r.res.eligible === 'No' && r.res.spend) { return 'spenddown'; }
    if (HAS_SD.test(r.cells[COL.first]) || HAS_SD.test(r.cells[COL.last])) { return 'PRISM does not say but usually spenddown'; }
    return 'not sure';
  }
  function numWord(n) { var w = n <= 20 ? NUM_WORDS[n] : String(n); return w.charAt(0).toUpperCase() + w.slice(1); }
  function byName(a, b) {
    var o = { sensitivity: 'base' };
    return a.last.localeCompare(b.last, 'en', o) || a.first.localeCompare(b.first, 'en', o) || a.n - b.n;
  }

  function emailModel() {
    var sd = serviceDate(), month = MONTHS[sd.m - 1], asOf = EC.todayMDY().slice(0, 5);
    var list = rows.filter(function (r) { return finalElig(r) === 'No'; }).sort(byName)
      .map(function (r) { return { name: clean(r.first + ' ' + r.last), reason: reasonFor(r) }; });
    var prefilled = rows.filter(function (r) { return r.pre.filled; }).length;
    var firstRun = prefilled <= EMAIL_FIRST_RUN_MAX;
    var became = rows.filter(function (r) { return r.pre.elig === 'No' && r.res && r.res.eligible === 'Yes'; }).length;
    var newlyNo = rows.filter(function (r) { return r.pre.elig === 'Yes' && r.res && r.res.eligible === 'No'; }).length;

    var tail = list.length ? 'Clients not eligible for ' + month + ' as of ' + asOf + ':' : 'All clients are eligible for ' + month + ' as of ' + asOf + '.';
    var header = tail;
    if (!firstRun) {
      var lead = [];
      if (became) { lead.push(numWord(became) + (became === 1 ? ' person became eligible!' : ' people became eligible!')); }
      if (newlyNo) { lead.push(numWord(newlyNo) + (newlyNo === 1 ? ' person is newly not eligible.' : ' people are newly not eligible.')); }
      header = (lead.length ? lead.join(' ') : 'No changes.') + ' ' + tail;
    }
    var lines = ['Hello!', '', header];
    if (list.length) {
      lines.push('');
      list.forEach(function (it, i) { lines.push((i + 1) + '. ' + it.name + ' \u2013 ' + it.reason); });
      lines.push('', EMAIL_DWS_LINE);
    }
    return { month: month, asOf: asOf, items: list, firstRun: firstRun, became: became, newlyNo: newlyNo, prefilled: prefilled,
      subject: EMAIL_SUBJECT + ' ' + month, body: lines.join('\n') };
  }
  function mailtoHref(m) {
    function enc(s) { return encodeURIComponent(s); }
    return 'mailto:' + EMAIL_TO + '?cc=' + EMAIL_CC.join(',') + '&subject=' + enc(m.subject) + '&body=' + enc(m.body.replace(/\n/g, '\r\n'));
  }
  function updateEmail() {
    var a = $('p-email'), note = $('p-emailnote');
    var any = rows.some(function (r) { return r.res && (r.res.eligible === 'Yes' || r.res.eligible === 'No'); });
    if (!any) {
      a.removeAttribute('href'); a.setAttribute('aria-disabled', 'true'); a.tabIndex = -1;
      a.title = 'Run the lookups first';
      note.textContent = '';
      return;
    }
    var m = emailModel();
    a.href = mailtoHref(m); a.removeAttribute('aria-disabled'); a.removeAttribute('tabindex');
    a.title = 'Opens a new email to ' + EMAIL_TO;
    var parts = [m.firstRun ? 'first run of the month' : 'update'];
    if (!m.firstRun) { parts.push(m.became + ' became eligible'); if (m.newlyNo) { parts.push(m.newlyNo + ' newly not eligible'); } }
    parts.push(m.items.length + ' not eligible');
    var open = rows.filter(inQueue).length;
    if (open) { parts.push(pl(open, 'row') + ' without a result ' + (open === 1 ? 'is' : 'are') + ' counted as pasted'); }
    note.textContent = 'Email: ' + parts.join(' \u00B7 ');
  }

  /* ===================================================================== screen */
  function serviceDate() { return EC.parseMDY(EC.isoToMDY($('p-date').value)) || EC.parseMDY(EC.todayMDY()); }
  function shows(r) {
    if (!filters.inelig && !filters.newp) { return true; }
    var x = r.res || {};
    return (filters.inelig && x.eligible === 'No') || (filters.newp && x.same === 'No');
  }
  function say(t, err) { EC.say($('p-msg'), t, err); }

  function renderRow(r) {
    if (!r.tr) {
      r.tr = document.createElement('tr');
      for (var k = 0; k < 7; k++) { r.tr.appendChild(document.createElement('td')); }
      r.tr.children[0].className = 'num';
      $('p-body').appendChild(r.tr);
    }
    var x = r.res || {}, c = r.tr.children;
    c[0].textContent = r.n;
    c[1].textContent = (r.first + ' ' + r.last).trim();
    c[2].textContent = maskId(r.id);
    c[4].className = ''; c[6].className = '';
    if (skipped(r)) {
      /* already marked Yes on the sheet: not looked up, and left exactly as pasted */
      c[3].textContent = 'Yes'; c[3].className = 'res-skip';
      c[3].title = 'Skipped: already marked Yes' + (clean(r.cells[COL.date]) ? ' on ' + clean(r.cells[COL.date]) : '') + '. Left as pasted.';
      c[4].textContent = 'Skipped'; c[4].className = 'res-skip';
      c[5].textContent = ''; c[6].textContent = '';
    } else {
      c[3].textContent = x.eligible || ''; c[3].className = x.eligible ? 'res-' + x.eligible : ''; c[3].title = x.note || '';
      c[4].textContent = x.eligible === 'Yes' ? x.payer || '' : '';
      c[5].textContent = x.eligible === 'Yes' ? r.onFile : '';
      c[6].textContent = x.same || ''; c[6].className = x.same ? 'res-' + x.same : '';
    }
    r.tr.hidden = !shows(r);
  }
  function keepVisible(tr) {
    var w = $('p-body').closest('.table-wrap');
    if (!tr || !w || tr.hidden) { return; }
    var b = tr.offsetTop + tr.offsetHeight + 4;
    if (b > w.scrollTop + w.clientHeight) { w.scrollTop = b - w.clientHeight; }
  }

  function setQNote(r) { if (r.qtr) { r.qtr.lastChild.textContent = r.res ? r.res.note || '' : ''; } }
  function editField(r, k, inp) {
    if (running) { inp.value = r[k]; return; }
    if (k === 'id') { r.id = padId(clean(inp.value).replace(/\s+/g, '')); r.cells[COL.id] = r.id; inp.value = r.id; }
    else {
      var idx = k === 'first' ? COL.first : COL.last, had = HAS_SD.test(r.cells[idx]);
      r[k] = stripSD(inp.value); r.cells[idx] = had ? clean(r[k] + ' (SD)') : r[k]; inp.value = r[k];
    }
    renderRow(r);
  }
  function buildQueueRow(r) {
    var tr = document.createElement('tr');
    var num = document.createElement('td'); num.className = 'num'; num.textContent = r.n; tr.appendChild(num);
    [['first', 'First name'], ['last', 'Last name'], ['id', 'Medicaid ID']].forEach(function (p) {
      var td = document.createElement('td'), inp = document.createElement('input');
      inp.type = 'text'; inp.className = 'cell-input'; inp.value = r[p[0]]; inp.autocomplete = 'off'; inp.spellcheck = false;
      inp.setAttribute('aria-label', p[1] + ', row ' + r.n);
      inp.addEventListener('change', function () { editField(r, p[0], inp); });
      td.appendChild(inp); tr.appendChild(td);
    });
    var note = document.createElement('td'); note.className = 'qnote'; tr.appendChild(note);
    r.qtr = tr; setQNote(r);
    return tr;
  }
  function syncQueue() {
    var body = $('p-qbody'), frag = document.createDocumentFragment();
    body.textContent = '';
    rows.forEach(function (r) { r.qtr = null; if (inQueue(r)) { frag.appendChild(buildQueueRow(r)); } });
    body.appendChild(frag);
  }

  function refresh() {
    var n = rows.length;
    function cnt(k) { return rows.filter(function (r) { return r.res && r.res.eligible === k; }).length; }
    var yes = cnt('Yes'), no = cnt('No'), chk = cnt('Check'), skip = rows.filter(skipped).length;
    var unrun = rows.filter(function (r) { return !r.res && !skipped(r); }).length, todo = chk + unrun;
    var newp = rows.filter(function (r) { return r.res && r.res.same === 'No'; }).length, pdfs = rows.filter(hasPdf).length;

    var done = runInfo ? runInfo.done : yes + no + skip, total = runInfo ? runInfo.total : n;
    $('p-bar').style.width = total ? Math.round(100 * done / total) + '%' : '0%';
    $('p-progtext').textContent = runInfo ? 'Looked up ' + done + ' of ' + total + '\u2026' : '';

    var counts = $('p-counts');
    counts.textContent = '';
    if (n) {
      var pills = [['Rows', n, 'pill-muted'], ['Eligible', yes, 'pill-ok'], ['Ineligible', no, 'pill-bad'], ['Check', chk, 'pill-warn'], ['Not run', unrun, 'pill-muted']];
      if (skip) { pills.push(['Skipped', skip, 'pill-muted']); }
      pills.forEach(function (p) { counts.appendChild(EC.el('span', { class: 'pill ' + p[2], text: p[0] + ': ' + p[1] })); });
    }
    $('p-qtitle').textContent = '3 \u00B7 Rows to run / fix' + (n ? ' (' + todo + ')' : '');
    $('p-qwrap').classList.toggle('hidden', !todo);
    $('p-qwrap').style.opacity = running ? '.55' : '';
    $('p-qwrap').style.pointerEvents = running ? 'none' : '';
    $('p-qempty').classList.toggle('hidden', !!todo);
    $('p-qempty').textContent = n ? 'Every row has a result' + (skip ? ' or was skipped' : '') + '. Download the XLSX or save the PDFs below.' : 'Load your rows above to get started.';
    $('p-run').textContent = 'Run lookups' + (todo ? ' (' + todo + ')' : '');
    $('p-run').disabled = running || !todo;
    $('p-stop').disabled = !running;
    $('p-reset').disabled = running || !(yes + no + chk);
    $('p-xlsx').disabled = !n;
    $('p-load').disabled = running;
    $('p-only-inelig').disabled = running || !n;
    $('p-diag').disabled = !ctxFailed && !rows.some(function (r) { return r.res && r.res.diag; });
    $('p-pdf').disabled = running || !pdfs;
    $('p-pdf').textContent = 'Save PDFs' + (pdfs ? ' (' + pdfs + ')' : '');
    [['inelig', no], ['newp', newp]].forEach(function (p) {
      var b = $('p-f-' + p[0]);
      b.querySelector('.n').textContent = p[1];
      b.classList.toggle('active', filters[p[0]]);
      b.setAttribute('aria-pressed', String(filters[p[0]]));
    });
    var vis = rows.filter(function (r) { return r.res && shows(r); }).length;
    $('p-showing').textContent = filters.inelig || filters.newp ? 'Showing ' + vis + ' of ' + rows.filter(function (r) { return r.res; }).length + ' results' : '';
    updateEmail();
  }

  async function loadFrom(text) {
    if (rows.some(function (r) { return r.res; }) && !(await EC.confirm($('p-load').parentNode, 'Loading new rows replaces the current results. Continue?', 'Replace results'))) { return; }
    try {
      var out = buildRows(EC.parseDelimited(text));
      rows = out.rows; ncol = out.ncol;
      /* any row already carrying Eligible + Date Eligibility Checked means this is not the first run of the month */
      var checked = rows.filter(function (r) { return r.pre.filled; }).length;
      onlyInelig = checked > 0;
      $('p-only-inelig').checked = onlyInelig;
      $('p-body').textContent = '';
      rows.forEach(renderRow); syncQueue();
      var miss = rows.filter(function (r) { return !r.id; }).length, pad = rows.filter(function (r) { return r.padded; }).length, sd = rows.filter(function (r) { return r.sd; }).length;
      var odd = rows.filter(function (r) { return r.id && !/^\d{10}$/.test(r.id); }).length, skip = rows.filter(skipped).length;
      $('p-loadmsg').textContent = rows.length + ' rows loaded (' + ncol + ' columns' + (out.hasHeader ? ', header row skipped' : '') + ')'
        + (checked ? ' \u00B7 ' + checked + ' already checked this month' + (skip ? ', ' + skip + ' already eligible will be skipped' : '') : '')
        + (sd ? ' \u00B7 "(SD)" hidden on screen for ' + sd + ' names (the XLSX keeps it)' : '')
        + (pad ? ' \u00B7 ' + pad + ' IDs padded to 10 digits' : '')
        + (odd ? ' \u00B7 ' + odd + ' IDs are not 10 digits (sent as-is)' : '')
        + (miss ? ' \u00B7 ' + miss + ' missing an ID' : '');
      say('');
    } catch (e) { $('p-loadmsg').textContent = ''; say(e.message || String(e), true); }
    refresh();
  }

  async function run() {
    if (running) { return; }
    if (!rows.length) { say('Load your rows first.', true); return; }
    var date = EC.isoToMDY($('p-date').value);
    if (!date) { say('Pick a service date first.', true); return; }
    var delay = Math.max(0.5, parseFloat($('p-delay').value) || 1);
    var todo = rows.filter(inQueue);
    if (!todo.length) { say('Nothing to run. Every row has a result' + (rows.some(skipped) ? ' or was skipped' : '') + '.'); return; }
    running = true; stopFlag = false; runInfo = { done: 0, total: todo.length }; say('Opening the lookup\u2026'); refresh();
    var got = await getContext();
    ctxFailed = !got.ok;
    if (!got.ok) { running = false; runInfo = null; refresh(); say(got.msg + ' Click "Copy diagnostics" if it keeps happening.', true); return; }
    var ctx = got.ctx;
    say('Running\u2026');
    var streak = [], stoppedBy = '', hard = false;
    for (var n = 0; n < todo.length; n++) {
      if (stopFlag) { stoppedBy = 'Stopped.'; break; }
      var r = todo[n];
      var out = await lookup(r, { date: date, ctx: ctx });
      r.cap = out.cap || null; delete out.cap; r.res = out;
      r.res.checked = EC.todayMDY();          /* Date Eligibility Checked = the day this lookup ran, whatever the service date is */
      runInfo.done++;
      renderRow(r); keepVisible(r.tr);
      if (r.res.eligible === 'Check') { setQNote(r); } else if (r.qtr) { r.qtr.remove(); r.qtr = null; }
      refresh();
      if (r.res.sys) { streak.push(r); } else { streak = []; }
      if (streak.length >= 3) {
        var why = uniq(streak.map(function (x) { return x.res.note; }));
        stoppedBy = 'Stopped after 3 unreadable responses in a row. Reason' + (why.length > 1 ? 's' : '') + ': ' + why.map(function (w) { return cut(w, 150); }).join(' | ')
          + '. Those rows are still in the top table with the reason. Click "Copy diagnostics" and paste it to me. To retry: refresh PRISM, log in if needed, and click Run lookups.';
        hard = true; break;
      }
      if (n < todo.length - 1) { await sleep(delay * 1000 + Math.random() * 400); }
    }
    running = false; runInfo = null; refresh();
    var chk = rows.filter(isCheck).length, unrun = rows.filter(function (x) { return !x.res && !skipped(x); }).length, parts = [];
    if (unrun) { parts.push(pl(unrun, 'row') + ' not run yet'); }
    if (chk) { parts.push(pl(chk, 'row') + ' need' + (chk === 1 ? 's' : '') + ' checking'); }
    if (stoppedBy) { say(stoppedBy + (hard || !parts.length ? '' : ' ' + parts.join(', ') + ' - see the top table.'), hard); }
    else if (!parts.length) { say('All rows have results' + (rows.some(skipped) ? ' (already-eligible rows were skipped)' : '') + '. Download the XLSX, save the PDFs, or send the update.'); }
    else { say('Run finished: ' + parts.join(', ') + '. ' + (chk ? 'Fix the highlighted rows in the top table and click Run lookups again.' : '')); }
  }

  /* ===================================================================== downloads */
  function downloadXlsx() {
    var sd = serviceDate(), widths = [16, 14, 13, 13, 11, 30, 30, 9, 15];
    while (widths.length < ncol) { widths.push(14); }
    var name = 'PRISM Eligibility ' + MONTHS[sd.m - 1] + ' ' + sd.y + '.xlsx';
    F.download(F.xlsx(rows.map(outputRow), widths), name);
    var left = rows.filter(inQueue).length;
    $('p-outmsg').textContent = 'Saved ' + name + (left ? ' \u00B7 ' + pl(left, 'row') + ' still without a result (left as pasted)' : '');
  }

  function savePdfs() {
    var list = rows.filter(hasPdf);
    if (!list.length) { $('p-outmsg').textContent = 'No eligible clients with saved results yet.'; return; }
    var sd = serviceDate(), dstr = pad2(sd.m) + '/' + pad2(sd.d) + '/' + sd.y;
    var used = {}, files = [], failed = 0;
    list.forEach(function (r) {
      try {
        var hv = function (k) { return (r.cap.header.filter(function (x) { return x[0].toLowerCase() === k; })[0] || [])[1] || ''; };
        var rg = (r.cap.header.filter(function (x) { return /inquiry date range/i.test(x[0]); })[0] || [])[1];
        var pdf = makePdf(r, r.cap, { range: rg || dstr + ' - ' + dstr });
        var ln = nameCase(hv('last')), fn = nameCase(hv('first'));
        var base = fileSafe(ln && fn ? ln + ', ' + fn : (ln || fn || (r.last + ', ' + r.first))) || 'Client ' + r.n, nm = base, k = 2;
        while (used[nm.toLowerCase()]) { nm = base + ' (' + k++ + ')'; }
        used[nm.toLowerCase()] = 1;
        files.push({ name: nm + '.pdf', data: pdf });
      } catch (e) { failed++; }
    });
    if (!files.length) { $('p-outmsg').textContent = 'Could not build the PDFs.'; return; }
    var zn = MONTHS[sd.m - 1] + ' ' + sd.y + '.zip';
    F.download(F.zip(files), zn);
    $('p-outmsg').textContent = 'Saved ' + zn + ' with ' + pl(files.length, 'PDF') + (failed ? ' (' + failed + ' could not be built)' : '');
  }

  /* ===================================================================== diagnostics (names, IDs, dates and numbers are masked) */
  function makeMasker() {
    var seen = {}, res = [];
    rows.forEach(function (r) {
      [r.first, r.last].forEach(function (v) {
        v = clean(v);
        if (v.length < 2 || seen[v.toLowerCase()]) { return; }
        seen[v.toLowerCase()] = 1; res.push(v);
      });
    });
    res.sort(function (a, b) { return b.length - a.length; });
    var rx = res.slice(0, 800).map(function (v) { return new RegExp('\\b' + v.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/\s+/g, '\\s+') + '\\b', 'gi'); });
    return function (s) {
      s = String(s == null ? '' : s);
      rx.forEach(function (re) { s = s.replace(re, '[[name]]'); });
      return s.replace(/\b\d{1,2}\/\d{1,2}\/\d{2,4}\b/g, '[date]').replace(/[\w.+-]+@[\w-]+\.[\w.-]+/g, '[email]').replace(/\d{5,}/g, function (m) { return '[#' + m.length + ']'; });
    };
  }
  /* PRISM's own messages could contain a person's name, so in diagnostics only common words are kept; everything else becomes x+ */
  var VOCAB = ('a an and any are as at be been being by can cannot could correct criteria date dates day days denied desk do does eligible eligibility end enter entered equal error errors exceeds expired failed field fields file following for found from future greater has have help id ids in inactive information inquiry invalid is it later least less limit log logged login match matched maximum may member members message more must name no not number of on one only or out past permission please process provider range read record records request required response result results same search service session sign start summary system temporarily terminated than that the there this time timed timeout to try unable unavailable valid warning was were will with within you your zip ssn dob birth gender first last case code access authorized authorization contact again check select selected value values missing blank empty filter by').split(' ');
  function safeMsg(s, mk) { return mk(s).replace(/[A-Za-z]+/g, function (w) { return w === 'name' || VOCAB.indexOf(w.toLowerCase()) !== -1 ? w : 'x+'; }); }
  function browserName() {
    var u = navigator.userAgent, m, os = /Mac/i.test(navigator.platform || u) ? 'Mac' : /Win/i.test(navigator.platform || u) ? 'Windows' : /Linux/i.test(navigator.platform || u) ? 'Linux' : '?';
    if ((m = /Edg\/(\d+)/.exec(u))) { return 'Edge ' + m[1] + ' on ' + os; }
    if ((m = /Firefox\/(\d+)/.exec(u))) { return 'Firefox ' + m[1] + ' on ' + os; }
    if ((m = /Chrome\/(\d+)/.exec(u))) { return 'Chrome ' + m[1] + ' on ' + os; }
    if ((m = /Version\/(\d+).*Safari/.exec(u))) { return 'Safari ' + m[1] + ' on ' + os; }
    return 'unknown on ' + os;
  }
  function diagReport() {
    var mk = makeMasker(), L = [];
    function cnt(k) { return rows.filter(function (r) { return r.res && r.res.eligible === k; }).length; }
    L.push('=== ELIGCHECK (PRISM) DIAGNOSTICS ===');
    L.push('tool ' + VERSION + ' | ' + browserName() + ' | page ' + ((EC.host && EC.host.path) || '?'));
    L.push('rows ' + rows.length + ' (' + ncol + ' columns) | Yes ' + cnt('Yes') + ' | No ' + cnt('No') + ' | Check ' + cnt('Check') + ' | skipped ' + rows.filter(skipped).length
      + ' | not run ' + rows.filter(function (r) { return !r.res && !skipped(r); }).length + ' | only check ineligible: ' + (onlyInelig ? 'on' : 'off'));
    var lens = {}, nonDigit = 0;
    rows.forEach(function (r) { if (!r.id) { return; } lens[r.id.length] = (lens[r.id.length] || 0) + 1; if (!/^\d+$/.test(r.id)) { nonDigit++; } });
    L.push('ID lengths loaded: ' + (Object.keys(lens).map(function (k) { return k + ' chars x' + lens[k]; }).join(', ') || 'none') + (nonDigit ? ' | IDs with non-digits: ' + nonDigit : ''));
    L.push('service date: ' + shapeOf($('p-date').value) + ' | delay ' + $('p-delay').value + 's');
    if (ctxDiag) {
      L.push('lookup page source: ' + (ctxDiag.source || '?') + (ctxDiag.liveFormProblem ? ' (' + ctxDiag.liveFormProblem + ')' : ''));
      if (ctxDiag.source === 'menu') {
        L.push('  menu links on page: ' + ctxDiag.links + ' | Eligibility Inquiry links: ' + ctxDiag.cands + ' | menu form: ' + (ctxDiag.menuForm ? 'yes' : 'no') + ' | menu button: ' + (ctxDiag.menuButton ? 'yes' : 'no'));
        (ctxDiag.tried || []).forEach(function (t, i) {
          L.push('  try ' + (i + 1) + ' ("' + t.text + '"): HTTP ' + (t.http != null ? t.http : '?') + ' | redirected ' + (t.redirected ? 'yes' : 'no')
            + ' | title "' + mk(t.title || '') + '" | inquiry form in response: ' + (t.hasForm ? 'yes' : 'no') + (t.noSubmit ? ' (no Submit button)' : '')
            + (t.msgs && t.msgs.length ? ' | messages: ' + t.msgs.map(function (m) { return '"' + safeMsg(cut(m, 160), mk) + '"'; }).join(' ; ') : '') + (t.err ? ' | error ' + mk(t.err) : ''));
        });
      }
    }
    var seen = {}, pick = [];
    rows.forEach(function (r) {
      var d = r.res && r.res.diag;
      if (!d) { return; }
      var k = r.res.note + '|' + d.step;
      if (seen[k] || pick.length >= 4) { return; }
      seen[k] = 1; pick.push(r);
    });
    if (!pick.length) { L.push('(no failed lookups to report)'); }
    pick.forEach(function (r, i) {
      var d = r.res.diag;
      L.push('', '--- failed lookup ' + (i + 1) + ' (row ' + r.n + ') ---');
      L.push('reason: ' + mk(d.reasonSafe || r.res.note));
      L.push('stopped at step: ' + d.step + ' | after ' + d.ms + 'ms | counted as session problem: ' + (r.res.sys ? 'yes' : 'no') + ' | lookup page from: ' + d.source);
      L.push('sent: ID ' + d.idLen + ' chars (digits only: ' + (d.idDigits ? 'yes' : 'no') + ') | date ' + d.dateShape + (d.fields ? ' | field names: ' + d.fields : ''));
      if (d.http != null) { L.push('response: HTTP ' + d.http + ' | ' + (d.ctype || 'no content-type') + (d.bytes != null ? ' | ' + d.bytes + ' bytes' : '') + ' | final path ' + (d.finalPath || '?') + ' | redirected: ' + (d.redirected ? 'yes' : 'no')); }
      if (d.title != null) { L.push('page title: "' + mk(d.title) + '" | lookup form inside response: ' + (d.hasInquiryForm ? 'yes' : 'no') + ' | benefit grid markup inside response: ' + (d.hasGridMarkup ? 'yes' : 'no')); }
      if (d.msgs && d.msgs.length) { L.push('PRISM messages (uncommon words shown as x+): ' + d.msgs.map(function (m) { return '"' + safeMsg(cut(m, 200), mk) + '"'; }).join(' ; ')); }
      if (d.err) { L.push('error text: ' + mk(d.err)); }
      if (d.grid) {
        var g = d.grid;
        var gs = function (x) { return x ? x.heads + ' header cells, ' + x.rows + ' rows, "No Records Found": ' + (x.noRec ? 'yes' : 'no') : 'table not found'; };
        L.push('hidden frame: load event ' + (g.loadFired ? 'fired' : 'did NOT fire') + ' | document ' + g.readyState + ' | jQuery in frame ' + g.jq + ' | scripts ' + g.scripts + ' | tables ' + g.tables + ' | waited ' + Math.round((g.waitedMs || 0) / 1000) + 's' + (g.frameError ? ' | frame error ' + g.frameError : ''));
        L.push('  grid ids in frame: ' + ((g.gridIds || []).join(', ') || 'none'));
        L.push('  benefit grid: ' + gs(g.g1) + ' | patient pay grid: ' + gs(g.g2));
        L.push('  requests the frame made: ' + ((g.xhrs || []).join(' ; ') || 'none'));
      }
    });
    L.push('', '=== END ===');
    return L.join('\n');
  }
  async function copyDiag() {
    var t = diagReport(), box = $('p-diagbox'), ok = await EC.copyText(t);
    if (ok) { box.classList.add('hidden'); say('Diagnostics copied to the clipboard. Names, IDs, dates and numbers are masked, so please skim it, then paste it to me.'); }
    else { box.value = t; box.classList.remove('hidden'); box.select(); say('Could not copy automatically. Select the text in the box below and copy it.'); }
  }

  /* ===================================================================== start */
  function start() {
    if (started) { return; }
    started = true;
    $('p-date').value = EC.mdyToISO(EC.todayMDY());          /* the service date starts as today */

    $('p-load').addEventListener('click', function () { loadFrom($('p-paste').value); });
    $('p-file-btn').addEventListener('click', function () { $('p-file').click(); });
    $('p-file').addEventListener('change', function (e) {
      var f = e.target.files && e.target.files[0];
      if (!f) { return; }
      var fr = new FileReader();
      fr.onload = function () { $('p-paste').value = String(fr.result); loadFrom(String(fr.result)); };
      fr.readAsText(f);
      e.target.value = '';
    });
    $('p-only-inelig').addEventListener('change', function () {
      if (running) { $('p-only-inelig').checked = onlyInelig; return; }
      onlyInelig = $('p-only-inelig').checked;
      rows.forEach(renderRow); syncQueue(); refresh();
    });
    $('p-run').addEventListener('click', run);
    $('p-stop').addEventListener('click', function () { stopFlag = true; say('Stopping after the current lookup\u2026'); });
    $('p-reset').addEventListener('click', async function () {
      if (!(await EC.confirm($('p-reset').parentNode, 'Clear all results and put every row back in the top table?', 'Clear results'))) { return; }
      rows.forEach(function (r) { r.res = null; r.cap = null; renderRow(r); });
      syncQueue(); $('p-diagbox').classList.add('hidden'); say('Results cleared.'); refresh();
    });
    $('p-diag').addEventListener('click', copyDiag);
    $('p-xlsx').addEventListener('click', downloadXlsx);
    $('p-pdf').addEventListener('click', savePdfs);
    ['inelig', 'newp'].forEach(function (k) {
      $('p-f-' + k).addEventListener('click', function () {
        filters[k] = !filters[k];
        rows.forEach(function (r) { if (r.tr) { r.tr.hidden = !shows(r); } });
        refresh();
      });
    });
    $('p-email').addEventListener('click', function (e) { if ($('p-email').getAttribute('aria-disabled') === 'true') { e.preventDefault(); } });
    refresh();
  }

  EC.sites.prism = { start: start };
})();
