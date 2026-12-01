// Referral codes. A user's code is derived from their uid (stable, not guessable from the uid) and stored once in refCodes/{code}.
// A new user may apply ONE code, once (referrals/{referredUid}); the referrer earns only on trades the referred user makes AFTER applying.
import crypto from 'node:crypto';
const ALPHA = '23456789ABCDEFGHJKLMNPQRSTUVWXYZ'; // no 0/O/1/I
export const CODE_RE = /^[2-9A-HJ-NP-Z]{8,12}$/;
export const codeFor = (uid, len = 8) => {
  const h = crypto.createHash('sha256').update('saturn-ref:' + uid).digest();
  let s = ''; for (let i = 0; i < len; i++) s += ALPHA[h[i] % ALPHA.length]; return s;
};
export const normCode = v => String(v || '').trim().toUpperCase().replace(/[^A-Z0-9]/g, '');
