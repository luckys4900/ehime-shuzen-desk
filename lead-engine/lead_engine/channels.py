"""Contact-channel records: WHERE and HOW a company may be contacted for sales.

Being able to fetch a page says nothing about whether a sales route exists. A route needs an explicit record:
channel (EMAIL_OK / FORM_OK / PHONE_FIRST) + an evidence quote, from the company master (営業チャネル / チャネル根拠 / 窓口の文面 / 窓口フラグ)
or from live-findings.csv (same column names). The window text and flags are used to BLOCK windows that are not for sales
(recruitment-only, resident/tenant/owner-only, sales refused)."""
import os

from .common import col, fold, nfkc, norm_company, read_csv
from .keywords import (RECRUIT_ONLY_WORDS, RESIDENT_ONLY_RE, RESIDENT_ONLY_WORDS, SALES_REFUSAL_RE, SALES_REFUSAL_WORDS, has_any_folded)

CHANNELS = ('EMAIL_OK', 'FORM_OK', 'PHONE_FIRST')
FLAG_ALIASES = {
    'recruit_only': 'recruit_only', '採用専用': 'recruit_only', '採用': 'recruit_only', '求人': 'recruit_only',
    'resident_only': 'resident_only', '入居者専用': 'resident_only', '入居者': 'resident_only', 'オーナー専用': 'resident_only',
    'sales_refused': 'sales_refused', '営業お断り': 'sales_refused', '営業不可': 'sales_refused',
}
BLOCK_LABEL = {'recruit_only': '採用・求人専用の窓口', 'resident_only': '入居者・オーナー専用の窓口', 'sales_refused': '営業お断りの窓口'}


def parse_flags(raw):
    out = set()
    for tok in nfkc(raw or '').replace('、', ',').replace('/', ',').replace(' ', ',').split(','):
        tok = tok.strip()
        if tok in FLAG_ALIASES:
            out.add(FLAG_ALIASES[tok])
        elif tok.lower() in FLAG_ALIASES:
            out.add(FLAG_ALIASES[tok.lower()])
    return out


def block_reasons(text='', flags=()):
    """Set of blocking reasons found in a window's text (Japanese keyword sets) plus explicit flags."""
    t = fold(text)                                   # width / whitespace / kana insensitive (全角空白・半角カナ・カタカナ表記ゆれ)
    out = set(flags or ())
    if has_any_folded(t, RECRUIT_ONLY_WORDS):
        out.add('recruit_only')
    if has_any_folded(t, RESIDENT_ONLY_WORDS) or RESIDENT_ONLY_RE.search(t):
        out.add('resident_only')
    if has_any_folded(t, SALES_REFUSAL_WORDS) or SALES_REFUSAL_RE.search(t):
        out.add('sales_refused')
    return out


def normalize_channel(v):
    v = nfkc(v or '').strip().upper().replace('-', '_')
    return {'EMAIL': 'EMAIL_OK', 'FORM': 'FORM_OK', 'PHONE': 'PHONE_FIRST', 'メール': 'EMAIL_OK', 'フォーム': 'FORM_OK', '電話': 'PHONE_FIRST'}.get(v, v)


def master_channels(dd):
    """norm company name -> dict(channel, evidence, window_text, flags)."""
    out = {}
    for r in read_csv(os.path.join(dd, 'companies-master.csv')):
        n = norm_company(col(r, '法人名'))
        if not n:
            continue
        out[n] = dict(channel=normalize_channel(col(r, '営業チャネル')), evidence=col(r, 'チャネル根拠'), window_text=col(r, '窓口の文面'), flags=col(r, '窓口フラグ'))
    return out


def record_for(item, master):
    """Merge the item's own channel fields over the master's. -> dict(channel, evidence, window_text, flags:set)."""
    m = (master or {}).get(norm_company(item.get('org', '')), {})
    ch = normalize_channel(item.get('contact_channel') or m.get('channel', ''))
    ev = (item.get('channel_evidence') or m.get('evidence', '')).strip()
    # The item's window text is COMBINED with the master's, never a replacement: a refusal written anywhere wins.
    wt = ' '.join(x for x in (item.get('contact_window_text', ''), m.get('window_text', ''), ev) if x)
    flags = parse_flags(item.get('contact_flags', '')) | parse_flags(m.get('flags', ''))
    return dict(channel=ch, evidence=ev, window_text=wt, flags=flags)


def sales_route_gate(rec):
    """-> (state 'pass'|'fail'|'pending', note). Unknown is pending (never pass)."""
    blocks = block_reasons(rec['window_text'], rec['flags'])
    if blocks:
        return 'fail', '営業の窓口として使えない：' + '・'.join(BLOCK_LABEL[b] for b in sorted(blocks))
    if rec['channel'] not in CHANNELS:
        return 'pending', '営業の連絡窓口（EMAIL_OK／FORM_OK／PHONE_FIRST）の記録がない' if not rec['channel'] else f"営業チャネルの値が不正：{rec['channel']}"
    if not rec['evidence']:
        return 'pending', '営業チャネルの根拠（原文の引用）がない'
    return 'pass', ''
