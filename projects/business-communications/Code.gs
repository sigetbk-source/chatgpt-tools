const INBOX = '受信履歴';
const ARCHIVE = '原文ログ';
const ATTACHMENTS = '受信ファイル';
const LEGACY_HEADERS = [
  '受信ID', '経路', '環境', '受信日時', '記録日時', '送信者ID', '表示名', '会話ID',
  'イベントID', 'メッセージID', 'メッセージ種別', '本文', '元ファイル名', 'DriveファイルID',
  'URL', '保存状態', '振り分け状態', '案件ID', '移動先ID', 'エラー', '試行回数',
  '原文ファイルID', '原文保存待ち', '次回試行時刻', 'イベント種別', 'LINE発生日時', '処理リース',
];
const HEADERS = [...LEGACY_HEADERS, '受信経路詳細', 'LINE送信元種別', 'LINEグループID', '転送受付'];
const INBOX_LAST_COLUMN = 'AE';
const STORAGE = {
  test: {
    rootName: '業務連絡管理（テスト専用）', ledgerName: '業務連絡台帳（テスト専用）',
    healthFolder: '死活監視（テスト専用）', handler: 'processTestInbox',
  },
  production: {
    rootName: '業務連絡管理（本番専用）', ledgerName: '業務連絡台帳（本番専用）',
    healthFolder: '死活監視（本番専用）', handler: 'processProductionInbox',
  },
};
const HEALTH_MARKER = 'synthetic-receiver-check.txt';
const COL = Object.fromEntries(HEADERS.map((name, index) => [name, index]));
const ATTACHMENT_TYPES = ['image', 'video', 'audio', 'file'];
const MAX_ATTEMPTS = 6;

function storageSettings_(environment = 'test') {
  const p = PropertiesService.getScriptProperties().getProperties();
  if (p.ENVIRONMENT !== environment) throw new Error('receiver_environment_mismatch');
  return receiverSettings_(p);
}

function receiverSettings_(p) {
  const production = p.ENVIRONMENT === 'production';
  if (!production && p.ENVIRONMENT !== 'test') throw new Error('receiver_environment_required');
  const prefix = production ? 'PRODUCTION' : 'TEST';
  if (Object.keys(p).some(key => production ? /^(TEST_|LINE_TEST_)/.test(key) : /^(PRODUCTION_|LINE_PRODUCTION_)/.test(key))) {
    throw new Error('mixed_receiver_environments');
  }
  if (!p[prefix + '_ROOT_ID']) throw new Error('receiver_root_required');
  return Object.assign({}, p, {
    rootId: p[prefix + '_ROOT_ID'],
    sheetId: p[prefix + '_SHEET_ID'],
    botId: p[prefix + '_BOT_ID'],
    botBasicId: p[prefix + '_BOT_BASIC_ID'],
    accessToken: p['LINE_' + prefix + '_ACCESS_TOKEN'],
    storage: STORAGE[p.ENVIRONMENT],
    prefix,
  });
}

function storageBinding_(rootId, sheetId, archiveId, attachmentsId) {
  return JSON.stringify([rootId, sheetId, archiveId, attachmentsId]);
}

function requireProductionStorage_(config) {
  const ids = [config.rootId, config.sheetId, config.ARCHIVE_ID, config.ATTACHMENTS_ID];
  if (ids.some(id => !id) || config.PRODUCTION_STORAGE_BINDING !== storageBinding_(...ids)) {
    throw new Error('setup_production_storage_first');
  }
}

function receiverRoot_(config) {
  const root = DriveApp.getFolderById(config.rootId);
  if (root.getName() !== config.storage.rootName || root.getSharingAccess() !== DriveApp.Access.PRIVATE) {
    throw new Error('receiver_root_must_be_private');
  }
  return root;
}

function postResult_(ok) {
  return ContentService.createTextOutput(JSON.stringify({ok})).setMimeType(ContentService.MimeType.JSON);
}

