import assert from 'node:assert/strict';
import {createHmac} from 'node:crypto';
import worker, {handle} from './worker.mjs';

const env = {
  LINE_TEST_CHANNEL_SECRET: 'fake-line-channel-secret',
  LINE_TEST_BOT_ID: 'fake-bot',
  GAS_WORKER_SECRET: 'mock-worker-key'.repeat(3),
  GAS_WORKER_URL: 'https://script.google.com/macros/s/test/exec',
};
const signature = (key, payload) => createHmac('sha256', key).update(payload).digest('base64');
const raw = '{ "destination": "fake-bot", "events": [{"webhookEventId":"test-event","message":"日本語"}] }';
const makeRequest = (body, proof = signature(env.LINE_TEST_CHANNEL_SECRET, body)) => new Request(
  'https://test.example/line/webhook', {method: 'POST', headers: {'X-Line-Signature': proof}, body});

const calls = [];
const store = async (url, options) => {
  calls.push([url, options]);
  if (url === env.GAS_WORKER_URL) return new Response(null, {status: 302,
    headers: {location: 'https://script.googleusercontent.com/macros/echo?sample=1'}});
  return Response.json({ok: true});
};

const health = new Request('https://test.example/healthz');
assert.equal((await handle(health, env, store)).status, 200);
assert.equal((await handle(health, {...env, GAS_WORKER_SECRET: ''}, store)).status, 503);

assert.equal((await handle(makeRequest(raw, signature('wrong', raw)), env, store)).status, 401);
assert.equal((await handle(makeRequest(raw.replace('fake-bot', 'other')), env, store)).status, 403);
assert.equal((await handle(makeRequest('{'), env, store)).status, 400);
assert.equal((await handle(makeRequest('x'.repeat(513 * 1024)), env, store)).status, 413);
assert.equal((await worker.fetch(makeRequest('{"destination":"fake-bot","events":[]}'), env, {})).status, 200);
assert.equal(calls.length, 0);
assert.equal((await handle(makeRequest(raw), env, store)).status, 200);
assert.equal(calls.length, 2);
const posted = JSON.parse(calls[0][1].body);
assert.equal(Buffer.from(posted.payload, 'base64').toString(), raw);
assert.equal(posted.signature, signature(env.GAS_WORKER_SECRET, posted.timestamp + '.' + posted.payload));
assert.equal(calls[1][1].body, undefined);
assert.equal((await handle(makeRequest(raw), env, async () => Response.json({ok: false}))).status, 503);
assert.equal((await handle(makeRequest(raw), env,
  async () => new Response(null, {status: 302, headers: {location: 'https://other.example/'}}))).status, 503);
const {LINE_TEST_CHANNEL_SECRET: testSecret, LINE_TEST_BOT_ID: testBot, ...baseEnv} = env;
const productionEnv = {
  ...baseEnv,
  RECEIVER_ENVIRONMENT: 'production',
  LINE_PRODUCTION_CHANNEL_SECRET: 'synthetic-production-channel',
  LINE_PRODUCTION_BOT_ID: 'production-bot',
};
const productionRaw = raw.replace(testBot, productionEnv.LINE_PRODUCTION_BOT_ID);
const productionRequest = (body, secret = productionEnv.LINE_PRODUCTION_CHANNEL_SECRET) =>
  makeRequest(body, signature(secret, body));
assert.equal((await handle(health, {...env, RECEIVER_ENVIRONMENT: 'production'})).status, 503);
assert.equal((await handle(health, {...productionEnv, LINE_TEST_CHANNEL_SECRET: testSecret})).status, 503);
assert.equal((await handle(health, productionEnv)).status, 200);
assert.equal((await handle(productionRequest(productionRaw, testSecret), productionEnv)).status, 401);
assert.equal((await handle(productionRequest(raw), productionEnv)).status, 403);
assert.equal((await handle(productionRequest(productionRaw), productionEnv, async (url, options) => {
  const envelope = JSON.parse(options.body);
  assert.equal(url, productionEnv.GAS_WORKER_URL);
  assert.equal(envelope.signature,
    signature(productionEnv.GAS_WORKER_SECRET, 'production.' + envelope.timestamp + '.' + envelope.payload));
  return Response.json({ok: true});
})).status, 200);
const directPayload = JSON.stringify({destination: productionEnv.LINE_PRODUCTION_BOT_ID, events: [
  {webhookEventId: 'direct-event', source: {type: 'user'}},
  {webhookEventId: 'group-event', source: {type: 'group'}},
  {webhookEventId: 'direct-event', source: {type: 'user'}},
]});
const background = [];
let release;
let markStarted;
const started = new Promise(resolve => { markStarted = resolve; });
let receivedWakeup;
const saved = await handle(productionRequest(directPayload), productionEnv, async (_url, options) => {
  const proof = JSON.parse(options.body);
  assert.equal(proof.signature, signature(productionEnv.GAS_WORKER_SECRET, 'production.' + proof.timestamp + '.' + proof.payload));
  const content = JSON.parse(Buffer.from(proof.payload, 'base64').toString());
  if (!content.kind) return Response.json({ok: true});
  receivedWakeup = content;
  return new Promise(resolve => { release = resolve; markStarted(); });
}, {waitUntil(task) { background.push(task); }});
assert.equal(saved.status, 200);
assert.equal(background.length, 1);
await Promise.race([started, background[0]]);
assert.equal(typeof release, 'function');
assert.deepEqual(receivedWakeup, {
  kind: 'process_direct_receipts', destination: productionEnv.LINE_PRODUCTION_BOT_ID, eventIds: ['direct-event'],
});
release(Response.json({ok: false}));
assert.equal(await background[0], false);
const rejectedBackground = [];
let rejectedCalls = 0;
assert.equal((await handle(productionRequest(directPayload), productionEnv, async () => {
  rejectedCalls++;
  return new Response('<title>Sign in</title>', {headers: {'content-type': 'text/html'}});
}, {waitUntil(task) { rejectedBackground.push(task); }})).status, 503);
assert.equal(await rejectedBackground[0], false);
assert.equal(rejectedCalls, 1);

