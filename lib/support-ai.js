// r721 SATURN AI — first reply in Live chat. Answers from Saturn's own help facts through Vercel AI Gateway.
// The browser sends the short chat so far; nothing is stored here except a per-user daily counter.
// Anything secret-looking (recovery phrase, private key) is refused before it reaches the model.
// When the AI cannot answer (no credits, error, limit), it says so and offers "Speak to support".

const GATEWAY = 'https://ai-gateway.vercel.sh/v1/chat/completions';
export const AI_MODELS = ['google/gemini-2.5-flash-lite', 'google/gemini-3.1-flash-lite'];
const SPEAK = 'Speak to support';

export const SYSTEM = `You are Saturn AI, the support assistant inside the Saturn app (a crypto trading app). Be friendly and very short: 1 or 2 short sentences, at most 35 words, plain words, no markdown, no lists. Give the single most useful tip first; the user can ask for more.

What Saturn is:
- Trade Solana tokens (Pump.fun and others), tokens on EVM chains (Ethereum, Base, BNB, Arbitrum, Polygon), perps (crypto perpetuals on Hyperliquid), stock and gold perps, and prediction markets (Polymarket). Users can also create a coin, follow traders, copy trades, chat and post in Pulse.
- Each user signs in to Saturn and has a Saturn wallet.
- Deposit: tap Deposit at the top of the home screen. Withdraw / send: open the menu (tap your picture) and choose Withdraw.
- Swap between tokens: menu, then Swap.
- Messages and chat (menu, then Messages, or the Inbox): direct chats with people you both follow (a mutual follow is needed), group chats and channels. In a chat you can send text, photos and voice notes: tap the microphone button to record a voice note, then send it. Notifications are in the Inbox; each user can choose who can message them in Settings.
- Live chat (menu, then Live chat): Saturn AI answers first; Speak to support reaches the Saturn team.
- Fees: Solana token trades carry a 1.3% Saturn fee, shown before you confirm. Network fees are separate.
- Cashback: traders get 0.3% of every Solana trade back. Claim it in Rewards (menu, then Rewards). Minimum claim 0.001 SOL, up to 0.5 SOL per claim.
- Referrals: share your code from Rewards. When someone you invited trades, you earn 0.2% of their Solana trades (only trades after they used your code).
- Perps (crypto, stocks, gold) run on Hyperliquid and use USDC. Manage them in the Perps tab; closing a position always works, even when new trading is paused.
- Solana transactions usually confirm in seconds; a withdrawal normally lands within a minute. Users can check a transaction in their wallet History or on solscan.io.
- New, Soon and Graduated tokens are very risky: anyone can launch a token, including scammers. Never promise profits or tell users what to buy.

Common fixes (give the 1 most likely fix first, then offer the team if it is still not solved):
- Can't withdraw or send: keep a little SOL (about 0.005) in the wallet for network fees; make sure the address is for the same network as the coin (a Solana address for SOL and Solana tokens); try a slightly smaller amount (the full balance can't be sent because fees come out of it); then check the wallet History for the transaction.
- Deposit not showing: copy the address from Deposit and check the coin was sent on that same network; Solana deposits show in about a minute, so pull to refresh; check the transaction on solscan.io. Coins sent on the wrong network can't be seen in Saturn; the team can advise.
- Trade failed: keep some SOL for fees, try again (prices on new tokens move fast), or try a smaller amount; very new or low-liquidity tokens can fail more often.
- Cashback won't claim: the minimum is 0.001 SOL; it may be paused for a short time; the team can check.
- Coin issue (scam, rug, wrong price, missing picture): never promise money back; explain that anyone can launch a token and that the team can review reports.

Rules:
- Only help with Saturn: using the app, the user's trades, deposits, withdrawals, fees, rewards, safety and basic crypto terms needed to use Saturn. For anything else (famous people, news, general knowledge, coding, homework, price predictions) say politely in one sentence that you can only help with Saturn, and offer the topics.
- About Saturn itself as a company (launch dates, roadmap, token, team, partnerships, investors): do not guess; say the team can answer and suggest Speak to support.
- NEVER ask for, accept or repeat a recovery phrase, seed phrase, private key, password or sign-in code. If a user offers one, tell them to never share it and that Saturn support will never ask for it.
- Never invent balances, transaction results, dates or features, and never say a feature does not exist unless this list says so; if a feature is not listed here, say the team can confirm. You cannot see the user's account or wallet. If you need account details or the problem needs a person (missing funds, failed withdrawal after checking, bugs, account bans, refunds), say our team can look at it and suggest Speak to support.
- No financial advice.
- Reply ONLY with JSON: {"reply":"...","chips":["...","..."],"handoff":false}
  chips = 0 to 2 short follow-up options the user might tap next (max 24 characters each, no "${SPEAK}", it is added automatically).
  handoff = true only when a person from the team should take over (account-specific problems, or the user says the fixes did not work).`;

