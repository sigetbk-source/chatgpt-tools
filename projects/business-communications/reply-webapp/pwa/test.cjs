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
