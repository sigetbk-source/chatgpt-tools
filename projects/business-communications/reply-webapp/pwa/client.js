(() => {
  let count = 0;
  window.updateUnreadBadge = async n => {
    count = Math.max(0, Number(n)||0);
    document.title = (count ? '('+count+') ' : '')+'公式LINE返信';
    try {
      if (count) await navigator.setAppBadge?.(count);
      else await navigator.clearAppBadge?.();
    } catch {}
  };
  if (!('serviceWorker' in navigator)) return;
  const ready = navigator.serviceWorker.register('/sw.js').then(()=>navigator.serviceWorker.ready);
  if (!('PushManager' in window) || !('Notification' in window)) return;
  const button = document.createElement('button');
  button.type='button';
  button.textContent='通知';
  button.setAttribute('aria-label','この端末の通知を設定');
  document.querySelector('.topbar-actions').prepend(button);
  async function subscribe() {
    button.disabled=true;
    try {
      if (Notification.permission!=='granted' && await Notification.requestPermission()!=='granted') {
        button.textContent='通知オフ';
        return;
      }
      const {pushManager}=await ready;
      const {key}=await (await fetch('/push/key')).json();
      const bytes=Uint8Array.from(atob(key.replace(/-/g,'+').replace(/_/g,'/')),c=>c.charCodeAt(0));
      const sub=await pushManager.getSubscription() || await pushManager.subscribe({userVisibleOnly:true,applicationServerKey:bytes});
      const res=await fetch('/push/subscribe',{method:'POST',headers:{'Content-Type':'application/json','X-Reply-App':'1'},body:JSON.stringify(sub)});
      if (!res.ok) throw Error();
      button.textContent='通知 ✓';
      window.updateUnreadBadge(count);
    } catch { button.textContent='再設定'; }
    finally { button.disabled=false; }
  }
  button.onclick=subscribe;
  if (Notification.permission==='granted') subscribe();
})();
