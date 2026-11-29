# LINE受信基盤のセットアップと検証

## 構成

テスト用LINE → HTTPS中継（Cloudflare WorkersまたはPythonコンテナ）→ 専用Apps ScriptのdoPost → 受信台帳。1分間隔の保存ワーカーが台帳から原文・添付をDriveへ保存する。台帳に未書き込みの場合は中継が503を返し、再配信で受け直す。台帳に書き込み済みの場合はイベントIDで重複排除する。原文は日本時間の年月フォルダにイベント別JSONとして保存し、短命のreply tokenを除外する。元ファイル名は台帳にも保持する。元の名前がないデータにはイベントIDと種別で一意な名前を付ける。

保存は最長6回の自動試行とし、失敗を台帳に表示する。タイムアウトなどで処理が止まった行は7分間のリース終了後に再取得する。Drive作成直後の台帳障害では同一のファイル名から既存のファイルを再取得する。試験中は受信履歴シートの行の並べ替え・削除を避け、閲覧にはフィルタビューを使う。

## ローカル検証

```sh
python3 -B -m unittest -v test_relay
/System/Library/Frameworks/JavaScriptCore.framework/Versions/A/Helpers/jsc Code.gs test_inbox.js
node edge/test_worker.mjs
```

PythonテストはHTTPハンドラーの入力・応答をメモリ上で検証する。Apps Script側はGoogle／LINEサービスの代替実装で複数イベント、重複、同名、保存待ち、障害後の再開、署名エンベロープ判定を検証する。

## テスト環境へ導入

LINE接続前に、専用GASに `ENVIRONMENT=test` と `TEST_ROOT_ID` だけを設定して `runSyntheticTextTest` または `runSyntheticAttachmentTest` を実行できる。LINE通信と定期トリガー登録を伴わず、非公開のテストルートに合成データを保存する。テキストは台帳の重複排除と原文ログを、添付は同名2件と名前なし1件のDrive ID、名前、MIMEとバイト列を照合する。初回はテストGASの権限を確認する。

1. マイドライブに非公開の `業務連絡管理（テスト専用）` フォルダを用意する。新しいスタンドアロンApps Scriptに `Code.gs` と `appsscript.json` を配置して、Advanced Sheetsサービスを有効にする。既存の案件管理GASとは別プロジェクトとする。
2. 専用GASのスクリプトプロパティに `ENVIRONMENT=test`、`TEST_ROOT_ID`、`WORKER_SECRET`、`LINE_TEST_ACCESS_TOKEN` と、テストチャネルの `TEST_BOT_BASIC_ID` を設定する。ワーカー共有鍵は新規の十分にランダムな32文字以上。 `configureTestBotIdentity` を実行し、トークンのBotとベーシックIDが一致する場合に `TEST_BOT_ID` を取得する。
3. `setupTestStorage` を実行する。テスト用ルートに受信スプレッドシート、原文ログ／受信ファイルの子フォルダを作成し、テストGASに処理トリガーを登録する。Webアプリは所有者として実行し、署名付きPOSTだけ業務処理を通す。Apps ScriptのURLは `/exec` を用いる。
4. Cloudflare WorkersのFreeプランを使う場合は、`edge/` のWrangler設定からデプロイする。コンテナのHTTPSホストを使う場合は、ルートのDockerfileから立ち上げる。いずれも秘密領域に `GAS_WORKER_URL`、`GAS_WORKER_SECRET`、`LINE_TEST_CHANNEL_SECRET`、`LINE_TEST_BOT_ID` を設定する。GAS側と中継側の共有鍵を一致させる。ホスト側でTLSを終端し、Webhook本文・リクエストヘッダーをログに出さない。
5. テスト用LINEのWebhook URLに `/line/webhook` を設定してVerifyを実行する。再配信設定を確認し、合成テキスト、画像、同名PDFを送って、テスト台帳の行、Driveファイル、エラー状態を確認する。検証後に停止する場合はテスト用のWebhook設定とテストGASのトリガーだけを対象とする。

## テスト用LINEでの実受信（2026-11-27）

- Cloudflare Workerと専用Apps Scriptをデプロイし、LINE DevelopersのWebhook検証に成功した。設定の再表示でWebhookが有効であることを確認した。
- LINEアプリから送信したテキスト1件と画像2件を受信した。台帳の3件が「保存済み」になり、Driveに原文3件と画像ファイル2件があることを照合した。
- 検証範囲はテスト用LINE、テスト台帳、テスト用Driveフォルダ。

