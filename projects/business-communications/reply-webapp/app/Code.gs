let pwaVerified_ = false;
const REPLY_TAB = '返信履歴';
const REPLY_PREVIOUS_COLUMNS = ['送信ID', '環境', '受信ID', '会話ID', '案件ID', '宛先表示名', '本文', '方法', '状態',
  '記録日時', '送信日時', 'LINE受付ID', 'HTTP', '操作者'];
const REPLY_COLUMNS = [...REPLY_PREVIOUS_COLUMNS, '添付名', '添付URL', '添付種別', '添付照合値', '引用'];
const REPLY_LAST_COLUMN = 'S';
const R = Object.fromEntries(REPLY_COLUMNS.map((name, i) => [name, i]));
const LINE_URL = 'https://api.line.me/v2/bot/';
const LINE_USER = /^U[0-9a-f]{32}$/i;
const EVENT_ID = /^[A-Za-z0-9_-]{1,80}$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function replyConfig_() {
  const p = PropertiesService.getScriptProperties().getProperties();
  const who = (pwaVerified_ ? Session.getEffectiveUser() : Session.getActiveUser()).getEmail().toLowerCase();
  if (!who || who !== String(p.REPLY_OWNER_EMAIL || '').trim().toLowerCase() ||
      who !== Session.getEffectiveUser().getEmail().toLowerCase()) throw new Error('この画面を開く権限がありません。');
  const env = p.REPLY_ENV;
  const test = env === 'test';
  if (!p.REPLY_LEDGER_ID) throw new Error('台帳ファイルが設定されていません。');
  if ((!test && env !== 'production') || !p.REPLY_TOKEN_SHEET_ID ||
      p.REPLY_LEDGER_ID === p.REPLY_TOKEN_SHEET_ID || !LINE_USER.test(p.REPLY_BOT_ID || '') ||
      (test && (!LINE_USER.test(p.REPLY_TEST_RECIPIENT || '') || !/^@[A-Za-z0-9_-]+$/.test(p.REPLY_TEST_BASIC_ID || '') ||
       p.REPLY_TEST_BASIC_ID.toLowerCase() === '@385tpkyr'))) throw new Error('返信アプリの環境設定を確認してください。');
  return {env, who, test, ledger: p.REPLY_LEDGER_ID, tokens: p.REPLY_TOKEN_SHEET_ID,
    bot: p.REPLY_BOT_ID, basic: test ? p.REPLY_TEST_BASIC_ID : '@385tpkyr', recipient: p.REPLY_TEST_RECIPIENT,
    access: p.REPLY_CHANNEL_ACCESS_TOKEN, enabled: p.REPLY_SEND_ENABLED === 'yes',
    limit: test ? 20 : 200, media: replyMediaSettings_(p), historyCsvId: p.REPLY_HISTORY_CSV_ID || ''};
}

function doGet() {
  replyConfig_();
  return HtmlService.createHtmlOutputFromFile('Index').setTitle('公式LINE返信')
    .addMetaTag('viewport', 'width=device-width, initial-scale=1');
}

function replyLock_(callback) {
  const lock = LockService.getScriptLock();
  if (!lock.tryLock(5000)) throw new Error('処理が混み合っています。少し待って更新してください。');
  try { return callback(); } finally { lock.releaseLock(); }
}

function replyWorkbook_(config, verifyFile = false) {
  let book;
  try {
    if (verifyFile && DriveApp.getFileById(config.ledger).isTrashed()) throw new Error('ledger_trashed');
    book = SpreadsheetApp.openById(config.ledger);
  } catch (_) {
    throw new Error('台帳ファイルが見つからないか、開く権限がありません。');
  }
  const title = config.test ? '業務連絡台帳（テスト専用）' : '業務連絡台帳（本番専用）';
  if (book.getName() !== title) throw new Error('指定した環境と台帳名が一致しません。');
  return book;
}

