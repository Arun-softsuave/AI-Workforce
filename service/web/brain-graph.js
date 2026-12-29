/* The brain viewer's graph: a force layout on a canvas that settles and then stops (nothing runs while you read).
   Near notes repel one by one, far ones as grid cells, so thousands of notes stay smooth. */
(function (root) {
  'use strict';
  var LINK = 46, GRID = 16;
  /** Dots shrink more slowly than the picture, so they stay visible when everything is in view. */
  var zoomR = function (k) { return k < 1 ? Math.pow(k, -0.65) : 1; };

  function Graph(canvas, opts) {
    var g = this; g.cv = canvas; g.ctx = canvas.getContext('2d'); g.o = opts || {};
    g.nodes = []; g.edges = []; g.byId = {}; g.near = {}; g.x = 0; g.y = 0; g.k = 1; g.alpha = 0; g.hover = null; g.sel = null; g.match = null; g.touched = false; g.raf = 0;
    var ptrs = {}, drag = null, moved = 0, pinch = 0;
    var at = function (ev) { var r = canvas.getBoundingClientRect(); return { sx: ev.clientX - r.left, sy: ev.clientY - r.top }; };
    var world = function (p) { return { x: (p.sx - g.w / 2 - g.x) / g.k, y: (p.sy - g.h / 2 - g.y) / g.k }; };
    var zoom = function (f, p) { var k = Math.max(0.08, Math.min(6, g.k * f)), w = world(p); g.x = p.sx - g.w / 2 - w.x * k; g.y = p.sy - g.h / 2 - w.y * k; g.k = k; g.touched = true; g.draw(); };
    canvas.addEventListener('pointerdown', function (ev) {
      canvas.setPointerCapture(ev.pointerId); var p = at(ev); ptrs[ev.pointerId] = p; moved = 0;
      if (Object.keys(ptrs).length === 2) { drag = null; pinch = spread(); return; }
      var n = g.hit(world(p), ev.pointerType === 'touch' ? 14 : 5); drag = n ? { n: n } : { pan: true, sx: p.sx - g.x, sy: p.sy - g.y };
    });
    var spread = function () { var a = Object.keys(ptrs).map(function (i) { return ptrs[i]; }); return Math.hypot(a[0].sx - a[1].sx, a[0].sy - a[1].sy) || 1; };
    canvas.addEventListener('pointermove', function (ev) {
      var p = at(ev);
      if (ptrs[ev.pointerId]) { var o = ptrs[ev.pointerId]; moved += Math.abs(p.sx - o.sx) + Math.abs(p.sy - o.sy); ptrs[ev.pointerId] = p; }
      if (Object.keys(ptrs).length === 2) { var d = spread(), a = Object.keys(ptrs).map(function (i) { return ptrs[i]; }); zoom(d / pinch, { sx: (a[0].sx + a[1].sx) / 2, sy: (a[0].sy + a[1].sy) / 2 }); pinch = d; return; }
      if (drag && drag.pan) { g.x = p.sx - drag.sx; g.y = p.sy - drag.sy; if (moved > 4) g.touched = true; g.draw(); return; }
      if (drag && moved > 4) { var w = world(p); drag.n.x = w.x; drag.n.y = w.y; drag.n.fixed = true; g.heat(0.25); return; }
      var h = g.hit(world(p), 5); if (h !== g.hover) { g.hover = h; canvas.style.cursor = h ? 'pointer' : 'grab'; g.draw(); }
    });
    var up = function (ev) {
      delete ptrs[ev.pointerId]; var d = drag; drag = null; if (d && d.n) d.n.fixed = false;
      if (ev.type === 'pointerup' && d && d.n && moved <= 4 && g.o.open) g.o.open(d.n.id);
    };
    canvas.addEventListener('pointerup', up); canvas.addEventListener('pointercancel', up);
    canvas.addEventListener('pointerleave', function () { if (g.hover) { g.hover = null; g.draw(); } });
    canvas.addEventListener('wheel', function (ev) { ev.preventDefault(); zoom(Math.exp(-Math.max(-120, Math.min(120, ev.deltaY)) * 0.0018), at(ev)); }, { passive: false });
    g.zoomBy = function (f) { zoom(f, { sx: g.w / 2, sy: g.h / 2 }); };
    if (typeof ResizeObserver !== 'undefined') new ResizeObserver(function () { g.resize(); }).observe(canvas);
  }

  /** Show these notes and links; notes that were already shown keep their place. */
  Graph.prototype.set = function (nodes, edges) {
    var g = this, old = g.byId, by = {}, fresh = 0;
    g.nodes = nodes.map(function (n, i) {
      var o = old[n.id], a = i * 2.39996, r = 14 * Math.sqrt(i + 1);         // new ones start on a spiral – never on one spot
      if (!o) fresh++;
      return (by[n.id] = { id: n.id, n: n, x: o ? o.x : Math.cos(a) * r, y: o ? o.y : Math.sin(a) * r, vx: 0, vy: 0, deg: 0 });
    });
    g.byId = by; g.near = {}; g.edges = [];
    edges.forEach(function (e) { var a = by[e.from], b = by[e.to]; if (!a || !b) return; a.deg++; b.deg++; g.edges.push([a, b]); (g.near[a.id] = g.near[a.id] || {})[b.id] = 1; (g.near[b.id] = g.near[b.id] || {})[a.id] = 1; });
    g.nodes.forEach(function (p) { p.r = (p.n.kind === 'hub' ? 5 : 3.4) + Math.min(9, Math.sqrt(p.deg) * (p.n.kind === 'hub' ? 1.1 : 0.5)); });
    if (g.hover && !by[g.hover.id]) g.hover = null;
    g.resize(true);
    if (!fresh) { g.draw(); return; }
    // most of the settling happens before the first picture, within a time limit
    g.alpha = fresh > g.nodes.length / 4 ? 1 : 0.3;
    var calm = root.matchMedia && root.matchMedia('(prefers-reduced-motion: reduce)').matches, end = Date.now() + (calm ? 1500 : 350);
    while (g.alpha > (calm ? 0 : 0.12) && Date.now() < end) g.tick();
    if (calm) g.alpha = 0;
    g.run();
  };
  Graph.prototype.heat = function (a) { this.alpha = Math.max(this.alpha, a); this.run(); };
  Graph.prototype.run = function () {
    var g = this; if (g.raf) return;
    var loop = function () { g.raf = 0; if (g.alpha > 0) g.tick(); if (!g.touched) g.fit(); g.draw(); if (g.alpha > 0) g.raf = root.requestAnimationFrame(loop); };
    g.raf = root.requestAnimationFrame(loop);
  };
  Graph.prototype.tick = function () {
    var g = this, N = g.nodes, n = N.length, A = g.alpha, i, j, p, q, dx, dy, d2, f;
    var x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
    for (i = 0; i < n; i++) { p = N[i]; if (p.x < x0) x0 = p.x; if (p.x > x1) x1 = p.x; if (p.y < y0) y0 = p.y; if (p.y > y1) y1 = p.y; }
    var size = Math.max(60, Math.max(x1 - x0, y1 - y0) / GRID + 0.01), cells = {}, list = [];
    for (i = 0; i < n; i++) {
      p = N[i]; p.cx = Math.floor((p.x - x0) / size); p.cy = Math.floor((p.y - y0) / size);
      var key = p.cx * 1000 + p.cy, c = cells[key]; if (!c) { c = cells[key] = { cx: p.cx, cy: p.cy, x: 0, y: 0, m: 0, l: [] }; list.push(c); }
      c.x += p.x; c.y += p.y; c.m++; c.l.push(p);
    }
    var push = function (x, y, m) { dx = p.x - x; dy = p.y - y; d2 = dx * dx + dy * dy; if (d2 < 0.01) { dx = (i % 7) - 3 || 1; dy = (i % 5) - 2 || 1; d2 = 9; } f = 420 * m * A / Math.max(d2, 40); p.vx += dx * f; p.vy += dy * f; };
    for (i = 0; i < n; i++) {
      p = N[i];
      for (j = 0; j < list.length; j++) {
        var k = list[j];
        if (Math.abs(k.cx - p.cx) <= 1 && Math.abs(k.cy - p.cy) <= 1) { for (var z = 0; z < k.l.length; z++) { q = k.l[z]; if (q !== p) push(q.x, q.y, 1); } }
        else push(k.x / k.m, k.y / k.m, k.m);
      }
      p.vx -= p.x * 0.035 * A; p.vy -= p.y * 0.035 * A;
    }
    for (i = 0; i < g.edges.length; i++) {
      p = g.edges[i][0]; q = g.edges[i][1]; dx = q.x - p.x; dy = q.y - p.y;
      var d = Math.sqrt(dx * dx + dy * dy) || 1, s = (d - LINK) / d * A / Math.max(1, Math.min(p.deg, q.deg)) * 0.6, b = p.deg / (p.deg + q.deg);
      p.vx += dx * s * (1 - b); p.vy += dy * s * (1 - b); q.vx -= dx * s * b; q.vy -= dy * s * b;
    }
    for (i = 0; i < n; i++) { p = N[i]; p.vx *= 0.6; p.vy *= 0.6; if (!p.fixed) { p.x += Math.max(-60, Math.min(60, p.vx)); p.y += Math.max(-60, Math.min(60, p.vy)); } }
    g.alpha *= n > 1500 ? 0.94 : 0.978; if (g.alpha < 0.004) g.alpha = 0;
  };
  Graph.prototype.resize = function (quiet) {
    var r = this.cv.getBoundingClientRect(), dpr = root.devicePixelRatio || 1; this.w = r.width; this.h = r.height;
    if (!r.width) return;
    this.cv.width = Math.round(r.width * dpr); this.cv.height = Math.round(r.height * dpr);
    if (!this.touched) this.fit(); if (!quiet) this.draw();
  };
  /** Zoom so everything is in view. */
  Graph.prototype.fit = function () {
    var N = this.nodes; if (!N.length || !this.w) return;
    var x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
    N.forEach(function (p) { x0 = Math.min(x0, p.x); x1 = Math.max(x1, p.x); y0 = Math.min(y0, p.y); y1 = Math.max(y1, p.y); });
    var pad = this.o.pad || 48; this.k = Math.max(0.08, Math.min(1.8, (this.w - pad * 2) / (x1 - x0 + 1), (this.h - pad * 2) / (y1 - y0 + 1)));
    this.x = -(x0 + x1) / 2 * this.k; this.y = -(y0 + y1) / 2 * this.k;
  };
  Graph.prototype.hit = function (w, slack) {
    var best = null, bd = Infinity, k = this.k, z = zoomR(k);
    this.nodes.forEach(function (p) { var d = Math.hypot(p.x - w.x, p.y - w.y) - p.r * z; if (d < slack / k && d < bd) { bd = d; best = p; } });
    return best;
  };
  Graph.prototype.draw = function () {
    var g = this, c = g.ctx, dpr = root.devicePixelRatio || 1; if (!g.w) return;
    var css = root.getComputedStyle(g.cv), fg = css.getPropertyValue('--fg'), line = css.getPropertyValue('--edge'), bg = css.getPropertyValue('--bg'), acc = css.getPropertyValue('--accent');
    c.setTransform(1, 0, 0, 1, 0, 0); c.clearRect(0, 0, g.cv.width, g.cv.height);
    c.setTransform(g.k * dpr, 0, 0, g.k * dpr, (g.w / 2 + g.x) * dpr, (g.h / 2 + g.y) * dpr);
    var z = zoomR(g.k), focus = g.hover, near = focus ? g.near[focus.id] || {} : null;
    var lit = function (p) { return focus ? p === focus || near[p.id] : g.match ? g.match[p.id] : true; };
    c.lineWidth = 1 / g.k; c.strokeStyle = line; c.globalAlpha = focus || g.match ? 0.35 : 1; c.beginPath();
    g.edges.forEach(function (e) { c.moveTo(e[0].x, e[0].y); c.lineTo(e[1].x, e[1].y); }); c.stroke();
    if (focus) { c.globalAlpha = 1; c.strokeStyle = acc; c.beginPath(); g.edges.forEach(function (e) { if (e[0] === focus || e[1] === focus) { c.moveTo(e[0].x, e[0].y); c.lineTo(e[1].x, e[1].y); } }); c.stroke(); }
    g.nodes.forEach(function (p) {
      c.globalAlpha = lit(p) ? (p.n.status === 'replaced' || p.n.status === 'wrong' ? 0.45 : 1) : 0.15;
      c.fillStyle = g.o.color(p.n.kind); c.beginPath(); c.arc(p.x, p.y, p.r * z, 0, 6.2832); c.fill();
      if (p.id === g.sel) { c.lineWidth = 2.5 / g.k; c.strokeStyle = fg; c.stroke(); }
    });
    // labels: the focused note and its neighbours, else the most linked first, as long as they don't cover each other
    var size = 12 / g.k, boxes = []; c.font = size + 'px ui-sans-serif,system-ui,"Segoe UI",sans-serif'; c.textAlign = 'center'; c.textBaseline = 'top'; c.lineJoin = 'round';
    g.nodes.slice().sort(function (a, b) { return (b === focus) - (a === focus) || (b.id === g.sel) - (a.id === g.sel) || (b.n.kind === 'hub') - (a.n.kind === 'hub') || b.deg - a.deg; }).forEach(function (p) {
      if (!lit(p)) return;
      if (p !== focus && p.id !== g.sel && !(focus && near[p.id]) && !(g.match && g.k > 0.5) && !(p.n.kind === 'hub' ? p.deg > 9 || g.k > 0.9 : g.k > 1.7)) return;
      var sx = p.x * g.k + g.x, sy = p.y * g.k + g.y; if (Math.abs(sx) > g.w / 2 || Math.abs(sy) > g.h / 2) return;
      var t = p.n.title.length > 34 && p !== focus ? p.n.title.slice(0, 33) + '…' : p.n.title.slice(0, 90), w = c.measureText(t).width * g.k / 2 + 3, y = sy + p.r * z * g.k + 3;
      if (p !== focus) for (var i = 0; i < boxes.length; i++) if (Math.abs(boxes[i].x - sx) < boxes[i].w + w && Math.abs(boxes[i].y - y) < 15) return;
      boxes.push({ x: sx, y: y, w: w });
      c.globalAlpha = 1; c.lineWidth = 3.5 / g.k; c.strokeStyle = bg; c.strokeText(t, p.x, p.y + p.r * z + 3 / g.k); c.fillStyle = fg; c.fillText(t, p.x, p.y + p.r * z + 3 / g.k);
    });
    c.globalAlpha = 1;
  };
  root.AIWGraph = Graph;
})(typeof window !== 'undefined' ? window : globalThis);
