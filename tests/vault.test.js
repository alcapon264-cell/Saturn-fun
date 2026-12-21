import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { vaultShares, createVault, VAULT_MIN_MOVE } from '../lib/vault.js';
import { _tx } from '../lib/treasury.js';
import { rates } from '../lib/cashback.js';

const WSOL = 'So11111111111111111111111111111111111111112';
const R = rates({});
// a fee of 1.3% on a 1 SOL trade = 13_000_000 lamports
const ev = (o) => ({ type: 'trade', feeVerified: true, treasuryLamportsDelta: '0', treasuryTokenDeltas: { [WSOL]: '13000000' }, solDelta: '-1000000000', ...o });

test('shares: 0.3% always, 0.2% only for referred traders after the referral', () => {
  const evs = [ev({ uid: 'a', recordedAt: 100 }), ev({ uid: 'b', recordedAt: 200 }), ev({ uid: 'b', recordedAt: 50 }), { type: 'trade', feeVerified: false, recordedAt: 300 }];
  const s = vaultShares(evs, e => (e.uid === 'b' ? 100 : 0), R);
  assert.equal(s.trades, 3);
  assert.equal(s.cashback, 9_000_000n);        // 3 x 0.3% of 1 SOL
  assert.equal(s.referral, 2_000_000n);        // only b's trade at 200 (after referral at 100)
  assert.equal(s.referred, 1);
  assert.equal(s.last, 300);
  // Saturn keeps 1.0% on the unreferred trades and 0.8% on the referred one
  assert.equal(13_000_000n - 3_000_000n, 10_000_000n);
});

// ---- fake Firestore + store
function fakeDb(events, docs = {}) {
  const D = new Map(Object.entries(docs));
  const db = {
    collection(name) {
      const q = { w: null, lim: 1e9 };
      const api = {
        where(f, op, v) { q.w = [f, op, v]; return api; }, orderBy() { return api; }, limit(n) { q.lim = n; return api; },
        async get() {
          let list = name === 'events' ? events.slice() : [...D.entries()].filter(([k]) => k.startsWith(name + '/')).map(([, v]) => v);
          if (q.w) list = list.filter(x => q.w[1] === '>=' ? x[q.w[0]] >= q.w[2] : x[q.w[0]] > q.w[2]);
          list.sort((a, b) => (a.recordedAt || 0) - (b.recordedAt || 0));
          const docsOut = list.slice(0, q.lim).map(d => ({ data: () => d }));
          return { docs: docsOut, forEach: f => docsOut.forEach(f) };
        }
      };
      return api;
    },
    doc(p) { return { get: async () => ({ exists: D.has(p), data: () => D.get(p) }), set: async (v, o) => D.set(p, o && o.merge ? { ...(D.get(p) || {}), ...v } : v) }; }
  };
  const store = { get: async p => D.get(p) || null, set: async (p, v, m) => D.set(p, m ? { ...(D.get(p) || {}), ...v } : v) };
  return { db, store, D };
}
function keypair() {
  const { privateKey, publicKey } = crypto.generateKeyPairSync('ed25519');
  const pub = publicKey.export({ format: 'der', type: 'spki' }).slice(-32), seed = privateKey.export({ format: 'der', type: 'pkcs8' }).slice(-32);
  return { addr: _tx.b58encode(pub), secret: _tx.b58encode(Buffer.concat([seed, pub])), publicKey };
}
// decode a legacy single-signer message and check the signature
function decode(wireB64, signerKey) {
  const w = Buffer.from(wireB64, 'base64'); assert.equal(w[0], 1);
  const sig = w.subarray(1, 65), msg = w.subarray(65);
  assert.ok(crypto.verify(null, msg, signerKey, sig), 'signature valid');
  const nKeys = msg[3], keys = []; for (let i = 0; i < nKeys; i++) keys.push(_tx.b58encode(msg.subarray(4 + i * 32, 36 + i * 32)));
  let o = 4 + nKeys * 32 + 32; const nIx = msg[o++], ix = [];
  for (let i = 0; i < nIx; i++) { const prog = msg[o++], na = msg[o++], accts = [...msg.subarray(o, o + na)]; o += na; const dl = msg[o++], data = msg.subarray(o, o + dl); o += dl; ix.push({ prog: keys[prog], accts: accts.map(a => keys[a]), data }); }
  return { keys, ix, sig: _tx.b58encode(sig) };
}

