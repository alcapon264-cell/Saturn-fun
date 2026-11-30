// Upload authorization for the Irys upload service (api/irys-upload.js).
//
// Who may spend Saturn's Irys wallet: (1) a signed-in Saturn account (existing Privy/Firebase token + live Saturn session, verified by the
// shared guard in lib/app.js) or (2) a wallet that proved ownership with ONE free message signature (never a transaction) and holds a
// short-lived, single-purpose ticket. Both are metered per subject per UTC day, and the whole service has a global daily cap (spend circuit breaker).
// No secret is created or stored here: tickets are random, only their SHA-256 is kept, and Firestore rules deny every client read/write of these collections.
import crypto from 'node:crypto';

const sha = s => crypto.createHash('sha256').update(String(s)).digest('hex');
export const MAX_UPLOAD_BYTES = 3 * 1024 * 1024;
export const TICKET_TTL_MS = 10 * 60 * 1000;
export const NONCE_TTL_MS = 2 * 60 * 1000;
export const TICKET_USES = 4;                       // one token creation = 1 image + 1 metadata upload; headroom for one retry each

export const uploadMessage = (wallet, nonce, exp) => `Saturn upload authorization\nwallet:${wallet}\nnonce:${nonce}\nexpires:${exp}`;

export function uploadLimits(env = {}) {
  const n = (v, d) => { const x = Number(v); return Number.isFinite(x) && x > 0 ? Math.floor(x) : d; };
  return {
    userCount: n(env.UPLOAD_USER_DAILY_COUNT, 30),
    userBytes: n(env.UPLOAD_USER_DAILY_BYTES, 24 * 1024 * 1024),
    globalCount: n(env.UPLOAD_GLOBAL_DAILY_COUNT, 2000),
    globalBytes: n(env.UPLOAD_GLOBAL_DAILY_BYTES, 1024 * 1024 * 1024)
  };
}

const dayKey = ts => new Date(ts).toISOString().slice(0, 10);

export function createUploadAuth({ store, now = () => Date.now(), env = {}, verifyWalletSig, randomBytes = crypto.randomBytes }) {
  const limits = uploadLimits(env);

  // Meter one upload. Atomic in production (Firestore transaction); the plain get/set fallback exists only for unit-test stores.
  async function consume(subject, bytes) {
    const b = Number(bytes);
    if (!Number.isInteger(b) || b < 1 || b > MAX_UPLOAD_BYTES) return { ok: false, status: 400, error: 'Invalid upload size.' };
    const day = dayKey(now());
    const items = [
      { path: `uploadQuota/${subject}_${day}`, maxCount: limits.userCount, maxBytes: limits.userBytes, which: 'user' },
      { path: `uploadQuota/global_${day}`, maxCount: limits.globalCount, maxBytes: limits.globalBytes, which: 'global' }
    ];
    let r;
    if (typeof store.quotaConsume === 'function') r = await store.quotaConsume(items, b, now());
    else {
      r = { ok: true };
      const cur = [];
      for (const it of items) {
        const d = (await store.get(it.path)) || { count: 0, bytes: 0 };
        if (d.count + 1 > it.maxCount || d.bytes + b > it.maxBytes) { r = { ok: false, which: it.which }; break; }
        cur.push([it, d]);
      }
      if (r.ok) for (const [it, d] of cur) await store.set(it.path, { count: d.count + 1, bytes: d.bytes + b, day, updatedAt: now() }, true);
    }
    if (r.ok) return { ok: true };
    return r.which === 'global'
      ? { ok: false, status: 503, error: 'Uploads are temporarily unavailable. Try again later.' }
      : { ok: false, status: 429, error: 'Daily upload limit reached. Try again tomorrow.' };
  }

  const userSubject = uid => 'u_' + sha(uid).slice(0, 32);
  const walletSubject = w => 'w_' + sha(w).slice(0, 32);

  async function challenge(wallet) {
    const nonce = randomBytes(24).toString('base64url');
    const exp = now() + NONCE_TTL_MS;
    await store.set('uploadNonces/' + sha(nonce), { wallet, exp, createdAt: now() });
    return { nonce, exp, message: uploadMessage(wallet, nonce, exp) };
  }

  // Exchange one valid wallet signature over a server-issued nonce for a short-lived ticket. The nonce is single-use.
  async function issueTicket({ wallet, nonce, signature }) {
    if (typeof nonce !== 'string' || nonce.length < 16 || nonce.length > 64) return { ok: false, status: 400, error: 'Invalid request.' };
    const rec = await store.get('uploadNonces/' + sha(nonce));
    if (!rec || rec.wallet !== wallet || typeof rec.exp !== 'number' || rec.exp < now()) return { ok: false, status: 400, error: 'Upload authorization expired. Try again.' };
    if (!verifyWalletSig(wallet, uploadMessage(wallet, nonce, rec.exp), signature)) return { ok: false, status: 400, error: 'Wallet signature is invalid.' };
    if (!(await store.create('uploadNonceUsed/' + sha(nonce), { wallet, usedAt: now() }))) return { ok: false, status: 400, error: 'Upload authorization already used.' };
    const ticket = randomBytes(32).toString('base64url');
    const exp = now() + TICKET_TTL_MS;
    await store.set('uploadTickets/' + sha(ticket), { wallet, exp, issuedAt: now() });
    return { ok: true, ticket, exp };
  }

  // Spend one use of a ticket (each use slot is created exactly once, so concurrent requests cannot exceed TICKET_USES), then meter by wallet.
  async function useTicket(ticket, bytes) {
    if (typeof ticket !== 'string' || ticket.length < 20 || ticket.length > 80) return { ok: false, status: 401, error: 'Sign in required.' };
    const h = sha(ticket);
    const rec = await store.get('uploadTickets/' + h);
    if (!rec || typeof rec.exp !== 'number' || rec.exp < now()) return { ok: false, status: 401, error: 'Upload authorization expired.', code: 'ticket_expired' };
    let used = false;
    for (let i = 1; i <= TICKET_USES && !used; i++) used = await store.create(`uploadTicketUses/${h}_${i}`, { wallet: rec.wallet, at: now() });
    if (!used) return { ok: false, status: 401, error: 'Upload authorization used up.', code: 'ticket_expired' };
    return consume(walletSubject(rec.wallet), bytes);
  }

  return { consume: (uid, bytes) => consume(userSubject(uid), bytes), challenge, issueTicket, useTicket, limits };
}
