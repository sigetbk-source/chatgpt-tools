import base64
import hashlib
import hmac
import json
import tempfile
import unittest
import urllib.request
from pathlib import Path

from receiver_health import (RestrictedRedirects, check_receiver, email_settings, record_check,
                             run_email_drill, secret_value, send_email_notice, send_pending_notices)


SECRET = 'local-mock-key' * 3
WORKER = 'https://receiver.example.test/healthz'
GAS = 'https://script.google.com/macros/s/test/exec'


class Reply:
    def __init__(self, data=None):
        self.data = data
        self.status = 200

    def __enter__(self):
        return self

    def __exit__(self, *args):
        return False

    def read(self, amount):
        return json.dumps(self.data).encode()[:amount]


class HealthTest(unittest.TestCase):
    def test_independent_worker_and_authenticated_storage_check(self):
        test = self

        class FakeHTTP:
            def open(self, request, **kwargs):
                if request == WORKER:
                    return Reply()
                test.assertEqual(request.full_url, GAS)
                signed = json.loads(request.data)
                proof = (signed['timestamp'] + '.' + signed['payload']).encode()
                test.assertEqual(base64.b64decode(signed['signature']), hmac.digest(SECRET.encode(), proof, hashlib.sha256))
                data = json.loads(base64.b64decode(signed['payload']))
                test.assertEqual(data['kind'], 'receiver_health')
                return Reply({'ok': True, 'nonce': data['nonce'], 'oldestPendingSeconds': 300})

        self.assertEqual(check_receiver(WORKER, GAS, SECRET, 600, FakeHTTP()), 'healthy')
        self.assertEqual(check_receiver(WORKER, GAS, SECRET, 300, FakeHTTP()), 'backlog')

    def test_alert_transition_and_recovery_are_persisted(self):
        with tempfile.TemporaryDirectory() as folder:
            path = Path(folder) / 'health.db'
            states = ['worker_unavailable', 'backlog', 'storage_unavailable', 'healthy', 'healthy']
            notices = [record_check(path, status, 2)['notice'] for status in states]
            self.assertEqual(notices, [None, 'outage', None, 'recovered', None])

    def test_email_outage_and_recovery_survive_delivery_error(self):
        with tempfile.TemporaryDirectory() as folder:
            path = Path(folder) / 'health.db'
            record_check(path, 'storage_unavailable', 1, queue_email=True)
            attempted = []

            def unavailable(notification):
                attempted.append(notification)
                raise OSError('SMTP unavailable')

            with self.assertRaises(OSError):
                send_pending_notices(path, unavailable)
            record_check(path, 'healthy', 1, queue_email=True)
            delivered = []
            send_pending_notices(path, delivered.append)
            self.assertEqual(delivered[0], attempted[0])
            self.assertEqual([notification[1] for notification in delivered], ['outage', 'recovered'])
            send_pending_notices(path, delivered.append)
            self.assertEqual(len(delivered), 2)

    def test_email_drill_exercises_outage_and_recovery_without_live_receiver(self):
        delivered = []
        run_email_drill(delivered.append, 3)
        self.assertEqual([notification[1:] for notification in delivered], [
            ('outage', 'storage_unavailable', 3), ('recovered', 'healthy', 0),
        ])

    def test_systemd_credentials_override_environment_and_preserve_spaces(self):
        with tempfile.TemporaryDirectory() as folder:
            environment = {'CREDENTIALS_DIRECTORY': folder, 'RECEIVER_HEALTH_SECRET': 'old-key'}
            name = 'RECEIVER_HEALTH_SECRET'
            self.assertEqual(secret_value(environment, name), 'old-key')
            (Path(folder) / name).write_bytes(b' new test key \r\n')
            self.assertEqual(secret_value(environment, name), ' new test key ')

    def test_email_uses_tls_and_contains_only_health_status(self):
        test = self
        sent = []

        class FakeSMTP:
            def __init__(self, host, port, timeout, context):
                test.assertEqual((host, port), ('smtp.example.test', 465))
                test.assertTrue(context.check_hostname)

            def __enter__(self):
                return self

            def __exit__(self, *args):
                return False

            def login(self, username, password):
                test.assertEqual((username, password), ('monitor@example.test', 'test-only-secret'))

            def send_message(self, message, from_addr, to_addrs):
                sent.append((message, from_addr, to_addrs))
                return {}

        settings = email_settings({
            'RECEIVER_ALERT_HOST': 'smtp.example.test', 'RECEIVER_ALERT_USERNAME': 'monitor@example.test',
            'RECEIVER_ALERT_PASSWORD': 'test-only-secret', 'RECEIVER_ALERT_SENDER': 'monitor@example.test',
            'RECEIVER_ALERT_RECIPIENT': 'owner@example.test',
        })
        send_email_notice(settings, 'テスト', ('abc123', 'outage', 'backlog', 3), smtp=FakeSMTP)
        message, sender, recipients = sent[0]
        self.assertEqual((sender, recipients), ('monitor@example.test', ['owner@example.test']))
        self.assertEqual(message['Message-ID'], '<receiver-abc123@example.test>')
        self.assertIn('障害', message['Subject'])
        self.assertIn('backlog', message.get_content())
        self.assertNotIn('test-only-secret', message.as_string())

    def test_only_google_echo_redirect_may_follow_signed_post(self):
        handler = RestrictedRedirects()
        req = urllib.request.Request(GAS, b'signed', {'Content-Type': 'application/json'})
        self.assertIsNone(handler.redirect_request(req, None, 302, '', {}, 'https://elsewhere.test/macros/echo'))
        follow = handler.redirect_request(req, None, 302, '', {}, 'https://script.googleusercontent.com/macros/echo?q=1')
        self.assertEqual(follow.get_method(), 'GET')
        self.assertIsNone(follow.data)


if __name__ == '__main__':
    unittest.main()