test('tick: moves only the reserved share to the vault, remembers the step, confirms next tick', async () => {
  const T = keypair(), V = keypair();
  process.env.PLATFORM_TREASURY_WALLET = T.addr;
  const events = [ev({ uid: 'a', recordedAt: 10, sig: 's1' }), ev({ uid: 'b', recordedAt: 20, sig: 's2' })];
  const { db, store, D } = fakeDb(events, { 'referrals/b': { at: 15 } });
  const sent = []; let treasuryBal = 50_000_000n, statusOf = {};
  const rpcCall = async (m, p) => {
    if (m === 'getBalance') return { value: Number(p[0] === T.addr ? treasuryBal : 0n) };
    if (m === 'getLatestBlockhash') return { value: { blockhash: _tx.b58encode(crypto.randomBytes(32)) } };
    if (m === 'sendTransaction') { const d = decode(p[0], T.publicKey); sent.push(d); return d.sig; }
    if (m === 'getSignatureStatuses') return { value: [statusOf[p[0][0]] || null] };
    if (m === 'getAccountInfo') return { value: null };
    throw new Error('unexpected ' + m);
  };
  const env = { SATURN_REWARDS_VAULT: V.addr, SATURN_REWARDS_VAULT_KEY: V.secret, SATURN_TREASURY_PRIVATE_KEY: T.secret, SATURN_VAULT_MOVES: 'on' };
  let t = 1000; const vault = createVault({ db, store, env, now: () => t, rpcCall });

  const r1 = await vault.tick();
  assert.equal(r1.step, 'move_sent');
  // 2 trades x 0.3% (3_900_000... = 3_000_000 each) + b's referral 0.2% (2_000_000) = 8_000_000
  assert.equal(r1.lamports, '8000000');
  assert.equal(sent.length, 1);
  const tx = sent[0];
  assert.equal(tx.keys[0], T.addr); assert.equal(tx.keys[1], V.addr);
  assert.equal(tx.ix.length, 1); assert.equal(tx.ix[0].prog, '11111111111111111111111111111111');
  assert.equal(tx.ix[0].data.readUInt32LE(0), 2); assert.equal(tx.ix[0].data.readBigUInt64LE(4), 8_000_000n);
  assert.equal(D.get('vaultState/main').pending.sig, tx.sig, 'step remembered before sending');

  // next tick while still unconfirmed: waits, sends nothing
  const r2 = await vault.tick(); assert.equal(r2.step, 'waiting'); assert.equal(sent.length, 1);
  // confirmed: counted as moved, nothing more due
  statusOf[tx.sig] = { confirmationStatus: 'confirmed', err: null };
  const r3 = await vault.tick(); assert.equal(r3.step, 'confirmed'); assert.equal(r3.moved, '8000000'); assert.equal(r3.due, '0');
  const r4 = await vault.tick(); assert.equal(r4.step, 'nothing_due'); assert.equal(sent.length, 1);

  // a new referred trade later: only its share is due
  events.push(ev({ uid: 'b', recordedAt: 30, sig: 's3' }));
  const r5 = await vault.tick(); assert.equal(r5.step, 'move_sent'); assert.equal(r5.lamports, '5000000');
});