## 未検証

実際のLINEからの再配信と大容量添付の処理、画像以外の形式、取戻しイベント時の閲覧制限・保管期限、媒体別の取得期限、受信者プロフィールの補完、台帳件数増加時の運用、本番環境。Apps ScriptのURL Fetch応答上限を超える添付はこの段階では保存失敗として記録する。LINEの送信、案件管理、カレンダー、業務Driveの変更は受信処理の経路に含まれない。

## 個人LINEの転送専用グループ（テスト）

1. 運用者が確認した専用グループIDと本人IDを受信用GASの `TEST_FORWARD_GROUP_ID`、`TEST_FORWARD_OWNER_ID` に保存する。両方の一致が取れた投稿だけが判断エンジンの転送対象になる。ID未取得や本人以外の投稿も原文・添付の保存対象になる。
2. テスト用GASで `setupTestStorage` を実行し、現行の27列の右に「受信経路詳細」「LINE送信元種別」「LINEグループID」「転送受付」の4列が加わることを確認してから、既存テスト用Webアプリを新バージョンへ更新する。テストWebhook URLは維持する。既存の保存処理は新しい4列の有無に関わらず既存列を使う。
3. 過去分は `backfillTestInboxRouting` で保存済み原文から新4列だけ補完できる。1回の上限は40件。原文ファイルIDが付くまでは対象外。原文のイベントIDと受信IDが違う場合は停止する。復旧後の再実行で記入済みの行は変更しない。
4. 専用・一般グループの区別と本人以外の除外を確認する。元発言者・元日時は受信側で生成せず、Webhook送信者、LINE発生日時、受信日時を保持する。Keepメモはこの経路の対象外。

## 受信経路の死活確認（テスト）

外部の実行環境に、既存Workerの `/healthz` を `LINE_RECEIVER_WORKER_HEALTH_URL`、受信GASの `/exec` を `LINE_RECEIVER_GAS_URL` として設定する。GASと監視側に共通の `RECEIVER_HEALTH_SECRET` を設定する。32文字以上でWebhook中継用の鍵と共有しない。

```sh
python3 receiver_health.py /path/to/private-health.sqlite3 --failures 3 --max-pending-age 600
```

Workerの設定確認、認証付きGASの台帳読み取り、専用Driveフォルダ内の合成マーカー書き込み・読み戻しを行う。合成マーカーは毎回同じ専用ファイルを更新し、受信履歴や判断キューに登録しない。滞留の初期値は10分、連続失敗は3回。業務受信がないことだけで障害にしない。外部の実行側はJSONの `notice` が `outage` または `recovered` のとき、LINE送受信に依存しない通知先に渡せる。常時監視の起動間隔と通知先は試験後に決める。このチェックでLINEからWorkerへの実配送は検査できない。

メール通知を有効にする場合は、Worker・受信用GAS・Macから独立した実行環境で、`python3 receiver_health.py /path/to/test-health.db --email test` を定期実行する。本番は専用DBで `--email production` を指定する。初期の検証間隔は5分とし、同じDBで再実行する。SMTPのTLSポート465を使用し、実行環境の秘密領域に `RECEIVER_ALERT_HOST`、`RECEIVER_ALERT_USERNAME`、`RECEIVER_ALERT_PASSWORD`、`RECEIVER_ALERT_SENDER`、`RECEIVER_ALERT_RECIPIENT` を設定する。宛先は運用者本人。メッセージには障害・復旧の状態と連続失敗回数だけを含める。

SMTPに届かなかった通知は同じMessage-IDで次回に再試行し、未送信の障害・復旧通知を発生順に処理する。SMTPの受理後に応答が途切れた場合は同じ通知が再配信されることがある。SMTPの設定だけで `python3 receiver_health.py --drill-email` を実行し、「模擬試験」の障害・復旧メールが各1通届くことを照合する。模擬試験は使い捨てDBを使い、Webhook・GAS・Driveや監視中のDBを操作しない。コマンド成功はSMTPの受理を示す。メール受信箱で到達を確認する。実行環境と通知先を設定して試験するまでは、メールの実到達は未確認。


### Muse VMで定期実行

