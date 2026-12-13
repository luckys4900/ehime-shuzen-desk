"""Thin client for the changedetection.io REST API v1 (base URL and API key from env CD_BASE_URL / CD_API_KEY).

sync          registers ONLY registry rows with 自動取得可否=可 and a 確認日 (and robots=OK). Never 条件付き, never unknown.
pull          history/diff since the last run -> candidate items (same schema as discovery); also webhook payload files.
check-defaults lists watches and FAILS if any watch is not in the registry (e.g. the default news.ycombinator.com watch).
"""
import json
import os
import re
import shutil
import urllib.error
import urllib.request
from urllib.parse import urlparse

from .common import append_jsonl, now_iso, read_json, read_jsonl, today, write_json, norm_url, host_key
from .discover import _manual
from .extract import make_item
from .keywords import PARTNER_WORDS, RELEVANT_WORDS
from .registry import Registry


class CDError(Exception):
    def __init__(self, kind, msg=''):
        super().__init__(msg or kind)
        self.kind = kind     # api_down | quota | error


class Client:
    def __init__(self, base, key, opener=None, env=None):
        e = env if env is not None else os.environ
        self.base = (base or '').rstrip('/')
        host = urlparse(self.base).hostname or ''
        if self.base and host not in ('127.0.0.1', 'localhost', '::1') and e.get('CD_ALLOW_REMOTE') != '1':
            raise CDError('error', 'CD_BASE_URL は 127.0.0.1 のみ（リモートを使う場合は CD_ALLOW_REMOTE=1）')
        self.key = key
        self._opener = opener or urllib.request.build_opener(urllib.request.ProxyHandler({}))

    @classmethod
    def from_env(cls, env=None, opener=None):
        e = env if env is not None else os.environ
        if not e.get('CD_BASE_URL') or not e.get('CD_API_KEY'):
            return None
        return cls(e['CD_BASE_URL'], e['CD_API_KEY'], opener=opener, env=e)

    def _req(self, method, path, body=None, raw=False):
        data = json.dumps(body).encode('utf-8') if body is not None else None
        req = urllib.request.Request(self.base + path, data=data, method=method, headers={'x-api-key': self.key, 'Content-Type': 'application/json'})
        try:
            with self._opener.open(req, timeout=30) as r:
                txt = r.read().decode('utf-8', 'replace')
        except urllib.error.HTTPError as e:
            if e.code == 429:
                raise CDError('quota', 'HTTP 429')
            if e.code in (502, 503, 504):
                raise CDError('api_down', f'HTTP {e.code}')
            raise CDError('error', f'HTTP {e.code}')
        except Exception as e:  # noqa: BLE001
            raise CDError('api_down', type(e).__name__)
        if raw:
            return txt
        try:
            return json.loads(txt) if txt.strip() else {}
        except ValueError:
            raise CDError('error', 'non-JSON response')

    def list_watches(self):
        d = self._req('GET', '/api/v1/watch')
        return d if isinstance(d, dict) else {}

    def history(self, uuid):
        d = self._req('GET', f'/api/v1/watch/{uuid}/history')
        return d if isinstance(d, dict) else {}

    def diff(self, uuid, a, b):
        return self._req('GET', f'/api/v1/watch/{uuid}/difference/{a}/{b}?format=text', raw=True)

    def create(self, url, title, interval):
        return self._req('POST', '/api/v1/watch', {'url': url, 'title': title, 'time_between_check': interval, 'tag': 'lead-engine'})

    def delete(self, uuid):
        return self._req('DELETE', f'/api/v1/watch/{uuid}', raw=True)


def interval_of(text):
    """Registry 許容される取得間隔 -> changedetection time_between_check (conservative; default weekly)."""
    t = text or ''
    if '月1回' in t or '月１回' in t:
        return {'weeks': 4}
    if '週1回' in t or '週１回' in t:
        return {'weeks': 1}
    if '1日1回' in t or '1日１回' in t:
        return {'days': 1}
    return {'weeks': 1}


def sync(dd, client, fetcher):
    reg = Registry(dd)
    have = {norm_url(w.get('url', '')) for w in client.list_watches().values()}
    out = dict(status='ok', registered=0, already=0, skipped=0, detail='')
    for r in reg.rows:
        if r['kind'] != 'yes' or not r['checked'] or not r['url']:
            continue                                  # ONLY 可 + 確認日 (条件付き is never auto-monitored)
        if norm_url(r['url']) in have:
            out['already'] += 1
            continue
        if fetcher.robots_status(r['url']) != 'OK':
            _manual(dd, r['url'], 'robots UNKNOWN: not registered for monitoring', r['id'])
            out['skipped'] += 1
            continue
        client.create(r['url'], f"{r['id']} {r['name']}"[:100], interval_of(r['interval']))
        out['registered'] += 1
    return out


ADDED_RE = re.compile(r'^\((?:added|into)\)\s*(.+)$')


