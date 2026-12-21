// Saturn admin service. ESM, no side effects at import time. All I/O is injected (db = Firestore Admin handle).
// Served ONLY through POST /api/admin (one route, action-based). Never reads or stores wallet private keys.
//
// Collections (Admin SDK only; firestore.rules deny every client read/write):
//   adminRoles/{uid}        role, email, disabled, addedBy, addedAt            (owner is NEVER stored here: OWNER_UIDS env only)
//   adminAudit/{id}         ts, actor, role, action, target, detail, ok         (every mutation and every denial)
//   adminLogins/{id}        ts, uid, email, role, ip                            (whoami by an authorised admin)
//   adminSecurity/{id}      ts, uid, email, kind, action, ip                    (denied / unauthorised attempts)
//   moderation/{uid}        status, restriction, ban, history[]                  (ban is enforced by authenticated Saturn API routes)
//   reports/{id}            existing Settings problem reports + new targeted reports (lib/reports.js)
//
// Moderation applies inside Saturn's backend only. It never blocks direct on-chain wallet use or touches Solana assets.
import crypto from 'node:crypto';
import { rates, feeOf, shareOf } from './cashback.js';
import { createAdminPlus, PLUS_ACTIONS } from './admin-plus.js';

export const PERMS = [
  'overview.read', 'users.read', 'tokens.read', 'trades.read', 'rewards.read', 'reports.read', 'reports.write',
  'moderation.write', 'community.read', 'system.read', 'security.read', 'roles.manage', 'settings.read',
  'support.read', 'support.reply', 'users.notify', 'community.write', 'config.write'
];
export const ROLES = Object.freeze({
  owner: PERMS,
  moderator: ['overview.read', 'users.read', 'tokens.read', 'reports.read', 'reports.write', 'moderation.write', 'community.read', 'community.write', 'users.notify'],
  support: ['overview.read', 'users.read', 'tokens.read', 'reports.read', 'support.read', 'support.reply', 'users.notify'],
  finance: ['overview.read', 'tokens.read', 'trades.read', 'rewards.read']
});
export const ASSIGNABLE_ROLES = ['moderator', 'support', 'finance'];
export const REPORT_STATUSES = ['new', 'review', 'escalated', 'resolved', 'rejected'];
export const OPEN_STATUSES = ['new', 'review', 'escalated'];
export const MOD_TYPES = ['warn', 'restrict', 'ban'];

// action -> [permission, isMutation]
export const ACTIONS = Object.freeze({
  whoami: [null, false],
  overview: ['overview.read', false],
  'users-search': ['users.read', false], 'user-get': ['users.read', false],
  'tokens-list': ['tokens.read', false], 'token-get': ['tokens.read', false],
  'trades-list': ['trades.read', false],
  'rewards-summary': ['rewards.read', false],
  'reports-list': ['reports.read', false], 'report-get': ['reports.read', false],
  'report-update': ['reports.write', true],
  'moderate-user': ['moderation.write', true], 'moderation-lift': ['moderation.write', true],
  'community-messages': ['community.read', false],
  'system-health': ['system.read', false], 'status-board': ['system.read', false], 'reminder-add': ['config.write', true], 'reminder-remove': ['config.write', true], 'status-mute': ['config.write', true],
  'audit-list': ['security.read', false], 'logins-list': ['security.read', false], 'security-alerts': ['security.read', false],
  'roles-list': ['security.read', false], 'role-set': ['roles.manage', true], 'role-remove': ['roles.manage', true],
  'settings-get': ['settings.read', false],
  'support-list': ['support.read', false],
  'support-get': ['support.read', false],
  'support-reply': ['support.reply', true],
  'support-status': ['support.reply', true],
  'support-assign': ['support.reply', true],
  'deletions-list': ['security.read', false],
  'growth-series': ['overview.read', false],
  'finance-summary': ['rewards.read', false],
  'user-notify': ['users.notify', true],
  'user-note': ['moderation.write', true],
  'user-reset-avatar': ['moderation.write', true],
  'community-delete': ['community.write', true],
  'config-get': ['settings.read', false],
  'announcement-set': ['config.write', true],
  'maintenance-set': ['config.write', true],
  ...PLUS_ACTIONS
});
const SENSITIVE = new Set(['feature-set', 'token-hide', 'token-unhide', 'push-send', 'moderate-user', 'moderation-lift', 'role-set', 'role-remove', 'community-delete', 'announcement-set', 'maintenance-set', 'user-reset-avatar']);

const MAX_AGE_MS = 12 * 3600 * 1000;
const UID_RE = /^[A-Za-z0-9:_.-]{3,128}$/;
const MINT_RE = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;
const ROOM_RE = /^[A-Za-z0-9_-]{1,64}$/;
const ID_RE = /^[A-Za-z0-9_-]{6,64}$/;
const CTRL = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g;
const clean = (v, max) => typeof v === 'string' ? v.normalize('NFC').replace(CTRL, ' ').trim().slice(0, max) : '';
const big = x => { try { return BigInt(x ?? 0); } catch { return 0n; } };
const abs = x => (x < 0n ? -x : x);
const sha = s => crypto.createHash('sha256').update(String(s)).digest('hex');
const ipOf = req => String((req.headers && req.headers['x-forwarded-for']) || '').split(',')[0].trim() || 'unknown';

