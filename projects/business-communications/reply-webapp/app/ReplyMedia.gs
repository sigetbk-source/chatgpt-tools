const REPLY_MEDIA_PATH = /\/attachment\/([0-9a-f-]{36})$/;

function replyMediaSettings_(props) {
  const url = String(props.REPLY_MEDIA_URL || '').replace(/\/$/, '');
  const secret = String(props.REPLY_MEDIA_SECRET || '');
  return /^https:\/\/[a-z0-9.-]+$/i.test(url) && /^[A-Za-z0-9_-]{32,160}$/.test(secret) ? {url, secret} : null;
}

function replyDecodeAttachment_(config, input) {
  if (!input) return null;
  if (!config.media) throw new Error('添付機能が未設定です。本文のみ送信できます。');
  const {name, kind, content, share} = input;
  const limit = kind === 'image' ? 900000 : 10000000;
  if (share !== true || !['image','file'].includes(kind) || typeof name !== 'string' || !name.trim() ||
      name.length > 120 || /[\/\\\x00-\x1f\x7f]/.test(name) || typeof content !== 'string' ||
      content.length > Math.ceil(limit / 3) * 4 || !/^[A-Za-z0-9+/]+={0,2}$/.test(content)) {
    throw new Error('添付名、容量とリンク共有の確認を見直してください。');
  }
  const bytes = Utilities.base64Decode(content);
  if (!bytes.length || bytes.length > limit || (kind === 'image' &&
      ((bytes[0] & 255) !== 255 || (bytes[1] & 255) !== 216 || (bytes[2] & 255) !== 255))) {
    throw new Error('添付の形式または容量が無効です。');
  }
  const hash = Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256, bytes);
  return {name, kind, bytes, proof: JSON.stringify([kind, name, Utilities.base64Encode(hash)])};
}

function replyStoreAttachment_(config, attachment) {
  const url = config.media.url + '/attachment/' + Utilities.getUuid().toLowerCase();
  const response = UrlFetchApp.fetch(url, {
    method:'put', contentType:attachment.kind === 'image' ? 'image/jpeg' : 'application/octet-stream',
    headers:{Authorization:'Bearer ' + config.media.secret, 'X-File-Name':encodeURIComponent(attachment.name)},
    payload:attachment.bytes, followRedirects:false, muteHttpExceptions:true
  });
  if (response.getResponseCode() !== 201) throw new Error('attachment_upload_failed');
  return url;
}

function replyAttachmentHistory_(row) {
  const name = row[R['添付名']];
  if (!name) return null;
  const recorded = String(row[R['添付URL']] || '');
  // Keep previously delivered links readable if the attachment host changes.
  const url = /^https:\/\/[a-z0-9.-]+\//i.test(recorded) && REPLY_MEDIA_PATH.test(recorded) ? recorded : '';
  return {name, url, kind:row[R['添付種別']]};
}

function replyMessageObjects_(text, attachment, quoteToken = '') {
  const messages = [];
  if (text.trim()) messages.push({type:'text', text});
  if (attachment?.kind === 'image') {
    messages.push({type:'image', originalContentUrl:attachment.url, previewImageUrl:attachment.url});
  } else if (attachment) {
    messages.push({type:'text', text:attachment.name + '\n' + attachment.url});
  }
  if (quoteToken) {
    const quoted = messages.find(message => message.type === 'text');
    if (quoted) quoted.quoteToken = quoteToken;
  }
  return messages;
}

function replyArchivedMessage_(source) {
  if (!source.archive) return null;
  try {
    const file = DriveApp.getFileById(source.archive);
    if (file.getSharingAccess() !== DriveApp.Access.PRIVATE || file.getSize() > 150000) return null;
    const record = JSON.parse(file.getBlob().getDataAsString('UTF-8'));
    if (record.type === 'message' && record.webhookEventId === source.event && (record.source?.userId || '') === (source.user || '') &&
        (source.group ? record.source?.type === 'group' && record.source.groupId === source.conversation :
          !record.source?.groupId && (!record.source?.type || record.source.type === 'user'))) {
      return record.message || null;
    }
  } catch (_) { /* Keep archive access failures out of the browser. */ }
  return null;
}

function replyQuoteToken_(source) {
  const token = replyArchivedMessage_(source)?.quoteToken;
  return /^[A-Za-z0-9_-]{1,2000}$/.test(token || '') ? token : '';
}
