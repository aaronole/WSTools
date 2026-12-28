/* arCalc v0.1.0 - Bad Debt Expense Calculator (WSTools)
 * Runs inside a logged-in WellSky tab. Runs a fresh "Receivables (by Due Date)" report,
 * buckets outstanding AR by invoice age, applies accrual %, and adds the QuickBooks entries.
 * Read-only apart from creating one new Recent Report record (same as clicking Run Report).
 * Client names are never stored or displayed.
 */
(function () {
  "use strict";

  var VERSION = "0.1.0";
  var REPORT_PATH = "/reports/receivablesgrouped/";
  var LS_KEY = "arcalc_accrual_v1";
  var DAY = 86400000;
  var POLL_MS = 2000;
  var MAX_WAIT_MS = 180000;

  // Accrual % per bucket (percent, not fraction). Same defaults as the BD Projection sheet.
  var DEFAULT_PCT = [0, 0, 5, 10, 20, 30, 40, 50, 60, 70, 80, 90, 100];
  var LABELS = ["Current", "1-30", "31-60", "61-90", "91-120", "121-150", "151-180",
    "181-210", "211-240", "241-270", "271-300", "301-330", "331+"];
  var AGES = ["0-30", "31-60", "61-90", "91-120", "121-150", "151-180", "181-210",
    "211-240", "241-270", "271-300", "301-330", "331-360", "361+"];

  /* ------------------------------------------------------------------ core logic */

  function money(t) {
    var s = String(t == null ? "" : t).trim();
    if (!s) return null;
    var neg = /^\(.*\)$/.test(s) || /^-/.test(s);
    var n = parseFloat(s.replace(/[^0-9.]/g, ""));
    if (isNaN(n)) return null;
    return neg ? -n : n;
  }

  function parseDate(t) {
    var m = /^(\d{1,2})\/(\d{1,2})\/(\d{4})$/.exec(String(t == null ? "" : t).trim());
    return m ? Date.UTC(+m[3], +m[1] - 1, +m[2]) : null;
  }

  function cellText(x) {
    return (x.textContent || "").replace(/\s+/g, " ").trim();
  }

  // Parses report HTML. Data rows = 8 cells with a valid invoice date. Everything else
  // (titles, headers, subtotals) is ignored. Client names are deliberately not kept.
  function parseReport(root) {
    var rows = [], skipped = 0, grand = null;
    var scope = root.querySelector("#the_report") || root;
    Array.prototype.forEach.call(scope.querySelectorAll("table"), function (tb) {
      var trCount = tb.querySelectorAll("tr").length;
      Array.prototype.forEach.call(tb.querySelectorAll("tr"), function (tr) {
        var c = Array.prototype.map.call(tr.children, cellText);
        if (c.length === 8 && parseDate(c[3]) !== null) {
          var out = money(c[7]);
          if (out === null) { skipped++; return; }
          rows.push({
            payer: c[0], invoice: c[2],
            invoiceDate: parseDate(c[3]), dueDate: parseDate(c[4]),
            amount: money(c[5]), paid: money(c[6]), outstanding: out
          });
        } else if (c.length === 4 && c[0] === "" && /^\$/.test(c[1]) && /^\$/.test(c[3])) {
          if (trCount <= 3) grand = { amount: money(c[1]), paid: money(c[2]), outstanding: money(c[3]) };
        } else if (c.join("").trim() !== "" && c[0] !== "" && !/^payer$/i.test(c[0])) {
          skipped++;
        }
      });
    });
    return { rows: rows, skipped: skipped, grand: grand };
  }

  function sumOutstanding(rows) {
    var s = 0;
    for (var i = 0; i < rows.length; i++) s += rows[i].outstanding;
    return s;
  }

  function eomUtc(year, monthIndex) {
    return Date.UTC(year, monthIndex + 1, 0);
  }

  // Age in days = end-of-month minus invoice date. Current = 0-30; then 30-day steps.
  function bucketIndex(ageDays) {
    if (ageDays <= 30) return 0;
    return Math.min(12, Math.floor((ageDays - 1) / 30));
  }

  function calc(rows, eom, pcts) {
    var bal = [], i, after = 0;
    for (i = 0; i < 13; i++) bal.push(0);
    for (i = 0; i < rows.length; i++) {
      var age = Math.round((eom - rows[i].invoiceDate) / DAY);
      if (age < 0) { after++; continue; }
      bal[bucketIndex(age)] += rows[i].outstanding;
    }
    var bd = [], total = 0, totalBal = 0;
    for (i = 0; i < 13; i++) {
      var p = pcts[i] / 100;
      bd.push(bal[i] * p);
      total += bal[i] * p;
      totalBal += bal[i];
    }
    return { bal: bal, bd: bd, total: total, totalBal: totalBal, after: after };
  }

  function branchOf(payer) {
    if (/ - North$/i.test(payer)) return "North";
    if (/ - South$/i.test(payer)) return "South";
    return "Other";
  }

  function splitBranches(rows, eom, pcts) {
    var g = { North: [], South: [], Other: [] };
    rows.forEach(function (r) { g[branchOf(r.payer)].push(r); });
    var res = {};
    Object.keys(g).forEach(function (k) {
      var c = calc(g[k], eom, pcts);
      res[k] = { rows: g[k].length, outstanding: c.totalBal, bd: c.total };
    });
    return res;
  }

  /* ------------------------------------------------------------------ WellSky requests */

  function sleep(ms) { return new Promise(function (r) { setTimeout(r, ms); }); }
  function tryJson(t) { try { return JSON.parse(t); } catch (e) { return null; } }

  async function req(method, path, body) {
    var opts = { method: method, credentials: "same-origin", headers: { "X-Requested-With": "XMLHttpRequest" } };
    if (body != null) {
      opts.body = body;
      opts.headers["Content-Type"] = "application/x-www-form-urlencoded; charset=UTF-8";
    }
    var r = await fetch(path, opts);
    var txt = await r.text();
    return { status: r.status, text: txt };
  }

  function findForm(root) {
    var fs = root.querySelectorAll("form");
    for (var i = 0; i < fs.length; i++) {
      if (fs[i].querySelector("[name=report_type]") && fs[i].querySelector("[name=select_all_ids]")) return fs[i];
    }
    return null;
  }

  function enc(pairs) {
    return pairs.map(function (p) { return encodeURIComponent(p[0]) + "=" + encodeURIComponent(p[1]); }).join("&");
  }

  // Builds the same body the Run Report button sends: All locations, status All, every client.
  async function buildRunBody() {
    var pg = await req("GET", REPORT_PATH);
    if (pg.status !== 200) throw new Error("Could not load the report page (HTTP " + pg.status + "). Are you still logged in?");
    var form = findForm(new DOMParser().parseFromString(pg.text, "text/html"));
    if (!form) throw new Error("Report form not found. WellSky may have changed the page.");
    var csrfEl = form.querySelector("[name=csrfmiddlewaretoken]");
    var csrf = csrfEl ? csrfEl.value : "";
    if (!csrf) throw new Error("Security token (CSRF) not found on the report page.");
    var ids = [];
    Array.prototype.forEach.call(form.querySelectorAll("input[type=checkbox][name=clients]"), function (c) {
      if (/^\d+$/.test(c.value)) ids.push(c.value);
    });
    if (!ids.length) throw new Error("No clients were found in the report form.");
    return {
      body: enc([
        ["csrfmiddlewaretoken", csrf], ["report_type", REPORT_PATH], ["location", ""],
        ["status", "3"], ["select_all", "on"], ["return_type", "html"], ["email", ""],
        ["select_all_ids", JSON.stringify(ids)]
      ]),
      clientCount: ids.length
    };
  }

  async function runFreshReport(onStatus) {
    var t0 = Date.now();
    function el() { return Math.round((Date.now() - t0) / 1000) + "s"; }

    onStatus("Preparing report request...");
    var b = await buildRunBody();

    onStatus("Starting a new report (" + b.clientCount + " clients)...");
    var start = await req("POST", REPORT_PATH, b.body);
    var sj = tryJson(start.text);
    if (!sj || !sj.id) {
      var msg = sj && sj.errors ? JSON.stringify(sj.errors).slice(0, 160) : "HTTP " + start.status;
      throw new Error("WellSky did not start the report: " + msg);
    }
    var id = sj.id;
    var gd = await req("POST", "/reports/get_data/" + id + "/", b.body);
    var gj = tryJson(gd.text);
    var status = gj ? gj.status : sj.status;

    var waitStart = Date.now();
    while (status === 1) {
      if (Date.now() - waitStart > MAX_WAIT_MS) throw new Error("Report is still running after " + Math.round(MAX_WAIT_MS / 1000) + "s. Try again in a minute.");
      onStatus("WellSky is building the report... " + el());
      await sleep(POLL_MS);
      var pr = await req("GET", "/reports/get_data/" + id + "/");
      var pj = tryJson(pr.text);
      if (pj) status = pj.status;
    }
    if (status !== 2) throw new Error("Report ended with unexpected status " + status + ".");

    onStatus("Reading the report... " + el());
    var disp = await req("GET", "/reports/display/" + id + "/");
    var data = parseReport(new DOMParser().parseFromString(disp.text, "text/html"));
    if (!data.rows.length) throw new Error("The report finished but no invoice rows were found.");
    data.id = id;
    data.ranAt = new Date();
    data.seconds = Math.round((Date.now() - t0) / 1000);
    return data;
  }

  /* ------------------------------------------------------------------ formatting */

  function fmt(n) {
    var v = Math.round(n * 100) / 100;
    if (v === 0) v = 0;
    return v.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  }
  function fmtMoney(n) {
    var s = fmt(Math.abs(n));
    return (Math.round(n * 100) < 0 ? "-$" : "$") + s;
  }
  function monthValue(d) {
    var m = d.getMonth() + 1;
    return d.getFullYear() + "-" + (m < 10 ? "0" + m : m);
  }
  function parseNum(t) {
    var s = String(t == null ? "" : t).trim();
    if (!s) return null;
    var v = money(s);
    return v;
  }

  /* ------------------------------------------------------------------ UI */

  var CSS = [
    ":host{all:initial}",
    "*{box-sizing:border-box}",
    ".wrap{--teal:#1C5063;--bg:#fff;--card:#f5f8f9;--text:#1b2a30;--muted:#5d727a;--line:#d6e0e4;--ok:#1d7a46;--warn:#a15c00;--bad:#b3261e;",
    "position:fixed;inset:0;z-index:2147483647;background:rgba(10,25,30,.55);display:flex;align-items:flex-start;justify-content:center;overflow:auto;padding:24px 12px;",
    "font:14px/1.45 Segoe UI,system-ui,-apple-system,Arial,sans-serif;color:var(--text)}",
    "@media (prefers-color-scheme:dark){.wrap{--bg:#10191d;--card:#18252a;--text:#e6eef1;--muted:#9bb0b8;--line:#2b3d44;--ok:#5ec98a;--warn:#f0b35a;--bad:#ff8a80}}",
    ".panel{background:var(--bg);border-radius:14px;width:100%;max-width:880px;box-shadow:0 12px 40px rgba(0,0,0,.4);overflow:hidden}",
    ".head{background:var(--teal);color:#fff;padding:14px 18px;display:flex;align-items:center;gap:10px}",
    ".head h1{font-size:18px;margin:0;font-weight:600;flex:1}",
    ".head .ver{opacity:.75;font-size:12px}",
    ".x{background:transparent;border:0;color:#fff;font-size:22px;line-height:1;cursor:pointer;padding:2px 8px;border-radius:8px}",
    ".x:hover{background:rgba(255,255,255,.18)}",
    ".body{padding:16px 18px;display:grid;gap:14px}",
    ".card{background:var(--card);border:1px solid var(--line);border-radius:12px;padding:14px}",
    ".card h2{margin:0 0 10px;font-size:13px;text-transform:uppercase;letter-spacing:.05em;color:var(--muted);font-weight:600}",
    ".row{display:flex;flex-wrap:wrap;gap:12px;align-items:flex-end}",
    "label{display:grid;gap:4px;font-size:12px;color:var(--muted)}",
    "input[type=text],input[type=month]{font:inherit;color:var(--text);background:var(--bg);border:1px solid var(--line);border-radius:8px;padding:7px 9px;min-width:0}",
    "input:focus,button:focus-visible{outline:2px solid var(--teal);outline-offset:1px}",
    ".btn{font:inherit;font-weight:600;border:0;border-radius:999px;padding:9px 18px;cursor:pointer;background:var(--teal);color:#fff}",
    ".btn:disabled{opacity:.55;cursor:default}",
    ".btn.alt{background:transparent;color:var(--teal);border:1px solid var(--teal)}",
    "@media (prefers-color-scheme:dark){.btn.alt{color:#8fd0e6;border-color:#8fd0e6}}",
    ".status{font-size:13px;color:var(--muted);flex:1;min-width:180px}",
    ".status.err{color:var(--bad)} .status.ok{color:var(--ok)}",
    "table{width:100%;border-collapse:collapse;font-size:13px}",
    "th,td{padding:6px 8px;text-align:right;border-bottom:1px solid var(--line);white-space:nowrap}",
    "th:first-child,td:first-child{text-align:left}",
    "th{color:var(--muted);font-weight:600;font-size:12px}",
    "tfoot td{font-weight:700;border-bottom:0}",
    ".pct{width:64px;text-align:right}",
    ".scroll{overflow-x:auto}",
    ".result{display:grid;gap:6px}",
    ".line{display:flex;justify-content:space-between;gap:12px}",
    ".line span:last-child{font-variant-numeric:tabular-nums}",
    ".big{background:var(--teal);color:#fff;border-radius:12px;padding:14px 16px;display:flex;justify-content:space-between;align-items:center;gap:12px;flex-wrap:wrap}",
    ".big .k{font-size:13px;opacity:.85}",
    ".big .v{font-size:28px;font-weight:700;font-variant-numeric:tabular-nums}",
    ".note{font-size:12px;color:var(--muted)}",
    ".ok{color:var(--ok)} .warn{color:var(--warn)} .bad{color:var(--bad)}",
    ".hide{display:none}",
    ".checks{display:grid;gap:3px;font-size:12px}"
  ].join("");

  function buildUI() {
    var host = document.createElement("div");
    host.id = "arcalc-root";
    var root = host.attachShadow ? host.attachShadow({ mode: "open" }) : host;

    var bucketRows = LABELS.map(function (l, i) {
      return '<tr data-i="' + i + '"><td>' + l + '</td><td>' + AGES[i] + '</td>' +
        '<td><input class="pct" type="text" inputmode="decimal" data-pct="' + i + '" aria-label="Accrual percent for ' + l + '"> %</td>' +
        '<td data-bal="' + i + '">$0.00</td><td data-bd="' + i + '">$0.00</td></tr>';
    }).join("");

    root.innerHTML =
      '<style>' + CSS + '</style>' +
      '<div class="wrap" role="dialog" aria-label="arCalc Bad Debt Expense Calculator">' +
      '<div class="panel">' +
      '<div class="head"><h1>arCalc &middot; Bad Debt Expense</h1><span class="ver">v' + VERSION + '</span>' +
      '<button type="button" class="x" id="close" aria-label="Close">&times;</button></div>' +
      '<div class="body">' +

      '<div class="card"><h2>1. Get fresh data</h2>' +
      '<div class="row">' +
      '<label>As-of month<input type="month" id="asof"></label>' +
      '<button type="button" class="btn" id="run">Run fresh report &amp; calculate</button>' +
      '<div class="status" id="status" role="status" aria-live="polite">Click the button to run a new Receivables (by Due Date) report. It takes about 30 seconds.</div>' +
      '</div>' +
      '<div class="note" id="asofnote" style="margin-top:8px"></div></div>' +

      '<div class="card"><h2>2. QuickBooks Bad Debt Expense</h2>' +
      '<div class="row">' +
      '<label>SBN (QB)<input type="text" id="qbn" inputmode="decimal" placeholder="e.g. -732.87"></label>' +
      '<label>SBS (QB)<input type="text" id="qbs" inputmode="decimal" placeholder="e.g. -30227.65"></label>' +
      '</div><div class="note" style="margin-top:8px">Enter the amounts exactly as in the old BD Projection sheet. They are added as typed, so negative stays negative.</div></div>' +

      '<div class="card"><h2>3. Aging buckets &amp; accrual %</h2>' +
      '<div class="scroll"><table><thead><tr><th>Bucket (days past due)</th><th>Invoice age (days)</th><th>Accrual %</th><th>Outstanding</th><th>BD Required</th></tr></thead>' +
      '<tbody>' + bucketRows + '</tbody>' +
      '<tfoot><tr><td>Total</td><td></td><td></td><td id="totbal">$0.00</td><td id="totbd">$0.00</td></tr></tfoot></table></div>' +
      '<div class="row" style="margin-top:10px"><button type="button" class="btn alt" id="reset">Reset accrual % to defaults</button>' +
      '<span class="note">Percent edits are remembered in this browser.</span></div></div>' +

      '<div class="card"><h2>By branch (payer suffix)</h2>' +
      '<div class="scroll"><table><thead><tr><th>Branch</th><th>Invoices</th><th>Outstanding</th><th>BD Required</th></tr></thead>' +
      '<tbody id="branches"><tr><td colspan="4" class="note">Run a report to see the split.</td></tr></tbody></table></div></div>' +

      '<div class="card"><h2>Result</h2><div class="result">' +
      '<div class="line"><span>WellSky BD Required</span><span id="rwell">$0.00</span></div>' +
      '<div class="line"><span>SBN QuickBooks</span><span id="rqbn">$0.00</span></div>' +
      '<div class="line"><span>SBS QuickBooks</span><span id="rqbs">$0.00</span></div>' +
      '</div><div class="big" style="margin-top:10px"><div><div class="k">Total Bad Debt Expense</div><div class="note" id="qbhint" style="color:#fff;opacity:.8"></div></div><div class="v" id="rtotal">$0.00</div></div>' +
      '<div class="row" style="margin-top:10px"><button type="button" class="btn alt" id="copy">Copy summary</button><span class="note" id="copied"></span></div></div>' +

      '<div class="card"><h2>Checks</h2><div class="checks" id="checks"><span class="note">Nothing run yet.</span></div></div>' +

      '</div></div></div>';

    document.body.appendChild(host);
    return { host: host, root: root };
  }

  function loadPct() {
    try {
      var j = JSON.parse(localStorage.getItem(LS_KEY) || "null");
      if (Array.isArray(j) && j.length === 13) {
        var ok = j.every(function (x) { return typeof x === "number" && isFinite(x) && x >= 0 && x <= 100; });
        if (ok) return j;
      }
    } catch (e) {}
    return DEFAULT_PCT.slice();
  }
  function savePct(p) {
    try { localStorage.setItem(LS_KEY, JSON.stringify(p)); } catch (e) {}
  }

  function openUI() {
    if (window.__arCalc && document.getElementById("arcalc-root")) {
      document.getElementById("arcalc-root").style.display = "";
      return;
    }
    var ui = buildUI();
    var root = ui.root;
    function $(sel) { return root.querySelector(sel); }
    function $$(sel) { return root.querySelectorAll(sel); }

    var state = { data: null, pcts: loadPct(), lastResult: null };
    window.__arCalc = state;

    var asof = $("#asof");
    asof.value = monthValue(new Date());

    Array.prototype.forEach.call($$("[data-pct]"), function (inp) {
      inp.value = String(state.pcts[+inp.getAttribute("data-pct")]);
    });

    function setStatus(msg, kind) {
      var s = $("#status");
      s.textContent = msg;
      s.className = "status" + (kind ? " " + kind : "");
    }

    function selectedEom() {
      var v = asof.value;
      var now = new Date();
      var y = now.getFullYear(), m = now.getMonth();
      var mm = /^(\d{4})-(\d{2})$/.exec(v || "");
      if (mm) { y = +mm[1]; m = +mm[2] - 1; }
      return { eom: eomUtc(y, m), y: y, m: m, isPast: (y * 12 + m) < (now.getFullYear() * 12 + now.getMonth()) };
    }

    function readPcts() {
      var bad = false;
      var out = state.pcts.slice();
      Array.prototype.forEach.call($$("[data-pct]"), function (inp) {
        var i = +inp.getAttribute("data-pct");
        var n = parseFloat(String(inp.value).replace(/[^0-9.]/g, ""));
        if (inp.value.trim() === "" || isNaN(n) || n < 0 || n > 100) { bad = true; }
        else out[i] = n;
      });
      return { pcts: out, bad: bad };
    }

    function update() {
      var sel = selectedEom();
      var note = $("#asofnote");
      var iso = new Date(sel.eom).toISOString().slice(0, 10);
      note.textContent = "Ages are measured to the end of the month (" + iso + ") using Invoice Date." +
        (sel.isPast ? " Heads up: the report is today's snapshot, so a past month only drops later invoices and does not recreate that month's balances." : "");

      var rp = readPcts();
      if (!rp.bad) { state.pcts = rp.pcts; savePct(state.pcts); }

      var qbn = parseNum($("#qbn").value), qbs = parseNum($("#qbs").value);
      var qbnV = qbn === null ? 0 : qbn, qbsV = qbs === null ? 0 : qbs;

      var res = null;
      if (state.data) res = calc(state.data.rows, sel.eom, state.pcts);
      state.lastResult = res;

      for (var i = 0; i < 13; i++) {
        $('[data-bal="' + i + '"]').textContent = res ? fmtMoney(res.bal[i]) : "$0.00";
        $('[data-bd="' + i + '"]').textContent = res ? fmtMoney(res.bd[i]) : "$0.00";
      }
      $("#totbal").textContent = res ? fmtMoney(res.totalBal) : "$0.00";
      $("#totbd").textContent = res ? fmtMoney(res.total) : "$0.00";

      var well = res ? res.total : 0;
      var total = well + qbnV + qbsV;
      $("#rwell").textContent = fmtMoney(well);
      $("#rqbn").textContent = fmtMoney(qbnV);
      $("#rqbs").textContent = fmtMoney(qbsV);
      $("#rtotal").textContent = fmtMoney(total);

      var hints = [];
      if (!res) hints.push("run a report");
      if (qbn === null || qbs === null) hints.push("QB amount(s) not entered (counted as $0.00)");
      $("#qbhint").textContent = hints.length ? "Note: " + hints.join("; ") : "";

      var br = $("#branches");
      if (res) {
        var b = splitBranches(state.data.rows, sel.eom, state.pcts);
        br.innerHTML = ["North", "South", "Other"].map(function (k) {
          return "<tr><td>" + (k === "Other" ? "Other / no suffix" : "Stonebridge " + k) + "</td><td>" + b[k].rows +
            "</td><td>" + fmtMoney(b[k].outstanding) + "</td><td>" + fmtMoney(b[k].bd) + "</td></tr>";
        }).join("");
      }

      var ck = [];
      if (rp.bad) ck.push('<span class="warn">&#9888; One or more accrual % values are invalid (use 0-100). Last valid values are being used.</span>');
      if (state.data) {
        var d = state.data;
        var sum = sumOutstanding(d.rows);
        if (d.grand && Math.abs(d.grand.outstanding - sum) < 0.005) ck.push('<span class="ok">&#10003; ' + d.rows.length + ' invoices add up to WellSky\'s grand total of ' + fmtMoney(d.grand.outstanding) + '.</span>');
        else if (d.grand) ck.push('<span class="bad">&#10007; Invoices total ' + fmtMoney(sum) + ' but WellSky\'s grand total is ' + fmtMoney(d.grand.outstanding) + '. Do not use these numbers until this is explained.</span>');
        else ck.push('<span class="warn">&#9888; WellSky\'s grand total was not found, so the invoice total could not be verified.</span>');
        var seen = {}, dups = 0;
        d.rows.forEach(function (r) { if (seen[r.invoice]) dups++; seen[r.invoice] = 1; });
        ck.push(dups ? '<span class="warn">&#9888; ' + dups + ' duplicate invoice number(s) in the report.</span>' : '<span class="ok">&#10003; No duplicate invoice numbers.</span>');
        if (d.skipped) ck.push('<span class="warn">&#9888; ' + d.skipped + ' row(s) in the report were not recognized and were skipped.</span>');
        if (res && res.after) ck.push('<span class="warn">&#9888; ' + res.after + ' invoice(s) dated after the as-of month were left out.</span>');
        ck.push('<span class="note">Report #' + d.id + ' run ' + d.ranAt.toLocaleString() + ' (' + d.seconds + 's). Run again for newer data.</span>');
      } else {
        ck.push('<span class="note">Nothing run yet.</span>');
      }
      $("#checks").innerHTML = ck.join("");
    }

    async function onRun() {
      var btn = $("#run");
      btn.disabled = true;
      setStatus("Starting...");
      try {
        var data = await runFreshReport(function (m) { setStatus(m); });
        state.data = data;
        setStatus("Done. " + data.rows.length + " invoices loaded in " + data.seconds + "s.", "ok");
      } catch (e) {
        setStatus((e && e.message) ? e.message : String(e), "err");
      }
      btn.disabled = false;
      update();
    }

    function summaryText() {
      var sel = selectedEom();
      var res = state.lastResult;
      var qbn = parseNum($("#qbn").value), qbs = parseNum($("#qbs").value);
      var lines = [];
      lines.push("Bad Debt Expense - as of " + new Date(sel.eom).toISOString().slice(0, 10));
      if (state.data) lines.push("Report #" + state.data.id + " run " + state.data.ranAt.toLocaleString());
      lines.push("");
      lines.push("Bucket\tOutstanding\tAccrual %\tBD Required");
      if (res) {
        for (var i = 0; i < 13; i++) lines.push(LABELS[i] + "\t" + fmt(res.bal[i]) + "\t" + state.pcts[i] + "%\t" + fmt(res.bd[i]));
        lines.push("Total\t" + fmt(res.totalBal) + "\t\t" + fmt(res.total));
      }
      lines.push("");
      lines.push("WellSky BD Required\t" + fmt(res ? res.total : 0));
      lines.push("SBN QB\t" + fmt(qbn === null ? 0 : qbn));
      lines.push("SBS QB\t" + fmt(qbs === null ? 0 : qbs));
      lines.push("Total Bad Debt Expense\t" + fmt((res ? res.total : 0) + (qbn || 0) + (qbs || 0)));
      return lines.join("\n");
    }

    function copyText(text) {
      function fallback() {
        var ta = document.createElement("textarea");
        ta.value = text; ta.style.position = "fixed"; ta.style.opacity = "0";
        document.body.appendChild(ta); ta.select();
        var ok = false;
        try { ok = document.execCommand("copy"); } catch (e) {}
        document.body.removeChild(ta);
        return ok;
      }
      if (navigator.clipboard && navigator.clipboard.writeText) {
        return navigator.clipboard.writeText(text).then(function () { return true; }, function () { return fallback(); });
      }
      return Promise.resolve(fallback());
    }

    $("#run").addEventListener("click", onRun);
    $("#close").addEventListener("click", function () { ui.host.style.display = "none"; });
    asof.addEventListener("input", update);
    asof.addEventListener("change", update);
    $("#qbn").addEventListener("input", update);
    $("#qbs").addEventListener("input", update);
    Array.prototype.forEach.call($$("[data-pct]"), function (inp) { inp.addEventListener("input", update); });
    $("#reset").addEventListener("click", function () {
      state.pcts = DEFAULT_PCT.slice();
      Array.prototype.forEach.call($$("[data-pct]"), function (inp) { inp.value = String(state.pcts[+inp.getAttribute("data-pct")]); });
      update();
    });
    $("#copy").addEventListener("click", function () {
      copyText(summaryText()).then(function (ok) {
        $("#copied").textContent = ok ? "Copied." : "Copy failed.";
        setTimeout(function () { $("#copied").textContent = ""; }, 2500);
      });
    });
    root.addEventListener("keydown", function (e) { if (e.key === "Escape") ui.host.style.display = "none"; });

    update();
  }

  /* ------------------------------------------------------------------ start */

  if (window.__ARCALC_TEST) {
    window.__arCalcCore = {
      parseReport: parseReport, calc: calc, splitBranches: splitBranches, sumOutstanding: sumOutstanding,
      eomUtc: eomUtc, bucketIndex: bucketIndex, DEFAULT_PCT: DEFAULT_PCT, money: money, parseDate: parseDate
    };
  } else {
    openUI();
  }
})();
