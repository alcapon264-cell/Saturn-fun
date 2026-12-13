/* Saturn SwapKit proxy.
 * Quotes and transfer status only. This service never signs, submits, or holds wallet keys.
 * The SwapKit API key stays server-side (SWAPKIT_API_KEY). The reply is shaped like the LI.FI one
 * (quote.estimate / quote.action / quote.transactionRequest) so the app's checks and signing code are shared.
 * Anything this proxy cannot turn into a safe, executable transaction is answered as "no_route" and the app falls back to LI.FI.
 */
const BASE = 'https://api.swapkit.dev/';
const SOLANA_CHAIN_ID = '1151111081099710';
const SK_CHAIN = Object.freeze({ '1': 'ETH', '8453': 'BASE', '42161': 'ARB', '137': 'POL', '56': 'BSC', [SOLANA_CHAIN_ID]: 'SOL' });
const SK_NATIVE = Object.freeze({ ETH: 'ETH', BASE: 'ETH', ARB: 'ETH', POL: 'POL', BSC: 'BNB', SOL: 'SOL' });
const SK_TRACK_CHAIN = Object.freeze({ '1': '1', '8453': '8453', '42161': '42161', '137': '137', '56': '56', [SOLANA_CHAIN_ID]: 'solana' });
const SOLANA_ADDRESS = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;
const EVM_ADDRESS = /^0x[0-9a-fA-F]{40}$/;
const UINT = /^[0-9]{1,78}$/;
const TX_HASH = /^0x[0-9a-fA-F]{64}$/;
const SOL_TX = /^[1-9A-HJ-NP-Za-km-z]{64,90}$/;
const SYM = /^[A-Za-z0-9._-]{1,20}$/;
const B64 = /^[A-Za-z0-9+/]+={0,2}$/;
const NATIVE_SOL = new Set(['11111111111111111111111111111111', 'So11111111111111111111111111111111111111112']);
const out = (status, body) => ({ status, body });

const isNative = (chain, token) => chain === SOLANA_CHAIN_ID
  ? NATIVE_SOL.has(token)
  : /^0x0{40}$/i.test(token) || /^0xe{40}$/i.test(token);
const validAddress = (chain, a) => chain === SOLANA_CHAIN_ID ? SOLANA_ADDRESS.test(a) : (SK_CHAIN[chain] && EVM_ADDRESS.test(a));

/* base units -> decimal string, and back (no floating point anywhere) */
function toDecimal(raw, dec) {
  const s = BigInt(raw).toString().padStart(dec + 1, '0');
  const i = s.length - dec;
  const frac = dec ? s.slice(i).replace(/0+$/, '') : '';
  return s.slice(0, i) + (frac ? '.' + frac : '');
}
function toRaw(str, dec) {
  const m = /^([0-9]+)(?:\.([0-9]+))?$/.exec(String(str ?? ''));
  if (!m) return null;
  const frac = (m[2] || '').slice(0, dec).padEnd(dec, '0');
  try { return (BigInt(m[1] + frac)).toString(); } catch { return null; }
}
const toBigStr = v => {
  if (v == null || v === '') return '0';
  try { return BigInt(typeof v === 'string' ? v : String(v)).toString(); } catch { return null; }
};

