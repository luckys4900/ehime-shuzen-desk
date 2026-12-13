import json
import os
import subprocess
import sys
import threading
import time
import urllib.error
import unittest

from lead_engine.common import host_key
from lead_engine.fetch import Fetcher, is_search_page, user_agent
from tests.helpers import DataDirTest, ROBOTS_OK, no_proxy_opener


class FakeResp:
    def __init__(self, status, ctype, body):
        self.status, self.headers, self._b = status, {'Content-Type': ctype}, body

    def read(self, n=-1):
        return self._b

    def __enter__(self):
        return self

    def __exit__(self, *a):
        return False


class FakeOpener:
    """Network-free opener: records (url, clock time) of every request."""
    def __init__(self, clock, robots=(200, 'text/plain', b'User-agent: *\nAllow: /\n')):
        self.clock, self.robots, self.calls = clock, robots, []

    def open(self, req, timeout=0):
        self.calls.append((req.full_url, self.clock.now()))
        if req.full_url.endswith('/robots.txt'):
            st, ct, b = self.robots
            if st != 200:
                raise urllib.error.HTTPError(req.full_url, st, 'x', {}, None)
            return FakeResp(st, ct, b)
        return FakeResp(200, 'text/html', b'<html>ok</html>')


class HostKeyTests(unittest.TestCase):
    def test_normalisation(self):
        self.assertEqual(host_key('http://WWW.Example.CO.JP/a'), 'example.co.jp')
        self.assertEqual(host_key('https://example.co.jp:443/a'), 'example.co.jp')
        self.assertEqual(host_key('http://www.example.test:8080/'), 'example.test:8080')
        self.assertEqual(host_key('www.example.test'), 'example.test')

    def test_search_pages_refused(self):
        self.assertTrue(is_search_page('https://www.google.com/search?q=x'))
        self.assertFalse(is_search_page('https://example.com/search'))

    def test_honest_ua(self):
        ua = user_agent({})
        self.assertIn('EhimeLeadEngine', ua)
        self.assertNotIn('Mozilla', ua)


class PacingTests(DataDirTest):
    def make(self, robots=None):
        op = FakeOpener(self.clock, **({'robots': robots} if robots else {}))
        return Fetcher(self.dd, opener=op, sleep=self.clock.sleep, now=self.clock.now), op

    def test_www_and_bare_host_share_pacing(self):
        f, op = self.make()
        f.get('http://www.example.test/a')
        f.get('http://example.test/b')
        pages = [t for u, t in op.calls if not u.endswith('robots.txt')]
        self.assertEqual(len(pages), 2)
        self.assertGreaterEqual(pages[1] - pages[0], 10.0)       # NOT paced separately
        self.assertEqual(len(os.listdir(os.path.join(self.dd, 'state', 'hosts'))) >= 1, True)
        names = [n for n in os.listdir(os.path.join(self.dd, 'state', 'hosts')) if n.endswith('.json')]
        self.assertEqual(names, ['example.test.json'])

    def test_crawl_delay_honoured(self):
        f, op = self.make(robots=(200, 'text/plain', b'User-agent: *\nCrawl-delay: 30\n'))
        f.get('http://example.test/a')
        f.get('http://example.test/b')
        pages = [t for u, t in op.calls if not u.endswith('robots.txt')]
        self.assertGreaterEqual(pages[1] - pages[0], 30.0)

    def test_threads_serialised_by_file_lock(self):
        op = FakeOpener(self.clock)
        fs = [Fetcher(self.dd, opener=op, sleep=self.clock.sleep, now=self.clock.now) for _ in range(2)]
        ts = [threading.Thread(target=lambda f=f, i=i: f.get(f'http://example.test/p{i}')) for i, f in enumerate(fs)]
        [t.start() for t in ts]
        [t.join() for t in ts]
        times = sorted(t for u, t in op.calls if not u.endswith('robots.txt'))
        self.assertEqual(len(times), 2)
        self.assertGreaterEqual(times[1] - times[0], 10.0)

    def test_cross_process_lock_blocks(self):
        """Another PROCESS holding the host lock file makes the fetch wait (fcntl.flock)."""
        if os.name == 'nt':
            self.skipTest('flock test is POSIX only')
        os.makedirs(os.path.join(self.dd, 'state', 'hosts'), exist_ok=True)
        path = os.path.join(self.dd, 'state', 'hosts', 'example.test.json')
        code = ('import fcntl,sys,time\nf=open(sys.argv[1],"a+")\nfcntl.flock(f,fcntl.LOCK_EX)\nprint("held",flush=True)\ntime.sleep(1.5)\n')
        p = subprocess.Popen([sys.executable, '-c', code, path], stdout=subprocess.PIPE, text=True)
        self.assertEqual(p.stdout.readline().strip(), 'held')
        f, op = self.make()
        t0 = time.time()
        f.get('http://example.test/a')
        self.assertGreaterEqual(time.time() - t0, 1.0)
        p.wait()


