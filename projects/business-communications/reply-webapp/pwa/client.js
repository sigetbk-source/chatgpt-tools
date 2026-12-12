(() => {
  let count = 0;
  window.updateUnreadBadge = async unread => {
    count = Math.max(0, Number(unread) || 0);
    document.title = (count ? '(' + count + ') ' : '') + '公式LINE返信';
    try {
      if (count) await navigator.setAppBadge?.(count);
      else await navigator.clearAppBadge?.();
    } catch {}
  };

  const button = document.createElement('button');
  button.type = 'button';
  button.textContent = '通知';
  document.querySelector('.topbar-actions').prepend(button);
  const status = document.createElement('p');
  status.setAttribute('role', 'status');
  status.hidden = true;
  status.style.cssText = 'margin:0;padding:.4rem .75rem;background:#edf1f4;color:#303950;font-size:.8rem';
  document.querySelector('.topbar').after(status);
  function report(message) {
    status.textContent = message;
    status.hidden = false;
  }

  if (!('serviceWorker' in navigator) || !('Notification' in window)) {
    button.onclick = () => report('iPhoneではホーム画面の「業務連絡」アイコンから開いてください。');
    return;
  }

  async function pushRequest(path, input) {
    const options = input === undefined ? {} : {
      method: 'POST',
      headers: {'Content-Type': 'application/json', 'X-Reply-App': '1'},
      body: JSON.stringify(input)
    };
    const result = await fetch(path, options);
    const body = await result.json();
    if (!result.ok) {
      const error = new Error(body.error || '通知サーバーとの通信に失敗しました（' + result.status + '）');
      error.status = result.status;
      throw error;
    }
    return body;
  }

  let pushManager, publicKey, subscription, registered = false;
  async function prepare() {
    button.disabled = true;
    try {
      await navigator.serviceWorker.register('/sw.js');
      pushManager = (await navigator.serviceWorker.ready).pushManager;
      if (!pushManager) throw new Error('この環境ではプッシュ通知を利用できません。');
      const {key} = await pushRequest('/push/key');
      publicKey = Uint8Array.from(atob(key.replace(/-/g, '+').replace(/_/g, '/')), c => c.charCodeAt(0));
      subscription = await pushManager.getSubscription();
      if (subscription && Notification.permission === 'granted') await saveSubscription();
    } catch (error) {
      report('通知の準備に失敗しました。' + error.message);
      button.textContent = '再設定';
    } finally { button.disabled = false; }
  }

  async function saveSubscription() {
    const result = await pushRequest('/push/subscribe', subscription);
    registered = true;
    button.textContent = '通知テスト';
    window.updateUnreadBadge(result.unread ?? count);
  }

  button.onclick = async () => {
    if (!publicKey) return prepare();
    button.disabled = true;
    try {
      if (registered && Notification.permission === 'granted') {
        const result = await pushRequest('/push/test', {});
        report('通知サービスがテスト通知を受け付けました。未読 ' + result.unread + ' 件');
        await window.updateUnreadBadge(result.unread);
      } else {
        if (Notification.permission === 'denied') {
          report('端末の通知設定で「業務連絡」の通知とバッジを許可してください。');
          return;
        }
        // Call subscribe from the click before network work or a separate permission prompt.
        if (!subscription) subscription = await pushManager.subscribe({userVisibleOnly: true, applicationServerKey: publicKey});
        await saveSubscription();
        report('通知を登録しました。「通知テスト」でこの端末への到達を確認できます。');
      }
    } catch (error) {
      if (registered && error.status === 410) {
        try { await subscription.unsubscribe(); } catch {}
        subscription = null;
        registered = false;
        button.textContent = '通知を再登録';
      }
      report(error.name === 'NotAllowedError' ? '通知が許可されていません。端末の通知設定を確認してください。' : error.message);
    } finally { button.disabled = false; }
  };
  void prepare();
})();
