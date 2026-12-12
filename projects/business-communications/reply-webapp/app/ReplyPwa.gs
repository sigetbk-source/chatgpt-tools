// The regular GAS UI always requires the signed-in owner.
function manageReplyDevices(action) {
  replyConfig_();
  return replyLock_(() => {
    const store = PropertiesService.getScriptProperties();
    const keys = store.getProperties();
    for (const k of Object.keys(keys)) {
      if (k.startsWith('PWA_DEVICE_') && (action === '解除' || Number(keys[k]) <= Date.now())) store.deleteProperty(k);
    }
    store.deleteProperty('PWA_CODE');
    if (action === '解除') return '';
    if (action !== '登録') throw new Error('操作を確認してください。');
    const code = Utilities.getUuid();
    store.setProperty('PWA_CODE', JSON.stringify({hash:pwaHash_(code), until:Date.now()+300000}));
    return code;
  });
}

function pwaHash_(value) {
  return Utilities.base64EncodeWebSafe(Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256, String(value)));
}

function pwaDispatch_(request) {
  const store = PropertiesService.getScriptProperties();
  const {name, token, args, code} = request;
  const denied = {unauthorized:true};
  if (name === 'pair' && typeof code === 'string' && UUID.test(code)) {
    return replyLock_(() => {
      const entry = JSON.parse(store.getProperty('PWA_CODE') || '{}');
      if (!(entry.until > Date.now()) || entry.hash !== pwaHash_(code)) return denied;
      store.deleteProperty('PWA_CODE');
      const session = Utilities.getUuid() + Utilities.getUuid();
      const monitor = Utilities.getUuid() + Utilities.getUuid();
      const expiry = String(Date.now()+60*86400000);
      store.setProperties({['PWA_DEVICE_user_'+pwaHash_(session)]:expiry,
        ['PWA_DEVICE_badge_'+pwaHash_(monitor)]:expiry});
      return {session, monitor};
    });
  }
  const badge = name === 'badge';
  if (typeof token !== 'string' || token.length !== 72 ||
      !(Number(store.getProperty('PWA_DEVICE_'+(badge?'badge_':'user_')+pwaHash_(token))) > Date.now())) return denied;
  pwaVerified_ = true;
  try {
    if (badge) return {value:replyInbox_('',true)};
    const calls = {getReplyInbox, getReplyAvatars, getReplyAttachmentDownload, markReplyConversationRead,
      recordReplyHistory, resolveReply, submitReply};
    if (typeof name !== 'string' || !Object.prototype.hasOwnProperty.call(calls,name) || !Array.isArray(args)) return denied;
    return {value:calls[name](...args)};
  } catch (e) { return {error:String(e.message || '処理に失敗しました。')}; }
  finally { pwaVerified_ = false; }
}

function doPost(e) {
  let value;
  try { value = pwaDispatch_(JSON.parse(e.postData.contents)); }
  catch (_) { value = {unauthorized:true}; }
  return ContentService.createTextOutput(JSON.stringify(value)).setMimeType(ContentService.MimeType.JSON);
}
