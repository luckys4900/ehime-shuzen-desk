"""normalise -> dedupe -> classify -> capability match -> gates -> priority -> queue CSV (append-safe, idempotent)."""
import csv
import glob
import os
from datetime import date

from .capability import Capability
from .classify import apply_llm, classify_rules, text_of
from .channels import master_channels, normalize_channel, record_for, CHANNELS
from .common import (append_csv, col, file_lock, host_key, item_id, item_sig, latest_by_id, nfkc, norm_company, norm_text, read_csv, read_json, read_jsonl, sha16, today as today_fn, write_json)
from .templates import segment_of
from .gates import FAIL, PASS, PENDING, evaluate, reasons_text
from .keywords import REFUSAL_WORDS, has_any
from .llm import LLM
from .registry import Registry

QUEUE_FIELDS = ['item_id', 'priority', 'demand_level', 'gate_status', 'gate_reasons', 'route', 'title', 'org', 'area', 'trades', 'deadline', 'posted_date',
                'source_url', 'fetched_at', 'raw_quote', 'llm_status', 'why_now', 'next_action', 'notes', 'company_fit', 'urgency', 'category',
                'finding_status', 'sales_channel', 'channel_evidence', 'segment']
REJECT_FIELDS = ['item_id', 'reason', 'title', 'source_url', 'date']
CATEGORY_LABEL = {'open_case': '募集中の案件', 'partner_recruitment': '協力施工業者の募集', 'qualification_window': '入札参加資格などの申請受付（案件ではない）',
                  'facility_firm': '管理・施設運営会社', 'demand_signal': '需要の兆し', 'other': '候補'}
NEAR_DUP = 0.85


def bigrams(s):
    s = norm_text(s)
    return {s[i:i + 2] for i in range(len(s) - 1)} or {s}


def jaccard(a, b):
    return len(a & b) / len(a | b) if a and b else 0.0


def priority_of(cls):
    c = cls['category']
    return {'open_case': 'S1', 'partner_recruitment': 'S2', 'facility_firm': 'S3'}.get(c) or ('A' if c == 'demand_signal' and cls['demand_level'] >= 2 else 'B')


def refused_set(dd):
    names, hosts = set(), set()
    for r in read_csv(os.path.join(dd, 'sales-refused.csv')):
        if col(r, '法人名'):
            names.add(norm_company(col(r, '法人名')))
        if col(r, 'ホスト'):
            hosts.add(host_key(col(r, 'ホスト')))
    for r in read_csv(os.path.join(dd, 'companies-master.csv')):
        n = norm_company(col(r, '法人名'))
        if n and (col(r, '除外').upper() == 'YES' or has_any(col(r, '営業受付条件'), REFUSAL_WORDS)):
            names.add(n)
    return names, hosts


def urgency_of(deadline, today):
    if not deadline:
        return '期限なし'
    days = (date.fromisoformat(deadline) - today).days
    return '急ぎ' if days <= 7 else '通常'


def why_now(item, cls, today):
    parts = []
    if item.get('deadline'):
        parts.append(f"締切 {item['deadline']}（残り{(date.fromisoformat(item['deadline']) - today).days}日）")
    label = CATEGORY_LABEL.get(cls['category'], '候補')
    who = item.get('org') or '発注元・掲載元不明'
    parts.append(f"{who}が{label}を掲載：{item.get('title', '')[:60]}")
    if item.get('posted_date'):
        parts.append(f"掲載日 {item['posted_date']}")
    parts.append(f"取得日 {(item.get('fetched_at') or '')[:10]}")
    return '／'.join(parts)


def next_action(cls, status, res):
    if cls['category'] == 'qualification_window':
        return '施工側へ資格申請の受付期間を共有する（準備行動。案件ではない）'
    if status == PASS:
        return '営業文面案を確認し、承認・電話・保留のいずれかを判断する'
    if status == PENDING:
        keys = [g for g, s, _ in res if s == PENDING]
        label = {'status': '募集状況', 'trade': '工種（施工パートナーへ）', 'area': 'エリア', 'route': '公式窓口', 'sales_route': '営業の連絡窓口（チャネルと根拠）', 'qualification': '応募資格'}
        return '確認する項目：' + '・'.join(label.get(k, k) for k in keys)
    return '対応しない（' + '・'.join(n for _, s, n in res if s == FAIL) + '）'


