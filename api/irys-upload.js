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
  res.setHeader("Access-Control-Allow-Headers", "Content-Type");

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

export default async function handler(req, res) {
  if (cors(req, res) !== true) return;

  if (req.method !== "POST") {
    return res.status(405).json({ error: "Method not allowed" });
  }

  try {
    const body = req.body || {};

    const input =
      body.dataUrl ||
      body.data ||
      body.image ||
      body.file;

    if (!input) {
      return res.status(400).json({
        error: "Missing upload data"
      });
    }

    if (uploadLimited(req)) {
      return res.status(429).json({ error: "Too many uploads. Try again in a minute." });
    }

    const parsed = validateUpload(input);

    if (!parsed.ok) {
      return res.status(parsed.status).json({ error: parsed.error });
    }

    const { Uploader } = await import("@irys/upload");
    const { Solana } = await import("@irys/upload-solana");

    const privateKey = process.env.IRYS_SOLANA_PRIVATE_KEY;

    if (!privateKey) {
      return res.status(500).json({
        error: "Upload service unavailable"
      });
    }

    const irys = await Uploader(Solana)
  .withWallet(privateKey)
  .withRpc("https://api.mainnet-beta.solana.com");
      
    const receipt = await irys.upload(parsed.buffer, {
      tags: [
        {
          name: "Content-Type",
          value: parsed.mime
        }
      ]
    });

    const id = receipt?.id;

    if (!id) {
      throw new Error("Irys returned no transaction id");
    }

    return res.status(200).json({
      id,
      uri: `https://gateway.irys.xyz/${id}`
    });
  } catch (error) {
    console.error("Irys upload failed:", error);

    return res.status(500).json({
      error: "Upload failed. Try again."
    });
  }
           }
