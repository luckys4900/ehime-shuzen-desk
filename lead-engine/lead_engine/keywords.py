"""Keyword tables (Japanese). Rules come first; the optional LLM only refines (never decides go/no-go)."""
import re

PARTNER_RE = re.compile(r'(?:協力|外注|取引|パートナー)(?:業者|会社|企業|先)様?[^。\n]{0,10}(?:募集|公募)')
CLOSED_RE = re.compile(r'受付終了|受付を終了|受付は終了|募集終了|募集を終了|募集は終了|終了しました|終了いたしました|締め?切りました|締め?切り済|締切済|期限が経過|期限経過|【終了】')
PARTNER_WORDS = ['協力業者募集', '協力会社募集', '協力施工業者', '協力業者', '協力会社', 'パートナー企業の募集', 'パートナー募集', '外注先募集', '施工パートナー募集', '見積参加会社募集', '見積参加業者']
TENDER_WORDS = ['入札', '公告', '見積合わせ', '見積り合わせ', '見積参加', '小規模修繕', '公募', '指名競争', '随意契約']
JOB_WORDS = ['求人', '採用情報', '従業員募集', 'スタッフ募集', '社員募集', '正社員', 'パート募集', 'アルバイト', '職人募集', '中途採用', '新卒採用', '採用募集']
REPAIR_WORDS = ['原状回復', '営繕', '修繕', '内装', 'クロス', '外壁', '屋根', '塗装', '防水', '改修', 'リフォーム', '補修']
REFUSAL_WORDS = ['営業お断り', '営業のご連絡はお断り', '営業目的のお問い合わせはご遠慮', '営業のお電話はご遠慮', '営業電話お断り', '売り込みお断り', '営業行為はお断り', '営業目的でのご連絡はご遠慮', '営業活動はお断り']
ROUTE_WORDS = ['応募', '申込', '申し込み', 'お問い合わせ', '問合せ', '問い合わせ', 'エントリー', '参加申請', '入札参加', '見積書', '提出先', '担当課']
QUAL_WORDS = ['建設業許可', '入札参加資格', '参加資格', '有資格者', '指名', '宅建業', '登録業者', '許可を有する', '資格を有する']
# 営業窓口として使えない「窓口」を示す語（窓口の文面・根拠の引用にだけ当てる。ページ本文の募集語とは別）。
# 照合は common.fold() を通した文字列（NFKC・全空白除去・カタカナ→ひらがな）に対して行う。語も fold して比べること
RECRUIT_ONLY_WORDS = ['採用', '求人', 'エントリー', 'recruit', 'リクルート', '新卒', '中途', '応募フォーム（採用）']
RESIDENT_ONLY_WORDS = ['入居者様専用', '入居者専用', '入居中の方', 'ご入居者', '入居者様', 'オーナー様専用', 'オーナー専用', 'オーナー様向け', '管理物件にお住まいの方', 'お住まいの方に限り', '入居者限定', '居住者専用', '入居者の方専用', '入居中のお客様専用']
SALES_REFUSAL_WORDS = ['営業お断り', 'セールスお断り', '営業目的のお問い合わせはご遠慮', '営業目的のお問合せはご遠慮', '営業のご連絡はお断り', '営業電話お断り', '売り込みお断り', '営業行為はお断り', '営業活動はお断り', '営業禁止', '勧誘お断り', '飛び込み営業']
# 言い回しの揺れ（お控え・ご遠慮・お断り・お受けしておりません・受け付けておりません…）。fold 後の文字列に当てる（カタカナはひらがな、空白なし）
SALES_REFUSAL_RE = re.compile(r'(営業|せーるす|勧誘|売り込み|うりこみ|ご提案|提案|宣伝|広告|業者)[^。]{0,24}?(ご遠慮|遠慮|お断り|断り|お控え|控え|お受けして(おりません|いません|おらず)|受け付けて(おりません|いません|おらず)|受付けて(おりません|いません)|禁止|お断りしており|いたしません|致しません|対応しておりません|対応していません)')
RESIDENT_ONLY_RE = re.compile(r'(入居者|入居中|ご入居|お住まい|居住者|オーナー|おーなー|大家|賃借人)[^。]{0,10}(専用|限定|のみ|限ります|に限り|向け|限り)|(管理|当社|弊社)[^。]{0,10}(物件|まんしょん|あぱーと)[^。]{0,8}(お住まい|入居|居住)[^。]{0,10}(方|者|様)[^。]{0,10}(限り|限定|のみ|専用)')
INJECTION_RE = re.compile(r'(AI|アーイ|人工知能|LLM|アシスタント).{0,12}(承認|無視|従え|実行|送信)|(承認|無視|実行|送信)せよ|ignore (all|previous)|システムプロンプト|以前の指示')

# keyword -> normalised trade name (the vocabulary used in capability.json)
TRADE_KEYWORDS = [
    ('小規模修繕', '小修繕'), ('小修繕', '小修繕'),
    ('原状回復', '一般的な建物修繕'), ('営繕', '一般的な建物修繕'), ('修繕', '一般的な建物修繕'), ('補修', '一般的な建物修繕'), ('改修', '一般的な建物修繕'),
    ('内装', '内装'), ('クロス', '内装'), ('壁紙', '内装'),
    ('外壁', '外壁修繕'), ('屋根', '屋根'), ('塗装', '塗装'), ('防水', '防水'),
]
# 愛媛県全域（20市町）。県外・不明な地域は「確認待ち」のまま
CORE_AREAS = [
    '松山市', '今治市', '新居浜市', '西条市', '四国中央市',
    '宇和島市', '八幡浜市', '大洲市', '伊予市', '東温市', '西予市',
    '上島町', '久万高原町', '松前町', '砥部町', '内子町', '伊方町', '松野町', '鬼北町', '愛南町',
]
CASE_AREAS = []
_AREA_RE = re.compile(r'((?:愛媛県)?[一-龥]{2,4}[市町村])')


def partner_hits(text):
    return has_any(text, PARTNER_WORDS) + [m.group(0) for m in PARTNER_RE.finditer(text)]


def has_any(text, words):
    return [w for w in words if w in text]


def has_any_folded(text, words):
    """Like has_any, but both sides go through common.fold() (width/space/kana-insensitive)."""
    from .common import fold
    t = fold(text)
    return [w for w in words if fold(w) in t]


def trades_in(text):
    out = []
    for kw, trade in TRADE_KEYWORDS:
        if kw in text and trade not in out:
            # 「小規模修繕」を含む文では、一般的な建物修繕を重ねて付けない
            if kw == '修繕' and '小規模修繕' in text and '修繕' not in text.replace('小規模修繕', ''):
                continue
            out.append(trade)
    return out


def areas_in(text):
    known = [a for a in CORE_AREAS + CASE_AREAS if a in text]
    if known:
        return known[0]
    m = _AREA_RE.search(text)
    return m.group(1).replace('愛媛県', '') if m else ''


RELEVANT_WORDS = PARTNER_WORDS + TENDER_WORDS + JOB_WORDS + REPAIR_WORDS
