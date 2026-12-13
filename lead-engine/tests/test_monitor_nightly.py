import json
import os
import re
import threading
import unittest
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

from lead_engine import monitor, nightly
from lead_engine.cli import main as cli_main
from tests.helpers import DataDirTest, ROBOTS_OK, fixture


class StubCD:
    """Fake changedetection.io REST API v1."""
    def __init__(self, watches=None, history=None, diffs=None, fail=None):
        self.watches, self.hist, self.diffs, self.fail = watches or {}, history or {}, diffs or {}, fail
        self.calls = []
        outer = self

        class H(BaseHTTPRequestHandler):
            def _send(self, code, obj, raw=False):
                self.send_response(code)
                self.end_headers()
                self.wfile.write(obj.encode() if raw else json.dumps(obj).encode())

            def _auth(self):
                outer.calls.append((self.command, self.path, self.headers.get('x-api-key')))
                if outer.fail:
                    self._send(outer.fail, {})
                    return False
                if self.headers.get('x-api-key') != 'test-key':
                    self._send(403, {})
                    return False
                return True

            def do_GET(self):
                if not self._auth():
                    return
                p = self.path.split('?')[0]
                if p == '/api/v1/watch':
                    return self._send(200, outer.watches)
                m = re.match(r'/api/v1/watch/([^/]+)/history$', p)
                if m:
                    return self._send(200, outer.hist.get(m.group(1), {}))
                m = re.match(r'/api/v1/watch/([^/]+)/difference/(\d+)/(\d+)$', p)
                if m:
                    return self._send(200, outer.diffs.get((m.group(1), m.group(2), m.group(3)), ''), raw=True)
                self._send(404, {})

            def do_POST(self):
                if not self._auth():
                    return
                n = int(self.headers.get('Content-Length', 0))
                body = json.loads(self.rfile.read(n))
                outer.calls.append(('BODY', body))
                outer.watches['new-%d' % len(outer.watches)] = {'url': body['url'], 'title': body['title']}
                self._send(201, {'uuid': 'x'})

            def do_DELETE(self):
                if not self._auth():
                    return
                outer.watches.pop(self.path.rsplit('/', 1)[1], None)
                self._send(204, '', raw=True)

            def log_message(self, *a):
                pass
        self.httpd = ThreadingHTTPServer(('127.0.0.1', 0), H)
        self.url = f'http://127.0.0.1:{self.httpd.server_address[1]}'
        threading.Thread(target=self.httpd.serve_forever, daemon=True).start()

    def close(self):
        self.httpd.shutdown()
        self.httpd.server_close()