function configureTestBotIdentity() {
  configureReceiverBotIdentity_(storageSettings_());
}

function configureProductionBotIdentity() {
  configureReceiverBotIdentity_(storageSettings_('production'));
}

function configureReceiverBotIdentity_(config) {
  if (!/^@[A-Za-z0-9_-]+$/.test(config.botBasicId || '') || !config.accessToken) {
    throw new Error('receiver_bot_credentials_required');
  }
  const response = UrlFetchApp.fetch('https://api.line.me/v2/bot/info', {
    headers: {Authorization: 'Bearer ' + config.accessToken},
    followRedirects: false, muteHttpExceptions: true,
  });
  if (response.getResponseCode() !== 200) throw new Error('line_bot_info_unavailable');
  const bot = JSON.parse(response.getContentText());
  if (bot.basicId !== config.botBasicId || !/^U[0-9a-f]{32}$/.test(bot.userId || '')) {
    throw new Error('line_receiver_bot_mismatch');
  }
  PropertiesService.getScriptProperties().setProperty(config.prefix + '_BOT_ID', bot.userId);
}

function doPost(e) {
  try {
    const config = receiverSettings_(PropertiesService.getScriptProperties().getProperties());
    const body = e && e.postData && e.postData.contents;
    if (!body || body.length > 710000) return postResult_(false);
    const envelope = JSON.parse(body);
    if (envelope && envelope.kind === 'receiver_health') return receiverHealth_(config, envelope);
    if (!config.botId || !config.sheetId || !config.WORKER_SECRET || config.WORKER_SECRET.length < 32) return postResult_(false);
    if (!validEnvelope_(envelope, config.WORKER_SECRET, Date.now(), config.ENVIRONMENT === 'production' ? 'production.' : '')) return postResult_(false);
    const raw = Utilities.newBlob(Utilities.base64Decode(envelope.payload)).getDataAsString('UTF-8');
    const payload = JSON.parse(raw);
    if (payload.destination !== config.botId) return postResult_(false);
    if (payload.kind === 'process_direct_receipts') {
      const ids = payload.eventIds;
      if (!Array.isArray(ids) || !ids.length || ids.length > 20 ||
          !ids.every(id => typeof id === 'string' && /^[A-Za-z0-9_-]{1,80}$/.test(id))) return postResult_(false);
      if (config.ENVIRONMENT === 'production') requireProductionStorage_(config);
      receiverRoot_(config);
      processReceiverInbox_(config, new Set(ids));
      return postResult_(true);
    }
    if (!Array.isArray(payload.events)) return postResult_(false);
    const rows = payload.events.map(event => eventRow_(event, new Date(), config));
    if (config.ENVIRONMENT === 'production') requireProductionStorage_(config);
    if (rows.length) withLock_(() => appendEvents_(config.sheetId, rows));
    return HtmlService.createHtmlOutput('LINE_RECEIPT_COMMITTED_V1').setTitle('LINE_RECEIPT_COMMITTED_V1');
  } catch (_) {
    return postResult_(false);
  }
}

