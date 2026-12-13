"""Classifier: rules first (Japanese keywords), then an OPTIONAL LLM refinement that can never raise a level,
never decide go/no-go, and is dropped entirely if its JSON/quote fails validation (fallback to rules, llm_status recorded)."""
import re

from .common import find_dates, nfkc
from .findings import is_qualification_window
from .keywords import (CLOSED_RE, INJECTION_RE, partner_hits, JOB_WORDS, PARTNER_WORDS, REFUSAL_WORDS, REPAIR_WORDS, TENDER_WORDS, areas_in, has_any, trades_in)

FACILITY_RE = re.compile(r'賃貸管理|不動産管理|ビル管理|マンション管理|施設管理|ファシリティ|建物管理|管理会社|プロパティマネジメント')
DEMAND_RE = re.compile(r'修繕計画|改修予定|修繕予定|工事予定|発注予定|大規模修繕|長期修繕|修繕積立')


def text_of(item):
    return item.get('text') or ' '.join([item.get('title', ''), item.get('raw_quote', '')])


def classify_rules(item, today, refused=False):
    text = nfkc(text_of(item))
    partner, tender, job, repair = partner_hits(text), has_any(text, TENDER_WORDS), has_any(text, JOB_WORDS), has_any(text, REPAIR_WORDS)
    is_job = bool(job) and not partner
    qwin = item.get('kind') == 'qualification_window' or is_qualification_window(item.get('title', ''), text[:300])
    trades = trades_in(text) or []
    area = item.get('area') or areas_in(text)
    deadline = item.get('deadline', '')
    closed_text = bool(CLOSED_RE.search(text))
    expired = (bool(deadline) and deadline < today.isoformat()) or item.get('finding_status') == '期限切れ' or closed_text
    refusal = has_any(text, REFUSAL_WORDS)
    hits = dict(partner=partner, tender=tender, job=job, repair=repair)
    notes = []
    if INJECTION_RE.search(text):
        notes.append('ページ内に指示文らしき記述あり（無視・判断に不使用）')
    if refused or refusal:
        cat, level, why = 'irrelevant', 0, 'sales_refused'
    elif expired:
        cat, level, why = ('job_ad' if is_job else 'other'), 0, 'expired'
    elif is_job:
        cat, level, why = 'job_ad', 0, 'job_ad'
    elif not (repair or partner or tender):
        cat, level, why = 'irrelevant', 0, 'irrelevant'
    elif qwin:
        cat, level, why = 'qualification_window', 1, 'qualification_window'   # 資格申請: preparatory action, not an order
    elif partner:
        cat, level, why = 'partner_recruitment', 3, 'recruiting'
    elif (item.get('kind') == 'tender' or tender) and repair:
        cat, level, why = 'open_case', 3, 'open_case'
    elif tender and not repair:
        cat, level, why = 'irrelevant', 0, 'tender_not_repair'
    elif FACILITY_RE.search(text):
        cat, level, why = 'facility_firm', (2 if item.get('source_id') else 1), 'facility_firm'
    elif DEMAND_RE.search(text):
        cat, level, why = 'demand_signal', 2, 'demand_signal'
    else:
        cat, level, why = 'other', 1, 'ordinary'
    return dict(category=cat, trades=trades, area=area, is_job_ad=is_job, demand_level=level, level_reason=why, expired=expired,
                sales_refusal_text=bool(refusal), qualification_window=qwin, hits=hits, notes=notes)


def apply_llm(item, rules, llm_result, llm_status):
    """Refine rules with a VALIDATED llm result. Only: fill empty trades/area/deadline (deadline must appear verbatim in text),
    and lower (never raise) the demand level, never below 1 for an item the rules consider relevant. No go/no-go."""
    out = dict(rules, llm_status=llm_status)
    if not llm_result:
        return out
    text = text_of(item)
    if not out['trades'] and llm_result['trades']:
        out['trades'] = list(llm_result['trades'][:5])
        out['notes'] = out['notes'] + ['工種はLLM補完（要確認）']
    if not out['area'] and llm_result['area'] and llm_result['area'] in text:
        out['area'] = llm_result['area']
    if not item.get('deadline') and llm_result.get('deadline') and llm_result['deadline'] in text:
        ds = find_dates(llm_result['deadline'])
        if ds:
            out['llm_deadline'] = ds[0][2].isoformat()
    if 1 <= out['demand_level'] and llm_result['demand_level'] < out['demand_level']:
        out['demand_level'] = max(1, llm_result['demand_level'])
    out['llm_quote'] = llm_result['quote']
    return out
