/* WSTools home page - lists the tools in collapsible sections and gives each one a draggable bookmark.
   To add a tool: create a folder with its own index.html (it must contain the standard
   #bookmarklet install button), then add one entry to TOOLS below with the id of its section in GROUPS.
   A tool whose group is missing or misspelled still shows up, in an "Other" section. */
(function () {
  'use strict';

  /* Sections, in the order they appear. All of them start closed. */
  var GROUPS = [
    { id: 'scheduling', name: 'Scheduling', blurb: 'Caregiver texting and schedule planning.' },
    { id: 'ops', name: 'Ops', blurb: 'Billing, payroll, eligibility and backups.' }
  ];

  /* Tools, in the order they appear inside their section. */
  var TOOLS = [
    {
      id: 'messenger',
      group: 'scheduling',
      name: 'WS Messenger',
      tagline: 'Caregiver texting through WellSky',
      path: 'messenger/',
      points: [
        'One inbox for every caregiver\u2019s texts, refreshed automatically.',
        'Text one caregiver, or a group filtered by area, RN, or client.',
        'Every message lists the scheduling team in Reply To.'
      ]
    },
    {
      id: 'mockup',
      group: 'scheduling',
      name: 'MockUp',
      tagline: 'An OpenShift tool',
      path: 'mockup/',
      points: [
        'Builds a mock next week for the caregivers you pick by adding open shifts to their schedules.',
        'Fits the times around existing shifts, and every time can be adjusted.',
        'Saves a one-page PDF per caregiver. Nothing is written back to WellSky.'
      ]
    },
    {
      id: 'auth',
      group: 'ops',
      name: 'SB Auth Review',
      tagline: 'Pre-billing authorization check',
      path: 'auth/',
      points: [
        'Finds carelogs with RN, missing, out-of-range, or partial-unit auth problems.',
        'Can apply the fixes in WellSky after you review and confirm them.',
        'Run it before billing each week.'
      ]
    },
    {
      id: 'payprep',
      group: 'ops',
      name: 'PayPrep',
      tagline: 'Pre-payroll check',
      path: 'payprep/',
      points: [
        'Finds incomplete carelogs, missing pay, long shifts, and overlapping carelogs.',
        'Lists every caregiver with overtime and their total hours.',
        'Run it before payroll each week.'
      ]
    },
    {
      id: 'arcalc',
      group: 'ops',
      name: 'arCalc',
      tagline: 'Monthly Bad Debt Expense',
      path: 'arcalc/',
      points: [
        'Runs a fresh Receivables report in WellSky and works out the Bad Debt Required.',
        'Add the SBN and SBS QuickBooks amounts to get the Total Bad Debt Expense.',
        'Reads only. Never changes WellSky.'
      ]
    },
    {
      id: 'timemachine',
      group: 'ops',
      name: 'WS TimeMachine',
      tagline: 'Back up the schedule, clients and caregivers to one Excel file.',
      path: 'timemachine/',
      points: [
        'Reads only. Never changes WellSky',
        'Updates one file: WS TimeMachine.xlsx',
        'Previous week, this week and the next 4 weeks'
      ]
    },
    {
      id: 'eligcheck',
      group: 'ops',
      name: 'eligCheck',
      tagline: 'Medicaid eligibility lookups for ELT and PRISM',
      path: 'eligcheck/',
      points: [
        'Click it on ELT or PRISM and it opens the right tool for that site.',
        'Looks up a whole list of Medicaid IDs and flags the ones that need a second look.',
        'Saves a CSV (ELT) or a tracking-sheet XLSX and a zip of PDFs (PRISM). Reads only.'
      ]
    }
  ];

  var $ = function (id) { return document.getElementById(id); };

  function el(tag, props, kids) {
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
  }

  async function copyText(text) {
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
  }

  /* Each tool's own page builds its bookmarklet and puts it on its #bookmarklet button.
     Reading it from there keeps a single copy of every bookmarklet. */
  function loadBookmarklet(tool) {
    return new Promise(function (resolve, reject) {
      var frame = document.createElement('iframe');
      var timer = setTimeout(function () { finish(new Error('The tool page took too long to load.')); }, 15000);
      var settled = false;
      function finish(err, href) {
        if (settled) { return; }
        settled = true;
        clearTimeout(timer);
        frame.remove();
        if (err) { reject(err); } else { resolve(href); }
      }
      frame.title = tool.name + ' (loading)';
      frame.setAttribute('aria-hidden', 'true');
      frame.tabIndex = -1;
      frame.style.cssText = 'position:absolute;width:0;height:0;border:0;visibility:hidden;';
      frame.addEventListener('load', function () {
        try {
          var a = frame.contentDocument && frame.contentDocument.getElementById('bookmarklet');
          var href = a ? a.getAttribute('href') : '';
          if (href && href.indexOf('javascript:') === 0 && href.length > 200) { finish(null, href); }
          else { finish(new Error('Could not find the bookmark on the ' + tool.name + ' page.')); }
        } catch (e) {
          finish(new Error('Could not read the ' + tool.name + ' page.'));
        }
      });
      frame.src = new URL(tool.path, location.href).href;
      document.body.appendChild(frame);
    });
  }

  function buildCard(tool) {
    var pill = el('a', {
      class: 'bookmarklet', href: '#', title: 'Drag me to your bookmarks bar',
      'aria-disabled': 'true'
    }, [
      el('img', { src: 'favicon.png', alt: '' }),
      el('span', { text: tool.name })
    ]);
    var copyBtn = el('button', { type: 'button', class: 'btn btn-ghost btn-sm', disabled: true, text: 'Copy code' });
    var status = el('p', { class: 'hint status-line', 'aria-live': 'polite', text: 'Preparing...' });
    var code = '';

    function setStatus(text) { status.textContent = text; }

    pill.addEventListener('click', function (e) {
      e.preventDefault();
      if (pill.getAttribute('aria-disabled') === 'true') { setStatus('Still preparing this bookmark. Try again in a moment.'); return; }
      setStatus('Drag this button to your bookmarks bar, then click it while you are on the site the tool works with.');
    });
    copyBtn.addEventListener('click', async function () {
      if (!code) { return; }
      var ok = await copyText(code);
      setStatus(ok ? 'Bookmarklet code copied.' : 'Could not copy automatically. Right-click the button and copy the link instead.');
    });

    function prepare() {
      pill.setAttribute('aria-disabled', 'true');
      copyBtn.disabled = true;
      setStatus('Preparing...');
      loadBookmarklet(tool).then(function (href) {
        code = href;
        pill.setAttribute('href', href);
        pill.removeAttribute('aria-disabled');
        copyBtn.disabled = false;
        setStatus('');
      }).catch(function (err) {
        setStatus('');
        status.appendChild(document.createTextNode((err && err.message ? err.message : 'Something went wrong.') + ' '));
        status.appendChild(el('button', { type: 'button', class: 'link-btn', text: 'Try again', onclick: prepare }));
      });
    }

    /* Install area is a column: the draggable button on its own line, then Copy code / Open page below it. */
    var card = el('article', { class: 'card tool-card', 'data-tool': tool.id }, [
      el('div', { class: 'tool-head' }, [
        el('img', { class: 'tool-icon', src: 'favicon.png', alt: '' }),
        el('div', null, [
          el('h3', { text: tool.name }),
          el('p', { class: 'tool-tagline', text: tool.tagline })
        ])
      ]),
      el('ul', { class: 'tool-points' }, tool.points.map(function (p) { return el('li', { text: p }); })),
      el('div', { class: 'tool-install' }, [
        el('div', { class: 'bookmarklet-row' }, [pill]),
        el('div', { class: 'tool-actions' }, [
          copyBtn,
          el('a', { class: 'btn btn-ghost btn-sm', href: tool.path, text: 'Open page' })
        ])
      ]),
      status
    ]);
    prepare();
    return card;
  }

  function buildGroup(group, tools) {
    var count = tools.length + (tools.length === 1 ? ' tool' : ' tools');
    var summary = el('summary', { class: 'group-summary' }, [
      el('span', { class: 'group-text' }, [
        el('span', { class: 'group-title-row' }, [
          el('h2', { class: 'group-title', text: group.name }),
          el('span', { class: 'group-count', text: count })
        ]),
        group.blurb ? el('span', { class: 'group-blurb', text: group.blurb }) : null
      ]),
      el('span', { class: 'group-chevron', 'aria-hidden': 'true' })
    ]);
    var grid = el('div', { class: 'tool-grid' }, tools.map(buildCard));
    /* <details> without "open" starts closed. */
    return el('details', { class: 'tool-group', id: 'group-' + group.id, 'data-group': group.id }, [
      summary,
      el('div', { class: 'group-body' }, [grid])
    ]);
  }

  var known = {};
  GROUPS.forEach(function (g) { known[g.id] = true; });
  var sections = GROUPS.map(function (g) {
    return { group: g, tools: TOOLS.filter(function (t) { return t.group === g.id; }) };
  });
  var leftovers = TOOLS.filter(function (t) { return !known[t.group]; });
  if (leftovers.length) {
    sections.push({ group: { id: 'other', name: 'Other', blurb: 'Tools without a section yet.' }, tools: leftovers });
  }

  var root = $('groups');
  root.textContent = '';
  sections.forEach(function (s) {
    if (s.tools.length) { root.appendChild(buildGroup(s.group, s.tools)); }
  });
})();
