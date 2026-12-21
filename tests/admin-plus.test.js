// r713 admin additions: feature switches, hidden tokens, activity reports, money, users, payouts, notifications, web push.
import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { createApp } from '../lib/app.js';
import { makeStore } from '../lib/deps.js';
import { fakeFirestore } from './fake-firestore.js';
import { encrypt, vapidKeys, vapidHeader, b64u, unb64u, validSubscription } from '../lib/webpush.js';

const NOW = 1_800_000_000_000, ORIGIN = 'https://saturn-admin.netlify.app', FRESH = NOW / 1000 - 60;
const W1 = '7'.repeat(44), MINT = 'So11111111111111111111111111111111111111112';
const TOK = { owner: { uid: 'OWNER1', email: 'o@x.test', auth_time: FRESH }, user: { uid: 'USER1', email: 'u@x.test', auth_time: FRESH }, mod: { uid: 'MOD1', auth_time: FRESH } };
// VAPID test keys
const ec = crypto.createECDH('prime256v1'); ec.generateKeys();
const VAPID = { VAPID_PUBLIC_KEY: b64u(ec.getPublicKey()), VAPID_PRIVATE_KEY: b64u(ec.getPrivateKey()), VAPID_SUBJECT: 'mailto:t@x.test' };

let ip = 0;
function setup(env = {}) {
  const fs = fakeFirestore(), store = makeStore(fs);
  const app = createApp({ auth: { async verifyIdToken(t) { if (!TOK[t]) throw new Error('bad'); return { ...TOK[t] }; } }, store, rpc: {}, db: fs, now: () => NOW,
    env: { SATURN_ALLOWED_ORIGINS: ORIGIN, OWNER_UIDS: 'OWNER1', ...env } });
  const call = async (h, token, body = {}, method = 'POST') => {
    const res = { headers: {}, setHeader(k, v) { this.headers[k.toLowerCase()] = v; }, end(b) { this.body = b ? JSON.parse(b) : null; } };
    await h({ method, url: '/x', headers: { origin: ORIGIN, 'x-forwarded-for': '9.9.' + (++ip >> 8) + '.' + (ip & 255), ...(token ? { authorization: 'Bearer ' + token } : {}) }, body, query: {} }, res); return res;
  };
  const adm = (token, body) => call(app.admin, token, body);
  fs.docs.set('adminRoles/MOD1', { role: 'moderator' });
  fs.docs.set('users/USER1', { uid: 'USER1', email: 'u@x.test', wallets: [W1], lastSeen: NOW - 1000, createdAt: NOW - 5 * 864e5 });
  fs.docs.set('users/USER2', { uid: 'USER2', email: 'v@x.test', wallets: [], lastSeen: NOW - 40 * 864e5, createdAt: NOW - 60 * 864e5 });
  fs.docs.set('walletLinks/' + W1, { uid: 'USER1' });
  fs.docs.set('events/t1', { type: 'trade', sig: 't1', wallet: W1, mint: MINT, side: 'buy', solDelta: '-1300000000', treasuryLamportsDelta: '13000000', feeVerified: true, uid: 'USER1', recordedAt: NOW - 4000 });
  fs.docs.set('events/l1', { type: 'launch', sig: 'l1', wallet: W1, mint: MINT, uid: 'USER1', recordedAt: NOW - 9000 });
  return { app, fs, call, adm };
}
const withFetch = async (impl, fn) => { const old = globalThis.fetch; globalThis.fetch = impl; try { return await fn(); } finally { globalThis.fetch = old; } };

test('r713 feature switches: owner turns a part off, the app sees it, the server refuses its routes, claims pause', async () => {
  const s = setup();
  assert.equal((await s.adm('mod', { action: 'feature-set', key: 'perps', on: false })).statusCode, 403, 'moderators cannot switch features');
  let r = await s.adm('owner', { action: 'feature-set', key: 'nope', on: false }); assert.equal(r.statusCode, 400);
  for (const k of ['evmSwaps', 'perps', 'cashbackClaims', 'chat']) { r = await s.adm('owner', { action: 'feature-set', key: k, on: false }); assert.equal(r.statusCode, 200); }
  assert.equal(r.body.features.perps, false); assert.equal(r.body.features.launches, true);
  const cfg = await s.call(s.app.appConfigRoute, null, {}, 'GET');
  assert.equal(cfg.statusCode, 200); assert.equal(cfg.body.features.perps, false); assert.equal(cfg.body.features.solanaSwaps, true);
  const q = await s.call(s.app.evmQuote, 'user', {}, 'GET'); assert.equal(q.statusCode, 503); assert.equal(q.body.error, 'feature_off');
  const c = await s.call(s.app.rewards, 'user', { action: 'claim', wallet: W1, key: 'k'.repeat(20) }); assert.equal(c.body.error, 'claims_paused');
  const acc = await s.call(s.app.account, 'user', {}); assert.equal(acc.body.features.chat, false);
  assert.ok([...s.fs.docs.keys()].some(k => k.startsWith('adminAudit/')), 'every switch is in the activity log');
});

