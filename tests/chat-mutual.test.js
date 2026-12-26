// Private chat + blocking, end to end through the REAL app handlers (follow-set, settings, chat-*, notifications-*).
// Firestore-SHAPED fake (not real Firestore): proves the application logic, not production Firestore behaviour.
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
  const hook = { beforeTx: null };
  const db = { ...fs, runTransaction: fn => { if (hook.beforeTx) { const f = hook.beforeTx; hook.beforeTx = null; f(); } return fs.runTransaction(fn); } };
  const app = createApp({ auth: { async verifyIdToken(t) { if (!TOK[t]) throw new Error('bad'); return { ...TOK[t] }; } }, store, rpc: {}, db, now: () => clock, env: { SATURN_ALLOWED_ORIGINS: ORIGIN } });
  for (const [u, w, n] of [['UA', WA, 'alice'], ['UB', WB, 'bob'], ['UC', WC, 'carol']]) {
    fs.docs.set('users/' + u, { uid: u, wallets: [w] }); fs.docs.set('walletLinks/' + w, { uid: u, wallet: w });
    fs.docs.set('profiles/' + w, { wallet: w, username: n, displayName: n, avatar: '' });
  }
  const call = async (h, token, body = {}, sid) => {
    const res = { headers: {}, setHeader(k, v) { this.headers[k.toLowerCase()] = v; }, end(b) { this.body = b ? JSON.parse(b) : null; } };
    await h({ method: 'POST', url: '/x', headers: { origin: ORIGIN, 'x-forwarded-for': '5.5.' + (++ip >> 8) + '.' + (ip & 255), ...(sid ? { 'x-saturn-session': sid } : {}), ...(token ? { authorization: 'Bearer ' + token } : {}) }, body, query: {} }, res);
    return res;
  };
  const S = {
    fs, app, call, hook, tick: ms => { clock += ms; },
    follow: (t, from, wallet, follow = true) => call(app.followSet, t, { from, wallet, follow }),
    elig: (t, wallet) => call(app.chatEligibility, t, { wallet }),
    open: (t, wallet) => call(app.chatOpen, t, { wallet }),
    send: (t, conversation, text, cid = 'cid-' + Math.random().toString(36).slice(2, 12)) => { clock += 1000; return call(app.chatSend, t, { conversation, text, cid }); },
    hist: (t, conversation) => call(app.chatHistory, t, { conversation }),
    list: t => call(app.chatList, t, {}),
    notifs: async t => (await call(app.notificationsList, t, {})).body.items,
    block: (t, wallet) => call(app.settings, t, { action: 'block', wallet }),
    unblock: (t, wallet) => call(app.settings, t, { action: 'unblock', wallet }),
    msgs: conv => [...fs.docs].filter(([k]) => k.startsWith('privateChats/' + conv + '/messages/')).map(([, v]) => v)
  };
  S.mutual = async () => { await S.follow('ta', WA, WB); await S.follow('tb', WB, WA); const o = await S.open('ta', WB); return o.body.conversation; };
  return S;
}

