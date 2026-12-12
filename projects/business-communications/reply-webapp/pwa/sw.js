self.addEventListener('install',event=>event.waitUntil(self.skipWaiting()));
self.addEventListener('activate',event=>event.waitUntil(self.clients.claim()));
// Serialize push and desktop checks so overlapping deliveries only alert once.
let pending = Promise.resolve();
function notify(data, local = false) {
  const task = pending.then(async () => {
    const {unread,test,testId,latest} = data;
    const tag = test ? 'notification-test' : 'inbox';
    let error = '';
    try {
      const previous = !test && latest && self.registration.getNotifications && await self.registration.getNotifications({tag}).catch(()=>[]);
      const duplicate = previous && previous.some(n => n.data?.latest === latest && n.data.unread === unread);
      if (local && duplicate) return;
      await self.registration.showNotification('公式LINE返信',{
        body:test?'この端末の通知テストです。':unread?'未読メッセージが'+unread+'件あります。':'すべて既読になりました。',
        tag,icon:'/icon-192.png',data:{latest,unread},
        ...(test || (unread && !duplicate) ? {renotify:true} : {silent:true})
      });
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
    if (client) return client.focus();
    return self.clients.openWindow('/');
  })());
});
