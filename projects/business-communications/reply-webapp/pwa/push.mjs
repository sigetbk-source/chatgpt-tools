import { connect } from "cloudflare:sockets";

const pushEncoder = new TextEncoder();
const pushCurve = { namedCurve: 'P-256' };

function pushBase64(bytes) {
  return btoa(String.fromCharCode(...new Uint8Array(bytes)))
    .replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function pushDecode(value) {
  if (typeof value !== 'string' || !/^[A-Za-z0-9_+\/-]{1,88}={0,2}$/.test(value)) throw new TypeError('Invalid push key');
  const decoded = atob(value.replace(/-/g, '+').replace(/_/g, '/'));
  return Uint8Array.from(decoded, char => char.charCodeAt(0));
}

function pushJoin(...parts) {
  const bytes = new Uint8Array(parts.reduce((sum, part) => sum + part.length, 0));
  let offset = 0;
  for (const part of parts) {
    bytes.set(part, offset);
    offset += part.length;
  }
  return bytes;
}

export function pushEndpoint(value) {
  const url = new URL(value);
  const allowed = url.hostname === 'fcm.googleapis.com' ||
    ['push.apple.com', 'push.services.mozilla.com', 'notify.windows.com'].some(
      domain => url.hostname === domain || url.hostname.endsWith('.' + domain)
    );
  if (!allowed || url.protocol !== 'https:' || url.port || url.username || url.password || url.hash) {
    throw new TypeError('Unsupported push endpoint');
  }
  return url;
}

async function pushHkdf(material, salt, info, length) {
  const key = await crypto.subtle.importKey('raw', material, 'HKDF', false, ['deriveBits']);
  return new Uint8Array(await crypto.subtle.deriveBits({ name: 'HKDF', hash: 'SHA-256', salt, info }, key, length * 8));
}

export async function makeVapid() {
  const pair = await crypto.subtle.generateKey({ name: 'ECDSA', ...pushCurve }, true, ['sign', 'verify']);
  return {
    key: pushBase64(await crypto.subtle.exportKey('raw', pair.publicKey)),
    privateKey: await crypto.subtle.exportKey('jwk', pair.privateKey),
  };
}

async function pushAuthorization(vapid, audience, subject) {
  const header = pushBase64(pushEncoder.encode(JSON.stringify({ typ: 'JWT', alg: 'ES256' })));
  const claims = pushBase64(pushEncoder.encode(JSON.stringify({
    aud: audience,
    exp: Math.floor(Date.now() / 1000) + 3600,
    sub: subject,
  })));
  const unsigned = header + '.' + claims;
  const key = await crypto.subtle.importKey('jwk', vapid.privateKey, { name: 'ECDSA', ...pushCurve }, false, ['sign']);
  const signature = await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, key, pushEncoder.encode(unsigned));
  return 'vapid t=' + unsigned + '.' + pushBase64(signature) + ', k=' + vapid.key;
}

async function pushEncrypt(keys, content) {
  const publicKey = pushDecode(keys.p256dh);
  const auth = pushDecode(keys.auth);
  if (publicKey.length !== 65 || publicKey[0] !== 4 || auth.length !== 16) throw new TypeError('Invalid push keys');

  const pair = await crypto.subtle.generateKey({ name: 'ECDH', ...pushCurve }, true, ['deriveBits']);
  const senderPublicKey = new Uint8Array(await crypto.subtle.exportKey('raw', pair.publicKey));
  const recipient = await crypto.subtle.importKey('raw', publicKey, { name: 'ECDH', ...pushCurve }, false, []);
  const shared = await crypto.subtle.deriveBits({ name: 'ECDH', public: recipient }, pair.privateKey, 256);
  const info = pushJoin(pushEncoder.encode('WebPush: info\0'), publicKey, senderPublicKey);
  const material = await pushHkdf(shared, auth, info, 32);
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const keyBytes = await pushHkdf(material, salt, pushEncoder.encode('Content-Encoding: aes128gcm\0'), 16);
  const nonce = await pushHkdf(material, salt, pushEncoder.encode('Content-Encoding: nonce\0'), 12);
  const key = await crypto.subtle.importKey('raw', keyBytes, 'AES-GCM', false, ['encrypt']);

  // RFC 8188 header: 16-byte salt, 4-byte record size, then the sender key.
  const header = pushJoin(salt, Uint8Array.of(0, 0, 16, 0, senderPublicKey.length), senderPublicKey);
  const cleartext = pushJoin(content, Uint8Array.of(2));
  const encrypted = await crypto.subtle.encrypt({ name: 'AES-GCM', iv: nonce }, key, cleartext);
  return pushJoin(header, new Uint8Array(encrypted));
}