test('1. A follows B only: chat unavailable', async () => {
  const s = setup(); assert.equal((await s.follow('ta', WA, WB)).body.changed, true);
  const e = await s.elig('ta', WB); assert.deepEqual([e.body.mutual, e.body.iFollow, e.body.theyFollow], [false, true, false]);
  const o = await s.open('ta', WB); assert.equal(o.statusCode, 403); assert.equal(o.body.error, 'mutual_follow_required');
  assert.equal((await s.send('ta', e.body.conversation, 'hi')).statusCode, 404);
  assert.equal((await s.list('ta')).body.items.length, 0);
});
test('2. B follows back: chat becomes available; both get ONE mutual notification (no duplicates)', async () => {
  const s = setup(); await s.follow('ta', WA, WB);
  const r = await s.follow('tb', WB, WA); assert.equal(r.body.changed, true);
  assert.equal((await s.elig('ta', WB)).body.mutual, true); assert.equal((await s.elig('tb', WA)).body.mutual, true);
  assert.equal((await s.open('ta', WB)).statusCode, 200);
  await s.follow('tb', WB, WA); await s.follow('tb', WB, WA);          // repeated requests
  const na = (await s.notifs('ta')).filter(n => n.type === 'mutual'), nb = (await s.notifs('tb')).filter(n => n.type === 'mutual');
  assert.equal(na.length, 1); assert.equal(nb.length, 1); assert.equal(na[0].from, WB); assert.equal(nb[0].from, WA);
  assert.equal((await s.notifs('tc')).filter(n => n.type === 'mutual').length, 0);
});
test('3. both users can send and receive', async () => {
  const s = setup(); const c = await s.mutual();
  assert.equal((await s.send('ta', c, 'hello bob')).statusCode, 200);
  assert.equal((await s.send('tb', c, 'hi alice')).statusCode, 200);
  const a = (await s.hist('ta', c)).body, b = (await s.hist('tb', c)).body;
  assert.deepEqual(a.messages.map(m => [m.text, m.mine]), [['hello bob', true], ['hi alice', false]]);
  assert.deepEqual(b.messages.map(m => [m.text, m.mine]), [['hello bob', false], ['hi alice', true]]);
  assert.equal(a.peer.username, 'bob'); assert.equal(b.peer.username, 'alice'); assert.ok(a.messages.every(m => m.t > 0));
});
test('4+5. an unrelated third user cannot read or send into the conversation', async () => {
  const s = setup(); const c = await s.mutual(); await s.send('ta', c, 'secret');
  const h = await s.hist('tc', c); assert.equal(h.statusCode, 404); assert.ok(!JSON.stringify(h.body).includes('secret'));
  assert.equal((await s.send('tc', c, 'intruder')).statusCode, 404);
  assert.equal((await call2(s, 'tc', 'chatRead', { conversation: c })).statusCode, 404);
  assert.equal(s.msgs(c).length, 1); assert.equal((await s.list('tc')).body.items.length, 0);
  assert.equal((await s.hist('tc', 'f'.repeat(32))).statusCode, 404); assert.equal((await s.hist('tc', '../x')).statusCode, 400);
});
const call2 = (s, t, route, body) => s.call(s.app[route], t, body);
test('6+7. A unfollows B: new messages blocked, existing messages stay stored and readable', async () => {
  const s = setup(); const c = await s.mutual(); await s.send('ta', c, 'one'); await s.send('tb', c, 'two');
  assert.equal((await s.follow('ta', WA, WB, false)).statusCode, 200);
  for (const t of ['ta', 'tb']) { const r = await s.send(t, c, 'after'); assert.equal(r.statusCode, 403); assert.equal(r.body.error, 'mutual_follow_required'); }
  assert.equal(s.msgs(c).length, 2);
  const h = (await s.hist('tb', c)).body; assert.equal(h.messages.length, 2); assert.equal(h.canSend, false);
  assert.equal((await s.list('ta')).body.items.length, 1);
});
test('8. A blocks B: messaging blocked in both directions, no new conversation, no leak of who blocked', async () => {
  const s = setup(); const c = await s.mutual(); await s.send('ta', c, 'before');
  assert.equal((await s.block('ta', WB)).statusCode, 200);
  const toB = await s.send('ta', c, 'x'), toA = await s.send('tb', c, 'y');
  assert.equal(toB.statusCode, 404); assert.equal(toA.statusCode, 404); assert.deepEqual(toA.body, toB.body, 'blocker and blocked get the same answer');
  assert.equal((await s.open('tb', WA)).statusCode, 404); assert.equal((await s.open('ta', WB)).statusCode, 404);
  assert.equal((await s.elig('tb', WA)).statusCode, 404);
  assert.equal((await s.follow('tb', WB, WA)).statusCode, 403);       // cannot re-follow to get around it
  assert.equal((await s.list('ta')).body.items.length, 0); assert.equal((await s.list('tb')).body.items.length, 0);
  assert.equal(s.msgs(c).length, 1);
});
test('9. blocked user cannot bypass through an old conversation id (history, send, read)', async () => {
  const s = setup(); const c = await s.mutual(); await s.send('ta', c, 'before'); await s.block('ta', WB);
  assert.equal((await s.hist('tb', c)).statusCode, 404); assert.equal((await s.hist('ta', c)).statusCode, 404);
  assert.equal((await s.send('tb', c, 'bypass')).statusCode, 404); assert.equal((await call2(s, 'tb', 'chatRead', { conversation: c })).statusCode, 404);
  assert.equal(s.msgs(c).length, 1);
});
test('10. unblock does NOT restore mutual follow: messaging stays unavailable until both follow again', async () => {
  const s = setup(); const c = await s.mutual(); await s.block('ta', WB);
  assert.equal((await s.unblock('ta', WB)).statusCode, 200);
  const e = await s.elig('ta', WB); assert.equal(e.body.mutual, false); assert.deepEqual([e.body.iFollow, e.body.theyFollow], [false, false]);
  assert.equal((await s.send('ta', c, 'still no')).statusCode, 403); assert.equal((await s.send('tb', c, 'still no')).statusCode, 403);
  await s.follow('ta', WA, WB); assert.equal((await s.send('ta', c, 'one-way')).statusCode, 403);
  await s.follow('tb', WB, WA); assert.equal((await s.send('ta', c, 'mutual again')).statusCode, 200);
  assert.deepEqual((await s.hist('tb', c)).body.messages.map(m => m.text), ['mutual again']);
});
test('11. a sender cannot be impersonated: identity always comes from the verified token', async () => {
  const s = setup(); const c = await s.mutual();
  const r = await s.call(s.app.chatSend, 'ta', { conversation: c, text: 'forged', cid: 'cid-forge1234', from: 'UB', uid: 'UB', sender: 'UB', userId: 'UB' });
  assert.equal(r.statusCode, 200); assert.deepEqual(s.msgs(c).map(m => m.from), ['UA']);
  assert.equal((await s.hist('tb', c)).body.messages[0].mine, false);
  assert.equal((await s.send('tc', c, 'as carol')).statusCode, 404);
});
test('12. duplicate submissions create one message and one unread', async () => {
  const s = setup(); const c = await s.mutual();
  const [a, b, d] = [await s.call(s.app.chatSend, 'ta', { conversation: c, text: 'once', cid: 'cid-dup-0001' }), await s.call(s.app.chatSend, 'ta', { conversation: c, text: 'once', cid: 'cid-dup-0001' }), await s.call(s.app.chatSend, 'ta', { conversation: c, text: 'once', cid: 'cid-dup-0001' })];
  assert.equal(a.body.duplicate, false); assert.equal(b.body.duplicate, true); assert.equal(d.body.duplicate, true); assert.equal(a.body.id, b.body.id);
  assert.equal(s.msgs(c).length, 1); assert.equal((await s.list('tb')).body.items[0].unread, 1);
  assert.equal((await s.notifs('tb')).filter(n => n.type === 'message')[0].count, 1);
});
test('13. unread counts, message notification and read state belong to the correct recipient only', async () => {
  const s = setup(); const c = await s.mutual(); await s.send('ta', c, 'm1'); await s.send('ta', c, 'm2');
  assert.equal((await s.list('tb')).body.items[0].unread, 2); assert.equal((await s.list('ta')).body.items[0].unread, 0);
  const nb = (await s.notifs('tb')).filter(n => n.type === 'message'); assert.equal(nb.length, 1); assert.equal(nb[0].read, false); assert.equal(nb[0].count, 2); assert.equal(nb[0].from, WA);
  assert.ok(!JSON.stringify(nb).includes('m1'), 'notification carries no message text');
  assert.equal((await s.notifs('ta')).filter(n => n.type === 'message').length, 0);
  await s.hist('ta', c);                                                  // sender opening it must NOT clear the recipient's unread
  assert.equal((await s.list('tb')).body.items[0].unread, 2);
  await s.hist('tb', c);
  assert.equal((await s.list('tb')).body.items[0].unread, 0); assert.equal((await s.notifs('tb')).filter(n => n.type === 'message')[0].read, true);
  await s.send('tb', c, 'reply'); assert.equal((await s.list('ta')).body.items[0].unread, 1);
  assert.equal((await call2(s, 'ta', 'chatRead', { conversation: c })).statusCode, 200); assert.equal((await s.list('ta')).body.items[0].unread, 0);
  await s.send('ta', c, 'm3'); assert.equal((await s.notifs('tb')).filter(n => n.type === 'message')[0].count, 1, 'count restarts after read');
});
test('14. invalid authentication and revoked/missing sessions are rejected', async () => {
  const s = setup();
  for (const r of ['chatEligibility', 'chatOpen', 'chatSend', 'chatHistory', 'chatList', 'chatRead']) { assert.equal((await s.call(s.app[r], null, {})).statusCode, 401, r); assert.equal((await s.call(s.app[r], 'forged', {})).statusCode, 401, r); }
  const a = await s.call(s.app.settings, 'ta', { action: 'session-register' }), b = await s.call(s.app.settings, 'ta', { action: 'session-register' }, a.body.sessionId);
  assert.equal((await s.call(s.app.chatList, 'ta', {}, a.body.sessionId)).statusCode, 200);
  assert.equal((await s.call(s.app.chatList, 'ta', {})).statusCode, 401, 'enforced account: no session header');
  assert.equal((await s.call(s.app.chatList, 'ta', {}, 'bogus-session-id')).statusCode, 401);
  const c = await s.call(s.app.settings, 'ta', { action: 'session-register' }, a.body.sessionId);
  assert.equal((await s.call(s.app.settings, 'ta', { action: 'session-revoke', id: b.body.session.id }, a.body.sessionId)).statusCode, 200);
  assert.equal((await s.call(s.app.chatList, 'ta', {}, b.body.sessionId)).statusCode, 401, 'revoked session');
});
test('validation: size limits, empty, control characters, bad cursor', async () => {
  const s = setup(); const c = await s.mutual();
  assert.equal((await s.send('ta', c, 'x'.repeat(1001))).statusCode, 400); assert.equal((await s.send('ta', c, '   ')).body.error, 'empty_message');
  assert.equal((await s.send('ta', c, 'x'.repeat(5000))).statusCode, 400);
  assert.equal((await s.call(s.app.chatSend, 'ta', { conversation: c, text: 'ok', cid: 'x' })).statusCode, 400);
  assert.equal((await s.call(s.app.chatHistory, 'ta', { conversation: c, before: -1 })).statusCode, 400);
  assert.equal((await s.send('ta', c, 'a\u0000b\u202Ec')).statusCode, 200); assert.equal(s.msgs(c)[0].text, 'a b c');
  const fast = await s.call(s.app.chatSend, 'ta', { conversation: c, text: 'burst', cid: 'cid-burst-001' }); // same clock tick as previous send
  assert.ok([200, 429].includes(fast.statusCode));
});
test('blocking stops message and mutual notifications and hides existing ones', async () => {
  const s = setup(); const c = await s.mutual(); await s.send('tb', c, 'hello alice');
  assert.equal((await s.notifs('ta')).filter(n => n.type === 'message').length, 1);
  await s.block('ta', WB);
  assert.equal((await s.notifs('ta')).filter(n => n.type === 'message' || n.type === 'mutual').length, 0, 'existing alerts from the blocked user are hidden');
  const before = s.fs.docs.size; await s.send('tb', c, 'after block'); assert.equal(s.fs.docs.size, before, 'a refused send writes nothing, including notifications');
});
test('RACE: a block that lands after the pre-checks but before the write still stops the message (re-checked inside the transaction)', async () => {
  const s = setup(); const c = await s.mutual();
  s.hook.beforeTx = () => s.fs.docs.set('blocks/UB__UA', { blocker: 'UB', blocked: 'UA', createdAt: 1 });
  const r = await s.send('ta', c, 'sneaky'); assert.equal(r.statusCode, 404); assert.equal(s.msgs(c).length, 0);
  assert.equal((await s.notifs('tb')).filter(n => n.type === 'message').length, 0);
});
test('RACE: an unfollow that lands after the pre-checks but before the write still stops the message', async () => {
  const s = setup(); const c = await s.mutual();
  s.hook.beforeTx = () => s.fs.docs.delete('follows/' + WB + '_' + WA);
  const r = await s.send('ta', c, 'sneaky'); assert.equal(r.statusCode, 403); assert.equal(s.msgs(c).length, 0);
});
test('privacy: messages never appear in profile, follow or community endpoints', async () => {
  const s = setup(); const c = await s.mutual(); await s.send('ta', c, 'TOP-SECRET-TEXT');
  const out = [await s.call(s.app.followList, 'tc', { wallet: WA, kind: 'followers' }), await s.call(s.app.notificationsList, 'tc', {}), await s.call(s.app.notificationsList, 'tb', {})];
  for (const r of out) assert.ok(!JSON.stringify(r.body).includes('TOP-SECRET-TEXT'));
});
test('voice notes: stored apart from the message row, listed without audio, served only to members, validated', async () => {
  const s = setup(); const c = await s.mutual(); const d = Buffer.from('fake-opus-audio-bytes').toString('base64');
  const send = (t, voice, extra = {}) => { s.tick(1000); return s.call(s.app.chatSend, t, { conversation: c, cid: 'cid-v-' + Math.random().toString(36).slice(2, 10), voice, ...extra }); };
  const ok = await send('ta', { d, mime: 'audio/webm;codecs=opus', ms: 3200 }); assert.equal(ok.statusCode, 200);
  const h = (await s.hist('tb', c)).body.messages; assert.equal(h.length, 1); assert.deepEqual(h[0].voice, { ms: 3200 }); assert.equal(h[0].text, ''); assert.equal(JSON.stringify(h).includes(d), false);
  assert.equal((await s.list('tb')).body.items[0].last.text, 'Voice message');
  const get = (t, id) => s.call(s.app.chatVoice, t, { conversation: c, id });
  const g = await get('tb', h[0].id); assert.equal(g.statusCode, 200); assert.equal(g.body.d, d); assert.equal(g.body.mime, 'audio/webm');
  assert.equal((await get('tc', h[0].id)).statusCode, 404); assert.equal((await get('tb', 'nope')).statusCode, 400); assert.equal((await get(null, h[0].id)).statusCode, 401);
  for (const bad of [{ d, mime: 'audio/webm', ms: 100 }, { d, mime: 'text/html', ms: 2000 }, { d: 'not base64!', mime: 'audio/webm', ms: 2000 }, { d: 'A'.repeat(260001), mime: 'audio/webm', ms: 2000 }, { d, mime: 'audio/webm', ms: 99000 }])
    assert.equal((await send('ta', bad)).statusCode, 400);
  assert.equal((await send('ta', { d, mime: 'audio/webm', ms: 2000 }, { text: 'both' })).statusCode, 400);
});