export function createSwapkit({ env = process.env, fetchImpl = globalThis.fetch, now = Date.now, log = console.log } = {}) {
  let shapeLogged = 0;
  async function request(path, body, timeoutMs = 15000) {
    const key = String(env.SWAPKIT_API_KEY || '').trim().replace(/^["']+|["']+$/g, '').replace(/^x-api-key\s*[:=]\s*/i, '').trim();
    if (!key) return { status: 503, json: { error: 'not_configured' } };
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const response = await fetchImpl(new URL(path, BASE).toString(), {
        method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json', 'x-api-key': key },
        body: JSON.stringify(body), signal: controller.signal
      });
      let json = null; try { json = await response.json(); } catch { /* not json */ }
      return { status: response.status, json };
    } catch (e) {
      return { status: 0, json: { error: e?.name === 'AbortError' ? 'timeout' : 'unreachable' } };
    } finally { clearTimeout(timer); }
  }

  /* a transaction the app can sign, or null when the shape is anything we do not fully understand */
  function normalizeTx(sell, sk, swap) {
    const tx = swap.tx;
    if (sell === SOLANA_CHAIN_ID) {
      const cand = typeof tx === 'string' ? tx
        : tx && typeof tx === 'object' ? (tx.serializedTransaction || tx.transaction || tx.data || tx.tx || null) : null;
      if (shapeLogged < 6) { shapeLogged++; log('[swapkit] solana tx shape:', typeof tx, tx && typeof tx === 'object' ? Object.keys(tx).slice(0, 12).join(',') : (typeof tx === 'string' ? 'len' + tx.length : ''), 'txType=' + swap.txType, 'hint=' + swap.txHint); }
      if (typeof cand !== 'string' || cand.length < 100 || !B64.test(cand)) return null;
      return { data: cand };
    }
    if (!tx || typeof tx !== 'object' || swap.txType && !/evm/i.test(String(swap.txType))) return null;
    const value = toBigStr(tx.value), data = typeof tx.data === 'string' && tx.data ? tx.data : '0x';
    if (value === null || !EVM_ADDRESS.test(String(tx.to || '')) || !/^0x([0-9a-fA-F]{2})*$/.test(data)) return null;
    const r = { to: tx.to, data, value };
    const g = tx.gas ?? tx.gasLimit; const gs = g == null ? null : toBigStr(g);
    if (gs && gs !== '0') r.gasLimit = gs;
    return r;
  }

  async function quote(req) {
    if (req.method !== 'GET') return out(405, { ok: false, error: 'method_not_allowed' });
    const q = req.query || {};
    const fromChain = String(q.fromChain || ''), toChain = String(q.toChain || '');
    const fromToken = String(q.fromToken || ''), toToken = String(q.toToken || '');
    const fromAddress = String(q.fromAddress || ''), toAddress = String(q.toAddress || '');
    const fromAmount = String(q.fromAmount || '');
    const fromSym = String(q.fromSym || ''), toSym = String(q.toSym || '');
    const fromDec = Number(q.fromDec), toDec = Number(q.toDec);
    if (!SK_CHAIN[fromChain] || !SK_CHAIN[toChain]) return out(200, { ok: false, error: 'no_route', message: 'Chain not supported by SwapKit.' });
    if (fromChain === toChain) return out(400, { ok: false, error: 'cross_chain_only' });
    if (!validAddress(fromChain, fromAddress) || !validAddress(toChain, toAddress)) return out(400, { ok: false, error: 'invalid_wallet_address' });
    if (!UINT.test(fromAmount) || BigInt(fromAmount) <= 0n) return out(400, { ok: false, error: 'invalid_amount' });
    if (!Number.isInteger(fromDec) || !Number.isInteger(toDec) || fromDec < 0 || toDec < 0 || fromDec > 36 || toDec > 36) return out(400, { ok: false, error: 'invalid_decimals' });
    const slip = Number(q.slippage == null || q.slippage === '' ? '0.03' : q.slippage);
    if (!Number.isFinite(slip) || slip < 0.001 || slip > 0.5) return out(400, { ok: false, error: 'invalid_slippage' });

    const asset = (chain, token, sym) => {
      const c = SK_CHAIN[chain];
      if (isNative(chain, token)) return c + '.' + SK_NATIVE[c];
      if (!SYM.test(sym)) return null;
      return c + '.' + sym.toUpperCase() + '-' + token;
    };
    const sellAsset = asset(fromChain, fromToken, fromSym), buyAsset = asset(toChain, toToken, toSym);
    if (!sellAsset || !buyAsset) return out(200, { ok: false, error: 'no_route', message: 'Token not identified for SwapKit.' });

    const qr = await request('v3/quote', {
      sellAsset, buyAsset, sellAmount: toDecimal(fromAmount, fromDec), slippage: Math.round(slip * 1000) / 10,
      sourceAddress: fromAddress, destinationAddress: toAddress
    });
    if (qr.status === 503) return out(200, { ok: false, error: 'not_configured' });
    if (qr.status === 429) return out(429, { ok: false, error: 'provider_rate_limited' });
    if (qr.status === 0) return out(502, { ok: false, error: qr.json.error === 'timeout' ? 'provider_timeout' : 'provider_unavailable' });
    const routes = Array.isArray(qr.json?.routes) ? qr.json.routes.filter(r => r && typeof r.routeId === 'string') : [];
    if (qr.status !== 200 || !routes.length) {
      return out(200, { ok: false, error: 'no_route', message: String(qr.json?.message || qr.json?.error || ('SwapKit HTTP ' + qr.status)).slice(0, 160) });
    }

    const tried = [];
    for (const route of routes.slice(0, 3)) {
      const sr = await request('v3/swap', { routeId: route.routeId, sourceAddress: fromAddress, destinationAddress: toAddress }, 20000);
      const swap = sr.json;
      if (sr.status !== 200 || !swap || typeof swap !== 'object') { tried.push('swap_' + sr.status); continue; }
      const tx = normalizeTx(fromChain, SK_CHAIN[fromChain], swap);
      if (!tx) { tried.push('tx_shape'); continue; }
      const toAmount = toRaw(swap.expectedBuyAmount ?? route.expectedBuyAmount, toDec);
      const toMin = toRaw(swap.expectedBuyAmountMaxSlippage ?? route.expectedBuyAmountMaxSlippage, toDec) || toAmount;
      if (!toAmount || BigInt(toAmount) <= 0n) { tried.push('no_amount'); continue; }
      let approvalAddress;
      if (fromChain !== SOLANA_CHAIN_ID && !isNative(fromChain, fromToken)) {
        const ad = swap.approvalTx && typeof swap.approvalTx.data === 'string' ? swap.approvalTx.data : '';
        if (/^0x095ea7b3[0-9a-fA-F]{128}$/.test(ad)) approvalAddress = '0x' + ad.slice(34, 74);
        else if (swap.approvalTx) { tried.push('approval_shape'); continue; }
        else approvalAddress = tx.to; /* no approval requested: the app re-checks allowance against this spender */
      }
      const provider = Array.isArray(swap.providers) && swap.providers[0] ? String(swap.providers[0]).slice(0, 30) : 'SwapKit';
      const est = { fromAmount, toAmount, toAmountMin: toMin, gasCosts: [], feeCosts: [], executionDuration: Number(swap.estimatedTime?.total ?? 0) || undefined };
      if (approvalAddress) est.approvalAddress = approvalAddress;
      return out(200, {
        ok: true, provider: 'SwapKit', receivedAt: now(),
        quote: {
          tool: 'swapkit', toolDetails: { name: 'SwapKit · ' + provider },
          action: { fromChainId: Number(fromChain), toChainId: Number(toChain), fromAmount, fromAddress, toAddress,
            fromToken: { address: fromToken }, toToken: { address: toToken, decimals: toDec } },
          estimate: est,
          transactionRequest: tx,
          swapkit: { routeId: swap.routeId || route.routeId, swapId: swap.swapId || null, depositChannelId: swap.meta?.providerDepositChannelId || null }
        }
      });
    }
    return out(200, { ok: false, error: 'no_executable_route', message: 'SwapKit routes were not executable (' + tried.join(',') + ').' });
  }

  async function status(req) {
    if (req.method !== 'GET') return out(405, { ok: false, error: 'method_not_allowed' });
    const q = req.query || {};
    const txHash = String(q.txHash || ''), fromChain = String(q.fromChain || '');
    if (!(TX_HASH.test(txHash) || SOL_TX.test(txHash))) return out(400, { ok: false, error: 'invalid_transaction_hash' });
    if (!SK_TRACK_CHAIN[fromChain]) return out(400, { ok: false, error: 'unsupported_chain' });
    const routeId = typeof q.routeId === 'string' && /^[A-Za-z0-9-]{8,64}$/.test(q.routeId) ? q.routeId : undefined;
    const r = await request('track', { hash: txHash, chainId: SK_TRACK_CHAIN[fromChain], ...(routeId ? { routeId } : {}) }, 12000);
    if (r.status === 0 || r.status >= 500 || r.status === 429) return out(502, { ok: false, error: 'provider_unavailable' });
    const s = String(r.json?.status || '').toLowerCase();
    /* map to the LI.FI status words the app already understands */
    if (r.status === 404 || s === 'not_started' || !s) return out(200, { ok: true, status: 'NOT_FOUND' });
    if (s === 'completed') return out(200, { ok: true, status: 'DONE', substatus: 'COMPLETED' });
    if (s === 'refunded') return out(200, { ok: true, status: 'DONE', substatus: 'REFUNDED' });
    if (s === 'failed') return out(200, { ok: true, status: 'FAILED', substatus: 'FAILED' });
    return out(200, { ok: true, status: 'PENDING', substatus: s === 'swapping' ? 'WAIT_DESTINATION_TRANSACTION' : 'WAIT_SOURCE_CONFIRMATIONS' });
  }

  return Object.freeze({ quote, status });
}
