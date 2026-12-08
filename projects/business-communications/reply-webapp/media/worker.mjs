const pathPattern = /^\/attachment\/([0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12})$/;
const month = 30 * 86400000;
const privateHeaders = {'Cache-Control':'no-store', 'X-Content-Type-Options':'nosniff',
  'Referrer-Policy':'no-referrer', 'Content-Security-Policy':"default-src 'none'; sandbox"};

function authenticated(actual, secret) {
  if (!/^[A-Za-z0-9_-]{32,160}$/.test(secret || '')) return false;
  const expected = 'Bearer ' + secret;
  if (!actual || actual.length !== expected.length) return false;
  let difference = 0;
  for (let i = 0; i < expected.length; i++) difference |= actual.charCodeAt(i) ^ expected.charCodeAt(i);
  return difference === 0;
}

function response(status) {
  return new Response(null, {status, headers:privateHeaders});
}

function attachmentName(value) {
  try {
    const name = decodeURIComponent(value || '');
    if (!name.trim() || name.length > 120 || /[\/\\\x00-\x1f\x7f]/.test(name)) return '';
    return encodeURIComponent(name).replace(/['()*!]/g, char => '%' + char.charCodeAt(0).toString(16).toUpperCase());
  } catch {
    return '';
  }
}

async function upload(request, env, key) {
  if (!authenticated(request.headers.get('Authorization'), env.MEDIA_UPLOAD_SECRET)) return response(401);
  const type = request.headers.get('Content-Type');
  const image = type === 'image/jpeg';
  if (!image && type !== 'application/octet-stream') return response(415);
  const name = attachmentName(request.headers.get('X-File-Name'));
  if (!name) return response(400);
  const max = image ? 900000 : 10000000;
  if (!request.body) return response(400);
  const claimedLength = request.headers.get('Content-Length');
  if (claimedLength !== null && (!/^\d+$/.test(claimedLength) || Number(claimedLength) > max)) return response(413);
  const chunks = [];
  const reader = request.body.getReader();
  let size = 0;
  while (true) {
    const {value,done} = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > max) {
      await reader.cancel();
      return response(413);
    }
    chunks.push(value);
  }
  if (!size) return response(400);
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  if (image && (bytes[0] !== 255 || bytes[1] !== 216 || bytes[2] !== 255)) return response(415);
  const stored = await env.REPLY_MEDIA.put(key, bytes, {
    onlyIf: {etagDoesNotMatch:'*'}, customMetadata:{expires:String(Date.now() + month)},
    httpMetadata:{contentType:type, contentDisposition:(image ? 'inline' : 'attachment') + "; filename*=UTF-8''" + name}
  });
  return response(stored ? 201 : 409);
}

export default {
  async fetch(request, env) {
    const match = pathPattern.exec(new URL(request.url).pathname);
    if (!match) return response(404);
    if (request.method === 'PUT') return upload(request, env, match[1]);
    if (!['GET','HEAD'].includes(request.method)) return response(405);
    const object = request.method === 'HEAD' ? await env.REPLY_MEDIA.head(match[1]) : await env.REPLY_MEDIA.get(match[1]);
    if (!object || !Number.isFinite(Number(object.customMetadata?.expires)) ||
        Number(object.customMetadata.expires) <= Date.now()) return response(404);
    const headers = new Headers(privateHeaders);
    object.writeHttpMetadata(headers);
    headers.set('Content-Length', String(object.size));
    return new Response(request.method === 'HEAD' ? null : object.body, {headers});
  }
};
