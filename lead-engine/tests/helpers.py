"""Test helpers: local HTTP servers (no external network), fake clock, data-dir builders. All data here is obviously fake."""
import csv
import json
import os
import shutil
import tempfile
import threading
import unittest
import urllib.request
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

FIX = os.path.join(os.path.dirname(__file__), 'fixtures')
TODAY = '2026-12-13'
REG_FIELDS = ['情報源ID', 'ルート(A-F)', '名称', '公式URL', '自動取得可否', '許容される取得間隔', '確認日']


def fixture(name):
    with open(os.path.join(FIX, name), 'rb') as fh:
        return fh.read()


class Clock:
    def __init__(self):
        self.t = 1_800_000_000.0
        self.sleeps = []

    def now(self):
        return self.t

    def sleep(self, s):
        self.sleeps.append(s)
        self.t += s


def no_proxy_opener():
    return urllib.request.build_opener(urllib.request.ProxyHandler({}))


class Server:
    """routes: path -> (status, content_type, body bytes). Records every request (path, user-agent)."""
    def __init__(self, routes):
        self.routes, self.hits = routes, []
        outer = self

        class H(BaseHTTPRequestHandler):
            def do_GET(self):
                outer.hits.append((self.path, self.headers.get('User-Agent', '')))
                st, ct, body = outer.routes.get(self.path.split('?')[0], (404, 'text/html', b'<html>not found</html>'))
                self.send_response(st)
                self.send_header('Content-Type', ct)
                self.end_headers()
                self.wfile.write(body if isinstance(body, bytes) else body.encode('utf-8'))

            def log_message(self, *a):
                pass
        self.httpd = ThreadingHTTPServer(('127.0.0.1', 0), H)
        self.port = self.httpd.server_address[1]
        self.base = f'http://127.0.0.1:{self.port}'
        self.key = f'127.0.0.1:{self.port}'
        threading.Thread(target=self.httpd.serve_forever, daemon=True).start()

    def close(self):
        self.httpd.shutdown()
        self.httpd.server_close()

    def pages(self):
        return [p for p, _ in self.hits if p != '/robots.txt']


ROBOTS_OK = (200, 'text/plain', 'User-agent: *\nAllow: /\n')


class DataDirTest(unittest.TestCase):
    def setUp(self):
        self.dd = tempfile.mkdtemp(prefix='lead-test-')
        self.env = {'LEAD_DATA_DIR': self.dd, 'LEAD_TODAY': TODAY}
        self.clock = Clock()
        self.servers = []

    def tearDown(self):
        for s in self.servers:
            s.close()
        shutil.rmtree(self.dd, ignore_errors=True)

    def serve(self, routes):
        s = Server(routes)
        self.servers.append(s)
        return s

    def fetcher(self):
        from lead_engine.fetch import Fetcher
        return Fetcher(self.dd, opener=no_proxy_opener(), sleep=self.clock.sleep, now=self.clock.now)

    def write_csv(self, name, fields, rows):
        with open(os.path.join(self.dd, name), 'w', newline='', encoding='utf-8') as fh:
            w = csv.DictWriter(fh, fieldnames=fields)
            w.writeheader()
            w.writerows(rows)

    def registry(self, rows):
        self.write_csv('SOURCE_REGISTRY.csv', REG_FIELDS, rows)

    def reg_row(self, sid, url, status='可', route='E', checked='2026-12-13', interval='1日1回以下', name='テスト情報源'):
        return {'情報源ID': sid, 'ルート(A-F)': route, '名称': name, '公式URL': url, '自動取得可否': status, '許容される取得間隔': interval, '確認日': checked}

    def write_candidates(self, items):
        with open(os.path.join(self.dd, 'candidates.jsonl'), 'a', encoding='utf-8') as fh:
            for i in items:
                fh.write(json.dumps(i, ensure_ascii=False) + '\n')

    def read_csv(self, name):
        p = os.path.join(self.dd, name)
        if not os.path.exists(p):
            return []
        with open(p, newline='', encoding='utf-8-sig') as fh:
            return list(csv.DictReader(fh))

    def queue(self):
        return self.read_csv('queue-20261213.csv')


def mk_item(title, text=None, **kw):
    from lead_engine.common import item_id
    base = dict(kind='tender', title=title, org='', area='', area_source='', source_url='http://127.0.0.1:1/x/' + title, found_on='', fetched_at='2026-12-13T09:00:00+09:00',
                posted_date='', deadline='', raw_quote=text or title, text=text or title, source_id='', route='E', origin='discover')
    base.update(kw)
    base['item_id'] = item_id(base['source_url'], base['title'], base['deadline'])
    return base
