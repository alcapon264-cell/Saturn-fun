// ATH engine tests. Persistence runs on the Firestore-shaped fake (tests/fake-firestore.js): this proves Saturn's logic, NOT real Firestore.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createApp } from '../lib/app.js';
import { createAth, highOf, nextAth, athKey } from '../lib/ath.js';
import { fakeFirestore } from './fake-firestore.js';

const ORIGIN = 'https://saturn-io.netlify.app';
const SOL_MINT = 'So1anaMint1111111111111111111111111111pump';
const SOL_MINT2 = 'AnotherMint22222222222222222222222222pump';
const EVM_TOKEN = '0xAbCdEf0123456789aBcDeF0123456789AbCdEf01';
const CURVE = 'CurvePoo1111111111111111111111111111111111';
const AMM = 'AmmPoo1222222222222222222222222222222222222';
const DAY = 86400, NOW = Date.now();

// Fake GeckoTerminal: market.highs[pool] = list of daily highs (one candle per day ending today).
function fakeGt(market) {
  const calls = [];
  const fetchImpl = async url => {
    calls.push(url);
    if (market.down) return { ok: false, status: 429 };
    const m = url.match(/tokens\/([^/]+)\/pools/);
    if (m) {
      const tok = m[1].toLowerCase();
      const pools = (market.pools[tok] || []).map((a, i) => ({ attributes: { address: a, reserve_in_usd: String(1000 - i) }, relationships: { base_token: { data: { id: 'x_' + tok } } } }));
      return { ok: true, json: async () => ({ data: pools }) };
    }
    const p = url.match(/pools\/([^/]+)\/ohlcv\/day/);
    const highs = market.highs[p[1]] || [];
    const end = Math.floor(NOW / 1000 / DAY) * DAY;
    const list = highs.map((h, i) => { const lo = h / 2; return [end - (highs.length - 1 - i) * DAY, lo, h, lo, lo, 1]; });
    return { ok: true, json: async () => ({ data: { attributes: { ohlcv_list: list } } }) };
  };
  return { fetchImpl, calls };
}
const mkEngine = (fs, market, clock) => createAth({ db: fs, now: () => clock.t, fetchImpl: fakeGt(market).fetchImpl });

test('pure rule: NEW_ATH = MAX(PREVIOUS_ATH, VERIFIED); bad input never lowers it', () => {
  assert.equal(nextAth(100, 80), 100); assert.equal(nextAth(100, 105), 105);
  assert.equal(nextAth(105, null), 105); assert.equal(nextAth(105, NaN), 105); assert.equal(nextAth(105, -1), 105);
  assert.equal(nextAth(null, 100), 100);
});

test('highOf ignores malformed candles and reports the first day', () => {
  const r = highOf([[100, 1, 5, 1, 2, 1], [200, 1, 0.5, 1, 2, 1] /* h < max(o,c) */, [300, 1, 9, 1, -2, 1] /* bad close */, 'x'], 10_000);
  assert.deepEqual({ hi: r.hi, n: r.n, first: r.first, full: r.full }, { hi: 5, n: 1, first: 100, full: true });
  assert.equal(highOf([], 1), null);
});