Muse VMでは稼働済みのランタイムcronを利用する。HTTPSは接続確認済みで、SMTP 465の直接接続は使えない。テスト設定は `RECEIVER_ALERT_TRANSPORT=gmail` とし、[Gmail API](https://developers.google.com/workspace/gmail/api/reference/rest/v1/users.messages/send) にHTTPSで通知を送る。本人への通知専用に `gmail.send` だけを認可する。送信元と宛先は既存の `RECEIVER_ALERT_SENDER` と `RECEIVER_ALERT_RECIPIENT` を使う。

`RECEIVER_GMAIL_CLIENT_ID`、`RECEIVER_GMAIL_CLIENT_SECRET`、`RECEIVER_GMAIL_REFRESH_TOKEN`、GASと共通の `RECEIVER_HEALTH_SECRET` は、VMの秘密領域（ファイルなら0600）からプロセス環境へ渡す。Gmailの認証情報は送信専用とし、既存のDrive用認可を流用しない。[Google OAuthのテスト公開設定](https://developers.google.com/identity/protocols/oauth2#expiration) には更新トークンの有効期限がある。定期運用に移す前に更新条件を確認する。

1. VM内の永続化されるホーム配下にコードとテスト専用状態DBの保存先を用意する。テスト用Worker・GASのURLと監視鍵を設定し、まず送信なしで受信監視が `healthy` になることを確認する。
2. Gmail認可と設定の完了後、`python3 receiver_health.py --drill-email` で模擬障害・復旧の2通を確認する。その後、テスト専用状態DBを指定した `python3 receiver_health.py /path/to/test-monitor.sqlite --email test` を5分間隔で登録し、連続実行とVM再起動後の状態引き継ぎを確認する。

### 独立したLinuxホストで定期実行

常時起動のLinuxホストを使用する場合は、[systemd用のserviceとtimer](deploy/)を使える。ホストにはsystemdの `LoadCredential` とPython 3、HTTPS・SMTPの外向き接続が必要。テスト／本番ごとに設定、資格情報ファイル、監視DBが分かれる。

1. `receiver_health.py` を `/opt/line-receiver-health/receiver_health.py`、`deploy/` 内の2ファイルを `/etc/systemd/system/` に設置する。テスト設定は `/etc/line-receiver-health/test/` に置く。ディレクトリとファイルは管理者のみ書き込み可能、資格情報ファイルは管理者のみ読み取り可能にする。
2. `config` にURL、SMTPホスト、利用者名、送信元、宛先を設定する。GASと一致する監視鍵は `probe-key`、SMTPパスワードは `smtp-password` に1つずつ置く。GASの監視鍵はWebhookの共有鍵と分ける。秘密値はGit・実行ログ・ターミナル出力に記録しない。
3. `systemctl daemon-reload` の後、`systemctl start line-receiver-health@test.service` で疎通を確認する。通知の模擬試験が到達し、監視の結果が `healthy` になったら `systemctl enable --now line-receiver-health@test.timer` を実行する。以降は前回処理の終了から約5分で再実行。タイマーとサービスのログを照合する。

## 資格情報と移行前の確認

- トークン・鍵の入力や表示中は画面取得とログ出力を停止する。作業記録には設定名と設定有無だけ残す。露出した値は運用から外し、失効・再発行後に対象Botを照合してから接続を戻す。
- 本番前はWord・PDF・動画について台帳、MIME、サイズ、原文と実ファイルIDを照合する。音声・位置・スタンプと未対応種別、複数転送、スクショと実ファイルの組を追加検証する。
- 切替前に台帳・保存フォルダ・ファイルの実効共有範囲、送信通数の見積もり、監視の通知と復旧をテスト環境で確認する。切替時は旧経路の最終受信と新経路の最初の受信、その間の記録と再配信を照合する。異常時は保存データを残し、記録した直前のWebhook設定・デプロイ版に戻して再配信の重複を受信IDで照合する。本番切替は承認後に実施する。

- [LINE Webhook署名検証](https://developers.line.biz/en/docs/messaging-api/verify-webhook-signature/)
- [LINEグループでの受信](https://developers.line.biz/en/docs/messaging-api/group-chats/)
- [Apps Scriptウェブアプリ](https://developers.google.com/apps-script/guides/web)
- [Apps Scriptの上限](https://developers.google.com/apps-script/guides/services/quotas)
- [Cloudflare Workersのプラン別上限](https://developers.cloudflare.com/workers/platform/limits/)

## 本番受信の事前確認と切替

Cloudflare Worker、本番受信GAS、Driveルート、台帳をテスト環境と既存システムから分離する。本番受信は台帳とDriveへの保存までを対象とする。ローカルOCR、送信、業務判断の自動実行は別々に導入・検証する。

### 切替前にできること

1. マイドライブに新規の `業務連絡管理（本番専用）` フォルダを作り、新規スタンドアロンGASに `Code.gs` と `appsscript.json` を配置する。台帳、添付、原文ログと各親階層の共有画面を確認する。`PRIVATE` の判定はリンク共有の確認であり、明示的なユーザー・グループへの共有は共有画面で照合する。
2. 本番GASに `ENVIRONMENT=production`、`PRODUCTION_ROOT_ID`、`PRODUCTION_BOT_BASIC_ID`、`LINE_PRODUCTION_ACCESS_TOKEN`、新規生成の `WORKER_SECRET` を設定する。トークンは既存システムが利用中の資格情報を失効させずに用意する。`configureProductionBotIdentity` でBotの本人性を照合してから、`setupProductionStorage` を実行する。台帳と保存フォルダのIDはセットアップが保存する。再設定時は同じ手順でBot照合と初期化を実行する。
3. 新規GASを所有者実行のウェブアプリとしてデプロイする。Workerは `edge/` のWrangler設定で `--env production` を指定し、秘密領域に `LINE_PRODUCTION_CHANNEL_SECRET`、`LINE_PRODUCTION_BOT_ID`、`GAS_WORKER_URL`、`GAS_WORKER_SECRET` を設定する。GAS URLは本番専用の `/exec`、共有鍵は本番GASと同じ値。テスト用Workerのデプロイと設定は独立している。
4. 本番の既存Webhookを保存したまま、新しいURLを指定して [LINEのWebhook検証](https://developers.line.biz/en/docs/messaging-api/verify-webhook-url/) を実行する。空イベントの検証はLINEからWorkerまでを確認する。下流は独立鍵の監視リクエストを使って、GASの台帳読み取りとDriveマーカー書き込みを別途確認する。監視は既存の受信やMacと分離し、障害・復旧の両方が独立した連絡先に届くことを確認する。
5. テスト用LINEでテキスト、画像、Word、PDF、動画、音声、スタンプ、位置を照合する。受信ID、原文ID、保存対象の実ファイルID・MIME・サイズ、再配信時の重複排除を確認し、未対応や保存上限に達したメディアの扱いを記録する。結果と切替版をNotionの進捗に記録する。

### 本番アカウントと送信枠の確認

既に本番チャネルがある場合は、LINE Developersで対象Bot・Webhookの使用状況を読み取り確認する。Messaging APIが未有効の場合は、承認後に [公式手順](https://developers.line.biz/ja/docs/messaging-api/getting-started/) に沿ってLINE Official Account Managerで対象アカウントを選び、Messaging APIを有効にする。プロバイダーは後から変更できないため、既存の連携と管理権限を確認して選ぶ。旧ツールが同じチャネルを使用している場合は、Webhookの引き継ぎとトークンの扱いを確認し、長期トークンの再発行による既存トークンの失効を避ける。

通数は「各送信の宛先数×送信回数」を積み上げる。仮に月20稼働日×納品3回×各1人、本人通知30通、その他30通なら、月120通。国内のコミュニケーションプランの200通を仮定すると残80通、80%の通知目安は160通。納品が各2人になる場合は月180通となる。実際の本番契約・管理画面とAPIで残枠を照合し、他ツールの配信分も見込む。送信前に予定宛先数を差し引き、上限到達・残枠確認不能は保留する。 [公式料金](https://www.lycbiz.com/jp/service/line-official-account/plan/) · [カウント方法](https://developers.line.biz/ja/tips/2026/05/28/how-to-count-messages/)

### 承認後の切替と復旧

1. 旧Webhook URL、使用・再配信の設定、旧デプロイ版と最終受信時刻を記録する。旧データと旧経路を確保し、新経路の準備と監視が合格した時点でWebhook URLを切り替える。
2. 本人からの識別できるテスト連絡で、新台帳の受信ID、保存済み状態、Drive原文・添付まで照合する。初回受信時刻と旧経路の最終受信時刻の間をLINEの記録・エラー統計・両台帳で確認する。再配信だけで回復できるとは限らないため、記録に差がある場合は対象イベントを別途照合する。
3. 確認用連絡が台帳・Driveまで保存されない、別環境へ書き込まれる、または受信が続けて失敗した場合は、旧URLと直前の設定に戻して疎通と保存を確認する。新台帳・ファイル・処理待ち行も保全し、WebhookイベントIDと時刻を使って照合する。
