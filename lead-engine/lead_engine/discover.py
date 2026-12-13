"""Discovery Engine: find NEW companies, open cases and sources from operator-supplied seeds.

Seeds (discovery-seeds.csv: seed_url, query, source_id, note). A seed is fetched ONLY if the registry allows it
(自動取得可否=可, or 条件付き with a human-confirmed condition) AND robots.txt is a clean 200. Everything else goes
to manual-review.csv and is never fetched. Newly seen external sites go to source-proposals.csv (never auto-registered).
"""
import os

from .common import append_csv, append_jsonl, col, host_key, item_sig, latest_by_id, norm_company, now_iso, read_csv, read_json, read_jsonl, today, write_json
from .extract import items_from_page
from .registry import Registry

MANUAL_FIELDS = ['found_at', 'url_or_query', 'reason', 'source_id', 'status']
PROPOSAL_FIELDS = ['proposal_id', 'url', 'found_on', 'found_at', 'hint', '利用規約_要確認', 'robots_要確認', '取得間隔_要確認', '営業利用可否_要確認', '状態']


def master_names(dd):
    return {norm_company(col(r, '法人名')) for r in read_csv(os.path.join(dd, 'companies-master.csv')) if col(r, '法人名')}


def load_salts(dd):
    """Persistent content salts {base item_id (link + link text): [salts]}. Once salted, a link / link text stays salted (N-03)."""
    d = read_json(os.path.join(dd, 'state', 'id-salts.json'), {})
    return d if isinstance(d, dict) else {}


def save_salts(dd, salts):
    path = os.path.join(dd, 'state', 'id-salts.json')
    if salts != read_json(path, {}):
        os.makedirs(os.path.dirname(path), exist_ok=True)
        write_json(path, salts)


def _manual(dd, what, reason, sid=''):
    path = os.path.join(dd, 'manual-review.csv')
    have = {(r['url_or_query'], r['reason']) for r in read_csv(path)}
    if (what, reason) not in have:
        append_csv(path, MANUAL_FIELDS, [dict(found_at=now_iso(), url_or_query=what, reason=reason, source_id=sid, status='要人手確認')])


def _propose(dd, reg, outside, found_on):
    path = os.path.join(dd, 'source-proposals.csv')
    have = {r['proposal_id'] for r in read_csv(path)}
    rows = []
    for url, hint in outside:
        hk = host_key(url)
        if hk in reg.hosts() or hk in have:
            continue
        have.add(hk)
        rows.append(dict(proposal_id=hk, url=url, found_on=found_on, found_at=now_iso(), hint=hint, 状態='PROPOSED（未登録・自動取得しない）'))
    if rows:
        append_csv(path, PROPOSAL_FIELDS, rows)
    return len(rows)


def run(dd, fetcher, run_id='', env=None):
    """Returns dict(status, items, fetched, refused, errors, proposals, manual). status: ok | source_error | skipped."""
    reg = Registry(dd)
    seeds = read_csv(os.path.join(dd, 'discovery-seeds.csv'))
    out = dict(status='ok', items=0, fetched=0, refused=0, errors=0, proposals=0, manual=0, detail='')
    if not seeds:
        out.update(status='skipped', detail='no discovery-seeds.csv rows')
        return out
    names = master_names(dd)
    ref = today(env)
    salts = load_salts(dd)
    existing = {k: item_sig(v) for k, v in latest_by_id(read_jsonl(os.path.join(dd, 'candidates.jsonl'))).items()}
    for s in seeds:
        url, query, sid = col(s, 'seed_url'), col(s, 'query'), col(s, 'source_id')
        if not url:
            _manual(dd, query or '(empty)', 'query-only seed: the engine never fetches search pages; search by hand', sid)
            out['manual'] += 1
            continue
        row = reg.by_id(sid) if sid else reg.match_url(url)
        if row and sid and row['host'] != host_key(url):
            row = None          # seed URL must sit on the registered host
        ok, why = reg.allowed_auto(row)
        if not ok:
            _manual(dd, url, why, row['id'] if row else sid)
            out['manual'] += 1
            continue
        r = fetcher.get(url)
        if r.get('refused'):
            out['refused'] += 1
            if r['reason'] == 'robots_unknown':
                _manual(dd, url, 'robots UNKNOWN: automated fetching not allowed (use --single-view by hand)', row['id'])
                out['manual'] += 1
            continue
        if r['status'] != 200:
            out['errors'] += 1
            continue
        out['fetched'] += 1
        items, outside = items_from_page(url, r['data'], now_iso(), ref, source_id=row['id'], route=row['route'],
                                         org_default='', master_names=names, salts=salts)
        new = [dict(i, run_id=run_id) for i in items if existing.get(i['item_id']) != item_sig(i)]     # new, or changed (deadline, status ...) = refresh
        existing.update({i['item_id']: item_sig(i) for i in new})
        append_jsonl(os.path.join(dd, 'candidates.jsonl'), new)
        out['items'] += len(new)
        out['proposals'] += _propose(dd, reg, outside, url)
    save_salts(dd, salts)
    if out['errors'] or (out['refused'] and not out['fetched']):
        out['status'] = 'source_error'
        out['detail'] = f"errors={out['errors']} refused={out['refused']}"
    elif not out['fetched'] and not out['items']:
        out['status'] = 'skipped'
        out['detail'] = 'no seed was allowed by the registry'
    return out


def single_view(dd, fetcher, url, run_id='manual', env=None):
    """Manual, logged, at most once per URL per day; allowed for robots=UNKNOWN. Never scheduled."""
    r = fetcher.get(url, single_view=True)
    if r.get('refused'):
        return dict(status='source_error', detail=r['reason'], items=0)
    if r['status'] != 200:
        return dict(status='source_error', detail=f"HTTP {r['status']}", items=0)
    reg = Registry(dd)
    row = reg.match_url(url)
    salts = load_salts(dd)
    items, outside = items_from_page(url, r['data'], now_iso(), today(env), source_id=row['id'] if row else '', route=row['route'] if row else '',
                                     master_names=master_names(dd), origin='single-view', salts=salts)
    save_salts(dd, salts)
    existing = {c['item_id'] for c in read_jsonl(os.path.join(dd, 'candidates.jsonl'))}
    new = [dict(i, run_id=run_id) for i in items if i['item_id'] not in existing]
    append_jsonl(os.path.join(dd, 'candidates.jsonl'), new)
    _propose(dd, reg, outside, url)
    return dict(status='ok', items=len(new), detail='single-view')