function setupReplyLedger() {
  const config = replyConfig_();
  replyLock_(() => {
    const book = replyWorkbook_(config);
    const tab = book.getSheetByName(REPLY_TAB) || book.insertSheet(REPLY_TAB);
    if (tab.getLastRow() === 0) {
      tab.getRange(1, 1, 1, REPLY_COLUMNS.length).setValues([REPLY_COLUMNS]);
      tab.setFrozenRows(1);
      SpreadsheetApp.flush();
    } else {
      const header = tab.getRange(1, 1, 1, REPLY_COLUMNS.length).getValues()[0];
      if (REPLY_PREVIOUS_COLUMNS.every((name, index) => header[index] === name) &&
          header.slice(REPLY_PREVIOUS_COLUMNS.length).every(value => value === '')) {
        const extras = REPLY_COLUMNS.slice(REPLY_PREVIOUS_COLUMNS.length);
        tab.getRange(1, REPLY_PREVIOUS_COLUMNS.length + 1, 1, extras.length).setValues([extras]);
        SpreadsheetApp.flush();
      }
    }
    replyHistory_(book, config);
  });
}

function replyRows_(sheet, columns) {
  const last = sheet.getLastRow();
  return last ? sheet.getRange(1, 1, last, columns).getValues() : [];
}

function replyHistory_(book, config) {
  const sheet = book.getSheetByName(REPLY_TAB);
  if (!sheet) throw new Error('返信履歴を初期化してください。');
  const rows = replyRows_(sheet, REPLY_COLUMNS.length);
  const header = rows.shift();
  if (JSON.stringify(header) !== JSON.stringify(REPLY_COLUMNS)) throw new Error('返信履歴のヘッダーが一致しません。');
  return {rows: rows.map((row, i) => ({row, number: i + 2})).filter(item => item.row[R['環境']] === config.env)};
}

function replyInbound_(book, config, includeGroups = false) {
  const sheet = book.getSheetByName('受信履歴');
  if (!sheet) throw new Error('受信履歴が見つかりません。');
  const rows = replyRows_(sheet, 31);
  const header = rows.shift() || [];
  const columns = ['受信ID', '経路', '環境', '受信日時', '送信者ID', '表示名', '会話ID', 'イベントID',
    'メッセージ種別', '本文', '元ファイル名', '案件ID', 'イベント種別', '受信経路詳細', 'LINE送信元種別', '原文ファイルID',
    'URL', '保存状態', 'DriveファイルID'];
  if (columns.some(name => !header.includes(name))) throw new Error('受信履歴の列構成を確認してください。');
  const col = Object.fromEntries(header.map(name => [name, header.indexOf(name)]));
  const messages = [];
  for (const row of rows) {
    const get = name => row[col[name]];
    const event = get('イベントID'), user = get('送信者ID'), id = get('受信ID');
    if (get('経路') !== 'LINE' || get('環境') !== config.env || get('イベント種別') !== 'message' ||
        !EVENT_ID.test(event) || !EVENT_ID.test(id)) continue;
    const conversation = get('会話ID');
    const group = includeGroups && !config.test && get('受信経路詳細') === '一般グループ' &&
      get('LINE送信元種別') === 'group' && /^C[0-9a-f]{32}$/i.test(conversation) &&
      conversation === get('LINEグループID') && col['転送受付'] !== undefined && !get('転送受付') &&
      (!user || LINE_USER.test(user));
    const direct = get('受信経路詳細') === '公式直接' && get('LINE送信元種別') === 'user' &&
      LINE_USER.test(user) && conversation === user && (!config.test || user === config.recipient);
    if (!group && !direct) continue;
    const kind = get('メッセージ種別');
    const file = String(get('元ファイル名') || '');
    const url = String(get('URL') || '');
    const attachment = ['file','image','video','audio'].includes(kind) ? {
      name:file || ({image:'受信画像',video:'受信動画',audio:'受信音声',file:'受信ファイル'})[kind],
      url:/^https:\/\/(?:drive|docs)\.google\.com\//.test(url) ? url : '',
      kind:'received', state:String(get('保存状態') || '')
    } : null;
    messages.push({id, user, conversation, group, event, name: String(get('表示名') || ''), at: replyIso_(get('受信日時')),
      archive: String(get('原文ファイルID') || ''), driveFile: String(get('DriveファイルID') || ''),
      caseId: String(get('案件ID') || ''), attachment, text: String(get('本文') ||
        (attachment ? '' : '[' + (kind || 'メッセージ') + ']'))});
  }
  return messages;
}

function replyIso_(value) {
  if (!value) return '';
  const date = new Date(value);
  return Number.isFinite(date.getTime()) ? date.toISOString() : '';
}

function replyLabel_(message) {
  return message.name || '表示名未取得 · ' + message.user.slice(-8);
}

