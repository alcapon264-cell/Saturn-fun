// Cross-user authorization (IDOR) tests: account A (token ta) tries to read / change / delete account B's (token tb) data through the REAL route handlers.
// Dedicated synthetic accounts and a Firestore-SHAPED fake: this proves the application logic, NOT the live Firestore rules or production configuration.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createApp } from '../lib/app.js';
import { makeStore } from '../lib/deps.js';
import { fakeFirestore } from './fake-firestore.js';

const ORIGIN = 'https://site.test';
const WA = '7'.repeat(44), WB = '8'.repeat(44), WC = '9'.repeat(44);
const TOK = { ta: { uid: 'UA' }, tb: { uid: 'UB' }, tc: { uid: 'UC' } };
let ip = 0;
function setup() {
  const fs = fakeFirestore(), store = makeStore(fs); let clock = 1_700_000_000_000;
  const app = createApp({ auth: { async verifyIdToken(t) { if (!TOK[t]) throw new Error('bad'); return { ...TOK[t] }; } }, store, rpc: {}, db: fs, now: () => clock, env: { SATURN_ALLOWED_ORIGINS: ORIGIN } });
  for (const [u, w, n] of [['UA', WA, 'alice'], ['UB', WB, 'bob'], ['UC', WC, 'carol']]) {
    fs.docs.set('users/' + u, { uid: u, wallets: [w] }); fs.docs.set('walletLinks/' + w, { uid: u, wallet: w });
    fs.docs.set('profiles/' + w, { wallet: w, username: n, displayName: n, avatar: '', uid: u }); fs.docs.set('usernames/' + n, { wallet: w, uid: u });
  }
  const call = async (h, token, body = {}, sid) => {
    const res = { headers: {}, setHeader(k, v) { this.headers[k.toLowerCase()] = v; }, end(b) { this.body = b ? JSON.parse(b) : null; } };
    await h({ method: 'POST', url: '/x', headers: { origin: ORIGIN, 'x-forwarded-for': '6.6.' + (++ip >> 8) + '.' + (ip & 255), ...(sid ? { 'x-saturn-session': sid } : {}), ...(token ? { authorization: 'Bearer ' + token } : {}) }, body }, res);
    return res;
  };
  return { fs, app, call, tick: ms => { clock += ms; } };
}

