"""Shared helpers: data-dir paths, time, text normalisation, Japanese date parsing, CSV/JSONL I/O, file lock."""
import contextlib
import csv
import datetime
import hashlib
import json
import os
import re
import unicodedata

try:  # POSIX
    import fcntl
except ImportError:  # Windows
    fcntl = None
    try:
        import msvcrt
    except ImportError:
        msvcrt = None

JST = datetime.timezone(datetime.timedelta(hours=9))


class ConfigError(Exception):
    pass


def data_dir(env=None):
    d = (env or os.environ).get('LEAD_DATA_DIR', '')
    if not d:
        raise ConfigError('環境変数 LEAD_DATA_DIR が未設定です（リポジトリの外のフォルダを指定してください）')
    _refuse_inside_repo(d)
    os.makedirs(d, exist_ok=True)
    return d


def _repo_root():
    """The git working tree this package lives in ('' when installed elsewhere)."""
    cur = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
    for _ in range(4):
        if os.path.exists(os.path.join(cur, '.git')):
            return cur
        nxt = os.path.dirname(cur)
        if nxt == cur:
            break
        cur = nxt
    return ''


def _refuse_inside_repo(d):
    """The data directory holds company data, queue files and message drafts: it must never sit inside this (public) repository."""
    root = _repo_root()
    if not root:
        return
    real, rroot = os.path.realpath(d), os.path.realpath(root)
    if real == rroot or real.startswith(rroot + os.sep):
        raise ConfigError('LEAD_DATA_DIR がリポジトリの中を指しています。公開リポジトリに営業データが入らないよう、リポジトリの外のフォルダを指定してください')


def today(env=None):
    """Today's date in JST. LEAD_TODAY=YYYY-MM-DD overrides it (tests, replays)."""
    v = (env or os.environ).get('LEAD_TODAY', '')
    if v:
        return datetime.date.fromisoformat(v)
    return datetime.datetime.now(JST).date()


def now_iso():
    return datetime.datetime.now(JST).isoformat(timespec='seconds')


def sub(dd, *parts, make=True):
    p = os.path.join(dd, *parts)
    if make:
        os.makedirs(p if not os.path.splitext(parts[-1])[1] else os.path.dirname(p), exist_ok=True)
    return p


# ---------------- text ----------------
def nfkc(s):
    return unicodedata.normalize('NFKC', s or '')


def norm_text(s):
    """Normalised text for comparison: NFKC, lower-case, whitespace/punctuation removed."""
    s = nfkc(s).lower()
    return re.sub(r'[\s　、。，,．.・:：;；!！?？「」『』（）()\[\]【】\-－―~〜～/／]+', '', s)


def fold(s):
    """Matching form for keyword tests: NFKC, lower-case, ALL whitespace (incl. zero-width) removed, katakana unified to hiragana.
    '営　業　お　断　り' and 'セールス'/'せーるす'/'ｾｰﾙｽ' all fold to one spelling. Compare folded text with folded words only."""
    s = unicodedata.normalize('NFKC', s or '').lower()
    s = re.sub(r'[\s\u200b\u200c\u200d\u2060\ufeff]+', '', s)
    return ''.join(chr(ord(c) - 0x60) if '\u30a1' <= c <= '\u30f6' else c for c in s)


def host_key(url_or_host):
    """Pacing/robots key: lower-case host, `www.` stripped, non-default port kept."""
    from urllib.parse import urlparse
    s = url_or_host if '//' in url_or_host else '//' + url_or_host
    u = urlparse(s)
    h = (u.hostname or '').lower().rstrip('.')
    if h.startswith('www.'):
        h = h[4:]
    port = u.port
    if port and not ((u.scheme == 'http' and port == 80) or (u.scheme == 'https' and port == 443) or (not u.scheme and port in (80, 443))):
        h = f'{h}:{port}'
    return h


def norm_url(u):
    from urllib.parse import urlparse
    p = urlparse((u or '').strip())
    path = p.path.rstrip('/') or ''
    return f'{host_key(u)}{path}' + (f'?{p.query}' if p.query else '')


COMPANY_SUFFIX_RE = re.compile(r'(株式会社|有限会社|合同会社|\(株\)|\(有\)|一般社団法人|一般財団法人)')