export function createAdmin({ db, isOwner, now = () => Date.now(), env = {}, probes = {}, notify = null }) {
  const col = n => db.collection(n);
  const bad = (status, error, extra = {}) => ({ status, body: { ok: false, error, ...extra } });
  const ok = (body = {}) => ({ status: 200, body: { ok: true, ...body } });

  async function rows(name, { limit = 500, orderBy } = {}) {
    let q = col(name);
    if (orderBy) q = q.orderBy(orderBy, 'desc');
    const s = await q.limit(limit).get();
    const out = s.docs.map(d => ({ id: d.id, ...d.data() }));
    if (orderBy) out.sort((a, b) => (Number(b[orderBy]) || 0) - (Number(a[orderBy]) || 0));
    return out;
  }
  async function where(name, field, v, limit = 200) {
    const s = await col(name).where(field, '==', v).limit(limit).get();
    return s.docs.map(d => ({ id: d.id, ...d.data() }));
  }
  const one = async path => { const s = await db.doc(path).get(); return s.exists ? s.data() : null; };

  // ---------------- identity + roles
  async function resolveRole(user) {
    if (!user || typeof user.uid !== 'string' || user.provider !== 'firebase') return null; // admin app uses Google/Firebase only
    if (isOwner(user)) return 'owner';
    if (!UID_RE.test(user.uid)) return null;
    const r = await one('adminRoles/' + user.uid);
    return r && !r.disabled && ASSIGNABLE_ROLES.includes(r.role) ? r.role : null;
  }
  const fresh = user => {
    const t = Number(user && user.auth_time);
    return Number.isFinite(t) && now() - t * 1000 <= MAX_AGE_MS;
  };

  // ---------------- audit
  // Mutations write their audit record in the SAME Firestore transaction as the change (auditTx), so an audit failure aborts the
  // change and a change can never complete without its record. audit() (stand-alone) is used only for permission denials.
  const auditEntry = (actor, role, action, target, detail, success = true) => {
    const id = now() + '_' + crypto.randomBytes(6).toString('hex');
    return [db.doc('adminAudit/' + id), { ts: now(), actor: actor.uid, email: actor.email || null, role: role || null, action, target: target || null, detail: detail || null, ok: success }];
  };
  const auditTx = (tx, actor, role, action, target, detail) => { const [ref, rec] = auditEntry(actor, role, action, target, detail); tx.create(ref, rec); };
  async function audit(actor, role, action, target, detail, success = true) {
    const [ref, rec] = auditEntry(actor, role, action, target, detail, success);
    await ref.create(rec);
  }
  // Optional ops alert (Telegram). Never blocks or fails the admin action; text carries no secrets.
  const opsNotify = async text => {
    try {
      if (typeof notify === 'function') return await notify(text);
      if (!env.TELEGRAM_BOT_TOKEN || !env.TELEGRAM_CHAT_ID) return;
      const ctl = new AbortController(), tm = setTimeout(() => ctl.abort(), 3000);
      try { await fetch('https://api.telegram.org/bot' + env.TELEGRAM_BOT_TOKEN + '/sendMessage', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ chat_id: env.TELEGRAM_CHAT_ID, text: String(text).slice(0, 500) }), signal: ctl.signal }); } finally { clearTimeout(tm); }
    } catch { /* best effort */ }
  };
  async function alert(req, user, kind, action) {
    opsNotify('Saturn admin security: ' + kind + ' (' + clean(action, 40) + ') by ' + ((user && (user.email || user.uid)) || 'unknown'));
    const id = now() + '_' + crypto.randomBytes(6).toString('hex');
    try { await col('adminSecurity').doc(id).create({ ts: now(), uid: (user && user.uid) || null, email: (user && user.email) || null, kind, action: clean(action, 40), ip: ipOf(req) }); } catch { /* best effort */ }
  }

  // ---------------- views
  const evTs = e => Number(e.blockTime) || Number(e.recordedAt) || 0;
  const tradesOf = ev => ev.filter(e => e.type === 'trade');
  const volume = a => a.reduce((s, e) => s + abs(big(e.solDelta)), 0n);
  // r713 money from every product, feature switches, hidden tokens, payouts, notifications (lib/admin-plus.js)
  const plus = createAdminPlus({ db, env, now, fetchImpl: (...a) => fetch(...a), h: { rows, where, one, col, ok, bad, audit, clean, big, abs, evTs, tradesOf, MINT_RE, UID_RE } });

  async function overview() {
    const L = 2000;
    const [ev, us, rp, er, rl] = await Promise.all([
      rows('events', { limit: L, orderBy: 'recordedAt' }), rows('users', { limit: L, orderBy: 'lastSeen' }),
      rows('reports', { limit: 500, orderBy: 'createdAt' }), rows('errors', { limit: 500, orderBy: 'recordedAt' }),
      rows('rewardsLaunches', { limit: 500 })
    ]);
    const t = now(), day = t - 864e5, tr = tradesOf(ev), la = ev.filter(e => e.type === 'launch');
    const series = {};
    for (const e of tr) { const k = new Date(evTs(e)).toISOString().slice(0, 10); series[k] = (series[k] || 0n) + abs(big(e.solDelta)); }
    const days = Object.keys(series).sort().map(d => ({ day: d, lamports: series[d].toString() }));
    const feed = [
      ...ev.filter(e => e.type === 'trade' || e.type === 'launch').slice(0, 20).map(e => ({ ts: evTs(e), kind: e.type, subject: e.mint || null, ref: e.sig || null, side: e.side || null })),
      ...rp.slice(0, 20).map(r => ({ ts: r.createdAt, kind: 'report', subject: r.category, ref: r.id, status: r.status })),
      ...er.slice(0, 20).map(e => ({ ts: e.recordedAt, kind: 'tx_failed', subject: e.mint || null, ref: e.sig || null }))
    ].sort((a, b) => (b.ts || 0) - (a.ts || 0)).slice(0, 15);
    return ok({
      note: 'Computed from the most recent recorded records (caps shown). Volume = net SOL moved by trader wallets on on-chain-verified trades reported to /api/events; trades not reported there are not counted. Revenue = SOL received by the Saturn treasury in those same transactions.',
      capped: { events: ev.length >= L, users: us.length >= L },
      totalUsers: us.length, activeUsers24h: us.filter(u => Number(u.lastSeen) >= day).length,
      tokensLaunched: la.length, launches24h: la.filter(e => e.recordedAt >= day).length,
      trades: tr.length, trades24h: tr.filter(e => e.recordedAt >= day).length,
      volumeLamports: volume(tr).toString(), volume24hLamports: volume(tr.filter(e => e.recordedAt >= day)).toString(),
      platformRevenueLamports: tr.reduce((s, e) => s + big(e.treasuryLamportsDelta), 0n).toString(),
      failedTransactions: er.length,
      openReports: rp.filter(r => OPEN_STATUSES.includes(r.status)).length, totalReports: rp.length,
      pendingRewards: { available: false, reason: 'No verified reward ledger exists yet (payouts_disabled).' },
      registeredLaunchesAwaitingRewardSource: rl.length,
      volumeSeries: days, recent: feed
    });
  }

  async function usersSearch(b) {
    const q = clean(b.q, 128);
    if (q.length < 2) return bad(400, 'query_too_short');
    const found = new Map(), add = (u, id) => { if (u) found.set(id || u.uid, { uid: id || u.uid, email: u.email || null, name: u.name || null, displayName: u.displayName || null, provider: u.provider || null, wallets: u.wallets || [], lastSeen: u.lastSeen || null, createdAt: u.createdAt || null }); };
    if (UID_RE.test(q)) add(await one('users/' + q), q);
    for (const u of await where('users', 'email', q, 5)) add(u, u.id);
    const wl = MINT_RE.test(q) ? await one('walletLinks/' + q) : null;
    if (wl && wl.uid) add(await one('users/' + wl.uid), wl.uid);

    // Profile usernames are indexed separately from account records. Resolve exact usernames,
    // and also search username/display-name prefixes so the admin UI's advertised search works.
    const normalized = q.normalize('NFKC').trim().replace(/^@/, '').toLowerCase();
    const un = await one('usernames/' + normalized);
    if (un && un.uid) add(await one('users/' + un.uid), un.uid);
    const profileQueries = await Promise.all([
      col('profiles').where('username', '>=', normalized).where('username', '<', normalized + '\uf8ff').limit(10).get(),
      col('profiles').where('nameLower', '>=', normalized).where('nameLower', '<', normalized + '\uf8ff').limit(10).get()
    ]);
    for (const snap of profileQueries) for (const d of snap.docs) {
      const profile = d.data() || {}, wallet = profile.wallet || d.id;
      let uid = profile.uid || null;
      if (!uid && MINT_RE.test(wallet)) { const link = await one('walletLinks/' + wallet); uid = link && link.uid; }
      if (uid) {
        add(await one('users/' + uid), uid);
        const account = found.get(uid);
        if (account && !account.displayName) account.displayName = profile.displayName || profile.username || null;
      }
    }
    if (!found.size) {
      const s = await col('users').where('email', '>=', q.toLowerCase()).where('email', '<', q.toLowerCase() + '\uf8ff').limit(10).get().catch(() => ({ docs: [] }));
      for (const d of s.docs) add(d.data(), d.id);
    }
    return ok({ users: [...found.values()].slice(0, 20) });
  }

  async function userGet(b) {
    const uid = clean(b.uid, 128);
    if (!UID_RE.test(uid)) return bad(400, 'invalid_uid');
    const u = await one('users/' + uid);
    if (!u) return bad(404, 'not_found');
    const wallets = u.wallets || [];
    const evs = (await where('events', 'uid', uid, 200)).sort((a, b) => evTs(b) - evTs(a));
    const reportsBy = await where('reports', 'uid', uid, 50);
    const reportsAbout = (await where('reports', 'targetUid', uid, 50));
    const prof = [];
    for (const w of wallets.slice(0, 10)) { const p = await one('profiles/' + w); if (p) prof.push({ wallet: p.wallet, username: p.username || null, displayName: p.displayName || null }); }
    const mod = await one('moderation/' + uid);
    const settings = await one('userSettings/' + uid);
    const notes = ((await one('adminNotes/' + uid)) || {}).notes || [];
    let following = 0, followers = 0;
    for (const w of wallets.slice(0, 10)) { try { following += (await col('follows').where('follower', '==', w).limit(500).get()).size; followers += (await col('follows').where('following', '==', w).limit(500).get()).size; } catch { /* counts are best effort */ } }
    let money = null; try { money = await plus.userMoney(uid, wallets); } catch { money = null; }
    return ok({
      money, follows: { following, followers }, notes,
      user: { uid, email: u.email || null, name: u.name || null, provider: u.provider || null, createdAt: u.createdAt || null, lastSeen: u.lastSeen || null, wallets },
      profiles: prof,
      profileVisibility: (settings && settings.profileVisibility) || 'public',
      tokensCreated: evs.filter(e => e.type === 'launch').slice(0, 50).map(e => ({ mint: e.mint, sig: e.sig, ts: evTs(e) })),
      activity: evs.slice(0, 50).map(e => ({ type: e.type, side: e.side || null, mint: e.mint || null, sig: e.sig || null, ts: evTs(e) })),
      reportsFiled: reportsBy.map(r => ({ id: r.id, category: r.category, status: r.status, createdAt: r.createdAt })),
      reportsAgainst: reportsAbout.map(r => ({ id: r.id, category: r.category, status: r.status, createdAt: r.createdAt })),
      moderation: mod ? { status: mod.status, restriction: mod.restriction || null, ban: mod.ban || null, history: mod.history || [], enforced: !!mod.enforced } : { status: 'none', history: [], enforced: false },
      moderationNote: 'Ban blocks the account on every Saturn route. Restrict blocks posting, chat and follows. Warn sends the user a notification.'
    });
  }

  async function tokensList(b) {
    const la = (await rows('events', { limit: 2000, orderBy: 'recordedAt' }));
    const byMint = new Map();
    for (const e of la) {
      if (!e.mint) continue;
      const m = byMint.get(e.mint) || { mint: e.mint, launch: null, trades: 0, buys: 0, sells: 0, volumeLamports: 0n };
      if (e.type === 'launch') m.launch = { creatorWallet: e.wallet, sig: e.sig, ts: evTs(e), kind: e.launchKind || null };
      if (e.type === 'trade') { m.trades++; if (e.side === 'buy') m.buys++; if (e.side === 'sell') m.sells++; m.volumeLamports += abs(big(e.solDelta)); }
      byMint.set(e.mint, m);
    }
    const q = clean(b.q, 64).toLowerCase();
    let list = [...byMint.values()].map(m => ({ ...m, volumeLamports: m.volumeLamports.toString() }));
    if (q) list = list.filter(m => m.mint.toLowerCase().includes(q) || (m.launch && m.launch.creatorWallet.toLowerCase().includes(q)));
    list.sort((a, b2) => ((b2.launch && b2.launch.ts) || 0) - ((a.launch && a.launch.ts) || 0));
    return ok({ tokens: await plus.enrichTokens(list.slice(0, 100)), note: 'Names, pictures and prices come from DexScreener (live). Trades and volume are Saturn trades only.' });
  }

  async function tokenGet(b) {
    const mint = clean(b.mint, 64);
    if (!MINT_RE.test(mint)) return bad(400, 'invalid_mint');
    const evs = (await where('events', 'mint', mint, 200)).sort((a, b2) => evTs(b2) - evTs(a));
    const reports = await where('reports', 'mint', mint, 50);
    const lr = await one('rewardsLaunches/' + mint);
    return ok({
      mint, launch: evs.find(e => e.type === 'launch') || null,
      trades: evs.filter(e => e.type === 'trade').slice(0, 50),
      reports: reports.map(r => ({ id: r.id, category: r.category, status: r.status, createdAt: r.createdAt })),
      rewards: lr ? { status: lr.status, feeShareAuthorized: !!lr.feeShareAuthorized } : null,
      riskFlags: reports.filter(r => OPEN_STATUSES.includes(r.status)).length ? ['open_reports'] : [],
      market: { available: false, reason: 'Not connected' }, communityMessages: { available: false, reason: 'Use Community with the token room id.' }
    });
  }

  async function tradesList(b) {
    const ev = await rows('events', { limit: 1000, orderBy: 'recordedAt' });
    const er = await rows('errors', { limit: 200, orderBy: 'recordedAt' });
    const side = ['buy', 'sell'].includes(b.side) ? b.side : null;
    const confirmed = tradesOf(ev).filter(e => !side || e.side === side).slice(0, 100).map(e => ({ sig: e.sig, wallet: e.wallet, mint: e.mint, side: e.side, solLamports: abs(big(e.solDelta)).toString(), status: 'confirmed', feeVerified: !!e.feeVerified, treasuryLamports: big(e.treasuryLamportsDelta).toString(), ts: evTs(e) }));
    const failed = side ? [] : er.filter(e => e.type === 'tx_failed').slice(0, 50).map(e => ({ sig: e.sig, wallet: e.wallet, mint: e.mint, status: 'failed', error: e.error, ts: e.recordedAt }));
    return ok({ trades: [...confirmed, ...failed].sort((a, c) => (c.ts || 0) - (a.ts || 0)), note: 'Only trades reported to /api/events and verified against Solana RPC. Failed transaction simulations are not stored (Not connected).' });
  }

  async function rewardsSummary() {
    const rl = await rows('rewardsLaunches', { limit: 200 });
    const R = rates(env), allEv = await rows('events', { limit: 2000, orderBy: 'recordedAt' }), vt = tradesOf(allEv).filter(e => feeOf(e) > 0n);
    const wl = new Set(vt.map(e => e.wallet)), owed = vt.reduce((a2, e) => a2 + shareOf(feeOf(e), R.cashbackBps, R.feeBps), 0n), fees = vt.reduce((a2, e) => a2 + feeOf(e), 0n);
    // Referral owed: only trades made after each referral was applied, by wallets of referred users (capped at 200 referrals).
    let refOwed = 0n, refUsers = 0, refTrades = 0;
    try {
      const refs = await rows('referrals', { limit: 200 }), at = new Map();
      for (const r of refs) { const u = await one('users/' + r.id); for (const w of ((u && u.wallets) || []).slice(0, 3)) at.set(w, Number(r.at) || 0); refUsers++; }
      for (const e of vt) { const t0 = at.get(e.wallet); if (t0 !== undefined && evTs(e) >= t0) { refOwed += shareOf(feeOf(e), R.referralBps, R.feeBps); refTrades++; } }
    } catch { /* referral totals are best effort */ }
    const cashbackOwed = { available: true, feeBps: R.feeBps, rateBps: R.cashbackBps, owedLamports: owed.toString(), wallets: wl.size, trades: vt.length, feesLamports: fees.toString(), referral: { rateBps: R.referralBps, referredUsers: refUsers, owedLamports: refOwed.toString(), trades: refTrades }, note: 'Counted only: ' + (R.cashbackBps / 100) + '% of the trade (a ' + (R.cashbackBps / R.feeBps * 100).toFixed(1) + '% share of the fee Saturn received) back to traders, and ' + (R.referralBps / 100) + '% to referrers. Payouts are disabled, so nothing has been paid.' };
    return ok({
      payoutsEnabled: false,
      creatorRewards: { registered: rl.map(r => ({ mint: r.mint, wallet: r.wallet, status: r.status, feeShareAuthorized: !!r.feeShareAuthorized, creatorShareBps: r.creatorShareBps, saturnShareBps: r.saturnShareBps, createdAt: r.createdAt })), note: 'Proposed split only; not authorised or configured on Pump.fun.' },
      traderCashback: cashbackOwed, solRecovery: { available: false, reason: 'Not connected' },
      claims: { available: false, reason: 'No claim ledger exists; claims return payouts_disabled.' },
      saturnFees: { note: 'See Overview: treasury SOL received in verified trades.' },
      externalProvider: { available: false, reason: 'Not connected' }
    });
  }

  // ---------------- reports
  const reportView = r => ({
    id: r.id, uid: r.uid || null, category: r.category, message: r.message, contact: r.contact || null, wallet: r.wallet || null,
    targetType: r.targetType || null, targetUid: r.targetUid || null, mint: r.mint || null, signature: r.signature || null, room: r.room || null, messageId: r.messageId || null,
    evidence: Array.isArray(r.evidence) ? r.evidence : [], createdAt: r.createdAt, status: r.status || 'new',
    notes: r.notes || [], history: r.history || []
  });
  async function reportsList(b) {
    let list = await rows('reports', { limit: 500, orderBy: 'createdAt' });
    const counts = { all: list.length }; for (const s of REPORT_STATUSES) counts[s] = list.filter(r => (r.status || 'new') === s).length;
    if (REPORT_STATUSES.includes(b.status)) list = list.filter(r => (r.status || 'new') === b.status);
    return ok({ counts, reports: list.slice(0, 100).map(r => { const v = reportView(r); return { ...v, message: v.message.slice(0, 160), evidence: v.evidence.length, notes: v.notes.length, history: v.history.length }; }) });
  }
  async function reportGet(b) {
    const id = clean(b.id, 64); if (!ID_RE.test(id)) return bad(400, 'invalid_id');
    const r = await one('reports/' + id); if (!r) return bad(404, 'not_found');
    return ok({ report: reportView({ id, ...r }) });
  }
  async function reportUpdate(b, actor, role) {
    const id = clean(b.id, 64); if (!ID_RE.test(id)) return bad(400, 'invalid_id');
    const status = b.status === undefined ? undefined : b.status;
    if (status !== undefined && !REPORT_STATUSES.includes(status)) return bad(400, 'invalid_status');
    const note = clean(b.note, 1000), reason = clean(b.reason, 500);
    if (status === undefined && !note) return bad(400, 'nothing_to_update');
    if ((status === 'resolved' || status === 'rejected') && reason.length < 3) return bad(400, 'reason_required');
    const t = now(); let result = null;
    await db.runTransaction(async tx => {
      const ref = db.doc('reports/' + id), snap = await tx.get(ref);
      if (!snap.exists) { result = bad(404, 'not_found'); return; }
      const r = snap.data(), history = (r.history || []).slice(-199), notes = (r.notes || []).slice(-99);
      if (note) notes.push({ ts: t, by: actor.uid, text: note });
      if (status !== undefined) history.push({ ts: t, by: actor.uid, role, from: r.status || 'new', to: status, reason: reason || null });
      auditTx(tx, actor, role, 'report-update', 'report:' + id, { status: status || null, hasNote: !!note, reason: reason || null });
      tx.set(ref, { ...r, status: status !== undefined ? status : (r.status || 'new'), notes, history, updatedAt: t });
    });
    if (result) return result;
    return ok({ id, status: status || undefined });
  }

  // ---------------- moderation (ban is enforced by Saturn API authentication)
  async function moderate(b, actor, role) {
    const uid = clean(b.uid, 128); if (!UID_RE.test(uid)) return bad(400, 'invalid_uid');
    if (!MOD_TYPES.includes(b.type)) return bad(400, 'invalid_type');
    const reason = clean(b.reason, 500); if (reason.length < 5) return bad(400, 'reason_required');
    if (uid === actor.uid || isOwner({ uid })) return bad(403, 'cannot_moderate_owner_or_self');
    const reportId = clean(b.reportId, 64), t = now(); let result = null, status = null;
    await db.runTransaction(async tx => {
      const [u, adm, m] = [await tx.get(db.doc('users/' + uid)), await tx.get(db.doc('adminRoles/' + uid)), await tx.get(db.doc('moderation/' + uid))];
      if (!u.exists) { result = bad(404, 'not_found'); return; }
      if (adm.exists) { result = bad(403, 'cannot_moderate_admin'); return; }
      const cur = m.exists ? m.data() : { history: [] };
      const entry = { ts: t, by: actor.uid, type: b.type, reason, reportId: ID_RE.test(reportId) ? reportId : null };
      status = b.type === 'ban' ? 'banned' : b.type === 'restrict' ? 'restricted' : (cur.status === 'restricted' ? 'restricted' : 'warned');
      const ban = b.type === 'ban' ? { since: t, by: actor.uid, reason } : (cur.ban || null);
      auditTx(tx, actor, role, 'moderate-user', 'user:' + uid, { type: b.type, reason, reportId: entry.reportId });
      tx.set(db.doc('moderation/' + uid), { uid, status, ban, restriction: b.type === 'restrict' ? { since: t, by: actor.uid, reason } : (cur.restriction || null), enforced: status === 'banned' || status === 'restricted', history: [...(cur.history || []).slice(-99), entry], updatedAt: t });
    });
    if (result) return result;
    if (b.type === 'warn') { try { const id = 'admin_' + t + '_' + crypto.randomBytes(4).toString('hex'); await col('notifications').doc(id).create({ uid, type: 'admin', title: 'Account warning', text: 'A Saturn moderator warned your account: ' + reason, ts: t, read: false }); } catch { /* the warning is already recorded */ } }
    return ok({ uid, status, enforced: status === 'banned' || status === 'restricted', note: status === 'banned' ? 'Ban is enforced on every authenticated Saturn route.' : status === 'restricted' ? 'Restriction blocks posting, chat and follows.' : 'Warning recorded and sent to the user.' });
  }
  async function lift(b, actor, role) {
    const uid = clean(b.uid, 128); if (!UID_RE.test(uid)) return bad(400, 'invalid_uid');
    const reason = clean(b.reason, 500); if (reason.length < 5) return bad(400, 'reason_required');
    const t = now(); let result = null;
    await db.runTransaction(async tx => {
      const m = await tx.get(db.doc('moderation/' + uid));
      if (!m.exists) { result = bad(404, 'not_found'); return; }
      const cur = m.data();
      auditTx(tx, actor, role, 'moderation-lift', 'user:' + uid, { reason });
      tx.set(db.doc('moderation/' + uid), { ...cur, status: 'none', restriction: null, ban: null, enforced: false, history: [...(cur.history || []).slice(-99), { ts: t, by: actor.uid, type: 'lift', reason }], updatedAt: t });
    });
    if (result) return result;
    return ok({ uid, status: 'none' });
  }

  async function communityMessages(b) {
    const room = clean(b.room, 64); if (!ROOM_RE.test(room)) return bad(400, 'invalid_room');
    const s = await db.collection('communityRooms').doc(room).collection('messages').orderBy('t', 'desc').limit(50).get();
    const reported = new Set((await rows('reports', { limit: 500, orderBy: 'createdAt' })).filter(r => r.room === room && r.messageId).map(r => r.messageId));
    const messages = s.docs.map(d => { const m = d.data(); return { id: d.id, uid: m.uid || null, by: m.by || null, wallet: m.wallet || null, text: m.text || '', hasImage: !!m.img, img: m.img || null, ts: m.t || null, reported: reported.has(d.id), spamHint: /(https?:\/\/\S+){2,}/i.test(m.text || '') } ; });
    return ok({ room, messages, note: 'You can delete a message (a reason is recorded in the audit log).' });
  }

  async function health() { return ok(await healthData()); }
  async function healthData() {
    const t0 = now(); const out = {};
    const run = async (k, fn) => { const s = Date.now(); try { const r = await fn(); out[k] = { status: 'ok', ms: Date.now() - s, ...(r || {}) }; } catch (e) { out[k] = { status: 'down', ms: Date.now() - s, error: String((e && e.message) || e).slice(0, 120) }; } };
    out.vercelBackend = { status: 'ok', note: 'This request was served by the backend.', deployment: { commit: env.VERCEL_GIT_COMMIT_SHA ? String(env.VERCEL_GIT_COMMIT_SHA).slice(0, 7) : null, branch: env.VERCEL_GIT_COMMIT_REF || null, env: env.VERCEL_ENV || null, region: env.VERCEL_REGION || null } };
    await run('firestore', async () => { await db.doc('adminRoles/_health').get(); });
    out.solanaRpc = probes.rpc ? null : { status: 'not_connected' };
    if (probes.rpc) await run('solanaRpc', () => probes.rpc());
    out.renderWebSocket = probes.ws ? null : { status: 'not_connected', note: 'Set RENDER_HEALTH_URL to enable.' };
    if (probes.ws) await run('renderWebSocket', () => probes.ws());
    out.perpsServer = probes.perps ? null : { status: 'not_connected', note: 'Set PERPS_HEALTH_URL (the perps server /healthz address) to enable.' };
    if (probes.perps) await run('perpsServer', () => probes.perps());
    const er = await rows('errors', { limit: 200, orderBy: 'recordedAt' });
    const sec = await rows('adminSecurity', { limit: 200, orderBy: 'ts' });
    return { checkedAt: t0, services: out, failedTransactions24h: er.filter(e => e.recordedAt >= t0 - 864e5).length, authFailures24h: sec.filter(e => e.ts >= t0 - 864e5).length, notTracked: ['API failure log', 'Upload errors', 'Failed transaction simulations'] };
  }

  // ---------------- System status board: one list of everything that can break, with where it comes from and how to fix it.
  const REM_RE = /^[A-Za-z0-9_-]{6,40}$/;
  const timed = async (fn, ms) => { const ctl = new AbortController(), tm = setTimeout(() => ctl.abort(), ms); try { return await fn(ctl.signal); } finally { clearTimeout(tm); } };
  const VERCEL = 'https://vercel.com/dashboard', RENDER = 'https://dashboard.render.com';
  async function statusBoard() {
    const h = await healthData(), sv = h.services, items = [];
    const add = (id, name, status, headline, extra = {}) => items.push({ id, name, status, headline, why: '', where: '', fix: '', link: null, ...extra });
    // Privy sign-in
    if (env.PRIVY_APP_ID && env.PRIVY_VERIFICATION_KEY) add('privy', 'Privy sign-in', 'ok', 'Verification key set');
    else add('privy', 'Privy sign-in', 'down', !env.PRIVY_APP_ID ? 'App ID missing' : 'Verification key missing', { why: "The backend cannot check sign-in tokens, so people can't sign in.", where: 'Vercel project saturn-backend · Environment variables', fix: 'Add PRIVY_APP_ID and PRIVY_VERIFICATION_KEY in Vercel, then redeploy.', link: VERCEL });
    if (!env.PRIVY_APP_SECRET) add('privy-secret', 'Privy app secret', 'low', 'Not set', { why: 'Account deletion and wallet tools that need Privy stay switched off until it is added.', where: 'Vercel project saturn-backend · Environment variables', fix: 'Add PRIVY_APP_SECRET in the Vercel dashboard (never in chat), then redeploy.', link: VERCEL });
    // SwapKit
    if (!env.SWAPKIT_API_KEY) add('swapkit', 'SwapKit', 'unknown', 'No key set', { why: 'Swaps fall back to LI.FI.', where: 'Vercel project saturn-backend · Environment variables', fix: 'Add SWAPKIT_API_KEY in Vercel.', link: VERCEL });
    else {
      const key = String(env.SWAPKIT_API_KEY).trim().replace(/^["']+|["']+$/g, '').replace(/^x-api-key\s*[:=]\s*/i, '').trim(), s0 = Date.now();
      let st = 0; try { st = await timed(async signal => (await fetch('https://api.swapkit.dev/v3/quote', { method: 'POST', headers: { 'content-type': 'application/json', 'x-api-key': key }, body: '{}', signal })).status, 5000); } catch { st = 0; }
      if (st === 401 || st === 403) add('swapkit', 'SwapKit', 'down', 'Key rejected', { why: 'SwapKit refuses our key (expired, wrong or switched off). Swaps use the LI.FI fallback.', where: 'Vercel env SWAPKIT_API_KEY · SwapKit dashboard', fix: 'Create a new key in the SwapKit dashboard, update SWAPKIT_API_KEY in Vercel and redeploy.', link: VERCEL });
      else if (st === 402 || st === 429) add('swapkit', 'SwapKit', 'low', st === 429 ? 'Rate limited' : 'Plan limit reached', { why: 'SwapKit is refusing new quotes until the limit resets or the plan is upgraded.', where: 'SwapKit dashboard', fix: 'Upgrade the plan or wait for the reset.' });
      else if (st === 0 || st >= 500) add('swapkit', 'SwapKit', 'low', 'Not answering', { why: 'The SwapKit API did not respond in time.', where: 'SwapKit', fix: 'Usually clears by itself. Swaps use LI.FI meanwhile.' });
      else add('swapkit', 'SwapKit', 'ok', 'Key accepted', { ms: Date.now() - s0 });
    }
    // Solana RPC
    const rp = sv.solanaRpc;
    if (!rp || rp.status === 'not_connected') add('rpc', 'RPC provider', 'unknown', 'Not connected', { where: 'Vercel env SOLANA_RPC_URL', fix: 'Set SOLANA_RPC_URL.', link: VERCEL });
    else if (rp.status === 'down') add('rpc', 'RPC provider', /429|rate|limit|credit/i.test(rp.error || '') ? 'low' : 'down', /429|rate|limit|credit/i.test(rp.error || '') ? 'Rate limited or out of credits' : 'Not answering', { why: 'Balances, swaps and trade checks slow down or fail.', where: 'Your RPC provider dashboard · env SOLANA_RPC_URL', fix: 'Check credits / plan at the provider, or switch SOLANA_RPC_URL to another endpoint.', link: VERCEL });
    else if (rp.ms > 2000) add('rpc', 'RPC provider', 'low', 'Slow · ' + rp.ms + ' ms', { why: 'Pages that read the chain feel slow.', where: 'Your RPC provider', fix: 'Check the provider status page.' });
    else add('rpc', 'RPC provider', 'ok', 'Answering · ' + rp.ms + ' ms');
    // Treasury wallet balance (fee payer)
    if (env.PLATFORM_TREASURY_WALLET && env.SOLANA_RPC_URL) {
      try {
        const r = await timed(async signal => (await fetch(env.SOLANA_RPC_URL, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'getBalance', params: [env.PLATFORM_TREASURY_WALLET] }), signal })).json(), 4000);
        const lam = r && r.result && typeof r.result.value === 'number' ? r.result.value : null;
        if (lam == null) throw new Error('no_balance');
        const sol = lam / 1e9, t = sol.toFixed(3) + ' SOL';
        if (sol < 0.02) add('treasury', 'Treasury wallet', 'low', t + ' left', { why: 'Payouts and fee transfers from the treasury can fail when it runs dry.', where: 'Treasury wallet ' + env.PLATFORM_TREASURY_WALLET.slice(0, 4) + '…' + env.PLATFORM_TREASURY_WALLET.slice(-4), fix: 'Send some SOL to the treasury wallet.' });
        else add('treasury', 'Treasury wallet', 'ok', t);
      } catch { add('treasury', 'Treasury wallet', 'unknown', 'Balance unavailable', { why: 'Could not read the balance from the RPC.' }); }
    }
    // Backend, database, perps, websocket
    add('backend', 'Backend (Vercel)', 'ok', sv.vercelBackend.deployment && sv.vercelBackend.deployment.commit ? 'Deployed · ' + sv.vercelBackend.deployment.commit : 'Running');
    const fs = sv.firestore; add('firestore', 'Database (Firestore)', fs && fs.status === 'ok' ? 'ok' : 'down', fs && fs.status === 'ok' ? 'Answering · ' + fs.ms + ' ms' : 'Not answering', fs && fs.status === 'ok' ? {} : { why: 'Chat, follows, notifications and admin all depend on it.', where: 'Firebase console · quota or service account', fix: 'Check the Firebase console for quota or billing problems.' });
    const pst = await plus.perpsStatus().catch(() => ({ available: false }));
    const pp = sv.perpsServer; if (pst.available) add('perps', 'Perps server (Render)', 'ok', 'Running' + (pst.admin && pst.admin.solo ? ' · without database' : '') + (pst.commit ? ' · ' + String(pst.commit).slice(0, 7) : '')); else if (pp && pp.status !== 'not_connected') add('perps', 'Perps server (Render)', pp.status === 'ok' ? 'ok' : 'down', pp.status === 'ok' ? 'Running · ' + pp.ms + ' ms' : 'Not answering', pp.status === 'ok' ? {} : { why: 'Perps data, champions and the leaderboard stop updating.', where: 'Render service saturn-perps-staging', fix: 'Open the service on Render and check the latest deploy and logs.', link: RENDER });
    const ws = sv.renderWebSocket; if (ws && ws.status !== 'not_connected') add('ws', 'Render WebSocket', ws.status === 'ok' ? 'ok' : 'down', ws.status === 'ok' ? 'Running · ' + ws.ms + ' ms' : 'Not answering', ws.status === 'ok' ? {} : { why: 'Live prices over the websocket stop.', where: 'Render', fix: 'Open the service on Render and check the logs.', link: RENDER });
    // Hyperliquid
    { const s0 = Date.now(); try { const st = await timed(async signal => (await fetch('https://api.hyperliquid.xyz/info', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ type: 'meta' }), signal })).status, 4000); if (st >= 200 && st < 300) add('hl', 'Hyperliquid data', 'ok', 'Live · ' + (Date.now() - s0) + ' ms'); else add('hl', 'Hyperliquid data', st === 429 ? 'low' : 'down', st === 429 ? 'Rate limited' : 'Error ' + st, { why: 'Perps prices and profiles may be stale.', where: 'Hyperliquid public API' }); } catch { add('hl', 'Hyperliquid data', 'down', 'Not answering', { why: 'Perps prices and profiles may be stale.', where: 'Hyperliquid public API' }); } }
    try { await plus.healthItems(add); } catch { /* best effort */ }
    // Reminders (things with an end date)
    const rem = (await rows('adminReminders', { limit: 100, orderBy: 'endsAt' })).filter(r => r && typeof r.endsAt === 'number');
    const t = now();
    for (const r of rem) {
      const days = Math.ceil((r.endsAt - t) / 864e5), when = new Date(r.endsAt).toISOString().slice(0, 10);
      const status = days <= 0 ? 'down' : days <= 14 ? 'expiring' : 'ok';
      add('rem_' + r.id, r.name, status, days <= 0 ? 'Ended ' + when : (days <= 14 ? 'Ends ' : 'Ends ') + when, { kind: 'reminder', daysLeft: days, why: r.note || (days <= 0 ? 'This has ended.' : 'Ends in ' + days + ' day' + (days === 1 ? '' : 's') + '.'), fix: days <= 14 ? 'Renew it before it ends.' : '' });
    }
    // Muted + transitions
    const mutes = await rows('adminHealthMute', { limit: 100 }); const muted = new Set(mutes.filter(m => m.until > t).map(m => m.id));
    items.forEach(i => { if (muted.has(i.id)) i.muted = true; });
    const bad = i => ['down', 'low', 'expiring'].includes(i.status) && !i.muted;
    let prev = {}; try { const ps = await db.doc('adminHealthState/last').get(); if (ps.exists) prev = ps.data().statuses || {}; } catch { /* first run */ }
    const fresh = items.filter(i => bad(i) && !['down', 'low', 'expiring'].includes(prev[i.id]));
    const cur = {}; items.forEach(i => { cur[i.id] = i.status; });
    try { await db.doc('adminHealthState/last').set({ statuses: cur, ts: t }); } catch { /* best effort */ }
    if (fresh.length) {
      const text = 'Saturn system: ' + fresh.map(i => i.name + ' — ' + i.headline).join('; ');
      opsNotify(text);
      const owners = String(env.OWNER_UIDS || '').split(',').map(x => x.trim()).filter(Boolean);
      for (const uid of owners) { try { await col('notifications').doc('sys_' + t + '_' + uid.slice(0, 8)).create({ uid, type: 'admin', title: 'System alert', text: fresh.slice(0, 3).map(i => i.name + ': ' + i.headline).join(' · '), ts: t, read: false }); } catch { /* best effort */ } }
    }
    const count = k => items.filter(i => !i.muted && (k === 'ok' ? i.status === 'ok' : k === 'low' ? i.status === 'low' || i.status === 'expiring' : i.status === k)).length;
    return ok({ checkedAt: t, items, summary: { down: count('down'), low: count('low'), ok: count('ok') }, mutes: [...muted] });
  }
  async function reminderAdd(b, actor, role) {
    const name = clean(b.name, 60), note = clean(b.note, 160), m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(b.date || ''));
    if (name.length < 2) return bad(400, 'name_required'); if (!m) return bad(400, 'invalid_date');
    const endsAt = Date.UTC(+m[1], +m[2] - 1, +m[3], 12); if (!isFinite(endsAt)) return bad(400, 'invalid_date');
    const id = 'r' + now().toString(36) + crypto.randomBytes(3).toString('hex');
    await col('adminReminders').doc(id).create({ name, note, endsAt, createdAt: now(), by: actor.uid });
    await audit(actor, role, 'reminder-add', 'reminder:' + id, { name });
    return ok({ id });
  }
  async function reminderRemove(b, actor, role) {
    const id = clean(b.id, 40); if (!REM_RE.test(id)) return bad(400, 'invalid_id');
    await col('adminReminders').doc(id).delete(); await audit(actor, role, 'reminder-remove', 'reminder:' + id, {});
    return ok({ id });
  }
  async function statusMute(b, actor, role) {
    const id = clean(b.id, 60); if (!/^[A-Za-z0-9_-]{2,60}$/.test(id)) return bad(400, 'invalid_id');
    const hours = Math.max(0, Math.min(24 * 14, Number(b.hours) || 24));
    if (hours === 0) await col('adminHealthMute').doc(id).delete().catch(() => {});
    else await col('adminHealthMute').doc(id).set({ until: now() + hours * 36e5, by: actor.uid });
    await audit(actor, role, 'status-mute', 'status:' + id, { hours });
    return ok({ id, hours });
  }

  async function auditList() { return ok({ entries: await rows('adminAudit', { limit: 200, orderBy: 'ts' }) }); }
  async function loginsList() { return ok({ logins: await rows('adminLogins', { limit: 100, orderBy: 'ts' }) }); }
  async function alerts() { return ok({ alerts: (await rows('adminSecurity', { limit: 100, orderBy: 'ts' })).map(a => ({ ...a, ip: a.ip ? sha(a.ip).slice(0, 8) : null })) }); }
  async function rolesList() {
    const list = await rows('adminRoles', { limit: 200 });
    return ok({ owners: 'Configured by OWNER_UIDS (not editable here)', roles: list.map(r => ({ uid: r.id, role: r.role, email: r.email || null, disabled: !!r.disabled, addedAt: r.addedAt || null })), assignable: ASSIGNABLE_ROLES, permissions: ROLES });
  }
  async function roleSet(b, actor, role) {
    const uid = clean(b.uid, 128); if (!UID_RE.test(uid)) return bad(400, 'invalid_uid');
    if (!ASSIGNABLE_ROLES.includes(b.role)) return bad(400, 'invalid_role');
    if (isOwner({ uid })) return bad(403, 'owner_is_not_editable');
    if (uid === actor.uid) return bad(403, 'cannot_edit_self');
    let result = null;
    await db.runTransaction(async tx => {
      const u = await tx.get(db.doc('users/' + uid)), prevS = await tx.get(db.doc('adminRoles/' + uid));
      // Admins sign in with Google (Firebase). A person may use the Saturn app through a wallet login, so there may be no users/{uid} record for their Google UID: the owner is trusted to paste the UID shown on that person's own sign-in screen.
      const prev = prevS.exists ? prevS.data() : null;
      auditTx(tx, actor, role, 'role-set', 'user:' + uid, { role: b.role, previous: prev ? prev.role : null, knownUser: u.exists });
      tx.set(db.doc('adminRoles/' + uid), { role: b.role, email: clean(b.email, 120) || null, disabled: false, addedBy: actor.uid, addedAt: (prev && prev.addedAt) || now(), updatedAt: now() });
    });
    return result || ok({ uid, role: b.role });
  }
  async function roleRemove(b, actor, role) {
    const uid = clean(b.uid, 128); if (!UID_RE.test(uid)) return bad(400, 'invalid_uid');
    let result = null;
    await db.runTransaction(async tx => {
      const r = await tx.get(db.doc('adminRoles/' + uid));
      if (!r.exists) { result = bad(404, 'not_found'); return; }
      auditTx(tx, actor, role, 'role-remove', 'user:' + uid, null);
      tx.delete(db.doc('adminRoles/' + uid));
    });
    return result || ok({ uid });
  }
  async function settingsGet() {
    const has = k => !!env[k];
    return ok({
      readOnly: true,
      features: [
        { name: 'Owner authentication (OWNER_UIDS)', status: has('OWNER_UIDS') ? 'configured' : 'not_configured' },
        { name: 'Firestore', status: has('FIREBASE_SERVICE_ACCOUNT_JSON') ? 'configured' : 'not_configured' },
        { name: 'Solana RPC (server)', status: has('SOLANA_RPC_URL') ? 'configured' : 'not_configured' },
        { name: 'Privy token verification', status: has('PRIVY_APP_ID') && has('PRIVY_VERIFICATION_KEY') ? 'configured' : 'not_configured' },
        { name: 'Treasury wallet (public)', status: has('PLATFORM_TREASURY_WALLET') ? 'configured' : 'not_configured' },
        { name: 'Render WebSocket health probe', status: has('RENDER_HEALTH_URL') ? 'configured' : 'not_configured' },
        { name: 'Perps server health probe', status: has('PERPS_HEALTH_URL') ? 'configured' : 'not_configured' }, { name: 'Ops alerts (Telegram)', status: has('TELEGRAM_BOT_TOKEN') && has('TELEGRAM_CHAT_ID') ? 'configured' : 'not_configured' }, { name: 'Reward payouts', status: 'disabled' }, { name: 'Moderation enforcement', status: 'configured' }, { name: 'Maintenance mode', status: 'configured' }
      ],
      roles: ROLES
    });
  }

  // ---------------- Live Support inbox (Admin SDK only)
  const supportCol = db.collection('supportTickets');
  const validTicket = id => typeof id === 'string' && /^[A-Za-z0-9_-]{12,64}$/.test(id);
  async function supportList(b) {
    const status = ['open', 'closed', 'all'].includes(b.status) ? b.status : 'open';
    const snap = await supportCol.orderBy('updatedAt', 'desc').limit(100).get();
    const tickets = snap.docs.map(d => ({ id: d.id, ...d.data() }))
      .filter(t => status === 'all' || (status === 'open' ? t.status !== 'closed' : t.status === 'closed'));
    return ok({ tickets });
  }
  async function supportGet(b) {
    const id = b.ticketId;
    if (!validTicket(id)) return bad(400, 'invalid_ticket_id');
    const ref = supportCol.doc(id), snap = await ref.get();
    if (!snap.exists) return bad(404, 'ticket_not_found');
    const ms = await ref.collection('messages').orderBy('createdAt', 'asc').limit(200).get();
    await ref.set({ unreadForAgent: false }, { merge: true });
    return ok({ ticket: { id, ...snap.data() }, messages: ms.docs.map(d => ({ id: d.id, ...d.data() })) });
  }
  async function supportReply(b, actor, role) {
    const id = b.ticketId, text = clean(b.text, 4000);
    if (!validTicket(id) || !text) return bad(400, 'invalid_message');
    const ref = supportCol.doc(id), snap = await ref.get();
    if (!snap.exists) return bad(404, 'ticket_not_found');
    if (snap.data().status === 'closed') return bad(409, 'ticket_closed');
    const t = now(), mid = String(t) + '_' + crypto.randomBytes(5).toString('hex');
    await ref.collection('messages').doc(mid).create({
      senderUid: actor.uid, senderRole: 'agent', senderName: clean(actor.name || actor.email || role, 80),
      text, createdAt: t
    });
    await ref.set({ updatedAt: t, lastMessageAt: t, lastMessagePreview: text.slice(0, 160), unreadForUser: true }, { merge: true });
    await audit(actor, role, 'support-reply', 'support:' + id, { messageId: mid });
    return ok({ message: { id: mid, text, senderRole: 'agent', createdAt: t } });
  }
  async function supportStatus(b, actor, role) {
    const id = b.ticketId, status = b.status;
    if (!validTicket(id) || !['open', 'closed'].includes(status)) return bad(400, 'invalid_ticket_status');
    const ref = supportCol.doc(id), snap = await ref.get();
    if (!snap.exists) return bad(404, 'ticket_not_found');
    const t = now();
    await ref.set({ status, updatedAt: t, closedAt: status === 'closed' ? t : null, unreadForAgent: false }, { merge: true });
    await audit(actor, role, 'support-status', 'support:' + id, { status });
    return ok({ ticketId: id, status });
  }

  // ---------------- v2: operations additions
  const DAY = 864e5, dayKey = t => new Date(t).toISOString().slice(0, 10);
  const lastDays = (n, t) => Array.from({ length: n }, (_, i) => dayKey(t - (n - 1 - i) * DAY));

  async function deletionsList() {
    const list = await rows('deletionFailures', { limit: 100, orderBy: 'ts' });
    return ok({ failures: list.map(f => ({ id: f.id, uid: f.uid || null, ts: f.ts, pending: Array.isArray(f.pending) ? f.pending.slice(0, 20) : [], attempts: f.attempts || 1 })), note: 'The user can retry from Settings; entries clear when a deletion succeeds.' });
  }
  async function growthSeries(b) {
    const n = [7, 30, 90].includes(Number(b.days)) ? Number(b.days) : 30, t = now();
    const [us, ev] = await Promise.all([rows('users', { limit: 2000, orderBy: 'lastSeen' }), rows('events', { limit: 2000, orderBy: 'recordedAt' })]);
    const keys = lastDays(n, t), idx = Object.fromEntries(keys.map((k, i) => [k, i]));
    const mk = () => keys.map(() => 0), signups = mk(), active = mk(), trades = mk(), launches = mk();
    for (const u of us) { const c = idx[dayKey(Number(u.createdAt) || 0)]; if (c !== undefined) signups[c]++; const a = idx[dayKey(Number(u.lastSeen) || 0)]; if (a !== undefined) active[a]++; }
    const top = new Map();
    for (const e of ev) {
      const k = idx[dayKey(evTs(e))]; if (e.type === 'trade') { if (k !== undefined) trades[k]++; if (e.mint) top.set(e.mint, (top.get(e.mint) || 0n) + abs(big(e.solDelta))); }
      if (e.type === 'launch' && k !== undefined) launches[k]++;
    }
    const topTokens = [...top.entries()].sort((a, c) => (c[1] > a[1] ? 1 : -1)).slice(0, 8).map(([mint, v]) => ({ mint, volumeLamports: v.toString() }));
    return ok({ days: keys, signups, active, trades, launches, topTokens, capped: us.length >= 2000 || ev.length >= 2000 });
  }
  async function financeSummary(b) {
    const n = [7, 30, 90].includes(Number(b.days)) ? Number(b.days) : 30, t = now();
    const ev = tradesOf(await rows('events', { limit: 2000, orderBy: 'recordedAt' })).filter(e => e.feeVerified);
    const keys = lastDays(n, t), idx = Object.fromEntries(keys.map((k, i) => [k, i])), fees = keys.map(() => 0n), byMint = new Map();
    let total = 0n;
    for (const e of ev) { const f = big(e.treasuryLamportsDelta); total += f; const k = idx[dayKey(evTs(e))]; if (k !== undefined) fees[k] += f; if (e.mint) byMint.set(e.mint, (byMint.get(e.mint) || 0n) + f); }
    return ok({ days: keys, feeLamports: fees.map(String), totalLamports: total.toString(), feeTrades: ev.length, topMints: [...byMint.entries()].sort((a, c) => (c[1] > a[1] ? 1 : -1)).slice(0, 8).map(([mint, v]) => ({ mint, lamports: v.toString() })), note: 'Fees = SOL received by the Saturn treasury in verified trades reported to /api/events. Payouts and cashback are not connected.' });
  }
  async function userNotify(b, actor, role) {
    const uid = clean(b.uid, 128), text = clean(b.text, 500), title = clean(b.title, 60) || 'Saturn';
    if (!UID_RE.test(uid) || text.length < 3) return bad(400, 'invalid_message');
    if (!(await one('users/' + uid))) return bad(404, 'not_found');
    const t = now(), id = 'admin_' + t + '_' + crypto.randomBytes(4).toString('hex');
    await col('notifications').doc(id).create({ uid, type: 'admin', title, text, ts: t, read: false });
    await audit(actor, role, 'user-notify', 'user:' + uid, { notificationId: id });
    return ok({ id });
  }
  async function userNote(b, actor, role) {
    const uid = clean(b.uid, 128), text = clean(b.text, 1000);
    if (!UID_RE.test(uid) || !text) return bad(400, 'invalid_note');
    if (!(await one('users/' + uid))) return bad(404, 'not_found');
    const t = now(); let notes = [];
    await db.runTransaction(async tx => {
      const ref = db.doc('adminNotes/' + uid), snap = await tx.get(ref);
      notes = [...((snap.exists && snap.data().notes) || []).slice(-49), { ts: t, by: actor.uid, email: actor.email || null, text }];
      auditTx(tx, actor, role, 'user-note', 'user:' + uid, null);
      tx.set(ref, { uid, notes, updatedAt: t });
    });
    return ok({ notes });
  }
  async function userResetAvatar(b, actor, role) {
    const uid = clean(b.uid, 128); if (!UID_RE.test(uid)) return bad(400, 'invalid_uid');
    const u = await one('users/' + uid); if (!u) return bad(404, 'not_found');
    const reason = clean(b.reason, 300); if (reason.length < 5) return bad(400, 'reason_required');
    let n = 0;
    for (const w of (u.wallets || []).slice(0, 10)) { const p = await one('profiles/' + w); if (p && p.avatar) { await db.doc('profiles/' + w).set({ avatar: '' }, { merge: true }); n++; } }
    await audit(actor, role, 'user-reset-avatar', 'user:' + uid, { reason, profiles: n });
    return ok({ reset: n });
  }
  async function communityDelete(b, actor, role) {
    const room = clean(b.room, 64), id = clean(b.id, 64), reason = clean(b.reason, 300);
    if (!ROOM_RE.test(room) || !ID_RE.test(id)) return bad(400, 'invalid_message');
    if (reason.length < 3) return bad(400, 'reason_required');
    const ref = db.collection('communityRooms').doc(room).collection('messages').doc(id), snap = await ref.get();
    if (!snap.exists) return bad(404, 'not_found');
    const m = snap.data() || {};
    await ref.delete();
    await audit(actor, role, 'community-delete', 'room:' + room + '/' + id, { reason, author: m.uid || null });
    return ok({ id });
  }
  async function supportAssign(b, actor, role) {
    const id = b.ticketId; if (!validTicket(id)) return bad(400, 'invalid_ticket_id');
    const ref = supportCol.doc(id), snap = await ref.get(); if (!snap.exists) return bad(404, 'ticket_not_found');
    const assign = b.assign !== false;
    await ref.set({ assignedTo: assign ? actor.uid : null, assignedEmail: assign ? (actor.email || null) : null, updatedAt: now() }, { merge: true });
    await audit(actor, role, 'support-assign', 'support:' + id, { assigned: assign });
    return ok({ ticketId: id, assignedTo: assign ? actor.uid : null });
  }
  const cfgDoc = async name => (await one('appConfig/' + name)) || {};
  async function configGet() {
    const [announcement, maintenance] = await Promise.all([cfgDoc('announcement'), cfgDoc('maintenance')]);
    return ok({ announcement: { active: !!announcement.active, text: announcement.text || '', level: announcement.level || 'info', id: announcement.id || null }, maintenance: { on: !!maintenance.on, message: maintenance.message || '' } });
  }
  async function announcementSet(b, actor, role) {
    const active = b.active === true, text = clean(b.text, 280), level = ['info', 'warn'].includes(b.level) ? b.level : 'info';
    if (active && text.length < 3) return bad(400, 'text_required');
    const t = now(), doc = { active, text, level, id: String(t), updatedAt: t, by: actor.uid };
    await db.doc('appConfig/announcement').set(doc);
    await audit(actor, role, 'announcement-set', 'config:announcement', { active, level });
    return ok({ announcement: { active, text, level, id: doc.id } });
  }
  async function maintenanceSet(b, actor, role) {
    const on = b.on === true, message = clean(b.message, 200);
    await db.doc('appConfig/maintenance').set({ on, message, updatedAt: now(), by: actor.uid });
    await audit(actor, role, 'maintenance-set', 'config:maintenance', { on });
    return ok({ maintenance: { on, message } });
  }

  // ---------------- entry point
  async function handle(req, user, b, { limited = () => false } = {}) {
    const action = b && typeof b.action === 'string' ? b.action : '';
    const def = ACTIONS[action];
    if (!def) return bad(400, 'unknown_action');
    if (!user) return bad(401, 'sign_in_required');
    const role = await resolveRole(user);
    if (!role) {
      if (!limited(req, 'admin-denied', 10)) await alert(req, user, 'unauthorized_admin_access', action);
      return bad(403, 'not_admin', action === 'whoami' ? { uid: user.uid } : {});
    }
    if (!fresh(user)) return bad(401, 'session_expired', { hint: 'Sign in again.' });
    const [perm, mutation] = def;
    if (perm && !ROLES[role].includes(perm)) {
      await audit(user, role, action, null, { denied: 'permission' }, false).catch(() => {});
      await alert(req, user, 'permission_denied', action);
      return bad(403, 'forbidden');
    }
    if (mutation && limited(req, 'admin-write', 30)) return bad(429, 'too_many_requests');
    try {
      const r0 = await (async () => { switch (action) {
        case 'whoami': {
          const id = now() + '_' + crypto.randomBytes(6).toString('hex');
          if (!limited(req, 'admin-login-log', 6)) await col('adminLogins').doc(id).create({ ts: now(), uid: user.uid, email: user.email || null, role, ip: sha(ipOf(req)).slice(0, 8) });
          return ok({ uid: user.uid, email: user.email || null, name: user.name || null, role, permissions: ROLES[role] });
        }
        case 'overview': return await overview();
        case 'users-search': return await usersSearch(b);
        case 'user-get': return await userGet(b);
        case 'tokens-list': return await tokensList(b);
        case 'token-get': return await tokenGet(b);
        case 'trades-list': return await tradesList(b);
        case 'rewards-summary': return await rewardsSummary();
        case 'reports-list': return await reportsList(b);
        case 'report-get': return await reportGet(b);
        case 'report-update': return await reportUpdate(b, user, role);
        case 'moderate-user': return await moderate(b, user, role);
        case 'moderation-lift': return await lift(b, user, role);
        case 'community-messages': return await communityMessages(b);
        case 'system-health': return await health();
        case 'status-board': return await statusBoard();
        case 'reminder-add': return await reminderAdd(b, user, role);
        case 'reminder-remove': return await reminderRemove(b, user, role);
        case 'status-mute': return await statusMute(b, user, role);
        case 'audit-list': return await auditList();
        case 'logins-list': return await loginsList();
        case 'security-alerts': return await alerts();
        case 'roles-list': return await rolesList();
        case 'role-set': return await roleSet(b, user, role);
        case 'role-remove': return await roleRemove(b, user, role);
        case 'settings-get': return await settingsGet();
        case 'support-list': return await supportList(b);
        case 'support-get': return await supportGet(b);
        case 'support-reply': return await supportReply(b, user, role);
        case 'support-status': return await supportStatus(b, user, role);
        case 'support-assign': return await supportAssign(b, user, role);
        case 'deletions-list': return await deletionsList();
        case 'growth-series': return await growthSeries(b);
        case 'finance-summary': return await financeSummary(b);
        case 'user-notify': return await userNotify(b, user, role);
        case 'user-note': return await userNote(b, user, role);
        case 'user-reset-avatar': return await userResetAvatar(b, user, role);
        case 'community-delete': return await communityDelete(b, user, role);
        case 'config-get': return await configGet();
        case 'announcement-set': return await announcementSet(b, user, role);
        case 'maintenance-set': return await maintenanceSet(b, user, role);
        default: { const pr = plus.handle(action, b, user, role); return pr ? await pr : bad(400, 'unknown_action'); }
      } })();
      if (SENSITIVE.has(action) && r0 && r0.status === 200) opsNotify('Saturn admin: ' + action + ' by ' + (user.email || user.uid) + (role ? ' (' + role + ')' : ''));
      return r0;
    } catch (e) {
      console.error('[admin]', action, e && e.message);
      return bad(500, 'server_error');
    }
  }
  return { handle, resolveRole };
}
