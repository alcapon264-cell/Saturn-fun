// r713 Saturn admin additions: money from every part of the app, app activity (perps / stocks / prediction / EVM swaps),
// feature switches, hidden tokens, richer token and user views, cashback payout ledger and notifications (in-app + web push).
// Created inside createAdmin() so it shares the admin's database helpers, audit log and permission checks.
import crypto from 'node:crypto';
import { rates, accrue } from './cashback.js';
import { vapidKeys, sendPush } from './webpush.js';

export const FEATURES = Object.freeze({
  solanaSwaps: 'Solana trading (buy / sell coins)',
  launches: 'Create coin',
  perps: 'Perps (crypto)',
  stocks: 'Stocks & commodities',
  prediction: 'Prediction (Polymarket)',
  evmSwaps: 'EVM swaps (Ethereum, Base, BNB…)',
  crossChain: 'Bridges (LI.FI / SwapKit)',
  chat: 'Chat',
  community: 'Community posts',
  cashbackClaims: 'Cashback claims'
});
export const ACTIVITY_KINDS = Object.freeze(['perp', 'stock', 'prediction', 'evm_swap']);
const KIND_LABEL = { perp: 'Perps', stock: 'Stocks', prediction: 'Prediction', evm_swap: 'EVM swaps' };
export const ADDR_ANY = /^(?:[1-9A-HJ-NP-Za-km-z]{32,44}|0x[0-9a-fA-F]{40})$/;
const EVM_CHAINS = [['eth-mainnet', 'Ethereum'], ['base-mainnet', 'Base'], ['arbitrum-mainnet', 'Arbitrum'], ['bsc-mainnet', 'BNB Chain'], ['matic-mainnet', 'Polygon']];

export const featuresOf = doc => { const f = {}; for (const k of Object.keys(FEATURES)) f[k] = !(doc && doc[k] === false); return f; };
export const hiddenOf = doc => (doc && Array.isArray(doc.list) ? doc.list : []).filter(x => x && ADDR_ANY.test(x.addr || '')).slice(0, 2000);

// Validates a client activity report (POST /api/activity). Returns the record to store or null.
export function activityRecord(b, uid, t) {
  if (!b || typeof b !== 'object') return null;
  const kind = String(b.kind || ''), venue = String(b.venue || '').slice(0, 24), market = String(b.market || '').replace(/[^A-Za-z0-9:._ /-]/g, '').slice(0, 80);
  const side = ['buy', 'sell', 'long', 'short', 'close', 'yes', 'no'].includes(b.side) ? b.side : null;
  const usd = Number(b.usd), ref = String(b.ref || '').replace(/[^A-Za-z0-9:_x-]/g, '').slice(0, 100), wallet = String(b.wallet || '');
  if (!ACTIVITY_KINDS.includes(kind) || !market || !(usd > 0 && usd <= 5e6) || ref.length < 4 || !ADDR_ANY.test(wallet)) return null;
  const fee = Number(b.feeUsd);
  return { kind, venue: /^[a-z0-9:._-]{2,24}$/.test(venue) ? venue : null, market, side, usd: Math.round(usd * 100) / 100, feeUsd: fee >= 0 && fee <= usd ? Math.round(fee * 1e4) / 1e4 : null, ref, wallet, uid, ts: t, verified: false };
}
export const activityId = (uid, ref) => crypto.createHash('sha256').update(uid + '|' + ref).digest('hex').slice(0, 40);

