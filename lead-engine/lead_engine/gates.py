"""Gates. ALL must pass; any unknown is 確認待ち (never pass); any fail is fail. A score/level never overrides a gate."""
from .keywords import QUAL_WORDS, ROUTE_WORDS, has_any
from .classify import text_of
from .common import nfkc
from .channels import sales_route_gate

PASS, PENDING, FAIL = 'pass', '確認待ち', 'fail'


def evaluate(item, cls, cap, ctx):
    """ctx: today(date), refused(bool), registry. -> (gate_status, [(gate, state, note)])"""
    today = ctx['today']
    text = nfkc(text_of(item))
    res = []
    deadline = item.get('deadline') or cls.get('llm_deadline') or ''
    # 1 sales refusal
    if ctx.get('refused') or cls.get('sales_refusal_text'):
        res.append(('refused', FAIL, '営業お断り／除外対象'))
    else:
        res.append(('refused', PASS, ''))
    # 2 deadline
    if deadline and deadline < today.isoformat():
        res.append(('deadline', FAIL, f'期限切れ {deadline}'))
    else:
        res.append(('deadline', PASS, deadline or '期限の記載なし'))
    if item.get('finding_status') == '不明':
        res.append(('status', PENDING, '募集中かどうか不明（状態=不明）'))
    # 3 official sales / application route
    reg = ctx.get('registry')
    official = bool(reg and reg.match_url(item.get('source_url', '')))
    if official and has_any(text, ROUTE_WORDS):
        res.append(('route', PASS, ''))
    else:
        res.append(('route', PENDING, '公式の営業・応募窓口を確認できない'))
    # 3b sales route: an explicit channel record + evidence quote. Fetchable information never implies a contactable window.
    rec = ctx.get('channel') or dict(channel='', evidence='', window_text='', flags=set())
    st, note = sales_route_gate(rec)
    res.append(('sales_route', {'pass': PASS, 'fail': FAIL}.get(st, PENDING), note))
    # 4 area
    if item.get('area_source') == 'org_address':
        res.append(('area', PENDING, '発注元の所在地のみ（工事場所は未確認）'))
    else:
        st, note = cap.match_area(cls.get('area', ''))
        res.append(('area', PASS if st == 'pass' else PENDING, note))
    # 5 trade
    st, note = cap.match_trades(cls.get('trades', []))
    if cls.get('trades_source') == 'llm':
        st, note = 'pending', '工種はLLM補完（要確認）：' + '・'.join(cls.get('trades', []))        # the LLM never turns a gate to pass
    res.append(('trade', PASS if st == 'pass' else PENDING, note))
    # 6 qualifications
    qtext = nfkc(item.get('qualifications_text') or text)
    req = has_any(qtext, QUAL_WORDS)
    held = [nfkc(h) for h in cap.cfg.get('qualifications_held', [])]
    if not req:
        ok = cap.cfg.get('unstated_qualifications_ok')
        res.append(('qualification', PASS if ok else PENDING, '' if ok else '応募資格が不明'))
    else:
        miss = [r for r in req if not any(r in h or h in r for h in held)]
        res.append(('qualification', PENDING if miss else PASS, ('要確認: ' + '・'.join(miss)) if miss else ''))
    if any(s == FAIL for _, s, _ in res):
        status = FAIL
    elif any(s == PENDING for _, s, _ in res):
        status = PENDING
    else:
        status = PASS
    return status, res


def reasons_text(res):
    return ' | '.join(f'{g}:{s}' + (f'({n})' if n else '') for g, s, n in res if s != PASS)
