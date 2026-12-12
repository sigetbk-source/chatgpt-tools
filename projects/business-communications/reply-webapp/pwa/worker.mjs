import {makeVapid, sendPush, pushEndpoint, PushDeliveryError} from './push.mjs';
import assets from './assets.mjs';

const cookie = '__Host-reply';
function response(body, status=200, headers={}) {
  return new Response(body, {status, headers:{'Cache-Control':'no-store','Referrer-Policy':'no-referrer',
    'X-Content-Type-Options':'nosniff','X-Frame-Options':'DENY',
    'Content-Security-Policy':"default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src https: data: blob:; frame-ancestors 'none'; base-uri 'none'; object-src 'none'",
    'Content-Type':'application/json', ...headers}});
}
async function rpc(env, data) {
  const res = await fetch(env.GAS_API,{method:'POST',body:JSON.stringify(data),redirect:'follow'});
  if (!res.ok) throw Error();
  return res.json();
}
async function vapid(store) {
  const found = await store.get('vapid');
  if (found) return found.json();
  const next = await makeVapid();
  if (await store.put('vapid',JSON.stringify(next),{onlyIf:{etagDoesNotMatch:'*'}})) return next;
  return (await store.get('vapid')).json();
}
async function deviceId(token) {
  const hash = await crypto.subtle.digest('SHA-256',new TextEncoder().encode(token));
  return 'devices/'+Array.from(new Uint8Array(hash),b=>b.toString(16).padStart(2,'0')).join('');
}
// Only registered browser sessions may read previews. Scheduled checks retain
// their count-only monitor credential. No message content goes into R2.
function previewText(value, limit) {
  const chars = Array.from(String(value || '').replace(/[\u0000-\u001f\u202a-\u202e\u2066-\u2069]/g,' ').replace(/\s+/g,' ').trim());
  return chars.slice(0,limit).join('') + (chars.length > limit ? '…' : '');
}
function previewBody(value) {
  const raw = previewText(value,100);
  const media = {image:'画像',video:'動画',audio:'音声',sticker:'スタンプ',file:'ファイル',location:'位置情報'};
  const match = /^\[(image|video|audio|sticker|file|location)\]$/i.exec(raw);
  if (match) return media[match[1].toLowerCase()]+'を送信しました';
  if (/^受信(画像|動画|音声|ファイル)$/.test(raw)) return raw.slice(2)+'を送信しました';
  if (/^\S+\.(png|jpe?g|webp|heic|gif)$/i.test(raw)) return '画像を送信しました';
  if (/^\S+\.(pdf|docx?|xlsx?|zip|txt|pptx?|prproj)$/i.test(raw)) return 'ファイルを送信しました（'+raw+'）';
  return raw || 'メッセージが届きました';
}
async function inboxPreviews(env,token,latest,since) {
  const result = await rpc(env,{name:'getReplyInbox',args:[''],token});
  if (result.unauthorized) return null;
  const rows = (result.value?.conversations || []).filter(c => c.unread > 0 &&
    /^[A-Za-z0-9_-]{1,80}$/.test(c.id) && (Date.parse(c.at) === Date.parse(latest) || (since && Date.parse(c.at) > Date.parse(since) && Date.parse(c.at) < Date.parse(latest))));
  const notices = await Promise.all(rows.slice(0,5).map(async row => {
    const group = row.label.startsWith('グループ · ');
    let text = row.preview, sender = '';
    // A summary may show an outgoing reply. For earlier rows check against
    // the incoming event before including any text in the notification.
    if (Date.parse(row.at) !== Date.parse(latest)) {
      const detail = await rpc(env,{name:'getReplyInbox',args:[row.id],token}).catch(()=>({}));
      const item = detail.value?.active?.timeline?.find(m=>m.direction==='in' && m.id===row.id);
      if (!item || item.at <= since || item.at > latest) return null;
      sender = item.sender || '';
      text = item.text || item.attachment?.name;
    } else if (group) {
      const split = text.indexOf('：');
      if (split > 0) { sender = text.slice(0,split); text = text.slice(split+1); }
    }
    const title = previewText(group ? row.label.slice('グループ · '.length) : row.label,60);
    return {id:row.id,title:title || '公式LINE返信',
      body:(group ? previewText(sender || '参加者',40)+'：' : '') + previewBody(text)};
  }));
  return notices.filter(Boolean);
}
async function handle(request,env) {
  const {origin,pathname} = new URL(request.url);
  const token = request.headers.get('cookie')?.match(/(?:^|; *)__Host-reply=([a-f0-9-]{72})(?:;|$)/i)?.[1];
  const denied = () => response('{"unauthorized":true}',401,{'Set-Cookie':cookie+'=; Path=/; Secure; HttpOnly; SameSite=Strict; Max-Age=0'});
  if (request.method==='GET') {
    if (pathname==='/push/key' && token) return response(JSON.stringify({key:(await vapid(env.STATE)).key}));
    if (pathname==='/push/preview' && token && request.headers.get('X-Reply-App')==='1') {
      const latest=request.headers.get('X-Latest'), since=request.headers.get('X-Since');
      if (!Number.isFinite(Date.parse(latest))) return response('{}',400);
      const notices = await inboxPreviews(env,token,latest,Number.isFinite(Date.parse(since)) && since<latest ? since : '');
      return notices === null ? denied() : response(JSON.stringify({notices}));
    }
    const file = pathname==='/' && !token ? '/register' : pathname;
    if (!Object.hasOwn(assets,file)) return response('{}',404);
    const [type,body] = assets[file];
    return response(type==='image/png'?Uint8Array.from(atob(body),c=>c.charCodeAt(0)):body,200,{'Content-Type':type});
  }
  if (request.method!=='POST' || request.headers.get('origin')!==origin || request.headers.get('X-Reply-App')!=='1') return response('{}',403);
  const input = await request.json();
  if (pathname==='/pair') {
    const result = await rpc(env,{name:'pair',code:input.code});
    if (!result.session) return denied();
    await env.STATE.put(await deviceId(result.session),JSON.stringify({monitor:result.monitor,until:Date.now()+5184000000}));
    return response('{}',200,{'Set-Cookie':cookie+'='+result.session+'; Path=/; Secure; HttpOnly; SameSite=Strict; Max-Age=5184000'});
  }
  if (!token) return denied();
  if (pathname==='/push/preview') {
    const {latest,since} = input;
    if (typeof latest !== 'string' || !Number.isFinite(Date.parse(latest))) return response('{}',400);
    const previous = typeof since === 'string' && since < latest && Number.isFinite(Date.parse(since)) ? since : '';
    const notices = await inboxPreviews(env,token,latest,previous);
    return notices === null ? denied() : response(JSON.stringify({notices}));
  }
  if (pathname==='/api') {
    if (['pair','badge'].includes(input.name)) return response('{}',403);
    const result = await rpc(env,{name:input.name,args:input.args,token});
    return result.unauthorized ? denied() : response(JSON.stringify(result));
  }
  if (['/push/subscribe','/push/test','/push/check'].includes(pathname)) {
    const key = await deviceId(token);
    const obj = await env.STATE.get(key);
    if (!obj) return denied();
    const device = await obj.json();
    let status;
    try {
      status = await rpc(env,{name:'badge',token:device.monitor});
    } catch {
      return response(JSON.stringify({error:'返信サーバーから未読数を取得できません（INBOX_CONNECT）。'}),502);
    }
    if (status.unauthorized) return denied();
    if (!status.value) return response(JSON.stringify({error:'未読数を取得できません。'}),502);
    const {unread,latest} = status.value;
    if (pathname==='/push/check') {
      // The foreground app has its own authenticated connection. Pass the
      // preview through directly so a background cookie failure isn't fatal.
      const since = input.since;
      const changed = unread && typeof since === 'string' && (latest > since || unread > input.previousUnread);
      const notices = changed ? await inboxPreviews(env,token,latest,since).catch(()=>[]) : [];
      return response(JSON.stringify({unread,latest,notices:notices || []}));
    }
    if (pathname==='/push/test') {
      if (!device.subscription) return response(JSON.stringify({error:'通知の登録がありません。'}),409);
      if (Date.now()-(device.lastTest || 0)<15000) {
        return response(JSON.stringify({error:'15秒おいてから再度お試しください。'}),429);
      }
      device.lastTest = Date.now();
      const reserved = await env.STATE.put(key,JSON.stringify(device),{onlyIf:{etagMatches:obj.etag}});
      if (!reserved) return response(JSON.stringify({error:'設定を更新中です。再度お試しください。'}),409);
      const testId = typeof input.testId === 'string' && /^[a-f0-9-]{36}$/.test(input.testId) ? input.testId : undefined;
      let sent;
      try {
        sent = await sendPush(await vapid(env.STATE),device.subscription,{unread,test:true,testId},env.CONTACT);
      } catch (error) {
        const message = error instanceof PushDeliveryError ? error.message : '通知の送信準備に失敗しました（PUSH_PREPARE）。';
        return response(JSON.stringify({error:message}),502);
      }
      const errors = {
        401:'通知サービスが認証を拒否しました（401）。',
        403:'通知サービスが認証を拒否しました（403）。',
        404:'通知登録の期限切れです（404）。「通知を再登録」を押してください。',
        410:'通知登録の期限切れです（410）。「通知を再登録」を押してください。'
      };
      if ([404,410].includes(sent.status)) {
        delete device.subscription;
        await env.STATE.put(key,JSON.stringify(device),{onlyIf:{etagMatches:reserved.etag}});
      }
      if (!sent.ok) return response(JSON.stringify({error:errors[sent.status] || '通知サービスでエラーが発生しました（HTTP ' + sent.status + '）。'}),[404,410].includes(sent.status) ? 410 : 502);
      return response(JSON.stringify({unread}));
    }
    pushEndpoint(input.endpoint);
    if (!input.keys?.auth || !input.keys?.p256dh || JSON.stringify(input).length>4096) return response('{}',400);
    if (JSON.stringify(device.subscription) !== JSON.stringify(input)) {
      device.subscription = input;
      delete device.last;
      const saved = await env.STATE.put(key,JSON.stringify(device),{onlyIf:{etagMatches:obj.etag}});
      if (!saved) return response(JSON.stringify({error:'設定を更新中です。再度お試しください。'}),409);
    }
    return response(JSON.stringify({unread,latest}));
  }
  return response('{}',404);
}
async function poll(env) {
  const store=env.STATE;
  const {objects}=await store.list({prefix:'devices/'});
  for (const {key} of objects) {
    try {
      const obj=await store.get(key);
      const device=await obj.json();
      if (device.until<=Date.now()) { await store.delete(key); continue; }
      if (!device.subscription) continue;
      const result=await rpc(env,{name:'badge',token:device.monitor});
      if (result.unauthorized) { await store.delete(key); continue; }
      const value=result.value;
      if (!value || (device.last?.latest===value.latest && device.last.unread===value.unread)) continue;
      if (value.unread || device.last?.unread) {
        const res=await sendPush(await vapid(store),device.subscription,{unread:value.unread,latest:value.latest,since:device.last?.latest,readUpdate:device.last?.latest===value.latest && value.unread < device.last.unread},env.CONTACT);
        if ([404,410].includes(res.status)) delete device.subscription;
        else if (!res.ok) continue;
      }
      device.last=value;
      await store.put(key,JSON.stringify(device),{onlyIf:{etagMatches:obj.etag}});
    } catch { console.warn('Notification sync deferred'); }
  }
}
export default {
  async fetch(request,env) {
    try { return await handle(request,env); }
    catch { return response('{"error":"接続できません。時間をおいて再度お試しください。"}',502); }
  },
  scheduled(event,env,ctx) { ctx.waitUntil(poll(env)); }
};
