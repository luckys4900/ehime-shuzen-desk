"""Proposal generation from VERIFIED fields only (no invention, no auto-send).

Verbatim page text is wrapped as 「…」 parts and exempt from the banned-wording check (it is a quote of the source);
all wording the engine itself writes is checked, and generation FAILS for an item whose text contains banned wording."""
import os
import re
from urllib.parse import urlencode

from .common import append_csv, col, read_csv, today as today_fn
from .pipeline import QUEUE_FIELDS
import glob

BANNED = re.compile(r'実績|件数|即日|24時間|２４時間|翌日|[○〇0-9０-９一二三四五六七八九十]+日以内|保証|最安|無料|[0-9０-９.]+\s*[%％]|パーセント|紹介料|手数料|成功報酬|報酬率|割引')
PROPOSAL_FIELDS = ['item_id', '営業文面', '電話台本', '提案ファイル']


class BannedWording(Exception):
    pass


class Doc:
    def __init__(self):
        self.parts = []   # (text, verbatim)

    def t(self, s):
        self.parts.append((s, False))
        return self

    def v(self, s):
        self.parts.append(('「' + s + '」', True))
        return self

    def text(self):
        return ''.join(p for p, _ in self.parts)

    def own_text(self):
        return ''.join(p for p, vb in self.parts if not vb)


def check_banned(own_text):
    return sorted(set(m.group(0) for m in BANNED.finditer(own_text)))


def lp_link(row, env=None):
    base = (env or os.environ).get('LP_BASE_URL', '')
    if not base:
        return '【LPのURL未設定（環境変数 LP_BASE_URL）】'
    return base + ('&' if '?' in base else '?') + urlencode({'utm_source': 'lead-engine', 'utm_medium': 'outreach', 'utm_campaign': 'route-' + (row.get('route') or 'x').lower()})


def build(row, env=None):
    org = row.get('org') or '貴社'
    d = Doc()
    d.t('# 営業提案（下書き。自動送信はしません。送る前に必ず人が確認・承認します）\n\n')
    d.t(f"対象：").v(row['title']).t(f"（{org}）／優先度 {row['priority']}／確認状況 {row['gate_status']}\n\n")
    d.t('## なぜ今\n').v(row['why_now']).t('\n\n')
    d.t('## 確認できた事実（出典の原文）\n').v(row['raw_quote']).t(f"\n出典：{row['source_url']}（取得日 {(row.get('fetched_at') or '')[:10]}）\n\n")
    d.t('## 想定される課題【仮説・先方には未確認】\n')
    d.t('掲載内容から、修繕の対応先や人手の確保をお考えの可能性があります。これは当方の推測であり、事実としては扱いません。\n\n')
    d.t('## ご提供するサービス\n愛媛修繕デスクは、建物の修繕のご相談を受け、対応できる施工パートナーをご紹介する窓口です。施工は紹介先の会社が行います。\n\n')
    d.t('## 電話台本\n')
    d.t(f'1. 名乗る：「愛媛修繕デスクの【担当者名】です。{org}の担当部署の方をお願いします。」\n')
    d.t('2. 用件：「掲載を拝見し、修繕のご相談の窓口としてご連絡しました。今お話ししてよいでしょうか。」\n')
    d.t('3. 確認：現在の掲載内容（上記の原文）について、対応先をお探しかを伺う。\n')
    d.t('4. 次の一歩：資料を送ってよいか、担当の方のメールアドレスを伺う。断られたら礼を言って終える。\n\n')
    d.t('## 初回メール\n件名：修繕のご相談窓口のご案内（愛媛修繕デスク）\n\n')
    d.t(f'{org} ご担当者様\n\n初めてご連絡します。愛媛修繕デスクの【担当者名】です。').v(row['title']).t('を拝見しました。\n')
    d.t('当デスクは、建物の修繕のご相談を受け、対応できる施工パートナーをご紹介する窓口です。ご相談の内容によっては、お役に立てるかもしれません。\n')
    d.t(f"詳細：{lp_link(row, env)}\n\n不要でしたら、このメールはお忘れください。\n")
    d.t('\n## 訪問時の確認点\n- 現在の依頼先と、対応が難しい工事の有無\n- 修繕の発注の流れと、窓口になる部署\n- 写真・図面など、最初に共有できる資料\n\n')
    d.t('## フォローアップ\n返信がない場合は、日を改めて一度だけ確認し、それでも反応がなければ終了する。\n\n')
    d.t('## 想定される反論と返し方\n')
    d.t('- すでに取引先がある：今の取引を変える提案ではなく、対応が難しい案件があるときの選択肢の一つとしてご案内する。\n')
    d.t('- 費用は？：ご相談内容を伺ってから、別途ご説明する。その場で金額は言わない。\n')
    d.t('- 施工会社なのか？：施工会社ではなく、紹介窓口。施工は紹介先が行う。\n\n')
    d.t('## 施工パートナーへの確認事項\n')
    pend = [p for p in (row.get('gate_reasons') or '').split(' | ') if p]
    if pend:
        for p in pend:
            d.t('- ').t(p.split(':', 1)[0] + ' の確認：').v(p).t('\n')
    else:
        d.t('- 特になし（全ゲート通過）。ただし受注前に、対応可否と日程を確認する。\n')
    bad = check_banned(d.own_text())
    if bad:
        raise BannedWording('、'.join(bad))
    return d.text()


