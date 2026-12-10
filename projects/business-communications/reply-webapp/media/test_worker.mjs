import assert from 'node:assert/strict';
import test from 'node:test';
import worker from './worker.mjs';

const secret = 'a'.repeat(40);
const url = 'https://example.invalid/attachment/10000000-0000-4000-8000-000000000001';

function fixture() {
  const objects = new Map();
  const get = async key => objects.get(key);
  return {objects, env:{MEDIA_UPLOAD_SECRET:secret, REPLY_MEDIA:{head:get,get,
    async put(key, bytes, options) {
      if (objects.has(key) && options.onlyIf.etagDoesNotMatch === '*') return null;
      const object = {body:bytes, size:bytes.byteLength, customMetadata:options.customMetadata,
        writeHttpMetadata(headers) {
          headers.set('Content-Type',options.httpMetadata.contentType);
          headers.set('Content-Disposition',options.httpMetadata.contentDisposition);
        }};
      objects.set(key,object);
      return object;
    }
  }}};
}

function put(body, type, authorization = secret) {
  return new Request(url,{method:'PUT',headers:{Authorization:'Bearer ' + authorization,
    'X-File-Name':encodeURIComponent('資料.pdf'),'Content-Type':type},body});
}

test('認証済みアップロード、重複防止、ファイルのダウンロード', async () => {
  const {env} = fixture();
  assert.equal((await worker.fetch(put('document','application/octet-stream','wrong'),env)).status,401);
  assert.equal((await worker.fetch(put('document','application/octet-stream'),env)).status,201);
  assert.equal((await worker.fetch(put('replacement','application/octet-stream'),env)).status,409);
  const response = await worker.fetch(new Request(url),env);
  assert.ok(response.headers.get('Content-Disposition').startsWith("attachment; filename*=UTF-8''"));
  assert.equal(response.headers.get('Cache-Control'),'no-store');
  assert.equal(await response.text(),'document');
});

test('JPEGはインライン配信し、期限切れや規格外の添付を拒否する', async () => {
  const {env,objects} = fixture();
  assert.equal((await worker.fetch(put('not a jpeg','image/jpeg'),env)).status,415);
  assert.equal((await worker.fetch(put(new Uint8Array(900001),'image/jpeg'),env)).status,413);
  assert.equal((await worker.fetch(put(Uint8Array.of(255,216,255,217),'image/jpeg'),env)).status,201);
  const head = await worker.fetch(new Request(url,{method:'HEAD'}),env);
  assert.equal(head.headers.get('Content-Type'),'image/jpeg');
  assert.ok(head.headers.get('Content-Disposition').startsWith('inline'));
  assert.equal(await head.text(),'');
  objects.values().next().value.customMetadata.expires = String(Date.now() - 1);
  assert.equal((await worker.fetch(new Request(url),env)).status,404);
});
