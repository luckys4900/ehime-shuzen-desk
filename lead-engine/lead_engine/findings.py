"""Manual-findings input: live-findings.csv (a human-curated list of real items). Columns:
取得日, 掲載日, 募集期限, 発注元, 所在地, 工種, 募集条件, 応募資格, 情報源URL, 原文引用, ルート, 状態

資格申請 (qualification-application windows such as 入札参加資格の定期受付) are NOT orders: kind=qualification_window,
a preparatory action for the partner, never S1.
"""
import os
import re

from .common import col, find_dates, item_id, item_sig, latest_by_id, nfkc, read_csv, read_jsonl, append_jsonl, today
from .keywords import areas_in, partner_hits
from .registry import first_url

QUALWIN_RE = re.compile(r'【資格申請】|資格審査申請|資格申請|入札参加資格.{0,6}(?:定期|随時)(?:申請|受付)|(?:定期|随時)(?:申請|受付)|等級格付')


def is_qualification_window(*texts):
    return bool(QUALWIN_RE.search(nfkc(' '.join(texts))))


def _date(s, ref):
    ds = find_dates(s or '', ref)
    return ds[0][2].isoformat() if ds else ''


def items_from_findings(path, ref=None):
    ref = ref or today()
    items = []
    for r in read_csv(path):
        title, quote, url = col(r, '工種'), col(r, '原文引用'), first_url(col(r, '情報源URL'))
        if not (title and url and quote):
            continue
        cond, qual = col(r, '募集条件'), col(r, '応募資格')
        deadline = _date(col(r, '募集期限'), ref)
        text = ' '.join([title, cond, qual, quote])
        qwin = is_qualification_window(title, cond)
        in_title = areas_in(title)
        basis_area = in_title or areas_in(col(r, '所在地'))
        kind = 'qualification_window' if qwin else ('recruitment' if partner_hits(text) else 'tender' if re.search(r'入札|見積|公告|公募', text) else 'recruitment')
        items.append(dict(
            item_id=item_id(url, title, deadline), kind=kind, title=title, org=col(r, '発注元'), area=basis_area,
            area_source='text' if in_title else ('org_address' if basis_area else ''),
            source_url=url, found_on=url, fetched_at=col(r, '取得日'), posted_date=_date(col(r, '掲載日'), ref), deadline=deadline,
            raw_quote=quote, text=text[:1500], qualifications_text=qual, route=col(r, 'ルート'), source_id='manual-findings',
            origin='manual', finding_status=col(r, '状態'),
            contact_channel=col(r, '営業チャネル'), channel_evidence=col(r, 'チャネル根拠'), contact_window_text=col(r, '窓口の文面'), contact_flags=col(r, '窓口フラグ')))
    return items


def ingest(dd, run_id='', env=None, filename='live-findings.csv'):
    path = os.path.join(dd, filename)
    if not os.path.exists(path):
        return dict(status='skipped', items=0, detail=f'{filename} not found')
    existing = {k: item_sig(v) for k, v in latest_by_id(read_jsonl(os.path.join(dd, 'candidates.jsonl'))).items()}
    new = [dict(i, run_id=run_id) for i in items_from_findings(path, today(env)) if existing.get(i['item_id']) != item_sig(i)]    # new, or changed since last time (a refresh)
    append_jsonl(os.path.join(dd, 'candidates.jsonl'), new)
    return dict(status='ok', items=len(new), detail='')