test('r713 hidden tokens: moderator hides / unhides any Solana or EVM address; the app gets the list', async () => {
  const s = setup();
  assert.equal((await s.adm('mod', { action: 'token-hide', addr: 'not-an-address' })).statusCode, 400);
  assert.equal((await s.adm('mod', { action: 'token-hide', addr: MINT, reason: 'rug' })).statusCode, 200);
  assert.equal((await s.adm('mod', { action: 'token-hide', addr: '0x' + 'ab'.repeat(20) })).body.hidden.length, 2);
  let cfg = await s.call(s.app.appConfigRoute, null, {}, 'GET'); assert.deepEqual(cfg.body.hiddenTokens.sort(), ['0x' + 'ab'.repeat(20), MINT].sort());
  await withFetch(async () => ({ ok: true, json: async () => [] }), async () => {
    const t = await s.adm('owner', { action: 'tokens-list' }); assert.equal(t.body.tokens.find(x => x.mint === MINT).hidden, true);
  });
  assert.equal((await s.adm('mod', { action: 'token-unhide', addr: MINT })).statusCode, 200);
  assert.equal((await s.adm('mod', { action: 'token-unhide', addr: MINT })).statusCode, 404);
});

test('r713 activity reports: validated, de-duplicated, shown in money and activity pages; user totals', async () => {
  const s = setup();
  const rep = b => s.call(s.app.activity, 'user', b);
  assert.equal((await rep({ kind: 'perp', market: 'HYPE', usd: 50, ref: 'oid123', wallet: '0x' + '11'.repeat(20) })).statusCode, 200);
  assert.equal((await rep({ kind: 'perp', market: 'HYPE', usd: 50, ref: 'oid123', wallet: '0x' + '11'.repeat(20) })).body.duplicate, true);
  assert.equal((await rep({ kind: 'prediction', market: 'Will X win', side: 'yes', usd: 20, ref: 'pm-ord-1', wallet: '0x' + '11'.repeat(20) })).statusCode, 200);
  assert.equal((await rep({ kind: 'evm_swap', market: 'ETH>USDC', usd: 1e9, ref: 'tx1234', wallet: '0x' + '11'.repeat(20) })).statusCode, 400, 'absurd amounts refused');
  assert.equal((await rep({ kind: 'hack', market: 'x', usd: 1, ref: 'abcd', wallet: W1 })).statusCode, 400);
  assert.equal((await s.call(s.app.activity, null, { kind: 'perp', market: 'HYPE', usd: 5, ref: 'zzzz', wallet: W1 })).statusCode, 401);
  await withFetch(async () => { throw new Error('offline'); }, async () => {
    const m = await s.adm('owner', { action: 'money-summary', days: 7 });
    assert.equal(m.statusCode, 200); assert.equal(m.body.products.perp.orders, 1); assert.equal(m.body.products.perp.usd, 50); assert.equal(m.body.products.prediction.usd, 20);
    assert.equal(m.body.solana.feeLamports, '13000000'); assert.equal(m.body.perpsFees.collecting, null);
    const a = await s.adm('owner', { action: 'activity-list', kind: 'prediction' }); assert.equal(a.body.items.length, 1);
    const u = await s.adm('owner', { action: 'user-get', uid: 'USER1' });
    assert.equal(u.body.money.other.perp.usd, 50); assert.equal(u.body.money.solana.trades, 1); assert.equal(u.body.money.solana.netLamports, '-1300000000');
    const top = await s.adm('owner', { action: 'users-top', sort: 'volume' }); assert.equal(top.body.users[0].uid, 'USER1');
    assert.equal((await s.adm('owner', { action: 'users-top', sort: 'newest' })).body.users[0].uid, 'USER1');
  });
});

test('r713 payouts ledger: owed = cashback earned minus paid; status explains why claims are off', async () => {
  const s = setup();
  s.fs.docs.set('cashbackLedger/' + W1, { paid: '1000000' });
  s.fs.docs.set('cashbackClaims/' + W1 + '_k1', { status: 'paid', wallet: W1, lamports: '1000000', sig: 'sig1', at: NOW - 100 });
  await withFetch(async () => { throw new Error('offline'); }, async () => {
    const p = await s.adm('owner', { action: 'payouts-summary' });
    assert.equal(p.statusCode, 200); assert.equal(p.body.status, 'not_configured');
    assert.equal(p.body.owed[0].wallet, W1); assert.equal(p.body.owed[0].owedLamports, String(3000000n - 1000000n), '30/130 of a 0.013 SOL fee = 0.003 SOL earned, 0.001 paid');
    assert.equal(p.body.claims.length, 1);
  });
});

