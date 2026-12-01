import test from 'node:test';
import assert from 'node:assert/strict';
import { createApp } from '../lib/app.js';
const ORIGIN = 'https://saturn-io.netlify.app';
const POOL = '58oQChx4yWmvKdwLLZzBi4ChoCc2fqCUWBkwMihLYQo2';
const mk = () => createApp({ auth: {}, store: {}, rpc: { async forward() { return {}; } }, env: { SATURN_ALLOWED_ORIGINS: ORIGIN } });
const call = async (h, query, { origin = ORIGIN } = {}) => {
  const res = { headers: {}, setHeader(k, v) { this.headers[k.toLowerCase()] = v; }, end(b) { this.body = b ? JSON.parse(b) : null; } };
  const qs = new URLSearchParams(query).toString();
  await h({ method: 'GET', url: '/api/candles?' + qs, query, headers: { ...(origin ? { origin } : {}), 'x-forwarded-for': '3.3.3.' + Math.floor(Math.random() * 250) } }, res);
  return res;
};
const real = globalThis.fetch;
test('candles: returns upstream list, then serves from cache', async () => {
  let n = 0;
  globalThis.fetch = async () => { n++; return { ok: true, json: async () => ({ data: { attributes: { ohlcv_list: [[1, 1, 2, 0.5, 1.5, 9]] } } }) }; };
  try {
    const app = mk();
    const a = await call(app.candles, { network: 'solana', pool: POOL, tf: 'hour', aggregate: '1', limit: '300' });
    assert.equal(a.statusCode, 200); assert.deepEqual(a.body.list, [[1, 1, 2, 0.5, 1.5, 9]]);
    const b = await call(app.candles, { network: 'solana', pool: POOL, tf: 'hour', aggregate: '1', limit: '300' });
    assert.equal(b.body.cached, true); assert.equal(n, 1);
  } finally { globalThis.fetch = real; }
});
test('candles: bad input refused, upstream failure is 502 with no fake data', async () => {
  globalThis.fetch = async () => ({ ok: false, status: 429 });
  try {
    const app = mk();
    assert.equal((await call(app.candles, { network: 'solana', pool: 'x', tf: 'hour' })).statusCode, 400);
    assert.equal((await call(app.candles, { network: 'solana', pool: POOL, tf: 'week' })).statusCode, 400);
    const f = await call(app.candles, { network: 'solana', pool: POOL, tf: 'day', aggregate: '1' });
    assert.equal(f.statusCode, 502); assert.equal(f.body.list, undefined);
    assert.equal((await call(app.candles, { network: 'solana', pool: POOL, tf: 'day' }, { origin: 'https://evil.example' })).statusCode, 403);
  } finally { globalThis.fetch = real; }
});
