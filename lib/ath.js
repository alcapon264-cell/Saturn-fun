// Saturn ATH engine (server side). One authoritative, persistent all-time high per token.
//
//   GET /api/ath?network=solana&token=<mint or 0x address>[&pool=<pool address>][&check=1]
//   without check: stored value straight from the database when there is one (fast); check=1: re-verify from candles and raise
//   -> { ok, athUsd, full, since, updatedAt, pools, cached?, stale? }
//
// Rules
// - The ATH is a USD price per token, never a market cap, so a changing supply reading can never move it.
// - It only ever goes up: stored = max(stored, verified high). A lower or incomplete history never replaces a higher stored value.
// - "Verified" means GeckoTerminal daily OHLCV highs, summed over the token's top pools (the bonding-curve pool AND the pool it
//   migrated to), using the same candle validity rules as the chart. The browser never writes an ATH, it can only ask the server to
//   re-check the public candles, so nobody can post a fake high.
// - Firestore is written only when the high actually rises, inside a transaction (safe with concurrent requests and instances).
// - Upstream failure: the stored value is returned (stale: true). No stored value and no upstream: 502, no invented number.

export const NET_RE = /^[a-z0-9_-]{2,24}$/;
export const ADDR_RE = /^[A-Za-z0-9]{20,70}$/;
export const DAY_LIMIT = 1000;            // GeckoTerminal's maximum per request: 1000 days of daily candles
const CHECK_MS = 60_000;                   // re-check upstream at most once a minute per token per instance
const MAX_POOLS = 3;
export const WICK_MAX = 50;
export const REC_V = 2;                   // r998: records written before the bad-tick rule have no v:2. They are ignored (never served) and overwritten by the next verified check, even if lower.

const num = v => { const n = typeof v === 'number' ? v : (typeof v === 'string' && v.trim() !== '' ? Number(v) : NaN); return Number.isFinite(n) ? n : null; };

/** Highest valid candle high in a GeckoTerminal ohlcv_list ([ts, o, h, l, c, v] rows). Pure. */
export function highOf(list, nowSec = Math.floor(Date.now() / 1000)) {
  if (!Array.isArray(list)) return null;
  let hi = 0, n = 0, first = Infinity;
  for (const a of list) {
    if (!Array.isArray(a) || a.length < 6) continue;
    const ts = num(a[0]), o = num(a[1]), h = num(a[2]), l = num(a[3]), c = num(a[4]);
    if (!(ts > 0) || ts > nowSec + 86400 || !(o > 0) || !(h > 0) || !(l > 0) || !(c > 0)) continue;
    if (h < Math.max(o, c) - 1e-18 || l > Math.min(o, c) + 1e-18) continue; // malformed candle
    if (h > Math.max(o, c) * WICK_MAX) continue; // bad tick: a high more than 50x above the same candle's open and close is never a real trade price
    n++; if (h > hi) hi = h; if (ts < first) first = ts;
  }
  return n && hi > 0 ? { hi, n, first, full: list.length < DAY_LIMIT } : null;
}

/** Monotonic rule. Pure. NEW_ATH = MAX(PREVIOUS_ATH, VERIFIED). Invalid inputs never lower anything. */
export function nextAth(prev, verified) {
  const p = num(prev) > 0 ? num(prev) : 0, v = num(verified) > 0 ? num(verified) : 0;
  return Math.max(p, v) || null;
}

export const athKey = (network, token) => `athRecords/${network}:${network === 'solana' ? token : token.toLowerCase()}`;

