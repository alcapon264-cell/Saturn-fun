// r781: hold-to-chat gate for community rooms.
// A room that is a real Solana token mint (an SPL mint account on chain) only accepts posts from users whose linked Solana wallets
// together hold at least MIN_USD of that token at the live price. Rooms that are not mint accounts (prediction-market room hashes,
// trade-comment signatures) and EVM rooms are left to the app's own lock. Results are cached briefly per user+room.
const MINT_RE = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;
const WSOL = 'So11111111111111111111111111111111111111112';
const TOKEN_PROGRAMS = new Set(['TokenkegQfeZyiNwAJbNbGQPXZtc2CjdBTD5hctDA', 'TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb']);
export const MIN_USD = 2;

export function createHoldGate({ rpcUrl, fetchImpl = fetch, now = () => Date.now(), linkedWallets }) {
  const mintCache = new Map(), priceCache = new Map(), passCache = new Map();
  const rpc = async (method, params) => {
    const ctl = new AbortController(); const tm = setTimeout(() => ctl.abort(), 6000);
    try {
      const r = await fetchImpl(rpcUrl, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }), signal: ctl.signal });
      const j = await r.json(); if (j.error) throw new Error(j.error.message || 'rpc error'); return j.result;
    } finally { clearTimeout(tm); }
  };
  async function isMint(room) {
    if (!MINT_RE.test(room)) return false;
    if (room === WSOL) return true;
    const c = mintCache.get(room); if (c && now() - c.at < 6 * 3600e3) return c.v;
    const r = await rpc('getAccountInfo', [room, { encoding: 'base64', dataSlice: { offset: 0, length: 0 }, commitment: 'confirmed' }]);
    const v = !!(r && r.value && TOKEN_PROGRAMS.has(r.value.owner));
    mintCache.set(room, { v, at: now() }); if (mintCache.size > 5000) mintCache.clear();
    return v;
  }
  async function price(mint) {
    const c = priceCache.get(mint); if (c && now() - c.at < 60e3) return c.v;
    let v = null;
    try {
      const r = await fetchImpl('https://lite-api.jup.ag/price/v3?ids=' + mint); const j = await r.json();
      const p = j && j[mint] && Number(j[mint].usdPrice); if (p > 0 && isFinite(p)) v = p;
    } catch { }
    if (v == null) {
      try {
        const r = await fetchImpl('https://api.dexscreener.com/tokens/v1/solana/' + mint); const j = await r.json();
        const ps = (Array.isArray(j) ? j : []).filter(x => x && x.baseToken && x.baseToken.address === mint).sort((a, b) => ((b.liquidity && b.liquidity.usd) || 0) - ((a.liquidity && a.liquidity.usd) || 0));
        const p = ps.length ? Number(ps[0].priceUsd) : NaN; if (p > 0 && isFinite(p)) v = p;
      } catch { }
    }
    priceCache.set(mint, { v, at: now() }); if (priceCache.size > 5000) priceCache.clear();
    return v;
  }
  async function amount(owner, mint) {
    let n = 0;
    if (mint === WSOL) { const b = await rpc('getBalance', [owner, { commitment: 'confirmed' }]); n += (Number(b && b.value) || 0) / 1e9; }
    const r = await rpc('getTokenAccountsByOwner', [owner, { mint }, { encoding: 'jsonParsed', commitment: 'confirmed' }]);
    for (const a of (r && r.value) || []) { const t = a && a.account && a.account.data && a.account.data.parsed && a.account.data.parsed.info && a.account.data.parsed.info.tokenAmount; const u = t ? Number(t.uiAmountString || t.uiAmount) : 0; if (u > 0) n += u; }
    return n;
  }
  return async function holdGate(uid, room) {
    if (!rpcUrl) return { ok: true };
    let mint = false;
    try { mint = await isMint(room); } catch { return { ok: false, error: 'Couldn’t check your holding. Try again.' }; }
    if (!mint) return { ok: true };
    const key = uid + '|' + room, c = passCache.get(key);
    if (c && now() - c.at < 60e3) return c.v;
    const wallets = ((await linkedWallets(uid)) || []).filter(w => typeof w === 'string' && MINT_RE.test(w)).slice(0, 10);
    const need = { ok: false, error: 'Hold at least $' + MIN_USD + ' of this token to chat here.' };
    if (!wallets.length) return need;
    const px = await price(room);
    if (!(px > 0)) return { ok: false, error: 'Couldn’t get this token’s price to check your holding. Try again in a moment.' };
    let total = 0;
    try { for (const w of wallets) { total += (await amount(w, room)) * px; if (total >= MIN_USD) break; } }
    catch { return { ok: false, error: 'Couldn’t check your holding. Try again.' }; }
    const v = total >= MIN_USD ? { ok: true, usd: total } : need;
    passCache.set(key, { v, at: now() }); if (passCache.size > 20000) passCache.clear();
    return v;
  };
}
