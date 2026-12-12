// Run: node --test test_reply.cjs
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const path = require('node:path');

const app = ['Code.gs', 'ReplyMedia.gs', 'ReplyHistoryImport.gs', 'ReplyQuotaAlerts.gs'].map(file => fs.readFileSync(path.join(__dirname, 'app', file), 'utf8')).join('\n');
const capture = fs.readFileSync(path.join(__dirname, 'receiver/ReplyTokenCapture.gs'), 'utf8');
const html = fs.readFileSync(path.join(__dirname, 'app/Index.html'), 'utf8');
const person = 'U' + '1'.repeat(32);
const other = 'U' + '2'.repeat(32);
const bot = 'U' + '3'.repeat(32);
const email = 'owner@example.invalid';
const operation = '10000000-0000-4000-8000-000000000001';
const configured = {
  REPLY_OWNER_EMAIL: email, REPLY_ENV: 'test', REPLY_LEDGER_ID: 'ledger', REPLY_TOKEN_SHEET_ID: 'tokens',
  REPLY_BOT_ID: bot, REPLY_TEST_BASIC_ID: '@test', REPLY_CHANNEL_ACCESS_TOKEN: 'secret',
  REPLY_TEST_RECIPIENT: person, REPLY_SEND_ENABLED: 'yes'
};