def email_and_phone(md):
    def sect(name):
        m = re.search(r'## ' + name + r'\n(.*?)(?=\n## |\Z)', md, re.S)
        return m.group(1).strip() if m else ''
    return sect('初回メール'), sect('電話台本')


def load_queue(dd):
    rows = {}
    for p in sorted(glob.glob(os.path.join(dd, 'queue-*.csv'))):
        for r in read_csv(p):
            rows[r['item_id']] = r
    return rows


def run(dd, env=None):
    approved = {col(r, 'item_id') for r in read_csv(os.path.join(dd, 'approvals.csv')) if col(r, '判断') in ('承認', '電話')}
    out_dir = os.path.join(dd, 'proposals')
    os.makedirs(out_dir, exist_ok=True)
    stats = dict(status='ok', generated=0, skipped=0, failed=[], detail='')
    csv_rows = []
    for iid, r in load_queue(dd).items():
        if r['gate_status'] == 'fail' or r.get('category') == 'qualification_window':
            continue
        if not (r['gate_status'] == 'pass' or iid in approved):
            continue
        if os.path.exists(os.path.join(out_dir, iid + '.md')):
            stats['skipped'] += 1
            continue
        try:
            md = build(r, env)
        except BannedWording as e:
            stats['failed'].append(dict(item_id=iid, banned=str(e)))
            continue
        with open(os.path.join(out_dir, iid + '.md'), 'w', encoding='utf-8') as fh:
            fh.write(md)
        mail, phone = email_and_phone(md)
        csv_rows.append(dict(item_id=iid, 営業文面=mail, 電話台本=phone, 提案ファイル=f'proposals/{iid}.md'))
        stats['generated'] += 1
    if csv_rows:
        append_csv(os.path.join(dd, f'proposals-{today_fn(env).strftime("%Y%m%d")}.csv'), PROPOSAL_FIELDS, csv_rows)
    if stats['failed']:
        stats['status'] = 'ok'
        stats['detail'] = f"banned wording in {len(stats['failed'])} item(s) (not generated)"
    return stats


def export(dd, env=None):
    """export-YYYYMMDD.csv (UTF-8 with BOM): queue rows + generated 営業文面/電話台本, ready to paste into リード候補 (「リード候補の取込」).
    Contains NO 判断 columns: only a human decides. Re-importing is safe (the sheet dedupes by item_id and only fills blank text)."""
    import csv
    texts = {}
    for p in sorted(glob.glob(os.path.join(dd, 'proposals-*.csv'))):
        for r in read_csv(p):
            texts[r['item_id']] = r
    rows = load_queue(dd)
    fields = QUEUE_FIELDS + ['営業文面', '電話台本']
    path = os.path.join(dd, f'export-{today_fn(env).strftime("%Y%m%d")}.csv')
    with open(path, 'w', newline='', encoding='utf-8-sig') as fh:
        w = csv.DictWriter(fh, fieldnames=fields, extrasaction='ignore')
        w.writeheader()
        for iid, r in rows.items():
            w.writerow(dict(r, 営業文面=texts.get(iid, {}).get('営業文面', ''), 電話台本=texts.get(iid, {}).get('電話台本', '')))
    return dict(status='ok', rows=len(rows), file=path)
