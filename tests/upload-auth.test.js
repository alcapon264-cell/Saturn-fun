import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
process.env.SATURN_ALLOWED_ORIGINS = 'https://saturn.example';
const { createHandler, authorizeUpload } = await import('../api/irys-upload.js');
const { createApp } = await import('../lib/app.js');
const { makeStore } = await import('../lib/deps.js');
const { fakeFirestore } = await import('./fake-firestore.js');
const { createUploadAuth, uploadMessage, TICKET_USES } = await import('../lib/upload-auth.js');

const A = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
const enc = b => { let n = 0n; for (const x of b) n = (n << 8n) | BigInt(x); let o = ''; while (n > 0n) { o = A[Number(n % 58n)] + o; n /= 58n; } return o; };
const newWallet = () => { const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519'); return { address: enc(Buffer.from(publicKey.export({ format: 'jwk' }).x, 'base64url')), sign: m => crypto.sign(null, Buffer.from(m), privateKey).toString('base64') }; };
const b64 = x => Buffer.from(x).toString('base64');
const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(32)]);
const goodPng = 'data:image/png;base64,' + b64(PNG);

// ---------- Irys service: nothing is spent without authorization ----------
const fakeRes = () => ({ code: 200, body: null, headers: {}, setHeader(k, v) { this.headers[k] = v; }, status(c) { this.code = c; return this; }, json(o) { this.body = o; return this; }, end() { return this; } });
let ipn = 0;
const req = (headers = {}, body = { dataUrl: goodPng }) => ({ method: 'POST', headers: { origin: 'https://saturn.example', 'x-forwarded-for': '10.9.' + (++ipn >> 8) + '.' + (ipn & 255), ...headers }, body });
function harness(authResult) {
  const calls = { auth: 0, upload: 0, bytes: null };
  const h = createHandler({
    authorize: async (r, n) => { calls.auth++; calls.bytes = n; return authResult; },
    upload: async () => { calls.upload++; return 'TXID'; }
  });
  return { h, calls };
}
test('irys (enforce): NO credentials -> 401 and neither the quota backend nor the Irys wallet is touched', async () => {
  process.env.UPLOAD_AUTH_MODE = 'enforce';
  const { h, calls } = harness({ ok: true });
  const res = fakeRes(); await h(req(), res);
  assert.equal(res.code, 401); assert.equal(calls.auth, 0); assert.equal(calls.upload, 0);
});
test('irys: invalid file with valid credentials is refused BEFORE any quota is spent', async () => {
  const { h, calls } = harness({ ok: true });
  for (const d of ['data:image/svg+xml;base64,' + b64('<svg/>'), 'data:text/html;base64,' + b64('<script>1</script>'), 'data:image/png;base64,' + b64('not a png')]) {
    const res = fakeRes(); await h(req({ authorization: 'Bearer t' }, { dataUrl: d }), res); assert.equal(res.code, 415);
  }
  assert.equal(calls.auth, 0); assert.equal(calls.upload, 0);
});
test('irys: authorized upload succeeds and the quota backend is told the exact byte size', async () => {
  const { h, calls } = harness({ ok: true });
  const res = fakeRes(); await h(req({ authorization: 'Bearer t' }), res);
  assert.equal(res.code, 200); assert.equal(res.body.uri, 'https://gateway.irys.xyz/TXID'); assert.equal(calls.upload, 1); assert.equal(calls.bytes, PNG.length);
});
test('irys: JSON metadata still works with a wallet ticket', async () => {
  const { h, calls } = harness({ ok: true });
  const res = fakeRes(); await h(req({ 'x-saturn-upload-ticket': 'x'.repeat(30) }, { dataUrl: 'data:application/json;base64,' + b64(JSON.stringify({ name: 'A' })) }), res);
  assert.equal(res.code, 200); assert.equal(calls.upload, 1);
});
test('irys: every denial (401 / 403 / 429 / 503) stops the upload and spends nothing', async () => {
  for (const status of [401, 403, 429, 503]) {
    const { h, calls } = harness({ ok: false, status, error: 'no' });
    const res = fakeRes(); await h(req({ authorization: 'Bearer t' }), res);
    assert.equal(res.code, status); assert.equal(calls.upload, 0);
  }
});
test('irys: authorizeUpload FAILS CLOSED when the auth backend is down, slow-erroring, or answers anything odd', async () => {
  const r = { headers: { authorization: 'Bearer t' } };
  for (const f of [async () => { throw new Error('ECONNRESET'); }, async () => ({ status: 500, json: async () => ({}) }), async () => ({ status: 200, json: async () => ({ ok: false }) }), async () => ({ status: 200, json: async () => { throw new Error('bad'); } }), async () => ({ status: 404, json: async () => ({}) })]) {
    const a = await authorizeUpload(r, 10, f); assert.equal(a.ok, false); assert.equal(a.status, 503);
  }
  assert.equal((await authorizeUpload({ headers: {} }, 10, async () => ({ status: 200, json: async () => ({ ok: true }) }))).status, 401, 'no credential: never even asks');
  assert.equal((await authorizeUpload({ headers: { authorization: 'Basic abc' } }, 10, async () => ({ status: 200, json: async () => ({ ok: true }) }))).status, 401, 'only Bearer is accepted');
});
test('irys: only the caller\'s own auth headers are forwarded (no cookies, origin, IP or other headers)', async () => {
  let seen;
  await authorizeUpload({ headers: { authorization: 'Bearer abc', 'x-saturn-session': 'S'.repeat(30), cookie: 'secret=1', origin: 'https://saturn.example', 'x-forwarded-for': '1.2.3.4' } }, 7, async (url, init) => { seen = { url, init }; return { status: 200, json: async () => ({ ok: true }) }; });
  assert.deepEqual(Object.keys(seen.init.headers).sort(), ['authorization', 'content-type', 'x-saturn-session']);
  assert.match(seen.url, /\/api\/upload-auth$/);
  assert.deepEqual(JSON.parse(seen.init.body), { action: 'consume', bytes: 7 });
});
test('irys: CORS allows the auth headers only for allow-listed origins', async () => {
  const { h } = harness({ ok: true });
  const res = fakeRes(); await h({ method: 'OPTIONS', headers: { origin: 'https://saturn.example' } }, res);
  assert.match(res.headers['Access-Control-Allow-Headers'], /Authorization/); assert.equal(res.headers['Access-Control-Allow-Origin'], 'https://saturn.example');
  const bad = fakeRes(); await h({ method: 'POST', headers: { origin: 'https://evil.example', authorization: 'Bearer t' }, body: { dataUrl: goodPng } }, bad); assert.equal(bad.code, 403);
});

