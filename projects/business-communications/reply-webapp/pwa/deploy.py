"""Mac用。標準ライブラリだけで端末登録用の専用Workerを公開する。"""
import getpass
import json
import re
import secrets
import sys
import urllib.error
import urllib.request
from pathlib import Path

NAME = "line-reply"
BUCKET = "line-reply-devices"
SCRIPT = "/workers/scripts/" + NAME


class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *args):
        return None


def publish(account, token, api, code):
    if not re.fullmatch(r"[0-9a-f]{32}", account):
        raise ValueError("アカウントIDを確認してください。")
    if api is not None and not re.fullmatch(r"https://script\.google\.com/macros/s/[-_a-zA-Z0-9]+/exec", api):
        raise ValueError("PWA APIのウェブアプリURLを確認してください。")
    opener = urllib.request.build_opener(NoRedirect)
    base = "https://api.cloudflare.com/client/v4/accounts/" + account

    def call(path, method="GET", body=None, content="application/json"):
        if body is not None and not isinstance(body, bytes):
            body = json.dumps(body).encode()
        req = urllib.request.Request(base + path, data=body, method=method,
            headers={"Authorization": "Bearer " + token, "Content-Type": content})
        try:
            with opener.open(req, timeout=45) as resp:
                data = json.loads(resp.read())
        except urllib.error.HTTPError as err:
            raise RuntimeError(f"{method} {path} HTTP {err.code}。権限とアカウントを確認してください。") from None
        if not data.get("success"):
            raise RuntimeError(f"{method} {path} 失敗")
        return data.get("result")

    sub = call("/workers/subdomain")["subdomain"]
    workers = {w["id"] for w in call("/workers/scripts")}
    if sub != "sige-tbk" or "line-reply-media-production" not in workers:
        raise RuntimeError("既存の添付配信を確認できないため中止しました。")
    if NAME in workers:
        bindings = call(SCRIPT + "/settings")["bindings"]
        if not any(b.get("name") == "STATE" and b.get("bucket_name") == BUCKET for b in bindings):
            raise RuntimeError("同名の別アプリがあるため中止しました。")
    if api is None and NAME not in workers:
        raise RuntimeError("更新対象のWorkerがありません。")
    origin = f"https://{NAME}.{sub}.workers.dev"
    buckets = call("/r2/buckets")["buckets"]
    if not any(b["name"] == BUCKET for b in buckets):
        call("/r2/buckets", "POST", {"name": BUCKET})
    metadata = {"main_module": "worker.mjs", "compatibility_date": "2026-01-01",
        "bindings": [{"name": "STATE", "type": "r2_bucket", "bucket_name": BUCKET},
                     {"name": "GAS_API", "type": "secret_text", "text": api},
                     {"name": "CONTACT", "type": "plain_text", "text": origin}]}
    if api is None:
        metadata["bindings"] = [{"name": name, "type": "inherit"} for name in ("STATE", "GAS_API", "CONTACT")]
        metadata["bindings_inherit"] = "strict"
    boundary = secrets.token_hex(16)
    def part(name, mime, value):
        head = f'--{boundary}\r\nContent-Disposition: form-data; name="{name}"; filename="{name}"\r\nContent-Type: {mime}\r\n\r\n'
        return head.encode() + value + b"\r\n"
    payload = (part("metadata", "application/json", json.dumps(metadata).encode()) +
               part("worker.mjs", "application/javascript+module", code) +
               f"--{boundary}--\r\n".encode())
    call(SCRIPT, "PUT", payload, "multipart/form-data; boundary=" + boundary)
    if api is not None:
        call(SCRIPT + "/subdomain", "POST", {"enabled": True, "previews_enabled": False})
        call(SCRIPT + "/schedules", "PUT", [{"cron": "* * * * *"}])
    print("公開設定完了。初回の反映には時間がかかることがあります。")
    print(origin)


def main():
    if not sys.stdin.isatty():
        raise RuntimeError("Macのターミナルで実行してください。")
    code = Path(__file__).with_name("dist.mjs").read_bytes()
    address = input("本番CloudflareのアカウントホームURLまたはアカウントID: ").strip()
    account = address.removeprefix("https://dash.cloudflare.com/").split("/")[0]
    update_only = sys.argv[1:] == ["--update"]
    api = None if update_only else getpass.getpass("Apps ScriptのPWA API（v10）のウェブアプリURL（非表示）: ").strip()
    token = getpass.getpass("Cloudflare APIトークン（非表示）: ").strip()
    publish(account, token, api, code)


if __name__ == "__main__":
    try:
        main()
    except RuntimeError as err:
        sys.exit(str(err))
    except (KeyboardInterrupt, EOFError):
        sys.exit("中止しました。")
    except Exception as err:
        sys.exit("公開処理を中断しました。入力内容と通信を確認してください。 " + type(err).__name__)
