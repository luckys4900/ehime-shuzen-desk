"""Turn untrusted page text (HTML / RSS / plain text) into candidate items. Nothing here interprets instructions in the text."""
import re
import xml.etree.ElementTree as ET
from html.parser import HTMLParser
from urllib.parse import urljoin, urlparse

from .common import content_hash, find_dates, host_key, item_id, nfkc, norm_company, strip_dates
from .keywords import (JOB_WORDS, PARTNER_WORDS, partner_hits, RELEVANT_WORDS, REPAIR_WORDS, TENDER_WORDS, areas_in, has_any)

BLOCK_TAGS = {'p', 'li', 'tr', 'div', 'br', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'section', 'article', 'dd', 'dt', 'ul', 'ol', 'table', 'body', 'header', 'footer', 'main'}
SKIP_TAGS = {'script', 'style', 'noscript', 'template', 'iframe', 'svg', 'head'}
ORG_RE = re.compile(r'((?:株式会社|有限会社|合同会社)\s*[^\s、。，,（）()「」]{2,16}|[^\s、。，,（）()「」]{2,14}(?:株式会社|有限会社|合同会社))')
DEADLINE_LABELS = ['提出期限', '応募期限', '受付期限', '申込期限', '公告期限', '参加申請期限', '見積提出期限', '締切', '締め切り', '期限', '受付期間', '募集期間', '応募期間']
POSTED_LABELS = ['掲載日', '公開日', '公告日', '更新日', '発表日', '投稿日', '公示日', '掲載']
EXCERPT_MAX = 400


class _Blocks(HTMLParser):
    def __init__(self):
        super().__init__(convert_charrefs=True)
        self.blocks, self._cur, self._links, self._skip, self._href, self._atext = [], [], [], 0, None, []

    def _flush(self):
        t = re.sub(r'\s+', ' ', ''.join(self._cur)).strip()
        if t:
            self.blocks.append((t, self._links))
        self._cur, self._links = [], []

    def handle_starttag(self, tag, attrs):
        if tag in SKIP_TAGS:
            self._skip += 1
        if tag in BLOCK_TAGS:
            self._flush()
        if tag == 'a' and not self._skip:
            self._href = dict(attrs).get('href')
            self._atext = []

    def handle_endtag(self, tag):
        if tag in SKIP_TAGS and self._skip:
            self._skip -= 1
        if tag in BLOCK_TAGS:
            self._flush()
        if tag == 'a' and self._href is not None:
            self._links.append((re.sub(r'\s+', ' ', ''.join(self._atext)).strip(), self._href))
            self._href = None

    def handle_data(self, data):
        if not self._skip:
            self._cur.append(data)
            if self._href is not None:
                self._atext.append(data)


def html_blocks(html):
    p = _Blocks()
    p.feed(html)
    p._flush()
    return p.blocks


def decode(data):
    for enc in ('utf-8', 'cp932', 'euc-jp'):
        try:
            return data.decode(enc)
        except UnicodeDecodeError:
            continue
    return data.decode('utf-8', 'replace')


def rss_entries(text):
    """[(title, link, description, date_text)]. Refuses DOCTYPE/ENTITY (XML bombs)."""
    if re.search(r'<!DOCTYPE|<!ENTITY', text, re.I):
        return []
    try:
        root = ET.fromstring(text)
    except ET.ParseError:
        return []
    out = []

    def tx(el, *names):
        for ch in el.iter():
            if ch.tag.split('}')[-1] in names and (ch.text or '').strip():
                return ch.text.strip()
        return ''
    for el in root.iter():
        if el.tag.split('}')[-1] in ('item', 'entry'):
            link = tx(el, 'link')
            if not link:
                for ch in el:
                    if ch.tag.split('}')[-1] == 'link' and ch.get('href'):
                        link = ch.get('href')
            out.append((tx(el, 'title'), link, re.sub(r'<[^>]+>', ' ', tx(el, 'description', 'summary', 'content')), tx(el, 'pubDate', 'date', 'updated', 'published')))
    return out


def classify_kind(text):
    """Coarse item kind from keywords: recruitment | tender | '' (decided by the pipeline classifier later)."""
    if partner_hits(text):
        return 'recruitment'
    if has_any(text, TENDER_WORDS):
        return 'tender'
    if has_any(text, JOB_WORDS):
        return 'recruitment'
    return ''


def deadline_of(text, ref):
    t = nfkc(text)
    for lab in DEADLINE_LABELS:
        i = t.find(lab)
        if i >= 0:
            seg = t[i:i + 70]
            ds = find_dates(seg, ref)
            if ds:
                return ds[-1][2].isoformat() if lab.endswith(('期間',)) else ds[0][2].isoformat()
    m = re.search(r'(令和\s*\d+年\s*\d+月\s*\d+日|\d{4}[年/\-]\d{1,2}[月/\-]\d{1,2}日?|\d{1,2}月\d{1,2}日)[^。]{0,6}(まで|迄)', t)
    if m:
        ds = find_dates(m.group(1), ref)
        if ds:
            return ds[0][2].isoformat()
    return ''


