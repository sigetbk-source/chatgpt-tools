self.addEventListener('install',event=>event.waitUntil(self.skipWaiting()));
self.addEventListener('activate',event=>event.waitUntil(self.clients.claim()));
self.addEventListener('push',event=>event.waitUntil((async()=>{
  const {unread,test,testId}=event.data.json();
  const display = async () => {
    let error = '';
    try {
      await self.registration.showNotification('公式LINE返信',{
        body:test?'この端末の通知テストです。':unread?'未読メッセージが'+unread+'件あります。':'すべて既読になりました。',
        tag:test?'notification-test':'inbox',icon:'/icon-192.png',
        ...(test || unread ? {renotify:true} : {silent:true})
      });
    } catch (e) { error = e.name || 'Error'; }
    if (test && testId) {
      const windows = await self.clients.matchAll({type:'window',includeUncontrolled:true});
      for (const client of windows) client.postMessage({type:'push-test-result',testId,error});
    }
  };
  await Promise.allSettled([display(),Promise.resolve().then(() =>
    unread ? navigator.setAppBadge?.(unread) : navigator.clearAppBadge?.()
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