let finishReceipt;
let requestCount = 0;
const retainedTasks = [];
const responsePromise = handle(productionRequest(directPayload), productionEnv, async () => {
  requestCount++;
  if (requestCount === 1) return new Promise(resolve => { finishReceipt = resolve; });
  return Response.json({ok: true});
}, {waitUntil(task) { retainedTasks.push(task); }});
const readyDeadline = Date.now() + 1500;
while ((!finishReceipt || !retainedTasks.length) && Date.now() < readyDeadline) {
  await new Promise(resolve => setImmediate(resolve));
}
assert.equal(retainedTasks.length, 1, 'retain the save even before the client receives its response');
assert.equal(typeof finishReceipt, 'function');
assert.equal(requestCount, 1);
finishReceipt(new Response('<html><head><title>LINE_RECEIPT_COMMITTED_V1</title></head></html>',
  {headers: {'content-type': 'text/html; charset=utf-8'}}));
assert.equal((await responsePromise).status, 200);
assert.equal(await retainedTasks[0], true);
assert.equal(requestCount, 2);
const limitedIds = Array.from({length: 21}, (_, index) => 'direct-' + (index + 1));
const limitedPayload = JSON.stringify({destination: productionEnv.LINE_PRODUCTION_BOT_ID, events: [
  {webhookEventId: 'invalid id', source: {type: 'user'}},
  ...limitedIds.map(webhookEventId => ({webhookEventId, source: {type: 'user'}})),
]});
const limitedRequests = [];
const limitedTasks = [];
const captureRequests = async (_url, options) => {
  const proof = JSON.parse(options.body);
  limitedRequests.push(JSON.parse(Buffer.from(proof.payload, 'base64').toString()));
  return Response.json({ok: true});
};
assert.equal((await handle(productionRequest(limitedPayload), productionEnv, captureRequests,
  {waitUntil(task) { limitedTasks.push(task); }})).status, 200);
await Promise.all(limitedTasks);
assert.deepEqual(limitedRequests[0], JSON.parse(limitedPayload));
assert.deepEqual(limitedRequests[1].eventIds, limitedIds.slice(0, 20));
assert.equal(limitedRequests.length, 2);
limitedRequests.length = 0;
assert.equal((await handle(productionRequest(limitedPayload), productionEnv, captureRequests)).status, 200);
assert.deepEqual(limitedRequests, [JSON.parse(limitedPayload)]);

// Opt in to verify the configured timeout with a real clock.
if (process.env.LINE_RECEIVER_CHECK_TIMEOUT === '1') {
  const tasks = [];
  let started;
  let aborted;
  let requests = 0;
  const response = await handle(productionRequest(directPayload), productionEnv, async (_url, options) => {
    requests++;
    const envelope = JSON.parse(options.body);
    const content = JSON.parse(Buffer.from(envelope.payload, 'base64').toString());
    if (!content.kind) return Response.json({ok: true});
    started = performance.now();
    return new Promise((_, reject) => {
      options.signal.addEventListener('abort', () => {
        aborted = performance.now();
        reject(options.signal.reason);
      }, {once: true});
    });
  }, {waitUntil(task) { tasks.push(task); }});
  assert.equal(response.status, 200);
  assert.equal(tasks.length, 1);
  // AbortSignal's internal timer does not keep the Node process alive.
  const guard = setTimeout(() => {}, 25000);
  try {
    assert.equal(await Promise.race([
      tasks[0],
      new Promise(resolve => setTimeout(() => resolve('deadline exceeded'), 21000).unref()),
    ]), false);
  } finally {
    clearTimeout(guard);
  }
  const elapsed = aborted - started;
  assert.ok(elapsed >= 14500 && elapsed < 19000, `unexpected wakeup timeout: ${elapsed} ms`);
  assert.equal(requests, 2, 'timeout does not cause a second wakeup');
  console.log(`Worker wakeup timeout: ${(elapsed / 1000).toFixed(3)} s, LINE response: ${response.status}`);
}

console.log('Edge relay tests passed');
