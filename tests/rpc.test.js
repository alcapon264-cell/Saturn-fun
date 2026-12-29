import test from 'node:test';
import assert from 'node:assert/strict';
import { createApp } from '../lib/app.js';
const ORIGIN = 'https://saturn-io.netlify.app';
const mk = () => { const calls = []; const app = createApp({ auth: {}, store: {}, rpc: { async forward(p) { calls.push(p); return { jsonrpc: '2.0', id: 1, result: { value: 42 } }; } }, env: { SATURN_ALLOWED_ORIGINS: ORIGIN + ',https://saturn-funp.netlify.app' } }); return { app, calls }; };
const call = async (h, { origin = ORIGIN, body = {}, method = 'POST', ip = '2.2.2.' + Math.floor(Math.random() * 250) } = {}) => { const res = { headers: {}, setHeader(k, v) { this.headers[k.toLowerCase()] = v; }, end(b) { this.body = b ? JSON.parse(b) : null; } }; await h({ method, url: '/x', headers: { ...(origin ? { origin } : {}), 'x-forwarded-for': ip }, body }, res); return res; };
test('rpc: allowed origin + allowed method is forwarded', async () => { const { app, calls } = mk(); const r = await call(app.rpcProxy, { body: { jsonrpc: '2.0', id: 9, method: 'getBalance', params: ['x'] } }); assert.equal(r.statusCode, 200); assert.equal(r.body.result.value, 42); assert.equal(r.headers['access-control-allow-origin'], ORIGIN); assert.deepEqual(calls[0].method, 'getBalance'); });
test('rpc: getSlot and getTokenAccountBalance read methods are forwarded', async () => {
  const { app, calls } = mk();
  for (const method of ['getSlot', 'getTokenAccountBalance', 'getTokenLargestAccounts']) {
    const r = await call(app.rpcProxy, { body: { method, params: ['So11111111111111111111111111111111111111112'] } });
    assert.equal(r.statusCode, 200, method);
    assert.equal(calls.at(-1).method, method);
  }
});
test('rpc: both Saturn frontend origins allowed, others refused', async () => { const { app } = mk(); assert.equal((await call(app.rpcProxy, { origin: 'https://saturn-funp.netlify.app', body: { method: 'getBalance', params: [] } })).statusCode, 200); assert.equal((await call(app.rpcProxy, { origin: 'https://evil.example', body: { method: 'getBalance', params: [] } })).statusCode, 403); });
test('rpc: non-allow-listed methods, batches and bad params are rejected without forwarding', async () => { const { app, calls } = mk(); for (const b of [{ method: 'requestAirdrop', params: [] }, [{ method: 'getBalance' }], { method: 'getBalance', params: 'x' }, {}]) assert.equal((await call(app.rpcProxy, { body: b })).statusCode, 400); assert.equal(calls.length, 0); });
test('rpc: provider failure -> 502, no fabricated result', async () => { const app = createApp({ auth: {}, store: {}, rpc: { async forward() { throw new Error('down'); } }, env: { SATURN_ALLOWED_ORIGINS: ORIGIN } }); const r = await call(app.rpcProxy, { body: { method: 'getBalance', params: [] } }); assert.equal(r.statusCode, 502); assert.equal(r.body.result, undefined); });

/* ---- security regression: getProgramAccounts must be bounded (filters + small dataSlice) ---- */
test('rpc security: unfiltered or unsliced getProgramAccounts is refused and never forwarded', async () => {
  const { app, calls } = mk();
  const TOKEN = 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA';
  for (const params of [[TOKEN], [TOKEN, {}], [TOKEN, { encoding: 'base64' }], [TOKEN, { filters: [], dataSlice: { offset: 0, length: 8 } }],
    [TOKEN, { filters: [{ dataSize: 165 }] }], [TOKEN, { filters: [{ dataSize: 165 }], dataSlice: { offset: 0, length: 5000 } }], [TOKEN, [1]]]) {
    const before = calls.length;
    const r = await call(app.rpcProxy, { body: { method: 'getProgramAccounts', params } });
    assert.equal(r.statusCode, 400, JSON.stringify(params));
    assert.equal(calls.length, before, 'must not reach the RPC provider');
  }
});
test('rpc security: the exact holder-count shapes Saturn sends are still forwarded', async () => {
  const { app, calls } = mk();
  const TOKEN = 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA', M = 'MASi45ub7Qe4ZE36UT5G6cU4ud8Fhhe4deS4F3cw9KTp';
  for (const dataSlice of [{ offset: 64, length: 8 }, { offset: 32, length: 40 }]) {
    const r = await call(app.rpcProxy, { body: { method: 'getProgramAccounts', params: [TOKEN, { filters: [{ dataSize: 165 }, { memcmp: { offset: 0, bytes: M } }], dataSlice, encoding: 'base64' }] } });
    assert.equal(r.statusCode, 200);
    assert.equal(calls.at(-1).method, 'getProgramAccounts');
  }
});
test('rpc security: getProgramAccounts has its own small per-IP budget (20/min)', async () => {
  const { app } = mk();
  const TOKEN = 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA', body = { method: 'getProgramAccounts', params: [TOKEN, { filters: [{ dataSize: 165 }], dataSlice: { offset: 64, length: 8 } }] };
  let last;
  for (let i = 0; i < 22; i++) last = await call(app.rpcProxy, { body, ip: '9.9.9.9' });
  assert.equal(last.statusCode, 429);
  assert.equal((await call(app.rpcProxy, { body: { method: 'getSlot' }, ip: '9.9.9.9' })).statusCode, 200, 'other methods are unaffected');
});