class MonitorTests(DataDirTest):
    def cd(self, **kw):
        s = StubCD(**kw)
        self.servers.append(s)
        return s

    def client(self, s):
        return monitor.Client(s.url, 'test-key', env={})

    def test_check_defaults_detects_unknown_watches(self):
        self.registry([self.reg_row('SRC-OK', 'http://127.0.0.1:1/news.html'), self.reg_row('SRC-NO', 'http://127.0.0.1:1/closed.html', status='不可')])
        s = self.cd(watches={'u1': {'url': 'https://news.ycombinator.com/', 'title': 'Hacker News'},
                             'u2': {'url': 'https://changedetection.io/CHANGELOG.md', 'title': 'changedetection.io changelog'},
                             'u3': {'url': 'http://www.127.0.0.1:1/news.html', 'title': 'ok one'},
                             'u4': {'url': 'http://127.0.0.1:1/closed.html', 'title': 'registered but 不可'}})
        r = monitor.check_defaults(self.dd, self.client(s))
        self.assertFalse(r['ok'])
        self.assertEqual(sorted(u['uuid'] for u in r['unknown']), ['u1', 'u2', 'u4'])
        self.assertEqual(len(s.watches), 4)                                   # nothing deleted without confirmation
        r = monitor.check_defaults(self.dd, self.client(s), delete=True, confirm=lambda u: False)
        self.assertEqual((r['deleted'], len(s.watches)), (0, 4))
        r = monitor.check_defaults(self.dd, self.client(s), delete=True, confirm=lambda u: True)
        self.assertEqual(sorted(s.watches), ['u3'])
        self.assertTrue(monitor.check_defaults(self.dd, self.client(s))['ok'])

    def test_cli_check_defaults_fails_exit_code(self):
        self.registry([self.reg_row('SRC-OK', 'http://127.0.0.1:1/news.html')])
        s = self.cd(watches={'u1': {'url': 'https://news.ycombinator.com/', 'title': 'HN'}})
        env = dict(self.env, CD_BASE_URL=s.url, CD_API_KEY='test-key')
        os.environ.update(env)
        try:
            self.assertEqual(cli_main(['monitor', 'check-defaults'], env), 2)
        finally:
            for k in env:
                os.environ.pop(k, None)

    def test_remote_base_refused(self):
        with self.assertRaises(monitor.CDError):
            monitor.Client('http://203.0.113.5:5000', 'k', env={})

    def test_sync_registers_only_ka_with_confirmation_date(self):
        srv = self.serve({'/robots.txt': ROBOTS_OK})
        bad = self.serve({})                                                      # robots 404 -> UNKNOWN
        self.registry([self.reg_row('SRC-1', srv.base + '/a.html', status='可（RSS）', interval='1日1回以下'),
                       self.reg_row('SRC-2', srv.base + '/b.html', status='可', checked=''),
                       self.reg_row('SRC-3', srv.base + '/c.html', status='条件付き（月1回以下）', interval='月1回以下'),
                       self.reg_row('SRC-4', srv.base + '/d.html', status='不明→手動'),
                       self.reg_row('SRC-5', srv.base + '/e.html', status='不可'),
                       self.reg_row('SRC-6', srv.base + '/f.html', status='対象外（受信）'),
                       self.reg_row('SRC-7', bad.base + '/g.html', status='可')])
        s = self.cd()
        r = monitor.sync(self.dd, self.client(s), self.fetcher())
        self.assertEqual((r['registered'], r['skipped']), (1, 1))
        self.assertEqual([w['url'] for w in s.watches.values()], [srv.base + '/a.html'])
        body = next(c[1] for c in s.calls if c[0] == 'BODY')
        self.assertEqual(body['time_between_check'], {'days': 1})
        self.assertEqual(monitor.sync(self.dd, self.client(s), self.fetcher())['registered'], 0)      # idempotent
        self.assertIn('robots UNKNOWN', self.read_csv('manual-review.csv')[0]['reason'])

    def test_pull_turns_diffs_into_items_and_keeps_position(self):
        url = 'http://127.0.0.1:1/news.html'
        self.registry([self.reg_row('SRC-OK', url)])
        s = self.cd(watches={'w1': {'url': url, 'title': 't'}, 'u9': {'url': 'https://news.ycombinator.com/', 'title': 'HN'}},
                    history={'w1': {'100': '/a', '200': '/b'}, 'u9': {'1': '/x', '2': '/y'}},
                    diffs={('w1', '100', '200'): '(changed) 原状回復 1件\n(into) 原状回復 2件 協力業者募集 松山市 提出期限 令和8年12月30日まで\n(added) ごみ収集日の変更'})
        c = self.client(s)
        r = monitor.pull(self.dd, c, 'R1', self.env)
        self.assertEqual(r['items'], 0)                                           # first run = baseline
        s.hist['w1']['300'] = '/c'
        s.diffs[('w1', '200', '300')] = '(added) 修繕工事 入札公告 松山市 提出期限 令和8年12月30日まで\n(added) ごみ収集日の変更\n(removed) 古い行'
        r = monitor.pull(self.dd, c, 'R2', self.env)
        self.assertEqual(r['items'], 1)
        with open(os.path.join(self.dd, 'candidates.jsonl'), encoding='utf-8') as fh:
            it = json.loads(fh.readline())
        self.assertEqual((it['origin'], it['deadline'], it['kind']), ('monitor', '2026-12-30', 'tender'))
        self.assertIn('修繕工事 入札公告', it['raw_quote'])
        self.assertEqual(monitor.pull(self.dd, c, 'R3', self.env)['items'], 0)    # nothing new
        self.assertFalse(any('/u9/' in str(c) or '/watch/u9/' in str(c) for c in s.calls))   # unknown watches never read

    def test_webhook_files(self):
        url = 'http://127.0.0.1:1/news.html'
        self.registry([self.reg_row('SRC-OK', url)])
        os.makedirs(os.path.join(self.dd, 'webhooks'))
        with open(os.path.join(self.dd, 'webhooks', '1.json'), 'w', encoding='utf-8') as fh:
            json.dump({'url': url, 'message': '<b>(into)</b> 協力業者募集 内装 松山市'}, fh, ensure_ascii=False)
        with open(os.path.join(self.dd, 'webhooks', '2.json'), 'w', encoding='utf-8') as fh:
            json.dump({'url': 'http://evil.example.invalid/', 'message': '協力業者募集 内装'}, fh)
        r = monitor.webhooks(self.dd, 'R', self.env)
        self.assertEqual((r['files'], r['items']), (2, 1))
        self.assertTrue(os.path.exists(os.path.join(self.dd, 'webhooks', 'processed', '1.json')))
        self.assertEqual(len(self.read_csv('manual-review.csv')), 1)