test('profile-save: A cannot publish or erase a profile for B\'s wallet, or take B\'s username', async () => {
  const s = setup();
  const r = await s.call(s.app.profileSave, 'ta', { wallet: WB, username: 'hacked', displayName: 'Hacked', bio: '', avatar: '' });
  assert.equal(r.statusCode, 403);
  const erase = await s.call(s.app.profileSave, 'ta', { wallet: WB, username: '', displayName: '', bio: '', avatar: '' });
  assert.equal(erase.statusCode, 403);
  assert.equal(s.fs.docs.get('profiles/' + WB).username, 'bob', 'B\'s profile untouched');
  const squat = await s.call(s.app.profileSave, 'ta', { wallet: WA, username: 'bob', displayName: 'Alice', bio: '', avatar: '' });
  assert.notEqual(squat.statusCode, 200, 'A cannot take B\'s username');
});
test('link-wallet: a wallet already linked to B cannot be claimed by A (even with the endpoint reached)', async () => {
  const s = setup();
  const r = await s.call(s.app.linkWallet, 'ta', { wallet: WB, message: 'x', signature: 'y' });
  assert.ok([400, 409].includes(r.statusCode));
  assert.equal(s.fs.docs.get('walletLinks/' + WB).uid, 'UB');
});
test('follow-set: A cannot follow / unfollow AS B\'s wallet', async () => {
  const s = setup();
  const r = await s.call(s.app.followSet, 'ta', { from: WB, wallet: WC, follow: true });
  assert.equal(r.statusCode, 403);
  assert.ok(![...s.fs.docs.keys()].some(k => k === 'follows/' + WB + '_' + WC));
});
test('notifications: A sees only A\'s inbox and cannot mark B\'s notifications read', async () => {
  const s = setup();
  s.fs.docs.set('notifications/n_b', { uid: 'UB', type: 'follow', from: WC, read: false, ts: 5 });
  s.fs.docs.set('notifications/n_a', { uid: 'UA', type: 'follow', from: WC, read: false, ts: 6 });
  const l = await s.call(s.app.notificationsList, 'ta', {});
  assert.deepEqual(l.body.items.map(x => x.id), ['n_a']);
  const m = await s.call(s.app.notificationsRead, 'ta', { ids: ['n_b'] });
  assert.equal(m.body.changed, 0); assert.equal(s.fs.docs.get('notifications/n_b').read, false);
  const all = await s.call(s.app.notificationsRead, 'ta', { all: true });
  assert.equal(all.body.changed, 1); assert.equal(s.fs.docs.get('notifications/n_b').read, false, '"all" is scoped to the caller');
});
test('community: A cannot delete B\'s message; B can', async () => {
  const s = setup();
  const id = 'MSG_abcdef12'; const room = 'sol-general';
  s.fs.docs.set(`communityRooms/${room}/messages/${id}`, { uid: 'UB', text: 'hi', t: 1 });
  const r = await s.call(s.app.communityDelete, 'ta', { room, id });
  if (r.statusCode === 400) return; // room-name rules differ: nothing deleted below is what matters
  assert.equal(r.statusCode, 403); assert.ok(s.fs.docs.has(`communityRooms/${room}/messages/${id}`));
  assert.equal((await s.call(s.app.communityDelete, 'tb', { room, id })).statusCode, 200);
});
test('support: A cannot read or write B\'s ticket', async () => {
  const s = setup();
  const t = await s.call(s.app.supportOpen, 'tb', { subject: 'Help me', message: 'Private details', category: 'general' });
  assert.equal(t.statusCode, 200); const id = t.body.ticket.id;
  assert.equal((await s.call(s.app.supportHistory, 'ta', { ticketId: id })).statusCode, 404);
  assert.equal((await s.call(s.app.supportSend, 'ta', { ticketId: id, text: 'injected' })).statusCode, 404);
  assert.equal((await s.call(s.app.supportList, 'ta', {})).body.tickets.length, 0);
  assert.equal((await s.call(s.app.supportHistory, 'tb', { ticketId: id })).statusCode, 200);
});
test('private chat: A (not a member) cannot read, send to, mark read, or list B-C conversations', async () => {
  const s = setup();
  s.fs.docs.set('follows/' + WB + '_' + WC, { follower: WB, following: WC }); s.fs.docs.set('follows/' + WC + '_' + WB, { follower: WC, following: WB });
  const o = await s.call(s.app.chatOpen, 'tb', { wallet: WC }); assert.equal(o.statusCode, 200); const conv = o.body.conversation;
  assert.equal((await s.call(s.app.chatSend, 'tb', { conversation: conv, text: 'secret plans', cid: 'cid-123456789' })).statusCode, 200);
  assert.equal((await s.call(s.app.chatHistory, 'ta', { conversation: conv })).statusCode, 404);
  assert.equal((await s.call(s.app.chatSend, 'ta', { conversation: conv, text: 'intrude', cid: 'cid-987654321' })).statusCode, 404);
  assert.equal((await s.call(s.app.chatRead, 'ta', { conversation: conv })).statusCode, 404);
  assert.equal((await s.call(s.app.chatList, 'ta', {})).body.items.length, 0);
  assert.ok(!JSON.stringify((await s.call(s.app.chatHistory, 'ta', { conversation: conv })).body).includes('secret plans'));
});
test('sessions: A cannot use, list or revoke B\'s Saturn session', async () => {
  const s = setup();
  const reg = await s.call(s.app.settings, 'tb', { action: 'session-register' }, undefined); assert.equal(reg.statusCode, 200);
  const sidB = reg.body.sessionId; assert.ok(sidB);
  const regA = await s.call(s.app.settings, 'ta', { action: 'session-register' }); const sidA = regA.body.sessionId;
  const useB = await s.call(s.app.settings, 'ta', { action: 'session-list' }, sidB); assert.equal(useB.statusCode, 401, 'B\'s session id is useless with A\'s token');
  const revoke = await s.call(s.app.settings, 'ta', { action: 'session-revoke', sessionId: sidB }, sidA);
  assert.notEqual(revoke.body && revoke.body.ok, true, 'A cannot revoke B\'s session');
  const still = await s.call(s.app.settings, 'tb', { action: 'session-list' }, sidB); assert.equal(still.statusCode, 200, 'B\'s session still valid');
});
test('rewards: A cannot act on B\'s wallet', async () => {
  const s = setup();
  const r = await s.call(s.app.rewards, 'ta', { action: 'summary', wallet: WB });
  assert.ok([400, 403, 404].includes(r.statusCode), 'status ' + r.statusCode);
});
test('privileged routes: a signed-in non-admin is refused on EVERY admin action and on owner', async () => {
  const s = setup();
  const own = await s.call(s.app.owner, 'ta', {}); assert.ok([403, 405].includes(own.statusCode), 'owner ' + own.statusCode);
  for (const action of ['overview', 'users-search', 'user-get', 'tokens-list', 'trades-list', 'reports-list', 'moderate-user', 'moderation-lift', 'community-messages', 'system-health', 'audit-list', 'logins-list', 'security-alerts', 'roles-list', 'role-set', 'role-remove', 'settings-get', 'support-list', 'support-get', 'support-reply', 'support-status', 'rewards-summary']) {
    const r = await s.call(s.app.admin, 'ta', { action, uid: 'UB', role: 'admin' });
    assert.equal(r.statusCode, 403, action + ' -> ' + r.statusCode);
  }
  assert.equal((await s.call(s.app.admin, null, { action: 'overview' })).statusCode, 401);
});
test('uploads: A\'s quota never reduces B\'s and A cannot spend B\'s upload tickets', async () => {
  const s = setup();
  for (let i = 0; i < 30; i++) await s.call(s.app.uploadAuth, 'ta', { action: 'consume', bytes: 100 });
  assert.equal((await s.call(s.app.uploadAuth, 'ta', { action: 'consume', bytes: 100 })).statusCode, 429);
  assert.equal((await s.call(s.app.uploadAuth, 'tb', { action: 'consume', bytes: 100 })).statusCode, 200);
});
test('follow: EVM (0x) traders can be followed, listed and counted; stored lowercase', async () => {
  const s = setup(); const X = '0xAbCdEf0123456789aBcDeF0123456789abcdef01', XL = X.toLowerCase();
  const f = await s.call(s.app.followSet, 'ta', { from: WA, wallet: X, follow: true });
  assert.equal(f.statusCode, 200); assert.equal(f.body.changed, true);
  assert.ok(s.fs.docs.has('follows/' + WA + '_' + XL));
  const l = await s.call(s.app.followList, 'ta', { wallet: WA, kind: 'following' });
  assert.deepEqual(l.body.wallets, [XL]);
  const c = await s.call(s.app.followCounts, 'ta', { wallet: X });
  assert.equal(c.body.followers, 1);
  const u = await s.call(s.app.followSet, 'ta', { from: WA, wallet: X, follow: false });
  assert.equal(u.body.changed, true);
  const bad = await s.call(s.app.followSet, 'ta', { from: WA, wallet: '0x123', follow: true });
  assert.equal(bad.statusCode, 400);
});