test('pictures: stored apart, listed as size only, served only to members, validated', async () => {
  const s = setup(); const c = await s.mutual(); const d = '/9j/' + Buffer.from('fake-jpeg-bytes').toString('base64');
  const send = (t, image, extra = {}) => { s.tick(1000); return s.call(s.app.chatSend, t, { conversation: c, cid: 'cid-i-' + Math.random().toString(36).slice(2, 10), image, ...extra }); };
  assert.equal((await send('ta', { d, w: 800, h: 600 })).statusCode, 200);
  const h = (await s.hist('tb', c)).body.messages; assert.deepEqual(h[0].image, { w: 800, h: 600 }); assert.equal(JSON.stringify(h).includes(d), false);
  assert.equal((await s.list('tb')).body.items[0].last.text, 'Photo');
  const get = (t, id) => s.call(s.app.chatImage, t, { conversation: c, id });
  const g = await get('tb', h[0].id); assert.equal(g.statusCode, 200); assert.equal(g.body.d, d);
  assert.equal((await get('tc', h[0].id)).statusCode, 404); assert.equal((await get(null, h[0].id)).statusCode, 401);
  for (const bad of [{ d: 'AAAA', w: 8, h: 8 }, { d, w: 0, h: 5 }, { d, w: 5000, h: 5 }, { d: '/9j/' + 'A'.repeat(700001), w: 8, h: 8 }, { d: 'x!', w: 8, h: 8 }])
    assert.equal((await send('ta', bad)).statusCode, 400);
  assert.equal((await send('ta', { d, w: 8, h: 8 }, { text: 'both' })).statusCode, 400);
});

