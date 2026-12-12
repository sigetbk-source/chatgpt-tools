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
  const ctx={location:{hash:""},window:{Notification:{},addEventListener(){}}, Notification:{permission:'granted'},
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

test('preview endpoint requires a session and never marks read or relays outgoing text',async()=>{
  const src=fs.readFileSync(__dirname+'/worker.mjs','utf8').replace(/^import .*;$/gm,'').split('export default')[0];
  const latest='2026-12-13T02:00:00.000Z', since='2026-12-13T01:59:00.000Z';
  const rows=[
    {label:'グループ · 編集',preview:'田中：了解です',id:'a',at:latest,unread:2},
    {label:'山田',preview:'受信画像',id:'b',at:latest,unread:1},
    {label:'鈴木',preview:'secret',id:'c',at:latest,unread:0},
    {label:'林',preview:'sent',id:'d',at:'2026-12-13T01:59:55.000Z',unread:1}
  ];
  const calls=[];
  const ctx={Response,URL,fetch:async(_,opts)=>{
    const req=JSON.parse(opts.body);calls.push(req.name);
    return Response.json({value:req.args[0]?{active:{timeline:[{direction:'in',id:'d',at:since,text:'old'}]}}:{conversations:rows}});
  }};
  vm.runInNewContext(src,ctx);
  const req=(cookie='')=>new Request('https://example.org/push/preview',{method:'POST',
    headers:{cookie,origin:'https://example.org','X-Reply-App':'1'},body:JSON.stringify({latest,since})});
  assert.equal((await ctx.handle(req(),{})).status,401);
  const data=await (await ctx.handle(req('__Host-reply='+'a'.repeat(72)),{})).json();
  assert.deepEqual(data.notices,[{id:'a',title:'編集',body:'田中：了解です'},{id:'b',title:'山田',body:'画像を送信しました'}]);
  assert.deepEqual(calls,['getReplyInbox','getReplyInbox']);
  assert.equal(ctx.previewBody('[sticker]'),'スタンプを送信しました');
  assert.match(ctx.previewBody('sample.pdf'),/ファイルを送信/);
});
test('notification routes a receipt to an open or closed window and falls back on timeout', async()=>{
  const events={}, notices=[], opened=[];
  let windows=[], offline=false;
  const ctx={AbortSignal,navigator:{},fetch:async()=>{if(offline)throw Error();return Response.json({notices:[{title:'name',body:'hello',id:'r-1'}]})},
    self:{addEventListener:(t,f)=>events[t]=f,registration:{showNotification:(title,opts)=>notices.push({title,...opts})},
      clients:{matchAll:async()=>windows,openWindow:url=>opened.push(url)}}};
  vm.runInNewContext(fs.readFileSync(__dirname+'/sw.js','utf8'),ctx);
  const push=()=>events.push({data:{json:()=>({latest:'now',unread:2})},waitUntil:p=>p});
  await push(); assert.equal(notices[0].title,'name');assert.equal(notices[0].body,'hello');
  const click=()=>new Promise(resolve=>events.notificationclick({notification:{...notices[0],close(){}},waitUntil:resolve}));
  await click(); assert.equal(opened[0],'/#receipt=r-1');
  windows=[{focus(){},postMessage:m=>opened.push(m.id)}]; await click(); assert.equal(opened[1],'r-1');
  offline=true;await push();assert.match(notices[1].body,/2件/);
});

test('notification navigation waits for startup and preserves a declined draft switch',()=>{
  const src=fs.readFileSync(__dirname+'/client.js','utf8');
  const page=fs.readFileSync(__dirname+'/../app/Index.html','utf8');
  let retry,listener,confirmed=0;
  const ctx={window:{addEventListener(){}},location:{hash:'#receipt=abc'},history:{replaceState(){}},
    navigator:{serviceWorker:{addEventListener:(type,cb)=>listener=cb}},
    document:{hidden:false},loading:true,locked:false,model:{},attached:null,
    $:()=>({value:'draft'}),confirm:()=>{confirmed++;return false},setTimeout:f=>{retry=f},clearTimeout(){}};
  vm.runInNewContext(page.slice(page.indexOf('    function selectReceipt('),page.indexOf("    $('message').oninput"))+
    src.slice(src.indexOf('  function openNotification('),src.indexOf('  void prepare();')),ctx);
  assert.equal(confirmed,0);
  ctx.loading=false;retry();
  assert.equal(confirmed,1);
  listener({data:{type:'open-receipt',id:'unsafe?'}});
  assert.equal(confirmed,1);
});

test('Mac upgrades a count-only banner to a persistent preview when the push fetch fails',async()=>{
  const events={},active=[],shown=[];
  const reg={getNotifications:async()=>[...active],showNotification:async(title,opts)=>{
    const n={title,...opts,close(){active.splice(active.indexOf(n),1)}};
    shown.push(n);active.push(n);
  }};
  const ctx={AbortSignal,navigator:{},fetch:async()=>{throw Error('offline')},
    self:{addEventListener:(type,cb)=>events[type]=cb,registration:reg}};
  vm.runInNewContext(fs.readFileSync(__dirname+'/sw.js','utf8'),ctx);
  const data={unread:3,latest:'2026-12-12T17:08:00.000Z'};
  await events.push({data:{json:()=>data},waitUntil:p=>p});
  assert.equal(shown[0].requireInteraction,true);
  const local=()=>new Promise(resolve=>events.message({data:{...data,type:'mac-inbox',
    notices:[{id:'abc',title:'送信者',body:'te-sutu'}]},waitUntil:resolve}));
  await local();await local();
  assert.equal(active.length,1);assert.equal(shown.length,2);
  assert.equal(active[0].body,'te-sutu');assert.equal(active[0].title,'送信者');
  assert.equal(active[0].requireInteraction,true);assert.ok(!active[0].silent);
});
test('desktop check and background preview both use the authenticated session', async()=>{
  const src=fs.readFileSync(__dirname+'/worker.mjs','utf8').replace(/^import .*;$/gm,'').split('export default')[0];
  const token='a'.repeat(72), latest='2026-12-12T17:08:00.000Z',since='2026-12-12T17:07:00.000Z';
  const ctx={Response,URL,crypto:crypto.webcrypto,TextEncoder,fetch:async(_,opts)=>{
    const req=JSON.parse(opts.body);
    if(req.name==='badge'){assert.equal(req.token,'monitor');return Response.json({value:{unread:3,latest}})}
    assert.equal(req.name,'getReplyInbox');assert.equal(req.token,token);
    return Response.json({value:{conversations:[{id:'abc',label:'送信者',preview:'te-sutu',at:latest.slice(0,19)+'Z',unread:3}]}});
  }};
  vm.runInNewContext(src,ctx);
  const headers={origin:'https://example.org',cookie:'__Host-reply='+token,'X-Reply-App':'1','X-Latest':latest,'X-Since':since};
  for (const request of [new Request('https://example.org/push/preview',{headers}),
    new Request('https://example.org/push/check',{method:'POST',headers,body:JSON.stringify({since,previousUnread:2})})]){
    const res=await ctx.handle(request,{STATE:{get:async()=>Response.json({monitor:'monitor'})}});
    assert.equal(res.headers.get('cache-control'),'no-store');
    assert.deepEqual((await res.json()).notices,[{id:'abc',title:'送信者',body:'te-sutu'}]);
  }
});