function fixture({token = true, usage = 0, replyCode = 200, replyError = '', uncertain = false,
    media = false, uploadCode = 201, archive = '', incomingFile = '', csv = '', missingLedger = false,
    readCode = 200, readToken = 'lineReadToken', alerts = false, lineLimit = 200,
    pushCode = 200, pushError = ''} = {}) {
  const calls = [], saved = [], mail = [], profileCache = new Map();
  const props = {...configured};
  if (alerts) props.REPLY_QUOTA_ALERTS = 'yes';
  if (media) Object.assign(props,{REPLY_MEDIA_URL:'https://media.example.invalid',REPLY_MEDIA_SECRET:'s'.repeat(32)});
  if (csv) props.REPLY_HISTORY_CSV_ID = 'history-csv';
  let active = email;
  const sourceHeaders = ['受信ID','経路','環境','受信日時','送信者ID','表示名','会話ID','イベントID','メッセージ種別','本文',
    '元ファイル名','案件ID','イベント種別','受信経路詳細','LINE送信元種別','原文ファイルID','URL','保存状態','DriveファイルID'];
  const inboxRow = [ 'event1', 'LINE', 'test', new Date().toISOString(), person, '送信相手', person, 'event1',
    incomingFile ? 'file' : 'text', incomingFile ? '' : '新着', incomingFile, 'case1', 'message', '公式直接', 'user', archive,
    incomingFile ? 'https://drive.google.com/open?id=example' : '', '保存済み', incomingFile ? 'example' : ''];
  const inbox = [sourceHeaders, inboxRow, inboxRow.map((value, i) => [4,6].includes(i) ? other : value)];
  const credentials = [['イベントID','環境','Bot ID','会話ID','期限ミリ秒','応答トークン']];
  if (token) credentials.push(['event1','test',bot,person,Date.now() + 30000,'ephemeral']);
  const book = {
    getName: () => props.REPLY_ENV === 'test' ? '業務連絡台帳（テスト専用）' : '業務連絡台帳（本番専用）',
    getSheetByName: name => sheet(name === '受信履歴' ? inbox : [header, ...saved])
  };
  const sheet = rows => ({getLastRow: () => rows.length, getRange: () => ({getValues: () => rows.map(row => [...row])})});
  const ctx = vm.createContext({
    PropertiesService: {getScriptProperties: () => ({
      getProperties: () => ({...props}), getProperty: key => props[key] ?? null,
      setProperty: (key, value) => { props[key] = value; }
    })},
    Session: {getActiveUser: () => ({getEmail: () => active}), getEffectiveUser: () => ({getEmail: () => email})},
    MailApp: {sendEmail: (...args) => mail.push(args)},
    console: {error: () => {}},
    SpreadsheetApp: {openById: id => id === 'ledger' ? book : {getSheetByName: () => sheet(credentials)}},
    DriveApp: {Access: {PRIVATE:'PRIVATE'}, getFileById: id => {
      if ((id === 'ledger' && missingLedger) || (id === 'history-csv' && !csv)) throw new Error('missing');
      return {
      getSharingAccess: () => 'PRIVATE', getOwner: () => ({getEmail: () => email}), getEditors: () => [], getViewers: () => [],
      isTrashed: () => false, getDownloadUrl: () => 'https://drive.google.com/uc?id=example&export=download',
      getName: () => 'history.csv',
      getSize: () => 256, getBlob: () => ({getDataAsString: () => id === 'history-csv' ? csv :
        JSON.stringify({type:'message',webhookEventId:'event1',source:{userId:person},message:{quoteToken:'exampleQuoteToken',markAsReadToken:readToken}})})
      };
    }},
    Utilities: {formatDate: date => date.toISOString().slice(0, 7), base64Decode: value => Buffer.from(value,'base64'), base64Encode: value => Buffer.from(value).toString('base64'),
      computeDigest: (_,bytes) => require('node:crypto').createHash('sha256').update(bytes).digest(),
      DigestAlgorithm: {SHA_256:'SHA256'}, getUuid: () => '20000000-0000-4000-8000-000000000001',
      parseCsv: text => text.trim().split('\n').map(line => line.split(','))},
    LockService: {getScriptLock: () => ({tryLock: () => true, releaseLock: () => {}})},
    CacheService: {getScriptCache: () => ({get: key => profileCache.get(key) ?? null,
      remove: key => profileCache.delete(key), put: (key, value) => profileCache.set(key, value)})},
    Sheets: {Spreadsheets: {Values: {
      append: (body, id, range, options) => {
        assert.equal(options.valueInputOption, 'RAW');
        saved.push(Array.from(body.values[0]));
        return {updates:{updatedRange:"'返信履歴'!A" + (saved.length + 1) + ':N' + (saved.length + 1)}};
      },
      update: (body, id, range, options) => {
        assert.equal(options.valueInputOption, 'RAW');
        saved[Number(/!A(\d+)/.exec(range)[1]) - 2] = Array.from(body.values[0]);
      }
    }}},
    UrlFetchApp: {fetch: (url, options) => {
      if (url.startsWith('https://media.example.invalid/attachment/')) {
        calls.push({endpoint:'upload', options});
        return {getResponseCode:() => uploadCode};
      }
      const endpoint = url.split('/v2/bot/')[1];
      calls.push({endpoint, options});
      const responses = {
        'info': [200, {userId:bot,basicId:props.REPLY_ENV === 'production' ? '@385tpkyr' : '@test'}],
        'message/quota': [200,{type:'limited',value:lineLimit}],
        'message/quota/consumption': [200,{totalUsage:usage}],
        'message/reply': [replyCode,{message:replyError}],
        'message/push': [pushCode,{message:pushError}],
        'chat/markAsRead': [readCode,{}],
        ['profile/' + person]: [200,{userId:person,pictureUrl:'https://profile.line-scdn.net/ch/v2/p/example'}]
      };
      const [status, result] = responses[endpoint];
      if (uncertain && endpoint === 'message/reply') throw new Error('timed out');
      return {getResponseCode:() => status, getContentText:() => JSON.stringify(result),
        getAllHeaders:() => ({'X-Line-Request-Id':'mock-api-id'})};
    }}
  });
  vm.runInContext(app, ctx);
  const header = vm.runInContext('REPLY_COLUMNS', ctx);
  const request = {id:operation, receipt:'event1', revision:'', text:'=文字列として保存', mode:'send'};
  return {ctx, request, calls, saved, mail, props, credentials, inbox, header, setActive: value => { active = value; }};
}