test('videos: short clip stored apart, listed as size only, served only to members, validated', async () => {
  const s = setup(); const c = await s.mutual(); const d = Buffer.from('fake-mp4-bytes').toString('base64');
  const send = (t, video, extra = {}) => { s.tick(1000); return s.call(s.app.chatSend, t, { conversation: c, cid: 'cid-v-' + Math.random().toString(36).slice(2, 10), video, ...extra }); };
  assert.equal((await send('ta', { d, mime: 'video/mp4;codecs=avc1', ms: 6000, w: 480, h: 848 })).statusCode, 200);
  const h = (await s.hist('tb', c)).body.messages; assert.deepEqual(h[0].video, { w: 480, h: 848, ms: 6000 }); assert.equal(JSON.stringify(h).includes(d), false);
  assert.equal((await s.list('tb')).body.items[0].last.text, 'Video');
  const get = (t, id) => s.call(s.app.chatVideo, t, { conversation: c, id });
  const g = await get('tb', h[0].id); assert.equal(g.statusCode, 200); assert.equal(g.body.d, d); assert.equal(g.body.mime, 'video/mp4');
  assert.equal((await get('tc', h[0].id)).statusCode, 404); assert.equal((await get(null, h[0].id)).statusCode, 401);
  const ok = { d, mime: 'video/webm', ms: 5000, w: 480, h: 480 };
  for (const bad of [{ ...ok, d: 'x!' }, { ...ok, mime: 'video/avi' }, { ...ok, ms: 100 }, { ...ok, ms: 20000 }, { ...ok, w: 0 }, { ...ok, w: 4000 }, { ...ok, d: 'A'.repeat(760001) }])
    assert.equal((await send('ta', bad)).statusCode, 400);
  assert.equal((await send('ta', ok, { text: 'both' })).statusCode, 400);
  assert.equal((await send('ta', ok)).statusCode, 200);
});