def norm_company(name):
    s = nfkc(name)
    s = COMPANY_SUFFIX_RE.sub('', s)
    return re.sub(r'\s+', '', s).lower()


# ---------------- dates ----------------
_ERA = re.compile(r'(令和|平成|R|H)\s*(元|\d{1,2})\s*[年.]\s*(\d{1,2})\s*[月.]\s*(\d{1,2})\s*日?')
_WEST = re.compile(r'(\d{4})\s*[年/\-.]\s*(\d{1,2})\s*[月/\-.]\s*(\d{1,2})\s*日?')
_MD = re.compile(r'(\d{1,2})\s*月\s*(\d{1,2})\s*日')
_ERA_BASE = {'令和': 2018, 'R': 2018, '平成': 1988, 'H': 1988}


def _mk(y, m, d):
    try:
        return datetime.date(y, m, d)
    except ValueError:
        return None


def find_dates(text, ref=None):
    """[(start, end, date)] found in NFKC(text) in order. Year-less M月D日 uses ref's year (rolled forward if far in the past)."""
    t = nfkc(text)
    ref = ref or today()
    found, mask = [], [False] * len(t)

    def take(rx, conv):
        for m in rx.finditer(t):
            if any(mask[m.start():m.end()]):
                continue
            d = conv(m)
            if d:
                for i in range(m.start(), m.end()):
                    mask[i] = True
                found.append((m.start(), m.end(), d))
    take(_ERA, lambda m: _mk(_ERA_BASE[m.group(1)] + (1 if m.group(2) == '元' else int(m.group(2))), int(m.group(3)), int(m.group(4))))
    take(_WEST, lambda m: _mk(int(m.group(1)), int(m.group(2)), int(m.group(3))))

    def md(m):
        d = _mk(ref.year, int(m.group(1)), int(m.group(2)))
        if d and (ref - d).days > 180:
            d = _mk(ref.year + 1, int(m.group(1)), int(m.group(2)))
        return d
    take(_MD, md)
    found.sort()
    return found


# ---------------- ids ----------------
_DATE_LABEL_RE = re.compile(r'(?:提出期限|応募期限|受付期限|申込期限|公告期限|参加申請期限|見積提出期限|締め?切り?|期限|期日|受付期間|募集期間|応募期間|掲載日|公開日|公告日|更新日|投稿日|令和|平成)\s*[:：]?')


def strip_dates(text):
    """The text with every date and deadline label removed: the identity of a listing must not move when its deadline does."""
    t = nfkc(text or '')
    spans = [(a, b) for a, b, _ in find_dates(t)]
    for a, b in sorted(spans, reverse=True):
        t = t[:a] + ' ' + t[b:]
    t = _DATE_LABEL_RE.sub(' ', t)
    t = re.sub(r'(?:まで|迄|から|より)(?=\s|$)', ' ', t)
    return re.sub(r'\s+', ' ', t).strip()


# Status / closure words. A notice that closes (受付終了 ...) is still the SAME notice, so these must not move its content hash (and so its id).
_STATUS_WORDS = ['受付は終了しました', '募集は終了しました', '受付を終了しました', '募集を終了しました', '終了いたしました', '終了しました', '受付終了', '募集終了', '公募終了', '掲載終了', '応募終了',
                 '受付締切', '募集締切', '締め切りました', '締切済み', '締切済', '締め切り済み', '受付中', '募集中', '公募中', '掲載中', '締め切り', '締切', '終了']
_STATUS_RE = re.compile('|'.join(re.escape(w) for w in _STATUS_WORDS))


def strip_status(text):
    """The text with status / closure words removed (受付中, 受付終了, 募集終了, 締切, 終了しました ...)."""
    return re.sub(r'\s+', ' ', _STATUS_RE.sub(' ', text or '')).strip()


def content_hash(text):
    """Hash of the normalised body WITHOUT dates and status words: tells two different notices behind the same link / link text apart,
    and does not change when one of them closes."""
    return hashlib.sha256(norm_text(strip_status(strip_dates(text))).encode('utf-8')).hexdigest()[:10]


