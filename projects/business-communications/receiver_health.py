"""Check the LINE receiver and optionally deliver alerts by email."""

import argparse
import base64
import fcntl
import hashlib
import hmac
import json
import os
import re
import secrets
import smtplib
import sqlite3
import ssl
import tempfile
import time
import urllib.error
import urllib.parse
import urllib.request
from email.message import EmailMessage
from pathlib import Path
from urllib.parse import urlsplit


class RestrictedRedirects(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        target = urlsplit(newurl)
        if (code in {302, 303} and req.get_method() == 'POST' and
                target.scheme == 'https' and target.netloc == 'script.googleusercontent.com' and
                target.path == '/macros/echo'):
            return super().redirect_request(req, fp, code, msg, headers, newurl)
        return None


def check_receiver(worker_url, gas_url, secret, max_pending_age, opener=None):
    worker = urlsplit(worker_url)
    if (worker.scheme != 'https' or not worker.hostname or worker.username is not None or
            worker.path != '/healthz' or worker.query or worker.fragment or
            not re.fullmatch(r'https://script\.google\.com/macros/s/[A-Za-z0-9_-]+/exec', gas_url) or
            len(secret) < 32):
        raise ValueError('receiver health settings are incomplete')
    opener = opener or urllib.request.build_opener(RestrictedRedirects())
    try:
        worker_request = urllib.request.Request(
            worker_url, headers={'User-Agent': 'BusinessCommunicationsReceiverHealth/1.0'})
        with opener.open(worker_request, timeout=15) as response:
            if response.status != 200:
                return 'worker_unavailable'
    except OSError:
        return 'worker_unavailable'

    nonce = secrets.token_hex(16)
    timestamp = str(int(time.time()))
    body = {'kind': 'receiver_health', 'nonce': nonce}
    payload = base64.b64encode(json.dumps(body).encode()).decode()
    signature = base64.b64encode(hmac.new(secret.encode(), f'{timestamp}.{payload}'.encode(), hashlib.sha256).digest()).decode()
    envelope = {'kind': 'receiver_health', 'timestamp': timestamp, 'payload': payload, 'signature': signature}
    request = urllib.request.Request(gas_url, json.dumps(envelope).encode(), {'Content-Type': 'application/json'})
    try:
        with opener.open(request, timeout=25) as response:
            result = json.loads(response.read(4097))
        oldest = result.get('oldestPendingSeconds') if isinstance(result, dict) else None
        if (not isinstance(result, dict) or result.get('ok') is not True or result.get('nonce') != nonce or
                type(oldest) is not int or oldest < 0):
            return 'storage_unavailable'
    except (OSError, ValueError):
        return 'storage_unavailable'
    return 'backlog' if oldest >= max_pending_age else 'healthy'


def record_check(database, result, failures_before_alert, queue_email=False):
    db = sqlite3.connect(database, timeout=10)
    try:
        with db:
            db.execute('BEGIN IMMEDIATE')
            db.execute('CREATE TABLE IF NOT EXISTS probe (id INTEGER PRIMARY KEY, failures INTEGER, alert INTEGER)')
            failures, alerted = db.execute('SELECT failures, alert FROM probe WHERE id=1').fetchone() or (0, 0)
            failures = 0 if result == 'healthy' else failures + 1
            active = bool(failures and (alerted or failures >= failures_before_alert))
            notice = 'outage' if active and not alerted else 'recovered' if alerted and not active else None
            db.execute('INSERT OR REPLACE INTO probe VALUES (1,?,?)', (failures, active))
            if queue_email:
                db.execute('CREATE TABLE IF NOT EXISTS email_outbox '
                           '(id TEXT PRIMARY KEY, notice TEXT NOT NULL, result TEXT NOT NULL, failures INTEGER NOT NULL)')
                if notice:
                    db.execute('INSERT INTO email_outbox VALUES (?,?,?,?)',
                               (secrets.token_hex(16), notice, result, failures))
        return {'result': result, 'consecutive_failures': failures, 'notice': notice}
    finally:
        db.close()


def secret_value(environment, name):
    directory = environment.get('CREDENTIALS_DIRECTORY')
    if directory:
        try:
            return (Path(directory) / name).read_text(encoding='utf-8').rstrip('\r\n')
        except FileNotFoundError:
            pass
    return environment.get(name, '')


def email_settings(environment):
    transport = environment.get('RECEIVER_ALERT_TRANSPORT', 'smtp')
    settings = {name: environment.get('RECEIVER_ALERT_' + name.upper(), '') for name in ('sender', 'recipient')}
    if transport == 'smtp':
        settings['host'] = environment.get('RECEIVER_ALERT_HOST', '')
        settings['username'] = environment.get('RECEIVER_ALERT_USERNAME', '')
        settings['password'] = secret_value(environment, 'RECEIVER_ALERT_PASSWORD')
        if not re.fullmatch(r'[A-Za-z0-9.-]+', settings['host']):
            raise ValueError('receiver alert settings are incomplete')
    elif transport == 'gmail':
        for name in ('client_id', 'client_secret', 'refresh_token'):
            settings[name] = secret_value(environment, 'RECEIVER_GMAIL_' + name.upper())
    else:
        raise ValueError('unsupported receiver alert transport')
    if not all(settings.values()):
        raise ValueError('receiver alert settings are incomplete')
    settings['transport'] = transport
    for name in ('sender', 'recipient'):
        if not re.fullmatch(r'[^<>\s@,;]+@[A-Za-z0-9.-]+', settings[name]):
            raise ValueError('receiver alert address is invalid')
    return settings


def notice_message(settings, label, notification):
    notice_id, notice, result, failures = notification
    message = EmailMessage()
    message['From'] = settings['sender']
    message['To'] = settings['recipient']
    message['Message-ID'] = f'<receiver-{notice_id}@{settings["sender"].rsplit("@", 1)[1]}>'
    message['Subject'] = f'LINE受信監視（{label}） ' + ('障害' if notice == 'outage' else '復旧')
    message.set_content(f'監視結果 {result}\n連続失敗回数 {failures}\n')
    return message


class AlertDeliveryError(OSError):
    pass


class NoAlertRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


def post_gmail_json(opener, endpoint, body, headers, failure):
    request = urllib.request.Request(endpoint, body, headers)
    try:
        with opener.open(request, timeout=15) as response:
            data = json.loads(response.read(16385))
        if not isinstance(data, dict):
            raise ValueError('response is not an object')
        return data
    except (OSError, ValueError) as error:
        raise AlertDeliveryError(failure) from error


def send_gmail_notice(settings, message, opener=None):
    opener = opener or urllib.request.build_opener(NoAlertRedirect())
    form = urllib.parse.urlencode({
        'grant_type': 'refresh_token', 'client_id': settings['client_id'],
        'client_secret': settings['client_secret'], 'refresh_token': settings['refresh_token'],
    }).encode('ascii')
    auth = post_gmail_json(opener, 'https://oauth2.googleapis.com/token', form,
                          {'Content-Type': 'application/x-www-form-urlencoded'}, 'gmail_auth_failed')
    access_token = auth.get('access_token')
    if not isinstance(access_token, str) or not re.fullmatch(r'[A-Za-z0-9._~+/=-]+', access_token):
        raise AlertDeliveryError('gmail_auth_failed')
    raw = base64.urlsafe_b64encode(message.as_bytes()).decode('ascii')
    result = post_gmail_json(opener, 'https://gmail.googleapis.com/gmail/v1/users/me/messages/send',
                             json.dumps({'raw': raw}).encode('ascii'),
                             {'Content-Type': 'application/json', 'Authorization': 'Bearer ' + access_token},
                             'gmail_send_failed')
    if not isinstance(result.get('id'), str) or not result['id']:
        raise AlertDeliveryError('gmail_send_failed')


def send_email_notice(settings, label, notification, smtp=smtplib.SMTP_SSL):
    message = notice_message(settings, label, notification)
    if settings['transport'] == 'gmail':
        send_gmail_notice(settings, message)
        return
    with smtp(settings['host'], 465, timeout=15, context=ssl.create_default_context()) as server:
        server.login(settings['username'], settings['password'])
        if server.send_message(message, from_addr=settings['sender'], to_addrs=[settings['recipient']]):
            raise smtplib.SMTPException('receiver alert was declined')


def send_pending_notices(database, deliver):
    db = sqlite3.connect(database, timeout=10)
    try:
        for notification in db.execute('SELECT id, notice, result, failures FROM email_outbox ORDER BY rowid').fetchall():
            deliver(notification)
            with db:
                db.execute('DELETE FROM email_outbox WHERE id=?', (notification[0],))
    finally:
        db.close()


def run_email_drill(deliver, failures_before_alert):
    with tempfile.TemporaryDirectory(prefix='line-health-drill-') as folder:
        database = Path(folder) / 'drill.sqlite'
        for _ in range(failures_before_alert):
            record_check(database, 'storage_unavailable', failures_before_alert, queue_email=True)
        record_check(database, 'healthy', failures_before_alert, queue_email=True)
        send_pending_notices(database, deliver)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('state_db', type=Path, nargs='?')
    parser.add_argument('--failures', type=int, default=3)
    parser.add_argument('--max-pending-age', type=int, default=600)
    parser.add_argument('--email', choices=('test', 'production'), metavar='ENVIRONMENT',
                        help='deliver notices using the configured email transport')
    parser.add_argument('--drill-email', action='store_true',
                        help='send one simulated outage and recovery without contacting the receiver')
    args = parser.parse_args()
    if args.drill_email and (args.state_db is not None or args.email):
        parser.error('--drill-email uses its own temporary state and cannot be combined with --email')
    if not args.drill_email and args.state_db is None:
        parser.error('state_db is required for live monitoring')
    if min(args.failures, args.max_pending_age) < 1:
        parser.error('thresholds must be positive')
    os.umask(0o077)
    try:
        if args.drill_email:
            settings = email_settings(os.environ)
            try:
                run_email_drill(lambda notice: send_email_notice(settings, '模擬試験', notice), args.failures)
            except (OSError, smtplib.SMTPException):
                print(json.dumps({'result': 'drill_email_failed'}))
                return 1
            transport = settings['transport']
            print(json.dumps({'result': 'drill_accepted_by_' + transport, 'emails': 2}))
            return 0
        settings = email_settings(os.environ) if args.email else None
        with args.state_db.with_name(args.state_db.name + '.lock').open('a') as lock:
            try:
                fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
            except BlockingIOError:
                print(json.dumps({'result': 'probe_running'}))
                return 0
            result = check_receiver(os.environ.get('LINE_RECEIVER_WORKER_HEALTH_URL', ''),
                                    os.environ.get('LINE_RECEIVER_GAS_URL', ''),
                                    secret_value(os.environ, 'RECEIVER_HEALTH_SECRET'), args.max_pending_age)
            status = record_check(args.state_db, result, args.failures, queue_email=bool(settings))
            if settings:
                try:
                    label = 'テスト' if args.email == 'test' else '本番'
                    send_pending_notices(args.state_db, lambda notice: send_email_notice(settings, label, notice))
                except (OSError, smtplib.SMTPException):
                    status['email_pending'] = True
            print(json.dumps(status))
            return int(result != 'healthy' or status.get('email_pending', False))
    except ValueError as error:
        parser.error(str(error))


if __name__ == '__main__':
    raise SystemExit(main())
