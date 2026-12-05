// Run alongside Code.gs in JavaScriptCore with mock Google and LINE services.
const rows = [];
let lastAppendSheet;
let filesWritten = 0;
let attachmentDownloads = 0;
let responseCode = 200;
let failCommit = false;
let locked = false;
const folderContents = new Map();

function check(condition, detail) {
  if (!condition) throw new Error(detail);
}

function iterator(items) {
  return {hasNext: () => items.length > 0, next: () => items.shift()};
}

function mockFolder(path) {
  if (!folderContents.has(path)) folderContents.set(path, new Map());
  const contents = folderContents.get(path);
  return {
    getName: () => path === 'root' ? '業務連絡管理（テスト専用）' :
      path === 'production-root' ? '業務連絡管理（本番専用）' : path.split('/').pop(),
    getSharingAccess: () => 'private',
    getFoldersByName: name => iterator(folderContents.has(path + '/' + name) ? [mockFolder(path + '/' + name)] : []),
    createFolder: name => mockFolder(path + '/' + name),
    getFilesByName: name => iterator(contents.has(name) ? [contents.get(name)] : []),
    createFile: (blob, text) => {
      const name = typeof blob === 'string' ? blob : blob.name;
      check(!contents.has(name), 'overwrote existing file');
      const id = 'file-' + (++filesWritten);
      const file = {getId: () => id, getUrl: () => 'https://example.test/' + id, getSharingAccess: () => 'private',
        getBlob: () => ({getDataAsString: () => text}), setContent: value => { text = value; }};
      contents.set(name, file);
      return file;
    },
  };
}

const config = {ENVIRONMENT: 'test', TEST_ROOT_ID: 'root', TEST_BOT_ID: 'test-bot',
  WORKER_SECRET: 'synthetic'.repeat(5), TEST_SHEET_ID: 'sheet', ARCHIVE_ID: 'archive',
  ATTACHMENTS_ID: 'attachments', LINE_TEST_ACCESS_TOKEN: 'mock'};
const MimeType = {PLAIN_TEXT: 'text/plain'};
const DriveApp = {getFolderById: mockFolder, Access: {PRIVATE: 'private'}, getFileById: id =>
  [...folderContents.values()].flatMap(folder => [...folder.values()]).find(file => file.getId() === id)};
const HtmlService = {createHtmlOutput: body => ({setTitle: title =>
  ({ok: body === 'LINE_RECEIPT_COMMITTED_V1' && title === body})})};
const ContentService = {createTextOutput: value => ({setMimeType: () => JSON.parse(value)}), MimeType: {JSON: 'json'}};
let activeProperties = config;
const Utilities = {
  formatDate: () => '2026-11', Charset: {UTF_8: 'UTF-8'},
  base64Encode: value => value, computeHmacSha256Signature: input => (input.startsWith('production.') ? 'p' : 'a').repeat(44),
  base64Decode: value => value, newBlob: value => ({getDataAsString: () => value, getBytes: () => value}),
};
const PropertiesService = {getScriptProperties: () => ({getProperties: () => activeProperties})};
const LockService = {getScriptLock: () => ({
  tryLock: () => { check(!locked, 'nested lock'); locked = true; return true; },
  releaseLock: () => { locked = false; },
})};
let profileFetch;
const UrlFetchApp = {fetch: (url, options) => {
  if (url.startsWith('https://api.line.me/v2/bot/profile/')) return profileFetch(url, options);
  check(!locked, 'LINE content fetch blocked the ledger lock');
  attachmentDownloads++;
  return {getResponseCode: () => responseCode, getBlob: () => ({getContentType: () => 'application/pdf',
    setName: name => ({name})})};
}};
const Sheets = {Spreadsheets: {Values: {
  get: (_, range, options = {}) => {
    const rendered = row => row.map(value => typeof value !== 'number' || options.valueRenderOption === 'UNFORMATTED_VALUE'
      ? value : String(value));
    if (range.endsWith('A2:A')) return {values: rows.map(row => [row[0]])};
    if (range.endsWith('D2:D')) return {values: rows.map(row => [row[COL['受信日時']]])};
    if (range.endsWith('P2:P')) return {values: rows.map(row => [row[COL['保存状態']]])};
    if (range.endsWith('A1:' + INBOX_LAST_COLUMN)) return {values: [HEADERS, ...rows.map(rendered)]};
    if (range.endsWith('A2:' + INBOX_LAST_COLUMN)) return {values: rows.map(rendered)};
    const number = Number(range.split('!A')[1].split(':')[0]);
    return {values: [rendered(rows[number - 2])]};
  },
  append: (body, sheetId, range, options) => {
    lastAppendSheet = sheetId;
    check(locked && options.valueInputOption === 'RAW', 'ledger writes must use lock and RAW');
    rows.push(...body.values.map(row => row.slice()));
  },
  update: (body, _, range, options) => {
    check(locked && options.valueInputOption === 'RAW', 'ledger writes must use lock and RAW');
    const number = Number(range.split('!A')[1]);
    if (failCommit && body.values[0][COL['保存状態']] === '保存済み') throw new Error('mock sheet outage');
    rows[number - 2] = body.values[0].slice();
  },
  batchUpdate: ({valueInputOption, data}) => {
    check(locked && valueInputOption === 'RAW', 'routing backfill must use lock and RAW');
    data.forEach(({range, values}) => {
      const number = Number(range.match(/!AB(\d+):/)[1]);
      rows[number - 2].splice(LEGACY_HEADERS.length, 4, ...values[0]);
    });
  },
}}};

