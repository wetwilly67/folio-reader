/* Folio — "Book text" mode.
 * 1. extract(): pull the text out of a PDF and rebuild paragraphs and headings.
 * 2. paginate(): set that text in a book typeface and cut it into pages that fit the page size.
 */
(function () {
  'use strict';

  const idle = () => new Promise(r => setTimeout(r, 0));
  const ENDS_SENTENCE = /[.!?:;"”’)\]…]$/;

  /** Turn the items of one PDF page into lines: {text, x, y, size, right} */
  function linesOf(items) {
    const lines = [];
    let cur = null;
    for (const it of items) {
      if (!it.str && !it.hasEOL) continue;
      const t = it.transform;
      const size = Math.hypot(t[2], t[3]) || it.height || 10;
      const x = t[4], y = t[5];
      if (!cur || Math.abs(y - cur.y) > size * 0.45 || x < cur.right - size * 2) {
        if (cur && cur.text.trim()) lines.push(cur);
        cur = { text: '', x, y, size, right: x };
      }
      if (it.str) {
        const gap = x - cur.right;
        if (cur.text && gap > size * 0.12 && !/\s$/.test(cur.text) && !/^\s/.test(it.str)) cur.text += ' ';
        cur.text += it.str;
        cur.size = Math.max(cur.size, size);
        cur.right = Math.max(cur.right, x + (it.width || 0));
      }
      if (it.hasEOL) { if (cur.text.trim()) lines.push(cur); cur = null; }
    }
    if (cur && cur.text.trim()) lines.push(cur);
    lines.forEach(l => { l.text = l.text.replace(/\s+/g, ' ').trim(); });
    return lines;
  }

  const median = arr => { if (!arr.length) return 0; const s = [...arr].sort((a, b) => a - b); return s[s.length >> 1]; };
  const norm = s => s.toLowerCase().replace(/[\d\s.]+/g, '').slice(0, 60);
  const isRoman = s => /^[ivxlcdm]+$/i.test(s);

  /**
   * @returns {Promise<{blocks:Array<{type:'p'|'h', text:string, page:number}>, chars:number}>}
   */
  async function extract(pdf, onProgress) {
    const pages = [];
    const sizes = [];
    for (let i = 1; i <= pdf.numPages; i++) {
      const page = await pdf.getPage(i);
      const tc = await page.getTextContent();
      const lines = linesOf(tc.items);
      lines.forEach(l => { for (let k = 0; k < Math.min(40, l.text.length); k += 8) sizes.push(Math.round(l.size * 10) / 10); });
      pages.push(lines);
      page.cleanup();
      if (onProgress && i % 4 === 0) { onProgress(i / pdf.numPages * 0.6); await idle(); }
    }
    const body = median(sizes) || 10;

    // running heads / feet: first or last lines that repeat on many pages
    const counts = new Map();
    pages.forEach(lines => {
      [lines[0], lines[1], lines[lines.length - 1], lines[lines.length - 2]].forEach(l => {
        if (!l) return; const k = norm(l.text); if (k) counts.set(k, (counts.get(k) || 0) + 1);
      });
    });
    const repeated = new Set([...counts].filter(([, n]) => n >= Math.max(3, pages.length * 0.3)).map(([k]) => k));

    const blocks = [];
    let chars = 0;
    let para = null;
    const flush = () => { if (para && para.text.trim()) blocks.push(para); para = null; };

    pages.forEach((lines0, pi) => {
      const lines = lines0.filter((l, idx) => {
        const t = l.text.trim();
        if (/^[\d\s\-–—|]+$/.test(t) || (isRoman(t) && t.length < 6)) return false; // page numbers
        if ((idx < 2 || idx >= lines0.length - 2) && repeated.has(norm(t)) && t.length < 90
            && l.size < body * 1.22) return false; // running heads are small; big repeated lines are chapter titles
        return true;
      });
      if (!lines.length) return;
      const lefts = lines.filter(l => Math.abs(l.size - body) < body * 0.15).map(l => l.x);
      const left = lefts.length ? Math.min(...lefts.slice(0, 200)) : Math.min(...lines.map(l => l.x));
      const rights = lines.map(l => l.right).sort((a, b) => b - a);
      const right = rights[Math.min(rights.length - 1, Math.floor(rights.length * 0.2))];
      const gaps = [];
      for (let i = 1; i < lines.length; i++) {
        const g = lines[i - 1].y - lines[i].y;
        if (g > 0 && g < body * 3) gaps.push(g);
      }
      const lead = median(gaps) || body * 1.2;

      lines.forEach((l, i) => {
        chars += l.text.length;
        const prev = lines[i - 1];
        const heading = l.size > body * 1.22 && l.text.length < 120;

        if (heading) {
          if (para && para.type === 'h' && prev && (prev.y - l.y) < l.size * 2.2) {
            para.text += ' ' + l.text; return;
          }
          flush();
          para = { type: 'h', text: l.text, page: pi };
          return;
        }

        let newPara = !para || para.type === 'h';
        if (!newPara && prev) {
          const gap = prev.y - l.y;
          const indented = l.x > left + body * 0.8 && l.x < left + body * 4;
          const prevShort = prev.right < right - body * 2.5;
          if (gap > lead * 1.45 || gap < -body) newPara = true;
          else if (indented) newPara = true;
          else if (prevShort && ENDS_SENTENCE.test(prev.text)) newPara = true;
        }
        if (!newPara && !prev) { // first line on a new page: continue only if the last paragraph was cut mid-sentence
          if (ENDS_SENTENCE.test(para.text) && /^[A-Z“"‘]/.test(l.text)) newPara = true;
        }
        if (newPara) {
          flush();
          para = { type: 'p', text: l.text, page: pi };
        } else if (/[A-Za-z]-$/.test(para.text) && /^[a-z]/.test(l.text)) {
          para.text = para.text.slice(0, -1) + l.text; // re-join a hyphenated word
        } else {
          para.text += ' ' + l.text;
        }
      });
      if (para && para.type === 'h') flush();
    });
    flush();

    blocks.forEach(b => {
      if (b.type === 'p' && /^([*•·#~]\s*){1,5}$/.test(b.text)) b.scene = true;
    });
    if (onProgress) onProgress(0.6);
    return { blocks, chars, pages: pdf.numPages };
  }

  function makeEl(b, cont) {
    const el = document.createElement(b.type === 'h' ? 'h2' : 'p');
    el.textContent = b.text;
    if (b.scene) el.className = 'scene';
    if (b.page != null) el.dataset.p = b.page; // which original page this text came from (for highlights)
    if (cont) el.classList.add('cont');
    return el;
  }

  /**
   * Cut blocks into pages using a hidden measuring page that has exactly the display styles.
   * @param {HTMLElement} measurePage  a .text-page element already in the document (sized and styled)
   * @returns {Promise<Array<{html:string, page:number}>>}  page = PDF page the reflowed page starts on
   */
  async function paginate(blocks, measurePage, onProgress) {
    const flow = measurePage.querySelector('.flow');
    const maxH = flow.clientHeight;
    const out = [];
    let startPdf = blocks.length ? blocks[0].page : 0;
    flow.innerHTML = '';

    const fits = () => flow.scrollHeight <= maxH + 1;
    const finish = () => {
      // never leave a heading stranded at the foot of a page
      const carry = [];
      while (flow.lastElementChild && flow.lastElementChild.tagName === 'H2' && flow.children.length > 1) {
        carry.unshift(flow.lastElementChild); flow.lastElementChild.remove();
      }
      if (flow.firstElementChild && flow.firstElementChild.tagName === 'P' && !flow.firstElementChild.classList.contains('cont')
          && (!out.length)) flow.firstElementChild.classList.add('first');
      out.push({ html: flow.innerHTML, page: startPdf });
      flow.innerHTML = '';
      carry.forEach(c => flow.append(c));
      return carry.length > 0;
    };

    for (let bi = 0; bi < blocks.length; bi++) {
      const b = blocks[bi];
      if (!flow.children.length) startPdf = b.page;
      // a new chapter heading after real content starts a fresh page
      if (b.type === 'h' && flow.children.length && flow.lastElementChild.tagName !== 'H2' && fits()) {
        const used = flow.scrollHeight / maxH;
        if (used > 0.55) { finish(); startPdf = b.page; }
      }
      let el = makeEl(b, false);
      flow.append(el);
      if (fits()) continue;

      if (b.type === 'h') {
        el.remove();
        const carried = finish();
        if (!carried) startPdf = b.page;
        flow.append(el);
        continue;
      }

      // split the paragraph by words
      let words = b.text.split(' ');
      let cont = false;
      while (words.length) {
        if (!el.isConnected) { el = makeEl({ type: 'p', text: '', page: b.page }, cont); flow.append(el); }
        el.textContent = words.join(' ');
        if (fits()) break;
        let lo = 0, hi = words.length;
        while (lo < hi) { // largest prefix that fits
          const mid = (lo + hi + 1) >> 1;
          el.textContent = words.slice(0, mid).join(' ');
          if (fits()) lo = mid; else hi = mid - 1;
        }
        if (lo < 3 && flow.children.length > 1) { // not even a line: push the whole remainder over
          el.remove();
        } else {
          lo = Math.max(lo, 1);
          el.textContent = words.slice(0, lo).join(' ');
          words = words.slice(lo);
          el.classList.add('split'); // last line of a split paragraph is still justified
        }
        finish();
        startPdf = b.page;
        cont = el.classList.contains('split') || cont;
        el = makeEl({ type: 'p', text: '', page: b.page }, cont);
        flow.append(el);
      }
      if (onProgress && bi % 60 === 0) { onProgress(bi / blocks.length); await idle(); }
    }
    if (flow.children.length) finish();
    return out;
  }

  window.Reflow = { extract, paginate };
})();