class NightlyTests(DataDirTest):
    def setUp(self):
        super().setUp()
        self.page = self.serve({'/robots.txt': ROBOTS_OK, '/seed.html': (200, 'text/html', fixture('seed_page.html'))})
        self.registry([self.reg_row('SRC-S1', self.page.base + '/seed.html')])
        self.write_csv('discovery-seeds.csv', ['seed_url', 'source_id'], [{'seed_url': self.page.base + '/seed.html', 'source_id': 'SRC-S1'}])

    def statuses(self, st):
        return {k: v['status'] for k, v in st['steps'].items()}

    def test_happy_path_records_state_and_is_idempotent(self):
        env = dict(self.env)
        st = nightly.run(self.dd, env=env, fetcher=self.fetcher(), client=None)
        s = self.statuses(st)
        self.assertEqual((s['discover'], s['pipeline'], s['propose']), ('ok', 'ok', 'ok'))
        self.assertEqual(s['monitor_pull'], 'skipped')
        self.assertTrue(os.path.exists(os.path.join(self.dd, 'state', 'nightly-state.json')))
        n = len(self.queue())
        self.assertGreater(n, 0)
        nightly.run(self.dd, env=env, fetcher=self.fetcher(), client=None)
        self.assertEqual(len(self.queue()), n)                                   # no re-adding

    def test_api_down_blocks_monitor_and_produces_nothing_from_it(self):
        dead = StubCD(fail=503)
        self.servers.append(dead)
        self.write_csv('discovery-seeds.csv', ['seed_url', 'source_id'], [])      # no discovery either
        st = nightly.run(self.dd, env=dict(self.env), fetcher=self.fetcher(), client=monitor.Client(dead.url, 'test-key', env={}))
        s = self.statuses(st)
        self.assertEqual((s['check_defaults'], s['monitor_sync'], s['monitor_pull']), ('api_down', 'skipped', 'skipped'))
        self.assertEqual((s['pipeline'], s['propose']), ('skipped', 'skipped'))
        self.assertEqual(self.queue(), [])
        self.assertIn('check_defaults', nightly.failed(st))

    def test_quota_status(self):
        q = StubCD(fail=429)
        self.servers.append(q)
        st = nightly.run(self.dd, env=dict(self.env), fetcher=self.fetcher(), client=monitor.Client(q.url, 'test-key', env={}))
        self.assertEqual(self.statuses(st)['check_defaults'], 'quota')

    def test_unknown_default_watch_blocks_monitor_step(self):
        cd = StubCD(watches={'u1': {'url': 'https://news.ycombinator.com/', 'title': 'HN'}})
        self.servers.append(cd)
        st = nightly.run(self.dd, env=dict(self.env), fetcher=self.fetcher(), client=monitor.Client(cd.url, 'test-key', env={}))
        s = self.statuses(st)
        self.assertEqual((s['check_defaults'], s['monitor_sync'], s['monitor_pull']), ('source_error', 'skipped', 'skipped'))
        self.assertEqual(s['discover'], 'ok')                                     # discovery is independent and still feeds the pipeline

    def test_source_error_in_discovery_does_not_invent_leads(self):
        self.page.routes['/seed.html'] = (500, 'text/html', b'boom')
        st = nightly.run(self.dd, env=dict(self.env), fetcher=self.fetcher(), client=None)
        s = self.statuses(st)
        self.assertEqual(s['discover'], 'source_error')
        self.assertEqual((s['pipeline'], s['propose']), ('skipped', 'skipped'))
        self.assertEqual(self.queue(), [])

    def test_cli_status(self):
        nightly.run(self.dd, env=dict(self.env), fetcher=self.fetcher(), client=None)
        self.assertEqual(nightly.status(self.dd)['last_run']['steps']['pipeline']['status'], 'ok')


if __name__ == '__main__':
    unittest.main()