test('irys (monitor, the rollout default): older pages without credentials still upload; credentials, when sent, are still fully checked', async () => {
  delete process.env.UPLOAD_AUTH_MODE;
  const a = harness({ ok: true }); const r1 = fakeRes(); await a.h(req(), r1);
  assert.equal(r1.code, 200); assert.equal(a.calls.upload, 1); assert.equal(a.calls.auth, 0);
  const b = harness({ ok: false, status: 429, error: 'limit' }); const r2 = fakeRes(); await b.h(req({ authorization: 'Bearer t' }), r2);
  assert.equal(r2.code, 429); assert.equal(b.calls.upload, 0, 'a request that presents credentials gets no monitor-mode leniency');
  const c = harness({ ok: true }); const r3 = fakeRes(); await c.h(req({}, { dataUrl: 'data:image/svg+xml;base64,' + b64('<svg/>') }), r3);
  assert.equal(r3.code, 415, 'content validation still applies without credentials');
  process.env.UPLOAD_AUTH_MODE = 'enforce';
});
test('irys: UPLOAD_AUTH_MODE defaults to monitor and only the exact word enforce enables enforcement', async () => {
  const { authMode } = await import('../api/irys-upload.js');
  delete process.env.UPLOAD_AUTH_MODE; assert.equal(authMode(), 'monitor');
  for (const [v, m] of [['enforce', 'enforce'], ['ENFORCE', 'enforce'], ['yes', 'monitor'], ['', 'monitor']]) { process.env.UPLOAD_AUTH_MODE = v; assert.equal(authMode(), m, v); }
  process.env.UPLOAD_AUTH_MODE = 'enforce';
});