const now = new Date();
const textEvent = {webhookEventId: 'event1', type: 'message', timestamp: 1700000000000,
  replyToken: 'mock-token', source: {type: 'group', groupId: 'group'}, message: {type: 'text', text: '=1+2'}};
const fileEvent = {webhookEventId: 'event2', type: 'message', message: {type: 'file', id: '1234', fileName: 'same.pdf'}};
const secondFile = {webhookEventId: 'event3', type: 'message', message: {type: 'file', id: '1235', fileName: 'same.pdf'}};
const unknown = {webhookEventId: 'event4', type: 'unknown'};
const sample = [textEvent, fileEvent, secondFile, unknown].map(event => eventRow_(event, now));

const groupId = 'C' + 'a'.repeat(32);
const ownerId = 'U' + 'b'.repeat(32);
const forwarding = {TEST_FORWARD_GROUP_ID: groupId, TEST_FORWARD_OWNER_ID: ownerId};
const received = source => eventRow_({...textEvent, source}, now, forwarding);
check(validInboxHeader_(HEADERS) && validInboxHeader_([...LEGACY_HEADERS, '', '', '', '']) &&
  !validInboxHeader_([...LEGACY_HEADERS, '既存の別用途', '', '', '']), 'append-only schema migration');
check(received({type: 'user', userId: ownerId})[COL['受信経路詳細']] === '公式直接', 'direct receipt');
check(received({type: 'group', groupId: 'other', userId: ownerId})[COL['受信経路詳細']] === '一般グループ', 'generic group');
check(received({type: 'group', groupId})[COL['転送受付']] === '未認可', 'missing author must not authorize');
check(received({type: 'group', groupId, userId: 'someone-else'})[COL['転送受付']] === '未認可', 'unverified group member');
const forwarded = received({type: 'group', groupId, userId: ownerId});
check(forwarded[COL['受信経路詳細']] === '専用グループ転送' && forwarded[COL['転送受付']] === '認可済み' &&
  forwarded[COL['LINE送信元種別']] === 'group' && forwarded[COL['LINEグループID']] === groupId &&
  forwarded[COL['送信者ID']] === ownerId && forwarded[COL['LINE発生日時']] === new Date(textEvent.timestamp).toISOString() &&
  forwarded[COL['受信日時']] === now.toISOString(), 'forwarding metadata preserves webhook and receipt facts');

check(sample[0][COL['本文']] === '=1+2' && sample[0][COL['送信者ID']] === '' &&
  sample[0][COL['会話ID']] === 'group', 'normalization');
check(!sample[0][COL['原文保存待ち']].includes('mock-token'), 'temporary token in persisted event');
withLock_(() => appendEvents_('sheet', [...sample, sample[0]]));
withLock_(() => appendEvents_('sheet', sample));
check(rows.length === 4, 'duplicate event');

responseCode = 202;
processTestInbox();
check(rows[0][COL['保存状態']] === '保存済み' && rows[1][COL['保存状態']] === '再試行待ち' &&
  rows[3][COL['保存状態']] === '保存済み', 'batch processing or retry');