function replyVersion_(history) {
  return history.length ? String(history[history.length - 1].row[R['送信ID']]) : '';
}

function replyReadKey_(config, user) {
  return 'reply-read:' + config.env + ':' + config.bot + ':' + config.ledger + ':' + user;
}

function replyReadStart_(config, properties, values) {
  const key = replyReadKey_(config, 'start');
  return values[key] || replyLock_(() => {
    const start = properties.getProperty(key) || new Date().toISOString();
    properties.setProperty(key, start);
    return start;
  });
}

function replyReadState_(value) {
  return value ? JSON.parse(value) : {};
}

function replyReadPosition_(message) {
  return message.at + ':' + message.event;
}

function markReplyConversationRead(receiptId) {
  const config = replyConfig_();
  if (typeof receiptId !== 'string' || !EVENT_ID.test(receiptId)) throw new Error('受信IDが無効です。');
  const messages = replyInbound_(replyWorkbook_(config), config, true);
  const source = messages.find(message => message.id === receiptId && message.at);
  if (!source) throw new Error('既読の対象が見つかりません。');
  const properties = PropertiesService.getScriptProperties();
  const key = replyReadKey_(config, source.conversation);
  const position = replyReadPosition_(source);
  const alreadySent = replyLock_(() => {
    const state = replyReadState_(properties.getProperty(key));
    if (!state.seen || position > state.seen) {
      state.seen = position;
      properties.setProperty(key, JSON.stringify(state));
    }
    return !!state.sent && position <= state.sent;
  });
  if (alreadySent) return {line: 'sent'};

  const token = replyArchivedMessage_(source)?.markAsReadToken;
  if (typeof token !== 'string' || !token || token.length > 4096) return {line: 'no-token'};
  if (!config.access) return {line: 'failed'};
  try {
    if (replyRequest_(config, 'chat/markAsRead', {markAsReadToken: token}).code !== 200) return {line: 'failed'};
  } catch (_) {
    return {line: 'failed'};
  }
  replyLock_(() => {
    const state = replyReadState_(properties.getProperty(key));
    if (!state.sent || position > state.sent) {
      state.sent = position;
      properties.setProperty(key, JSON.stringify(state));
    }
  });
  return {line: 'sent'};
}

function replyQuotePreview_(item) {
  if (!item) return '';
  return (item.sender ? item.sender + '：' : '') + (item.text || item.attachment?.name || '').slice(0, 100);
}

function getReplyInbox(receiptId) {
  return replyInbox_(receiptId, false);
}