test('required scenario table: ATH never falls, survives refresh, backend restart and reconnect', async () => {
  const fs = fakeFirestore(), clock = { t: NOW };
  const market = { pools: { [SOL_MINT.toLowerCase()]: [AMM] }, highs: { [AMM]: [] } };
  // Each step the upstream history is deliberately cut down to ONLY the latest price (worst case: incomplete history),
  // so the result can only stay at the old high if the stored ATH is what holds it.
  const step = async (price, engine) => { market.highs[AMM] = [price]; clock.t += 61_000; return (await engine.get('solana', SOL_MINT, null, true)).body.athUsd; };
  let eng = mkEngine(fs, market, clock);
  const seen = [];
  for (const price of [100, 80, 40, 95, 105, 90]) seen.push(await step(price, eng));
  assert.deepEqual(seen, [100, 100, 100, 100, 105, 105]);

  // "refresh the page": a new request, same server
  clock.t += 61_000; assert.equal((await eng.get('solana', SOL_MINT)).body.athUsd, 105);
  // fast path: a stored ATH comes straight from the database with no upstream call at all
  { const g = fakeGt({ down: true, pools: {}, highs: {} }); const fast = await createAth({ db: fs, now: () => clock.t, fetchImpl: g.fetchImpl }).get('solana', SOL_MINT);
    assert.equal(fast.body.athUsd, 105); assert.equal(fast.body.cached, true); assert.equal(g.calls.length, 0); }
  // "restart backend": brand-new engine (empty memory), same database
  eng = mkEngine(fs, market, clock);
  assert.equal((await eng.get('solana', SOL_MINT)).body.athUsd, 105);
  // "reconnect WebSocket" / network outage: upstream down -> stored value, flagged stale, never lower, never invented
  market.down = true; clock.t += 61_000;
  const down = await mkEngine(fs, market, clock).get('solana', SOL_MINT, null, true);
  assert.equal(down.body.athUsd, 105); assert.equal(down.body.stale, true);
});

test('DB written only when the high rises', async () => {
  const fs = fakeFirestore(), clock = { t: NOW };
  const market = { pools: { [SOL_MINT.toLowerCase()]: [AMM] }, highs: { [AMM]: [100] } };
  const eng = mkEngine(fs, market, clock);
  await eng.get('solana', SOL_MINT); const w1 = fs.docs.get(athKey('solana', SOL_MINT)).updatedAt;
  clock.t += 61_000; market.highs[AMM] = [90]; await eng.get('solana', SOL_MINT, null, true);
  assert.equal(fs.docs.get(athKey('solana', SOL_MINT)).updatedAt, w1, 'no write for a lower high');
  clock.t += 61_000; market.highs[AMM] = [120]; await eng.get('solana', SOL_MINT, null, true);
  assert.equal(fs.docs.get(athKey('solana', SOL_MINT)).athUsd, 120);
});

test('pool migration: the pre-migration bonding-curve high is kept', async () => {
  const fs = fakeFirestore(), clock = { t: NOW };
  const market = { pools: { [SOL_MINT.toLowerCase()]: [AMM, CURVE] }, highs: { [CURVE]: [0.5, 300], [AMM]: [200, 150] } };
  const r = await mkEngine(fs, market, clock).get('solana', SOL_MINT, AMM);
  assert.equal(r.body.athUsd, 300); assert.deepEqual(r.body.pools.sort(), [AMM, CURVE].sort());
});

test('the oldest pool is checked even when it is not among the deepest pools', async () => {
  const fs = fakeFirestore(), clock = { t: NOW };
  const tok = SOL_MINT.toLowerCase(), OLD = 'OldPoo13333333333333333333333333333333333';
  const deep = ['Deep1Poo1111111111111111111111111111111111', 'Deep2Poo1111111111111111111111111111111111', 'Deep3Poo1111111111111111111111111111111111'];
  const market = { pools: { [tok]: [...deep, OLD] }, highs: { [deep[0]]: [50], [deep[1]]: [40], [deep[2]]: [30], [OLD]: [290, 100] } };
  const g = fakeGt(market), f0 = g.fetchImpl;
  // give the fake pool list creation dates: OLD is the oldest
  const fetchImpl = async url => { const r = await f0(url); if (!/tokens\/[^/]+\/pools/.test(url)) return r; const j = await r.json();
    j.data.forEach((p, i) => { p.attributes.pool_created_at = p.attributes.address === OLD ? '2021-01-01T00:00:00Z' : '2026-12-0' + (i + 1) + 'T00:00:00Z'; }); return { ok: true, json: async () => j }; };
  const r = await createAth({ db: fs, now: () => clock.t, fetchImpl }).get('solana', SOL_MINT);
  assert.equal(r.body.athUsd, 290);
});