test('配信枠通知は実効上限の80%から、接近・停止を各月1回だけ本人に送る', () => {
  const near = fixture({token:false, alerts:true, usage:8, lineLimit:10});
  near.ctx.monitorReplyQuota_();
  assert.equal(near.ctx.submitReply(near.request).state,'API受付成功');
  assert.equal(near.mail.length,1);
  assert.equal(near.mail[0][0],email);
  assert.match(near.mail[0][2],/使用 8 \/ 実効上限 10/);
  const blocked = fixture({token:false, alerts:true, usage:11, lineLimit:10});
  assert.equal(blocked.ctx.submitReply(blocked.request).state,'月間上限');
  blocked.ctx.monitorReplyQuota_();
  assert.equal(blocked.mail.length,1);
  assert.match(blocked.mail[0][1],/送信停止/);
  assert.equal(blocked.calls.some(call => call.endpoint === 'message/push'),false);
  assert.equal(blocked.saved.length,0);
});

test('グループの枠不足、トークン失効後の枠不足、LINEの月間上限拒否を通知する', () => {
  const group = groupFixture({alerts:true, usage:197});
  assert.equal(group.ctx.submitReply(group.send).state,'月間上限');
  assert.match(group.mail[0][2],/必要な通数 4 通/);
  const fallback = fixture({alerts:true, usage:20, replyCode:400, replyError:'Invalid reply token'});
  assert.equal(fallback.ctx.submitReply(fallback.request).state,'月間上限');
  assert.equal(fallback.mail.length,1);
  const api = fixture({token:false, alerts:true, pushCode:429, pushError:'You have reached your monthly limit.'});
  assert.equal(api.ctx.submitReply(api.request).state,'月間上限');
  assert.match(api.mail[0][2],/LINE APIが月間上限/);
  const reply = fixture({alerts:true, usage:20});
  assert.equal(reply.ctx.submitReply(reply.request).method,'Reply');
  assert.equal(reply.mail.length,0);
});

test('メールエラーを送信判断に波及させず、保留中の通知を監視で再試行する', () => {
  const {ctx,request,mail} = fixture({token:false,alerts:true,usage:20});
  const sendEmail = ctx.MailApp.sendEmail;
  ctx.MailApp.sendEmail = () => { throw new Error('mail temporarily unavailable'); };
  assert.equal(ctx.submitReply(request).state,'月間上限');
  ctx.MailApp.sendEmail = sendEmail;
  ctx.monitorReplyQuota_();
  assert.equal(mail.length,1);
});

const endpoints = calls => calls.map(call => call.endpoint);

test('Replyを優先し、再送と別端末の古い履歴を止める', () => {
  const {ctx, request, calls, saved} = fixture();
  assert.equal(ctx.submitReply(request).method, 'Reply');
  assert.equal(ctx.submitReply(request).state, 'API受付成功');
  assert.deepEqual(endpoints(calls), ['info','message/reply']);
  assert.equal(saved.length, 1);
  assert.equal(saved[0][6], request.text);
  assert.equal(saved[0][4], 'case1');
  assert.throws(() => ctx.submitReply({...request, id:'20000000-0000-4000-8000-000000000001'}), /別の端末/);
  const rendered = JSON.stringify(ctx.getReplyInbox('event1'));
  assert.match(rendered, /API受付成功/);
  assert.doesNotMatch(rendered, /ephemeral|mock-api-id/);
});

test('期限切れ・明示的な無効トークンはPushに切り替える', () => {
  for (const options of [{token:false},{replyCode:400,replyError:'Invalid reply token'}]) {
    const {ctx,request,calls,saved} = fixture(options);
    assert.equal(ctx.submitReply(request).method, 'Push');
    assert.equal(saved.length, 1);
    assert.equal(calls.at(-1).options.headers['X-Line-Retry-Key'], operation);
    assert.equal(JSON.parse(calls.at(-1).options.payload).to, person);
  }
});

test('月間上限では送信せず、公式アプリからの送信を手動記録できる', () => {
  const {ctx,request,calls,saved} = fixture({token:false,usage:20});
  assert.equal(ctx.submitReply(request).state, '月間上限');
  assert.equal(saved.length, 0);
  assert.equal(ctx.submitReply({...request,mode:'manual',sentAt:new Date().toISOString()}).state, '手動記録');
  assert.doesNotMatch(endpoints(calls).join(' '), /push|reply/);
  assert.equal(saved.length, 1);
});

