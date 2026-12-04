const utf8 = new TextEncoder();
const maxBytes = 512 * 1024;

function base64(bytes) {
  let binary = '';
  for (let offset = 0; offset < bytes.length; offset += 8192) {
    binary += String.fromCharCode(...bytes.subarray(offset, offset + 8192));
  }
  return btoa(binary);
}

async function key(secret, usage) {
  return crypto.subtle.importKey('raw', utf8.encode(secret), {name: 'HMAC', hash: 'SHA-256'}, false, [usage]);
}

async function readBody(body) {
  if (!body) return new Uint8Array();
  const reader = body.getReader();
  const chunks = [];
  let size = 0;
  try {
    while (true) {
      const {value, done} = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > maxBytes) {
        await reader.cancel();
        return null;
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.length;
  }
  return bytes;
}

const empty = status => new Response(null, {status});

export async function handle(request, env, forward = fetch, ctx) {
  const url = new URL(request.url);
  const environment = env.RECEIVER_ENVIRONMENT ?? 'test';
  const production = environment === 'production';
  const lineSecret = production ? env.LINE_PRODUCTION_CHANNEL_SECRET : env.LINE_TEST_CHANNEL_SECRET;
  const botId = production ? env.LINE_PRODUCTION_BOT_ID : env.LINE_TEST_BOT_ID;
  const mixed = production ? env.LINE_TEST_CHANNEL_SECRET || env.LINE_TEST_BOT_ID :
    env.LINE_PRODUCTION_CHANNEL_SECRET || env.LINE_PRODUCTION_BOT_ID;
  const configured = (environment === 'test' || production) && !mixed && lineSecret && botId &&
    env.GAS_WORKER_SECRET && env.GAS_WORKER_SECRET.length >= 32 &&
    /^https:\/\/script\.google\.com\/macros\/s\/[A-Za-z0-9_-]+\/exec$/.test(env.GAS_WORKER_URL || '');
  if (request.method === 'GET' && url.pathname === '/healthz' && !url.search) return empty(configured ? 200 : 503);
  if (request.method !== 'POST' || url.pathname !== '/line/webhook' || url.search) return empty(404);
  if (!configured) return empty(503);
  const supplied = request.headers.get('x-line-signature') || '';
  if (!/^[A-Za-z0-9+/]{43}=$/.test(supplied)) return empty(401);
  if (Number(request.headers.get('content-length')) > maxBytes) return empty(413);
  const raw = await readBody(request.body);
  if (!raw) return empty(413);
  const signature = Uint8Array.from(atob(supplied), char => char.charCodeAt(0));
  if (!await crypto.subtle.verify('HMAC', await key(lineSecret, 'verify'), signature, raw)) return empty(401);

  let parsed;
  try {
    parsed = JSON.parse(new TextDecoder('utf-8', {fatal: true}).decode(raw));
  } catch {
    return empty(400);
  }
  if (parsed?.destination !== botId) return empty(403);
  if (!Array.isArray(parsed.events)) return empty(400);
  if (!parsed.events.length) return empty(200);

  const signingKey = await key(env.GAS_WORKER_SECRET, 'sign');
  const audience = production ? 'production.' : '';
  const receipt = relay(raw, env.GAS_WORKER_URL, signingKey, audience, forward, 12000);

  if (ctx?.waitUntil) {
    const ids = new Set();
    for (const event of parsed.events) {
      if (event?.source?.type === 'user' && /^[A-Za-z0-9_-]{1,80}$/.test(event.webhookEventId || '')) {
        ids.add(event.webhookEventId);
        if (ids.size === 20) break;
      }
    }
    if (ids.size) {
      const wakeup = utf8.encode(JSON.stringify({
        kind: 'process_direct_receipts', destination: botId, eventIds: [...ids],
      }));
      ctx.waitUntil(receipt.then(stored =>
        stored && relay(wakeup, env.GAS_WORKER_URL, signingKey, audience, forward, 15000)));
    }
  }
  return empty(await receipt ? 200 : 503);
}

async function relay(raw, gasUrl, signingKey, audience, forward, timeout) {
  try {
    const timestamp = String(Math.floor(Date.now() / 1000));
    const payload = base64(raw);
    const proof = await crypto.subtle.sign('HMAC', signingKey, utf8.encode(audience + timestamp + '.' + payload));
    const signal = AbortSignal.timeout(timeout);
    let response = await forward(gasUrl, {method: 'POST', redirect: 'manual', signal,
      headers: {'content-type': 'application/json'}, body: JSON.stringify({timestamp, payload,
        signature: base64(new Uint8Array(proof))})});
    if (response.status === 302 || response.status === 303) {
      const location = new URL(response.headers.get('location'));
      if (location.origin !== 'https://script.googleusercontent.com') return false;
      response = await forward(location.href, {method: 'GET', redirect: 'manual', signal});
    }
    if (!response.ok) return false;
    if ((response.headers.get('content-type') || '').startsWith('text/html')) {
      return /<title>LINE_RECEIPT_COMMITTED_V1<\/title>/i.test(await response.text());
    }
    return (await response.json())?.ok === true;
  } catch {
    return false;
  }
}

export default {fetch: (request, env, ctx) => handle(request, env, fetch, ctx)};
