// Saturn private one-to-one chat. ESM, no side effects at import time.
//
// Storage (Admin SDK only; firestore.rules deny every client read/write):
//   privateChats/{conversationId}                 members, lastMessage, lastAt, unread, lastSent
//   privateChats/{conversationId}/messages/{id}   from (uid), text, t (server time), cid
//
// The conversation id is derived from the two ACCOUNT uids (not wallets), so a user with several
// linked wallets can never end up with two conversations with the same person.
// Authorization rule, enforced on every send/open: the two accounts must follow each other
// (some wallet of A follows some wallet of B AND some wallet of B follows some wallet of A).
// Reading history only needs membership, so history survives an unfollow (sending does not).
import { createHash, randomBytes } from 'node:crypto';

const WALLET_RE = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;
const CID_RE = /^[A-Za-z0-9_-]{8,64}$/;
const CONV_RE = /^[a-f0-9]{32}$/;
const CTRL = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u200b-\u200f\u2028-\u202e\u2066-\u2069]/g;
export const CHAT_LIMITS = { text: 1000, minGapMs: 700, page: 30, maxPage: 50, wallets: 5, voiceB64: 260000, voiceMinMs: 500, voiceMaxMs: 60000, imageB64: 700000, imageMaxSide: 2000, videoB64: 760000, videoMinMs: 500, videoMaxMs: 10000, videoMaxSide: 1280, groupName: 40, groupMembers: 50, channelDesc: 200, photoB64: 120000, channelSubs: 2000 };
const B64_RE = /^[A-Za-z0-9+/]+={0,2}$/;
const VOICE_MIME = new Set(['audio/webm', 'audio/mp4', 'audio/ogg']);
const VIDEO_MIME = new Set(['video/mp4', 'video/webm']);
const MID_RE = /^[a-f0-9]{32}$/;

const bad = (status, error) => ({ status, body: { ok: false, error } });
export const conversationId = (a, b) => createHash('sha256').update([a, b].sort().join('|')).digest('hex').slice(0, 32);
export const messageId = (uid, conv, cid) => createHash('sha256').update(uid + ':' + conv + ':' + cid).digest('hex').slice(0, 32);
export const cleanMessage = v => (typeof v === 'string' ? v.replace(CTRL, ' ').replace(/[ \t]+/g, ' ').replace(/\n{3,}/g, '\n\n').trim() : '');

