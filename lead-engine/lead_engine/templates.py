"""Private message templates (LEAD_DATA_DIR/templates.json — NEVER in the repository) and landing-page routing.

Only the version, the LP routes and extra banned words are read here. When templates.json is absent the code defaults apply."""
import os

from .common import nfkc, read_json

CAMPAIGN = '2027q1'
# code default (used when templates.json has no mapping): segment -> LP path
DEFAULT_LP = {
    '賃貸管理会社': '/repair/kanri/', '施設管理会社': '/repair/kanri/', '買取再販会社': '/repair/kaitori/', '店舗運営会社': '/repair/shop/',
    '売買仲介会社': '/sale-support/', '具体的な修繕案件の発注元': '/repair/#form', '協力業者募集企業': '',
}
SEGMENT_KEYWORDS = [   # first match wins
    ('買取再販会社', ('買取再販', '買取販売', '再販', 'リノベ再販')),
    ('売買仲介会社', ('売買仲介', '不動産仲介', '仲介')),
    ('店舗運営会社', ('店舗運営', 'チェーン', '店舗', 'テナント', '飲食')),
    ('施設管理会社', ('施設管理', 'ビル管理', 'ファシリティ', 'ビルメンテナンス', '建物管理')),
    ('賃貸管理会社', ('賃貸管理', '不動産管理', 'マンション管理', '管理会社', 'プロパティマネジメント', '賃貸')),
]


class Templates:
    def __init__(self, dd=None):
        self.data = read_json(os.path.join(dd, 'templates.json'), {}) if dd else {}
        if not isinstance(self.data, dict):
            self.data = {}

    @property
    def version(self):
        return str(self.data.get('version') or 'none')

    def lp_path(self, segment):
        """Template mapping (segment_meta / lp_routes) when present, else the code default. '' = no LP for this segment."""
        meta = (self.data.get('segment_meta') or {}).get(segment)
        if isinstance(meta, dict) and 'lp_path' in meta:
            return meta['lp_path'] or ''
        routes = self.data.get('lp_routes') or {}
        for k, v in routes.items():           # lp_routes keys can be combined, e.g. '賃貸管理会社 / 施設管理会社'
            if segment in [x.strip() for x in k.split('/')]:
                return v or ''
        return DEFAULT_LP.get(segment, '')

    def banned_extra(self):
        return [w for w in (self.data.get('banned_words') or []) if isinstance(w, str) and w]


def segment_of(row):
    """Segment of a queue row from its category, org and text. '' = unknown (no LP is chosen for it)."""
    cat = row.get('category', '')
    if cat == 'partner_recruitment':
        return '協力業者募集企業'
    if cat == 'open_case':
        return '具体的な修繕案件の発注元'
    text = nfkc(' '.join([row.get('org', ''), row.get('title', ''), row.get('raw_quote', '')]))
    for seg, kws in SEGMENT_KEYWORDS:
        if any(k in text for k in kws):
            return seg
    return ''


def lp_url(base, path, medium, ref='{法人ID}', campaign=CAMPAIGN):
    """Full LP URL with tracking. `ref` stays a {法人ID} placeholder in engine output; the sheet fills it with the real 法人ID."""
    from urllib.parse import urlsplit
    if not base or not path:
        return ''
    frag = ''
    if '#' in path:
        path, frag = path.split('#', 1)
        frag = '#' + frag
    u = urlsplit(base)
    q = f'utm_source=sales&utm_medium={medium}&utm_campaign={campaign}&ref={ref}'
    if u.query:
        q = u.query + '&' + q                      # keep a query already present on the base URL
    root = f'{u.scheme}://{u.netloc}{u.path.rstrip("/")}'
    return f'{root}{path}{"&" if "?" in path else "?"}{q}{frag}'
