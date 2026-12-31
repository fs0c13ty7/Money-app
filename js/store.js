/* Money Tracker — in-memory state mirrored to IndexedDB. Memory is only updated after a write commits. */
(function () {
  'use strict';
  const MT = window.MT;
  const U = MT.util;
  const D = MT.db;

  const S = (MT.store = { tx: [], cats: [], rec: [], meta: {}, ready: false, listeners: [] });

  const DEFAULT_CATS = [
    ['bills', 'Bills & Utilities', 'expense', 'bills', 'blue'],
    ['fun', 'Entertainment', 'expense', 'fun', 'indigo'],
    ['family', 'Family', 'expense', 'family', 'teal'],
    ['fees', 'Fees & Charges', 'expense', 'fees', 'amber'],
    ['food', 'Food & Beverage', 'expense', 'food', 'orange'],
    ['friends', 'Friends & Lover', 'expense', 'heart', 'red'],
    ['gifts', 'Gifts & Donations', 'expense', 'gift', 'pink'],
    ['health', 'Health & Fitness', 'expense', 'health', 'green'],
    ['home', 'Home', 'expense', 'house', 'slate'],
    ['insure', 'Insurances', 'expense', 'insure', 'sky'],
    ['invest', 'Investment', 'expense', 'invest', 'green'],
    ['music', 'Music', 'expense', 'music', 'purple'],
    ['other', 'Other Expense', 'expense', 'box', 'slate', true],
    ['tout', 'Outgoing transfer', 'expense', 'out', 'slate', true],
    ['pet', 'Pet', 'expense', 'pet', 'amber'],
    ['shopping', 'Shopping', 'expense', 'bag', 'pink'],
    ['transport', 'Transportation', 'expense', 'bus', 'amber'],
    ['travel', 'Travel', 'expense', 'plane', 'sky'],
    ['award', 'Award', 'income', 'award', 'amber'],
    ['interest', 'Collect Interest', 'income', 'percent', 'orange'],
    ['igifts', 'Gifts', 'income', 'gift', 'pink'],
    ['tin', 'Incoming transfer', 'income', 'in', 'slate', true],
    ['iother', 'Other Income', 'income', 'box', 'slate', true],
    ['refund', 'Refund', 'income', 'refund', 'green'],
    ['salary', 'Salary', 'income', 'salary', 'green'],
    ['selling', 'Selling', 'income', 'tag', 'sky']
  ].map((c) => ({ id: c[0], name: c[1], type: c[2], icon: c[3], color: c[4], builtIn: !!c[5] }));

  const ADJUST = { id: 'adjust', name: 'Balance adjustment', type: 'system', icon: 'sliders', color: 'slate', builtIn: true, system: true };

  const DEFAULT_SETTINGS = { theme: 'system', hideOnOpen: false, weekStart: 1, monthMode: 'calendar', payDay: 28 };
  const DEFAULT_META = {
    onboarded: false,
    lastFileBackup: null,
    lastSnapshot: null,
    dismissed: [],
    recentSearches: []
  };

  S.onChange = (fn) => S.listeners.push(fn);
  S.rev = 0;
  S.emit = () => (S.rev++, S.listeners).forEach((fn) => {
    try {
      fn();
    } catch (e) {
      console.error(e);
    }
  });

  const sortTx = (rows) =>
    rows.sort((a, b) => (a.date < b.date ? 1 : a.date > b.date ? -1 : (b.createdAt || 0) - (a.createdAt || 0)));
  S.sortTx = () => sortTx(S.tx);

  S.load = async () => {
    await D.init();
    const res = D.ledger ? await D.ledger() :
      await Promise.all(['tx', 'categories', 'recurring', 'meta'].map((s) => D.all(s)));
    S.tx = res[0];
    S.cats = res[1];
    S.rec = res[2];
    S.meta = {};
    res[3].forEach((m) => (S.meta[m.key] = m.value));
    const ops = [];
    if (!S.cats.length) {
      S.cats = DEFAULT_CATS.map((c) => Object.assign({}, c));
      S.cats.forEach((c) => ops.push({ store: 'categories', put: c }));
    }
    if (!S.cats.find((c) => c.id === 'adjust')) {
      S.cats.push(Object.assign({}, ADJUST));
      ops.push({ store: 'categories', put: ADJUST });
    }
    Object.keys(DEFAULT_META).forEach((k) => {
      if (!(k in S.meta)) S.meta[k] = JSON.parse(JSON.stringify(DEFAULT_META[k]));
    });
    S.meta.settings = Object.assign({}, DEFAULT_SETTINGS, S.meta.settings || {});
    await D.write(ops);
    S.sortTx();
    await MT.cloud?.checkResumedLedger?.();
    S.ready = true;
  };

  S.setMeta = async (key, value) => {
    await D.write([{ store: 'meta', put: { key: key, value: value } }]);
    S.meta[key] = value;
  };
  S.settings = () => S.meta.settings;
  S.setSetting = async (k, v) => {
    const next = Object.assign({}, S.meta.settings, { [k]: v });
    await S.setMeta('settings', next);
    if (k === 'theme') {
      try {
        localStorage.setItem('mt-theme', JSON.stringify(v));
      } catch (e) {}
    }
  };

  /* ---------- Categories ---------- */
  S.cat = (id) => S.cats.find((c) => c.id === id) || { id: id, name: 'Unknown', icon: 'box', color: 'slate', type: 'expense' };
  S.catsOf = (type) =>
    S.cats.filter((c) => c.type === type && !c.system).sort((a, b) => a.name.localeCompare(b.name, 'en-GB', { sensitivity: 'base' }));
  S.fallbackFor = (type) => (type === 'income' ? 'iother' : 'other');

  /* categories ordered by how often they've been used in the last 6 months */
  S.catsByUse = (type) => {
    const since = U.addDays(U.today(), -183);
    const n = {};
    S.tx.forEach((t) => {
      if (t.date >= since) n[t.categoryId] = (n[t.categoryId] || 0) + 1;
    });
    return S.catsOf(type).sort((a, b) => (n[b.id] || 0) - (n[a.id] || 0));
  };

  S.saveCategory = async (c) => {
    const name = String(c.name || '').trim().replace(/\s+/g, ' ');
    if (!name) throw new Error('Give the category a name.');
    if (name.length > 40) throw new Error('Keep the name under 40 characters.');
    const clash = S.cats.find((x) => x.type === c.type && x.id !== c.id && x.name.toLowerCase() === name.toLowerCase());
    if (clash) throw new Error('You already have a category called ' + clash.name + '.');
    const existing = c.id ? S.cats.find((x) => x.id === c.id) : null;
    const out = Object.assign({}, existing || {}, {
      id: c.id || U.uid('cat'),
      name: name,
      type: c.type,
      icon: c.icon || 'box',
      color: c.color || 'slate',
      builtIn: existing ? !!existing.builtIn : false
    });
    await D.write([{ store: 'categories', put: out }]);
    const i = S.cats.findIndex((x) => x.id === out.id);
    if (i >= 0) S.cats[i] = out;
    else S.cats.push(out);
    S.emit();
    return out;
  };

  /* Removing a category never deletes transactions: they move to Other Expense / Other Income */
  S.removeCategory = async (id) => {
    const c = S.cats.find((x) => x.id === id);
    if (!c || c.builtIn) throw new Error('Built-in categories can’t be removed.');
    const fb = S.fallbackFor(c.type);
    const txs = S.tx.filter((t) => t.categoryId === id);
    const recs = S.rec.filter((r) => r.categoryId === id);
    const ops = [];
    txs.forEach((t) => ops.push({ store: 'tx', put: Object.assign({}, t, { categoryId: fb, updatedAt: Date.now() }) }));
    recs.forEach((r) => ops.push({ store: 'recurring', put: Object.assign({}, r, { categoryId: fb }) }));
    ops.push({ store: 'categories', del: id });
    await D.write(ops);
    txs.forEach((t) => (t.categoryId = fb));
    recs.forEach((r) => (r.categoryId = fb));
    S.cats = S.cats.filter((x) => x.id !== id);
    S.emit();
    return { cat: c, txIds: txs.map((t) => t.id), recIds: recs.map((r) => r.id), fallback: fb };
  };
  S.undoRemoveCategory = async (info) => {
    const ops = [{ store: 'categories', put: info.cat }];
    const txs = S.tx.filter((t) => info.txIds.indexOf(t.id) >= 0);
    const recs = S.rec.filter((r) => info.recIds.indexOf(r.id) >= 0);
    txs.forEach((t) => ops.push({ store: 'tx', put: Object.assign({}, t, { categoryId: info.cat.id }) }));
    recs.forEach((r) => ops.push({ store: 'recurring', put: Object.assign({}, r, { categoryId: info.cat.id }) }));
    await D.write(ops);
    txs.forEach((t) => (t.categoryId = info.cat.id));
    recs.forEach((r) => (r.categoryId = info.cat.id));
    S.cats.push(info.cat);
    S.emit();
  };

  /* ---------- Transactions ---------- */
  function cleanTx(t) {
    const amount = Math.round(Number(t.amount));
    if (!Number.isSafeInteger(amount) || amount <= 0) throw new Error('Enter an amount above £0.00.');
    if (amount > 100000000000) throw new Error('That amount looks too large.');
    if (!validDate(t.date)) throw new Error('Pick a valid date.');
    if (t.type !== 'expense' && t.type !== 'income') throw new Error('Choose expense or income.');
    if (!S.cats.find((c) => c.id === t.categoryId)) throw new Error('Pick a category.');
    const prev = t.id ? S.tx.find((x) => x.id === t.id) : null;
    return {
      id: t.id || U.uid('tx'),
      type: t.type,
      amount: amount,
      categoryId: t.categoryId,
      name: String(t.name || '').trim().slice(0, 80),
      note: String(t.note || '').trim().slice(0, 500),
      date: t.date,
      recurringId: t.recurringId || (prev && prev.recurringId) || null,
      example: prev ? !!prev.example : !!t.example,
      excluded: prev ? !!prev.excluded : !!t.excluded,
      source: (prev && prev.source) || t.source || null,
      createdAt: (prev && prev.createdAt) || t.createdAt || Date.now(),
      updatedAt: Date.now()
    };
  }

  /* ---------- Example data (clearly flagged, removable in one tap) ---------- */
  S.hasExamples = () => S.tx.some((t) => t.example) || S.rec.some((r) => r.example);
  S.addExamples = async (txs, recs) => {
    const ops = [];
    txs.forEach((t) => ops.push({ store: 'tx', put: t }));
    recs.forEach((r) => ops.push({ store: 'recurring', put: r }));
    await D.write(ops);
    txs.forEach((t) => S.tx.push(t));
    recs.forEach((r) => S.rec.push(r));
    S.sortTx();
    S.emit();
  };
  S.addBatch = async (cats, txs) => {
    const ops = cats.map((c) => ({ store: 'categories', put: c })).concat(txs.map((t) => ({ store: 'tx', put: t })));
    await D.write(ops);
    cats.forEach((c) => S.cats.push(c));
    txs.forEach((t) => S.tx.push(t));
    S.sortTx();
    S.emit();
  };
  S.clearExamples = async () => {
    const txs = S.tx.filter((t) => t.example);
    const recs = S.rec.filter((r) => r.example);
    await D.write(txs.map((t) => ({ store: 'tx', del: t.id })).concat(recs.map((r) => ({ store: 'recurring', del: r.id }))));
    S.tx = S.tx.filter((t) => !t.example);
    S.rec = S.rec.filter((r) => !r.example);
    S.emit();
    return txs.length;
  };
  S.saveTx = async (t) => {
    const c = cleanTx(t);
    await D.write([{ store: 'tx', put: c }]);
    const i = S.tx.findIndex((x) => x.id === c.id);
    if (i >= 0) S.tx[i] = c;
    else S.tx.push(c);
    S.sortTx();
    S.emit();
    return c;
  };
  S.deleteTx = async (id) => {
    const t = S.tx.find((x) => x.id === id);
    if (!t) return null;
    await D.write([{ store: 'tx', del: id }]);
    S.tx = S.tx.filter((x) => x.id !== id);
    S.emit();
    return t;
  };
  S.restoreTx = async (t) => {
    await D.write([{ store: 'tx', put: t }]);
    if (!S.tx.find((x) => x.id === t.id)) S.tx.push(t);
    S.sortTx();
    S.emit();
  };

  /* keep an entry in the balance but out of charts and totals, or bring it back */
  S.setExcluded = async (id, on) => {
    const t = S.tx.find((x) => x.id === id);
    if (!t) return null;
    const c = Object.assign({}, t, { excluded: !!on, updatedAt: Date.now() });
    await D.write([{ store: 'tx', put: c }]);
    S.tx[S.tx.indexOf(t)] = c;
    S.emit();
    return c;
  };
  S.signed = (t) => (t.type === 'income' ? t.amount : -t.amount);
  /* your balance today: entries dated in the future don't count until their day comes */
  S.balance = () => {
    const today = U.today();
    return S.tx.reduce((a, t) => (t.date <= today ? a + S.signed(t) : a), 0);
  };
  /* entries dated after today, soonest first */
  S.future = () => {
    const today = U.today();
    return S.tx.filter((t) => t.date > today).sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0));
  };
  S.isStat = (t) => t.categoryId !== 'adjust' && !t.excluded;
  S.range = (from, to) => S.tx.filter((t) => t.date >= from && t.date <= to);
  S.totals = (from, to) => {
    let inn = 0;
    let out = 0;
    S.range(from, to).forEach((t) => {
      if (!S.isStat(t)) return;
      if (t.type === 'income') inn += t.amount;
      else out += t.amount;
    });
    return { in: inn, out: out, net: inn - out };
  };
  S.byCategory = (from, to, type) => {
    const m = {};
    S.range(from, to).forEach((t) => {
      if (!S.isStat(t) || t.type !== (type || 'expense')) return;
      const r = m[t.categoryId] || (m[t.categoryId] = { cat: S.cat(t.categoryId), total: 0, count: 0 });
      r.total += t.amount;
      r.count += 1;
    });
    return Object.values(m).sort((a, b) => b.total - a.total);
  };
  S.dailySpend = (from, to) => {
    const m = {};
    S.range(from, to).forEach((t) => {
      if (S.isStat(t) && t.type === 'expense') m[t.date] = (m[t.date] || 0) + t.amount;
    });
    return m;
  };
  S.firstDate = () => (S.tx.length ? S.tx[S.tx.length - 1].date : null);

  /* ---------- "Months": calendar (1st to the end) or pay months (payday to the day before the next one) ----------
     A pay month starts the day a Salary entry lands. Until it lands, the usual payday is assumed,
     moved to the Friday before when it falls on a weekend. A pay month is named after the month it ends in. */
  S.payMode = () => S.settings().monthMode === 'payday';
  S.payDay = () => Math.min(31, Math.max(1, Number(S.settings().payDay) || 28));
  let payCache = { key: '', b: {}, sal: [] };
  const payKey = () => S.payDay() + '|' + S.rev + '|' + S.tx.length;
  function salaries() {
    return S.tx
      .filter((t) => t.type === 'income' && t.categoryId === 'salary' && !t.example)
      .map((t) => ({ date: t.date, amount: t.amount }))
      .sort((a, b) => (a.date < b.date ? -1 : 1));
  }
  /* the day pay month (y, m0) starts on: payday in calendar month m0 of year y */
  function boundary(y, m0) {
    const k = payKey();
    if (payCache.key !== k) payCache = { key: k, b: {}, sal: salaries() };
    const t0 = new Date(y, m0, 1);
    const id = t0.getFullYear() + '-' + t0.getMonth();
    if (payCache.b[id]) return payCache.b[id];
    const day = Math.min(S.payDay(), U.dim(t0.getFullYear(), t0.getMonth()));
    const d = new Date(t0.getFullYear(), t0.getMonth(), day);
    if (d.getDay() === 6) d.setDate(d.getDate() - 1);
    else if (d.getDay() === 0) d.setDate(d.getDate() - 2);
    const nominal = U.iso(d);
    /* pay that landed up to 7 days early (Christmas, bank holidays) starts the month early */
    const from = U.addDays(nominal, -7);
    const inWin = payCache.sal.filter((s) => s.date >= from && s.date <= nominal);
    let b = nominal;
    if (inWin.length) {
      const top = Math.max.apply(null, inWin.map((s) => s.amount));
      b = inWin.find((s) => s.amount >= top / 2).date;
    }
    payCache.b[id] = b;
    return b;
  }
  const ym = (iso) => [Number(iso.slice(0, 4)), Number(iso.slice(5, 7)) - 1];
  /* start of the month containing iso */
  S.mStart = (iso) => {
    if (!S.payMode()) return U.monthStart(iso);
    const p = ym(iso);
    let best = null;
    for (let k = -1; k <= 1; k++) {
      const b = boundary(p[0], p[1] + k);
      if (b <= iso && (!best || b > best)) best = b;
    }
    return best || boundary(p[0], p[1] - 2);
  };
  /* start of the month n months away from the one containing iso */
  S.mAdd = (iso, n) => {
    let s = S.mStart(iso);
    if (!S.payMode()) return U.addMonths(s, n, 1);
    const step = n > 0 ? 1 : -1;
    for (let i = 0; i < Math.abs(n); i++) s = step > 0 ? S.mStart(U.addDays(S.mEnd(s), 1)) : S.mStart(U.addDays(s, -1));
    return s;
  };
  /* last day of the month containing iso */
  S.mEnd = (iso) => {
    if (!S.payMode()) return U.monthEnd(iso);
    const s = S.mStart(iso);
    const p = ym(s);
    let next = null;
    for (let k = 0; k <= 2; k++) {
      const b = boundary(p[0], p[1] + k);
      if (b > s && (!next || b < next)) next = b;
    }
    return U.addDays(next, -1);
  };
  S.mDays = (iso) => U.daysBetween(S.mStart(iso), S.mEnd(iso)) + 1;
  /* the date a month is named after: its start for calendar months, its end for pay months */
  const nameDate = (iso) => (S.payMode() ? S.mEnd(iso) : S.mStart(iso));
  S.mName = (iso) => U.MONL[U.parse(nameDate(iso)).getMonth()];
  S.mShortName = (iso) => U.MON[U.parse(nameDate(iso)).getMonth()];
  S.mLabel = (iso) => U.fmtMonth(nameDate(iso));
  S.mYear = (iso) => Number(nameDate(iso).slice(0, 4));
  /* "28 Sep – 27 Oct", only for pay months */
  S.mSpan = (iso) => (S.payMode() ? U.fmtShortDate(S.mStart(iso)) + ' – ' + U.fmtShortDate(S.mEnd(iso)) : '');
  /* the month named (y, m0): for pay months, the one ending in calendar month m0 */
  S.mNamed = (y, m0) => {
    const ms = y + '-' + String(m0 + 1).padStart(2, '0') + '-01';
    if (!S.payMode()) return ms;
    const want = ms.slice(0, 7);
    for (const k of [-1, 0, -2, 1]) {
      const st = S.mStart(boundary(y, m0 + k));
      if (S.mEnd(st).slice(0, 7) === want) return st;
    }
    return S.mStart(U.monthEnd(ms));
  };
  /* the usual payday in recent salary history, or null */
  S.detectPayDay = () => {
    const since = U.addDays(U.today(), -400);
    const n = {};
    salaries()
      .filter((s) => s.date >= since)
      .forEach((s) => (n[Number(s.date.slice(8))] = (n[Number(s.date.slice(8))] || 0) + 1));
    const best = Object.keys(n).sort((a, b) => n[b] - n[a])[0];
    return best ? Number(best) : null;
  };

  /* cumulative spend per day of a month: array index 0 = its first day */
  S.monthCumulative = (iso) => {
    const start = S.mStart(iso);
    const end = S.mEnd(iso);
    const daily = S.dailySpend(start, end);
    const out = [];
    let run = 0;
    for (let d = start; d <= end; d = U.addDays(d, 1)) {
      run += daily[d] || 0;
      out.push(run);
    }
    return out;
  };

  /* ---------- Recurring ---------- */
  S.nextOcc = (r, iso) => {
    const n = Math.max(1, Math.min(99, Math.round(r.interval || 1)));
    if (r.freq === 'daily') return U.addDays(iso, n);
    if (r.freq === 'weekly') return U.addDays(iso, 7 * n);
    if (r.freq === 'yearly') return U.addMonths(iso, 12 * n, r.anchor);
    return U.addMonths(iso, n, r.anchor);
  };
  S.recEnded = (r) => !!(r.endDate && r.nextDate > r.endDate);
  S.saveRecurring = async (r) => {
    const amount = Math.round(Number(r.amount));
    if (!Number.isSafeInteger(amount) || amount <= 0) throw new Error('Enter an amount above £0.00.');
    if (!String(r.name || '').trim()) throw new Error('Give it a name, like “Netflix”.');
    if (amount > 100000000000) throw new Error('That amount looks too large.');
    if (r.endDate && !validDate(r.endDate)) throw new Error('Pick a valid end date.');
    if (!validDate(r.nextDate)) throw new Error('Pick the next due date.');
    if (!S.cats.find((c) => c.id === r.categoryId)) throw new Error('Pick a category.');
    const interval = Math.round(Number(r.interval || 1));
    if (!(interval >= 1 && interval <= 99)) throw new Error('Repeat every 1 to 99.');
    const endDate = r.endDate || null;
    if (endDate && endDate < r.nextDate) throw new Error('The end date is before the next payment.');
    const prev = r.id ? S.rec.find((x) => x.id === r.id) : null;
    const out = {
      id: r.id || U.uid('rec'),
      type: r.type === 'income' ? 'income' : 'expense',
      amount: amount,
      categoryId: r.categoryId,
      name: String(r.name).trim().slice(0, 80),
      note: String(r.note || '').trim().slice(0, 500),
      freq: ['daily', 'weekly', 'monthly', 'yearly'].indexOf(r.freq) >= 0 ? r.freq : 'monthly',
      interval: interval,
      endDate: endDate,
      anchor: r.anchor && r.anchor >= 1 && r.anchor <= 31 ? r.anchor : Number(r.nextDate.slice(8)),
      nextDate: r.nextDate,
      paused: !!r.paused,
      example: prev ? !!prev.example : false,
      createdAt: (prev && prev.createdAt) || Date.now()
    };
    await D.write([{ store: 'recurring', put: out }]);
    const i = S.rec.findIndex((x) => x.id === out.id);
    if (i >= 0) S.rec[i] = out;
    else S.rec.push(out);
    await S.runRecurring();
    S.emit();
    return out;
  };
  S.deleteRecurring = async (id) => {
    const r = S.rec.find((x) => x.id === id);
    await D.write([{ store: 'recurring', del: id }]);
    S.rec = S.rec.filter((x) => x.id !== id);
    S.emit();
    return r;
  };
  S.restoreRecurring = async (r) => {
    await D.write([{ store: 'recurring', put: r }]);
    S.rec.push(r);
    S.emit();
  };
  /* Log every due occurrence up to today. Ids are deterministic, so this can never double-log. */
  const planDue = (rows, categories, rules, today, restoring = false) => {
    const ids = new Set(rows.map((t) => t.id));
    const added = [];
    const updated = [];
    for (const r of rules) {
      if (r.paused) continue;
      let n = r.nextDate;
      let guard = 0;
      while (n <= today && (!r.endDate || n <= r.endDate) && guard < 2000) {
        const id = 'r_' + r.id + '_' + n;
        if (!ids.has(id)) {
          const cat = categories.find((c) => c.id === r.categoryId) ? r.categoryId : S.fallbackFor(r.type);
          const t = { id: id, type: r.type, amount: r.amount, categoryId: cat, name: r.name, note: r.note || '', date: n, recurringId: r.id, example: !!r.example, createdAt: Date.now(), updatedAt: Date.now() };
          ids.add(id);
          added.push(t);
        }
        const next = S.nextOcc(r, n);
        if (restoring && (!validDate(next) || next <= n)) return { error: 'Invalid recurring payment schedule.' };
        n = next;
        guard++;
      }
      if (restoring && n <= today && (!r.endDate || n <= r.endDate))
        return { error: 'A recurring payment has more than 2,000 overdue dates. Review this backup before restoring.' };
      if (n !== r.nextDate) updated.push({ ...r, nextDate: n });
    }
    return { added, updated };
  };
  S.runRecurring = async () => {
    const { added, updated } = planDue(S.tx, S.cats, S.rec, U.today());
    const ops = added.map((put) => ({ store: 'tx', put })).concat(updated.map((put) => ({ store: 'recurring', put })));
    if (!ops.length) return 0;
    await D.write(ops);
    added.forEach((t) => S.tx.push(t));
    updated.forEach((nr) => {
      const i = S.rec.findIndex((x) => x.id === nr.id);
      if (i >= 0) S.rec[i] = nr;
    });
    S.sortTx();
    S.emit();
    return added.length;
  };
  S.upcoming = (days) => {
    const end = U.addDays(U.today(), days);
    const out = [];
    S.rec.forEach((r) => {
      if (r.paused) return;
      let n = r.nextDate;
      let g = 0;
      while (n <= end && (!r.endDate || n <= r.endDate) && g < 60) {
        out.push({ rule: r, date: n });
        n = S.nextOcc(r, n);
        g++;
      }
    });
    return out.sort((a, b) => (a.date < b.date ? -1 : 1));
  };
  S.monthlyEquivalent = (r) => {
    const n = Math.max(1, r.interval || 1);
    const perMonth = r.freq === 'daily' ? 365.25 / 12 / n : r.freq === 'weekly' ? 52 / 12 / n : r.freq === 'yearly' ? 1 / (12 * n) : 1 / n;
    return Math.round(r.amount * perMonth);
  };
  /* Add several recurring rules in one go (from suggestions) */
  S.addRecurringBatch = async (rules) => {
    const out = rules.map((r) => ({
      id: U.uid('rec'), type: r.type, amount: r.amount, categoryId: r.categoryId, name: String(r.name).trim().slice(0, 80), note: '',
      freq: 'monthly', interval: 1, endDate: null, anchor: r.anchor, nextDate: r.nextDate, paused: false, example: false, createdAt: Date.now()
    }));
    await D.write(out.map((r) => ({ store: 'recurring', put: r })));
    out.forEach((r) => S.rec.push(r));
    await S.runRecurring();
    S.emit();
    return out;
  };

  /* ---------- Backup, restore, snapshots ---------- */
  S.exportData = () => ({
    app: 'money-tracker',
    format: 1,
    exportedAt: new Date().toISOString(),
    tx: S.tx,
    categories: S.cats,
    recurring: S.rec,
    settings: S.meta.settings
  });

  // Keep the existing export format. Revision and Drive configuration are
  // private to IndexedDB and never become part of a backup.
  S.readBackup = async () => {
    const [tx, categories, recurring, meta] = await D.ledger();
    const value = (key) => meta.find((row) => row.key === key)?.value;
    const settings = Object.assign({}, DEFAULT_SETTINGS, value('settings'));
    return {
      revision: value('ledgerRev') ?? 0,
      data: S.checkedBackup({ ...S.exportData(), tx: sortTx(tx), categories, recurring, settings })
    };
  };

  // Only accept complete, supported backups. Never silently drop a row.
  const record = (v) => !!v && typeof v === 'object' && !Array.isArray(v) &&
    !Object.prototype.hasOwnProperty.call(v, '__proto__');
  const validId = (id) => typeof id === 'string' && !!id.trim() &&
    !/["'<>\x00-\x1f]/.test(id) && !(id in Object.prototype);
  const validDate = (s) => typeof s === 'string' && /^[1-9]\d{3}-\d{2}-\d{2}$/.test(s) && U.iso(U.parse(s)) === s;
  S.validDate = validDate;
  const moneyType = (type) => type === 'income' || type === 'expense';
  const within = (n, max) => Number.isSafeInteger(n) && n >= 1 && n <= max;
  const flags = (row, keys) => keys.every((k) => row[k] === undefined || typeof row[k] === 'boolean');
  const validSettings = (s) => {
    if (!record(s) || !flags(s, ['hideOnOpen', 'payDayChosen'])) return false;
    const values = { ...DEFAULT_SETTINGS, ...s };
    if (!['system', 'dark', 'light'].includes(values.theme) || ![0, 1].includes(values.weekStart) ||
        !['calendar', 'payday'].includes(values.monthMode) || !within(values.payDay, 31)) return false;
    return ['homeCards', 'insCards'].every((k) => s[k] === undefined ||
      (Array.isArray(s[k]) && s[k].every((c) => record(c) && validId(c.id) && flags(c, ['on']))));
  };
  const invalid = (error) => ({ ok: false, error });
  S.validateImport = (obj) => {
    if (!record(obj) || obj.app !== 'money-tracker') return invalid('This isn’t a Tally backup file.');
    if (obj.format !== 1) return invalid('Missing or unsupported Tally backup format. Check the file or app version.');
    if (![obj.tx, obj.categories, obj.recurring].every(Array.isArray))
      return invalid('This backup is missing a list of transactions, categories or recurring payments.');
    if (obj.settings != null && !validSettings(obj.settings)) return invalid('This backup has invalid settings.');
    for (const [label, rows] of [['transaction', obj.tx], ['category', obj.categories], ['recurring payment', obj.recurring]]) {
      const seen = new Set();
      for (const [i, row] of rows.entries()) {
        if (!record(row) || !validId(row.id)) return invalid('Invalid ' + label + ' ID at row ' + (i + 1) + '.');
        if (seen.has(row.id)) return invalid('Duplicate ' + label + ' ID at row ' + (i + 1) + '. Nothing has been replaced.');
        seen.add(row.id);
      }
    }

    const cats = obj.categories.map((c) => ({ ...c }));
    const required = [ADJUST, ...DEFAULT_CATS.filter((c) => c.builtIn)];
    for (const [i, c] of cats.entries()) {
      const base = required.find((b) => b.id === c.id);
      if (typeof c.name !== 'string' || !c.name.trim() || !flags(c, ['builtIn', 'system']) ||
          (base ? c.type !== base.type : !moneyType(c.type)) || (c.system && c.id !== 'adjust') ||
          (c.color != null && !U.COLORS.includes(c.color)) || (c.icon != null && typeof c.icon !== 'string'))
        return invalid('Invalid category at row ' + (i + 1) + '.');
      if (base) c.builtIn = true;
      if (c.id === 'adjust') c.system = true;
    }
    const ids = new Set(cats.map((c) => c.id));
    for (const c of required) if (!ids.has(c.id)) cats.push({ ...c });
    const available = new Set(cats.map((c) => c.id));
    let remapped = 0;
    const normalise = (row) => {
      if (available.has(row.categoryId)) return { ...row };
      remapped++;
      return { ...row, categoryId: S.fallbackFor(row.type) };
    };
    const validEntry = (r) => moneyType(r.type) && within(r.amount, 100000000000) &&
      (r.categoryId == null || validId(r.categoryId)) &&
      (r.recurringId == null || validId(r.recurringId)) &&
      ['name', 'note'].every((k) => r[k] == null || typeof r[k] === 'string') &&
      ['createdAt', 'updatedAt'].every((k) => r[k] == null || Number.isSafeInteger(r[k])) &&
      flags(r, ['example', 'excluded']);
    for (const [i, t] of obj.tx.entries()) {
      if (!validEntry(t) || !validDate(t.date)) return invalid('Invalid transaction at row ' + (i + 1) + '. Check its amount, date and details.');
    }
    for (const [i, r] of obj.recurring.entries()) {
      // An ended rule may legitimately have advanced past its end date.
      if (!validEntry(r) || !r.name?.trim() || !flags(r, ['paused']) ||
          !['daily', 'weekly', 'monthly', 'yearly'].includes(r.freq) ||
          !validDate(r.nextDate) || (r.endDate != null && !validDate(r.endDate)) ||
          (r.interval !== undefined && !within(r.interval, 99)) ||
          (r.anchor != null && !within(r.anchor, 31)))
        return invalid('Invalid recurring payment at row ' + (i + 1) + '. Check its amount, dates and schedule.');
    }

    const tx = obj.tx.map(normalise);
    const rec = obj.recurring.map(normalise);
    const today = U.today();
    const due = planDue(tx, cats, rec, today, true);
    if (due.error) return invalid(due.error);
    const next = new Map(due.updated.map((r) => [r.id, r]));
    const all = tx.concat(due.added);
    let balance = 0, future = 0, total = 0, from = null, to = null;
    for (const t of all) {
      total += t.amount;
      if (!Number.isSafeInteger(total)) return invalid('The amounts in this file are too large to total safely.');
      if (t.date <= today) balance += S.signed(t);
      else future++;
      if (!from || t.date < from) from = t.date;
      if (!to || t.date > to) to = t.date;
    }
    return {
      ok: true,
      data: { app: obj.app, format: obj.format, tx: all, categories: cats,
        recurring: rec.map((r) => next.get(r.id) || r), settings: obj.settings == null ? null : { ...obj.settings } },
      summary: { tx: all.length, skipped: 0, remapped, future, due: due.added.length, today,
        cats: cats.filter((c) => !c.system).length, rec: rec.length, from, to, balance, exportedAt: obj.exportedAt || null }
    };
  };

  // Check the exact source, but never export the projected restore or change a row.
  S.checkedBackup = (data = S.exportData()) => {
    const result = S.validateImport(data);
    if (!result.ok) throw new Error('Backup stopped. ' + result.error + ' Keep your existing copies.');
    return data;
  };

  S.snapshot = async (kind) => {
    const now = Date.now();
    const snap = { id: (kind === 'daily' ? 'd_' + U.today() : 'p_' + now), kind: kind, createdAt: now, count: S.tx.length, balance: S.balance(), data: S.checkedBackup() };
    await D.write([{ store: 'snapshots', put: snap }]);
    return snap;
  };
  S.snapshotDaily = async () => {
    if (D.memory || !S.tx.length || S.meta.lastSnapshot === U.today()) return;
    await S.snapshot('daily');
    await S.setMeta('lastSnapshot', U.today());
    const all = await D.all('snapshots');
    const daily = all.filter((s) => s.kind === 'daily').sort((a, b) => b.createdAt - a.createdAt);
    const other = all.filter((s) => s.kind !== 'daily').sort((a, b) => b.createdAt - a.createdAt);
    const drop = daily.slice(30).concat(other.slice(10));
    if (drop.length) await D.write(drop.map((s) => ({ store: 'snapshots', del: s.id })));
  };
  S.listSnapshots = async () => (await D.all('snapshots')).sort((a, b) => b.createdAt - a.createdAt);

  // The snapshot and the first resumed upload must reflect this window's
  // ledger. Another open window might have saved an entry during review.
  S.matchesLedger = (groups, settings) => {
    const same = (stored, local) => {
      if (stored.length !== local.length) return false;
      const byId = new Map(stored.map((r) => [r.id, JSON.stringify(r)]));
      return local.every((r) => byId.get(r.id) === JSON.stringify(r));
    };
    return same(groups[0], S.tx) && same(groups[1], S.cats) && same(groups[2], S.rec) &&
      JSON.stringify(Object.assign({}, DEFAULT_SETTINGS, settings)) === JSON.stringify(S.settings());
  };

  S.restoreChecks = true;
  S.replaceAll = async (input, sourceId, review) => {
    if (!MT.cloud?.protectRestore || !MT.sheets?.restoreChecks) throw new Error('Reopen the updated app before restoring.');
    return MT.cloud.protectRestore(sourceId, async (recovery) => {
      // Recheck inside the lock, including direct replacement imports.
      const checked = S.validateImport(input);
      if (!checked.ok) throw new Error(checked.error);
      if (review && (review.day !== checked.summary.today || review.rev !== S.rev ||
          review.settings !== JSON.stringify(S.settings()) || review.data !== JSON.stringify(checked.data)))
        throw new Error('Data or date changed. Open the backup again to review it.');
      const data = checked.data;
      // Snapshot, hold and replacement commit together, even for an empty ledger.
      const now = Date.now();
      const snap = { id: 'p_' + now + '_' + recovery.epoch, kind: 'restore', createdAt: now,
        count: S.tx.length, balance: S.balance(), data: S.checkedBackup() };
      const ops = [
        { store: 'snapshots', put: snap },
        { store: 'meta', put: { key: 'recovery', value: recovery } },
        { store: 'tx', clear: true }, { store: 'categories', clear: true }, { store: 'recurring', clear: true }
      ];
      // Cached 1.11.0 only understands cloud.enabled. Disable that switch
      // in the replacement transaction so an older restart cannot upload.
      const cloud = S.meta.cloud && Object.assign({}, S.meta.cloud,
        { enabled: false, resumed: false, dirty: 0, paused: 0, error: null, allowShrink: false });
      if (cloud) ops.push({ store: 'meta', put: { key: 'cloud', value: cloud } });
      data.tx.forEach((t) => ops.push({ store: 'tx', put: t }));
      data.categories.forEach((c) => ops.push({ store: 'categories', put: c }));
      data.recurring.forEach((r) => ops.push({ store: 'recurring', put: r }));
      const settings = data.settings && Object.assign({}, DEFAULT_SETTINGS, data.settings);
      if (settings) ops.push({ store: 'meta', put: { key: 'settings', value: settings } });
      await D.write(ops, true);
      S.meta.recovery = recovery;
      if (cloud) S.meta.cloud = cloud;
      S.tx = data.tx.slice();
      S.cats = data.categories.slice();
      S.rec = data.recurring.slice();
      S.sortTx();
      if (settings) S.meta.settings = settings;
      // Catch-up entries and advanced rules already committed with the replacement.
      S.emit();
    });
  };

  S.toCSV = () => {
    const q = (v) => {
      const s = String(v == null ? '' : v);
      return /[",\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
    };
    const rows = [['Date', 'Type', 'Category', 'Name', 'Note', 'Amount (GBP)']];
    S.tx
      .slice()
      .reverse()
      .forEach((t) => rows.push([t.date, t.type, S.cat(t.categoryId).name, t.name, t.note, ((t.type === 'income' ? 1 : -1) * t.amount / 100).toFixed(2)]));
    return rows.map((r) => r.map(q).join(',')).join('\n');
  };
})();