test('r713 notifications: in-app to everyone or a group, web push to subscribed devices, expired devices removed', async () => {
  const s = setup(VAPID);
  // a device subscribes (endpoint must be a known push service)
  const ua = crypto.createECDH('prime256v1'); ua.generateKeys(); const auth = crypto.randomBytes(16);
  const sub = { endpoint: 'https://fcm.googleapis.com/fcm/send/abc', keys: { p256dh: b64u(ua.getPublicKey()), auth: b64u(auth) } };
  assert.equal((await s.call(s.app.pushSubscribe, 'user', { subscription: { ...sub, endpoint: 'https://evil.test/x' } })).statusCode, 400);
  assert.equal((await s.call(s.app.pushSubscribe, 'user', { subscription: sub })).statusCode, 200);
  s.fs.docs.set('pushSubs/dead', { uid: 'USER2', sub: { ...sub, endpoint: 'https://fcm.googleapis.com/fcm/send/dead' } });
  const sent = [];
  await withFetch(async (url, o) => { sent.push({ url, o }); return { status: url.endsWith('/dead') ? 410 : 201, ok: true }; }, async () => {
    assert.equal((await s.adm('mod', { action: 'push-send', text: 'hi' })).statusCode, 403, 'only the owner broadcasts');
    const r = await s.adm('owner', { action: 'push-send', title: 'Hello', text: 'New feature live', audience: 'all' });
    assert.equal(r.statusCode, 200); assert.equal(r.body.people, 2); assert.equal(r.body.inApp, 2); assert.equal(r.body.push.sent, 1); assert.equal(r.body.push.gone, 1);
  });
  assert.ok(!s.fs.docs.has('pushSubs/dead'), 'expired subscription deleted');
  // the push really decrypts on the device side
  const p = sent.find(x => x.url.endsWith('/abc'));
  assert.match(p.o.headers.authorization, /^vapid t=[\w-]+\.[\w-]+\.[\w-]+, k=/);
  const body = p.o.body, salt = body.subarray(0, 16), idlen = body[20], asPub = body.subarray(21, 21 + idlen), ct = body.subarray(21 + idlen);
  const shared = ua.computeSecret(asPub);
  const ikm = Buffer.from(crypto.hkdfSync('sha256', shared, auth, Buffer.concat([Buffer.from('WebPush: info\0'), ua.getPublicKey(), asPub]), 32));
  const cek = Buffer.from(crypto.hkdfSync('sha256', ikm, salt, Buffer.from('Content-Encoding: aes128gcm\0'), 16)), nonce = Buffer.from(crypto.hkdfSync('sha256', ikm, salt, Buffer.from('Content-Encoding: nonce\0'), 12));
  const d = crypto.createDecipheriv('aes-128-gcm', cek, nonce); d.setAuthTag(ct.subarray(ct.length - 16));
  const plain = Buffer.concat([d.update(ct.subarray(0, ct.length - 16)), d.final()]);
  assert.equal(plain[plain.length - 1], 2); assert.deepEqual(JSON.parse(plain.subarray(0, -1)), { title: 'Hello', body: 'New feature live', url: null, tag: JSON.parse(plain.subarray(0, -1)).tag });
  // VAPID signature verifies with the public key
  const jwt = /t=([^,]+)/.exec(p.o.headers.authorization)[1].split('.');
  const pubKey = crypto.createPublicKey({ key: { kty: 'EC', crv: 'P-256', x: b64u(ec.getPublicKey().subarray(1, 33)), y: b64u(ec.getPublicKey().subarray(33)) }, format: 'jwk' });
  assert.ok(crypto.verify('sha256', Buffer.from(jwt[0] + '.' + jwt[1]), { key: pubKey, dsaEncoding: 'ieee-p1363' }, unb64u(jwt[2])));
  assert.equal(JSON.parse(unb64u(jwt[1])).aud, 'https://fcm.googleapis.com');
  // groups: inactive 30 days = USER2 only; holders of a coin = USER1
  await withFetch(async () => ({ status: 201 }), async () => {
    assert.equal((await s.adm('owner', { action: 'push-send', text: 'come back', audience: 'inactive30d' })).body.people, 1);
    assert.equal((await s.adm('owner', { action: 'push-send', text: 'holders', audience: 'holders', mint: MINT })).body.people, 1);
  });
  const st = await s.adm('owner', { action: 'push-stats' }); assert.equal(st.body.configured, true); assert.equal(st.body.devices, 1); assert.equal(st.body.history.length, 3);
  const cfg = await s.call(s.app.appConfigRoute, null, {}, 'GET'); assert.equal(cfg.body.pushKey, VAPID.VAPID_PUBLIC_KEY);
});

test('r713 web push helpers: subscription validation and key loading', () => {
  assert.equal(validSubscription({ endpoint: 'https://web.push.apple.com/abc', keys: { p256dh: b64u(Buffer.concat([Buffer.from([4]), crypto.randomBytes(64)])), auth: b64u(crypto.randomBytes(16)) } }), true);
  assert.equal(validSubscription({ endpoint: 'http://fcm.googleapis.com/x', keys: {} }), false);
  assert.equal(vapidKeys({}), null); assert.ok(vapidKeys(VAPID));
  assert.ok(vapidHeader('https://fcm.googleapis.com/x', vapidKeys(VAPID), 1).startsWith('vapid t='));
  assert.ok(encrypt('x', { keys: { p256dh: VAPID.VAPID_PUBLIC_KEY, auth: b64u(crypto.randomBytes(16)) } }).length > 86);
});