test('concurrent requests: one upstream check, highest value wins', async () => {
  const fs = fakeFirestore(), clock = { t: NOW };
  const market = { pools: { [SOL_MINT.toLowerCase()]: [AMM] }, highs: { [AMM]: [77] } };
  const g = fakeGt(market); const eng = createAth({ db: fs, now: () => clock.t, fetchImpl: g.fetchImpl });
  const rs = await Promise.all(Array.from({ length: 10 }, () => eng.get('solana', SOL_MINT)));
  assert.ok(rs.every(r => r.body.athUsd === 77)); assert.equal(g.calls.length, 2 /* pools + candles, once */);
  // two different engines (two serverless instances) racing different highs: the transaction keeps the max
  const a = createAth({ db: fs, now: () => clock.t + 1e6, fetchImpl: fakeGt({ pools: market.pools, highs: { [AMM]: [500] } }).fetchImpl });
  const b = createAth({ db: fs, now: () => clock.t + 1e6, fetchImpl: fakeGt({ pools: market.pools, highs: { [AMM]: [300] } }).fetchImpl });
  await Promise.all([a.get('solana', SOL_MINT, null, true), b.get('solana', SOL_MINT, null, true)]);
  assert.equal(fs.docs.get(athKey('solana', SOL_MINT)).athUsd, 500);
});

test('tokens are independent; EVM addresses are case-insensitive; Solana mints are not', async () => {
  const fs = fakeFirestore(), clock = { t: NOW };
  const market = { pools: { [SOL_MINT.toLowerCase()]: [AMM], [SOL_MINT2.toLowerCase()]: [CURVE], [EVM_TOKEN.toLowerCase()]: ['0xPoo10000000000000000000000000000000000001'] },
    highs: { [AMM]: [10], [CURVE]: [20], '0xPoo10000000000000000000000000000000000001': [30] } };
  const eng = mkEngine(fs, market, clock);
  assert.equal((await eng.get('solana', SOL_MINT)).body.athUsd, 10);
  assert.equal((await eng.get('solana', SOL_MINT2)).body.athUsd, 20);
  assert.equal((await eng.get('base', EVM_TOKEN)).body.athUsd, 30);
  assert.equal((await eng.get('base', EVM_TOKEN.toLowerCase())).body.athUsd, 30);
  assert.ok(fs.docs.has('athRecords/base:' + EVM_TOKEN.toLowerCase()));
  assert.notEqual(athKey('solana', SOL_MINT), athKey('solana', SOL_MINT.toLowerCase()));
});

test('peek: stored value from the database only, never an upstream call', async () => {
  const fs = fakeFirestore(), clock = { t: NOW };
  const g = fakeGt({ pools: { [SOL_MINT.toLowerCase()]: [AMM] }, highs: { [AMM]: [9] } });
  const eng = createAth({ db: fs, now: () => clock.t, fetchImpl: g.fetchImpl });
  const miss = await eng.get('solana', SOL_MINT, null, false, true);
  assert.equal(miss.status, 404); assert.equal(g.calls.length, 0);
  await eng.get('solana', SOL_MINT); const n = g.calls.length;
  const hit = await eng.get('solana', SOL_MINT, null, false, true);
  assert.equal(hit.body.athUsd, 9); assert.equal(g.calls.length, n);
});

test('database refusing (quota exhausted / hanging): answers in seconds from candles, never hangs', async () => {
  const hang = () => new Promise(() => {});
  const db = { doc: () => ({ get: hang }), runTransaction: hang };
  const g = fakeGt({ pools: { [SOL_MINT.toLowerCase()]: [AMM] }, highs: { [AMM]: [33] } });
  const eng = createAth({ db, now: () => Date.now(), fetchImpl: g.fetchImpl });
  const t0 = Date.now(); const r = await eng.get('solana', SOL_MINT, null, true);
  assert.equal(r.body.athUsd, 33); assert.ok(Date.now() - t0 < 8000, 'took ' + (Date.now() - t0));
  const t1 = Date.now(); const r2 = await eng.get('solana', SOL_MINT); assert.equal(r2.body.athUsd, 33); assert.ok(Date.now() - t1 < 200, 'db skipped while down');
});

