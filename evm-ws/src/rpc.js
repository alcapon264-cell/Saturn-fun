/* Server-side JSON-RPC over HTTPS (BlockVectra). The API key never leaves this process; callers can only use the fixed read-only
 * method allowlist below, and only for a chain key from CHAIN_CONFIG. */
import { CHAIN_CONFIG } from './chains.js';
import { HASH_RE } from './abi.js';

const ALLOW = new Set(['eth_chainId', 'eth_blockNumber', 'eth_call', 'eth_getCode', 'eth_getLogs']);
const BASE = 'https://api.blockvectra.com/v1/';
/* Fixed free public endpoints, used only when the paid provider fails (bad key, quota, outage). Never taken from a request. Chain id is still verified by the registry. */
const PUBLIC = Object.freeze({
  eth: 'https://ethereum-rpc.publicnode.com', base: 'https://base-rpc.publicnode.com', arb: 'https://arbitrum-one-rpc.publicnode.com',
  bsc: 'https://bsc-rpc.publicnode.com', poly: 'https://polygon-bor-rpc.publicnode.com', robinhood: 'https://rpc.mainnet.chain.robinhood.com'
});

export function createRpc({ apiKey, fetchImpl = globalThis.fetch, timeoutMs = 8000, baseUrl = BASE, metrics = null } = {}) {
  let id = 0;
  async function post(chain, body) {
    const cfg = CHAIN_CONFIG[chain];
    if (!cfg) throw new Error('unknown_chain');
    if (!apiKey) throw new Error('rpc_not_configured');
    const send = async (url, headers) => {
      const ac = new AbortController(), t = setTimeout(() => ac.abort(), timeoutMs);
      try {
        const r = await fetchImpl(url, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body), signal: ac.signal });
        if (!r.ok) throw new Error('rpc_http_' + r.status);
        return await r.json();
      } finally { clearTimeout(t); }
    };
    metrics?.inc('rpc_requests');
    try {
      return await send(baseUrl + cfg.slug, { 'x-api-key': apiKey });
    } catch (e) {
      if (!PUBLIC[chain] || baseUrl !== BASE) { metrics?.inc('rpc_errors'); throw e; }
      try { metrics?.inc('rpc_fallback'); return await send(PUBLIC[chain], {}); }
      catch (e2) { metrics?.inc('rpc_errors'); throw e2; }
    }
  }
  function check(method) { if (!ALLOW.has(method)) throw new Error('rpc_method_not_allowed'); }
  async function call(chain, method, params = []) {
    check(method);
    const p = await post(chain, { jsonrpc: '2.0', id: ++id, method, params });
    if (!p || typeof p !== 'object' || Array.isArray(p)) throw new Error('rpc_invalid_response');
    if (p.error) throw new Error('rpc_json_error');
    return p.result;
  }
  /* One HTTP request for many calls. Falls back to parallel single calls if the provider does not answer a batch with an array. */
  async function batch(chain, calls) {
    if (!calls.length) return [];
    calls.forEach(c => check(c.method));
    if (calls.length > 100) throw new Error('rpc_batch_too_large');
    const base = id; id += calls.length;
    const body = calls.map((c, i) => ({ jsonrpc: '2.0', id: base + i + 1, method: c.method, params: c.params || [] }));
    let res;
    try { res = await post(chain, body); } catch (e) { res = null; }
    if (Array.isArray(res) && res.length === calls.length) {
      const byId = new Map(res.map(r => [r && r.id, r]));
      return body.map(b => { const r = byId.get(b.id); return r && !r.error && r.result !== undefined ? { ok: true, result: r.result } : { ok: false, error: 'rpc_json_error' }; });
    }
    return Promise.all(calls.map(c => call(chain, c.method, c.params).then(result => ({ ok: true, result }), () => ({ ok: false, error: 'rpc_failed' }))));
  }
  const ethCall = (chain, to, data) => call(chain, 'eth_call', [{ to, data }, 'latest']);
  const blockNumber = async chain => Number(BigInt(await call(chain, 'eth_blockNumber')));
  async function getLogs(chain, { address, topics, fromBlock, toBlock }) {
    const hex = n => '0x' + n.toString(16);
    const logs = await call(chain, 'eth_getLogs', [{ address, topics, fromBlock: hex(fromBlock), toBlock: hex(toBlock) }]);
    if (!Array.isArray(logs)) throw new Error('rpc_invalid_logs');
    return logs.filter(l => l && HASH_RE.test(l.blockHash || '') && HASH_RE.test(l.transactionHash || ''));
  }
  return Object.freeze({ call, batch, ethCall, blockNumber, getLogs });
}