export function createAth({ db = null, store = null, now = () => Date.now(), fetchImpl = (...a) => globalThis.fetch(...a) } = {}) {
  const checked = new Map();   // key -> last upstream check time (memory only: no DB write just to record a check)
  // Database guard. When Firestore refuses (e.g. RESOURCE_EXHAUSTED: daily quota) a transaction retries for minutes, so /api/ath requests hung
  // until Vercel killed them at 300 s. Every database call now has a time limit; after a failure the database is skipped for 60 s, and the
  // last record read is kept in memory for 30 s (fewer reads). The candle check still answers; it just isn't saved until the database is back.
  const mem = new Map(); let dbDownUntil = 0;
  const limit = (p, ms) => Promise.race([p, new Promise((_, rej) => { setTimeout(() => rej(new Error('db_timeout')), ms); })]);
  const dbOk = () => now() >= dbDownUntil;
  const dbFail = () => { dbDownUntil = now() + 60_000; };
  const inflight = new Map();  // key -> promise (one upstream check per token at a time)

  async function gt(path) {
    const ctl = new AbortController(); const to = setTimeout(() => ctl.abort(), 9000);
    try {
      const r = await fetchImpl('https://api.geckoterminal.com/api/v2' + path, { signal: ctl.signal, headers: { accept: 'application/json;version=20230302' } });
      if (!r.ok) throw new Error('upstream_' + r.status);
      return await r.json();
    } finally { clearTimeout(to); }
  }

  async function poolsOf(network, token, hint) {
    const out = hint ? [hint] : [];
    try {
      const j = await gt(`/networks/${network}/tokens/${token}/pools?page=1`);
      const a = token.toLowerCase();
      const list = ((j && j.data) || []).map(x => {
        if (!x || !x.attributes) return null;
        const rel = x.relationships || {};
        const ids = ['base_token', 'quote_token'].map(q => String((rel[q] && rel[q].data && rel[q].data.id) || '').toLowerCase());
        if (ids.some(Boolean) && !ids.some(i => i === a || i.endsWith('_' + a))) return null; // pool must contain this token
        return { a: String(x.attributes.address || ''), r: Number(x.attributes.reserve_in_usd) || 0, c: Date.parse(x.attributes.pool_created_at || '') || Infinity };
      }).filter(x => x && ADDR_RE.test(x.a));
      // the deepest pools now (where the price is) AND the oldest pools (where the early history and often the real peak is)
      const byR = list.slice().sort((x, y) => y.r - x.r), byAge = list.slice().sort((x, y) => x.c - y.c);
      for (const p of [...byR.slice(0, MAX_POOLS), ...byAge.slice(0, 2)]) if (!out.includes(p.a)) out.push(p.a);
    } catch (e) { if (!out.length) throw e; }
    return out.slice(0, MAX_POOLS + 2);
  }

  /** Verified lifetime high across the token's pools (bonding curve + migrated pool). */
  async function verifiedHigh(network, token, hint) {
    const nowSec = Math.floor(now() / 1000);
    const day = p => gt(`/networks/${network}/pools/${p}/ohlcv/day?aggregate=1&limit=${DAY_LIMIT}&currency=usd&token=${token}`)
      .then(j => highOf(j && j.data && j.data.attributes && j.data.attributes.ohlcv_list, nowSec));
    const early = hint ? day(hint) : null;              // the page's own pool starts immediately, in parallel with the pool list
    if (early) early.catch(() => {});
    const pools = await poolsOf(network, token, hint);
    if (!pools.length) return null;
    const rs = await Promise.allSettled(pools.map(p => (p === hint && early ? early : day(p))));
    let best = null, full = true, since = Infinity, used = [];
    rs.forEach((r, i) => {
      if (r.status !== 'fulfilled' || !r.value) { full = false; return; }
      used.push(pools[i]); if (!r.value.full) full = false; if (r.value.first < since) since = r.value.first;
      if (!best || r.value.hi > best) best = r.value.hi;
    });
    return best ? { hi: best, full, since: Number.isFinite(since) ? since : null, pools: used } : null;
  }

  /** Transactionally raise the stored ATH. Writes only when it actually rises. */
  async function raise(key, v) {
    const rec0 = { v: REC_V, athUsd: v.hi, full: !!v.full, since: v.since, pools: v.pools, updatedAt: now(), src: 'geckoterminal_daily_ohlcv' };
    const m0 = mem.get(key), prevMem = m0 && m0.rec;
    if (!dbOk()) { const r = prevMem && !(v.hi > (num(prevMem.athUsd) || 0)) ? prevMem : rec0; mem.set(key, { rec: r, at: now() }); return { rec: r, wrote: false, unsaved: true }; }
    try { const out = await limit(raise0(key, v, rec0), 4000); mem.set(key, { rec: out.rec, at: now() }); return out; }
    catch { dbFail(); const r = prevMem && !(v.hi > (num(prevMem.athUsd) || 0)) ? prevMem : rec0; mem.set(key, { rec: r, at: now() }); return { rec: r, wrote: false, unsaved: true }; }
  }
  async function raise0(key, v, rec) {
    if (db && typeof db.runTransaction === 'function') {
      return db.runTransaction(async t => {
        const ref = db.doc(key), s = await t.get(ref), prev0 = s.exists ? s.data() : null, prev = prev0 && prev0.v === REC_V ? prev0 : null;
        if (prev && !(v.hi > (num(prev.athUsd) || 0))) return { rec: prev, wrote: false };
        const merged = { ...rec, since: prev && prev.since && (!rec.since || prev.since < rec.since) ? prev.since : rec.since, full: rec.full || !!(prev && prev.full) };
        t.set(ref, merged); return { rec: merged, wrote: true };
      });
    }
    const prev0 = store ? await store.get(key) : null, prev = prev0 && prev0.v === REC_V ? prev0 : null;
    if (prev && !(v.hi > (num(prev.athUsd) || 0))) return { rec: prev, wrote: false };
    if (store) await store.set(key, rec, false);
    return { rec, wrote: true };
  }

  async function read(key) {
    const m = mem.get(key); if (m && now() - m.at < 30_000) return m.rec;
    if (!dbOk()) return m ? m.rec : null;
    try {
      const rec = await limit((async () => { if (db && typeof db.doc === 'function') { const s = await db.doc(key).get(); return s.exists ? s.data() : null; } return store ? await store.get(key) : null; })(), 2500);
      const ok = rec && rec.v === REC_V ? rec : null; // old unverified records are treated as missing
      mem.set(key, { rec: ok, at: now() }); if (mem.size > 5000) mem.clear(); return ok;
    } catch { dbFail(); return m ? m.rec : null; }
  }

  /** Main entry: stored record immediately when recently checked; otherwise check upstream (single-flight) and raise. */
  async function get(network, token, hint, check = false, peek = false) {
    const key = athKey(network, token), t = now();
    const stored = await read(key);
    // peek: list prefetch. A database read only; never starts a candle check (no upstream calls, cheap for many rows).
    if (peek) return stored ? { status: 200, body: { ok: true, ...pub(stored), cached: true } } : { status: 404, body: { ok: false, error: 'not_stored' } };
    // Fast path: a stored ATH is answered straight from the database (no upstream wait). The page then asks again with check=1
    // in the background, which re-verifies from the candles and raises it if the market has made a new high.
    if (stored && (!check || t - (checked.get(key) || 0) < CHECK_MS)) return { status: 200, body: { ok: true, ...pub(stored), cached: true } };
    let p = inflight.get(key);
    if (!p) {
      p = (async () => {
        const v = await verifiedHigh(network, token, hint);
        checked.set(key, now()); if (checked.size > 5000) checked.clear();
        if (!v) return stored;
        return (await raise(key, v)).rec;
      })().finally(() => inflight.delete(key));
      inflight.set(key, p);
    }
    try {
      const rec = await p;
      if (!rec) return { status: 404, body: { ok: false, error: 'no_history' } };
      return { status: 200, body: { ok: true, ...pub(rec) } };
    } catch (e) {
      if (stored) return { status: 200, body: { ok: true, ...pub(stored), stale: true } };
      return { status: 502, body: { ok: false, error: 'upstream_failed' } };
    }
  }
  const pub = r => ({ athUsd: num(r.athUsd), full: !!r.full, since: r.since || null, updatedAt: r.updatedAt || null, pools: Array.isArray(r.pools) ? r.pools : [] });

  return { get, verifiedHigh, raise, read };
}
