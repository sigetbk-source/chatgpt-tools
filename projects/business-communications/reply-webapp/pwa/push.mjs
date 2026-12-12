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
  try {
    return await fetch(url.href, {
      method: 'POST',
      redirect: 'error',
      headers: {
        Authorization: authorization,
        'Content-Encoding': 'aes128gcm',
        'Content-Type': 'application/octet-stream',
        TTL: '300',
      },
      body,
    });
  } catch (cause) {
    throw new PushDeliveryError('通知サービスへの接続に失敗しました（PUSH_CONNECT）。', cause);
  }
}