check(attachmentDownloads === 2 && filesWritten === 4, 'initial file/archive counts');
rows[1][COL['次回試行時刻']] = 0;
rows[2][COL['次回試行時刻']] = 0;
responseCode = 200;
failCommit = true;
try { processTestInbox(); } catch (error) { check(error.message === 'mock sheet outage', 'unexpected worker error'); }
check(filesWritten === 5 && rows[1][COL['処理リース']] > Date.now(), 'crash after file creation');
check(withLock_(() => claimInbox_('sheet', Date.now())).row[0] === 'event3', 'leased row claimed twice');
rows[1][COL['処理リース']] = 0;
rows[2][COL['処理リース']] = 0;
failCommit = false;
processTestInbox();
check(filesWritten === 6 && rows[1][COL['保存状態']] === '保存済み' && rows[2][COL['保存状態']] === '保存済み',
  'recovery or same-name files');
check(rows[1][COL['DriveファイルID']] !== rows[2][COL['DriveファイルID']], 'same-name file ID collision');
check(validEnvelope_({timestamp: String(Math.floor(Date.now() / 1000)), payload: 'abc', signature: 'a'.repeat(44)}, 'key', Date.now()),
  'fresh worker signature');
check(!validEnvelope_({timestamp: '1000000000', payload: 'abc', signature: 'a'.repeat(44)}, 'key', Date.now()), 'stale worker signature');
check(!validEnvelope_({timestamp: String(Math.floor(Date.now() / 1000)), payload: 'abc', signature: 'b'.repeat(44)}, 'key', Date.now()),
  'incorrect worker signature');
const nonce = '1'.repeat(32);
const probe = {kind: 'receiver_health', timestamp: String(Math.floor(Date.now() / 1000)), signature: 'a'.repeat(44),
  payload: JSON.stringify({kind: 'receiver_health', nonce})};
const healthConfig = receiverSettings_({...config, RECEIVER_HEALTH_SECRET: 'health-key'.repeat(4)});
check(!receiverHealth_(config, probe).ok &&
  !receiverHealth_({...healthConfig, RECEIVER_HEALTH_SECRET: config.WORKER_SECRET}, probe).ok &&
  !receiverHealth_(healthConfig, {...probe, signature: 'b'.repeat(44)}).ok, 'require independent probe authorization');
const healthy = receiverHealth_(healthConfig, probe);
check(healthy.ok && healthy.nonce === nonce && healthy.pending === 0 && rows.length === 4, 'probe writes outside inbox');
const nextNonce = '2'.repeat(32);
rows[1][COL['保存状態']] = '再試行待ち';
rows[1][COL['受信日時']] = new Date(Date.now() - 3600000).toISOString();
const backlog = receiverHealth_(healthConfig, {...probe, payload: JSON.stringify({kind: 'receiver_health', nonce: nextNonce})});
check(backlog.ok && backlog.nonce === nextNonce && backlog.pending === 1 && backlog.oldestPendingSeconds >= 3600 &&
  rows.length === 4 && filesWritten === 7, 'probe uses one isolated marker and measures backlog');
Object.assign(config, forwarding);
rows[0].splice(LEGACY_HEADERS.length);
const oldColumns = JSON.stringify(rows[0]);
check(backfillTestInboxRouting() === 1 && backfillTestInboxRouting() === 0, 'routing migration must be idempotent');
check(JSON.stringify(rows[0].slice(0, LEGACY_HEADERS.length)) === oldColumns &&
  rows[0][COL['受信経路詳細']] === '一般グループ', 'migration reconstructed source without changing original columns');
const authorizedPhoto = eventRow_({webhookEventId: 'test-image', type: 'message', timestamp: now.getTime(),
  source: {type: 'group', userId: ownerId, groupId}, message: {type: 'image', id: '8765'}}, now, config);
authorizedPhoto[COL['原文ファイルID']] = 'archive-test-image';
rows.push(authorizedPhoto);
const beforeSave = buildTestOcrInbox_(rows, config);
check(beforeSave.entries.length === 1 && beforeSave.entries[0].attachment_path === null, 'pending image in test OCR snapshot');
authorizedPhoto[COL['保存状態']] = '保存済み';
authorizedPhoto[COL['DriveファイルID']] = 'image-drive-id';
check(publishTestOcrInbox() === 1 && publishTestOcrInbox() === 1 && filesWritten === 8, 'one scoped test snapshot');
const published = JSON.parse(DriveApp.getFolderById('root').getFilesByName(OCR_INBOX_FILE).next().getBlob().getDataAsString());
check(published.entries[0].attachment_path.join('/') === '受信ファイル/2026-11/test-image_image' &&
  !('原文保存待ち' in published.entries[0].record), 'scoped attachment path and minimal manifest');