export function createChat({ db, verify, linkedWallets, walletOwner, isBlocked = async () => false, blockPaths = (a, b) => ['blocks/' + a + '__' + b, 'blocks/' + b + '__' + a], now = () => Date.now() }) {
  if (!db || typeof verify !== 'function') throw new Error('chat: db and verify are required');
  const convs = () => db.collection('privateChats');

  async function whoAmI(req) {
    const u = await verify(req).catch(() => null);
    return u && typeof u.uid === 'string' && u.uid && u.uid.length <= 128 ? u.uid : null;
  }
  const wallets = async uid => ((await linkedWallets(uid)) || []).filter(w => typeof w === 'string' && WALLET_RE.test(w)).slice(0, CHAT_LIMITS.wallets);
  async function edge(a, b) { const s = await db.collection('follows').doc(a + '_' + b).get(); return !!(s && s.exists); }
  // Returns the follow-edge document path that proves "some wallet of A follows some wallet of B", or '' when none does.
  async function accountFollows(wa, wb) { for (const a of wa) for (const b of wb) if (a !== b && await edge(a, b)) return 'follows/' + a + '_' + b; return ''; }

  // Resolve the OTHER account from a public wallet address, server-side.
  async function resolvePeer(me, wallet) {
    if (typeof wallet !== 'string' || !WALLET_RE.test(wallet)) return { err: bad(400, 'invalid_wallet') };
    const uid = await walletOwner(wallet);
    if (!uid) return { err: bad(404, 'user_not_found') };
    if (uid === me) return { err: bad(400, 'cannot_message_self') };
    // A block in EITHER direction hides the other account entirely (same answer as "no such user").
    if (await isBlocked(me, uid)) return { err: bad(404, 'user_not_found') };
    return { uid };
  }
  async function eligibility(me, peerUid) {
    const [mine, theirs] = [await wallets(me), await wallets(peerUid)];
    const mineEdge = await accountFollows(mine, theirs), theirEdge = await accountFollows(theirs, mine);
    const iFollow = !!mineEdge, theyFollow = !!theirEdge;
    return { iFollow, theyFollow, mutual: iFollow && theyFollow, mine, theirs, edges: [mineEdge, theirEdge].filter(Boolean) };
  }
  async function identity(uid, ws) {
    for (const w of ws) { try { const s = await db.collection('profiles').doc(w).get(); if (s && s.exists) { const p = s.data() || {}; return { wallet: w, username: p.username || '', displayName: p.displayName || '', avatar: p.avatar || '' }; } } catch { } }
    return { wallet: ws[0] || '', username: '', displayName: '', avatar: '' };
  }

  async function eligibilityRoute(req, b) {
    const me = await whoAmI(req); if (!me) return bad(401, 'sign_in_required');
    const p = await resolvePeer(me, b.wallet); if (p.err) return p.err;
    const e = await eligibility(me, p.uid);
    return { status: 200, body: { ok: true, mutual: e.mutual, iFollow: e.iFollow, theyFollow: e.theyFollow, conversation: conversationId(me, p.uid) } };
  }

  // Creates the conversation document if needed (mutual follow required), or returns the existing one.
  async function open(req, b) {
    const me = await whoAmI(req); if (!me) return bad(401, 'sign_in_required');
    const p = await resolvePeer(me, b.wallet); if (p.err) return p.err;
    const id = conversationId(me, p.uid), ref = convs().doc(id);
    const existing = await ref.get();
    if (existing && existing.exists) return { status: 200, body: { ok: true, conversation: id, created: false } };
    const e = await eligibility(me, p.uid);
    if (!e.mutual) return bad(403, 'mutual_follow_required');
    await db.runTransaction(async tx => {
      const s = await tx.get(ref);
      if (!s.exists) tx.set(ref, { members: [me, p.uid].sort(), createdAt: now(), lastAt: 0, lastMessage: null, unread: { [me]: 0, [p.uid]: 0 }, lastSent: {} });
    });
    return { status: 200, body: { ok: true, conversation: id, created: true } };
  }

  async function member(me, id) {
    if (typeof id !== 'string' || !CONV_RE.test(id)) return { err: bad(400, 'invalid_conversation') };
    const s = await convs().doc(id).get();
    // Same answer for "missing" and "not yours": never confirm that someone else's conversation exists.
    if (!s || !s.exists) return { err: bad(404, 'conversation_not_found') };
    const c = s.data();
    if (!c || !Array.isArray(c.members) || !c.members.includes(me)) return { err: bad(404, 'conversation_not_found') };
    if (c.group === true) return { c, peer: null, group: true };
    const peer = c.members.find(x => x !== me);
    if (await isBlocked(me, peer)) return { err: bad(404, 'conversation_not_found') }; // blocked either way: the conversation is hidden and cannot be used
    return { c, peer };
  }


  // ---- Group chats. A group is a privateChats document with group:true. Members are fixed account uids chosen by the creator (each of
  // them was a mutual follow of the creator at creation time). Sending/reading only needs membership; there are no per-message follow checks.
  const byName = async uid => { const i = await identity(uid, await wallets(uid)); return (i.displayName || i.username || '').slice(0, 40); };
  async function groupCreate(req, b) {
    const me = await whoAmI(req); if (!me) return bad(401, 'sign_in_required');
    const name = cleanMessage(typeof b.name === 'string' ? b.name : '').replace(/\n/g, ' ');
    if (!name || [...name].length > CHAT_LIMITS.groupName) return bad(400, 'invalid_group_name');
    if (!Array.isArray(b.wallets) || b.wallets.length < 1 || b.wallets.length > CHAT_LIMITS.groupMembers - 1) return bad(400, 'invalid_members');
    const uids = new Set();
    for (const w of b.wallets) {
      const p = await resolvePeer(me, w); if (p.err) return p.err;
      if (!(await eligibility(me, p.uid)).mutual) return bad(403, 'mutual_follow_required');
      uids.add(p.uid);
    }
    const id = randomBytes(16).toString('hex'), t = now(), members = [me, ...uids];
    const unread = {}; members.forEach(u => { unread[u] = 0; });
    const who = await byName(me);
    await convs().doc(id).set({ group: true, name, owner: me, members, createdAt: t, lastAt: t, lastMessage: { from: me, text: 'created the group', t, by: who, sys: true }, unread, lastSent: {}, readAt: {} });
    return { status: 200, body: { ok: true, conversation: id, name, count: members.length } };
  }

  // ---- Roles. The owner can make members admins with individual permissions (c.admins = { uid: { post, edit, add, remove } }).
  const PERM_KEYS = { channel: ['post', 'edit', 'remove'], group: ['edit', 'add', 'remove'] };
  const can = (c, u, p) => c.owner === u || !!(c.admins && c.admins[u] && c.admins[u][p] === true);
  const permsOf = (c, u) => { const o = {}; for (const k of PERM_KEYS[c.channel === true ? 'channel' : 'group']) o[k] = can(c, u, k); return o; };
  // ---- Channels. A channel is a group document with channel:true: only the owner posts, everyone else follows (joins) and reads.
  // Anyone who has the channel id can see its public card and follow it; members cannot be added by others.
  async function channelCreate(req, b) {
    const me = await whoAmI(req); if (!me) return bad(401, 'sign_in_required');
    const name = cleanMessage(typeof b.name === 'string' ? b.name : '').replace(/\n/g, ' ');
    if (!name || [...name].length > CHAT_LIMITS.groupName) return bad(400, 'invalid_group_name');
    const desc = cleanMessage(typeof b.desc === 'string' ? b.desc : '').slice(0, CHAT_LIMITS.channelDesc);
    const id = randomBytes(16).toString('hex'), t = now(), who = await byName(me);
    await convs().doc(id).set({ group: true, channel: true, name, desc, owner: me, members: [me], createdAt: t, lastAt: t, lastMessage: { from: me, text: 'created the channel', t, by: who, sys: true }, unread: { [me]: 0 }, lastSent: {}, readAt: {} });
    return { status: 200, body: { ok: true, conversation: id, name } };
  }
  async function channelRead(me, id) {
    if (typeof id !== 'string' || !CONV_RE.test(id)) return { err: bad(400, 'invalid_conversation') };
    const s = await convs().doc(id).get();
    if (!s || !s.exists || !s.data() || s.data().channel !== true) return { err: bad(404, 'conversation_not_found') };
    return { c: s.data(), member: Array.isArray(s.data().members) && s.data().members.includes(me) };
  }
  async function channelInfo(req, b) {
    const me = await whoAmI(req); if (!me) return bad(401, 'sign_in_required');
    const r = await channelRead(me, b.conversation); if (r.err) return r.err;
    const o = await identity(r.c.owner, await wallets(r.c.owner));
    return { status: 200, body: { ok: true, name: r.c.name, desc: r.c.desc || '', slug: r.c.slug || '', count: (r.c.members || []).length, owner: r.c.owner === me, perms: r.member ? permsOf(r.c, me) : {}, following: r.member, posts: r.c.posts || 0, photo: r.c.photo === true, createdAt: r.c.createdAt || 0, by: { wallet: o.wallet, username: o.username, displayName: o.displayName, avatar: o.avatar } } };
  }
  async function channelJoin(req, b) {
    const me = await whoAmI(req); if (!me) return bad(401, 'sign_in_required');
    const r = await channelRead(me, b.conversation); if (r.err) return r.err;
    const cref = convs().doc(b.conversation); let result = { status: 200, body: { ok: true } };
    await db.runTransaction(async tx => {
      const s = await tx.get(cref); if (!s.exists) { result = bad(404, 'conversation_not_found'); return; } const c = s.data();
      if ((c.members || []).includes(me)) return;
      if ((c.members || []).length >= CHAT_LIMITS.channelSubs) { result = bad(403, 'channel_full'); return; }
      tx.set(cref, { ...c, members: [...(c.members || []), me], unread: { ...(c.unread || {}), [me]: 0 } });
    });
    return result;
  }
  // Followers list: only the channel owner can see who follows (50 per page, newest followers last in the stored order -> returned newest first).
  async function channelFollowers(req, b) {
    const me = await whoAmI(req); if (!me) return bad(401, 'sign_in_required');
    const r = await channelRead(me, b.conversation); if (r.err) return r.err;
    if (!can(r.c, me, 'remove')) return bad(403, 'not_allowed');
    const all = (r.c.members || []).filter(u => u !== me && u !== r.c.owner).reverse();
    const off = Number.isInteger(b.offset) && b.offset > 0 ? b.offset : 0, page = all.slice(off, off + 50);
    const people = []; for (const u of page) people.push({ ...(await identity(u, await wallets(u))), admin: !!(r.c.admins && r.c.admins[u]) });
    return { status: 200, body: { ok: true, total: all.length, people, next: off + 50 < all.length ? off + 50 : null } };
  }
  async function channelEdit(req, b) {
    const me = await whoAmI(req); if (!me) return bad(401, 'sign_in_required');
    const r = await channelRead(me, b.conversation); if (r.err) return r.err;
    if (!can(r.c, me, 'edit')) return bad(403, 'not_allowed');
    const patch = {};
    if (b.name !== undefined) { const name = cleanMessage(typeof b.name === 'string' ? b.name : '').replace(/\n/g, ' '); if (!name || [...name].length > CHAT_LIMITS.groupName) return bad(400, 'invalid_group_name'); patch.name = name; }
    if (b.desc !== undefined) { if (typeof b.desc !== 'string') return bad(400, 'invalid_desc'); patch.desc = cleanMessage(b.desc).slice(0, CHAT_LIMITS.channelDesc); }
    const cref = convs().doc(b.conversation);
    if (b.photo !== undefined && b.photo !== null) {
      const v = b.photo;
      if (typeof v !== 'object' || typeof v.d !== 'string' || !v.d || v.d.length > CHAT_LIMITS.photoB64 || !B64_RE.test(v.d) || !v.d.startsWith('/9j/')) return bad(400, 'invalid_image');
      await cref.collection('images').doc('photo').set({ d: v.d, w: 256, h: 256, t: now() }); patch.photo = true;
    }
    if (!Object.keys(patch).length) return bad(400, 'nothing_to_change');
    await db.runTransaction(async tx => { const s = await tx.get(cref); if (!s.exists) return; tx.set(cref, { ...s.data(), ...patch }); });
    return { status: 200, body: { ok: true } };
  }
  // The channel picture is public (like the card): any signed-in account that has the channel id can load it.
  async function channelPhoto(req, b) {
    const me = await whoAmI(req); if (!me) return bad(401, 'sign_in_required');
    const r = await channelRead(me, b.conversation); if (r.err) return r.err;
    const s = await convs().doc(b.conversation).collection('images').doc('photo').get();
    if (!s || !s.exists) return bad(404, 'image_not_found');
    return { status: 200, body: { ok: true, d: s.data().d, mime: 'image/jpeg' } };
  }
  async function sendGroup(me, id, mid, b, c0, text, voice, image, video) {
    const cref = convs().doc(id), mref = cref.collection('messages').doc(mid), who = await byName(me);
    let result = null;
    await db.runTransaction(async tx => {
      const [cs, ms] = [await tx.get(cref), await tx.get(mref)];
      if (!cs.exists) { result = bad(404, 'conversation_not_found'); return; }
      const c = cs.data();
      if (!c.group || !Array.isArray(c.members) || !c.members.includes(me)) { result = bad(404, 'conversation_not_found'); return; }
      if (c.channel === true && !can(c, me, 'post')) { result = bad(403, 'owner_only'); return; }
      if (ms.exists) { const d = ms.data(); result = { status: 200, body: { ok: true, id: mid, t: d.t, duplicate: true } }; return; }
      const t = now(), last = (c.lastSent || {})[me] || 0;
      if (t - last < CHAT_LIMITS.minGapMs) { result = bad(429, 'too_fast'); return; }
      tx.set(mref, video ? { from: me, text: '', t, cid: b.cid, kw: video.w, kh: video.h, kms: video.ms, kmime: video.mime } : image ? { from: me, text: '', t, cid: b.cid, iw: image.w, ih: image.h } : voice ? { from: me, text: '', t, cid: b.cid, vms: voice.ms, vmime: voice.mime } : { from: me, text, t, cid: b.cid });
      if (video) tx.set(cref.collection('videos').doc(mid), { d: video.d, mime: video.mime, ms: video.ms, w: video.w, h: video.h, from: me, t });
      if (image) tx.set(cref.collection('images').doc(mid), { d: image.d, w: image.w, h: image.h, from: me, t });
      if (voice) tx.set(cref.collection('voices').doc(mid), { d: voice.d, mime: voice.mime, ms: voice.ms, from: me, t });
      const unread = { ...(c.unread || {}) }; for (const u of c.members) if (u !== me) unread[u] = (unread[u] || 0) + 1;
      tx.set(cref, { ...c, ...(c.channel === true ? { posts: (c.posts || 0) + 1 } : {}), lastAt: t, lastMessage: { from: me, text: video ? 'Video' : image ? 'Photo' : voice ? 'Voice message' : text.slice(0, 140), t, by: who }, lastSent: { ...(c.lastSent || {}), [me]: t }, unread });
      result = { status: 200, body: { ok: true, id: mid, t, duplicate: false } };
    });
    return result;
  }
  // Group details for a member: name, owner flag and the members' public identities.
  async function groupInfo(req, b) {
    const me = await whoAmI(req); if (!me) return bad(401, 'sign_in_required');
    const m = await member(me, b.conversation); if (m.err) return m.err;
    if (!m.group || m.c.channel === true) return bad(404, 'conversation_not_found');
    const people = []; for (const u of m.c.members) people.push({ ...(await identity(u, await wallets(u))), me: u === me, owner: u === m.c.owner, admin: !!(m.c.admins && m.c.admins[u]) });
    return { status: 200, body: { ok: true, name: m.c.name, desc: m.c.desc || '', slug: m.c.slug || '', count: m.c.members.length, owner: m.c.owner === me, perms: permsOf(m.c, me), photo: m.c.photo === true, createdAt: m.c.createdAt || 0, people } };
  }
  // Owner adds people to a group: each one must follow the owner and be followed back (same rule as creating a group).
  async function groupAdd(req, b) {
    const me = await whoAmI(req); if (!me) return bad(401, 'sign_in_required');
    const m = await member(me, b.conversation); if (m.err) return m.err;
    if (!m.group || m.c.channel === true) return bad(404, 'conversation_not_found');
    if (!can(m.c, me, 'add')) return bad(403, 'not_allowed');
    if (!Array.isArray(b.wallets) || b.wallets.length < 1 || b.wallets.length > CHAT_LIMITS.groupMembers) return bad(400, 'invalid_members');
    const add = new Set();
    for (const w of b.wallets) {
      const p = await resolvePeer(me, w); if (p.err) return p.err;
      if (!(await eligibility(me, p.uid)).mutual) return bad(403, 'mutual_follow_required');
      if (!m.c.members.includes(p.uid)) add.add(p.uid);
    }
    if (!add.size) return { status: 200, body: { ok: true, count: m.c.members.length, added: 0 } };
    if (m.c.members.length + add.size > CHAT_LIMITS.groupMembers) return bad(400, 'group_full');
    const cref = convs().doc(b.conversation); let count = 0;
    await db.runTransaction(async tx => {
      const s = await tx.get(cref); const c = s.data(); const members = [...c.members]; const unread = { ...(c.unread || {}) };
      for (const u of add) if (!members.includes(u)) { members.push(u); unread[u] = 0; }
      count = members.length; tx.set(cref, { ...c, members, unread });
    });
    return { status: 200, body: { ok: true, count, added: add.size } };
  }
  // ---- Short links: a channel or group can claim a unique name (5-32 of a-z 0-9 _). The name maps to the conversation in chatLinks/{name}.
  const SLUG_RE = /^[a-z0-9_]{5,32}$/;
  const links = () => db.collection('chatLinks');
  const cleanSlug = v => (typeof v === 'string' ? v.trim().toLowerCase() : '');
  async function linkCheck(req, b) {
    const me = await whoAmI(req); if (!me) return bad(401, 'sign_in_required');
    const slug = cleanSlug(b.slug);
    if (!SLUG_RE.test(slug)) return { status: 200, body: { ok: true, valid: false, available: false } };
    const s = await links().doc(slug).get();
    const free = !s || !s.exists || (s.data() && s.data().conv === b.conversation);
    return { status: 200, body: { ok: true, valid: true, available: !!free } };
  }
  async function linkSet(req, b) {
    const me = await whoAmI(req); if (!me) return bad(401, 'sign_in_required');
    const m = await member(me, b.conversation); if (m.err) return m.err;
    if (!m.group) return bad(404, 'conversation_not_found');
    if (!can(m.c, me, 'edit')) return bad(403, 'not_allowed');
    const slug = cleanSlug(b.slug);
    if (!SLUG_RE.test(slug)) return bad(400, 'invalid_link');
    const cref = convs().doc(b.conversation), lref = links().doc(slug);
    let result = { status: 200, body: { ok: true, slug } };
    await db.runTransaction(async tx => {
      const ls = await tx.get(lref), cs = await tx.get(cref);
      if (!cs.exists) { result = bad(404, 'conversation_not_found'); return; }
      const c = cs.data(), taken = ls && ls.exists && ls.data() && ls.data().conv !== b.conversation;
      if (taken) { result = bad(409, 'link_taken'); return; }
      const old = typeof c.slug === 'string' ? c.slug : '';
      if (old && old !== slug) tx.delete(links().doc(old));
      tx.set(lref, { conv: b.conversation, kind: c.channel === true ? 'channel' : 'group', t: now() });
      tx.set(cref, { ...c, slug });
    });
    return result;
  }
  async function linkLookup(me, b) {
    const slug = cleanSlug(b.slug);
    if (!SLUG_RE.test(slug)) return { err: bad(404, 'link_not_found') };
    const ls = await links().doc(slug).get();
    if (!ls || !ls.exists) return { err: bad(404, 'link_not_found') };
    const id = ls.data().conv, cs = await convs().doc(id).get();
    if (!cs || !cs.exists || !cs.data() || cs.data().group !== true) return { err: bad(404, 'link_not_found') };
    return { id, c: cs.data(), slug, member: Array.isArray(cs.data().members) && cs.data().members.includes(me) };
  }
  async function linkResolve(req, b) {
    const me = await whoAmI(req); if (!me) return bad(401, 'sign_in_required');
    const r = await linkLookup(me, b); if (r.err) return r.err;
    return { status: 200, body: { ok: true, conversation: r.id, kind: r.c.channel === true ? 'channel' : 'group', name: r.c.name, desc: r.c.desc || '', count: (r.c.members || []).length, photo: r.c.photo === true, member: r.member, slug: r.slug } };
  }
  async function linkJoin(req, b) {
    const me = await whoAmI(req); if (!me) return bad(401, 'sign_in_required');
    const r = await linkLookup(me, b); if (r.err) return r.err;
    if (r.c.channel === true) { const x = await channelJoin(req, { conversation: r.id }); if (x.status !== 200) return x; return { status: 200, body: { ok: true, conversation: r.id, kind: 'channel' } }; }
    let result = { status: 200, body: { ok: true, conversation: r.id, kind: 'group' } };
    await db.runTransaction(async tx => {
      const s = await tx.get(convs().doc(r.id)); if (!s.exists) { result = bad(404, 'link_not_found'); return; } const c = s.data();
      if ((c.members || []).includes(me)) return;
      if ((c.members || []).length >= CHAT_LIMITS.groupMembers) { result = bad(403, 'group_full'); return; }
      tx.set(convs().doc(r.id), { ...c, members: [...(c.members || []), me], unread: { ...(c.unread || {}), [me]: 0 } });
    });
    return result;
  }
  async function groupEdit(req, b) {
    const me = await whoAmI(req); if (!me) return bad(401, 'sign_in_required');
    const m = await member(me, b.conversation); if (m.err) return m.err;
    if (!m.group || m.c.channel === true) return bad(404, 'conversation_not_found');
    if (!can(m.c, me, 'edit')) return bad(403, 'not_allowed');
    const patch = {};
    if (b.name !== undefined) { const name = cleanMessage(typeof b.name === 'string' ? b.name : '').replace(/\n/g, ' '); if (!name || [...name].length > CHAT_LIMITS.groupName) return bad(400, 'invalid_group_name'); patch.name = name; }
    if (b.desc !== undefined) { if (typeof b.desc !== 'string') return bad(400, 'invalid_desc'); patch.desc = cleanMessage(b.desc).slice(0, CHAT_LIMITS.channelDesc); }
    const cref = convs().doc(b.conversation);
    if (b.photo !== undefined && b.photo !== null) {
      const v = b.photo;
      if (typeof v !== 'object' || typeof v.d !== 'string' || !v.d || v.d.length > CHAT_LIMITS.photoB64 || !B64_RE.test(v.d) || !v.d.startsWith('/9j/')) return bad(400, 'invalid_image');
      await cref.collection('images').doc('photo').set({ d: v.d, w: 256, h: 256, t: now() }); patch.photo = true;
    }
    if (!Object.keys(patch).length) return bad(400, 'nothing_to_change');
    await db.runTransaction(async tx => { const s = await tx.get(cref); if (!s.exists) return; tx.set(cref, { ...s.data(), ...patch }); });
    return { status: 200, body: { ok: true } };
  }
  async function groupPhoto(req, b) {
    const me = await whoAmI(req); if (!me) return bad(401, 'sign_in_required');
    const m = await member(me, b.conversation); if (m.err) return m.err;
    if (!m.group) return bad(404, 'conversation_not_found');
    const s = await convs().doc(b.conversation).collection('images').doc('photo').get();
    if (!s || !s.exists) return bad(404, 'image_not_found');
    return { status: 200, body: { ok: true, d: s.data().d, mime: 'image/jpeg' } };
  }
  // Remove a member / follower. Needs the remove permission; the owner can never be removed and only the owner can remove an admin.
  async function memberRemove(req, b) {
    const me = await whoAmI(req); if (!me) return bad(401, 'sign_in_required');
    const m = await member(me, b.conversation); if (m.err) return m.err;
    if (!m.group) return bad(404, 'conversation_not_found');
    if (!can(m.c, me, 'remove')) return bad(403, 'not_allowed');
    const p = await resolvePeer(me, b.wallet); if (p.err) return p.err;
    if (p.uid === m.c.owner || p.uid === me) return bad(400, 'cannot_remove');
    if (!(m.c.members || []).includes(p.uid)) return bad(404, 'not_a_member');
    if (m.c.admins && m.c.admins[p.uid] && m.c.owner !== me) return bad(403, 'not_allowed');
    const cref = convs().doc(b.conversation); let count = 0;
    await db.runTransaction(async tx => {
      const s = await tx.get(cref); if (!s.exists) return; const c = s.data();
      const members = (c.members || []).filter(u => u !== p.uid), unread = { ...(c.unread || {}) }, admins = { ...(c.admins || {}) };
      delete unread[p.uid]; delete admins[p.uid]; count = members.length; tx.set(cref, { ...c, members, unread, admins });
    });
    return { status: 200, body: { ok: true, count } };
  }
  // Owner only: make a member an admin with chosen permissions, change them, or take the role away.
  async function adminSet(req, b) {
    const me = await whoAmI(req); if (!me) return bad(401, 'sign_in_required');
    const m = await member(me, b.conversation); if (m.err) return m.err;
    if (!m.group) return bad(404, 'conversation_not_found');
    if (m.c.owner !== me) return bad(403, 'owner_only');
    const p = await resolvePeer(me, b.wallet); if (p.err) return p.err;
    if (p.uid === me) return bad(400, 'cannot_change_owner');
    if (!(m.c.members || []).includes(p.uid)) return bad(404, 'not_a_member');
    let perms = null;
    if (b.remove !== true) {
      if (!b.perms || typeof b.perms !== 'object') return bad(400, 'invalid_permissions');
      perms = {}; for (const k of PERM_KEYS[m.c.channel === true ? 'channel' : 'group']) perms[k] = b.perms[k] === true;
    }
    const cref = convs().doc(b.conversation);
    await db.runTransaction(async tx => {
      const s = await tx.get(cref); if (!s.exists) return; const c = s.data(); const admins = { ...(c.admins || {}) };
      if (perms) admins[p.uid] = perms; else delete admins[p.uid];
      tx.set(cref, { ...c, admins });
    });
    return { status: 200, body: { ok: true } };
  }
  async function adminList(req, b) {
    const me = await whoAmI(req); if (!me) return bad(401, 'sign_in_required');
    const m = await member(me, b.conversation); if (m.err) return m.err;
    if (!m.group) return bad(404, 'conversation_not_found');
    if (m.c.owner !== me) return bad(403, 'owner_only');
    const admins = []; for (const u of Object.keys(m.c.admins || {})) if ((m.c.members || []).includes(u)) admins.push({ ...(await identity(u, await wallets(u))), perms: m.c.admins[u] });
    return { status: 200, body: { ok: true, admins, kind: m.c.channel === true ? 'channel' : 'group' } };
  }
  // A member leaves (the owner leaving hands the group to the next member; the last member leaving deletes nothing, the group just stops listing).
  async function groupLeave(req, b) {
    const me = await whoAmI(req); if (!me) return bad(401, 'sign_in_required');
    const m = await member(me, b.conversation); if (m.err) return m.err;
    if (!m.group) return bad(404, 'conversation_not_found');
    if (m.c.channel === true && m.c.owner === me) return bad(400, 'owner_cannot_leave');
    const cref = convs().doc(b.conversation);
    await db.runTransaction(async tx => {
      const s = await tx.get(cref); if (!s.exists) return; const c = s.data();
      const members = (c.members || []).filter(u => u !== me); const unread = { ...(c.unread || {}) }; delete unread[me];
      const admins = { ...(c.admins || {}) }; delete admins[me];
      tx.set(cref, { ...c, members, unread, admins, owner: c.owner === me ? (members[0] || '') : c.owner });
    });
    return { status: 200, body: { ok: true } };
  }

  async function send(req, b) {
    const me = await whoAmI(req); if (!me) return bad(401, 'sign_in_required');
    if (typeof b.cid !== 'string' || !CID_RE.test(b.cid)) return bad(400, 'invalid_message_id');
    if (((b.voice !== undefined && b.voice !== null) || (b.image !== undefined && b.image !== null) || (b.video !== undefined && b.video !== null)) && b.text === undefined) b.text = '';
    if (typeof b.text !== 'string' || b.text.length > CHAT_LIMITS.text * 4) return bad(400, 'message_too_long');
    let text = cleanMessage(b.text), voice = null, image = null, video = null;
    if (b.video !== undefined && b.video !== null) {
      // Short video clip (10 s at most): compressed by the app, kept in its own document (never in the message row).
      const v = b.video;
      if (b.voice || b.image || typeof v !== 'object' || text || typeof v.d !== 'string' || !v.d || v.d.length > CHAT_LIMITS.videoB64 || !B64_RE.test(v.d)) return bad(400, 'invalid_video');
      const mime = typeof v.mime === 'string' ? v.mime.split(';')[0].trim().toLowerCase() : '';
      if (!VIDEO_MIME.has(mime) || !Number.isFinite(v.ms) || v.ms < CHAT_LIMITS.videoMinMs || v.ms > CHAT_LIMITS.videoMaxMs + 1500) return bad(400, 'invalid_video');
      if (!Number.isInteger(v.w) || !Number.isInteger(v.h) || v.w < 1 || v.h < 1 || v.w > CHAT_LIMITS.videoMaxSide || v.h > CHAT_LIMITS.videoMaxSide) return bad(400, 'invalid_video');
      video = { d: v.d, mime, ms: Math.round(v.ms), w: v.w, h: v.h };
    } else if (b.image !== undefined && b.image !== null) {
      // Picture: a JPEG compressed by the app, stored in its own document (never in the message row).
      const v = b.image;
      if (b.voice || typeof v !== 'object' || text || typeof v.d !== 'string' || !v.d || v.d.length > CHAT_LIMITS.imageB64 || !B64_RE.test(v.d) || !v.d.startsWith('/9j/')) return bad(400, 'invalid_image');
      if (!Number.isInteger(v.w) || !Number.isInteger(v.h) || v.w < 1 || v.h < 1 || v.w > CHAT_LIMITS.imageMaxSide || v.h > CHAT_LIMITS.imageMaxSide) return bad(400, 'invalid_image');
      image = { d: v.d, w: v.w, h: v.h };
    } else if (b.voice !== undefined && b.voice !== null) {
      // Voice note: audio travels as base64 in the request, is kept in its own small document (never in the message row), and is limited in size and length.
      const v = b.voice;
      if (typeof v !== 'object' || text || typeof v.d !== 'string' || !v.d || v.d.length > CHAT_LIMITS.voiceB64 || !B64_RE.test(v.d)) return bad(400, 'invalid_voice');
      const mime = typeof v.mime === 'string' ? v.mime.split(';')[0].trim().toLowerCase() : '';
      if (!VOICE_MIME.has(mime) || !Number.isFinite(v.ms) || v.ms < CHAT_LIMITS.voiceMinMs || v.ms > CHAT_LIMITS.voiceMaxMs + 2000) return bad(400, 'invalid_voice');
      voice = { d: v.d, mime, ms: Math.round(v.ms) };
    } else {
      if (!text) return bad(400, 'empty_message');
      if ([...text].length > CHAT_LIMITS.text) return bad(400, 'message_too_long');
    }
    const m = await member(me, b.conversation); if (m.err) return m.err;
    const id = b.conversation, mid = messageId(me, id, b.cid);
    if (m.group) return sendGroup(me, id, mid, b, m.c, text, voice, image, video);
    // Mutual follow is re-checked on EVERY send, not only when the conversation was created.
    const e = await eligibility(me, m.peer);
    if (!e.mutual) return bad(403, 'mutual_follow_required');
    const cref = convs().doc(id), mref = cref.collection('messages').doc(mid), nref = db.doc('notifications/msg_' + id + '_' + m.peer);
    let result = null;
    await db.runTransaction(async tx => {
      // ALL reads first. The block documents and the two follow edges that proved "mutual" are re-read INSIDE the transaction, so a
      // block or unfollow that lands between the checks above and this write makes the transaction fail instead of slipping a message through.
      const [cs, ms, ns] = [await tx.get(cref), await tx.get(mref), await tx.get(nref)];
      const bl = []; for (const path of blockPaths(me, m.peer)) bl.push(await tx.get(db.doc(path)));
      const ed = []; for (const path of e.edges) ed.push(await tx.get(db.doc(path)));
      if (bl.some(x => x && x.exists)) { result = bad(404, 'conversation_not_found'); return; }
      if (ed.length < 2 || ed.some(x => !x || !x.exists)) { result = bad(403, 'mutual_follow_required'); return; }
      if (ms.exists) { const d = ms.data(); result = { status: 200, body: { ok: true, id: mid, t: d.t, duplicate: true } }; return; }
      const c = cs.data(), t = now(), last = (c.lastSent || {})[me] || 0;
      if (t - last < CHAT_LIMITS.minGapMs) { result = bad(429, 'too_fast'); return; }
      tx.set(mref, video ? { from: me, text: '', t, cid: b.cid, kw: video.w, kh: video.h, kms: video.ms, kmime: video.mime } : image ? { from: me, text: '', t, cid: b.cid, iw: image.w, ih: image.h } : voice ? { from: me, text: '', t, cid: b.cid, vms: voice.ms, vmime: voice.mime } : { from: me, text, t, cid: b.cid });
      if (video) tx.set(cref.collection('videos').doc(mid), { d: video.d, mime: video.mime, ms: video.ms, w: video.w, h: video.h, from: me, t });
      if (image) tx.set(cref.collection('images').doc(mid), { d: image.d, w: image.w, h: image.h, from: me, t });
      if (voice) tx.set(cref.collection('voices').doc(mid), { d: voice.d, mime: voice.mime, ms: voice.ms, from: me, t });
      tx.set(cref, { ...c, lastAt: t, lastMessage: { from: me, text: video ? 'Video' : image ? 'Photo' : voice ? 'Voice message' : text.slice(0, 140), t }, lastSent: { ...(c.lastSent || {}), [me]: t }, unread: { ...(c.unread || {}), [m.peer]: ((c.unread || {})[m.peer] || 0) + 1 } });
      // ONE notification document per conversation per recipient (id is deterministic): new messages update it, they never pile up.
      // It carries no message text, only who/when/how many; it is only created here, i.e. never for blocked or non-mutual pairs.
      const prev = ns.exists ? ns.data() : null;
      tx.set(nref, { uid: m.peer, type: 'message', from: (e.edges[0] || '').slice('follows/'.length).split('_')[0], conversation: id, ts: t, read: false, count: ((prev && !prev.read && prev.count) || 0) + 1 });
      result = { status: 200, body: { ok: true, id: mid, t, duplicate: false } };
    });
    return result;
  }

  // Marks the conversation (and its single message notification) read for the CALLER only.
  async function markRead(me, id) {
    const cref = convs().doc(id), nref = db.doc('notifications/msg_' + id + '_' + me);
    await db.runTransaction(async tx => {
      const [s, ns] = [await tx.get(cref), await tx.get(nref)];
      if (s.exists) { const c = s.data(); tx.set(cref, { ...c, unread: { ...(c.unread || {}), [me]: 0 }, readAt: { ...(c.readAt || {}), [me]: now() } }); }
      if (ns.exists && ns.data().uid === me && !ns.data().read) tx.set(nref, { ...ns.data(), read: true, count: 0 });
    });
  }
  async function read(req, b) {
    const me = await whoAmI(req); if (!me) return bad(401, 'sign_in_required');
    const m = await member(me, b.conversation); if (m.err) return m.err;
    await markRead(me, b.conversation);
    return { status: 200, body: { ok: true } };
  }

  // Presence for the open conversation: the caller says "I am here" (and optionally "I am typing"), and gets back, for every OTHER member,
  // whether they typed in the last 6 s and when they were last seen. Only members of the conversation can read or write it.
  const PRES_TYPING_MS = 3500, PRES_REC_MS = 4000;
  async function presence(req, b) {
    const me = await whoAmI(req); if (!me) return bad(401, 'sign_in_required');
    const m = await member(me, b.conversation); if (m.err) return m.err;
    const t = now(), mine = db.doc('chatPresence/' + b.conversation + '_' + me);
    let prev = {}; try { const ps = await mine.get(); if (ps && ps.exists) prev = ps.data() || {}; } catch (e) { prev = {}; }
    await db.doc('chatPresence/u_' + me).set({ uid: me, seen: t });
    await mine.set({ conv: b.conversation, uid: me, seen: t, typing: b.typing === true ? t : (b.typing === false ? 0 : (prev.typing || 0)), rec: b.rec === true ? t : 0 });
    const peers = [];
    for (const u of (m.c.members || []).filter(x => x !== me).slice(0, 20)) {
      let d = {}; try { const ps = await db.doc('chatPresence/' + b.conversation + '_' + u).get(); if (ps && ps.exists) d = ps.data() || {}; } catch (e) { d = {}; }
      const pe = { u, typing: !!d.typing && t - d.typing < PRES_TYPING_MS, rec: !!d.rec && t - d.rec < PRES_REC_MS, seen: Number(d.seen) || 0 };
      if (m.group && (pe.typing || pe.rec)) { try { const i = await identity(u, await wallets(u)); pe.n = String(i.displayName || i.username || '').slice(0, 40); } catch (e) { pe.n = ''; } }
      peers.push(pe);
    }
    return { status: 200, body: { ok: true, now: t, peers } };
  }

  // Inbox presence: one call for all of the caller's direct chats. Marks the caller as seen, then returns for each peer
  // { conversation, typing, seen } (seen = the peer's last activity anywhere in the app's chat). Only people who share a chat see each other.
  async function presenceList(req) {
    const me = await whoAmI(req); if (!me) return bad(401, 'sign_in_required');
    const t = now();
    await db.doc('chatPresence/u_' + me).set({ uid: me, seen: t });
    const snap = await convs().where('members', 'array-contains', me).limit(20).get();
    const items = [];
    for (const d of snap.docs) {
      const c = d.data(); if (!c || c.group === true || !c.lastMessage) continue;
      const peer = (c.members || []).find(x => x !== me); if (!peer) continue;
      let g = {}, k = {};
      try { const p = await db.doc('chatPresence/u_' + peer).get(); if (p && p.exists) g = p.data() || {}; } catch (e) { g = {}; }
      try { const p = await db.doc('chatPresence/' + d.id + '_' + peer).get(); if (p && p.exists) k = p.data() || {}; } catch (e) { k = {}; }
      items.push({ conversation: d.id, typing: !!k.typing && t - k.typing < PRES_TYPING_MS, rec: !!k.rec && t - k.rec < PRES_REC_MS, seen: Math.max(Number(g.seen) || 0, Number(k.seen) || 0) });
    }
    return { status: 200, body: { ok: true, now: t, items } };
  }

  async function history(req, b) {
    const me = await whoAmI(req); if (!me) return bad(401, 'sign_in_required');
    const m = await member(me, b.conversation); if (m.err) return m.err;
    const limit = Math.min(CHAT_LIMITS.maxPage, Math.max(1, Number.isInteger(b.limit) ? b.limit : CHAT_LIMITS.page));
    let q = convs().doc(b.conversation).collection('messages');
    if (b.before !== undefined && b.before !== null) { if (!Number.isFinite(b.before) || b.before <= 0) return bad(400, 'invalid_cursor'); q = q.where('t', '<', b.before); }
    const snap = await q.orderBy('t', 'desc').limit(limit + 1).get();
    const rows = []; snap.docs.forEach(d => { const v = d.data(); rows.push(v.kw ? { id: d.id, mine: v.from === me, text: '', t: v.t, video: { w: v.kw, h: v.kh, ms: v.kms } } : v.iw ? { id: d.id, mine: v.from === me, text: '', t: v.t, image: { w: v.iw, h: v.ih } } : v.vms ? { id: d.id, mine: v.from === me, text: '', t: v.t, voice: { ms: v.vms } } : { id: d.id, mine: v.from === me, text: v.text, t: v.t }); });
    rows.sort((a, b) => b.t - a.t); // newest first (do not rely on the store's ordering)
    const more = rows.length > limit; if (more) rows.length = limit;
    if (m.group) {
      if (((m.c.unread || {})[me] || 0) > 0) await markRead(me, b.conversation);
      const ids = new Map(); const idOf = async uid => { if (!ids.has(uid)) ids.set(uid, await identity(uid, await wallets(uid))); return ids.get(uid); };
      const src = {}; snap.docs.forEach(d => { src[d.id] = d.data().from; });
      const people = {}; for (const r of rows) { if (r.mine) continue; const i = await idOf(src[r.id]); r.from = i.wallet; people[i.wallet] = { username: i.username, displayName: i.displayName, avatar: i.avatar }; }
      return { status: 200, body: { ok: true, messages: rows.reverse(), next: more ? rows[0].t : null, canSend: m.c.channel === true ? can(m.c, me, 'post') : true, perms: permsOf(m.c, me), group: { name: m.c.name, count: (m.c.members || []).length, photo: m.c.photo === true }, ...(m.c.channel === true ? { channel: { name: m.c.name, desc: m.c.desc || '', photo: m.c.photo === true, count: (m.c.members || []).length, owner: m.c.owner === me } } : {}), people, peer: { wallet: '', username: '', displayName: m.c.name, avatar: '' }, peerReadAt: 0 } };
    }
    const e = await eligibility(me, m.peer);
    // Opening history marks the conversation read for the caller only.
    if (((m.c.unread || {})[me] || 0) > 0) await markRead(me, b.conversation);
    const peer = { ...(await identity(m.peer, await wallets(m.peer))) };
    return { status: 200, body: { ok: true, messages: rows.reverse(), next: more ? rows[0].t : null, canSend: e.mutual, peer, peerReadAt: (m.c.readAt || {})[m.peer] || 0 } };
  }

  // Returns the audio of ONE voice note to a member of the conversation (blocked or foreign conversations answer 404 like every other chat route).
  async function voiceGet(req, b) {
    const me = await whoAmI(req); if (!me) return bad(401, 'sign_in_required');
    const m = await member(me, b.conversation); if (m.err) return m.err;
    if (typeof b.id !== 'string' || !MID_RE.test(b.id)) return bad(400, 'invalid_message_id');
    const s = await convs().doc(b.conversation).collection('voices').doc(b.id).get();
    if (!s || !s.exists) return bad(404, 'voice_not_found');
    const v = s.data();
    return { status: 200, body: { ok: true, d: v.d, mime: v.mime, ms: v.ms } };
  }

  async function videoGet(req, b) {
    const me = await whoAmI(req); if (!me) return bad(401, 'sign_in_required');
    const m = await member(me, b.conversation); if (m.err) return m.err;
    if (typeof b.id !== 'string' || !MID_RE.test(b.id)) return bad(400, 'invalid_message_id');
    const s = await convs().doc(b.conversation).collection('videos').doc(b.id).get();
    if (!s || !s.exists) return bad(404, 'video_not_found');
    const v = s.data();
    return { status: 200, body: { ok: true, d: v.d, mime: v.mime, ms: v.ms, w: v.w, h: v.h } };
  }

  async function imageGet(req, b) {
    const me = await whoAmI(req); if (!me) return bad(401, 'sign_in_required');
    const m = await member(me, b.conversation); if (m.err) return m.err;
    if (typeof b.id !== 'string' || !MID_RE.test(b.id)) return bad(400, 'invalid_message_id');
    const s = await convs().doc(b.conversation).collection('images').doc(b.id).get();
    if (!s || !s.exists) return bad(404, 'image_not_found');
    const v = s.data();
    return { status: 200, body: { ok: true, d: v.d, mime: 'image/jpeg', w: v.w, h: v.h } };
  }

  async function list(req) {
    const me = await whoAmI(req); if (!me) return bad(401, 'sign_in_required');
    const snap = await convs().where('members', 'array-contains', me).limit(50).get();
    const items = [];
    for (const d of snap.docs) {
      const c = d.data(); if (!c || !c.lastMessage) continue; // empty (never-used) conversations are not listed
      if (c.group === true) { items.push({ conversation: d.id, group: { name: c.name, count: (c.members || []).length }, ...(c.channel === true ? { channel: true } : {}), photo: c.photo === true, peer: { wallet: '', username: '', displayName: c.name, avatar: '' }, last: { mine: c.lastMessage.from === me, text: c.lastMessage.text, t: c.lastMessage.t, by: c.lastMessage.by || '' }, unread: (c.unread || {})[me] || 0, peerReadAt: 0, lastAt: c.lastAt || 0 }); continue; }
      const peer = c.members.find(x => x !== me);
      if (await isBlocked(me, peer)) continue;
      items.push({ conversation: d.id, peer: await identity(peer, await wallets(peer)), last: { mine: c.lastMessage.from === me, text: c.lastMessage.text, t: c.lastMessage.t }, unread: (c.unread || {})[me] || 0, peerReadAt: (c.readAt || {})[peer] || 0, lastAt: c.lastAt || 0 });
    }
    items.sort((a, b) => b.lastAt - a.lastAt);
    return { status: 200, body: { ok: true, items } };
  }
  // Called by the follow endpoint after a NEW follow edge was written. If that edge completed a mutual follow, both accounts get ONE
  // "you can now message each other" notification (deterministic id per edge => no duplicates, a re-follow after an unfollow gets a new one).
  async function mutualNotify(me, peer, stamp) {
    if (!me || !peer || me === peer || await isBlocked(me, peer)) return false;
    const e = await eligibility(me, peer); if (!e.mutual) return false;
    const conv = conversationId(me, peer), theirW = e.theirs[0] || '', myW = e.mine[0] || '';
    for (const [uid, from] of [[me, theirW], [peer, myW]]) {
      try { await db.doc('notifications/mutual_' + conv + '_' + uid + '_' + stamp).create({ uid, type: 'mutual', from, conversation: conv, ts: stamp, read: false }); } catch { /* already exists */ }
    }
    return true;
  }
  return { eligibility: eligibilityRoute, open, send, history, list, read, presence, presenceList, voice: voiceGet, image: imageGet, video: videoGet, mutualNotify, groupCreate, groupInfo, groupLeave, channelCreate, channelInfo, channelJoin, channelEdit, channelPhoto, groupAdd, groupEdit, groupPhoto, channelFollowers, memberRemove, adminSet, adminList, linkCheck, linkSet, linkResolve, linkJoin };
}