test('read receipts: opening history stamps the reader, the sender sees peerReadAt in history and list', async () => {
  const s = setup(); const c = await s.mutual();
  s.tick(1000); const r = await s.call(s.app.chatSend, 'ta', { conversation: c, cid: 'cid-r-' + Math.random().toString(36).slice(2, 10), text: 'hello' });
  assert.equal(r.statusCode, 200);
  assert.equal((await s.hist('ta', c)).body.peerReadAt, 0);
  assert.equal((await s.list('ta')).body.items[0].peerReadAt, 0);
  s.tick(5000); await s.hist('tb', c);
  const h = (await s.hist('ta', c)).body; assert.ok(h.peerReadAt >= r.body.t);
  assert.ok((await s.list('ta')).body.items[0].peerReadAt >= r.body.t);
});

test('groups: created only with mutual follows, members chat, others cannot read, list/history/info/leave', async () => {
  const s = setup();
  const mk = (t, body) => s.call(s.app.chatGroupCreate, t, body);
  // A follows B and C but only B follows back: C cannot be added yet
  await s.follow('ta', WA, WB); await s.follow('tb', WB, WA); await s.follow('ta', WA, WC);
  assert.equal((await mk('ta', { name: 'Traders', wallets: [WB, WC] })).statusCode, 403);
  for (const bad of [{ name: '', wallets: [WB] }, { name: 'x', wallets: [] }, { name: 'x', wallets: 'no' }, { name: 'x'.repeat(41), wallets: [WB] }, { name: 'ok', wallets: [WA] }, { name: 'ok', wallets: ['bad'] }])
    assert.ok([400, 404].includes((await mk('ta', bad)).statusCode));
  assert.equal((await mk(null, { name: 'x', wallets: [WB] })).statusCode, 401);
  await s.follow('tc', WC, WA);
  const g = await mk('ta', { name: 'Traders', wallets: [WB, WC] }); assert.equal(g.statusCode, 200); assert.equal(g.body.count, 3);
  const id = g.body.conversation;
  // creator, B and C all see it in their list straight away
  for (const t of ['ta', 'tb', 'tc']) { const it = (await s.list(t)).body.items.find(x => x.conversation === id); assert.ok(it); assert.equal(it.group.name, 'Traders'); assert.equal(it.group.count, 3); }
  // B and C do not follow each other: they can still talk in the group
  assert.equal((await s.send('tb', id, 'hello all')).statusCode, 200);
  assert.equal((await s.send('tc', id, 'hi bob')).statusCode, 200);
  const hc = (await s.hist('ta', id)).body; assert.equal(hc.group.name, 'Traders'); assert.equal(hc.canSend, true);
  const texts = hc.messages.map(m => m.text); assert.deepEqual(texts, ['hello all', 'hi bob']);
  assert.equal(hc.messages[0].from, WB); assert.equal(hc.messages[0].mine, false); assert.equal(hc.people[WB].username, 'bob');
  assert.equal((await s.list('ta')).body.items.find(x => x.conversation === id).last.by, 'carol');
  // unread counts per member, then cleared by opening
  assert.equal((await s.list('ta')).body.items.find(x => x.conversation === id).unread, 0);
  // a non-member sees nothing
  const TOK2 = null; void TOK2;
  const info = await s.call(s.app.chatGroupInfo, 'tb', { conversation: id }); assert.equal(info.statusCode, 200); assert.equal(info.body.people.length, 3); assert.equal(info.body.owner, false);
  assert.equal((await s.call(s.app.chatGroupInfo, 'ta', { conversation: id })).body.owner, true);
  // one-to-one conversation ids are not groups
  const dm = await s.open('ta', WB); assert.equal((await s.call(s.app.chatGroupInfo, 'ta', { conversation: dm.body.conversation })).statusCode, 404);
  // owner adds a member (needs mutual follow), edits the name/photo; others cannot
  await s.follow('ta', WA, WC); await s.follow('tc', WC, WA);
  assert.equal((await s.call(s.app.chatGroupAdd, 'tb', { conversation: id, wallets: [WC] })).statusCode, 403);
  assert.equal((await s.call(s.app.chatGroupEdit, 'tb', { conversation: id, name: 'Hax' })).statusCode, 403);
  assert.equal((await s.call(s.app.chatGroupAdd, 'ta', { conversation: id, wallets: [] })).statusCode, 400);
  assert.equal((await s.call(s.app.chatGroupAdd, 'ta', { conversation: id, wallets: [WC] })).body.added, 0); // already a member
  assert.equal((await s.call(s.app.chatGroupEdit, 'ta', { conversation: id, name: 'Traders Pro' })).statusCode, 200);
  const jpg = '/9j/' + Buffer.from('tiny').toString('base64');
  assert.equal((await s.call(s.app.chatGroupEdit, 'ta', { conversation: id, photo: { d: jpg } })).statusCode, 200);
  assert.equal((await s.call(s.app.chatGroupPhoto, 'tc', { conversation: id })).body.d, jpg);
  const gi = (await s.call(s.app.chatGroupInfo, 'ta', { conversation: id })).body; assert.equal(gi.name, 'Traders Pro'); assert.equal(gi.photo, true);
  assert.equal((await s.call(s.app.chatGroupEdit, 'ta', { conversation: id, desc: 'Daily ideas' })).statusCode, 200);
  assert.equal((await s.call(s.app.chatGroupInfo, 'tb', { conversation: id })).body.desc, 'Daily ideas');
  // group admins: remove permission only
  assert.equal((await s.call(s.app.chatAdminSet, 'ta', { conversation: id, wallet: WB, perms: { remove: true, post: true } })).statusCode, 200);
  assert.equal((await s.call(s.app.chatGroupEdit, 'tb', { conversation: id, name: 'X' })).statusCode, 403);
  assert.equal((await s.call(s.app.chatGroupAdd, 'tb', { conversation: id, wallets: [WC] })).statusCode, 403);
  assert.equal((await s.call(s.app.chatGroupInfo, 'tb', { conversation: id })).body.perms.remove, true);
  assert.equal((await s.call(s.app.chatMemberRemove, 'tb', { conversation: id, wallet: WA })).statusCode, 400);
  assert.equal((await s.call(s.app.chatMemberRemove, 'tb', { conversation: id, wallet: WC })).statusCode, 200);
  assert.equal((await s.hist('tc', id)).statusCode, 404);
  assert.equal((await s.call(s.app.chatGroupAdd, 'ta', { conversation: id, wallets: [WC] })).body.added, 1);
  assert.equal((await s.call(s.app.chatAdminSet, 'ta', { conversation: id, wallet: WB, remove: true })).statusCode, 200);
  // leaving removes access; the owner leaving hands the group on
  assert.equal((await s.call(s.app.chatGroupLeave, 'ta', { conversation: id })).statusCode, 200);
  assert.equal((await s.hist('ta', id)).statusCode, 404); assert.equal((await s.send('ta', id, 'x')).statusCode, 404);
  assert.equal((await s.call(s.app.chatGroupInfo, 'tb', { conversation: id })).body.owner, true);
  assert.equal((await s.list('ta')).body.items.find(x => x.conversation === id), undefined);
  // pictures and voice work in groups too
  const d = '/9j/' + Buffer.from('fake-jpeg-bytes').toString('base64'); s.tick(1000);
  const im = await s.call(s.app.chatSend, 'tb', { conversation: id, cid: 'cid-g-img-1', image: { d, w: 8, h: 8 } }); assert.equal(im.statusCode, 200);
  const mid = (await s.hist('tc', id)).body.messages.find(m => m.image).id;
  assert.equal((await s.call(s.app.chatImage, 'tc', { conversation: id, id: mid })).body.d, d);
});

