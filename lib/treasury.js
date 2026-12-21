import crypto from 'node:crypto';

const WSOL_MINT = 'So11111111111111111111111111111111111111112';
const TOKEN_PROGRAM = 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA';
const SYSTEM_PROGRAM = '11111111111111111111111111111111';
const ATA_PROGRAM = 'ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL';
const ALPHABET = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';

function b58encode(buf) {
  let n = 0n;
  for (const b of buf) n = (n << 8n) | BigInt(b);
  let s = '';
  while (n) { s = ALPHABET[Number(n % 58n)] + s; n /= 58n; }
  for (const b of buf) { if (b === 0) s = '1' + s; else break; }
  return s;
}

function b58decode(str) {
  let n = 0n;
  for (const c of str) {
    const i = ALPHABET.indexOf(c);
    if (i < 0) throw new Error('bad_base58');
    n = n * 58n + BigInt(i);
  }
  const out = [];
  while (n) { out.unshift(Number(n & 255n)); n >>= 8n; }
  let z = 0;
  for (const c of str) { if (c === '1') z++; else break; }
  return Uint8Array.from([...new Array(z).fill(0), ...out]);
}

// The backend's public treasury address is the source of truth.
// No hardcoded wallet address or fallback is permitted.
function getTreasuryAddress() {
  const address = process.env.PLATFORM_TREASURY_WALLET;
  if (typeof address !== 'string' || !address.trim()) {
    throw new Error('treasury_wallet_not_configured');
  }
  const normalized = address.trim();
  let decoded;
  try { decoded = b58decode(normalized); }
  catch { throw new Error('treasury_wallet_invalid'); }
  if (decoded.length !== 32 || b58encode(decoded) !== normalized) {
    throw new Error('treasury_wallet_invalid');
  }
  return normalized;
}

const P = (1n << 255n) - 19n;
function modpow(b, e, m) {
  let r = 1n;
  b %= m;
  while (e) {
    if (e & 1n) r = r * b % m;
    b = b * b % m;
    e >>= 1n;
  }
  return r;
}
const D = (P - (121665n * modpow(121666n, P - 2n, P)) % P) % P;

function isOnCurve(bytes32) {
  const b = Uint8Array.from(bytes32);
  b[31] &= 0x7f;
  let y = 0n;
  for (let i = 31; i >= 0; i--) y = (y << 8n) | BigInt(b[i]);
  if (y >= P) return false;
  const y2 = y * y % P;
  const num = (y2 - 1n + P) % P;
  const den = (D * y2 + 1n) % P;
  const v = num * modpow(den, P - 2n, P) % P;
  return v === 0n || modpow(v, (P - 1n) / 2n, P) === 1n;
}

function deriveAta(owner, mint = WSOL_MINT) {
  const seeds = [b58decode(owner), b58decode(TOKEN_PROGRAM), b58decode(mint)];
  const pid = b58decode(ATA_PROGRAM);
  for (let bump = 255; bump >= 0; bump--) {
    const h = crypto.createHash('sha256');
    for (const s of seeds) h.update(s);
    h.update(Uint8Array.from([bump]));
    h.update(pid);
    h.update('ProgramDerivedAddress');
    const out = h.digest();
    if (!isOnCurve(out)) return b58encode(out);
  }
  throw new Error('no_ata');
}

const PKCS8 = Buffer.from('302e020100300506032b657004220420', 'hex');

function loadTreasuryKey(raw, treasuryAddress) {
  if (typeof raw !== 'string' || !raw.trim()) {
    throw new Error('treasury_key_missing');
  }
  let bytes;
  try {
    bytes = raw.trim().startsWith('[')
      ? Uint8Array.from(JSON.parse(raw))
      : b58decode(raw.trim());
  } catch {
    throw new Error('treasury_key_unreadable');
  }
  if (bytes.length !== 64) throw new Error('treasury_key_unreadable');

  let priv, pub;
  try {
    priv = crypto.createPrivateKey({
      key: Buffer.concat([PKCS8, Buffer.from(bytes.slice(0, 32))]),
      format: 'der',
      type: 'pkcs8'
    });
    pub = Uint8Array.from(
      crypto.createPublicKey(priv)
        .export({ format: 'der', type: 'spki' })
        .slice(-32)
    );
  } catch {
    throw new Error('treasury_key_unreadable');
  }

  if (Buffer.compare(Buffer.from(pub), Buffer.from(bytes.slice(32))) !== 0) {
    throw new Error('treasury_key_inconsistent');
  }
  if (b58encode(pub) !== treasuryAddress) {
    throw new Error('treasury_key_mismatch');
  }
  return { priv, pub };
}

function rpc(url, method, params) {
  return fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params })
  }).then(r => {
    if (!r.ok) throw new Error('rpc_http_error');
    return r.json();
  }).then(j => {
    if (j.error) throw new Error('rpc_error');
    return j.result;
  });
}