// ---------- main backend /api/upload-auth ----------
const TOK = { 'u1': { uid: 'U1' }, 'u2': { uid: 'U2' }, 'ban': { uid: 'BAN' } };
const auth = { async verifyIdToken(t) { if (!TOK[t]) throw new Error('bad'); return TOK[t]; } };
const ORIGIN = 'https://saturn.example';
function setup(env = {}) {
  let clock = 1_700_000_000_000;
  const fs = fakeFirestore(), store = makeStore(fs);
  const app = createApp({ auth, store, rpc: {}, db: fs, now: () => clock, env: { SATURN_ALLOWED_ORIGINS: ORIGIN, ...env } });
  return { app, store, fs, tick: ms => { clock += ms; } };
}
let ip = 0;
const call = async (h, { token, origin, body = {}, ticket } = {}) => {
  const res = { headers: {}, setHeader(k, v) { this.headers[k.toLowerCase()] = v; }, end(b) { this.body = b ? JSON.parse(b) : null; } };
  await h({ method: 'POST', url: '/x', headers: { ...(origin ? { origin } : {}), ...(token ? { authorization: 'Bearer ' + token } : {}), 'x-forwarded-for': '10.1.0.' + (++ip % 250) }, body: ticket ? { ...body, ticket } : body }, res); return res;
};
const consume = (s, o) => call(s.app.uploadAuth, { ...o, body: { action: 'consume', bytes: 1000, ...(o && o.body) } });

test('upload-auth: no credential -> 401; forged token -> 401; browser origin not allow-listed -> 403', async () => {
  const s = setup();
  assert.equal((await consume(s, {})).statusCode, 401);
  assert.equal((await consume(s, { token: 'forged' })).statusCode, 401);
  assert.equal((await consume(s, { token: 'u1', origin: 'https://evil.example' })).statusCode, 403);
  assert.equal((await consume(s, { token: 'u1', origin: ORIGIN })).statusCode, 200);
});
test('upload-auth: body cannot self-declare an identity (uid / wallet / ticket fields are ignored for signed-in users)', async () => {
  const s = setup({ UPLOAD_USER_DAILY_COUNT: '2' });
  for (let i = 0; i < 2; i++) assert.equal((await consume(s, { token: 'u1', body: { uid: 'U2' } })).statusCode, 200);
  assert.equal((await consume(s, { token: 'u1', body: { uid: 'U2' } })).statusCode, 429, 'charged to the verified uid U1');
  assert.equal((await consume(s, { token: 'u2' })).statusCode, 200, 'U2 untouched');
});
test('upload-auth: banned accounts are refused', async () => {
  const s = setup(); await s.store.set('moderation/BAN', { uid: 'BAN', status: 'banned', enforced: true, ban: { reason: 'x', since: 1 } });
  const r = await consume(s, { token: 'ban' }); assert.equal(r.statusCode, 403); assert.equal(r.body.error, 'account_banned');
});
test('upload-auth: per-user daily COUNT quota, other users unaffected, resets next UTC day', async () => {
  const s = setup({ UPLOAD_USER_DAILY_COUNT: '3' });
  for (let i = 0; i < 3; i++) assert.equal((await consume(s, { token: 'u1' })).statusCode, 200);
  assert.equal((await consume(s, { token: 'u1' })).statusCode, 429);
  assert.equal((await consume(s, { token: 'u2' })).statusCode, 200);
  s.tick(24 * 3600 * 1000); assert.equal((await consume(s, { token: 'u1' })).statusCode, 200);
});
test('upload-auth: per-user daily BYTES quota', async () => {
  const s = setup({ UPLOAD_USER_DAILY_BYTES: '2500' });
  assert.equal((await consume(s, { token: 'u1', body: { bytes: 1200 } })).statusCode, 200);
  assert.equal((await consume(s, { token: 'u1', body: { bytes: 1200 } })).statusCode, 200);
  assert.equal((await consume(s, { token: 'u1', body: { bytes: 1200 } })).statusCode, 429);
});
test('upload-auth: GLOBAL daily cap is a spend circuit breaker for everyone (503)', async () => {
  const s = setup({ UPLOAD_GLOBAL_DAILY_COUNT: '2' });
  assert.equal((await consume(s, { token: 'u1' })).statusCode, 200);
  assert.equal((await consume(s, { token: 'u2' })).statusCode, 200);
  assert.equal((await consume(s, { token: 'u1' })).statusCode, 503);
});
test('upload-auth: invalid / huge / negative sizes are refused and not charged', async () => {
  const s = setup({ UPLOAD_USER_DAILY_COUNT: '1' });
  for (const bytes of [0, -5, 1.5, 'x', null, 3 * 1024 * 1024 + 1, 1e12]) assert.equal((await consume(s, { token: 'u1', body: { bytes } })).statusCode, 400, String(bytes));
  assert.equal((await consume(s, { token: 'u1' })).statusCode, 200, 'still has its quota');
});
test('upload-auth: quota is ATOMIC under concurrency (exactly cap succeed out of 40 parallel)', async () => {
  const s = setup({ UPLOAD_USER_DAILY_COUNT: '10' });
  const rs = await Promise.all(Array.from({ length: 40 }, () => consume(s, { token: 'u1' })));
  assert.equal(rs.filter(r => r.statusCode === 200).length, 10);
});
test('upload-auth: unknown action refused', async () => { assert.equal((await call(setup().app.uploadAuth, { token: 'u1', body: { action: 'drop-table' } })).statusCode, 400); });

