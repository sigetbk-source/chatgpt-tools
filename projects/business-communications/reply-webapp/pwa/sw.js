self.addEventListener('install',event=>event.waitUntil(self.skipWaiting()));
self.addEventListener('activate',event=>event.waitUntil(self.clients.claim()));
// Serialize push and desktop checks so overlapping deliveries only alert once.
let pending = Promise.resolve();
async function previews({latest,since}) {
  try {
    const res = await fetch('/push/preview',{credentials:'include',mode:'same-origin',cache:'no-store',
      headers:{'X-Reply-App':'1','X-Latest':latest,'X-Since':since || ''},
      signal:AbortSignal.timeout(18000)});
    if (res.ok) return (await res.json()).notices || [];
  } catch {}
  return [];
}
function notify(data, local = false) {
  const task = pending.then(async () => {
    const {unread,test,testId,latest} = data;
    let error = '';
    try {
      const prior = !test && self.registration.getNotifications ?
        await self.registration.getNotifications().catch(()=>[]) : [];
      const same = prior.filter(n => n.tag?.startsWith('inbox') && n.data?.latest===latest && n.data?.unread===unread);
      const detailed = same.filter(n => n.data.id);
      // A count and its preview can straddle a read on a second device.
      const counts = prior.filter(n=>n.tag?.startsWith('inbox-count-') && n.data?.latest===latest);
      if (local && detailed.length && !data.notices?.some(item=>!detailed.some(n=>n.data.id===item.id))) return;
      const options = {icon:'/icon-192.png',data:{latest,unread}};
      if (!test && !unread) {
        for (const n of prior) if (n.tag?.startsWith('inbox')) n.close();
      }
      // A Web Push must show a notification even when a local check won the race.
      const previewsToShow = data.notices?.length ? data.notices :
        detailed.length ? detailed.map(n=>({id:n.data.id,title:n.title,body:n.body})) :
        (!test && unread && !data.readUpdate ? await previews(data) : []);
      const alertOptions = {renotify:true,requireInteraction:true};
      if (previewsToShow.length) {
        for (const n of counts) n.close?.();
        for (const item of previewsToShow) {
          const tag = 'inbox-'+item.id;
          const quiet = prior.some(n=>n.tag===tag);
          if (quiet && local) continue;
          await self.registration.showNotification(item.title || '公式LINE返信',{
            ...options,body:item.body || '未読メッセージが'+unread+'件あります。',tag,
            data:{latest,unread,id:item.id},...(quiet ? {silent:true} : alertOptions)
          });
        }
      } else {
        if (local && same.length) return;
        const tag = test ? 'notification-test-'+(testId || Date.now()) :
          unread && !data.readUpdate ? 'inbox-count-'+latest : 'inbox-status';
        await self.registration.showNotification('公式LINE返信',{
          ...options,body:test?'この端末の通知テストです。':unread?'未読メッセージが'+unread+'件あります。':'すべて既読になりました。',
          tag,...(test || (unread && !data.readUpdate && !same.length) ? alertOptions : {silent:true})
        });
      }
    } catch (e) { error = e.name || 'Error'; }
    if (test && testId) {
      const windows = await self.clients.matchAll({type:'window',includeUncontrolled:true});
      for (const client of windows) client.postMessage({type:'push-test-result',testId,error});
    }
  });
  pending = task.catch(()=>{});
  return task;
}
self.addEventListener('message', event => {
  const data = event.data;
  if (data?.type === 'mac-inbox' && Number.isSafeInteger(data.unread) && data.unread > 0 &&
      typeof data.latest === 'string') event.waitUntil(notify(data,true));
});
self.addEventListener('push',event=>event.waitUntil((async()=>{
  const data=event.data.json();
  await Promise.allSettled([notify(data),Promise.resolve().then(() =>
    data.unread ? navigator.setAppBadge?.(data.unread) : navigator.clearAppBadge?.()
  )]);
})()));
self.addEventListener('notificationclick',event=>{
  event.notification.close();
  event.waitUntil((async()=>{
    const [client]=await self.clients.matchAll({type:'window',includeUncontrolled:true});
    const id = event.notification.data?.id;
    const valid = typeof id === 'string' && /^[A-Za-z0-9_-]{1,80}$/.test(id);
    if (client) {
      await client.focus();
      if (valid) client.postMessage({type:'open-receipt',id});
      return;
    }
    return self.clients.openWindow(valid ? '/#receipt='+id : '/');
  })());
});
