const REPLY_IMPORT_COLUMNS = [
  ['会話ID','LINEユーザーID','User ID','userId','グループID','Group ID','groupId'],
  ['送信日時','日時','Date Time','Timestamp'],
  ['方向','送受信区分','Direction'],
  ['本文','メッセージ内容','Message','Content']
];

function replyImportDate_(value) {
  const date = String(value || '').trim();
  if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/.test(date)) return replyIso_(date);
  const local = /^(\d{4})[/-](\d{1,2})[/-](\d{1,2})[ T](\d{1,2}):(\d{2})(?::(\d{2}))?$/.exec(date);
  if (!local) return '';
  const [,year,month,day,hour,minute,second='00'] = local;
  const pad = value => value.padStart(2,'0');
  return replyIso_(year + '-' + pad(month) + '-' + pad(day) + 'T' + pad(hour) + ':' + minute + ':' + second + '+09:00');
}

function replyImportPlan_(config, csv, book = replyWorkbook_(config)) {
  if (typeof csv !== 'string' || !csv.trim() || csv.length > 2000000) throw new Error('CSVは2MB以下のファイルを指定してください。');
  const data = Utilities.parseCsv(csv.replace(/^\uFEFF/,''));
  const columns = data.shift().map(cell => cell.trim().toLowerCase());
  const positions = REPLY_IMPORT_COLUMNS.map(aliases => columns.findIndex(column =>
    aliases.some(alias => alias.toLowerCase() === column)));
  if (positions.includes(-1)) throw new Error('CSVに会話ID・送信日時・方向・本文の列が必要です。対応する列名を確認してください。');
  if (data.length > 10000) throw new Error('1ファイルは1万行以下にしてください。');
  const latest = new Map(replyInbound_(book, config, true).map(source => [source.conversation,source]));
  const identity = (user,at,text) => JSON.stringify([user,at.slice(0,19),text]);
  const known = new Set(replyHistory_(book,config).rows.flatMap(({row}) => {
    const at = replyIso_(row[R['送信日時']]);
    return at ? [identity(row[R['会話ID']],at,row[R['本文']])] : [];
  }));
  const counts = {newRows:0,duplicates:0,unmatched:0,skipped:0};
  const rows = [];
  for (const record of data) {
    const [user,rawTime,direction,text] = positions.map(index => record[index] || '');
    if (!['送信','out','outgoing','sent'].includes(direction.trim().toLowerCase()) ||
        !text.trim() || text.length > 5000) { counts.skipped++; continue; }
    const at = replyImportDate_(rawTime);
    const source = latest.get(user.trim());
    if (!source || !at || Date.parse(at) > Date.now() + 60000) { counts.unmatched++; continue; }
    const key = identity(source.conversation,at,text);
    if (known.has(key)) { counts.duplicates++; continue; }
    known.add(key);
    rows.push([Utilities.getUuid(),config.env,source.id,source.conversation,source.caseId,source.group ? replyGroupInfo_(config, source).name : replyLabel_(source),text,'公式LINEアプリ',
      '手動記録',new Date().toISOString(),at,'','',config.who,'','','','','']);
    counts.newRows++;
  }
  return {rows,counts};
}

function recordReplyHistory() {
  const config = replyConfig_();
  return replyLock_(() => {
    const book = replyWorkbook_(config,true);
    if (!config.historyCsvId) throw new Error('転記元の履歴CSVが設定されていません。');
    let file;
    try {
      file = DriveApp.getFileById(config.historyCsvId);
      if (file.isTrashed()) throw new Error('history_csv_trashed');
    } catch (_) {
      throw new Error('転記元の履歴CSVが見つからないか、開く権限がありません。');
    }
    if (!/\.csv$/i.test(file.getName()) || file.getSize() > 2000000) {
      throw new Error('転記元は2MB以下の履歴CSVを指定してください。');
    }
    const blob = file.getBlob();
    const utf8 = blob.getDataAsString('UTF-8');
    const csv = utf8.includes('\uFFFD') ? blob.getDataAsString('Shift_JIS') : utf8;
    const {rows,counts} = replyImportPlan_(config,csv,book);
    if (rows.length) Sheets.Spreadsheets.Values.append({values:rows},config.ledger,"'" + REPLY_TAB + "'!A:" + REPLY_LAST_COLUMN,
      {valueInputOption:'RAW',insertDataOption:'INSERT_ROWS'});
    return counts;
  });
}