function replyInbox_(receiptId, countsOnly) {
  const config = replyConfig_();
  const book = replyWorkbook_(config);
  const messages = replyInbound_(book, config, true);
  const source = messages.find(message => message.id === receiptId);
  const properties = PropertiesService.getScriptProperties();
  const values = properties.getProperties();
  const readStart = replyReadStart_(config, properties, values);
  const latest = new Map();
  const unread = new Map();
  const seen = new Map();
  for (const message of messages) {
    const previous = latest.get(message.conversation);
    if (!previous || message.at >= previous.at) latest.set(message.conversation, message);
    if (message.at <= readStart) continue;
    if (!seen.has(message.conversation)) {
      seen.set(message.conversation, replyReadState_(values[replyReadKey_(config, message.conversation)]).seen || '');
    }
    if (replyReadPosition_(message) > seen.get(message.conversation)) {
      unread.set(message.conversation, (unread.get(message.conversation) || 0) + 1);
    }
  }
  const totalUnread = [...unread.values()].reduce((sum, n) => sum + n, 0);
  if (countsOnly) return {unread: totalUnread, latest: messages.reduce((at, m) => at > m.at ? at : m.at, '')};
  const replyRows = replyHistory_(book, config).rows;
  const summaries = new Map(Array.from(latest, ([user, message]) => [user, {
    id: message.id, label: message.group ? 'グループ · ' + replyGroupInfo_(config, message).name : replyLabel_(message), at: message.at, unread: unread.get(user) || 0,
    preview: (message.group ? replyGroupSender_(config, message) + '：' : '') + (message.text || message.attachment?.name || '').slice(0, 100)
  }]));
  for (const {row} of replyRows) {
    const summary = summaries.get(row[R['会話ID']]);
    if (!summary || !['API受付成功', '手動記録', 'LINE履歴で送信確認'].includes(row[R['状態']])) continue;
    const at = replyIso_(row[R['送信日時']] || row[R['記録日時']]);
    if (!at || at < summary.at) continue;
    summary.at = at;
    summary.preview = String(row[R['本文']] || row[R['添付名']] || '').slice(0, 100);
  }
  const conversations = Array.from(summaries.values())
    .sort((a, b) => b.at.localeCompare(a.at)).slice(0, 150);
  if (!source) return {conversations, totalUnread, env: config.env, enabled: config.enabled, attachments: !!config.media};
  const history = replyRows.filter(item => item.row[R['会話ID']] === source.conversation);
  const members = new Map();
  function participant(message) {
    if (!message.group) return {};
    if (!members.has(message.user)) members.set(message.user, message.user ?
      replyGroupInfo_(config, message, true) : {name:'参加者',avatar:''});
    const info = members.get(message.user);
    return {sender:message.name || info.name, senderAvatar:info.avatar};
  }
  const incoming = messages.filter(message => message.conversation === source.conversation)
    .sort((a, b) => replyReadPosition_(a).localeCompare(replyReadPosition_(b))).slice(-100)
    .map(message => ({id: message.id, direction: 'in', ...participant(message), at: message.at, text: message.text, attachment: message.attachment ?
      {...message.attachment, downloadable: !!message.attachment.url && /^[A-Za-z0-9_-]{1,150}$/.test(message.driveFile)} : null}));
  const outgoing = history.slice(-100).map(({row}) => ({
    id: row[R['送信ID']], direction: 'out', at: replyIso_(row[R['送信日時']] || row[R['記録日時']]),
    text: String(row[R['本文']]), method: row[R['方法']], state: row[R['状態']],
    attachment: replyAttachmentHistory_(row),
    quoteText: row[R['引用']] === 'あり' ? replyQuotePreview_(incoming.find(message => message.id === row[R['受信ID']])) : ''
  }));
  return {conversations, totalUnread, env: config.env, enabled: config.enabled, attachments: !!config.media,
    active: {id: source.id, latestId: latest.get(source.conversation).id,
      group: source.group, label: summaries.get(source.conversation).label, revision: replyVersion_(history),
      timeline: incoming.concat(outgoing).sort((a, b) => a.at.localeCompare(b.at)).slice(-100),
      unresolved: history.some(({row}) => ['処理中', '結果不明'].includes(row[R['状態']]))}};
}

function getReplyAttachmentDownload(receipt) {
  const config = replyConfig_();
  if (typeof receipt !== 'string' || !EVENT_ID.test(receipt)) throw new Error('受信ファイルを特定できません。');
  const message = replyInbound_(replyWorkbook_(config), config, true).find(item => item.id === receipt);
  if (!message?.attachment?.url || !/^[A-Za-z0-9_-]{1,150}$/.test(message.driveFile)) {
    throw new Error('受信ファイルの保存先が確定していません。');
  }
  const file = DriveApp.getFileById(message.driveFile);
  if (file.isTrashed()) throw new Error('この受信ファイルはゴミ箱に移動されています。');
  const url = String(file.getDownloadUrl() || '');
  if (!/^https:\/\/(?:drive\.google\.com|docs\.google\.com|drive\.usercontent\.google\.com|[a-z0-9.-]+\.googleusercontent\.com)\//i.test(url)) {
    throw new Error('Google Driveからダウンロード先を取得できませんでした。');
  }
  return url;
}

function replyToken_(config, source, now) {
  const file = DriveApp.getFileById(config.tokens);
  if (file.getSharingAccess() !== DriveApp.Access.PRIVATE ||
      file.getOwner()?.getEmail().toLowerCase() !== config.who ||
      file.getEditors().some(user => user.getEmail().toLowerCase() !== config.who) ||
      file.getViewers().length) throw new Error('応答トークンの保管先を所有者専用にしてください。');
  const sheet = SpreadsheetApp.openById(config.tokens).getSheetByName('一時応答トークン');
  if (!sheet) throw new Error('応答トークンの一時保管先を初期化してください。');
  return replyRows_(sheet, 6).slice(1).reverse().find(row =>
    row[0] === source.event && row[1] === config.env && row[2] === config.bot && row[3] === source.conversation &&
    Number(row[4]) > now && /^[A-Za-z0-9_-]{1,128}$/.test(String(row[5])))?.[5] || '';
}