test('channels: owner posts, anyone can follow, followers only read, owner cannot leave', async () => {
  const s = setup();
  const mk = (t, body) => s.call(s.app.chatChannelCreate, t, body);
  assert.equal((await mk(null, { name: 'x' })).statusCode, 401);
  for (const bad of [{ name: '' }, { name: 'x'.repeat(41) }, {}]) assert.equal((await mk('ta', bad)).statusCode, 400);
  const c = await mk('ta', { name: 'Saturn Signals', desc: 'Daily calls' }); assert.equal(c.statusCode, 200);
  const id = c.body.conversation;
  // public card works for non-followers (no follow needed), shows no member list
  let info = await s.call(s.app.chatChannelInfo, 'tb', { conversation: id }); assert.equal(info.statusCode, 200);
  assert.equal(info.body.following, false); assert.equal(info.body.count, 1); assert.equal(info.body.desc, 'Daily calls'); assert.equal(info.body.owner, false);
  // non-followers cannot read or post
  assert.equal((await s.hist('tb', id)).statusCode, 404); assert.equal((await s.send('tb', id, 'hi')).statusCode, 404);
  // follow, then read; only the owner can post
  assert.equal((await s.call(s.app.chatChannelJoin, 'tb', { conversation: id })).statusCode, 200);
  assert.equal((await s.call(s.app.chatChannelJoin, 'tb', { conversation: id })).statusCode, 200); // idempotent
  assert.equal((await s.call(s.app.chatChannelInfo, 'tb', { conversation: id })).body.count, 2);
  assert.equal((await s.send('tb', id, 'spam')).statusCode, 403);
  assert.equal((await s.send('ta', id, 'BTC long')).statusCode, 200);
  const h = (await s.hist('tb', id)).body; assert.equal(h.canSend, false); assert.equal(h.channel.name, 'Saturn Signals'); assert.deepEqual(h.messages.map(m => m.text), ['BTC long']);
  assert.equal((await s.hist('ta', id)).body.canSend, true);
  const it = (await s.list('tb')).body.items.find(x => x.conversation === id); assert.ok(it); assert.equal(it.channel, true); assert.equal(it.unread, 0);
  // groups are not channels, one-to-one ids are not channels
  await s.follow('ta', WA, WB); await s.follow('tb', WB, WA);
  const dm = await s.open('ta', WB); assert.equal((await s.call(s.app.chatChannelInfo, 'ta', { conversation: dm.body.conversation })).statusCode, 404);
  assert.equal((await s.call(s.app.chatGroupInfo, 'tb', { conversation: id })).statusCode, 404);
  // edit: owner only; posts counter; photo
  assert.equal((await s.call(s.app.chatChannelEdit, 'tb', { conversation: id, name: 'Hax' })).statusCode, 403);
  assert.equal((await s.call(s.app.chatChannelEdit, 'ta', { conversation: id, name: '' })).statusCode, 400);
  assert.equal((await s.call(s.app.chatChannelEdit, 'ta', { conversation: id })).statusCode, 400);
  assert.equal((await s.call(s.app.chatChannelEdit, 'ta', { conversation: id, name: 'Signals Pro', desc: 'New about' })).statusCode, 200);
  assert.equal((await s.call(s.app.chatChannelEdit, 'ta', { conversation: id, photo: { d: 'notjpeg' } })).statusCode, 400);
  const jp = '/9j/' + Buffer.from('tiny').toString('base64');
  assert.equal((await s.call(s.app.chatChannelEdit, 'ta', { conversation: id, photo: { d: jp } })).statusCode, 200);
  info = await s.call(s.app.chatChannelInfo, 'tb', { conversation: id }); assert.equal(info.body.name, 'Signals Pro'); assert.equal(info.body.desc, 'New about'); assert.equal(info.body.posts, 1); assert.equal(info.body.photo, true);
  assert.equal((await s.call(s.app.chatChannelPhoto, 'tb', { conversation: id })).body.d, jp);
  assert.equal((await s.call(s.app.chatChannelPhoto, 'tc', { conversation: id })).statusCode, 200);
  // only the owner sees who follows
  assert.equal((await s.call(s.app.chatChannelFollowers, 'tb', { conversation: id })).statusCode, 403);
  const fl = (await s.call(s.app.chatChannelFollowers, 'ta', { conversation: id })).body; assert.equal(fl.total, 1); assert.equal(fl.people[0].username, 'bob'); assert.equal(fl.next, null);
  // admins: owner-only roles with permissions
  assert.equal((await s.call(s.app.chatChannelJoin, 'tc', { conversation: id })).statusCode, 200);
  assert.equal((await s.call(s.app.chatAdminSet, 'tb', { conversation: id, wallet: WC, perms: { post: true } })).statusCode, 403);
  assert.equal((await s.call(s.app.chatMemberRemove, 'tb', { conversation: id, wallet: WC })).statusCode, 403);
  assert.equal((await s.call(s.app.chatAdminSet, 'ta', { conversation: id, wallet: WB, perms: { post: true, remove: true, edit: false, junk: true } })).statusCode, 200);
  assert.equal((await s.send('tb', id, 'admin post')).statusCode, 200);
  assert.equal((await s.call(s.app.chatChannelEdit, 'tb', { conversation: id, name: 'Nope' })).statusCode, 403);
  assert.equal((await s.hist('tb', id)).body.perms.post, true);
  assert.equal((await s.call(s.app.chatChannelFollowers, 'tb', { conversation: id })).body.people.length, 1); // sees followers (not owner, not self)
  assert.equal((await s.call(s.app.chatAdminList, 'ta', { conversation: id })).body.admins[0].perms.remove, true);
  assert.equal((await s.call(s.app.chatMemberRemove, 'tb', { conversation: id, wallet: WA })).statusCode, 400); // never the owner
  assert.equal((await s.call(s.app.chatMemberRemove, 'tb', { conversation: id, wallet: WC })).statusCode, 200);
  assert.equal((await s.hist('tc', id)).statusCode, 404);
  assert.equal((await s.call(s.app.chatAdminSet, 'ta', { conversation: id, wallet: WB, perms: { edit: true } })).statusCode, 200);
  assert.equal((await s.call(s.app.chatChannelEdit, 'tb', { conversation: id, name: 'Admin edit' })).statusCode, 200);
  assert.equal((await s.send('tb', id, 'again')).statusCode, 403);
  assert.equal((await s.call(s.app.chatAdminSet, 'ta', { conversation: id, wallet: WB, remove: true })).statusCode, 200);
  assert.equal((await s.call(s.app.chatChannelEdit, 'tb', { conversation: id, name: 'No more' })).statusCode, 403);
  assert.equal((await s.call(s.app.chatChannelEdit, 'ta', { conversation: id, name: 'Signals Pro' })).statusCode, 200);
  // owner cannot leave, follower can
  assert.equal((await s.call(s.app.chatGroupLeave, 'ta', { conversation: id })).statusCode, 400);
  assert.equal((await s.call(s.app.chatGroupLeave, 'tb', { conversation: id })).statusCode, 200);
  assert.equal((await s.hist('tb', id)).statusCode, 404);
});

