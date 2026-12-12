/* Folio — persistence: books live in IndexedDB, settings/positions in localStorage. */
(function () {
  'use strict';

  const DB_NAME = 'folio';
  const DB_VER = 1;
  let dbp = null;

  function db() {
    if (!dbp) {
      dbp = new Promise((resolve, reject) => {
        const req = indexedDB.open(DB_NAME, DB_VER);
        req.onupgradeneeded = () => {
          const d = req.result;
          if (!d.objectStoreNames.contains('books')) d.createObjectStore('books', { keyPath: 'id' });
          if (!d.objectStoreNames.contains('files')) d.createObjectStore('files');
        };
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => reject(req.error);
      });
    }
    return dbp;
  }

  function tx(store, mode, fn) {
    return db().then(d => new Promise((resolve, reject) => {
      const t = d.transaction(store, mode);
      const s = t.objectStore(store);
      const out = fn(s);
      t.oncomplete = () => resolve(out instanceof IDBRequest ? out.result : out);
      t.onerror = () => reject(t.error);
      t.onabort = () => reject(t.error);
    }));
  }

  const Store = {
    async listBooks() {
      try {
        const all = await tx('books', 'readonly', s => s.getAll());
        return (all || []).sort((a, b) => (b.lastOpened || 0) - (a.lastOpened || 0));
      } catch (e) { console.warn(e); return []; }
    },
    async putBook(meta, blob) {
      await tx('books', 'readwrite', s => s.put(meta));
      if (blob) await tx('files', 'readwrite', s => s.put(blob, meta.id));
    },
    async updateBook(id, patch) {
      const cur = await tx('books', 'readonly', s => s.get(id));
      if (!cur) return;
      await tx('books', 'readwrite', s => s.put(Object.assign(cur, patch)));
    },
    async getFile(id) { return tx('files', 'readonly', s => s.get(id)); },
    async removeBook(id) {
      await tx('books', 'readwrite', s => s.delete(id));
      await tx('files', 'readwrite', s => s.delete(id));
      localStorage.removeItem('folio.pos.' + id);
    },

    getPos(id) {
      try { return JSON.parse(localStorage.getItem('folio.pos.' + id)) || null; } catch { return null; }
    },
    setPos(id, pos) { localStorage.setItem('folio.pos.' + id, JSON.stringify(pos)); },

    getSettings(defaults) {
      try { return Object.assign({}, defaults, JSON.parse(localStorage.getItem('folio.settings')) || {}); }
      catch { return Object.assign({}, defaults); }
    },
    setSettings(s) { localStorage.setItem('folio.settings', JSON.stringify(s)); },
  };

  window.Store = Store;
})();
