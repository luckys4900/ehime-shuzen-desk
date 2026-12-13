"""Source registry (SOURCE_REGISTRY.csv in LEAD_DATA_DIR). The registry is the ONLY authority for automatic fetching.

自動取得可否 values: 可 / 条件付き / 不明→手動 / 不可 / 対象外.
  可          -> may be fetched/monitored automatically (still subject to robots: UNKNOWN is refused)
  条件付き    -> only when the condition is recorded AND confirmed by a human in conditions-met.csv
  other       -> NEVER fetched automatically (manual review only)
"""
import os
import re
from urllib.parse import urlparse

from .common import col, host_key, norm_url, read_csv

REGISTRY_FILE = 'SOURCE_REGISTRY.csv'
CONDITIONS_FILE = 'conditions-met.csv'   # columns: 情報源ID, 条件, 確認者, 確認日  (all four required)


def status_kind(text):
    t = (text or '').strip()
    if t.startswith('条件付き'):
        return 'conditional'
    if t.startswith('可'):
        return 'yes'
    if t.startswith(('不可', '対象外')):
        return 'no'
    return 'manual'      # 不明→手動, empty, or anything unrecognised: never automatic


def first_url(text):
    m = re.search(r'https?://[^\s、，,（）()]+', text or '')
    return m.group(0) if m else ''


class Registry:
    def __init__(self, dd):
        self.dd = dd
        self.rows = []
        for r in read_csv(os.path.join(dd, REGISTRY_FILE)):
            sid = col(r, '情報源ID')
            if not sid:
                continue
            url = first_url(col(r, '公式URL'))
            self.rows.append(dict(
                id=sid, route=col(r, 'ルート'), name=col(r, '名称'), url=url,
                kind=status_kind(col(r, '自動取得可否')), raw_status=col(r, '自動取得可否'),
                checked=col(r, '確認日'), interval=col(r, '許容される取得間隔'), host=host_key(url) if url else ''))
        self.conditions = {}
        for r in read_csv(os.path.join(dd, CONDITIONS_FILE)):
            if col(r, '情報源ID') and col(r, '条件') and col(r, '確認者') and col(r, '確認日'):
                self.conditions[col(r, '情報源ID')] = r

    def by_id(self, sid):
        for r in self.rows:
            if r['id'] == sid:
                return r
        return None

    def allowed_auto(self, row):
        """(ok, reason). Only 可 — or 条件付き with a human-confirmed condition — and a 確認日 — may be fetched automatically."""
        if not row:
            return False, 'not in registry'
        if not row['url']:
            return False, 'no URL'
        if not row['checked']:
            return False, '確認日 missing'
        if row['kind'] == 'yes':
            return True, ''
        if row['kind'] == 'conditional':
            if row['id'] in self.conditions:
                return True, ''
            return False, '条件付き: condition not recorded/confirmed in ' + CONDITIONS_FILE
        return False, f"自動取得可否={row['raw_status'][:20]}"

    def match_url(self, url):
        """Registry row whose host matches the URL's host (None if unknown host)."""
        h = host_key(url)
        best = None
        for r in self.rows:
            if r['host'] and r['host'] == h:
                if not best or len(urlparse(r['url']).path) > len(urlparse(best['url']).path) and urlparse(url).path.startswith(urlparse(r['url']).path):
                    best = r
        return best

    def hosts(self):
        return {r['host'] for r in self.rows if r['host']}

    def watch_match(self, url):
        n = norm_url(url)
        return [r for r in self.rows if r['url'] and norm_url(r['url']) == n]