test('no history and no upstream: 502/404, never a made-up number', async () => {
  const fs = fakeFirestore(), clock = { t: NOW };
  assert.equal((await mkEngine(fs, { down: true, pools: {}, highs: {} }, clock).get('solana', SOL_MINT)).status, 502);
  assert.equal((await mkEngine(fs, { pools: { [SOL_MINT.toLowerCase()]: [AMM] }, highs: {} }, clock).get('solana', SOL_MINT)).status, 404);
});

test('GET /api/ath: validation, CORS, response shape', async () => {
  const fs = fakeFirestore(); const real = globalThis.fetch;
  globalThis.fetch = fakeGt({ pools: { [SOL_MINT.toLowerCase()]: [AMM] }, highs: { [AMM]: [42] } }).fetchImpl;
  try {
    const app = createApp({ auth: {}, store: {}, rpc: {}, db: fs, env: { SATURN_ALLOWED_ORIGINS: ORIGIN } });
    const call = async (query, origin = ORIGIN) => { const res = { headers: {}, setHeader(k, v) { this.headers[k.toLowerCase()] = v; }, end(b) { this.body = b ? JSON.parse(b) : null; } };
      await app.ath({ method: 'GET', url: '/api/ath?' + new URLSearchParams(query), query, headers: { origin, 'x-forwarded-for': '4.4.4.' + Math.floor(Math.random() * 250) } }, res); return res; };
    const ok = await call({ network: 'solana', token: SOL_MINT });
    assert.equal(ok.statusCode, 200); assert.equal(ok.body.athUsd, 42); assert.equal(ok.body.full, true);
    assert.equal((await call({ network: 'solana', token: 'bad' })).statusCode, 400);
    assert.equal((await call({ network: 'solana', token: SOL_MINT }, 'https://evil.example')).statusCode, 403);
  } finally { globalThis.fetch = real; }
});

// r998: bad ticks never enter the ATH, and old unverified records (no v:2) are never served and are replaced even by a LOWER verified value.
test('highOf rejects a bad tick: a high more than 50x above the same candle\'s open and close', () => {
  const end = Math.floor(NOW / 1000 / DAY) * DAY;
  const list = [[end - DAY, 1, 1.4, 0.9, 1.1, 1], [end, 1, 1.79e12, 1, 1, 1]];
  const r = highOf(list); assert.equal(r.hi, 1.4); assert.equal(r.n, 1);
  assert.equal(highOf([[end, 1, 1.79e12, 1, 1, 1]]), null);
});
test('an old record with no v:2 (e.g. a $1.79T bad tick) is not served and is overwritten by the verified, lower value', async () => {
  const fs = fakeFirestore(), clock = { t: NOW };
  await fs.doc(athKey('solana', SOL_MINT)).set({ athUsd: 1.79e12, full: true, since: 1, pools: [], updatedAt: 1 });
  const market = { pools: { [SOL_MINT.toLowerCase()]: [CURVE] }, highs: { [CURVE]: [0.00002, 0.00005, 0.00003] } };
  const eng = mkEngine(fs, market, clock);
  const peek = await eng.get('solana', SOL_MINT, null, false, true);          // list prefetch: the bad record is not returned
  assert.equal(peek.status, 404);
  const r = await eng.get('solana', SOL_MINT, null, false);                    // normal read: verifies from candles
  assert.equal(r.status, 200); assert.equal(r.body.athUsd, 0.00005);
  const saved = (await fs.doc(athKey('solana', SOL_MINT)).get()).data();
  assert.equal(saved.athUsd, 0.00005); assert.equal(saved.v, 2);               // the bad value is gone from the database
});
test('an old bad record is not returned when the candle check fails either: 404/502, never the bad number', async () => {
  const fs = fakeFirestore(), clock = { t: NOW };
  await fs.doc(athKey('solana', SOL_MINT)).set({ athUsd: 1.79e12, full: true });
  const eng = mkEngine(fs, { pools: {}, highs: {}, down: true }, clock);
  const r = await eng.get('solana', SOL_MINT, null, false);
  assert.ok(r.status === 404 || r.status === 502); assert.notEqual(r.body.athUsd, 1.79e12);
});
