/* Money Tracker — IndexedDB wrapper. Every write is one atomic transaction with strict durability,
   and the UI only reports "saved" after the transaction has completed. */
(function () {
  'use strict';
  const MT = (window.MT = window.MT || {});
  const NAME = 'money-tracker';
  const VERSION = 1;
  let dbp = null;

  const D = (MT.db = { memory: false });

  function open() {
    if (dbp) return dbp;
    dbp = new Promise((resolve, reject) => {
      let req;
      try {
        req = indexedDB.open(NAME, VERSION);
      } catch (e) {
        reject(e);
        return;
      }
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains('tx')) db.createObjectStore('tx', { keyPath: 'id' }).createIndex('date', 'date');
        ['categories', 'recurring', 'snapshots'].forEach((n) => {
          if (!db.objectStoreNames.contains(n)) db.createObjectStore(n, { keyPath: 'id' });
        });
        if (!db.objectStoreNames.contains('meta')) db.createObjectStore('meta', { keyPath: 'key' });
      };
      req.onsuccess = () => {
        const db = req.result;
        db.onversionchange = () => db.close();
        resolve(db);
      };
      req.onerror = () => reject(req.error);
      req.onblocked = () => reject(new Error('Storage is blocked by another open copy of the app.'));
    });
    return dbp;
  }

  D.init = async () => {
    try {
      await open();
    } catch (e) {
      D.memory = true;
      D.error = e;
    }
    return !D.memory;
  };

  D.all = async (store) => {
    if (D.memory) return [];
    const db = await open();
    return new Promise((resolve, reject) => {
      const t = db.transaction(store, 'readonly');
      const q = t.objectStore(store).getAll();
      q.onsuccess = () => resolve(q.result || []);
      q.onerror = () => reject(q.error);
    });
  };

  // Read the data and its revision from one point in time. Never attach a
  // fresh revision to the possibly older entries displayed in another window.
  const ledgerStores = ['tx', 'categories', 'recurring'];
  D.ledger = async () => {
    if (D.memory) return [[], [], [], []];
    const db = await open();
    const stores = [...ledgerStores, 'meta'];
    return new Promise((resolve, reject) => {
      const t = db.transaction(stores, 'readonly');
      const reads = stores.map((store) => t.objectStore(store).getAll());
      reads[reads.length - 1].onsuccess = () => resolve(reads.map((r) => r.result));
      t.onabort = () => reject(t.error || new Error('Could not read the saved entries.'));
    });
  };

  /* ops: [{store, put: obj} | {store, del: key} | {store, clear: true}] — all applied atomically */
  D.recoveryChecks = true;
  D.write = async (ops, verifyLedger = false) => {
    if (!ops.length || D.memory) return;
    const expected = MT.store.meta.recovery?.epoch;
    // At first load the store may seed missing default categories. That is
    // not a user edit and must never trigger an upload of a damaged ledger
    // or bypass the clean post-recovery comparison.
    const changesLedger = MT.store.ready && ops.some((o) => ledgerStores.includes(o.store) ||
      (o.store === 'meta' && o.put?.key === 'settings'));
    const changesCloud = ops.some((o) => o.store === 'meta' && o.put?.key === 'cloud');
    const expectedCloud = changesCloud && JSON.stringify(MT.store.meta.cloud);
    const db = await open();
    const extra = verifyLedger ? ledgerStores : [];
    const stores = Array.from(new Set(['meta', ...extra, ...ops.map((o) => o.store)]));
    return new Promise((resolve, reject) => {
      let t;
      try {
        t = db.transaction(stores, 'readwrite', { durability: 'strict' });
      } catch (e) {
        t = db.transaction(stores, 'readwrite');
      }
      // A page opened before a replacement must reload before writing again.
      const meta = t.objectStore('meta');
      const check = meta.get('recovery');
      const cloud = changesCloud && meta.get('cloud');
      const revision = (changesLedger || changesCloud) && meta.get('ledgerRev');
      let savedRev;
      // Compare only at replacement and resume. Queue all reads in this same
      // transaction, then write from the final request's success callback.
      const reads = extra.map((store) => t.objectStore(store).getAll());
      const last = verifyLedger ? meta.get('settings') : revision || check;
      last.onsuccess = () => {
        if (check.result?.value?.epoch !== expected ||
            (changesCloud && JSON.stringify(cloud.result?.value) !== expectedCloud) ||
            (verifyLedger && !MT.store.matchesLedger(reads.map((r) => r.result), last.result?.value))) {
          t.abort();
          reject(new Error('Data changed in another window. Reopen Tally before saving.'));
          return;
        }
        try {
          ops.forEach((o) => {
            const s = t.objectStore(o.store);
            if (o.clear) s.clear();
            else if ('del' in o) s.delete(o.del);
            else s.put(o.put);
          });
          // Either both the change and its pending revision commit, or neither
          // does. A later upload status write cannot erase a newer revision.
          if (revision) savedRev = revision.result?.value ?? 0;
          if (changesLedger) {
            savedRev++;
            if (!Number.isSafeInteger(savedRev)) throw new Error('Could not record the backup revision.');
            meta.put({ key: 'ledgerRev', value: savedRev });
          }
        } catch (e) {
          t.abort();
          reject(e);
        }
      };
      t.oncomplete = () => {
        if (revision) MT.store.meta.ledgerRev = savedRev;
        resolve();
      };
      t.onerror = () => reject(t.error || new Error('Could not save.'));
      t.onabort = () => reject(t.error || new Error('Save was cancelled.'));
    });
  };

  /* Ask the browser to never evict our storage (Chrome grants this to installed apps) */
  D.persist = async () => {
    try {
      if (!navigator.storage || !navigator.storage.persist) return null;
      if (await navigator.storage.persisted()) return true;
      return await navigator.storage.persist();
    } catch (e) {
      return null;
    }
  };
  D.persisted = async () => {
    try {
      return navigator.storage && navigator.storage.persisted ? await navigator.storage.persisted() : null;
    } catch (e) {
      return null;
    }
  };
})();