test('結果不明のReplyを自動でPushせず、履歴の確認後に送信を再開できる', () => {
  const {ctx,request,calls} = fixture({uncertain:true});
  assert.equal(ctx.submitReply(request).state, '結果不明');
  assert.deepEqual(endpoints(calls), ['info','message/reply']);
  assert.equal(ctx.getReplyInbox('event1').active.unresolved, true);
  assert.equal(ctx.resolveReply(operation,'sent').state, 'LINE履歴で送信確認');
  assert.equal(ctx.getReplyInbox('event1').active.unresolved, false);
});

test('所有者とテスト宛先をサーバーで制限', () => {
  const {ctx,request,calls,props,setActive} = fixture();
  setActive('other@example.invalid');
  assert.throws(() => ctx.getReplyInbox('event1'), /権限/);
  setActive(email);
  props.REPLY_TEST_RECIPIENT = other;
  assert.throws(() => ctx.submitReply({...request,receipt:'another'}), /受信記録/);
  assert.equal(calls.length, 0);
});

test('登録済みの相手のLINE画像だけを取得してキャッシュする', () => {
  const {ctx,calls} = fixture();
  const result = ctx.getReplyAvatars(['event1','missing']);
  assert.equal(result.event1, 'https://profile.line-scdn.net/ch/v2/p/example');
  assert.equal(result.missing, undefined);
  assert.equal(ctx.getReplyAvatars(['event1']).event1, result.event1);
  assert.deepEqual(endpoints(calls), ['profile/' + person]);
});

test('画像はLINE画像、一般ファイルはリンクで送り、添付を一度だけ記録する', () => {
  for (const [kind, name, data] of [['file','資料.pdf','hello'],['image','写真.jpg','\xff\xd8\xfffakeJPEG']]) {
    const {ctx,request,calls,saved} = fixture({media:true});
    const input = {...request,text:'',attachment:{name,kind,share:true,content:Buffer.from(data,'latin1').toString('base64')}};
    assert.equal(ctx.submitReply(input).state,'API受付成功');
    assert.equal(ctx.submitReply(input).state,'API受付成功');
    assert.deepEqual(endpoints(calls),['info','upload','message/reply']);
    const [message] = JSON.parse(calls.at(-1).options.payload).messages;
    assert.equal(message.type, kind === 'file' ? 'text' : 'image');
    assert.match(message.type === 'text' ? message.text : message.previewImageUrl, /https:\/\/media\.example\.invalid/);
    assert.equal(saved[0][14],name);
    assert.equal(saved.length,1);
  }
});

test('受信ファイルの名前・保存状態・Driveリンクを会話に表示する', () => {
  const {ctx} = fixture({incomingFile:'制作メモ.pdf'});
  const {conversations,active} = ctx.getReplyInbox('event1');
  assert.equal(conversations[0].preview,'制作メモ.pdf');
  const item = active.timeline[0];
  assert.equal(item.attachment.url,'https://drive.google.com/open?id=example');
  assert.equal(item.attachment.state,'保存済み');
  assert.equal(item.attachment.downloadable,true);
  assert.equal(item.direction,'in');
  assert.equal(ctx.getReplyAttachmentDownload('event1'),'https://drive.google.com/uc?id=example&export=download');
  assert.throws(() => ctx.getReplyAttachmentDownload('missing'), /保存先/);
});

test('会話一覧は最後の受信または送信済み返信の時刻で並べ、返信先は受信IDを維持する', () => {
  const {ctx, inbox, props, saved, header} = fixture();
  props.REPLY_ENV = 'production';
  const at = hour => `2026-12-10T${hour}:00:00.000Z`;
  const receive = (id, hour, user) => {
    const row = [...inbox[1]];
    Object.assign(row, {0:id, 2:'production', 3:at(hour), 4:user, 6:user, 7:id});
    return row;
  };
  inbox.splice(1, 2, receive('first', '10', person), receive('second', '11', other), receive('older', '09', person));
  const record = (state, hour, user) => {
    const values = {'環境':'production', '会話ID':user, '本文':'返信本文', '状態':state, '送信日時':at(hour)};
    saved.push(Array.from(header, column => values[column] || ''));
  };
  assert.equal(ctx.getReplyInbox().conversations[0].id, 'second');
  record('API受付成功', '12', person);
  record('送信失敗', '13', other);
  const {conversations, active} = ctx.getReplyInbox('first');
  assert.deepEqual(Array.from(conversations, item => item.id), ['first', 'second']);
  assert.equal(conversations[0].at, at('12'));
  assert.equal(conversations[0].preview, '返信本文');
  assert.equal(active.latestId, 'first');
});