function buildCloseTx(ata, blockhash, signerPub, priv) {
  // keys: 0 payer(w,s) 1 ata(w) 2 wsol mint(r) 3 system(r)
  // 4 token program(r) 5 ata program(r)
  const keys = [
    signerPub,
    b58decode(ata),
    b58decode(WSOL_MINT),
    b58decode(SYSTEM_PROGRAM),
    b58decode(TOKEN_PROGRAM),
    b58decode(ATA_PROGRAM)
  ];
  const header = Uint8Array.from([1, 0, 4]);
  // CloseAccount, then CreateIdempotent so the fee ATA exists for the next trader.
  const close = Uint8Array.from([4, 3, 1, 0, 0, 1, 9]);
  const create = Uint8Array.from([5, 6, 0, 1, 0, 2, 3, 4, 1, 1]);
  const msg = Buffer.concat([
    Buffer.from(header),
    Buffer.from([6]),
    ...keys.map(Buffer.from),
    Buffer.from(b58decode(blockhash)),
    Buffer.from([2]),
    Buffer.from(close),
    Buffer.from(create)
  ]);
  const sig = crypto.sign(null, msg, priv);
  return {
    wire: Buffer.concat([Buffer.from([1]), sig, msg]),
    signature: b58encode(sig)
  };
}

async function getWsolAta(rpcCall, treasuryAddress) {
  const ata = deriveAta(treasuryAddress);
  const result = await rpcCall('getAccountInfo', [
    ata,
    { encoding: 'jsonParsed', commitment: 'confirmed' }
  ]);
  const v = result?.value;
  if (!v) return { ata, exists: false, amount: 0n };
  const info = v.data?.parsed?.info;
  if (
    v.owner !== TOKEN_PROGRAM ||
    info?.mint !== WSOL_MINT ||
    info?.owner !== treasuryAddress ||
    info?.isNative !== true
  ) {
    throw new Error('treasury_wsol_ata_invalid');
  }
  return {
    ata,
    exists: true,
    amount: BigInt(info.tokenAmount.amount),
    lamports: BigInt(v.lamports)
  };
}

const failed = new Map();

function authorized(req) {
  const secret = process.env.SATURN_ADMIN_SECRET;
  if (typeof secret !== 'string' || secret.length < 32) return false;
  const m = /^Bearer (.+)$/.exec(String(req.headers.authorization || ''));
  if (!m) return false;

  const a = crypto.createHash('sha256').update(m[1]).digest();
  const b = crypto.createHash('sha256').update(secret).digest();
  const ip = String(req.headers['x-forwarded-for'] || 'unknown')
    .split(',')[0].trim();
  const f = failed.get(ip);

  if (f && Date.now() - f.time < 600000 && f.count >= 5) return false;
  if (!crypto.timingSafeEqual(a, b)) {
    failed.set(ip, { count: (f?.count || 0) + 1, time: Date.now() });
    return false;
  }
  failed.delete(ip);
  return true;
}

let busy = false;

export async function sweep(req, res) {
  res.setHeader('content-type', 'application/json');
  res.setHeader('cache-control', 'no-store');

  if (req.method !== 'POST') {
    res.statusCode = 405;
    return res.end(JSON.stringify({ ok: false, error: 'method_not_allowed' }));
  }
  if (!authorized(req)) {
    res.statusCode = 401;
    return res.end(JSON.stringify({ ok: false, error: 'unauthorized' }));
  }
  if (busy) {
    res.statusCode = 409;
    return res.end(JSON.stringify({ ok: false, error: 'sweep_in_progress' }));
  }

  busy = true;
  try {
    const treasuryAddress = getTreasuryAddress();
    const key = loadTreasuryKey(
      process.env.SATURN_TREASURY_PRIVATE_KEY,
      treasuryAddress
    );
    const rpcUrl = process.env.SOLANA_RPC_URL;
    if (!rpcUrl) throw new Error('rpc_not_configured');

    const call = (method, params) => rpc(rpcUrl, method, params);
    const acct = await getWsolAta(call, treasuryAddress);

    if (!acct.exists || acct.amount === 0n) {
      res.statusCode = 200;
      return res.end(JSON.stringify({
        ok: true,
        swept: false,
        reason: 'no_wsol',
        treasury: treasuryAddress,
        wsolAccount: acct.ata
      }));
    }

    const bh = await call('getLatestBlockhash', [{ commitment: 'confirmed' }]);
    const tx = buildCloseTx(acct.ata, bh.value.blockhash, key.pub, key.priv);
    const sent = await call('sendTransaction', [
      Buffer.from(tx.wire).toString('base64'),
      { encoding: 'base64', preflightCommitment: 'confirmed' }
    ]);
    if (sent !== tx.signature) throw new Error('signature_mismatch');

    for (let i = 0; i < 30; i++) {
      const st = await call('getSignatureStatuses', [[tx.signature]]);
      const s = st?.value?.[0];
      if (s?.err) throw new Error('transaction_failed');
      if (
        s?.confirmationStatus === 'confirmed' ||
        s?.confirmationStatus === 'finalized'
      ) {
        res.statusCode = 200;
        return res.end(JSON.stringify({
          ok: true,
          swept: true,
          amountLamports: acct.amount.toString(),
          signature: tx.signature,
          treasury: treasuryAddress,
          wsolAccount: acct.ata
        }));
      }
      await new Promise(r => setTimeout(r, 1500));
    }

    res.statusCode = 502;
    return res.end(JSON.stringify({
      ok: false,
      error: 'confirmation_timeout',
      signature: tx.signature
    }));
  } catch (e) {
    console.error('[treasury-sweep]', e?.message || 'sweep_failed');
    res.statusCode = 502;
    return res.end(JSON.stringify({
      ok: false,
      error: e?.message || 'sweep_failed'
    }));
  } finally {
    busy = false;
  }
}


