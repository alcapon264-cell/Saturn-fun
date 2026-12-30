// Saturn backend core. Pure factory: all I/O (Firebase Auth, Firestore, Solana RPC) is injected, so it is fully testable and holds no secrets.
import crypto from 'node:crypto';
import { peekIssuer, loadVerificationKey, verifyPrivyToken } from './privy.js';
import { createUploadAuth } from './upload-auth.js';
import { validateProfileInput, publicProfile, isWallet, searchPrefix, rankProfiles, normalizeUsername, usernameError, SEARCH_LIMIT } from './profiles.js';
import { sweep as treasurySweep, makePayer } from './treasury.js';
import { createVault } from './vault.js';
import { createSupportAi } from './support-ai.js';
import { createCommunity } from './community.js';
import { createHoldGate } from './holdgate.js';
import { createChat } from './chat.js';
import { createSupport } from './support.js';
import { createSettings, SESSION_HEADER } from './settings.js';
import { makePrivyDeleteUser } from './privy-admin.js';
import { createAdmin } from './admin.js';
import { featuresOf, hiddenOf, activityRecord, activityId } from './admin-plus.js';
import { validSubscription, vapidKeys, b64u } from './webpush.js';
import { rates, accrue } from './cashback.js';
import { codeFor, normCode, CODE_RE } from './referrals.js';
import { createReports } from './reports.js';
import { createEvm } from './evm.js';
import { createLifi } from './lifi.js';
import { createSwapkit } from './swapkit.js';
import { bnbHolders as getBnbHolders } from './bnbHolders.js';
import { createAth, NET_RE as ATH_NET_RE, ADDR_RE as ATH_ADDR_RE } from './ath.js';

const A = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
// Traders can be Solana (base58) or EVM (0x…, stored lowercase) wallets; only the follow routes accept the EVM form.
export const TRADER_RE = /^(?:[1-9A-HJ-NP-Za-km-z]{32,44}|0x[0-9a-fA-F]{40})$/, normTrader = w => (/^0x/i.test(w) ? w.toLowerCase() : w);
export const ADDR_RE = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/, SIG_RE = /^[1-9A-HJ-NP-Za-km-z]{64,90}$/;

export function b58dec(s) {
  let n = 0n;
  for (const c of s) {
    const i = A.indexOf(c);
    if (i < 0) return null;
    n = n * 58n + BigInt(i);
  }
  let h = n.toString(16);
  if (h.length % 2) h = '0' + h;
  let b = Buffer.from(h === '0' ? '' : h, 'hex');
  for (const c of s) {
    if (c === '1') b = Buffer.concat([Buffer.from([0]), b]);
    else break;
  }
  return b;
}

const SPKI = Buffer.from('302a300506032b6570032100', 'hex');

export function verifyEd25519(pub32, msg, sig) {
  try {
    return crypto.verify(
      null,
      msg,
      crypto.createPublicKey({
        key: Buffer.concat([SPKI, pub32]),
        format: 'der',
        type: 'spki'
      }),
      sig
    );
  } catch {
    return false;
  }
}

export const linkMessage = (uid, wallet, issued) =>
  `Saturn wallet link\nuid:${uid}\nwallet:${wallet}\nissued:${issued}`;

const list = s => String(s || '').split(',').map(x => x.trim()).filter(Boolean);
const big = x => BigInt(x ?? 0);