test('CSVの送信行だけを記録し、同じCSVの再取込は重複扱いにする', () => {
  const csv = '会話ID,送信日時,方向,本文\n' + person + ',2026/01/01 10:30,送信,確認しました\n' +
    person + ',2026/01/01 09:30,受信,よろしくお願いします';
  const {ctx,saved,calls} = fixture({csv});
  assert.equal(ctx.recordReplyHistory().newRows,1);
  assert.equal(ctx.recordReplyHistory().duplicates,1);
  assert.equal(saved.length,1);
  assert.equal(calls.length,0);
});

test('記録ボタンは台帳と転記元の欠落を別々に報告する', () => {
  const missing = fixture({missingLedger:true});
  assert.throws(() => missing.ctx.recordReplyHistory(), /台帳ファイルが見つからない/);
  const source = fixture();
  assert.throws(() => source.ctx.recordReplyHistory(), /転記元の履歴CSVが設定されていません/);
  source.props.REPLY_HISTORY_CSV_ID = 'history-csv';
  assert.throws(() => source.ctx.recordReplyHistory(), /転記元の履歴CSVが見つからない/);
  assert.equal(source.saved.length,0);
});

test('添付保管に失敗したらLINEに送らない', () => {
  const {ctx,request,calls} = fixture({media:true,uploadCode:500});
  assert.equal(ctx.submitReply({...request,attachment:{name:'資料.pdf',kind:'file',share:true,content:'aGVsbG8='}}).state,'添付失敗');
  assert.deepEqual(endpoints(calls),['info','upload']);
});

test('リプライは一致する原文の引用トークンをLINEにだけ渡す', () => {
  const {ctx,request,calls} = fixture({archive:'archive'});
  assert.equal(ctx.submitReply({...request,quote:true}).state,'API受付成功');
  assert.equal(JSON.parse(calls.at(-1).options.payload).messages[0].quoteToken,'exampleQuoteToken');
  assert.doesNotMatch(JSON.stringify(ctx.getReplyInbox('event1')), /exampleQuoteToken/);
});

test('有効な新着の応答トークンを個人と本番グループの会話ID別に保管する', () => {
  const stored = [];
  const rows = [['イベントID','環境','Bot ID','会話ID','期限ミリ秒','応答トークン'],
    ['old','test',bot,person,Date.now()-5000,'expired'],
    ['invalid','test',bot,person,'invalid','expired']];
  const ctx = vm.createContext({
    DriveApp: {Access:{PRIVATE:'PRIVATE'}, getRootFolder: () => ({getOwner: () => ({getEmail: () => email})}), getFileById: () => ({
      getSharingAccess: () => 'PRIVATE', getOwner: () => ({getEmail: () => email}), getEditors: () => [], getViewers: () => []
    })},
    LockService: {getScriptLock: () => ({tryLock: () => false}),
      getUserLock: () => ({tryLock: () => true,releaseLock: () => {}})},
    PropertiesService: {getScriptProperties: () => ({getProperty: () => 'tokens'})},
    SpreadsheetApp: {flush: () => {}, openById: () => ({getSheetByName: () => ({
      getLastRow: () => rows.length, getRange: (row) => ({getValues:() => row === 1 ? [rows[0]] : rows.slice(1).map(r=>[r[4]])}),
      deleteRows: (start,count) => rows.splice(start-1,count)
    })})},
    Sheets: {Spreadsheets:{Values:{append: body => {
      stored.push(...body.values);
      rows.push(...body.values);
    }}}}
  });
  vm.runInContext(capture,ctx);
  const event = {type:'message',mode:'active',timestamp:Date.now(),webhookEventId:'event1',source:{type:'user',userId:person},replyToken:'shortToken'};
  ctx.captureReplyTokens_({ENVIRONMENT:'test',REPLY_TOKEN_SHEET_ID:'tokens',botId:bot,sheetId:'ledger'},
    {destination:bot,events:[event,{...event,webhookEventId:'event2',deliveryContext:{isRedelivery:true}}]});
  assert.equal(stored.length,1);
  assert.equal(stored[0][0],'event1');
  assert.equal(rows.length,4);
  ctx.purgeExpiredReplyTokens();
  assert.deepEqual(rows.slice(1).map(row => row[0]), ['event1']);
  const groupId = 'C'+'9'.repeat(32);
  const payload = {destination:bot,events:[{...event,webhookEventId:'group1',source:{type:'group',groupId,userId:person}}]};
  for (const ENVIRONMENT of ['test','production'])
    ctx.captureReplyTokens_({ENVIRONMENT,REPLY_TOKEN_SHEET_ID:'tokens',botId:bot,sheetId:'ledger'},payload);
  assert.equal(stored.length,2);
  assert.equal(stored[1][3],groupId);
});

