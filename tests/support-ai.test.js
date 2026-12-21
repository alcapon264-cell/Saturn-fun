import test from 'node:test';
import assert from 'node:assert/strict';
import { looksSecret, parseAi, createSupportAi } from '../lib/support-ai.js';

const seed = 'abandon ability able about above absent absorb abstract absurd abuse access accident';
test('secrets are recognised (recovery phrase, base58 / hex keys, keypair bytes) but normal text is not', () => {
  assert.ok(looksSecret(seed));
  assert.ok(looksSecret('my key is ' + '5'.repeat(4) + 'Kj'.repeat(41)));
  assert.ok(looksSecret('0x' + 'ab'.repeat(32)));
  assert.ok(looksSecret('[' + Array.from({ length: 64 }, (_, i) => i).join(',') + ']'));
  assert.ok(!looksSecret('my withdrawal has not arrived after ten minutes, please help me find out why it is late'));
  assert.ok(!looksSecret('tx 4Rz8' + 'a'.repeat(40)));
});
test('model output is parsed into reply + chips, Speak to support never duplicated', () => {
  const o = parseAi('```json\n{"reply":"Hi","chips":["A","Speak to support","B","C","D"],"handoff":true}\n```');
  assert.deepEqual(o, { reply: 'Hi', chips: ['A', 'B', 'C'], handoff: true });
  assert.equal(parseAi('plain text answer').reply, 'plain text answer');
  assert.equal(parseAi(''), null);
});
function db() { const D = new Map(); return { doc: p => ({ get: async () => ({ exists: D.has(p), data: () => D.get(p) }), set: async v => D.set(p, v) }) }; }
const user = { uid: 'u1' };
test('a secret is refused without calling the AI', async () => {
  let called = 0; const ai = createSupportAi({ db: db(), env: { AI_GATEWAY_API_KEY: 'k' }, fetchImpl: async () => { called++; } });
  const r = await ai.reply(user, { messages: [{ role: 'user', text: seed }] });
  assert.equal(called, 0); assert.match(r.body.reply, /never share/i); assert.ok(r.body.chips.includes('Speak to support'));
});
test('answers through the gateway; secrets in older turns are removed before sending', async () => {
  let sent; const ai = createSupportAi({ db: db(), env: { AI_GATEWAY_API_KEY: 'k' }, fetchImpl: async (u, o) => { sent = JSON.parse(o.body); return { ok: true, json: async () => ({ choices: [{ message: { content: '{"reply":"Claim it in Rewards.","chips":["How much?"],"handoff":false}' } }] }) }; } });
  const r = await ai.reply(user, { messages: [{ role: 'user', text: seed }, { role: 'assistant', text: 'Never share that.' }, { role: 'user', text: 'how do I get cashback' }] });
  assert.equal(r.body.reply, 'Claim it in Rewards.'); assert.deepEqual(r.body.chips, ['How much?', 'Speak to support']);
  assert.equal(sent.messages[0].role, 'system'); assert.equal(sent.messages[1].content, '[removed: secret]'); assert.equal(sent.model, 'google/gemini-2.5-flash-lite');
});
test('no key, gateway errors and the daily limit all fall back to Speak to support', async () => {
  const noKey = await createSupportAi({ db: db(), env: {} }).reply(user, { messages: [{ role: 'user', text: 'hi' }] });
  assert.equal(noKey.body.handoff, true); assert.deepEqual(noKey.body.chips, ['Speak to support']);
  const err = await createSupportAi({ db: db(), env: { AI_GATEWAY_API_KEY: 'k' }, fetchImpl: async () => ({ ok: false, status: 403 }) }).reply(user, { messages: [{ role: 'user', text: 'hi' }] });
  assert.equal(err.body.fallback, true);
  const d = db(), ai = createSupportAi({ db: d, env: { AI_GATEWAY_API_KEY: 'k', SATURN_AI_DAILY: '5' }, fetchImpl: async () => ({ ok: true, json: async () => ({ choices: [{ message: { content: '{"reply":"ok"}' } }] }) }) });
  for (let i = 0; i < 5; i++) assert.equal((await ai.reply(user, { messages: [{ role: 'user', text: 'q' + i }] })).body.reply, 'ok');
  assert.equal((await ai.reply(user, { messages: [{ role: 'user', text: 'one more' }] })).body.limited, true);
});