function receiverHealth_(config, envelope) {
  const now = Date.now();
  const secret = config.RECEIVER_HEALTH_SECRET || '';
  if (secret.length < 32 || secret === config.WORKER_SECRET ||
      typeof envelope.payload !== 'string' || envelope.payload.length > 256 ||
      !validEnvelope_(envelope, secret, now)) return postResult_(false);
  const payload = JSON.parse(Utilities.newBlob(Utilities.base64Decode(envelope.payload)).getDataAsString('UTF-8'));
  if (payload.kind !== 'receiver_health' || !/^[a-f0-9]{32}$/.test(payload.nonce || '') ||
      !config.sheetId || !config.ARCHIVE_ID || !config.ATTACHMENTS_ID) return postResult_(false);

  return withLock_(() => {
    if (config.ENVIRONMENT === 'production') requireProductionStorage_(config);
    const root = receiverRoot_(config);
    const dates = Sheets.Spreadsheets.Values.get(config.sheetId, INBOX + '!D2:D',
      {valueRenderOption: 'UNFORMATTED_VALUE'}).values || [];
    const states = Sheets.Spreadsheets.Values.get(config.sheetId, INBOX + '!P2:P').values || [];
    let pending = 0;
    let oldestPendingSeconds = 0;
    const pendingStates = ['受信済み', '添付取得待ち', '再試行待ち'];
    for (let i = 0; i < states.length; i++) {
      if (!pendingStates.includes(states[i][0])) continue;
      const received = Date.parse(dates[i]?.[0] || '');
      if (!Number.isFinite(received)) return postResult_(false);
      pending++;
      oldestPendingSeconds = Math.max(oldestPendingSeconds, Math.floor((now - received) / 1000));
    }

    const markerFolder = folder_(root, config.storage.healthFolder);
    const lookup = markerFolder.getFilesByName(HEALTH_MARKER);
    const content = 'receiver-health-v1:' + payload.nonce;
    let marker;
    if (lookup.hasNext()) {
      marker = lookup.next();
      if (lookup.hasNext() || !/^receiver-health-v1:[a-f0-9]{32}$/.test(marker.getBlob().getDataAsString())) {
        return postResult_(false);
      }
      marker.setContent(content);
    } else {
      marker = markerFolder.createFile(HEALTH_MARKER, content, MimeType.PLAIN_TEXT);
    }
    if (marker.getBlob().getDataAsString() !== content) return postResult_(false);
    return ContentService.createTextOutput(JSON.stringify({ok: true, nonce: payload.nonce, pending, oldestPendingSeconds}))
      .setMimeType(ContentService.MimeType.JSON);
  });
}

function validEnvelope_(envelope, key, now, audience = '') {
  if (!envelope || typeof envelope.timestamp !== 'string' || !/^\d{10}$/.test(envelope.timestamp) ||
      Math.abs(now / 1000 - Number(envelope.timestamp)) > 120 || typeof envelope.payload !== 'string' ||
      typeof envelope.signature !== 'string' || envelope.signature.length !== 44) return false;
  const check = Utilities.base64Encode(Utilities.computeHmacSha256Signature(
    audience + envelope.timestamp + '.' + envelope.payload, key, Utilities.Charset.UTF_8));
  let mismatch = 0;
  for (let i = 0; i < check.length; i++) mismatch |= check.charCodeAt(i) ^ envelope.signature.charCodeAt(i);
  return mismatch === 0;
}

function eventRow_(event, now, config = {}) {
  const id = event.webhookEventId;
  if (typeof id !== 'string' || !/^[A-Za-z0-9_-]{1,80}$/.test(id)) throw new Error('invalid_event_id');
  const source = event.source || {};
  const message = event.message || {};
  const attachment = event.type === 'message' && ATTACHMENT_TYPES.includes(message.type);
  if (attachment && (typeof message.id !== 'string' || !/^\d+$/.test(message.id))) {
    throw new Error('invalid_attachment_id');
  }
  const raw = Object.assign({}, event);
  delete raw.replyToken;
  const encoded = JSON.stringify(raw);
  if (encoded.length > 45000) throw new Error('event_too_large');
  const conversation = source.groupId || source.roomId || (source.type === 'user' ? source.userId : '');
  const eventDate = new Date(event.timestamp);
  return [id, 'LINE', config.ENVIRONMENT || 'test', now.toISOString(), now.toISOString(), source.userId || '', '', conversation || '',
    id, message.id || '', message.type || '', message.type === 'text' ? message.text || '' : '',
    message.fileName || '', '', '', attachment ? '添付取得待ち' : '受信済み', '未処理', '', '', '',
    0, '', encoded, 0, event.type || '', Number.isFinite(eventDate.getTime()) ? eventDate.toISOString() : '', 0,
    ...forwardRoute_(source, config)];
}

