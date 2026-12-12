/* Folio — application glue: shelf, opening books, layout, settings, controls. */
(function () {
  'use strict';

  const $ = s => document.querySelector(s);
  const $$ = s => [...document.querySelectorAll(s)];

  const PDFJS_WORKER = 'vendor/pdfjs/pdf.worker.min.js';
  const BOOK_ASPECT = 0.66; // page proportions used for "Book text" mode

  const DEFAULTS = {
    theme: 'cream', grain: 45, warm: 15,
    layout: 'auto', cover: true, sound: true,
    mode: 'facsimile',
    font: "'EB Garamond', serif", size: 19, leading: 150, margin: 10, justify: true,
  };
  const S = Store.getSettings(DEFAULTS);

  const state = {
    doc: null,        // { id, name, pdf, n, aspect }
    cache: new Map(), // facsimile page renders: i -> { w, url }
    dims: new Map(),  // PDF page sizes in points: i -> [w, h]
    text: new Map(),  // PDF text content, for selectable text layers: i -> textContent
    inflight: new Map(),
    reflow: null,     // { blocks, pages, key }
    pdfAnchor: 0,     // PDF page index the reader is on (shared by both modes)
    spread: true,
  };

  /* =========================================================
     Settings → CSS
     ========================================================= */
  function applyLook() {
    document.body.className = 'theme-' + S.theme;
    const root = document.documentElement.style;
    root.setProperty('--grain', S.grain / 100);
    root.setProperty('--warm', S.warm / 100);
    root.setProperty('--book-font', S.font);
    root.setProperty('--book-size', S.size + 'px');
    root.setProperty('--book-leading', S.leading / 100);
    $$('#swatches button').forEach(b => b.classList.toggle('on', b.dataset.theme === S.theme));
    $$('#seg-layout button').forEach(b => b.classList.toggle('on', b.dataset.layout === S.layout));
    $$('#seg-mode button').forEach(b => b.classList.toggle('on', b.dataset.mode === S.mode));
    $('#reflow-opts').classList.toggle('disabled', S.mode !== 'reflow');
  }
  function save() { Store.setSettings(S); }

  function setMargins(pw, ph) {
    const root = document.documentElement.style;
    root.setProperty('--m-side', Math.round(pw * S.margin / 100) + 'px');
    root.setProperty('--m-top', Math.round(ph * 0.075) + 'px');
    root.setProperty('--m-bottom', Math.round(ph * 0.095) + 'px');
  }

  /* =========================================================
     Page-turn sound (synthesised paper rustle)
     ========================================================= */
  let audio = null;
  function rustle() {
    if (!S.sound) return;
    try {
      audio = audio || new (window.AudioContext || window.webkitAudioContext)();
      const ctx = audio, t = ctx.currentTime, len = 0.5;
      const buf = ctx.createBuffer(1, ctx.sampleRate * len, ctx.sampleRate);
      const d = buf.getChannelData(0);
      for (let i = 0; i < d.length; i++) {
        const x = i / d.length;
        // grainy noise with a few crinkles
        d[i] = (Math.random() * 2 - 1) * (Math.random() < 0.02 ? 2.2 : 1) * Math.pow(1 - x, 1.4);
      }
      const src = ctx.createBufferSource(); src.buffer = buf;
      src.playbackRate.value = 0.9 + Math.random() * 0.2;
      const bp = ctx.createBiquadFilter(); bp.type = 'bandpass'; bp.Q.value = 0.7;
      bp.frequency.setValueAtTime(3200, t); bp.frequency.exponentialRampToValueAtTime(900, t + len);
      const hp = ctx.createBiquadFilter(); hp.type = 'highpass'; hp.frequency.value = 350;
      const g = ctx.createGain();
      g.gain.setValueAtTime(0.0001, t);
      g.gain.exponentialRampToValueAtTime(0.16, t + 0.05);
      g.gain.exponentialRampToValueAtTime(0.06, t + 0.22);
      g.gain.exponentialRampToValueAtTime(0.0001, t + len);
      src.connect(bp).connect(hp).connect(g).connect(ctx.destination);
      src.start(t);
    } catch (e) { /* sound is optional */ }
  }

  /* =========================================================
     Facsimile rendering
     ========================================================= */
  function targetWidth() {
    const dpr = Math.min(window.devicePixelRatio || 1, 2.5);
    return Math.min(2600, Math.ceil(flip.pw * dpr * 1.15));
  }

  function renderPage(i) {
    const want = targetWidth();
    const have = state.cache.get(i);
    if (have && have.w >= want * 0.85) {
      state.cache.delete(i); state.cache.set(i, have); // LRU touch
      return Promise.resolve(have.url);
    }
    const key = i + '@' + want;
    if (state.inflight.has(key)) return state.inflight.get(key);
    const doc = state.doc;
    const p = (async () => {
      const page = await doc.pdf.getPage(i + 1);
      const vp1 = page.getViewport({ scale: 1 });
      state.dims.set(i, [vp1.width, vp1.height]);
      const vp = page.getViewport({ scale: want / vp1.width });
      const canvas = document.createElement('canvas');
      canvas.width = Math.round(vp.width); canvas.height = Math.round(vp.height);
      const ctx = canvas.getContext('2d', { alpha: false });
      ctx.fillStyle = '#fff'; ctx.fillRect(0, 0, canvas.width, canvas.height);
      await page.render({ canvasContext: ctx, viewport: vp }).promise;
      page.cleanup();
      const blob = await new Promise(r => canvas.toBlob(r, 'image/jpeg', 0.93));
      const url = URL.createObjectURL(blob);
      canvas.width = canvas.height = 0;
      if (state.doc !== doc) { URL.revokeObjectURL(url); return url; }
      const old = state.cache.get(i);
      if (old) URL.revokeObjectURL(old.url);
      state.cache.delete(i);
      state.cache.set(i, { w: want, url });
      while (state.cache.size > 40) {
        const [k, v] = state.cache.entries().next().value;
        URL.revokeObjectURL(v.url); state.cache.delete(k);
      }
      return url;
    })().finally(() => state.inflight.delete(key));
    state.inflight.set(key, p);
    return p;
  }

  function clearCache() {
    state.cache.forEach(v => URL.revokeObjectURL(v.url));
    state.cache.clear();
    state.dims.clear();
    state.text.clear();
  }

  /* =========================================================
     Page content provider for the flip book
     ========================================================= */
  async function getContent(i) {
    if (S.mode === 'reflow' && state.reflow) {
      const pg = state.reflow.pages[i];
      const tp = document.createElement('div');
      tp.className = 'text-page' + (S.justify ? ' justify' : '');
      tp.lang = 'en';
      const flow = document.createElement('div');
      flow.className = 'flow';
      flow.innerHTML = pg ? pg.html : '';
      Highlights.decorateReflow(flow);
      const folio = document.createElement('div');
      folio.className = 'folio'; folio.textContent = i + 1;
      tp.append(flow, folio);
      return tp;
    }
    const url = await renderPage(i);
    // the printed area: the PDF page fitted inside the book page, so highlights and selectable
    // text line up with the image whatever the page's proportions
    const [w, h] = state.dims.get(i) || [flip.pw, flip.ph];
    const k = Math.min(flip.pw / w, flip.ph / h);
    const bw = w * k / flip.pw, bh = h * k / flip.ph;
    const box = document.createElement('div');
    box.className = 'pagebox';
    box.dataset.page = i;
    box.style.cssText = `left:${(1 - bw) * 50}%;top:${(1 - bh) * 50}%;width:${bw * 100}%;height:${bh * 100}%`;
    const img = document.createElement('div');
    img.className = 'pdf-img';
    img.style.backgroundImage = `url("${url}")`;
    box.append(img);
    Highlights.decorateFacsimile(box, i);
    return box;
  }

  /** Selectable (invisible) text over an original page, so it can be highlighted. */
  async function addTextLayer(box) {
    const doc = state.doc, i = +box.dataset.page;
    if (!doc || box.querySelector('.textLayer')) return;
    try {
      const page = await doc.pdf.getPage(i + 1);
      let tc = state.text.get(i);
      if (!tc) { tc = await page.getTextContent(); state.text.set(i, tc); }
      if (!box.isConnected || state.doc !== doc || !box.clientWidth) return;
      const scale = box.clientWidth / page.getViewport({ scale: 1 }).width;
      const layer = document.createElement('div');
      layer.className = 'textLayer';
      layer.style.setProperty('--scale-factor', scale);
      box.append(layer);
      await pdfjsLib.renderTextLayer({
        textContentSource: tc, container: layer, viewport: page.getViewport({ scale }), textDivs: [],
      }).promise;
      Highlights.afterTextLayer(box, i);
    } catch (e) { console.warn('text layer', e); }
  }

  const flip = new FlipBook($('#book'), {
    getContent,
    onChange: onViewChange,
    onTurnStart: () => { Highlights.hidePop(); rustle(); },
    onShown: pages => pages.forEach(p => { const b = p.querySelector('.pagebox'); if (b) addTextLayer(b); }),
  });

  /* =========================================================
     Views, positions
     ========================================================= */
  function pageCount() {
    if (S.mode === 'reflow' && state.reflow) return state.reflow.pages.length;
    return state.doc ? state.doc.n : 0;
  }

  function buildViews(n) {
    const views = [];
    if (!state.spread) { for (let i = 0; i < n; i++) views.push({ left: null, right: i }); return views; }
    let i = 0;
    if (S.cover) { views.push({ left: null, right: 0 }); i = 1; }
    for (; i < n; i += 2) views.push({ left: i, right: i + 1 < n ? i + 1 : null });
    return views;
  }

  const firstPage = view => (view.left != null ? view.left : view.right);
  const viewOf = (views, page) => Math.max(0, views.findIndex(v => v.left === page || v.right === page));

  function modePageToPdf(i) {
    if (S.mode === 'reflow' && state.reflow) return (state.reflow.pages[i] || {}).page || 0;
    return i;
  }
  // reflowed pages that begin on PDF page p: [first index, count]
  function reflowRun(p) {
    const pages = state.reflow.pages;
    let i = pages.findIndex(pg => pg.page >= p);
    if (i < 0) return [pages.length - 1, 1];
    if (pages[i].page > p) return [Math.max(0, i - 1), 1]; // p starts inside the previous reflowed page
    let n = 0;
    while (i + n < pages.length && pages[i + n].page === p) n++;
    return [i, n];
  }
  function pdfToModePage(p, frac = 0) {
    if (S.mode === 'reflow' && state.reflow) {
      const [i, n] = reflowRun(p);
      return i + Math.min(n - 1, Math.floor(frac * n));
    }
    return Math.max(0, Math.min(state.doc.n - 1, p));
  }

  function onViewChange(v) {
    const view = flip.views[v];
    if (!view || !state.doc) return;
    const n = pageCount();
    const a = firstPage(view);
    const b = view.left != null && view.right != null ? view.right : a;
    state.pdfAnchor = modePageToPdf(a);
    // how far through that PDF page's text we are, so a re-layout keeps your place
    if (S.mode === 'reflow' && state.reflow) {
      const [i0, cnt] = reflowRun(state.pdfAnchor);
      state.anchorFrac = cnt > 1 ? (a - i0 + 0.5) / cnt : 0;
    } else state.anchorFrac = 0;

    $('#page-label').textContent = a === b ? `Page ${a + 1} of ${n}` : `Pages ${a + 1}–${b + 1} of ${n}`;
    const pct = n > 1 ? Math.round(b / (n - 1) * 100) : 100;
    $('#pct-label').textContent = `${pct}% read`;
    const scrub = $('#scrub');
    scrub.max = n; scrub.value = a + 1;
    $('#doc-sub').textContent = S.mode === 'reflow' ? `Book text · from page ${state.pdfAnchor + 1} of the original` : '';

    // the page block thickens on the left as you read
    const thick = Math.max(2, Math.min(16, n / 14));
    const prog = n > 1 ? a / (n - 1) : 0;
    $('.edges-left').style.width = (view.left == null ? 0 : Math.max(1, prog * thick)) + 'px';
    $('.edges-right').style.width = (view.right == null ? 0 : Math.max(1, (1 - prog) * thick)) + 'px';

    Store.setPos(state.doc.id, { pdf: state.pdfAnchor, frac: state.anchorFrac, pct });
    prefetch(v);
  }

  function prefetch(v) {
    if (S.mode === 'reflow') return;
    const want = [];
    for (let d = 1; d <= 2; d++) [v + d, v - d].forEach(k => {
      const view = flip.views[k];
      if (view) [view.left, view.right].forEach(p => p != null && want.push(p));
    });
    want.reduce((pr, p) => pr.then(() => renderPage(p).catch(() => {})), Promise.resolve());
  }

  /* =========================================================
     Layout
     ========================================================= */
  function computeLayout() {
    const full = !!document.fullscreenElement;
    const padX = full ? 28 : 44, padTop = full ? 22 : 74, padBot = full ? 22 : 74;
    const availW = window.innerWidth - padX * 2 - 32;
    const availH = window.innerHeight - padTop - padBot;
    const aspect = S.mode === 'reflow' ? BOOK_ASPECT : state.doc.aspect;

    const spreadH = Math.min(availH, availW / 2 / aspect);
    const singleH = Math.min(availH, availW / aspect);
    let spread;
    if (S.layout === 'spread') spread = true;
    else if (S.layout === 'single') spread = false;
    else spread = spreadH >= singleH * 0.72 && spreadH * aspect >= 260;

    const h = Math.floor(spread ? spreadH : singleH);
    const shiftY = (padTop - padBot) / 2;
    $('#desk').style.transform = `translateY(${shiftY}px)`;
    return { pw: Math.floor(h * aspect), ph: h, spread };
  }

  let relayoutTimer = 0;
  async function relayout(opts = {}) {
    if (!state.doc) return;
    const { pw, ph, spread } = computeLayout();
    const sizeChanged = pw !== flip.pw || ph !== flip.ph || spread !== state.spread;
    state.spread = spread;
    flip.setSize(pw, ph, !spread);
    setMargins(pw, ph);

    let fresh = false;
    if (S.mode === 'reflow') {
      const ok = await ensureReflow();
      if (!ok) return;
      fresh = ok === 'new';
    }
    if (sizeChanged || opts.force || fresh) {
      const views = buildViews(pageCount());
      await flip.setViews(views, viewOf(views, pdfToModePage(state.pdfAnchor, state.anchorFrac)));
    }
  }
  window.addEventListener('resize', () => {
    clearTimeout(relayoutTimer);
    relayoutTimer = setTimeout(() => relayout(), 160);
  });
  document.addEventListener('fullscreenchange', () => {
    $('#btn-full').classList.toggle('on', !!document.fullscreenElement);
    setTimeout(() => relayout(), 60);
  });

  /* =========================================================
     Book text mode
     ========================================================= */
  function showLoading(text) { $('#loading').hidden = !text; if (text) $('#loading-text').textContent = text; }

  let measure = null;
  function measurer() {
    if (!measure) {
      measure = document.createElement('div');
      measure.style.cssText = 'position:fixed;left:-20000px;top:0;visibility:hidden;width:var(--pw);height:var(--ph);';
      measure.innerHTML = '<div class="page"><div class="text-page"><div class="flow"></div></div></div>';
      document.body.append(measure);
    }
    const tp = measure.querySelector('.text-page');
    tp.className = 'text-page' + (S.justify ? ' justify' : '');
    tp.lang = 'en';
    return tp;
  }

  async function ensureReflow() {
    const doc = state.doc;
    const key = [S.font, S.size, S.leading, S.margin, S.justify, flip.pw, flip.ph].join('|');
    if (state.reflow && state.reflow.key === key && state.reflow.doc === doc.id) return true;

    if (!doc.text) {
      showLoading('Reading the text…');
      doc.text = await Reflow.extract(doc.pdf, f => showLoading(`Reading the text… ${Math.round(f * 100)}%`));
      if (state.doc !== doc) return false;
    }
    if (doc.text.chars < doc.n * 80 || !doc.text.blocks.length) {
      showLoading('');
      toast('This PDF has little or no real text (it may be scanned), so it can only be shown as original pages.');
      S.mode = 'facsimile'; save(); applyLook();
      await relayout({ force: true });
      return false;
    }
    showLoading('Setting type…');
    const family = S.font.split(',')[0].replace(/'/g, '');
    try { await document.fonts.load(`${S.size}px "${family}"`); await document.fonts.load(`italic ${S.size}px "${family}"`); } catch { }
    const pages = await Reflow.paginate(doc.text.blocks, measurer(), f => showLoading(`Setting type… ${Math.round(f * 100)}%`));
    showLoading('');
    if (state.doc !== doc) return false;
    state.reflow = { key, doc: doc.id, pages };
    return 'new';
  }

  async function setMode(mode) {
    if (S.mode === mode) return;
    S.mode = mode; save(); applyLook();
    await relayout({ force: true });
  }

  let reflowTimer = 0;
  function reflowSettingChanged() {
    save(); applyLook();
    if (S.mode !== 'reflow') return;
    clearTimeout(reflowTimer);
    reflowTimer = setTimeout(() => relayout({ force: true }), 250);
  }

  /* =========================================================
     Opening books
     ========================================================= */
  function toast(msg, ms = 4200, action) {
    const t = $('#toast'); t.textContent = msg; t.hidden = false;
    if (action) {
      const b = document.createElement('button');
      b.textContent = action.label;
      b.addEventListener('click', () => { t.hidden = true; action.fn(); });
      t.append(b);
    }
    clearTimeout(toast._t); toast._t = setTimeout(() => { t.hidden = true; }, ms);
  }

  function ensurePdfJs() {
    if (!window.pdfjsLib) {
      toast('Could not load the PDF engine (vendor/pdfjs is missing — run "npm install").');
      return false;
    }
    pdfjsLib.GlobalWorkerOptions.workerSrc = PDFJS_WORKER;
    return true;
  }

  function prettyName(file) {
    return file.replace(/\.pdf$/i, '').replace(/[_]+/g, ' ').replace(/\s+/g, ' ').trim();
  }

  async function addFiles(files) {
    if (!ensurePdfJs()) return;
    const pdfs = [...files].filter(f => /pdf$/i.test(f.type) || /\.pdf$/i.test(f.name));
    if (!pdfs.length) { toast('That doesn\'t look like a PDF.'); return; }
    let last = null;
    for (const f of pdfs) {
      const id = `${f.name}|${f.size}|${f.lastModified}`;
      const meta = { id, name: prettyName(f.name), size: f.size, added: Date.now(), lastOpened: Date.now() };
      try {
        const pdf = await pdfjsLib.getDocument({ data: new Uint8Array(await f.arrayBuffer()) }).promise;
        meta.pages = pdf.numPages;
        try {
          const info = await pdf.getMetadata();
          const title = info && info.info && info.info.Title;
          if (title && title.trim().length > 2 && !/^untitled|\.(docx?|indd|pdf)$/i.test(title.trim())) meta.name = title.trim();
        } catch { }
        meta.cover = await coverOf(pdf);
        await pdf.destroy();
        await Store.putBook(meta, f);
        last = meta;
      } catch (e) {
        console.error(e);
        toast(`Couldn't open “${f.name}”.`);
      }
    }
    await renderShelf();
    if (last && pdfs.length === 1) openBook(last.id);
  }

  async function coverOf(pdf) {
    const page = await pdf.getPage(1);
    const vp1 = page.getViewport({ scale: 1 });
    const vp = page.getViewport({ scale: 320 / vp1.width });
    const c = document.createElement('canvas');
    c.width = vp.width; c.height = vp.height;
    await page.render({ canvasContext: c.getContext('2d'), viewport: vp }).promise;
    return c.toDataURL('image/jpeg', 0.8);
  }

  async function openBook(id) {
    if (!ensurePdfJs()) return;
    const list = await Store.listBooks();
    const meta = list.find(b => b.id === id);
    const blob = await Store.getFile(id);
    if (!meta || !blob) { toast('That book is no longer on the shelf.'); return; }

    $('#shelf').hidden = true; $('#reader').hidden = false;
    showLoading('Opening…');
    closePanels();
    if (state.doc) { state.doc.pdf.destroy(); state.doc = null; }
    clearCache();
    state.reflow = null;

    const pdf = await pdfjsLib.getDocument({ data: new Uint8Array(await blob.arrayBuffer()) }).promise;
    const p1 = await pdf.getPage(1);
    const vp = p1.getViewport({ scale: 1 });
    state.doc = { id, name: meta.name, pdf, n: pdf.numPages, aspect: vp.width / vp.height };
    const pos = Store.getPos(id);
    state.pdfAnchor = pos ? pos.pdf : 0;
    state.anchorFrac = pos && pos.frac ? pos.frac : 0;
    $('#doc-title').textContent = meta.name;
    document.title = meta.name + ' — Folio';
    Store.updateBook(id, { lastOpened: Date.now() });
    buildToc();
    await Highlights.load(id);

    await relayout({ force: true });
    showLoading('');
    pokeChrome();
  }

  async function closeBook() {
    if (document.fullscreenElement) document.exitFullscreen().catch(() => { });
    if (state.doc) {
      Store.updateBook(state.doc.id, { pct: (Store.getPos(state.doc.id) || {}).pct || 0 });
      state.doc.pdf.destroy();
    }
    state.doc = null;
    clearCache();
    closePanels();
    Highlights.hidePop();
    $('#reader').hidden = true; $('#shelf').hidden = false;
    document.title = 'Folio — PDF Reader';
    renderShelf();
  }

  /* =========================================================
     Shelf
     ========================================================= */
  async function renderShelf() {
    const books = await Store.listBooks();
    const ul = $('#books');
    ul.innerHTML = '';
    $('#shelf-title').hidden = !books.length;
    for (const b of books) {
      const pos = Store.getPos(b.id);
      const pct = pos ? pos.pct || 0 : 0;
      const notes = await Store.countNotes(b.id);
      const li = document.createElement('li');
      li.innerHTML = `
        <div class="cover"></div>
        <div class="book-name"></div>
        <div class="book-meta">${b.pages || '?'} pages${pct ? ' · ' + pct + '%' : ''}${notes ? ` · ${notes} highlight${notes > 1 ? 's' : ''}` : ''}</div>
        <div class="progress-rule"><i style="width:${pct}%"></i></div>
        <button class="remove" title="Remove from shelf">×</button>`;
      li.querySelector('.cover').style.backgroundImage = b.cover ? `url(${b.cover})` : '';
      li.querySelector('.book-name').textContent = b.name;
      li.addEventListener('click', e => {
        if (e.target.closest('.remove')) {
          e.stopPropagation();
          const extra = notes ? ` Its ${notes} highlight${notes > 1 ? 's' : ''} and notes will be deleted too.` : '';
          if (confirm(`Remove “${b.name}” from your shelf?${extra}`)) Store.removeBook(b.id).then(renderShelf);
          return;
        }
        openBook(b.id);
      });
      ul.append(li);
    }
  }

  /* =========================================================
     Contents
     ========================================================= */
  async function buildToc() {
    const ol = $('#toc-list');
    ol.innerHTML = '';
    const doc = state.doc;
    let outline = null;
    try { outline = await doc.pdf.getOutline(); } catch { }
    if (!outline || !outline.length) {
      ol.innerHTML = '<li class="empty">This PDF has no table of contents.</li>';
      return;
    }
    const rows = [];
    const walk = (items, lvl) => items.forEach(it => { rows.push({ it, lvl }); if (it.items && lvl < 2) walk(it.items, lvl + 1); });
    walk(outline, 0);
    for (const { it, lvl } of rows) {
      let idx = null;
      try {
        let dest = it.dest;
        if (typeof dest === 'string') dest = await doc.pdf.getDestination(dest);
        if (Array.isArray(dest) && dest[0]) idx = typeof dest[0] === 'object' ? await doc.pdf.getPageIndex(dest[0]) : dest[0];
      } catch { }
      if (state.doc !== doc) return;
      const li = document.createElement('li');
      li.className = 'lvl' + lvl;
      li.innerHTML = '<span></span><span></span>';
      li.firstChild.textContent = it.title;
      li.lastChild.textContent = idx != null ? idx + 1 : '';
      if (idx != null) li.addEventListener('click', () => { closePanels(); goToPdf(idx); });
      ol.append(li);
    }
  }

  function goToPdf(pdfIdx) {
    const page = pdfToModePage(pdfIdx);
    flip.go(viewOf(flip.views, page));
  }

  /* =========================================================
     Controls
     ========================================================= */
  const PANELS = { settings: ['#panel', '#btn-settings'], toc: ['#toc', '#btn-toc'], notes: ['#notes', '#btn-notes'] };
  function closePanels() {
    Object.values(PANELS).forEach(([p, b]) => { $(p).hidden = true; $(b).classList.remove('on'); });
  }
  const panelOpen = () => Object.values(PANELS).some(([p]) => !$(p).hidden);
  function togglePanel(which) {
    const [p, b] = PANELS[which];
    const open = $(p).hidden;
    closePanels();
    Highlights.hidePop();
    $(p).hidden = !open;
    $(b).classList.toggle('on', open);
    pokeChrome();
  }
  function toggleFull() {
    if (document.fullscreenElement) document.exitFullscreen();
    else document.documentElement.requestFullscreen().catch(() => toast('Full screen is not available here.'));
  }

  // hide the bars while reading; bring them back on mouse movement
  let chromeTimer = 0;
  function pokeChrome() {
    const r = $('#reader');
    r.classList.remove('chrome-hidden');
    clearTimeout(chromeTimer);
    chromeTimer = setTimeout(() => {
      if (!panelOpen() && !Highlights.isOpen() && !$('#reader').hidden) r.classList.add('chrome-hidden');
    }, document.fullscreenElement ? 1800 : 3200);
  }
  let lastMove = [0, 0];
  window.addEventListener('mousemove', e => {
    if (Math.abs(e.clientX - lastMove[0]) + Math.abs(e.clientY - lastMove[1]) < 4) return;
    lastMove = [e.clientX, e.clientY];
    if (!$('#reader').hidden) pokeChrome();
  });

  // clicks on the desk: left part = back, right part = forward, middle = show/hide controls.
  // Clicks that belong to text (selecting, clearing a selection, opening a highlight) don't turn pages.
  let hadSelection = false, clickTimer = 0;
  $('#desk').addEventListener('pointerdown', () => {
    const s = window.getSelection();
    hadSelection = !!s && !s.isCollapsed;
  });
  $('#desk').addEventListener('click', e => {
    clearTimeout(clickTimer);
    if (flip.justDragged && performance.now() - flip.justDragged < 400) return;
    if (panelOpen()) { closePanels(); return; }
    if (Highlights.openFromClick(e)) return;
    if (Highlights.isOpen()) { Highlights.hidePop(); return; }
    const s = window.getSelection();
    if (hadSelection || (s && !s.isCollapsed) || e.detail > 1) return;
    const act = () => {
      const r = $('#book').getBoundingClientRect();
      const rel = (e.clientX - r.left) / r.width;
      if (rel < 0.3) flip.prev();
      else if (rel > 0.7) flip.next();
      else {
        const r2 = $('#reader');
        if (r2.classList.contains('chrome-hidden')) pokeChrome(); else r2.classList.add('chrome-hidden');
      }
    };
    // on words, wait a moment in case this is the start of a double-click to select a word
    const onText = e.target.closest && e.target.closest('.textLayer span, .flow p, .flow h2');
    if (onText) clickTimer = setTimeout(act, 260); else act();
  });

  let wheelAcc = 0, wheelLock = 0;
  $('#desk').addEventListener('wheel', e => {
    e.preventDefault();
    const now = performance.now();
    if (now < wheelLock) return;
    wheelAcc += Math.abs(e.deltaY) > Math.abs(e.deltaX) ? e.deltaY : e.deltaX;
    if (Math.abs(wheelAcc) > 70) {
      wheelAcc > 0 ? flip.next() : flip.prev();
      wheelAcc = 0; wheelLock = now + 420;
    }
  }, { passive: false });

  window.addEventListener('keydown', e => {
    if ($('#reader').hidden) return;
    if (e.target.matches('textarea')) return;
    if (e.target.matches('input, select') && !/^Arrow/.test(e.key)) return;
    if (e.target.matches('input[type=range]')) return;
    const k = e.key;
    if (k === 'ArrowRight' || k === 'PageDown' || (k === ' ' && !e.shiftKey)) { e.preventDefault(); flip.next(); }
    else if (k === 'ArrowLeft' || k === 'PageUp' || (k === ' ' && e.shiftKey)) { e.preventDefault(); flip.prev(); }
    else if (k === 'Home') flip.go(0);
    else if (k === 'End') flip.go(flip.views.length - 1);
    else if (k === 'f' || k === 'F') toggleFull();
    else if (k === 'a' || k === 'A') togglePanel('settings');
    else if (k === 'c' || k === 'C') togglePanel('toc');
    else if (k === 'n' || k === 'N') togglePanel('notes');
    else if (k === 'Escape') {
      if (Highlights.isOpen()) { Highlights.hidePop(); window.getSelection().removeAllRanges(); }
      else if (panelOpen()) closePanels(); else closeBook();
    }
  });

  $('#btn-shelf').addEventListener('click', closeBook);
  $('#btn-notes').addEventListener('click', () => togglePanel('notes'));
  $('#btn-full').addEventListener('click', toggleFull);
  $('#btn-settings').addEventListener('click', () => togglePanel('settings'));
  $('#btn-toc').addEventListener('click', () => togglePanel('toc'));

  const scrub = $('#scrub');
  scrub.addEventListener('input', () => {
    const n = +scrub.value;
    $('#page-label').textContent = `Page ${n} of ${pageCount()}`;
  });
  scrub.addEventListener('change', () => flip.go(viewOf(flip.views, +scrub.value - 1)));

  // appearance panel
  $$('#swatches button').forEach(b => b.addEventListener('click', () => { S.theme = b.dataset.theme; save(); applyLook(); }));
  $$('#seg-layout button').forEach(b => b.addEventListener('click', () => { S.layout = b.dataset.layout; save(); applyLook(); relayout({ force: true }); }));
  $$('#seg-mode button').forEach(b => b.addEventListener('click', () => setMode(b.dataset.mode)));
  const bindRange = (sel, key, after) => {
    const el = $(sel); el.value = S[key];
    el.addEventListener('input', () => { S[key] = +el.value; after(); });
  };
  bindRange('#opt-grain', 'grain', () => { save(); applyLook(); });
  bindRange('#opt-warm', 'warm', () => { save(); applyLook(); });
  bindRange('#opt-size', 'size', reflowSettingChanged);
  bindRange('#opt-leading', 'leading', reflowSettingChanged);
  bindRange('#opt-margin', 'margin', () => { setMargins(flip.pw, flip.ph); reflowSettingChanged(); });
  const font = $('#opt-font'); font.value = S.font;
  font.addEventListener('change', () => { S.font = font.value; reflowSettingChanged(); });
  const just = $('#opt-justify'); just.checked = S.justify;
  just.addEventListener('change', () => { S.justify = just.checked; reflowSettingChanged(); });
  const cover = $('#opt-cover'); cover.checked = S.cover;
  cover.addEventListener('change', () => { S.cover = cover.checked; save(); relayout({ force: true }); });
  const snd = $('#opt-sound'); snd.checked = S.sound;
  snd.addEventListener('change', () => { S.sound = snd.checked; save(); });

  // shelf: open / drop
  $('#file-input').addEventListener('change', e => { addFiles(e.target.files); e.target.value = ''; });
  const drop = $('#drop');
  ['dragenter', 'dragover'].forEach(t => window.addEventListener(t, e => { e.preventDefault(); drop.classList.add('over'); }));
  ['dragleave', 'drop'].forEach(t => window.addEventListener(t, e => { e.preventDefault(); if (t === 'drop' || !e.relatedTarget) drop.classList.remove('over'); }));
  window.addEventListener('drop', e => { if (e.dataTransfer && e.dataTransfer.files.length) addFiles(e.dataTransfer.files); });

  /* ---------- start ---------- */
  Highlights.init({
    getDoc: () => state.doc,
    refresh: () => flip.show(),
    goToPdf: p => { closePanels(); goToPdf(p); },
    toast,
  });
  applyLook();
  renderShelf();

  // desktop app: PDFs opened from File Explorer ("Open with Folio") arrive here
  if (window.folioNative) {
    window.folioNative.onOpenFile(({ name, data, mtime }) => {
      addFiles([new File([data], name, { type: 'application/pdf', lastModified: mtime })]);
    });
    window.folioNative.ready();
  }
  window.Folio = { state, flip, settings: S, addFiles }; // handy for debugging in the console
})();
