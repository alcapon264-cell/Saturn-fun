// r718 REWARDS VAULT
// Saturn charges 1.3% on Solana trades; the fee lands in the treasury's wrapped-SOL fee account.
// Out of every verified fee:
//   0.3% of the trade (cashback)  -> always reserved for the trader
//   0.2% of the trade (referral)  -> reserved ONLY when the trader was referred before that trade
// The reserved part is moved from the treasury into ONE separate wallet, the Rewards vault (SATURN_REWARDS_VAULT),
// and cashback claims are paid from the vault (lib/treasury.js makePayer). Everything else stays in the treasury:
// 1.0% when the trader was not referred, 0.8% when they were.
//
// Accounting runs every tick (it only reads). Money moves ONLY when SATURN_VAULT_MOVES=on AND the vault key is set
// (so the vault can pay claims). Each tick does at most ONE on-chain step and remembers it, so a slow network never
// double-sends: (1) finish/verify the step in flight, else (2) unwrap the fee account if the treasury's plain SOL is
// short, else (3) send what is due to the vault.
import { feeOf, shareOf, rates } from './cashback.js';
import { _tx } from './treasury.js';

const big = x => { try { return BigInt(x ?? 0); } catch { return 0n; } };
export const VAULT_MIN_MOVE = 1_000_000n;      // 0.001 SOL: smaller amounts wait for the next tick
export const TREASURY_KEEP = 1_000_000n;       // the treasury always keeps 0.001 SOL for network fees / rent
const STATE = 'vaultState/main';

// Pure: the vault's share of a list of trade events. refAt(uid) -> ms the user applied a referral code, or 0/null.
export function vaultShares(events, refAtOf, R) {
  let cashback = 0n, referral = 0n, trades = 0, referred = 0, fees = 0n, last = 0;
  for (const e of events || []) {
    const t = Number(e && e.recordedAt) || 0; if (t > last) last = t;
    const f = feeOf(e); if (f <= 0n) continue;
    trades++; fees += f;
    cashback += shareOf(f, R.cashbackBps, R.feeBps);
    const at = Number(refAtOf(e)) || 0, when = Number(e.recordedAt) || Number(e.blockTime) || 0;
    if (at > 0 && when >= at) { referral += shareOf(f, R.referralBps, R.feeBps); referred++; }
  }
  return { cashback, referral, trades, referred, fees, last };
}