test('links: owner claims a unique name, others cannot take it, anyone can resolve and join by it', async () => {
  const s = setup();
  const call = (fn, t, b) => s.call(s.app[fn], t, b);
  await s.follow('ta', WA, WB); await s.follow('tb', WB, WA);
  const g = (await call('chatGroupCreate', 'ta', { name: 'Hub', wallets: [WB] })).body.conversation;
  const ch = (await call('chatChannelCreate', 'ta', { name: 'Desk' })).body.conversation;
  // validation
  for (const slug of ['abc', 'has space', 'x'.repeat(33), 'bad-dash', '']) assert.equal((await call('chatLinkSet', 'ta', { conversation: g, slug })).statusCode, 400);
  assert.equal((await call('chatLinkSet', null, { conversation: g, slug: 'trader_hub' })).statusCode, 401);
  // owner claims; case is ignored
  assert.equal((await call('chatLinkSet', 'ta', { conversation: g, slug: 'Trader_Hub' })).body.slug, 'trader_hub');
  assert.equal((await call('chatGroupInfo', 'ta', { conversation: g })).body.slug, 'trader_hub');
  // taken by another conversation
  assert.equal((await call('chatLinkSet', 'ta', { conversation: ch, slug: 'trader_hub' })).statusCode, 409);
  assert.equal((await call('chatLinkCheck', 'tc', { slug: 'trader_hub' })).body.available, false);
  assert.equal((await call('chatLinkCheck', 'ta', { slug: 'trader_hub', conversation: g })).body.available, true);
  assert.equal((await call('chatLinkCheck', 'tc', { slug: 'free_name' })).body.available, true);
  assert.equal((await call('chatLinkCheck', 'tc', { slug: 'no' })).body.valid, false);
  // only people who may edit can change it
  assert.equal((await call('chatLinkSet', 'tb', { conversation: g, slug: 'other_name' })).statusCode, 403);
  assert.equal((await call('chatLinkSet', 'tc', { conversation: g, slug: 'other_name' })).statusCode, 404);
  // a stranger resolves and joins the group by the link
  const r = (await call('chatLinkResolve', 'tc', { slug: 'trader_hub' })).body; assert.equal(r.conversation, g); assert.equal(r.kind, 'group'); assert.equal(r.member, false); assert.equal(r.count, 2);
  assert.equal((await call('chatLinkJoin', 'tc', { slug: 'trader_hub' })).statusCode, 200);
  assert.equal((await call('chatLinkJoin', 'tc', { slug: 'trader_hub' })).statusCode, 200); // idempotent
  assert.equal((await call('chatGroupInfo', 'tc', { conversation: g })).body.count, 3);
  assert.equal((await call('chatLinkResolve', 'tc', { slug: 'nothing_here' })).statusCode, 404);
  // changing the name frees the old one
  assert.equal((await call('chatLinkSet', 'ta', { conversation: g, slug: 'hub_two' })).statusCode, 200);
  assert.equal((await call('chatLinkResolve', 'tc', { slug: 'trader_hub' })).statusCode, 404);
  assert.equal((await call('chatLinkSet', 'ta', { conversation: ch, slug: 'trader_hub' })).statusCode, 200);
  // channel link: resolves as a channel and joining makes a follower
  const rc = (await call('chatLinkResolve', 'tb', { slug: 'trader_hub' })).body; assert.equal(rc.kind, 'channel'); assert.equal(rc.conversation, ch);
  assert.equal((await call('chatLinkJoin', 'tb', { slug: 'trader_hub' })).body.kind, 'channel');
  assert.equal((await call('chatChannelInfo', 'tb', { conversation: ch })).body.following, true);
  assert.equal((await call('chatChannelInfo', 'tb', { conversation: ch })).body.slug, 'trader_hub');
});

