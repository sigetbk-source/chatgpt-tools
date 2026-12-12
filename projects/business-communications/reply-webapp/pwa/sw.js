self.addEventListener('install',event=>event.waitUntil(self.skipWaiting()));
self.addEventListener('activate',event=>event.waitUntil(self.clients.claim()));
self.addEventListener('push',event=>event.waitUntil((async()=>{
  const {unread}=event.data.json();
  await Promise.allSettled([
    self.registration.showNotification('公式LINE返信',{body:unread?'未読メッセージが'+unread+'件あります。':'すべて既読になりました。',tag:'inbox',icon:'/icon-192.png',silent:!unread}),
    unread ? navigator.setAppBadge?.(unread) : navigator.clearAppBadge?.()
  ]);
})()));
self.addEventListener('notificationclick',event=>{
  event.notification.close();
  event.waitUntil((async()=>{
    const [client]=await self.clients.matchAll({type:'window',includeUncontrolled:true});
    if (client) return client.focus();
    return self.clients.openWindow('/');
  })());
});