function forwardRoute_(source, config) {
  const groupId = source.type === 'group' ? source.groupId || '' : '';
  const dedicated = /^C[0-9a-f]{32}$/.test(groupId) && groupId === config.TEST_FORWARD_GROUP_ID;
  const verifiedOwner = dedicated && /^U[0-9a-f]{32}$/.test(config.TEST_FORWARD_OWNER_ID || '') &&
    source.userId === config.TEST_FORWARD_OWNER_ID;
  const route = dedicated ? '専用グループ転送' : source.type === 'group' ? '一般グループ' :
    source.type === 'user' ? '公式直接' : 'その他';
  return [route, source.type || '', groupId, dedicated ? (verifiedOwner ? '認可済み' : '未認可') : ''];
}

function withLock_(work) {
  const lock = LockService.getScriptLock();
  if (!lock.tryLock(4000)) throw new Error('worker_busy');
  try {
    return work();
  } finally {
    lock.releaseLock();
  }
}

function appendEvents_(sheetId, rows) {
  const result = Sheets.Spreadsheets.Values.get(sheetId, INBOX + '!A2:A');
  const seen = new Set((result.values || []).map(row => row[0]));
  const fresh = rows.filter(row => {
    if (seen.has(row[0])) return false;
    seen.add(row[0]);
    return true;
  });
  if (fresh.length) Sheets.Spreadsheets.Values.append({values: fresh}, sheetId, INBOX + '!A1', {
    valueInputOption: 'RAW', insertDataOption: 'INSERT_ROWS',
  });
}

function setupTestStorage() {
  setupReceiverStorage_(storageSettings_());
}

function setupProductionStorage() {
  setupReceiverStorage_(storageSettings_('production'));
}

function setupReceiverStorage_(config) {
  const props = PropertiesService.getScriptProperties();
  withLock_(() => {
    const root = receiverRoot_(config);
    const name = config.storage.ledgerName;
    const existing = root.getFilesByName(name);
    let ledger;
    if (existing.hasNext()) {
      ledger = SpreadsheetApp.openById(existing.next().getId());
      if (existing.hasNext()) throw new Error('duplicate_receiver_spreadsheets');
    } else {
      ledger = SpreadsheetApp.create(name);
      DriveApp.getFileById(ledger.getId()).moveTo(root);
    }
    const sheet = ledger.getSheetByName(INBOX) || ledger.insertSheet(INBOX);
    const columns = sheet.getMaxColumns();
    if (columns < HEADERS.length) sheet.insertColumnsAfter(columns, HEADERS.length - columns);
    const header = sheet.getRange(1, 1, 1, HEADERS.length);
    const current = header.getValues()[0];
    if (!validInboxHeader_(current)) {
      throw new Error('unexpected_sheet_schema');
    }
    header.setValues([HEADERS]);
    sheet.setFrozenRows(1);
    const archive = folder_(root, ARCHIVE);
    const attachments = folder_(root, ATTACHMENTS);
    SpreadsheetApp.flush();
    const sheetId = ledger.getId();
    const archiveId = archive.getId();
    const attachmentsId = attachments.getId();
    const settings = {[config.prefix + '_SHEET_ID']: sheetId, ARCHIVE_ID: archiveId, ATTACHMENTS_ID: attachmentsId};
    if (config.ENVIRONMENT === 'production') {
      settings.PRODUCTION_STORAGE_BINDING = storageBinding_(config.rootId, sheetId, archiveId, attachmentsId);
    }
    props.setProperties(settings);
    const handler = config.storage.handler;
    if (config.botId && config.accessToken && config.WORKER_SECRET && config.WORKER_SECRET.length >= 32 &&
        !ScriptApp.getProjectTriggers().some(t => t.getHandlerFunction() === handler)) {
      ScriptApp.newTrigger(handler).timeBased().everyMinutes(1).create();
    }
  });
}

function validInboxHeader_(header) {
  return header.every(value => value === '') || JSON.stringify(header) === JSON.stringify(HEADERS) ||
    (LEGACY_HEADERS.every((name, index) => header[index] === name) &&
      header.slice(LEGACY_HEADERS.length).every(value => value === ''));
}