function replyRequest_(config, path, payload, retryKey) {
  const headers = {Authorization: 'Bearer ' + config.access};
  if (retryKey) headers['X-Line-Retry-Key'] = retryKey;
  const options = {headers, muteHttpExceptions: true, followRedirects: false};
  if (payload) Object.assign(options, {method: 'post', contentType: 'application/json', payload: JSON.stringify(payload)});
  const response = UrlFetchApp.fetch(LINE_URL + path, options);
  let body;
  try { body = JSON.parse(response.getContentText()); } catch (_) { body = {}; }
  const meta = Object.fromEntries(Object.entries(response.getAllHeaders()).map(([key, value]) => [key.toLowerCase(), value]));
  return {code: response.getResponseCode(), body: body || {}, accepted: String(meta['x-line-accepted-request-id'] || ''),
    id: String(meta['x-line-request-id'] || '')};
}

function replyGroupInfo_(config, message, member = false) {
  const id = message.conversation;
  const path = 'group/' + id + (member ? '/member/' + message.user : '/summary');
  const cache = CacheService.getScriptCache();
  const key = 'reply-group:' + config.bot + ':' + path;
  const fallback = {name: member ? '参加者' : id.slice(-6), avatar: ''};
  try {
    const cached = cache.get(key);
    if (cached) return JSON.parse(cached);
    const {code, body} = replyRequest_(config, path);
    if (code === 200 && (member ? body.userId === message.user : body.groupId === id)) {
      const url = String(body.pictureUrl || '');
      const info = {name: (member ? body.displayName : body.groupName) || fallback.name,
        avatar: /^https:\/\/(?:s?profile|obs)\.line-scdn\.net\/[A-Za-z0-9/_-]{1,700}$/.test(url) ? url : ''};
      cache.put(key, JSON.stringify(info), 3600);
      return info;
    }
    cache.put(key, JSON.stringify(fallback), 300);
  } catch (_) {}
  return fallback;
}

function replyGroupSender_(config, message) {
  return message.name || (message.user ? replyGroupInfo_(config, message, true).name : '参加者');
}

function replyAvatarUrl_(config, user) {
  const cache = CacheService.getScriptCache();
  const key = 'reply-profile:v2:' + config.bot + ':' + user;
  const cached = cache.get(key);
  if (cached !== null) return cached;
  const response = replyRequest_(config, 'profile/' + user);
  if (response.code !== 200 || response.body.userId !== user) {
    if (response.code === 404) cache.put(key, '', 600);
    return '';
  }
  const url = String(response.body.pictureUrl || '');
  const avatar = /^https:\/\/s?profile\.line-scdn\.net\/[A-Za-z0-9/_-]{1,700}$/.test(url) ? url : '';
  cache.put(key, avatar, avatar ? 3600 : 600);
  return avatar;
}

function getReplyAvatars(receipts) {
  const config = replyConfig_();
  if (!config.access || !Array.isArray(receipts) || receipts.length > 6 ||
      receipts.some(id => typeof id !== 'string' || !EVENT_ID.test(id))) return {};
  const requested = new Set(receipts);
  const sources = replyInbound_(replyWorkbook_(config), config, true).filter(message => requested.has(message.id));
  const lookup = new Map();
  for (const source of sources) {
    if (lookup.has(source.conversation)) continue;
    try { lookup.set(source.conversation, source.group ? replyGroupInfo_(config, source).avatar : replyAvatarUrl_(config, source.user)); }
    catch (_) { lookup.set(source.conversation, ''); }
  }
  return Object.fromEntries(sources.map(source => [source.id, lookup.get(source.conversation)]));
}

function replyPushAllowed_(config, source) {
  let recipients = 1;
  if (source.group) {
    const members = replyRequest_(config, 'group/' + source.conversation + '/members/count');
    if (members.code !== 200 || !Number.isSafeInteger(members.body.count) || members.body.count < 1)
      throw new Error('グループの人数を確認できません。時間をおいて再度お試しください。');
    recipients = members.body.count;
  }
  const quota = replyRequest_(config, 'message/quota');
  const used = replyRequest_(config, 'message/quota/consumption');
  const limit = quota.body.value, usage = used.body.totalUsage;
  if (quota.code !== 200 || used.code !== 200 || !['limited', 'none'].includes(quota.body.type) ||
      !Number.isSafeInteger(usage) || usage < 0 ||
      (quota.body.type === 'limited' && (!Number.isSafeInteger(limit) || limit < 0))) {
    throw new Error('LINEの今月の配信枠を確認できませんでした。');
  }
  const ceiling = quota.body.type === 'limited' ? Math.min(config.limit, limit) : config.limit;
  return usage + recipients <= ceiling;
}

