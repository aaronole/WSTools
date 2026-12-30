/* eligCheck - shared core. Browser-only: nothing is stored, and nothing is sent anywhere except to ELT or PRISM.
   One bookmark serves both sites. It runs on the ELT or PRISM page, opens this page on top of it, and lets this page
   ask it to read the page and make a short list of requests. Each site's tool lives in its own file (elt.js, prism.js);
   files.js builds the XLSX, zip and PDF files. */
(function () {
  'use strict';

  var BM_VERSION = 1;          /* bump when eligBookmarklet() changes (people then need to re-drag the bookmark) */
  var MIN_BM_VERSION = 1;      /* oldest bookmark this page still works with */
  var APP_URL = location.origin + location.pathname;
  var PARAMS = new URLSearchParams(location.search);
  var EMBEDDED = PARAMS.get('embed') === '1';
  var HOSTS = { elt: 'https://elt.medicaid.utah.gov', prism: 'https://prism.health.utah.gov' };
  var SITE_NAMES = { elt: 'ELT', prism: 'PRISM' };

  var EC = window.EligCheck = { sites: {}, SITE_NAMES: SITE_NAMES, site: '', embedded: EMBEDDED };

  /* ===================================================================== helpers shared by both tools */
  var $ = function (id) { return document.getElementById(id); };
  var clean = function (s) { return String(s == null ? '' : s).replace(/\s+/g, ' ').trim(); };
  var pad2 = function (n) { return String(n).padStart(2, '0'); };
  var MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];

  EC.$ = $;
  EC.clean = clean;
  EC.pad2 = pad2;
  EC.MONTHS = MONTHS;
  EC.uniq = function (a) { return Array.from(new Set(a.filter(Boolean))); };
  EC.sleep = function (ms) { return new Promise(function (r) { setTimeout(r, ms); }); };
  EC.cut = function (s, n) { s = String(s); return s.length > n ? s.slice(0, n - 1) + '\u2026' : s; };
  EC.pl = function (n, w) { return n + ' ' + w + (n === 1 ? '' : 's'); };
  EC.maskId = function (s) { return s.length > 4 ? '\u2022\u2022\u2022\u2022' + s.slice(-4) : s; };
  EC.shapeOf = function (s) { return clean(s).replace(/[A-Za-z]+/g, 'x+').replace(/\d/g, '9').slice(0, 30); };

  /* (SD) marks clients with spenddown issues on the lists; it is never sent to ELT or PRISM */
  EC.HAS_SD = /\(\s*SD\s*\)/i;
  EC.stripSD = function (s) { return clean(String(s).replace(/\s*\(\s*SD\s*\)\s*/gi, ' ')); };
  /* spreadsheets drop leading zeros: pad all-digit IDs shorter than 10 back to 10 digits */
  EC.padId = function (s) { return /^\d+$/.test(s) && s.length < 10 ? s.padStart(10, '0') : s; };

  /* dates: MM/DD/YYYY text (what ELT and PRISM use) <-> YYYY-MM-DD (what <input type="date"> uses) */
  EC.parseMDY = function (s) {
    var m = /^\s*(\d{1,2})\/(\d{1,2})\/(\d{4})\s*$/.exec(String(s || ''));
    if (!m) { return null; }
    var mo = +m[1], d = +m[2], y = +m[3];
    if (mo < 1 || mo > 12 || d < 1 || d > 31 || y < 1900) { return null; }
    var t = new Date(y, mo - 1, d);
    return t.getMonth() === mo - 1 ? { y: y, m: mo, d: d } : null;
  };
  EC.normDate = function (s) { var p = EC.parseMDY(s); return p ? pad2(p.m) + '/' + pad2(p.d) + '/' + p.y : ''; };
  EC.todayMDY = function () { var d = new Date(); return pad2(d.getMonth() + 1) + '/' + pad2(d.getDate()) + '/' + d.getFullYear(); };
  EC.mdyToISO = function (s) { var p = EC.parseMDY(s); return p ? p.y + '-' + pad2(p.m) + '-' + pad2(p.d) : ''; };
  EC.isoToMDY = function (s) { var m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(s || '')); return m ? m[2] + '/' + m[3] + '/' + m[1] : ''; };
  EC.serial = function (y, m, d) { return Math.round((Date.UTC(y, m - 1, d) - Date.UTC(1899, 11, 30)) / 86400000); };

  /* pasted text (tab- or comma-separated, quotes allowed) -> array of rows */
  EC.parseDelimited = function (text) {
    text = String(text).replace(/^\uFEFF/, '');
    var firstLine = text.split(/\r?\n/).find(function (l) { return l.trim() !== ''; }) || '';
    var delim = firstLine.indexOf('\t') !== -1 ? '\t' : ',';
    var out = [], row = [], f = '', q = false;
    for (var i = 0; i < text.length; i++) {
      var c = text[i];
      if (q) {
        if (c === '"') { if (text[i + 1] === '"') { f += '"'; i++; } else { q = false; } }
        else { f += c; }
      } else if (c === '"' && f === '') { q = true; }
      else if (c === delim) { row.push(f); f = ''; }
      else if (c === '\n' || c === '\r') {
        if (c === '\r' && text[i + 1] === '\n') { i++; }
        row.push(f); f = ''; out.push(row); row = [];
      } else { f += c; }
    }
    if (f !== '' || row.length) { row.push(f); out.push(row); }
    return out.filter(function (r) { return r.some(function (x) { return clean(x) !== ''; }); });
  };

  /* build a DOM element: el('div', {class:'x', text:'hi'}, [children]) */
  EC.el = function (tag, props, kids) {
    var n = document.createElement(tag);
    if (props) {
      Object.keys(props).forEach(function (k) {
        var v = props[k];
        if (v == null || v === false) { return; }
        if (k === 'class') { n.className = v; }
        else if (k === 'text') { n.textContent = v; }
        else if (k.slice(0, 2) === 'on') { n.addEventListener(k.slice(2), v); }
        else { n.setAttribute(k, v === true ? '' : String(v)); }
      });
    }
    (kids || []).forEach(function (c) {
      if (c == null || c === false) { return; }
      n.appendChild(typeof c === 'string' ? document.createTextNode(c) : c);
    });
    return n;
  };

  /* a status line: plain hint text normally, the amber notice box for problems */
  EC.say = function (node, text, isErr) {
    node.textContent = text || '';
    node.classList.toggle('notice', !!(text && isErr));
    node.classList.toggle('hint', !(text && isErr));
  };

  /* Asks "are you sure?" with the standard confirm bar, placed right after the buttons you just clicked.
     (The browser's own confirm() box can be blocked inside an embedded page, so it is not used.) Resolves true or false. */
  EC.confirm = function (after, message, yesLabel) {
    return new Promise(function (resolve) {
      var old = document.querySelector('.confirm-bar');
      if (old) { old.remove(); }
      var bar;
      function done(v) { bar.remove(); resolve(v); }
      bar = EC.el('div', { class: 'confirm-bar', role: 'alertdialog', 'aria-label': 'Please confirm' }, [
        EC.el('p', { text: message }),
        EC.el('div', { class: 'confirm-actions' }, [
          EC.el('button', { type: 'button', class: 'btn btn-ghost', text: 'Cancel', onclick: function () { done(false); } }),
          EC.el('button', { type: 'button', class: 'btn btn-primary', text: yesLabel || 'Continue', onclick: function () { done(true); } })
        ])
      ]);
      after.parentNode.insertBefore(bar, after.nextSibling);
      bar.querySelector('.btn-primary').focus();
    });
  };

  EC.copyText = async function (text) {
    try { await navigator.clipboard.writeText(text); return true; } catch (e) {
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
  };

  /* ===================================================================== the bookmarklet
     This function runs on the ELT or PRISM page, NOT in this app. It is converted to text with toString(), so it must
     stay self-contained. It does three small jobs for this page: read the page's forms and menu links, send a POST to the
     one lookup address the site uses, and load a PRISM result in a hidden frame so PRISM's own scripts can fill in its
     tables. It can only talk to the eligCheck page it opened, and it refuses any other address. */
  function eligBookmarklet(APP, VER) {
    var host = location.hostname;
    var site = host === 'elt.medicaid.utah.gov' ? 'elt' : (host === 'prism.health.utah.gov' ? 'prism' : '');
    if (!site) {
      alert('eligCheck works on two websites:\n\n  \u2022 Utah Eligibility Lookup Tool (elt.medicaid.utah.gov)\n  \u2022 PRISM (prism.health.utah.gov)\n\nOpen one of them and log in, then click eligCheck again.');
      return;
    }
    if (window.__eligCleanup) { window.__eligCleanup(); }
    var link = document.createElement('a');
    link.href = APP;
    var appOrigin = link.protocol + '//' + link.host;
    var allow = site === 'elt' ? /^\/EligibilityLookupTool\/Results$/ : /^\/evoBrix\/CNSIControlServlet$/;
    var url = APP + (APP.indexOf('?') > -1 ? '&' : '?') + 'embed=1&site=' + site;

    var wrap = document.createElement('div');
    wrap.style.cssText = 'position:fixed;inset:0;z-index:2147483647;background:rgba(11,33,42,.6);display:flex;align-items:center;justify-content:center;padding:2vh 2vw;box-sizing:border-box;';
    var frame = document.createElement('iframe');
    frame.src = url;
    frame.title = 'eligCheck';
    frame.allow = 'clipboard-write';
    frame.style.cssText = 'width:100%;height:100%;max-width:1400px;border:0;border-radius:16px;background:#F0F6F8;box-shadow:0 24px 70px rgba(0,0,0,.4);';
    wrap.appendChild(frame);
    document.body.appendChild(wrap);
    var win = frame.contentWindow, popup = null, box = null, ready = false, timer = 0, poll = 0;
    var prevOverflow = document.documentElement.style.overflow;
    document.documentElement.style.overflow = 'hidden';

    function post(m) { if (win) { win.postMessage(m, appOrigin); } }
    function reply(id, ok, data) {
      post({ type: 'elig-res', id: id, ok: ok, data: ok ? data : undefined, error: ok ? undefined : String((data && data.message) || data) });
    }
    function cleanup() {
      window.removeEventListener('message', onMessage);
      clearTimeout(timer);
      clearInterval(poll);
      if (popup && !popup.closed) { popup.close(); }
      if (wrap.parentNode) { wrap.parentNode.removeChild(wrap); }
      document.documentElement.style.overflow = prevOverflow;
      delete window.__eligCleanup;
    }
    window.__eligCleanup = cleanup;

    var ops = {
      /* the page's forms (with what is typed in them right now) and its menu links */
      forms: function () {
        var out = { path: location.pathname, title: document.title, forms: [], links: [] }, i, j, k, f, c, s, d, t;
        for (i = 0; i < document.forms.length && i < 12; i++) {
          f = document.forms[i]; c = f.cloneNode(true); s = f.elements; d = c.elements;
          for (j = 0; j < s.length && j < d.length; j++) {
            t = (s[j].type || '').toLowerCase();
            if (s[j].tagName === 'SELECT') {
              for (k = 0; k < s[j].options.length; k++) {
                if (s[j].options[k].selected) { d[j].options[k].setAttribute('selected', ''); } else { d[j].options[k].removeAttribute('selected'); }
              }
            } else if (t === 'checkbox' || t === 'radio') {
              if (s[j].checked) { d[j].setAttribute('checked', ''); } else { d[j].removeAttribute('checked'); }
            } else if (s[j].tagName === 'TEXTAREA') { d[j].textContent = s[j].value; }
            else if (s[j].tagName === 'INPUT' && t !== 'file' && t !== 'password') { d[j].setAttribute('value', s[j].value); }
          }
          if (c.outerHTML.length < 250000) { out.forms.push(c.outerHTML); }
        }
        var as = document.querySelectorAll('a[onclick*="menuAction"]');
        for (i = 0; i < as.length && i < 120; i++) {
          out.links.push({ t: (as[i].textContent || '').replace(/\s+/g, ' ').trim(), o: as[i].getAttribute('onclick') || '' });
        }
        return out;
      },
      /* one POST to the site's own lookup address (same browser session) */
      fetch: function (a) {
        var l = document.createElement('a');
        l.href = a.path;
        if (a.method !== 'POST' || l.host !== location.host || !allow.test(l.pathname)) { throw new Error('That request is not allowed.'); }
        var h = { 'Content-Type': 'application/x-www-form-urlencoded' + (site === 'elt' ? '; charset=UTF-8' : '') };
        if (site === 'elt') { h['X-Requested-With'] = 'XMLHttpRequest'; h.Accept = 'text/html, */*; q=0.01'; }
        return fetch(l.href, { method: 'POST', credentials: 'same-origin', headers: h, body: String(a.body || '') }).then(function (r) {
          return r.arrayBuffer().then(function (buf) {
            var ct = r.headers.get('content-type') || '', cs = /charset=([\w-]+)/i.exec(ct), txt;
            try { txt = new TextDecoder(cs ? cs[1] : 'utf-8').decode(buf); } catch (x) { txt = new TextDecoder('utf-8').decode(buf); }
            var u = document.createElement('a');
            u.href = r.url;
            return { status: r.status, ok: r.ok, redirected: r.redirected, path: u.pathname, ctype: ct, bytes: buf.byteLength, text: txt };
          });
        });
      },
      /* PRISM fills in its benefit tables with its own scripts after a page loads, so the result is loaded in a hidden
         frame (no popups, no navigation, no forms) and read once the tables named in "ids" have their rows */
      render: function (a) {
        return new Promise(function (resolve) {
          var fr = document.createElement('iframe'), ids = a.ids || [], max = a.wait || 25000;
          var info = { loadFired: false }, t0 = Date.now(), last = '', same = 0, readyAt = 0, done = false, iv = 0;
          fr.setAttribute('sandbox', 'allow-scripts allow-same-origin');
          fr.setAttribute('aria-hidden', 'true');
          fr.tabIndex = -1;
          fr.style.cssText = 'position:fixed;left:-20000px;top:0;width:1280px;height:900px;border:0;opacity:0;pointer-events:none;';
          document.body.appendChild(fr);
          function finish(res) {
            if (done) { return; }
            done = true; clearInterval(iv);
            if (fr.parentNode) { fr.parentNode.removeChild(fr); }
            resolve(res);
          }
          function diag(d) {
            try {
              var w = fr.contentWindow;
              info.waitedMs = Date.now() - t0;
              info.readyState = d ? d.readyState : '(no document)';
              info.jq = w && w.jQuery && w.jQuery.fn ? w.jQuery.fn.jquery : 'none';
              info.scripts = d ? d.scripts.length : 0;
              info.tables = d ? d.getElementsByTagName('table').length : 0;
              info.gridIds = d ? [].slice.call(d.querySelectorAll('[id*="_tbrow"]')).map(function (e) { return e.id; }).slice(0, 8) : [];
              info.xhrs = w ? w.performance.getEntriesByType('resource').filter(function (e) { return /^(xmlhttprequest|fetch)$/.test(e.initiatorType); }).slice(0, 8).map(function (e) {
                var u = document.createElement('a'); u.href = e.name;
                return u.pathname + ' status ' + (e.responseStatus != null ? e.responseStatus : '?') + ' ' + Math.round(e.duration) + 'ms ' + e.transferSize + 'B';
              }) : [];
            } catch (x) { info.frameError = String((x && x.message) || x).slice(0, 80); }
          }
          fr.addEventListener('load', function () { info.loadFired = true; });
          fr.srcdoc = String(a.html || '');
          iv = setInterval(function () {
            var d = null;
            try { d = fr.contentDocument; } catch (x) { d = null; }
            if (!d || !d.documentElement) { if (Date.now() - t0 > max) { diag(null); finish({ ok: false, info: info, html: '' }); } return; }
            var n = ids.map(function (id) {
              var t = d.getElementById(id);
              return t && t.rows.length >= 2 && t.getElementsByTagName('th').length >= 2 ? t.rows.length : 0;
            });
            var r1 = n.length ? n[0] > 0 : true, r2 = n.length < 2 || n[1] > 0;
            var sig = r1 ? n.join(',') + ':' + d.documentElement.outerHTML.length : '';
            if (r1 && !readyAt) { readyAt = Date.now(); }
            same = r1 && sig === last ? same + 1 : 0;
            last = sig;
            if (r1 && same >= 1 && (r2 || Date.now() - readyAt > 6000)) { finish({ ok: true, html: '<!doctype html>' + d.documentElement.outerHTML }); }
            else if (Date.now() - t0 > max) { diag(d); finish({ ok: false, info: info, html: '<!doctype html>' + d.documentElement.outerHTML }); }
          }, 300);
        });
      }
    };

    function onMessage(e) {
      if (e.origin !== appOrigin || e.source !== win) { return; }
      var m = e.data;
      if (!m || typeof m.type !== 'string') { return; }
      if (m.type === 'elig-ready') {
        ready = true;
        if (box && !popup && box.parentNode) { box.parentNode.removeChild(box); box = null; }   /* keep the note when working in the separate window */
        post({ type: 'elig-hello', v: VER, site: site, origin: location.origin, path: location.pathname });
      } else if (m.type === 'elig-close') {
        cleanup();
      } else if (m.type === 'elig-req' && ready) {
        try {
          if (!ops.hasOwnProperty(m.op)) { throw new Error('Unknown request.'); }
          Promise.resolve(ops[m.op](m.args || {})).then(function (d) { reply(m.id, true, d); }, function (er) { reply(m.id, false, er); });
        } catch (er) { reply(m.id, false, er); }
      }
    }
    window.addEventListener('message', onMessage);

    /* if the page never answers, this site probably blocks embedded pages: offer a separate window instead */
    timer = setTimeout(function () {
      if (ready) { return; }
      box = document.createElement('div');
      box.style.cssText = 'position:absolute;left:50%;top:50%;transform:translate(-50%,-50%);width:min(420px,90vw);padding:22px;border-radius:14px;background:#fff;color:#12262E;font:15px/1.5 -apple-system,Segoe UI,Arial,sans-serif;text-align:center;box-shadow:0 12px 40px rgba(0,0,0,.35);';
      var p = document.createElement('p');
      p.style.cssText = 'margin:0 0 14px;';
      p.textContent = 'eligCheck did not open on this page. The site may block embedded pages. You can open it in its own window instead.';
      var go = document.createElement('button'), no = document.createElement('button');
      go.type = 'button'; no.type = 'button';
      go.textContent = 'Open in a new window'; no.textContent = 'Close';
      go.style.cssText = 'font:inherit;font-weight:600;padding:9px 16px;margin:0 5px;border-radius:10px;cursor:pointer;border:1px solid #1C5063;background:#1C5063;color:#fff;';
      no.style.cssText = 'font:inherit;font-weight:600;padding:9px 16px;margin:0 5px;border-radius:10px;cursor:pointer;border:1px solid #1C5063;background:#fff;color:#1C5063;';
      go.onclick = function () {
        popup = window.open(url, 'eligcheck', 'width=1200,height=860');
        if (!popup) { p.textContent = 'The new window was blocked. Allow pop-ups for this site, then try again.'; return; }
        win = popup;
        frame.style.display = 'none';
        p.textContent = 'eligCheck is open in another window. Leave this page as it is until you are done.';
        go.style.display = 'none';
        poll = setInterval(function () { if (popup.closed) { cleanup(); } }, 1000);
      };
      no.onclick = cleanup;
      box.appendChild(p); box.appendChild(go); box.appendChild(no);
      wrap.appendChild(box);
    }, 6000);
  }

  function bookmarkletHref() {
    /* the code has no comments or multi-line strings inside it, so dropping the indentation is safe and keeps the bookmark short */
    var src = eligBookmarklet.toString().replace(/^[ \t]+/gm, '');
    return 'javascript:' + encodeURIComponent('(' + src + ')(' + JSON.stringify(APP_URL) + ',' + BM_VERSION + ');void 0;');
  }
  EC.bookmarkletHref = bookmarkletHref;

  /* ===================================================================== talking to the bookmark (inside the overlay) */
  var bridge = { win: null, origin: '', hello: null, pending: {}, seq: 0 };

  EC.request = function (op, args, ms) {
    return new Promise(function (resolve, reject) {
      if (!bridge.origin) { reject(new Error('Not connected to ELT or PRISM.')); return; }
      var id = ++bridge.seq;
      var t = setTimeout(function () { delete bridge.pending[id]; reject(new Error('The page did not answer in time.')); }, ms || 60000);
      bridge.pending[id] = { resolve: resolve, reject: reject, t: t };
      bridge.win.postMessage({ type: 'elig-req', id: id, op: op, args: args || {} }, bridge.origin);
    });
  };

  function onMessage(e) {
    var m = e.data;
    if (!m || typeof m.type !== 'string' || e.source !== bridge.win) { return; }
    if (m.type === 'elig-hello') {
      if (!HOSTS[m.site] || HOSTS[m.site] !== e.origin || m.origin !== e.origin) { return; }
      bridge.origin = e.origin;
      bridge.hello = m;
      onHello(m);
    } else if (m.type === 'elig-res' && bridge.origin && e.origin === bridge.origin) {
      var p = bridge.pending[m.id];
      if (!p) { return; }
      delete bridge.pending[m.id];
      clearTimeout(p.t);
      if (m.ok) { p.resolve(m.data); } else { p.reject(new Error(m.error || 'The request failed.')); }
    }
  }

  function connectMessage(text, isErr) {
    var node = $('connect-text');
    node.textContent = text;
    node.classList.toggle('notice', !!isErr);
  }

  function onHello(m) {
    if ((m.v || 0) < MIN_BM_VERSION) {
      connectMessage('Your eligCheck bookmark is out of date. Close this window, delete the old bookmark, and drag a new one from the WSTools home page.', true);
      return;
    }
    $('connect-card').classList.add('hidden');
    EC.site = m.site;
    EC.host = m;
    $('site-badge').textContent = 'Connected to ' + SITE_NAMES[m.site];
    $('site-badge').classList.remove('hidden');
    $('brand-sub').textContent = SITE_NAMES[m.site] === 'ELT' ? 'Eligibility Lookup Tool' : 'PRISM Member Eligibility';
    $('site-' + m.site).classList.remove('hidden');
    var mod = EC.sites[m.site];
    if (mod && mod.start) { mod.start(m); }
  }

  /* ===================================================================== page set-up */
  function init() {
    document.body.classList.toggle('embedded', EMBEDDED);

    /* the install button: this page builds the bookmark so the home page can copy it from here */
    var href = bookmarkletHref();
    var pill = $('bookmarklet'), copyBtn = $('copy-code'), status = $('setup-status');
    pill.setAttribute('href', href);
    pill.removeAttribute('aria-disabled');
    copyBtn.disabled = false;
    pill.addEventListener('click', function (e) {
      e.preventDefault();
      status.textContent = 'Drag this button to your bookmarks bar, then click it while you are on ELT or PRISM.';
    });
    copyBtn.addEventListener('click', async function () {
      var ok = await EC.copyText(href);
      status.textContent = ok ? 'Bookmarklet code copied.' : 'Could not copy automatically. Right-click the button and copy the link instead.';
    });

    if (!EMBEDDED) {
      $('about-card').classList.remove('hidden');
      return;
    }

    /* inside the overlay: hide the install card and connect to the page underneath */
    $('setup-card').classList.add('hidden');
    $('connect-card').classList.remove('hidden');
    $('close-btn').classList.remove('hidden');
    bridge.win = window.parent !== window ? window.parent : window.opener;
    $('close-btn').addEventListener('click', function () {
      if (bridge.win) { try { bridge.win.postMessage({ type: 'elig-close' }, bridge.origin || '*'); } catch (e) { /* the page is gone */ } }
      if (!bridge.win || window.parent === window) { try { window.close(); } catch (e2) { /* ignore */ } }
    });
    if (!bridge.win) {
      connectMessage('eligCheck opens on top of ELT or PRISM. Open one of those sites and click the eligCheck bookmark.', true);
      return;
    }
    window.addEventListener('message', onMessage);
    bridge.win.postMessage({ type: 'elig-ready' }, '*');
    setTimeout(function () {
      if (!bridge.hello) { connectMessage('Could not connect to the page underneath. Close this and click the eligCheck bookmark again.', true); }
    }, 8000);
  }

  if (document.readyState === 'loading') { document.addEventListener('DOMContentLoaded', init); } else { init(); }
})();
