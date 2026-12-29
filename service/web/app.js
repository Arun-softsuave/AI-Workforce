/* AI Workforce dashboard – live data from the local service. Plain JS, no build step, no inline handlers. */
(function () {
  'use strict';

  var $ = function (s) { return document.querySelector(s); };
  var TOKEN = (document.querySelector('meta[name="aiw-token"]') || {}).content || new URLSearchParams(location.search).get('t') || '';

  function esc(s) { return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) { return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]; }); }
  function safeUrl(u) { return /^https:\/\//i.test(String(u || '')) ? String(u) : ''; }
  function store(k, v) { try { if (v === undefined) return localStorage.getItem(k); if (v === null) localStorage.removeItem(k); else localStorage.setItem(k, v); } catch (e) { /* storage blocked */ } return null; }

  var ICON = {
    home: '<path d="M3 11l9-7 9 7v9a1 1 0 0 1-1 1h-5v-6H9v6H4a1 1 0 0 1-1-1z"/>',
    board: '<rect x="3" y="4" width="5" height="16" rx="1.5"/><rect x="10" y="4" width="5" height="11" rx="1.5"/><rect x="17" y="4" width="4" height="7" rx="1.5"/>',
    agents: '<circle cx="9" cy="8" r="3.5"/><path d="M2.5 20a6.5 6.5 0 0 1 13 0"/><path d="M16 4.5a3.5 3.5 0 0 1 0 7M18 14.5a6.5 6.5 0 0 1 3.5 5.5"/>',
    clock: '<circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/>',
    plug: '<path d="M9 3v5M15 3v5M6 8h12v3a6 6 0 0 1-12 0zM12 17v4"/>',
    ask: '<circle cx="12" cy="12" r="9"/><path d="M9.5 9a2.5 2.5 0 1 1 3.5 2.3c-.6.3-1 .9-1 1.6V14M12 17.5v.01"/>',
    check: '<path d="M5 12.5l4.5 4.5L19 7.5"/>',
    play: '<path d="M7 5l12 7-12 7z"/>',
    warn: '<path d="M12 3l9.5 17h-19z"/><path d="M12 10v4M12 17.5v.01"/>',
    pr: '<circle cx="6" cy="6" r="2.5"/><circle cx="6" cy="18" r="2.5"/><circle cx="18" cy="18" r="2.5"/><path d="M6 8.5v7M18 15.5V10a3 3 0 0 0-3-3h-4"/><path d="M13 5l-2 2 2 2"/>'
  };
  function svg(n, w) { w = w || 17; return '<svg viewBox="0 0 24 24" width="' + w + '" height="' + w + '" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' + ICON[n] + '</svg>'; }

  ICON.book = '<path d="M4 5a2 2 0 0 1 2-2h13v15H6a2 2 0 0 0-2 2z"/><path d="M4 20a2 2 0 0 0 2 1.5h13V18M12 7v6M9 10h6"/>';
  ICON.tree = '<rect x="3" y="3" width="7" height="5" rx="1.2"/><rect x="14" y="10" width="7" height="5" rx="1.2"/><rect x="14" y="17" width="7" height="4" rx="1.2"/><path d="M6.5 8v10.5H14M6.5 12.5H14"/>';
  var VIEWS = [['overview', 'Overview', 'home'], ['tickets', 'Tickets', 'board'], ['scopes', 'Sprints & epics', 'tree'], ['agents', 'Agents', 'agents'], ['background', 'Background', 'clock'], ['knowledge', 'Add knowledge', 'book'], ['connections', 'Connections', 'plug']];
  var PALETTE = ['#1E4FD8', '#7C3AED', '#0E7490', '#B45309', '#BE123C', '#15803D', '#4D7C0F', '#9D174D'];
  var LOGO = { jira: ['#1868DB', 'J'], github: ['#24292F', 'G'], figma: ['#A259FF', 'F'], teams: ['#5B5FC7', 'T'], 'teams-personal': ['#5B5FC7', 'T'], notion: ['#37352F', 'N'], slack: ['#4A154B', 'S'], model: ['#C2410C', 'M'] };

  var S = { data: null, agents: null, view: 'overview', drawerId: null, drawer: null, hidden: {}, live: false, newFeed: 0, dirty: false };
  try { S.hidden = JSON.parse(sessionStorage.getItem('aiw-later') || '{}') || {}; } catch (e) { S.hidden = {}; }

  // ------------------------------------------------------------------ helpers
  function colorFor(name) { var h = 0; for (var i = 0; i < name.length; i++) h = (h * 31 + name.charCodeAt(i)) >>> 0; return PALETTE[h % PALETTE.length]; }
  function abbr(label) { var w = String(label || '?').split(/\s+/); return (w.length > 1 ? w[0][0] + w[1][0] : String(label).slice(0, 2)).toUpperCase(); }
  function hhmm(iso) { if (!iso) return ''; var d = new Date(iso); if (isNaN(d)) return ''; var today = new Date().toDateString() === d.toDateString(); return today ? pad(d.getHours()) + ':' + pad(d.getMinutes()) : d.toLocaleDateString([], { weekday: 'short' }); }
  function pad(n) { return String(n).padStart(2, '0'); }
  function ago(iso) {
    if (!iso) return '–'; var s = Math.round((Date.now() - new Date(iso).getTime()) / 1000);
    if (isNaN(s)) return '–'; if (s < 0) return inT(iso); if (s < 10) return 'just now'; if (s < 60) return s + ' s ago';
    var m = Math.round(s / 60); if (m < 60) return m + ' min ago'; var h = Math.round(m / 60); if (h < 24) return h + ' h ago'; return Math.round(h / 24) + ' d ago';
  }
  function inT(iso) {
    if (!iso) return '–'; var s = Math.round((new Date(iso).getTime() - Date.now()) / 1000);
    if (isNaN(s)) return '–'; if (s <= 5) return 'due now'; if (s < 60) return 'in ' + s + ' s';
    var m = Math.round(s / 60); if (m < 60) return 'in ' + m + ' min'; var h = Math.round(m / 60); if (h < 24) return 'in ' + h + ' h'; return 'in ' + Math.round(h / 24) + ' d';
  }
  function ktok(n) { n = Number(n) || 0; return n >= 1000 ? Math.round(n / 1000) + 'k' : String(n); }
  function nowT() { var d = new Date(); return pad(d.getHours()) + ':' + pad(d.getMinutes()); }

  var toastT;
  function toast(m) { var e = $('#toast'); e.textContent = m; e.hidden = false; clearTimeout(toastT); toastT = setTimeout(function () { e.hidden = true; }, 3200); }

  function api(method, path, body) {
    return fetch(path, { method: method, headers: { 'Content-Type': 'application/json', 'X-AIW-Token': TOKEN }, body: body ? JSON.stringify(body) : undefined, credentials: 'same-origin' })
      .then(function (r) { return r.json().catch(function () { return {}; }).then(function (j) { if (!r.ok) throw new Error(j.error || ('Request failed (' + r.status + ')')); return j; }); });
  }

  // ------------------------------------------------------------------ loading
  var refreshT = null, loading = false;
  function load() {
    if (loading) { S.dirty = true; return Promise.resolve(); }
    loading = true;
    return api('GET', '/api/overview').then(function (d) { setData(d); $('#errorBar').hidden = true; })
      .catch(function (e) { showError('Could not reach the service: ' + e.message); })
      .then(function () { loading = false; if (S.dirty) { S.dirty = false; scheduleRefresh(); } });
  }
  function scheduleRefresh(ms) { clearTimeout(refreshT); refreshT = setTimeout(function () { load(); if (S.view === 'agents') loadAgents(); if (S.drawerId) loadDrawer(S.drawerId, true); }, ms == null ? 600 : ms); }
  function loadAgents() { return api('GET', '/api/agents').then(function (a) { S.agents = a; if (S.view === 'agents') render(); }).catch(function () { /* shown on next refresh */ }); }
  function showError(m) { var e = $('#errorBar'); e.textContent = m; e.hidden = false; }
  function setData(d) {
    if (!d || d.error) { showError(d && d.error ? d.error : 'No data'); return; }
    S.data = d; softRender();
  }

  // ------------------------------------------------------------------ live stream
  var es = null;
  function connectStream() {
    if (!window.EventSource) return;
    try { es = new EventSource('/api/stream?t=' + encodeURIComponent(TOKEN)); } catch (e) { return; }
    es.addEventListener('open', function () { S.live = true; renderLive(); });
    es.addEventListener('error', function () { S.live = false; renderLive(); });
    es.addEventListener('snapshot', function (ev) { try { setData(JSON.parse(ev.data)); } catch (e) { /* ignore */ } });
    es.addEventListener('activity', function (ev) { try { onActivity(JSON.parse(ev.data)); } catch (e) { /* ignore */ } });
    es.addEventListener('feed', function (ev) { try { onFeed(JSON.parse(ev.data)); } catch (e) { /* ignore */ } });
    ['job', 'item', 'needs', 'connector', 'slots', 'timer'].forEach(function (k) {
      es.addEventListener(k, function (ev) {
        var p = null; try { p = JSON.parse(ev.data); } catch (e) { /* ignore */ }
        if (k === 'timer' && p && S.data) { updateTimer(p); return; }
        scheduleRefresh();
      });
    });
  }
  function onActivity(p) {
    if (!S.data || !p || !p.taskId) return;
    if (p.ended) { scheduleRefresh(); return; }
    var w = (S.data.working || []).filter(function (x) { return x.taskId === p.taskId; })[0];
    if (!w) { scheduleRefresh(); return; }
    if (p.line) w.line = p.line;
    if (p.progress != null) w.progress = p.progress;
    if (p.tokens != null) w.tokens = p.tokens;
    if (p.agent) w.agent = p.agent;
    softRender();
  }
  function onFeed(p) {
    if (!S.data || !p) return;
    S.data.feed = [{ at: p.at || new Date().toISOString(), tone: p.tone || 'work', text: p.text || '', ref: p.ref, self: p.self, fresh: true }].concat((S.data.feed || []).slice(0, 59));
    softRender();
  }
  function updateTimer(p) {
    var t = (S.data.timers || []).filter(function (x) { return x.name === p.name; })[0];
    if (!t) { scheduleRefresh(); return; }
    t.lastRun = p.lastRun; t.nextRun = p.nextRun; t.state = p.state; t.error = p.error;
    t.label = p.state === 'running' ? 'Running' : p.state === 'failed' ? 'Failed' : p.state === 'healthy' ? 'Healthy' : 'Scheduled';
    t.tone = p.state === 'running' ? 'work' : p.state === 'failed' ? 'bad' : p.state === 'healthy' ? 'ok' : 'wait';
    softRender();
  }
  /** Re-render unless the person is typing, an answer box is open or the tour is on; it is redrawn when they are done. */
  function softRender() { if (document.querySelector('.need .answer') || busyIn('#view') || tourOn) { S.stale = true; return; } S.stale = false; keepFocus(render); }
  function renderLive() { var l = document.querySelectorAll('.live'); for (var i = 0; i < l.length; i++) { l[i].classList.toggle('off', !S.live); l[i].lastChild.textContent = S.live ? 'Live' : 'Reconnecting'; } }

  // ------------------------------------------------------------------ views
  function counts() {
    var d = S.data; if (!d) return {};
    var badConn = (d.connections || []).filter(function (c) { return c.tone === 'you' || c.tone === 'bad'; }).length;
    var active = 0; (d.board.stages || []).forEach(function (s) { if (s.key !== 'done') active += s.items.length; });
    return {
      overview: needs().length ? { n: needs().length, you: 1 } : null,
      tickets: { n: active },
      scopes: (d.scopes || []).filter(function (s) { return s.state !== 'DONE'; }).length ? { n: (d.scopes || []).filter(function (s) { return s.state !== 'DONE'; }).length } : null,
      agents: { n: (d.working || []).length },
      background: { n: (d.timers || []).length },
      connections: badConn ? { n: badConn, you: 1 } : { n: '✓' }
    };
  }
  function needs() { return S.data ? (S.data.needs || []).filter(function (n) { return !S.hidden[n.id]; }) : []; }

  function renderNav() {
    var c = counts(), on = VIEWS.filter(function (v) { return v[0] !== 'knowledge' || !S.data || !S.data.features || S.data.features.knowledge !== false; });
    $('#nav').innerHTML = on.map(function (v) { var k = v[0]; return '<a href="#' + k + '"' + (k === S.view ? ' aria-current="page"' : '') + '>' + svg(v[2]) + v[1] + (c[k] ? '<span class="count ' + (c[k].you ? 'you' : '') + '">' + c[k].n + '</span>' : '') + '</a>'; }).join('');
    $('#mnav').innerHTML = on.map(function (v) { return '<a href="#' + v[0] + '"' + (v[0] === S.view ? ' aria-current="page"' : '') + '>' + v[1] + '</a>'; }).join('');
  }

  function strip() {
    var d = S.data, t = d.top, svc = d.service, cn = t.connections;
    return '<section class="strip" id="strip" aria-label="At a glance">' +
      '<div class="stat"><span class="k">Service</span><span class="v"><span class="dot ' + (svc.paused ? 'you' : 'ok') + ' pulse"></span>' + (svc.paused ? 'Paused' : 'Running') + '</span><span class="s">' + esc([svc.uptime, svc.version ? 'v' + svc.version : ''].filter(Boolean).join(' · ')) + '</span></div>' +
      '<div class="stat you"><span class="k">Needs you</span><span class="v num">' + needs().length + '<small>' + (needs().length ? 'decisions waiting' : 'all clear') + '</small></span></div>' +
      '<div class="stat"><span class="k">Agents working</span><span class="v num">' + t.agentsBusy + '<small>of ' + t.slots + ' slots</small></span></div>' +
      '<div class="stat"><span class="k">Tickets in progress</span><span class="v num">' + t.inProgress + '<small>' + t.waiting + ' waiting</small></span></div>' +
      (t.cost ? '<div class="stat"><span class="k">Cost, 7 days</span><span class="v num">$' + Number(t.cost.usd).toFixed(2) + '<small>' + (t.cost.cacheHit == null ? 'no AI use yet' : t.cost.cacheHit + '% of input from cache') + '</small></span></div>' : '') +
      '<div class="stat"><span class="k">Connections</span><span class="v">' + (cn.toCheck ? '<span class="dot you"></span>' + cn.ok + '/' + cn.total + '<small>' + cn.toCheck + ' to check</small>' : '<span class="dot ok"></span>All good') + '</span></div>' +
      knowledgeStat(svc.knowledge) +
      '</section>';
  }

  // 21 Nov: the knowledge page (built here, published as a private claude.ai page from Claude Code)
  function knowledgeStat(k) {
    if (!k || !k.built) return '';
    var link = k.url ? '<a href="' + esc(k.url) + '" target="_blank" rel="noopener">open</a>' : '';
    var sub = k.upToDate ? 'up to date' + (link ? ' · ' : '') + link
      : 'changed' + (k.changedSince ? ' since ' + esc(new Date(k.changedSince).toLocaleString()) : '') + ' – publishes with Claude Code' + (link ? ' · ' + link : '');
    return '<div class="stat"><span class="k">Knowledge page</span><span class="v"><span class="dot ' + (k.upToDate ? 'ok' : 'you') + '"></span>' + (k.upToDate ? 'Published' : 'Changed') + '</span><span class="s">' + sub + '</span></div>';
  }

  /** A long question: its start, and the whole text behind "Show all" (stays open over live updates), so the next cards stay in sight. */
  S.moreOpen = {};
  function longText(key, text) {
    var t = String(text || '');
    if (t.length <= 360) return esc(t);
    var cut = t.slice(0, 280).replace(/\s+\S*$/, '');
    return esc(cut) + '… <details class="more" data-more="' + esc(key) + '"' + (S.moreOpen[key] ? ' open' : '') + '><summary>Show all</summary><div>' + esc(t) + '</div></details>';
  }
  document.addEventListener('toggle', function (e) { var k = e.target.getAttribute && e.target.getAttribute('data-more'); if (k) S.moreOpen[k] = e.target.open; }, true);

  // ------------------------------------------------------------------ 3.11: the question form ("Needs you" and the opened ticket)
  // What the person picked or typed lives here, not in the page: a live update can redraw everything and nothing is lost.
  S.forms = {}; S.formOpen = {}; S.note = {}; S.drafts = {};
  try { S.drafts = JSON.parse(sessionStorage.getItem('aiw-drafts') || '{}') || {}; } catch (e) { S.drafts = {}; }
  function saveDrafts() { try { sessionStorage.setItem('aiw-drafts', JSON.stringify(S.drafts)); } catch (e) { /* storage blocked */ } }
  function formId(taskId, action) { return taskId + '|' + ((action.body || {}).key || ''); }
  function draftOf(fid, i) { var d = S.drafts[fid] || (S.drafts[fid] = []); return d[i] || (d[i] = { options: [], text: '', decide: false }); }
  function isAnswered(d) { return !!(d.decide || d.options.length || d.text.trim()); }
  function dropsIn(o) { var m = /\[\s*drops?\s*:\s*([^\]]*)\]/i.exec(o); return m ? m[1].trim() : ''; }
  function optText(o) { return String(o || '').replace(/\s*\[\s*drops?\s*:[^\]]*\]\s*/i, ' ').trim(); }
  function formHtml(fid, questions, action, place) {
    S.forms[fid] = { questions: questions, action: action };
    var many = questions.length > 1, done = 0;
    var qs = questions.map(function (q, i) {
      var d = draftOf(fid, i); if (isAnswered(d)) done++;
      var at = 'data-fid="' + esc(fid) + '" data-q="' + i + '"';
      var opts = (q.options || []).map(function (o, k) {
        var drops = dropsIn(o), rec = k === 0 && q.options.length > 1 && !q.noPick && !drops, fx = (q.effects || [])[k];
        return '<label class="qo"><input type="' + (q.multi ? 'checkbox' : 'radio') + '" name="' + place + esc(fid) + i + '" ' + at + ' data-qo="' + (k + 1) + '"' + (d.options.indexOf(k + 1) >= 0 ? ' checked' : '') + '><span>' + esc(optText(o)) + (rec ? ' <b class="rec">★ recommended</b>' : '') +
          (fx ? '<small>' + esc(fx) + '</small>' : '') + (drops ? '<small class="cut">⚠ Leaves out part of the ticket (' + esc(drops) + ')</small>' : '') + '</span></label>';
      }).join('');
      return '<div class="q" role="group" aria-label="' + esc(q.title || 'Question ' + (i + 1)) + '">' +
        '<div class="qh">' + (many ? (i + 1) + '. ' : '') + (q.title ? '<b>' + esc(q.title) + ':</b> ' : '') + longText(fid + '#' + i, q.question) + '</div>' +
        (q.why ? '<div class="muted">Why I ask: ' + esc(q.why) + '</div>' : '') + (q.multi ? '<div class="muted">You can choose more than one.</div>' : '') + opts +
        '<textarea rows="2" ' + at + ' data-qt="1" maxlength="4000" aria-label="' + (opts ? 'Your own answer or a note' : 'Your answer') + '" placeholder="' + (opts ? 'Your own answer, or a note to the choice above' : 'Your answer') + '"' + (d.decide ? ' disabled' : '') + '>' + esc(d.text) + '</textarea>' +
        (many ? '<label class="qo dec"><input type="checkbox" ' + at + ' data-qd="1"' + (d.decide ? ' checked' : '') + '><span>You decide</span></label>' : '') + '</div>';
    }).join('');
    return '<div class="qf" data-form="' + esc(fid) + '">' + qs + '<div class="row"><button class="btn sm primary" type="button" data-qsend="' + esc(fid) + '"' + (done < questions.length ? ' disabled' : '') + '>Send answer' + (many ? 's' : '') + '</button>' +
      '<button class="btn sm" type="button" data-qrest="' + esc(fid) + '"' + (many && done === questions.length ? ' hidden' : '') + '>' + (many ? 'You decide the rest' : 'You decide') + '</button>' +
      (place === 'n' ? '<button class="btn sm" type="button" data-qclose="' + esc(fid) + '">Close</button>' : '') +
      '<span class="muted" data-qcount>' + (many ? done + ' of ' + questions.length + ' answered' : '') + '</span></div></div>';
  }
  /** After a choice or a key press: only the buttons and the counter change, the form itself is not redrawn. */
  function formChanged(fid) {
    saveDrafts();
    var f = S.forms[fid]; if (!f) return;
    var done = f.questions.filter(function (q, i) { return isAnswered(draftOf(fid, i)); }).length, all = done === f.questions.length, many = f.questions.length > 1;
    Array.prototype.forEach.call(document.querySelectorAll('.qf'), function (el) {
      if (el.getAttribute('data-form') !== fid) return;
      el.querySelector('[data-qsend]').disabled = !all;
      el.querySelector('[data-qrest]').hidden = many && all;
      if (many) el.querySelector('[data-qcount]').textContent = done + ' of ' + f.questions.length + ' answered';
      Array.prototype.forEach.call(el.querySelectorAll('[data-qo],[data-qd],[data-qt]'), function (x) {
        var d = draftOf(fid, Number(x.getAttribute('data-q')));
        if (x.hasAttribute('data-qo')) x.checked = d.options.indexOf(Number(x.getAttribute('data-qo'))) >= 0;
        else if (x.hasAttribute('data-qd')) x.checked = d.decide;
        else x.disabled = d.decide;
      });
    });
  }
  function sendForm(fid, rest, btn) {
    var f = S.forms[fid]; if (!f) return;
    var answers = f.questions.map(function (q, i) {
      var d = draftOf(fid, i);
      if (d.decide || (rest && (f.questions.length === 1 || !isAnswered(d)))) return { decide: true };
      return { options: d.options, text: d.text.trim() };
    });
    btn.disabled = true;
    var ticket = S.drawerId || '';
    api('POST', f.action.path, Object.assign({}, f.action.body, { answers: answers })).then(function (r) {
      var ok = r.ok !== false;
      if (ok) { delete S.drafts[fid]; delete S.formOpen[fid]; delete S.forms[fid]; saveDrafts(); }
      if (ticket) S.note[ticket] = { ok: ok, text: stripMd(r.message || (ok ? 'Your answer was sent.' : 'That did not work.')) };
      toast(stripMd(r.message || (ok ? 'Sent.' : 'That did not work.')));
      if (!ok) btn.disabled = false;
      if (ok && S.drawer) S.drawer.asks = (S.drawer.asks || []).filter(function (a) { return formId(a.id, a.action) !== fid; });
      render(); if (S.drawerId) { drawDrawer(); loadDrawer(S.drawerId, true); }
      scheduleRefresh(150);
    }).catch(function (x) { toast(x.message); btn.disabled = false; });
  }
  document.addEventListener('input', function (e) {
    var el = e.target; if (!el.getAttribute) return;
    if (el.hasAttribute('data-qt')) { var fid = el.getAttribute('data-fid'); draftOf(fid, Number(el.getAttribute('data-q'))).text = el.value; formChanged(fid); }
    if (el.hasAttribute('data-asktext')) { S.drafts[el.getAttribute('data-asktext')] = el.value; saveDrafts(); }
  });
  document.addEventListener('change', function (e) {
    var el = e.target, fid = el.getAttribute && el.getAttribute('data-fid'); if (!fid || el.hasAttribute('data-qt')) return;
    var d = draftOf(fid, Number(el.getAttribute('data-q'))), n = Number(el.getAttribute('data-qo'));
    if (el.hasAttribute('data-qd')) { d.decide = el.checked; if (d.decide) d.options = []; }
    else { d.decide = false; d.options = el.type === 'radio' ? [n] : el.checked ? d.options.concat([n]) : d.options.filter(function (x) { return x !== n; }); }
    formChanged(fid);
  });
  document.addEventListener('click', function (e) {
    var el = e.target; if (!el.closest) return;
    // a second click on a chosen option takes the choice back
    if (el.type === 'radio' && el.hasAttribute('data-qo')) { var rf = el.getAttribute('data-fid'), rd = draftOf(rf, Number(el.getAttribute('data-q'))); if (rd.options[0] === Number(el.getAttribute('data-qo'))) { rd.options = []; formChanged(rf); } return; }
    var send = el.closest('[data-qsend]'); if (send) { sendForm(send.getAttribute('data-qsend'), false, send); return; }
    var rest = el.closest('[data-qrest]'); if (rest) { sendForm(rest.getAttribute('data-qrest'), true, rest); return; }
    var close = el.closest('[data-qclose]'); if (close) { delete S.formOpen[close.getAttribute('data-qclose')]; render(); }
  });
  /** Is the person typing inside this part of the page (or holding the mouse on it)? Then it is not redrawn now. */
  var pressed = false;
  document.addEventListener('pointerdown', function () { pressed = true; }, true);
  ['pointerup', 'pointercancel'].forEach(function (k) { document.addEventListener(k, function () { setTimeout(function () { pressed = false; redrawLate(); }, 50); }, true); });
  function redrawLate() { if (S.stale) softRender(); if (S.drawerStale) drawDrawer(); }
  function busyIn(sel) {
    var a = document.activeElement, box = $(sel); if (!box) return false;
    return pressed || !!(a && box.contains(a) && /^(TEXTAREA|SELECT)$/.test(a.tagName)) || !!(a && box.contains(a) && a.tagName === 'INPUT' && /^(text|search)$/.test(a.type));
  }
  document.addEventListener('focusout', function () {
    setTimeout(redrawLate, 400);
  });
  /** Redraw, then put the keyboard back where it was. */
  function keepFocus(draw) {
    var a = document.activeElement, sel = '';
    if (a && a.getAttribute && (a.getAttribute('data-fid') || a.getAttribute('data-k'))) sel = ['data-fid', 'data-q', 'data-qo', 'data-qd', 'data-qt', 'name', 'data-k', 'data-kid'].concat(a.type === 'radio' ? ['value'] : []).filter(function (k) { return a.hasAttribute(k); }).map(function (k) { return '[' + k + '="' + CSS.escape(a.getAttribute(k)) + '"]'; }).join('');
    var root = a && a.closest && a.closest('#drawer') ? '#drawer ' : '#view ';
    draw();
    if (sel && document.activeElement !== a) { var b = $(root + sel); if (b) b.focus({ preventScroll: true }); }
  }

  function needsHtml() {
    var list = needs();
    if (!list.length) return '<div class="needs"><div class="empty">Nothing needs you right now. Agents will ask here and in Teams.</div></div>';
    return '<div class="needs">' + list.map(function (n) {
      var icon = n.kind === 'question' ? 'ask' : n.kind === 'start' ? 'play' : n.kind === 'problem' ? 'warn' : n.kind === 'rule' ? 'book' : 'check';
      var opts = (n.options || []).map(function (o, i) {
        return '<button class="opt ' + (i === n.recommended ? 'rec' : '') + '" type="button" data-need="' + esc(n.id) + '" data-i="' + i + '">' + esc(o.label) + (i === n.recommended && n.kind === 'question' ? ' (recommended)' : '') + '</button>';
      }).join('');
      if (n.freeText) opts += '<button class="opt" type="button" data-need="' + esc(n.id) + '" data-i="free">' + (n.options && n.options.length ? 'Something else' : 'Answer') + '</button>';
      // questions: one form for all of them (3.11) – the same form as in the opened ticket
      var fid = n.answerAll && n.questions && n.questions.length ? formId(n.taskId, n.answerAll) : '';
      if (fid) {
        var rich = n.questions.length > 1 || n.questions[0].multi || (n.questions[0].effects || []).length;
        opts = (n.options || []).map(function (o, i) {
          var k = o.body && o.body.action;
          if (k === 'answer' || (k === 'option' && rich)) return '';
          return '<button class="opt ' + (i === n.recommended ? 'rec' : '') + '" type="button" data-need="' + esc(n.id) + '" data-i="' + i + '">' + esc(optText(o.label)) + (i === n.recommended ? ' (recommended)' : '') + '</button>';
        }).join('');
        var go = '<button class="opt ' + (rich || !n.questions[0].options.length ? 'rec' : '') + '" type="button" data-need="' + esc(n.id) + '" data-i="qs">' + (n.questions.length > 1 ? 'Answer the ' + n.questions.length + ' questions' : rich ? 'See the ' + n.questions[0].options.length + ' options' : 'Write an answer') + '</button>';
        opts = rich ? go + opts : opts + go;
      }
      var open = fid && S.formOpen[fid];
      var qlist = !open && n.questions && n.questions.length > 1 ? '<ol class="qlist">' + n.questions.map(function (q, i) { return '<li>' + longText(n.id + '#' + i, q.question) + '</li>'; }).join('') + '</ol>' : '';
      return '<div class="need" data-need-row="' + esc(n.id) + '"><div class="ic">' + svg(icon, 18) + '</div>' +
        '<div style="min-width:0"><div class="t">' + (n.taskId ? '<button class="link mono" type="button" data-open="' + esc(n.taskId) + '">' + esc(n.ref) + '</button>' : '<span class="mono">' + esc(n.ref) + '</span>') + ' · ' + longText(n.id, n.title) + '</div><div class="d">' + esc(n.detail) + '</div>' + qlist + '</div>' +
        (open ? formHtml(fid, n.questions, n.answerAll, 'n') : '<div class="acts">' + opts + '</div>') + '</div>';
    }).join('') + '</div>';
  }

  function agentCard(w) {
    var col = colorFor(w.agent || w.agentLabel);
    return '<button class="agent" type="button" data-open="' + esc(w.taskId) + '">' +
      '<div class="hd"><div class="av" style="background:' + col + '1f;color:' + col + '">' + esc(abbr(w.agentLabel)) + '</div><div style="min-width:0"><div class="who">' + esc(w.agentLabel) + '</div><div class="on"><span class="mono">' + esc(w.ref) + '</span> · ' + esc(w.repo) + '</div></div>' + (w.tier ? '<span class="tier">' + esc(w.tier) + '</span>' : '') + '</div>' +
      '<div class="doing">' + esc(w.line) + '</div>' +
      '<div class="bar"><i style="width:' + (Number(w.progress) || 0) + '%"></i></div>' +
      '<div class="ft"><span><span class="dot work pulse"></span>working</span><span class="num">' + (w.minutes || 0) + ' min</span><span class="num">' + ktok(w.tokens) + ' tokens</span></div></button>';
  }
  function workingHtml() {
    var w = S.data.working || [];
    return w.length ? '<div class="agents">' + w.map(agentCard).join('') + '</div>' : '<div class="empty">No agent is working right now.</div>';
  }

  function cardHtml(t) {
    var multi = t.parts && t.parts.length > 1;
    var showBars = multi || (t.stage !== 'done' && t.stage !== 'waiting');
    return '<button class="card s-' + esc(t.tone) + '" type="button" data-open="' + esc(t.id) + '">' +
      '<div class="r1"><span class="ref">' + esc(t.ref) + '</span><span class="chip ' + esc(t.tone) + '">' + esc(t.label) + '</span>' + (t.asks ? '<span class="chip you">Question for you</span>' : '') + (t.size ? '<span class="tier sz">' + esc(t.size) + '</span>' : '') + '</div>' +
      '<div class="ttl">' + esc(t.title) + '</div>' +
      (t.jiraStatus ? '<div class="now">Jira: ' + esc(t.jiraStatus) + '</div>' : '') +
      (t.stage !== 'done' ?'<div class="now">' + esc(t.now) + '</div>' : '') +
      (showBars ? '<div class="repos">' + t.parts.map(function (p) { return '<div class="repo ' + (p.pct >= 100 ? 'done' : '') + '"><span title="' + esc(p.repo) + '">' + esc(p.repo) + '</span><div class="bar"><i style="width:' + p.pct + '%"></i></div><span class="num">' + p.pct + '%</span></div>'; }).join('') + '</div>' : '') +
      (t.prs && t.prs.length ? '<div class="now">' + svg('pr', 13) + ' PR ' + esc(t.prs.map(function (p) { return p.label; }).join(', ')) + '</div>' : '') +
      '</button>';
  }
  function boardHtml(filtered) {
    return '<div class="board-scroll"><div class="board" id="board">' + S.data.board.stages.map(function (s) {
      var items = filtered ? s.items.filter(cardInFilter) : s.items;
      return '<div class="lane"><h3><span>' + esc(s.label) + '</span><span class="num">' + items.length + '</span></h3>' + (items.map(cardHtml).join('') || '<div class="none">Empty</div>') + '</div>';
    }).join('') + '</div></div>';
  }

  // ------------------------------------------------------------------ dashboard v2: sprints, epics, batches (filters kept per browser)
  S.filter = { sprint: '', epic: '', repo: '' };
  try { var sf = JSON.parse(store('aiw-filter') || '{}') || {}; ['sprint', 'epic', 'repo'].forEach(function (k) { if (typeof sf[k] === 'string') S.filter[k] = sf[k]; }); } catch (e) { /* none saved */ }
  function scopeWanted() { return S.filter.sprint || S.filter.epic || ''; }
  function cardInFilter(t) {
    if (S.filter.repo && !(t.parts || []).some(function (p) { return p.repo === S.filter.repo; })) return false;
    var w = scopeWanted(); return !w || (t.scope && (t.scope.id === w || t.scope.ref === w));
  }
  function filtersHtml() {
    var f = (S.data && S.data.filters) || { sprints: [], epics: [], batches: [], repos: [] };
    function sel(key, label, opts) {
      return '<label style="display:flex;gap:6px;align-items:center;font-size:13px"><span class="muted">' + esc(label) + '</span><select data-filter="' + key + '" style="font:inherit;padding:4px 6px;border-radius:8px;border:1px solid currentColor;background:transparent;color:inherit;max-width:220px">' +
        '<option value="">All</option>' + opts.map(function (o) { var v = o.id || o; return '<option value="' + esc(v) + '"' + (S.filter[key] === v ? ' selected' : '') + '>' + esc(o.title ? o.ref + ' – ' + o.title : o) + '</option>'; }).join('') + '</select></label>';
    }
    var any = S.filter.sprint || S.filter.epic || S.filter.repo;
    return '<div class="banner" style="flex-wrap:wrap;gap:12px">' + svg('tree') + sel('sprint', 'Sprint', f.sprints) + sel('epic', 'Epic', f.epics.concat(f.batches)) + sel('repo', 'Repository', f.repos) +
      (any ? '<button class="link" type="button" data-clearfilter="1">Clear</button>' : '') + '</div>';
  }
  function miniCard(c) {
    var open = c.id ? ' data-open="' + esc(c.id) + '"' : '';
    return '<' + (c.id ? 'button type="button"' : 'div') + ' class="card s-' + esc(c.tone) + '"' + open + ' style="text-align:left;width:100%">' +
      '<div class="r1"><span class="ref">' + esc(c.ref) + '</span><span class="chip ' + esc(c.tone) + '">' + esc(c.label) + '</span></div>' +
      '<div class="ttl">' + esc(c.title) + '</div>' +
      '<div class="now">' + esc(c.repo) + (c.pr ? ' · ' + svg('pr', 12) + ' ' + esc(c.pr) : '') + (c.merge ? ' · merge ' + esc(c.merge) : '') + '</div>' +
      (c.stackedOn ? '<div class="now">Stacked on ' + esc(c.stackedOn) + '</div>' : '') +
      '</' + (c.id ? 'button' : 'div') + '>';
  }
  function scopeHtml(s) {
    var arrows = (s.edges || []).filter(function (e) { return e.type !== 'stacks_on'; }).map(function (e) {
      return '<li><span class="mono">' + esc(e.from) + '</span> ' + (e.type === 'same_area' ? '↔ same files as' : '→ needs') + ' <span class="mono">' + esc(e.to) + '</span></li>';
    }).join('');
    return '<section class="col" style="gap:10px"><div class="sec-h"><h2>' + esc(s.levelLabel) + ' <span class="mono muted">' + esc(s.ref) + '</span> · ' + esc(s.title) + '</h2>' +
      '<span class="chip ' + esc(s.tone) + '">' + esc(s.label) + '</span><span class="sp"></span>' +
      '<p class="num">' + s.done + '/' + s.total + ' done · ' + ktok(s.tokens) + ' tokens' + (s.cost ? ' · $' + Number(s.cost).toFixed(2) : '') + '</p>' +
      (s.id ? '<button class="link" type="button" data-open="' + esc(s.id) + '">Details</button>' : '') + '</div>' +
      '<div class="bar" aria-label="' + s.pct + '% done"><i style="width:' + s.pct + '%"></i></div>' +
      (s.warnings ? '<div class="error-bar">Something was merged out of order. See the merge order below.</div>' : '') +
      (s.waves.length ? '<div class="board-scroll"><div class="board">' + s.waves.map(function (w) {
        return '<div class="lane"><h3><span>Wave ' + w.n + '</span><span class="num">' + w.items.length + '</span></h3>' + w.items.map(miniCard).join('') + '</div>';
      }).join('') + '</div></div>' : '<div class="empty">' + esc(s.now || 'Planning…') + '</div>') +
      '<div class="grid"><div class="col">' +
      (s.mergeOrder.length ? '<div><div class="lbl">Merge order</div><ol class="tl">' + s.mergeOrder.map(function (m) {
        return '<li class="' + (m.tone === 'ok' ? 'done' : m.tone === 'bad' ? 'bad' : 'todo') + '"><span class="m">' + (m.tone === 'ok' ? '✓' : m.n) + '</span><div><div class="st"><span class="mono">' + esc(m.ref) + '</span>' + (m.pr ? ' ' + esc(m.pr) : '') + '</div><div class="who">' + esc(m.label) + (m.stackedOn ? ' · stacked on ' + esc(m.stackedOn) : '') + '</div></div></li>';
      }).join('') + '</ol></div>' : '') +
      '</div><div class="col">' +
      (s.stacked.length ? '<div><div class="lbl">Stacked PRs</div><ul class="feed">' + s.stacked.map(function (x) {
        return '<li><span class="mono">' + esc(x.ref) + '</span>' + (x.pr ? ' ' + esc(x.pr) : '') + ' is built on <span class="mono">' + esc(x.on) + '</span>' + (x.onPr ? ' ' + esc(x.onPr) : '') + ' (' + esc(x.branch) + '). It moves to the base branch after that merges.</li>';
      }).join('') + '</ul></div>' : '') +
      (arrows ? '<div><div class="lbl">Dependencies</div><ul class="feed">' + arrows + '</ul></div>' : '') +
      '<div class="muted" style="font-size:13px">Repositories: ' + esc((s.repos || []).join(', ') || '–') + '</div>' +
      '</div></div></section>';
  }
  function scopesView() {
    var w = scopeWanted(), r = S.filter.repo;
    var list = (S.data.scopes || []).filter(function (s) { return (!w || s.id === w || s.ref === w) && (!r || (s.repos || []).indexOf(r) >= 0); });
    return '<div class="col">' + filtersHtml() +
      (list.length ? list.map(scopeHtml).join('') : '<div class="empty">No sprint, epic or batch is running. Ask in Teams, for example "build sprint 14" or "do KAN-45, KAN-47 and KAN-48".</div>') + '</div>';
  }
  function depsHtml(dp) {
    if (!dp) return '';
    function row(arrow, x) { return '<li><span>' + arrow + '</span> <button class="link mono" type="button" data-open="' + esc(x.id) + '">' + esc(x.ref) + '</button>' + (x.pr ? ' ' + esc(x.pr) : '') + ' <span class="muted">' + esc(x.label) + (x.type === 'stacks_on' ? ' · stacked' : '') + '</span></li>'; }
    var items = (dp.needs || []).map(function (x) { return row('← needs', x); }).concat((dp.neededBy || []).map(function (x) { return row('→ needed by', x); })).concat((dp.sameArea || []).map(function (x) { return row('↔ same files', x); }));
    return '<div><div class="lbl">Dependencies</div>' +
      (dp.scope ? '<div class="sub">Part of <button class="link mono" type="button" data-open="' + esc(dp.scope.id) + '">' + esc(dp.scope.ref) + '</button> ' + esc(dp.scope.title) + (dp.scope.wave ? ' · wave ' + dp.scope.wave : '') + '</div>' : '') +
      (dp.mergeNote ? '<div class="sub">' + esc(dp.mergeNote) + '</div>' : '') +
      (dp.stackedOn ? '<div class="sub">Built on ' + esc(dp.stackedOn.ref) + (dp.stackedOn.pr ? ' ' + esc(dp.stackedOn.pr) : '') + ' (' + esc(dp.stackedOn.branch) + ')</div>' : '') +
      (items.length ? '<ul class="feed">' + items.join('') + '</ul>' : '') + '</div>';
  }
  document.addEventListener('change', function (e) {
    var el = e.target.closest && e.target.closest('[data-filter]'); if (!el) return;
    var k = el.getAttribute('data-filter'); S.filter[k] = el.value;
    if (k === 'sprint' && el.value) S.filter.epic = ''; if (k === 'epic' && el.value) S.filter.sprint = '';
    store('aiw-filter', JSON.stringify(S.filter)); render();
  });

  // 3.10.2: tickets people finished (or are finishing) outside the plugin – never in "Needs you" or on the board
  function outsideHtml() {
    var list = S.data.outside || [];
    if (!list.length) return '';
    return '<section id="outsideSec"><div class="sec-h"><h2>Handled outside AIW</h2><p>Found in Jira and GitHub. Nothing is asked or built for these.</p></div><div class="needs calm">' + list.map(function (o) {
      var prs = (o.prs || []).map(function (p) {
        var name = String(p.repo).split('/').pop() + ' #' + p.number, u = safeUrl(p.url);
        return (u ? '<a href="' + esc(u) + '" target="_blank" rel="noopener">' + esc(name) + '</a>' : esc(name)) + ' <span class="muted">' + esc(p.state) + '</span>';
      }).join(' · ');
      return '<div class="need outside"><div class="ic">' + svg(o.status === 'done' ? 'check' : 'pr', 18) + '</div>' +
        '<div style="min-width:0"><div class="t"><button class="link mono" type="button" data-open="' + esc(o.id) + '">' + esc(o.ref) + '</button> · ' + esc(o.title) + ' <span class="chip ' + (o.status === 'done' ? 'ok' : 'wait') + '">' + esc(o.label) + '</span></div>' +
        '<div class="d">' + esc(o.why) + (o.jira ? ' Jira: ' + esc(o.jira) + '.' : '') + '</div>' + (prs ? '<div class="d">' + prs + '</div>' : '') + '</div>' +
        '<div class="acts"><button class="opt" type="button" data-outside="' + esc(o.id) + '">Continue in AIW</button></div></div>';
    }).join('') + '</div></section>';
  }

  function feedHtml() {
    var f = S.data.feed || [];
    return '<section class="panel" id="feedPanel"><div class="panel-h"><h2>Activity</h2><span class="sp"></span><span class="live' + (S.live ? '' : ' off') + '"><span class="dot ok pulse"></span><span>' + (S.live ? 'Live' : 'Reconnecting') + '</span></span></div>' +
      (f.length ? '<ul class="feed" id="feed">' + f.map(function (x) {
        var html = '<li class="' + (x.fresh ? 'new' : '') + '"><time>' + esc(hhmm(x.at)) + '</time><span class="dot ' + esc(x.tone) + '"></span><span>' + esc(x.text) + (x.self ? '<span class="self">answered itself</span>' : '') + '</span></li>';
        x.fresh = false; return html;
      }).join('') + '</ul>' : '<div class="empty">Nothing has happened yet today.</div>') + '</section>';
  }

  function jobsHtml(full) {
    var all = S.data.timers || [], rows = full ? all : all.slice(0, 4);
    return '<section class="panel" id="jobsPanel"><div class="panel-h"><h2>Running in the background</h2><span class="sp"></span>' + (full || all.length <= 4 ? '' : '<button class="link" type="button" data-go="background">See all</button>') + '</div>' +
      (rows.length ? '<div class="tbl"><table><tr><th>Job</th><th>How often</th><th>Last run</th><th>Next</th><th></th></tr>' + rows.map(function (j) {
        return '<tr><td><b>' + esc(j.name) + '</b><span class="sub">' + esc(j.error ? j.error : j.detail) + '</span></td><td>' + esc(j.every) + '</td><td class="num">' + esc(ago(j.lastRun)) + '</td><td class="num">' + esc(j.nextRun ? inT(j.nextRun) : '–') + '</td><td><span class="chip ' + esc(j.tone) + '">' + esc(j.label) + '</span></td></tr>';
      }).join('') + '</table></div>' : '<div class="empty">No background jobs have run yet.</div>') + '</section>';
  }

  function connsHtml() {
    return '<div class="conns" id="conns">' + (S.data.connections || []).map(function (c) {
      var lg = LOGO[c.provider] || ['#5D6575', c.name[0]];
      var cls = c.tone === 'you' ? 'warn' : c.label === 'Not connected' ? 'off' : '';
      var info = [['Account', c.account], ['Used for', c.usedFor], ['How', c.detail], ['Checked', c.checked ? ago(c.checked) : '']].filter(function (x) { return x[1]; });
      var act = '';
      if (c.action && c.action.href) act = '<a class="btn sm ' + (c.tone === 'you' || c.tone === 'bad' ? 'you' : '') + '" href="' + esc(c.action.href + '?t=' + encodeURIComponent(TOKEN)) + '">' + esc(c.action.label) + '</a>';
      else if (c.action && c.action.hint) act = '<div class="hint">' + esc(c.action.hint) + '</div>';
      return '<div class="conn ' + cls + '"><div class="hd"><div class="logo" style="background:' + lg[0] + '">' + esc(lg[1]) + '</div><div class="name">' + esc(c.name) + '</div><span class="chip ' + esc(c.tone) + '">' + esc(c.label) + '</span></div>' +
        '<dl>' + info.map(function (x) { return '<dt>' + esc(x[0]) + '</dt><dd>' + esc(x[1]) + '</dd>'; }).join('') + '</dl>' + act + '</div>';
    }).join('') + '</div>';
  }

  function ticketsTable() {
    var all = []; S.data.board.stages.forEach(function (s) { s.items.filter(cardInFilter).forEach(function (t) { all.push([s.label, t]); }); });
    if (!all.length) return '<section class="panel"><div class="panel-h"><h2>All tickets</h2></div><div class="empty">No tickets yet.</div></section>';
    return '<section class="panel"><div class="panel-h"><h2>All tickets</h2></div><div class="tbl"><table><tr><th>Ticket</th><th>Stage</th><th>Status</th><th>Repos</th><th>Tokens</th><th>Cost</th><th>PR</th></tr>' +
      all.map(function (x) { var t = x[1]; return '<tr data-open="' + esc(t.id) + '"><td><span class="mono">' + esc(t.ref) + '</span><span class="sub">' + esc(t.title) + '</span></td><td>' + esc(x[0]) + '</td><td><span class="chip ' + esc(t.tone) + '">' + esc(t.label) + '</span></td><td>' + esc(t.parts.map(function (p) { return p.repo; }).join(' + ')) + '</td><td class="num">' + (t.tokens ? ktok(t.tokens) : '–') + '</td><td class="num">' + (t.cost ? '$' + Number(t.cost).toFixed(2) : '–') + '</td><td>' + esc(t.prs.map(function (p) { return p.label; }).join(', ')) + '</td></tr>'; }).join('') +
      '</table></div></section>';
  }

  function agentsView() {
    var a = S.agents;
    if (!a) { loadAgents(); return '<div class="empty">Loading…</div>'; }
    return '<div class="col"><div class="banner">' + svg('agents') + '<span><b>' + a.slots.total + (a.slots.cap && a.slots.cap !== a.slots.total ? ' of ' + a.slots.cap : '') + ' slots</b> for AI work right now' + (a.slots.limitedBy ? ' – limited by ' + esc(a.slots.limitedBy) : '') + '. Git-only jobs (bringing the base in, close-out, CI watching) do not use a slot. At most ' + a.slots.perRepo + ' builds per repository. Change the maximum with "use N slots".</span></div>' +
      '<section><div class="sec-h"><h2>Working now</h2><p>' + a.slots.used + ' of ' + a.slots.total + ' slots in use</p></div>' + (a.busy.length ? '<div class="agents">' + a.busy.map(agentCard).join('') + '</div>' : '<div class="empty">No agent is working right now.</div>') + '</section>' +
      '<section><div class="sec-h"><h2>Ready</h2><p>Start when a ticket needs them</p></div><div class="agents">' + a.ready.map(function (r) {
        var col = colorFor(r.agent);
        return '<div class="agent idle"><div class="hd"><div class="av" style="background:' + col + '1f;color:' + col + '">' + esc(abbr(r.label)) + '</div><div><div class="who">' + esc(r.label) + '</div><div class="on">Idle</div></div>' + (r.tier ? '<span class="tier">' + esc(r.tier) + '</span>' : '') + '</div><div class="doing muted">' + esc(r.what) + '</div></div>';
      }).join('') + '</div></section>' +
      '<section class="panel"><div class="panel-h"><h2>Queue</h2><span class="sp"></span><span class="muted" style="font-size:13px">Starts in this order when a slot frees</span></div>' +
      (a.queue.length ? '<div class="tbl"><table><tr><th>#</th><th>Ticket</th><th>Why it waits</th></tr>' + a.queue.map(function (q) {
        return '<tr data-open="' + esc(q.taskId) + '"><td>' + q.pos + '</td><td><span class="mono">' + esc(q.ref) + '</span><span class="sub">' + esc(q.title) + '</span></td><td><span class="chip ' + esc(q.tone) + '">' + esc(q.why) + '</span></td></tr>';
      }).join('') + '</table></div>' : '<div class="empty">Nothing is waiting.</div>') + '</section></div>';
  }

  function render() {
    renderNav();
    var d = S.data;
    $('#viewTitle').textContent = VIEWS.filter(function (v) { return v[0] === S.view; })[0][1];
    $('#clock').textContent = 'Updated ' + nowT();
    if (!d) return;
    $('#mockBadge').hidden = !d.service.mock;
    $('#pausedBar').hidden = !d.service.paused;
    $('#pauseBtn span').textContent = d.service.paused ? 'Resume new work' : 'Pause new work';
    $('#pauseBtnM').textContent = d.service.paused ? 'Resume' : 'Pause';
    // 21 Nov (Phase D): the auto-mode switch
    var auto = d.service.mode === 'auto';
    $('#modeBtn span').textContent = auto ? 'Auto mode: on' : 'Auto mode: off';
    $('#modeBtn').setAttribute('aria-pressed', auto ? 'true' : 'false');
    $('#modeBtnM').textContent = auto ? 'Auto: on' : 'Auto: off';
    $('#modeBadge').hidden = !auto;
    var V = $('#view'), y = window.scrollY;
    if (S.view === 'overview') {
      V.innerHTML = '<div class="col">' + strip() +
        '<div class="grid"><div class="col">' +
        '<section id="needsSec"><div class="sec-h"><h2>Needs you</h2><p>Decide here or reply in Teams. Both work.</p></div>' + needsHtml() + '</section>' +
        '<section id="agentsSec"><div class="sec-h"><h2>Working now</h2><p>Click a card to see the ticket.</p><span class="sp"></span><button class="link" type="button" data-go="agents">All agents</button></div>' + workingHtml() + '</section>' +
        '<section id="boardSec"><div class="sec-h"><h2>Ticket progress</h2><p>Each ticket moves left to right.</p></div>' + boardHtml() + '</section>' + outsideHtml() +
        '</div><div class="col">' + feedHtml() + jobsHtml(false) + '</div></div></div>';
    } else if (S.view === 'tickets') {
      V.innerHTML = '<div class="col"><div class="banner">' + svg('board') + '<span><b>Tip:</b> click any ticket to see every step, who did it, and what it cost.</span></div>' + filtersHtml() + boardHtml(true) + outsideHtml() + ticketsTable() + '</div>';
    } else if (S.view === 'scopes') {
      V.innerHTML = scopesView();
    } else if (S.view === 'agents') {
      V.innerHTML = agentsView();
    } else if (S.view === 'knowledge') {
      V.innerHTML = knowledgeHtml();
    } else if (S.view === 'background') {
      V.innerHTML = '<div class="col"><div class="banner">' + svg('clock') + '<span>These run by themselves. Most use <b>no AI at all</b>, so they cost nothing.</span></div>' + jobsHtml(true) + feedHtml() + '</div>';
    } else {
      V.innerHTML = '<div class="col"><div class="banner">' + svg('plug') + '<span>If a tool stops working you also get a short Teams message with a <b>Reconnect</b> link.</span></div>' + connsHtml() + '</div>';
    }
    window.scrollTo(0, y);
  }

  // ------------------------------------------------------------------ 3.11: Add knowledge
  // S.k = what the service knows; S.kf = what the person is choosing for an uploaded file (kept while the page redraws)
  S.k = null; S.kf = {}; S.kup = []; S.kopen = {}; var kTimer = null, kSeen = null;
  function loadKnowledge() {
    clearTimeout(kTimer);
    return api('GET', '/api/knowledge').then(function (k) {
      var ids = {}; k.docs.forEach(function (d) { ids[d.group + d.id + d.version] = 1; });
      k.docs.forEach(function (d) { d.fresh = !!kSeen && !kSeen[d.group + d.id + d.version]; }); kSeen = ids;
      S.k = k; S.kerr = ''; if (S.view === 'knowledge') softRender();
      if (S.view === 'knowledge' && k.items.some(function (i) { return i.state === 'reading' || i.state === 'waiting'; })) kTimer = setTimeout(loadKnowledge, 1500);
    }).catch(function (e) { S.kerr = e.message; if (S.view === 'knowledge') softRender(); });
  }
  function kGroup(key) { return S.k.groups.filter(function (g) { return g.key === key; })[0]; }
  function kDocsOf(key) { return S.k.docs.filter(function (d) { return d.group === key; }); }
  function kForm(i) {
    if (S.kf[i.id]) return S.kf[i.id];
    var doc = i.suggests && S.k.docs.filter(function (d) { return d.id === i.suggests; })[0];
    var g = doc ? doc.group : S.k.groups.length === 1 ? S.k.groups[0].key : '';
    // a new version of a private document starts as private; everything else is the person's choice
    return (S.kf[i.id] = { what: i.kind === 'transcript' ? 'transcript' : doc ? 'update' : 'new', group: g, replaces: doc ? doc.id : '', share: doc && doc.private ? 'no' : '', title: i.title });
  }
  function kReady(f) { return f.group && f.share && f.title.trim() && (f.what !== 'update' || f.replaces); }
  function kRadio(id, name, value, now, label, hint) {
    return '<label class="qo"><input type="radio" name="' + name + id + '" data-k="' + name + '" data-kid="' + esc(id) + '" value="' + value + '"' + (now === value ? ' checked' : '') + '><span>' + label + (hint ? '<small>' + hint + '</small>' : '') + '</span></label>';
  }
  function kChanges(i, f) {
    if (f.what !== 'update' || !f.replaces || !f.group) return '';
    var key = f.group + '|' + f.replaces;
    if (f.chKey !== key) {
      f.chKey = key; f.ch = null;
      api('GET', '/api/knowledge/items/' + i.id + '/changes?group=' + encodeURIComponent(f.group) + '&replaces=' + encodeURIComponent(f.replaces)).then(function (c) { if (f.chKey === key) f.ch = c; softRender(); }).catch(function (e) { if (f.chKey === key) f.ch = { error: e.message }; softRender(); });
    }
    if (!f.ch) return '<div class="muted">Comparing with the version in use…</div>';
    if (f.ch.error) return '<div class="muted">' + esc(f.ch.error) + '</div>';
    if (f.ch.same) return '<div class="muted">The text is the same as in ' + esc(f.ch.from) + '.</div>';
    var n = function (w) { return f.ch.changes.filter(function (c) { return c.what === w; }).length; };
    return '<details class="kch" data-more="ch' + esc(i.id) + '"' + (S.moreOpen['ch' + i.id] ? ' open' : '') + '><summary>What changes against ' + esc(f.ch.from) + ': ' + n('added') + ' new, ' + n('changed') + ' changed, ' + n('removed') + ' removed</summary><ul>' +
      f.ch.changes.map(function (c) { return '<li class="' + c.what + '"><b>' + ({ added: 'New', changed: 'Changed', removed: 'Removed' })[c.what] + ': ' + esc(c.key) + '</b>' + (c.old ? '<div class="old">' + esc(c.old.slice(0, 500)) + '</div>' : '') + (c['new'] ? '<div class="now2">' + esc(c['new'].slice(0, 500)) + '</div>' : '') + '</li>'; }).join('') + '</ul></details>';
  }
  function kPreview(i) {
    var f = kForm(i), docs = f.group ? kDocsOf(f.group) : [], at = 'data-kid="' + esc(i.id) + '"';
    var sel = function (k, now, opts, empty) { return '<select data-k="' + k + '" ' + at + '><option value="">' + empty + '</option>' + opts.map(function (o) { return '<option value="' + esc(o[0]) + '"' + (o[0] === now ? ' selected' : '') + '>' + esc(o[1]) + '</option>'; }).join('') + '</select>'; };
    return '<div class="kcard new"><div class="khead"><b>' + esc(i.name) + '</b><span class="muted">' + (i.chars < 1000 ? i.chars : Math.round(i.chars / 1000) + 'k') + ' characters' + (i.sections.length > 1 ? ' · ' + i.sections.length + ' sections' : '') + '</span></div>' +
      (i.truncated && f.what !== 'transcript' ? '<div class="sent no">This document is very long. Only its first 400,000 characters are used.</div>' : '') +
      '<fieldset><legend>What is it?</legend>' + kRadio(i.id, 'what', 'new', f.what, 'A new document', 'PRD, specification, guideline…') + kRadio(i.id, 'what', 'update', f.what, 'A new version of a document', 'Replaces the older one; the older one stays in its history') + kRadio(i.id, 'what', 'transcript', f.what, 'A call transcript', 'Only decisions, requirements and open points are kept as short notes') + '</fieldset>' +
      (S.k.groups.length > 1 || !f.group ? '<label class="kl"><span>Project</span>' + sel('group', f.group, S.k.groups.map(function (g) { return [g.key, g.label + (g.projects.length > 1 ? ' (' + g.projects.join(' + ') + ')' : '')]; }), 'Choose a project') + '</label>' : '') +
      (f.what === 'update' ? '<label class="kl"><span>Which one does it replace?</span>' + (f.group && !docs.length ? '<span class="muted">This project has no document yet. Choose "A new document".</span>' : sel('replaces', f.replaces, docs.map(function (d) { return [d.id, d.title + ' (version ' + d.version + ')']; }), 'Choose the older document')) + '</label>' : '') + kChanges(i, f) +
      '<label class="kl"><span>Name</span><input type="text" data-k="title" ' + at + ' maxlength="150" value="' + esc(f.title) + '"></label>' +
      '<fieldset><legend>Who can use it?</legend>' + kRadio(i.id, 'share', 'yes', f.share, 'Share with team', f.what === 'transcript' ? 'The notes go to the shared brain; the full transcript stays on this computer' : 'Goes to the shared brain, and is written into the project folder (.ai-workforce/knowledge/docs, not committed)') + kRadio(i.id, 'share', 'no', f.share, 'Only this computer', 'Never sent to the shared brain. Claude still reads it for your tickets') + '</fieldset>' +
      '<div class="row"><button class="btn primary" type="button" data-kgo="' + esc(i.id) + '"' + (kReady(f) ? '' : ' disabled') + '>Add it</button><button class="btn" type="button" data-kdrop="' + esc(i.id) + '">Cancel</button><span class="muted" data-khint>' + (kReady(f) ? '' : esc(kMissing(f))) + '</span></div></div>';
  }
  function kMissing(f) { return !f.group ? 'Choose a project.' : f.what === 'update' && !f.replaces ? 'Choose the document it replaces.' : !f.title.trim() ? 'Give it a name.' : 'Choose who can use it.'; }
  function kItem(i) {
    if (i.state === 'preview') return kPreview(i);
    var at = i.state === 'saved' ? 3 : i.state === 'reading' ? 1 : i.state === 'waiting' ? 0 : 1;
    var steps = ['Uploaded', 'Reading', 'Saved'].map(function (x, n) { return '<li class="' + (i.state === 'failed' && n === 1 ? 'bad' : n < at || (n === 0) ? 'ok' : n === at ? 'cur' : '') + '"><i></i>' + (i.state === 'failed' && n === 1 ? 'Stopped' : x) + '</li>'; }).join('');
    return '<div class="kcard' + (i.state === 'failed' ? ' failed' : '') + '"><div class="khead"><b>' + esc(i.title) + '</b><span class="muted">' + (i.kind === 'transcript' ? 'Call transcript' : 'Document') + ' · ' + (i.share ? 'shared with team' : 'only this computer') + ' · ' + esc(ago(i.finished || i.at)) + '</span></div>' +
      '<ol class="ksteps">' + steps + '</ol><div class="' + (i.state === 'failed' ? 'kerr' : 'muted') + '" role="status">' + esc(i.error || i.result || i.step || '') + (i.of > 1 ? ' (part ' + (i.done + 1) + ' of ' + i.of + ')' : '') + '</div>' +
      (i.state === 'failed' ? '<div class="row"><button class="btn sm primary" type="button" data-kretry="' + esc(i.id) + '">Try again</button><button class="btn sm" type="button" data-kdrop="' + esc(i.id) + '">Remove</button></div>' : i.state === 'saved' ? '<div class="row"><button class="btn sm" type="button" data-kdrop="' + esc(i.id) + '">Hide</button></div>' : '') + '</div>';
  }
  function kDoc(d) {
    var at = 'data-kg="' + esc(d.group) + '" data-kd="' + esc(d.id) + '"';
    return '<div class="kdoc' + (d.fresh ? ' fresh' : '') + '"><div class="khead"><b>' + esc(d.title) + '</b><span class="chip ok">In use</span><span class="chip ' + (d.private ? 'wait' : 'work') + '">' + (d.private ? 'Only this computer' : 'Shared with team') + '</span><span class="muted">Version ' + d.version + '</span></div>' +
      '<div class="muted">' + esc([d.source && d.source !== 'shared brain' ? 'From ' + d.source : d.source ? 'From your team' : '', d.added ? 'added ' + new Date(d.added).toLocaleDateString() : '', d.by ? 'by ' + d.by : '', 'used for ' + d.projects.join(' + ')].filter(Boolean).join(' · ')) + '</div>' +
      d.paths.map(function (p) { return '<div class="kpath"><code>' + esc(p) + '</code><button class="link" type="button" data-kcopy="' + esc(p) + '">Copy path</button></div>'; }).join('') +
      '<div class="row"><button class="btn sm" type="button" data-kact="open" ' + at + '>Open</button><button class="btn sm" type="button" data-kact="update" ' + at + '>Update</button><button class="btn sm" type="button" data-kact="versions" ' + at + '>Versions (' + d.versions + ')</button><button class="btn sm" type="button" data-kact="remove" ' + at + '>Remove</button></div></div>';
  }
  function knowledgeHtml() {
    if (S.kerr) return '<div class="empty">' + esc(S.kerr) + '</div>';
    if (!S.k) { return '<div class="empty">Loading…</div>'; }
    if (!S.k.groups.length) return '<div class="empty">Add a project first (/ai-workforce:aiw-project), then its documents.</div>';
    var up = S.kup.map(function (u) { return '<div class="kcard"><div class="khead"><b>' + esc(u.name) + '</b><span class="muted">' + (u.error ? '' : u.pct < 100 ? 'Uploading ' + u.pct + '%' : 'Checking the file…') + '</span></div>' + (u.error ? '<div class="kerr" role="alert">' + esc(u.error) + '</div><div class="row"><button class="btn sm" type="button" data-kupx="' + u.id + '">Close</button></div>' : '<div class="bar"><i style="width:' + u.pct + '%"></i></div>') + '</div>'; }).join('');
    var its = S.k.items, multi = S.k.groups.length > 1;
    return '<div class="col">' +
      '<section><div class="sec-h"><h2>Add a document or a call</h2><p>AI Workforce uses it in every ticket of the project.</p></div>' +
      '<div class="kdrop" id="kdrop"><div class="kico">' + svg('book', 26) + '</div><div><b>Drop files here</b><div class="muted">PRD, specification, notes: ' + esc(S.k.types.join(' ')) + ' · up to 30 MB</div></div><div class="row"><button class="btn primary" type="button" data-kpick="1">Choose files</button><button class="btn" type="button" data-kpaste="1">Paste text</button></div></div>' +
      (S.kopen.paste ? '<div class="kcard"><label class="kl"><span>Name</span><input type="text" data-kpn="1" maxlength="100" value="' + esc(S.drafts.kpn || '') + '" placeholder="For example: Call with the client, 29 Dec"></label><textarea rows="8" data-kpt="1" aria-label="Text" placeholder="Paste the text here">' + esc(S.drafts.kpt || '') + '</textarea><div class="row"><button class="btn sm primary" type="button" data-kpasteok="1">Next</button><button class="btn sm" type="button" data-kpaste="1">Close</button></div></div>' : '') + up +
      its.filter(function (i) { return i.state !== 'saved'; }).map(kItem).join('') + '</section>' +
      (its.some(function (i) { return i.state === 'saved'; }) ? '<section><div class="sec-h"><h2>Recently added</h2></div>' + its.filter(function (i) { return i.state === 'saved'; }).slice(0, 6).map(kItem).join('') + '</section>' : '') +
      '<section><div class="sec-h"><h2>What AI Workforce uses</h2><p>These exact files are read for your tickets.</p></div>' + S.k.groups.map(function (g) {
        var docs = kDocsOf(g.key), src = S.k.sources.filter(function (x) { return x.group === g.key; }), old = S.k.removed.filter(function (x) { return x.group === g.key; });
        return (multi ? '<h3 class="kg">' + esc(g.label) + '</h3>' : '') + (docs.map(kDoc).join('') || '<div class="empty">No document yet.</div>') +
          (src.length ? '<div class="ksrc"><div class="lbl">Also read</div>' + src.map(function (x) { return '<div><b>' + esc(x.what) + '</b> <span>' + esc(x.name) + '</span> ' + (x.link && safeUrl(x.where) ? '<a href="' + esc(safeUrl(x.where)) + '" target="_blank" rel="noopener noreferrer">Open</a>' : '<code>' + esc(x.where) + '</code>') + '</div>'; }).join('') + '</div>' : '') +
          (old.length ? '<details class="kold" data-more="old' + esc(g.key) + '"' + (S.moreOpen['old' + g.key] ? ' open' : '') + '><summary>Not used any more (' + old.length + ')</summary>' + old.map(function (x) { return '<div class="kpath"><span>' + esc(x.title) + '</span><button class="link" type="button" data-kback="' + x.version + '" data-kg="' + esc(g.key) + '" data-kd="' + esc(x.id) + '">Use again</button></div>'; }).join('') + '</details>' : '');
      }).join('') + '</section></div>';
  }
  var upN = 0;
  function kUpload(file, name) {
    var u = { id: ++upN, name: name || file.name, pct: 0 }; S.kup.unshift(u); softRender();
    if (file.size > S.k.maxBytes) { u.error = 'The file is larger than 30 MB.'; softRender(); return Promise.resolve(false); }
    return new Promise(function (done) {
      var x = new XMLHttpRequest();                                 // fetch can not report how much was sent
      x.open('POST', '/api/knowledge/upload?name=' + encodeURIComponent(u.name)); x.setRequestHeader('X-AIW-Token', TOKEN); x.setRequestHeader('Content-Type', 'application/octet-stream');
      x.upload.onprogress = function (e) { if (e.lengthComputable) { u.pct = Math.round(e.loaded / e.total * 100); softRender(); } };
      x.onload = function () {
        var j = {}; try { j = JSON.parse(x.responseText); } catch (e) { /* shown below */ }
        if (x.status !== 200) { u.error = j.error || 'The upload did not work.'; softRender(); done(false); return; }
        S.kup = S.kup.filter(function (y) { return y !== u; });
        if (S.kfor) { S.kf[j.id] = { what: 'update', group: S.kfor.group, replaces: S.kfor.id, share: S.kfor.private ? 'no' : '', title: j.title }; S.kfor = null; }
        loadKnowledge(); done(true);
      };
      x.onerror = function () { u.error = 'The upload was cut off. Please try again.'; softRender(); done(false); };
      x.send(file);
    });
  }
  function kFiles(list) { Array.prototype.slice.call(list, 0, 10).forEach(function (f) { kUpload(f); }); }
  function kPick() { var i = document.createElement('input'); i.type = 'file'; i.accept = S.k.types.join(','); i.multiple = !S.kfor; i.addEventListener('change', function () { kFiles(i.files); }); i.addEventListener('cancel', function () { S.kfor = null; }); i.click(); }
  function kPost(path, body, btn) {
    if (btn) btn.disabled = true;
    return api('POST', path, body || {}).then(function (r) { if (r.message) toast(r.message); return loadKnowledge().then(function () { return true; }); }).catch(function (e) { toast(e.message); if (btn) btn.disabled = false; return false; });
  }
  function kShow(group, id, version) {
    S.drawerId = null; S.drawer = null; $('#drawer').hidden = false; $('#scrim').hidden = false;
    $('#drawer').innerHTML = '<div class="dh"><h2>Loading…</h2><button class="x" type="button" id="closeD" aria-label="Close">✕</button></div>'; $('#closeD').focus();
    api('GET', '/api/knowledge/doc?group=' + encodeURIComponent(group) + '&id=' + encodeURIComponent(id) + (version ? '&version=' + version : '')).then(function (d) {
      if (S.drawerId || $('#drawer').hidden) return;
      $('#drawer').innerHTML = '<div class="dh"><div style="min-width:0"><span class="muted">Version ' + d.version + '</span><h2>' + esc(d.title) + '</h2><div class="kpath"><code>' + esc(d.file) + '</code></div></div><button class="x" type="button" id="closeD" aria-label="Close">✕</button></div><div class="body">' +
        (d.versions.length > 1 || version ? '<div class="kvers"><div class="lbl">Versions</div>' + d.versions.map(function (v) { return '<div class="kpath"><span><b>' + v.version + '</b> · ' + esc(v.title) + (v.added ? ' <span class="muted">' + new Date(v.added).toLocaleDateString() + (v.by ? ', ' + esc(v.by) : '') + '</span>' : '') + (v.current ? ' <span class="chip ok">In use</span>' : '') + '</span><span class="row"><button class="link" type="button" data-kv="' + v.version + '" data-kg="' + esc(group) + '" data-kd="' + esc(id) + '">Read</button>' + (v.current ? '' : '<button class="link" type="button" data-kback="' + v.version + '" data-kg="' + esc(group) + '" data-kd="' + esc(id) + '">Use this one</button>') + '</span></div>'; }).join('') + '</div>' : '') +
        '<pre class="ktext">' + esc(d.text.slice(0, 300000)) + '</pre></div>';
      $('#closeD').focus();
    }).catch(function (e) { toast(e.message); closeDrawer(); });
  }
  document.addEventListener('click', function (e) {
    var t = e.target; if (!t.closest) return;
    var q = function (k) { var el = t.closest('[' + k + ']'); return el ? { el: el, v: el.getAttribute(k) } : null; }, x;
    if (q('data-kpick')) { S.kfor = null; kPick(); }
    else if (q('data-kpasteok')) {
      var tx = $('[data-kpt]').value, nm = $('[data-kpn]').value.trim() || 'Pasted text ' + new Date().toISOString().slice(0, 10);
      if (!tx.trim()) { $('[data-kpt]').focus(); return; }
      S.kopen.paste = false; render();
      kUpload(new Blob([tx]), nm.replace(/\.(txt|md)$/i, '') + '.txt').then(function (ok) { if (ok) { delete S.drafts.kpt; delete S.drafts.kpn; saveDrafts(); } });
    } else if (q('data-kpaste')) { S.kopen.paste = !S.kopen.paste; render(); if (S.kopen.paste) $('[data-kpn]').focus(); }
    else if ((x = q('data-kupx'))) { S.kup = S.kup.filter(function (u) { return String(u.id) !== x.v; }); render(); }
    else if ((x = q('data-kdrop'))) kPost('/api/knowledge/items/' + x.v + '/discard', {}, x.el).then(function () { delete S.kf[x.v]; });
    else if ((x = q('data-kretry'))) kPost('/api/knowledge/items/' + x.v + '/retry', {}, x.el);
    else if ((x = q('data-kgo'))) { var f = S.kf[x.v]; kPost('/api/knowledge/items/' + x.v + '/confirm', { kind: f.what === 'transcript' ? 'transcript' : 'document', group: f.group, share: f.share === 'yes', title: f.title, replaces: f.what === 'update' ? f.replaces : undefined }, x.el).then(function (ok) { if (ok) delete S.kf[x.v]; }); }
    else if ((x = q('data-kcopy'))) { if (navigator.clipboard) navigator.clipboard.writeText(x.v).then(function () { toast('Path copied.'); }, function () { toast(x.v); }); else toast(x.v); }
    else if ((x = q('data-kv'))) kShow(x.el.getAttribute('data-kg'), x.el.getAttribute('data-kd'), x.v);
    else if ((x = q('data-kback'))) { var bg = x.el.getAttribute('data-kg'), bd = x.el.getAttribute('data-kd'); if (armed(x.el, { confirm: 'Use this version again? The one in use now stays in the history.' })) kPost('/api/knowledge/doc', { action: 'restore', group: bg, id: bd, version: Number(x.v) }, x.el).then(function (ok) { if (ok) closeDrawer(); }); }
    else if ((x = q('data-kact'))) {
      var g = x.el.getAttribute('data-kg'), id = x.el.getAttribute('data-kd'), doc = kDocsOf(g).filter(function (d) { return d.id === id; })[0]; if (!doc) return;
      if (x.v === 'open') kShow(g, id); else if (x.v === 'versions') kShow(g, id, doc.version);
      else if (x.v === 'update') { S.kfor = doc; kPick(); }
      else if (x.v === 'remove' && armed(x.el, { confirm: 'Stop using "' + doc.title + '"? You can put it back later.' })) kPost('/api/knowledge/doc', { action: 'remove', group: g, id: id }, x.el);
    }
  });
  function kChoose(e) {
    var el = e.target, k = el.getAttribute && el.getAttribute('data-k'), f = k && S.kf[el.getAttribute('data-kid')]; if (!f) return;
    f[k] = el.value;
    if (k === 'title') { var c = el.closest('.kcard'); c.querySelector('[data-kgo]').disabled = !kReady(f); c.querySelector('[data-khint]').textContent = kReady(f) ? '' : kMissing(f); return; }
    if (k === 'group') f.replaces = '';
    if (k === 'replaces') { var d = kDocsOf(f.group).filter(function (x) { return x.id === f.replaces; })[0]; if (d && d.private) f.share = 'no'; }
    keepFocus(render);
  }
  document.addEventListener('change', kChoose);
  document.addEventListener('input', function (e) {
    if (!e.target.getAttribute) return;
    if (e.target.getAttribute('data-k') === 'title') kChoose(e);
    ['kpt', 'kpn'].forEach(function (k) { if (e.target.hasAttribute('data-' + k)) { S.drafts[k] = e.target.value; saveDrafts(); } });
  });
  // a file dropped beside the drop area must not replace the dashboard with that file
  function hasFiles(e) { return e.dataTransfer && Array.prototype.indexOf.call(e.dataTransfer.types || [], 'Files') >= 0; }
  function lit(on) { var d = $('#kdrop'); if (d) d.classList.toggle('over', on); }
  ['dragenter', 'dragover'].forEach(function (k) { document.addEventListener(k, function (e) { if (!hasFiles(e)) return; e.preventDefault(); lit(!!(e.target.closest && e.target.closest('#kdrop'))); }); });
  document.addEventListener('dragleave', function (e) { if (!e.relatedTarget) lit(false); });
  document.addEventListener('drop', function (e) { if (!hasFiles(e)) return; e.preventDefault(); lit(false); if (S.view === 'knowledge' && S.k && e.target.closest('#kdrop')) { S.kfor = null; kFiles(e.dataTransfer.files); } });

  // ------------------------------------------------------------------ drawer
  function loadDrawer(id, quiet) {
    return api('GET', '/api/items/' + encodeURIComponent(id) + '/timeline').then(function (t) {
      if (S.drawerId !== id) return; S.drawer = t; drawDrawer();
      // 3.8 (A3): the Context section – what Claude was given and read, filled in when it arrives
      return api('GET', '/api/items/' + encodeURIComponent(id) + '/context').then(function (c) { if (S.drawerId !== id || !S.drawer) return; S.drawer.context = c; drawDrawer(); }).catch(function () {});
    }).catch(function (e) { if (!quiet) toast(e.message); });
  }
  function openTicket(id) {
    if (!id) return;
    S.drawerId = id; S.drawer = null; S.askOpen = null; delete S.note[id];
    $('#drawer').innerHTML = '<div class="dh"><h2>Loading…</h2><button class="x" type="button" id="closeD" aria-label="Close">✕</button></div>';
    $('#drawer').hidden = false; $('#scrim').hidden = false; $('#closeD').focus();
    loadDrawer(id);
  }
  function drawDrawer() {
    var t = S.drawer; if (!t) return;
    // typing in a form that still waits for its answer: redrawn when the person is done
    var formNow = document.activeElement && document.activeElement.closest('#drawer [data-form]');
    var gone = formNow && !(t.asks || []).some(function (a) { return formId(a.id, a.action) === formNow.getAttribute('data-form'); });
    if (busyIn('#drawer') && !gone) { S.drawerStale = true; return; }
    S.drawerStale = false;
    var body = $('#drawer .body'), top = body ? body.scrollTop : 0;
    keepFocus(paintDrawer);
    var now = $('#drawer .body'); if (now) now.scrollTop = top;
  }
  function askKey(a) { return 'ask|' + ((a.body || {}).id || '') + '|' + ((a.body || {}).action || a.label); }
  function paintDrawer() {
    var t = S.drawer;
    var si = t.stageIndex;
    var asks = t.asks || [];
    var acts = (t.actions || []).map(function (a, i) { if (asks.length && a.body && ['option', 'answer', 'you_decide'].indexOf(a.body.action) >= 0) return ''; return '<button class="btn ' + (a.primary ? 'primary' : '') + '" type="button" data-dact="' + i + '">' + esc(a.label) + '</button>'; }).join('');
    if (safeUrl(t.ticketUrl)) acts += '<a class="btn" href="' + esc(safeUrl(t.ticketUrl)) + '" target="_blank" rel="noopener noreferrer">Open in Jira</a>';
    (t.prs || []).forEach(function (p) { if (safeUrl(p.url)) acts += '<a class="btn" href="' + esc(safeUrl(p.url)) + '" target="_blank" rel="noopener noreferrer">Open PR ' + esc(p.label) + '</a>'; });
    var qs = t.asks ? [] : (t.questions || []);
    var note = S.note[S.drawerId];
    var asking = (t.actions || []).filter(function (a) { return a.ask && askKey(a) === S.askOpen; })[0];
    $('#drawer').innerHTML = '<div class="dh"><div style="min-width:0"><div style="display:flex;gap:8px;align-items:center;flex-wrap:wrap"><span class="mono muted">' + esc(t.ref) + '</span><span class="chip ' + esc(t.tone) + '">' + esc(t.label) + '</span>' + (t.size ? '<span class="tier">size ' + esc(t.size) + '</span>' : '') + '</div><h2>' + esc(t.title || t.ref) + '</h2></div><button class="x" type="button" id="closeD" aria-label="Close">✕</button></div>' +
      '<div class="body">' +
      (note ? '<div class="sent' + (note.ok ? '' : ' no') + '" role="status">' + (note.ok ? '✓ Sent. ' : '') + esc(note.text) + '</div>' : '') +
      asks.map(function (a) { return '<div class="askcard"><h3>' + svg('ask', 18) + ' Question' + (a.questions.length > 1 ? 's' : '') + ' for you' + (a.questions.length > 1 ? ' (' + a.questions.length + ')' : '') + (a.from ? ' <span class="muted">' + esc(a.from) + '</span>' : '') + '</h3>' + formHtml(formId(a.id, a.action), a.questions, a.action, 'd') + '</div>'; }).join('') +
      '<div class="nowbox"><b>Now:</b> ' + esc(t.now) + (t.waitingFor ? '<div class="sub">Waiting for ' + esc(t.waitingFor) + '</div>' : '') + (t.eta ? '<div class="sub">' + esc(t.eta) + '</div>' : '') + (t.agent ? '<div class="sub">Agent: ' + esc(t.agent) + '</div>' : '') + '</div>' +
      '<div><div class="lbl">Stage</div><div class="stages">' + t.stages.map(function (s, i) {
        return '<div><div class="bar' + (i < si ? ' okbar' : '') + '"><i style="width:' + (i < si ? 100 : i === si ? 50 : 0) + '%"></i></div><div class="sl' + (i <= si ? ' on' : '') + '">' + esc(s.label) + '</div></div>';
      }).join('') + '</div></div>' +
      (t.parts && t.parts.length > 1 ? '<div><div class="lbl">Repositories</div><div class="repos">' + t.parts.map(function (p) { return '<div class="repo ' + (p.pct >= 100 ? 'done' : '') + '" style="grid-template-columns:110px 1fr 40px;font-size:13px"><span>' + esc(p.repo) + '</span><div class="bar"><i style="width:' + p.pct + '%"></i></div><span class="num">' + p.pct + '%</span></div>'; }).join('') + '</div></div>' : '') +
      (qs.length ? '<div><div class="lbl">Open question' + (qs.length > 1 ? 's' : '') + '</div><div class="qa">' + qs.map(function (q) { return '<div><b>' + esc(q.question) + '</b>' + (q.options.length ? '<div class="muted">' + esc(q.options.join(' / ')) + '</div>' : '') + '</div>'; }).join('') + '</div></div>' : '') +
      (t.error ? '<div class="error-bar">' + esc(t.error) + '</div>' : '') + conflictHtml(t.conflict) + depsHtml(t.deps) +
      '<div><div class="lbl">What happened</div><ol class="tl">' + (t.timeline || []).map(function (e) {
        return '<li class="' + esc(e.mark) + '"><span class="m">' + (e.mark === 'done' ? '✓' : e.mark === 'ask' ? '?' : e.mark === 'bad' ? '!' : '') + '</span><div><div class="st">' + esc(e.title) + '</div>' + (e.who ? '<div class="who">' + esc(e.who) + '</div>' : '') + '</div><time>' + esc(hhmm(e.at)) + '</time></li>';
      }).join('') + '</ol></div>' +
      contextHtml(t.context) +
      (t.usage ? '<div><div class="lbl">Tokens read (lead + helpers)</div><div class="muted">' + esc(t.usage.total) + '</div><ul class="muted">' + t.usage.agents.map(function (l) { return '<li>' + esc(l) + '</li>'; }).join('') + '</ul></div>' : '') +
      '<div class="kv"><div><span>Tokens</span><b class="num">' + ktok(t.tokens) + '</b></div><div><span>Cost</span><b class="num">$' + Number(t.cost || 0).toFixed(2) + '</b></div><div><span>PR</span><b>' + esc((t.prs || []).map(function (p) { return p.label; }).join(', ') || '–') + '</b></div></div>' +
      '</div>' + (asking ? '<div class="askbox"><textarea rows="3" maxlength="4000" data-asktext="' + esc(askKey(asking)) + '" aria-label="' + esc(asking.ask) + '" placeholder="' + esc(asking.ask) + '">' + esc(S.drafts[askKey(asking)] || '') + '</textarea><div class="row"><button class="btn sm primary" type="button" data-asksend="1">Send</button><button class="btn sm" type="button" data-askclose="1">Cancel</button></div></div>' : '') +
      (acts ? '<div class="dacts">' + acts + '</div>' : '');
  }
  // 3.8 (A3, F2): required sources (read / skipped / missing), skills per phase, prompts sent, compactions, outward actions
  function contextHtml(c) {
    if (!c) return '';
    var src = (c.sources || []).map(function (x) { return '<li>' + (x.state === 'read' ? '✓ ' : x.state === 'skipped' ? '↷ ' : '✗ ') + esc(x.label) + (x.why ? ' <span class="muted">– ' + esc(x.why) + '</span>' : '') + '</li>'; }).join('');
    var ph = (c.phases || []).map(function (p) { return '<li>' + esc(p.phase) + ': ' + (p.required.length ? p.required.map(function (r) { return (p.loaded.indexOf(r) >= 0 ? '✓ ' : '✗ ') + esc(r); }).join(', ') : 'none') + '</li>'; }).join('');
    var pr = (c.prompts || []).map(function (p) { return '<li class="mono">' + esc(p.file) + ' <span class="muted">' + esc(p.phase || '') + ' · ~' + Number(p.tokens || 0) + ' tokens · ' + esc(hhmm(p.at)) + '</span></li>'; }).join('');
    var led = (c.ledger || []).slice(0, 15).map(function (l) { return '<li>' + esc(l.target) + ' ' + esc(l.action) + ' <span class="mono">' + esc(l.ref || '') + '</span> – ' + esc(l.result) + '</li>'; }).join('');
    // 3.9 (T9): what you sent in Teams for this ticket, and whether the session read it
    var ins = (c.userInputs || []).map(function (x) { return '<li>' + (x.kind === 'text_note' ? '• ' : x.state === 'read' ? '✓ ' : x.state === 'skipped' ? '↷ ' : '✗ ') + esc(x.label) + (x.kind !== 'text_note' && x.target ? ' <span class="mono">' + esc(x.target) + '</span>' : '') + (x.why ? ' <span class="muted">– skipped: ' + esc(x.why) + '</span>' : '') + (x.check && !x.check.ok ? ' <span class="muted">– ⚠️ ' + esc(x.check.detail) + '</span>' : '') + '</li>'; }).join('');
    // 3.10: what Claude was told and why, in order
    var tl = (c.timeline || []).map(function (r) { return '<li><details><summary>' + esc(hhmm(r.at)) + ' · ' + esc(r.title) + (r.tokens ? ' <span class="muted">~' + Number(r.tokens) + ' tokens</span>' : '') + '</summary>' + (r.detail || []).map(function (x) { return '<div class="muted ctxline">' + esc(x) + '</div>'; }).join('') + (r.file ? '<div class="mono ctxline">context/prompts/' + esc(r.file) + '</div>' : '') + '</details></li>'; }).join('');
    return '<div><div class="lbl">Context given to Claude</div>' +
      (tl ? '<div class="muted">Step by step (open a line for its content)</div><ul class="ctxsteps">' + tl + '</ul>' : '') +
      (ins ? '<div class="muted">Your inputs (from Teams)</div><ul>' + ins + '</ul>' : '') +
      (src ? '<div class="muted">Required sources</div><ul>' + src + '</ul>' : '<div class="muted">No required sources recorded.</div>') +
      '<div class="muted">Skills per phase</div><ul>' + ph + '</ul>' +
      (pr ? '<div class="muted">Prompts sent (saved under the ticket folder: context/prompts)</div><ul>' + pr + '</ul>' : '') +
      // 3.9.4 (B6): the brain notes each brief was built from (ids in the project's shared brain)
      ((c.brainNotes || []).length ? '<div class="muted">Brain notes in the brief</div><ul>' + c.brainNotes.map(function (b) { return '<li>' + esc(b.project) + ' · ' + b.ids.length + ' note(s) <span class="muted">' + esc(hhmm(b.at)) + '</span><div class="mono" style="font-size:11px">' + b.ids.map(esc).join(', ') + '</div></li>'; }).join('') + '</ul>' : '') +
      '<div class="muted">Compactions: ' + Number(c.compactions || 0) + ' · helper reports: ' + (c.helperReports || []).length + ' · findings back after "fixed": ' + Number(c.reopened || 0) + '</div>' +
      (led ? '<div class="muted">Actions outside this computer</div><ul>' + led + '</ul>' : '') + '</div>';
  }
  function conflictHtml(c) {
    if (!c) return '';
    if (c.state === 'resolved') return '<div class="conflict ok">✅ No conflicts with ' + esc(c.base || 'the base branch') + ' now <span class="muted">(' + esc(hhmm(c.at)) + ')</span></div>';
    var files = (c.files || []);
    return '<div class="conflict"><b>⚠️ Not merged with ' + esc(c.base || 'the base branch') + ' yet</b>' + (c.why ? '<div class="muted">' + esc(c.why) + '</div>' : '') +
      (files.length ? '<ul>' + files.slice(0, 15).map(function (f) { return '<li class="mono">' + esc(f) + '</li>'; }).join('') + (files.length > 15 ? '<li>and ' + (files.length - 15) + ' more</li>' : '') + '</ul>' : '') +
      '<div class="muted">Checked ' + esc(hhmm(c.at)) + '</div></div>';
  }
  // "are you sure?" in the page: the first click arms the button, a second click within 6 s runs it
  function armed(btn, a) {
    if (!a.confirm) return true;
    if (btn.getAttribute('data-armed') === '1') return true;
    btn.setAttribute('data-armed', '1'); btn.classList.add('armed');
    var old = btn.textContent; btn.textContent = 'Click again to confirm';
    toast(a.confirm);
    setTimeout(function () { btn.removeAttribute('data-armed'); btn.classList.remove('armed'); btn.textContent = old; }, 6000);
    return false;
  }
  function closeDrawer() { $('#drawer').hidden = true; $('#scrim').hidden = true; S.drawerId = null; S.drawer = null; S.drawerStale = false; if (S.data) softRender(); }

  // ------------------------------------------------------------------ actions
  function runAction(a, text, btn) {
    if (a.local) return Promise.resolve();
    var body = Object.assign({}, a.body || {});
    if (a.ask) { if (!text) { toast('Please write what should change.'); return Promise.reject(new Error('empty')); } body.reason = text; }
    if (text != null && a.path === '/api/answer') body.answer = text;
    if (text != null && a.path === '/api/message') body.text = text;
    if (btn) btn.disabled = true;
    return api(a.method, a.path, body).then(function (r) {
      var ok = r.ok !== false;
      toast(r.message ? stripMd(r.message) : ok ? 'Done.' : 'That did not work.');
      scheduleRefresh(150);
      return ok;
    }).catch(function (e) { toast(e.message); if (btn) btn.disabled = false; throw e; });
  }
  function stripMd(s) { return String(s).replace(/\*\*|`/g, ''); }
  function findNeed(id) { return (S.data && S.data.needs || []).filter(function (n) { return n.id === id; })[0]; }

  function openAnswer(row, need, action) {
    var old = row.querySelector('.answer'); if (old) old.remove();
    var div = document.createElement('div'); div.className = 'answer';
    div.innerHTML = '<textarea aria-label="' + esc(action.ask || 'Your answer') + '" placeholder="' + esc(action.ask || 'Your answer') + '"></textarea><button class="btn sm primary" type="button" data-send="1">Send</button><button class="btn sm" type="button" data-cancel="1">Cancel</button>';
    row.appendChild(div);
    var ta = div.querySelector('textarea'); ta.focus();
    div.querySelector('[data-cancel]').addEventListener('click', function () { div.remove(); if (S.stale) softRender(); });
    div.querySelector('[data-send]').addEventListener('click', function (e) {
      var v = ta.value.trim(); if (!v) { ta.focus(); return; }
      runAction(action, v, e.currentTarget).then(function () { div.remove(); }).catch(function () { /* toast shown */ });
    });
  }

  document.addEventListener('click', function (e) {
    var ob = e.target.closest('[data-outside]');
    if (ob) { runAction({ method: 'POST', path: '/api/act', body: { id: ob.getAttribute('data-outside'), action: 'take_back' } }, null, ob).catch(function () { /* shown */ }); return; }
    var el = e.target.closest('[data-need]');
    if (el) {
      var n = findNeed(el.getAttribute('data-need')); if (!n) return;
      var row = el.closest('.need');
      if (el.getAttribute('data-i') === 'qs') { var ff = formId(n.taskId, n.answerAll); S.formOpen[ff] = 1; render(); var fe = document.querySelector('#view [data-form="' + CSS.escape(ff) + '"] input, #view [data-form="' + CSS.escape(ff) + '"] textarea'); if (fe) fe.focus({ preventScroll: true }); return; }
      if (el.getAttribute('data-i') === 'free') { openAnswer(row, n, n.freeText); return; }
      var a = n.options[Number(el.getAttribute('data-i'))]; if (!a) return;
      if (a.local) { S.hidden[n.id] = 1; try { sessionStorage.setItem('aiw-later', JSON.stringify(S.hidden)); } catch (x) { /* ignore */ } toast(n.ref + ': I will keep it waiting.'); render(); return; }
      if (a.ask) { openAnswer(row, n, a); return; }
      if (!armed(el, a)) return;
      runAction(a, a.path === '/api/answer' ? a.body.answer : null, el).catch(function () { /* shown */ });
      return;
    }
    var d = e.target.closest('[data-dact]');
    if (d && S.drawer) {
      var act = S.drawer.actions[Number(d.getAttribute('data-dact'))]; if (!act) return;
      if (!act.ask && !armed(d, act)) return;
      if (act.ask) { S.askOpen = askKey(act); paintDrawer(); $('#drawer [data-asktext]').focus(); }
      else runAction(act, null, d).then(function () { setTimeout(function () { if (S.drawerId) loadDrawer(S.drawerId, true); }, 400); }).catch(function () {});
      return;
    }
    if (e.target.closest('[data-askclose]')) { S.askOpen = null; paintDrawer(); return; }
    var as = e.target.closest('[data-asksend]');
    if (as && S.drawer) {
      var aa = S.drawer.actions.filter(function (x) { return x.ask && askKey(x) === S.askOpen; })[0], tx = $('#drawer [data-asktext]'), av = tx ? tx.value.trim() : '';
      if (!aa || !av) { if (tx) tx.focus(); return; }
      runAction(aa, av, as).then(function (ok) { if (ok) { delete S.drafts[askKey(aa)]; saveDrafts(); S.askOpen = null; paintDrawer(); } else as.disabled = false; loadDrawer(S.drawerId, true); }).catch(function () { /* shown */ });
      return;
    }
    var o = e.target.closest('[data-open]'); if (o) { openTicket(o.getAttribute('data-open')); return; }
    if (e.target.closest('[data-clearfilter]')) { S.filter = { sprint: '', epic: '', repo: '' }; store('aiw-filter', null); render(); return; }
    var g = e.target.closest('[data-go]'); if (g) { closeDrawer(); location.hash = g.getAttribute('data-go'); return; }
    if (e.target.closest('#closeD')) closeDrawer();
  });
  $('#scrim').addEventListener('click', closeDrawer);
  // the message box: the same handling as a message to the bot in Teams (and Teams gets the exchange too)
  $('#sayForm').addEventListener('submit', function (e) {
    e.preventDefault();
    var input = $('#sayText'), btn = $('#saySend'), text = input.value.trim();
    if (!text) { input.focus(); return; }
    btn.disabled = true; btn.textContent = 'Sending…';
    api('POST', '/api/message', { text: text }).then(function (r) {
      var box = $('#sayReply');
      box.innerHTML = '<button class="x" type="button" aria-label="Close reply">✕</button>' + esc(stripMd(r.reply || 'Done.'));
      box.hidden = false;
      box.querySelector('.x').addEventListener('click', function () { box.hidden = true; });
      input.value = ''; scheduleRefresh(200);
      if (S.drawerId) setTimeout(function () { loadDrawer(S.drawerId, true); }, 500);
    }).catch(function (err) { toast(err.message); }).then(function () { btn.disabled = false; btn.textContent = 'Send'; });
  });
  document.addEventListener('keydown', function (e) { if (e.key === 'Escape') { closeDrawer(); endTour(); } });

  function togglePause() {
    var paused = S.data && S.data.service.paused;
    api('POST', paused ? '/api/resume' : '/api/pause', {}).then(function () { toast(paused ? 'New work resumed.' : 'New work paused. Running tasks finish their current step.'); scheduleRefresh(100); }).catch(function (e) { toast(e.message); });
  }
  $('#pauseBtn').addEventListener('click', togglePause);
  $('#pauseBtnM').addEventListener('click', togglePause);
  $('#resumeBtn').addEventListener('click', togglePause);

  // 21 Nov (Phase D): auto mode on / off – told in Teams too
  function toggleMode() {
    var auto = S.data && S.data.service.mode === 'auto';
    if (!auto && !window.confirm('Turn on auto mode? I will decide plans, PRs, conflicts and fixes myself. I still ask you for credentials, already-built tickets, budget and anything destructive; Start stays yours and I never merge.')) return;
    api('POST', '/api/mode', { mode: auto ? 'normal' : 'auto' }).then(function (r) { toast((r && r.message) || (auto ? 'Auto mode off.' : 'Auto mode on.')); scheduleRefresh(100); }).catch(function (e) { toast(e.message); });
  }
  $('#modeBtn').addEventListener('click', toggleMode);
  $('#modeBtnM').addEventListener('click', toggleMode);

  function applyTheme(t) { if (t === 'light' || t === 'dark') document.documentElement.setAttribute('data-theme', t); else document.documentElement.removeAttribute('data-theme'); }
  function switchTheme() {
    var r = document.documentElement, cur = r.getAttribute('data-theme');
    var dark = cur ? cur === 'dark' : window.matchMedia('(prefers-color-scheme: dark)').matches;
    var next = dark ? 'light' : 'dark'; applyTheme(next); store('aiw-theme', next);
  }
  applyTheme(store('aiw-theme'));
  $('#themeBtn').addEventListener('click', switchTheme);
  $('#themeBtnM').addEventListener('click', switchTheme);

  function route() {
    var h = location.hash.slice(1);
    S.view = VIEWS.some(function (v) { return v[0] === h; }) ? h : 'overview';
    closeDrawer(); if (S.view === 'agents') loadAgents(); if (S.view === 'knowledge') loadKnowledge(); render(); window.scrollTo(0, 0);
  }
  window.addEventListener('hashchange', route);

  // ------------------------------------------------------------------ tour
  var TOUR = [
    ['#strip', 'The top line', 'Service health, how many things need you, how many agents are busy, and whether every connection works. Look here first.'],
    ['#needsSec', 'Needs you', 'Questions, start requests and approvals. Click an option to decide. The recommended choice is outlined. The same items also come to Teams.'],
    ['#agentsSec', 'Working now', 'One card per busy agent: which ticket, what it is doing in plain words, progress, time and tokens. Click a card to open its ticket.'],
    ['#boardSec', 'Ticket progress', 'Every ticket moves from left to right. Tickets across two repositories show a bar per repository. The colour on the left edge tells you the state.'],
    ['#feedPanel', 'Activity', 'A live list of what just happened, newest first.'],
    ['#jobsPanel', 'Background jobs', 'Checks that run by themselves, like Jira, Teams and pull request watching. Open "Connections" in the menu to see each tool and reconnect it.']
  ];
  var tourOn = false, tStep = 0;
  function showTour() {
    var spots = document.querySelectorAll('.spot'); for (var i = 0; i < spots.length; i++) spots[i].classList.remove('spot');
    var step = TOUR[tStep], el = $(step[0]); if (!el) { endTour(); return; }
    el.classList.add('spot');
    el.scrollIntoView({ block: 'center', behavior: window.matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth' });
    var T = $('#tour'); T.hidden = false;
    T.innerHTML = '<div class="stepn">Step ' + (tStep + 1) + ' of ' + TOUR.length + '</div><h3>' + esc(step[1]) + '</h3><p>' + esc(step[2]) + '</p><div class="row"><button type="button" id="tSkip">Close</button><span class="sp"></span>' + (tStep ? '<button type="button" id="tBack">Back</button>' : '') + '<button class="go" type="button" id="tNext">' + (tStep === TOUR.length - 1 ? 'Done' : 'Next') + '</button></div>';
    setTimeout(function () {
      var r = el.getBoundingClientRect(), tw = T.offsetWidth, th = T.offsetHeight;
      var top = r.bottom + 14; if (top + th > innerHeight - 12) top = Math.max(12, r.top - th - 14); if (top < 12) top = 12;
      var left = Math.min(Math.max(16, r.left), innerWidth - tw - 16); T.style.top = top + 'px'; T.style.left = left + 'px';
    }, 350);
    $('#tSkip').addEventListener('click', endTour);
    $('#tNext').addEventListener('click', function () { if (tStep === TOUR.length - 1) endTour(); else { tStep++; showTour(); } });
    var b = $('#tBack'); if (b) b.addEventListener('click', function () { tStep--; showTour(); });
  }
  function startTour() { if (S.view !== 'overview') location.hash = 'overview'; tourOn = true; tStep = 0; setTimeout(showTour, 80); }
  function endTour() {
    if (!tourOn) return; tourOn = false; $('#tour').hidden = true;
    var spots = document.querySelectorAll('.spot'); for (var i = 0; i < spots.length; i++) spots[i].classList.remove('spot');
    store('aiw-tour-seen', '1'); if (S.stale) softRender();
  }
  $('#tourBtn').addEventListener('click', startTour);

  // ------------------------------------------------------------------ start
  $('#hostLbl').textContent = location.host;
  route();
  load().then(function () { if (!store('aiw-tour-seen') && S.data) startTour(); });
  connectStream();
  setInterval(function () { if (!S.live) load(); }, 30000);                     // no stream: refresh every 30 s
  setInterval(function () { $('#clock').textContent = 'Updated ' + nowT(); if (S.view === 'background' || S.view === 'overview') softRender(); }, 60000);
})();