test('Chromeに渡す画面のスクリプトを構文解析できる', () => {
  assert.doesNotThrow(() => new vm.Script(html.match(/<script>([\s\S]*?)<\/script>/)[1]));
});

test('個人とグループは確認なしで一度だけ送信し、宛先を維持する', async () => {
  assert.doesNotMatch(html,/send-confirmation|confirmReplySend/);
  for (const group of [true,false]) {
    const calls=[];
    const field={value:'本文',reportValidity:()=>true};
    const ctx=vm.createContext({
      locked:false,loading:false,selected:'a',attached:null,quoteSelected:false,draftId:operation,
      model:{enabled:true,active:{id:'a',latestId:'a',group,label:'グループ · 制作班',revision:''}},
      $:()=>field,say(){},updateControls(){},resetAttachment(){},refresh(){},
      call(name,data){calls.push([name,data]);return Promise.resolve({state:'API受付成功'});}
    });
    vm.runInContext(html.slice(html.indexOf('    async function submit()'),html.indexOf("    $('composer').onsubmit")),ctx);
    await Promise.all([ctx.submit(),ctx.submit()]);
    assert.equal(calls.length,1);
    assert.equal(calls[0][0],'submitReply');
    assert.equal(calls[0][1].groupLabel,group?'グループ · 制作班':'');
    assert.equal(field.value,'');
  }
});

test('旧画面からグループ名なしで送信した場合は履歴作成前に再読み込みを案内する',()=>{
  const {ctx,send,calls,saved}=groupFixture();
  assert.throws(()=>ctx.submitReply({...send,groupLabel:undefined}),/本文をコピー/);
  assert.equal(saved.length,0);
  assert.ok(!calls.some(c=>c.endpoint.startsWith('message/')));
});

test('未読の起点を初回表示時に保存し、既存の受信を未読に数えない', () => {
  const {ctx, calls} = fixture();
  assert.equal(ctx.getReplyInbox().conversations[0].unread, 0);
  assert.deepEqual(calls, []);
});

test('表示済みの受信まで既読を返し、後続受信を残し、同じ既読を再送しない', () => {
  const {ctx, calls, props, inbox} = fixture({archive:'archive'});
  props[['reply-read','test',bot,'ledger','start'].join(':')] = '2000-01-01T00:00:00.000Z';
  const newer = [...inbox[1]];
  newer[0] = newer[7] = 'event2';
  newer[3] = '2099-01-01T00:00:00.000Z';
  inbox.push(newer);
  assert.equal(ctx.getReplyInbox().conversations[0].unread, 2);
  assert.deepEqual(calls, []);
  assert.equal(ctx.markReplyConversationRead('event1').line, 'sent');
  assert.equal(ctx.getReplyInbox().conversations[0].unread, 1);
  assert.equal(ctx.markReplyConversationRead('event1').line, 'sent');
  assert.deepEqual(endpoints(calls), ['chat/markAsRead']);
  assert.deepEqual(JSON.parse(calls[0].options.payload), {markAsReadToken:'lineReadToken'});
});

