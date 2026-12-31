/* Tally — encrypted backup to your own Google Drive.
   After every change, a fresh backup is encrypted on this phone with a passphrase only you know,
   then uploaded to Tally's hidden app folder in your Drive. Google stores it but can't read it.
   One file per day is kept (the latest state of that day): the last 30 days, then one a month for a year. */
(function () {
  'use strict';
  const MT = window.MT;
  const U = MT.util;
  const S = MT.store;
  const UI = MT.ui;
  const C = (MT.cloud = {});

  const SCOPE = 'https://www.googleapis.com/auth/drive.appdata';
  const API = 'https://www.googleapis.com/drive/v3/files';
  const UPLOAD = 'https://www.googleapis.com/upload/drive/v3/files';
  const ITER = 600000; /* PBKDF2-SHA256 rounds: slow enough to make guessing a passphrase impractical */
  const TOKEN_KEY = 'mt-gtoken';
  const STATE_KEY = 'mt-gstate';
  const DEBOUNCE = 3000;
  const PREFIX = 'tally-';

  let token = null; /* { value, exp } in memory, mirrored to localStorage on this phone only */
  let key = null; /* the AES key made from your passphrase (cannot be read back out) */
  let gisClient = null;
  let gisLoading = null;
  let tokenWaiters = [];
  let timer = null;
  let busy = false;
  let again = false;
  let listCache = null;
  C.status = { uploading: false };

  // The recovery record lives outside the cloud settings. Late dirty/status
  // writes must never release the hold. All Drive writes share the same lock.
  const lockName = 'tally-drive-recovery';
  let restoring = false;
  let stale = false;
  C.held = () => !!S.meta.recovery?.held;
  const blocked = () => restoring || stale || C.held();
  const exclusive = async (fn, immediate = false) => {
    if (!navigator.locks?.request) throw new Error('Use an updated browser with Web Locks for safe Drive backup and restore.');
    return navigator.locks.request(lockName, { ifAvailable: immediate }, async (lock) => {
      if (!lock) throw new Error('Backup or restore in progress. Wait for it to finish and try again.');
      const meta = await MT.db.all('meta');
      const value = (key) => meta.find((m) => m.key === key)?.value;
      const saved = value('recovery');
      const cloud = value('cloud');
      if (saved?.epoch !== S.meta.recovery?.epoch || saved?.held !== S.meta.recovery?.held ||
          ['clientId', 'salt', 'iter', 'since', 'enabled', 'resumed'].some((k) => cloud?.[k] !== cfg()?.[k])) {
        stale = true;
        UI.refreshCloud();
        throw new Error('Data changed in another window. Reopen Tally.');
      }
      // Another window may already have completed a backup, or saved more
      // entries. Refresh the status under the lock before deciding what to do.
      S.meta.cloud = cloud;
      S.meta.ledgerRev = value('ledgerRev') ?? 0;
      return fn();
    });
  };
  // An older open page may still hold an enabled configuration in memory
  // and will not take our lock. Ask the controlling worker before replacing.
  const checkWindows = async () => {
    if (location.protocol !== 'https:') return;
    const controller = navigator.serviceWorker?.controller;
    const retry = 'Cannot check for older windows. Close all Tally windows and reopen the updated app.';
    if (!controller) throw new Error(retry);
    const channel = new MessageChannel();
    let timeout;
    try {
      await new Promise((resolve, reject) => {
        timeout = setTimeout(() => reject(new Error(retry)), 4000);
        channel.port1.onmessage = ({ data }) => {
          if (data === 'only-window' && navigator.serviceWorker.controller === controller) resolve();
          else reject(new Error('Close other Tally windows before replacing data.'));
        };
        controller.postMessage('tally-check-recovery-windows', [channel.port2]);
      });
    } finally {
      clearTimeout(timeout);
      channel.port1.close();
    }
  };
  C.protectRestore = async (sourceId, apply) => {
    if (restoring || stale || MT.db.memory) throw new Error('Cannot safely restore now. Reopen Tally.');
    restoring = true;
    clearTimeout(timer);
    again = false;
    try {
      return await exclusive(async () => {
        await checkWindows();
        await apply({ held: true, configured: C.enabled(), epoch: U.uid('restore'), sourceId: sourceId || null });
        listCache = null;
      }, true);
    } finally {
      restoring = false;
      if (!blocked() && C.enabled() && C.pending()) schedule();
      // A rendering problem after commit must not invite a second replacement.
      try { UI.refreshCloud(); } catch (e) { console.error(e); }
    }
  };

  const cfg = () => S.meta.cloud || null;
  // Old installations start at revision zero. Honour an outstanding 1.11.1
  // marker and explicit requests, even when no new entry has been made.
  C.pending = () => !!cfg()?.dirty || (S.meta.ledgerRev ?? 0) > (cfg()?.uploadedRev ?? 0);
  // While held, retain the review controls and key without active uploads.
  C.enabled = () => !!(cfg()?.clientId && cfg().salt &&
    (C.held() ? S.meta.recovery.configured : (S.meta.recovery?.active ? cfg().resumed : cfg().enabled)));
  C.supported = () => !!(window.crypto && crypto.subtle && window.fetch && !MT.PREVIEW);
  const saveCfg = async (patch) => {
    if (restoring || C.held()) throw new Error('Review the restored data before changing Drive backup.');
    // Older versions could leave a persistent override after an interrupted request.
    const next = Object.assign({}, cfg() || {}, patch, { allowShrink: false });
    await S.setMeta('cloud', next);
    return next;
  };

  /* ---------- encoding helpers ---------- */
  const te = new TextEncoder();
  const td = new TextDecoder();
  const b64 = (buf) => {
    const bytes = new Uint8Array(buf);
    let s = '';
    for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
    return btoa(s);
  };
  const unb64 = (s) => {
    const bin = atob(s);
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
  };
  const canGzip = () => typeof CompressionStream === 'function' && typeof DecompressionStream === 'function';
  const pipe = (bytes, stream) => new Response(new Blob([bytes]).stream().pipeThrough(stream)).arrayBuffer();

  // A legacy app sees backup off after recovery. If it saves an edit, its
  // next launch in this version must not report the old upload as current.
  // Ignore export time and IndexedDB row order. Never store another ledger.
  const ledgerStamp = async (data) => {
    const ordered = (rows) => rows.slice().sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
    const bytes = te.encode(JSON.stringify([ordered(data.tx), ordered(data.categories),
      ordered(data.recurring), data.settings]));
    return b64(await crypto.subtle.digest('SHA-256', bytes));
  };
  C.checkResumedLedger = async () => {
    if (!S.meta.recovery?.active || C.held() || !cfg()?.resumed || C.pending()) return;
    try {
      if (cfg().stamp === await ledgerStamp(S.exportData())) return;
      const recovery = { held: true, configured: true, epoch: U.uid('review') };
      await MT.db.write([{ store: 'meta', put: { key: 'recovery', value: recovery } }], true);
      S.meta.recovery = recovery;
    } catch (e) {
      // Keep local records accessible but refuse uploads from an unchecked page.
      stale = true;
    }
  };

  /* ---------- encryption ---------- */
  C.deriveKey = async (pass, salt, iter) => {
    const base = await crypto.subtle.importKey('raw', te.encode(String(pass).normalize('NFKC')), 'PBKDF2', false, ['deriveKey']);
    return crypto.subtle.deriveKey({ name: 'PBKDF2', salt: salt, iterations: iter || ITER, hash: 'SHA-256' }, base, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
  };
  C.encrypt = async (obj, k, saltB64, iter) => {
    let bytes = te.encode(JSON.stringify(obj));
    const z = canGzip() ? 'gzip' : 'none';
    if (z === 'gzip') bytes = new Uint8Array(await pipe(bytes, new CompressionStream('gzip')));
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const ct = await crypto.subtle.encrypt({ name: 'AES-GCM', iv: iv }, k, bytes);
    return JSON.stringify({ app: 'tally-cloud', v: 1, kdf: 'PBKDF2-SHA256', iter: iter || ITER, salt: saltB64, iv: b64(iv), z: z, ct: b64(ct) });
  };
  /* returns the backup object, or throws 'wrong-pass' / 'not-tally' */
  C.decrypt = async (text, pass, knownKey) => {
    let env;
    try {
      env = JSON.parse(text);
    } catch (e) {
      throw new Error('not-tally');
    }
    if (!env || env.app !== 'tally-cloud' || env.v !== 1 || env.kdf !== 'PBKDF2-SHA256' ||
        !['none', 'gzip'].includes(env.z) || !env.ct || !env.iv || !env.salt) throw new Error('not-tally');
    const k = knownKey || (await C.deriveKey(pass, unb64(env.salt), env.iter));
    let plain;
    try {
      plain = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: unb64(env.iv) }, k, unb64(env.ct));
    } catch (e) {
      throw new Error('wrong-pass');
    }
    if (env.z === 'gzip') plain = await pipe(new Uint8Array(plain), new DecompressionStream('gzip'));
    return { data: JSON.parse(td.decode(plain)), salt: env.salt, iter: env.iter };
  };

  /* ---------- Google sign-in ---------- */
  const tokenValid = () => token && token.exp - Date.now() > 120000;
  const loadToken = () => {
    try {
      const t = JSON.parse(localStorage.getItem(TOKEN_KEY) || 'null');
      if (t && t.value && t.exp > Date.now()) token = t;
    } catch (e) {}
  };
  const setToken = (value, expiresIn) => {
    token = { value: value, exp: Date.now() + (Number(expiresIn) || 3600) * 1000 };
    try {
      localStorage.setItem(TOKEN_KEY, JSON.stringify(token));
    } catch (e) {}
    const w = tokenWaiters;
    tokenWaiters = [];
    w.forEach((fn) => fn.ok(token.value));
  };
  const dropToken = () => {
    token = null;
    try {
      localStorage.removeItem(TOKEN_KEY);
    } catch (e) {}
  };
  const failWaiters = (err) => {
    const w = tokenWaiters;
    tokenWaiters = [];
    w.forEach((fn) => fn.fail(err));
  };
  C.loadGis = () => {
    if (window.google && google.accounts && google.accounts.oauth2) return Promise.resolve();
    if (gisLoading) return gisLoading;
    gisLoading = new Promise((resolve, reject) => {
      const s = document.createElement('script');
      s.src = 'https://accounts.google.com/gsi/client';
      s.async = true;
      s.onload = () => resolve();
      s.onerror = () => {
        gisLoading = null;
        reject(new Error('offline'));
      };
      document.head.appendChild(s);
    });
    return gisLoading;
  };
  const client = (clientId) => {
    if (gisClient && gisClient.id === clientId) return gisClient.c;
    const c = google.accounts.oauth2.initTokenClient({
      client_id: clientId,
      scope: SCOPE,
      callback: (r) => {
        if (r && r.access_token) {
          C.popupFailedAt = 0;
          setToken(r.access_token, r.expires_in);
          UI.refreshCloud();
        } else failWaiters(new Error((r && r.error) || 'denied'));
      },
      error_callback: (e) => {
        if (!e || e.type !== 'popup_closed') C.popupFailedAt = Date.now();
        failWaiters(new Error((e && e.type) || 'popup_failed'));
        UI.refreshCloud();
      }
    });
    gisClient = { id: clientId, c: c };
    return c;
  };
  /* Must be called straight from a tap: Google only opens its sign-in window in response to one.
     Resolves with a token, or rejects if you close the window or it can't open. */
  C.signIn = (clientId) => {
    const id = clientId || (cfg() && cfg().clientId);
    if (!id) return Promise.reject(new Error('no-client'));
    if (tokenValid()) return Promise.resolve(token.value);
    const p = new Promise((ok, fail) => tokenWaiters.push({ ok: ok, fail: fail }));
    if (window.google && google.accounts && google.accounts.oauth2) {
      try {
        client(id).requestAccessToken({ prompt: '' });
      } catch (e) {
        failWaiters(e);
      }
    } else {
      /* Google's script still loading: wait for it (the tap still counts for a few seconds), then ask */
      C.loadGis()
        .then(() => client(id).requestAccessToken({ prompt: '' }))
        .catch(() => failWaiters(new Error('not-ready')));
    }
    return p;
  };
  /* Full-page sign-in, for when the pop-up window can't open: leaves the app and comes straight back */
  C.signInFullPage = (clientId) => {
    const id = clientId || (cfg() && cfg().clientId);
    if (!id) return;
    const state = U.uid('st');
    try {
      localStorage.setItem(STATE_KEY, state);
    } catch (e) {}
    const back = C.returnUrl();
    location.href =
      'https://accounts.google.com/o/oauth2/v2/auth?' +
      new URLSearchParams({ client_id: id, redirect_uri: back, response_type: 'token', scope: SCOPE, include_granted_scopes: 'true', state: state }).toString();
  };
  /* the address Google sends you back to: the app's folder, the same however it was opened */
  C.returnUrl = () => location.origin + location.pathname.replace(/index\.html$/, '');
  /* On start-up: pick up a token handed back by the full-page sign-in */
  C.takeRedirect = () => {
    if (!location.hash || location.hash.indexOf('access_token=') < 0) return false;
    const p = new URLSearchParams(location.hash.slice(1));
    let expect = null;
    try {
      expect = localStorage.getItem(STATE_KEY);
      localStorage.removeItem(STATE_KEY);
    } catch (e) {}
    history.replaceState(history.state, '', location.pathname + location.search);
    if (!expect || p.get('state') !== expect) return false;
    setToken(p.get('access_token'), p.get('expires_in'));
    return true;
  };
  /* Called first thing on Save: if sign-in has lapsed, ask now while we still have your tap */
  C.prime = () => {
    if (blocked() || !C.enabled() || tokenValid() || !navigator.onLine) return;
    if (C.popupFailedAt && Date.now() - C.popupFailedAt < 86400000) return; /* pop-up didn't work today: use the banner instead */
    if (!(window.google && google.accounts && google.accounts.oauth2)) return;
    C.signIn().catch(() => {});
  };

  /* ---------- Drive ---------- */
  const http = async (url, opts) => {
    const o = Object.assign({}, opts || {});
    o.headers = Object.assign({ Authorization: 'Bearer ' + token.value }, o.headers || {});
    let res;
    try {
      res = await fetch(url, o);
    } catch (e) {
      throw new Error('offline');
    }
    if (res.status === 401) {
      dropToken();
      throw new Error('signin');
    }
    if (!res.ok) {
      let msg = '';
      try {
        msg = (await res.json()).error.message || '';
      } catch (e) {}
      if (res.status === 403 && /has not been used|is disabled|not enabled/i.test(msg)) throw new Error('api-off');
      if (res.status === 403 && /insufficient|scope/i.test(msg)) throw new Error('scope');
      throw new Error('drive ' + res.status + (msg ? ': ' + msg : ''));
    }
    return res;
  };
  C.list = async () => {
    const q = new URLSearchParams({ spaces: 'appDataFolder', fields: 'files(id,name,modifiedTime,size)', pageSize: '200', orderBy: 'name desc', q: "name contains '" + PREFIX + "'" });
    const res = await http(API + '?' + q.toString());
    const files = ((await res.json()).files || []).filter((f) => /^tally-\d{4}-\d{2}-\d{2}\.enc$/.test(f.name));
    // A recovery creates a distinct file, even if today already exists.
    const activeId = S.meta.recovery?.active?.id;
    files.sort((a, b) => b.name.localeCompare(a.name) ||
      (b.modifiedTime || '').localeCompare(a.modifiedTime || '') ||
      Number(b.id === activeId) - Number(a.id === activeId) || a.id.localeCompare(b.id));
    // Keep ties distinguishable, including duplicate uploads in the same second.
    for (let i = files.length - 1; i >= 0; i--) {
      const f = files[i];
      if (files[i + 1]?.name === f.name) f.copyNumber = files[i + 1].copyNumber + 1;
      else if (files[i - 1]?.name === f.name) f.copyNumber = 1;
    }
    files.forEach((f) => (f.size = Number(f.size) || 0));
    listCache = { at: Date.now(), files: files };
    return files;
  };
  const listFresh = async () => (listCache && Date.now() - listCache.at < 300000 ? listCache.files : C.list());
  C.download = async (id) => (await http(API + '/' + encodeURIComponent(id) + '?alt=media')).text();
  const put = async (name, body, existing) => {
    if (existing) {
      await http(UPLOAD + '/' + encodeURIComponent(existing.id) + '?uploadType=media', { method: 'PATCH', headers: { 'Content-Type': 'application/octet-stream' }, body: body });
      existing.size = body.length;
      existing.modifiedTime = new Date().toISOString();
      return existing;
    }
    const boundary = 'tally' + Math.random().toString(36).slice(2);
    const meta = { name: name, parents: ['appDataFolder'], mimeType: 'application/octet-stream' };
    const multipart = `--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${JSON.stringify(meta)}\r\n--${boundary}\r\nContent-Type: application/octet-stream\r\n\r\n${body}\r\n--${boundary}--`;
    const res = await http(UPLOAD + '?uploadType=multipart&fields=id,name,modifiedTime,size', { method: 'POST', headers: { 'Content-Type': 'multipart/related; boundary=' + boundary }, body: multipart });
    const f = await res.json();
    f.size = body.length;
    if (listCache) listCache.files.unshift(f);
    return f;
  };
  /* keep the last 30 days, then the newest copy of each month for a year */
  const prune = async (files) => {
    const cut30 = U.addDays(U.today(), -30);
    const cut1y = U.addDays(U.today(), -366);
    const seenMonth = new Set();
    const drop = [];
    files.forEach((f) => {
      const d = f.name.slice(PREFIX.length, PREFIX.length + 10);
      if (d >= cut30) return;
      const m = d.slice(0, 7);
      if (d >= cut1y && !seenMonth.has(m)) {
        seenMonth.add(m);
        return;
      }
      drop.push(f);
    });
    for (const f of drop) {
      try {
        await http(API + '/' + encodeURIComponent(f.id), { method: 'DELETE' });
        if (listCache) listCache.files = listCache.files.filter((x) => x.id !== f.id);
      } catch (e) {
        if (e.message === 'signin' || e.message === 'offline') throw e;
      }
    }
  };

  /* ---------- the backup itself ---------- */
  const getKey = async () => {
    if (key) return key;
    if (S.meta.cloudKey) key = S.meta.cloudKey;
    return key;
  };
  /* reasons a backup is waiting, shown on Home and in Backup */
  C.state = () => {
    const c = cfg();
    if (stale) return { kind: 'stale' };
    if (C.enabled() && !navigator.locks?.request) return { kind: 'error', error: 'locks' };
    if (C.held() && C.enabled()) return { kind: 'recovery' };
    if (!C.enabled()) return { kind: 'off' };
    if (C.status.uploading) return { kind: 'uploading' };
    if (c.paused) return { kind: 'paused', size: c.paused };
    if (c.error && c.error !== 'signin' && c.error !== 'offline') return { kind: 'error', error: c.error };
    if (C.pending()) {
      if (!navigator.onLine || c.error === 'offline') return { kind: 'offline' };
      if (!tokenValid()) return { kind: 'signin' };
      return { kind: 'pending' };
    }
    return { kind: 'ok', at: c.lastUpload };
  };
  C.errorText = (e) => typeof e === 'string' && e.startsWith('Backup stopped.') ? e :
    ({
      locks: 'Automatic backups need an updated browser with Web Locks. Save a manual backup.',
      'api-off': 'The Google Drive API is switched off in your Google Cloud project. Turn it on, then tap Back up now.',
      scope: 'Google didn’t give Tally access to its Drive folder. Tap Back up now and allow access.',
      'no-key': 'This phone has forgotten your passphrase. Set up Drive backup again with the same passphrase.'
    })[e] || 'Couldn’t reach Google Drive (' + e + '). Your data is safe on this phone; Tally will try again.';

  const schedule = (ms) => {
    if (blocked()) return;
    clearTimeout(timer);
    timer = setTimeout(() => C.flush().catch(() => {}), ms == null ? DEBOUNCE : ms);
  };
  /* The database committed the pending revision with the change. */
  C.changed = () => {
    if (!blocked() && C.enabled() && C.pending()) schedule();
  };
  // Only the local continuation of a confirmed prompt can supply a review.
  // Never save it, enqueue it for a retry, or accept an old boolean override.
  C.flush = (_legacyForce, manual = false) => flush(manual);
  const flush = async (manual, review) => {
    if (blocked()) return 'recovery';
    if (!C.enabled()) return 'off';
    if (!navigator.locks?.request) return 'locks';
    if (busy) {
      again = true;
      return 'busy';
    }
    return exclusive(() => blocked() ? 'recovery' : flushLocked(manual, review));
  };
  const flushLocked = async (manual, review) => {
    if (!C.enabled()) return 'off';
    if (review && !cfg().paused) return 'changed';
    if (manual && !C.pending()) await saveCfg({ dirty: Date.now() });
    if (!C.pending()) {
      UI.refreshCloud();
      return 'clean';
    }
    if (!navigator.onLine) {
      await saveCfg({ error: 'offline' });
      UI.refreshCloud();
      return 'offline';
    }
    if (!tokenValid()) {
      await saveCfg({ error: 'signin' });
      UI.refreshCloud();
      return 'signin';
    }
    const k = await getKey();
    if (!k) {
      await saveCfg({ error: 'no-key' });
      UI.refreshCloud();
      return 'no-key';
    }
    busy = true;
    C.status.uploading = true;
    UI.refreshCloud();
    try {
      const { data, revision } = await S.readBackup();
      const [stamp, body] = await Promise.all([
        cfg().resumed ? ledgerStamp(data) : null,
        C.encrypt(data, k, cfg().salt, cfg().iter)
      ]);
      const files = review || manual || cfg().paused || cfg().allowShrink ? await C.list() : await listFresh();
      const name = PREFIX + U.today() + '.enc';
      const newest = files[0];
      /* safety: never quietly replace a backup with one much smaller (a wiped or reset phone, say) */
      if (review) {
        const current = await S.readBackup();
        if (blocked() || name !== PREFIX + U.today() + '.enc' ||
            revision !== current.revision || !matchesScreen(data) || !matchesScreen(current.data) ||
            review !== sizeReview(files, revision)) return 'changed';
      } else if (newest && newest.size > 20000 && body.length < newest.size * 0.5) {
        await saveCfg({ paused: newest.size, error: null });
        return 'paused';
      }
      const active = S.meta.recovery?.active;
      // Never fall back to an older same-day file if the new one disappears.
      const existing = files.find((f) => f.name === name && (!active || active.name !== name || f.id === active.id));
      if (active?.name === name && !existing) throw new Error('Recovery backup unavailable. Check Drive before continuing.');
      await put(name, body, existing);
      await saveCfg({ stamp, lastUpload: Date.now(), lastSize: body.length, uploadedRev: revision,
        dirty: 0, error: null, paused: 0, allowShrink: false });
      try {
        await prune(listCache ? listCache.files : files);
      } catch (e) {}
      if (C.pending()) {
        again = true;
        return 'pending';
      }
      return 'ok';
    } catch (e) {
      const m = e.message || 'error';
      if (m === 'drive 404') listCache = null;
      await saveCfg(m.startsWith('Backup stopped.') ? { error: m, allowShrink: false, paused: 0 } : { error: m });
      return m;
    } finally {
      busy = false;
      C.status.uploading = false;
      UI.refreshCloud();
      if (again) {
        again = false;
        schedule(600);
      }
    }
  };
  const matchesScreen = (data) => S.matchesLedger([data.tx, data.categories, data.recurring], data.settings);
  const sizeReview = (files, revision) => JSON.stringify([U.today(), revision, S.rev, cfg().since, cfg().salt,
    S.meta.recovery?.epoch, files.map((f) => [f.id, f.name, f.modifiedTime, f.size])]);
  C.backupNow = () => manualBackup();
  C.reviewShrink = (confirm) => manualBackup(confirm);
  const manualBackup = async (confirm) => {
    if (blocked()) return 'recovery';
    if (!C.enabled()) return;
    if (!tokenValid()) {
      try {
        await C.signIn();
      } catch (e) {
        await saveCfg({ error: 'signin' });
        UI.refreshCloud();
        throw e;
      }
    }
    if (!confirm) return flush(true);
    // Do not hold the cross-window lock while the user is deciding.
    const prompt = await exclusive(async () => {
      if (blocked() || !cfg().paused) return null;
      const files = await C.list();
      const { data, revision } = await S.readBackup();
      if (!files.length || !matchesScreen(data)) return null;
      return { file: files[0], count: data.tx.length, review: sizeReview(files, revision) };
    });
    if (!prompt) return 'changed';
    if (!await confirm(prompt.file, prompt.count)) return 'cancelled';
    return flush(true, prompt.review);
  };

  /* ---------- turning it on and off ---------- */
  C.validClientId = (s) => /^[0-9]+-[a-z0-9]+\.apps\.googleusercontent\.com$/.test(String(s || '').trim());
  // Only the explicit review action or the final setup confirmation can
  // start this path. Leave the hold intact on any failure, including a crash
  // between the remote create and the local acknowledgement.
  C.reviewVersion = (files) => JSON.stringify([files[0]?.id, files[0]?.modifiedTime, S.rev, S.settings()]);
  C.resume = async (epoch, setup, reviewed) => exclusive(async () => {
    const recovery = S.meta.recovery;
    if (!recovery?.held || recovery.epoch !== epoch || restoring || (!setup && !C.enabled()))
      throw new Error('Review the current recovery before continuing.');
    if (!navigator.onLine || !tokenValid()) throw new Error('Connect and sign in again.');
    const files = await C.list();
    if (reviewed && reviewed !== C.reviewVersion(files))
      throw new Error('The entries or Drive backup changed. Review them again before resuming.');
    if (recovery.sourceId && !files.some((f) => f.id === recovery.sourceId))
      throw new Error('The restored file was not found. Check the Google account. Backup remains off or paused.');
    const k = setup ? setup.key : await getKey();
    if (!k) throw new Error('Backup key missing. Backup remains paused.');
    const conf = setup ? setup.config : cfg();
    if (!setup && !files.length && cfg().lastUpload) throw new Error('No previous backup found. Check the account. Backup remains paused.');
    if (!setup && files.length) {
      try {
        await C.decrypt(await C.download(files[0].id), null, k);
      } catch (e) {
        throw new Error('Could not verify the newest backup with this phone’s key. Backup remains paused.');
      }
    }
    const fingerprint = () => JSON.stringify([S.rev, S.settings()]);
    const before = fingerprint();
    // Reject a stale window before creating a remote copy. Recheck under
    // the acknowledgement transaction as there may be edits during upload.
    const { data, revision } = await S.readBackup();
    if (!S.matchesLedger([data.tx, data.categories, data.recurring], data.settings))
      throw new Error('Data changed during review. Reopen Tally before resuming.');
    const stamp = await ledgerStamp(data);
    const body = await C.encrypt(data, k, conf.salt, conf.iter);
    const name = PREFIX + U.today() + '.enc';
    const created = await put(name, body, null);
    if (!created.id || created.name !== name || await C.download(created.id) !== body)
      throw new Error('Could not verify the new copy. Backup remains paused.');
    if (before !== fingerprint()) throw new Error('Entries changed while saving the new copy. Review them again. Backup remains paused.');
    const next = { held: false, epoch: U.uid('resume'), active: { name, id: created.id } };
    // 1.11.0 chooses by filename alone. Never arm its uploader again here.
    const cloud = Object.assign({}, conf, { enabled: false, resumed: true, stamp, lastUpload: Date.now(), lastSize: body.length,
      uploadedRev: revision, dirty: 0, error: null, paused: 0, allowShrink: false });
    const ops = [{ store: 'meta', put: { key: 'cloud', value: cloud } },
      { store: 'meta', put: { key: 'recovery', value: next } }];
    if (setup) ops.push({ store: 'meta', put: { key: 'cloudKey', value: k } });
    await MT.db.write(ops, true);
    S.meta.recovery = next;
    S.meta.cloud = cloud;
    if (setup) key = S.meta.cloudKey = k;
    listCache = null;
    if (before !== fingerprint()) await C.changed();
    UI.refreshCloud();
    return 'ok';
  }, true);

  C.enable = async (clientId, pass, existingSalt, existingIter, reviewedEpoch) => {
    const salt = existingSalt ? unb64(existingSalt) : crypto.getRandomValues(new Uint8Array(16));
    const iter = existingIter || ITER;
    const k = await C.deriveKey(pass, salt, iter);
    if (C.held() || reviewedEpoch) return C.resume(reviewedEpoch, {
      key: k, config: { clientId: String(clientId).trim(), salt: b64(salt), iter, since: Date.now() }
    });
    // Do not change the key underneath an upload or let an old request
    // acknowledge a new setup. The key and configuration commit together.
    return exclusive(async () => {
      if (blocked()) throw new Error('Reopen Tally before setting up Drive backup.');
      const cloud = Object.assign({}, cfg(), { enabled: true, clientId: String(clientId).trim(),
        salt: b64(salt), iter, dirty: Date.now(), error: null, paused: 0, allowShrink: false, since: Date.now() });
      await MT.db.write([{ store: 'meta', put: { key: 'cloudKey', value: k } },
        { store: 'meta', put: { key: 'cloud', value: cloud } }]);
      S.meta.cloud = cloud;
      key = S.meta.cloudKey = k;
      schedule(1000);
    }, true);
  };
  const disable = async () => {
    const cloud = Object.assign({}, cfg(), { enabled: false, resumed: false, dirty: 0, error: null, paused: 0 });
    const recovery = (C.held() || S.meta.recovery?.active) &&
      { held: true, configured: false, sourceId: S.meta.recovery.sourceId || null, epoch: U.uid('off') };
    const ops = [{ store: 'meta', put: { key: 'cloudKey', value: null } },
      { store: 'meta', put: { key: 'cloud', value: cloud } }];
    if (recovery) ops.push({ store: 'meta', put: { key: 'recovery', value: recovery } });
    await MT.db.write(ops);
    clearTimeout(timer);
    if (recovery) S.meta.recovery = recovery;
    S.meta.cloud = cloud;
    key = S.meta.cloudKey = null;
    dropToken();
  };
  // A browser without Web Locks cannot upload, but can still turn backup off.
  C.disable = () => navigator.locks?.request ? exclusive(disable, true) : disable();
  /* delete every Tally backup from Drive (only when you ask) */
  C.deleteAll = async () => exclusive(async () => {
    if (blocked()) throw new Error('Drive changes are paused during recovery.');
    const files = await C.list();
    for (const f of files) await http(API + '/' + encodeURIComponent(f.id), { method: 'DELETE' });
    listCache = { at: Date.now(), files: [] };
    // Keep the existing turn-off action inside the same lock so a queued
    // upload cannot recreate a file between deletion and switching off.
    await disable();
    return files.length;
  });

  /* ---------- start-up ---------- */
  C.init = () => {
    if (!MT.db.ledger || !S.readBackup) stale = true;
    if (!MT.db.ledger) {
      // An older database module cannot commit the pending revision.
      MT.db.write = async () => { throw new Error('Update incomplete. Reopen Tally before saving.'); };
    }
    if (!S.restoreChecks || !MT.sheets.restoreChecks || !MT.db.recoveryChecks || !S.matchesLedger || !MT.sheets.recoveryReview || !UI.recoveryReview) {
      S.replaceAll = async () => { throw new Error('Update incomplete. Reopen Tally before restoring.'); };
    }
    loadToken();
    const got = C.takeRedirect();
    if (C.enabled() || got) C.loadGis().catch(() => {});
    S.onChange(() => C.changed());
    /* settings changes count too (theme, payday and so on) */
    const setSetting = S.setSetting;
    S.setSetting = async (k, v) => {
      const r = await setSetting(k, v);
      C.changed();
      return r;
    };
    window.addEventListener('online', () => {
      if (C.enabled() && C.pending()) schedule(500);
      UI.refreshCloud();
    });
    window.addEventListener('offline', () => UI.refreshCloud());
    document.addEventListener('visibilitychange', () => {
      if (!C.enabled()) return;
      if (document.visibilityState === 'hidden' && C.pending() && tokenValid()) C.flush().catch(() => {});
      if (document.visibilityState === 'visible') schedule(800);
    });
    if (C.enabled() && C.pending()) schedule(1500);
    return got;
  };
  C.tokenValid = tokenValid;
})();