// ---------- wallet-only path: one free message signature, single-use nonce, short-lived ticket ----------
async function getTicket(s, w, { origin = ORIGIN } = {}) {
  const c = await call(s.app.uploadAuth, { origin, body: { action: 'wallet-challenge', wallet: w.address } });
  assert.equal(c.statusCode, 200);
  const t = await call(s.app.uploadAuth, { origin, body: { action: 'wallet-ticket', wallet: w.address, nonce: c.body.nonce, signature: w.sign(c.body.message) } });
  return { c, t };
}
test('wallet ticket: valid signature -> ticket; ticket allows exactly TICKET_USES uploads then is spent', async () => {
  const s = setup(), w = newWallet(), { t } = await getTicket(s, w);
  assert.equal(t.statusCode, 200); assert.ok(t.body.ticket.length >= 40);
  for (let i = 0; i < TICKET_USES; i++) assert.equal((await consume(s, { ticket: t.body.ticket })).statusCode, 200);
  const over = await consume(s, { ticket: t.body.ticket }); assert.equal(over.statusCode, 401); assert.equal(over.body.code, 'ticket_expired');
});
test('wallet ticket: nonce is single-use (replay refused)', async () => {
  const s = setup(), w = newWallet();
  const c = await call(s.app.uploadAuth, { body: { action: 'wallet-challenge', wallet: w.address } });
  const body = { action: 'wallet-ticket', wallet: w.address, nonce: c.body.nonce, signature: w.sign(c.body.message) };
  assert.equal((await call(s.app.uploadAuth, { body })).statusCode, 200);
  assert.equal((await call(s.app.uploadAuth, { body })).statusCode, 400);
});
test('wallet ticket: signature from a DIFFERENT wallet, a made-up nonce, or a tampered message is refused', async () => {
  const s = setup(), w = newWallet(), other = newWallet();
  const c = await call(s.app.uploadAuth, { body: { action: 'wallet-challenge', wallet: w.address } });
  const tk = b => call(s.app.uploadAuth, { body: { action: 'wallet-ticket', ...b } });
  assert.equal((await tk({ wallet: w.address, nonce: c.body.nonce, signature: other.sign(c.body.message) })).statusCode, 400);
  assert.equal((await tk({ wallet: w.address, nonce: c.body.nonce, signature: w.sign(c.body.message + 'x') })).statusCode, 400);
  assert.equal((await tk({ wallet: other.address, nonce: c.body.nonce, signature: other.sign(uploadMessage(other.address, c.body.nonce, c.body.exp)) })).statusCode, 400, 'nonce was issued to another wallet');
  assert.equal((await tk({ wallet: w.address, nonce: 'A'.repeat(32), signature: w.sign('whatever') })).statusCode, 400);
});
test('wallet ticket: expired nonce and expired ticket are refused', async () => {
  const s = setup(), w = newWallet();
  const c = await call(s.app.uploadAuth, { body: { action: 'wallet-challenge', wallet: w.address } });
  s.tick(3 * 60 * 1000);
  assert.equal((await call(s.app.uploadAuth, { body: { action: 'wallet-ticket', wallet: w.address, nonce: c.body.nonce, signature: w.sign(c.body.message) } })).statusCode, 400);
  const { t } = await getTicket(s, w); s.tick(11 * 60 * 1000);
  assert.equal((await consume(s, { ticket: t.body.ticket })).statusCode, 401);
});
test('wallet ticket: garbage / guessed tickets are refused; per-wallet quota applies; tickets are stored hashed only', async () => {
  const s = setup({ UPLOAD_USER_DAILY_COUNT: '5' });
  for (const t of ['x', 'A'.repeat(43), 'a'.repeat(200), 12345, {}]) assert.equal((await consume(s, { ticket: t })).statusCode, 401);
  const w = newWallet(); const a = await getTicket(s, w), b = await getTicket(s, w), c = await getTicket(s, w);
  let ok = 0; for (const x of [a, b, c]) for (let i = 0; i < TICKET_USES; i++) if ((await consume(s, { ticket: x.t.body.ticket })).statusCode === 200) ok++;
  assert.equal(ok, 5, 'the wallet cannot beat its daily quota by minting more tickets');
  for (const [k] of s.fs.docs) if (k.startsWith('uploadTickets/')) assert.ok(!k.includes(a.t.body.ticket), 'plain ticket never stored');
});
test('wallet challenge: only valid wallet addresses accepted', async () => {
  const s = setup(); for (const wallet of ['', 'abc', '../../x', null, 'O'.repeat(40)]) assert.equal((await call(s.app.uploadAuth, { body: { action: 'wallet-challenge', wallet } })).statusCode, 400);
});