test('LINEの既読が失敗しても閲覧を記録し、次の閲覧で再試行する', () => {
  const {ctx, calls, props} = fixture({archive:'archive', readCode:503});
  props[['reply-read','test',bot,'ledger','start'].join(':')] = '2000-01-01T00:00:00.000Z';
  assert.equal(ctx.markReplyConversationRead('event1').line, 'failed');
  assert.equal(ctx.getReplyInbox().conversations[0].unread, 0);
  assert.equal(ctx.markReplyConversationRead('event1').line, 'failed');
  assert.deepEqual(endpoints(calls), ['chat/markAsRead','chat/markAsRead']);
});

test('原文と受信の照合に失敗した場合はLINEへ既読を返さない', () => {
  const {ctx, inbox, calls} = fixture({archive:'archive'});
  inbox[1][7] = 'differentEvent';
  assert.equal(ctx.markReplyConversationRead('event1').line, 'no-token');
  assert.deepEqual(calls, []);
  assert.throws(() => ctx.markReplyConversationRead('missing'), /対象が見つかりません/);
});

test('production groups isolate participants, direct chats, reads and forwarding', () => {
  const {ctx, inbox, props, request} = fixture({incomingFile:'sample.docx'});
  const group = 'C' + 'a'.repeat(32);
  inbox[0].push('LINEグループID','転送受付');
  inbox.length = 2;
  const add = (id, user, route = '一般グループ', flag = '', gid = group) => {
    const row = [...inbox[1],gid,flag];
    row[0] = row[7] = id;
    row[4] = user;
    row[5] = '';
    row[6] = group;
    row[13] = route;
    row[14] = 'group';
    inbox.push(row);
  };
  add('group1',person);
  add('group2',other);
  add('forward1',person,'転送用');
  add('forward2',person,'一般グループ','対象');
  add('wrongId',person,'一般グループ','','C' + 'b'.repeat(32));
  assert.equal(ctx.getReplyInbox().conversations.length,1);
  props.REPLY_ENV = 'production';
  props[ctx.replyReadKey_(ctx.replyConfig_(),'start')] = '2000-01-01';
  for (const row of inbox.slice(1)) row[2] = 'production';
  ctx.replyRequest_ = (_,route) => {
    const userId = route.split('/').pop();
    return {code:200,body:userId === 'summary' ? {groupId:group,groupName:'制作班',pictureUrl:'https://profile.line-scdn.net/group'} :
      {userId,displayName:userId === person ? '甲' : '乙'}};
  };
  const result = ctx.getReplyInbox('group2');
  assert.equal(result.conversations.length,2);
  assert.equal(result.active.group,true);
  assert.deepEqual(Array.from(result.active.timeline,x=>x.sender),['甲','乙']);
  const item = result.conversations.find(x=>x.id === 'group2');
  assert.equal(item.unread,2);
  assert.match(item.label,/制作班/);
  assert.equal(item.preview,'乙：sample.docx');
  assert.equal(ctx.getReplyAvatars(['group2']).group2,'https://profile.line-scdn.net/group');
  assert.match(ctx.getReplyAttachmentDownload('group2'),/drive.google/);
  assert.throws(()=>ctx.submitReply({...request,receipt:'forward1'}),/返信先/);
  assert.equal(ctx.markReplyConversationRead('group2').line,'no-token');
  const after = ctx.getReplyInbox().conversations;
  assert.equal(after.find(x=>x.id === 'event1').unread,1);
  assert.equal(after.find(x=>x.id === 'group2').unread,0);
});

test('read token must belong to the selected group', () => {
  const {ctx} = fixture();
  const conversation = 'C'+'a'.repeat(32);
  const source = {archive:'archive',event:'g1',user:person,group:true,conversation};
  const record = {type:'message',webhookEventId:'g1',source:{userId:person,type:'group',groupId:conversation},message:{markAsReadToken:'sample'}};
  ctx.DriveApp.getFileById = () => ({getSharingAccess:()=> 'PRIVATE',getSize:()=>250,
    getBlob:()=>({getDataAsString:()=>JSON.stringify(record)})});
  assert.equal(ctx.replyArchivedMessage_(source).markAsReadToken,'sample');
  record.source.groupId = 'C'+'b'.repeat(32);
  assert.equal(ctx.replyArchivedMessage_(source),null);
});