export function createApp({ auth, store, rpc, env, db = null, now = () => Date.now(), payer = undefined }) {
  const getPayer = (() => { let p = payer; let tried = payer !== undefined; return () => { if (!tried) { tried = true; p = makePayer(env); } return p; }; })();
  const privyAppId = env.PRIVY_APP_ID || '';
  const privyKey = loadVerificationKey(env.PRIVY_VERIFICATION_KEY);

  const origins = new Set([
  ...list(env.SATURN_ALLOWED_ORIGINS),
  ...list(env.SATURN_EXTRA_ALLOWED_ORIGINS)
]);
  const owners = new Set(list(env.OWNER_UIDS));
  const treasury = env.PLATFORM_TREASURY_WALLET || '';

  const send = (res, code, obj) => {
    res.statusCode = code;
    res.setHeader('content-type', 'application/json');
    res.setHeader('cache-control', 'no-store');
    res.end(JSON.stringify(obj));
  };

  // Browser requests from an origin that is not allowlisted are refused outright.
  // Requests without an Origin header still need valid auth where required.
  const cors = (req, res) => {
    const o = req.headers.origin;
    if (o) {
      if (!origins.has(o)) return false;
      res.setHeader('access-control-allow-origin', o);
      res.setHeader('vary', 'Origin');
    }
    res.setHeader('access-control-allow-headers', 'Content-Type, Authorization, X-Saturn-Session');
    res.setHeader('access-control-allow-methods', 'GET, POST, OPTIONS');
    return true;
  };

  // Settings service (preferences, sessions, blocks, reports, deletion). Wallet-signature proof for account deletion reuses ed25519.
  const privyDeleteUser = makePrivyDeleteUser(env);
  const settingsSvc = createSettings({
    store, db, auth, now, privyDeleteUser,
    verifyWalletSig: (wallet, message, signature) => {
      const pub = b58dec(wallet), sig = Buffer.from(String(signature), 'base64');
      return !!pub && pub.length === 32 && sig.length === 64 && verifyEd25519(pub, Buffer.from(message, 'utf8'), sig);
    }
  });

  // Token verification only (Privy access tokens or Firebase ID tokens).
  const verifyToken = async req => {
    const m = /^Bearer (.+)$/.exec(req.headers.authorization || '');
    if (!m) return null;

    if (peekIssuer(m[1]) === 'privy.io') {
      return privyAppId && privyKey
        ? verifyPrivyToken(m[1], { appId: privyAppId, key: privyKey, now })
        : null;
    }

    try {
      const d = await auth.verifyIdToken(m[1], true);
      if (!d || typeof d.uid !== 'string' || d.uid.startsWith('did:privy:')) return null;
      return { ...d, provider: 'firebase' };
    } catch {
      return null;
    }
  };

  // appConfig/{name} read through a 15 s cache so maintenance and announcements cost almost no reads.
  const FEATURE_OF_ROUTE = { 'evm-quote': 'evmSwaps', 'lifi-quote': 'crossChain', 'swapkit-quote': 'crossChain', 'community-post': 'community', 'chat-send': 'chat', 'chat-open': 'chat', 'chat-voice': 'chat', 'chat-image': 'chat', 'chat-video': 'chat' };
  const RESTRICTED_ROUTES = new Set(['community-post', 'chat-send', 'chat-open', 'follow-set', 'profile-save']);
  const cfgCache = new Map();
  const appConfig = async name => {
    const hit = cfgCache.get(name);
    if (hit && now() - hit.t < 15000) return hit.v;
    let v = null; try { v = await Promise.race([store.get('appConfig/' + name), new Promise((_, rej) => { const h = setTimeout(() => rej(new Error('timeout')), 2500); if (h && h.unref) h.unref(); })]); } catch { v = hit ? hit.v : null; }
    cfgCache.set(name, { t: now(), v }); return v;
  };

  // One identity per request: a verified token AND, once the account has registered a Saturn session, a live (not revoked,
  // not expired, same-account) session id in the x-saturn-session header. Revocation is therefore enforced server-side on every
  // authenticated route (settings, profile, follow, chat, community, notifications...). skipSession is used ONLY by session-register.
  // Same request authenticated twice (guard + chat/community verify) costs the database once; moderation status is cached 60 s.
  const modCache = new Map();
  const modGet = async uid => {
    const hit = modCache.get(uid);
    if (hit && now() - hit.t < 60000) return hit.v;
    let v;
    try { v = await store.get('moderation/' + uid); } catch (e) { if (hit) return hit.v; throw e; }
    if (!v || !v.status || v.status === 'none') modCache.set(uid, { t: now(), v }); else modCache.delete(uid); // only the normal 'no action' state is cached; a ban/restriction is always read fresh
    if (modCache.size > 5000) modCache.delete(modCache.keys().next().value);
    return v;
  };
  const authMemo = new WeakMap();
  const authenticate = (req, opts = {}) => {
    const k = opts && opts.skipSession ? 1 : 0;
    let m = authMemo.get(req);
    if (m && m[k]) return m[k];
    const p = authenticate0(req, opts);
    if (!m) { m = {}; try { authMemo.set(req, m); } catch { return p; } }
    m[k] = p;
    return p;
  };
  const authenticate0 = async (req, { skipSession = false } = {}) => {
    const u = await verifyToken(req);
    if (!u) return null;
    let identity = u;
    if (!skipSession) {
      const g = await settingsSvc.gate(req, u);
      if (!g.ok) { try { req.sessionDenied = g.code; } catch { /* frozen request */ } return null; }
      identity = g.sessionId ? { ...u, sessionId: g.sessionId } : u;
    }
    const moderation = await modGet(u.uid);
    return moderation ? { ...identity, moderation: { status: moderation.status || 'none', reason: moderation.ban?.reason || moderation.restriction?.reason || null, since: moderation.ban?.since || moderation.restriction?.since || null } } : identity;
  };
  
     // ---- Saturn community messaging.
  const community = db
    ? createCommunity({
        db,
        verify: r => authenticate(r),
        linkedWallets: async uid => {
          const u = await store.get('users/' + uid);
          return (u && u.wallets) || [];
        },
        isPrivate: async uid => (await settingsSvc.getSettings(uid)).profileVisibility === 'private',
        holdGate: createHoldGate({ rpcUrl: process.env.SOLANA_RPC_URL, linkedWallets: async uid => { const u = await store.get('users/' + uid); return (u && u.wallets) || []; } }),
        now
      })
    : null;
  // ---- Saturn private chat (mutual follow required; see lib/chat.js).
  const chat = db
    ? createChat({
        db,
        verify: r => authenticate(r),
        linkedWallets: async uid => {
          const u = await store.get('users/' + uid);
          return (u && u.wallets) || [];
        },
        walletOwner: async w => {
          const l = await store.get('walletLinks/' + w);
          return (l && typeof l.uid === 'string' && l.uid) || '';
        },
        isBlocked: (a, b) => settingsSvc.blockedEitherWay(a, b),
        now
      })
    : null;
  const support = db ? createSupport({ db, now }) : null;
  const isOwner = d => !!d && owners.size > 0 && owners.has(d.uid);

  const body = req => {
    try {
      return typeof req.body === 'string'
        ? JSON.parse(req.body)
        : (req.body && typeof req.body === 'object' ? req.body : {});
    } catch {
      return null;
    }
  };

  const hits = new Map();

  const limited = (req, key, max) => {
    const ip = String(req.headers['x-forwarded-for'] || '').split(',')[0].trim() || 'unknown';
    const t = now();
    const k = key + '|' + ip;
    const r = hits.get(k);

    if (!r || t - r.t > 60000) {
      hits.set(k, { t, n: 1 });
      if (hits.size > 5000) {
        for (const [kk, v] of hits) {
          if (t - v.t > 60000) hits.delete(kk);
        }
      }
      return false;
    }

    r.n++;
    return r.n > max;
  };

  const seenBump = new Map(), seenCache = new Map(); let seenPauseUntil = 0;
  const guard = (method, handler, { needAuth = false, name = 'x', limit = 60, skipSession = null } = {}) =>
    async (req, res) => {
      if (!cors(req, res)) return send(res, 403, { error: 'Origin not allowed.' });
      if (req.method === 'OPTIONS') {
        res.statusCode = 204;
        return res.end();
      }
      if (req.method !== method) return send(res, 405, { error: 'Method not allowed.' });
      if (limited(req, name, limit)) return send(res, 429, { error: 'Too many requests.' });

      const b = method === 'POST' ? body(req) : {};
      if (b === null) return send(res, 400, { error: 'Invalid JSON.' });

      // Public routes never wait on the database for an identity: the plain RPC relay skips it, other public routes give it 3 s then continue as anonymous
      // (a database that is refusing requests used to hold these for ~10 s).
      const authP = () => authenticate(req, { skipSession: typeof skipSession === 'function' && !!skipSession(b) });
      const user = needAuth
        ? await authP()
        : (name === 'rpc' || name === 'hl-info' ? null : await Promise.race([authP().catch(() => null), new Promise(r => { const h = setTimeout(() => r(null), 3000); if (h && h.unref) h.unref(); })]));
      if (needAuth && !user) {
        return send(res, 401, { error: 'Sign in required.', ...(req.sessionDenied ? { code: req.sessionDenied } : {}) });
      }
      // Maintenance mode (appConfig/maintenance): everything except /api/account and /api/support-* answers 503 until it is switched off in the admin.
      if (db && name !== 'account' && name !== 'vault-tick' && !/^(support-|admin$)/.test(name)) {
        const mt = await appConfig('maintenance');
        if (mt && mt.on) return send(res, 503, { ok: false, error: 'maintenance', message: mt.message || 'Saturn is being updated. Back shortly.' });
      }
      // r713 feature switches from the admin (appConfig/features): routes of a switched-off part of Saturn answer 503 feature_off.
      if (db && FEATURE_OF_ROUTE[name]) {
        const fe = featuresOf(await appConfig('features'));
        if (!fe[FEATURE_OF_ROUTE[name]]) return send(res, 503, { ok: false, error: 'feature_off', feature: FEATURE_OF_ROUTE[name], message: 'This part of Saturn is switched off for now.' });
      }
      // A restricted account cannot post, chat, follow or edit its profile (record is in moderation/{uid}; lifted from the admin).
      if (user?.moderation?.status === 'restricted' && RESTRICTED_ROUTES.has(name)) {
        return send(res, 403, { ok: false, error: 'account_restricted', moderation: user.moderation });
      }
      // A banned account may call only /api/account so the signed-in user can see the ban notice.
      if (user?.moderation?.status === 'banned' && name !== 'account') {
        return send(res, 403, { ok: false, error: 'account_banned', moderation: user.moderation });
      }

      // r727: any signed-in request counts as activity; lastSeen is refreshed at most every 5 minutes per user (best effort, never blocks)
      if (user && user.uid && db && name !== 'admin' && name !== 'owner') { const t = now(), prev = seenBump.get(user.uid) || 0; if (t - prev > 300000) { seenBump.set(user.uid, t); if (seenBump.size > 5000) seenBump.clear(); if (t < seenPauseUntil) { /* database over quota: skip */ } else { seenCache.set(user.uid, { at: t, v: Math.floor(t / 60000) * 60000 }); Promise.resolve(store.set('users/' + user.uid, { lastSeen: t }, true)).catch(e => { if (/RESOURCE_EXHAUSTED|quota/i.test(String(e && e.message))) seenPauseUntil = t + 30 * 60000; }); } } }
      // moderation changes made from the admin take effect at once on this instance
      if (name === 'admin' || name === 'owner' || name === 'report') modCache.clear();
      try { return await handler(req, res, user, b); }
      finally { if (name === 'admin' || name === 'owner') modCache.clear(); }
    };
  const communityRoute = (fn, name) =>
    guard('POST', async (req, res, user, b) => {
      if (!community) {
        return send(res, 503, {
          ok: false,
          error: 'community_unavailable'
        });
      }
      const r = await community[fn](req, b);
      return send(res, r.status, r.body);
    }, { needAuth: true, name, limit: 30 });

  const chatRoute = (fn, name, limit = 60) =>
    guard('POST', async (req, res, user, b) => {
      if (!chat) return send(res, 503, { ok: false, error: 'chat_unavailable' });
      const r = await chat[fn](req, b);
      return send(res, r.status, r.body);
    }, { needAuth: true, name, limit });

  const chatEligibility = chatRoute('eligibility', 'chat-eligibility');
  const chatOpen = chatRoute('open', 'chat-open', 30);
  const chatSend = chatRoute('send', 'chat-send', 60);
  const chatHistory = chatRoute('history', 'chat-history');
  const chatList = chatRoute('list', 'chat-list');
  const chatRead = chatRoute('read', 'chat-read');
  const chatPresence = chatRoute('presence', 'chat-presence', 120);
  const chatPresenceList = chatRoute('presenceList', 'chat-presence-list', 60);
  const chatVoice = chatRoute('voice', 'chat-voice', 90);
  const chatImage = chatRoute('image', 'chat-image', 90);
  const chatVideo = chatRoute('video', 'chat-video', 60);
  const chatGroupCreate = chatRoute('groupCreate', 'chat-group-create', 10);
  const chatGroupInfo = chatRoute('groupInfo', 'chat-group-info');
  const chatGroupLeave = chatRoute('groupLeave', 'chat-group-leave', 20);
  const chatChannelCreate = chatRoute('channelCreate', 'chat-channel-create', 10);
  const chatChannelInfo = chatRoute('channelInfo', 'chat-channel-info');
  const chatChannelJoin = chatRoute('channelJoin', 'chat-channel-join', 30);
  const chatGroupAdd = chatRoute('groupAdd', 'chat-group-add', 20);
  const chatGroupEdit = chatRoute('groupEdit', 'chat-group-edit', 20);
  const chatGroupPhoto = chatRoute('groupPhoto', 'chat-group-photo', 120);
  const chatChannelFollowers = chatRoute('channelFollowers', 'chat-channel-followers', 60);
  const chatMemberRemove = chatRoute('memberRemove', 'chat-member-remove', 30);
  const chatAdminSet = chatRoute('adminSet', 'chat-admin-set', 30);
  const chatAdminList = chatRoute('adminList', 'chat-admin-list', 60);
  const chatLinkCheck = chatRoute('linkCheck', 'chat-link-check', 120);
  const chatLinkSet = chatRoute('linkSet', 'chat-link-set', 20);
  const chatLinkResolve = chatRoute('linkResolve', 'chat-link-resolve', 60);
  const chatLinkJoin = chatRoute('linkJoin', 'chat-link-join', 30);
  const chatChannelEdit = chatRoute('channelEdit', 'chat-channel-edit', 20);
  const chatChannelPhoto = chatRoute('channelPhoto', 'chat-channel-photo', 120);

  // ---- Authenticated customer support tickets.
  const supportRoute = (fn, name, limit = 30) =>
    guard('POST', async (req, res, user, b) => {
      if (!support) return send(res, 503, { ok: false, error: 'support_unavailable' });
      const r = await support[fn](user, b);
      return send(res, r.status, r.body);
    }, { needAuth: true, name, limit });

  const supportOpen = supportRoute('open', 'support-open', 5);
  const supportList = supportRoute('list', 'support-list');
  const supportHistory = supportRoute('history', 'support-history');
  const supportSend = supportRoute('send', 'support-send', 20);
  // r721 POST /api/support-ai — Saturn AI first reply in Live chat (lib/support-ai.js)
  const supportAiSvc = db ? createSupportAi({ db, env, now }) : null;
  const supportAi = guard('POST', async (req, res, user, b) => {
    if (!supportAiSvc) return send(res, 503, { ok: false, error: 'support_unavailable' });
    const r = await supportAiSvc.reply(user, b, req);
    return send(res, r.status, r.body);
  }, { needAuth: true, name: 'support-ai', limit: 20 });

  const communityLatest = guard('POST', async (req, res, user, b) => {
    if (!community) return send(res, 503, { ok: false, error: 'community_unavailable' });
    const r = await community.latest(b);
    res.setHeader('cache-control', 'public, max-age=0, s-maxage=5, stale-while-revalidate=20');
    return send(res, r.status, r.body);
  }, { needAuth: false, name: 'community-latest', limit: 60 });
  const communityPost = communityRoute('post', 'community-post');
  const communityDelete = communityRoute('remove', 'community-delete');
  
  // POST /api/settings — one authenticated endpoint, action-based (lib/settings.js):
  //   get | save                                  allow-listed preferences (userSettings/{uid})
  //   session-register|list|revoke|revoke-others|end   server-side sessions, enforced in authenticate()
  //   blocks-list | block | unblock               persistent blocked traders (enforced in search/profile/follow/chat/notifications)
  //   report                                      problem reports (stored; success only after the write)
  //   delete-account                              re-authenticated deletion of Saturn data (never touches wallets or on-chain assets)
  const settings = guard('POST', async (req, res, user, b) => {
    const r = await settingsSvc.handle(req, user, b, { limited });
    return send(res, r.status, r.body);
  }, { needAuth: true, name: 'settings', limit: 60, skipSession: b => b && b.action === 'session-register' });

  // POST /api/admin — Saturn admin dashboard (lib/admin.js). Verified token only (no Saturn session header), owner/role checked server-side.
  const adminProbes = {
    rpc: typeof rpc.getHealth === 'function' ? () => rpc.getHealth() : null,
    ws: env.RENDER_HEALTH_URL ? async () => {
      const ctl = new AbortController(), tm = setTimeout(() => ctl.abort(), 4000);
      try { const r = await fetch(env.RENDER_HEALTH_URL, { signal: ctl.signal }); if (!r.ok) throw new Error('http_' + r.status); } finally { clearTimeout(tm); }
    } : null
  };
  adminProbes.perps = env.PERPS_HEALTH_URL ? async () => {
    const ctl = new AbortController(), tm = setTimeout(() => ctl.abort(), 5000);
    try {
      const r = await fetch(env.PERPS_HEALTH_URL, { signal: ctl.signal });
      let j = null; try { j = await r.json(); } catch { /* not JSON */ }
      if (!r.ok) throw new Error('http_' + r.status + (j && j.ok === false ? '_database_or_not_ready' : ''));
      if (j && j.ok === false) throw new Error('database_or_not_ready');
      return { note: 'Perps server and its database answered.' };
    } finally { clearTimeout(tm); }
  } : null;
  const adminSvc = db ? createAdmin({ db, isOwner, now, env, probes: adminProbes }) : null;
  const admin = guard('POST', async (req, res, user, b) => {
    if (!adminSvc) return send(res, 503, { ok: false, error: 'admin_unavailable' });
    const r = await adminSvc.handle(req, user, b, { limited });
    return send(res, r.status, r.body);
  }, { needAuth: true, name: 'admin', limit: 120, skipSession: () => true });

  // POST /api/report — targeted user reports (token / user / community message) with optional image evidence.
  const reportsSvc = db ? createReports({ db, store, now }) : null;
  const reportSubmit = guard('POST', async (req, res, user, b) => {
    if (!reportsSvc) return send(res, 503, { ok: false, error: 'reports_unavailable' });
    const r = await reportsSvc.submit(user, b);
    return send(res, r.status, r.body);
  }, { needAuth: true, name: 'report', limit: 10 });

  // POST /api/account — upsert the authenticated user's account document.
  const account = guard('POST', async (req, res, user) => {
    const ex = await store.get('users/' + user.uid);

    const rec = {
      uid: user.uid,
      provider: user.provider || 'firebase',
      email: user.email || null,
      name: user.name || null,
      lastSeen: now(),
      ...(ex ? {} : { createdAt: now(), wallets: [] })
    };

    await store.set('users/' + user.uid, rec, true);

    if (!ex) {
      await store.create('events/signup_' + user.uid, {
        type: 'signup',
        uid: user.uid,
        recordedAt: now()
      });
      await store.create('notifications/welcome_' + user.uid, {
        uid: user.uid, type: 'welcome', ts: now(), read: false
      });
    }

    const u = await store.get('users/' + user.uid);
    const linked = !!(
      await store.get(
        'identityLinks/' + (user.provider === 'privy' ? user.uid : 'fb_' + user.uid)
      )
    );

    return send(res, 200, {
      ok: true,
      uid: user.uid,
      wallets: u.wallets || [],
      identityLinked: linked,
      moderation: user.moderation || { status: 'none', reason: null, since: null },
      access: user.moderation?.status === 'banned' ? 'banned' : 'active',
      announcement: await (async () => { const a = await appConfig('announcement'); return a && a.active && a.text ? { id: a.id || null, text: a.text, level: a.level === 'warn' ? 'warn' : 'info' } : null; })(),
      maintenance: await (async () => { const m = await appConfig('maintenance'); return m && m.on ? { on: true, message: m.message || '' } : null; })(),
      features: featuresOf(await appConfig('features')), hiddenTokens: hiddenOf(await appConfig('hiddenTokens')).map(x => x.addr)
    });
  }, { needAuth: true, name: 'account', limit: 30 });

  // POST /api/link-wallet
  const linkWallet = guard('POST', async (req, res, user, b) => {
    const { wallet, message, signature } = b;

    if (
      !ADDR_RE.test(wallet || '') ||
      typeof message !== 'string' ||
      typeof signature !== 'string'
    ) {
      return send(res, 400, { error: 'Invalid request.' });
    }

    const m = /^Saturn wallet link\nuid:(.+)\nwallet:(.+)\nissued:(\d+)$/.exec(message);

    if (!m || m[1] !== user.uid || m[2] !== wallet) {
      return send(res, 400, { error: 'Message does not match this account and wallet.' });
    }

    if (Math.abs(now() - Number(m[3])) > 10 * 60 * 1000) {
      return send(res, 400, { error: 'Link message expired. Try again.' });
    }

    const pub = b58dec(wallet);
    const sig = Buffer.from(signature, 'base64');

    if (
      !pub ||
      pub.length !== 32 ||
      sig.length !== 64 ||
      !verifyEd25519(pub, Buffer.from(message, 'utf8'), sig)
    ) {
      return send(res, 400, { error: 'Wallet signature is invalid.' });
    }

    const created = await store.create('walletLinks/' + wallet, {
      uid: user.uid,
      linkedAt: now()
    });

    if (!created) {
      const ex = await store.get('walletLinks/' + wallet);
      if (!ex || ex.uid !== user.uid) {
        return send(res, 409, {
          error: 'This wallet is already linked to another account.'
        });
      }
    }

    const u = (await store.get('users/' + user.uid)) || {};
    const wallets = [...new Set([...(u.wallets || []), wallet])];

    await store.set('users/' + user.uid, {
      uid: user.uid,
      email: user.email || null,
      wallets,
      updatedAt: now()
    }, true);

    if (created) {
      await store.create('events/link_' + wallet, {
        type: 'wallet_link',
        uid: user.uid,
        wallet,
        recordedAt: now()
      });
    }

    return send(res, 200, { ok: true, wallets });
  }, { needAuth: true, name: 'link', limit: 10 });

  // POST /api/link-identity
  const linkIdentity = guard('POST', async (req, res, user, b) => {
    if (user.provider !== 'privy') {
      return send(res, 403, { error: 'Sign in with your new account first.' });
    }

    const tok = b.firebaseIdToken;

    if (
      typeof tok !== 'string' ||
      tok.length < 20 ||
      peekIssuer(tok) === 'privy.io'
    ) {
      return send(res, 400, { error: 'Invalid request.' });
    }

    let d;

    try {
      d = await auth.verifyIdToken(tok, true);
    } catch {
      return send(res, 401, {
        error: 'Your previous account could not be verified.'
      });
    }

    if (!d || typeof d.uid !== 'string' || d.uid.startsWith('did:privy:')) {
      return send(res, 401, {
        error: 'Your previous account could not be verified.'
      });
    }

    if (
      typeof d.auth_time !== 'number' ||
      Math.abs(now() / 1000 - d.auth_time) > 300
    ) {
      return send(res, 401, {
        error: 'Please sign in to your previous account again, then retry.'
      });
    }

    const pair = await store.createPair(
      'identityLinks/fb_' + d.uid,
      {
        privy: user.uid,
        firebaseUid: d.uid,
        linkedAt: now()
      },
      'identityLinks/' + user.uid,
      {
        privy: user.uid,
        firebaseUid: d.uid,
        email: d.email || null,
        linkedAt: now()
      }
    );

    if (!pair.created) {
      if (
        pair.a &&
        pair.b &&
        pair.b.firebaseUid === d.uid &&
        pair.a.privy === user.uid
      ) {
        return send(res, 200, { ok: true, duplicate: true });
      }

      return send(res, 409, {
        error: 'One of these accounts is already linked to a different account.'
      });
    }

    await store.set('users/' + user.uid, {
      uid: user.uid,
      provider: 'privy',
      linkedFirebaseUid: d.uid,
      updatedAt: now()
    }, true);

    await store.create('events/idlink_' + user.uid, {
      type: 'identity_link',
      privy: user.uid,
      firebaseUid: d.uid,
      recordedAt: now()
    });

    return send(res, 200, { ok: true });
  }, { needAuth: true, name: 'idlink', limit: 5 });

  // ---- Rewards foundation. Monetary claims remain disabled until an audited
  // on-chain source and payout adapter are configured. Never infer balances
  // from trade volume or client-provided values.
  // My referral code (created once), how many people I referred and what that has earned so far (counted from verified fees AFTER each referral was applied).
  async function referralSummary(uid, wallet, R) {
    try {
      let code = codeFor(uid, 8);
      if (!(await store.create('refCodes/' + code, { uid, wallet, createdAt: now() }))) {
        const ex = await store.get('refCodes/' + code);
        if (!ex || ex.uid !== uid) { code = codeFor(uid, 10); await store.create('refCodes/' + code, { uid, wallet, createdAt: now() }); }
      }
      const mine = await store.get('referrals/' + uid);
      const rs = await db.collection('referrals').where('referrerUid', '==', uid).limit(200).get();
      let earned = 0n, trades = 0;
      for (const d of rs.docs.slice(0, 50)) {
        const r = d.data() || {}, ru = await store.get('users/' + d.id);
        for (const w of ((ru && ru.wallets) || []).slice(0, 3)) {
          const ev = await db.collection('events').where('wallet', '==', w).limit(500).get();
          const a = accrue(ev.docs.map(x => x.data()), R, 'referral', Number(r.at) || 0);
          earned += BigInt(a.earned); trades += a.trades;
        }
      }
      return { available: true, code, referred: rs.size, earned: earned.toString(), trades, rateBps: R.referralBps, referredBy: !!mine };
    } catch { return { available: false, code: null, referred: 0, earned: '0', trades: 0, rateBps: R.referralBps, referredBy: false }; }
  }
  // ---- cashback payout ledger: one doc per wallet (paid total + at most one in-flight payout) and one doc per UTC day (global cap) ----
  const CB_MIN = 1_000_000n, CB_MAX = 500_000_000n, CB_RESERVE = 10_000_000n;
  const dayKey = () => new Date(now()).toISOString().slice(0, 10);
  const dailyCap = () => { try { const v = BigInt(env.SATURN_CASHBACK_DAILY_CAP_LAMPORTS ?? '2000000000'); return v > 0n ? v : 2_000_000_000n; } catch { return 2_000_000_000n; } };
  async function reserveCashback(wallet, key, earned) {
    return db.runTransaction(async t => {
      const lr = db.doc('cashbackLedger/' + wallet), dr = db.doc('cashbackDaily/' + dayKey());
      const [ls, ds] = await Promise.all([t.get(lr), t.get(dr)]);
      const L = ls.exists ? ls.data() : {}, D = ds.exists ? ds.data() : {};
      if (L.pending) return { status: 'busy' };
      const paid = big(L.paid), avail = earned - paid;
      let amount = avail > CB_MAX ? CB_MAX : avail;
      if (amount < CB_MIN) return { status: 'nothing_to_claim' };
      const day = big(D.total);
      if (day + amount > dailyCap()) return { status: 'daily_cap_reached' };
      t.set(lr, { ...L, paid: paid.toString(), pending: { key, lamports: amount.toString(), at: now() } });
      t.set(dr, { total: (day + amount).toString() });
      return { status: 'ok', lamports: amount };
    });
  }
  async function releaseCashback(wallet, lamports) {
    await db.runTransaction(async t => {
      const lr = db.doc('cashbackLedger/' + wallet), dr = db.doc('cashbackDaily/' + dayKey());
      const [ls, ds] = await Promise.all([t.get(lr), t.get(dr)]);
      if (!ls.exists || !ls.data().pending) return;
      const D = ds.exists ? ds.data() : {};
      t.set(lr, { ...ls.data(), pending: null });
      const back = big(D.total) - big(lamports);
      t.set(dr, { total: (back > 0n ? back : 0n).toString() });
    });
  }
  async function finalizeCashback(wallet, key, lamports, sig) {
    await db.runTransaction(async t => {
      const lr = db.doc('cashbackLedger/' + wallet), cr = db.doc('cashbackClaims/' + wallet + '_' + key);
      const ls = await t.get(lr);
      const L = ls.exists ? ls.data() : {};
      if (!L.pending || L.pending.sig !== sig) return;
      t.set(lr, { ...L, paid: (big(L.paid) + big(lamports)).toString(), pending: null, claims: (L.claims || 0) + 1 });
      t.set(cr, { status: 'paid', wallet, lamports: lamports.toString(), sig, at: now() });
    });
  }
  // Decide what happened to an older in-flight payout. settled=true means the wallet may claim again.
  async function settlePending(wallet, pr) {
    const L = (await store.get('cashbackLedger/' + wallet)) || {};
    const p = L.pending;
    if (!p) return { settled: true };
    if (p.sig) {
      const st = await pr.status(p.sig);
      if (st === 'confirmed') { await finalizeCashback(wallet, p.key, big(p.lamports), p.sig); return { settled: true, paid: big(L.paid) + big(p.lamports) }; }
      if (st === 'failed' || now() - Number(p.at || 0) > 180000) { await releaseCashback(wallet, big(p.lamports)); return { settled: true }; }
      return { settled: false };
    }
    if (now() - Number(p.at || 0) > 120000) { await releaseCashback(wallet, big(p.lamports)); return { settled: true }; }
    return { settled: false };
  }
  const rewards = guard('POST', async (req, res, user, b) => {
    const action = String(b.action || '');
    const wallet = String(b.wallet || '');
    if (!ADDR_RE.test(wallet)) return send(res, 400, { ok: false, error: 'invalid_wallet' });

    const link = await store.get('walletLinks/' + wallet);
    if (!link || link.uid !== user.uid) {
      return send(res, 403, { ok: false, error: 'wallet_not_linked' });
    }

    if (action === 'summary') {
      // Empty ledger is intentional until source-specific, verified reward
      // ingestion is implemented. Existing events are NOT themselves proof
      // of a payable creator/cashback amount.
      // Cashback and referral earnings are COUNTED from on-chain-verified fee records (lib/cashback.js); nothing is payable until payouts are enabled.
      const R = rates(env);
      let cb = { earned: '0', fees: '0', volume: '0', trades: 0 }, cbSource = 'accruing';
      try {
        const snap = await db.collection('events').where('wallet', '==', wallet).limit(2000).get();
        cb = accrue(snap.docs.map(d => d.data()), R, 'cashback');
      } catch { cbSource = 'unavailable'; }
      const referral = await referralSummary(user.uid, wallet, R);
      // Launches this wallet has registered for creator rewards. Fee earnings are not connected yet, so they are listed with zero earned
      // (never invented); the point is that a registered token stops showing "not registered" and its Register button.
      let creatorTokens = [];
      try {
        const rs = await db.collection('rewardsLaunches').where('wallet', '==', wallet).limit(200).get();
        creatorTokens = rs.docs.map(d => d.data()).filter(x => x && ADDR_RE.test(x.mint || ''))
          .map(x => ({ mint: x.mint, status: x.status || 'registered', trades: 0, volumeLamports: '0', earnedLamports: '0', claimableLamports: '0' }));
      } catch { creatorTokens = []; }
      const led = (await store.get('cashbackLedger/' + wallet)) || {};
      let paid = big(led.paid), pendingL = 0n, claim = null;
      const pr = getPayer();
      if (led.pending && pr) { try { const o = await settlePending(wallet, pr); if (o.paid !== undefined) paid = o.paid; } catch {} }
      const led2 = (await store.get('cashbackLedger/' + wallet)) || {};
      paid = big(led2.paid);
      if (led2.pending) { pendingL = big(led2.pending.lamports); claim = { status: led2.pending.sig ? 'sending' : 'reserved', lamports: String(led2.pending.lamports) }; }
      const earnedL = big(cb.earned);
      const claimable = pr ? (earnedL - paid - pendingL > 0n ? earnedL - paid - pendingL : 0n) : 0n;
      return send(res, 200, {
        ok: true,
        wallet,
        cashback: { earned: cb.earned, claimed: paid.toString(), claimable: claimable.toString(), pending: pendingL.toString(), trades: cb.trades, volume: cb.volume, rateBps: R.cashbackBps },
        referral,
        creator: { earned: '0', claimable: '0', tokens: creatorTokens },
        total: { claimable: claimable.toString() },
        ...(claim ? { claim } : {}),
        config: { minClaimLamports: String(CB_MIN), payoutsEnabled: !!pr, feeBps: R.feeBps, cashbackBps: R.cashbackBps, referralBps: R.referralBps },
        sources: { traderCashback: cbSource, referrals: referral.available ? 'accruing' : 'unavailable', pumpCreatorFees: 'not_connected', recovery: 'not_connected' }
      });
    }

    if (action === 'referral-apply') {
      let code = normCode(b.code), owner = null, shaped = CODE_RE.test(code);
      if (shaped) owner = await store.get('refCodes/' + code);
      if (!owner || !owner.uid) { // the invite ID can also be the referrer's trader username
        const un = normalizeUsername(String(b.code || ''));
        if (!usernameError(un)) {
          shaped = true;
          const c = await store.get('usernames/' + un), pf = c && c.wallet ? await store.get('profiles/' + c.wallet) : null;
          if (pf && pf.uid) { owner = { uid: pf.uid, wallet: c.wallet }; code = un; }
        }
      }
      if (!shaped) return send(res, 400, { ok: false, error: 'invalid_code' });
      if (!owner || !owner.uid) return send(res, 404, { ok: false, error: 'code_not_found' });
      if (owner.uid === user.uid || owner.wallet === wallet) return send(res, 400, { ok: false, error: 'cannot_refer_self' });
      if (await store.get('referrals/' + user.uid)) return send(res, 409, { ok: false, error: 'already_referred' });
      const back = await store.get('referrals/' + owner.uid);
      if (back && back.referrerUid === user.uid) return send(res, 400, { ok: false, error: 'invalid_code' });
      const made = await store.create('referrals/' + user.uid, { referrerUid: owner.uid, referrerWallet: owner.wallet || null, code, wallet, at: now() });
      if (!made) return send(res, 409, { ok: false, error: 'already_referred' });
      return send(res, 200, { ok: true, applied: true });
    }

    if (action === 'claim') {
      if (!featuresOf(await appConfig('features')).cashbackClaims) return send(res, 503, { ok: false, error: 'claims_paused', message: 'Cashback claims are paused for now.' });
      const pr = getPayer();
      if (!pr) return send(res, 503, { ok: false, error: 'payouts_disabled' });
      const kind = String(b.kind || 'cashback'), key = String(b.key || '');
      if (!['cashback', 'all'].includes(kind)) return send(res, 400, { ok: false, error: 'nothing_to_claim' });
      if (!/^[A-Za-z0-9_-]{16,64}$/.test(key)) return send(res, 400, { ok: false, error: 'invalid_key' });
      const prior = await store.get('cashbackClaims/' + wallet + '_' + key);
      if (prior && prior.status === 'paid') return send(res, 200, { ok: true, claim: { status: 'paid', lamports: String(prior.lamports), signature: prior.sig } });
      let earned = 0n;
      try {
        const snap = await db.collection('events').where('wallet', '==', wallet).limit(2000).get();
        earned = big(accrue(snap.docs.map(d => d.data()), rates(env), 'cashback').earned);
      } catch { return send(res, 503, { ok: false, error: 'payout_unavailable' }); }
      let r = await reserveCashback(wallet, key, earned);
      if (r.status === 'busy') {
        let o; try { o = await settlePending(wallet, pr); } catch { o = { settled: false }; }
        if (!o.settled) return send(res, 409, { ok: false, error: 'claim_in_progress' });
        r = await reserveCashback(wallet, key, earned);
      }
      if (r.status === 'busy') return send(res, 409, { ok: false, error: 'claim_in_progress' });
      if (r.status !== 'ok') return send(res, r.status === 'daily_cap_reached' ? 429 : 400, { ok: false, error: r.status });
      const lamports = r.lamports;
      try {
        const bal = await pr.balance();
        if (bal < lamports + CB_RESERVE) { await releaseCashback(wallet, lamports); return send(res, 503, { ok: false, error: 'treasury_insufficient' }); }
        const tx = await pr.prepare(wallet, lamports);
        await store.set('cashbackLedger/' + wallet, { pending: { key, lamports: lamports.toString(), at: now(), sig: tx.signature } }, true);
        try { await tx.send(); } catch { await releaseCashback(wallet, lamports); return send(res, 502, { ok: false, error: 'payout_unavailable' }); }
        for (let i = 0; i < 12; i++) {
          const st = await pr.status(tx.signature);
          if (st === 'confirmed') { await finalizeCashback(wallet, key, lamports, tx.signature); return send(res, 200, { ok: true, claim: { status: 'paid', lamports: lamports.toString(), signature: tx.signature } }); }
          if (st === 'failed') { await releaseCashback(wallet, lamports); return send(res, 502, { ok: false, error: 'tx_failed' }); }
          await new Promise(r2 => setTimeout(r2, 1500));
        }
        return send(res, 202, { ok: true, claim: { status: 'sending', lamports: lamports.toString(), signature: tx.signature } });
      } catch {
        // Anything unexpected before the transaction was handed to the network: free the reservation.
        const cur = await store.get('cashbackLedger/' + wallet);
        if (cur && cur.pending && !cur.pending.sig) await releaseCashback(wallet, lamports);
        return send(res, 502, { ok: false, error: 'payout_unavailable' });
      }
    }

    if (action === 'register-launch') {
      const { mint, sig, kind } = b;
      if (!ADDR_RE.test(mint || '') || !SIG_RE.test(sig || '')) {
        return send(res, 400, { ok: false, error: 'invalid_launch' });
      }
      const event = await store.get('events/' + sig);
      if (!event) return send(res, 202, { ok: false, error: 'pending' });
      if (event.type !== 'launch' || event.wallet !== wallet || event.mint !== mint) {
        return send(res, 403, { ok: false, error: 'launch_mismatch' });
      }
      const path = 'rewardsLaunches/' + mint;
      const prior = await store.get(path);
      if (prior && prior.wallet !== wallet) {
        return send(res, 409, { ok: false, error: 'mint_already_registered' });
      }
      const record = {
        wallet, uid: user.uid, mint, signature: sig,
        launchKind: event.launchKind || (kind === 'PUMP_LAUNCH' ? 'PUMP_LAUNCH' : 'SATURN_NATIVE'),
        status: 'registered_pending_source_verification',
        creatorShareBps: 8000,
        saturnShareBps: 2000,
        feeShareAuthorized: false,
        createdAt: prior?.createdAt || now(),
        updatedAt: now()
      };
      await store.set(path, record, true);
      return send(res, 200, { ok: true, registered: true, status: record.status, feeShareConfigured: false });
    }

    return send(res, 400, { ok: false, error: 'invalid_action' });
  }, { needAuth: true, name: 'rewards', limit: 30 });

  // POST /api/events
  function analyse(tx, wallet, mint) {
    const keys = (tx.transaction?.message?.accountKeys || []).map(k =>
      typeof k === 'string'
        ? { pubkey: k, signer: false }
        : k
    );

    const pre = tx.meta.preBalances;
    const post = tx.meta.postBalances;

    const wi = keys.findIndex(k => k.pubkey === wallet);
    const ti = treasury ? keys.findIndex(k => k.pubkey === treasury) : -1;

    const tok = (arr, owner, m) =>
      (arr || [])
        .filter(b => b.owner === owner && (!m || b.mint === m))
        .reduce((x, b) => x + big(b.uiTokenAmount?.amount), 0n);

    const tre = {};

    if (treasury) {
      for (const b of [
        ...(tx.meta.postTokenBalances || []),
        ...(tx.meta.preTokenBalances || [])
      ]) {
        if (b.owner === treasury) {
          tre[b.mint] ??= (
            tok(tx.meta.postTokenBalances, treasury, b.mint) -
            tok(tx.meta.preTokenBalances, treasury, b.mint)
          ).toString();
        }
      }
    }

    return {
      feePayer: keys[0]?.pubkey,
      walletSigned: wi >= 0 && keys[wi].signer === true,
      hasMint: !!mint && keys.some(k => k.pubkey === mint),
      tokenDelta: mint
        ? (
            tok(tx.meta.postTokenBalances, wallet, mint) -
            tok(tx.meta.preTokenBalances, wallet, mint)
          ).toString()
        : '0',
      solDelta: wi >= 0
        ? (big(post[wi]) - big(pre[wi])).toString()
        : '0',
      txFee: String(tx.meta.fee ?? 0),
      treasuryLamportsDelta: ti >= 0
        ? (big(post[ti]) - big(pre[ti])).toString()
        : '0',
      treasuryTokenDeltas: tre,
      feeVerified:
        (ti >= 0 && big(post[ti]) - big(pre[ti]) > 0n) ||
        Object.values(tre).some(v => big(v) > 0n),
      blockTime: tx.blockTime ? tx.blockTime * 1000 : null
    };
  }

  const events = guard('POST', async (req, res, user, b) => {
    const { type, sig, wallet, mint, side, kind } = b;

    if (
      !['trade', 'launch'].includes(type) ||
      !SIG_RE.test(sig || '') ||
      !ADDR_RE.test(wallet || '') ||
      !ADDR_RE.test(mint || '')
    ) {
      return send(res, 400, { error: 'Invalid event.' });
    }

    if (type === 'trade' && !['buy', 'sell'].includes(side)) {
      return send(res, 400, { error: 'Invalid side.' });
    }

    if (await store.get('events/' + sig)) {
      return send(res, 200, { ok: true, duplicate: true });
    }

    let tx;

    try {
      tx = await rpc.getTransaction(sig);
    } catch {
      return send(res, 502, { error: 'RPC unavailable.' });
    }

    if (!tx) {
      return send(res, 202, { ok: false, status: 'pending' });
    }

    if (tx.meta?.err) {
      const ok = (tx.transaction?.message?.accountKeys || []).some(
        k => (k.pubkey || k) === wallet && k.signer !== false
      );

      if (ok) {
        await store.create('errors/' + sig, {
          type: 'tx_failed',
          sig,
          wallet,
          mint,
          error: JSON.stringify(tx.meta.err).slice(0, 300),
          recordedAt: now()
        });
      }

      return send(res, 200, {
        ok: false,
        status: 'failed_on_chain'
      });
    }

    const a = analyse(tx, wallet, mint);

    if (a.feePayer !== wallet || !a.walletSigned) {
      return send(res, 422, {
        error: 'Wallet did not sign this transaction.'
      });
    }

    if (
      type === 'trade' &&
      (
        (side === 'buy' && big(a.tokenDelta) <= 0n) ||
        (side === 'sell' && big(a.tokenDelta) >= 0n)
      )
    ) {
      return send(res, 422, {
        error: 'Token movement does not match the side.'
      });
    }

    if (type === 'launch' && !a.hasMint) {
      return send(res, 422, {
        error: 'Mint is not part of this transaction.'
      });
    }

    let uid = null;

    if (user) {
      const l = await store.get('walletLinks/' + wallet);
      if (l && l.uid === user.uid) uid = user.uid;
    }

    const rec = {
      type,
      sig,
      wallet,
      mint,
      ...(type === 'trade'
        ? { side }
        : {
            launchKind:
              kind === 'PUMP_LAUNCH'
                ? 'PUMP_LAUNCH'
                : 'SATURN_NATIVE'
          }),
      ...a,
      uid,
      recordedAt: now()
    };

    delete rec.feePayer;
    delete rec.walletSigned;
    delete rec.hasMint;

    const created = await store.create('events/' + sig, rec);
    // r718: a verified fee also wakes the Rewards vault (at most once every 15 min; the vault itself does nothing unless switched on)
    if (created && rec.feeVerified && vaultSvc && String(env.SATURN_VAULT_MOVES || '').toLowerCase() === 'on') { try { await Promise.race([vaultSvc.tick({ minGapMs: 15 * 60000 }), new Promise(r => setTimeout(r, 4000))]); } catch { /* the daily timer catches up */ } }

    // Notify only accounts whose linked wallets follow this trader. The event
    // is already verified against confirmed chain data before reaching here.
    if (created && type === 'trade' && typeof store.followersOf === 'function') {
      const followers = await store.followersOf(wallet, 500);
      const notified = new Set();
      const traderUid = ((await store.get('walletLinks/' + wallet)) || {}).uid || null;
      for (const follower of followers) {
        const link = await store.get('walletLinks/' + follower);
        if (!link || !link.uid || link.uid === uid || notified.has(link.uid)) continue;
        if (traderUid && await settingsSvc.blockedEitherWay(link.uid, traderUid)) continue;
        notified.add(link.uid);
        await store.create('notifications/trade_' + sig + '_' + link.uid, {
          uid: link.uid, type: 'trade', from: wallet, mint, side, ts: rec.blockTime || now(), read: false
        });
      }
    }

    return send(res, 200, {
      ok: true,
      duplicate: !created
    });
  }, { name: 'events', limit: 60 });

  // GET /api/owner?view=summary|events|users|errors — owner only.
  const owner = guard('GET', async (req, res, user) => {
    if (!isOwner(user)) {
      return send(res, 403, { error: 'Forbidden.' });
    }

    const q = new URL(req.url, 'http://x').searchParams;
    const view = q.get('view') || 'summary';
    const lim = Math.min(
      Math.max(Number(q.get('limit')) || 100, 1),
      500
    );

    if (view === 'events') {
      return send(res, 200, {
        events: await store.list('events', { limit: lim })
      });
    }

    if (view === 'users') {
      return send(res, 200, {
        users: await store.list('users', {
          limit: lim,
          orderBy: 'lastSeen'
        })
      });
    }

    if (view === 'errors') {
      return send(res, 200, {
        errors: await store.list('errors', { limit: lim })
      });
    }

    const ev = await store.list('events', { limit: 2000 });
    const us = await store.list('users', {
      limit: 2000,
      orderBy: 'lastSeen'
    });
    const er = await store.list('errors', { limit: 500 });
    const day = now() - 864e5;

    const tr = ev.filter(e => e.type === 'trade');
    const la = ev.filter(e => e.type === 'launch');

    const vol = a =>
      a.reduce(
        (s, e) =>
          s + (big(e.solDelta) < 0n
            ? -big(e.solDelta)
            : big(e.solDelta)),
        0n
      );

    const treTok = {};

    for (const e of tr) {
      for (const [m, d] of Object.entries(e.treasuryTokenDeltas || {})) {
        treTok[m] = (big(treTok[m]) + big(d)).toString();
      }
    }

    return send(res, 200, {
      summary: {
        note: 'Computed from the most recent recorded events (cap 2000). Volume = net SOL moved by the trader wallet per on-chain-verified trade (includes network fee/rent). "Fee-verified" trades are those where the Saturn treasury received value in the same transaction — use these for Saturn-attributed volume/revenue; other trades (e.g. Pump.fun-routed) are recorded but not fee-attributed.',
        users: us.length,
        linkedWallets: us.reduce(
          (s, u) => s + (u.wallets || []).length,
          0
        ),
        launches: la.length,
        trades: tr.length,
        buys: tr.filter(e => e.side === 'buy').length,
        sells: tr.filter(e => e.side === 'sell').length,
        volumeLamports: vol(tr).toString(),
        feeVerifiedTrades: tr.filter(e => e.feeVerified).length,
        feeVerifiedVolumeLamports: vol(
          tr.filter(e => e.feeVerified)
        ).toString(),
        treasuryLamportsReceived: tr.reduce(
          (s, e) => s + big(e.treasuryLamportsDelta),
          0n
        ).toString(),
        treasuryTokenDeltas: treTok,
        last24h: {
          trades: tr.filter(e => e.recordedAt >= day).length,
          launches: la.filter(e => e.recordedAt >= day).length,
          errors: er.filter(e => e.recordedAt >= day).length
        },
        errors: er.length
      }
    });
  }, { needAuth: true, name: 'owner', limit: 30 });

  // POST /api/owner?view=treasury-sweep — owner-only treasury sweep.
  const ownerSweep = guard('POST', async (req, res, user) => {
    if (!isOwner(user)) {
      return send(res, 403, { error: 'Forbidden.' });
    }

    const internalReq = {
      ...req,
      headers: {
        ...req.headers,
        authorization: `Bearer ${env.SATURN_ADMIN_SECRET || ''}`
      }
    };

    return treasurySweep(internalReq, res);
  }, { needAuth: true, name: 'treasury-sweep', limit: 5 });

  // ---- Privacy / block visibility (server-side; the browser's own hiding is never relied upon).
  // A profile is hidden from everyone except its owner when it is Private, and from either party of a block.
  const ownerOf = async (wallet, raw) => (raw && raw.uid) || ((await store.get('walletLinks/' + wallet)) || {}).uid || null;
  const hiddenFrom = async (viewer, ownerUid, cache) => {
    if (!ownerUid || (viewer && viewer.uid === ownerUid)) return false;
    let s = cache.get(ownerUid);
    if (!s) { s = await settingsSvc.getSettings(ownerUid); cache.set(ownerUid, s); }
    if (s.profileVisibility === 'private') return true;
    return !!viewer && await settingsSvc.blockedEitherWay(viewer.uid, ownerUid);
  };
  const visibleProfile = async (viewer, raw, cache) => (raw && !(await hiddenFrom(viewer, await ownerOf(raw.wallet, raw), cache))) ? raw : null;

  // ---- Public profile registry.
  // Ownership = the EXISTING walletLinks/{wallet} document
  // written only by /api/link-wallet after an ed25519 signature.

  // POST /api/profile-save
  const profileSave = guard('POST', async (req, res, user, b) => {
    const v = validateProfileInput(b);

    if (!v.ok) {
      return send(res, 400, {
        error: v.error,
        ...(v.field ? { field: v.field } : {})
      });
    }

    const p = v.value;
    const l = await store.get('walletLinks/' + p.wallet);

    if (!l || l.uid !== user.uid) {
      return send(res, 403, {
        error: 'Link this wallet to your account before publishing a profile.'
      });
    }

    if (!p.username && !p.displayName && !p.bio && !p.avatar) {
      await store.profileRemove(p.wallet);
      return send(res, 200, {
        ok: true,
        profile: null
      });
    }

    const r = await store.profileUpsert({
      ...p,
      nameLower: p.displayName.toLowerCase(),
      uid: user.uid,
      updatedAt: now()
    });

    if (r.conflict) {
      return send(res, 409, {
        error: 'That username is taken',
        field: 'username'
      });
    }

    return send(res, 200, {
      ok: true,
      profile: publicProfile(r.profile)
    });
  }, { needAuth: true, name: 'profile-save', limit: 20 });

  // POST /api/profile-get — Private profiles and blocked relationships look exactly like "no profile".
  // The response also carries the owner's public-display privacy flags; Saturn holds no balance/P&L values itself, so these tell
  // the app whether it may show them for this wallet (on-chain data stays public on-chain regardless).
  const profileGet = guard('POST', async (req, res, user, b) => {
    const cache = new Map();
    const reply = async (raw, wallet) => {
      const owner = await ownerOf(wallet, raw);
      const hidden = await hiddenFrom(user, owner, cache);
      let privacy = { showBalance: true, showPnl: true };
      if (owner) {
        const st = cache.get(owner) || await settingsSvc.getSettings(owner);
        privacy = hidden ? { showBalance: false, showPnl: false } : { showBalance: st.showBalance, showPnl: st.showPnl };
      }
      // r727: when the account last opened Saturn (minute precision), so profiles show real activity, not only the last on-chain trade
      let lastSeen = null;
      if (owner && !hidden) {   /* cached 2 min per instance so profile views don't add database reads */
        const hit = seenCache.get(owner);
        if (hit && now() - hit.at < 120000) lastSeen = hit.v;
        else { try { const u = await store.get('users/' + owner); const t = Number(u && u.lastSeen) || 0; lastSeen = t > 0 ? Math.floor(t / 60000) * 60000 : null; seenCache.set(owner, { at: now(), v: lastSeen }); if (seenCache.size > 5000) seenCache.clear(); } catch { /* unknown */ } }
      }
      return send(res, 200, { ok: true, profile: hidden ? null : publicProfile(raw), lastSeen: hidden ? null : lastSeen, privacy, member: !!owner });
    };

    if (b.wallet != null) {
      if (!isWallet(b.wallet)) {
        return send(res, 400, { error: 'Invalid wallet.' });
      }
      return reply(await store.get('profiles/' + b.wallet), b.wallet);
    }

    if (b.username != null) {
      const u = normalizeUsername(b.username);

      if (usernameError(u)) {
        return send(res, 200, {
          ok: true,
          profile: null
        });
      }

      const c = await store.get('usernames/' + u);
      if (!c) return send(res, 200, { ok: true, profile: null });
      return reply(await store.get('profiles/' + c.wallet), c.wallet);
    }

    return send(res, 400, {
      error: 'wallet or username required'
    });
  }, { name: 'profile-get', limit: 120 });

  // POST /api/profile-search
  const profileSearch = guard('POST', async (req, res, user, b) => {
    const raw = typeof b.q === 'string' ? b.q.trim() : '';

    const limit = Math.min(
      SEARCH_LIMIT,
      Math.max(
        1,
        Math.floor(Number(b.limit)) || SEARCH_LIMIT
      )
    );

    const cache = new Map();

    if (isWallet(raw)) {
      const p = publicProfile(
        await visibleProfile(user, await store.get('profiles/' + raw), cache)
      );

      return send(res, 200, {
        ok: true,
        items: p ? [p] : []
      });
    }

    const q = searchPrefix(raw);

    if (!q) {
      return send(res, 200, {
        ok: true,
        items: []
      });
    }

    const [a, n] = await Promise.all([
      store.prefix('profiles', 'username', q, limit * 2),
      store.prefix('profiles', 'nameLower', q, limit * 2)
    ]);

    const seen = new Set(), visible = [];
    for (const p of [...a, ...n]) {
      if (!p || seen.has(p.wallet)) continue;
      seen.add(p.wallet);
      if (await visibleProfile(user, p, cache)) visible.push(p);
    }

    return send(res, 200, {
      ok: true,
      items: rankProfiles(visible, q, limit)
    });
  }, { name: 'profile-search', limit: 60 });

  // POST /api/rpc
  const RPC_METHODS = new Set([
    'getAccountInfo',
    'getBalance',
    'getFeeForMessage',
    'getLatestBlockhash',
    'getMinimumBalanceForRentExemption',
    'getMultipleAccounts',
    'getProgramAccounts',
    'getSignatureStatuses',
    'getSignaturesForAddress',
    'getSlot',
    'getTokenAccountBalance',
    'getTokenAccountsByOwner',
    'getTokenLargestAccounts',
    'getTransaction',
    'sendTransaction',
    'simulateTransaction'
  ]);

  // Read-only Hyperliquid relay for Saturn's data server: Hyperliquid rate-limits that server's IP, so its Pulse checks fall back to this route (different egress IPs).
  // Only three public read types are forwarded, for a 0x address; nothing is signed and nothing can trade.
  const hlInfoProxy = guard('POST', async (req, res, user, b) => {
    const USER_TYPES = ['userFills', 'clearinghouseState', 'spotClearinghouseState', 'frontendOpenOrders', 'userAbstraction', 'userNonFundingLedgerUpdates', 'extraAgents'];
    const PLAIN_TYPES = ['allMids', 'perpDexs', 'metaAndAssetCtxs'];
    const t = b && !Array.isArray(b) ? b.type : null;
    const ok = !!t && (PLAIN_TYPES.includes(t) || (USER_TYPES.includes(t) && /^0x[0-9a-fA-F]{40}$/.test(String(b.user || ''))))
      && (b.dex === undefined || b.dex === 'xyz')
      && (b.startTime === undefined || (t === 'userNonFundingLedgerUpdates' && Number.isSafeInteger(b.startTime) && b.startTime > 0));
    if (!ok) return send(res, 400, { error: 'Invalid request.' });
    const body = { type: t, ...(USER_TYPES.includes(t) ? { user: b.user } : {}), ...(b.dex ? { dex: b.dex } : {}), ...(b.startTime ? { startTime: b.startTime } : {}) };
    try {
      const r = await fetch('https://api.hyperliquid.xyz/info', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body), signal: AbortSignal.timeout(8000) });
      if (!r.ok) return send(res, r.status === 429 ? 429 : 502, { error: 'Hyperliquid unavailable.' });
      return send(res, 200, await r.json());
    } catch { return send(res, 502, { error: 'Hyperliquid unavailable.' }); }
  }, { name: 'hl-info', limit: 120 });

  const rpcProxy = guard('POST', async (req, res, user, b) => {
    const m = b && b.method;
    const p = b && b.params;

    if (
      !b ||
      Array.isArray(b) ||
      typeof m !== 'string' ||
      !RPC_METHODS.has(m) ||
      (p !== undefined && !Array.isArray(p)) ||
      JSON.stringify(p || []).length > 20000
    ) {
      return send(res, 400, {
        jsonrpc: '2.0',
        id: null,
        error: {
          code: -32601,
          message: 'Method not allowed.'
        }
      });
    }

    // getProgramAccounts is the one expensive method: an unfiltered scan of the token program would exhaust the RPC provider quota for every user.
    // Saturn's holder count always sends filters + a dataSlice, so only that bounded shape is relayed, on its own small budget.
    if (m === 'getProgramAccounts') {
      const cfg = Array.isArray(p) ? p[1] : null;
      if (
        !cfg || typeof cfg !== 'object' || Array.isArray(cfg) ||
        !Array.isArray(cfg.filters) || cfg.filters.length < 1 || cfg.filters.length > 4 ||
        !cfg.dataSlice || typeof cfg.dataSlice !== 'object' ||
        !Number.isInteger(cfg.dataSlice.length) || cfg.dataSlice.length < 0 || cfg.dataSlice.length > 80
      ) {
        return send(res, 400, { jsonrpc: '2.0', id: null, error: { code: -32602, message: 'getProgramAccounts requires filters and a small dataSlice.' } });
      }
      if (limited(req, 'rpc-gpa', 20)) return send(res, 429, { error: 'Too many requests.' });
    }

    // Wallet history reads (one getSignaturesForAddress plus one getTransaction per transaction) used to share the 240/min budget with every other
    // call, so opening one busy trader profile used it up and later transactions came back as 429 (missing trades). History reads now have their
    // own larger budget; every other method keeps the old 240/min.
    if (m !== 'getTransaction' && m !== 'getSignaturesForAddress' && limited(req, 'rpc-other', 240)) {
      return send(res, 429, { error: 'Too many requests.' });
    }

    let out;

    try {
      out = await rpc.forward({
        jsonrpc: '2.0',
        id: 1,
        method: m,
        params: p || []
      });
    } catch {
      return send(res, 502, {
        error: 'RPC unavailable.'
      });
    }

    return send(res, 200, out);
  }, { name: 'rpc', limit: 1500 });

  // ---- EVM networks (deposit and buy on other chains). Solana remains the ONLY chain where tokens can be launched; nothing here
  // signs, holds keys, spends funds or creates tokens. Every route runs through the shared guard above (origin allowlist, per-route
  // rate limit, Privy/Firebase token + live session verification, ban enforcement), so the EVM service itself gets a no-op limiter
  // to avoid double counting. Provider RPC URLs and the 0x key come from env only and are never returned to the browser.
  //   GET  /api/evm-config  public (origin allowlist + rate limit): which chains the server can really serve
  //   POST /api/evm-rpc     signed-in Saturn users only: one allow-listed JSON-RPC call on a verified chain
  //   GET  /api/evm-quote   signed-in Saturn users only: 0x swap quote (the 0x key stays server-side)
  const evm = createEvm({ env, limiter: () => false });
  const evmQuery = req => req.query || Object.fromEntries(new URL(req.url || '/', 'http://x').searchParams);
  const evmRoute = (fn, method, name, limit, needAuth) =>
    guard(method, async (req, res, user, b) => {
      const r = await evm[fn]({ method: req.method, query: evmQuery(req), body: b, ip: '' });
      return send(res, r.status, r.body);
    }, { needAuth, name, limit });
  const evmConfig = evmRoute('config', 'GET', 'evm-config', 60, false);
  const evmRpc = evmRoute('rpc', 'POST', 'evm-rpc', 240, true);
  const evmQuote = evmRoute('quote', 'GET', 'evm-quote', 40, true);
  const evmMarket = evmRoute('market', 'GET', 'evm-market', 30, false);


  // ---- Chart history proxy. GeckoTerminal's free API throttles by IP, so many phones calling it directly get empty or rate-limited
  // charts. The browser asks Saturn instead; answers are cached briefly per pool/timeframe and a stale copy is served if the upstream
  // fails. Read-only market data, no keys, no user data.
  //   GET /api/candles?network=solana&pool=<address>&tf=minute|hour|day&aggregate=1&limit=300
  const candleCache = new Map();
  const candles = guard('GET', async (req, res) => {
    const q = evmQuery(req);
    const network = String(q.network || '');
    const pool = String(q.pool || '');
    const tf = String(q.tf || '');
    const aggregate = Math.floor(Number(q.aggregate || 1));
    const limit = Math.min(300, Math.max(1, Math.floor(Number(q.limit || 300))));
    const token = String(q.token || '');
    if (!/^[a-z0-9_-]{2,24}$/.test(network) || !/^[A-Za-z0-9]{20,70}$/.test(pool) ||
        !['minute', 'hour', 'day'].includes(tf) || !(aggregate >= 1 && aggregate <= 60) ||
        (token && !/^[A-Za-z0-9]{20,70}$/.test(token))) {
      return send(res, 400, { ok: false, error: 'bad_request' });
    }
    const key = `${network}|${pool}|${tf}|${aggregate}|${limit}`;
    const t = Date.now();
    const hit = candleCache.get(key);
    res.setHeader('cache-control', 'public, max-age=10');
    if (hit && t - hit.t < (hit.list.length ? 20000 : 8000)) return send(res, 200, { ok: true, list: hit.list, cached: true });
    try {
      const u = `https://api.geckoterminal.com/api/v2/networks/${network}/pools/${pool}/ohlcv/${tf}` +
        `?aggregate=${aggregate}&limit=${limit}&currency=usd${token ? `&token=${token}` : ''}`;
      const ctl = new AbortController();
      const to = setTimeout(() => ctl.abort(), 9000);
      let r;
      try { r = await fetch(u, { signal: ctl.signal, headers: { accept: 'application/json;version=20230302' } }); }
      finally { clearTimeout(to); }
      if (!r.ok) throw new Error(`upstream_${r.status}`);
      const j = await r.json();
      const list = j && j.data && j.data.attributes && j.data.attributes.ohlcv_list;
      if (!Array.isArray(list)) throw new Error('bad_upstream');
      if (candleCache.size > 400) candleCache.clear();
      candleCache.set(key, { t, list });
      return send(res, 200, { ok: true, list });
    } catch (e) {
      if (hit && hit.list.length) return send(res, 200, { ok: true, list: hit.list, stale: true });
      return send(res, 502, { ok: false, error: 'upstream_failed' });
    }
  }, { name: 'candles', limit: 240 });

  // ---- All-time high: one persistent, monotonic ATH per token (lib/ath.js). Read-only for browsers; the server verifies it from
  // public candles and only ever raises it.   GET /api/ath?network=solana&token=<address>[&pool=<address>]
  const athEngine = createAth({ db, store, now });
  const ath = guard('GET', async (req, res) => {
    const q = evmQuery(req);
    const network = String(q.network || ''), token = String(q.token || ''), pool = String(q.pool || '');
    if (!ATH_NET_RE.test(network) || !ATH_ADDR_RE.test(token) || (pool && !ATH_ADDR_RE.test(pool))) return send(res, 400, { ok: false, error: 'bad_request' });
    const r = await athEngine.get(network, token, pool || null, q.check === '1', q.peek === '1');
    res.setHeader('cache-control', 'public, max-age=15');
    return send(res, r.status, r.body);
  }, { name: 'ath', limit: 240 });

  // LI.FI cross-chain quote and status proxy. Auth/session, CORS, ban enforcement and
  // Saturn rate limits are applied by the shared guard; LI.FI credentials remain server-side.
  // This stage only retrieves executable quotes and transfer status; it never signs or submits.
  const lifi = createLifi({ env, limiter: () => false, now });
  const lifiRoute = (fn, name, limit) =>
    guard('GET', async (req, res) => {
      const r = await lifi[fn]({ method: req.method, query: evmQuery(req), ip: '' });
      return send(res, r.status, r.body);
    }, { needAuth: true, name, limit });
  const lifiQuote = lifiRoute('quote', 'lifi-quote', 30);
  const lifiStatus = lifiRoute('status', 'lifi-status', 90);
  // SwapKit (tried first by the app, LI.FI is the fallback). Key stays server-side as SWAPKIT_API_KEY.
  const swapkit = createSwapkit({ env, now });
  const swapkitRoute = (fn, name, limit) =>
    guard('GET', async (req, res) => {
      const r = await swapkit[fn]({ method: req.method, query: evmQuery(req), ip: '' });
      return send(res, r.status, r.body);
    }, { needAuth: true, name, limit });
  const swapkitQuote = swapkitRoute('quote', 'swapkit-quote', 30);
  const swapkitStatus = swapkitRoute('status', 'swapkit-status', 90);

  // GET /api/evm-holders — public token-holder data, protected by the shared
  // origin guard and per-IP rate limit. Routescan is keyless on the free tier; an optional key remains server-side.
  const evmHolders = guard('GET', async (req, res) => {
    const q = evmQuery(req);
    const r = await getEvmHolders({
      chain: q.chain,
      token: q.token,
      limit: q.limit,
      cursor: q.cursor
    }, { env });
    return send(res, r.status, r.body);
  }, { name: 'evm-holders', limit: 30 });

  // GET /api/bnb-holders — public on-chain holder data, using the exact same
  // shared origin/CORS guard and per-IP rate limiter as /api/evm-holders.
  // This is intentionally public like EVM holders; it does not expose account data.
  const bnbHolders = guard('GET', async (req, res) => {
    const q = evmQuery(req);
    const r = await getBnbHolders({ query: q, env });
    return send(res, r.status, r.body);
  }, { name: 'bnb-holders', limit: 30 });

  // POST /api/upload-auth - authorizes (and meters) one upload to the Irys upload service. The browser never sends files here.
  //   action "consume" (default): signed-in account (Bearer token + live session, verified by the guard) OR a wallet upload ticket. Called server-to-server by api/irys-upload.js.
  //   action "wallet-challenge" / "wallet-ticket": wallet-only users prove ownership with ONE free message signature (not a transaction) and receive a 10-minute ticket.
  const uploadAuth = createUploadAuth({
    store, now, env,
    verifyWalletSig: (wallet, message, signature) => {
      const pub = b58dec(wallet), sig = Buffer.from(String(signature), 'base64');
      return !!pub && pub.length === 32 && sig.length === 64 && verifyEd25519(pub, Buffer.from(message, 'utf8'), sig);
    }
  });
  const uploadAuthRoute = guard('POST', async (req, res, user, b) => {
    const action = b.action || 'consume';
    if (action === 'wallet-challenge') {
      if (!ADDR_RE.test(b.wallet || '')) return send(res, 400, { error: 'Invalid request.' });
      return send(res, 200, { ok: true, ...(await uploadAuth.challenge(b.wallet)) });
    }
    if (action === 'wallet-ticket') {
      if (!ADDR_RE.test(b.wallet || '') || typeof b.signature !== 'string') return send(res, 400, { error: 'Invalid request.' });
      const r = await uploadAuth.issueTicket({ wallet: b.wallet, nonce: b.nonce, signature: b.signature });
      return r.ok ? send(res, 200, { ok: true, ticket: r.ticket, exp: r.exp }) : send(res, r.status, { error: r.error });
    }
    if (action !== 'consume') return send(res, 400, { error: 'Invalid request.' });
    const r = user
      ? await uploadAuth.consume(user.uid, b.bytes)
      : (b.ticket ? await uploadAuth.useTicket(b.ticket, b.bytes) : { ok: false, status: 401, error: 'Sign in required.', ...(req.sessionDenied ? { code: req.sessionDenied } : {}) });
    if (r.ok) return send(res, 200, { ok: true });
    return send(res, r.status, { error: r.error, ...(r.code ? { code: r.code } : {}), ...(!user && req.sessionDenied ? { code: req.sessionDenied } : {}) });
  }, { name: 'upload-auth', limit: 40 });

  // r718 POST /api/vault-tick — the Rewards vault's timer. Called every 15 min by the always-on perps server (Render)
  // with the shared PERPS_STATUS_TOKEN. Each call counts new fees and does at most one on-chain step (see lib/vault.js).
  const vaultSvc = db ? createVault({ db, store, env, now, log: (...a) => console.log('[vault]', ...a) }) : null;
  // Called by Vercel Cron (GET, Authorization: Bearer CRON_SECRET) or by hand with PERPS_STATUS_TOKEN. No browser use (no CORS).
  const tokenOk = (got, want) => { want = String(want || ''); if (want.length < 24) return false; const A = crypto.createHash('sha256').update(got).digest(), B = crypto.createHash('sha256').update(want).digest(); return crypto.timingSafeEqual(A, B); };
  const vaultTick = async (req, res) => {
    if (req.method !== 'GET' && req.method !== 'POST') return send(res, 405, { ok: false, error: 'method_not_allowed' });
    const m = /^Bearer (.+)$/.exec(String(req.headers.authorization || '')), got = m ? m[1] : '';
    if (!m || !(tokenOk(got, env.CRON_SECRET) || tokenOk(got, env.PERPS_STATUS_TOKEN))) return send(res, 401, { ok: false, error: 'unauthorized' });
    if (!vaultSvc) return send(res, 503, { ok: false, error: 'unavailable' });
    const r = await vaultSvc.tick();
    return send(res, 200, { ok: r.ok, step: r.step || null, error: r.error || null, due: r.due || null });
  };

  // r713 GET /api/app-config — public: feature switches, hidden tokens, banner, web-push key. Cached 15 s per instance.
  const appConfigRoute = guard('GET', async (req, res) => {
    const [f, hdn, a, m] = await Promise.all([appConfig('features'), appConfig('hiddenTokens'), appConfig('announcement'), appConfig('maintenance')]);
    const k = vapidKeys(env);
    res.setHeader && res.setHeader('cache-control', 'public, max-age=15');
    return send(res, 200, { ok: true, features: featuresOf(f), hiddenTokens: hiddenOf(hdn).map(x => x.addr),
      announcement: a && a.active && a.text ? { id: a.id || null, text: a.text, level: a.level === 'warn' ? 'warn' : 'info' } : null,
      maintenance: m && m.on ? { on: true, message: m.message || '' } : null, pushKey: k ? b64u(k.pub) : null });
  }, { name: 'app-config', limit: 120 });
  // r713 POST /api/activity — the app reports a successful perps / stock / prediction order or EVM swap (for the admin's money pages).
  const activity = guard('POST', async (req, res, user, b) => {
    const rec = activityRecord(b, user.uid, now());
    if (!rec) return send(res, 400, { ok: false, error: 'invalid_activity' });
    const id = activityId(user.uid, rec.ref);
    const made = await store.create('activity/' + id, rec);
    return send(res, 200, { ok: true, duplicate: !made });
  }, { needAuth: true, name: 'activity', limit: 60 });
  // r713 POST /api/push-subscribe {subscription} | {endpoint, remove:true} — this device's web-push subscription.
  const pushSubscribe = guard('POST', async (req, res, user, b) => {
    const sid = s => crypto.createHash('sha256').update(String(s)).digest('hex').slice(0, 40);
    if (b.remove === true) { if (typeof b.endpoint === 'string') { const cur = await store.get('pushSubs/' + sid(b.endpoint)); if (cur && cur.uid === user.uid) await db.collection('pushSubs').doc(sid(b.endpoint)).delete(); } return send(res, 200, { ok: true, removed: true }); }
    const sub = b.subscription;
    if (!validSubscription(sub)) return send(res, 400, { ok: false, error: 'invalid_subscription' });
    await store.set('pushSubs/' + sid(sub.endpoint), { uid: user.uid, sub: { endpoint: sub.endpoint, keys: { p256dh: sub.keys.p256dh, auth: sub.keys.auth } }, at: now() });
    return send(res, 200, { ok: true });
  }, { needAuth: true, name: 'push-subscribe', limit: 20 });

  const notificationsList = guard('POST', async (req, res, user) => {
    const raw = typeof store.notificationList === 'function'
      ? await store.notificationList(user.uid, 100)
      : [];
    // Keep only the newest follow alert per source wallet. This cleans up
    // duplicate legacy alerts as well as preventing repeated inbox clutter.
    const seenFollows = new Set();
    const hidden = new Set();
    for (const item of raw) {
      if (item && (item.type === 'message' || item.type === 'mutual') && typeof item.from === 'string') {
        const o = ((await store.get('walletLinks/' + item.from)) || {}).uid;
        if (o && await settingsSvc.blockedEitherWay(user.uid, o)) hidden.add(item);
      }
    }
    const items = raw.filter(item => {
      if (hidden.has(item)) return false;
      if (!item || item.type !== 'follow' || typeof item.from !== 'string') return true;
      if (seenFollows.has(item.from)) return false;
      seenFollows.add(item.from);
      return true;
    });
    return send(res, 200, { ok: true, items });
  }, { needAuth: true, name: 'notifications-list', limit: 60 });

  const notificationsRead = guard('POST', async (req, res, user, b) => {
    const all = b.all === true;
    const ids = Array.isArray(b.ids) ? b.ids : [];
    if (!all && (!ids.length || ids.length > 100 || ids.some(x => typeof x !== 'string' || x.length > 180))) {
      return send(res, 400, { ok: false, error: 'invalid_notification_ids' });
    }
    const changed = typeof store.notificationRead === 'function'
      ? await store.notificationRead(user.uid, ids, all, now())
      : 0;
    return send(res, 200, { ok: true, changed });
  }, { needAuth: true, name: 'notifications-read', limit: 60 });

  return {
  appConfigRoute,
  supportAi,
  vaultTick,
  activity,
  pushSubscribe,
  account,
  settings,
  notificationsList,
  notificationsRead,
  linkWallet,
  linkIdentity,
  events,
  rewards,
  owner,
  admin,
  reportSubmit,
  ownerSweep,
  isOwner,
  profileSave,
  profileGet,
  profileSearch,
  rpcProxy,
  hlInfoProxy,
  evmConfig,
  evmRpc,
  evmQuote,
  evmMarket,
  candles,
  ath,
  evmHolders,
  bnbHolders,
  lifiQuote,
  lifiStatus,
  swapkitQuote,
  swapkitStatus,

  // FOLLOW SYSTEM
  followSet: guard(
    'POST',
    async (req, res, user, b) => {
      if (!user) {
        return send(res, 401, { ok: false, error: 'sign_in_required' });
      }

      const target = normTrader(String(b.wallet || ''));
      const shouldFollow = b.follow;
      const from = b.from;

      if (!TRADER_RE.test(target || '')) {
        return send(res, 400, { ok: false, error: 'invalid_wallet' });
      }

      if (typeof shouldFollow !== 'boolean') {
        return send(res, 400, { ok: false, error: 'invalid_follow' });
      }

      if (!ADDR_RE.test(from || '')) {
        return send(res, 400, { ok: false, error: 'invalid_wallet' });
      }

      if (from === target) {
        return send(res, 400, {
          ok: false,
          error: 'cannot_follow_self'
        });
      }

      const linked = await store.get('users/' + user.uid);

      const wallets = Array.isArray(linked?.wallets)
        ? linked.wallets
        : [];

      if (!wallets.includes(from)) {
        return send(res, 403, {
          ok: false,
          error: 'no_linked_wallet'
        });
      }

      if (shouldFollow) {
        const targetOwner = ((await store.get('walletLinks/' + target)) || {}).uid || null;
        if (targetOwner && await settingsSvc.blockedEitherWay(user.uid, targetOwner)) {
          return send(res, 403, { ok: false, error: 'blocked' });
        }
      }

      const result = await store.followSet(
        from,
        target,
        shouldFollow
      );

      if (shouldFollow && result.changed) {
        const targetLink = await store.get('walletLinks/' + target);
        if (targetLink && targetLink.uid && targetLink.uid !== user.uid) {
          // One notification per actual follow edge. Repeated requests cannot
          // create duplicates; a genuine unfollow/refollow gets a new edge timestamp.
          const edge = result.createdAt || now();
          await store.create('notifications/follow_' + from + '_' + target + '_' + edge, {
            uid: targetLink.uid, type: 'follow', from, ts: edge, read: false
          });
          // If this follow completed a mutual follow, tell both users private chat is now available (best effort; never fails the follow).
          if (chat) { try { await chat.mutualNotify(user.uid, targetLink.uid, edge); } catch (e) { console.error('[mutual-notify]', e && e.message); } }
        }
      }

      return send(res, 200, {
        ok: true,
        following: shouldFollow,
        changed: !!result.changed
      });
    },
    {
      needAuth: true,
      name: 'follow-set',
      limit: 30
    }
  ),

  followList: guard(
    'POST',
    async (req, res, user, b) => {
      if (!user) {
        return send(res, 401, {
          ok: false,
          error: 'sign_in_required'
        });
      }

      const wallet = normTrader(String(b.wallet || ''));
      const kind = b.kind;

      if (!TRADER_RE.test(wallet || '')) {
        return send(res, 400, {
          ok: false,
          error: 'invalid_wallet'
        });
      }

      if (kind !== 'followers' && kind !== 'following') {
        return send(res, 400, {
          ok: false,
          error: 'invalid_kind'
        });
      }

      const field =
        kind === 'followers'
          ? 'following'
          : 'follower';

      const cache = new Map();
      const wallets = [];

      for (const w of await store.followList(
        field,
        wallet
      )) {
        const owner = ((await store.get('walletLinks/' + w)) || {}).uid || null;
        if (!(await hiddenFrom(user, owner, cache))) wallets.push(w);
      }

      const profiles = [];

      for (const w of wallets) {
        const profile = await store.get('profiles/' + w);

        if (profile) {
          profiles.push({
            wallet: w,
            username: profile.username || '',
            displayName: profile.displayName || '',
            avatar: profile.avatar || ''
          });
        }
      }

      return send(res, 200, {
        ok: true,
        kind,
        wallets,
        profiles
      });
    },
    {
      needAuth: true,
      name: 'follow-list',
      limit: 60
    }
  ),

  followCounts: guard(
    'POST',
    async (req, res, user, b) => {
      if (!user) {
        return send(res, 401, {
          ok: false,
          error: 'sign_in_required'
        });
      }

      const wallet = normTrader(String(b.wallet || ''));

      if (!TRADER_RE.test(wallet || '')) {
        return send(res, 400, {
          ok: false,
          error: 'invalid_wallet'
        });
      }

      const [followers, following] =
        await Promise.all([
          store.followCount('following', wallet),
          store.followCount('follower', wallet)
        ]);

      return send(res, 200, {
        ok: true,
        followers,
        following
      });
    },
    {
      needAuth: true,
      name: 'follow-counts',
      limit: 60
    }
      ),
    communityPost,
    communityLatest,
    chatEligibility,
    chatOpen,
    chatSend,
    chatHistory,
    chatVoice,
    chatImage,
    chatVideo,
    chatGroupCreate,
    chatGroupInfo,
    chatGroupLeave,
    chatChannelCreate,
    chatChannelInfo,
    chatChannelJoin,
    chatLinkCheck,
    chatLinkSet,
    chatLinkResolve,
    chatLinkJoin,
    chatGroupAdd,
    chatGroupEdit,
    chatGroupPhoto,
    chatChannelFollowers,
    chatMemberRemove,
    chatAdminSet,
    chatAdminList,
    chatChannelEdit,
    chatChannelPhoto,
    chatList,
    chatRead,
    chatPresence,
    chatPresenceList,
    supportOpen,
    supportList,
    supportHistory,
    supportSend,
    communityDelete,
    uploadAuth: uploadAuthRoute
  };
}