function replyWrite_(config, row, number) {
  const values = {values: [row]};
  if (number) {
    Sheets.Spreadsheets.Values.update(values, config.ledger, "'" + REPLY_TAB + "'!A" + number + ':' + REPLY_LAST_COLUMN + number,
      {valueInputOption: 'RAW'});
    return number;
  }
  const receipt = Sheets.Spreadsheets.Values.append(values, config.ledger, "'" + REPLY_TAB + "'!A:" + REPLY_LAST_COLUMN,
    {valueInputOption: 'RAW', insertDataOption: 'INSERT_ROWS'});
  const inserted = /!A(\d+):[A-Z]+\d+$/.exec(receipt.updates?.updatedRange || '');
  if (!inserted) throw new Error('返信履歴の記録位置を確認できませんでした。履歴を更新してください。');
  return Number(inserted[1]);
}

function replyResult_(row) {
  return {id: row[R['送信ID']], method: row[R['方法']], state: row[R['状態']], http: row[R['HTTP']]};
}

function resolveReply(id, decision) {
  const config = replyConfig_();
  if (!UUID.test(id || '') || !['sent', 'unsent'].includes(decision)) throw new Error('確認内容が無効です。');
  return replyLock_(() => {
    const book = replyWorkbook_(config);
    const existing = replyHistory_(book, config).rows.find(({row}) => row[R['送信ID']] === id);
    if (!existing || !['処理中', '結果不明'].includes(existing.row[R['状態']])) {
      throw new Error('その返信の状態は変更済みです。履歴を更新してください。');
    }
    existing.row[R['状態']] = decision === 'sent' ? 'LINE履歴で送信確認' : 'LINE履歴で未送信確認';
    replyWrite_(config, existing.row, existing.number);
    return replyResult_(existing.row);
  });
}

function replySend_(config, row, number, source, token, messages) {
  let response;
  try {
    if (token) {
      response = replyRequest_(config, 'message/reply', {replyToken: token, messages});
      if (response.code === 400 && response.body.message === 'Invalid reply token') {
        response = null;
        if (!replyPushAllowed_(config, source)) {
          row[R['状態']] = '月間上限';
          replyWrite_(config, row, number);
          return replyResult_(row);
        }
        row[R['方法']] = 'Push';
        replyWrite_(config, row, number);
      }
    }
    if (!response) response = replyRequest_(config, 'message/push', {to: source.conversation, messages}, row[R['送信ID']]);
    row[R['HTTP']] = response.code;
    row[R['LINE受付ID']] = (response.accepted || response.id).slice(0, 150);
    if (response.code === 200 || (row[R['方法']] === 'Push' && response.code === 409 && response.accepted)) {
      row[R['状態']] = 'API受付成功';
      row[R['送信日時']] = new Date().toISOString();
    } else {
      row[R['状態']] = response.code >= 500 ? '結果不明' :
        response.code === 429 && /monthly limit/i.test(response.body.message || '') ? '月間上限' : '送信失敗';
    }
  } catch (_) {
    row[R['状態']] = '結果不明';
  }
  replyWrite_(config, row, number);
  return replyResult_(row);
}