// ---- Cashback payouts: plain SOL transfers from the treasury to a trader's wallet. ----
function buildTransferTx(to, lamports, blockhash, signerPub, priv) {
  // keys: 0 treasury(w,s) 1 recipient(w) 2 system program(r)
  const keys = [signerPub, b58decode(to), b58decode(SYSTEM_PROGRAM)];
  const data = Buffer.alloc(12);
  data.writeUInt32LE(2, 0);          // SystemProgram::Transfer
  data.writeBigUInt64LE(BigInt(lamports), 4);
  const msg = Buffer.concat([
    Buffer.from([1, 0, 1]),          // 1 signer, 0 readonly signed, 1 readonly unsigned
    Buffer.from([3]),
    ...keys.map(Buffer.from),
    Buffer.from(b58decode(blockhash)),
    Buffer.from([1]),
    Buffer.from([2, 2, 0, 1, 12]),   // program idx 2, 2 accounts (0,1), 12 data bytes
    data
  ]);
  const sig = crypto.sign(null, msg, priv);
  return { wire: Buffer.concat([Buffer.from([1]), sig, msg]), signature: b58encode(sig) };
}

// Returns null when payouts cannot be made (key or RPC not configured). Never throws on bad config.
export function makePayer(env = process.env) {
  try {
    if (String(env.SATURN_CASHBACK_PAYOUTS || '').toLowerCase() === 'off') return null;
    // r718: when the Rewards vault is set up (address AND its key), claims are paid from the vault, never from the treasury.
    const vault = String(env.SATURN_REWARDS_VAULT || '').trim(), useVault = !!(vault && env.SATURN_REWARDS_VAULT_KEY);
    const address = useVault ? vault : getTreasuryAddress();
    const key = loadTreasuryKey(useVault ? env.SATURN_REWARDS_VAULT_KEY : env.SATURN_TREASURY_PRIVATE_KEY, address);
    const rpcUrl = env.SOLANA_RPC_URL;
    if (!rpcUrl) return null;
    const call = (m, p) => rpc(rpcUrl, m, p);
    return {
      address,
      async balance() { const r = await call('getBalance', [address, { commitment: 'confirmed' }]); return BigInt(r?.value ?? 0); },
      async prepare(to, lamports) {
        if (!(typeof to === 'string') || b58decode(to).length !== 32) throw new Error('bad_recipient');
        if (to === address) throw new Error('bad_recipient');
        const bh = await call('getLatestBlockhash', [{ commitment: 'confirmed' }]);
        const tx = buildTransferTx(to, lamports, bh.value.blockhash, key.pub, key.priv);
        return {
          signature: tx.signature,
          async send() {
            const sent = await call('sendTransaction', [Buffer.from(tx.wire).toString('base64'), { encoding: 'base64', preflightCommitment: 'confirmed' }]);
            if (sent !== tx.signature) throw new Error('signature_mismatch');
          }
        };
      },
      // 'confirmed' | 'failed' | 'unknown'
      async status(sig) {
        const st = await call('getSignatureStatuses', [[sig], { searchTransactionHistory: true }]);
        const s = st?.value?.[0];
        if (!s) return 'unknown';
        if (s.err) return 'failed';
        return s.confirmationStatus === 'confirmed' || s.confirmationStatus === 'finalized' ? 'confirmed' : 'unknown';
      }
    };
  } catch { return null; }
}

// r718: helpers shared with the Rewards vault (lib/vault.js). Same proven transaction builders as the sweep and payouts.
export const _tx = Object.freeze({ b58decode, b58encode, loadTreasuryKey, rpc, buildCloseTx, buildTransferTx, getWsolAta, getTreasuryAddress, deriveAta });