function groupFixture(options={}) {
  const f=fixture({media:true,...options});
  const {inbox,ctx,props,credentials}=f;
  const group='C'+'9'.repeat(32);
  props.REPLY_ENV='production';
  inbox[0].push('LINEグループID','転送受付');
  inbox.length=2;
  inbox[1][2]='production';
  const row=[...inbox[1],group,''];
  row[0]=row[7]='g1';
  row[6]=group;
  row[13]='一般グループ';
  row[14]='group';
  inbox.push(row);
  const real=ctx.replyRequest_;
  ctx.replyRequest_=(config,path,...args)=>{
    if(path==='group/'+group+'/member/'+person) return {code:200,body:{userId:person,displayName:'テスト',pictureUrl:'https://profile.line-scdn.net/member'}};
    if(path==='group/'+group+'/summary') return {code:200,body:{groupId:group,groupName:'制作班'}};
    if(path==='group/'+group+'/members/count') return {code:200,body:{count:4}};
    return real(config,path,...args);
  };
  credentials.push(['g1','production',bot,person,Date.now()+30000,'directToken']);
  if(options.live) credentials.push(['g1','production',bot,group,Date.now()+30000,'groupToken']);
  return {...f,group,send:{...f.request,receipt:'g1',groupLabel:'グループ · 制作班'}};
}
test('group push targets group only, keeps history separate and deduplicates',()=>{
  const {ctx,send,group,saved,calls}=groupFixture();
  assert.equal(ctx.submitReply(send).state,'API受付成功');
  ctx.submitReply(send);
  assert.equal(saved.length,1);
  assert.equal(saved[0][3],group);
  assert.equal(saved[0][5],'制作班');
  assert.equal(ctx.getReplyInbox('event1').active.timeline.length,1);
  assert.equal(ctx.getReplyInbox('g1').active.timeline.length,2);
  assert.equal(ctx.getReplyInbox('g1').active.timeline[0].senderAvatar,'https://profile.line-scdn.net/member');
  assert.equal(JSON.parse(calls.at(-1).options.payload).to,group);
  assert.equal(calls.filter(x=>x.endpoint==='message/push').length,1);
  assert.throws(()=>ctx.submitReply({...send,id:'30000000-0000-4000-8000-000000000001'}),/更新/);
});
test('group reply token, quote and attachment use the same conversation',()=>{
  const {ctx,send,group,calls}=groupFixture({live:true});
  ctx.replyArchivedMessage_=s=>s.conversation===group?{quoteToken:'testQuote'}:null;
  const result=ctx.submitReply({...send,quote:true,attachment:{name:'資料.pdf',kind:'file',share:true,content:'aGVsbG8='}});
  assert.equal(result.state,'API受付成功');
  const body=JSON.parse(calls.at(-1).options.payload);
  assert.equal(body.replyToken,'groupToken');
  assert.equal(body.messages[0].quoteToken,'testQuote');
  assert.ok(endpoints(calls).includes('upload'));
});
test('wrong group, insufficient quota and unknown delivery cannot cause personal push',()=>{
  const a=groupFixture({usage:197});
  assert.throws(()=>a.ctx.submitReply({...a.send,groupLabel:'別グループ'}),/グループ名/);
  assert.equal(a.ctx.submitReply(a.send).state,'月間上限');
  assert.equal(a.saved.length,0);
  const b=groupFixture({live:true,uncertain:true});
  assert.equal(b.ctx.submitReply(b.send).state,'結果不明');
  assert.ok(!endpoints(b.calls).includes('message/push'));
  const c=groupFixture({live:true,replyCode:400,replyError:'Invalid reply token'});
  assert.equal(c.ctx.submitReply(c.send).state,'API受付成功');
  assert.equal(JSON.parse(c.calls.at(-1).options.payload).to,c.group);
});
