# 公式LINE返信Webアプリ

## 運用仕様

| 項目 | 仕様 |
|---|---|
| 利用者 | ばっきーさんのGoogleアカウント。MacとiPhoneのChromeから同じURLを開く |
| 返信先 | 既存の「受信履歴」にある公式LINEの1対1受信。宛先はサーバーが受信IDから決定する |
| 画面 | Macは相手一覧と会話を左右に表示し、iPhoneは一覧と会話を切り替える。入力欄は会話の下に固定。相手一覧は直近150件、会話は直近100件を表示する |
| 相手のアイコン | 表示中の相手のプロフィール画像をLINE Messaging APIから取得する。画像URLは最大1時間キャッシュし、取得できない場合は表示名の頭文字を使う。画像URLや画像は台帳に保存しない |
| 送信内容 | テキストは5,000 UTF-16コード単位まで。1回につき添付1件、10 MBまで。画像は長辺1,440px以下のJPEGに変換しLINEの画像として送る。PDF・Word・ZIPなどはファイル名とダウンロードリンクで送る |
| リプライ | Macは受信を右クリック、iPhoneは受信横の「…」から選ぶ。原文にLINEの引用トークンが残っていれば、相手にも引用が表示される。画像付きリプライは本文も必要 |
| 既読 | 送ったメッセージを相手が読んだかはLINE Messaging APIで確認できない。吹き出し横には「LINE受付済み」などの送信状況と時刻を表示 |
| Reply | 選択した受信に使用可能なトークンがあれば優先。イベント発生後50秒以内の新規イベントを候補とする |
| Push | Replyトークンがない、期限が過ぎた、またはLINEがこのトークンを明示的に拒否した場合に使用。確認画面で月間枠を使う可能性を表示する |
| 月間枠 | LINEの上限と消費通数を送信直前に取得。本番200通、テスト20通をアプリ側の上限とし、LINE側の上限が低ければ低い方を採用 |
| 記録先 | 既存の業務連絡台帳内の「返信履歴」。受信ID・会話ID・既存の案件IDで受信と紐づける。ごま・マメ・Codexが案件の返信を参照する際も同じタブを使う |
| 上限到達後 | 公式LINEの管理画面やアプリを使う。画面右上の「記録」で、設定済みの履歴CSVから送信テキストを直接まとめて取り込む |
| 受信添付 | 左にファイル名と保存状況を表示。「ブラウザで開く」はDriveを別タブで開く。「アプリで開く」はDrive側の「アプリで開く」に進む。「ダウンロード」はDriveから直接保存する |
| キーボード | Returnで改行、⌘Returnで送信確認。日本語の変換中は送信しない |
| 送信結果 | API受付成功、送信失敗、月間上限、処理中、結果不明、手動記録を区別する。API受付成功は相手側への到達の確認と区別する |

LINEのReplyトークンには短い有効期間がある。Pushのみ月間配信数に含まれる。使用量はLINEが返す値に基づく。外部の送信手段が同時に月間枠を使用する可能性があるため、APIからの上限応答も扱う。

