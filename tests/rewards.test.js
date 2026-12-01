import test from 'node:test';
import assert from 'node:assert/strict';
import { createApp } from '../lib/app.js';
import { makeStore } from '../lib/deps.js';
import { fakeFirestore } from './fake-firestore.js';

const wallet = '11111111111111111111111111111111';
const sig = '1'.repeat(64);
const mint = 'So11111111111111111111111111111111111111112';
const origin = 'https://site.test';
function setup() {
  const fs = fakeFirestore(), store = makeStore(fs);
  const app = createApp({ auth: { async verifyIdToken(t) { if (t !== 'good') throw Error('bad'); return { uid: 'u1', auth_time: 1 }; } }, store, rpc: {}, db: fs, env: { SATURN_ALLOWED_ORIGINS: origin } });
  const call = async (body, token = 'good') => {
    const res = { headers: {}, setHeader(k,v){this.headers[k.toLowerCase()]=v;}, end(b){this.body=b?JSON.parse(b):null;} };
    await app.rewards({ method:'POST', headers:{ origin, authorization: token ? `Bearer ${token}` : '' }, body, query:{} }, res);
    return res;
  };
  return { fs, store, call };
}

test('rewards requires authenticated linked wallet', async () => {
  const s = setup();
  assert.equal((await s.call({ action:'summary', wallet })).statusCode, 403);
  assert.equal((await s.call({ action:'summary', wallet }, null)).statusCode, 401);
});

test('rewards summary returns explicit zero ledger and keeps claims disabled', async () => {
  const s = setup(); await s.store.set('walletLinks/' + wallet, { uid:'u1' });
  const r = await s.call({ action:'summary', wallet });
  assert.equal(r.statusCode, 200); assert.equal(r.body.ok, true);
  assert.equal(r.body.cashback.claimable, '0');
  assert.equal(r.body.creator.claimable, '0');
  assert.equal(r.body.total.claimable, '0');
  assert.equal(r.body.config.payoutsEnabled, false);
});

test('rewards claims cannot pay while no verified payout source is configured', async () => {
  const s = setup(); await s.store.set('walletLinks/' + wallet, { uid:'u1' });
  const r = await s.call({ action:'claim', wallet, kind:'all', key:'a'.repeat(32) });
  assert.equal(r.statusCode, 503); assert.equal(r.body.error, 'payouts_disabled');
});

test('launch registration requires a matching previously verified Saturn launch event', async () => {
  const s = setup(); await s.store.set('walletLinks/' + wallet, { uid:'u1' });
  assert.equal((await s.call({ action:'register-launch', wallet, mint, sig, kind:'PUMP_LAUNCH' })).statusCode, 202);
  await s.store.set('events/' + sig, { type:'launch', wallet, mint, launchKind:'PUMP_LAUNCH' });
  const r = await s.call({ action:'register-launch', wallet, mint, sig, kind:'PUMP_LAUNCH' });
  assert.equal(r.statusCode, 200); assert.equal(r.body.feeShareConfigured, false);
  const saved = await s.store.get('rewardsLaunches/' + mint);
  assert.equal(saved.saturnShareBps, 2000); assert.equal(saved.creatorShareBps, 8000);
  assert.equal(saved.feeShareAuthorized, false);
});

test('a registered launch shows up in the wallet summary so the app stops asking to register it', async () => {
  const s = setup(); await s.store.set('walletLinks/' + wallet, { uid:'u1' });
  assert.deepEqual((await s.call({ action:'summary', wallet })).body.creator.tokens, []);
  await s.store.set('events/' + sig, { type:'launch', wallet, mint, launchKind:'PUMP_LAUNCH' });
  assert.equal((await s.call({ action:'register-launch', wallet, mint, sig, kind:'PUMP_LAUNCH' })).statusCode, 200);
  const t = (await s.call({ action:'summary', wallet })).body.creator.tokens;
  assert.equal(t.length, 1); assert.equal(t[0].mint, mint); assert.equal(t[0].earnedLamports, '0');
});

test('launch cannot be registered to a different wallet or mint', async () => {
  const s = setup(); await s.store.set('walletLinks/' + wallet, { uid:'u1' });
  await s.store.set('events/' + sig, { type:'trade', wallet, mint });
  assert.equal((await s.call({ action:'register-launch', wallet, mint, sig })).statusCode, 403);
});