const productionConfig = {
  ENVIRONMENT: 'production', PRODUCTION_ROOT_ID: 'production-root', PRODUCTION_SHEET_ID: 'production-sheet',
  PRODUCTION_BOT_ID: 'production-bot', WORKER_SECRET: config.WORKER_SECRET,
  ARCHIVE_ID: 'production-archive', ATTACHMENTS_ID: 'production-attachments',
};
const productionEnvelope = {
  timestamp: probe.timestamp, signature: 'p'.repeat(44), payload: JSON.stringify({
    destination: 'production-bot',
    events: [{...textEvent, webhookEventId: 'production-message', source: {type: 'user', userId: ownerId}}],
  }),
};
const post = envelope => doPost({postData: {contents: JSON.stringify(envelope)}}).ok;
const size = rows.length;
check(!post(productionEnvelope), 'test receiver accepted production forwarding');
activeProperties = productionConfig;
check(!post(productionEnvelope), 'production receiver started before storage setup');
productionConfig.PRODUCTION_STORAGE_BINDING = JSON.stringify(
  ['production-root', 'production-sheet', 'production-archive', 'production-attachments']);
activeProperties = {...productionConfig, TEST_ROOT_ID: 'root'};
check(!post(productionEnvelope), 'production receiver accepted mixed settings');
activeProperties = {...productionConfig, PRODUCTION_SHEET_ID: 'sheet'};
check(!post(productionEnvelope), 'production receiver accepted reassigned sheet');
activeProperties = productionConfig;
check(!post({...productionEnvelope, signature: 'a'.repeat(44)}) && rows.length === size,
  'production receiver accepted legacy test signature');
check(post(productionEnvelope) && post(productionEnvelope) && rows.length === size + 1 &&
  lastAppendSheet === 'production-sheet' && rows[size][COL['環境']] === 'production' && rows[size][COL['受信経路詳細']] === '公式直接',
  'production webhook tagging and deduplication');
try {
  processTestInbox();
  throw new Error('test entry point ran in production');
} catch (error) {
  check(error.message === 'receiver_environment_mismatch', error.message);
}
let profileCalls = 0;
productionConfig.LINE_PRODUCTION_ACCESS_TOKEN = 'mock-production';
profileFetch = (url, options) => {
  check(!locked && url === 'https://api.line.me/v2/bot/profile/' + ownerId &&
    options.headers.Authorization === 'Bearer mock-production', 'scoped profile request');
  profileCalls++;
  return {getResponseCode: () => 200,
    getContentText: () => JSON.stringify({userId: ownerId, displayName: '=テスト表示名'})};
};
const wakeup = {...productionEnvelope, payload: JSON.stringify({
  kind: 'process_direct_receipts', destination: 'production-bot', eventIds: ['production-message'],
})};
const later = eventRow_({...textEvent, webhookEventId: 'production-unrelated',
  source: {type: 'user', userId: ownerId}}, now, productionConfig);
rows.push(later);
check(!post({...wakeup, signature: 'a'.repeat(44)}) && profileCalls === 0, 'unsigned background request');
check(post(wakeup) && post(wakeup) && rows[size + 1][COL['保存状態']] === '受信済み' && !rows[size + 1][COL['表示名']],
  'background processing is scoped to the acknowledged event and is safe to repeat');
rows.pop();
check(profileCalls === 1 && rows[size][COL['表示名']] === '=テスト表示名' &&
  rows[size][COL['保存状態']] === '保存済み', 'direct display name and archive saved');
check(lineDisplayName_(forwarded, 'mock-production') === '' && profileCalls === 1,
  'forwarder profile must not be looked up');
const unavailable = eventRow_({...textEvent, webhookEventId: 'production-profile-unavailable',
  source: {type: 'user', userId: ownerId}}, now, productionConfig);
