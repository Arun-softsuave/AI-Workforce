/* The brain viewer (/brain): read-only. The address keeps the place: #<space> is the graph, #<space>/<note id> a note. */
(function () {
  'use strict';
  var $ = function (s) { return document.querySelector(s); };
  var token = $('meta[name="aiw-token"]').getAttribute('content');
  // the same colours as the Obsidian vaults (memory-server/src/store.js GRAPH_COLORS)
  var KINDS = {
    requirement: ['Requirements', '#f28e2b', 'Requirement'], decision: ['Decisions', '#4e79a7', 'Decision'], rule: ['Rules', '#e15759', 'Rule'], answer: ['Answers', '#ff9da7', 'Answer'],
    open: ['Open questions', '#9c755f', 'Open question'], doc: ['Documents', '#b07aa1', 'Document'], fact: ['Facts', '#59a14f', 'Fact'], convention: ['Conventions', '#edc948', 'Convention'], lesson: ['Lessons', '#76b7b2', 'Lesson'],
    owner: ['Owners', '#bab0ac', 'Owner'], date: ['Dates', '#86bcb6', 'Date'], hub: ['Topics, tickets and people', '#8cd17d', 'Topic']
  };
  var kind = function (k) { return KINDS[k] || [k, '#999999', k]; };
  var label = function (n) { return n.kind === 'hub' ? (/--topic-/.test(n.id) ? 'Topic' : /--person-/.test(n.id) ? 'Person' : 'Ticket') : kind(n.kind)[2]; };
  var S = { spaces: [], cur: null, graph: null, note: null, last: null, hidden: {}, open: {}, shown: {}, q: '', found: null, seq: 0 };

  function store(k, v) { try { if (v === undefined) return localStorage.getItem(k); localStorage.setItem(k, v); } catch (e) { /* storage blocked */ } return null; }
  function el(tag, attrs, kids) {
    var e = document.createElement(tag);
    Object.keys(attrs || {}).forEach(function (k) { if (k === 'on') e.addEventListener('click', attrs.on); else if (k === 'color') e.style.background = attrs.color; else if (attrs[k] !== undefined && attrs[k] !== false) e.setAttribute(k, attrs[k]); });
    [].concat(kids === undefined ? [] : kids).forEach(function (c) { if (c) e.appendChild(typeof c === 'string' ? document.createTextNode(c) : c); });
    return e;
  }
  function api(method, path, body) {
    return fetch(path, { method: method, headers: { 'x-aiw-token': token, 'content-type': 'application/json' }, body: body ? JSON.stringify(body) : undefined }).then(function (r) {
      return r.json().then(function (j) { if (!r.ok) { var e = new Error(r.status === 401 ? 'This page is signed out. Run /ai-workforce:aiw-brain-view again.' : j.error || 'Request failed'); e.status = r.status; throw e; } return j; });
    }, function () { throw new Error('AI Workforce is not running on this computer. Start it with: aiw service start'); });
  }
  var view = function (what, q) { return api('GET', '/api/brain/view/' + what + '?' + new URLSearchParams(q || {})); };
  var href = function (id) { return '#' + encodeURIComponent(S.cur.space) + (id ? '/' + encodeURIComponent(id) : ''); };
  var day = function (s) { var d = new Date(s); return isNaN(d) ? '' : d.toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: 'numeric' }); };
  function ago(s) { var m = Math.max(0, Math.round((Date.now() - Date.parse(s)) / 60000)); return m < 1 ? 'just now' : m < 60 ? m + ' min ago' : m < 1440 ? Math.round(m / 60) + ' h ago' : day(s); }
  function say(t) { $('#msg').hidden = !t; $('#msg').textContent = t || ''; }

  var opts = { color: function (k) { return kind(k)[1]; }, open: function (id) { location.hash = href(id); } };
  var G = new window.AIWGraph($('#graph'), opts), L = new window.AIWGraph($('#local'), { color: opts.color, open: opts.open, pad: 34 });

  // ---------------------------------------------------------------- filters
  function statusOk(n) { var s = $('#status').value; return s === 'all' || (s === 'live' ? n.status === 'active' || n.status === 'open' : n.status === s); }
  function inStatus() { return S.graph ? S.graph.nodes.filter(statusOk) : []; }

  function drawGraph() {
    var nodes = inStatus().filter(function (n) { return !S.hidden[n.kind]; });
    G.match = S.found ? S.found.reduce(function (m, n) { m[n.id] = 1; return m; }, {}) : null;
    G.sel = S.last; G.set(nodes, S.graph ? S.graph.edges : []);
    var box = $('#empty'), t = null; box.textContent = '';
    if (!S.cur) t = ['No project yet', 'Add one with /ai-workforce:aiw-setup, then open this page again.'];
    else if (S.cur.state === 'denied') t = ['You no longer have access to this brain', 'Your GitHub account cannot read this project\'s repository any more, so its notes are hidden. If that is wrong, ask for access and press Sync now.'];
    else if (!S.graph.nodes.length) t = S.cur.syncedAt || S.cur.state === 'local' ? ['This brain has no notes yet', 'They appear as documents, answers and tickets come in.'] : ['Not synced yet', 'Press Sync now to get the project\'s notes.'];
    else if (!nodes.length) t = ['Nothing to show', 'No notes match the filters on the left.'];
    box.hidden = !t; if (t) { box.appendChild(el('b', {}, t[0])); box.appendChild(el('span', {}, t[1])); }
  }

  function row(n, extra) {
    return el('a', { class: 'row', href: href(n.id), 'data-id': n.id, 'aria-current': n.id === S.note ? 'true' : false }, [extra ? el('span', { class: 'dot', color: kind(n.kind)[1] }) : null, el('span', {}, [n.title, extra ? el('small', {}, label(n) + (n.status === 'replaced' || n.status === 'wrong' ? ', ' + n.status : '')) : null])]);
  }
  function drawList() {
    var box = $('#groups'), keep = box.scrollTop; box.textContent = '';
    if (S.found) {
      box.className = 'groups found';
      var hits = S.found.filter(function (n) { return !S.hidden[n.kind]; });
      box.appendChild(el('div', { class: 'none', role: 'status' }, hits.length ? hits.length + (hits.length === 1 ? ' note' : ' notes') + ' found' : 'Nothing found. Try fewer or other words.'));
      hits.forEach(function (n) { box.appendChild(row(n, true)); });
      return;
    }
    box.className = 'groups';
    var by = {}; inStatus().forEach(function (n) { (by[n.kind] = by[n.kind] || []).push(n); });
    Object.keys(KINDS).concat(Object.keys(by).filter(function (k) { return !KINDS[k]; })).forEach(function (k) {
      var list = by[k]; if (!list) return;
      list.sort(function (a, b) { return k === 'hub' ? a.title.localeCompare(b.title) : String(b.said_at).localeCompare(String(a.said_at)); });
      var chk = el('input', { type: 'checkbox', 'aria-label': 'Show ' + kind(k)[0].toLowerCase() + ' in the graph', title: 'Show in the graph' }); chk.checked = !S.hidden[k];
      chk.addEventListener('change', function () { S.hidden[k] = !chk.checked; drawGraph(); });
      box.appendChild(el('div', { class: 'grp' }, [
        el('button', { type: 'button', 'aria-expanded': String(!!S.open[k]), on: function () { S.open[k] = !S.open[k]; drawList(); } }, [el('span', { class: 'car', 'aria-hidden': 'true' }, '›'), el('span', { class: 'dot', color: kind(k)[1] }), el('span', {}, kind(k)[0]), el('span', { class: 'n' }, String(list.length))]),
        el('label', {}, chk)]));
      if (!S.open[k]) return;
      var max = S.shown[k] || 100; list.slice(0, max).forEach(function (n) { box.appendChild(row(n)); });
      if (list.length > max) box.appendChild(el('button', { class: 'btn sm more', type: 'button', on: function () { S.shown[k] = max + 200; drawList(); } }, 'Show more (' + (list.length - max) + ' left)'));
    });
    box.scrollTop = keep;
  }

  function search() {
    var q = $('#q').value.trim(), seq = ++S.seq; S.q = q;
    if (!q || !S.cur) { S.found = null; drawList(); drawGraph(); return; }
    view('search', { space: S.cur.space, q: q, status: $('#status').value }).then(function (r) { if (seq !== S.seq) return; S.found = r.notes; drawList(); drawGraph(); }, function (e) { say(e.message); });
  }

  // ---------------------------------------------------------------- one note
  function relList(title, list, none) {
    if (!list.length && !none) return null;
    return el('section', {}, [el('h2', {}, title + (list.length ? ' (' + list.length + ')' : ''))].concat(list.length ? list.map(function (n) { return row(n, true); }) : [el('p', {}, none)]));
  }
  function showNote(id) {
    var space = S.cur.space;
    return view('note', { space: space, id: id }).then(function (n) {
      if (S.note !== id || S.cur.space !== space) return;
      say('');
      var art = $('#note'), flags = [], fl = function (kids) { flags.push(el('p', { class: 'flag' }, kids)); };
      var link = function (x) { return el('a', { href: href(x.id) }, x.title); };
      if (n.pending) fl('Saved on this computer and waiting to upload to the brain.');
      if (n.status === 'replaced') fl(n.replacedBy ? ['Replaced by a newer note: ', link(n.replacedBy)] : 'Replaced by a newer note.');
      if (n.status === 'wrong') fl('Marked wrong' + (n.wrongReason ? ': ' + n.wrongReason : '.'));
      if (n.status === 'open' && n.conflictsWith.length) fl(['Not agreed yet. Another note says otherwise: ', link(n.conflictsWith[0])]);
      var src = [n.source, n.source_ref].filter(Boolean).join(': ');
      art.textContent = '';
      art.appendChild(el('div', { class: 'meta' }, [el('span', {}, [el('span', { class: 'dot', color: kind(n.kind)[1] }), label(n)]), n.said_by ? el('span', {}, n.said_by) : null, day(n.said_at) ? el('span', {}, day(n.said_at)) : null, src ? el('span', {}, src) : null]));
      art.appendChild(el('h1', {}, n.title)); flags.forEach(function (f) { art.appendChild(f); });
      var md = el('div', { class: 'md' }), names = {}; n.links.forEach(function (x) { names[x.id] = x.title; });
      md.appendChild(window.AIWMarkdown.render(window.AIWMarkdown.parse(n.body), document, function (t) { var to = n.targets[t]; return to ? { href: href(to), title: names[to] } : null; }));
      // a one-line note whose text is its title is not shown twice
      if (md.textContent.replace(/\s+/g, ' ').trim() !== n.title) art.appendChild(md);
      art.scrollTop = 0; $('#noteView').scrollTop = 0;
      var rel = $('#rel'); rel.textContent = '';
      [relList('Notes that link here', n.backlinks, 'No other note links here.'), relList('Links to', n.links), n.replaces ? relList('Replaces', [n.replaces]) : null].forEach(function (x) { if (x) rel.appendChild(x); });
      document.title = n.title.slice(0, 60) + ' – ' + S.cur.name;
      drawLocal(id);
    });
  }
  function drawLocal(id) {
    if (!S.graph) return;
    var near = {}; near[id] = 1; S.graph.edges.forEach(function (e) { if (e.from === id) near[e.to] = 1; if (e.to === id) near[e.from] = 1; });
    var ids = Object.keys(near).slice(0, 60), on = {}; ids.concat(id).forEach(function (x) { on[x] = 1; });
    L.byId = {}; L.touched = false; L.sel = id;
    L.set(S.graph.nodes.filter(function (n) { return on[n.id]; }), S.graph.edges.filter(function (e) { return e.from === id || e.to === id; }));
  }

  // ---------------------------------------------------------------- where we are
  function drawBar() {
    var c = S.cur; $('#name').textContent = c ? c.name : 'Brain';
    var sel = $('#space'); sel.textContent = ''; sel.hidden = S.spaces.length < 2; $('#name').hidden = !sel.hidden;
    S.spaces.forEach(function (s) { var o = el('option', { value: s.space }, s.name); o.selected = c && s.space === c.space; sel.appendChild(o); });
    $('#syncBtn').hidden = !c || c.state === 'local';
    var n = c ? c.notes + (c.notes === 1 ? ' note' : ' notes') : '';
    $('#sync').textContent = !c || c.state === 'denied' ? '' : n + (c.state === 'local' ? ', kept on this computer only' : c.syncedAt ? ', synced ' + ago(c.syncedAt) : ', not synced yet') + (c.state === 'offline' ? '. The brain server cannot be reached; this is the last copy.' : '');
  }
  function show() {
    var on = !!S.note; $('#noteView').hidden = !on; $('#graphView').hidden = on;
    $('#toGraph').setAttribute('aria-pressed', String(!on)); $('#toNote').setAttribute('aria-pressed', String(on)); $('#toNote').disabled = !on && !S.last;
    $('#list').classList.remove('open'); $('#listBtn').setAttribute('aria-expanded', 'false');
    document.querySelectorAll('.row[data-id]').forEach(function (r) { if (r.getAttribute('data-id') === S.note) r.setAttribute('aria-current', 'true'); else r.removeAttribute('aria-current'); });
    if (!on) { document.title = (S.cur ? S.cur.name + ' brain' : 'Brain') + ' – AI Workforce'; drawGraph(); }
  }
  function place() { try { var p = location.hash.slice(1).split('/'); return { space: decodeURIComponent(p[0] || ''), note: decodeURIComponent(p.slice(1).join('/')) }; } catch (e) { return { space: '', note: '' }; } }
  function loadGraph() { return view('graph', { space: S.cur.space }).then(function (g) { S.graph = g; }); }

  function go() {
    var p = place(), next = S.spaces.filter(function (s) { return s.space === p.space; })[0] || S.spaces[0] || null, change = !S.cur || !next || next.space !== S.cur.space;
    S.cur = next; S.note = next && p.space === next.space && next.state !== 'denied' ? p.note || null : null; if (change) { S.last = null; S.graph = null; G.byId = {}; G.touched = false; S.found = null; S.shown = {}; $('#q').value = ''; }
    if (S.note) S.last = S.note;
    drawBar();
    if (!next) { S.graph = { nodes: [], edges: [] }; drawList(); show(); return Promise.resolve(); }
    return (change ? loadGraph().then(drawList) : Promise.resolve()).then(function () { show(); if (S.note) return showNote(S.note).then(function () { $('#noteView').focus({ preventScroll: true }); }); if (S.keepMsg) S.keepMsg = false; else say(''); })
      .catch(function (e) { if (e.status === 404 && S.note) { S.last = null; $('#note').textContent = ''; $('#rel').textContent = ''; S.keepMsg = true; say('That note is not in this brain any more.'); location.replace(href()); } else say(e.message); });
  }
  /** The latest from this computer's copy; the page stays where it is. */
  function refresh() {
    return view('spaces').then(function (r) {
      S.spaces = r.spaces; if (!S.cur) return go();
      var c = r.spaces.filter(function (s) { return s.space === S.cur.space; })[0]; if (!c) { S.cur = null; return go(); }
      var changed = c.syncedAt !== S.cur.syncedAt || c.notes !== S.cur.notes || c.state !== S.cur.state, denied = c.state === 'denied'; S.cur = c; drawBar();
      if (denied && S.note) { $('#note').textContent = ''; $('#rel').textContent = ''; location.hash = href(); }
      if (changed) return loadGraph().then(function () { if (S.q) search(); else drawList(); if (S.note) return showNote(S.note); drawGraph(); });
    });
  }

  // ---------------------------------------------------------------- controls
  window.addEventListener('hashchange', go);
  $('#space').addEventListener('change', function () { location.hash = '#' + encodeURIComponent(this.value); });
  $('#toGraph').addEventListener('click', function () { if (S.cur) location.hash = href(); });
  $('#toNote').addEventListener('click', function () { if (S.last) location.hash = href(S.last); });
  $('#status').addEventListener('change', search);
  var wait; $('#q').addEventListener('input', function () { clearTimeout(wait); wait = setTimeout(search, 180); });
  $('#listBtn').addEventListener('click', function () { var on = $('#list').classList.toggle('open'); this.setAttribute('aria-expanded', String(on)); });
  $('#zin').addEventListener('click', function () { G.zoomBy(1.35); }); $('#zout').addEventListener('click', function () { G.zoomBy(1 / 1.35); }); $('#zfit').addEventListener('click', function () { G.touched = false; G.fit(); G.draw(); });
  document.addEventListener('keydown', function (ev) {
    if (ev.key === '/' && !/^(INPUT|SELECT|TEXTAREA)$/.test(document.activeElement.tagName)) { ev.preventDefault(); $('#list').classList.add('open'); $('#q').focus(); }
    if (ev.key === 'Escape' && document.activeElement === $('#q')) { $('#q').value = ''; search(); $('#q').blur(); }
  });
  $('#syncBtn').addEventListener('click', function () {
    var b = this; b.disabled = true; b.textContent = 'Syncing…';
    api('POST', '/api/brain/shared/sync', { project: S.cur.projects[0] }).then(function (r) { var x = (r.results || [])[0] || {}; return refresh().then(function () { say(x.ok || S.cur.state === 'denied' ? '' : 'Could not sync: ' + (x.error || 'the brain server did not answer') + '. You are seeing the last copy.'); }); })
      .catch(function (e) { say(e.message); }).then(function () { b.disabled = false; b.textContent = 'Sync now'; });
  });
  function theme(t) { if (t === 'light' || t === 'dark') document.documentElement.setAttribute('data-theme', t); G.draw(); L.draw(); }
  $('#themeBtn').addEventListener('click', function () { var c = document.documentElement.getAttribute('data-theme'), dark = c ? c === 'dark' : window.matchMedia('(prefers-color-scheme: dark)').matches, t = dark ? 'light' : 'dark'; store('aiw-theme', t); theme(t); });
  window.matchMedia('(prefers-color-scheme: dark)').addEventListener('change', function () { G.draw(); L.draw(); });
  theme(store('aiw-theme'));

  view('spaces').then(function (r) { S.spaces = r.spaces; return go(); }).catch(function (e) { say(e.message); });
  setInterval(function () { if (!document.hidden) refresh().catch(function (e) { say(e.message); }); }, 60000);
})();