def existing_ids(dd):
    ids = set()
    for p in glob.glob(os.path.join(dd, 'queue-*.csv')):
        ids.update(r['item_id'] for r in read_csv(p))
    return ids


def llm_run_ok(dd, llm):
    """LLM only when configured, the endpoint responds, and no other GPU job holds locks/gpu-busy.lock."""
    if not llm or not llm.configured:
        return False, 'disabled'
    if os.path.exists(os.path.join(dd, 'locks', 'gpu-busy.lock')):
        return False, 'skipped_gpu_busy'
    if not llm.available():
        return False, 'unavailable'
    return True, ''


def run(dd, llm=None, origins=None, env=None, use_llm=True, max_llm=None):
    today = today_fn(env)
    cap = Capability(dd)
    reg = Registry(dd)
    seen_path = os.path.join(dd, 'state', 'pipeline-seen.json')
    seen = read_json(seen_path, {})
    queued = existing_ids(dd)
    channels = master_channels(dd)
    cap_digest = cap.digest()
    refused_names, refused_hosts = refused_set(dd)
    llm = llm if llm is not None else LLM(env)
    llm_ok, llm_why = llm_run_ok(dd, llm) if use_llm else (False, 'disabled')
    max_llm = max_llm if max_llm is not None else int((env or os.environ).get('LLM_MAX_ITEMS', '50'))
    lock_path = os.path.join(dd, 'locks', 'lead-engine-llm.lock')
    stats = dict(read=0, duplicates=0, near_duplicates=0, rejected=0, queued=0, already=0, refreshed=0)
    rows, rejects = [], []
    batch_bigrams = []
    if llm_ok:
        os.makedirs(os.path.dirname(lock_path), exist_ok=True)
        with open(lock_path, 'w') as fh:
            fh.write('lead-engine LLM step running\n')
    try:
        for it in latest_by_id(read_jsonl(os.path.join(dd, 'candidates.jsonl'))).values():
            if origins is not None and it.get('origin') not in origins:
                continue
            stats['read'] += 1
            iid = it.get('item_id') or item_id(it.get('source_url', ''), it.get('title', ''), it.get('deadline', ''))
            org_n = norm_company(it.get('org', ''))
            refused = (org_n and org_n in refused_names) or host_key(it.get('source_url', '')) in refused_hosts
            rec = record_for(it, channels)
            # sig = fetched content + everything outside the page that decides the gates (capability, channel record, refusal list)
            sig = sha16(item_sig(it), cap_digest, rec['channel'], rec['evidence'], rec['window_text'], ','.join(sorted(rec['flags'])), bool(refused))
            refresh = False
            if iid in seen or iid in queued:
                prev = seen.get(iid, {})
                if prev.get('dup_of') or prev.get('sig', sig) == sig:
                    prev.setdefault('sig', sig)
                    seen[iid] = prev
                    stats['already'] += 1
                    continue
                refresh = True                                   # same item, its inputs changed: re-evaluate and re-emit
            # normalise + near-duplicate detection (same org, near-identical title+quote)
            bg = bigrams(it.get('title', '') + it.get('raw_quote', ''))
            dup = None
            if not refresh:
                dup = next((o for o_bg, o_org, o in batch_bigrams if o_org == org_n and jaccard(bg, o_bg) >= NEAR_DUP), None)
                if not dup:
                    dup = next((k for k, v in seen.items() if v.get('org') == org_n and jaccard(bg, set(v.get('bg', []))) >= NEAR_DUP), None)
            if dup:
                stats['near_duplicates'] += 1
                seen[iid] = dict(org=org_n, bg=[], dup_of=str(dup if isinstance(dup, str) else dup.get('item_id', '')), sig=sig)
                continue
            batch_bigrams.append((bg, org_n, it))
            cls = classify_rules(it, today, bool(refused))
            llm_status = 'disabled' if not use_llm else (llm_why or 'not_run')
            if llm_ok and cls['demand_level'] > 0 and stats.get('llm_used', 0) < max_llm:
                stats['llm_used'] = stats.get('llm_used', 0) + 1
                res, llm_status = llm.analyze(text_of(it))
                cls = apply_llm(it, cls, res, llm_status)
                if cls.get('llm_deadline') and cls['llm_deadline'] < today.isoformat():
                    cls.update(demand_level=0, level_reason='expired', expired=True)
            else:
                cls['llm_status'] = llm_status
            seen[iid] = dict(org=org_n, bg=sorted(bg)[:200], first_seen=seen.get(iid, {}).get('first_seen', today.isoformat()), sig=sig)
            if cls['demand_level'] == 0 and iid in queued:
                # a queued item that is now irrelevant / expired / refused: re-emit it as a closed row so the sheet stops offering it
                stats['refreshed'] += 1
                rows.append(dict(item_id=iid, priority='B', demand_level=0, gate_status=FAIL, gate_reasons='closed:fail(' + cls['level_reason'] + ')', route=it.get('route', ''),
                                 title=it.get('title', ''), org=it.get('org', ''), area=cls.get('area', ''), trades='、'.join(cls.get('trades', [])), deadline=it.get('deadline', ''),
                                 posted_date=it.get('posted_date', ''), source_url=it.get('source_url', ''), fetched_at=it.get('fetched_at', ''), raw_quote=it.get('raw_quote', ''),
                                 llm_status=cls.get('llm_status', ''), why_now='', next_action='対応しない（' + cls['level_reason'] + '）', notes='', company_fit='要確認', urgency='',
                                 category='other', finding_status=it.get('finding_status', ''), sales_channel='', channel_evidence='', segment=''))
                continue
            if cls['demand_level'] == 0:
                stats['rejected'] += 1
                rejects.append(dict(item_id=iid, reason=cls['level_reason'], title=it.get('title', '')[:80], source_url=it.get('source_url', ''), date=today.isoformat()))
                continue
            status, res_g = evaluate(it, cls, cap, dict(today=today, refused=bool(refused), registry=reg, channel=rec))
            stats['refreshed' if refresh else 'queued'] += 1
            gate = {g: s for g, s, _ in res_g}
            fit = '適合' if gate['area'] == PASS and gate['trade'] == PASS else '要確認'
            deadline = it.get('deadline') or cls.get('llm_deadline') or ''
            rows.append(dict(
                item_id=iid, priority=priority_of(cls), demand_level=cls['demand_level'], gate_status=status, gate_reasons=reasons_text(res_g),
                route=it.get('route', ''), title=it.get('title', ''), org=it.get('org', ''), area=cls.get('area', ''), trades='、'.join(cls.get('trades', [])),
                deadline=deadline, posted_date=it.get('posted_date', ''), source_url=it.get('source_url', ''), fetched_at=it.get('fetched_at', ''),
                raw_quote=it.get('raw_quote', ''), llm_status=cls.get('llm_status', ''), why_now=why_now(it, cls, today),
                next_action=next_action(cls, status, res_g), notes='；'.join(cls.get('notes', [])), company_fit=fit,
                urgency=urgency_of(deadline, today), category=cls['category'], finding_status=it.get('finding_status', ''),
                sales_channel=rec['channel'] if rec['channel'] in CHANNELS else '', channel_evidence=rec['evidence'][:300],
                segment=segment_of(dict(category=cls['category'], org=it.get('org', ''), title=it.get('title', ''), raw_quote=it.get('raw_quote', '')))))
    finally:
        if llm_ok and os.path.exists(lock_path):
            os.remove(lock_path)
    if rows:
        append_csv(os.path.join(dd, f'queue-{today.strftime("%Y%m%d")}.csv'), QUEUE_FIELDS, rows)
    if rejects:
        append_csv(os.path.join(dd, 'pipeline-rejected.csv'), REJECT_FIELDS, rejects)
    write_json(seen_path, seen)
    stats['llm_endpoint'] = 'used' if llm_ok else llm_why
    return dict(status='ok', **stats)
