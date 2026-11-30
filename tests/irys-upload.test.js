import test from 'node:test';
import assert from 'node:assert/strict';
process.env.SATURN_ALLOWED_ORIGINS = 'https://saturn.example'; process.env.UPLOAD_AUTH_MODE = 'enforce';   // read once when the module loads
const { default: handler, validateUpload, uploadLimited } = await import('../api/irys-upload.js');

const b64 = buf => Buffer.from(buf).toString('base64');
const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(32)]);
const JPG = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(32)]);
const GIF = Buffer.concat([Buffer.from('GIF89a'), Buffer.alloc(32)]);
const WEBP = Buffer.concat([Buffer.from('RIFF'), Buffer.alloc(4), Buffer.from('WEBP'), Buffer.alloc(32)]);

test('irys upload: real PNG / JPEG / GIF / WebP are accepted and typed from their bytes', () => {
  for (const [mime, buf] of [['image/png', PNG], ['image/jpeg', JPG], ['image/gif', GIF], ['image/webp', WEBP]]) {
    const r = validateUpload(`data:${mime};base64,${b64(buf)}`);
    assert.equal(r.ok, true, mime);
    assert.equal(r.mime, mime);
  }
});
test('irys upload: token metadata JSON object is accepted (the only non-image Saturn sends)', () => {
  const r = validateUpload('data:application/json;base64,' + b64(JSON.stringify({ name: 'X', symbol: 'X', image: 'https://gateway.irys.xyz/abc' })));
  assert.equal(r.ok, true);
  assert.equal(r.mime, 'application/json');
});
test('irys upload: SVG, HTML, JS, octet-stream and unknown types are refused (script / phishing hosting)', () => {
  const svg = '<svg xmlns="http://www.w3.org/2000/svg" onload="alert(1)"/>', html = '<script>alert(1)</script>';
  for (const [mime, body] of [['image/svg+xml', svg], ['text/html', html], ['application/javascript', 'alert(1)'], ['application/octet-stream', 'abc'], ['text/plain', 'hi'], ['', 'x']]) {
    const r = validateUpload(`data:${mime};base64,${b64(body)}`);
    assert.equal(r.ok, false, mime || '(none)');
    assert.equal(r.status, 415);
  }
});
test('irys upload: MIME spoofing is caught (HTML / SVG / text labelled as image/png)', () => {
  for (const body of ['<html><script>alert(1)</script></html>', '<svg onload=alert(1)>', 'GIF89a-but-labelled-png', Buffer.from([0xff, 0xd8, 0xff, 1, 2, 3])]) {
    const r = validateUpload(`data:image/png;base64,${b64(body)}`);
    assert.equal(r.ok, false);
    assert.equal(r.status, 415);
  }
  // a real JPEG labelled as PNG is also refused (type must match content)
  assert.equal(validateUpload(`data:image/png;base64,${b64(JPG)}`).ok, false);
});
test('irys upload: size limits (3 MiB images, 64 KiB metadata) and malformed input', () => {
  const big = Buffer.concat([PNG, Buffer.alloc(3 * 1024 * 1024)]);
  assert.equal(validateUpload(`data:image/png;base64,${b64(big)}`).status, 413);
  assert.equal(validateUpload('data:application/json;base64,' + b64(JSON.stringify({ a: 'x'.repeat(70 * 1024) }))).status, 413);
  for (const bad of [null, undefined, '', 'hello', 'data:image/png,rawtext', 'data:image/png;base64,!!!notbase64', 'data:image/png;base64,']) assert.equal(validateUpload(bad).ok, false);
  for (const j of ['[1,2]', '"str"', 'null', '{bad json']) assert.equal(validateUpload('data:application/json;base64,' + b64(j)).status, 415, j);
});
test('irys upload: per-IP limiter blocks after 10 per minute and recovers', () => {
  const req = { headers: { 'x-forwarded-for': '203.0.113.7' } };
  let t = 1_000_000, blocked = 0;
  for (let i = 0; i < 14; i++) if (uploadLimited(req, t)) blocked++;
  assert.equal(blocked, 4);
  assert.equal(uploadLimited({ headers: { 'x-forwarded-for': '203.0.113.8' } }, t), false, 'other IPs unaffected');
  assert.equal(uploadLimited(req, t + 61000), false, 'window resets');
});
function fakeRes() { return { code: 200, body: null, headers: {}, setHeader(k, v) { this.headers[k] = v; }, status(c) { this.code = c; return this; }, json(o) { this.body = o; return this; }, end() { return this; } }; }
test('irys upload handler: rejects bad uploads BEFORE touching Irys or any key, with generic errors', async () => {
  for (const [dataUrl, code] of [['data:text/html;base64,' + b64('<script>1</script>'), 415], ['data:image/svg+xml;base64,' + b64('<svg/>'), 415], ['junk', 400]]) {
    const res = fakeRes();
    await handler({ method: 'POST', headers: { origin: 'https://saturn.example', authorization: 'Bearer test', 'x-forwarded-for': '198.51.100.' + code }, body: { dataUrl } }, res);
    assert.equal(res.code, code);
    assert.ok(!/key|private|IRYS_/i.test(JSON.stringify(res.body)), 'no secrets / config in responses');
  }
});
test('irys upload handler: disallowed browser origin is refused', async () => {
  const res = fakeRes();
  await handler({ method: 'POST', headers: { origin: 'https://evil.example' }, body: { dataUrl: 'data:image/png;base64,' + b64(PNG) } }, res);
  assert.equal(res.code, 403);
});
