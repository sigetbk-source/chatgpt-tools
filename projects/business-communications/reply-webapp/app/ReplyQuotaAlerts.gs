function replyQuotaSnapshot_(config) {
  const quota = replyRequest_(config, 'message/quota');
  const used = replyRequest_(config, 'message/quota/consumption');
  const limit = quota.body.value, usage = used.body.totalUsage;
  if (quota.code !== 200 || used.code !== 200 || !['limited', 'none'].includes(quota.body.type) ||
      !Number.isSafeInteger(usage) || usage < 0 ||
      (quota.body.type === 'limited' && (!Number.isSafeInteger(limit) || limit < 0))) {
    throw new Error('LINEの今月の配信枠を確認できませんでした。');
  }
  return {ceiling: quota.body.type === 'limited' ? Math.min(config.limit, limit) : config.limit, usage};
}

function replyCheckQuotaAlert_(config, quota, recipients = 1) {
  if (!config.quotaAlerts) return;
  const remaining = quota.ceiling - quota.usage;
  if (remaining < recipients) {
    replyQueueQuotaAlert_(config, 'blocked', quota, recipients);
  } else if (quota.usage >= Math.ceil(quota.ceiling * 0.8)) {
    replyQueueQuotaAlert_(config, 'near', quota);
  }
}

function replyQuotaRejected_(config) {
  if (!config.quotaAlerts) return;
  // LINE's rejection takes precedence when the reported total lags behind.
  replyQueueQuotaAlert_(config, 'blocked', null);
}

function replyQuotaAlertState_(config, kind) {
  const props = PropertiesService.getScriptProperties();
  const key = 'reply-quota-alert:' + config.bot + ':' + config.env + ':' + kind + (config.quotaSmoke ? ':smoke' : '');
  const month = Utilities.formatDate(new Date(), 'Asia/Tokyo', 'yyyy-MM');
  const raw = props.getProperty(key);
  const prior = raw ? JSON.parse(raw) : {};
  return {props, key, month, prior: prior.month === month ? prior : {}};
}

function replyDeliverQuotaAlert_(config, kind, state, details) {
  const {props, key, month} = state;
  const label = config.test ? 'テスト' : '本番';
  const status = kind === 'near' ? '月間配信枠が上限に接近' : '月間配信枠の不足・送信停止';
  const message = [label + '環境 / ' + month, status];
  if (details.quota) {
    const {usage, ceiling} = details.quota;
    message.push('使用 ' + usage + ' / 実効上限 ' + ceiling + ' 通、残り ' + Math.max(0, ceiling - usage) + ' 通。');
  } else {
    message.push('LINE APIが月間上限を理由にPushを拒否しました。');
  }
  if (details.recipients) message.push('送信に必要な通数 ' + details.recipients + ' 通。');
  if (config.quotaSmoke) message.push('試験用の通数を使用。LINEへの送信なし。');
  props.setProperty(key, JSON.stringify({month, details}));
  MailApp.sendEmail(config.who, '【公式LINE配信枠・' + label + '】' + status, message.join('\n'));
  props.setProperty(key, JSON.stringify({month, sent: true}));
}

function replyQueueQuotaAlert_(config, kind, quota, recipients) {
  try {
    const state = replyQuotaAlertState_(config, kind);
    if (!state.prior.sent) {
      replyDeliverQuotaAlert_(config, kind, state, state.prior.details || {quota, recipients});
    }
  } catch (_) {
    // A mail error must not alter the LINE sending result or clear the draft.
    console.error('LINE quota alert delivery failed.');
  }
}

function monitorReplyQuota_() {
  const config = replyConfig_(true);
  if (!config.quotaAlerts || !config.enabled || !config.access) return;
  replyLock_(() => {
    const bot = replyRequest_(config, 'info');
    if (bot.code !== 200 || bot.body.userId !== config.bot || bot.body.basicId !== config.basic) {
      throw new Error('通知対象チャネルの設定が一致しません。');
    }
    for (const kind of ['blocked', 'near']) {
      const {prior} = replyQuotaAlertState_(config, kind);
      if (prior.details) replyQueueQuotaAlert_(config, kind);
    }
    replyCheckQuotaAlert_(config, replyQuotaSnapshot_(config));
  });
}

function installReplyQuotaMonitor() {
  const config = replyConfig_();
  if (!config.quotaAlerts || !config.enabled || !config.access) throw new Error('配信枠通知の設定を確認してください。');
  replyLock_(() => {
    const handler = 'monitorReplyQuota_';
    if (!ScriptApp.getProjectTriggers().some(trigger => trigger.getHandlerFunction() === handler)) {
      ScriptApp.newTrigger(handler).timeBased().everyHours(1).create();
    }
  });
}

function testReplyQuotaAlerts() {
  const config = {...replyConfig_(), quotaAlerts: true, quotaSmoke: true};
  if (!config.test) throw new Error('テスト専用の実行です。');
  replyLock_(() => {
    replyCheckQuotaAlert_(config, {ceiling: 20, usage: 16});
    replyCheckQuotaAlert_(config, {ceiling: 20, usage: 21});
    if (!['near', 'blocked'].every(kind => replyQuotaAlertState_(config, kind).prior.sent)) {
      throw new Error('試験メールの送信結果を確認できませんでした。');
    }
  });
}