function backfillTestInboxRouting() {
  const config = storageSettings_();
  if (!/^C[0-9a-f]{32}$/.test(config.TEST_FORWARD_GROUP_ID || '') ||
      !/^U[0-9a-f]{32}$/.test(config.TEST_FORWARD_OWNER_ID || '')) throw new Error('verified_forward_settings_required');
  return withLock_(() => {
    const values = Sheets.Spreadsheets.Values;
    const prefix = INBOX + '!';
    const rows = values.get(config.TEST_SHEET_ID, prefix + 'A1:' + INBOX_LAST_COLUMN,
      {valueRenderOption: 'UNFORMATTED_VALUE'}).values || [];
    if (JSON.stringify(rows[0]) !== JSON.stringify(HEADERS)) throw new Error('setup_test_storage_first');
    const updates = [];
    for (let i = 1; i < rows.length && updates.length < 40; i++) {
      const row = rows[i];
      const archive = row[COL['原文ファイルID']];
      if (row[COL['経路']] !== 'LINE' || row[COL['環境']] !== 'test' || row[COL['受信経路詳細']] || !archive) continue;
      const saved = JSON.parse(DriveApp.getFileById(archive).getBlob().getDataAsString());
      if (saved.webhookEventId !== row[COL['受信ID']]) throw new Error('archived_event_id_mismatch');
      updates.push({range: prefix + 'AB' + (i + 1) + ':' + INBOX_LAST_COLUMN + (i + 1),
        values: [forwardRoute_(saved.source || {}, config)]});
    }
    if (updates.length) values.batchUpdate({valueInputOption: 'RAW', data: updates}, config.TEST_SHEET_ID);
    return updates.length;
  });
}

function folder_(parent, name) {
  const matches = parent.getFoldersByName(name);
  if (!matches.hasNext()) return parent.createFolder(name);
  const folder = matches.next();
  if (matches.hasNext()) throw new Error('duplicate_folder');
  return folder;
}

function processTestInbox() {
  processReceiverInbox_(storageSettings_());
}

function processProductionInbox() {
  const config = storageSettings_('production');
  requireProductionStorage_(config);
  receiverRoot_(config);
  processReceiverInbox_(config);
}

function processReceiverInbox_(config, allowedIds = null) {
  processInbox_(config, row => attachment_(row, config.accessToken), allowedIds);
}

const OCR_INBOX_FILE = 'ocr-inbox-test.json';
const OCR_INBOX_FIELDS = ['受信ID', '経路', '環境', '受信経路詳細', 'LINE送信元種別', 'LINEグループID', '転送受付',
  '送信者ID', 'イベント種別', 'メッセージ種別', '本文', '受信日時', 'LINE発生日時', '原文ファイルID',
  '保存状態', '元ファイル名', 'DriveファイルID'];

function buildTestOcrInbox_(rows, config) {
  const entries = [];
  for (const row of rows) {
    if (row[COL['環境']] !== 'test' || row[COL['経路']] !== 'LINE' || row[COL['イベント種別']] !== 'message' ||
        row[COL['受信経路詳細']] !== '専用グループ転送' || row[COL['LINE送信元種別']] !== 'group' ||
        row[COL['転送受付']] !== '認可済み' || row[COL['LINEグループID']] !== config.TEST_FORWARD_GROUP_ID ||
        row[COL['送信者ID']] !== config.TEST_FORWARD_OWNER_ID) continue;
    const record = Object.fromEntries(OCR_INBOX_FIELDS.map(field => [field, String(row[COL[field]] ?? '')]));
    const saved = record['保存状態'] === '保存済み';
    const attachmentPath = saved && record['DriveファイルID'] ?
      [ATTACHMENTS, receiptMonth_(row), attachmentName_(row)] : null;
    entries.push({record, attachment_path: attachmentPath});
  }
  return {schema: 'line-ocr-test-v1', entries};
}