// action -> [permission, isMutation] (merged into admin.js ACTIONS)
import { createVault } from './vault.js';
export const PLUS_ACTIONS = Object.freeze({
  'money-summary': ['rewards.read', false], 'activity-list': ['trades.read', false], 'features-get': ['settings.read', false], 'feature-set': ['config.write', true],
  'token-hide': ['moderation.write', true], 'token-unhide': ['moderation.write', true], 'users-top': ['users.read', false], 'payouts-summary': ['rewards.read', false],
  'push-send': ['config.write', true], 'push-stats': ['users.notify', false],
  'vault-status': ['rewards.read', false], 'vault-run': ['config.write', true]
});
export function createAdminPlus({ db, env, now, fetchImpl = (...a) => fetch(...a), h }) {
  // r718 Rewards vault (lib/vault.js): status for the Rewards page and a "Run now" button
  const vaultSvc = createVault({ db, env, now, store: { get: async p => { const s = await db.doc(p).get(); return s.exists ? s.data() : null; }, set: (p, v, m) => db.doc(p).set(v, { merge: !!m }) } });
  const { rows, where, one, col, ok, bad, audit, clean, big, abs, evTs, tradesOf, MINT_RE, UID_RE } = h;
  const timed = async (fn, ms) => { const ctl = new AbortController(), tm = setTimeout(() => ctl.abort(), ms); try { return await fn(ctl.signal); } finally { clearTimeout(tm); } };
  const dayKey = t => new Date(t).toISOString().slice(0, 10);
  const lastDays = (n, t) => { const out = []; for (let i = n - 1; i >= 0; i--) out.push(dayKey(t - i * 864e5)); return out; };
  const cfg = async name => (await one('appConfig/' + name)) || {};

  // ---------------- perps server private status (memory, database, solo mode, Hyperliquid fees), cached 30 s
  let perpsCache = null;
  async function perpsStatus() {
    if (!env.PERPS_STATUS_URL || !env.PERPS_STATUS_TOKEN) return { available: false, reason: 'Not connected (PERPS_STATUS_URL / PERPS_STATUS_TOKEN)' };
    if (perpsCache && now() - perpsCache.t < 30000) return perpsCache.v;
    let v;
    try {
      const j = await timed(async signal => { const r = await fetchImpl(env.PERPS_STATUS_URL, { headers: { authorization: 'Bearer ' + env.PERPS_STATUS_TOKEN }, signal }); if (!r.ok) throw new Error('http_' + r.status); return r.json(); }, 7000);
      v = { available: true, ok: !!j.ok, db: !!(j.db && j.db.ok), ready: !!j.ready, uptimeSec: Number(j.uptimeSec) || 0, commit: j.commit || null, admin: j.admin || null };
    } catch (e) { v = { available: false, reason: 'Perps server did not answer (' + String((e && e.message) || e).slice(0, 40) + ')' }; }
    perpsCache = { t: now(), v }; return v;
  }
  // restarts: remember each distinct start time the perps server reports (Firestore keeps the last 50)
  async function perpsRestarts(st) {
    if (!st.available || !st.admin || !st.admin.startedAt) return null;
    const ref = db.doc('adminHealthState/perpsStarts'); let list = [];
    try { const s = await ref.get(); if (s.exists) list = s.data().starts || []; } catch { /* first run */ }
    // r717: each start is {t, c} (start time, code version). A start on NEW code is a deploy, not a crash; only same-code restarts count.
    list = list.map(x => typeof x === 'number' ? { t: x, c: null } : x).filter(x => x && x.t);
    if (!list.some(x => x.t === st.admin.startedAt)) { list = [...list, { t: st.admin.startedAt, c: st.commit || null }].sort((a, b) => a.t - b.t).slice(-50); try { await ref.set({ starts: list, ts: now() }); } catch { /* best effort */ } }
    const day = now() - 864e5; let crashes = 0, deploys = 0;
    list.forEach((x, i) => { if (x.t < day || i === 0) return; const prev = list[i - 1]; if (x.c && prev.c && x.c !== prev.c) deploys++; else if (x.c && prev.c) crashes++; });
    return { last24h: crashes, deploys, lastStart: st.admin.startedAt };
  }
  // status-board items added to System (called from admin.statusBoard)
  async function healthItems(add) {
    const st = await perpsStatus();
    if (!st.available) { add('perps-status', 'Perps server details', 'unknown', 'Not connected', { why: st.reason }); }
    else {
      const a = st.admin || {};
      if (a.solo || !st.db) add('perps-db', 'Perps database (Render Postgres)', 'down', a.solo ? 'Down · prices running without it' : 'Not answering', { why: 'Jupiter perps, chart history, Pulse history and Champions need it. Live Hyperliquid prices keep working.', where: 'Render → saturn-perps-db-2', fix: 'Open the database on Render: check Storage (disk full?) and its events, then resume or enlarge it.', link: 'https://dashboard.render.com' });
      else add('perps-db', 'Perps database (Render Postgres)', 'ok', 'Answering');
      const m = a.memory || {};
      if (m.heapUsedMb && m.heapLimitMb) { const p = m.heapUsedMb / m.heapLimitMb; add('perps-mem', 'Perps server memory', p > 0.85 ? 'down' : p > 0.7 ? 'low' : 'ok', m.heapUsedMb + ' / ' + m.heapLimitMb + ' MB (' + Math.round(p * 100) + '%)', p > 0.7 ? { why: 'When it fills up the server crashes and restarts (prices go blank for a minute).', where: 'Render → saturn-perps-staging', fix: 'Lower the TOK_* budgets or move to a bigger plan.' } : {}); }
      else if (m.rssMb) add('perps-mem', 'Perps server memory', 'ok', m.rssMb + ' MB used');
      const rs = await perpsRestarts(st);
      if (rs) add('perps-restarts', 'Perps server restarts', rs.last24h >= 4 ? 'down' : rs.last24h >= 2 ? 'low' : 'ok', rs.last24h + ' crash' + (rs.last24h === 1 ? '' : 'es') + ' in the last 24 h' + (rs.deploys ? ' (' + rs.deploys + ' update' + (rs.deploys === 1 ? '' : 's') + ' not counted)' : '') + ' · up ' + Math.floor(st.uptimeSec / 3600) + ' h', rs.last24h >= 2 ? { why: 'Each restart blanks prices for about a minute. Usually memory or a failing health check.', where: 'Render → saturn-perps-staging → Events', fix: 'Look at the Events tab for "Out of memory" or "health check failed".', link: 'https://dashboard.render.com' } : {});
      const f = a.perpsFees;
      if (f) add('perps-fees', 'Perps fees (Hyperliquid builder)', f.collecting ? 'ok' : 'low', f.collecting ? 'Collecting ' + f.feePercent : f.reason === 'fee_wallet_not_set' ? 'Not collecting · fee wallet not set' : 'Not collecting · fee wallet under 100 USDC', f.collecting ? {} : { why: 'Perps orders carry no Saturn fee until a fee wallet with at least 100 USDC on Hyperliquid is set.', where: 'Render → saturn-perps-staging → Environment', fix: f.reason === 'fee_wallet_not_set' ? 'Set SATURN_PERPS_FEE_WALLET_EVM to a Saturn EVM address (address only, never a key) and keep 100 USDC in it on Hyperliquid.' : 'Deposit USDC so the fee wallet holds at least 100 USDC on Hyperliquid.' });
    }
    // Firestore quota: a RESOURCE_EXHAUSTED answer means the daily free-plan quota (or a limit) is used up
    try { await timed(async () => { await db.doc('adminRoles/_quota').get(); }, 4000); add('fs-quota', 'Firestore quota', 'ok', 'Within limits'); }
    catch (e) {
      const ex = /RESOURCE_EXHAUSTED|quota/i.test(String((e && e.message) || '')) || (e && e.code === 8);
      add('fs-quota', 'Firestore quota', ex ? 'down' : 'unknown', ex ? 'Daily quota used up' : 'Could not check', ex ? { why: 'Reads and writes are refused until the quota resets (midnight Pacific time): chat, follows, notifications, admin.', where: 'Firebase console → Usage and billing', fix: 'Move the Firebase project to the Blaze (pay as you go) plan so it is not capped.', link: 'https://console.firebase.google.com' } : {});
    }
  }

  // ---------------- money from every part of Saturn
  async function goldrush(chain, addr) {
    const key = String(env.GOLDRUSH_API_KEY || '').trim(); if (!key) return null;
    try {
      const j = await timed(async signal => (await fetchImpl('https://api.covalenthq.com/v1/' + chain + '/address/' + addr + '/balances_v2/?no-spam=true', { headers: { authorization: 'Bearer ' + key }, signal })).json(), 6000);
      const items = (j && j.data && j.data.items) || [];
      return { usd: items.reduce((s, i) => s + (Number(i.quote) || 0), 0), tokens: items.filter(i => Number(i.quote) > 0.5).slice(0, 6).map(i => ({ symbol: i.contract_ticker_symbol || '?', usd: Math.round(Number(i.quote) * 100) / 100 })) };
    } catch { return null; }
  }
  async function solBalance(addr) {
    if (!env.SOLANA_RPC_URL || !MINT_RE.test(addr || '')) return null;
    try { const r = await timed(async signal => (await fetchImpl(env.SOLANA_RPC_URL, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'getBalance', params: [addr] }), signal })).json(), 4000); return r && r.result && typeof r.result.value === 'number' ? r.result.value : null; } catch { return null; }
  }
  async function moneySummary(b) {
    const n = [7, 30, 90].includes(Number(b.days)) ? Number(b.days) : 30, t = now(), since = t - n * 864e5, keys = lastDays(n, t), idx = Object.fromEntries(keys.map((k, i) => [k, i]));
    const ev = tradesOf(await rows('events', { limit: 2000, orderBy: 'recordedAt' })).filter(e => evTs(e) >= since);
    const act = (await rows('activity', { limit: 3000, orderBy: 'ts' })).filter(a => a.ts >= since);
    const sol = { trades: ev.length, volumeLamports: ev.reduce((s, e) => s + abs(big(e.solDelta)), 0n).toString(), feeLamports: ev.filter(e => e.feeVerified).reduce((s, e) => s + big(e.treasuryLamportsDelta), 0n).toString() };
    const products = {};
    for (const k of ACTIVITY_KINDS) { const a = act.filter(x => x.kind === k); products[k] = { label: KIND_LABEL[k], orders: a.length, usd: Math.round(a.reduce((s, x) => s + (Number(x.usd) || 0), 0) * 100) / 100, traders: new Set(a.map(x => x.uid)).size, series: keys.map(() => 0) }; }
    for (const a of act) { const i = idx[dayKey(a.ts)]; if (i !== undefined && products[a.kind]) products[a.kind].series[i] += Number(a.usd) || 0; }
    const st = await perpsStatus(), pf = st.available && st.admin ? st.admin.perpsFees : null;
    const evmAddr = String(env.EVM_TREASURY_WALLET || '').trim();
    const [solLam, evmBal] = await Promise.all([solBalance(String(env.PLATFORM_TREASURY_WALLET || '').trim()), /^0x[0-9a-fA-F]{40}$/.test(evmAddr) ? Promise.all(EVM_CHAINS.map(async ([c, name]) => ({ chain: name, ...((await goldrush(c, evmAddr)) || { usd: null, tokens: [] }) }))) : Promise.resolve(null)]);
    return ok({
      days: keys, windowDays: n,
      solana: { ...sol, treasuryLamports: solLam == null ? null : String(solLam), feeNote: 'Verified on-chain: SOL the Saturn treasury received in reported trades.' },
      products,
      perpsFees: pf ? { collecting: pf.collecting, reason: pf.reason, percent: pf.feePercent, builderRewardsUsd: pf.builderRewardsUsd, feeWallet: pf.feeWallet } : { collecting: null, reason: st.available ? 'unknown' : st.reason },
      evmTreasury: evmBal ? { address: evmAddr, chains: evmBal, totalUsd: evmBal.some(c => c.usd != null) ? Math.round(evmBal.reduce((s, c) => s + (c.usd || 0), 0) * 100) / 100 : null, feeNote: '1% EVM swap fee is paid straight to this wallet (0x). Balance, not just fees: anything else sent there is counted too.' } : { address: null, reason: evmAddr ? 'Invalid EVM_TREASURY_WALLET' : 'EVM_TREASURY_WALLET not set' },
      prediction: { tradingOn: st.available && st.admin ? !!st.admin.pmTrading : null, feeNote: 'Polymarket orders carry Saturn\'s builder code for attribution; Polymarket pays no fee to Saturn per order.' },
      note: 'Perps, stocks, prediction and EVM swap volume is reported by the Saturn app when an order or swap succeeds (not checked on-chain). Fees shown are read from the venue or wallet itself.'
    });
  }
  async function activityList(b) {
    const kind = ACTIVITY_KINDS.includes(b.kind) ? b.kind : null;
    let a = kind ? (await where('activity', 'kind', kind, 500)).sort((x, y) => y.ts - x.ts) : await rows('activity', { limit: 500, orderBy: 'ts' });
    const q = clean(b.q, 64).toLowerCase(); if (q) a = a.filter(x => (x.market || '').toLowerCase().includes(q) || (x.wallet || '').toLowerCase().includes(q) || x.uid === b.q);
    return ok({ items: a.slice(0, 200).map(x => ({ id: x.id, kind: x.kind, venue: x.venue, market: x.market, side: x.side, usd: x.usd, feeUsd: x.feeUsd, wallet: x.wallet, uid: x.uid, ts: x.ts, ref: x.ref })), note: 'Reported by the app when the order or swap succeeded.' });
  }

  // ---------------- feature switches + hidden tokens (read by the app through /api/app-config and /api/account)
  async function featuresGet() { return ok({ features: featuresOf(await cfg('features')), labels: FEATURES, hidden: hiddenOf(await cfg('hiddenTokens')) }); }
  async function featuresSet(b, actor, role) {
    const k = String(b.key || ''); if (!FEATURES[k]) return bad(400, 'unknown_feature');
    const on = b.on === true, cur = await cfg('features');
    await db.doc('appConfig/features').set({ ...cur, [k]: on, updatedAt: now(), by: actor.uid });
    await audit(actor, role, 'feature-set', 'feature:' + k, { on });
    return ok({ features: featuresOf({ ...cur, [k]: on }) });
  }
  async function tokenHide(b, actor, role) {
    const addr = clean(b.addr, 64), reason = clean(b.reason, 120);
    if (!ADDR_ANY.test(addr)) return bad(400, 'invalid_address');
    const cur = hiddenOf(await cfg('hiddenTokens'));
    if (cur.some(x => x.addr === addr)) return ok({ hidden: cur });
    const list = [{ addr, reason: reason || null, by: actor.email || actor.uid, at: now() }, ...cur].slice(0, 2000);
    await db.doc('appConfig/hiddenTokens').set({ list, updatedAt: now() });
    await audit(actor, role, 'token-hide', 'token:' + addr, { reason });
    return ok({ hidden: list });
  }
  async function tokenUnhide(b, actor, role) {
    const addr = clean(b.addr, 64), cur = hiddenOf(await cfg('hiddenTokens')), list = cur.filter(x => x.addr !== addr);
    if (list.length === cur.length) return bad(404, 'not_found');
    await db.doc('appConfig/hiddenTokens').set({ list, updatedAt: now() });
    await audit(actor, role, 'token-unhide', 'token:' + addr, {});
    return ok({ hidden: list });
  }
  // token names, pictures, prices from DexScreener (public API), 60 s cache per mint
  const dexCache = new Map();
  async function tokenMarket(mints) {
    const want = mints.filter(m => { const c = dexCache.get(m); return !c || now() - c.t > 60000; });
    for (let i = 0; i < want.length && i < 90; i += 30) {
      const part = want.slice(i, i + 30);
      try {
        const arr = await timed(async signal => (await fetchImpl('https://api.dexscreener.com/tokens/v1/solana/' + part.join(','), { signal })).json(), 6000);
        const best = new Map();
        for (const p of Array.isArray(arr) ? arr : []) { const m = p && p.baseToken && p.baseToken.address; if (!m) continue; const cur = best.get(m); if (!cur || (Number(p.liquidity && p.liquidity.usd) || 0) > (Number(cur.liquidity && cur.liquidity.usd) || 0)) best.set(m, p); }
        for (const m of part) { const p = best.get(m); dexCache.set(m, { t: now(), v: p ? { name: p.baseToken.name || null, symbol: p.baseToken.symbol || null, image: (p.info && p.info.imageUrl) || null, priceUsd: Number(p.priceUsd) || null, marketCapUsd: Number(p.marketCap || p.fdv) || null, liquidityUsd: Number(p.liquidity && p.liquidity.usd) || null, change24h: p.priceChange ? Number(p.priceChange.h24) : null } : null }); }
      } catch { /* market data is best effort */ }
    }
    if (dexCache.size > 3000) dexCache.clear();
    const out = {}; for (const m of mints) { const c = dexCache.get(m); if (c && c.v) out[m] = c.v; } return out;
  }
  async function enrichTokens(list) {
    const hidden = new Set(hiddenOf(await cfg('hiddenTokens')).map(x => x.addr));
    const mk = await tokenMarket(list.slice(0, 90).map(x => x.mint));
    return list.map(x => ({ ...x, market: mk[x.mint] || null, hidden: hidden.has(x.mint) }));
  }

  // ---------------- users: lists + balances
  async function usersTop(b) {
    const sort = ['newest', 'active', 'volume', 'launches'].includes(b.sort) ? b.sort : 'newest';
    const us = await rows('users', { limit: 2000, orderBy: sort === 'newest' ? 'createdAt' : 'lastSeen' });
    const row = u => ({ uid: u.id, email: u.email || null, name: u.name || null, wallets: (u.wallets || []).slice(0, 3), createdAt: u.createdAt || null, lastSeen: u.lastSeen || null });
    if (sort === 'newest') return ok({ users: us.sort((a, c) => (c.createdAt || 0) - (a.createdAt || 0)).slice(0, 50).map(row) });
    if (sort === 'active') return ok({ users: us.sort((a, c) => (c.lastSeen || 0) - (a.lastSeen || 0)).slice(0, 50).map(row) });
    const ev = await rows('events', { limit: 2000, orderBy: 'recordedAt' }), act = await rows('activity', { limit: 3000, orderBy: 'ts' });
    const by = new Map(), get = uid => { if (!by.has(uid)) by.set(uid, { trades: 0, volLam: 0n, usd: 0, launches: 0 }); return by.get(uid); };
    for (const e of ev) { if (!e.uid) continue; const s = get(e.uid); if (e.type === 'trade') { s.trades++; s.volLam += abs(big(e.solDelta)); } if (e.type === 'launch') s.launches++; }
    for (const a of act) if (a.uid) { const s = get(a.uid); s.usd += Number(a.usd) || 0; s.trades++; }
    const U = new Map(us.map(u => [u.id, u]));
    const list = [...by.entries()].map(([uid, s]) => ({ ...row(U.get(uid) || { id: uid }), trades: s.trades, volumeLamports: s.volLam.toString(), otherUsd: Math.round(s.usd), launches: s.launches }));
    list.sort((a, c) => sort === 'launches' ? c.launches - a.launches : (Number(BigInt(c.volumeLamports) - BigInt(a.volumeLamports)) || (c.otherUsd - a.otherUsd)));
    return ok({ users: list.slice(0, 50) });
  }
  async function userMoney(uid, wallets) {
    const balances = await Promise.all(wallets.slice(0, 5).map(async w => ({ wallet: w, lamports: await solBalance(w) })));
    const evs = await where('events', 'uid', uid, 500), tr = evs.filter(e => e.type === 'trade');
    const net = tr.reduce((s, e) => s + big(e.solDelta), 0n);
    const act = await where('activity', 'uid', uid, 500), byKind = {};
    for (const a of act) { const k = byKind[a.kind] || (byKind[a.kind] = { orders: 0, usd: 0 }); k.orders++; k.usd = Math.round((k.usd + (Number(a.usd) || 0)) * 100) / 100; }
    const ledgers = await Promise.all(wallets.slice(0, 5).map(w => one('cashbackLedger/' + w)));
    const paid = ledgers.reduce((s, l) => s + big(l && l.paid), 0n), earned = wallets.slice(0, 5).reduce((s, w) => s + big(accrue(tr.filter(e => e.wallet === w), rates(env), 'cashback').earned), 0n);
    return { balances, solana: { trades: tr.length, netLamports: net.toString(), buysLamports: tr.filter(e => big(e.solDelta) < 0n).reduce((s, e) => s + abs(big(e.solDelta)), 0n).toString(), sellsLamports: tr.filter(e => big(e.solDelta) > 0n).reduce((s, e) => s + big(e.solDelta), 0n).toString() }, other: byKind, cashback: { earnedLamports: earned.toString(), paidLamports: paid.toString() }, note: 'Net SOL = SOL received from sells minus SOL spent on buys (recorded Saturn trades only; coins still held are not valued).' };
  }

  // ---------------- cashback payouts (users claim from the app; this is the ledger + controls)
  async function payoutsSummary() {
    const R = rates(env), feats = featuresOf(await cfg('features'));
    const keySet = !!env.SATURN_TREASURY_PRIVATE_KEY, off = String(env.SATURN_CASHBACK_PAYOUTS || '').toLowerCase() === 'off';
    const claims = await rows('cashbackClaims', { limit: 300, orderBy: 'at' }), ledgers = await rows('cashbackLedger', { limit: 1000 });
    const day = (await one('cashbackDaily/' + dayKey(now()))) || {};
    let cap = 2_000_000_000n; try { const v = BigInt(env.SATURN_CASHBACK_DAILY_CAP_LAMPORTS ?? '2000000000'); if (v > 0n) cap = v; } catch { /* default */ }
    const ev = tradesOf(await rows('events', { limit: 2000, orderBy: 'recordedAt' })), byW = new Map();
    for (const e of ev) if (e.wallet) { if (!byW.has(e.wallet)) byW.set(e.wallet, []); byW.get(e.wallet).push(e); }
    const L = new Map(ledgers.map(l => [l.id, l])), owed = [];
    for (const [w, list] of byW) { const earned = big(accrue(list, R, 'cashback').earned), paid = big(L.get(w) && L.get(w).paid), left = earned - paid; if (left > 0n) owed.push({ wallet: w, earnedLamports: earned.toString(), paidLamports: paid.toString(), owedLamports: left.toString() }); }
    owed.sort((a, c) => (BigInt(c.owedLamports) > BigInt(a.owedLamports) ? 1 : -1));
    const treasury = await solBalance(String(env.PLATFORM_TREASURY_WALLET || '').trim());
    return ok({
      status: !keySet ? 'not_configured' : off ? 'off_by_env' : !feats.cashbackClaims ? 'paused' : 'on',
      statusNote: !keySet ? 'SATURN_TREASURY_PRIVATE_KEY is not set on the backend, so claims answer payouts_disabled.' : off ? 'SATURN_CASHBACK_PAYOUTS=off in Vercel.' : !feats.cashbackClaims ? 'Paused from Features.' : 'Users can claim cashback from Rewards; each claim is sent from the treasury.',
      rates: R, minClaimLamports: '1000000', dailyCapLamports: cap.toString(), paidTodayLamports: String(big(day.total)), treasuryLamports: treasury == null ? null : String(treasury),
      totals: { paidLamports: ledgers.reduce((s, l) => s + big(l.paid), 0n).toString(), owedLamports: owed.reduce((s, o) => s + BigInt(o.owedLamports), 0n).toString(), wallets: owed.length },
      pending: ledgers.filter(l => l.pending).map(l => ({ wallet: l.id, lamports: l.pending.lamports, sig: l.pending.sig || null, at: l.pending.at })),
      claims: claims.slice(0, 100).map(c => ({ wallet: c.wallet, lamports: c.lamports, sig: c.sig, at: c.at, status: c.status })),
      owed: owed.slice(0, 100)
    });
  }

  // ---------------- notifications: in-app to everyone / a group, plus web push to devices that allowed it
  async function audienceUids(b) {
    const a = String(b.audience || 'all'), t = now();
    if (a === 'uids') return [...new Set(String(b.uids || '').split(/[\s,]+/).filter(u => UID_RE.test(u)))].slice(0, 500);
    if (a === 'holders') {
      const mint = clean(b.mint, 64); if (!MINT_RE.test(mint)) return null;
      const evs = await where('events', 'mint', mint, 2000), net = new Map();
      for (const e of evs) if (e.uid && e.type === 'trade') net.set(e.uid, (net.get(e.uid) || 0) + (e.side === 'buy' ? 1 : e.side === 'sell' ? -1 : 0));
      for (const e of evs) if (e.uid && e.type === 'launch') net.set(e.uid, (net.get(e.uid) || 0) + 1);
      return [...net.entries()].filter(([, v]) => v > 0).map(([u]) => u).slice(0, 5000);
    }
    const us = await rows('users', { limit: 5000, orderBy: 'lastSeen' });
    if (a === 'active7d') return us.filter(u => Number(u.lastSeen) >= t - 7 * 864e5).map(u => u.id);
    if (a === 'inactive30d') return us.filter(u => !(Number(u.lastSeen) >= t - 30 * 864e5)).map(u => u.id);
    return us.map(u => u.id);
  }
  async function pushSend(b, actor, role) {
    const title = clean(b.title, 60) || 'Saturn', text = clean(b.text, 300), url = /^https:\/\/[^\s]{3,200}$/.test(String(b.url || '')) ? String(b.url) : null;
    if (text.length < 3) return bad(400, 'invalid_message');
    const uids = await audienceUids(b); if (!uids) return bad(400, 'invalid_audience');
    if (!uids.length) return bad(400, 'nobody_in_audience');
    const t = now(), id = 'bc' + t.toString(36) + crypto.randomBytes(3).toString('hex');
    let inApp = 0;
    for (let i = 0; i < uids.length; i += 400) {
      await Promise.all(uids.slice(i, i + 400).map(async uid => { try { await col('notifications').doc('admin_' + id + '_' + uid.slice(0, 40)).create({ uid, type: 'admin', title, text, ...(url ? { url } : {}), ts: t, read: false }); inApp++; } catch { /* duplicate */ } }));
    }
    // web push (only devices that turned notifications on)
    const keys = vapidKeys(env); let sent = 0, gone = 0, failed = 0, devices = 0;
    if (keys) {
      const want = new Set(uids), subs = (await rows('pushSubs', { limit: 5000 })).filter(s => want.has(s.uid)).slice(0, 3000);
      devices = subs.length;
      for (let i = 0; i < subs.length; i += 50) {
        const res = await Promise.all(subs.slice(i, i + 50).map(async s => ({ s, r: await sendPush(s.sub, { title, body: text, url: url || null, tag: id }, keys, { fetchImpl, nowSec: Math.floor(now() / 1000) }) })));
        for (const { s, r } of res) { if (r === 'sent') sent++; else if (r === 'gone') { gone++; try { await col('pushSubs').doc(s.id).delete(); } catch { /* best effort */ } } else failed++; }
      }
    }
    await col('adminBroadcasts').doc(id).create({ ts: t, by: actor.email || actor.uid, title, text, url, audience: String(b.audience || 'all'), mint: b.audience === 'holders' ? clean(b.mint, 64) : null, people: uids.length, inApp, push: { configured: !!keys, devices, sent, gone, failed } });
    await audit(actor, role, 'push-send', 'audience:' + String(b.audience || 'all'), { id, people: uids.length, sent });
    return ok({ id, people: uids.length, inApp, push: { configured: !!keys, devices, sent, gone, failed } });
  }
  async function pushStats() {
    const subs = await rows('pushSubs', { limit: 5000 }), hist = await rows('adminBroadcasts', { limit: 30, orderBy: 'ts' });
    return ok({ configured: !!vapidKeys(env), devices: subs.length, people: new Set(subs.map(s => s.uid)).size, history: hist.map(x => ({ id: x.id, ts: x.ts, by: x.by, title: x.title, text: x.text, audience: x.audience, people: x.people, push: x.push })) });
  }

  const H = { 'money-summary': moneySummary, 'activity-list': activityList, 'features-get': featuresGet, 'feature-set': featuresSet, 'token-hide': tokenHide, 'token-unhide': tokenUnhide,
    'users-top': usersTop, 'payouts-summary': payoutsSummary, 'push-send': pushSend, 'push-stats': pushStats,
    'vault-status': async () => ok({ vault: await vaultSvc.status() }),
    'vault-run': async (b, actor, role) => { const r = await vaultSvc.tick(); await h.audit(actor, role, 'vault-run', 'vault', { step: r.step || r.error || null }); return ok({ run: r, vault: await vaultSvc.status() }); } };
  const handle = (action, b, actor, role) => H[action] ? H[action](b, actor, role) : null;
  return { handle, healthItems, enrichTokens, userMoney, perpsStatus };
}