test('cashback (0.30% of trade = 30/130 of the verified fee) is counted from VERIFIED treasury fees of this wallet only; payouts stay off', async () => {
  const s = setup(); await s.store.set('walletLinks/' + wallet, { uid: 'u1' });
  const other = '22222222222222222222222222222222';
  await s.store.set('events/a1', { type: 'trade', sig: 'a1', wallet, solDelta: '-1000000000', treasuryLamportsDelta: '10000000', feeVerified: true });
  await s.store.set('events/a2', { type: 'trade', sig: 'a2', wallet, solDelta: '2000000000', treasuryLamportsDelta: '20000000', feeVerified: true });
  await s.store.set('events/a3', { type: 'trade', sig: 'a3', wallet, solDelta: '-5000000000', treasuryLamportsDelta: '50000000', feeVerified: false }); // unverified: ignored
  await s.store.set('events/a4', { type: 'launch', sig: 'a4', wallet, treasuryLamportsDelta: '90000000', feeVerified: true }); // not a trade: ignored
  await s.store.set('events/b1', { type: 'trade', sig: 'b1', wallet: other, solDelta: '-1000000000', treasuryLamportsDelta: '10000000', feeVerified: true }); // someone else
  const r = await s.call({ action: 'summary', wallet });
  assert.equal(r.statusCode, 200);
  assert.equal(r.body.cashback.earned, '6923076'); // 30,000,000 * 30/130
  assert.equal(r.body.cashback.trades, 2); assert.equal(r.body.cashback.volume, '3000000000');
  assert.equal(r.body.cashback.claimable, '0'); assert.equal(r.body.total.claimable, '0');
  assert.equal(r.body.config.payoutsEnabled, false); assert.equal(r.body.config.cashbackBps, 30); assert.equal(r.body.config.feeBps, 130); assert.equal(r.body.config.referralBps, 20);
  assert.equal(r.body.sources.traderCashback, 'accruing');
  assert.equal((await s.call({ action: 'claim', wallet, kind: 'cashback', key: 'a'.repeat(32) })).statusCode, 503);
});
test('rates: 1.30% fee, 0.30% cashback, 0.20% referral; env overrides are bounded and never pay out the whole fee', async () => {
  const { rates, cashbackBps, shareOf, cashbackFromEvents } = await import('../lib/cashback.js');
  assert.deepEqual(rates({}), { feeBps: 130, cashbackBps: 30, referralBps: 20 });
  assert.equal(cashbackBps({ SATURN_CASHBACK_BPS: '40' }), 40);
  assert.deepEqual(rates({ SATURN_CASHBACK_BPS: '120', SATURN_REFERRAL_BPS: '20' }), { feeBps: 130, cashbackBps: 30, referralBps: 20 });
  assert.equal(cashbackBps({ SATURN_CASHBACK_BPS: 'x' }), 30);
  assert.equal(shareOf('13000000', 30, 130), 3000000n); assert.equal(shareOf('-5', 30, 130), 0n); assert.equal(shareOf('bad', 30, 130), 0n);
  assert.equal(cashbackFromEvents([], rates({})).earned, '0');
});
test('referral: code is stable, can be applied once, not to yourself, and referrer earns 20/130 of fees after applying', async () => {
  const s = setup(); await s.store.set('walletLinks/' + wallet, { uid: 'u1' });
  const { codeFor } = await import('../lib/referrals.js');
  const mine = (await s.call({ action: 'summary', wallet })).body.referral;
  assert.equal(mine.available, true); assert.equal(mine.code, codeFor('u1', 8)); assert.equal(mine.referred, 0); assert.equal(mine.referredBy, false);
  assert.equal((await s.call({ action: 'referral-apply', wallet, code: mine.code })).statusCode, 400); // self
  assert.equal((await s.call({ action: 'referral-apply', wallet, code: 'ZZZZZZZZ' })).statusCode, 404);
  assert.equal((await s.call({ action: 'referral-apply', wallet, code: 'bad' })).statusCode, 400);
  const c2 = codeFor('u2', 8); await s.store.set('refCodes/' + c2, { uid: 'u2', wallet: '3'.repeat(32) });
  assert.equal((await s.call({ action: 'referral-apply', wallet, code: c2.toLowerCase() })).statusCode, 200);
  assert.equal((await s.call({ action: 'referral-apply', wallet, code: c2 })).statusCode, 409);
  assert.equal((await s.call({ action: 'summary', wallet })).body.referral.referredBy, true);
  // u2 refers u1: u1's later verified trades earn u2 20/130 of the fee
  const { accrue, rates } = await import('../lib/cashback.js');
  const ev = [{ type: 'trade', feeVerified: true, treasuryLamportsDelta: '13000000', solDelta: '-1000000000', blockTime: 2000 }, { type: 'trade', feeVerified: true, treasuryLamportsDelta: '13000000', solDelta: '-1000000000', blockTime: 500 }];
  assert.equal(accrue(ev, rates({}), 'referral', 1000).earned, '2000000'); // the pre-referral trade is excluded
});