test('tick: nothing moves while switched off or without the vault key; treasury keeps 0.001 SOL; unwraps fee account when short', async () => {
  const T = keypair(), V = keypair();
  process.env.PLATFORM_TREASURY_WALLET = T.addr;
  const events = [ev({ uid: 'a', recordedAt: 10 })];
  const mk = (env, rpcCall) => { const f = fakeDb(events); return { f, v: createVault({ ...f, env, now: () => 1, rpcCall }) }; };
  const base = { SATURN_REWARDS_VAULT: V.addr, SATURN_TREASURY_PRIVATE_KEY: T.secret };
  const noRpc = async () => { throw new Error('should not call the network'); };
  assert.equal((await mk({ ...base, SATURN_REWARDS_VAULT_KEY: V.secret }, noRpc).v.tick()).step, 'moves_off');
  assert.equal((await mk({ ...base, SATURN_VAULT_MOVES: 'on' }, noRpc).v.tick()).step, 'vault_key_missing');
  assert.equal((await mk({ ...base, SATURN_VAULT_MOVES: 'on', SATURN_REWARDS_VAULT_KEY: 'wrong' }, noRpc).v.tick()).step, 'vault_key_missing');

  // treasury has only 0.0015 SOL plain and the fee account holds 0.013 SOL -> unwrap first
  const sent = [];
  const ata = _tx.deriveAta(T.addr);
  const rpc = async (m, p) => {
    if (m === 'getBalance') return { value: 1_500_000 };
    if (m === 'getLatestBlockhash') return { value: { blockhash: _tx.b58encode(crypto.randomBytes(32)) } };
    if (m === 'getAccountInfo') return { value: { owner: 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA', lamports: 15_039_280, data: { parsed: { info: { mint: WSOL, owner: T.addr, isNative: true, tokenAmount: { amount: '13000000' } } } } } };
    if (m === 'sendTransaction') { const d = decode(p[0], T.publicKey); sent.push(d); return d.sig; }
    throw new Error('unexpected ' + m);
  };
  const { v } = mk({ ...base, SATURN_VAULT_MOVES: 'on', SATURN_REWARDS_VAULT_KEY: V.secret }, rpc);
  const r = await v.tick();
  assert.equal(r.step, 'unwrap_sent');
  assert.equal(sent[0].keys[1], ata);
  assert.equal(sent[0].ix.length, 2, 'close + reopen in one transaction');
  assert.equal(sent[0].ix[0].data[0], 9);   // CloseAccount
  assert.equal(sent[0].ix[1].data[0], 1);   // CreateIdempotent

  // treasury short and nothing to unwrap: never drains below 0.001 SOL
  const rpc2 = async (m) => { if (m === 'getBalance') return { value: 1_500_000 }; if (m === 'getAccountInfo') return { value: null }; throw new Error('no send expected: ' + m); };
  const r2 = await mk({ ...base, SATURN_VAULT_MOVES: 'on', SATURN_REWARDS_VAULT_KEY: V.secret }, rpc2).v.tick();
  assert.equal(r2.step, 'treasury_short');
  assert.ok(VAULT_MIN_MOVE === 1_000_000n);
});

test('claims are paid from the vault once its key is set, otherwise from the treasury', async () => {
  const { makePayer } = await import('../lib/treasury.js');
  const T = keypair(), V = keypair();
  process.env.PLATFORM_TREASURY_WALLET = T.addr;
  const base = { SATURN_TREASURY_PRIVATE_KEY: T.secret, SOLANA_RPC_URL: 'https://rpc.invalid' };
  assert.equal(makePayer(base).address, T.addr);
  assert.equal(makePayer({ ...base, SATURN_REWARDS_VAULT: V.addr }).address, T.addr, 'address alone does not switch');
  assert.equal(makePayer({ ...base, SATURN_REWARDS_VAULT: V.addr, SATURN_REWARDS_VAULT_KEY: V.secret }).address, V.addr);
  assert.equal(makePayer({ ...base, SATURN_REWARDS_VAULT: V.addr, SATURN_REWARDS_VAULT_KEY: T.secret }), null, 'a key that does not match the vault is refused');
});

test('only one tick runs at a time (lease)', async () => {
  const docs = new Map(); let t = 1000;
  const db = { doc: p => ({ path: p }), collection: () => ({ where() { return this; }, orderBy() { return this; }, limit() { return this; }, async get() { return { docs: [], forEach() {} }; } }),
    runTransaction: async fn => fn({ get: async r => ({ exists: docs.has(r.path), data: () => docs.get(r.path) }), set: (r, v) => docs.set(r.path, v) }) };
  const store = { get: async p => docs.get(p) || null, set: async (p, v) => docs.set(p, v) };
  docs.set('vaultState/lock', { until: t + 5000 });                       // another instance holds it
  const v = createVault({ db, store, env: {}, now: () => t });
  assert.equal((await v.tick()).step, 'busy');
  t += 6000;                                                               // lease expired
  assert.equal((await v.tick()).step, 'no_vault');
  assert.equal(docs.get('vaultState/lock').until, 0, 'released after the tick');
});
