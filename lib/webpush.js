// r713 Web Push (RFC 8291 message encryption, aes128gcm + RFC 8292 VAPID), node:crypto only (no extra dependency).
// Keys come from the environment: VAPID_PUBLIC_KEY (base64url, 65-byte uncompressed P-256 point) and VAPID_PRIVATE_KEY
// (base64url, 32-byte private scalar). VAPID_SUBJECT is a mailto: or https: contact for the push services.
import crypto from 'node:crypto';

export const b64u = buf => Buffer.from(buf).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
export const unb64u = s => Buffer.from(String(s || '').replace(/-/g, '+').replace(/_/g, '/'), 'base64');

// Push services Saturn will talk to. A subscription pointing anywhere else is refused (no request to arbitrary hosts).
const PUSH_HOSTS = [/^fcm\.googleapis\.com$/, /^updates\.push\.services\.mozilla\.com$/, /^[a-z0-9-]+\.push\.apple\.com$/, /^[a-z0-9.-]+\.notify\.windows\.com$/, /^push\.services\.mozilla\.com$/, /^android\.googleapis\.com$/];
export function validSubscription(s) {
  if (!s || typeof s !== 'object' || typeof s.endpoint !== 'string' || s.endpoint.length > 800 || !s.keys) return false;
  let u; try { u = new URL(s.endpoint); } catch { return false; }
  if (u.protocol !== 'https:' || !PUSH_HOSTS.some(r => r.test(u.hostname))) return false;
  const p = unb64u(s.keys.p256dh), a = unb64u(s.keys.auth);
  return p.length === 65 && p[0] === 4 && a.length === 16;
}

export function vapidKeys(env) {
  const pub = unb64u(env.VAPID_PUBLIC_KEY), d = unb64u(env.VAPID_PRIVATE_KEY);
  if (pub.length !== 65 || pub[0] !== 4 || d.length !== 32) return null;
  try {
    const key = crypto.createPrivateKey({ key: { kty: 'EC', crv: 'P-256', d: b64u(d), x: b64u(pub.subarray(1, 33)), y: b64u(pub.subarray(33)) }, format: 'jwk' });
    return { pub, key, subject: String(env.VAPID_SUBJECT || 'mailto:admin@saturn.app') };
  } catch { return null; }
}

export function vapidHeader(endpoint, keys, nowSec) {
  const aud = new URL(endpoint).origin;
  const head = b64u(JSON.stringify({ typ: 'JWT', alg: 'ES256' })), body = b64u(JSON.stringify({ aud, exp: nowSec + 12 * 3600, sub: keys.subject }));
  const sig = crypto.sign('sha256', Buffer.from(head + '.' + body), { key: keys.key, dsaEncoding: 'ieee-p1363' });
  return 'vapid t=' + head + '.' + body + '.' + b64u(sig) + ', k=' + b64u(keys.pub);
}

// Encrypt one message for one subscription (single record, aes128gcm).
export function encrypt(payload, sub, { salt = crypto.randomBytes(16), ecdh = null } = {}) {
  const uaPub = unb64u(sub.keys.p256dh), auth = unb64u(sub.keys.auth);
  const as = ecdh || crypto.createECDH('prime256v1'); if (!ecdh) as.generateKeys();
  const asPub = as.getPublicKey(), shared = as.computeSecret(uaPub);
  const ikm = Buffer.from(crypto.hkdfSync('sha256', shared, auth, Buffer.concat([Buffer.from('WebPush: info\0'), uaPub, asPub]), 32));
  const cek = Buffer.from(crypto.hkdfSync('sha256', ikm, salt, Buffer.from('Content-Encoding: aes128gcm\0'), 16));
  const nonce = Buffer.from(crypto.hkdfSync('sha256', ikm, salt, Buffer.from('Content-Encoding: nonce\0'), 12));
  const c = crypto.createCipheriv('aes-128-gcm', cek, nonce);
  const ct = Buffer.concat([c.update(Buffer.concat([Buffer.from(payload), Buffer.from([2])])), c.final(), c.getAuthTag()]);
  const rs = Buffer.alloc(4); rs.writeUInt32BE(4096);
  return Buffer.concat([salt, rs, Buffer.from([asPub.length]), asPub, ct]);
}

// Returns 'sent' | 'gone' (subscription expired: delete it) | 'failed'
export async function sendPush(sub, message, keys, { fetchImpl = fetch, nowSec = Math.floor(Date.now() / 1000), ttl = 86400 } = {}) {
  if (!validSubscription(sub)) return 'gone';
  const body = encrypt(JSON.stringify(message).slice(0, 3000), sub);
  const ctl = new AbortController(), tm = setTimeout(() => ctl.abort(), 6000);
  try {
    const r = await fetchImpl(sub.endpoint, { method: 'POST', signal: ctl.signal, headers: { authorization: vapidHeader(sub.endpoint, keys, nowSec), 'content-encoding': 'aes128gcm', 'content-type': 'application/octet-stream', ttl: String(ttl), urgency: 'normal' }, body });
    if (r.status === 404 || r.status === 410) return 'gone';
    return r.status >= 200 && r.status < 300 ? 'sent' : 'failed';
  } catch { return 'failed'; } finally { clearTimeout(tm); }
}
