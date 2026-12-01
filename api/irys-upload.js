const ALLOWED_ORIGINS = [process.env.SATURN_ALLOWED_ORIGINS, process.env.SATURN_EXTRA_ALLOWED_ORIGINS]
  .filter(Boolean)
  .join(",")
  .split(",")
  .map((x) => x.trim().replace(/\/+$/, ""))
  .filter(Boolean);

function cors(req, res) {
  const origin = String(req.headers.origin || "").replace(/\/+$/, "");

  res.setHeader("Vary", "Origin");
  res.setHeader("Access-Control-Allow-Methods", "POST, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type, Authorization, X-Saturn-Session, X-Saturn-Upload-Ticket");

  if (origin && ALLOWED_ORIGINS.includes(origin)) {
    res.setHeader("Access-Control-Allow-Origin", origin);
  }

  if (req.method === "OPTIONS") {
    return res.status(204).end();
  }

  if (origin && !ALLOWED_ORIGINS.includes(origin)) {
    return res.status(403).json({
      error: "CORS origin not allowed",
      origin
    });
  }

  return true;
}

/* ---- upload validation (security hardening) ----
 * The Irys wallet pays for every upload, so the endpoint accepts ONLY what Saturn actually sends: raster token/profile images and token-metadata JSON.
 * The content type stored with the file is decided HERE from the file's own bytes, never copied from the caller's data URL, so a caller cannot
 * publish HTML or SVG (script) under Saturn's wallet. */
const MAX_IMAGE_BYTES = 3 * 1024 * 1024;
const MAX_JSON_BYTES = 64 * 1024;
const RASTER = {
  'image/png': b => b.length > 8 && b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47 && b[4] === 0x0d && b[5] === 0x0a && b[6] === 0x1a && b[7] === 0x0a,
  'image/jpeg': b => b.length > 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff,
  'image/gif': b => b.length > 6 && b.subarray(0, 4).toString('latin1') === 'GIF8' && (b[4] === 0x37 || b[4] === 0x39) && b[5] === 0x61,
  'image/webp': b => b.length > 12 && b.subarray(0, 4).toString('latin1') === 'RIFF' && b.subarray(8, 12).toString('latin1') === 'WEBP'
};

export function validateUpload(input) {
  const m = /^data:([a-z0-9.+\/-]+)?;base64,([A-Za-z0-9+/]+={0,2})$/i.exec(String(input || ''));
  if (!m) return { ok: false, status: 400, error: 'Upload must be a base64 data URL' };
  const claimed = String(m[1] || '').toLowerCase();
  const buffer = Buffer.from(m[2], 'base64');
  if (!buffer.length) return { ok: false, status: 400, error: 'Empty upload' };
  if (claimed === 'application/json') {
    if (buffer.length > MAX_JSON_BYTES) return { ok: false, status: 413, error: 'Metadata exceeds 64 KiB limit' };
    try {
      const o = JSON.parse(buffer.toString('utf8'));
      if (!o || typeof o !== 'object' || Array.isArray(o)) throw new Error('not an object');
    } catch { return { ok: false, status: 415, error: 'Metadata must be a JSON object' }; }
    return { ok: true, buffer, mime: 'application/json' };
  }
  if (!Object.prototype.hasOwnProperty.call(RASTER, claimed)) {
    return { ok: false, status: 415, error: 'Unsupported file type. Use PNG, JPEG, GIF or WebP.' };
  }
  if (buffer.length > MAX_IMAGE_BYTES) return { ok: false, status: 413, error: 'Upload exceeds 3 MiB limit' };
  if (!RASTER[claimed](buffer)) return { ok: false, status: 415, error: 'File content does not match its type' };
  return { ok: true, buffer, mime: claimed };
}

/* per-IP limiter (in-memory: best effort per serverless instance; Vercel overwrites x-forwarded-for with the real client address) */
const hits = new Map();
export function uploadLimited(req, now = Date.now(), max = 10) {
  const ip = String(req.headers['x-forwarded-for'] || '').split(',')[0].trim() || 'unknown';
  const r = hits.get(ip);
  if (!r || now - r.t > 60000) {
    hits.set(ip, { t: now, n: 1 });
    if (hits.size > 5000) for (const [k, v] of hits) if (now - v.t > 60000) hits.delete(k);
    return false;
  }
  r.n++;
  return r.n > max;
}

/* ---- authorization ----
 * An upload is accepted only for (a) a signed-in Saturn account or (b) a wallet holding a short-lived upload ticket. The decision is made by
 * the main Saturn backend (POST /api/upload-auth): it verifies the Privy/Firebase token AND the live Saturn session, enforces bans, and meters a
 * per-user and a global daily quota atomically. This service holds no auth secrets; it only forwards the caller's own credential headers.
 * Fails CLOSED: if the backend cannot be reached the upload is refused and nothing is spent. */
/* Staged rollout: UPLOAD_AUTH_MODE=monitor (default until the owner switches it) still fully verifies and meters every request that carries credentials,
 * but lets a request with NO credentials through the previous hardened path (type allow-list, size caps, per-IP limit) and logs it, so cached older pages keep working.
 * UPLOAD_AUTH_MODE=enforce rejects every request without valid credentials (401). */