function publishTestOcrInbox() {
  const config = storageSettings_();
  if (!/^C[0-9a-f]{32}$/.test(config.TEST_FORWARD_GROUP_ID || '') ||
      !/^U[0-9a-f]{32}$/.test(config.TEST_FORWARD_OWNER_ID || '') || !config.TEST_SHEET_ID) {
    throw new Error('verified_forward_settings_required');
  }
  const root = DriveApp.getFolderById(config.TEST_ROOT_ID);
  if (root.getName() !== '業務連絡管理（テスト専用）' || root.getSharingAccess() !== DriveApp.Access.PRIVATE) {
    throw new Error('test_root_must_be_private');
  }
  return withLock_(() => {
    const rows = Sheets.Spreadsheets.Values.get(config.TEST_SHEET_ID, INBOX + '!A1:' + INBOX_LAST_COLUMN,
      {valueRenderOption: 'UNFORMATTED_VALUE'}).values || [];
    if (JSON.stringify(rows[0]) !== JSON.stringify(HEADERS)) throw new Error('setup_test_storage_first');
    const snapshot = buildTestOcrInbox_(rows.slice(1), config);
    const body = JSON.stringify(snapshot);
    if (Utilities.newBlob(body).getBytes().length >= 8 * 1024 * 1024) throw new Error('ocr_inbox_size_limit');
    const files = root.getFilesByName(OCR_INBOX_FILE);
    if (!files.hasNext()) {
      root.createFile(OCR_INBOX_FILE, body, MimeType.PLAIN_TEXT);
    } else {
      const file = files.next();
      if (files.hasNext() || file.getSharingAccess() !== DriveApp.Access.PRIVATE) throw new Error('ocr_inbox_not_private');
      const previous = file.getBlob().getDataAsString();
      if (JSON.parse(previous).schema !== snapshot.schema) throw new Error('unexpected_ocr_inbox');
      if (body !== previous) file.setContent(body);
    }
    return snapshot.entries.length;
  });
}

function enableTestOcrInbox() {
  publishTestOcrInbox();
  withLock_(() => {
    if (!ScriptApp.getProjectTriggers().some(trigger => trigger.getHandlerFunction() === 'publishTestOcrInbox')) {
      ScriptApp.newTrigger('publishTestOcrInbox').timeBased().everyMinutes(1).create();
    }
  });
}

function processInbox_(config, loadAttachment, allowedIds = null) {
  const stop = Date.now() + 45000;
  while (Date.now() < stop) {
    const claim = withLock_(() => claimInbox_(config.sheetId, Date.now(), allowedIds));
    if (!claim) return;
    let content;
    let error = '';
    if (claim.row[COL['保存状態']] === '添付取得待ち' || claim.row[COL['保存状態']] === '再試行待ち') {
      try {
        if (!existingAttachment_(config, claim.row)) content = loadAttachment(claim.row);
      } catch (_) {
        error = 'LINE添付の取得に失敗';
      }
    }
    const displayName = !error && lineDisplayName_(claim.row, config.accessToken);
    withLock_(() => finishInbox_(config, claim, content, error, displayName));
  }
}

function claimInbox_(sheetId, now, allowedIds = null) {
  const rows = Sheets.Spreadsheets.Values.get(sheetId, INBOX + '!A2:' + INBOX_LAST_COLUMN, {
    valueRenderOption: 'UNFORMATTED_VALUE',
  }).values || [];
  const index = rows.findIndex(row => (!allowedIds || allowedIds.has(row[0])) &&
    ['受信済み', '添付取得待ち', '再試行待ち'].includes(row[COL['保存状態']]) &&
    Number(row[COL['次回試行時刻']] || 0) <= now && Number(row[COL['処理リース']] || 0) <= now);
  if (index < 0) return null;
  const row = rows[index];
  while (row.length < HEADERS.length) row.push('');
  const claim = {row, number: index + 2, lease: now + 7 * 60000};
  row[COL['処理リース']] = claim.lease;
  writeRow_(sheetId, claim);
  return claim;
}