def item_id(source_url, title, deadline='', salt=''):
    """Identity of a listing = its URL + title WITH DATES AND DEADLINE LABELS REMOVED (+ an optional content salt when one page holds
    several different notices behind the same link text). The deadline is deliberately NOT part of it, directly or through the title:
    a changed deadline on the same notice is a REFRESH of the same item (so a prior approval can be invalidated), not a new lead."""
    key = '|'.join([norm_url(source_url), norm_text(strip_dates(title))] + ([salt] if salt else []))
    return 'L-' + hashlib.sha256(key.encode('utf-8')).hexdigest()[:14]


SIG_FIELDS = ('title', 'org', 'area', 'source_url', 'deadline', 'posted_date', 'raw_quote', 'text', 'finding_status',
              'contact_channel', 'channel_evidence', 'contact_window_text', 'contact_flags')


def item_sig(item):
    """Fingerprint of the fetched content of a candidate (NOT of fetched_at): the same page fetched again gives the same sig."""
    key = '\x1f'.join(str(item.get(k, '') or '') for k in SIG_FIELDS)
    return hashlib.sha256(key.encode('utf-8')).hexdigest()[:16]


def latest_by_id(items):
    """Last occurrence of each item_id wins (a refreshed candidate is appended again); first-seen order is kept."""
    out = {}
    for it in items:
        iid = it.get('item_id')
        if iid:
            out[iid] = it
    return out


def sha16(*parts):
    return hashlib.sha256('\x1f'.join(str(p) for p in parts).encode('utf-8')).hexdigest()[:16]


# ---------------- files ----------------
def read_csv(path):
    if not os.path.exists(path):
        return []
    with open(path, newline='', encoding='utf-8-sig') as fh:
        return list(csv.DictReader(fh))


def col(row, name, default=''):
    """Value of the first column whose header starts with `name` (the operator's CSV headers carry suffixes)."""
    if name in row:
        return (row.get(name) or '').strip()
    for k, v in row.items():
        if k and k.replace('（', '(').startswith(name):
            return (v or '').strip()
    return default


def append_csv(path, fields, rows):
    """Append rows (dicts) under an exclusive lock; writes the header for a new file."""
    os.makedirs(os.path.dirname(os.path.abspath(path)), exist_ok=True)
    with file_lock(path + '.lock'):
        new = not os.path.exists(path) or os.path.getsize(path) == 0
        with open(path, 'a', newline='', encoding='utf-8') as fh:
            w = csv.DictWriter(fh, fieldnames=fields, extrasaction='ignore')
            if new:
                w.writeheader()
            for r in rows:
                w.writerow(r)


def read_jsonl(path):
    out = []
    if os.path.exists(path):
        with open(path, encoding='utf-8') as fh:
            for line in fh:
                line = line.strip()
                if line:
                    try:
                        out.append(json.loads(line))
                    except ValueError:
                        pass
    return out


def append_jsonl(path, objs):
    os.makedirs(os.path.dirname(os.path.abspath(path)), exist_ok=True)
    with file_lock(path + '.lock'):
        with open(path, 'a', encoding='utf-8') as fh:
            for o in objs:
                fh.write(json.dumps(o, ensure_ascii=False) + '\n')


def read_json(path, default):
    try:
        with open(path, encoding='utf-8') as fh:
            return json.load(fh)
    except (OSError, ValueError):
        return default


def write_json(path, obj):
    os.makedirs(os.path.dirname(os.path.abspath(path)), exist_ok=True)
    tmp = path + '.tmp'
    with open(tmp, 'w', encoding='utf-8') as fh:
        json.dump(obj, fh, ensure_ascii=False, indent=1)
    os.replace(tmp, path)


@contextlib.contextmanager
def file_lock(path):
    """Exclusive cross-process lock (fcntl.flock on POSIX, msvcrt.locking on Windows)."""
    os.makedirs(os.path.dirname(os.path.abspath(path)), exist_ok=True)
    fh = open(path, 'a+', encoding='utf-8')
    try:
        if fcntl:
            fcntl.flock(fh, fcntl.LOCK_EX)
        elif msvcrt:
            fh.seek(0)
            msvcrt.locking(fh.fileno(), msvcrt.LK_LOCK, 1)
        yield fh
    finally:
        try:
            if fcntl:
                fcntl.flock(fh, fcntl.LOCK_UN)
            elif msvcrt:
                fh.seek(0)
                msvcrt.locking(fh.fileno(), msvcrt.LK_UNLCK, 1)
        finally:
            fh.close()