rows.push(unavailable);
const warnings = [];
const console = {warn: (...args) => warnings.push(args)};
profileFetch = () => { throw new Error('mock profile outage'); };
processProductionInbox();
check(rows[size + 1][COL['表示名']] === '' && rows[size + 1][COL['保存状態']] === '保存済み' &&
  rows[size + 1][COL['原文ファイルID']], 'profile outage must not stop archiving');

const directRow = id => eventRow_({...textEvent, webhookEventId: id,
  source: {type: 'user', userId: ownerId}}, now, productionConfig);
rows.push(directRow('production-profile-http-error'));
profileFetch = () => ({getResponseCode: () => 429, getContentText: () => { throw new Error('unexpected body read'); }});
processProductionInbox();
const httpFailure = rows.at(-1);
check(httpFailure[COL['保存状態']] === '保存済み' && httpFailure[COL['表示名']] === '' &&
  httpFailure[COL['原文ファイルID']] && !httpFailure[COL['エラー']], 'profile HTTP errors must not mark archiving failed');

rows.push(directRow('production-profile-invalid'));
profileFetch = () => ({getResponseCode: () => 200,
  getContentText: () => JSON.stringify({userId: 'another-user', displayName: 'unexpected profile'})});
processProductionInbox();
check(rows.at(-1)[COL['表示名']] === '', 'profile for another sender must not be recorded');
check(JSON.stringify(warnings) === JSON.stringify([
  ['line_profile_request_failed'], ['line_profile_http_error', 429], ['line_profile_invalid_response'],
]), 'profile warnings must exclude response content, exception details, and sender IDs');

const overlap = 'production-overlap';
rows.push(directRow(overlap));
let overlappingLookups = 0;
const filesBeforeOverlap = filesWritten;
profileFetch = () => {
  check(++overlappingLookups === 1, 'the cron must not claim a row already leased by the wakeup');
  processProductionInbox();
  return {getResponseCode: () => 200,
    getContentText: () => JSON.stringify({userId: ownerId, displayName: '重複なし'})};
};
check(post({...wakeup, payload: JSON.stringify({
  kind: 'process_direct_receipts', destination: 'production-bot', eventIds: [overlap],
})}), 'wakeup must finish after the overlapping scheduled run');
const completed = rows.at(-1);
check(overlappingLookups === 1 && filesWritten === filesBeforeOverlap + 1 &&
  completed[COL['表示名']] === '重複なし' && completed[COL['保存状態']] === '保存済み' &&
  completed[COL['試行回数']] === 1, 'overlap must save exactly one original and commit one attempt');

rows.push(directRow('production-deferred'));
profileFetch = () => ({getResponseCode: () => 200,
  getContentText: () => JSON.stringify({userId: ownerId, displayName: '定期処理'})});
processProductionInbox();
check(rows.at(-1)[COL['保存状態']] === '保存済み' && rows.at(-1)[COL['表示名']] === '定期処理',
  'scheduled processing must handle a direct event that was not woken');

const interrupted = 'production-interrupted';
rows.push(directRow(interrupted));
const originalNow = Date.now;
const filesBeforeRecovery = filesWritten;
// Claim the row without finishing, as if the webhook execution stopped.
const interruptedClaim = withLock_(() => claimInbox_('production-sheet', originalNow(), new Set([interrupted])));
try {
  Date.now = () => interruptedClaim.lease - 1;
  processProductionInbox();
  check(rows.at(-1)[COL['保存状態']] === '受信済み' && filesWritten === filesBeforeRecovery,
    'the scheduled run must respect a live lease after the webhook disconnects');
  Date.now = () => interruptedClaim.lease + 1;
  processProductionInbox();
  check(rows.at(-1)[COL['保存状態']] === '保存済み' && rows.at(-1)[COL['表示名']] === '定期処理' &&
    rows.at(-1)[COL['試行回数']] === 1 && filesWritten === filesBeforeRecovery + 1,
    'the scheduled run must recover the interrupted receipt once after lease expiry');
  const recovered = JSON.stringify(rows.at(-1));
  withLock_(() => finishInbox_(productionConfig, interruptedClaim, undefined, '', '旧処理'));
  processProductionInbox();
  check(JSON.stringify(rows.at(-1)) === recovered && filesWritten === filesBeforeRecovery + 1,
    'an expired worker and later scheduled runs must leave the recovered receipt alone');
} finally {
  Date.now = originalNow;
}

print('Inbox tests passed');