function writeRow_(sheetId, claim) {
  Sheets.Spreadsheets.Values.update({values: [claim.row]}, sheetId, INBOX + '!A' + claim.number,
    {valueInputOption: 'RAW'});
}

function finishInbox_(config, claim, content, error, displayName) {
  const range = INBOX + '!A' + claim.number + ':' + INBOX_LAST_COLUMN + claim.number;
  const current = Sheets.Spreadsheets.Values.get(config.sheetId, range, {
    valueRenderOption: 'UNFORMATTED_VALUE',
  }).values;
  if (!current || current[0][0] !== claim.row[0] || Number(current[0][COL['処理リース']]) !== claim.lease) return;
  const row = claim.row;
  row[COL['表示名']] = current[0][COL['表示名']] || displayName || '';
  const month = receiptMonth_(row);
  try {
    if (!row[COL['原文ファイルID']]) {
      const folder = folder_(DriveApp.getFolderById(config.ARCHIVE_ID), month);
      const name = row[0] + '.json';
      const files = folder.getFilesByName(name);
      const archive = files.hasNext() ? files.next() : folder.createFile(name, row[COL['原文保存待ち']], MimeType.PLAIN_TEXT);
      row[COL['原文ファイルID']] = archive.getId();
      row[COL['原文保存待ち']] = '';
    }
    let file = existingAttachment_(config, row);
    if (!file && content) {
      const folder = folder_(DriveApp.getFolderById(config.ATTACHMENTS_ID), month);
      file = folder.createFile(content.setName(attachmentName_(row)));
    }
    if (file) {
      row[COL['DriveファイルID']] = file.getId();
      row[COL['URL']] = file.getUrl();
      if (error === 'LINE添付の取得に失敗') error = '';
    }
  } catch (_) {
    error = 'Driveへの保存に失敗';
  }
  const attempts = Number(row[COL['試行回数']]) + 1;
  row[COL['試行回数']] = attempts;
  row[COL['エラー']] = error;
  row[COL['処理リース']] = 0;
  const retry = error && attempts < MAX_ATTEMPTS;
  row[COL['次回試行時刻']] = retry ? Date.now() + 60000 * 2 ** (attempts - 1) : 0;
  row[COL['保存状態']] = retry ? '再試行待ち' : error ? '保存失敗' : '保存済み';
  writeRow_(config.sheetId, claim);
}

function lineDisplayName_(row, token) {
  const userId = row[COL['送信者ID']];
  if (!token || row[COL['経路']] !== 'LINE' || row[COL['LINE送信元種別']] !== 'user' ||
      row[COL['表示名']] || !/^U[0-9a-f]{32}$/.test(userId)) return '';
  try {
    const response = UrlFetchApp.fetch('https://api.line.me/v2/bot/profile/' + userId, {
      headers: {Authorization: 'Bearer ' + token}, followRedirects: false, muteHttpExceptions: true,
    });
    const status = response.getResponseCode();
    if (status !== 200) {
      console.warn('line_profile_http_error', status);
      return '';
    }
    const profile = JSON.parse(response.getContentText());
    if (profile?.userId === userId && typeof profile.displayName === 'string' && profile.displayName) {
      return profile.displayName;
    }
    console.warn('line_profile_invalid_response');
  } catch (_) {
    console.warn('line_profile_request_failed');
  }
  return '';
}

function attachment_(row, token) {
  if (!ATTACHMENT_TYPES.includes(row[COL['メッセージ種別']])) return null;
  const id = row[COL['メッセージID']];
  if (!token || !/^\d+$/.test(id)) throw new Error('attachment_config_required');
  const response = UrlFetchApp.fetch('https://api-data.line.me/v2/bot/message/' + id + '/content', {
    headers: {Authorization: 'Bearer ' + token}, followRedirects: false, muteHttpExceptions: true,
  });
  if (response.getResponseCode() !== 200) throw new Error('attachment_not_available');
  return response.getBlob();
}