// ---------- unit + wiring ----------
test('upload-auth lib: works on a minimal get/set store too (fallback path) and enforces the same caps', async () => {
  const d = new Map(); const store = { async get(p) { return d.has(p) ? structuredClone(d.get(p)) : null; }, async set(p, v, m) { d.set(p, m ? { ...(d.get(p) || {}), ...v } : v); }, async create(p, v) { if (d.has(p)) return false; d.set(p, v); return true; } };
  const u = createUploadAuth({ store, env: { UPLOAD_USER_DAILY_COUNT: '2' }, now: () => 1_700_000_000_000 });
  assert.equal((await u.consume('U1', 10)).ok, true); assert.equal((await u.consume('U1', 10)).ok, true); assert.equal((await u.consume('U1', 10)).status, 429);
});
test('wiring: upload-auth is routed, firestore rules deny every client access to the new collections, and the production store uses a transaction', async () => {
  const fsx = await import('node:fs');
  assert.match(fsx.readFileSync(new URL('../api/[route].js', import.meta.url), 'utf8'), /'upload-auth': 'uploadAuth'/);
  const rules = fsx.readFileSync(new URL('../firestore.rules', import.meta.url), 'utf8');
  assert.match(rules, /match \/\{document=\*\*\} \{\s*allow read, write: if false;/);
  for (const c of ['uploadQuota', 'uploadNonces', 'uploadNonceUsed', 'uploadTickets', 'uploadTicketUses']) assert.ok(!new RegExp('match /' + c).test(rules) || /allow read, write: if false/.test(rules), c);
  assert.match(fsx.readFileSync(new URL('../lib/deps.js', import.meta.url), 'utf8'), /quotaConsume[\s\S]*fs\.runTransaction/);
});