export const authMode = () => (String(process.env.UPLOAD_AUTH_MODE || "monitor").toLowerCase() === "enforce" ? "enforce" : "monitor");

const AUTH_BACKEND = String(process.env.SATURN_AUTH_BACKEND_URL || "https://saturn-backend-gilt.vercel.app").replace(/\/+$/, "");

export async function authorizeUpload(req, bytes, fetchImpl = fetch) {
  const h = req.headers || {};
  const bearer = /^Bearer \S+$/.test(String(h.authorization || "")) ? String(h.authorization) : "";
  const ticket = String(h["x-saturn-upload-ticket"] || "");
  if (!bearer && !ticket) return { ok: false, status: 401, error: "Sign in to upload." };
  const fwd = { "content-type": "application/json" };
  if (bearer) {
    fwd.authorization = bearer;
    if (h["x-saturn-session"]) fwd["x-saturn-session"] = String(h["x-saturn-session"]).slice(0, 80);
  }
  const ctl = new AbortController();
  const tm = setTimeout(() => ctl.abort(), 8000);
  try {
    const r = await fetchImpl(AUTH_BACKEND + "/api/upload-auth", {
      method: "POST", headers: fwd, signal: ctl.signal,
      body: JSON.stringify({ action: "consume", bytes, ...(bearer ? {} : { ticket }) })
    });
    const j = await r.json().catch(() => null);
    if (r.status === 200 && j && j.ok === true) return { ok: true };
    if ([401, 403, 429].includes(r.status) || r.status === 503) {
      return { ok: false, status: r.status, error: String((j && j.error) || "Not authorized to upload.").slice(0, 120), ...(j && j.code ? { code: String(j.code).slice(0, 40) } : {}) };
    }
    return { ok: false, status: 503, error: "Upload service unavailable" };
  } catch {
    return { ok: false, status: 503, error: "Upload service unavailable" };
  } finally {
    clearTimeout(tm);
  }
}

async function irysUpload(buffer, mime) {
  const { Uploader } = await import("@irys/upload");
  const { Solana } = await import("@irys/upload-solana");
  const privateKey = process.env.IRYS_SOLANA_PRIVATE_KEY;
  if (!privateKey) return null;
  const irys = await Uploader(Solana).withWallet(privateKey).withRpc("https://api.mainnet-beta.solana.com");
  // Irys charges from its own balance, not from the wallet's SOL. If that balance cannot cover this upload, move a small amount of the
  // wallet's SOL into it first (about 20 uploads' worth, at least 0.002 SOL), so topping up the wallet is all that is ever needed.
  try {
    const price = await irys.getPrice(buffer.length);
    const bal = await irys.getLoadedBalance();
    if (bal.lt(price)) {
      const want = price.multipliedBy(20);
      const min = irys.utils.toAtomic(0.002);
      await irys.fund(want.gt(min) ? want : min);
    }
  } catch (e) {
    console.error("Irys auto-fund failed:", e && e.message);
  }
  const receipt = await irys.upload(buffer, { tags: [{ name: "Content-Type", value: mime }] });
  return receipt && receipt.id;
}

export function createHandler({ authorize = authorizeUpload, upload = irysUpload } = {}) {
  return async function handler(req, res) {
    if (cors(req, res) !== true) return;
    if (req.method !== "POST") return res.status(405).json({ error: "Method not allowed" });

    try {
      // 1. cheap gates first: per-IP rate limit, then credentials must be present at all
      if (uploadLimited(req)) return res.status(429).json({ error: "Too many uploads. Try again in a minute." });
      const h = req.headers || {};
      const hasCreds = /^Bearer \S+$/.test(String(h.authorization || "")) || !!h["x-saturn-upload-ticket"];
      if (!hasCreds && authMode() === "enforce") return res.status(401).json({ error: "Sign in to upload." });

      // 2. content must be valid BEFORE any quota is spent
      const body = req.body || {};
      const input = body.dataUrl || body.data || body.image || body.file;
      if (!input) return res.status(400).json({ error: "Missing upload data" });
      const parsed = validateUpload(input);
      if (!parsed.ok) return res.status(parsed.status).json({ error: parsed.error });

      // 3. identity + per-user / global quota, decided by the main backend
      if (!hasCreds) console.warn("irys-upload: unauthenticated upload allowed (UPLOAD_AUTH_MODE=monitor)");
      const a = hasCreds ? await authorize(req, parsed.buffer.length) : { ok: true };
      if (!a.ok) return res.status(a.status).json({ error: a.error, ...(a.code ? { code: a.code } : {}) });

      // 4. only now is the funded Irys wallet used
      const id = await upload(parsed.buffer, parsed.mime);
      if (id === null) return res.status(500).json({ error: "Upload service unavailable" });
      if (!id) throw new Error("Irys returned no transaction id");
      return res.status(200).json({ id, uri: `https://gateway.irys.xyz/${id}` });
    } catch (error) {
      console.error("Irys upload failed:", error);
      return res.status(500).json({ error: "Upload failed. Try again." });
    }
  };
}

export default createHandler();
