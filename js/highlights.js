/* Folio — highlights and margin notes.
 *
 * A highlight is anchored to the book's text, not to a screen position:
 *   { id, bookId, pdfPage, text, prefix, suffix, rects, color, note, created }
 * - pdfPage + text (+ a little prefix/suffix context) find it again in either reading mode.
 * - rects (page-relative 0..1 boxes) draw it on the original page image; they are computed
 *   from the page's text layer the first time it is shown there.
 * Whitespace and hyphens are ignored when matching, because the original page and the
 * re-typeset "Book text" break lines in different places.
 */
(function () {
  'use strict';

  const COLORS = ['yellow', 'green', 'blue', 'pink'];
  const SKIP = /[\s­\-‐‑]/;
  const strip = s => (s || '').replace(/[\s­\-‐‑]/g, '');
  const tidy = s => (s || '').replace(/\s+/g, ' ').trim();
  const $ = s => document.querySelector(s);

  let opts = null;    // { getDoc, getMode, refresh, goToPdf, toast }
  let list = [];      // highlights of the open book
  let pending = null; // captured selection waiting for a colour
  let editing = null; // highlight the popover / note card is about to change

  /* =========================================================
     Text matching
     ========================================================= */

  /** Every non-space character under root, with where it lives in the DOM. */
  function textMap(root) {
    let str = '';
    const map = [];
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    for (let n = walker.nextNode(); n; n = walker.nextNode()) {
      const t = n.nodeValue;
      for (let k = 0; k < t.length; k++) {
        if (SKIP.test(t[k])) continue;
        str += t[k];
        map.push([n, k]);
      }
    }
    return { str, map };
  }

  /** Where the highlight's text sits in this text map: {start,end} (end exclusive) or null. */
  function locate(tm, h, allowPartial) {
    const q = strip(h.text);
    if (!q || !tm.str) return null;
    const pre = strip(h.prefix);
    let best = null, bestScore = -1;
    for (let i = tm.str.indexOf(q); i >= 0; i = tm.str.indexOf(q, i + 1)) {
      let s = 0; // how much of the stored prefix matches the text before this occurrence
      while (s < pre.length && s < i && tm.str[i - 1 - s] === pre[pre.length - 1 - s]) s++;
      if (s > bestScore) { bestScore = s; best = { start: i, end: i + q.length }; }
    }
    if (best || !allowPartial) return best;

    // in Book text a highlight can run over a page break: match the part on this page,
    // but only where the words just before (or after) it agree with what was saved
    const suf = strip(h.suffix);
    const min = Math.min(16, q.length);
    const ctx = 10;
    for (let L = q.length - 1; L >= min; L--) {
      if (!tm.str.endsWith(q.slice(0, L))) continue;
      const before = tm.str.slice(0, tm.str.length - L);
      if (pre.length < ctx || before.endsWith(pre.slice(-ctx))) return { start: tm.str.length - L, end: tm.str.length };
    }
    for (let L = q.length - 1; L >= min; L--) {
      if (!tm.str.startsWith(q.slice(q.length - L))) continue;
      if (suf.length < ctx || tm.str.slice(L).startsWith(suf.slice(0, ctx))) return { start: 0, end: L };
    }
    if (tm.str.length > 20 && q.includes(tm.str)) return { start: 0, end: tm.str.length };
    return null;
  }

  function toRange(tm, loc) {
    const r = document.createRange();
    const a = tm.map[loc.start], b = tm.map[loc.end - 1];
    r.setStart(a[0], a[1]);
    r.setEnd(b[0], b[1] + 1);
    return r;
  }

  /** Wrap a range in <mark> elements, one per text node it touches. */
  function wrap(range, h) {
    const nodes = [];
    const root = range.commonAncestorContainer.nodeType === 1 ? range.commonAncestorContainer : range.commonAncestorContainer.parentNode;
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    for (let n = walker.nextNode(); n; n = walker.nextNode()) if (range.intersectsNode(n)) nodes.push(n);
    const marks = [];
    nodes.forEach(n => {
      let s = n === range.startContainer ? range.startOffset : 0;
      let e = n === range.endContainer ? range.endOffset : n.nodeValue.length;
      if (e <= s) return;
      let target = n;
      if (s > 0) target = target.splitText(s);
      if (e - s < target.nodeValue.length) target.splitText(e - s);
      const m = document.createElement('mark');
      m.className = 'hl c-' + h.color;
      m.dataset.id = h.id;
      target.parentNode.insertBefore(m, target);
      m.append(target);
      marks.push(m);
    });
    if (marks.length && h.note) marks[marks.length - 1].classList.add('has-note');
    return marks;
  }

  /* =========================================================
     Drawing highlights on pages
     ========================================================= */

  const byPage = p => list.filter(h => h.pdfPage === p);

  /** Original-page mode: coloured boxes over the page image. */
  function decorateFacsimile(box, pdfPage) {
    let layer = box.querySelector('.hl-layer');
    if (layer) layer.innerHTML = '';
    else { layer = document.createElement('div'); layer.className = 'hl-layer'; box.append(layer); }
    for (const h of byPage(pdfPage)) {
      if (!h.rects || !h.rects.length) continue;
      h.rects.forEach((r, k) => {
        const d = document.createElement('div');
        d.className = 'hl-box c-' + h.color;
        d.dataset.id = h.id;
        d.style.cssText = `left:${r[0] * 100}%;top:${r[1] * 100}%;width:${r[2] * 100}%;height:${r[3] * 100}%`;
        if (k === 0) d.classList.add('first');
        layer.append(d);
      });
      if (h.note) {
        const last = h.rects[h.rects.length - 1];
        const pin = document.createElement('div');
        pin.className = 'hl-pin c-' + h.color;
        pin.dataset.id = h.id;
        pin.title = h.note;
        pin.style.cssText = `left:${(last[0] + last[2]) * 100}%;top:${last[1] * 100}%`;
        layer.append(pin);
      }
    }
  }

  /** Once a page's text layer exists, place highlights that were made in Book text. */
  function afterTextLayer(box, pdfPage) {
    const tl = box.querySelector('.textLayer');
    if (!tl) return;
    let changed = false;
    for (const h of byPage(pdfPage)) {
      if (h.rects && h.rects.length) continue;
      const tm = textMap(tl);
      const loc = locate(tm, h, false);
      if (!loc) continue;
      h.rects = rectsOf(toRange(tm, loc), box);
      if (h.rects.length) { Store.putNote(h); changed = true; }
    }
    if (changed) decorateFacsimile(box, pdfPage);
  }

  /** Book-text mode: wrap the matching words in <mark>. */
  function decorateReflow(flow) {
    const ps = [...flow.querySelectorAll('[data-p]')].map(e => +e.dataset.p);
    if (!ps.length || !list.length) return;
    const lo = Math.min(...ps) - 1, hi = Math.max(...ps) + 1;
    const cands = list.filter(h => h.pdfPage >= lo && h.pdfPage <= hi).sort((a, b) => b.text.length - a.text.length);
    for (const h of cands) {
      const tm = textMap(flow);
      const loc = locate(tm, h, true);
      if (loc) wrap(toRange(tm, loc), h);
    }
  }

  /** A range's on-screen boxes as fractions of the page box, merged line by line. */
  function rectsOf(range, box) {
    const b = box.getBoundingClientRect();
    if (!b.width || !b.height) return [];
    let rs = [...range.getClientRects()].filter(r => r.width > 1 && r.height > 1);
    if (!rs.length) return [];
    const hs = rs.map(r => r.height).sort((x, y) => x - y);
    const medH = hs[hs.length >> 1];
    rs = rs.filter(r => r.height < medH * 2.5).sort((p, q) => p.top - q.top || p.left - q.left);
    const lines = [];
    for (const r of rs) {
      const L = lines[lines.length - 1];
      const overlap = L ? Math.min(L.bottom, r.bottom) - Math.max(L.top, r.top) : 0;
      if (L && overlap > Math.min(L.bottom - L.top, r.height) * 0.5 && r.left - L.right < medH * 1.5) {
        L.left = Math.min(L.left, r.left); L.right = Math.max(L.right, r.right);
        L.top = Math.min(L.top, r.top); L.bottom = Math.max(L.bottom, r.bottom);
      } else lines.push({ left: r.left, right: r.right, top: r.top, bottom: r.bottom });
    }
    const f = v => Math.round(v * 10000) / 10000;
    return lines.map(l => [
      f((l.left - b.left) / b.width), f((l.top - b.top) / b.height),
      f((l.right - l.left) / b.width), f((l.bottom - l.top) / b.height),
    ]);
  }

  /* =========================================================
     Selecting text → a new highlight
     ========================================================= */

  /** Text of a range over a PDF text layer, with a space between separate runs (lines). */
  function spacedText(range) {
    const root = range.commonAncestorContainer.nodeType === 1 ? range.commonAncestorContainer : range.commonAncestorContainer.parentNode;
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    const parts = [];
    for (let n = walker.nextNode(); n; n = walker.nextNode()) {
      if (!range.intersectsNode(n)) continue;
      const s = n === range.startContainer ? range.startOffset : 0;
      const e = n === range.endContainer ? range.endOffset : n.nodeValue.length;
      if (e > s) parts.push(n.nodeValue.slice(s, e));
    }
    // re-join words hyphenated across a line break, otherwise put a space between runs
    return parts.reduce((acc, p) => !acc ? p : /[A-Za-z]-$/.test(acc) && /^[a-z]/.test(p) ? acc.slice(0, -1) + p
      : /\s$/.test(acc) || /^\s/.test(p) ? acc + p : acc + ' ' + p, '');
  }

  function capture() {
    const sel = window.getSelection();
    if (!sel || !sel.rangeCount || sel.isCollapsed) return null;
    let range = sel.getRangeAt(0);
    const startEl = range.startContainer.nodeType === 1 ? range.startContainer : range.startContainer.parentElement;
    const page = startEl && startEl.closest('.page');
    if (!page || !page.closest('.slot')) return null;
    const container = page.querySelector('.textLayer') || page.querySelector('.flow');
    if (!container || !container.contains(range.startContainer)) return null;
    if (!container.contains(range.endContainer)) { // keep it to one page
      range = range.cloneRange();
      range.setEnd(container, container.childNodes.length);
    }
    const text = tidy(container.classList.contains('textLayer') ? spacedText(range) : range.toString());
    if (strip(text).length < 2) return null;

    const before = document.createRange();
    before.setStart(container, 0); before.setEnd(range.startContainer, range.startOffset);
    const after = document.createRange();
    after.setStart(range.endContainer, range.endOffset); after.setEnd(container, container.childNodes.length);

    const h = {
      text,
      prefix: tidy(before.toString()).slice(-48),
      suffix: tidy(after.toString()).slice(0, 48),
      rects: null,
    };
    const box = container.closest('.pagebox');
    if (box) {
      h.pdfPage = +box.dataset.page;
      h.rects = rectsOf(range, box);
    } else {
      const el = startEl.closest('[data-p]') || container.querySelector('[data-p]');
      h.pdfPage = el ? +el.dataset.p : 0;
    }
    return { h, rect: range.getBoundingClientRect() };
  }

  async function create(color, withNote) {
    if (!pending) return;
    const doc = opts.getDoc();
    const h = Object.assign(pending.h, {
      id: (crypto.randomUUID ? crypto.randomUUID() : String(Date.now()) + Math.random()),
      bookId: doc.id, color, note: '', created: Date.now(),
    });
    pending = null;
    list.push(h);
    await Store.putNote(h);
    window.getSelection().removeAllRanges();
    hidePop();
    await opts.refresh();
    renderList();
    if (withNote) openNote(h);
  }

  /* =========================================================
     Popover (colours / note / copy / delete)
     ========================================================= */

  function place(el, rect) {
    el.hidden = false;
    const w = el.offsetWidth, hgt = el.offsetHeight;
    let x = rect.left + rect.width / 2 - w / 2;
    let y = rect.top - hgt - 12;
    if (y < 8) y = rect.bottom + 12;
    x = Math.max(8, Math.min(window.innerWidth - w - 8, x));
    y = Math.max(8, Math.min(window.innerHeight - hgt - 8, y));
    el.style.left = x + 'px'; el.style.top = y + 'px';
  }

  function showPop(rect, h) {
    const pop = $('#hl-pop');
    editing = h || null;
    pop.classList.toggle('editing', !!h);
    pop.querySelectorAll('[data-color]').forEach(b => b.classList.toggle('on', !!h && b.dataset.color === h.color));
    pop.querySelector('.pop-note').textContent = h && h.note ? 'Edit note' : 'Note';
    place(pop, rect);
  }
  function hidePop() { $('#hl-pop').hidden = true; editing = null; }

  /** After the mouse is released: offer to highlight a fresh selection. */
  function onSelectionEnd() {
    if (!$('#note-card').hidden) return;
    const c = capture();
    if (!c) { pending = null; return; }
    pending = c;
    showPop(c.rect, null);
  }

  /** Returns the highlight under a click, or null. */
  function hitTest(e) {
    const x = e.clientX, y = e.clientY;
    let el = e.target.closest && e.target.closest('.slot .hl-pin, .slot mark.hl');
    if (!el) { // boxes on original pages sit under the selectable text, so test their geometry
      el = [...document.querySelectorAll('.slot .hl-box')].find(b => {
        const r = b.getBoundingClientRect();
        return x >= r.left && x <= r.right && y >= r.top && y <= r.bottom;
      });
    }
    if (!el) return null;
    return { h: list.find(x => x.id === el.dataset.id), el };
  }

  function openFromClick(e) {
    const hit = hitTest(e);
    if (!hit || !hit.h) return false;
    pending = null;
    if (hit.el.classList.contains('hl-pin')) { openNote(hit.h); return true; }
    const rects = [...document.querySelectorAll(`.slot [data-id="${hit.h.id}"]`)].map(x => x.getBoundingClientRect());
    const r = rects.reduce((a, b) => ({ left: Math.min(a.left, b.left), top: Math.min(a.top, b.top), right: Math.max(a.right, b.right), bottom: Math.max(a.bottom, b.bottom) }));
    showPop({ left: r.left, top: r.top, width: r.right - r.left, bottom: r.bottom }, hit.h);
    return true;
  }

  async function setColor(color) {
    if (pending) return create(color, false);
    if (!editing) return;
    editing.color = color;
    await Store.putNote(editing);
    hidePop();
    await opts.refresh();
    renderList();
  }

  async function remove(h) {
    list = list.filter(x => x !== h);
    await Store.deleteNote(h.id);
    hidePop();
    await opts.refresh();
    renderList();
    opts.toast('Highlight removed', 5000, {
      label: 'Undo', fn: async () => { list.push(h); await Store.putNote(h); await opts.refresh(); renderList(); },
    });
  }

  /* =========================================================
     Note card
     ========================================================= */

  let noteFor = null;
  function openNote(h) {
    hidePop();
    noteFor = h;
    const card = $('#note-card');
    card.className = 'note-card c-' + h.color;
    card.querySelector('.note-quote').textContent = h.text.length > 240 ? h.text.slice(0, 240) + '…' : h.text;
    card.querySelector('.note-page').textContent = 'Page ' + (h.pdfPage + 1);
    const ta = card.querySelector('textarea');
    ta.value = h.note || '';
    card.hidden = false;
    setTimeout(() => ta.focus(), 30);
  }
  async function saveNote() {
    const card = $('#note-card');
    if (!noteFor) { card.hidden = true; return; }
    noteFor.note = card.querySelector('textarea').value.trim();
    await Store.putNote(noteFor);
    noteFor = null;
    card.hidden = true;
    await opts.refresh();
    renderList();
  }
  function cancelNote() { noteFor = null; $('#note-card').hidden = true; }

  /* =========================================================
     Notes panel & export
     ========================================================= */

  function sorted() {
    return [...list].sort((a, b) => a.pdfPage - b.pdfPage ||
      ((a.rects && a.rects[0] ? a.rects[0][1] : 0) - (b.rects && b.rects[0] ? b.rects[0][1] : 0)) || a.created - b.created);
  }

  function renderList() {
    const ol = $('#notes-list');
    if (!ol) return;
    ol.innerHTML = '';
    $('#notes-count').textContent = list.length ? `${list.length} highlight${list.length > 1 ? 's' : ''}` : '';
    $('#btn-export').disabled = !list.length;
    if (!list.length) {
      ol.innerHTML = '<li class="empty">Select some text on a page to highlight it and add a note.</li>';
      return;
    }
    for (const h of sorted()) {
      const li = document.createElement('li');
      li.className = 'c-' + h.color;
      li.innerHTML = '<div class="n-quote"></div><div class="n-note"></div><div class="n-foot"><span class="n-page"></span><button class="n-edit">Note</button><button class="n-del" title="Delete">Delete</button></div>';
      li.querySelector('.n-quote').textContent = h.text.length > 280 ? h.text.slice(0, 280) + '…' : h.text;
      li.querySelector('.n-note').textContent = h.note || '';
      li.querySelector('.n-page').textContent = 'Page ' + (h.pdfPage + 1);
      li.querySelector('.n-edit').textContent = h.note ? 'Edit note' : 'Add note';
      li.addEventListener('click', e => {
        if (e.target.closest('.n-del')) { remove(h); return; }
        if (e.target.closest('.n-edit')) { openNote(h); return; }
        opts.goToPdf(h.pdfPage);
      });
      ol.append(li);
    }
  }

  function exportMarkdown() {
    const doc = opts.getDoc();
    let md = `# ${doc.name}\n\n_Highlights and notes from Folio, ${new Date().toLocaleDateString()}_\n`;
    let page = -1;
    for (const h of sorted()) {
      if (h.pdfPage !== page) { page = h.pdfPage; md += `\n## Page ${page + 1}\n`; }
      md += `\n> ${h.text.replace(/\n/g, ' ')}\n`;
      if (h.note) md += `\n${h.note}\n`;
    }
    const a = document.createElement('a');
    a.href = URL.createObjectURL(new Blob([md], { type: 'text/markdown' }));
    a.download = `${doc.name.replace(/[\\/:*?"<>|]+/g, '').slice(0, 80)} - highlights.md`;
    document.body.append(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(a.href), 2000);
  }

  /* =========================================================
     Wiring
     ========================================================= */

  function init(o) {
    opts = o;
    const pop = $('#hl-pop');
    pop.addEventListener('pointerdown', e => e.preventDefault()); // keep the text selection alive
    pop.querySelectorAll('[data-color]').forEach(b => b.addEventListener('click', () => setColor(b.dataset.color)));
    pop.querySelector('.pop-note').addEventListener('click', () => {
      if (pending) create('yellow', true); else if (editing) openNote(editing);
    });
    pop.querySelector('.pop-copy').addEventListener('click', () => {
      const t = pending ? pending.h.text : editing ? editing.text : '';
      if (t && navigator.clipboard) navigator.clipboard.writeText(t).then(() => opts.toast('Copied'));
      hidePop();
    });
    pop.querySelector('.pop-del').addEventListener('click', () => editing && remove(editing));

    const card = $('#note-card');
    card.querySelector('.note-save').addEventListener('click', saveNote);
    card.querySelector('.note-cancel').addEventListener('click', cancelNote);
    card.querySelector('textarea').addEventListener('keydown', e => {
      e.stopPropagation();
      if (e.key === 'Escape') cancelNote();
      if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) saveNote();
    });
    $('#btn-export').addEventListener('click', exportMarkdown);

    // a selection made with the mouse (or by double/triple click)
    document.addEventListener('mouseup', e => {
      if (e.target.closest('#hl-pop, #note-card, .panel, .bar')) return;
      setTimeout(onSelectionEnd, 10);
    });
    document.addEventListener('selectionchange', () => {
      const sel = window.getSelection();
      if ((!sel || sel.isCollapsed) && pending) { pending = null; hidePop(); }
    });
  }

  async function load(bookId) {
    list = await Store.listNotes(bookId);
    pending = null; hidePop(); cancelNote();
    renderList();
  }

  window.Highlights = {
    init, load, decorateFacsimile, afterTextLayer, decorateReflow, openFromClick, hidePop,
    isOpen: () => !$('#hl-pop').hidden || !$('#note-card').hidden,
    hasPending: () => !!pending,
    count: () => list.length,
  };
})();
