const {test}=require('node:test'), assert=require('node:assert/strict');
const fs=require('node:fs'), vm=require('node:vm'), crypto=require('node:crypto');
test('one-time owner pairing, scoped credentials, revocation',()=>{
  const db={};
  const store={getProperty:k=>db[k],getProperties:()=>({...db}),setProperty:(k,v)=>db[k]=v,
    deleteProperty:k=>delete db[k], setProperties:d=>Object.assign(db,d)};
  const ctx={PropertiesService:{getScriptProperties:()=>store},Utilities:{getUuid:crypto.randomUUID,
    DigestAlgorithm:{SHA_256:1},computeDigest:(_,s)=>crypto.createHash('sha256').update(s).digest(),base64EncodeWebSafe:v=>v.toString('base64url')},
    replyLock_:f=>f(),replyConfig_:()=>{},replyInbox_:()=>({unread:3}),getReplyInbox:()=>5,
    getReplyAvatars(){},getReplyAttachmentDownload(){},markReplyConversationRead(){},recordReplyHistory(){},resolveReply(){},submitReply(){}};
  vm.runInNewContext('let pwaVerified_=false; const UUID=/^[a-f0-9-]{36}$/;'+fs.readFileSync(__dirname+'/../app/ReplyPwa.gs','utf8'),ctx);
  const rpc=ctx.pwaDispatch_, pair={name:'pair',code:ctx.manageReplyDevices('登録')};
  const {session,monitor}=rpc(pair);
  assert.ok(rpc(pair).unauthorized);
  assert.equal(rpc({name:'badge',token:monitor}).value.unread,3);
  const req={name:'getReplyInbox',args:[],token:session};
  assert.ok(rpc({...req,token:monitor}).unauthorized);
  assert.ok(rpc({...req,name:'manageReplyDevices'}).unauthorized);
  assert.equal(rpc(req).value,5);
  ctx.manageReplyDevices('解除');
  assert.ok(rpc(req).unauthorized);
  assert.ok(rpc({name:'badge',token:monitor}).unauthorized);
});

test('Mac fallback alerts on new mail, coalesces push and ignores read decreases',async()=>{
  const events={}, alerts=[], checks=[];
  let interval, box={unread:0,latest:'a'};
  const reg={
    pushManager:{getSubscription:async()=>({})},
    active:{postMessage:data=>events.message({data,waitUntil:p=>checks.push(p)})},
    getNotifications:async()=>alerts.slice(-1),
    showNotification:async(_,options)=>alerts.push(options)
  };
  const ctx={window:{Notification:{}}, Notification:{permission:'granted'},
    document:{createElement:()=>({style:{},setAttribute(){}}),querySelector:()=>({prepend(){},after(){}})},
    navigator:{platform:'MacIntel',serviceWorker:{register:async()=>{},ready:Promise.resolve(reg),addEventListener(){}}},
    self:{registration:reg,addEventListener:(k,f)=>events[k]=f},
    setInterval:fn=>{interval=fn;return 1},atob,Uint8Array,
    fetch:async path=>({ok:true,json:async()=>path==='/push/key'?{key:'AAAA'}:box})};
  for (const file of ['sw.js','client.js']) vm.runInNewContext(fs.readFileSync(__dirname+'/'+file,'utf8'),ctx);
  await new Promise(r=>setImmediate(r));
  const poll=async()=>{await interval();await Promise.all(checks)};
  const push=()=>events.push({data:{json:()=>box},waitUntil:p=>p});
  await poll();
  assert.equal(alerts.length,0);
  box={unread:2,latest:'b'};
  await poll();
  assert.equal(alerts[0].renotify,true);
  await push();
  assert.equal(alerts[1].silent,true);
  box={unread:1,latest:'b'};
  await poll();
  assert.equal(alerts.length,2);
  box={unread:1,latest:'c'};
  await push();
  await poll();
  assert.equal(alerts.length,3);
  assert.equal(alerts[2].renotify,true);
});
