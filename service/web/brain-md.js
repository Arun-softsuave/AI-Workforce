/* The brain viewer's note renderer. Note text comes from chats and documents, so it is untrusted: the text is parsed into a
   small tree and built with createElement / createTextNode only – never innerHTML – and only http(s) links are links. */
(function (root) {
  'use strict';
  // code | [[note|label]] | [text](url) | **bold** | *italic* | bare url – every part has a length limit, so odd text can't make it slow
  var INLINE = /`([^`\n]{1,500})`|\[\[([^\[\]|#\n]{1,200})(?:[|#]([^\]\n]{0,200}))?\]\]|\[([^\[\]\n]{1,300})\]\(([^)\s]{1,2000})\)|\*\*([^*\n]{1,600})\*\*|\*([^*\s][^*\n]{0,600})\*|(https?:\/\/[^\s<>)\]]{1,2000})/g;
  var isUrl = function (u) { return /^https?:\/\//i.test(u); };

  function inline(s) {
    var out = [], last = 0, m; INLINE.lastIndex = 0;
    while ((m = INLINE.exec(s))) {
      if (m.index > last) out.push(s.slice(last, m.index));
      last = m.index + m[0].length;
      if (m[1] !== undefined) out.push({ tag: 'code', kids: [m[1]] });
      else if (m[2] !== undefined) out.push({ tag: 'a', note: m[2].trim(), kids: [m[3] || m[2].trim()] });
      else if (m[4] !== undefined) out.push(isUrl(m[5]) ? { tag: 'a', href: m[5], kids: [m[4]] } : m[0]);
      else if (m[6] !== undefined) out.push({ tag: 'strong', kids: [m[6]] });
      else if (m[7] !== undefined) out.push({ tag: 'em', kids: [m[7]] });
      else out.push({ tag: 'a', href: m[8], kids: [m[8]] });
    }
    if (last < s.length) out.push(s.slice(last));
    return out;
  }

  var ITEM = /^(\s*)([-*+]|\d{1,9}[.)])\s+(.*)$/;
  var cells = function (l) { return l.trim().replace(/^\||\|$/g, '').split('|').map(function (c) { return c.trim(); }); };

  function parse(text) {
    var L = String(text || '').replace(/\r\n?/g, '\n').split('\n'), out = [], i = 0, m;
    while (i < L.length) {
      var l = L[i];
      if (!l.trim()) { i++; continue; }
      if (/^\s*```/.test(l)) {
        var code = []; i++;
        while (i < L.length && !/^\s*```/.test(L[i])) code.push(L[i++]);
        i++; out.push({ tag: 'pre', kids: [{ tag: 'code', kids: [code.join('\n')] }] }); continue;
      }
      // a note has its own title (h1), so its headings start at h2
      if ((m = /^(#{1,6})\s+(.*)$/.exec(l))) { out.push({ tag: 'h' + Math.min(6, m[1].length + 1), kids: inline(m[2]) }); i++; continue; }
      if (/^\s*([-*_])(\s*\1){2,}\s*$/.test(l)) { out.push({ tag: 'hr', kids: [] }); i++; continue; }
      if (/^\s*>/.test(l)) {
        var q = []; while (i < L.length && /^\s*>/.test(L[i])) q.push(L[i++].replace(/^\s*>\s?/, ''));
        out.push({ tag: 'blockquote', kids: parse(q.join('\n')) }); continue;
      }
      if (l.indexOf('|') >= 0 && /^\s*\|?\s*:?-{2,}/.test(L[i + 1] || '') && L[i + 1].indexOf('|') >= 0) {
        var row = function (tag, line) { return { tag: 'tr', kids: cells(line).map(function (c) { return { tag: tag, kids: inline(c) }; }) }; };
        var body = [], head = row('th', l); i += 2;
        while (i < L.length && L[i].trim() && L[i].indexOf('|') >= 0) body.push(row('td', L[i++]));
        out.push({ tag: 'div', cls: 'tbl', kids: [{ tag: 'table', kids: [{ tag: 'thead', kids: [head] }, { tag: 'tbody', kids: body }] }] }); continue;
      }
      if (ITEM.test(l)) {
        var stack = [];
        while (i < L.length && (m = ITEM.exec(L[i]))) {
          var ind = m[1].length, tag = /\d/.test(m[2]) ? 'ol' : 'ul';
          while (stack.length > 1 && ind < stack[stack.length - 1].ind) stack.pop();
          var top = stack[stack.length - 1];
          if (!top) { top = { ind: ind, node: { tag: tag, kids: [] } }; stack.push(top); }
          else if (ind > top.ind + 1 && stack.length < 8) { var sub = { tag: tag, kids: [] }; top.node.kids[top.node.kids.length - 1].kids.push(sub); top = { ind: ind, node: sub }; stack.push(top); }
          var li = { tag: 'li', kids: inline(m[3]) }; top.node.kids.push(li); i++;
          // wrapped lines of the same item
          while (i < L.length && /^\s{2,}\S/.test(L[i]) && !ITEM.test(L[i])) { li.kids.push(' '); li.kids = li.kids.concat(inline(L[i++].trim())); }
        }
        out.push(stack[0].node); continue;
      }
      var p = [L[i++]];
      while (i < L.length && L[i].trim() && !/^\s*(```|>|#{1,6}\s)/.test(L[i]) && !ITEM.test(L[i])) p.push(L[i++]);
      var kids = []; p.forEach(function (x, n) { if (n) kids.push({ tag: 'br', kids: [] }); kids = kids.concat(inline(x.trim())); });
      out.push({ tag: 'p', kids: kids });
    }
    return out;
  }

  /** Build the parsed tree as DOM nodes. noteLink(target) returns {href, title} for a known note, else nothing. */
  function render(tree, doc, noteLink) {
    var f = doc.createDocumentFragment();
    tree.forEach(function (n) {
      if (typeof n === 'string') { f.appendChild(doc.createTextNode(n)); return; }
      var tag = n.tag, to = n.note !== undefined ? noteLink(n.note) : null;
      if (n.note !== undefined && !to) tag = 'span';
      var e = doc.createElement(tag);
      if (n.cls) e.className = n.cls;
      if (to) { e.setAttribute('href', to.href); e.className = 'wl'; }
      else if (n.note !== undefined) e.className = 'wl gone';
      if (n.href) { e.setAttribute('href', n.href); e.setAttribute('target', '_blank'); e.setAttribute('rel', 'noopener noreferrer'); }
      e.appendChild(render(to && to.title && n.kids[0] === n.note ? [to.title] : n.kids, doc, noteLink));
      f.appendChild(e);
    });
    return f;
  }
  root.AIWMarkdown = { parse: parse, render: render };
})(typeof window !== 'undefined' ? window : globalThis);