function submitReply(request) {
  const config = replyConfig_();
  const {id, receipt, revision, text, mode, sentAt, quote} = request || {};
  if (!UUID.test(id || '') || !EVENT_ID.test(receipt || '') || typeof revision !== 'string' ||
      typeof text !== 'string' || text.length > 5000 || !['send', 'manual'].includes(mode) ||
      (!text.trim() && !request.attachment) || (mode === 'manual' && request.attachment)) {
    throw new Error('宛先と本文または添付を確認してください。本文は5,000文字までです。');
  }
  const attachment = replyDecodeAttachment_(config, request.attachment);
  const manualAt = mode === 'manual' ? replyIso_(sentAt) : '';
  if (mode === 'manual' && (!manualAt || Date.parse(manualAt) > Date.now() + 60000)) {
    throw new Error('公式LINEアプリで実際に送った日時を指定してください。');
  }
  return replyLock_(() => {
    const book = replyWorkbook_(config);
    const inbound = replyInbound_(book, config, true);
    const source = inbound.find(message => message.id === receipt);
    if (!source) throw new Error('返信先の受信記録を確認できません。');
    const history = replyHistory_(book, config).rows;
    const existing = history.find(({row}) => row[R['送信ID']] === id);
    if (existing) {
      const row = existing.row;
      if (row[R['会話ID']] !== source.conversation || row[R['受信ID']] !== receipt || row[R['本文']] !== text ||
          String(row[R['添付照合値']] || '') !== (attachment?.proof || '') ||
          (row[R['引用']] === 'あり') !== (quote === true && mode === 'send') ||
          (row[R['方法']] === '公式LINEアプリ') !== (mode === 'manual')) throw new Error('送信IDが使用済みです。');
      return replyResult_(row);
    }
    const thread = history.filter(({row}) => row[R['会話ID']] === source.conversation);
    if (replyVersion_(thread) !== revision) throw new Error('別の端末で返信履歴が更新されました。履歴を確認してください。');
    if (mode === 'send' && thread.some(({row}) => ['処理中', '結果不明'].includes(row[R['状態']]))) {
      throw new Error('結果未確認の返信があります。LINE側の履歴を先に確認してください。');
    }
    const named = inbound.filter(message => message.conversation === source.conversation && message.name).pop() || source;
    const label = source.group ? replyGroupInfo_(config, source).name : replyLabel_(named);
    const base = [id, config.env, receipt, source.conversation, source.caseId, label, text];
    const now = new Date().toISOString();
    if (mode === 'manual') {
      const row = [...base, '公式LINEアプリ', '手動記録', now, manualAt, '', '', config.who, '', '', '', '', ''];
      replyWrite_(config, row);
      return replyResult_(row);
    }
    if (!config.enabled || !config.access) throw new Error('この環境では送信が有効になっていません。');
    if (quote === true && attachment?.kind === 'image' && !text.trim()) throw new Error('画像をリプライで送る場合は本文を添えてください。');
    const quoteToken = quote === true ? replyQuoteToken_(source) : '';
    if (quote === true && !quoteToken) throw new Error('この受信には引用情報がありません。引用を外して送信してください。');
    const bot = replyRequest_(config, 'info');
    if (bot.code !== 200 || bot.body.userId !== config.bot || bot.body.basicId !== config.basic) {
      throw new Error('送信先チャネルの設定が一致しません。');
    }
    if (source.group) {
      if (!request.groupLabel) {
        throw new Error('送信していません。返信本文をコピーし、ブラウザでページを再読み込みしてから貼り直してください。');
      }
      const current = replyRequest_(config, 'group/' + source.conversation + '/summary');
      if (current.code !== 200 || current.body.groupId !== source.conversation ||
          !current.body.groupName || current.body.groupName !== label || request.groupLabel !== 'グループ · ' + label) {
        CacheService.getScriptCache().remove('reply-group:' + config.bot + ':group/' + source.conversation + '/summary');
        if (current.code !== 200 || current.body.groupId !== source.conversation || !current.body.groupName)
          throw new Error('送信していません。LINEでグループの参加状態を確認できませんでした。');
        throw new Error('送信していません。グループ名が変わりました。更新した宛先を確認してください。');
      }
    } else if (request.groupLabel) throw new Error('宛先を再確認してください。');
    const usedReply = thread.some(({row}) => row[R['受信ID']] === receipt && row[R['方法']] === 'Reply');
    const token = !usedReply && replyToken_(config, source, Date.now());
    if (!token && !replyPushAllowed_(config, source)) return {state: '月間上限'};
    const row = [...base, token ? 'Reply' : 'Push', '処理中', now, '', '', '', config.who,
      attachment?.name || '', '', attachment?.kind || '', attachment?.proof || '', quoteToken ? 'あり' : ''];
    const number = replyWrite_(config, row);
    if (attachment) {
      try {
        row[R['添付URL']] = replyStoreAttachment_(config, attachment);
        replyWrite_(config, row, number);
      } catch (_) {
        row[R['状態']] = '添付失敗';
        replyWrite_(config, row, number);
        return replyResult_(row);
      }
    }
    const messages = replyMessageObjects_(text, replyAttachmentHistory_(row), quoteToken);
    return replySend_(config, row, number, source, token, messages);
  });
}