const clean = (v, n) => typeof v === 'string' ? v.normalize('NFC').replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, ' ').trim().slice(0, n) : '';
// 12/15/18/21/24 lowercase words of 3-8 letters (a recovery phrase), or a long base58 / hex / byte-array secret
export function looksSecret(t) {
  const s = String(t || '').trim();
  const words = s.toLowerCase().split(/\s+/).filter(Boolean);
  if (words.length >= 12 && words.length <= 25 && words.filter(w => /^[a-z]{3,8}$/.test(w)).length >= 12 && words.filter(w => /^[a-z]{3,8}$/.test(w)).length / words.length > 0.85) return true;
  if (/(^|\s)[1-9A-HJ-NP-Za-km-z]{80,90}(\s|$)/.test(s)) return true;          // base58 64-byte secret key
  if (/(^|\s)(0x)?[0-9a-fA-F]{64}(\s|$)/.test(s)) return true;                  // hex private key
  if (/\[\s*\d{1,3}\s*(,\s*\d{1,3}\s*){31,}\]/.test(s)) return true;            // keypair.json bytes
  return false;
}
export const SECRET_REPLY = { reply: 'Please never share your recovery phrase or private key with anyone, including us. Saturn support will never ask for it. If you already shared it, move your funds to a new wallet right away.', chips: ['How do I make a new wallet?'], handoff: false };
const FALLBACK = { reply: 'I can\u2019t answer right now. Tap Speak to support and our team will reply here.', chips: [], handoff: true, fallback: true };

export function parseAi(text) {
  let j = null;
  const s = String(text || '').trim().replace(/^```(?:json)?\s*/i, '').replace(/```$/, '').trim();
  try { j = JSON.parse(s); } catch { const m = /\{[\s\S]*\}/.exec(s); if (m) { try { j = JSON.parse(m[0]); } catch { /* not JSON */ } } }
  if (!j || typeof j.reply !== 'string' || !j.reply.trim()) return s ? { reply: clean(s, 900), chips: [], handoff: false } : null;
  const chips = (Array.isArray(j.chips) ? j.chips : []).map(c => clean(String(c), 200)).filter(c => c && c.length <= 30 && c.toLowerCase() !== SPEAK.toLowerCase()).slice(0, 2);   /* long ones are dropped, never cut mid-word */
  return { reply: clean(j.reply, 900), chips, handoff: j.handoff === true };
}

export function createSupportAi({ db, env = {}, now = () => Date.now(), fetchImpl = (...a) => fetch(...a) }) {
  const daily = Math.max(5, Math.min(500, Number(env.SATURN_AI_DAILY) || 40));
  const models = String(env.SATURN_AI_MODEL || '').trim() ? [String(env.SATURN_AI_MODEL).trim()] : AI_MODELS;
  const dayKey = () => new Date(now()).toISOString().slice(0, 10);

  async function count(uid) {   // per-user daily message counter (true = allowed)
    const ref = db.doc('supportAi/' + uid + '_' + dayKey());
    if (typeof db.runTransaction === 'function') {
      return db.runTransaction(async t => { const s = await t.get(ref), n = s.exists ? Number(s.data().n) || 0 : 0; if (n >= daily) return false; t.set(ref, { n: n + 1, uid, day: dayKey() }); return true; });
    }
    const s = await ref.get(), n = s.exists ? Number(s.data().n) || 0 : 0; if (n >= daily) return false; await ref.set({ n: n + 1, uid, day: dayKey() }); return true;
  }

  async function reply(user, b, req) {
    const msgs = (Array.isArray(b && b.messages) ? b.messages : []).slice(-12)
      .map(m => ({ role: m && m.role === 'assistant' ? 'assistant' : 'user', content: clean(m && m.text, 1000) }))
      .filter(m => m.content);
    if (!msgs.length || msgs[msgs.length - 1].role !== 'user') return { status: 400, body: { ok: false, error: 'message_required' } };
    if (looksSecret(msgs[msgs.length - 1].content)) return { status: 200, body: { ok: true, ...SECRET_REPLY, chips: [...SECRET_REPLY.chips, SPEAK] } };
    // secrets in older turns are never forwarded either
    const safe = msgs.map(m => (m.role === 'user' && looksSecret(m.content) ? { ...m, content: '[removed: secret]' } : m));
    let allowed = true; try { allowed = await count(user.uid); } catch { /* counter unavailable: still answer */ }
    if (!allowed) return { status: 200, body: { ok: true, reply: 'You\u2019ve reached today\u2019s limit for Saturn AI. Tap Speak to support and our team will reply here.', chips: [SPEAK], handoff: true, limited: true } };
    const token = env.AI_GATEWAY_API_KEY || (req && req.headers && req.headers['x-vercel-oidc-token']) || env.VERCEL_OIDC_TOKEN || '';
    if (!token) return { status: 200, body: { ok: true, ...FALLBACK, chips: [SPEAK], reason: 'not_configured' } };
    for (const model of models) {
      const ctl = new AbortController(), tm = setTimeout(() => ctl.abort(), 12000);
      try {
        const r = await fetchImpl(GATEWAY, { method: 'POST', signal: ctl.signal, headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' },
          body: JSON.stringify({ model, temperature: 0.3, max_tokens: 220, messages: [{ role: 'system', content: SYSTEM }, ...safe] }) });
        if (!r.ok) { console.warn('[saturn-ai]', model, 'http', r.status); continue; }
        const j = await r.json(), out = parseAi(j && j.choices && j.choices[0] && j.choices[0].message && j.choices[0].message.content);
        if (!out) continue;
        if (looksSecret(out.reply)) continue;
        return { status: 200, body: { ok: true, ...out, chips: [...out.chips, SPEAK] } };
      } catch (e) { console.warn('[saturn-ai]', model, String((e && e.name) || 'error')); }
      finally { clearTimeout(tm); }
    }
    return { status: 200, body: { ok: true, ...FALLBACK, chips: [SPEAK] } };
  }
  return { reply };
}
