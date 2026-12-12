    const call = async (name,...args) => {
      const response = await fetch('/api',{method:'POST',headers:{'Content-Type':'application/json','X-Reply-App':'1'},body:JSON.stringify({name,args})});
      const result = await response.json();
      if (response.status === 401) {
        if (!$('message').value.trim()) location.replace('/');
        throw Error('端末登録の期限が切れました。下書きをコピーしてから再読み込みしてください。');
      }
      if (!response.ok || result.error) throw Error(result.error || '接続できません。');
      return result.value;
    };
    document.addEventListener('visibilitychange',()=>{
      if (!document.hidden && !locked && !$('message').value.trim()) refresh('',true);
    });