class RobotsTests(DataDirTest):
    def test_unknown_robots_refuses_automated_fetch(self):
        srv = self.serve({'/page': (200, 'text/html', b'<html>x</html>')})        # robots.txt -> 404 -> UNKNOWN
        f = self.fetcher()
        r = f.get(srv.base + '/page')
        self.assertTrue(r['refused'])
        self.assertEqual(r['reason'], 'robots_unknown')
        self.assertEqual(srv.pages(), [])                                          # the page itself was never requested
        log = self.read_csv('fetch-log.csv')
        self.assertTrue(any('REFUSED: robots UNKNOWN' in x['note'] for x in log))
        self.assertTrue(all(x['host'] == srv.key for x in log))

    def test_html_robots_is_unknown(self):
        srv = self.serve({'/robots.txt': (200, 'text/html', b'<html>soft 404</html>'), '/p': (200, 'text/html', b'x')})
        self.assertEqual(self.fetcher().robots_status(srv.base + '/p'), 'UNKNOWN')

    def test_single_view_once_per_url_per_day(self):
        srv = self.serve({'/page': (200, 'text/html', b'<html>x</html>')})
        f = self.fetcher()
        r1 = f.get(srv.base + '/page', single_view=True)
        self.assertFalse(r1['refused'])
        self.assertEqual(r1['status'], 200)
        r2 = f.get(srv.base + '/page', single_view=True)
        self.assertTrue(r2['refused'])
        self.assertEqual(r2['reason'], 'single_view_limit')
        self.assertEqual(len(srv.pages()), 1)
        modes = [x['mode'] for x in self.read_csv('fetch-log.csv') if not x['url'].endswith('robots.txt')]
        self.assertEqual(modes, ['single-view', 'single-view'])
        # a different URL is allowed; automated mode still refuses
        self.assertFalse(f.get(srv.base + '/other', single_view=True)['refused'])
        self.assertTrue(f.get(srv.base + '/page')['refused'])

    def test_ok_robots_fetch_disallow_and_ua(self):
        srv = self.serve({'/robots.txt': (200, 'text/plain', 'User-agent: *\nDisallow: /private/\n'), '/a': (200, 'text/html', b'ok'), '/private/x': (200, 'text/html', b'no')})
        f = self.fetcher()
        self.assertEqual(f.get(srv.base + '/a')['status'], 200)
        self.assertEqual(f.get(srv.base + '/private/x')['reason'], 'robots_disallow')
        self.assertNotIn('/private/x', srv.pages())
        self.assertTrue(all('EhimeLeadEngine' in ua for _, ua in srv.hits))

    def test_blocked_host_not_requested_again(self):
        srv = self.serve({'/robots.txt': ROBOTS_OK, '/a': (403, 'text/html', b'forbidden'), '/b': (200, 'text/html', b'ok')})
        f = self.fetcher()
        f.get(srv.base + '/a')
        r = f.get(srv.base + '/b')
        self.assertEqual(r['reason'], 'host_blocked')


if __name__ == '__main__':
    unittest.main()