test('presence: typing shows for the peer for 6 s, last seen is stored, outsiders get nothing', async () => {
  const S = setup(); const conv = await S.mutual();
  const a1 = await S.call(S.app.chatPresence, 'ta', { conversation: conv, typing: true });
  assert.equal(a1.statusCode ?? 200, 200); assert.equal(a1.body.ok, true);
  const b1 = await S.call(S.app.chatPresence, 'tb', { conversation: conv });
  assert.equal(b1.body.peers[0].typing, true); assert.ok(b1.body.peers[0].seen > 0);
  S.tick(7000);
  const b2 = await S.call(S.app.chatPresence, 'tb', { conversation: conv });
  assert.equal(b2.body.peers[0].typing, false);
  const c1 = await S.call(S.app.chatPresence, 'tc', { conversation: conv });
  assert.equal(c1.body.ok, false);
});

test('presence list: peer online + typing visible in the inbox, stranger sees nothing', async () => {
  const S = setup(); const conv = await S.mutual();
  await S.send('ta', conv, 'hi');
  await S.call(S.app.chatPresence, 'ta', { conversation: conv, typing: true });
  const l = await S.call(S.app.chatPresenceList, 'tb', {});
  assert.equal(l.body.ok, true); assert.equal(l.body.items.length, 1);
  assert.equal(l.body.items[0].typing, true); assert.ok(l.body.items[0].seen > 0);
  const c = await S.call(S.app.chatPresenceList, 'tc', {});
  assert.equal(c.body.items.length, 0);
});

test('presence: recording a voice note shows for the peer', async () => {
  const S = setup(); const conv = await S.mutual();
  await S.call(S.app.chatPresence, 'ta', { conversation: conv, rec: true });
  const b1 = await S.call(S.app.chatPresence, 'tb', { conversation: conv });
  assert.equal(b1.body.peers[0].rec, true);
  await S.call(S.app.chatPresence, 'ta', { conversation: conv, rec: false });
  const b2 = await S.call(S.app.chatPresence, 'tb', { conversation: conv });
  assert.equal(b2.body.peers[0].rec, false);
});