- [LINE Messaging APIリファレンス](https://developers.line.biz/ja/reference/messaging-api/)
- [LINE Messaging APIの料金](https://developers.line.biz/ja/docs/messaging-api/pricing/)
- [LINE APIの再試行](https://developers.line.biz/ja/docs/messaging-api/retrying-api-request/)

## 記録と二重送信防止

送信IDを発行し、LINEを呼ぶ前に本文を「処理中」で記録する。同一IDの再要求には既存結果を返す。MacとiPhoneの同時操作はスクリプトロックで直列化し、開いていた返信履歴に別端末からの更新が入った場合は送信を止める。Pushには同じ送信IDをリトライキーとして渡す。

通信エラー、応答消失、処理中断で送信結果が不明なら、同じ会話の次のAPI送信を止める。公式LINEアプリで送信済みか確認し、画面から確認結果を台帳に反映する。API受付と台帳の確定更新の間で中断した場合も、最初に残した「処理中」の行から確認できる。Reply失敗時は、LINEが無効トークンと明示した場合に限りPushへ切り替える。

受信側の応答トークンは所有者専用の別スプレッドシートに一時保管する。共有台帳、受信原文、ブラウザへ返すデータには載せない。有効期限を過ぎたトークンは参照せず、受信時と1分間隔のトリガーで期限切れの行を削除する。トークン保管と既存の受信行保存は別に扱い、保管に失敗しても受信行はそのまま確定する。

## テスト環境へのセットアップ

1. テスト用と本番用の返信アプリを独立したApps Scriptプロジェクトにする。まずテスト用を作り、app配下のファイルをすべて配置する。Google Sheetsの拡張サービスを有効にする。
2. テスト用のGoogleアカウント所有者専用スプレッドシートを作る。他者への共有とリンク共有を無効にする。「一時応答トークン」タブのA1:F1に次のヘッダーを貼る。

       イベントID	環境	Bot ID	会話ID	期限ミリ秒	応答トークン

3. 返信アプリのスクリプトプロパティを入力する。認証情報はリポジトリに記録しない。

   | プロパティ | 値 |
   |---|---|
   | REPLY_OWNER_EMAIL | 実際に使用するGoogleアカウント |
   | REPLY_ENV | test または production |
   | REPLY_LEDGER_ID | 対応する「業務連絡台帳（テスト専用）」または「業務連絡台帳（本番専用）」のID |
   | REPLY_TOKEN_SHEET_ID | 同環境の一時応答トークン専用スプレッドシートID |
   | REPLY_BOT_ID | 対象BotのユーザーID。Basic IDとは別 |
   | REPLY_CHANNEL_ACCESS_TOKEN | 対応環境のチャネルアクセストークン |
   | REPLY_TEST_BASIC_ID | テスト用公式LINEのBasic ID。testのみ |
   | REPLY_TEST_RECIPIENT | 確認済み本人のテスト用LINEユーザーID。testのみ |
   | REPLY_SEND_ENABLED | 初期値は未設定。テスト環境で実送信を開始する時に yes |
   | REPLY_MEDIA_URL | 添付を使う場合のみ。対応環境の添付配信用WorkerのHTTPSオリジン |
   | REPLY_MEDIA_SECRET | 添付を使う場合のみ。Workerの MEDIA_UPLOAD_SECRET と同じ、十分に長いランダムな値 |
   | REPLY_HISTORY_CSV_ID | 「記録」ボタンで取り込むDrive上の履歴CSVのファイルID |

4. 同じGoogleアカウントで setupReplyLedger を実行する。公開設定は「自分として実行」「自分のみ」。ChromeでURLを開き、別アカウントがアクセスできないこと、Mac・iPhoneで履歴が読めることを確認する。
5. 現行の**テスト専用の受信GAS**のデプロイ済みコードを確認する。receiver/ReplyTokenCapture.gs をファイルとして追加。同じ REPLY_TOKEN_SHEET_ID を受信側にも設定し、次の呼び出しを既存の台帳書き込み・ロック解放の直後、受信成功を返す直前に入れる。署名検証、Bot照合、受信データの確定を通ったイベント分岐だけに入れる。別ファイルの過去の受信コードでデプロイ済みプロジェクトを上書きしない。

       try {
         captureReplyTokens_(config, payload);
       } catch (_) {
         console.warn('reply_token_capture_failed');
       }

   現行コードで変数名が異なる場合、config には検証済みの受信設定を、payload には events と destination を持つ検証済みのLINE本文オブジェクトを渡す。受信側のスクリプトオーナーで purgeExpiredReplyTokens の1分トリガーを追加する。受信WebhookのURLを維持してテスト用デプロイを更新する。
6. テスト用Botへ本人アカウントからメッセージを送って受信を確認する。テスト用アプリで送信を有効にし、新着から50秒以内の返信と、期限切れの受信への返信を1回ずつ確認する。LINEアプリで受領した本文、返信履歴の方法・状態・件数、期限切れのトークン行が削除されることを確認する。
7. Mac・iPhoneで同じ会話を開き、一方の返信後にもう一方の古い画面から送信が止まることを確認する。生のLINE API通信、端末の表示、本番反映はこの受け入れ試験で確認する。

問題があれば REPLY_SEND_ENABLED を外してアプリからのAPI送信を停止する。受信側を戻す場合は REPLY_TOKEN_SHEET_ID を外し、トークン削除トリガーは残存行の削除が済んでから削除する。必要なら受信デプロイを元のバージョンへ戻す。返信履歴は保全する。

## 添付配信のセットアップ

テスト用と本番用に分けて、添付専用のCloudflare Workerに media/worker.mjs を配置する。Workerに非公開R2バケットを REPLY_MEDIA としてバインドし、環境ごとに別の MEDIA_UPLOAD_SECRET を登録する。バケットには30日で削除するライフサイクルを設定する。公開はWorkerの推測困難なURL単位で、バケット自体の公開URLは不要。アップロードは返信Apps Scriptからの認証済み要求だけを受け付ける。リンクを知っている人は発行から30日間開けるため、送信時に画面で確認する。旧台帳では setupReplyLedger を再実行すると添付と引用の列を末尾に追加できる。

返信アプリの添付保管先が未設定の場合、画面の添付ボタンは無効になる。PDF等のダウンロードと画像のインライン表示、LINEでの受信、添付名とURLの台帳記録をテスト用の相手で確認してから本番設定へ進む。Workerの運用・課金設定は既存受信リレーとは別に確認する。

送信相手の既読とPDF送信の制約は [LINE Developers FAQ](https://developers.line.biz/en/faq/tags/messaging-api/)、引用は [LINE Developersの送信仕様](https://developers.line.biz/en/docs/messaging-api/sending-messages/#send-quote-messages) を参照。公式のチャット履歴の一括書き出しは [チャットProのCSV](https://www.lycbiz.com/jp/manual/OfficialAccountManager/chat-various-settings/) を利用する。

## 開発履歴

履歴CSVは「会話ID」「送信日時」「方向」「本文」とそれぞれの既知の別名に対応する。時刻はISO 8601または日本時間の年月日・時分秒。台帳で会話IDが確定した送信テキストを対象とし、同じ相手・秒・本文の再取り込みを除外する。「記録」を押すと設定したCSVの現在の内容を台帳に追記する。台帳または転記元が存在しない場合は、画面上部にそれぞれのエラーを表示する。実際のチャットPro書き出しの列名と出力内容は未検証。

Macの既定アプリで開く場合は、Driveプレビューの「アプリで開く」から既定アプリを選ぶ。Google Drive for desktopとGoogleのApplication Launcherが必要。Webアプリから直接macOSアプリを起動する連携は追加していない。

- 2026-12-08 初版。仕様、所有者専用の返信画面、返信履歴、Reply・Pushの選択、受信側の任意トークン保管を実装。ローカル検証方法は test_reply.cjs を参照。クラウドへの配置と実送信は受け入れ試験の対象。
- 2026-12-08 会話一覧を縮小し、リプライを受信メニューへ移動。添付の保管、LINE送信、履歴を追加。ローカル検証は node --test test_reply.cjs media/test_worker.mjs。