def added_lines(diff_text):
    lines = [ln.strip() for ln in diff_text.splitlines() if ln.strip()]
    marked = [m.group(1) for m in (ADDED_RE.match(ln) for ln in lines) if m]
    if marked:
        return marked
    return [ln for ln in lines if not ln.startswith(('(removed)', '(changed)'))]


def _items(lines, url, row, ref, origin):
    items = []
    for ln in lines:
        if any(w in ln for w in RELEVANT_WORDS):
            items.append(make_item(url, ln, None, ln[:60], now_iso(), ref, '', row['id'] if row else '', row['route'] if row else '', origin=origin))
    return items


def pull(dd, client, run_id='', env=None):
    reg = Registry(dd)
    state_path = os.path.join(dd, 'state', 'monitor.json')
    state = read_json(state_path, {})
    ref = today(env)
    existing = {c['item_id'] for c in read_jsonl(os.path.join(dd, 'candidates.jsonl'))}
    out = dict(status='ok', items=0, watches=0, detail='')
    new_items = []
    for uuid, w in client.list_watches().items():
        rows = reg.watch_match(w.get('url', ''))
        ok = bool(rows) and reg.allowed_auto(rows[0])[0]
        if not ok:
            continue                                  # unknown / not-allowed watches are never read (check-defaults reports them)
        out['watches'] += 1
        hist = sorted(client.history(uuid), key=lambda x: int(x))
        if not hist:
            continue
        last = state.get(uuid)
        if last is None:
            state[uuid] = hist[-1]                    # baseline: nothing to diff yet
            continue
        for i, ts in enumerate(hist):
            if int(ts) > int(last) and i > 0:
                lines = added_lines(client.diff(uuid, hist[i - 1], ts))
                new_items += [dict(it, run_id=run_id) for it in _items(lines, w['url'], rows[0], ref, 'monitor')]
        state[uuid] = hist[-1]
    uniq = []
    for it in new_items:
        if it['item_id'] not in existing:
            existing.add(it['item_id'])
            uniq.append(it)
    append_jsonl(os.path.join(dd, 'candidates.jsonl'), uniq)
    write_json(state_path, state)
    out['items'] = len(uniq)
    return out


def webhooks(dd, run_id='', env=None):
    """Read webhook payload files dropped in LEAD_DATA_DIR/webhooks/*.json (untrusted). Only registry-allowed URLs are used."""
    d = os.path.join(dd, 'webhooks')
    out = dict(status='skipped', items=0, files=0, detail='no webhooks dir')
    if not os.path.isdir(d):
        return out
    reg = Registry(dd)
    ref = today(env)
    existing = {c['item_id'] for c in read_jsonl(os.path.join(dd, 'candidates.jsonl'))}
    out['status'] = 'ok'
    for name in sorted(os.listdir(d)):
        p = os.path.join(d, name)
        if not name.endswith('.json') or not os.path.isfile(p):
            continue
        out['files'] += 1
        try:
            with open(p, encoding='utf-8') as fh:
                payload = json.load(fh)
            url = str(payload.get('url') or payload.get('watch_url') or '')
            msg = re.sub(r'<[^>]+>', ' ', str(payload.get('message') or payload.get('body') or ''))
        except (ValueError, AttributeError, OSError):
            url, msg = '', ''
        rows = reg.watch_match(url) if url else []
        if rows and reg.allowed_auto(rows[0])[0]:
            its = [dict(i, run_id=run_id) for i in _items(added_lines(msg), url, rows[0], ref, 'webhook') if i['item_id'] not in existing]
            existing.update(i['item_id'] for i in its)
            append_jsonl(os.path.join(dd, 'candidates.jsonl'), its)
            out['items'] += len(its)
        else:
            _manual(dd, url or name, 'webhook for a URL not allowed by the registry (ignored)')
        os.makedirs(os.path.join(d, 'processed'), exist_ok=True)
        shutil.move(p, os.path.join(d, 'processed', name))
    return out


def check_defaults(dd, client, delete=False, confirm=None):
    """-> dict(ok, unknown=[...], deleted=n). `confirm(unknown_list) -> bool` must be supplied for --delete."""
    reg = Registry(dd)
    unknown = []
    for uuid, w in client.list_watches().items():
        rows = reg.watch_match(w.get('url', ''))
        if not rows:
            unknown.append(dict(uuid=uuid, url=w.get('url', ''), title=w.get('title', ''), reason='not in registry'))
        elif not reg.allowed_auto(rows[0])[0]:
            unknown.append(dict(uuid=uuid, url=w.get('url', ''), title=w.get('title', ''), reason='registry does not allow automatic fetching'))
    deleted = 0
    if unknown and delete and confirm and confirm(unknown):
        for u in unknown:
            client.delete(u['uuid'])
            deleted += 1
    return dict(ok=not unknown or deleted == len(unknown), unknown=unknown, deleted=deleted)