function receiptMonth_(row) {
  return Utilities.formatDate(new Date(row[COL['受信日時']]), 'Asia/Tokyo', 'yyyy-MM');
}

function existingAttachment_(config, row) {
  if (!ATTACHMENT_TYPES.includes(row[COL['メッセージ種別']])) return null;
  const folders = DriveApp.getFolderById(config.ATTACHMENTS_ID).getFoldersByName(receiptMonth_(row));
  if (!folders.hasNext()) return null;
  const files = folders.next().getFilesByName(attachmentName_(row));
  return files.hasNext() ? files.next() : null;
}

function attachmentName_(row) {
  const basename = row[COL['元ファイル名']].replace(/[\/\\\x00-\x1f]/g, '_').slice(0, 180);
  return row[0] + '_' + (basename || row[COL['メッセージ種別']]);
}

function runSyntheticTextTest() {
  const config = storageSettings_();
  if (config.TEST_BOT_ID || config.LINE_TEST_ACCESS_TOKEN) throw new Error('synthetic_only');
  setupTestStorage();
  const isolated = storageSettings_();
  const id = 'synthetic-' + Utilities.getUuid();
  const event = {webhookEventId: id, type: 'message', timestamp: Date.now(),
    message: {type: 'text', text: '受信台帳・原文保存の動作確認'}};
  const row = eventRow_(event, new Date());
  withLock_(() => appendEvents_(isolated.TEST_SHEET_ID, [row, row]));
  processTestInbox();
  const rows = Sheets.Spreadsheets.Values.get(isolated.TEST_SHEET_ID, INBOX + '!A2:' + INBOX_LAST_COLUMN).values || [];
  const found = rows.filter(entry => entry[0] === id);
  if (found.length !== 1 || found[0][COL['保存状態']] !== '保存済み' || !found[0][COL['原文ファイルID']]) {
    throw new Error('synthetic_storage_test_failed');
  }
}

function runSyntheticAttachmentTest() {
  const config = storageSettings_();
  if (config.TEST_BOT_ID || config.LINE_TEST_ACCESS_TOKEN) throw new Error('synthetic_only');
  setupTestStorage();
  const isolated = storageSettings_();
  const timestamp = Date.now();
  const now = new Date(timestamp);
  const rows = ['1', '2', '3'].map((suffix, i) => eventRow_({
    webhookEventId: 'synthetic-' + Utilities.getUuid(), timestamp, type: 'message',
    message: i < 2 ? {type: 'file', id: suffix, fileName: 'synthetic.png'} : {type: 'image', id: suffix},
  }, now));
  const ids = new Set(rows.map(row => row[0]));
  const png = Utilities.base64Decode('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jc0wAAAAASUVORK5CYII=');
  withLock_(() => appendEvents_(isolated.TEST_SHEET_ID, [...rows, rows[0]]));
  processInbox_(isolated, () => Utilities.newBlob(png, 'image/png'), ids);
  const saved = (Sheets.Spreadsheets.Values.get(isolated.TEST_SHEET_ID, INBOX + '!A2:' + INBOX_LAST_COLUMN).values || [])
    .filter(row => ids.has(row[0]));
  const fileIds = new Set(saved.map(row => row[COL['DriveファイルID']]));
  const correct = saved.length === ids.size && fileIds.size === ids.size && saved.every(row => {
    if (row[COL['保存状態']] !== '保存済み' || !row[COL['原文ファイルID']] || !row[COL['DriveファイルID']]) return false;
    const file = DriveApp.getFileById(row[COL['DriveファイルID']]);
    return file.getName() === attachmentName_(row) && file.getMimeType() === 'image/png' &&
      Utilities.base64Encode(file.getBlob().getBytes()) === Utilities.base64Encode(png);
  });
  if (!correct) throw new Error('synthetic_attachment_test_failed');
}
