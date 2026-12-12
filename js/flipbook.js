/* Folio — the page-turning engine.
 *
 * The book is a list of "views". A view is what you see while the book lies open:
 *   { left: pageIndex|null, right: pageIndex|null }
 *
 * Turning from view v to v+1 always uses the same staging:
 *   left slot   = views[v].left        (stays put while the leaf turns over it)
 *   right slot  = views[v+1].right     (revealed under the leaf)
 *   leaf front  = views[v].right
 *   leaf back   = views[v+1].left      (blank paper in single-page mode)
 * and a progress value p that goes 0 → 1. Turning back is the same staging with p going 1 → 0.
 *
 * The leaf is made of N narrow vertical strips nested inside each other, each hinged on the
 * previous one, so the sheet can bend into a curl as it lifts instead of swinging like a board.
 */
(function () {
  'use strict';

  const STRIPS = 14;

  class FlipBook {
    /**
     * @param {HTMLElement} bookEl
     * @param {{ getContent:(i:number)=>Promise<HTMLElement>|HTMLElement, onChange?:(v:number)=>void, onTurnStart?:()=>void }} opts
     */
    constructor(bookEl, opts) {
      this.book = bookEl;
      this.spread = bookEl.querySelector('.spread');
      this.opts = opts;
      this.views = [];
      this.v = 0;
      this.single = false;
      this.pw = 400; this.ph = 600;
      this.busy = false;
      this.queue = 0;
      this.drag = null;

      this.slotL = this._slot('slot-left');
      this.slotR = this._slot('slot-right');
      this.spread.append(this.slotL, this.slotR);

      this._bindPointer();
    }

    _slot(cls) {
      const el = document.createElement('div');
      el.className = 'slot ' + cls;
      const cast = document.createElement('div');
      cast.className = 'cast';
      el.append(cast);
      el._cast = cast;
      return el;
    }

    /* ---------- configuration ---------- */

    setViews(views, v) {
      this.views = views;
      this.v = Math.max(0, Math.min(views.length - 1, v || 0));
      this._cancel();
      return this.show();
    }

    setSize(pw, ph, single) {
      this.pw = pw; this.ph = ph; this.single = single;
      this.book.style.setProperty('--pw', pw + 'px');
      this.book.style.setProperty('--ph', ph + 'px');
      document.documentElement.style.setProperty('--pw', pw + 'px');
      document.documentElement.style.setProperty('--ph', ph + 'px');
      this.book.classList.toggle('single', single);
    }

    /* ---------- building pages ---------- */

    /** purpose: 'slot' (stays on screen, interactive), 'stage' (under a turning leaf), 'leaf' (cloned into strips) */
    async _page(index, side, purpose) {
      const page = document.createElement('div');
      page.className = 'page side-' + side;
      if (index == null) { page.classList.add('blank'); return page; }
      const c = await this.opts.getContent(index, purpose);
      if (c) page.append(c);
      return page;
    }

    _setSlot(slot, pageEl) {
      [...slot.children].forEach(ch => { if (ch !== slot._cast) ch.remove(); });
      if (pageEl) slot.insertBefore(pageEl, slot._cast);
      slot._cast.style.opacity = 0;
    }

    _updateBookClass() {
      const view = this.views[this.v] || {};
      this.book.classList.toggle('cover-view', !this.single && view.left == null);
      this.book.classList.toggle('end-view', !this.single && view.right == null && view.left != null);
    }

    async show() {
      const view = this.views[this.v];
      if (!view) return;
      const token = this._token = (this._token || 0) + 1;
      const [L, R] = await Promise.all([
        this.single || view.left == null ? null : this._page(view.left, 'left', 'slot'),
        view.right == null ? null : this._page(view.right, 'right', 'slot'),
      ]);
      if (token !== this._token) return;
      this._setSlot(this.slotL, L);
      this._setSlot(this.slotR, R);
      this._updateBookClass();
      this.opts.onShown && this.opts.onShown([L, R].filter(Boolean));
      this.opts.onChange && this.opts.onChange(this.v);
    }

    /* ---------- the leaf ---------- */

    _buildLeaf(frontPage, backPage) {
      const leaf = document.createElement('div');
      leaf.className = 'leaf';
      const w = this.pw / STRIPS;
      const strips = [];
      let parent = leaf;
      for (let k = 0; k < STRIPS; k++) {
        const s = document.createElement('div');
        s.className = 'strip';
        s.style.left = (k === 0 ? 0 : w) + 'px';
        s.style.width = (w + (k < STRIPS - 1 ? 1 : 0)) + 'px'; // 1px overlap hides seams

        const front = this._face('front', frontPage, -k * w);
        const back = this._face('back', backPage, -(this.pw - (k + 1) * w));
        s.append(front, back);
        s._shadeF = front._shade; s._shadeB = back._shade; s._glossF = front._gloss;
        parent.append(s);
        strips.push(s);
        parent = s;
      }
      leaf._strips = strips;
      return leaf;
    }

    _face(kind, pageEl, offset) {
      const f = document.createElement('div');
      f.className = 'face ' + kind;
      const slice = document.createElement('div');
      slice.className = 'slice';
      slice.style.left = offset + 'px';
      const clone = pageEl.cloneNode(true);
      clone.querySelectorAll('.textLayer').forEach(t => t.remove());
      slice.append(clone);
      const shade = document.createElement('div'); shade.className = 'shade';
      const gloss = document.createElement('div'); gloss.className = 'gloss';
      f.append(slice, shade, gloss);
      f._shade = shade; f._gloss = gloss;
      return f;
    }

    /** Pose the leaf for progress p (0..1). dir = +1 when moving forward, -1 when moving back. */
    _pose(p, dir, lift) {
      const st = this.stage;
      if (!st) return;
      const strips = st.leaf._strips;
      const base = p * 180;
      // the free edge leads the motion, so the sheet bows into a curl
      const curl = Math.sin(p * Math.PI) * (lift != null ? lift : 1) * 48 * dir;
      const step = curl / (strips.length - 1);
      let phi = 0;
      for (let k = 0; k < strips.length; k++) {
        const a = k === 0 ? base : step;
        phi += a;
        const s = strips[k];
        s.style.transform = `rotateY(${-a}deg)`;
        const r = phi * Math.PI / 180;
        const facing = Math.abs(Math.cos(r));
        // darker as a strip turns away from the light; the back is a touch darker still
        s._shadeF.style.opacity = ((1 - facing) * 0.55).toFixed(3);
        s._shadeB.style.opacity = ((1 - facing) * 0.6 + 0.04).toFixed(3);
        // a narrow highlight where the paper rolls over
        s._glossF.style.opacity = (Math.max(0, Math.sin(r * 2)) * 0.35 * Math.sin(p * Math.PI)).toFixed(3);
      }
      const shadow = Math.sin(p * Math.PI);
      // shadow falls on the page about to be revealed / about to be covered
      this.slotR._cast.style.opacity = (shadow * (1 - p) * 1.4).toFixed(3);
      this.slotL._cast.style.opacity = (shadow * p * 1.4).toFixed(3);
    }

    async _stage(v) {
      const a = this.views[v], b = this.views[v + 1];
      if (!a || !b) return null;
      const [L, R, F, B] = await Promise.all([
        this.single || a.left == null ? null : this._page(a.left, 'left', 'stage'),
        b.right == null ? null : this._page(b.right, 'right', 'stage'),
        this._page(a.right, 'right', 'leaf'),
        this.single ? this._page(null, 'left') : this._page(b.left, 'left', 'leaf'),
      ]);
      this._token = (this._token || 0) + 1; // invalidate any pending show()
      this._setSlot(this.slotL, L);
      this._setSlot(this.slotR, R);
      const leaf = this._buildLeaf(F, B);
      this.spread.append(leaf);
      this.stage = { v, leaf };
      return this.stage;
    }

    _unstage() {
      if (this.stage) this.stage.leaf.remove();
      this.stage = null;
    }

    _cancel() {
      if (this._raf) cancelAnimationFrame(this._raf);
      this._raf = null;
      this._unstage();
      this.busy = false;
      this.drag = null;
    }

    _animate(from, to, dir, ms, lift) {
      return new Promise(resolve => {
        const t0 = performance.now();
        const dur = ms * Math.max(0.25, Math.abs(to - from));
        const ease = t => t < .5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2;
        const tick = now => {
          const t = Math.min(1, (now - t0) / dur);
          const e = ease(t);
          this._pose(from + (to - from) * e, dir, lift);
          if (t < 1) this._raf = requestAnimationFrame(tick);
          else { this._raf = null; resolve(); }
        };
        this._raf = requestAnimationFrame(tick);
      });
    }

    /* ---------- public turning API ---------- */

    canNext() { return this.v < this.views.length - 1; }
    canPrev() { return this.v > 0; }

    async next() { return this._turn(+1); }
    async prev() { return this._turn(-1); }

    async _turn(dir) {
      if (this.busy) { this.queue = dir; return; }
      if (dir > 0 ? !this.canNext() : !this.canPrev()) { this._bump(dir); return; }
      this.busy = true;
      const v = dir > 0 ? this.v : this.v - 1;
      await this._stage(v);
      if (!this.stage) { this.busy = false; return; }
      this.opts.onTurnStart && this.opts.onTurnStart();
      this.v = dir > 0 ? this.v + 1 : this.v - 1;
      this._updateBookClass();
      const quick = this.queue ? 0.6 : 1;
      this.queue = 0;
      if (dir > 0) { this._pose(0, 1); await this._animate(0, 1, 1, 720 * quick); }
      else { this._pose(1, -1); await this._animate(1, 0, -1, 720 * quick); }
      await this._finish();
    }

    async _finish() {
      await this.show();
      this._unstage();
      this.busy = false;
      if (this.queue) { const q = this.queue; this.queue = 0; this._turn(q); }
    }

    async go(v) {
      v = Math.max(0, Math.min(this.views.length - 1, v));
      if (v === this.v) return;
      if (Math.abs(v - this.v) === 1) return this._turn(v > this.v ? 1 : -1);
      this._cancel();
      this.v = v;
      await this.show();
    }

    _bump(dir) { // a small nudge when there is nothing more to turn
      this.book.animate([
        { translate: '0 0' }, { translate: `${-dir * 8}px 0` }, { translate: '0 0' },
      ], { duration: 260, easing: 'ease-out' });
    }

    /* ---------- dragging a page by its corner ---------- */

    _bindPointer() {
      const el = this.book.parentElement; // the desk
      el.addEventListener('pointerdown', e => this._down(e));
      window.addEventListener('pointermove', e => this._move(e));
      window.addEventListener('pointerup', e => this._up(e));
      window.addEventListener('pointercancel', e => this._up(e, true));
    }

    _geom() {
      const r = this.slotR.getBoundingClientRect();
      return { spineX: r.left, width: this.pw };
    }

    _down(e) {
      if (this.busy || e.button !== 0) return;
      // pressing on words starts a text selection, not a page turn
      if (e.target.closest && e.target.closest('.textLayer span, .flow p, .flow h2, .hl-pin, .hl-pop, .note-card')) return;
      const r = this.book.getBoundingClientRect();
      if (e.clientY < r.top || e.clientY > r.bottom) return;
      const { spineX, width } = this._geom();
      const x = e.clientX;
      const grab = Math.max(56, width * 0.2);
      let dir = 0;
      if (x > spineX + width - grab && x < spineX + width + 40) dir = 1;
      else if (this.single ? (x < spineX + grab && x > spineX - 40) : (x < spineX - width + grab && x > spineX - width - 40)) dir = -1;
      if (!dir) return;
      this.drag = { dir, x0: x, t0: performance.now(), staged: false, moved: false, p: dir > 0 ? 0 : 1, pid: e.pointerId };
      e.preventDefault();
    }

    async _move(e) {
      const d = this.drag;
      if (!d || e.pointerId !== d.pid) return;
      const dx = e.clientX - d.x0;
      if (!d.moved && Math.abs(dx) < 6) return;
      d.moved = true;
      if (!d.staged) {
        if (d.dir > 0 ? !this.canNext() : !this.canPrev()) { this.drag = null; return; }
        d.staged = 'pending';
        this.busy = true;
        await this._stage(d.dir > 0 ? this.v : this.v - 1);
        if (!this.drag) { this._unstage(); this.busy = false; return; }
        d.staged = true;
        this.opts.onTurnStart && this.opts.onTurnStart();
      }
      if (d.staged !== true) return;
      const span = this.single ? this.pw * 1.4 : this.pw * 2;
      let p = d.dir > 0 ? -dx / span : 1 - dx / span;
      p = Math.max(0, Math.min(1, p));
      d.p = p;
      const now = performance.now();
      const px = d.lastX != null ? d.lastX : d.x0, pt = d.lastT != null ? d.lastT : d.t0;
      d.vx = (e.clientX - px) / Math.max(1, now - pt); // px per ms
      d.lastX = e.clientX; d.lastT = now;
      this._pose(p, d.dir, 1.25);
    }

    async _up(e, cancelled) {
      const d = this.drag;
      if (!d || (e && e.pointerId !== d.pid)) return;
      this.drag = null;
      if (!d.moved) return; // plain clicks are handled by the app
      this.justDragged = performance.now();
      if (d.staged !== true) { // still loading pages: wait for the leaf, then decide
        const wait = () => this.stage ? Promise.resolve() : new Promise(r => setTimeout(r, 30)).then(wait);
        if (d.staged === 'pending') await wait();
        else return;
      }
      // decide: complete or fall back, using distance and flick speed
      const vel = d.vx || 0;
      const forwardish = d.dir > 0 ? (d.p > 0.33 || vel < -0.5) : (d.p < 0.67 || vel > 0.5);
      const complete = !cancelled && forwardish;
      let target;
      if (d.dir > 0) target = complete ? 1 : 0;
      else target = complete ? 0 : 1;
      await this._animate(d.p, target, d.dir, 620, 1.25);
      if (complete) this.v = d.dir > 0 ? this.v + 1 : this.v - 1;
      this._updateBookClass();
      await this._finish();
    }
  }

  window.FlipBook = FlipBook;
})();