export function createVault({ db, store, env = process.env, now = Date.now, rpcCall = null, log = () => {} }) {
  const R = rates(env);
  const vault = String(env.SATURN_REWARDS_VAULT || '').trim();
  const movesOn = String(env.SATURN_VAULT_MOVES || '').toLowerCase() === 'on';
  const call = rpcCall || (env.SOLANA_RPC_URL ? (m, p) => _tx.rpc(env.SOLANA_RPC_URL, m, p) : null);
  const validAddr = a => { try { return _tx.b58decode(a).length === 32; } catch { return false; } };
  const vaultKeyOk = () => { try { _tx.loadTreasuryKey(env.SATURN_REWARDS_VAULT_KEY, vault); return true; } catch { return false; } };

  async function loadState() { return (await store.get(STATE)) || {}; }
  async function saveState(s) { await store.set(STATE, { ...s, updatedAt: now() }, true); }

  // referral start time per uid (cached for one tick)
  function refLookup() {
    const cache = new Map();
    return async e => {
      let uid = e.uid || null;
      if (!uid && e.wallet) { const l = await store.get('walletLinks/' + e.wallet).catch(() => null); uid = l && l.uid; }
      if (!uid) return 0;
      if (!cache.has(uid)) { const r = await store.get('referrals/' + uid).catch(() => null); cache.set(uid, r ? Number(r.at) || 0 : 0); }
      return cache.get(uid);
    };
  }

  // Count new verified fees since the cursor (paged, at most `pages` x 500 events per tick).
  async function account(s, pages = 6) {
    let cursor = Number(s.cursor) || 0, cb = big(s.cashback), rf = big(s.referral), n = 0;
    const vaultPays = !!(vault && env.SATURN_REWARDS_VAULT_KEY);
    if (s.paidBefore === undefined || !vaultPays) { // cashback paid out of the TREASURY (before the vault pays claims) is not owed by the vault; frozen once the vault pays
      let paid = 0n; try { const q = await db.collection('cashbackLedger').limit(5000).get(); (q.docs || []).forEach(d => { paid += big(d.data() && d.data().paid); }); } catch { /* none */ }
      s.paidBefore = paid.toString();
    }
    const look = refLookup();
    for (let p = 0; p < pages; p++) {
      const q = await db.collection('events').where('recordedAt', '>=', cursor + 1).orderBy('recordedAt').limit(500).get();
      const evs = q.docs.map(d => d.data()); if (!evs.length) break;
      const at = new Map(); for (const e of evs) at.set(e, await look(e));
      const sh = vaultShares(evs, e => at.get(e), R);
      cb += sh.cashback; rf += sh.referral; n += evs.length; cursor = Math.max(cursor, sh.last);
      if (evs.length < 500) break;
    }
    Object.assign(s, { cursor, cashback: cb.toString(), referral: rf.toString() });
    return n;
  }

  const due = s => { const d = big(s.cashback) + big(s.referral) - big(s.paidBefore) - big(s.moved); return d > 0n ? d : 0n; };

  async function sigStatus(sig) {
    const st = await call('getSignatureStatuses', [[sig], { searchTransactionHistory: true }]);
    const v = st && st.value && st.value[0];
    if (!v) return 'unknown'; if (v.err) return 'failed';
    return v.confirmationStatus === 'confirmed' || v.confirmationStatus === 'finalized' ? 'confirmed' : 'unknown';
  }
  async function send(tx) {
    const sent = await call('sendTransaction', [Buffer.from(tx.wire).toString('base64'), { encoding: 'base64', preflightCommitment: 'confirmed' }]);
    if (sent !== tx.signature) throw new Error('signature_mismatch');
  }

  // Only one tick at a time across all server instances (Firestore lease, 90 s). Without a transaction-capable db (tests) no lock.
  async function lease(take) {
    if (typeof db.runTransaction !== 'function') return true;
    const ref = db.doc('vaultState/lock');
    return db.runTransaction(async t => {
      const cur = await t.get(ref), until = cur.exists ? Number(cur.data().until) || 0 : 0;
      if (take) { if (until > now()) return false; t.set(ref, { until: now() + 90000 }); return true; }
      t.set(ref, { until: 0 }); return true;
    });
  }
  async function tick(opts = {}) {
    let got = false;
    try { got = await lease(true); } catch { return { ok: false, error: 'lock_unavailable' }; }
    if (!got) return { ok: true, step: 'busy' };
    try { return await tickInner(opts); } finally { try { await lease(false); } catch { /* lease expires by itself */ } }
  }
  // One tick. Safe to call often; never throws.
  async function tickInner(opts = {}) {
    let s;
    try { s = await loadState(); } catch (e) { return { ok: false, error: 'state_unavailable' }; }
    if (opts.minGapMs && s.lastRun && now() - Number(s.lastRun) < opts.minGapMs && !(s.pending && s.pending.sig)) return { ok: true, step: 'recent' };
    const out = { ok: true, step: 'none' };
    try {
      out.counted = await account(s);
      s.lastRun = now(); s.lastError = null;
      if (!vault || !validAddr(vault)) { out.step = 'no_vault'; await saveState(s); return { ...out, ...summary(s) }; }
      if (!movesOn) { out.step = 'moves_off'; await saveState(s); return { ...out, ...summary(s) }; }
      if (!vaultKeyOk()) { out.step = 'vault_key_missing'; await saveState(s); return { ...out, ...summary(s) }; }
      if (!call) throw new Error('rpc_not_configured');
      const treasury = _tx.getTreasuryAddress();
      if (treasury === vault) throw new Error('vault_is_treasury');
      const tkey = _tx.loadTreasuryKey(env.SATURN_TREASURY_PRIVATE_KEY, treasury);

      // (1) a step in flight from an earlier tick
      if (s.pending && s.pending.sig) {
        const st = await sigStatus(s.pending.sig);
        if (st === 'confirmed') {
          if (s.pending.kind === 'move') s.moved = (big(s.moved) + big(s.pending.lamports)).toString();
          s.history = [{ ...s.pending, done: now() }, ...(s.history || [])].slice(0, 20); s.pending = null; out.step = 'confirmed';
        } else if (st === 'failed' || now() - Number(s.pending.at || 0) > 180000) { s.lastError = 'step_' + st; s.pending = null; out.step = 'dropped'; }
        else { out.step = 'waiting'; }
        await saveState(s); return { ...out, ...summary(s) };
      }

      const d = due(s);
      if (d < VAULT_MIN_MOVE) { out.step = 'nothing_due'; await saveState(s); return { ...out, ...summary(s) }; }
      const bal = big((await call('getBalance', [treasury, { commitment: 'confirmed' }]))?.value);

      // (2) not enough plain SOL: unwrap the fee account (close + reopen in ONE transaction, the proven sweep)
      if (bal < d + TREASURY_KEEP) {
        const acct = await _tx.getWsolAta(call, treasury);
        if (acct.exists && acct.amount > 0n) {
          const bh = await call('getLatestBlockhash', [{ commitment: 'confirmed' }]);
          const tx = _tx.buildCloseTx(acct.ata, bh.value.blockhash, tkey.pub, tkey.priv);
          s.pending = { kind: 'unwrap', sig: tx.signature, lamports: acct.amount.toString(), at: now() }; await saveState(s);
          await send(tx); out.step = 'unwrap_sent'; return { ...out, ...summary(s) };
        }
      }
      // (3) move what is due (or as much as the treasury can spare) to the vault
      const spare = bal > TREASURY_KEEP ? bal - TREASURY_KEEP : 0n;
      const amount = d < spare ? d : spare;
      if (amount < VAULT_MIN_MOVE) { out.step = 'treasury_short'; s.lastError = 'treasury_short'; await saveState(s); return { ...out, ...summary(s) }; }
      const bh = await call('getLatestBlockhash', [{ commitment: 'confirmed' }]);
      const tx = _tx.buildTransferTx(vault, amount, bh.value.blockhash, tkey.pub, tkey.priv);
      s.pending = { kind: 'move', sig: tx.signature, lamports: amount.toString(), at: now() }; await saveState(s);   // remembered BEFORE sending
      await send(tx); out.step = 'move_sent'; out.lamports = amount.toString();
      return { ...out, ...summary(s) };
    } catch (e) {
      const msg = String((e && e.message) || e).slice(0, 80); log('vault tick failed', msg);
      try { s.lastError = msg; s.lastRun = now(); await saveState(s); } catch { /* ignore */ }
      return { ok: false, error: msg, ...summary(s) };
    }
  }

  function summary(s) {
    return { vault: vault || null, movesOn, vaultKeySet: !!env.SATURN_REWARDS_VAULT_KEY, rates: R,
      reservedCashback: String(s.cashback || '0'), reservedReferral: String(s.referral || '0'), paidBefore: String(s.paidBefore || '0'),
      moved: String(s.moved || '0'), due: due(s).toString(), pending: s.pending || null, lastRun: s.lastRun || null, lastError: s.lastError || null,
      history: (s.history || []).slice(0, 10) };
  }
  async function status() {
    const s = await loadState().catch(() => ({}));
    let vaultLamports = null;
    if (vault && call) { try { vaultLamports = String(big((await call('getBalance', [vault, { commitment: 'confirmed' }]))?.value)); } catch { /* unknown */ } }
    return { ...summary(s), vaultLamports };
  }
  return { tick, status };
}