export class PushDeliveryError extends Error {
  constructor(message, cause) {
    super(message, {cause});
  }
}

async function sendSocketPush(url, headers, body) {
  // Send once over TLS to the validated Web Push endpoint.
  const socket = connect({hostname: url.hostname, port: 443}, {secureTransport: 'on'});
  void socket.closed.catch(() => {});
  const request = [
    'POST ' + url.pathname + url.search + ' HTTP/1.1',
    'Host: ' + url.host,
    'Connection: close',
    'Content-Length: ' + body.length,
    ...Object.entries(headers).map(([name, value]) => name + ': ' + value),
    '', '',
  ].join('\r\n');
  let timeout;
  try {
    const deadline = new Promise((_, reject) => {
      timeout = setTimeout(() => reject(new Error('Web Push timed out')), 12000);
    });
    return await Promise.race([deadline, exchangeSocketPush(socket, request, body)]);
  } finally {
    clearTimeout(timeout);
    void socket.close().catch(() => {});
  }
}

async function exchangeSocketPush(socket, request, body) {
  await socket.opened;
  const writer = socket.writable.getWriter();
  try {
    await writer.write(pushJoin(pushEncoder.encode(request), body));
  } finally {
    writer.releaseLock();
  }

  const reader = socket.readable.getReader();
  const decoder = new TextDecoder();
  let header = '';
  try {
    while (true) {
      const {value, done} = await reader.read();
      if (done) throw new Error('Web Push closed without a response');
      header += decoder.decode(value, {stream:true});
      let end;
      while ((end = header.indexOf('\r\n\r\n')) !== -1) {
        const status = Number(/^HTTP\/1\.[01] ([1-5][0-9]{2})(?: |\r)/.exec(header)?.[1]);
        if (!status) throw new Error('Invalid Web Push response');
        if (status >= 200) return new Response(null, {status});
        header = header.slice(end + 4);
      }
      if (header.length > 16384) throw new Error('Web Push response headers too large');
    }
  } finally {
    reader.releaseLock();
  }
}

export async function sendPush(vapid, subscription, payload, subject) {
  const url = pushEndpoint(subscription.endpoint);
  const content = pushEncoder.encode(JSON.stringify(payload));
  if (content.length > 3993) throw new RangeError('Push payload is too large');

  let authorization, body;
  try {
    [authorization, body] = await Promise.all([
      pushAuthorization(vapid, url.origin, subject),
      pushEncrypt(subscription.keys, content),
    ]);
  } catch (cause) {
    throw new PushDeliveryError('通知の暗号化または署名に失敗しました（PUSH_CRYPTO）。', cause);
  }
  const headers = {
    Authorization: authorization,
    'Content-Encoding': 'aes128gcm',
    'Content-Type': 'application/octet-stream',
    TTL: '300',
  };
  try {
    if (url.hostname === 'fcm.googleapis.com' || url.hostname === 'push.apple.com' || url.hostname.endsWith('.push.apple.com')) {
      return await sendSocketPush(url, headers, body);
    }
    return await fetch(url.href, {method:'POST', redirect:'error', headers, body});
  } catch (cause) {
    throw new PushDeliveryError('通知サービスへの接続に失敗しました（PUSH_CONNECT）。', cause);
  }
}