def posted_of(text, ref, deadline):
    t = nfkc(text)
    for lab in POSTED_LABELS:
        i = t.find(lab)
        if i >= 0:
            ds = find_dates(t[i:i + 40], ref)
            if ds:
                return ds[0][2].isoformat()
    for _, _, d in find_dates(t, ref):
        if d.isoformat() != deadline:
            return d.isoformat()
    return ''


def make_item(page_url, text, link, title, fetched_at, ref, org_default='', source_id='', route='', posted_hint='', origin='discover', id_title=None, id_salt=''):
    text = re.sub(r'\s+', ' ', text).strip()
    deadline = deadline_of(text, ref)
    posted = posted_hint or posted_of(text, ref, deadline)
    m = ORG_RE.search(text)
    org = org_default or (re.sub(r'\s+', '', m.group(1)) if m else '')
    kind = classify_kind(text)
    src = urljoin(page_url, link) if link else page_url
    if urlparse(src).scheme not in ('http', 'https'):
        src = page_url
    return dict(item_id=item_id(src, title if id_title is None else id_title, deadline, id_salt), kind=kind, title=title, org=org, area=areas_in(text), area_source='text' if areas_in(text) else '',
                source_url=src, found_on=page_url, fetched_at=fetched_at, posted_date=posted, deadline=deadline,
                raw_quote=text[:EXCERPT_MAX], text=text[:1500], source_id=source_id, route=route, origin=origin)


def items_from_page(page_url, data, fetched_at, ref, source_id='', route='', org_default='', master_names=None, origin='discover', salts=None):
    """Candidate items from a fetched page. Returns (items, outside_links[(href,text)]).

    salts: optional persistent dict {base item_id (link + link text): [content salts]}. Once a link / link text has been salted (several different
    notices behind it) it stays salted, so a group that shrinks to one item keeps its ids. The caller loads and saves it (pipeline state)."""
    text = decode(data) if isinstance(data, bytes) else data
    items, outside = [], []
    seen = set()
    cands = []
    master_names = master_names or set()
    page_host = host_key(page_url)
    entries = rss_entries(text) if re.match(r'\s*(<\?xml|<rss|<feed|<rdf)', text, re.I) else None
    if entries is not None:
        blocks = [(f'{t} {d}'.strip() + (f' {dt}' if dt else ''), [(t, l)] if l else [], t) for t, l, d, dt in entries]
    else:
        blocks = []
        for t, links in html_blocks(text) if '<' in text else [(ln, []) for ln in text.splitlines() if ln.strip()]:
            blocks.append((t, links, ''))
    for t, links, rss_title in blocks:
        for href, _txt in [(h, x) for x, h in links if h]:
            h = host_key(urljoin(page_url, href)) if urlparse(urljoin(page_url, href)).scheme in ('http', 'https') else ''
            if h and h != page_host and any(w in t for w in RELEVANT_WORDS):
                outside.append((urljoin(page_url, href), t[:80]))
        if not any(w in t for w in RELEVANT_WORDS):
            continue
        kw_links = [(x, h) for x, h in links if x and any(w in x for w in RELEVANT_WORDS)]
        pick = (kw_links or [(x, h) for x, h in links if x] or [(None, None)])[0]
        title = rss_title or pick[0] or t[:60]
        if not (partner_hits(t) or has_any(t, TENDER_WORDS + JOB_WORDS)):
            # plain repair mention: only a company signal if a company name is present
            m = ORG_RE.search(t)
            if not m:
                continue
            if norm_company(m.group(1)) in master_names:
                continue
            kind_override = 'company'
        else:
            kind_override = ''
        # identity: the title with dates/deadline labels removed (a linkless block's "title" is its first 60 characters, which may hold the deadline)
        id_title = strip_dates(rss_title or pick[0] or t)[:60]
        it = make_item(page_url, t, pick[1], title, fetched_at, ref, org_default, source_id, route, origin=origin, id_title=id_title)
        if kind_override:
            it['kind'] = 'company'
        cands.append((it, t, pick[1], title, id_title))
    # Several DIFFERENT notices can sit behind the same link and link text (e.g. a generic 「公募」 PDF link). Dropping the later ones
    # silently would lose leads, so a group with >1 distinct content gets a content salt for EVERY member (order-independent ids).
    groups = {}
    for it, t, _l, _ti, _idt in cands:
        groups.setdefault(it['item_id'], set()).add(content_hash(t))
    for it, t, link, title, id_title in cands:
        base = it['item_id']
        if len(groups[base]) > 1 or (salts is not None and salts.get(base)):
            kind = it['kind']
            ch = content_hash(t)
            it = make_item(page_url, t, link, title, fetched_at, ref, org_default, source_id, route, origin=origin, id_title=id_title, id_salt=ch)
            it['kind'] = kind
            if salts is not None:
                lst = salts.setdefault(base, [])
                if ch not in lst:
                    lst.append(ch)
        if it['item_id'] in seen:
            continue                                # the same notice repeated (identical content apart from dates)
        seen.add(it['item_id'])
        items.append(it)
    return items, outside
