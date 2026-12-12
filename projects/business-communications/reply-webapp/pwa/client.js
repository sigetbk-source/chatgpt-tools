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
      await navigator.serviceWorker.register('/sw.js',{updateViaCache:'none'});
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

  // An open Mac app can still alert when the browser push channel is offline.
  let lastInbox, polling = false, pollTimer;
  async function checkMacInbox() {
    if (polling || Notification.permission !== 'granted') return;
    polling = true;
    try {
      const next = await pushRequest('/push/check', {since:lastInbox.latest,previousUnread:lastInbox.unread});
      await window.updateUnreadBadge(next.unread);
      if (next.unread && (next.latest > lastInbox.latest || next.unread > lastInbox.unread)) {
        const reg = await navigator.serviceWorker.ready;
        if (!reg.active) return;
        const notices = next.notices || [];
        if (!notices.length && typeof model !== 'undefined') {
          for (const c of model.conversations || []) {
            if (c.unread && c.at===next.latest && c.preview) notices.push({
              id:c.id,title:c.label.replace(/^グループ · /,''),body:c.preview.slice(0,140)
            });
          }
        }
        reg.active.postMessage({type:'mac-inbox',unread:next.unread,latest:next.latest,since:lastInbox.latest,notices});
        report('新着の業務連絡があります。未読 ' + next.unread + ' 件');
      } else if (!next.unread && status.textContent.startsWith('新着の業務連絡')) {
        status.hidden = true;
      }
      lastInbox = {latest:next.latest,unread:next.unread};
    } catch (e) {
      if (e.status === 401) clearInterval(pollTimer);
    } finally { polling = false; }
  }

  async function saveSubscription() {
    const result = await pushRequest('/push/subscribe', subscription);
    registered = true;
    if (navigator.platform === 'MacIntel' && !navigator.maxTouchPoints && !pollTimer) {
      lastInbox = result;
      pollTimer = setInterval(checkMacInbox, 45000);
    }
    button.textContent = '通知テスト';
    window.updateUnreadBadge(result.unread ?? count);
  }

  let pendingTest, timer;
  navigator.serviceWorker.addEventListener('message', ({data}) => {
    if (!pendingTest || data?.type !== 'push-test-result' || data.testId !== pendingTest) return;
    pendingTest = null;
    clearTimeout(timer);
    report(data.error ? '端末で受信済み。通知の表示に失敗（' + data.error + '）'
      : '端末で受信済み。ブラウザが表示要求を受理しました。バナーが出ない場合は通知センターを確認してください。');
  });

  async function checkLocalDisplay(id) {
    if (pendingTest !== id) return;
    try {
      const reg = await navigator.serviceWorker.ready;
      if (pendingTest !== id) return;
      await reg.showNotification('公式LINE返信', {
        body:'端末内の表示テストです。プッシュ受信は未確認です。',
        tag:'local-test',renotify:true
      });
      if (pendingTest === id) report('プッシュ受信を確認できません。端末内の表示テストを実行しました。');
    } catch (e) {
      if (pendingTest === id) report('プッシュ受信未確認。端末内の表示テストも失敗（' + e.name + '）');
    }
  }

  button.onclick = async () => {
    if (!publicKey) return prepare();
    button.disabled = true;
    try {
      if (registered && Notification.permission === 'granted') {
        clearTimeout(timer);
        const testId = pendingTest = crypto.randomUUID();
        report('テスト通知を送信中…');
        const result = await pushRequest('/push/test', {testId});
        if (pendingTest === testId) {
          report('通知サービス受付済み。端末の受信を確認中…（最大15秒）');
          timer = setTimeout(() => checkLocalDisplay(testId), 15000);
        }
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
  function openNotification(id) {
    if (typeof id !== 'string' || !/^[A-Za-z0-9_-]{1,80}$/.test(id)) return;
    clearTimeout(openNotification.retry);
    if (loading || locked || document.hidden) {
      openNotification.retry = setTimeout(() => openNotification(id),250);
      return;
    }
    selectReceipt(id,false,false,true);
  }
  navigator.serviceWorker.addEventListener('message',({data})=>{
    if (data?.type === 'open-receipt') openNotification(data.id);
  });
  function followNotification() {
    const link = /^#receipt=([A-Za-z0-9_-]{1,80})$/.exec(location.hash);
    if (!link) return;
    history.replaceState(null,'',location.pathname);
    openNotification(link[1]);
  }
  window.addEventListener('hashchange',followNotification);
  followNotification();
  void prepare();
})();
