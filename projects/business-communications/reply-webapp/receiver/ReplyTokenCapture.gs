// Add to the existing receiver Apps Script project after reviewing its deployed code.
// Only invoke captureReplyTokens_ for verified, committed LINE webhook events.
const REPLY_TOKEN_TAB = '一時応答トークン';
const REPLY_TOKEN_HEADER = ['イベントID', '環境', 'Bot ID', '会話ID', '期限ミリ秒', '応答トークン'];

function privateReplyTokenSheet_(id) {
  const file = DriveApp.getFileById(id);
  const owner = DriveApp.getRootFolder().getOwner()?.getEmail().toLowerCase();
  if (!owner || file.getOwner()?.getEmail().toLowerCase() !== owner ||
      file.getSharingAccess() !== DriveApp.Access.PRIVATE ||
      file.getEditors().some(user => user.getEmail().toLowerCase() !== owner) || file.getViewers().length) {
    throw new Error('reply_token_file_not_private');
  }
  const sheet = SpreadsheetApp.openById(id).getSheetByName(REPLY_TOKEN_TAB);
  if (!sheet || JSON.stringify(sheet.getRange(1, 1, 1, 6).getValues()[0]) !== JSON.stringify(REPLY_TOKEN_HEADER)) {
    throw new Error('reply_token_sheet_not_initialized');
  }
  return sheet;
}

function pruneReplyTokenSheet_(sheet, now) {
  const last = sheet.getLastRow();
  if (last < 2) return;
  const expiry = sheet.getRange(2, 5, last - 1, 1).getValues();
  for (let index = expiry.length - 1; index >= 0;) {
    if (Number(expiry[index][0]) > now) {
      index--;
      continue;
    }
    const end = index;
    while (index >= 0 && !(Number(expiry[index][0]) > now)) index--;
    sheet.deleteRows(index + 3, end - index);
  }
  SpreadsheetApp.flush();
}

function captureReplyTokens_(config, payload) {
  const id = config.REPLY_TOKEN_SHEET_ID;
  if (!id) return;
  const now = Date.now();
  const bot = config.botId || config.TEST_BOT_ID;
  const ledger = config.sheetId || config.TEST_SHEET_ID;
  if (!['test', 'production'].includes(config.ENVIRONMENT) || !ledger || id === ledger ||
      !/^U[0-9a-f]{32}$/i.test(bot || '') || payload.destination !== bot) return;
  const rows = [];
  for (const event of payload.events) {
    const source = event.source || {};
    const conversation = source.type === 'user' && /^U[0-9a-f]{32}$/i.test(source.userId || '') ? source.userId :
      config.ENVIRONMENT === 'production' && source.type === 'group' && /^C[0-9a-f]{32}$/i.test(source.groupId || '') ?
        source.groupId : '';
    const expires = Number(event.timestamp) + 50000;
    if (event.type === 'message' && event.mode === 'active' && !event.deliveryContext?.isRedelivery &&
        conversation &&
        /^[A-Za-z0-9_-]{1,80}$/.test(event.webhookEventId || '') &&
        /^[A-Za-z0-9_-]{1,128}$/.test(event.replyToken || '') && expires > now && expires <= now + 50000) {
      rows.push([event.webhookEventId, config.ENVIRONMENT, bot, conversation, expires, event.replyToken]);
    }
  }
  if (!rows.length) return;
  privateReplyTokenSheet_(id);
  const liveRows = rows.filter(row => row[4] > Date.now());
  // Sheets appends atomically. Cleanup only removes expired rows from its initial snapshot.
  if (liveRows.length) Sheets.Spreadsheets.Values.append({values: liveRows}, id, "'" + REPLY_TOKEN_TAB + "'!A:F",
    {valueInputOption: 'RAW', insertDataOption: 'INSERT_ROWS'});
}

function purgeExpiredReplyTokens() {
  const id = PropertiesService.getScriptProperties().getProperty('REPLY_TOKEN_SHEET_ID');
  if (!id) return;
  const lock = LockService.getUserLock();
  if (!lock.tryLock(100)) return;
  try {
    pruneReplyTokenSheet_(privateReplyTokenSheet_(id), Date.now());
  } finally {
    lock.releaseLock();
  }
}
