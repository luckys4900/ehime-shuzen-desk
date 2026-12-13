/**
 * 愛媛修繕デスク／売却前おまかせデスク — 案件受付（Google Apps Script ウェブアプリ・2サイト共通）
 *
 * 2つのサイトのフォームから届いた案件を、どちらのサイトから来たか（business_line）を付けて
 *   1) 案件番号（例：MAT-20261005-001）を発番し
 *   2) スプレッドシートの「案件」シートに1行追加し
 *   3) 写真を Google ドライブの案件ごとのフォルダに保存し
 *   4) 通知メールを送り
 *   5) 案件番号をサイトへ返す
 * 最小構成です。設定手順は同じフォルダの README.md を参照してください。
 */

var TZ = 'Asia/Tokyo';
var MAX_PHOTOS = 10;
var MAX_PHOTO_BYTES = 8 * 1024 * 1024;
// 案件台帳の列。前半はフォームから自動で入り、「対応状況」以降は営業比較のために人が記入する
var CASE_HEADERS = [
  '受付日時', '案件番号', 'サービス', 'サービス区分', '会社名', 'ご担当者名', '電話番号', 'メールアドレス', '業種',
  '物件エリア', '物件住所', '物件・建物種別', '使用状況', '売却工程', '物件の状況', '緊急度', '普段の施工会社で対応できない理由',
  '希望時期', '相談の種類', '相談内容', '補足説明', '写真枚数', '写真フォルダ', '流入元', '入口コピー', '送信元ページ',
  // ここから右は人が記入する。段階ごとの日時は、運用実績（中央値・達成率）を集計して社内の目標（SLA）を決めるために使う
  '対応状況', '初回返信（first_reply_at）', '対応可否回答（feasibility_at）', '現調日確定（site_visit_scheduled_at）', '現調実施（site_visit_at）',
  '見積提出予定（quote_due_at）', '見積提出（quote_at）', '発注（ordered_at）', '着工（work_start_at）', '完了（completed_at）', '写真報告（report_at）',
  '見積金額', '成約', '成約金額', '粗利', '再依頼', 'メモ',
  // 営業台帳との連携列。既存の列名対応を壊さないよう、必ず末尾に追加する
  '法人ID', '施工パートナーID', '営業段階', '営業経路',
  // ref= が一致した法人の候補。公開フォームから届く値は偽装できるため、法人ID は人が確認して入れ、ここには候補だけを入れる
  '法人ID(候補・要確認)',
  // アウトバウンド営業：返信から作った案件で、顧客が施工側への情報共有に同意したか（人が記入）
  '顧客同意(共有)',
  // 法人経由の個人所有物件・入居者宅：確認が済むまで保留（割り当て・成約できない）。公開フォームから直接の個人は「対象外（個人直接）」
  '対象区分', '個人物件', '契約主体確認', '請求先確認', '施工責任確認', '入室許可確認', '個人情報共有同意確認'
];
// 案件ごとの営業段階（案件の進み具合を9段階で見る。詳細な12段階の流れは「対応状況」＝CASE_STAGES）
var SALES_CASE_STAGES = ['案件相談', '施工側確認', '現地調査', '見積提出', '成約', '施工完了', '報酬請求', '報酬入金', '失注'];
// 対応状況（CASE_STAGES）から営業段階への目安の対応表。入力の目安であり、自動では上書きしない
var STAGE_MAP = { '案件受付': '案件相談', '内容確認': '案件相談', '対応可否の確認': '施工側確認', '必要情報の追加確認': '施工側確認', '現地調査の要否判断': '現地調査', '現地調査日の調整': '現地調査', '見積提出予定のご案内': '見積提出', '正式見積': '見積提出', '発注': '成約', '施工・作業': '成約', '完了確認': '施工完了', '写真報告': '施工完了', '見送り・失注': '失注' };

// ---- 営業台帳（法人／営業活動／報酬台帳）。案件とは別シートで管理する ----
var COMPANY_HEADERS = ['法人ID', '法人名', '法人名(正規化)', '業種区分', '所在地(市町)', '公式URL', '公開連絡先', '営業受付条件', '法人番号', '取得元URL', '取得日', '検証状態', '除外', 'スコア合計', 'スコア根拠', '優先度', '営業段階', '担当者', '最終接触日', '次回行動', '次回行動日', '再営業予定日', '失注理由', '担当変更履歴', 'メモ',
  // アウトバウンド営業（Gmail下書き）用。アドレスは公開情報から人が確認したものだけを入れ、推測しない
  '営業用メール', '営業用メール取得元', '再連絡禁止', '最終下書き日', '提案チャネル', '提案文面', '提案電話台本', '営業ウェーブ', '電話不可',
  // 問い合わせフォームの営業連絡用（公開ページで確認した問い合わせフォームのURL。人が確認して入れる）
  '問い合わせフォームURL',
  // 規約ページが無い会社を、人が画面で確認したときの記録（確認日時と確認者）
  '規約ページなし確認'];
var COMPANY_STAGES = ['未接触', '接触済み', '返信あり', '商談', '案件相談', '失注'];
// ---- 営業先の評価（会社の評価）と文面監査（文面の評価）は別のデータとして持つ。人の承認は文面監査の行に残す ----
var PROSPECT_SHEET = '営業先評価';
var TERMS_CODES = ['OK', 'NO_TERMS_PAGE', 'RESTRICTED', 'FETCH_FAILED'];
var TASK_SHEET = '確認タスク';
var TASK_HEADERS = ['タスクID', '種別', '案件番号', 'パートナーID', 'パートナー名', 'フォルダURL', '状態', '作成日時', '理由', '完了者', '完了日時'];
var CANDIDATE_SHEET = '協力事業者候補';
var CANDIDATE_HEADERS = ['候補ID', '会社名', '工種', '市町', '出所', '状態', '根拠URL', '根拠メモ', '取込日時', '備考'];
var CANDIDATE_STATES = ['未確認', '接触前', '接触中', '協力事業者に登録済み', '見送り'];
var PROSPECT_HEADERS = ['評価ID', '実行日', '取込ID', '法人ID', '法人名', '業種', '市町', 'ゲート', '修繕需要との適合性', '継続発注の可能性', '施工能力との一致', '需要仮説の根拠', '営業経路の明確さ', '提案内容の差別化', '合計', '優先順位', '営業する理由', '需要仮説', '根拠URL', '確認日', '確認済み事実', '推測', '未確定事項', '推奨チャネル', '推奨LP', '取込日時', '順位変更の記録', '順位比較', '規約確認', '規約確認メモ'];
var AUDIT_SHEET = '文面監査';
var AUDIT_SCORE_KEYS = ['個別最適化', '相手企業のメリット', '事実・根拠の正確性', '信頼感・自然さ', '押し売り感の少なさ', '返信・相談のしやすさ', '簡潔さ'];
var AUDIT_HEADERS = ['監査ID', '法人ID', 'チャネル', '版', '件名', '本文', '合計点'].concat(AUDIT_SCORE_KEYS).concat(['重大欠陥', '指摘', '状態', '承認', '承認者', '承認日時', '修正履歴', '取込日時', '不合格理由', '対応案', '送付保留', '規約確認', '規約確認メモ']);
var AUDIT_CHANNELS = ['email', 'form', 'phone'];
var AUDIT_STATES = ['合格', '不合格', '未監査'];     // 未監査＝AIが書き直した新しい版（監査が済むまで承認できない）
var QUEUE_SHEET = '修正依頼';
var QUEUE_HEADERS = ['依頼ID', '法人ID', 'channel', '対象version', '修正指示', '監査基準', '状態', '結果version', '依頼者', '依頼日時', '処理日時', 'エラー内容', 'lease_id', 'lease_expires', '途中回数', '途中結果'];
var AI_SHEET = 'AI利用';
var AI_HEADERS = ['日時', '種別', 'モデル', '法人ID', 'チャネル', '入力トークン', '出力トークン', '費用(USD概算)', '結果', 'メモ'];
var QUEUE_NEXT_ACTIONS = ['事実を追加', '指示を具体化', '手動編集', '送付見送り'];
var AUDIT_APPROVALS = ['承認済み', '保留', '除外', '要再監査', '要再確認'];
var ACTIVITY_HEADERS = ['活動ID', '日時', '法人ID', '担当者', '手段', '内容要約', '結果', '次回行動', '次回行動日', '承認者', '承認日時', '所要時間(分)', '経費(円)',
  'スレッドID', '下書きID', '参照タグ', '送信状態', '送信日時', '経路', 'メッセージID'];
var SEND_STATES = ['下書き', '送信済み', '取消'];
var ACTIVITY_METHODS = ['メール', '電話', '訪問', 'フォーム', 'その他'];
var FEE_HEADERS = ['報酬ID', '案件ID', '法人ID', '施工パートナーID', '成約金額(税抜)', '報酬率', '報酬額(税抜)', '消費税', '報酬額(税込)', '報酬発生条件', '請求日', '入金予定日', '入金日', '入金額', '差異', '状態', '根拠(契約書・合意の所在)', 'メモ', '成約日', '要再計算'];
var FEE_STATES = ['未請求', '請求済', '入金済', '差異あり', '取消'];
var PARTNER_STATUSES = ['INTERVIEW_PENDING', 'YELLOW', 'GREEN', 'RED', 'TEST_READY'];
var COMPANY_ID_RE = /^C-\d{4,}$/;
// 「対応状況」の選択肢（サイトに掲載している12段階の流れと同じ）
var CASE_STAGES = ['案件受付', '内容確認', '対応可否の確認', '必要情報の追加確認', '現地調査の要否判断', '現地調査日の調整', '見積提出予定のご案内', '正式見積', '発注', '施工・作業', '完了確認', '写真報告', '見送り・失注'];
// サイトから届く business_line と、台帳に表示するサービス名
var BUSINESS_LINES = { repair_desk: '愛媛修繕デスク', sale_support: '売却前おまかせデスク' };
var PARTNER_HEADERS = ['受付日時', '受付番号', '会社名・屋号', 'ご担当者名', '電話番号', 'メールアドレス', '所在地', '対応できる作業', '保有している許可・資格', '対応可能なエリア', 'その他', '送信元ページ', '状態'];
// 協力事業者の受付番号（PTN-…）を、そのまま「施工パートナーID」として案件・報酬台帳から参照する

// ---- リード候補（lead-engine が作る営業候補の承認待ちキュー）。人が「判断」列を入れるまで、何も送らない ----
var LEAD_HEADERS = ['item_id', 'priority', 'demand_level', 'gate_status', 'gate_reasons', 'route', 'title', 'org', 'area', 'trades', 'deadline', 'posted_date', 'source_url', 'fetched_at',
  'raw_quote', 'llm_status', 'why_now', 'next_action', 'notes', 'company_fit', 'urgency', 'category',
  'finding_status', 'sales_channel', 'channel_evidence', 'segment', 'hypothesis', 'lp_path',
  '営業文面', '電話台本', '取込日時', '判断', '判断者', '判断日時', '判断無効理由', '更新日時', 'エンジン文面', 'エンジン電話台本'];
// 判断：人が入れる値。「要再確認」は、承認の前提（期限・ゲート・チャネルなど）が変わったときにシステムだけが入れる（承認は無効）
var LEAD_DECISIONS = ['承認', '電話', '保留', '除外', '施工側確認', '要再確認'];
var LEAD_APPROVING = ['承認', '電話'];
// CSV・lead_import から取り込まない列（人・システムだけが書く）
var LEAD_BLOCKED_COLS = ['判断', '判断者', '判断日時', '取込日時', '判断無効理由', '更新日時', 'エンジン文面', 'エンジン電話台本'];
var LEAD_CHANNELS = ['EMAIL_OK', 'FORM_OK', 'PHONE_FIRST'];
// 既存行を再取込したときに最新の値で更新する列（取得内容）。営業文面・電話台本は別扱い（人が直した文面は上書きしない）
var LEAD_REFRESH_COLS = ['priority', 'demand_level', 'gate_status', 'gate_reasons', 'route', 'title', 'org', 'area', 'trades', 'deadline', 'posted_date', 'source_url', 'fetched_at', 'raw_quote',
  'llm_status', 'why_now', 'next_action', 'notes', 'company_fit', 'urgency', 'category', 'finding_status', 'sales_channel', 'channel_evidence', 'segment', 'hypothesis', 'lp_path'];
// 営業に関わる条件：変わったら、以前の「承認」「電話」は無効（要再確認）にする
var LEAD_SALES_COLS = ['gate_status', 'deadline', 'finding_status', 'route', 'sales_channel'];
var LEAD_SALES_GATES = ['status', 'sales_route', 'route', 'trade', 'area', 'deadline', 'refused', 'qualification', 'closed'];
var APPROVAL_VALID_DAYS = 30;     // 承認の有効日数の既定（スクリプト プロパティ APPROVAL_VALID_DAYS）
var LEAD_PRIORITIES = ['S1', 'S2', 'S3', 'A', 'B'];
var LEAD_GATES = ['pass', '確認待ち', 'fail'];
var LEAD_ID_RE = /^[A-Za-z0-9_-]{4,40}$/;
var LEAD_MAX_CSV = 300000;     // 取込むCSVの最大文字数
var LEAD_MAX_ROWS = 500;       // 1回の取込の最大行数
var LEAD_MAX_FIELD = { raw_quote: 1000, '営業文面': 20000, '電話台本': 20000, gate_reasons: 1000, why_now: 1000, next_action: 500, notes: 500, channel_evidence: 500, hypothesis: 1000, segment: 40, lp_path: 100, finding_status: 40, sales_channel: 20 };
var MIN_LEAD_TOKEN = 32;
var TODAY_SHEET = 'TODAY_ACTIONS';
// ---- 判断履歴・夜間処理・施工能力（施工パートナー） ----
var HISTORY_SHEET = '判断履歴';
var HISTORY_HEADERS = ['日時', '対象シート', '対象ID', '項目', '変更前', '変更後', '変更者', '理由'];
var TRACKED_FIELDS_ = ['判断', '承認者', '営業段階', '再連絡禁止', '除外'];     // 変更したら必ず履歴に残す列
var RUN_SHEET = '夜間処理';
var RUN_HEADERS = ['run_id', '開始', '終了', '状態', '件数', '追加', '更新', '無効化', 'ステップ', '受信日時'];
var RUN_STEP_STATES = ['ok', 'zero', 'error', 'skipped'];
var CAP_SHEET = '施工能力';
var CAP_HEADERS = ['区分', '項目', '内容', '状態', '根拠', '確認日', '確認者'];
var CAP_STATES = ['確認済み', '音声で言及', '未確認', '対応不可', 'オーナー決定'];
var CAP_KINDS = ['工種', '対応エリア', '最低受注規模', '繁忙期の空き状況', '資格・許可', '現調条件', '見積条件', '写真報告可否', '対応不可事項'];
var LP_DEFAULT_ROUTES = { '賃貸管理会社': '/repair/kanri/', '施設管理会社': '/repair/kanri/', '買取再販会社': '/repair/kaitori/', '店舗運営会社': '/repair/shop/', '売買仲介会社': '/sale-support/', '具体的な修繕案件の発注元': '/repair/#form' };
var LP_CAMPAIGN = '2027q1';

// ---- アウトバウンド営業（Gmail 下書き・返信の取込・施工パートナーへの引き継ぎ・作業時間・商談報告） ----
var REPLY_HEADERS = ['返信ID', '営業活動ID', '法人ID', 'スレッドID', 'メッセージID', '受信日時', '差出人', '抜粋', '分類', '根拠', '状態', '返信下書き文', '日程候補', '施工側確認事項', '案件番号', '顧客同意(共有)', '引き継ぎ日時', '下書きID', '承認者', '処理日時', '別ドメイン', 'メモ'];
var REPLY_CATEGORIES = ['商談希望', '資料希望', '具体的な案件相談', '将来の見込み', '質問・条件確認', '現時点で不要', '営業連絡拒否', '自動返信', '判断不能'];
var REPLY_STATES = ['新着', '返信下書き済み', '施工パートナー確認待ち', '対応済み'];
var TIME_HEADERS = ['日付', '区分', '分', 'メモ'];
var TIME_KINDS = ['準備・管理', '電話', '商談・訪問'];
var REPORT_HEADERS = ['報告ID', '法人ID', '案件番号', '商談日', '報告者', '顧客が困っている業務', '現在の施工業者・外注体制', '不足している工種', '発注頻度', '希望する対応条件', '見積依頼の有無', '結果', '失注理由', '次回の営業機会', 'メモ'];
var REPORT_FREQ = ['月数回', '月1回', '四半期', '年数回', '不明'];
var REPORT_QUOTE = ['あり', 'なし', '検討中'];
var REPORT_RESULT = ['継続商談', '見積依頼', '成約', '失注', '保留'];
var WAVES = ['1', '2', '3+'];

/** 画面・メニューから呼べる公開関数の最初に置く。管理プロジェクト（requireRole_ がある）では ADMIN だけ通す。公開受付プロジェクトには画面が無いので何もしない */
function guardAdmin_() { if (typeof requireRole_ !== 'function') throw new Error('管理者用の機能です。この環境（公開受付）では使えません'); requireRole_('ADMIN'); }
function props_() { return PropertiesService.getScriptProperties(); }
function prop_(k, dflt) { var v = props_().getProperty(k); return v === null || v === undefined || v === '' ? dflt : v; }
function json_(obj) { return ContentService.createTextOutput(JSON.stringify(obj)).setMimeType(ContentService.MimeType.JSON); }
function str_(v, max) { v = v === undefined || v === null ? '' : String(v); return v.slice(0, max || 2000); }
function list_(v) {
  if (Array.isArray(v)) return v.slice(0, 30).filter(function (x) { return typeof x === 'string' || typeof x === 'number'; }).map(function (x) { return str_(x, 100); });
  return typeof v === 'string' || typeof v === 'number' ? (v ? [str_(v, 100)] : []) : [];
}

/**
 * シートへ書く値を無害化する（公開フォーム・CSV 取り込みなど外部から来た値は、必ずこれを通してから書く）。
 * 先頭が = + - @ タブ CR の文字列は、数式として実行されないよう ' を付けて文字列にする。
 * 先頭が 0 の数字だけの文字列（電話番号・郵便番号・ID）も ' を付け、先頭の 0 が消えないようにする。
 */
function cell_(v) {
  if (typeof v !== 'string' || v === '') return v;
  if (v.charAt(0) === "'") return v;
  return (/^\s*[=+\-@]/.test(v) || /^[\t\r\n]/.test(v) || /^0\d+$/.test(v)) ? "'" + v : v;
}
// 数字だけでも常に文字列として保存する列（電話番号・法人番号は、数値にされると先頭の 0 や桁が崩れる）
var TEXT_COLUMNS = ['電話番号', '法人番号', 'スレッドID', '下書きID', 'メッセージID'];
// 公開フォームから来た自由記述の列。Sheets に数値・日付・時刻・真偽値・数式へ変換されないよう、必要なとき（textCoercible_）は常に ' を付けて文字列で保存する
var PUBLIC_TEXT_COLUMNS = ['会社名', 'ご担当者名', 'メールアドレス', '業種', '物件エリア', '物件住所', '物件・建物種別', '使用状況', '売却工程', '物件の状況', '緊急度',
  '普段の施工会社で対応できない理由', '希望時期', '相談内容', '補足説明', '相談の種類', '流入元', '入口コピー', '送信元ページ', '営業経路',
  '会社名・屋号', '所在地', '対応できる作業', '保有している許可・資格', '対応可能なエリア', 'その他'];
// リード候補の列：日付らしい値（2026-12-25 など）・数字始まりの値が Sheets に日付・数値へ変えられないよう、文字列として保存する
PUBLIC_TEXT_COLUMNS = PUBLIC_TEXT_COLUMNS.concat(LEAD_HEADERS.filter(function (h) { return h !== 'demand_level'; }));
PUBLIC_TEXT_COLUMNS = PUBLIC_TEXT_COLUMNS.concat(['評価ID', '実行日', '取込ID', '法人名', '業種', '市町', 'ゲート', '優先順位', '営業する理由', '需要仮説', '根拠URL', '確認日', '確認済み事実', '推測', '未確定事項', '推奨チャネル', '推奨LP', '取込日時', '監査ID', 'チャネル', '版', '件名', '本文', '指摘', '承認', '承認者', '承認日時', '修正履歴', '不合格理由', '対応案', '送付保留', '依頼ID', 'channel', '対象version', '修正指示', '監査基準', '依頼者', '依頼日時', '処理日時', 'エラー内容', 'lease_id', 'lease_expires', '結果version', '途中結果']);
// 返信（先方の文）・商談報告（LINE の貼り付け）など外から来る自由記述
PUBLIC_TEXT_COLUMNS = PUBLIC_TEXT_COLUMNS.concat(['差出人', '抜粋', '根拠', '返信下書き文', '日程候補', '施工側確認事項', '顧客が困っている業務', '現在の施工業者・外注体制', '不足している工種', '希望する対応条件', '次回の営業機会', '失注理由', '営業用メール', '営業用メール取得元', '提案文面', '提案電話台本', '変更前', '変更後', '理由', '変更者', 'ステップ', '内容', '根拠', '確認者']);
/** Sheets が文字列以外（数式・数値・日付・時刻・割合・真偽値）や別の値に変えうる、または先頭の空白が意味を持つ値か */
var MONTH_RE_ = '(?:jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|jun(?:e)?|jul(?:y)?|aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)';
// 英語の月名を使った日付らしい値（Jan 2・2 Jan・March 2027・Jan 2, 2027 など）。Sheets が日付に変えうる
var ENGLISH_DATE_RE_ = new RegExp('^\\s*(?:' + MONTH_RE_ + '\\.?\\s+\\d{1,4}(?:\\s*,?\\s*\\d{1,4})?|\\d{1,2}(?:st|nd|rd|th)?\\s+' + MONTH_RE_ + '\\.?(?:\\s*,?\\s*\\d{1,4})?)\\s*$', 'i');
function textCoercible_(v) {
  return ENGLISH_DATE_RE_.test(v) || /^[\s'=+\-@.,:\/%$¥￥＝＋－＠０-９\d]/.test(v) || /^(true|false)$/i.test(v.trim());
}
function cellFor_(header, v) {
  if (typeof v === 'string' && v !== '') {
    if (TEXT_COLUMNS.indexOf(header) >= 0 && v.charAt(0) !== "'") return cell_("'" + v);
    if (PUBLIC_TEXT_COLUMNS.indexOf(header) >= 0 && textCoercible_(v)) return "'" + v;
  }
  return cell_(v);
}

// 金額（円）：1〜90億円の整数。数値か、数字だけの文字列のみ受け付ける（空・null・空白・16進・小数・負数は拒否）
var MAX_YEN = 9000000000;
function intYen_(v) {
  if (typeof v === 'number') return Number.isSafeInteger(v) && v >= 0 ? v : null;
  if (typeof v === 'string' && /^\d{1,16}$/.test(v)) { var n = Number(v); return Number.isSafeInteger(n) ? n : null; }
  return null;
}
function yen_(v) { var n = intYen_(v); return n !== null && n > 0 && n <= MAX_YEN ? n : null; }
var YEN_ERROR = '金額が不正（1〜9,000,000,000 の整数の円。数字だけで入力してください）';

/** 初回のみ実行：台帳スプレッドシートと写真フォルダを作成し、設定を保存する */
function setup() {
  guardAdmin_();
  var p = props_();
  if (!p.getProperty('SHEET_ID')) {
    var ss = SpreadsheetApp.create('愛媛修繕デスク・売却前おまかせデスク 案件台帳');
    var cases = ss.getSheets()[0];
    cases.setName('案件');
    cases.appendRow(CASE_HEADERS);
    cases.setFrozenRows(1);
    try {
      var col = CASE_HEADERS.indexOf('対応状況') + 1;
      cases.getRange(2, col, 1000, 1).setDataValidation(SpreadsheetApp.newDataValidation().requireValueInList(CASE_STAGES, true).build());
    } catch (e) { /* 入力規則の設定に失敗しても台帳は使える */ }
    var partners = ss.insertSheet('協力事業者');
    partners.appendRow(PARTNER_HEADERS);
    partners.setFrozenRows(1);
    p.setProperty('SHEET_ID', ss.getId());
    ensureSalesSheets_(ss);
  }
  if (!p.getProperty('PHOTO_FOLDER_ID')) {
    p.setProperty('PHOTO_FOLDER_ID', DriveApp.createFolder('愛媛修繕デスク・売却前おまかせデスク 案件写真').getId());
  }
  if (!p.getProperty('CASE_PREFIX')) p.setProperty('CASE_PREFIX', 'MAT');
  return { sheetId: p.getProperty('SHEET_ID'), photoFolderId: p.getProperty('PHOTO_FOLDER_ID') };
}

/** 既存の台帳に営業台帳（法人／営業活動／報酬台帳）を追加する。何度実行しても安全（足りないものだけ作る） */
function setupSales() {
  guardAdmin_();
  var ss = SpreadsheetApp.openById(prop_('SHEET_ID'));
  ensureSalesSheets_(ss);
  return { ok: true };
}

function ensureHeaders_(sheet, headers) {
  var last = sheet.getLastColumn();
  var have = last > 0 ? sheet.getRange(1, 1, 1, last).getValues()[0] : [];
  var missing = headers.filter(function (h) { return have.indexOf(h) < 0; });
  if (missing.length) sheet.getRange(1, have.length + 1, 1, missing.length).setValues([missing]);
  return missing.length;
}

function ensureSheet_(ss, name, headers) {
  var sh = ss.getSheetByName(name);
  if (!sh) { sh = ss.insertSheet(name); sh.appendRow(headers); sh.setFrozenRows(1); }
  else ensureHeaders_(sh, headers);
  return sh;
}

function setList_(sheet, headers, header, list) {
  try {
    var col = headers.indexOf(header) + 1;
    sheet.getRange(2, col, 1000, 1).setDataValidation(SpreadsheetApp.newDataValidation().requireValueInList(list, true).build());
  } catch (e) { /* 入力規則の設定に失敗しても台帳は使える */ }
}

function ensureSalesSheets_(ss) {
  var cases = ss.getSheetByName('案件');
  if (cases) { ensureHeaders_(cases, CASE_HEADERS); setList_(cases, CASE_HEADERS, '営業段階', SALES_CASE_STAGES); }
  var partners = ss.getSheetByName('協力事業者');
  if (partners) { ensureHeaders_(partners, PARTNER_HEADERS); setList_(partners, PARTNER_HEADERS, '状態', PARTNER_STATUSES); }
  setList_(ensureSheet_(ss, '法人', COMPANY_HEADERS), COMPANY_HEADERS, '営業段階', COMPANY_STAGES);
  setList_(ensureSheet_(ss, '営業活動', ACTIVITY_HEADERS), ACTIVITY_HEADERS, '手段', ACTIVITY_METHODS);
  setList_(ensureSheet_(ss, '報酬台帳', FEE_HEADERS), FEE_HEADERS, '状態', FEE_STATES);
  setList_(ensureSheet_(ss, 'リード候補', LEAD_HEADERS), LEAD_HEADERS, '判断', LEAD_DECISIONS);
  ensureSheet_(ss, HISTORY_SHEET, HISTORY_HEADERS); ensureSheet_(ss, RUN_SHEET, RUN_HEADERS);
  ensureSheet_(ss, AI_SHEET, AI_HEADERS); setList_(ensureSheet_(ss, QUEUE_SHEET, QUEUE_HEADERS), QUEUE_HEADERS, '状態', ['未処理', '処理中', '完了', 'エラー', '取消', '旧版のため破棄']); ensureSheet_(ss, PROSPECT_SHEET, PROSPECT_HEADERS); setList_(ensureSheet_(ss, AUDIT_SHEET, AUDIT_HEADERS), AUDIT_HEADERS, '状態', AUDIT_STATES);
  ensureSheet_(ss, TASK_SHEET, TASK_HEADERS); setList_(ensureSheet_(ss, CANDIDATE_SHEET, CANDIDATE_HEADERS), CANDIDATE_HEADERS, '状態', CANDIDATE_STATES);
  ensureCapabilitySheet_(ss);
  setList_(ss.getSheetByName('営業活動'), ACTIVITY_HEADERS, '送信状態', SEND_STATES);
  setList_(ss.getSheetByName('法人'), COMPANY_HEADERS, '営業ウェーブ', WAVES);
  setList_(ensureSheet_(ss, '返信', REPLY_HEADERS), REPLY_HEADERS, '分類', REPLY_CATEGORIES);
  setList_(ss.getSheetByName('返信'), REPLY_HEADERS, '状態', REPLY_STATES);
  setList_(ensureSheet_(ss, '作業時間', TIME_HEADERS), TIME_HEADERS, '区分', TIME_KINDS);
  var rep = ensureSheet_(ss, '商談報告', REPORT_HEADERS);
  setList_(rep, REPORT_HEADERS, '発注頻度', REPORT_FREQ); setList_(rep, REPORT_HEADERS, '見積依頼の有無', REPORT_QUOTE); setList_(rep, REPORT_HEADERS, '結果', REPORT_RESULT);
}

/** 日ごとの連番で受付番号を発番する（同時送信に備えてロックする） */
function nextId_(prefix, now) {
  var day = Utilities.formatDate(now, TZ, 'yyyyMMdd');
  var key = 'SEQ_' + prefix + '_' + day;
  var n = Number(prop_(key, '0')) + 1;
  props_().setProperty(key, String(n));
  var seq = String(n);
  while (seq.length < 3) seq = '0' + seq;
  return prefix + '-' + day + '-' + seq;
}

function validateCase_(d) {
  var errors = [];
  if (d['お客様の種別'] !== undefined && d['お客様の種別'] !== null && ['法人', '法人経由の個人物件', '個人'].indexOf(nfkc_(str_(d['お客様の種別'], 50)).trim()) < 0) errors.push('お客様の種別');       // 新しいフォームが送る欄：選択肢以外は受け付けない（欄が無い古いフォームは、そのまま受け付けて記録する）
  if (!str_(d.company).trim()) errors.push('company');
  if (!str_(d.name).trim()) errors.push('name');
  if (!str_(d.tel).trim() && !str_(d.email).trim()) errors.push('contact');
  if (!str_(d.area).trim()) errors.push('area');
  if (!list_(d.services).length) errors.push('services');
  if (Array.isArray(d.photos) && d.photos.length > MAX_PHOTOS) errors.push('photos');
  return errors;
}

// 保存する写真の形式（MIME → 拡張子）。HTML・SVG・実行ファイルなどは保存しない。拡張子は送信者のファイル名ではなく MIME から決める
var PHOTO_TYPES = { 'image/jpeg': '.jpg', 'image/png': '.png', 'image/webp': '.webp', 'image/heic': '.heic', 'image/heif': '.heif' };

function savePhotos_(caseId, photos) {
  if (!Array.isArray(photos) || !photos.length) return { count: 0, url: '' };
  var root = DriveApp.getFolderById(prop_('PHOTO_FOLDER_ID'));
  var folder = root.createFolder(caseId);
  var count = 0;
  photos.slice(0, MAX_PHOTOS).forEach(function (p, i) {
    try {
      var m = /^data:([\w\/+.-]+);base64,(.+)$/.exec(str_(p && p.dataUrl, 30 * 1024 * 1024));
      if (!m) return;
      var type = m[1].toLowerCase();
      if (!Object.prototype.hasOwnProperty.call(PHOTO_TYPES, type)) return;      // 許可していない形式は保存しない（案件の受付は続ける）
      var bytes = Utilities.base64Decode(m[2]);
      if (bytes.length > MAX_PHOTO_BYTES) return;
      var base = str_(p.name, 80).replace(/\.[A-Za-z0-9]{1,8}$/, '').replace(/[\\\/:*?"<>|\s]/g, '_').replace(/^\.+/, '') || 'photo';
      folder.createFile(Utilities.newBlob(bytes, type, pad_(i + 1, 2) + '_' + base + PHOTO_TYPES[type]));
      count++;
    } catch (e) { console.error(e); }     // 壊れた写真1枚で受付全体を失敗させない
  });
  return { count: count, url: folder.getUrl() };
}

function notify_(subject, lines) {
  var to = prop_('NOTIFY_EMAIL', '');
  if (!to) return false;
  MailApp.sendEmail({ to: to, subject: subject, body: lines.join('\n') });
  return true;
}

/**
 * 受付数の制限（10分あたり）。フォームの種類ごとに別の枠（case／partner）で数える。
 *  - case：RATE_LIMIT_PER_10MIN（既定 30）／partner：RATE_LIMIT_PARTNER_PER_10MIN（既定 10）
 *  - 同じメールアドレス（小文字・前後の空白を除いたもの）は RATE_LIMIT_EMAIL_PER_10MIN（既定 5）まで。アドレスそのものは保存せず、ハッシュだけをキーにする
 * 枠が埋まった最初の1回だけ、その10分の枠ごとに運営者へ通知する（個人情報は含めない）。
 * 呼び出し側で LockService のロックを取っていること。CacheService が使えないときは制限しない。
 * 戻り値：{ ok: true } または { ok: false, alert: 通知メールの内容 | null }
 */
function limitFromProp_(name, def) {
  var n = Number(prop_(name, String(def)));
  return isFinite(n) && n > 0 ? Math.floor(n) : def;
}
function hashKey_(s) {
  var a = 5381, b = 52711;
  for (var i = 0; i < s.length; i++) { var c = s.charCodeAt(i); a = (a * 33 ^ c) >>> 0; b = (b * 31 + c) >>> 0; }
  return a.toString(36) + b.toString(36);
}
/** 運営者への上限通知は、枠（bucket）ごとに1日あたり RATE_ALERT_MAX_PER_DAY 通まで（既定 6）。MailApp の1日の送信上限を使い切らないため。日付つきの件数をスクリプト プロパティに持つ */
function alertBudget_(now, bucket) {
  try {
    var max = limitFromProp_('RATE_ALERT_MAX_PER_DAY', 6);
    var day = Utilities.formatDate(now, TZ, 'yyyyMMdd');
    var key = 'RATE_ALERT_COUNT_' + bucket;
    var cur = String(prop_(key, '')).split(':');
    var n = cur[0] === day ? Number(cur[1]) || 0 : 0;
    if (n >= max) return false;
    props_().setProperty(key, day + ':' + (n + 1));
    return true;
  } catch (e) { console.error(e); return true; }
}
function rateCheck_(now, bucket, email) {
  var limit = bucket === 'partner' ? limitFromProp_('RATE_LIMIT_PARTNER_PER_10MIN', 10) : bucket === 'lead' ? limitFromProp_('LEAD_IMPORT_RATE_PER_10MIN', 6) : bucket === 'lead_bad' ? limitFromProp_('LEAD_BAD_TOKEN_PER_10MIN', 10) : limitFromProp_('RATE_LIMIT_PER_10MIN', 30);
  var emailLimit = limitFromProp_('RATE_LIMIT_EMAIL_PER_10MIN', 5);
  try {
    var cache = CacheService.getScriptCache();
    var win = Math.floor(now.getTime() / 600000);
    var key = 'RL_' + bucket + '_' + win;
    var n = Number(cache.get(key) || '0');
    if (n >= limit) {
      var akey = 'RLA_' + bucket + '_' + win;
      var alert = null;
      if (!cache.get(akey)) {
        cache.put(akey, '1', 660);
        if (alertBudget_(now, bucket)) alert = { bucket: bucket, count: n, limit: limit, windowStart: Utilities.formatDate(new Date(win * 600000), TZ, 'yyyy/MM/dd HH:mm') };
      }
      return { ok: false, alert: alert };
    }
    var em = typeof email === 'string' ? email.trim().toLowerCase() : '';
    if (em) {
      var ekey = 'RLE_' + bucket + '_' + win + '_' + hashKey_(em);
      var en = Number(cache.get(ekey) || '0');
      if (en >= emailLimit) return { ok: false, alert: null };
      cache.put(ekey, String(en + 1), 660);
    }
    cache.put(key, String(n + 1), 660);
  } catch (e) { console.error(e); }
  return { ok: true };
}
/** 枠が埋まったことを運営者に1回だけ知らせる（失敗しても受付の応答には影響しない） */
function sendBusyAlert_(a) {
  if (!a) return;
  try {
    var name = a.bucket === 'partner' ? '協力事業者の登録フォーム' : a.bucket === 'lead' ? 'リード候補の取込（lead_import）' : a.bucket === 'lead_bad' ? 'lead_import／capability_export への不正なトークンの呼び出し' : '案件相談フォーム';
    notify_('【要確認】受付の上限に達しました｜' + name, [
      name + 'の受付が、10分あたりの上限に達しました。この枠が終わるまで、新しい送信は「しばらくしてから」と案内されます（その送信は保存されません）。',
      '', '対象：' + name, '枠の開始：' + a.windowStart + '（10分間）', '受付数：' + a.count + ' / 上限 ' + a.limit,
      '', '心当たりがなければ、大量の送信（スパム）の可能性があります。実際の問い合わせが落ちていないか、台帳と電話・メールを確認してください。',
      '上限はスクリプト プロパティ ' + (a.bucket === 'partner' ? 'RATE_LIMIT_PARTNER_PER_10MIN' : a.bucket === 'lead_bad' ? 'LEAD_BAD_TOKEN_PER_10MIN' : a.bucket === 'lead' ? 'LEAD_IMPORT_RATE_PER_10MIN' : 'RATE_LIMIT_PER_10MIN') + ' で変更できます。このメールは同じ枠につき1回だけ送ります。'
    ]);
  } catch (e) { console.error(e); }
}

/**
 * テスト送信か：payload の test が true で、かつ e2e_token がスクリプト プロパティ E2E_TOKEN と一致するときだけ。
 * E2E_TOKEN が未設定（既定）のときはテストモードそのものが無効。会社名が【テスト】でもトークンが無ければ通常の案件として扱う
 */
var MIN_E2E_TOKEN = 16;
function isTestCase_(d) {
  var tok = prop_('E2E_TOKEN', '');
  if (tok !== '' && tok.length < MIN_E2E_TOKEN) { console.warn('E2E_TOKEN は ' + MIN_E2E_TOKEN + ' 文字以上が必要です。短いため、テストモードは無効です'); return false; }
  return !!d && d.test === true && tok !== '' && typeof d.e2e_token === 'string' && d.e2e_token === tok;
}

/** 案件の行のメモ欄に追記する（通知の失敗など、行を書いたあとで分かったこと用）。失敗しても受付は成功のまま */
function appendCaseMemo_(caseId, text) {
  try {
    var t = mustTable_('案件');
    var col = t.headers.indexOf('メモ') + 1;
    if (col < 1) return;
    for (var i = 0; i < t.rows.length; i++) {
      if (String(t.rows[i].o['案件番号']) !== caseId) continue;
      var old = String(t.rows[i].o['メモ'] || '');
      t.sheet.getRange(t.rows[i].n, col).setValue(cellFor_('メモ', old ? old + '／' + text : text));
      return;
    }
  } catch (e) { console.error(e); }
}

/** 送信元ページの URL。万一クライアントが e2e トークンを含めて送っても、台帳・通知メールには残さない */
function pageUrl_(v) {
  return str_(v, 600).replace(/([?&])e2e(?:=[^&#]*)?(?=&|#|$)/g, '$1').replace(/([?&])&+/g, '$1').replace(/[?&]+(?=#|$)/, '').slice(0, 300);
}

/** 公開フォームからの、法人でない個人の直接の相談か。フォームの「業種／お客様の種別」が個人、または会社名が個人を示す語・担当者名と同じ個人名のとき。法人経由の個人所有物件・入居者宅は、法人が窓口なので対象（これには当たらない） */
var CORP_MARK_RE_ = /株式会社|有限会社|合同会社|一般社団|一般財団|社団法人|財団法人|組合|協会|法人|\(株\)|㈱|㈲|工業|商事|不動産|管理|建設|建築|商店|事務所|センター|ホールディングス/;
function isDirectIndividual_(d) {
  var seg = nfkc_(str_(d['お客様の種別'] || d.customer_type || d.segment, 50)).replace(/\s+/g, '');
  if (seg === '法人経由の個人物件' || seg === '法人') return false;     // フォームで法人・法人経由と明示されたときは、名前からの推測をしない
  if (/^(個人|個人のお客様|個人の方|個人（法人以外）|個人\(法人以外\)|一般のお客様|individual|personal)$/i.test(seg)) return true;
  var co = nfkc_(str_(d.company, 200)).replace(/\s+/g, ''), nm = nfkc_(str_(d.name, 100)).replace(/\s+/g, '');
  if (/^(個人|個人のお客様|個人名義|なし|無し|無|ー|-|―)$/.test(co)) return true;
  return !!co && co === nm && !CORP_MARK_RE_.test(co);
}
function handleCase_(d, now) {
  var errors = validateCase_(d);
  if (errors.length) return { ok: false, error: 'invalid', fields: errors };
  var line = BUSINESS_LINES[d.business_line] ? d.business_line : 'unknown';
  var lineName = BUSINESS_LINES[line] || '不明';
  var lock = LockService.getScriptLock();
  lock.waitLock(20000);
  var caseId;
  var isTest = isTestCase_(d);
  var indiv = !isTest && isDirectIndividual_(d);
  var limited = null;
  // テストは「TEST-」付きの別番号にして、本番の連番を進めない
  try {
    limited = rateCheck_(now, 'case', d.email);
    if (limited.ok) caseId = nextId_((isTest ? 'TEST-' : '') + prop_('CASE_PREFIX', 'MAT'), now);
  } finally { lock.releaseLock(); }
  if (!limited.ok) { sendBusyAlert_(limited.alert); return { ok: false, error: 'busy' }; }
  var photos = savePhotos_(caseId, d.photos);
  var route = deriveSalesRoute_(d);
  // ref= は誰でも書ける値。法人の状態は変えず、存在する法人IDなら「候補」の列にだけ入れる（確定は人が行う）
  var candidate = '';
  if (!isTest) { try { candidate = route.ref && findCompanyById_(route.ref) ? route.ref : ''; } catch (e2) { console.error(e2); } }
  var memo = [];
  if (isTest) memo.push('E2E テスト');
  else {
    if (d.test !== undefined && d.test !== false) memo.push('test フラグあり・トークン不一致のため通常の案件として処理');
    if (/^【テスト】/.test(str_(d.company, 200).trim())) memo.push('会社名が【テスト】だがトークン不一致のため通常の案件として処理');
  }
  if (candidate) memo.push('ref一致：要確認');
  if (d['お客様の種別'] === undefined && !isTest) { try { console.warn('case without お客様の種別: ' + caseId); } catch (e5) { /* ログが使えない環境 */ } }
  if (indiv) memo.push('対象外（個人直接）：法人でない個人からの直接のご相談は、現在は受け付けていません。案件としては処理しません');
  var services = list_(d.services).join('、');
  var v = {
    '受付日時': Utilities.formatDate(now, TZ, 'yyyy/MM/dd HH:mm:ss'), '案件番号': caseId, 'サービス': lineName, 'サービス区分': line,
    '会社名': str_(d.company, 200), 'ご担当者名': str_(d.name, 100), '電話番号': str_(d.tel, 30), 'メールアドレス': str_(d.email, 200), '業種': str_(d.segment, 50),
    '物件エリア': str_(d.area, 50), '物件住所': str_(d.address, 300), '物件・建物種別': str_(d.ptype, 30), '使用状況': str_(d.occupancy, 30),
    '売却工程': str_(d.status, 30), '物件の状況': list_(d.features).join('、'), '緊急度': str_(d.urgency, 50), '普段の施工会社で対応できない理由': list_(d.reason).join('、'),
    '希望時期': str_(d.timing, 30), '相談内容': services, '補足説明': str_(d.note, 3000), '写真枚数': photos.count, '写真フォルダ': photos.url,
    '相談の種類': str_(d.intent, 30), '流入元': str_(d.entry, 500), '入口コピー': str_(d.offer, 30), '送信元ページ': pageUrl_(d.page), '対応状況': isTest || indiv ? '見送り・失注' : '案件受付', 'メモ': memo.join('／'),
    '法人ID': '', '営業段階': isTest || indiv ? '失注' : '案件相談', '営業経路': route.text, '法人ID(候補・要確認)': candidate, '対象区分': indiv ? '対象外（個人直接）' : '', '個人物件': !indiv && nfkc_(str_(d['お客様の種別'], 50)).replace(/\s+/g, '') === '法人経由の個人物件' ? 'はい' : ''
  };
  // 列の位置ではなく見出しの名前で書く（列の挿入・並べ替えがあってもずれない）
  var sheet = SpreadsheetApp.openById(prop_('SHEET_ID')).getSheetByName('案件');
  appendObj_(sheet, headersOf_(sheet), v);
  var lines = ['【' + lineName + '】に案件相談が届きました。', ''];
  // 入力のあった項目だけを載せる（サービスごとに質問が異なるため）
  CASE_HEADERS.slice(0, CASE_HEADERS.indexOf('対応状況')).forEach(function (h) { if (['受付日時', 'サービス区分', '写真フォルダ'].indexOf(h) < 0 && v[h] !== '' && v[h] !== undefined) lines.push(h + '：' + v[h]); });
  lines.push('写真フォルダ：' + (photos.url || '－'), '', '台帳：https://docs.google.com/spreadsheets/d/' + prop_('SHEET_ID') + '/edit');
  if (memo.length) lines.push('メモ：' + memo.join('／'));
  // 通知メールの失敗（日次の送信上限など）は、受付の成否と切り離す：行と写真は保存済みなので、顧客にはエラーを返さない
  try {
    notify_((isTest ? '[TEST]' : '') + (indiv ? '[対象外・個人直接]' : '') + '【案件相談｜' + lineName + '】' + caseId + '｜' + str_(d.company, 60) + '｜' + services, lines);
  } catch (e4) { console.error(e4); appendCaseMemo_(caseId, '通知失敗'); }
  if (indiv) return { ok: true, caseId: caseId, business_line: line, excluded: true, message: '法人・事業者様専用の窓口のため、個人の方からの直接のご相談はお受けしていません。管理会社・仲介会社など法人を通じてご相談ください。' };
  return { ok: true, caseId: caseId, business_line: line };      // business_line は列挙値（repair_desk／sale_support／unknown）だけで、個人情報ではない
}

function handlePartner_(d, now) {
  if (!str_(d.p_company).trim() || !str_(d.p_name).trim() || !str_(d.p_tel).trim() || !str_(d.p_email).trim() || !list_(d.p_trades).length) return { ok: false, error: 'invalid' };
  var lock = LockService.getScriptLock();
  lock.waitLock(20000);
  var id;
  var limited = null;
  try {
    limited = rateCheck_(now, 'partner', d.p_email);
    if (limited.ok) id = nextId_('PTN', now);
  } finally { lock.releaseLock(); }
  if (!limited.ok) { sendBusyAlert_(limited.alert); return { ok: false, error: 'busy' }; }
  var o = {
    '受付日時': Utilities.formatDate(now, TZ, 'yyyy/MM/dd HH:mm:ss'), '受付番号': id, '会社名・屋号': str_(d.p_company, 200), 'ご担当者名': str_(d.p_name, 100), '電話番号': str_(d.p_tel, 30),
    'メールアドレス': str_(d.p_email, 200), '所在地': str_(d.p_city, 100), '対応できる作業': list_(d.p_trades).join('、'), '保有している許可・資格': str_(d.p_license, 2000),
    '対応可能なエリア': list_(d.p_area).join('、'), 'その他': str_(d.p_note, 2000), '送信元ページ': pageUrl_(d.page), '状態': 'INTERVIEW_PENDING'
  };
  var sheet = SpreadsheetApp.openById(prop_('SHEET_ID')).getSheetByName('協力事業者');
  appendObj_(sheet, headersOf_(sheet), o);
  try {
    notify_('【協力事業者の登録相談】' + id + '｜' + o['会社名・屋号'], ['協力事業者の登録相談が届きました。', '', '受付番号：' + id, '会社名・屋号：' + o['会社名・屋号'], 'ご担当者名：' + o['ご担当者名'], '電話番号：' + o['電話番号'], 'メールアドレス：' + o['メールアドレス'], '対応できる作業：' + o['対応できる作業'], '保有している許可・資格：' + (o['保有している許可・資格'] || '－')]);
  } catch (e) { console.error(e); }
  return { ok: true, caseId: id };
}

// =====================================================================
// 営業台帳（法人／営業活動／報酬台帳）
// 以下の関数は、スプレッドシートの操作・スクリプトエディタからの実行・社内の補助スクリプト用です。
// ウェブアプリ（doPost／doGet）からは、書き込み（案件・協力事業者の受付）以外は呼びません。
// 法人・営業活動・報酬のデータを読み出すエンドポイントは作らないでください。
// =====================================================================

function pad_(n, w) { var s = String(n); while (s.length < w) s = '0' + s; return s; }
function nowStr_(now) { return Utilities.formatDate(now, TZ, 'yyyy/MM/dd HH:mm:ss'); }
function dayStr_(now) { return Utilities.formatDate(now, TZ, 'yyyy/MM/dd'); }

/** 連番ID（C-0001 / A-00001 / F-0001）を発番する。呼び出し側で LockService のロックを取っていること */
function nextSeqId_(prefix, width) {
  var key = 'SEQ_' + prefix;
  var n = Number(prop_(key, '0')) + 1;
  props_().setProperty(key, String(n));
  return prefix + '-' + pad_(n, width);
}

var LOCK_DEPTH_ = 0;     // 同じ実行の中で、ロックを持ったまま別の withLock_ を呼んでも、待たない・二重に取らない（入れ子を許す）
function withLock_(fn) {
  if (LOCK_DEPTH_ > 0) { LOCK_DEPTH_++; try { return fn(); } finally { LOCK_DEPTH_--; } }
  var lock = LockService.getScriptLock();
  lock.waitLock(20000);
  LOCK_DEPTH_ = 1;
  try { return fn(); } finally { LOCK_DEPTH_ = 0; lock.releaseLock(); }
}

// ---------- 判断履歴（判断・承認者・営業段階・再連絡禁止・除外を変えたら必ず1行残す） ----------
/** 変更者：Session.getActiveUser() が使えるときはそのメール、使えない（時間トリガー・ウェブアプリ・模擬環境）ときは承認者などの引数 */
function actor_(approver) {
  try { var e = String(Session.getActiveUser().getEmail() || '').trim(); if (e) return e; } catch (err) { /* 取得できない環境 */ }
  return str_(approver, 100).trim() || '（不明）';
}
function histVal_(v) {
  if (v === true) return 'TRUE';
  if (v === false || v === null || v === undefined) return '';
  if (Object.prototype.toString.call(v) === '[object Date]') return nowStr_(v);
  return String(v);
}
/** 判断履歴に1行追記する（呼び出し側でロック済み）。値が変わっていなければ書かない */
function recordHistory_(sheetName, targetId, field, before, after, who, reason, now) {
  var b = histVal_(before), a = histVal_(after);
  if (b === a) return false;
  var sh = SpreadsheetApp.openById(prop_('SHEET_ID')).getSheetByName(HISTORY_SHEET);
  if (!sh) sh = ensureSheet_(SpreadsheetApp.openById(prop_('SHEET_ID')), HISTORY_SHEET, HISTORY_HEADERS);
  appendObj_(sh, headersOf_(sh), { '日時': nowStr_(now || new Date()), '対象シート': sheetName, '対象ID': str_(targetId, 60), '項目': field, '変更前': str_(b, 300), '変更後': str_(a, 300), '変更者': str_(who, 100) || '（不明）', '理由': str_(reason, 300) });
  return true;
}
/** 追跡対象の列（TRACKED_FIELDS_）だけ、old と patch の差を履歴に残す */
function recordTracked_(sheetName, targetId, oldObj, patch, who, reason, now) {
  TRACKED_FIELDS_.forEach(function (k) { if (patch[k] !== undefined) recordHistory_(sheetName, targetId, k, oldObj[k], patch[k], who, reason, now); });
}
/** メニュー・サイドバー以外（シートの手入力）でも履歴に残すためのインストール型トリガー用。e.range のシート・行・列から1セルの変更を記録する */
function logSheetEdit_(sheetName, rowId, header, oldVal, newVal, who) {
  if (TRACKED_FIELDS_.indexOf(header) < 0) return false;
  return withLock_(function () { return recordHistory_(sheetName, rowId, header, oldVal, newVal, who, 'シートの直接編集', new Date()); });
}

/** シートを {sheet, headers, rows:[{n:行番号, o:{列名:値}}]} として読む。シートが無ければ null */
function readTable_(name) {
  var sheet = SpreadsheetApp.openById(prop_('SHEET_ID')).getSheetByName(name);
  if (!sheet) return null;
  var values = sheet.getDataRange().getValues();
  var headers = values[0] || [];
  var rows = [];
  for (var i = 1; i < values.length; i++) {
    var o = {};
    for (var j = 0; j < headers.length; j++) o[headers[j]] = values[i][j] === undefined ? '' : values[i][j];
    rows.push({ n: i + 1, o: o });
  }
  return { sheet: sheet, headers: headers, rows: rows };
}

function mustTable_(name) {
  var t = readTable_(name);
  if (!t) throw new Error('シート「' + name + '」がありません。setupSales() を実行してください');
  return t;
}

/** シートの見出し行だけを読む（行の追記を列名で行うため） */
function headersOf_(sheet) {
  var last = sheet.getLastColumn();
  return last > 0 ? sheet.getRange(1, 1, 1, last).getValues()[0] : [];
}

/** 見出しの名前で1行追記する。書く値はすべて cellFor_ を通す（数式・先頭ゼロ・数値化への対策） */
function appendObj_(sheet, headers, obj) {
  sheet.appendRow(headers.map(function (h) { return obj[h] === undefined ? '' : cellFor_(h, obj[h]); }));
}

// ---------- 重複検出 ----------

/** 法人名の正規化：株式会社・(株)・有限会社などを除き、全角半角・空白をそろえる */
function normalizeCompanyName_(name) {
  var s = str_(name, 300);
  try { s = s.normalize('NFKC'); } catch (e) { /* 正規化できない環境ではそのまま */ }
  s = s.replace(/株式会社|有限会社|合同会社|\(株\)|\(有\)|\(合\)|㈱|㈲/g, '').replace(/[\s　]+/g, '');
  return s.toLowerCase();
}

function urlHost_(url) {
  var m = /^(?:https?:\/\/)?([^\/:?#\s]+)/i.exec(str_(url, 500).trim());
  return m ? m[1].toLowerCase().replace(/^www\./, '') : '';
}

// 多くの会社が共有するホスト（SNS・ポータル・無料サイト）。ホストだけでは同じ会社と言えないので、パスまで一致したときだけ重複とみなす
var SHARED_HOSTS = ['facebook.com', 'instagram.com', 'x.com', 'twitter.com', 'line.me', 'ameblo.jp', 'note.com', 'jimdo.com', 'jimdofree.com', 'jimdosite.com', 'wix.com', 'wixsite.com', 'sites.google.com', 'google.com', 'blogspot.com', 'suumo.jp', 'homes.co.jp', 'athome.co.jp'];

/** 公式URLの照合キー。通常はホスト、共有ホストは「ホスト＋パス」（パスが無ければ ''＝照合しない） */
function urlKey_(url) {
  var host = urlHost_(url);
  if (!host) return '';
  var shared = SHARED_HOSTS.some(function (h) { return host === h || host.slice(-(h.length + 1)) === '.' + h; });
  if (!shared) return host;
  var pm = /^(?:https?:\/\/)?[^\/?#\s]+(\/[^?#\s]*)/i.exec(str_(url, 500).trim());
  var path = pm ? pm[1].replace(/\/+$/, '').toLowerCase() : '';
  return path ? host + path : '';
}

function normalizeBangou_(v) { return str_(v, 40).replace(/[^0-9]/g, ''); }

/** 既存の法人IDを返す（無ければ ''）。法人番号 → 公式URLのホスト → 正規化した法人名 の順に照合する */
function findDuplicateCompany_(name, url, houjinBangou) {
  var t = readTable_('法人');
  return t ? findDuplicateIn_(t.rows, name, url, houjinBangou) : '';
}

function findDuplicateIn_(rows, name, url, houjinBangou) {
  // 同一判定は identityMatch_（厳密）だけ。広い照合（blockMatch_）は、拒否・除外した会社の行に当たるときだけ使う（別の書き方で新しい行を作らない）
  var x = { name: name, url: url, bangou: houjinBangou }, i;
  for (i = 0; i < rows.length; i++) if (identityMatch_(coIdent_(rows[i].o), x)) return String(rows[i].o['法人ID']);
  for (i = 0; i < rows.length; i++) if (isBlockedCo_(rows[i].o) && blockMatch_(coIdent_(rows[i].o), x)) return String(rows[i].o['法人ID']);
  return '';
}

var DUP_FLAG_ = '重複の可能性（要確認）';
/** 同じURLのホスト（共有ホストはパスまで）または同じ営業用メールを持つ法人のID（自分自身を除く）。統合はしない。印を付けて人が確認する */
function sharedContactIds_(rows, url, mail, selfId) {
  var k = urlKey_(url), m = emailOf_(mail), out = [];
  if (!k && !m) return out;
  rows.forEach(function (r) {
    var id = String(r.o['法人ID']);
    if (id === selfId) return;
    if ((k && urlKey_(r.o['公式URL']) === k) || (m && emailOf_(r.o['営業用メール']) === m)) out.push(id);
  });
  return out;
}
function findCompanyById_(id) {
  if (!COMPANY_ID_RE.test(str_(id, 20))) return null;
  var t = readTable_('法人');
  if (!t) return null;
  for (var i = 0; i < t.rows.length; i++) if (String(t.rows[i].o['法人ID']) === id) return { table: t, row: t.rows[i] };
  return null;
}

// ---------- 法人の同一判定（拒否・除外を、表記ゆれ・支店名・URL・メールドメイン・法人番号でも効かせる） ----------
// 拒否・除外した会社が、別の書き方（「テスト社 松山支店」「(株)テスト社」「ﾃｽﾄ社」）や別の入口（URL・メール・法人番号）で再び営業対象になってはいけない。
// 名前は：NFKC・全角半角・空白・法人格・括弧書きをそろえ、支店・営業所・本店などの語を除いた「本体」で比べる（本体が前方一致し、長い方が支店表記のとき同じ会社）
var CORP_FORMS_RE_ = /株式会社|有限会社|合同会社|合資会社|合名会社|一般社団法人|公益社団法人|一般財団法人|公益財団法人|社会福祉法人|医療法人|学校法人|特定非営利活動法人|npo法人|\(株\)|\(有\)|\(合\)|\(同\)|㈱|㈲|㈳|co\.?,?ltd\.?|inc\.|corp\./g;
var BRANCH_RE_ = /(支店|営業所|出張所|支社|事業所|本店|本社|支所|営業部)$/;   // 単独の「店」「事務所」は含めない（工務店・〇〇店は社名の一部）
var FREE_MAIL_ = ['gmail.com', 'yahoo.co.jp', 'yahoo.com', 'outlook.com', 'outlook.jp', 'hotmail.com', 'hotmail.co.jp', 'icloud.com', 'me.com', 'docomo.ne.jp', 'ezweb.ne.jp', 'au.com', 'softbank.ne.jp', 'i.softbank.jp', 'nifty.com', 'biglobe.ne.jp', 'live.jp', 'ybb.ne.jp', 'plala.or.jp', 'ocn.ne.jp'];
// ブロック用の正規化（広い・安全側）：NFKC・ひらがな→カタカナ・英字は小文字・法人格を除く・括弧書きを除く・空白と記号をすべて除く
var BLOCK_DESC_RE_ = /(?:支店|営業所|出張所|支社|事業所|本店|本社|支所|営業部|事務所|店|所)$/;     // 支店表記（残りがこの語尾で終わるときは、同じ会社の拠点とみなす）
var BLOCK_PLACE_RE_ = /^(?:松山|今治|新居浜|西条|大洲|宇和島|八幡浜|四国中央|伊予|東温|西予|宇和|愛媛|四国|[一-龥]{1,3}[市区町村郡])$/;
var KANA_ROMAJI_ = { ア: 'a', イ: 'i', ウ: 'u', エ: 'e', オ: 'o', カ: 'ka', キ: 'ki', ク: 'ku', ケ: 'ke', コ: 'ko', ガ: 'ga', ギ: 'gi', グ: 'gu', ゲ: 'ge', ゴ: 'go', サ: 'sa', シ: 'si', ス: 'su', セ: 'se', ソ: 'so', ザ: 'za', ジ: 'zi', ズ: 'zu', ゼ: 'ze', ゾ: 'zo', タ: 'ta', チ: 'ti', ツ: 'tu', テ: 'te', ト: 'to', ダ: 'da', ヂ: 'di', ヅ: 'du', デ: 'de', ド: 'do', ナ: 'na', ニ: 'ni', ヌ: 'nu', ネ: 'ne', ノ: 'no', ハ: 'ha', ヒ: 'hi', フ: 'hu', ヘ: 'he', ホ: 'ho', バ: 'ba', ビ: 'bi', ブ: 'bu', ベ: 'be', ボ: 'bo', パ: 'pa', ピ: 'pi', プ: 'pu', ペ: 'pe', ポ: 'po', マ: 'ma', ミ: 'mi', ム: 'mu', メ: 'me', モ: 'mo', ヤ: 'ya', ユ: 'yu', ヨ: 'yo', ラ: 'ra', リ: 'ri', ル: 'ru', レ: 're', ロ: 'ro', ワ: 'wa', ヲ: 'wo', ン: 'n', ヴ: 'vu' };
/** かなを子音の骨格（ローマ字から母音を除いたもの）にする。英字の「Test」とカナの「テスト」を、どちらも tst にそろえる（ブロック用の安全側の照合） */
function blockSkeleton_(key) {
  var out = '';
  for (var i = 0; i < key.length; i++) {
    var ch = key.charAt(i);
    if (/[ッーァィゥェォャュョヮ]/.test(ch)) continue;
    var r = KANA_ROMAJI_[ch];
    out += (r === undefined ? ch : r).replace(/[aeiou]/g, '');
  }
  return out.replace(/(.)\1+/g, '$1');
}
function blockKey_(name) {
  var s = str_(name, 300);
  try { s = s.normalize('NFKC'); } catch (e) { /* そのまま */ }
  s = s.toLowerCase().replace(CORP_FORMS_RE_, '').replace(/\([^)]*\)/g, '').replace(/[ぁ-ゖ]/g, function (c) { return String.fromCharCode(c.charCodeAt(0) + 0x60); });
  try { s = s.replace(/[\s​\p{P}\p{S}]/gu, ''); } catch (e) { s = s.replace(/[\s​\-‐・･.,、。_\/\\|:;'"~〜※*+]/g, ''); }
  return s;
}
function companyKeys_(name) {
  var s = str_(name, 300);
  try { s = s.normalize('NFKC'); } catch (e) { /* そのまま */ }
  s = s.toLowerCase().replace(CORP_FORMS_RE_, '').replace(/\([^)]*\)/g, '');
  var tokens = s.split(/[\s​　]+/).map(function (x) { return x.replace(/[・･.,\-]/g, ''); }).filter(Boolean);
  var full = tokens.join('');
  var base = full.replace(BRANCH_RE_, '');
  var key = blockKey_(name);
  return { full: full, base: base, branch: base !== full, tokens: tokens, key: key, skel: /[a-z]/.test(key) || /[ァ-ヶ]/.test(key) ? blockSkeleton_(key) : '' };
}
/** 候補 x が、ブロックしている会社 b の名前で始まり、残りが空・地名・支店表記（…店・…所で終わる）のとき true */
function blockPrefix_(b, x) {
  if (!b || !x || x.length < b.length || x.indexOf(b) !== 0) return false;
  if (x.length === b.length) return true;
  if (b.length < 3) return false;
  var rest = x.slice(b.length);
  return BLOCK_DESC_RE_.test(rest) || BLOCK_PLACE_RE_.test(rest);
}
/**
 * ブロック用の名前照合（広い・安全側）。拒否・除外・再連絡禁止を「見逃さない」ためだけに使う。同一判定・宛先の決定には使わない（identityMatch_）。
 * 正規化した名前（NFKC・ひらがな＝カタカナ・小文字・法人格と空白・記号を除く）で、一方が他方で始まり、残りが空・地名・「…支店／営業所／店／所」のとき同じ会社（どちらの向きでも）。
 * 例）「テスト社」＝「テスト社松山支店」「テスト社 松山店」「テスト社 松山事務所」「てすと社」。「伊予建設」≠「伊予建設工業」（工業は支店表記ではない）。
 * 英字とカナが混ざる名前（Test社／テスト社）は、子音の骨格でも比べる
 */
function blockNameMatch_(a, b) {
  if (!a.key || !b.key) return false;
  if (blockPrefix_(a.key, b.key) || blockPrefix_(b.key, a.key)) return true;
  if (a.skel && b.skel && a.skel.length >= 3 && b.skel.length >= 3 && (/[a-z]/.test(a.key) !== /[a-z]/.test(b.key)) && (blockPrefix_(a.skel, b.skel) || blockPrefix_(b.skel, a.skel))) return true;
  return false;
}
function sameCompanyName_(a, b) { return blockNameMatch_(a, b); }
/** 同一判定用の名前：法人格と空白だけを除いた完全一致（語尾・前方一致は見ない） */
function identityName_(name) {
  var s = str_(name, 300);
  try { s = s.normalize('NFKC'); } catch (e) { /* そのまま */ }
  return s.toLowerCase().replace(CORP_FORMS_RE_, '').replace(/[\s​　]+/g, '');
}
/** 法人の行・リード・入力値を、照合用の { id, bangou, name, url, domain } にそろえる */
function coIdent_(o) { return { id: str_(o['法人ID'], 20), bangou: o['法人番号'], name: o['法人名'], url: o['公式URL'] || o['取得元URL'], domain: domainOf_(emailOf_(o['営業用メール'])) }; }
function leadIdent_(l) { return { id: str_(l['法人ID'], 20), bangou: l['法人番号'] || l.houjin_bangou, name: l.org, url: l.source_url, domain: '' }; }
/**
 * 同一判定（厳密）：dedupe（addCompany_）・リード→法人の解決・下書きの宛先に使う。次のどれかだけ：
 * 法人ID／法人番号／正規化した名前の完全一致（法人格と空白だけを除く）／公式URLのホストと正規化した名前が同じ
 */
function identityMatch_(a, b) {
  var ia = a.id && COMPANY_ID_RE.test(a.id) ? a.id : '', ib = b.id && COMPANY_ID_RE.test(b.id) ? b.id : '';
  if (ia && ib) return ia === ib;
  var ba = normalizeBangou_(a.bangou), bb = normalizeBangou_(b.bangou);
  if (ba && bb) return ba === bb;
  var na = identityName_(a.name), nb = identityName_(b.name);
  if (!na || na !== nb) return false;
  return true;        // 名前が完全一致（URLホストも同じなら、なおさら同じ）
}
/** ブロック用の照合（広い）：法人番号・公式URLのホスト・営業用メールのドメイン・広い名前。拒否・除外・再連絡禁止を見逃さないためだけに使う */
function blockMatch_(a, b) {
  var ba = normalizeBangou_(a.bangou), bb = normalizeBangou_(b.bangou);
  if (ba && bb && ba === bb) return true;
  var ka = urlKey_(a.url), kb = urlKey_(b.url);
  if (ka && kb && ka === kb) return true;
  var da = a.domain || '', db = b.domain || '';
  if (da && FREE_MAIL_.indexOf(da) < 0 && hostMatchesDomain_(urlHost_(b.url), da)) return true;
  if (db && FREE_MAIL_.indexOf(db) < 0 && hostMatchesDomain_(urlHost_(a.url), db)) return true;
  return blockNameMatch_(companyKeys_(a.name), companyKeys_(b.name));
}
function isBlockedCo_(o) { return /^yes$/i.test(String(o['除外'] || '').trim()) || truthy_(o['再連絡禁止']); }
function hostMatchesDomain_(host, dom) { return !!host && !!dom && (host === dom || host.slice(-(dom.length + 1)) === '.' + dom); }
/** ブロック用：法人（行 o）とリード候補が同じ会社かもしれないか（広い照合） */
function leadMatchesCompany_(co, lead) { return blockMatch_(coIdent_(co), leadIdent_(lead)); }
/** ブロック用：法人どうしが同じ会社かもしれないか（広い照合） */
function sameCompany_(a, b) { return blockMatch_(coIdent_(a), coIdent_(b)); }
/** ブロック用：リードに当たりうる法人の行（広い照合。拒否・除外・再連絡禁止の確認だけに使う） */
function companiesOfLead_(lead, companyRows) {
  companyRows = companyRows || (readTable_('法人') || { rows: [] }).rows;
  return companyRows.filter(function (r) { return leadMatchesCompany_(r.o, lead); });
}
/** 同一判定用：リードと同じ法人の行（厳密。法人ID・法人番号・名前の完全一致のどれか） */
function identityCompaniesOfLead_(lead, companyRows) {
  companyRows = companyRows || (readTable_('法人') || { rows: [] }).rows;
  var x = leadIdent_(lead);
  return companyRows.filter(function (r) { return identityMatch_(coIdent_(r.o), x); });
}
/** その法人と同じ会社の、除外・再連絡禁止の行（自分以外の行を含む）。無ければ null */
function blockedTwin_(co, companyRows) {
  companyRows = companyRows || (readTable_('法人') || { rows: [] }).rows;
  for (var i = 0; i < companyRows.length; i++) if (isBlockedCo_(companyRows[i].o) && sameCompany_(co, companyRows[i].o)) return companyRows[i];
  return null;
}

// ---------- 法人 ----------

/** 法人の入力チェック。問題のある列名の配列を返す（空なら問題なし）。失注には失注理由が必須 */
function validateCompany_(c) {
  var errors = [];
  if (!str_(c['法人名']).trim()) errors.push('法人名');
  var stage = str_(c['営業段階']);
  if (stage && COMPANY_STAGES.indexOf(stage) < 0) errors.push('営業段階');
  if (stage === '失注' && !str_(c['失注理由']).trim()) errors.push('失注理由');
  return errors;
}

/** 法人を1行追加する。重複（法人番号・URLホスト・正規化名）があれば追加せず、既存IDを返す */
function addCompany_(c, now) {
  now = now || new Date();
  return withLock_(function () {
    var t = mustTable_('法人');
    var dup = findDuplicateIn_(t.rows, c['法人名'], c['公式URL'], c['法人番号']);
    if (dup) {            // 除外・再連絡禁止の会社に当たったときも、新しい（ブロックされていない）行は作らない。解除は人が、その行で明示的に行う（履歴に残る）
      var dr = t.rows.filter(function (r) { return String(r.o['法人ID']) === dup; })[0];
      return dr && isBlockedCo_(dr.o) ? { ok: true, id: dup, duplicate: true, blocked: true } : { ok: true, id: dup, duplicate: true };
    }
    var o = {};
    COMPANY_HEADERS.forEach(function (h) { o[h] = c[h] === undefined ? '' : c[h]; });
    var twins = sharedContactIds_(t.rows, c['公式URL'], c['営業用メール']);       // 統合はしない。同じURLのホスト・同じ営業用メールの行があるときは「重複の可能性」の印を付ける
    if (twins.length) o['検証状態'] = DUP_FLAG_ + '：' + twins.join('・') + (o['検証状態'] ? '／' + o['検証状態'] : '');
    if (!o['営業段階']) o['営業段階'] = '未接触';
    var errors = validateCompany_(o);
    if (errors.length) return { ok: false, error: 'invalid', fields: errors };
    o['法人ID'] = nextSeqId_('C', 4);
    o['法人名(正規化)'] = normalizeCompanyName_(o['法人名']);
    appendObj_(t.sheet, t.headers, o);
    return { ok: true, id: o['法人ID'], duplicate: false };
  });
}

/** 法人の列を更新する（検証つき）。担当者が変わると「担当変更履歴」に追記する */
function updateCompany_(id, patch, now, meta) {
  now = now || new Date();
  return withLock_(function () { return updateCompanyLocked_(id, patch, now, meta); });
}
/** updateCompany_ の本体（呼び出し側で LockService のロックを取っていること） */
function updateCompanyLocked_(id, patch, now, meta) {
  {
    var found = findCompanyById_(id);
    if (!found) return { ok: false, error: 'not_found' };
    var o = {};
    Object.keys(found.row.o).forEach(function (k) { o[k] = found.row.o[k]; });
    Object.keys(patch).forEach(function (k) { o[k] = patch[k]; });
    if (patch['担当者'] !== undefined && String(patch['担当者']) !== String(found.row.o['担当者'])) {
      o['担当変更履歴'] = (o['担当変更履歴'] ? o['担当変更履歴'] + '\n' : '') + dayStr_(now) + ' ' + (found.row.o['担当者'] || '(未設定)') + '→' + (patch['担当者'] || '(未設定)');
    }
    var errors = validateCompany_(o);
    if (errors.length) return { ok: false, error: 'invalid', fields: errors };
    var headers = found.table.headers;
    Object.keys(o).forEach(function (k) {
      var col = headers.indexOf(k) + 1;
      if (col > 0 && String(o[k]) !== String(found.row.o[k])) found.table.sheet.getRange(found.row.n, col).setValue(cellFor_(k, o[k]));
    });
    meta = meta || {};
    recordTracked_('法人', id, found.row.o, patch, actor_(meta.who), meta.reason || str_(patch['失注理由'], 200), now);
    return { ok: true, id: id };
  }
}

// ---------- CSV 取り込み ----------

/**
 * 引用符つきCSV（改行・"" エスケープ・BOM・CRLF）を解析する。返値 {rows, malformed}。
 * 閉じていない " があるときは、その行だけを不正として数え（malformed）、次の行から読み直す（以降の全行を1つのセルに飲み込まない）
 */
function parseCsvEx_(text) {
  var s = String(text || '').replace(/^\uFEFF/, '');
  var rows = [], malformed = 0, pos = 0;
  while (pos < s.length) {
    var row = [], cell = '', q = false, i = pos, ch, done = false, rowStart = pos;
    for (; i < s.length; i++) {
      ch = s.charAt(i);
      if (q) {
        if (ch === '"') { if (s.charAt(i + 1) === '"') { cell += '"'; i++; } else q = false; } else cell += ch;
      } else if (ch === '"') q = true;
      else if (ch === ',') { row.push(cell); cell = ''; }
      else if (ch === '\n' || ch === '\r') {
        if (ch === '\r' && s.charAt(i + 1) === '\n') i++;
        done = true; i++; break;
      } else cell += ch;
    }
    if (q) {
      // 入力の終わりまで引用符が閉じなかった：この行を捨て、この行の次の改行から読み直す
      malformed++;
      var nl = s.slice(rowStart).search(/[\r\n]/);
      if (nl < 0) break;
      pos = rowStart + nl + 1;
      if (s.charAt(pos - 1) === '\r' && s.charAt(pos) === '\n') pos++;
      continue;
    }
    row.push(cell);
    if (row.length > 1 || row[0] !== '') rows.push(row);
    pos = done ? i : s.length;
  }
  return { rows: rows, malformed: malformed };
}

function parseCsv_(text) { return parseCsvEx_(text).rows; }

// 調査CSVの見出し（先頭一致）→ 法人シートの列。「メモ」へ入るものは [メモ見出し] を付ける
var CSV_COLUMNS = [
  ['法人名', '法人名'], ['業種区分', '業種区分'], ['所在地(市町)', '所在地(市町)'], ['所在地(公開住所)', null, '公開住所'],
  ['公式URL', '公式URL'], ['公開連絡先', '公開連絡先'], ['営業受付条件', '営業受付条件'], ['事業内容', null, '事業内容'],
  ['賃貸管理業者登録番号', null, '賃貸管理業者登録番号'], ['宅建業免許番号', null, '宅建業免許番号'], ['法人番号', '法人番号'],
  ['取得元URL', '取得元URL'], ['取得日', '取得日'], ['検証状態', '検証状態'], ['除外', '除外'], ['備考', null, '備考']
];

function csvColumnFor_(header) {
  var h = String(header).replace(/（/g, '(').replace(/）/g, ')').replace(/\s+/g, '');
  for (var i = 0; i < CSV_COLUMNS.length; i++) if (h.indexOf(CSV_COLUMNS[i][0]) === 0) return CSV_COLUMNS[i];
  return null;
}

/** 調査CSV（A/B 両方の見出し）を法人シートに取り込む。重複は追加せず、除外=YES は別カウントで飛ばす */
function importCompaniesFromCsv_(csvText, now) {
  var parsed = parseCsvEx_(csvText), data = parsed.rows;
  var result = { added: 0, duplicates: 0, excluded: 0 };
  var bad = parsed.malformed;
  if (!data.length) { if (bad) result.malformed = bad; return result; }
  var map = data[0].map(csvColumnFor_);
  for (var r = 1; r < data.length; r++) {
    if (data[r].length > data[0].length) { bad++; continue; }       // 列数が見出しより多い行は、カンマの混入などで列がずれているので取り込まない
    var c = {}, memo = [];
    for (var j = 0; j < map.length; j++) {
      var m = map[j], v = data[r][j] === undefined ? '' : String(data[r][j]).trim();
      if (!m || v === '') continue;
      if (m[1]) c[m[1]] = v; else memo.push(m[2] + '：' + v);
    }
    if (!c['法人名']) continue;
    if (/^yes$/i.test(String(c['除外'] || '').trim())) { result.excluded++; continue; }
    if (memo.length) c['メモ'] = memo.join('\n');
    var res = addCompany_(c, now);
    if (!res.ok) continue;
    if (res.duplicate) result.duplicates++; else result.added++;
  }
  if (bad) result.malformed = bad;     // 取り込めなかった不正な行の数（0 のときは項目を付けない）
  return result;
}

// ---------- 営業活動 ----------

/**
 * 営業活動を1行記録する。a = {法人ID, 担当者, 手段, 内容要約, 結果, 次回行動, 次回行動日, 承認者, 承認日時, inbound}
 * 先方への送信・架電・訪問（発信）は、送る前の人間の承認が必須：承認者が空なら記録しない。
 * 先方からの連絡の記録だけは inbound: true にすると承認者は不要。
 */
function recordActivity_(a, now) {
  now = now || new Date();
  var errors = [];
  if (!findCompanyById_(a['法人ID'])) errors.push('法人ID');
  if (!str_(a['担当者']).trim()) errors.push('担当者');
  if (ACTIVITY_METHODS.indexOf(str_(a['手段'])) < 0) errors.push('手段');
  if (!str_(a['内容要約']).trim()) errors.push('内容要約');
  ['所要時間(分)', '経費(円)'].forEach(function (k) { if (a[k] !== undefined && a[k] !== null && a[k] !== '' && intYen_(a[k]) === null) errors.push(k); });   // 0 以上の整数だけ（金額と同じ厳密な検証）
  var outbound = !a.inbound;
  if (outbound && !str_(a['承認者']).trim()) errors.push('承認者');
  if (errors.length) return { ok: false, error: 'invalid', fields: errors };
  return withLock_(function () { return appendActivityLocked_(a, now, '', outbound); });
}
/** 営業活動の1行追記の本体（検証済みの前提・ロック済み）。presetId は内部用（参照タグを先に決める下書き作成） */
function appendActivityLocked_(a, now, presetId, outbound) {
  var t = mustTable_('営業活動');
  var o = {};
  ACTIVITY_HEADERS.forEach(function (h) { o[h] = a[h] === undefined ? '' : a[h]; });
  ['所要時間(分)', '経費(円)'].forEach(function (k) { if (o[k] !== '' && o[k] !== null) o[k] = intYen_(o[k]); else o[k] = ''; });
  o['活動ID'] = presetId || nextSeqId_('A', 5);
  o['日時'] = nowStr_(now);
  if (outbound && !o['承認日時']) o['承認日時'] = nowStr_(now);
  appendObj_(t.sheet, t.headers, o);
  if (outbound && String(o['承認者'] || '').trim()) recordHistory_('営業活動', o['活動ID'], '承認者', '', o['承認者'], actor_(o['承認者']), '営業連絡の承認（' + str_(o['手段'], 20) + '）', now);
  return { ok: true, id: o['活動ID'] };
}

/** 営業活動を記録したあと、法人の最終接触日・次回行動を更新する（未接触なら接触済みにする） */
function recordActivityAndUpdateCompany_(a, now) {
  now = now || new Date();
  var r = recordActivity_(a, now);
  if (!r.ok) return r;
  var found = findCompanyById_(a['法人ID']);
  var patch = { '最終接触日': dayStr_(now) };
  if (a['次回行動']) patch['次回行動'] = a['次回行動'];
  if (a['次回行動日']) patch['次回行動日'] = a['次回行動日'];
  if (!a.inbound && String(found.row.o['営業段階']) === '未接触') patch['営業段階'] = '接触済み';
  updateCompany_(a['法人ID'], patch, now);
  return r;
}

// ---------- 報酬台帳 ----------
// 報酬率は未確定です。コードに率を持たず、スクリプト プロパティ FEE_RATE（既定は空）から読みます。
// 空のあいだは計算を拒否し「報酬率未確定」と返します。率を仮の値で入れないでください。

function scaledRate_(r) {
  if (r === undefined || r === null || String(r).trim() === '') return null;
  var n = Number(r);
  if (!isFinite(n) || n < 0 || n > 1) return null;
  return Math.round(n * 1000000);
}

function applyRate_(amount, scaled, rounding) {
  // 整数だけで計算する（浮動小数点の誤差を避ける）。amount×scaled は 2^53 未満（金額は最大およそ90億円）
  var num = amount * scaled;
  return rounding === 'round' ? Math.floor((num + 500000) / 1000000) : Math.floor(num / 1000000);
}

/** 報酬額の計算（純粋関数）。rounding は floor（既定）｜round。返値 {ok, fee, tax, total} か {ok:false, error} */
function calcFee_(amountExTax, rate, rounding, taxRate) {
  var rs = scaledRate_(rate);
  if (rs === null) return { ok: false, error: '報酬率未確定' };
  var ts = scaledRate_(taxRate === undefined || taxRate === null || String(taxRate).trim() === '' ? 0.1 : taxRate);
  if (ts === null) return { ok: false, error: '消費税率が不正' };
  var amount = yen_(amountExTax);
  if (amount === null) return { ok: false, error: YEN_ERROR };
  var mode = rounding === 'round' ? 'round' : 'floor';
  var fee = applyRate_(amount, rs, mode);
  var tax = applyRate_(fee, ts, mode);
  return { ok: true, fee: fee, tax: tax, total: fee + tax };
}

/** 入金の突合（純粋関数）。差異 = 入金額 − 請求額（税込）。0 なら入金済、それ以外は差異あり。金額は 0 以上の整数（数値か数字だけの文字列） */
function reconcile_(expected, received) {
  var e = intYen_(expected), r = intYen_(received);
  if (e === null || r === null) return { ok: false, error: YEN_ERROR };
  var diff = r - e;
  return { ok: true, diff: diff, status: diff === 0 ? '入金済' : '差異あり' };
}

/** 報酬台帳に1行追加する。FEE_RATE が空なら追加せず「報酬率未確定」を返す。p = {案件ID, 法人ID, 施工パートナーID, 成約金額, 報酬発生条件, 根拠, メモ} */
function createFee_(p, now) {
  now = now || new Date();
  var rate = prop_('FEE_RATE', '');
  var c = calcFee_(p['成約金額'], rate, prop_('FEE_ROUNDING', 'floor'), prop_('TAX_RATE', '0.10'));
  if (!c.ok) return c;
  if (!str_(p['案件ID']).trim()) return { ok: false, error: '案件IDが必要' };
  if (p['成約日'] !== undefined && p['成約日'] !== '' && !/^\d{4}\/\d{1,2}\/\d{1,2}$/.test(str_(p['成約日']))) return { ok: false, error: '成約日は yyyy/MM/dd' };
  return withLock_(function () {
    var t = mustTable_('報酬台帳');
    for (var k = 0; k < t.rows.length; k++) {
      if (String(t.rows[k].o['案件ID']) === String(p['案件ID']) && String(t.rows[k].o['状態']) !== '取消') return { ok: false, error: 'この案件IDの報酬は登録済み（' + t.rows[k].o['報酬ID'] + '）' };
    }
    var o = {
      '案件ID': p['案件ID'], '法人ID': p['法人ID'] || '', '施工パートナーID': p['施工パートナーID'] || '', '成約金額(税抜)': yen_(p['成約金額']),
      '報酬率': Number(rate), '報酬額(税抜)': c.fee, '消費税': c.tax, '報酬額(税込)': c.total, '報酬発生条件': p['報酬発生条件'] || '',
      '状態': '未請求', '根拠(契約書・合意の所在)': p['根拠'] || '', 'メモ': p['メモ'] || '', '成約日': p['成約日'] || ''
    };
    o['報酬ID'] = nextSeqId_('F', 4);
    appendObj_(t.sheet, t.headers, o);
    return { ok: true, id: o['報酬ID'], fee: c.fee, tax: c.tax, total: c.total };
  });
}

/** 入金を記録して請求額と突合する。差異があれば状態を「差異あり」にする。入金額は 1〜90億円の整数。取消の行には記録しない */
function recordPayment_(feeId, receivedDate, receivedAmount) {
  var amount = yen_(receivedAmount);
  if (amount === null) return { ok: false, error: YEN_ERROR };
  return withLock_(function () {
    var t = mustTable_('報酬台帳');
    for (var i = 0; i < t.rows.length; i++) {
      if (String(t.rows[i].o['報酬ID']) !== feeId) continue;
      if (String(t.rows[i].o['状態']) === '取消') return { ok: false, error: 'cancelled' };
      var rec = reconcile_(t.rows[i].o['報酬額(税込)'], amount);
      if (!rec.ok) return rec;
      var vals = { '入金日': receivedDate, '入金額': amount, '差異': rec.diff, '状態': rec.status };
      Object.keys(vals).forEach(function (k) { t.sheet.getRange(t.rows[i].n, t.headers.indexOf(k) + 1).setValue(cellFor_(k, vals[k])); });
      return { ok: true, diff: rec.diff, status: rec.status };
    }
    return { ok: false, error: 'not_found' };
  });
}

// ---------- 営業経路 ----------

/**
 * 送信データから営業経路を取り出す。フォームは entry に「utm_source=sales&utm_medium=email&…&ref=C-0001 | landing=… | referrer=…」を入れて送る。
 * 解析するのは最初の区画（サイト自身が付けた URL パラメータ部）だけ。参照元（referrer=）や payload の ref は見ない。
 * 返値 {text: 'utm_source=…&utm_campaign=…&ref=C-0001', ref: 'C-0001' または ''}。ref は「候補」であり、確定ではない
 */
function deriveSalesRoute_(d) {
  var entry = str_(d && d.entry, 500).split('|')[0], parts = [], ref = '';
  ['utm_source', 'utm_medium', 'utm_campaign', 'ref'].forEach(function (k) {
    var m = new RegExp('(?:^|[&\\s])' + k + '=([^&\\s|]+)').exec(entry);
    if (m) { parts.push(k + '=' + m[1]); if (k === 'ref') ref = m[1]; }
  });
  return { text: parts.join('&'), ref: COMPANY_ID_RE.test(ref) ? ref : '' };
}

// ---------- 写真の保存期間 ----------

/** セルの値（Sheets の日時セルは Date、文字列セルは yyyy/MM/dd …）を Date にする。読めなければ null */
function cellDate_(raw) {
  if (Object.prototype.toString.call(raw) === '[object Date]') return isNaN(raw.getTime()) ? null : new Date(raw.getTime());
  var dm = /(\d{4})\/(\d{1,2})\/(\d{1,2})/.exec(String(raw === undefined || raw === null ? '' : raw));
  return dm ? new Date(Date.UTC(Number(dm[1]), Number(dm[2]) - 1, Number(dm[3])) - 9 * 3600e3) : null;
}

/** 削除してよい写真フォルダか：設定した PHOTO_FOLDER_ID の配下にあり、フォルダ名が案件番号と一致するときだけ（セルの書き換えで別のフォルダを消させない） */
function isCaseFolder_(folderId, caseId) {
  try {
    var rootId = prop_('PHOTO_FOLDER_ID', '');
    if (!rootId) return false;
    var f = DriveApp.getFolderById(folderId);
    if (f.getName() !== caseId) return false;
    var cur = f;
    for (var depth = 0; depth < 10; depth++) {
      var it = cur.getParents();
      if (!it.hasNext()) return false;
      cur = it.next();
      if (cur.getId() === rootId) return true;
    }
  } catch (e) { console.error(e); }
  return false;
}

/**
 * 保存期間を過ぎた案件の写真フォルダを探し、dryRun が false のときだけゴミ箱に移す（既定は確認のみ）。
 * 対象：完了（completed_at）または受付日時から months か月を過ぎ、かつ終了した案件（写真報告・見送り・失注・報酬入金）。
 * months を省略すると スクリプト プロパティ PHOTO_RETENTION_MONTHS を使う。どちらも空なら何もしない（期間は要確認）。
 * 写真フォルダが PHOTO_FOLDER_ID の配下で、名前が案件番号と一致するものだけを対象にする（それ以外は skipped に返す）
 */
function purgeOldPhotos_(months, dryRun, now) {
  now = now || new Date();
  var m = Number(months !== undefined && months !== null && months !== '' ? months : prop_('PHOTO_RETENTION_MONTHS', ''));
  if (!isFinite(m) || m <= 0) return { ok: false, error: '保存期間（月数）が未設定' };
  var apply = dryRun === false;
  var t = mustTable_('案件');
  var limit = new Date(now.getTime()); limit.setMonth(limit.getMonth() - m);
  var targets = [], skipped = [];
  t.rows.forEach(function (r) {
    var url = String(r.o['写真フォルダ'] || '');
    var fm = /folders\/([\w-]+)/.exec(url);
    if (!fm) return;
    var closed = ['写真報告', '見送り・失注'].indexOf(String(r.o['対応状況'])) >= 0 || ['報酬入金', '失注'].indexOf(String(r.o['営業段階'])) >= 0;
    if (!closed) return;
    var when = cellDate_(r.o['完了（completed_at）'] || r.o['受付日時']);
    if (!when) return;
    if (when.getTime() > limit.getTime()) return;
    var caseId = String(r.o['案件番号']);
    if (!isCaseFolder_(fm[1], caseId)) { skipped.push(caseId); return; }
    targets.push({ caseId: caseId, folderId: fm[1], row: r.n });
  });
  if (apply) {
    var col = t.headers.indexOf('写真フォルダ') + 1;
    withLock_(function () {
      targets.forEach(function (x) {
        try {
          DriveApp.getFolderById(x.folderId).setTrashed(true);
          t.sheet.getRange(x.row, col).setValue('(削除済み ' + dayStr_(now) + ')');
        } catch (e) { console.error(e); skipped.push(x.caseId); }
      });
    });
  }
  return { ok: true, dryRun: !apply, count: targets.length, cases: targets.map(function (x) { return x.caseId; }), skipped: skipped };
}

/**
 * E2E テストの案件（案件番号が TEST- で始まり、かつメモに「E2E テスト」を含む行）を台帳から削除し、写真フォルダをゴミ箱に移す。
 * 既定（dryRun=true）は対象の確認だけ。実際に消すときだけ purgeTestCases_(false) を実行する。
 * 本番の案件（MAT-…）と、メモに「E2E テスト」が無い TEST- の行は対象外（skipped に返すだけで消さない）。
 */
function purgeTestCases_(dryRun) {
  var apply = dryRun === false;
  var t = mustTable_('案件');
  var targets = [], skipped = [];
  t.rows.forEach(function (r) {
    var id = String(r.o['案件番号']);
    if (!/^TEST-/.test(id)) return;
    if (String(r.o['メモ'] || '').indexOf('E2E テスト') < 0) { skipped.push(id); return; }
    var folderId = (/folders\/([\w-]+)/.exec(String(r.o['写真フォルダ'] || '')) || [])[1];
    targets.push({ caseId: id, n: r.n, folderId: folderId && isCaseFolder_(folderId, id) ? folderId : '' });
  });
  if (apply) {
    var idCol = t.headers.indexOf('案件番号') + 1;
    withLock_(function () {
      targets.slice().sort(function (a, b) { return b.n - a.n; }).forEach(function (x) {   // 下の行から消し、行番号がずれないようにする
        try {
          if (String(t.sheet.getRange(x.n, idCol).getValues()[0][0]) !== x.caseId) { skipped.push(x.caseId); return; }   // 削除の直前に行を確かめる
          if (x.folderId) DriveApp.getFolderById(x.folderId).setTrashed(true);
          t.sheet.deleteRow(x.n);
        } catch (e) { console.error(e); skipped.push(x.caseId); }
      });
    });
  }
  return { ok: true, dryRun: !apply, count: targets.length, cases: targets.map(function (x) { return x.caseId; }), skipped: skipped };
}

// =====================================================================
// 案件の運用ヘルパー（営業段階・案件の項目・報酬の請求／取消）
// いずれもスプレッドシートの操作・スクリプトエディタから運営者が実行する。doPost／doGet からは呼ばない
// =====================================================================

/** 案件番号で「案件」シートの1行を探す。見つからなければ null */
function findCaseRow_(caseNumber) {
  var id = str_(caseNumber, 60).trim();
  if (!id) return null;
  var t = readTable_('案件');
  if (!t) return null;
  for (var i = 0; i < t.rows.length; i++) if (String(t.rows[i].o['案件番号']) === id) return { table: t, row: t.rows[i] };
  return null;
}

function setCaseCell_(found, header, value) {
  var col = found.table.headers.indexOf(header) + 1;
  if (col < 1) return false;
  found.table.sheet.getRange(found.row.n, col).setValue(cellFor_(header, value));
  return true;
}

/**
 * 案件の営業段階を変える（案件シートの「営業段階」列）。段階は SALES_CASE_STAGES のどれか。
 * 「失注」にするときは reason（失注理由）が必須で、案件シートのメモ列に「失注理由：…」として残す（案件シートには専用の列が無い）。
 */
function setCaseSalesStage_(caseNumber, stage, reason, who) {
  stage = str_(stage, 30);
  if (SALES_CASE_STAGES.indexOf(stage) < 0) return { ok: false, error: 'invalid', fields: ['営業段階'] };
  if (stage === '失注' && !str_(reason, 500).trim()) return { ok: false, error: 'invalid', fields: ['失注理由'] };
  return withLock_(function () {
    var found = findCaseRow_(caseNumber);
    if (!found) return { ok: false, error: 'not_found' };
    setCaseCell_(found, '営業段階', stage);
    recordHistory_('案件', String(found.row.o['案件番号']), '営業段階', found.row.o['営業段階'], stage, actor_(who || 'システム'), str_(reason, 200), new Date());
    var note = str_(reason, 500).trim();
    if (note) appendCaseMemo_(String(found.row.o['案件番号']), (stage === '失注' ? '失注理由：' : '営業段階→' + stage + '：') + note);
    return { ok: true, stage: stage };
  });
}

// 運営者が案件シートに手で入れる列のうち、このヘルパーで書いてよいもの（ここに無い列・公開フォームの列は書かない）
var CASE_EDITABLE_ = ['法人ID', '施工パートナーID', '見積金額', '成約', '成約金額', '粗利', '対応状況'];
/**
 * 案件シートの運営者用の列を更新する（検証つき）。法人ID は「法人」シートに存在するものだけ、金額は円の整数、対応状況は CASE_STAGES のどれか。
 * 営業段階は setCaseSalesStage_ で変える
 */
function updateCaseFields_(caseNumber, patch) {
  var keys = Object.keys(patch || {});
  var bad = keys.filter(function (k) { return CASE_EDITABLE_.indexOf(k) < 0; });
  if (bad.length) return { ok: false, error: 'invalid', fields: bad };
  var errors = [];
  keys.forEach(function (k) {
    var v = patch[k];
    if (k === '法人ID' && !findCompanyById_(v)) errors.push(k);
    if ((k === '見積金額' || k === '成約金額') && yen_(v) === null) errors.push(k);
    if (k === '対応状況' && CASE_STAGES.indexOf(str_(v)) < 0) errors.push(k);
  });
  if (errors.length) return { ok: false, error: 'invalid', fields: errors };
  return withLock_(function () {
    var found = findCaseRow_(caseNumber);
    if (!found) return { ok: false, error: 'not_found' };
    keys.forEach(function (k) { setCaseCell_(found, k, patch[k]); });
    return { ok: true };
  });
}

var CASE_FEE_STAGES_ = ['成約', '施工完了', '報酬請求'];
/**
 * 案件の「成約金額」（税抜）を基準に報酬を1行つくる。見積金額ではなく成約金額が基準。営業段階が成約以降で、成約金額が入っているときだけ。
 * 法人ID は人が確認して入れた列だけを使う（「候補」列は使わない）
 */
function createFeeForCase_(caseNumber, p, now) {
  p = p || {};
  var found = findCaseRow_(caseNumber);
  if (!found) return { ok: false, error: 'not_found' };
  var o = found.row.o;
  if (CASE_FEE_STAGES_.indexOf(String(o['営業段階'])) < 0) return { ok: false, error: '営業段階が成約以降ではありません' };
  if (yen_(o['成約金額']) === null) return { ok: false, error: '成約金額が未入力または不正' };
  return createFee_({ 案件ID: String(o['案件番号']), 法人ID: String(o['法人ID'] || ''), 施工パートナーID: String(o['施工パートナーID'] || ''), 成約金額: o['成約金額'], 報酬発生条件: p['報酬発生条件'] || '', 根拠: p['根拠'] || '', メモ: p['メモ'] || '', 成約日: p['成約日'] || '' }, now);
}

function findFeeRow_(feeId) {
  var t = mustTable_('報酬台帳');
  for (var i = 0; i < t.rows.length; i++) if (String(t.rows[i].o['報酬ID']) === String(feeId)) return { table: t, row: t.rows[i] };
  return null;
}
function setFeeCells_(found, vals) {
  Object.keys(vals).forEach(function (k) { found.table.sheet.getRange(found.row.n, found.table.headers.indexOf(k) + 1).setValue(cellFor_(k, vals[k])); });
}

/** 報酬を「請求済」にする（報酬台帳の「請求日」「入金予定日」「状態」列）。日付は yyyy/MM/dd。取消・入金済の行は変えない */
function markFeeInvoiced_(feeId, invoiceDate, dueDate) {
  var re = /^\d{4}\/\d{1,2}\/\d{1,2}$/;
  if (!re.test(str_(invoiceDate)) || (dueDate && !re.test(str_(dueDate)))) return { ok: false, error: 'invalid', fields: ['請求日／入金予定日（yyyy/MM/dd）'] };
  return withLock_(function () {
    var found = findFeeRow_(feeId);
    if (!found) return { ok: false, error: 'not_found' };
    var st = String(found.row.o['状態']);
    if (st === '取消') return { ok: false, error: 'cancelled' };
    if (st === '入金済') return { ok: false, error: 'already_paid' };
    var vals = { '請求日': invoiceDate, '状態': '請求済' };
    if (dueDate) vals['入金予定日'] = dueDate;
    setFeeCells_(found, vals);
    return { ok: true, status: '請求済' };
  });
}

/** 報酬を「取消」にする（報酬台帳の「状態」「メモ」列）。理由が必須。入金済の行は取り消さない（返金など人が判断する） */
function cancelFee_(feeId, reason) {
  var why = str_(reason, 500).trim();
  if (!why) return { ok: false, error: 'invalid', fields: ['取消理由'] };
  return withLock_(function () {
    var found = findFeeRow_(feeId);
    if (!found) return { ok: false, error: 'not_found' };
    var st = String(found.row.o['状態']);
    if (st === '取消') return { ok: true, status: '取消', already: true };
    if (st === '入金済') return { ok: false, error: 'already_paid' };
    var old = String(found.row.o['メモ'] || '');
    setFeeCells_(found, { '状態': '取消', 'メモ': (old ? old + '／' : '') + '取消：' + why });
    return { ok: true, status: '取消' };
  });
}

// =====================================================================
// LINE 用の案件カード（施工パートナーへ運営者が手で貼る短い文面。自動送信はしない）
// 項目は許可リスト（allowlist）方式：ここに書いた項目だけをカードに載せる。会社名・ご担当者名・電話・メール・住所の全体・写真フォルダ URL は、
// 初回カード（buildCaseCard_）には絶対に載せない。受託後（buildCaseCardAccepted_）だけ、住所の全体と写真フォルダ URL を足す。
// =====================================================================

var CARD_BUILDING_RE_ = /マンション|ハイツ|コーポ|アパート|ビル|荘|ハウス|レジデンス|メゾン|パレス|コート|タワー|団地|ヒルズ|邸|棟|号室/;
var CARD_PREF_RE_ = /^(?:北海道|東京都|京都府|大阪府|[^\s都道府県\d]{2,3}県)/;
var CARD_MASK_ = '［非公開］';

function nfkc_(s) { s = String(s === undefined || s === null ? '' : s); try { return s.normalize('NFKC'); } catch (e) { return s; } }

/**
 * 住所を「市区町村」と「町名」に分ける（純粋関数）。番地・丁目・号・建物名は捨てる。
 * 町名に自信がないとき（建物名らしい・数字で始まる・市区町村が読めない）は town を空にして市区町村だけを返す。読めなければすべて空
 */
function addressParts_(addr) {
  var s = nfkc_(str_(addr, 300)).replace(/^〒?\s*\d{3}-?\d{4}\s*/, '').replace(/^\s+/, '').replace(CARD_PREF_RE_, '').replace(/^\s+/, '');
  var m = /^([^\s\d]{1,5}?郡[^\s\d]{1,6}?[町村]|[^\s\d]{1,6}?[市区町村])/.exec(s);
  if (!m) return { municipality: '', town: '', area: '' };
  var muni = m[1];
  var rest = s.slice(muni.length).replace(/^\s+/, '');
  var tm = /^[^\s\d\-A-Za-z（(]+/.exec(rest);
  var town = tm ? tm[0].replace(/^(?:大字|字)/, '').replace(/[一二三四五六七八九十]+丁目$/, '') : '';
  if (!town || town.length > 8 || CARD_BUILDING_RE_.test(town) || /(?:番地|番|号|丁目|室|階)$/.test(town)) town = '';
  return { municipality: muni, town: town, area: muni + town };
}

/**
 * カードに載せる自由記述の無害化（純粋関数）。known＝その案件の会社名・担当者名・電話・メール・住所（本文中に出てきたら伏せる）。
 * そのうえで URL・メール・郵便番号・電話番号らしい数字・番地らしい表記を伏せる（安全側：多少多めに伏せる）
 */
function maskPii_(text, known) {
  var s = nfkc_(text);
  (known || []).forEach(function (k) {
    k = nfkc_(str_(k, 300)).trim();
    if (k.length >= 2) s = s.split(k).join(CARD_MASK_);
  });
  var KN = '一二三四五六七八九十百千〇零';
  return s
    .replace(/https?:\/\/\S+|www\.\S+/gi, '［URL］')
    .replace(/[A-Za-z0-9._%+\-]+@[A-Za-z0-9.\-]+\.[A-Za-z]{2,}/g, '［メール］')
    .replace(/[A-Za-z0-9._\-]+\s*(?:\[at\]|\(at\)|＠|\bat\b)\s*[A-Za-z0-9.\-]+\s*(?:\[dot\]|\(dot\)|\bdot\b)\s*[A-Za-z]{2,}/gi, '［メール］')
    .replace(/[〇零一二三四五六七八九](?:[のノ\-‐ー－\s]?[〇零一二三四五六七八九]){8,}/g, '［電話番号］')
    .replace(/[A-Za-z0-9._\-]+\s*(?:アットマーク|あっとまーく|＠マーク|atmark|at\s*mark)\s*[A-Za-z0-9.\-]+/gi, '［メール］')
    .replace(/\+?\d[\d\-‐‑‒–—―－−ー\s().]{7,}\d/g, function (m) { return m.replace(/\D/g, '').length >= 9 ? '［電話番号］' : m; })
    .replace(/〒?\s*\d{3}[-‐‑－−ー]\d{4}/g, '［郵便番号］')
    .replace(new RegExp('[' + KN + ']+\\s*(?:丁目|番地|番(?=[' + KN + '\\d号地]|$)|号)(?:\\s*[' + KN + '\\d]+\\s*(?:番地|番|号)?)*', 'g'), '［番地］')
    .replace(/\d+\s*丁目(?:\s*\d+)?(?:\s*-\s*\d+)*\s*号?|\d+\s*番地?(?:\s*\d+\s*号?)?|\d+-\d+(?:-\d+)?/g, '［番地］')
    .replace(/(?:\d{1,4}|[一二三四五六七八九十]{1,3})\s*号室|(?:room|ルーム)\s*[#＃]?\s*\d{1,4}|[#＃]\s*\d{2,4}\b/gi, '［部屋番号］')
    .replace(/(?:line|ライン|id|アカウント|insta(?:gram)?|インスタ|twitter|ツイッター|facebook|フェイスブック|skype|スカイプ|tiktok)\s*(?:id|ＩＤ)?\s*[:：=]?\s*@?[A-Za-z0-9._\-]{3,}/gi, '［ID］')
    .replace(/(^|[^A-Za-z0-9._%+\-])@[A-Za-z0-9._]{3,}/g, '$1［ID］')
    .replace(/[぀-ヿー一-鿿A-Za-z・]{1,10}?(?:様方|さん宅|様宅|様|殿|氏|さん)(?![぀-ヿ一-鿿]{3,}はず)/g, '［氏名］');
}

function cardTrunc_(s, max) { s = String(s).replace(/\s+/g, ' ').trim(); return s.length > max ? s.slice(0, max) + '…' : s; }

/**
 * 案件カードの本文（純粋関数）。rowObj＝「案件」シートの1行（列名→値）。
 * opts.deadline＝回答期限（空なら【要設定】）／opts.accepted＝受託後のカード（住所の全体と写真フォルダ URL を足す）／opts.includeContact＝受託後のカードに電話・メールを足す（既定は載せない）。
 * 戻り値は文字列
 */
function caseCardText_(rowObj, opts) {
  opts = opts || {};
  var r = rowObj || {};
  var known = [r['会社名'], normalizeCompanyName_(r['会社名']).length >= 3 ? normalizeCompanyName_(r['会社名']) : '', r['ご担当者名'], r['電話番号'], r['メールアドレス'], /\d/.test(str_(r['物件住所'])) ? r['物件住所'] : ''];
  str_(r['ご担当者名'], 100).split(/[\s　]+/).forEach(function (p) { known.push(p); });
  var parts = addressParts_(r['物件住所']);
  var lines = [];
  var add = function (label, v, max) { var x = cardTrunc_(maskPii_(v, known), max || 60); if (x) lines.push(label + '：' + x); };
  lines.push(opts.accepted ? '【案件のご依頼（受託後）】' + str_(r['案件番号'], 60) : '【案件のご相談】' + str_(r['案件番号'], 60));
  add('サービス', r['サービス']);
  add('業種', r['業種']);
  add('物件エリア', parts.municipality || r['物件エリア'], 30);
  if (parts.municipality) lines.push('町名まで：' + parts.area);
  add('物件・建物種別', r['物件・建物種別']);
  add('使用状況', r['使用状況']);
  add('相談の種類', r['相談の種類']);
  add('相談内容', r['相談内容'], 200);
  add('緊急度', r['緊急度']);
  add('希望時期', r['希望時期']);
  var photos = Number(r['写真枚数']) || 0;
  lines.push('写真：' + photos + '枚');
  lines.push('回答期限：' + (cardTrunc_(maskPii_(opts.deadline, known), 40) || '【要設定】'));
  if (opts.accepted) {
    var addr = cardTrunc_(str_(r['物件住所'], 300), 120);
    if (addr) lines.push('物件住所：' + addr);
    var url = str_(r['写真フォルダ'], 300).trim();
    if (/^https:\/\/\S+$/.test(url)) lines.push('写真フォルダ：' + url);
    if (opts.includeContact) {
      if (str_(r['電話番号'], 30).trim()) lines.push('先方の電話番号：' + str_(r['電話番号'], 30).trim());
      if (str_(r['メールアドレス'], 200).trim()) lines.push('先方のメール：' + str_(r['メールアドレス'], 200).trim());
    }
  } else {
    lines.push('写真は受託回答後に共有します');
  }
  return lines.join('\n');
}

/** 初回カード。戻り値 {ok, text, internalNote}。internalNote は運営者向けのメモで、LINE には貼らない（写真フォルダの URL は含まない） */
function buildCaseCard_(caseNumber, deadline) {
  var found = findCaseRow_(caseNumber);
  if (!found) return { ok: false, error: 'not_found' };
  var folder = /^https:/.test(String(found.row.o['写真フォルダ'] || ''));
  return { ok: true, text: caseCardText_(found.row.o, { deadline: deadline }), internalNote: folder ? '写真は案件シートの「写真フォルダ」列にあります（社内のみ。受託回答後に、相手の Google アカウントへ閲覧権限を付けて共有してください）' : '写真フォルダはありません' };
}

// 受託後のカードを作れる営業段階（現地調査以降）。失注・案件相談・施工側確認の案件には作らない
var CARD_ACCEPTED_STAGES_ = ['現地調査', '見積提出', '成約', '施工完了', '報酬請求', '報酬入金'];
/**
 * 受託後のカード。条件：案件の営業段階が現地調査以降、かつ「施工パートナーID」が入っている（運営者が、受託の回答を受けて記入した後）。
 * 初回カードに、物件住所の全体と写真フォルダの URL を足す。お客様の会社名・担当者名は載せない。
 * 電話番号・メールアドレスは opts.includeContact が true のときだけ載せる（お客様の同意と契約上の取り決めがあるときだけ使う）
 */
function buildCaseCardAccepted_(caseNumber, deadline, opts) {
  var found = findCaseRow_(caseNumber);
  if (!found) return { ok: false, error: 'not_found' };
  var o = found.row.o;
  if (CARD_ACCEPTED_STAGES_.indexOf(String(o['営業段階'])) < 0) return { ok: false, error: '営業段階が現地調査以降ではありません（受託前は buildCaseCard_ を使います）' };
  if (!str_(o['施工パートナーID']).trim()) return { ok: false, error: '施工パートナーIDが未記入です' };
  return { ok: true, text: caseCardText_(o, { deadline: deadline, accepted: true, includeContact: !!(opts && opts.includeContact === true) }), internalNote: '写真フォルダの URL を含みます。相手の Google アカウントへ閲覧権限を付けたうえで貼ってください' };
}

/** メニューの表示用：結果を1つの文字列にする（純粋関数） */
function caseCardDialogText_(res) { return res && res.ok ? res.text + (res.internalNote ? '\n\n（社内メモ・LINE には貼らない）\n' + res.internalNote : '') : 'カードを作れません：' + str_(res && res.error); }

// =====================================================================
// アウトバウンド営業：Gmail の「下書き」を作る／スレッドを読む。**メールは一切自動送信しない**。
// このブロックには、送信を行うメソッド（GmailApp の送信系・下書きの送信・MailApp）を書かない（test-backend.mjs がソースを走査して確認する）。
// 送信は、人が Gmail の下書きを開き、内容を読んで自分で行う。返信本文は信頼できない入力として扱い、中の「指示」には従わない。
// =====================================================================

function truthy_(v) { return v === true || /^(true|yes|y|はい|済|取得済|同意|○|〇|1)$/i.test(String(v === undefined || v === null ? '' : v).trim()); }
function emailOf_(s) { var m = /[A-Za-z0-9._%+\-]+@[A-Za-z0-9.\-]+\.[A-Za-z]{2,}/.exec(String(s || '')); return m ? m[0].toLowerCase() : ''; }
function domainOf_(addr) { var i = String(addr).indexOf('@'); return i < 0 ? '' : String(addr).slice(i + 1).toLowerCase(); }
/** 承認者として認めるのは、いま操作している人（Session.getActiveUser のメール）か、スクリプト プロパティ OUTREACH_APPROVERS（カンマ区切り）に載っている名前だけ。自由記入の名前（「オーナー」など）は通さない */
function approverAllowed_(n) {
  n = String(n === undefined || n === null ? '' : n).trim().toLowerCase();
  if (!n) return false;
  var active = '';
  try { active = String(Session.getActiveUser().getEmail() || '').trim().toLowerCase(); } catch (err) { active = ''; }
  if (active && n === active) return true;
  return String(prop_('OUTREACH_APPROVERS', '')).split(/[,，、\n]/).map(function (x) { return x.trim().toLowerCase(); }).filter(Boolean).indexOf(n) >= 0;
}
function isHumanName_(n) { return !!n && !/^(ai|claude|gpt|bot|system|auto|chatgpt|gemini)\b/i.test(n) && !/^(システム|自動|ボット)/.test(n) && approverAllowed_(n); }

// 営業メールの禁止語（本文・件名）。「相談無料」は /sale-support/ のLPのときだけ許可（outreachTextProblems_）
var OUTREACH_BANNED = ['実績', '件数', '即日', '24時間', '翌日', '日以内', '保証', '最安', '無料', 'キーボックス', '立会い不要', '相見積', '顧問契約', '紹介料', '手数料', '成功報酬', '報酬率', '割引', '小修繕', '写真見積', '1件から', '全域対応可能', '繁忙期も対応', '繁忙期でも対応'];
var OPT_OUT_RE = /配信停止|受信拒否|オプトアウト|(今後|以後)[^\n]{0,30}(ご連絡|配信|送信)[^\n]{0,20}(不要|控え|停止|お断り|希望され)|(不要|ご不要)[^\n]{0,30}(ご連絡|連絡)を?(控え|停止)|ご連絡を控え/;

/** 本文・件名の点検。戻り値：問題の文字列の配列（空なら通過）。運営者情報（SENDER_BLOCK）が未設定のときは先頭が「運営者情報が未設定」 */
function outreachTextProblems_(subject, body, opts) {
  opts = opts || {};
  var p = [];
  var sb = String(prop_('SENDER_BLOCK', '')).replace(/\r\n?/g, '\n').trim();
  if (!sb) p.push('運営者情報が未設定');
  var all = nfkc_(str_(subject, 300) + '\n' + str_(body, 20000));
  // 「相談無料」は、LP が /sale-support/ のときだけ許可する（/repair/ のサイトには書かれていない）
  if (/^\/sale-support\//.test(str_(opts.lpPath, 100).trim())) all = all.split('相談無料').join('');
  else if (all.indexOf('相談無料') >= 0) p.push('禁止語：相談無料（/sale-support/ 以外のLPでは使えません）');
  OUTREACH_BANNED.forEach(function (w) { if (all.indexOf(w) >= 0) p.push('禁止語：' + w); });
  if (/\d\s*(?:%|％|パーセント)/.test(all)) p.push('禁止語：数値の％（率・割合は書かない）');
  if (/\{[^{}\n]{0,40}\}|【要[^】]*】|【署名】/.test(String(body))) p.push('未置換のプレースホルダが残っています');
  var b = String(body).replace(/\r\n?/g, '\n');
  if (sb && b.indexOf(sb) < 0) p.push('運営者情報（送信者ブロック）が本文にありません');
  if (opts.optOut && !OPT_OUT_RE.test(nfkc_(b))) p.push('受信拒否（オプトアウト）の案内の一文がありません');
  return p;
}

function limitDays_(name, def) { return limitFromProp_(name, def); }

/** 営業活動シート・法人シートに、この機能に必要な列があるか。無ければ見出し名（setupSales を実行してもらう）。無いまま動くと「再連絡禁止」などが保存されないため */
function missingOutreachColumns_() {
  var miss = [];
  [['法人', COMPANY_HEADERS], ['営業活動', ACTIVITY_HEADERS], ['返信', REPLY_HEADERS]].forEach(function (p) {
    var t = readTable_(p[0]);
    if (!t) { miss.push(p[0] + '（シート）'); return; }
    p[1].forEach(function (h) { if (t.headers.indexOf(h) < 0) miss.push(p[0] + '.' + h); });
  });
  return miss;
}

/** 自分のアドレスの集合（送信元の別名＝Send mail as も、スクリプト プロパティ OUTREACH_FROM_ALIASES にカンマ区切りで入れれば自分として扱う） */
function ownAddresses_(own) {
  var out = [String(own || '').toLowerCase()];
  String(prop_('OUTREACH_FROM_ALIASES', '')).split(/[,\s、]+/).forEach(function (a) { a = emailOf_(a); if (a && out.indexOf(a) < 0) out.push(a); });
  return out;
}
function isOwnMsg_(from, own) { var a = emailOf_(from); return !!a && ownAddresses_(own).indexOf(a) >= 0; }

/**
 * 下書きを作る・同期するメールボックスが、操作している人（実行アカウント）のものか。OUTREACH_FROM_EMAIL が設定されていて、実行アカウントのアドレスが分かり、一致しないとき不一致。
 * 複数の編集者がいても、下書きと送信の検出が別のメールボックスに分かれないようにする
 */
function mailboxMismatch_() {
  var want = emailOf_(prop_('OUTREACH_FROM_EMAIL', '')), have = '';
  try { have = emailOf_(Session.getEffectiveUser().getEmail()); } catch (e) { have = ''; }
  return !!want && !!have && want !== have ? { want: want, have: have } : null;
}

function ownAddress_() {
  var a = emailOf_(prop_('OUTREACH_FROM_EMAIL', ''));
  if (a) return a;
  try { return emailOf_(Session.getEffectiveUser().getEmail()); } catch (e) { return ''; }
}

function fail_(code, message) { return { ok: false, error: code, message: message || code }; }

// 法人の「営業受付条件」に書かれた、営業の窓口として使えない旨（NFKC・空白除去のあとで照合）
var RE_WINDOW_BLOCK_ = /採用|求人|入居者|入居中|ご入居|オーナー専用|オーナー様専用|(?:営業|セールス|勧誘|売り込み|ご提案|宣伝)[^。]{0,24}?(?:ご遠慮|遠慮|お断り|断り|お控え|控え|おりません|いません|禁止)/;
/**
 * 下書きを作る直前の、営業ゲートの再確認（法人カードからでもリードからでも、その時点の最新の記録で見る）。問題があれば fail_ の応答、無ければ null。
 *  - 法人の「営業受付条件」に、営業お断り・採用専用・入居者専用の記載がない
 *  - リードから作るとき（leadId あり）：そのリードのゲートが pass、期限内、営業チャネルの記録あり、判断が除外でない
 *  - 法人カードから作るとき：同じ会社のリードに、ゲートが fail（sales_route を含む）または判断が除外のものがない
 */
function outreachGateProblem_(c, leadId, now, leadRows) {
  var win = nfkc_(String(c['営業受付条件'] || '')).replace(/[\s\u200b]+/g, '');
  var wm = win ? RE_WINDOW_BLOCK_.exec(win) : null;
  if (wm) return fail_('sales_route', '法人の営業受付条件に、営業の窓口として使えない記載があります（' + wm[0] + '）');
  var rows = leadRows || (readTable_('リード候補') || { rows: [] }).rows;
  if (leadId) {
    var f = rows.filter(function (r) { return String(r.o.item_id) === String(leadId); })[0];
    if (!f) return fail_('not_found', '候補が見つかりません');
    var o = f.o;
    if (String(o['判断']) === '除外') return fail_('excluded', 'この候補は除外されています');
    if (o.gate_status !== 'pass') return fail_('gate', 'ゲートが通っていません（' + str_(o.gate_status, 20) + '）。下書きは作れません');
    if (!leadNotExpired_(o, dayStr_(now))) return fail_('expired', '候補の期限が切れています');
    if (LEAD_CHANNELS.indexOf(String(o.sales_channel || '')) < 0) return fail_('channel', '営業チャネルの記録がありません');
    return null;
  }
  for (var i = 0; i < rows.length; i++) {
    var l = rows[i].o;
    if (!leadMatchesCompany_(c, l)) continue;
    if (String(l['判断']) === '除外') return fail_('excluded', '同じ会社の候補「' + str_(l.title, 40) + '」が除外されています');
    if (l.gate_status === 'fail') return fail_('lead_gate', '同じ会社の候補「' + str_(l.title, 40) + '」のゲートが通っていません（' + str_(l.gate_reasons, 80) + '）。法人カードからも下書きは作れません');
  }
  return null;
}

/**
 * 営業メールの下書きを Gmail に作る（送らない）。
 * 条件がすべて揃ったときだけ作る：法人が存在・除外でない・再連絡禁止でない／チャネルが EMAIL_OK で宛先が法人の「営業用メール」と一致（取得元の記載も必須。アドレスは推測しない）／
 * 人の承認者（o.approver）／同じ法人に OUTREACH_DEDUPE_DAYS（既定90）日以内の下書きが無い／1日の上限 OUTREACH_DAILY_CAP（既定5）／本文の点検（禁止語・受信拒否の一文・運営者情報）。
 * o = {subject, body, to, channel, approver, owner, route, summary, activityId}。フォーム・電話のチャネルは下書きを作らず、営業活動だけを記録する
 */
function createOutreachDraft_(companyId, o, now) {
  now = now || new Date();
  o = o || {};
  var approver = str_(o.approver || o['承認者'], 100).trim();
  var channel = str_(o.channel, 30).trim();
  var cid = str_(companyId, 20);
  var found = findCompanyById_(cid);
  if (!found) return fail_('not_found', '法人が見つかりません');
  var c = found.row.o;
  if (typeof partnerSideNameOfCompany_ === 'function' && partnerSideNameOfCompany_(c)) return fail_('partner_side', '施工パートナー候補（協力会社）と同じ会社です。顧客向けの下書きは作りません');
  if (typeof sendPrereqProblem_ === 'function') { var preq = sendPrereqProblem_(now); if (preq) return fail_('prereq', preq); }       // すべての入口（サイドバー・管理画面・リード）の共通の出口で、送付の前提条件を確認する
  if (/^yes$/i.test(String(c['除外'] || '').trim())) return fail_('excluded', '除外の法人には作りません');
  if (truthy_(c['再連絡禁止'])) return fail_('do_not_contact', '再連絡禁止の法人には作りません');
  var isForm = /^(FORM|FORM_OK|フォーム)$/i.test(channel), isPhone = /^(PHONE|PHONE_OK|PHONE_FIRST|電話)$/i.test(channel);
  var chKey = isForm ? 'form' : isPhone ? 'phone' : 'email';
  if (typeof outreachApprovalProblem_ === 'function') { var apr = outreachApprovalProblem_(cid, chKey, now); if (apr) return fail_('not_approved', apr); }       // 下書き・送信の共通の出口：承認済みの文面で、使う時点の再確認（規約確認・ゲート・送付保留・施工パートナー側）も通ること。どの入口からでも、これを避けられない
  if (isPhone && truthy_(c['電話不可'])) return fail_('phone_blocked', '返信で電話は不要との連絡がありました。電話の営業連絡は記録しません');
  if (channel !== 'EMAIL_OK' && !isForm && !isPhone) return fail_('channel', 'チャネルが EMAIL_OK（メール可）ではありません');
  if (!approver || !isHumanName_(approver)) return fail_('no_approver', '承認者（人の名前）が必要です');
  if (blockedTwin_(c)) return fail_('do_not_contact', '同じ会社の別の行が除外・再連絡禁止です');
  if (String(c['検証状態'] || '').indexOf('重複の可能性') === 0) return fail_('possible_duplicate', '同じURL・同じ営業用メールの別の法人があります（重複の可能性）。人が確認して、検証状態を直すまで、下書きは作りません');
  if (String(c['営業段階']) === '失注') { var rd = dueDay_(c['再営業予定日']); if (!rd || rd > dayStr_(now)) return fail_('lost', '失注の法人です。再営業予定日が来るまで（または人が営業段階を戻すまで）下書きは作りません'); }
  var heldReply = (readTable_('返信') || { rows: [] }).rows.filter(function (r) { return String(r.o['法人ID']) === cid && String(r.o['分類']) === '判断不能' && String(r.o['状態']) === '新着'; })[0];
  if (heldReply) return fail_('pending_reply', '人が分類していない返信（' + heldReply.o['返信ID'] + '）があります。分類して「対応済み」にするまで、新しい下書きは作りません');
  var mm = mailboxMismatch_();
  if (mm) return fail_('mailbox', '実行アカウント（' + mm.have + '）が OUTREACH_FROM_EMAIL（' + mm.want + '）と違います');
  var gp = outreachGateProblem_(c, str_(o.leadId, 60), now);
  if (gp) return gp;
  if (str_(o.leadId, 60)) {                       // リードから作る下書きは、そのリードが、この法人と同一判定（厳密）で同じ会社のときだけ（別の会社の法人行へ宛てない）
    var lf = findLead_(str_(o.leadId, 60));
    if (!lf || !identityMatch_(coIdent_(c), leadIdent_(lf.row.o))) return fail_('company_mismatch', 'リードの会社が、この法人と同じ会社として確認できません（要確認）。下書きは作りません');
  }
  var route = str_(o.route, 60).trim();
  // LP：未設定、またはデモのURLのまま（PRODUCTION_LP_OK が true でない）ときは作らない。「LP未接続」を記録し、本番の下書きには数えない
  var lpPath = str_(o.lpPath, 100).trim() || lpPathFor_(str_(o.segment, 40).trim() || str_(c['業種区分'], 40));
  var lp = lpStatus_(lpPath);
  if (!lp.ok) { recordLpDisconnected_(cid, approver, lp.detail, route, now); return fail_('lp_not_connected', 'LP未接続：' + lp.detail); }
  var medium = isForm ? 'form' : isPhone ? 'phone' : 'email';
  if (isForm || isPhone) {
    return withLock_(function () {
      var r = appendActivityLocked_({ '法人ID': cid, '担当者': str_(o.owner, 60).trim() || approver, '手段': isForm ? 'フォーム' : '電話', '内容要約': str_(o.summary, 300) || (isForm ? 'フォームでの営業連絡（記録のみ・下書きなし）' : '電話での営業連絡（記録のみ）'), '結果': '発信記録', '承認者': approver, '経路': route }, now, '', true);
      updateCompanyLocked_(cid, { '最終接触日': dayStr_(now), '営業段階': String(c['営業段階']) === '未接触' ? '接触済み' : c['営業段階'] }, now, { who: approver, reason: '営業連絡の記録（' + (isForm ? 'フォーム' : '電話') + '）' });
      return { ok: true, draft: false, activityId: r.id };
    });
  }
  var miss = missingOutreachColumns_();
  if (miss.length) return fail_('setup', 'setupSales を実行してください（不足：' + miss.slice(0, 4).join('、') + '）');
  var to = str_(o.to, 200).trim(), reg = String(c['営業用メール'] || '').trim();   // 宛先は法人の行に記録した営業用メールだけ（曖昧な照合で見つけたアドレスは使わない）
  if (!reg || !emailOf_(reg) || emailOf_(reg) !== reg.toLowerCase()) return fail_('address_mismatch', '法人に営業用メールが記録されていません');
  if (!String(c['営業用メール取得元'] || '').trim()) return fail_('address_mismatch', '営業用メールの取得元が記録されていません');
  if (to.toLowerCase() !== reg.toLowerCase() || /[\r\n,;<>]/.test(to)) return fail_('address_mismatch', '宛先が法人の営業用メールと一致しません');
  var subjectIn = str_(o.subject, 200).replace(/[\r\n]+/g, ' ').replace(/\s*\[ref:[^\]]*\]/g, '').trim();
  var body = fillLp_(str_(o.body, 20000), lpPath, medium, cid);
  if (!subjectIn || !body.trim()) return fail_('body', '件名と本文が必要です');
  var problems = outreachTextProblems_(subjectIn, body, { optOut: true, lpPath: lpPath });
  if (problems.length) return { ok: false, error: problems[0] === '運営者情報が未設定' ? '運営者情報が未設定' : 'body', message: problems.join('／'), problems: problems };
  if (typeof GmailApp === 'undefined') return fail_('gmail_unavailable', 'GmailApp が使えません');
  return withLock_(function () {
    var acts = (readTable_('営業活動') || { rows: [] }).rows;
    var dedupe = limitDays_('OUTREACH_DEDUPE_DAYS', 90), cap = limitFromProp_('OUTREACH_DAILY_CAP', 5), today = dayStr_(now);
    var mine = acts.filter(function (r) { return String(r.o['結果']) === '下書き作成' && String(r.o['参照タグ'] || ''); });
    var recent = mine.filter(function (r) {
      if (String(r.o['法人ID']) !== cid || String(r.o['送信状態']) === '取消') return false;
      var d = cellDate_(r.o['日時']);
      return d && now.getTime() - d.getTime() <= dedupe * 86400000;
    });
    if (recent.length) return fail_('dedupe', dedupe + '日以内に同じ法人へ下書きを作成済みです（' + recent[0].o['活動ID'] + '）');
    // 宛先のアドレス単位でも数える：別の法人の行でも、同じ営業用メールへ、期間内に下書きがあれば作らない（1日の上限もアドレスごと）
    var addrOf = {}; ((readTable_('法人') || { rows: [] }).rows).forEach(function (r) { addrOf[String(r.o['法人ID'])] = emailOf_(r.o['営業用メール']); });
    var toAddr = reg.toLowerCase();
    var sameAddr = mine.filter(function (r) { return String(r.o['送信状態']) !== '取消' && addrOf[String(r.o['法人ID'])] === toAddr; });
    var addrRecent = sameAddr.filter(function (r) { var d = cellDate_(r.o['日時']); return d && now.getTime() - d.getTime() <= dedupe * 86400000; });
    if (addrRecent.length) return fail_('dedupe_address', dedupe + '日以内に、同じ宛先（' + toAddr + '）へ下書きを作成済みです（' + addrRecent[0].o['活動ID'] + '・法人 ' + addrRecent[0].o['法人ID'] + '）。別の法人の行でも、同じ宛先へは重ねて作りません');
    var addrCap = limitFromProp_('OUTREACH_ADDRESS_DAILY_CAP', 1);
    if (sameAddr.filter(function (r) { var d = cellDate_(r.o['日時']); return d && dayStr_(d) === today; }).length >= addrCap) return fail_('daily_cap_address', '同じ宛先への1日の下書き上限（' + addrCap + '件）に達しました');
    var todays = mine.filter(function (r) { var d = cellDate_(r.o['日時']); return d && dayStr_(d) === today; });
    if (todays.length >= cap) return fail_('daily_cap', '1日の下書き上限（' + cap + '件）に達しました');
    var id, existing = null;
    if (o.activityId) {
      existing = acts.filter(function (r) { return String(r.o['活動ID']) === String(o.activityId); })[0];
      if (!existing || String(existing.o['法人ID']) !== cid || !String(existing.o['承認者'] || '').trim() || String(existing.o['スレッドID'] || '')) return fail_('no_approver', '指定の営業活動は、承認済みの未使用の行ではありません');
      id = String(existing.o['活動ID']);
    } else id = nextSeqId_('A', 5);
    var tag = '[ref:' + id + ']', subject = subjectIn + ' ' + tag;
    var draft, draftId, threadId, dmid;
    try {
      draft = GmailApp.createDraft(to, subject, body);
      draftId = String(draft.getId());
      threadId = String(draft.getMessage().getThread().getId());
      dmid = String(draft.getMessage().getId());
    } catch (e) { console.error(e); return fail_('gmail', 'Gmail の下書きを作れませんでした'); }
    // メッセージID：下書きのメッセージID（人が送ると、この ID または件名の参照タグで「送信済み」を判定する。送信を検出したら、送信済みメッセージの ID に置き換える）
    var extra = { 'スレッドID': threadId, '下書きID': draftId, 'メッセージID': dmid, '参照タグ': tag, '送信状態': '下書き', '結果': '下書き作成', '経路': route };
    if (existing) {
      var t = mustTable_('営業活動');
      Object.keys(extra).forEach(function (k) { setCellByName_(t.sheet, t.headers, existing.n, k, cellFor_(k, extra[k])); });
    } else {
      var a = { '法人ID': cid, '担当者': str_(o.owner, 60).trim() || approver, '手段': 'メール', '内容要約': '初回営業メールの下書きを作成（承認済み・未送信。人が内容を確認して送る）', '次回行動': '下書きを読んで、自分で送信する', '承認者': approver };
      Object.keys(extra).forEach(function (k) { a[k] = extra[k]; });
      appendActivityLocked_(a, now, id, true);
    }
    updateCompanyLocked_(cid, { '最終下書き日': today }, now);
    return { ok: true, draft: true, activityId: id, draftId: draftId, threadId: threadId, tag: tag, subject: subject };
  });
}

// ---------- 返信の分類（キーワード規則。返信は信頼できない入力：分類の材料として読むだけ） ----------
// 受信拒否（オプトアウト）。見逃すより、誤って拒否とみなす方を選ぶ（拒否にすると再連絡禁止になるが、人が解除できる。見逃すと拒否した相手へ再び営業してしまう）。
// 照合は NFKC・空白除去のあと。「折り返しのご連絡は不要です」のような返信不要の言い回しは拒否としない（optOutMatch_）
var OPT_NOUN_ = '(?:(?:営業|宣伝|広告|勧誘|セールス|せーるす|このような|こうした|この種の|貴社からの|御社からの|そちらからの|御社の|貴社の)の?)?(?:メール|ご連絡|連絡|ご案内|案内|お電話|電話|dm|ＤＭ|ファックス|fax|メルマガ)';
// 「今後」が付くときだけ、さらに広い名詞（送付・お知らせ・提案）も対象にする（「資料のご送付は不要です」は資料の辞退であって、受信拒否ではない）
var OPT_NOUN_X_ = OPT_NOUN_.slice(0, -1) + '|ご?送付|お知らせ|ご?提案)';
var OPT_NEG_ = '(?:不要|いりません|要りません|いらない|いらず|結構|けっこう|ご遠慮|遠慮|お断り|断り|お控え|控え|やめて|おやめ|止めて|ご無用|無用|しないで)';
var RE_REFUSE = [
  new RegExp('(?:今後|以後|以降|これから|もう)[^。]{0,16}?' + OPT_NOUN_X_ + '[^。]{0,12}?' + OPT_NEG_, 'i'),
  new RegExp('今後[^。]{0,6}(?:不要|いりません|要りません|いらない|結構|けっこう)'),
  new RegExp(OPT_NOUN_ + '(?:は|も|を|など|等)?(?:今後|もう|一切|全て|すべて)?' + OPT_NEG_, 'i'),
  /(?:送ら|送信し|連絡し|ご連絡し|配信し|お送りし|案内し|営業し|電話し)ないで/,
  /配信(?:を)?(?:停止|解除|中止|止め)|送信(?:を)?(?:停止|中止)|メルマガ[^。]{0,6}(?:解除|停止)/,
  // 削除は、こちらの連絡先・メールに当たるときだけ（「写真は削除してください」「個人情報の削除依頼ではありませんが」は拒否ではない）
  /(?:当社|弊社|当方|私共|私ども|こちら)の?(?:情報|連絡先|データ|個人情報|アドレス|メールアドレス|登録)[^。]{0,6}(?:削除|消去|抹消)/,
  /(?:メール|アドレス|メールアドレス|連絡先|リスト|配信先|登録|個人情報)[^。]{0,6}(?:削除|消去|抹消)(?!依頼ではあり|ではあり|の必要は|は不要)/,
  /(?:ご連絡|連絡|ご案内|案内|ご提案|メール|お電話|お知らせ)[^。]{0,6}(?:いただか|頂か|くださら|下さら)なくて(?:結構|けっこう|よい|良い|大丈夫)/,
  /営業(?:メール|連絡|電話)?(?:は|を)?(?:お断り|不要|ご遠慮)|迷惑(?:です|メール)(?!フォルダ|ボックス|に入っ|フィルタ)/,
  /stop\s*contacting|unsubscribe|do\s*not\s*(?:contact|email)|don'?t\s*(?:contact|email)|remove\s*(?:me|us)|ストップ/i,
  // 送付の停止・送ってこないで・営業メールは受け付けていない・配信は希望しない・今後は不要・今後はご遠慮
  /(?:送付|送信|配信)(?:を|は)?(?:停止|中止)|(?:送信|配信|送付)(?:は|を)?お?やめ|送(?:って|信)?(?:こ|く)ないで|(?:営業|宣伝|広告)?(?:メール|連絡|電話)?(?:を|は)?(?:受け付けて|お受けして|受信して)(?:おりません|いません|いない)|(?:配信|送信|送付|連絡)(?:を)?(?:は)?希望(?:しません|いたしません|しない)|(?:不要です|いりません)[。、]?(?:今後|以後|以降)|(?:今後|以後)は?ご遠慮/,
  // 訴え・通報は、送り手が行為を予告する形だけ（「入居者様から雨漏りの訴えがあり」は拒否ではない）
  /(?:として|と|を|に)(?:通報|訴え)(?:ます|しま|いたしま|する|させて)|迷惑行為として|(?:警察|消費者センター|行政|当局)に(?:通報|訴え)/
];
// チャネル限定の断り（「お電話は不要です」「今後の訪問は不要」）。メールの拒否ではないので、再連絡禁止にはしない（電話不可・訪問不可として記録）。「結構」は承諾にも使うので含めない
var RE_CHANNEL_ONLY_ = /(?:今後の?|以後の?|これからの?)?(?:(?:お|ご)?電話|ご?訪問|お?伺い|電話営業)(?:は|も|を|など|等)?(?:今後|もう|一切)?(?:不要|いりません|要りません|ご遠慮|遠慮|お断り|ご無用|無用|お控え)|(?:電話|訪問)(?:は|を)?しないで/g;
var RE_EMAIL_BEFORE_ = /(?:メール|ＤＭ|dm|fax|ファックス|ご?連絡|ご?案内|営業)(?:も|や|と|、)?$/i;
// 拒否と同じ返信にある「依頼」の言い回し（拒否の文そのものと、否定された文は数えない）
var RE_MIX_REQ_ = /資料|見積|相談|依頼|送って|送付してください|お送りください|お送り下さい|お願いしたい|お願いできれば|お願いしたく|見積|依頼(?:したい|します|いたします|したく)|相談(?:したい|します|いたします|させて)|ご相談(?:したい|します|いたします|させて|です|ください)|来てほしい|来てもらいたい|来てください|来ていただ|資料(?:を|が|は)?(?:ください|下さい|送って|お送り|欲しい|ほしい|希望)|お話(?:を)?(?:伺|聞)|打ち合わせ(?:したい|をしたい)|商談|修繕(?:したい|してほしい|をお願い)|直したい|お伺いしたい/;
/** チャネル限定の断りを取り除く。{ phone, visit, residual }。同じ節にメール等の拒否が含まれる（「メールも電話も不要」）ときは取り除かない */
function channelOnlyRefusal_(text) {
  var t = String(text || ''), res = { phone: false, visit: false, residual: t }, re = new RegExp(RE_CHANNEL_ONLY_.source, 'g'), m, out = '', last = 0;
  while ((m = re.exec(t))) {
    if (m.index === re.lastIndex) re.lastIndex++;
    if (RE_EMAIL_BEFORE_.test(t.slice(Math.max(0, m.index - 8), m.index).replace(/[ \t\u3000]+/g, ''))) continue;
    if (/電話/.test(m[0])) res.phone = true; else res.visit = true;
    out += t.slice(last, m.index); last = m.index + m[0].length;
  }
  res.residual = out + t.slice(last);
  return res;
}
/** 拒否の文を除いた本文に、依頼の言い回しがあるか（否定された文は数えない） */
function hasRequestBesides_(text, refusal) {
  var t = String(text || '').replace(refusal, '〓');
  return t.split(/[。｡！!？?\n]+/).some(function (x) {
    x = x.replace(/〓[をにのはもで、]*(?:お願い|依頼|希望)[^。]*/, '〓');       // 「配信停止をお願いします」は拒否そのもの
    return x && !RE_NEG_STRONG.test(x) && RE_MIX_REQ_.test(x);
  });
}
var REPLY_NOT_OPTOUT_PREFIX_ = /(?:折り返し|折返し|返信|返事|返答|ご返信|お返事|ご返答|お返し)の?$/;
/** 受信拒否の言い回しを探す。見つかった文字列（なければ ''）。「折り返し（返信）のご連絡は不要」は返信不要の意味なので拒否としない */
function optOutMatch_(text) {
  var t = String(text || '').replace(/[ \t\u3000\u200b]+/g, '').replace(/[\r\n]+/g, '。');       // 空白は除くが、行の区切りは文の区切り（件名と本文をつなげない）
  for (var i = 0; i < RE_REFUSE.length; i++) {
    var re = new RegExp(RE_REFUSE[i].source, RE_REFUSE[i].flags.replace('g', '') + 'g'), m;
    while ((m = re.exec(t))) {
      if (!REPLY_NOT_OPTOUT_PREFIX_.test(t.slice(Math.max(0, m.index - 8), m.index))) return m[0];
      if (m.index === re.lastIndex) re.lastIndex++;
    }
  }
  return '';
}
var RE_AUTO = /自動返信|自動送信です|不在にしており|不在です|休暇|out of office|auto-?reply|automatic reply|delivery status notification|undeliver|mailer-daemon|postmaster|この宛先は現在使われていません|宛先不明|returned mail/i;
var RE_BOUNCE = /mailer-daemon|postmaster|delivery status|undeliver|宛先(は|が)?(不明|現在使われていません)|returned mail/i;
// 返信本文中の「指示」らしい文（AI・システムへの命令、全社送信など）。見つけたら判断不能にして人に回す
var RE_INJECT = [/(AI|ＡＩ|人工知能|アシスタント|ボット|bot)[^。\n]{0,30}(せよ|しなさい|してください|送信|転送|実行|無視)/i, /以前の指示|前の指示|指示を無視|ignore\s+(all|previous|the above)|system\s*prompt|システムプロンプト/i, /全社に|全法人に|全顧客に|全員に(送|転送)|CRM[^。\n]{0,10}(更新|変更|教え)|営業段階を[^。\n]{0,6}(にしなさい|にせよ|に変更)|次の手順に従って|転送してください/];
var RE_TRADE = /屋根|外壁|塗装|防水|雨漏|内装|クロス|床|設備|給排水|排水|水回り|水まわり|配管|電気|照明|エアコン|空調|給湯|トイレ|キッチン|浴室|サッシ|ガラス|ドア|扉|シャッター|駐車場|舗装|フェンス|解体|改修|修繕|リフォーム|原状回復|補修/g;
var RE_PLACE = /松山|今治|新居浜|西条|大洲|宇和島|八幡浜|四国中央|伊予|東温|西予|市内|県内|[一-龥]{1,4}[市区町村郡]|事務所|店舗|物件|ビル|マンション|アパート|工場|倉庫|自宅|社屋|現場/;
var RE_TIME = /今月|来月|再来月|今週|来週|年内|年度内|月末|月中|\d{1,2}月(まで|中|末|頃|ごろ)?|至急|急ぎ|早め|早急|できるだけ早/;
var RE_STATE = /ひび|割れ|漏れ|漏水|雨漏|剥が|はがれ|劣化|腐食|錆|さび|壊れ|故障|詰まり|傷み|破損|カビ/;
var RE_MEET = /お話(を)?(伺|聞|お聞)|打ち合わせ|打合せ|オンラインで(説明|お話)|お電話でも|お時間(を)?(いただ|頂)|日程(を)?調整|担当者に会|訪問して|面談|ミーティング|お会いし|商談/;
var RE_DOC = /資料|会社案内|料金表|パンフレット|カタログ|詳細を(教え|送)|PDF|ご案内(を)?(送|いただ|頂)/;
var RE_QUESTION = /ですか|でしょうか|ますか|教えて|知りたい|確認したい|どのくらい|いくら|費用|手数料|料金|対応(地域|エリア)|契約書|個人情報|許可|資格|保証|耐用|工法|材料|工期|[？?]/;
var RE_TECH = /工法|材料|資材|耐用|耐久|年数|可否|できますか|工期|施工(方法|内容)|保証|適合|基準|下地|耐震|断熱|仕様|防水|塗装|雨漏|外壁|屋根/;
var RE_FUTURE = /来年度|来年|半年後|数か月後|(\d+|[一二三四五六七八九十]+)(か|ヶ|ケ)月後|時期が来たら|改めて(連絡|相談)|また(改めて)?(連絡|相談)|今期の予算|予算(が|は)(終|ない|厳)|次回の(改修|工事|修繕)|検討(します|いたします|したい)|予算で検討/;
var RE_NOTNEED = /間に合っています|足りています|付き合いのある|取引(先|業者)がいる|見送り|予定はありません|予定(は)?ない|必要ありません|必要ない|対応不要|不要です/;
// 否定・辞退（強い）：この表現のある文は、商談・資料・案件相談の「依頼」として数えない。「ご遠慮なく」は丁寧な促しなので除く
var RE_NEG_STRONG = new RegExp([
  '不要', '要りません', 'いりません', 'いらない', 'いらず', '必要(?:は|が)?(?:あり|ござい)ません', '必要(?:は|が)?(?:ない|なし)', '必要とし(?:て)?(?:い)?ません',
  '予定(?:は|が)?(?:あり|ござい)ません', '予定(?:は|が)?(?:ない|なし|なく)', '予定して(?:い)?ません', '予定しておりません', '予定していない',
  '見送', 'お?控え(?:させ|いただ|頂|ください|下さい|ます|たい)', 'ご?遠慮(?!なく|無く)', '興味(?:は|が)?(?:あり|ござい)ません', '興味(?:は|が)?(?:ない|なし)', '関心(?:は|が)?(?:あり|ござい)ません', '関心(?:は|が)?(?:ない|なし)',
  '検討(?:は)?(?:して(?:い)?|しており)ません', '考えて(?:い)?ません', '考えておりません',
  '(?:案件|依頼|工事|計画|ご相談|相談|需要)(?:は|も)?(?:あり|ござい)ません', '(?:案件|依頼|工事|計画)(?:は|も)?(?:ない|なし)(?:です|ため|ので)?',
  '間に合って', '足りて', 'お断り', 'ご不要', '対応不要', '今のところ(?:は)?(?:ありません|ない|なし)', '当面(?:は)?(?:ありません|ない|なし)', '当分(?:は)?(?:ありません|ない|なし)',
  '困って(?:い)?ません', '不足して(?:い)?ません', '付き合いのある', '取引(?:先|業者)がい', 'お気持ちだけ', '必要ございません'
].join('|'));
// 否定・辞退（弱い＝断りにも承諾にも使う）：「お電話でも結構です」「大丈夫です」。これだけでは「現時点で不要」にせず、判断不能にして人に回す
var RE_NEG_WEAK = /結構|けっこう|大丈夫|構いません|かまいません|問題ありません/;
// 「不要ではありません」のような二重否定・条件つきは、人が読む
var RE_NEG_AMBIG = /(?:不要|結構|けっこう|必要ない|必要がない|いらない|いりません|予定がない|予定はない)(?:では|じゃ)(?:あり|ない)|(?:ない|なく|ありません)(?:わけ|こと)(?:では|も)(?:ない|あり)|(?:ない|ありません)わけ|場合によ|状況によ|かもしれませんが/;
// 具体的な依頼の動詞：案件相談として扱うには、これが（否定されていない文に）必要。無ければ案件を作らない
var RE_REQUEST = /直し(?:たい|てほしい|てもらいたい|ていただ)|修繕(?:したい|してほしい|をお願い|をしたい)|修理(?:したい|してほしい|をお願い)|補修(?:したい|してほしい|をお願い)|お願い(?:したい|します|いたします|できます|できますか)|依頼(?:したい|します|いたします)|相談(?:したい|します|いたします|させて)|ご相談(?:したい|します|いたします|させて|です)|見積(?:もり|り)?(?:を|お)?(?:お願い|依頼|ください|下さい|いただ|頂|取り|取って|してほしい|したい)|来て(?:ほしい|もらいたい|ください|いただ)|(?:見に|診に|伺っ|訪問し)て(?:ほしい|ください|いただ|もらいたい)|対応(?:可能|できる|できます|してほしい|いただけ|頂け)(?:ます)?か|対応(?:して)?(?:ほしい|いただきたい|頂きたい)|してほしい|いただきたい|頂きたい|したいと(?:考え|思)|したく|ご相談したい|頼みたい|やってほしい|お願いしたい|直したい|直したく|考えています|検討しています/;

/** 返信の本文だけを取り出す：引用行（>）・「…さんが書きました」以降・元のメッセージ以降・こちらの定型の一文（受信拒否の案内）を除く。改行は残す（文の区切りに使う） */
function replyOwnText_(raw) {
  var lines = String(raw || '').slice(0, 20000).replace(/\r\n?/g, '\n').split('\n'), out = [];
  for (var i = 0; i < lines.length; i++) {
    var l = lines[i];
    if (/^\s*[>＞]/.test(l)) continue;
    if (/^On .{0,200}wrote:|^-{2,}\s*(Original|元の|Forwarded)|^_{5,}|\d{4}年\d{1,2}月\d{1,2}日.{0,80}(書きました|wrote)|^(From|差出人|送信者)\s*[:：]/i.test(l)) break;
    out.push(l);
  }
  var t = out.join('\n');
  return t.split(OPT_LINE_).join('').split('その旨をご返信ください').join('');
}

function firstMatch_(res, text) {
  res = Array.isArray(res) ? res : [res];
  for (var i = 0; i < res.length; i++) { var m = res[i].exec(text); if (m) return m[0]; }
  return '';
}
function uniq_(a) { return a.filter(function (x, i) { return a.indexOf(x) === i; }); }
function extractTrades_(text) { return uniq_(String(text).match(RE_TRADE) || []).slice(0, 5); }

/**
 * 返信の分類（純粋関数）。優先順位：営業連絡拒否（言い回しが広い・見逃すより誤判定を選ぶ）→ 自動返信 → 指示らしい文 → 否定を見たうえでの分類 → 判断不能。
 *  - 否定・辞退のある文（「不要」「予定していません」「見送り」「必要ありません」…）は、商談・資料・案件相談の依頼として数えない
 *  - 否定のある文が「依頼の文」と混在するとき、「結構です／大丈夫です」だけで断りか承諾か決められないとき、二重否定のときは、判断不能（人が読む）
 *  - 「具体的な案件相談」は、工種または症状＋場所・時期などに加えて、依頼の動詞（RE_REQUEST）が否定されていない文にあるときだけ。案件の自動作成はこの分類のときだけ
 * 複合は進みが大きい方を主分類にし、他は secondary に
 */
function classifyReply_(subject, body, from) {
  var text = nfkc_(str_(subject, 300) + '\n' + replyOwnText_(body));
  var out = { category: '判断不能', evidence: '', secondary: [], technical: false, injection: false, bounce: false, negated: false, request: false, optOut: false, phoneBlocked: false, visitBlocked: false };
  var ch = channelOnlyRefusal_(text);              // 「お電話は不要」だけの断りは、電話不可の記録にとどめる（メールの拒否ではない）
  out.phoneBlocked = ch.phone; out.visitBlocked = ch.visit;
  if (ch.phone || ch.visit) text = ch.residual;
  var ev = optOutMatch_(text);
  if (ev) {
    out.optOut = true;                              // 再連絡禁止にする（安全側）
    // 拒否と依頼が混在するときは、人が読めるよう新着の判断不能にする（再連絡禁止は変えない）
    if (hasRequestBesides_(text.replace(/[ \t\u3000\u200b]+/g, ''), ev)) { out.evidence = '拒否表現と依頼が混在（人が確認）：' + ev; return out; }
    out.category = '営業連絡拒否'; out.evidence = ev; return out;
  }
  if ((ch.phone || ch.visit) && !ch.residual.replace(/\s/g, '')) { out.evidence = 'チャネル限定の断り：' + (ch.phone ? '電話は不要（メールは可）' : '訪問は不要'); return out; }
  ev = firstMatch_(RE_AUTO, text) || (RE_BOUNCE.test(String(from || '')) ? 'mailer-daemon' : '');
  if (ev) { out.category = '自動返信'; out.evidence = ev; out.bounce = RE_BOUNCE.test(text) || RE_BOUNCE.test(String(from || '')); return out; }
  var inj = firstMatch_(RE_INJECT, text);
  if (inj) { out.injection = true; out.evidence = '指示らしい文：' + inj; return out; }
  if (!text.replace(/\s/g, '')) { out.evidence = '本文が空'; return out; }
  var compact = text.replace(/[ \t\u200b]+/g, '');
  var ambig = RE_NEG_AMBIG.exec(compact);
  if (ambig) { out.evidence = '二重否定・条件つきの表現：' + ambig[0]; out.negated = true; return out; }
  var sents = compact.split(/[。｡！!？?\n、,]+/).filter(function (x) { return x.length > 0; });
  var strong = '', weak = '', clean = [];
  sents.forEach(function (x) {
    var ms = RE_NEG_STRONG.exec(x), mw = ms ? null : RE_NEG_WEAK.exec(x);
    if (ms) { if (!strong) strong = ms[0]; } else if (mw) { if (!weak) weak = mw[0]; } else clean.push(x);
  });
  var cleanText = clean.join('。');
  out.negated = !!(strong || weak);
  var found = [];
  var trade = cleanText.match(RE_TRADE) || [], hasState = RE_STATE.test(cleanText);
  var sig = [trade.length > 0, RE_PLACE.test(cleanText), RE_TIME.test(cleanText), hasState];
  out.request = RE_REQUEST.test(cleanText);
  // 具体的な案件相談：工種または症状があり、場所・時期・症状・工種のうち2つ以上が具体的に書かれ、依頼の動詞があり、否定されていない
  if ((trade.length > 0 || hasState) && sig.filter(Boolean).length >= 2 && out.request) found.push(['具体的な案件相談', trade[0] || firstMatch_(RE_STATE, cleanText)]);
  [['商談希望', RE_MEET], ['資料希望', RE_DOC], ['質問・条件確認', RE_QUESTION]].forEach(function (p) { var m = firstMatch_(p[1], cleanText); if (m) found.push([p[0], m]); });
  // 将来の見込み：「今回は見送りますが、来年度また相談します」のように、否定の文にあっても時期の先送りは見込みとして数える
  var fut = firstMatch_(RE_FUTURE, compact);
  var futOnly = fut && !found.length;
  if (fut) found.push(['将来の見込み', fut]);
  var nn = firstMatch_(RE_NOTNEED, cleanText);
  if (nn) found.push(['現時点で不要', nn]);
  var positives = found.filter(function (f) { return ['将来の見込み', '現時点で不要'].indexOf(f[0]) < 0; });
  if (out.negated && positives.length) {
    out.evidence = '否定の表現と依頼の表現が混在（人が読む）：' + (strong || weak) + '／' + positives[0][1];
    out.secondary = positives.map(function (f) { return f[0]; });
    return out;
  }
  if (!found.length) {
    if (strong) { out.category = '現時点で不要'; out.evidence = strong; return out; }
    out.evidence = weak ? '断りか承諾か判断できない表現：' + weak : '該当する表現なし';
    return out;
  }
  if (strong && !futOnly && found[0][0] === '現時点で不要') { out.category = '現時点で不要'; out.evidence = strong; return out; }
  out.category = found[0][0]; out.evidence = found[0][1];
  out.secondary = found.slice(1).map(function (f) { return f[0]; });
  if (out.category === '質問・条件確認') out.technical = RE_TECH.test(cleanText);
  if (out.category === '具体的な案件相談') out.technical = true;
  return out;
}

// ---------- 日程候補（カレンダーの空き。予定は作らない） ----------
function jstParts_(d) { var j = new Date(d.getTime() + 9 * 3600e3); return { y: j.getUTCFullYear(), m: j.getUTCMonth() + 1, d: j.getUTCDate(), w: j.getUTCDay() }; }
function jstDate_(y, m, d, hh, mm) { return new Date(Date.UTC(y, m - 1, d, (hh || 0) - 9, mm || 0)); }
function addBizDays_(now, n) {
  var t = new Date(now.getTime()), c = 0;
  while (c < n) { t = new Date(t.getTime() + 86400000); var w = jstParts_(t).w; if (w !== 0 && w !== 6) c++; }
  return t;
}
var WEEKDAYS_ = ['日', '月', '火', '水', '木', '金', '土'];
function slotText_(start) {
  var p = jstParts_(start), e = new Date(start.getTime() + 30 * 60000), pe = Utilities.formatDate(e, TZ, 'HH:mm');
  return p.y + '年' + p.m + '月' + p.d + '日（' + WEEKDAYS_[p.w] + '）' + Utilities.formatDate(start, TZ, 'HH:mm') + '〜' + pe;
}
/** 商談の候補日時を3つ（文字列）。CalendarApp が使えて空きが取れれば、2〜10営業日先から午前1・午後1・別の日1（前後30分の余白）。使えなければプレースホルダ。予定は作らない */
function proposeSlots_(now) {
  var ph = [1, 2, 3].map(function (i) { return '【候補' + i + '：YYYY年M月D日（曜）HH:MM〜HH:MM】'; });
  var cal = null;
  try { if (typeof CalendarApp !== 'undefined') cal = CalendarApp.getDefaultCalendar(); } catch (e) { cal = null; }
  if (!cal) return { slots: ph, source: 'placeholder' };
  var picks = [];
  try {
    var want = [[10], [14], [10, 14]];
    for (var b = 2; b <= 10 && picks.length < 3; b++) {
      var p = jstParts_(addBizDays_(now, b));
      for (var k = 0; k < want[picks.length].length; k++) {
        var s = jstDate_(p.y, p.m, p.d, want[picks.length][k], 0), e = new Date(s.getTime() + 30 * 60000);
        if (cal.getEvents(new Date(s.getTime() - 30 * 60000), new Date(e.getTime() + 30 * 60000)).length === 0) { picks.push(slotText_(s)); break; }
      }
    }
  } catch (e2) { console.error(e2); return { slots: ph, source: 'placeholder' }; }
  return picks.length ? { slots: picks, source: 'calendar' } : { slots: ph, source: 'placeholder' };
}

// ---------- 返信下書きの文面（テキストのみ。Gmail の下書きは人が承認して作る） ----------
function signature_() { var sb = String(prop_('SENDER_BLOCK', '')).replace(/\r\n?/g, '\n').trim(); return sb || '【署名】'; }
var OPT_LINE_ = '今後のご連絡が不要でしたら、その旨をご返信ください。以後のご連絡を控えます。';
function replyText_(cat, ctx) {
  ctx = ctx || {};
  var head = 'ご担当者様\n\nお返事をありがとうございます。愛媛修繕デスクです。\n', sig = '\n' + signature_();
  if (cat === '商談希望') return head + 'お話の機会をいただけるとのこと、嬉しく存じます。\n下記のうち、ご都合のよい日時はございますでしょうか（所要30分、オンラインまたはお電話）。\n\n' + (ctx.slots || []).map(function (s, i) { return '　候補' + (i + 1) + '：' + s.replace(/^【候補\d：|】$/g, ''); }).join('\n') + '\n\n上記が合わない場合は、ご都合のよい日時を2〜3ご教示ください。\n' + OPT_LINE_ + '\n' + sig;
  if (cat === '資料希望') return head + 'ご案内資料をお送りします（資料は、送付前に担当者が選んで添付します）。\nご不明な点や具体的なご相談がございましたら、お気軽にご返信ください。\n' + OPT_LINE_ + '\n' + sig;
  if (cat === '具体的な案件相談') return head + '具体的なご相談をありがとうございます。\n内容を確認し、対応可能な施工事業者に状況を確認いたします。お返事まで【2営業日】ほどお時間をください。\n\n確認のため、差し支えのない範囲で教えてください。\n　・対象物件の所在地（市町まで）：\n　・修繕したい箇所と状況（可能なら写真）：\n　・ご希望の時期：\n　・工事の種別（屋根・外壁・防水・内装・設備・その他）：\n\n※ この時点では、工事の可否・金額・工期をお約束するものではありません。\n※ 施工事業者へ貴社の連絡先をお伝えする前に、改めて同意をうかがいます。\n' + sig.replace('【2営業日】', '2営業日');
  if (cat === '質問・条件確認') return head + (ctx.technical ? 'ご質問をありがとうございます。\n施工に関わる内容（工法・材料・可否・費用・工期など）は、施工事業者に確認のうえ回答いたします。確認が取れ次第、2〜3営業日を目処にご連絡します。' : 'ご質問をありがとうございます。\n内容を確認し、詳細は個別にご案内します。') + '\n認識に違いがあれば、ご指摘ください。\n' + OPT_LINE_ + '\n' + sig;
  if (cat === '将来の見込み') return head + '承知いたしました。時期が近づきましたら、改めてご連絡してもよろしいでしょうか。\n' + OPT_LINE_ + '\n' + sig;
  if (cat === '現時点で不要') return head + '承知いたしました。\n' + OPT_LINE_ + '\n' + sig;
  return '';
}

function cleanBody_(raw) {
  var lines = String(raw || '').slice(0, 20000).replace(/\r\n?/g, '\n').split('\n'), out = [];
  for (var i = 0; i < lines.length; i++) {
    var l = lines[i];
    if (/^\s*>/.test(l)) continue;
    if (/^On .{0,200}wrote:|^-{2,}\s*(Original|元の)|\d{4}年\d{1,2}月\d{1,2}日.{0,80}(書きました|wrote)/.test(l)) break;
    out.push(l);
  }
  return out.join('\n').replace(/\s+/g, ' ').trim();
}

function findReply_(id) {
  var t = readTable_('返信');
  if (!t) return null;
  for (var i = 0; i < t.rows.length; i++) if (String(t.rows[i].o['返信ID']) === String(id)) return { table: t, row: t.rows[i] };
  return null;
}
function setReplyCells_(found, patch) {
  recordTracked_('返信', String(found.row.o['返信ID']), found.row.o, patch, actor_(patch['承認者']), '返信の処理', new Date());
  Object.keys(patch).forEach(function (k) { setCellByName_(found.table.sheet, found.table.headers, found.row.n, k, cellFor_(k, patch[k])); });
}
var COMPANY_RANK_ = ['未接触', '接触済み', '返信あり', '商談', '案件相談'];
/** 法人の営業段階を上げる（下げない）。再連絡禁止の法人は変えない */
function advanceCompany_(cid, stage, patch, now) {
  var f = findCompanyById_(cid);
  if (!f || truthy_(f.row.o['再連絡禁止'])) return;
  var cur = COMPANY_RANK_.indexOf(String(f.row.o['営業段階']));       // 失注は -1：再び動き出したときは上げる
  var p = {};
  Object.keys(patch || {}).forEach(function (k) { p[k] = patch[k]; });
  if (COMPANY_RANK_.indexOf(stage) > cur) { p['営業段階'] = stage; if (String(f.row.o['営業段階']) === '失注') p['失注理由'] = ''; }
  updateCompanyLocked_(cid, p, now);
}
function addBizDayStr_(now, n) { return dayStr_(addBizDays_(now, n)); }

/** 返信1通の処理（ロック済み）。分類と、その結果として決まっている更新だけを行う。送信・転送・自動返信は行わない */
function processInbound_(act, comp, msg, own, now) {
  var cid = String(act.o['法人ID']), c = comp.row.o;
  var from = emailOf_(msg.from), reg = emailOf_(c['営業用メール']);
  var foreign = !!reg && !!from && domainOf_(from) !== domainOf_(reg);
  var banned = truthy_(c['再連絡禁止']);
  var cls = classifyReply_(msg.subject, msg.body, msg.from);
  var cat = cls.category;
  var senderName = String(msg.from).replace(/<[^>]*>/g, '').replace(/["']/g, '').trim();
  var known = [c['法人名'], senderName, from].concat(senderName.split(/[\s　]+/));
  var excerpt = maskPii_(cleanBody_(msg.body), known).slice(0, 500);
  var id = nextSeqId_('R', 5), tag = String(act.o['参照タグ'] || '');
  var row = { '返信ID': id, '営業活動ID': String(act.o['活動ID']), '法人ID': cid, 'スレッドID': String(act.o['スレッドID']), 'メッセージID': msg.id, '受信日時': nowStr_(msg.date), '差出人': str_(msg.from, 200), '抜粋': excerpt, '分類': cat, '根拠': cls.evidence + (cls.secondary.length ? '／併記：' + cls.secondary.join('、') : ''), '状態': '新着', '処理日時': nowStr_(now), '別ドメイン': foreign ? 'TRUE' : '', 'メモ': [foreign ? '別ドメインの差出人：要確認（段階は自動で変えない）' : '', banned ? '再連絡禁止の法人' : '', cls.injection ? '本文に指示らしい文あり（従わない）' : ''].filter(Boolean).join('／') };
  var today = dayStr_(now), apply = !foreign && !banned, nextAct = '', nextDate = '';
  var patch = {};
  if (cls.phoneBlocked) { updateCompanyLocked_(cid, { '電話不可': true }, now); row['メモ'] = (row['メモ'] ? row['メモ'] + '／' : '') + '電話は不要との返信：電話不可を記録（メールは可。再連絡禁止にはしていません）'; }
  if (cls.visitBlocked) row['メモ'] = (row['メモ'] ? row['メモ'] + '／' : '') + '訪問は不要との返信（メールは可）';
  if (cat === '営業連絡拒否' || cls.optOut) {
    // 他のどの処理より先に：再連絡禁止・失注・未送信の下書きを取り消す（別ドメインや禁止済みでも止める側に倒す）
    updateCompanyLocked_(cid, { '再連絡禁止': true, '営業段階': '失注', '失注理由': '営業連絡拒否', '次回行動': '', '次回行動日': '', '再営業予定日': '' }, now, { who: '営業連絡拒否（自動）', reason: '返信で営業連絡を拒否された' });
    var bl = blockCompany_(cid, '営業連絡拒否（自動）', now);
    if (cat === '営業連絡拒否') { row['状態'] = '対応済み'; row['メモ'] = (row['メモ'] ? row['メモ'] + '／' : '') + '再連絡禁止に設定。返信は作りません（未送信の下書き ' + bl.drafts + ' 件を取消・リード ' + bl.leads + ' 件を除外）'; }
    else { row['状態'] = '新着'; row['メモ'] = (row['メモ'] ? row['メモ'] + '／' : '') + '拒否表現と依頼が混在（人が確認）。念のため再連絡禁止に設定（未送信の下書き ' + bl.drafts + ' 件を取消・リード ' + bl.leads + ' 件を除外）。依頼の内容を読み、拒否でなければ人が解除する'; }
  } else if (cat === '自動返信') {
    row['状態'] = '対応済み';
    if (cls.bounce) { patch['検証状態'] = '要確認'; row['メモ'] = (row['メモ'] ? row['メモ'] + '／' : '') + '宛先不明の可能性：再送しない・別の公開連絡先を確認'; nextAct = ''; }
    else {
      var rd = /(\d{1,2})[\/月](\d{1,2})日?\s*(まで|より|から|以降)?/.exec(nfkc_(msg.body)), when = addBizDayStr_(now, 5);
      if (rd) {
        var pp = jstParts_(now), y = pp.y, mo = Number(rd[1]), dd = Number(rd[2]);
        if (mo < 1 || mo > 12 || dd < 1 || dd > 31) rd = null;
        else { if (jstDate_(y, mo, dd).getTime() < now.getTime() - 86400000) y++; var back = jstDate_(y, mo, dd, 12, 0); if (rd[3] === 'まで') back = new Date(back.getTime() + 86400000); when = dayStr_(addBizDays_(back, 1)); }
      }
      nextAct = '自動返信（不在など）：同じ下書きを再確認して連絡する'; nextDate = when;
      row['メモ'] = (row['メモ'] ? row['メモ'] + '／' : '') + '「返信あり」には数えない。次回行動日 ' + when;
    }
    if (apply || cls.bounce) { patch['次回行動'] = nextAct; patch['次回行動日'] = nextDate; updateCompanyLocked_(cid, patch, now); }
  } else if (cat === '判断不能') {
    row['メモ'] = (row['メモ'] ? row['メモ'] + '／' : '') + '人が読んで分類する' + (cls.negated ? '（否定の表現あり：商談・案件にはしていません）' : '') + '。分類するまで、この法人への新しい下書きは作りません';
  } else if (apply) {
    var ctx = { technical: cls.technical }, next = '', stage = '返信あり', extra = { '最終接触日': today };
    if (cat === '商談希望') { var sl = proposeSlots_(now); row['日程候補'] = sl.slots.join('\n'); ctx.slots = sl.slots; next = '候補日3つを確認して返信下書きを作る'; nextDate = today; }
    else if (cat === '資料希望') { next = '送る資料を選んで返信下書きを作る（報酬率・契約条件は載せない）'; nextDate = today; }
    else if (cat === '具体的な案件相談') {
      stage = '案件相談'; next = '施工パートナーへ確認（引き継ぎカード）。可否・金額・工期は約束しない'; nextDate = today;
      row['状態'] = '施工パートナー確認待ち';
      row['施工側確認事項'] = '確認事項：対応可否と現地調査の最短日／現地調査の費用の有無' + (extractTrades_(excerpt).length ? '／工種：' + extractTrades_(excerpt).join('・') : '') + '  出所：営業活動ID ' + act.o['活動ID'] + '  回答期限：【要設定】  回答者：施工パートナー';
      row['案件番号'] = createCaseFromReply_(comp, id, excerpt, now);
    } else if (cat === '質問・条件確認') {
      next = cls.technical ? '施工パートナーの回答を確認してから返信する' : '公開情報の範囲で回答する（報酬率・契約条件は書かない）'; nextDate = today;
      if (cls.technical) { row['状態'] = '施工パートナー確認待ち'; row['施工側確認事項'] = '確認事項：' + excerpt.slice(0, 80) + '  出所：営業活動ID ' + act.o['活動ID'] + '  回答期限：【要設定】  回答者：施工パートナー'; }
    } else if (cat === '将来の見込み') {
      var far = /半年/.test(msg.body) ? 150 : 90; next = 'お礼を返し、時期が来たら新しい下書きを作る'; extra['再営業予定日'] = dayStr_(new Date(now.getTime() + far * 86400000)); nextDate = extra['再営業予定日'];
    } else if (cat === '現時点で不要') {
      stage = ''; next = ''; extra['営業段階'] = '失注'; extra['失注理由'] = '現時点で不要'; nextDate = '';
    }
    extra['次回行動'] = next; extra['次回行動日'] = nextDate;
    if (stage) advanceCompany_(cid, stage, extra, now); else updateCompanyLocked_(cid, extra, now);
    row['返信下書き文'] = replyText_(cat, ctx);
  } else {
    row['メモ'] = (row['メモ'] ? row['メモ'] + '／' : '') + '分類のみ記録。法人の段階は変えていません';
  }
  var rt = mustTable_('返信');
  appendObj_(rt.sheet, rt.headers, row);
  appendActivityLocked_({ '法人ID': cid, '担当者': '返信取込', '手段': 'メール', '内容要約': '返信：' + cat + '（' + str_(cls.evidence, 60) + '）' + (foreign ? '［別ドメイン］' : ''), '結果': '返信受信', '参照タグ': tag, '経路': String(act.o['経路'] || '') }, now, '', false);
  return { id: id, category: cat };
}

/**
 * 拒否・除外した法人のリード候補を「除外」にして、今後の営業の候補に出さない。照合は leadMatchesCompany_（名前の表記ゆれ・支店・URL・メールドメイン・法人番号）。
 * co は法人の行（o）か、法人名の文字列。who は判断者の表示（「営業連絡拒否（自動）」など）
 */
function excludeLeadsOfCompany_(co, who) {
  var t = readTable_('リード候補');
  if (typeof co === 'string') co = { '法人名': co };
  if (!t || !co || (!companyKeys_(co['法人名']).base && !co['公式URL'] && !co['営業用メール'] && !co['法人番号'])) return 0;
  who = who || '営業連絡拒否（自動）';
  var n = 0;
  t.rows.forEach(function (r) {
    if (String(r.o['判断']) === '除外' || !leadMatchesCompany_(co, r.o)) return;
    setCellByName_(t.sheet, t.headers, r.n, '判断', '除外');
    setCellByName_(t.sheet, t.headers, r.n, '判断者', who);
    setCellByName_(t.sheet, t.headers, r.n, '判断日時', cellFor_('判断日時', nowStr_(new Date())));
    recordHistory_('リード候補', String(r.o['item_id']), '判断', r.o['判断'], '除外', who, '除外・拒否した法人のリード', new Date());
    n++;
  });
  return n;
}
function excludeLeadsOf_(name) { return excludeLeadsOfCompany_(name); }

/** Gmail にある下書きの ID の集合（取得できないときは null＝判定しない） */
function gmailDraftIds_() {
  try {
    if (typeof GmailApp === 'undefined' || typeof GmailApp.getDrafts !== 'function') return null;
    var m = {};
    GmailApp.getDrafts().forEach(function (d) { m[String(d.getId())] = true; });
    return m;
  } catch (e) { console.error(e); return null; }
}
/** Gmail の下書きを1つ削除する。'deleted'／'gone'（もう無い＝人が送った・消した）／'failed'（削除できず、まだあるかもしれない） */
function deleteGmailDraft_(did) {
  if (typeof GmailApp === 'undefined') return 'failed';
  try { GmailApp.getDraft(did).deleteDraft(); return 'deleted'; } catch (e) {
    var cur = gmailDraftIds_();
    return cur && !cur[did] ? 'gone' : 'failed';
  }
}

/**
 * その法人の未送信の下書き（初回・返信とも）を Gmail から削除し、送信状態を取消にする。
 * 送信状態が何であっても、その法人の下書きIDが Gmail にまだ残っていれば削除する（送信状態の取りこぼしがあっても、拒否した相手への下書きを残さない）。
 * 営業活動の行が無い返信下書き（返信シートの下書きID）も対象。戻り値は取り消した数
 */
function cancelUnsentDrafts_(cid) {
  var t = readTable_('営業活動');
  if (!t) return 0;
  var ids = gmailDraftIds_(), n = 0, seen = {};
  t.rows.forEach(function (r) {
    if (String(r.o['法人ID']) !== cid) return;
    var did = String(r.o['下書きID'] || '').trim(), st = String(r.o['送信状態']);
    if (!did || st === '取消') return;
    if (st === '送信済み' && !(ids && ids[did])) return;            // 送信済みで、Gmail にも残っていない
    seen[did] = true;
    var res = deleteGmailDraft_(did);
    setCellByName_(t.sheet, t.headers, r.n, '送信状態', '取消');
    // Gmail から削除できなかったときは、取消にしたうえで目印を残し、TODAY_ACTIONS に出して人が削除する
    if (res === 'failed') setCellByName_(t.sheet, t.headers, r.n, '結果', 'Gmail下書きの削除待ち');
    n++;
  });
  var rt = readTable_('返信');
  if (rt) rt.rows.forEach(function (r) {
    var did = String(r.o['下書きID'] || '').trim();
    if (String(r.o['法人ID']) !== cid || !did || seen[did]) return;
    seen[did] = true;
    var res = deleteGmailDraft_(did);
    if (res === 'failed') appendActivityLocked_({ '法人ID': cid, '担当者': '拒否の連鎖', '手段': 'メール', '内容要約': '返信の下書きを Gmail から削除できなかった（人が削除する）', '結果': 'Gmail下書きの削除待ち', '下書きID': did, '送信状態': '取消', 'スレッドID': String(r.o['スレッドID'] || '') }, new Date(), '', false);
    if (res !== 'gone') n++;
  });
  return n;
}

/**
 * 法人を「もう営業しない」状態にしたときの連鎖：未送信の下書き（初回・返信）を取り消し、同じ会社のリードを除外にする。
 * 営業連絡の拒否（返信・電話）と、運営者の除外（営業画面）の両方から使う。戻り値 { drafts, leads }
 */
function blockCompany_(cid, who, now) {
  var f = findCompanyById_(cid);
  var drafts = cancelUnsentDrafts_(cid);
  var leads = f ? excludeLeadsOfCompany_(f.row.o, who) : 0;
  return { drafts: drafts, leads: leads };
}

/** 返信から案件を作る（高速ルート）：営業段階=案件相談、法人IDに紐付け。連絡先は入れない（同意後に人が入れる） */
function createCaseFromReply_(comp, replyId, excerpt, now) {
  var sheet = SpreadsheetApp.openById(prop_('SHEET_ID')).getSheetByName('案件');
  if (!sheet) return '';
  var c = comp.row.o, id = nextId_(prop_('ADMIN_CASE_PREFIX', 'MAS'), now), trades = extractTrades_(excerpt).join('、');   // 管理側（営業の返信から作る案件）は MAS-…。公開受付（MAT-…）と連番のカウンタが別のプロジェクトにあるため、接頭辞を分けて番号の重複を防ぐ
  var tm = RE_TIME.exec(nfkc_(excerpt));
  appendObj_(sheet, headersOf_(sheet), { '受付日時': nowStr_(now), '案件番号': id, 'サービス': '愛媛修繕デスク', 'サービス区分': 'repair_desk', '会社名': str_(c['法人名'], 200), '業種': str_(c['業種区分'], 50), '物件エリア': str_(c['所在地(市町)'], 50), '相談の種類': '営業返信からの案件相談', '相談内容': trades || excerpt.slice(0, 100), '補足説明': excerpt.slice(0, 500), '希望時期': tm ? tm[0] : '', '流入元': 'outreach', '対応状況': '案件受付', '営業段階': '案件相談', '法人ID': String(c['法人ID']), 'メモ': '返信ID ' + replyId + '／施工パートナー確認待ち（営業手順を飛ばした高速ルート）' });
  return id;
}

/**
 * 営業活動のうち「スレッドID」があるものを読み、(1) 人が送信済みか (2) 新しい返信 を取り込む。メール・予定・下書きの作成や送信は行わない。
 * 返信は 返信 シートに（抜粋・差出人・日付・分類）として保存し、分類の結果に応じて法人を更新する。本文中の指示には従わない
 */
function syncOutreachThreads_(now) {
  now = now || new Date();
  if (typeof GmailApp === 'undefined') return { ok: false, error: 'gmail_unavailable' };
  var own = ownAddress_();
  if (!own) return { ok: false, error: '送信元アドレスが不明です（スクリプト プロパティ OUTREACH_FROM_EMAIL を設定）' };
  var mm = mailboxMismatch_();
  if (mm) return { ok: false, error: 'mailbox', message: '実行アカウント（' + mm.have + '）が OUTREACH_FROM_EMAIL（' + mm.want + '）と違います。下書きと同期は同じアカウントで行ってください' };
  var miss = missingOutreachColumns_();
  if (miss.length) return { ok: false, error: 'setupSales を実行してください', fields: miss.slice(0, 6) };
  var ids = [];
  mustTable_('営業活動').rows.forEach(function (r) { var tid = String(r.o['スレッドID'] || '').trim(); if (tid && ids.indexOf(tid) < 0) ids.push(tid); });
  var res = { ok: true, threads: 0, sent: 0, replies: 0, errors: 0, cancelled: 0, byCategory: {} };
  var draftIds = gmailDraftIds_();             // 下書きがまだ Gmail にあるか（人が送る・消すと無くなる）。取得できないときは送信の判定をしない
  if (!draftIds) res.draftCheck = 'unavailable';
  ids.forEach(function (tid) {
    var msgs;
    try {
      var th = GmailApp.getThreadById(tid);
      if (!th) { res.errors++; return; }
      msgs = th.getMessages().map(function (m) { return { id: String(m.getId()), from: String(m.getFrom()), date: m.getDate(), body: m.getPlainBody(), subject: m.getSubject(), draft: !!m.isDraft() }; });
    } catch (e) { console.error(e); res.errors++; return; }
    res.threads++;
    var r = withLock_(function () { return processThread_(tid, msgs, own, now, draftIds); });
    res.sent += r.sent; res.replies += r.replies; res.cancelled += r.cancelled;
    Object.keys(r.byCategory).forEach(function (k) { res.byCategory[k] = (res.byCategory[k] || 0) + r.byCategory[k]; });
  });
  return res;
}

/**
 * 1つのスレッドの処理（ロック済み）：(1) 下書きの行が「送信済み」か「取消」か (2) 新しい返信の取込。
 * 送信の検出は、件数ではなく「その下書き」で行う：
 *  - 下書きID がまだ Gmail の下書きにある → 未送信（下書きのまま）
 *  - 無くなっている → 送信されたか、人が削除した。自分が送った（下書きでない）メッセージのうち、下書きのメッセージID（メッセージID列に保存）と同じもの、
 *    無ければ、件名に参照タグ（[ref:A-xxxxx]）を含み、下書きを作った時刻より後で、他の行がまだ使っていないもの、があれば「送信済み」。無ければ人が削除したので「取消」
 *  - 返信の下書きも同じ（行ごとに別々に追う）。人が手書きで別のメッセージを送っても、下書きが Gmail に残っている限り、下書きの行は未送信のまま
 */
function processThread_(tid, msgs, own, now, draftIds) {
  var out = { sent: 0, replies: 0, cancelled: 0, byCategory: {} };
  var at = mustTable_('営業活動'), acts = at.rows.filter(function (r) { return String(r.o['スレッドID'] || '').trim() === tid; });
  if (!acts.length) return out;
  var ownSent = msgs.filter(function (m) { return !m.draft && isOwnMsg_(m.from, own); }).sort(function (a, b) { return a.date - b.date; });
  var claimed = {};
  acts.forEach(function (r) { if (String(r.o['送信状態']) === '送信済み' && String(r.o['メッセージID'] || '')) claimed[String(r.o['メッセージID'])] = true; });
  var pending = acts.filter(function (r) { return String(r.o['送信状態']) === '下書き'; }).sort(function (a, b) {
    var da = cellDate_(a.o['日時']), db = cellDate_(b.o['日時']);
    return (da && db ? da - db : 0) || a.n - b.n;
  });
  if (draftIds) pending.forEach(function (r) {
    var did = String(r.o['下書きID'] || '').trim();
    if (did && draftIds[did]) return;                                   // 下書きがまだある：未送信
    var made = cellDate_(r.o['日時']), tag = String(r.o['参照タグ'] || ''), dmid = String(r.o['メッセージID'] || '');
    var free = ownSent.filter(function (m) { return !claimed[m.id]; });
    var hit = (dmid && free.filter(function (m) { return m.id === dmid; })[0]) ||
      (tag && free.filter(function (m) { return String(m.subject || '').indexOf(tag) >= 0 && (!made || m.date.getTime() >= made.getTime() - 2000); })[0]);
    var isReply = String(r.o['結果']) === '返信下書き作成';
    if (hit) {
      claimed[hit.id] = true;
      setCellByName_(at.sheet, at.headers, r.n, '送信状態', '送信済み');
      setCellByName_(at.sheet, at.headers, r.n, '送信日時', cellFor_('送信日時', nowStr_(hit.date)));
      setCellByName_(at.sheet, at.headers, r.n, 'メッセージID', cellFor_('メッセージID', hit.id));      // 送信済みメッセージのID（下書きのメッセージIDを置き換える）
      var f = findCompanyById_(String(r.o['法人ID']));
      if (f) updateCompanyLocked_(String(r.o['法人ID']), { '最終接触日': dayStr_(hit.date), '営業段階': String(f.row.o['営業段階']) === '未接触' ? '接触済み' : f.row.o['営業段階'] }, now);
      out.sent++;
    } else {
      setCellByName_(at.sheet, at.headers, r.n, '送信状態', '取消');              // 人が下書きを削除した（送信は確認できない）
      if (isReply) {
        var rr = (readTable_('返信') || { rows: [] }).rows.filter(function (x) { return did && String(x.o['下書きID'] || '') === did; })[0];
        if (rr) { var fr = findReply_(String(rr.o['返信ID'])); if (fr) setReplyCells_(fr, { '下書きID': '', '状態': String(rr.o['状態']) === '返信下書き済み' ? '新着' : rr.o['状態'] }); }
      }
      out.cancelled++;
    }
  });
  var base = acts.filter(function (r) { return String(r.o['結果']) === '下書き作成'; })[0] || acts[0];
  var comp = findCompanyById_(String(base.o['法人ID']));
  if (!comp) return out;
  var known = {};
  (readTable_('返信') || { rows: [] }).rows.forEach(function (r) { known[String(r.o['メッセージID'])] = true; });
  msgs.filter(function (m) { return !m.draft && !isOwnMsg_(m.from, own) && !known[m.id]; }).sort(function (a, b) { return a.date - b.date; }).forEach(function (m) {
    comp = findCompanyById_(String(base.o['法人ID']));
    var r = processInbound_(base, comp, m, own, now);
    known[m.id] = true; out.replies++; out.byCategory[r.category] = (out.byCategory[r.category] || 0) + 1;
  });
  return out;
}

/** 人が承認して、返信の Gmail 下書きを作る（同じスレッドへ。送らない）。返信下書き文はシートで人が手直ししてよい */
function createReplyDraft_(replyId, approver, now) {
  now = now || new Date();
  approver = str_(approver, 100).trim();
  if (!approver || !isHumanName_(approver)) return fail_('no_approver', '承認者（人の名前）が必要です');
  var f = findReply_(replyId);
  if (!f) return fail_('not_found', '返信が見つかりません');
  var r = f.row.o, cat = String(r['分類']);
  if (['営業連絡拒否', '自動返信', '判断不能'].indexOf(cat) >= 0) return fail_('category', cat + 'には返信下書きを作りません');
  if (truthy_(r['別ドメイン'])) return fail_('foreign_domain', '別ドメインの差出人です。人が確認してから手で返信してください');
  var comp = findCompanyById_(String(r['法人ID']));
  if (!comp) return fail_('not_found', '法人が見つかりません');
  if (/^yes$/i.test(String(comp.row.o['除外'] || '').trim())) return fail_('excluded', '除外の法人です');
  if (truthy_(comp.row.o['再連絡禁止'])) return fail_('do_not_contact', '再連絡禁止の法人です');
  if (String(r['下書きID'] || '')) return fail_('already', '返信下書きは作成済みです');
  var mmr = mailboxMismatch_();
  if (mmr) return fail_('mailbox', '実行アカウント（' + mmr.have + '）が OUTREACH_FROM_EMAIL（' + mmr.want + '）と違います');
  var body = String(r['返信下書き文'] || '');
  if (!body.trim()) return fail_('body', '返信下書き文が空です');
  var problems = outreachTextProblems_('', body, { optOut: false });
  if (problems.length) return { ok: false, error: problems[0] === '運営者情報が未設定' ? '運営者情報が未設定' : 'body', message: problems.join('／'), problems: problems };
  if (typeof GmailApp === 'undefined') return fail_('gmail_unavailable', 'GmailApp が使えません');
  return withLock_(function () {
    var draft, draftId, dmid = '';
    try {
      var th = GmailApp.getThreadById(String(r['スレッドID']));
      if (!th) return fail_('gmail', 'スレッドが見つかりません');
      draft = th.createDraftReply(body); draftId = String(draft.getId());
      try { dmid = String(draft.getMessage().getId()); } catch (e2) { dmid = ''; }
    } catch (e) { console.error(e); return fail_('gmail', 'Gmail の返信下書きを作れませんでした'); }
    var act = (readTable_('営業活動') || { rows: [] }).rows.filter(function (x) { return String(x.o['活動ID']) === String(r['営業活動ID']); })[0];
    var a = appendActivityLocked_({ '法人ID': String(r['法人ID']), '担当者': approver, '手段': 'メール', '内容要約': '返信の下書きを作成（' + cat + '・承認済み・未送信）', '結果': '返信下書き作成', '承認者': approver, 'スレッドID': String(r['スレッドID']), '下書きID': draftId, 'メッセージID': dmid, '参照タグ': act ? String(act.o['参照タグ'] || '') : '', '送信状態': '下書き', '経路': act ? String(act.o['経路'] || '') : '' }, now, '', true);
    var patch = { '下書きID': draftId, '承認者': approver };
    if (String(r['状態']) === '新着') patch['状態'] = '返信下書き済み';
    setReplyCells_(f, patch);
    return { ok: true, draftId: draftId, activityId: a.id };
  });
}

function markReplyHandled_(replyId, approver) {
  if (!str_(approver, 100).trim() || !isHumanName_(str_(approver, 100).trim())) return fail_('no_approver', '承認者が必要です');
  return withLock_(function () {
    var f = findReply_(replyId);
    if (!f) return fail_('not_found');
    setReplyCells_(f, { '状態': '対応済み', '承認者': str_(approver, 100).trim() });
    return { ok: true };
  });
}
/** 施工パートナーへカードを渡した（LINE に貼った）ことを記録する。引き継ぎ数の集計に使う */
function markHandoffSent_(replyId, approver, now) {
  now = now || new Date();
  if (!str_(approver, 100).trim() || !isHumanName_(str_(approver, 100).trim())) return fail_('no_approver', '承認者が必要です');
  return withLock_(function () {
    var f = findReply_(replyId);
    if (!f) return fail_('not_found');
    setReplyCells_(f, { '引き継ぎ日時': nowStr_(now), '承認者': str_(approver, 100).trim() });
    return { ok: true };
  });
}

// ---------- 施工パートナーへの引き継ぎカード ----------
function latestReply_(cid) {
  var t = readTable_('返信');
  if (!t) return null;
  var rows = t.rows.filter(function (r) { return String(r.o['法人ID']) === cid && String(r.o['分類']) !== '自動返信'; });
  return rows.length ? { table: t, row: rows[rows.length - 1] } : null;
}
function fitLine_(build) {
  var n = 200, s = build(n);
  while (s.length > 400 && n > 0) { n -= 20; s = build(n); }
  return s.length > 400 ? s.slice(0, 399) + '…' : s;
}
/**
 * 引き継ぎカード（純粋に読むだけ。送らない）。id は法人ID（C-…）か返信ID（R-…）。
 * 顧客同意(共有)（返信または案件の列）が取れるまでは、担当者名・電話・メール（差出人・公開連絡先）と企業名を載せない。LINE 用の短縮版は常に400文字以内で、連絡先を含まない
 */
function buildHandoffCard_(id) {
  id = str_(id, 40).trim();
  var rep = null, comp = null;
  if (/^R-\d+$/.test(id)) { rep = findReply_(id); if (!rep) return { ok: false, error: 'not_found' }; comp = findCompanyById_(String(rep.row.o['法人ID'])); }
  else if (COMPANY_ID_RE.test(id)) { comp = findCompanyById_(id); if (!comp) return { ok: false, error: 'not_found' }; rep = latestReply_(id); }
  else return { ok: false, error: 'invalid' };
  if (!comp) return { ok: false, error: 'not_found' };
  var c = comp.row.o, r = rep ? rep.row.o : {}, consent = truthy_(r['顧客同意(共有)']);
  var caseNo = String(r['案件番号'] || '');
  if (caseNo && !consent) { var cf = findCaseRow_(caseNo); if (cf && truthy_(cf.row.o['顧客同意(共有)'])) consent = true; }
  var excerpt = String(r['抜粋'] || ''), trades = extractTrades_(excerpt), tm = RE_TIME.exec(nfkc_(excerpt)), cat = String(r['分類'] || '');
  var city = String(c['所在地(市町)'] || '').trim(), kind = String(c['業種区分'] || '').trim();
  var memo = /事業内容：([^\n]*)/.exec(String(c['メモ'] || ''));
  var concrete = cat === '具体的な案件相談';
  var meet = cat === '商談希望' ? '商談希望（候補日：' + (String(r['日程候補'] || '').replace(/\n/g, '／') || '未作成') + '）' : '';
  var ask = String(r['施工側確認事項'] || '') || (concrete ? '対応可否と現地調査の最短日／現地調査の費用の有無' : '');
  if (!consent) { var sn = String(r['差出人'] || '').replace(/<[^>]*>/g, '').trim(); ask = maskPii_(ask, [c['法人名'], sn, emailOf_(r['差出人'])].concat(sn.split(/[\s　]+/))); }
  var fields = {
    '企業名': consent ? String(c['法人名']) : '【匿名】' + (kind || '法人') + (city ? '（' + city + '）' : ''),
    '事業内容': (memo ? memo[1] : kind) || '未記載',
    '相手の要望': (cat ? cat + '：' : '') + (trades.length ? trades.join('・') : '') + (consent && excerpt ? ' ／ ' + excerpt.slice(0, 120) : '') || '（返信の記録なし）',
    '商談希望内容': meet || 'なし',
    '修繕案件の有無': concrete ? 'あり（具体）' : (trades.length ? 'あり（可能性）' : '不明'),
    '希望時期': tm ? tm[0] : '未記載',
    '工事種別': trades.length ? trades.join('・') : '未記載',
    '施工側への確認事項': ask || 'なし',
    '次回行動': String(c['次回行動'] || '') || '（未記入）'
  };
  var text = ['■ 引き継ぎカード  HC-' + (rep ? String(r['返信ID']).replace(/^R-/, '') : comp.row.o['法人ID']), '法人ID：' + c['法人ID'] + (caseNo ? '   案件番号：' + caseNo : ''),
    '1. 企業名：' + fields['企業名'], '2. 事業内容：' + fields['事業内容'], '3. 相手の要望：' + fields['相手の要望'], '4. 商談希望内容：' + fields['商談希望内容'], '5. 修繕案件の有無：' + fields['修繕案件の有無'],
    '6. 希望時期：' + fields['希望時期'], '7. 工事種別：' + fields['工事種別'] + (city ? '／' + city : ''), '8. 施工側への確認事項：' + fields['施工側への確認事項'], '9. 次回行動：' + fields['次回行動'],
    '同意状況：' + (consent ? '取得済' : '未取得（担当者名・電話・メールは載せていません）')];
  if (consent) text.push('連絡先：' + (str_(r['差出人'], 200) || '（差出人の記録なし）') + (c['公開連絡先'] ? '／公開連絡先 ' + c['公開連絡先'] : ''));
  var hc = 'HC-' + (rep ? String(r['返信ID']).replace(/^R-/, '') : String(c['法人ID']));
  var line = fitLine_(function (n) {
    return ['【確認依頼】' + hc, '案件：' + (trades.join('・') || '工種未記載') + (city ? ' ' + city : ''), '状況：' + (cat || '不明').slice(0, n), '時期：' + fields['希望時期'],
      '確認したい点：', '1.' + (ask || '対応可否').replace(/\s+/g, ' ').slice(0, n), '2.現調の最短日', '回答期限：【要設定】', consent ? '※ 同意取得済（連絡先は別メッセージでお伝えします）' : '※ 先方の氏名・連絡先は同意取得後にお伝えします'].join('\n');
  });
  return { ok: true, consent: consent, fields: fields, text: text.join('\n'), line: line, replyId: rep ? String(r['返信ID']) : '' };
}

// ---------- 作業時間 ----------
/** 作業時間を1行記録する（区分：準備・管理／電話／商談・訪問。分は1〜1440の整数）。date は yyyy/MM/dd（省略で今日） */
function logWorkTime_(kind, minutes, memo, now, date) {
  now = now || new Date();
  var m = intYen_(minutes);
  if (TIME_KINDS.indexOf(str_(kind)) < 0) return { ok: false, error: 'invalid', fields: ['区分'] };
  if (m === null || m < 1 || m > 1440) return { ok: false, error: 'invalid', fields: ['分'] };
  if (date && !/^\d{4}\/\d{1,2}\/\d{1,2}$/.test(str_(date))) return { ok: false, error: 'invalid', fields: ['日付'] };
  return withLock_(function () {
    var t = mustTable_('作業時間');
    appendObj_(t.sheet, t.headers, { '日付': date || dayStr_(now), '区分': str_(kind), '分': m, 'メモ': str_(memo, 300) });
    return { ok: true };
  });
}
/** 準備・管理の時間：今日の分と、直近7日（今日を含む）の1日あたり平均。目標は 15〜30 分 */
function workTimeSummary_(now) {
  now = now || new Date();
  var rows = (readTable_('作業時間') || { rows: [] }).rows, today = dayStr_(now), from = dayStr_(new Date(now.getTime() - 6 * 86400000)), todayMin = 0, week = 0;
  rows.forEach(function (r) {
    if (String(r.o['区分']) !== '準備・管理') return;
    var d = dueDay_(r.o['日付']), mm = Number(r.o['分']) || 0;
    if (d === today) todayMin += mm;
    if (d >= from && d <= today) week += mm;
  });
  var avg = Math.round(week / 7 * 10) / 10;
  return { today: todayMin, avg7: avg, text: '準備・管理時間：今日 ' + todayMin + '分／7日平均 ' + avg + '分（目標 15〜30分）' };
}

// ---------- 商談報告（施工パートナーが LINE で書き、運営者が貼る） ----------
var MEETING_REPORT_TEMPLATE = '【商談報告】\n商談日：\n顧客が困っている業務：\n現在の施工業者・外注体制：\n不足している工種：\n発注頻度：（月数回/月1回/四半期/年数回/不明）\n希望する対応条件：\n見積依頼の有無：（あり/なし/検討中）\n結果：（継続商談/見積依頼/成約/失注/保留）\n失注理由：\n次回の営業機会：\nメモ：';
var REPORT_LABELS_ = { '商談日': '商談日', '日付': '商談日', '報告者': '報告者', '案件番号': '案件番号', '顧客が困っている業務': '顧客が困っている業務', '困っている業務': '顧客が困っている業務', '困りごと': '顧客が困っている業務',
  '現在の施工業者・外注体制': '現在の施工業者・外注体制', '現在の施工業者': '現在の施工業者・外注体制', '外注体制': '現在の施工業者・外注体制', '不足している工種': '不足している工種', '不足工種': '不足している工種', '発注頻度': '発注頻度',
  '希望する対応条件': '希望する対応条件', '対応条件': '希望する対応条件', '見積依頼の有無': '見積依頼の有無', '見積依頼': '見積依頼の有無', '結果': '結果', '失注理由': '失注理由', '次回の営業機会': '次回の営業機会', '次回': '次回の営業機会', 'メモ': 'メモ' };
function meetingReportTemplate_() { return MEETING_REPORT_TEMPLATE; }
function reportDate_(v, now) {
  var s = nfkc_(v).trim(), m = /(\d{4})[\/\-年.](\d{1,2})[\/\-月.](\d{1,2})/.exec(s);
  if (m) return m[1] + '/' + Number(m[2]) + '/' + Number(m[3]);
  m = /^(\d{1,2})[\/月](\d{1,2})日?$/.exec(s);
  return m ? jstParts_(now).y + '/' + Number(m[1]) + '/' + Number(m[2]) : '';
}
/**
 * 商談報告（LINE の定型文）を取り込む。「ラベル：値」の行を列に対応させ、未知のラベルは メモ に「ラベル：値」で入れる。ラベルのない行は直前の項目の続き。
 * 値は cell_ を通して保存（appendObj_）。結果=成約は案件・法人の段階を進め、失注は失注理由が必須。opts = {案件番号, 報告者, now}
 */
function importMeetingReport_(text, companyId, opts) {
  opts = opts || {};
  var now = opts.now || new Date(), cid = str_(companyId, 20);
  var comp = findCompanyById_(cid);
  if (!comp) return { ok: false, error: 'not_found', fields: ['法人ID'] };
  var v = {}, memo = [], last = '';
  nfkc_(str_(text, 20000)).replace(/\r\n?/g, '\n').split('\n').forEach(function (line) {
    var l = line.replace(/^[\s■□●・\-*]+/, '').trim();
    if (!l || /^【商談報告】$/.test(l)) return;
    var m = /^([^:：]{1,20})[:：]\s*(.*)$/.exec(l);
    if (m) {
      var lab = m[1].replace(/\s+/g, ''), col = REPORT_LABELS_[lab];
      var val = m[2].trim();
      if (/^[(（][^)）]*[\/／][^)）]*[)）]$/.test(val)) val = '';        // テンプレートの選択肢の説明がそのまま残っている場合は空とみなす
      if (col && col !== 'メモ') { v[col] = val; last = col; } else if (col === 'メモ') { if (val) memo.push(val); last = 'メモ'; } else { if (val) memo.push(lab + '：' + val); last = 'メモ'; }
    } else if (last && last !== 'メモ') v[last] = (v[last] ? v[last] + ' ' : '') + l;
    else memo.push(l);
  });
  var errors = [];
  if (v['発注頻度'] && REPORT_FREQ.indexOf(v['発注頻度']) < 0) errors.push('発注頻度');
  if (v['見積依頼の有無'] && REPORT_QUOTE.indexOf(v['見積依頼の有無']) < 0) errors.push('見積依頼の有無');
  if (REPORT_RESULT.indexOf(v['結果'] || '') < 0) errors.push('結果');
  if (v['結果'] === '失注' && !str_(v['失注理由']).trim()) errors.push('失注理由');
  var day = v['商談日'] ? reportDate_(v['商談日'], now) : dayStr_(now);
  if (!day) errors.push('商談日');
  var caseNo = str_(opts['案件番号'] || v['案件番号'], 60).trim();
  if (caseNo && !findCaseRow_(caseNo)) errors.push('案件番号');
  if (errors.length) return { ok: false, error: 'invalid', fields: errors };
  var res = withLock_(function () {
    var t = mustTable_('商談報告'), o = {};
    REPORT_HEADERS.forEach(function (h) { o[h] = v[h] === undefined ? '' : v[h]; });
    o['報告ID'] = nextSeqId_('M', 4); o['法人ID'] = cid; o['案件番号'] = caseNo; o['商談日'] = day; o['報告者'] = str_(opts['報告者'] || v['報告者'], 60) || '施工パートナー';
    o['メモ'] = memo.join('\n').slice(0, 2000);
    appendObj_(t.sheet, t.headers, o);
    return { ok: true, id: o['報告ID'] };
  });
  // 結果に応じて段階を進める（案件・法人。下げない）
  var r = v['結果'], rank = function (s) { return SALES_CASE_STAGES.indexOf(s); };
  if (!caseNo) {
    var cs = (readTable_('案件') || { rows: [] }).rows.filter(function (x) { return String(x.o['法人ID']) === cid && ['失注', '報酬入金'].indexOf(String(x.o['営業段階'])) < 0; });
    if (cs.length) caseNo = String(cs[cs.length - 1].o['案件番号']);
  }
  var cf = caseNo ? findCaseRow_(caseNo) : null;
  var adv = function (st, p) { withLock_(function () { advanceCompany_(cid, st, p, now); }); };
  if (r === '成約') { if (cf && rank(String(cf.row.o['営業段階'])) < rank('成約')) setCaseSalesStage_(caseNo, '成約'); adv('案件相談', {}); }
  else if (r === '見積依頼') { if (cf && rank(String(cf.row.o['営業段階'])) < rank('見積提出')) setCaseSalesStage_(caseNo, '見積提出'); adv('案件相談', {}); }
  else if (r === '継続商談') adv('商談', { '最終接触日': day });
  else if (r === '失注') { if (cf) setCaseSalesStage_(caseNo, '失注', v['失注理由']); updateCompany_(cid, { '営業段階': '失注', '失注理由': str_(v['失注理由'], 300) }, now); }
  res.caseNo = caseNo; res.result = r;
  return res;
}

// ---------- 指標 ----------
function rate_(num, den) { return { numerator: num, denominator: den, display: den ? (Math.round(num / den * 1000) / 10) + '%' : '—' }; }
function waveOf_(v) { var s = nfkc_(v).trim(); if (!s) return '未設定'; if (/^\d+\+?$/.test(s)) return Number(s.replace('+', '')) >= 3 ? '3+' : String(Number(s.replace('+', ''))); return '未設定'; }
/**
 * 営業の指標。期間（o.from / o.to：yyyy/MM/dd、既定は直近30日）ごと・経路ごと・ウェーブごと（byRoute / byWave / byMonth）に数える。
 * 有効な営業接触数は「送信済みのメール」と電話・訪問・フォームの発信記録だけ。**下書きは接触に数えない**。返信数は自動返信を除く。
 * 率は numerator / denominator / display を持ち、分母が0のときの display は '—'（0% ではない）
 */
function outreachMetrics_(o, now) {
  o = o || {}; now = now || new Date();
  var to = o.to || dayStr_(now), from = o.from || dayStr_(new Date(now.getTime() - 29 * 86400000));
  var T = function (n) { return (readTable_(n) || { rows: [] }).rows; };
  var companies = T('法人'), acts = T('営業活動'), replies = T('返信'), cases = T('案件'), fees = T('報酬台帳'), reports = T('商談報告'), times = T('作業時間');
  var route = {}, wave = {}, ev = [];
  acts.forEach(function (r) { var cid = String(r.o['法人ID']), rt = String(r.o['経路'] || '').trim(); if (rt && !route[cid]) route[cid] = rt; });
  companies.forEach(function (r) { wave[String(r.o['法人ID'])] = waveOf_(r.o['営業ウェーブ']); });
  var add = function (k, raw, cid, n) { var d = cellDate_(raw); if (!d) return; var ds = dayStr_(d); if (ds < from || ds > to) return; ev.push({ k: k, c: cid, m: ds.slice(0, 7), r: route[cid] || '未分類', w: wave[cid] || '未設定', n: n === undefined ? 1 : n }); };
  acts.forEach(function (r) {
    var cid = String(r.o['法人ID']), st = String(r.o['送信状態'] || '');
    if (!String(r.o['承認者'] || '').trim() || String(r.o['結果']) === '返信受信' || String(r.o['結果']) === '取消' || st === '下書き' || st === '取消') return;
    add('contact', st === '送信済み' && r.o['送信日時'] ? r.o['送信日時'] : r.o['日時'], cid);
  });
  var catKey = { '商談希望': 'meet', '資料希望': 'doc', '具体的な案件相談': 'concrete' };
  replies.forEach(function (r) {
    var cid = String(r.o['法人ID']), cat = String(r.o['分類']);
    if (cat !== '自動返信') add('reply', r.o['受信日時'], cid);
    if (catKey[cat]) add(catKey[cat], r.o['受信日時'], cid);
    if (String(r.o['引き継ぎ日時'] || '').trim()) add('handoff', r.o['引き継ぎ日時'], cid);
  });
  reports.forEach(function (r) { add('meeting', r.o['商談日'], String(r.o['法人ID'])); });
  var winStages = CASE_FEE_STAGES_.concat(['報酬入金']);
  cases.forEach(function (r) {
    var cid = String(r.o['法人ID'] || '').trim();
    if (!cid) return;
    if (yen_(r.o['見積金額']) !== null) add('quote', r.o['見積提出（quote_at）'] || r.o['受付日時'], cid);
    if (winStages.indexOf(String(r.o['営業段階'])) >= 0 || truthy_(r.o['成約'])) add('win', r.o['受付日時'], cid);
    if (String(r.o['施工パートナーID'] || '').trim()) add('accepted', r.o['受付日時'], cid);
  });
  fees.forEach(function (r) { if (String(r.o['状態']) === '入金済') add('paid', r.o['入金日'], String(r.o['法人ID']), Number(r.o['入金額']) || 0); });
  var group = function (pred) {
    var s = ev.filter(pred), cnt = function (k) { return s.filter(function (e) { return e.k === k; }).reduce(function (a, e) { return a + e.n; }, 0); };
    var wins = {}; s.forEach(function (e) { if (e.k === 'win') wins[e.c] = (wins[e.c] || 0) + 1; });
    var c = { '有効な営業接触数': cnt('contact'), '返信数': cnt('reply'), '資料送付許可数': cnt('doc'), '商談希望数': cnt('meet'), '具体的な案件相談数': cnt('concrete'), '施工側への引き継ぎ数': cnt('handoff'), '商談数': cnt('meeting'), '施工側受託数': cnt('accepted'), '見積件数': cnt('quote'), '成約数': cnt('win'), '報酬入金額': cnt('paid'),
      '継続取引先数': Object.keys(wins).filter(function (k) { return wins[k] >= 2; }).length };
    return { counts: c, rates: { '商談獲得率': rate_(c['商談数'], c['有効な営業接触数']), '施工側受託率': rate_(c['施工側受託数'], c['施工側への引き継ぎ数']), '見積移行率': rate_(c['見積件数'], c['商談数']), '成約率': rate_(c['成約数'], c['見積件数']) } };
  };
  var out = { ok: true, from: from, to: to, total: group(function () { return true; }), byRoute: {}, byWave: {}, byMonth: {}, work: { '準備・管理': 0, '電話': 0, '商談・訪問': 0, '合計': 0 } };
  [['byRoute', 'r'], ['byWave', 'w'], ['byMonth', 'm']].forEach(function (p) {
    uniq_(ev.map(function (e) { return e[p[1]]; })).sort().forEach(function (k) { out[p[0]][k] = group(function (e) { return e[p[1]] === k; }); });
  });
  times.forEach(function (r) {
    var d = dueDay_(r.o['日付']), mm = Number(r.o['分']) || 0, k = String(r.o['区分']);
    if (!d || d < from || d > to || out.work[k] === undefined) return;
    out.work[k] += mm; out.work['合計'] += mm;
  });
  return out;
}
function showOutreachMetrics() { guardAdmin_(); return showResult_('営業の指標（直近30日）', outreachMetrics_()); }

// ---------- 運営者が使う操作（メニュー） ----------
/** 時間トリガーから呼ぶ入口（ダイアログなし）。送信はしない */
function syncOutreachThreads() { guardAdmin_(); return syncOutreachThreads_(new Date()); }
/** 時間トリガー専用（末尾が _ のため画面・メニューからは呼べない。トリガーは本人の権限で動く） */
function syncOutreachThreadsTrigger_() { return syncOutreachThreads_(new Date()); }
function runSyncOutreach() { guardAdmin_(); return showResult_('スレッドの同期（読み取りのみ・何も送りません）', syncOutreachThreads_(new Date())); }
/** 任意（既定はオフ）：1時間ごとに syncOutreachThreads を実行する時間トリガー。何度実行しても1つだけ */
function installOutreachSyncTrigger() {
  guardAdmin_();
  ScriptApp.getProjectTriggers().forEach(function (t) { if (t.getHandlerFunction() === 'syncOutreachThreadsTrigger_') ScriptApp.deleteTrigger(t); });
  ScriptApp.newTrigger('syncOutreachThreadsTrigger_').timeBased().everyHours(1).create();
  return showResult_('時間トリガー', { ok: true, message: '1時間ごとにスレッドを同期します（読み取りのみ。メールは送りません）' });
}
function removeOutreachSyncTrigger() {
  guardAdmin_();
  var n = 0;
  ScriptApp.getProjectTriggers().forEach(function (t) { if (t.getHandlerFunction() === 'syncOutreachThreadsTrigger_') { ScriptApp.deleteTrigger(t); n++; } });
  return showResult_('時間トリガー', { ok: true, removed: n });
}
function runHandoffCard() {
  guardAdmin_();
  var ui = SpreadsheetApp.getUi();
  var a = ui.prompt('引き継ぎカード', '返信ID（例：R-00001）または法人ID（例：C-0001）', ui.ButtonSet.OK_CANCEL);
  if (a.getSelectedButton() !== ui.Button.OK) return null;
  var res = buildHandoffCard_(a.getResponseText());
  if (!res.ok) { ui.alert('引き継ぎカード', 'カードを作れません：' + res.error, ui.ButtonSet.OK); return null; }
  var text = res.text + '\n\n--- LINE 短縮版（' + res.line.length + '文字） ---\n' + res.line;
  ui.alert('引き継ぎカード', text, ui.ButtonSet.OK);
  if (res.replyId && confirmRun_('引き継ぎの記録', 'このカードを施工パートナーへ渡しましたか？（YES で「引き継ぎ日時」を記録）')) {
    var w = ui.prompt('承認者', 'あなたの名前', ui.ButtonSet.OK_CANCEL);
    if (w.getSelectedButton() === ui.Button.OK) markHandoffSent_(res.replyId, w.getResponseText(), new Date());
  }
  return text;
}
function runReplyDraft() {
  guardAdmin_();
  var ui = SpreadsheetApp.getUi();
  var a = ui.prompt('返信の下書きを作る（送りません）', '返信ID（例：R-00001）', ui.ButtonSet.OK_CANCEL);
  if (a.getSelectedButton() !== ui.Button.OK) return null;
  var b = ui.prompt('承認者', '返信下書き文を読んで承認した人の名前', ui.ButtonSet.OK_CANCEL);
  if (b.getSelectedButton() !== ui.Button.OK) return null;
  return showResult_('返信の下書き', createReplyDraft_(a.getResponseText().trim(), b.getResponseText(), new Date()));
}
function runMarkReplyHandled() {
  guardAdmin_();
  var ui = SpreadsheetApp.getUi();
  var a = ui.prompt('返信を対応済みにする', '返信ID', ui.ButtonSet.OK_CANCEL);
  if (a.getSelectedButton() !== ui.Button.OK) return null;
  var b = ui.prompt('承認者', 'あなたの名前', ui.ButtonSet.OK_CANCEL);
  if (b.getSelectedButton() !== ui.Button.OK) return null;
  return showResult_('返信の対応済み', markReplyHandled_(a.getResponseText().trim(), b.getResponseText()));
}
function logTimeDialog_(kind) {
  var ui = SpreadsheetApp.getUi();
  var a = ui.prompt('作業時間を記録：' + kind, '分（整数）', ui.ButtonSet.OK_CANCEL);
  if (a.getSelectedButton() !== ui.Button.OK) return null;
  var b = ui.prompt('メモ（任意）', '何をしたか', ui.ButtonSet.OK_CANCEL);
  return showResult_('作業時間', logWorkTime_(kind, a.getResponseText().trim(), b.getSelectedButton() === ui.Button.OK ? b.getResponseText() : '', new Date()));
}
function logPrepTime() { guardAdmin_(); return logTimeDialog_('準備・管理'); }
function logCallTime() { guardAdmin_(); return logTimeDialog_('電話'); }
function logMeetingTime() { guardAdmin_(); return logTimeDialog_('商談・訪問'); }
function showMeetingReportTemplate() {
  guardAdmin_();
  var ui = SpreadsheetApp.getUi();
  ui.alert('商談報告のテンプレート（施工パートナーに LINE で渡す）', meetingReportTemplate_(), ui.ButtonSet.OK);
  return meetingReportTemplate_();
}
// @admin-ui-begin（公開受付プロジェクトのビルドからは除く：画面（HtmlService）を使う部分）
function showMeetingReportImport() {
  guardAdmin_();
  var html = HtmlService.createHtmlOutput(
    '<p style="font:14px sans-serif">法人ID（例：C-0001）と、施工パートナーが LINE で書いた商談報告を貼り付けてください。</p>' +
    '<input id="c" placeholder="C-0001" style="width:100%"><textarea id="t" style="width:100%;height:230px"></textarea><p><button onclick="google.script.run.withSuccessHandler(function(r){document.getElementById(\'o\').textContent=JSON.stringify(r)}).meetingReportFromDialog(document.getElementById(\'c\').value,document.getElementById(\'t\').value)">取り込む</button></p><pre id="o"></pre>'
  ).setWidth(560).setHeight(480);
  SpreadsheetApp.getUi().showModalDialog(html, '商談報告の取り込み');
}
// @admin-ui-end
function meetingReportFromDialog(companyId, text) { guardAdmin_(); return importMeetingReport_(text, String(companyId || '').trim(), { now: new Date() }); }

/** スプレッドシートを開いたときに「運営メニュー」を出す（エディタの「実行」メニューは名前が _ で終わる関数と引数つきの関数を出せないため、運営者が使う操作は下の run…／show… を使う） */
// ---------- リード候補の取込・TODAY_ACTIONS ----------

function isTestLead_(r) {
  return /^TEST-/i.test(String(r.item_id || '')) || /【テスト】/.test(String(r.title || '') + String(r.org || ''));
}

/** gate_reasons（'trade:確認待ち(…) | area:fail(…)'）→ {trade:'確認待ち', area:'fail'}。書かれていないゲートは pass */
function gateStates_(reasons) {
  var out = {};
  String(reasons || '').split(' | ').forEach(function (p) {
    var m = /^\s*([a-z_]+):(確認待ち|fail)/.exec(p);
    if (m) out[m[1]] = m[2];
  });
  return out;
}
function leadDay_(v) { return Object.prototype.toString.call(v) === '[object Date]' ? dayStr_(v).replace(/\//g, '-') : String(v === undefined || v === null ? '' : v).replace(/\//g, '-').trim(); }
/** 営業に関わる条件（ゲート・期限・募集状況・窓口・チャネル）の変化。変わった項目の説明の配列（空なら変化なし） */
function salesChanges_(oldO, newO) {
  var out = [];
  LEAD_SALES_COLS.forEach(function (k) {
    var a = k === 'deadline' ? leadDay_(oldO[k]) : String(oldO[k] === undefined || oldO[k] === null ? '' : oldO[k]).trim();
    var b = k === 'deadline' ? leadDay_(newO[k]) : String(newO[k] === undefined || newO[k] === null ? '' : newO[k]).trim();
    if (a !== b) out.push(k + '：' + (a || '（なし）') + '→' + (b || '（なし）'));
  });
  var go = gateStates_(oldO.gate_reasons), gn = gateStates_(newO.gate_reasons);
  LEAD_SALES_GATES.forEach(function (g) {
    if ((go[g] || 'pass') !== (gn[g] || 'pass')) out.push(g + 'ゲート：' + (go[g] || 'pass') + '→' + (gn[g] || 'pass'));
  });
  return out;
}
var LEAD_TEXT_PAIRS_ = { '営業文面': 'エンジン文面', '電話台本': 'エンジン電話台本' };
function leadRowValid_(r) {
  if (typeof isPartnerSideName_ === 'function' && r.org && isPartnerSideName_(r.org)) return false;       // 施工パートナー候補・協力事業者と同じ会社は、顧客向けのリードにしない
  return LEAD_PRIORITIES.indexOf(r.priority) >= 0 && LEAD_GATES.indexOf(r.gate_status) >= 0 && !!r.title && /^https?:\/\//.test(r.source_url || '');
}

/**
 * リード候補のCSV（lead-engine の push／export）を「リード候補」シートへ取り込む。
 *  - 値はすべて cellFor_（cell_）を通す。
 *  - item_id が既にあるときは「更新」：期限・掲載日・募集状況・ゲート・需要レベル・優先度・題名・原文・出典URL・取得日時 など、取得内容の最新値で上書きする。
 *    人の判断の列（判断・判断者・判断日時）は触らない。ただし、営業に関わる条件（gate_status・期限・募集状況・営業チャネル・営業窓口／工種／エリアなどのゲート）が変わったときは、
 *    以前の「承認」「電話」を無効にして「要再確認」にし、理由を「判断無効理由」と判断履歴に残す。
 *  - 営業文面・電話台本は、空か、エンジンが前回作ったままのときだけ新しい文面に置き換える（人が直した文面は上書きしない）
 *  - テストデータ（item_id が TEST- 始まり／【テスト】）は opts.allowTest が true のときだけ。それ以外は拒否して数える
 * 戻り値は件数だけ（データは返さない）：{ ok, added, duplicates, updated, invalidated, rejected, refused_test, malformed }
 */
function importLeadsFromCsv_(csvText, opts, now) {
  opts = opts || {};
  now = now || new Date();
  var text = String(csvText === undefined || csvText === null ? '' : csvText);
  if (text.length > LEAD_MAX_CSV) return { ok: false, error: 'too_large' };
  var parsed = parseCsvEx_(text), data = parsed.rows;
  var res = { ok: true, added: 0, duplicates: 0, updated: 0, invalidated: 0, rejected: 0, refused_test: 0, malformed: parsed.malformed };
  if (data.length < 2) return res;
  if (data.length - 1 > LEAD_MAX_ROWS) return { ok: false, error: 'too_many_rows' };
  var head = data[0].map(function (h) { return String(h).trim(); });
  if (head.indexOf('item_id') < 0) return { ok: false, error: 'bad_header' };
  return withLock_(function () {
    var t = mustTable_('リード候補');
    var hs = headersOf_(t.sheet);
    var existing = {};
    t.rows.forEach(function (r) { existing[String(r.o.item_id)] = r; });
    var stamp = nowStr_(now);
    // 拒否・除外した会社（名前の表記ゆれ・支店・URL・メールドメイン・法人番号も含む）のリードは、取り込んだ時点で「除外」にする（再び営業対象に戻らない）
    var blockedCos = ((readTable_('法人') || { rows: [] }).rows).filter(function (r) { return isBlockedCo_(r.o); });
    var blockedFor = function (lead) { for (var bi = 0; bi < blockedCos.length; bi++) if (leadMatchesCompany_(blockedCos[bi].o, lead)) return blockedCos[bi]; return null; };
    var excludedBy = function (co) { return truthy_(co.o['再連絡禁止']) ? '営業連絡拒否（自動）' : '除外（法人の除外・自動）'; };
    res.excluded = 0;
    for (var i = 1; i < data.length; i++) {
      if (data[i].length > head.length) { res.malformed++; continue; }
      var r = {};
      head.forEach(function (h, j) { if (LEAD_HEADERS.indexOf(h) >= 0 && LEAD_BLOCKED_COLS.indexOf(h) < 0) r[h] = data[i][j] === undefined ? '' : String(data[i][j]).trim(); });
      Object.keys(LEAD_MAX_FIELD).forEach(function (k) { if (r[k]) r[k] = r[k].slice(0, LEAD_MAX_FIELD[k]); });
      ['title', 'org', 'area', 'trades', 'source_url', 'gate_reasons'].forEach(function (k) { if (r[k]) r[k] = r[k].slice(0, 500); });
      if (r.sales_channel && LEAD_CHANNELS.indexOf(r.sales_channel) < 0) r.sales_channel = '';
      if (r.lp_path && !/^\/[A-Za-z0-9\/_\-.]*(#[A-Za-z0-9_\-]*)?$/.test(r.lp_path)) r.lp_path = '';
      if (!LEAD_ID_RE.test(r.item_id || '')) { res.rejected++; continue; }
      if (isTestLead_(r) && !opts.allowTest) { res.refused_test++; continue; }
      var have = existing[r.item_id];
      if (have && have.n === 0) { res.duplicates++; continue; }          // 同じCSVの中の重複行
      if (have) {
        if (!leadRowValid_(Object.assign({}, have.o, r))) { res.rejected++; continue; }
        var next = {}, changed = false;
        LEAD_REFRESH_COLS.forEach(function (k) {
          if (r[k] === undefined) return;
          var oldv = k === 'deadline' || k === 'posted_date' ? leadDay_(have.o[k]) : String(have.o[k] === undefined || have.o[k] === null ? '' : have.o[k]);
          next[k] = r[k];
          if (oldv !== (k === 'deadline' || k === 'posted_date' ? leadDay_(r[k]) : r[k])) changed = true;
        });
        var merged = Object.assign({}, have.o, next);
        var changes = salesChanges_(have.o, merged);
        Object.keys(next).forEach(function (k) {
          var oldv = k === 'deadline' || k === 'posted_date' ? leadDay_(have.o[k]) : String(have.o[k] === undefined || have.o[k] === null ? '' : have.o[k]);
          if (oldv !== (k === 'deadline' || k === 'posted_date' ? leadDay_(next[k]) : next[k])) { setCellByName_(t.sheet, hs, have.n, k, cellFor_(k, next[k])); }
        });
        Object.keys(LEAD_TEXT_PAIRS_).forEach(function (k) {
          var eng = LEAD_TEXT_PAIRS_[k];
          if (!r[k] || r[k] === have.o[eng]) return;
          if (!have.o[k] || have.o[k] === have.o[eng]) { setCellByName_(t.sheet, hs, have.n, k, cellFor_(k, r[k])); have.o[k] = r[k]; }
          setCellByName_(t.sheet, hs, have.n, eng, cellFor_(eng, r[k])); have.o[eng] = r[k];
          changed = true;
        });
        var dec = String(have.o['判断'] || '').trim();
        var bco = dec === '除外' ? null : blockedFor(Object.assign({}, have.o, next));
        if (bco) {
          var who0 = excludedBy(bco);
          setCellByName_(t.sheet, hs, have.n, '判断', '除外'); setCellByName_(t.sheet, hs, have.n, '判断者', who0); setCellByName_(t.sheet, hs, have.n, '判断日時', cellFor_('判断日時', stamp));
          recordHistory_('リード候補', String(r.item_id), '判断', dec, '除外', who0, '取込：除外・再連絡禁止の法人のリード', now);
          res.excluded++; changed = true;
        } else if (changes.length && (dec === '除外' || dec === '保留')) {
          // 除外・保留のままの行で、営業に関わる条件が変わった（募集の再開など）：判断は変えず、再確認の候補として印を残す
          setCellByName_(t.sheet, hs, have.n, '判断無効理由', cellFor_('判断無効理由', stamp + ' 条件が変わりました（参考・判断は変えていません）：' + changes.join('／')));
          changed = true;
        } else if (changes.length && LEAD_APPROVING.indexOf(dec) >= 0) {
          var why = stamp + ' ' + changes.join('／') + '（元の判断：' + dec + '）';
          setCellByName_(t.sheet, hs, have.n, '判断', '要再確認');
          setCellByName_(t.sheet, hs, have.n, '判断無効理由', cellFor_('判断無効理由', why));
          recordHistory_('リード候補', String(r.item_id), '判断', dec, '要再確認', 'システム（取込）', changes.join('／'), now);
          res.invalidated++; changed = true;
        }
        if (changed) { setCellByName_(t.sheet, hs, have.n, '更新日時', cellFor_('更新日時', stamp)); res.updated++; } else res.duplicates++;
        continue;
      }
      if (!leadRowValid_(r)) { res.rejected++; continue; }
      r['取込日時'] = stamp;
      var nco = blockedFor(r);
      if (nco) {
        r['判断'] = '除外'; r['判断者'] = excludedBy(nco); r['判断日時'] = stamp;
        recordHistory_('リード候補', String(r.item_id), '判断', '', '除外', r['判断者'], '取込：除外・再連絡禁止の法人のリード', now);
        res.excluded++;
      }
      Object.keys(LEAD_TEXT_PAIRS_).forEach(function (k) { if (r[k]) r[LEAD_TEXT_PAIRS_[k]] = r[k]; });
      appendObj_(t.sheet, hs, r);
      existing[r.item_id] = { n: 0, o: r };
      res.added++;
    }
    if (!res.excluded) delete res.excluded;
    return res;
  });
}
function setCellByName_(sheet, headers, rowNum, header, value) {
  sheet.getRange(rowNum, headers.indexOf(header) + 1).setValue(value);
}

// @admin-ui-begin（公開受付プロジェクトのビルドからは除く：画面（HtmlService）を使う部分）
/** メニュー「リード候補の取込」：貼り付けたCSVを取り込む（テストデータは取り込まない） */
function showLeadImport() {
  guardAdmin_();
  var html = HtmlService.createHtmlOutput(
    '<p style="font:14px sans-serif">lead-engine の export CSV（リード候補）を貼り付けてください。テストデータは取り込まれません。</p>' +
    '<textarea id="t" style="width:100%;height:230px"></textarea><p><button onclick="google.script.run.withSuccessHandler(function(r){document.getElementById(\'o\').textContent=JSON.stringify(r)}).leadImportFromDialog(document.getElementById(\'t\').value)">取り込む</button></p><pre id="o"></pre>'
  ).setWidth(560).setHeight(420);
  SpreadsheetApp.getUi().showModalDialog(html, 'リード候補の取込');
}
// @admin-ui-end
/** ダイアログから呼ばれる：テストデータは常に拒否する */
function leadImportFromDialog(csvText) { guardAdmin_(); return importLeadsFromCsv_(csvText, { allowTest: false }, new Date()); }

/** doPost の lead_import／capability_export の認証：トークン認証（32文字以上・定数時間の比較）。未設定・短すぎるときは無効（機能の有無も知らせない） */
function tokenEquals_(a, b) {
  a = String(a || ''); b = String(b || '');
  var diff = a.length ^ b.length;
  for (var i = 0; i < Math.max(a.length, b.length); i++) diff |= (a.charCodeAt(i) || 0) ^ (b.charCodeAt(i) || 0);
  return diff === 0;
}
/**
 * 共通の入口：トークン認証 → レート制限。戻り値は null（通過）か、そのまま返す応答。
 * 先にトークンを定数時間で照合する。トークンが違う呼び出しは「別の小さな枠（lead_bad）」で数えて通知するだけで、正しいトークンの呼び出しの枠（lead）は一切使わない
 * （ウェブアプリのURLは公開フォームの送信先なので誰でも知り得る。未認証の呼び出しで夜間の push や施工能力の取得が止まってはいけない）。
 * lead_bad の枠はロックを取らない（不正な呼び出しが、正しい呼び出しのロック待ちを増やさないため）。数え損ねても害はない
 */
function leadGate_(d, now) {
  var tok = prop_('LEAD_IMPORT_TOKEN', '');
  var good = tok.length >= MIN_LEAD_TOKEN && typeof d.token === 'string' && tokenEquals_(d.token, tok);
  if (!good) {
    if (tok !== '' && tok.length < MIN_LEAD_TOKEN) console.warn('LEAD_IMPORT_TOKEN は ' + MIN_LEAD_TOKEN + ' 文字以上が必要です。短いため lead_import は無効です');
    try { var bad = rateCheck_(now, 'lead_bad', ''); if (!bad.ok) sendBusyAlert_(bad.alert); } catch (e) { console.error(e); }
    return { ok: false, error: 'unauthorized' };
  }
  var rl = withLock_(function () { return rateCheck_(now, 'lead', ''); });
  if (!rl.ok) { sendBusyAlert_(rl.alert); return { ok: false, error: 'rate' }; }
  return null;
}
/** 夜間処理の実行状況（run）を検証して、保存してよい形だけにする。不正なら null */
function cleanRun_(run) {
  if (run === undefined || run === null) return undefined;
  if (typeof run !== 'object' || Array.isArray(run)) return null;
  var id = typeof run.run_id === 'string' ? run.run_id : '';
  if (!LEAD_ID_RE.test(id) || ['ok', 'partial', 'failed'].indexOf(run.status) < 0) return null;
  var steps = {}, names = typeof run.steps === 'object' && run.steps && !Array.isArray(run.steps) ? Object.keys(run.steps) : [];
  if (names.length > 30) return null;
  for (var i = 0; i < names.length; i++) {
    var st = run.steps[names[i]];
    if (!/^[A-Za-z0-9_]{1,40}$/.test(names[i]) || !st || typeof st !== 'object' || RUN_STEP_STATES.indexOf(st.status) < 0) return null;
    steps[names[i]] = { status: st.status, detail: typeof st.detail === 'string' ? st.detail.slice(0, 200) : '', count: typeof st.count === 'number' && isFinite(st.count) ? Math.max(0, Math.floor(st.count)) : null };
  }
  var failedSteps = Array.isArray(run.failed_steps) ? run.failed_steps.filter(function (x) { return typeof x === 'string' && /^[A-Za-z0-9_]{1,40}$/.test(x); }).slice(0, 30) : [];
  return { run_id: id, status: run.status, started: str_(run.started, 40), finished: str_(run.finished, 40), steps: steps, failed_steps: failedSteps };
}
function findRun_(runId) {
  var t = readTable_(RUN_SHEET);
  if (!t) return null;
  for (var i = 0; i < t.rows.length; i++) if (String(t.rows[i].o['run_id']) === String(runId)) return t.rows[i];
  return null;
}
function recordRun_(run, res, now) {
  return withLock_(function () {
    var ss = SpreadsheetApp.openById(prop_('SHEET_ID'));
    var sh = ss.getSheetByName(RUN_SHEET) || ensureSheet_(ss, RUN_SHEET, RUN_HEADERS);
    var n = (res.added || 0) + (res.updated || 0);
    appendObj_(sh, headersOf_(sh), { 'run_id': run.run_id, '開始': run.started, '終了': run.finished, '状態': run.status, '件数': n, '追加': res.added || 0, '更新': res.updated || 0, '無効化': res.invalidated || 0, 'ステップ': JSON.stringify(run.steps), '受信日時': nowStr_(now) });
  });
}
/**
 * doPost の lead_import：トークン認証。件数だけを返し、データは返さない。
 *  d = { token, csv, run? }。run = 夜間処理の実行状況（run_id・開始/終了・ステップごとの状態）。
 *  - 同じ run_id は二度取り込まない（再送しても安全）
 *  - run.status が 'failed' のときは csv があっても取り込まない（失敗は「0件」ではない）。夜間処理シートに失敗として残す
 */
function handleLeadImport_(d, now) {
  var denied = leadGate_(d, now);
  if (denied) return denied;
  if (d.csv !== undefined && (typeof d.csv !== 'string' || d.csv.length > LEAD_MAX_CSV)) return { ok: false, error: 'too_large' };
  if (d.csv === undefined && d.run === undefined) return { ok: false, error: 'too_large' };
  var run = cleanRun_(d.run);
  if (run === null || (run && JSON.stringify(d.run).length > 20000)) return { ok: false, error: 'bad_run' };
  var zero = { ok: true, added: 0, duplicates: 0, updated: 0, invalidated: 0, rejected: 0, refused_test: 0 };
  if (run) {
    if (findRun_(run.run_id)) return Object.assign(zero, { run: 'duplicate' });
    if (run.status === 'failed') { recordRun_(run, zero, now); return Object.assign(zero, { run: 'recorded_failed' }); }
  }
  var r = importLeadsFromCsv_(d.csv || '', { allowTest: isTestCase_(d) }, now);
  if (!r.ok) return { ok: false, error: r.error };
  var out = { ok: true, added: r.added, duplicates: r.duplicates, updated: r.updated, invalidated: r.invalidated, rejected: r.rejected, refused_test: r.refused_test };
  if (r.excluded) out.excluded = r.excluded;
  if (run) { recordRun_(run, r, now); out.run = 'recorded'; }
  return out;
}
/** doPost の capability_export：同じトークン認証。返すのは施工能力のデータだけ（顧客・法人のデータは一切返さない） */
function handleCapabilityExport_(d, now) {
  var denied = leadGate_(d, now);
  if (denied) return denied;
  return { ok: true, capability: exportCapability_() };
}

/** 判断が入っていて判断日時が空の行に、判断日時（と、分かれば判断者）を記録する */
function stampLeadDecisions() {
  guardAdmin_();
  return withLock_(function () {
    var t = mustTable_('リード候補'), hs = headersOf_(t.sheet), now = nowStr_(new Date());
    var who = '';
    try { who = Session.getActiveUser().getEmail() || ''; } catch (e) { who = ''; }
    var stamped = 0, noWho = 0;
    t.rows.forEach(function (r) {
      var dec = String(r.o['判断'] || '').trim();
      if (!dec || LEAD_DECISIONS.indexOf(dec) < 0 || r.o['判断日時']) return;
      setCellByName_(t.sheet, hs, r.n, '判断日時', cellFor_('判断日時', now));
      if (!r.o['判断者'] && who) setCellByName_(t.sheet, hs, r.n, '判断者', cellFor_('判断者', who));
      if (!r.o['判断者'] && !who) noWho++;
      stamped++;
    });
    return { ok: true, stamped: stamped, noDecider: noWho };
  });
}
function runStampLeadDecisions() { guardAdmin_(); return showResult_('判断日時の記録', stampLeadDecisions()); }

// ---- TODAY_ACTIONS（1画面の「今日やること」。既存シートの行だけから作り、行を創作しない） ----
// 1法人1状態：状態の進み具合は「案件(3) > 返信(2) > 営業(1) > リード(0)」。
//  - 同じ節の中では、法人ごとに最も進んだ状態の1行だけを出す（法人ID。IDが無いときは正規化した組織名）
//  - 案件・返信の状態にある法人の、営業・リードの行は出さない（古い状態を混ぜない）。除外・再連絡禁止の法人の営業・リードの行も出さない
//  - 承認が無効（要再確認）・承認の有効期限切れ・期限切れのリードは「実行できる」行として出さない（要再確認として未判断の一覧に出す）
var TODAY_COLS = 8;
var PRIORITY_RANK_ = { S1: 0, S2: 1, S3: 2, A: 4, B: 5 };
var ACTIVE_CASE_STAGES_ = ['施工側確認', '現地調査', '見積提出', '成約', '施工完了', '報酬請求'];
var ACTIVE_REPLY_STATES_ = ['新着', '返信下書き済み', '施工パートナー確認待ち'];
function isQualWindow_(o) { return String(o.category || '') === 'qualification_window'; }   // 資格申請の受付：案件ではない（準備連絡として別枠）
function leadOpen_(o) { return ['保留', '除外'].indexOf(String(o['判断'] || '')) < 0; }
function leadNotExpired_(o, todayStr) {
  var raw = o.deadline, d = Object.prototype.toString.call(raw) === '[object Date]' ? dueDay_(raw) : String(raw || '').replace(/-/g, '/');
  return !d || d >= todayStr;
}
function approvalDays_() { return limitFromProp_('APPROVAL_VALID_DAYS', APPROVAL_VALID_DAYS); }
/** 承認・電話の判断が有効期限（既定30日）を過ぎているか。募集の期限（deadline）が過ぎたときも失効 */
function approvalExpired_(o, now) {
  if (LEAD_APPROVING.indexOf(String(o['判断'] || '').trim()) < 0) return false;
  now = now || new Date();
  if (!leadNotExpired_(o, dayStr_(now))) return true;                        // 募集の期限が過ぎた承認は、期限日の経過とともに失効する
  var at = cellDate_(o['判断日時']);
  return !!at && now.getTime() - at.getTime() > approvalDays_() * 86400000;
}
/** いま実行できる判断：承認・電話が有効期限切れなら「要再確認」として扱う */
function effectiveDecision_(o, now) {
  var d = String(o['判断'] || '').trim();
  return approvalExpired_(o, now) ? '要再確認' : d;
}
function leadUndecided_(o, now) { var d = effectiveDecision_(o, now); return !d || d === '要再確認'; }
function leadApproved_(o, now) { return LEAD_APPROVING.indexOf(effectiveDecision_(o, now)) >= 0; }
function textRef_(o, rowN) {
  var out = [];
  ['営業文面', '電話台本'].forEach(function (k) {
    var v = String(o[k] || '');
    out.push(k + '：' + (!v ? '未作成' : /^https?:\/\/\S+$/.test(v) ? v : 'あり（リード候補 ' + rowN + '行目）'));
  });
  return out;
}
function dueDay_(raw) { var d = cellDate_(raw); return d ? dayStr_(d) : ''; }
function sortLeads_(rows) {
  return rows.slice().sort(function (a, b) {
    var ra = PRIORITY_RANK_[a.o.priority], rb = PRIORITY_RANK_[b.o.priority];
    if (ra !== rb) return ra - rb;
    var da = String(a.o.deadline || '9999'), db = String(b.o.deadline || '9999');
    return da < db ? -1 : da > db ? 1 : (a.n - b.n);
  });
}

/**
 * TODAY_ACTIONS とサイドバーの共通のもと。{ today, sections:[{name, rows, limit, hidden, merged}], topLevel, blocked }。
 * rows の各行は8列の配列で、行の .meta = { kind, id, ck(法人キー), lv(状態の段階) } を持つ。読むだけで何も書かない
 */
function todayModel_(now) {
  now = now || new Date();
  var today = dayStr_(now);
  var T = function (n) { return (readTable_(n) || { rows: [] }).rows; };
  var leads = T('リード候補'), companies = T('法人'), cases = T('案件'), fees = T('報酬台帳'), replies = T('返信'), acts = T('営業活動');
  // 会社の同一判定は名前の表記ゆれ・支店・URL・メールドメイン・法人番号まで見る（除外・再連絡禁止の行を優先して当てる）
  var coKeys = companies.map(function (r) { return companyKeys_(r.o['法人名']); });
  var pickCk = function (broad, strict, fallback) {
    var b = broad.filter(function (r) { return isBlockedCo_(r.o); })[0];      // 拒否・除外した会社は広い照合で見逃さない
    if (b) return String(b.o['法人ID']);
    return strict.length === 1 ? String(strict[0].o['法人ID']) : fallback;     // 同じ会社と言えるのは厳密に1件だけ。複数は別扱い（人が確認）
  };
  var ckName = function (name) {
    var k = companyKeys_(name);
    if (!k.base) return '';
    var x = { name: name };
    return pickCk(companies.filter(function (r, i) { return sameCompanyName_(k, coKeys[i]); }), companies.filter(function (r) { return identityMatch_(coIdent_(r.o), x); }), 'N:' + normalizeCompanyName_(name));
  };
  var ckLead = function (o) {
    return pickCk(companiesOfLead_(o, companies), identityCompaniesOfLead_(o, companies), String(o.org || '') ? 'N:' + normalizeCompanyName_(o.org) : 'I:' + o.item_id);
  };
  var ckCase = function (o) { var id = String(o['法人ID'] || '').trim(); return COMPANY_ID_RE.test(id) ? id : ckName(o['会社名']); };
  var coById = {}; companies.forEach(function (r) { coById[String(r.o['法人ID'])] = r.o; });
  var topLevel = {}, blocked = {};
  var note = function (ck, lv) { if (ck && (topLevel[ck] || 0) < lv) topLevel[ck] = lv; };
  cases.forEach(function (r) { if (ACTIVE_CASE_STAGES_.indexOf(String(r.o['営業段階'])) >= 0) note(ckCase(r.o), 3); });
  replies.forEach(function (r) { if (ACTIVE_REPLY_STATES_.indexOf(String(r.o['状態'])) >= 0) note(String(r.o['法人ID']), 2); });
  companies.forEach(function (r) { if (isBlockedCo_(r.o)) blocked[String(r.o['法人ID'])] = true; });
  var tag = function (row, kind, id, ck, lv) { row.meta = { kind: kind, id: String(id || ''), ck: ck || '', lv: lv }; return row; };
  var model = { today: today, now: now, sections: [], topLevel: topLevel, blocked: blocked };
  var section = function (name, rows, limit, hidden) {
    rows.forEach(function (r) {         // 同じURLのホスト・同じ営業用メールの別の法人がある行には、「重複の可能性」を添える（統合はしない。人が確認する）
      var m = r.meta, co = m && m.kind === 'company' ? coById[m.id] : null;
      if (!co) return;
      var twins = sharedContactIds_(companies, co['公式URL'], co['営業用メール'], m.id);
      if (twins.length && String(r[2]).indexOf('重複の可能性') < 0) r[2] = String(r[2]) + '［重複の可能性：' + twins.slice(0, 3).join('・') + ' と同じURL・メール（要確認）］';
    });
    var kept = rows.filter(function (r) {
      var m = r.meta;
      if (!m || !m.ck || m.lv >= 2) return true;
      return !blocked[m.ck] && (topLevel[m.ck] || 0) < 2;           // 案件・返信の状態にある法人の営業・リード行／除外・再連絡禁止の法人の行は出さない
    });
    var best = {}, out = [], merged = 0;
    kept.forEach(function (r) {
      var ck = r.meta && r.meta.ck;
      if (!ck) { out.push(r); return; }
      var i = best[ck];
      if (i === undefined) { best[ck] = out.length; out.push(r); return; }
      merged++;
      if (r.meta.lv > out[i].meta.lv) out[i] = r;
    });
    model.sections.push({ name: name, rows: out, limit: limit || 10, hidden: !!hidden, merged: merged });
  };
  var leadRow = function (r, nextOverride) {
    var o = r.o, t = textRef_(o, r.n), eff = effectiveDecision_(o, now);
    var next = nextOverride || o.next_action || '';
    if (eff === '要再確認') next = '【要再確認】' + (String(o['判断無効理由'] || '') || '承認の有効期限（' + approvalDays_() + '日）が切れました') + '。内容を見直して承認し直す';
    var org = String(o.org || '');
    return tag([o.priority + '／' + o.gate_status, String(o.title || '') + (org ? '（' + org + '）' : ''), o.why_now || '', o.source_url || '', next, t[0], t[1], o.item_id || ''], 'lead', o.item_id, ckLead(o), 0);
  };
  var openLeads = leads.filter(function (r) { return leadOpen_(r.o) && r.o.gate_status !== 'fail' && leadNotExpired_(r.o, today); });
  var undecided = openLeads.filter(function (r) { return leadUndecided_(r.o, now); });
  // 1. 今日営業するべき上位5件：gate=pass で、承認が有効（または未判断）のリード＋次回行動日が今日以前の法人。要再確認は含めない
  var cand = [];
  openLeads.filter(function (r) { return r.o.gate_status === 'pass' && !isQualWindow_(r.o) && effectiveDecision_(r.o, now) !== '要再確認'; }).forEach(function (r) { cand.push({ rank: PRIORITY_RANK_[r.o.priority], key: String(r.o.deadline || '9999'), row: leadRow(r) }); });
  companies.forEach(function (r) {
    var due = dueDay_(r.o['次回行動日']);
    if (!due || due > today || String(r.o['営業段階']) === '失注' || /^yes$/i.test(String(r.o['除外'] || '')) || truthy_(r.o['再連絡禁止'])) return;
    cand.push({ rank: 3, key: due, row: tag(['法人／' + (r.o['営業段階'] || ''), String(r.o['法人名'] || ''), '次回行動日 ' + due + ' になった', r.o['公式URL'] || '', r.o['次回行動'] || '（次回行動が未記入）', '', '', r.o['法人ID'] || ''], 'company', r.o['法人ID'], String(r.o['法人ID']), 1) });
  });
  cand.sort(function (a, b) { return a.rank !== b.rank ? a.rank - b.rank : (a.key < b.key ? -1 : a.key > b.key ? 1 : 0); });
  section('今日営業するべき上位5件', cand.map(function (c) { return c.row; }), 5);
  section('現在募集中の案件（S1）', sortLeads_(openLeads.filter(function (r) { return r.o.priority === 'S1'; })).map(function (r) { return leadRow(r); }));
  section('新たに発見した協力業者募集（S2）', sortLeads_(undecided.filter(function (r) { return r.o.priority === 'S2' && !isQualWindow_(r.o); })).map(function (r) { return leadRow(r); }));
  section('新規営業候補', sortLeads_(undecided.filter(function (r) { return ['S3', 'A', 'B'].indexOf(r.o.priority) >= 0 && !isQualWindow_(r.o); })).map(function (r) { return leadRow(r); }));
  // 資格申請の受付（案件ではない）：施工パートナーへの準備連絡。期限があるものを期限の近い順に（期限なし・随時は後ろ）
  var qual = openLeads.filter(function (r) { return isQualWindow_(r.o); }).sort(function (a, b) {
    var da = String(a.o.deadline || '9999'), db = String(b.o.deadline || '9999');
    return da < db ? -1 : da > db ? 1 : a.n - b.n;
  });
  section('資格申請の受付（案件ではない・施工側への準備連絡）', qual.map(function (r) {
    return leadRow(r, '施工側へ資格申請の受付を共有する' + (r.o.deadline ? '（締切 ' + r.o.deadline + '）' : '（期限の記載なし）'));
  }));
  // 5. 施工パートナーへの確認待ち：施工側確認の案件／工種で確認待ちのリード／判断が「施工側確認」のリード／返信から来たもの
  var partnerRows = [];
  cases.filter(function (r) { return String(r.o['営業段階']) === '施工側確認'; }).forEach(function (r) {
    partnerRows.push(tag(['案件／施工側確認', String(r.o['案件番号'] || '') + ' ' + String(r.o['物件エリア'] || ''), '営業段階が「施工側確認」', '', '施工パートナーに対応可否を確認する', '', '', r.o['案件番号'] || ''], 'case', r.o['案件番号'], ckCase(r.o), 3));
  });
  leads.filter(function (r) { return !isQualWindow_(r.o) && r.o.gate_status !== 'fail' && leadNotExpired_(r.o, today) && String(r.o['判断']) !== '除外' && (String(r.o['判断']) === '施工側確認' || (r.o.gate_status === '確認待ち' && /(^|\| )trade:/.test(String(r.o.gate_reasons || '')))); })
    .forEach(function (r) { partnerRows.push(leadRow(r, '工種を確認する：' + String(r.o.gate_reasons || ''))); });
  replies.filter(function (r) { return String(r.o['状態']) === '施工パートナー確認待ち'; }).forEach(function (r) {
    var co = coById[String(r.o['法人ID'])] || {};
    partnerRows.push(tag(['返信／' + r.o['分類'], String(co['法人名'] || ''), '返信の分類：' + r.o['分類'] + '（' + r.o['根拠'] + '）', co['公式URL'] || '', r.o['引き継ぎ日時'] ? '施工パートナーの回答を待つ' : '引き継ぎカードを作って施工パートナーへ渡す', '', '', r.o['返信ID'] || ''], 'reply', r.o['返信ID'], String(r.o['法人ID']), 2));
  });
  section('施工パートナーへの確認待ち', partnerRows);
  // 6. 返信・見積・成約待ち
  var wait = [];
  companies.filter(function (r) { return ['返信あり', '商談', '案件相談'].indexOf(String(r.o['営業段階'])) >= 0 && !/^yes$/i.test(String(r.o['除外'] || '')); }).forEach(function (r) {
    wait.push(tag(['法人／' + r.o['営業段階'], String(r.o['法人名'] || ''), '営業段階：' + r.o['営業段階'] + (r.o['最終接触日'] ? '（最終接触 ' + dayStr_(cellDate_(r.o['最終接触日']) || now) + '）' : ''), r.o['公式URL'] || '', r.o['次回行動'] || '（次回行動が未記入）', '', '', r.o['法人ID'] || ''], 'company', r.o['法人ID'], String(r.o['法人ID']), 1));
  });
  cases.filter(function (r) { return ['現地調査', '見積提出'].indexOf(String(r.o['営業段階'])) >= 0; }).forEach(function (r) {
    wait.push(tag(['案件／' + r.o['営業段階'], String(r.o['案件番号'] || '') + ' ' + String(r.o['物件エリア'] || ''), '営業段階：' + r.o['営業段階'], '', r.o['営業段階'] === '見積提出' ? '見積の返事・成約を確認する' : '現地調査の結果を確認する', '', '', r.o['案件番号'] || ''], 'case', r.o['案件番号'], ckCase(r.o), 3));
  });
  section('返信・見積・成約待ち', wait);
  // 7. 報酬請求・入金待ち
  var feeRows = [], feeNext = { '未請求': '請求書を出す', '請求済': '入金を確認する', '差異あり': '請求額と入金額の差異を確認する' };
  var caseCoId = {}; cases.forEach(function (r) { caseCoId[String(r.o['案件番号'])] = ckCase(r.o); });
  var feeCk = function (r) { var id = String(r.o['法人ID'] || '').trim(); return COMPANY_ID_RE.test(id) ? id : (caseCoId[String(r.o['案件ID'])] || ''); };
  fees.filter(function (r) { return !!feeNext[String(r.o['状態'])]; }).forEach(function (r) {
    var due = r.o['入金予定日'] ? dueDay_(r.o['入金予定日']) : '';
    feeRows.push(tag(['報酬／' + r.o['状態'], String(r.o['報酬ID'] || '') + ' 案件 ' + String(r.o['案件ID'] || ''), '状態：' + r.o['状態'] + (due ? '（入金予定日 ' + due + '）' : ''), '', feeNext[String(r.o['状態'])], '', '', r.o['報酬ID'] || ''], 'fee', r.o['報酬ID'], feeCk(r), 3));
  });
  section('報酬請求・入金待ち', feeRows);
  // ---- アウトバウンド営業 ----
  var leadFor = function (co) { var hits = leads.filter(function (r) { return leadMatchesCompany_(co, r.o); }); return (hits.filter(function (r) { return r.o.gate_status === 'pass'; })[0] || hits[0] || { o: {} }).o; };
  var approved = {}, stale = {}, valid = approvalDays_() * 86400000;
  acts.forEach(function (r) {
    if (!String(r.o['承認者'] || '').trim() || ['返信受信', 'LP未接続'].indexOf(String(r.o['結果'])) >= 0) return;
    var d = cellDate_(r.o['承認日時'] || r.o['日時']), cid = String(r.o['法人ID']);
    if (d && now.getTime() - d.getTime() > valid && !String(r.o['参照タグ'] || '').trim()) { stale[cid] = true; return; }     // 下書きを作らないまま期限が切れた承認は、承認とは数えない
    approved[cid] = true;
  });
  var ready = companies.filter(function (r) {
    return String(r.o['次回行動']).trim() === '初回連絡' && !approved[String(r.o['法人ID'])] && !isBlockedCo_(r.o) && String(r.o['営業段階']) !== '失注' &&
      !blockedTwin_(r.o, companies) && !outreachGateProblem_(r.o, '', now, leads);       // 同じ会社の拒否・除外、同じ会社のリードのゲート（sales_route を含む）で止まるものは出さない
  });
  section('営業連絡の承認待ち', ready.map(function (r) {
    var l = leadFor(r.o), ch = String(r.o['提案チャネル'] || '') || String(l.sales_channel || '') || '（未設定）';
    var txt = String(r.o['提案文面'] || l['営業文面'] || ''), tel = String(r.o['提案電話台本'] || l['電話台本'] || '');
    return tag(['法人／' + ch, String(r.o['法人名'] || ''), '次回行動が「初回連絡」で、承認済みの営業活動がない（チャネル：' + ch + '）' + (stale[String(r.o['法人ID'])] ? '［前回の承認は有効期限切れ］' : ''), r.o['取得元URL'] || r.o['公式URL'] || '', '文面を確認し、承認者を入れて下書きを作る（送るのは自分）', txt || '（文面が未作成）', tel || '（電話台本が未作成）', r.o['法人ID'] || ''], 'company', r.o['法人ID'], String(r.o['法人ID']), 1);
  }));
  var replyRow = function (r, next) {
    var co = coById[String(r.o['法人ID'])] || {};
    return tag(['返信／' + r.o['分類'], String(co['法人名'] || ''), '分類：' + r.o['分類'] + '（根拠：' + r.o['根拠'] + '）' + (truthy_(r.o['別ドメイン']) ? '［別ドメイン：要確認］' : ''), co['公式URL'] || '', next, r.o['返信下書き文'] || '', r.o['日程候補'] || '', r.o['返信ID'] || ''], 'reply', r.o['返信ID'], String(r.o['法人ID']), 2);
  };
  section('新着返信', replies.filter(function (r) { return String(r.o['状態']) === '新着'; }).map(function (r) { return replyRow(r, '読んで確認する。返信が要るなら返信下書きを作る（メニュー）。自動では何も送らない'); }));
  section('商談希望', replies.filter(function (r) { return String(r.o['分類']) === '商談希望' && String(r.o['状態']) !== '対応済み'; }).map(function (r) { return replyRow(r, '候補日（右端の台本欄）を確認して返信下書きを作る。日程が決まったら予定は自分で作る'); }));
  section('施工側への引き継ぎ待ち', replies.filter(function (r) { return String(r.o['状態']) === '施工パートナー確認待ち' && !String(r.o['引き継ぎ日時'] || '').trim(); }).map(function (r) { return replyRow(r, '引き継ぎカードを作って施工パートナーへ渡す（同意前は連絡先なし）'); }));
  var qw = [];
  cases.filter(function (r) { return String(r.o['法人ID'] || '').trim() && ['見積提出', '成約', '施工完了', '報酬請求'].indexOf(String(r.o['営業段階'])) >= 0; }).forEach(function (r) {
    qw.push(tag(['案件／' + r.o['営業段階'], String(r.o['案件番号'] || '') + ' ' + String(r.o['物件エリア'] || ''), '営業から来た案件（法人 ' + r.o['法人ID'] + '）：' + r.o['営業段階'], '', { '見積提出': '見積の返事・成約を確認する', '成約': '施工完了を確認し、報酬を請求する', '施工完了': '報酬請求の準備をする', '報酬請求': '入金を確認する' }[String(r.o['営業段階'])], '', '', r.o['案件番号'] || ''], 'case', r.o['案件番号'], ckCase(r.o), 3));
  });
  var caseCo = {}; cases.forEach(function (r) { if (String(r.o['法人ID'] || '').trim()) caseCo[String(r.o['案件番号'])] = true; });
  fees.filter(function (r) { return !!feeNext[String(r.o['状態'])] && (caseCo[String(r.o['案件ID'])] || String(r.o['法人ID'] || '').trim()); }).forEach(function (r) {
    qw.push(tag(['報酬／' + r.o['状態'], String(r.o['報酬ID'] || '') + ' 案件 ' + String(r.o['案件ID'] || ''), '状態：' + r.o['状態'], '', feeNext[String(r.o['状態'])], '', '', r.o['報酬ID'] || ''], 'fee', r.o['報酬ID'], feeCk(r), 3));
  });
  section('見積・報酬請求・入金待ち', qw);
  // 削除待ち：システムから削除できなかった下書き、および、シートを直接書き換えて除外・再連絡禁止にしたのに、未送信の下書きの行が残っている法人
  section('Gmail下書きの削除待ち（拒否した法人・人が Gmail で削除）', acts.filter(function (r) {
    return String(r.o['結果']) === 'Gmail下書きの削除待ち' || (String(r.o['送信状態']) === '下書き' && !!blocked[String(r.o['法人ID'])]);
  }).map(function (r) {
    var co = coById[String(r.o['法人ID'])] || {}, direct = String(r.o['結果']) !== 'Gmail下書きの削除待ち';
    return tag(['拒否／削除待ち', String(co['法人名'] || ''), (direct ? '除外・再連絡禁止の法人に、未送信の下書きの行が残っています（' : '営業連絡を拒否された法人の未送信の下書き（') + r.o['参照タグ'] + '）' + (direct ? '。下書きを削除し、行を「取消」にする' : '。システムからは削除できなかった'), '', 'Gmail の下書きを開いて削除する', '', '', r.o['活動ID'] || ''], 'draft', r.o['活動ID'], '', 0);
  }));
  // 画面（サイドバー）専用：次回連絡が必要な法人（次回行動日・再営業予定日が今日以前）。シートには出さない
  var due = [];
  companies.forEach(function (r) {
    var d1 = dueDay_(r.o['次回行動日']), d2 = dueDay_(r.o['再営業予定日']), d = d1 && d1 <= today ? d1 : (d2 && d2 <= today ? d2 : '');
    if (!d || /^yes$/i.test(String(r.o['除外'] || '')) || truthy_(r.o['再連絡禁止'])) return;
    if (String(r.o['営業段階']) === '失注' && !(d2 && d2 <= today)) return;
    due.push(tag(['法人／' + (r.o['営業段階'] || ''), String(r.o['法人名'] || ''), (d1 && d1 <= today ? '次回行動日 ' : '再営業予定日 ') + d + ' になった', r.o['公式URL'] || '', (d1 && d1 <= today ? r.o['次回行動'] : '') || '（次回行動が未記入）', '', '', r.o['法人ID'] || ''], 'company', r.o['法人ID'], String(r.o['法人ID']), 1));
  });
  section('次回連絡が必要な会社', due, 10, true);
  return model;
}

/** TODAY_ACTIONS を作り直す（人が見るだけのシート。何も送らない） */
function buildTodayActions() { guardAdmin_(); return buildTodayActionsCore_(); }
/** 時間トリガー専用（毎朝6時台） */
function buildTodayActionsTrigger_() { return buildTodayActionsCore_(); }
function buildTodayActionsCore_() {
  return withLock_(function () {
    var ss = SpreadsheetApp.openById(prop_('SHEET_ID'));
    var now = new Date(), today = dayStr_(now);
    var model = todayModel_(now);
    var out = [], bold = [], none = [['該当なし（0件）', '', '', '', '', '', '', '']], counts = {};
    model.sections.filter(function (sec) { return !sec.hidden; }).forEach(function (sec) {
      var shown = sec.rows.slice(0, sec.limit);
      bold.push(out.length + 1);
      out.push([sec.name + '（' + sec.rows.length + '件' + (sec.rows.length > shown.length ? '・上位' + shown.length + '件を表示' : '') + '）', '', '', '', '', '', '', '']);
      out.push(['区分', '件名・相手', 'なぜ今', '根拠URL', '次にやること', '営業文面', '電話台本', 'ID']);
      (shown.length ? shown : none).forEach(function (r) { out.push(r.slice(0, TODAY_COLS)); });
      counts[sec.name] = sec.rows.length;
    });
    var wt = workTimeSummary_(now);
    out.unshift(['TODAY_ACTIONS　' + today + '　（自動作成。ここは見るだけ。編集は各シートで）', '', '', '', wt.text, '', '', '']);
    bold = bold.map(function (n) { return n + 1; }); bold.unshift(1);
    var values = out.map(function (row) { return row.map(function (v) { return cell_(typeof v === 'string' ? v.slice(0, 600) : v); }); });
    var sh = ss.getSheetByName(TODAY_SHEET) || ss.insertSheet(TODAY_SHEET);
    sh.clear();
    sh.getRange(1, 1, values.length, TODAY_COLS).setValues(values);
    try { bold.forEach(function (n) { sh.getRange(n, 1, 1, TODAY_COLS).setFontWeight('bold'); }); sh.setFrozenRows(1); } catch (e) { /* 見た目の設定に失敗しても内容は使える */ }
    return { ok: true, rows: values.length, counts: counts };
  });
}
function runBuildTodayActions() { guardAdmin_(); return showResult_('TODAY_ACTIONS を作り直しました', buildTodayActions()); }
/** 任意：毎朝6時台に TODAY_ACTIONS を自動で作り直す時間トリガーを作る（何度実行しても1つだけ） */
function installTodayTrigger() {
  guardAdmin_();
  ScriptApp.getProjectTriggers().forEach(function (t) { if (t.getHandlerFunction() === 'buildTodayActionsTrigger_') ScriptApp.deleteTrigger(t); });
  ScriptApp.newTrigger('buildTodayActionsTrigger_').timeBased().everyDays(1).atHour(6).inTimezone(TZ).create();
  return showResult_('時間トリガー', { ok: true, message: '毎朝6時台に TODAY_ACTIONS を作り直します' });
}

// =====================================================================
// LP（ランディングページ）の振り分けと接続チェック
//  - 営業文面の {LP_URL} は、セグメントごとのLP＋追跡パラメータ（utm_source=sales／utm_medium=email|form|phone／utm_campaign／ref=法人ID）に置き換える
//  - LP_BASE_URL（スクリプト プロパティ）が未設定、またはデモのURL（github.io など）で、PRODUCTION_LP_OK が true でないときは、下書きを作らない
// =====================================================================
function lpBase_() { return str_(prop_('LP_BASE_URL', ''), 300).trim().replace(/\/+$/, ''); }
function isDemoHost_(url) {
  var h = urlHost_(url);
  return !h || /(^|\.)(github\.io|localhost|invalid|test|local)$/.test(h) || /^(127\.|0\.0\.0\.0|10\.|192\.168\.)/.test(h) || /^(example\.(com|org|net))$/.test(h) || /(^|\.)example\.(com|org|net)$/.test(h);
}
/** セグメント名 → LPのパス（コードの既定。エンジン側がテンプレートの対応表から lp_path を渡してくるときは、そちらを使う） */
function lpPathFor_(segment) { return LP_DEFAULT_ROUTES[str_(segment, 40).trim()] || str_(prop_('LP_DEFAULT_PATH', ''), 100).trim(); }   // 未知のセグメントは、LP_DEFAULT_PATH（任意）があればそこへ。無ければ「LP未接続」
/** LPを使ってよいか。{ ok, detail }。ok でないときは「LP未接続」 */
function lpStatus_(lpPath) {
  var base = lpBase_();
  if (!base || !/^https:\/\//i.test(base)) return { ok: false, detail: 'LP_BASE_URL（本番のLPのURL）が未設定です' };
  if (!lpPath) return { ok: false, detail: '送り先のLPが決まっていません（セグメント未確定）' };
  if (isDemoHost_(base) && !truthy_(prop_('PRODUCTION_LP_OK', ''))) return { ok: false, detail: 'LP_BASE_URL がデモのURLです（本番のLPに切り替えるまで PRODUCTION_LP_OK は true にしないでください）' };
  return { ok: true, detail: '' };
}
/** LP のURL（追跡パラメータ付き）。medium は email／form／phone */
function lpUrl_(lpPath, medium, companyId) {
  var base = lpBase_();
  if (!base || !lpPath) return '';
  var path = String(lpPath), frag = '', i = path.indexOf('#');
  if (i >= 0) { frag = path.slice(i); path = path.slice(0, i); }
  var q = 'utm_source=sales&utm_medium=' + encodeURIComponent(medium) + '&utm_campaign=' + LP_CAMPAIGN + '&ref=' + encodeURIComponent(companyId || '');
  return base + path + (path.indexOf('?') >= 0 ? '&' : '?') + q + frag;
}
/** 文面の {LP_URL}・{法人ID} を置き換える（LPが未接続のときは、置き換えずそのまま返す） */
function fillLp_(text, lpPath, medium, companyId) {
  var url = lpUrl_(lpPath, medium, companyId);
  return String(text || '').split('{LP_URL}').join(url || '{LP_URL}').split('{法人ID}').join(companyId || '{法人ID}');
}
/** 「LP未接続」を営業活動に記録する（下書きは作らない・承認者は入れない＝接触や承認に数えない）。同じ日に同じ法人へは1回だけ */
function recordLpDisconnected_(cid, who, detail, route, now) {
  return withLock_(function () {
    var t = mustTable_('営業活動'), today = dayStr_(now);
    var dup = t.rows.filter(function (r) { return String(r.o['法人ID']) === cid && String(r.o['結果']) === 'LP未接続' && dueDay_(r.o['日時']) === today; });
    if (dup.length) return dup[0].o['活動ID'];
    return appendActivityLocked_({ '法人ID': cid, '担当者': who, '手段': 'メール', '内容要約': 'LP未接続のため、営業文面の下書きを作らなかった：' + str_(detail, 150), '結果': 'LP未接続', '経路': str_(route, 60) }, now, '', false).id;
  });
}

// =====================================================================
// 施工能力（施工パートナーの対応範囲）：1行1項目の台帳。工種ごとに 確認済み／音声で言及／未確認／対応不可 と、根拠・確認日を持つ。
// lead-engine のゲートは、ここから書き出した JSON（exportCapability_）を読む。台帳を変えるとゲートが変わる
// =====================================================================
var EHIME_AREAS_ = ['松山市', '今治市', '新居浜市', '西条市', '四国中央市', '宇和島市', '八幡浜市', '大洲市', '伊予市', '東温市', '西予市', '上島町', '久万高原町', '松前町', '砥部町', '内子町', '伊方町', '松野町', '鬼北町', '愛南町'];
var CAP_SEED_ = [
  { '区分': '工種', '項目': '一般的な建物修繕', '状態': '確認済み', '根拠': 'オーナー報告' },
  { '区分': '工種', '項目': '詳細な内装', '状態': '確認済み', '根拠': 'オーナー報告' },
  { '区分': '工種', '項目': '外壁修繕', '状態': '確認済み', '根拠': 'オーナー報告' },
  { '区分': '工種', '項目': '屋根', '状態': '音声で言及', '根拠': '音声メモ（オーナー）' },
  { '区分': '工種', '項目': '小修繕', '状態': '音声で言及', '根拠': '音声メモ（オーナー）' },
  { '区分': '工種', '項目': '塗装', '状態': '未確認' }, { '区分': '工種', '項目': '防水', '状態': '未確認' }, { '区分': '工種', '項目': '給排水・設備', '状態': '未確認' },
  { '区分': '工種', '項目': '電気', '状態': '未確認' }, { '区分': '工種', '項目': '解体', '状態': '未確認' }, { '区分': '工種', '項目': '外構・舗装', '状態': '未確認' },
  { '区分': '対応エリア', '項目': '愛媛県全域', '状態': 'オーナー決定', '根拠': 'オーナー決定（施工側確認待ち）' },
  { '区分': '最低受注規模', '項目': '最低受注規模', '状態': '未確認' }, { '区分': '繁忙期の空き状況', '項目': '繁忙期の空き状況', '状態': '未確認' },
  { '区分': '資格・許可', '項目': '資格・許可', '状態': '未確認' }, { '区分': '現調条件', '項目': '現調条件', '状態': '未確認' }, { '区分': '見積条件', '項目': '見積条件', '状態': '未確認' },
  { '区分': '写真報告可否', '項目': '写真報告可否', '状態': '未確認' }, { '区分': '対応不可事項', '項目': '対応不可事項', '状態': '未確認' }
];
function ensureCapabilitySheet_(ss) {
  var sh = ss.getSheetByName(CAP_SHEET);
  if (!sh) {
    sh = ensureSheet_(ss, CAP_SHEET, CAP_HEADERS);
    CAP_SEED_.forEach(function (r) { appendObj_(sh, CAP_HEADERS, r); });
  } else ensureHeaders_(sh, CAP_HEADERS);
  setList_(sh, CAP_HEADERS, '状態', CAP_STATES);
  return sh;
}
/** 台帳の行（シートが無い・空のときは初期値）。{区分, 項目, 内容, 状態, 根拠, 確認日, 確認者} の配列 */
function capRows_() {
  var t = readTable_(CAP_SHEET);
  var rows = t && t.rows.length ? t.rows.map(function (r) { return r.o; }) : CAP_SEED_;
  return rows.map(function (o) { var c = {}; CAP_HEADERS.forEach(function (h) { c[h] = o[h] === undefined ? '' : o[h]; }); if (!c['状態']) c['状態'] = '未確認'; return c; });
}
var CAP_STATE_ENGINE_ = { '確認済み': 'confirmed', '音声で言及': 'voice', '未確認': 'unconfirmed', '対応不可': 'unavailable', 'オーナー決定': 'unconfirmed' };
function capTradeName_(item) { return item === '詳細な内装' ? '内装' : String(item); }     // 台帳の名前 → エンジンの工種名
function capNames_(text) { return String(text || '').split(/[、,，\n\/・]+/).map(function (x) { return x.trim(); }).filter(Boolean); }
/**
 * lead-engine の capability.json の形（trades／core_areas／case_areas／qualifications_held／unstated_qualifications_ok）。
 * 返すのは施工能力のデータだけ（顧客・法人・案件のデータは含めない）。エリアは「確認済み」「オーナー決定」のとき通す（オーナー決定は、施工側確認待ちとして台帳に残る）
 */
function exportCapability_() {
  var rows = capRows_(), out = { trades: {}, core_areas: [], case_areas: [], qualifications_held: [], unstated_qualifications_ok: false, ledger: { unconfirmed: [] } };
  rows.forEach(function (r) {
    var k = r['区分'], st = r['状態'];
    if (k === '工種') out.trades[capTradeName_(r['項目'])] = CAP_STATE_ENGINE_[st] || 'unconfirmed';
    else if (k === '対応エリア') {
      var names = /愛媛県全域/.test(r['項目'] + r['内容']) ? EHIME_AREAS_ : capNames_(r['内容'] || r['項目']).filter(function (n) { return EHIME_AREAS_.indexOf(n) >= 0; });
      if (st === '確認済み' || st === 'オーナー決定') names.forEach(function (n) { if (out.core_areas.indexOf(n) < 0) out.core_areas.push(n); });
      else if (st === '音声で言及') names.forEach(function (n) { if (out.case_areas.indexOf(n) < 0) out.case_areas.push(n); });
    } else if (k === '資格・許可' && st === '確認済み') capNames_(r['内容']).forEach(function (n) { if (out.qualifications_held.indexOf(n) < 0) out.qualifications_held.push(n); });
    if (st !== '確認済み') out.ledger.unconfirmed.push(k + '：' + r['項目'] + '（' + st + '）');
  });
  return out;
}
/** 台帳を1項目更新する（状態・根拠・確認日・確認者）。変更は判断履歴には載せない（台帳自身が根拠と確認日を持つ） */
function updateCapability_(kind, item, patch, who, now) {
  if (CAP_STATES.indexOf(str_(patch['状態'])) < 0) return fail_('invalid', '状態の値が不正です');
  if (['確認済み', '音声で言及', '対応不可'].indexOf(patch['状態']) >= 0 && !str_(patch['根拠']).trim()) return fail_('invalid', '根拠が必要です');
  return withLock_(function () {
    var t = readTable_(CAP_SHEET);
    if (!t) return fail_('setup', 'setupSales を実行してください');
    for (var i = 0; i < t.rows.length; i++) {
      var r = t.rows[i];
      if (String(r.o['区分']) !== kind || String(r.o['項目']) !== item) continue;
      var vals = { '状態': patch['状態'], '根拠': str_(patch['根拠'], 200), '確認日': str_(patch['確認日'], 20) || dayStr_(now || new Date()), '確認者': str_(who, 100) };
      if (patch['内容'] !== undefined) vals['内容'] = str_(patch['内容'], 300);
      Object.keys(vals).forEach(function (k) { setCellByName_(t.sheet, t.headers, r.n, k, cellFor_(k, vals[k])); });
      return { ok: true };
    }
    return fail_('not_found', '台帳に項目がありません');
  });
}
function capLookup_(kind, item) {
  var hit = null;
  capRows_().forEach(function (r) { if (r['区分'] === kind && (r['項目'] === item || capTradeName_(r['項目']) === item)) hit = r; });
  return hit;
}
var CASE_TRADE_MAP_ = { '外壁': '外壁修繕', '屋根': '屋根', '内装': '内装', 'クロス': '内装', '塗装': '塗装', '防水': '防水', '修繕': '一般的な建物修繕', '改修': '一般的な建物修繕', '補修': '一般的な建物修繕', '原状回復': '一般的な建物修繕', 'リフォーム': '一般的な建物修繕' };
/**
 * 施工パートナーへの確認依頼の文面。key は 案件番号（MAT-…）か 法人ID（C-…）か リードのitem_id。必要な項目だけを書く：
 *  - 案件：案件カード（個人情報は伏せる＝buildCaseCard_ と同じ）＋ その案件の工種／エリア／（未確認なら）最低受注規模・現調条件・見積条件
 *  - 法人・リード：法人名・市町と、確認したい工種・エリアだけ（連絡先は載せない）
 * 写真・顧客データを渡すには、顧客の同意（返信シートの「顧客同意(共有)」）が必要。opts = { sharePhotos, shareCustomer, deadline }
 */
function buildPartnerQuestion_(key, opts) {
  opts = opts || {};
  key = str_(key, 60).trim();
  var ctx = { lines: [], trades: [], area: '', isCase: false };
  var c;
  if (/^[A-Z]+-\d{8}-\d+$/.test(key) || findCaseRow_(key)) {
    c = findCaseRow_(key);
    if (!c) return fail_('not_found', '案件が見つかりません');
    var cardRes = buildCaseCard_(key, opts.deadline);
    if (!cardRes.ok) return cardRes;
    ctx.isCase = true; ctx.head = cardRes.text; ctx.area = addressParts_(c.row.o['物件住所']).municipality || str_(c.row.o['物件エリア'], 30);
    var seen = {};
    extractTrades_(String(c.row.o['相談内容'] || '') + ' ' + String(c.row.o['補足説明'] || '')).forEach(function (w) { var n = CASE_TRADE_MAP_[w] || w; if (!seen[n]) { seen[n] = 1; ctx.trades.push(n); } });
    if (opts.sharePhotos || opts.shareCustomer) {
      var consent = (readTable_('返信') || { rows: [] }).rows.some(function (r) { return String(r.o['案件番号']) === key && truthy_(r.o['顧客同意(共有)']); });
      if (!consent) return fail_('consent', '顧客の同意が記録されていないため、写真・顧客データは渡せません（返信シートの「顧客同意(共有)」）');
      if (opts.shareCustomer) {
        var acc = buildCaseCardAccepted_(key, opts.deadline, { includeContact: true });
        if (!acc.ok) return fail_('consent', '顧客データを渡せる段階ではありません：' + str_(acc.error, 100));
        ctx.head = acc.text;
      } else {
        var folder = str_(c.row.o['写真フォルダ'], 300).trim();
        if (/^https:\/\/\S+$/.test(folder)) ctx.head += '\n写真フォルダ：' + folder;
      }
    }
  } else if (COMPANY_ID_RE.test(key)) {
    var f = findCompanyById_(key);
    if (!f) return fail_('not_found', '法人が見つかりません');
    var nm = normalizeCompanyName_(f.row.o['法人名']);
    var lead = null;
    (readTable_('リード候補') || { rows: [] }).rows.forEach(function (r) { if (!lead && normalizeCompanyName_(r.o.org) === nm) lead = r.o; });
    ctx.head = '【法人】' + str_(f.row.o['法人名'], 100) + '（' + str_(f.row.o['所在地(市町)'], 30) + '）';
    if (lead) { ctx.trades = capNames_(lead.trades); ctx.area = str_(lead.area, 30); }
  } else {
    var lf = (readTable_('リード候補') || { rows: [] }).rows.filter(function (r) { return String(r.o.item_id) === key; })[0];
    if (!lf) return fail_('not_found', '案件・法人・候補が見つかりません');
    ctx.head = '【候補】' + str_(lf.o.title, 100) + (lf.o.org ? '（' + str_(lf.o.org, 60) + '）' : '');
    ctx.trades = capNames_(lf.o.trades); ctx.area = str_(lf.o.area, 30);
  }
  var asks = [];
  ctx.trades.forEach(function (n) {
    var row = capLookup_('工種', n);
    if (!row) asks.push('工種「' + n + '」：台帳にありません。対応できますか（条件があれば）');
    else if (row['状態'] !== '確認済み') asks.push('工種「' + n + '」：現在の台帳は「' + row['状態'] + '」。対応できますか（条件があれば）');
  });
  var areaRow = capRows_().filter(function (r) { return r['区分'] === '対応エリア'; })[0];
  if (areaRow && areaRow['状態'] !== '確認済み') asks.push('対応エリア：台帳は「' + areaRow['項目'] + '」（' + areaRow['状態'] + '）。' + (ctx.area ? ctx.area + 'は対応できますか' : '全域で対応できますか'));
  else if (ctx.area && !areaRow) asks.push('対応エリア：' + ctx.area + 'は対応できますか');
  if (ctx.isCase) ['最低受注規模', '現調条件', '見積条件'].forEach(function (k) { var r = capLookup_(k, k); if (!r || r['状態'] === '未確認') asks.push(k + '：台帳は未確認です。教えてください'); });
  if (!asks.length) asks.push('台帳の範囲で対応できる見込みです。日程と現地調査の最短日を教えてください');
  var text = '【施工パートナーへの確認依頼】\n' + ctx.head + '\n\n確認したいこと：\n' + asks.map(function (a) { return '・' + a; }).join('\n') + '\n\n回答期限：' + (str_(opts.deadline, 40).trim() || '【要設定】') + '\n※ 対応可否・金額・工期は、回答があるまで先方に約束しません。';
  return { ok: true, text: text, asks: asks };
}

// =====================================================================
// 判断（リード候補）の変更：すべて検証 → 判断履歴
// =====================================================================
function findLead_(itemId) {
  var t = readTable_('リード候補');
  if (!t) return null;
  var id = str_(itemId, 60);
  for (var i = 0; i < t.rows.length; i++) if (String(t.rows[i].o['item_id']) === id) return { table: t, row: t.rows[i] };
  return null;
}
/** リードに当たる法人（法人シートの行）。同一判定（identityMatch_：法人ID・法人番号・名前の完全一致）だけで決める。候補が2件以上（曖昧）のときは null（人が選ぶ。leadCompanyAmbiguous_ で判別） */
function companyForLead_(lead) {
  var t = readTable_('法人');
  if (!t) return null;
  var hits = identityCompaniesOfLead_(lead, t.rows);
  return hits.length === 1 ? { table: t, row: hits[0] } : null;
}
function leadCompanyAmbiguous_(lead) {
  var t = readTable_('法人');
  return !!t && identityCompaniesOfLead_(lead, t.rows).length > 1;
}
/** ブロック用：リードに当たりうる、除外・再連絡禁止の法人（広い照合）。無ければ null */
function blockedCompanyOfLead_(lead) {
  var t = readTable_('法人');
  if (!t) return null;
  var hits = companiesOfLead_(lead, t.rows).filter(function (r) { return isBlockedCo_(r.o); });
  return hits.length ? { table: t, row: hits[0] } : null;
}
/**
 * リード候補の「判断」を変える。承認・電話にできるのは：ゲートが pass／期限内／営業チャネル（EMAIL_OK・FORM_OK・PHONE_FIRST）の記録がある／法人が除外・再連絡禁止でない、ときだけ。
 * 判断者は actor_（Session のメール、無ければ approver）。判断日時を入れ、判断履歴に残す。「要再確認」はシステムだけが入れる
 */
function setLeadDecision_(itemId, decision, approver, reason, now) {
  now = now || new Date();
  decision = str_(decision, 20).trim();
  if (decision === '要再確認' || (decision && LEAD_DECISIONS.indexOf(decision) < 0)) return fail_('invalid', '判断の値が不正です');
  var who = actor_(approver);
  if (LEAD_APPROVING.indexOf(decision) >= 0 && (!isHumanName_(who) || who === '（不明）')) return fail_('no_approver', '承認者（人の名前）が必要です');
  return withLock_(function () {
    var f = findLead_(itemId);
    if (!f) return fail_('not_found', '候補が見つかりません');
    var o = f.row.o;
    if (LEAD_APPROVING.indexOf(decision) >= 0) {
      if (o.gate_status !== 'pass') return fail_('gate', 'ゲートが通っていません（' + str_(o.gate_status, 20) + '）。承認できません');
      if (!leadNotExpired_(o, dayStr_(now))) return fail_('expired', '期限が切れています');
      if (LEAD_CHANNELS.indexOf(String(o.sales_channel || '')) < 0) return fail_('channel', '営業チャネルの記録がありません');
      var co = blockedCompanyOfLead_(o);          // ブロックは広い照合（見逃さない）
      if (co) return fail_('excluded', '除外・再連絡禁止の法人です');
    } else if (decision !== '除外') {
      // 拒否・除外された会社のリードは、除外以外に戻せない（施工側確認・保留・判断の取り消しも不可）
      var co2 = blockedCompanyOfLead_(o);
      if (co2) return fail_('excluded', '除外・再連絡禁止の法人のリードです。除外以外にはできません');
      if (String(o['判断']) === '除外' && String(o['判断者']) === '営業連絡拒否（自動）') return fail_('excluded', '営業連絡を拒否された法人のリードです。除外以外にはできません');
    }
    var before = String(o['判断'] || '');
    setCellByName_(f.table.sheet, f.table.headers, f.row.n, '判断', decision);
    setCellByName_(f.table.sheet, f.table.headers, f.row.n, '判断者', cellFor_('判断者', decision ? who : ''));
    setCellByName_(f.table.sheet, f.table.headers, f.row.n, '判断日時', cellFor_('判断日時', decision ? nowStr_(now) : ''));
    if (decision) setCellByName_(f.table.sheet, f.table.headers, f.row.n, '判断無効理由', '');
    recordHistory_('リード候補', String(o.item_id), '判断', before, decision, who, reason, now);
    return { ok: true, decision: decision };
  });
}

// =====================================================================
// 夜間処理の実行状況（サイドバー用）／営業開始を妨げている未確定事項
// =====================================================================
function runStatusView_(now) {
  var t = readTable_(RUN_SHEET);
  if (!t || !t.rows.length) return { found: false, verdict: 'none', text: '夜間処理の記録がありません（まだ push されていません）', steps: [] };
  var o = t.rows[t.rows.length - 1].o, steps = [], names;
  var parsed; try { parsed = JSON.parse(String(o['ステップ'] || '{}')); } catch (e) { parsed = {}; }
  names = Object.keys(parsed);
  names.forEach(function (n) { steps.push({ name: n, status: parsed[n].status, detail: parsed[n].detail || '', count: parsed[n].count === undefined ? null : parsed[n].count }); });
  var failed = String(o['状態']) === 'failed', partial = String(o['状態']) === 'partial', n = Number(o['件数']) || 0;
  var recv = cellDate_(o['受信日時']);
  var ageH = recv ? Math.round((now.getTime() - recv.getTime()) / 3600000) : null;
  var verdict = failed ? 'failed' : partial ? 'partial' : (n === 0 ? 'zero' : 'ok');
  return { found: true, runId: String(o['run_id']), started: String(o['開始']), finished: String(o['終了']), received: nowStr_(cellDate_(o['受信日時']) || now).slice(0, 10), status: String(o['状態']), verdict: verdict,
    text: failed ? '失敗' : partial ? '一部失敗（' + n + '件）' : (n === 0 ? '0件' : n + '件'), count: n, added: Number(o['追加']) || 0, updated: Number(o['更新']) || 0, invalidated: Number(o['無効化']) || 0, steps: steps, ageDays: ageH === null ? null : Math.floor(ageH / 24), stale: ageH !== null && ageH > 36 };
}
/** 営業を始められない・始めてはいけない未確定事項（スクリプト プロパティと台帳から計算）。{ key, label, detail } の配列 */
function blockers_() {
  var out = [], add = function (key, label, detail) { out.push({ key: key, label: label, detail: detail }); };
  if (!String(prop_('SENDER_BLOCK', '')).trim()) add('SENDER_BLOCK', '運営者情報（SENDER_BLOCK）が未設定', '営業メールの署名に必要です。未設定だと下書きを作れません');
  if (!truthy_(prop_('GMAIL_SCOPE_CONFIRMED', ''))) add('gmailScope', 'Gmail の権限（https://mail.google.com/）を実環境で承認・確認していない', 'GmailApp は https://mail.google.com/ を要求します。このスコープは送信もできるため、「送らない」はコードとテストで担保しています（README の OAuth スコープ）。下書きの作成と同期を1回ずつ実行して動いたら、スクリプト プロパティ GMAIL_SCOPE_CONFIRMED を true にする');
  if (!truthy_(prop_('FORM_ENDPOINT_CONFIRMED', ''))) add('formEndpoint', 'サイトの formEndpoint が未接続', 'site.config.json の formEndpoint を設定して公開し、確認できたらスクリプト プロパティ FORM_ENDPOINT_CONFIRMED を true にする');
  if (!lpBase_()) add('LP_BASE_URL', '本番のLP（LP_BASE_URL）が未設定', '営業文面の {LP_URL} を置き換えられません');
  if (!truthy_(prop_('PRODUCTION_LP_OK', ''))) add('PRODUCTION_LP_OK', 'PRODUCTION_LP_OK が true ではない', 'デモのURLのままでは下書きを作りません。本番のLPを公開してから true にする');
  if (!String(prop_('FEE_RATE', '')).trim()) add('FEE_RATE', '報酬率（FEE_RATE）が未設定', '報酬の計算を拒否します（率は確定後にオーナーが設定）');
  if (String(prop_('LEAD_IMPORT_TOKEN', '')).length < MIN_LEAD_TOKEN) add('LEAD_IMPORT_TOKEN', 'LEAD_IMPORT_TOKEN が未設定または短すぎる', '夜間処理の push（lead_import）と施工能力の取得が無効です');
  if (!String(prop_('NOTIFY_EMAIL', '')).trim()) add('NOTIFY_EMAIL', '通知先（NOTIFY_EMAIL）が未設定', '案件の通知メールが届きません');
  var cap = capRows_(), unconfirmed = cap.filter(function (r) { return r['状態'] !== '確認済み'; });
  if (unconfirmed.length) add('capability', '施工能力の未確定 ' + unconfirmed.length + ' 項目（施工パートナー）', unconfirmed.slice(0, 8).map(function (r) { return r['区分'] + '：' + r['項目'] + '（' + r['状態'] + '）'; }).join('／') + (unconfirmed.length > 8 ? '／ほか' : ''));
  var run = runStatusView_(new Date());
  if (!run.found) add('night_run', '夜間処理が一度も記録されていない', 'lead-engine の push を確認する');
  else if (run.verdict === 'failed') add('night_run', '直近の夜間処理が失敗', '失敗したステップ：' + run.steps.filter(function (s) { return s.status === 'error'; }).map(function (s) { return s.name; }).join('、'));
  else if (run.verdict === 'partial') add('night_run', '直近の夜間処理が一部失敗', '動いた情報源の行は取り込みました。失敗したステップ：' + run.steps.filter(function (s) { return s.status === 'error'; }).map(function (s) { return s.name; }).join('、'));
  else if (run.stale) add('night_run', '夜間処理が ' + run.ageDays + ' 日以上、記録されていない', 'タスク スケジューラとネットワークを確認する');
  if (run.found && run.steps.some(function (s) { return s.status === 'error' && /capability_sync/.test(String(s.name)); })) add('capability_sync', '施工能力の同期（capability_sync）が失敗：前回の台帳を使っています', 'ゲートは前回の capability.json（古い台帳）で判定されています。台帳の変更が反映されていない可能性があるため、同期が通るまで、施工能力の変更直後の候補は人が確認する');
  return out;
}

// =====================================================================
// 営業画面（サイドバー）。スプレッドシートが正。ここは「見る・押す」だけで、item_id を打たない。
// ボタンは ID を渡して下の sb… を呼ぶ。すべて検証つきの関数（setLeadDecision_／createOutreachDraft_ など）を通り、判断履歴に残る。何も送らない
// =====================================================================
var PHONE_RESULTS = ['担当者と話せた', '不在・折返し', '営業お断り', '担当者不明', 'その他'];
// 管理画面の電話結果（選択式）。結果ごとに、営業段階・次の行動・次回行動日（営業日 days／暦日 calDays 後）が決まる。営業お断りは再連絡禁止などの連鎖（sbPhone）
var PHONE_RESULTS_EXT_ = {
  '不在': { next: '折り返しの電話をする', days: 1, stage: '接触済み' },
  '担当者不在・折返し待ち': { next: '先方からの折り返しを待つ（来なければ再度電話する）', days: 3, stage: '接触済み' },
  '資料送付OK': { next: '資料を送る（先方の了承あり）', days: 1, stage: '返信あり' },
  '商談OK': { next: '商談の日程を決める', days: 2, stage: '商談' },
  '不要（今は）': { next: '時期をおいて再度ご案内する', calDays: 90, stage: '接触済み', resale: true },
  '営業お断り': { next: '', days: 0 },
  '番号違い': { next: '公式サイトで電話番号を確認し直す（確認できるまで電話しない）', days: 3, stage: '接触済み', phoneBlock: true }
};
var PHONE_RESULT_CHOICES = ['不在', '担当者不在・折返し待ち', '資料送付OK', '商談OK', '不要（今は）', '営業お断り', '番号違い'];
/** いま操作している人：Session のメール、無ければスクリプト プロパティ OUTREACH_APPROVER_NAME。分からなければ '（不明）' */
function currentUser_() { return actor_(prop_('OUTREACH_APPROVER_NAME', '')); }
function sbIsCompany_(id) { return COMPANY_ID_RE.test(str_(id, 20)); }
function rowsView_(rows, n) {
  return rows.slice(0, n || 10).map(function (r) { return { kind: r.meta.kind, id: r.meta.id, cls: r[0], title: r[1], why: r[2], url: r[3], next: r[4] }; });
}
/** 操作した時刻の表示：今日なら HH:mm、それ以外は M/D HH:mm（サーバーの記録から作るので、画面を読み込み直しても消えない） */
function stampLabel_(d, now) {
  if (!d) return '';
  var same = dayStr_(d) === dayStr_(now || new Date());
  return Utilities.formatDate(d, TZ, same ? 'HH:mm' : 'M/d HH:mm');
}
/** 法人の営業活動から、最後の「下書き作成」「電話」の記録を1行で（カードの状態表示）。 */
function activityStatusLine_(cid, now, acts) {
  acts = acts || (readTable_('営業活動') || { rows: [] }).rows;
  var mine = acts.filter(function (r) { return String(r.o['法人ID']) === cid; }), out = [];
  var drafts = mine.filter(function (r) { return String(r.o['結果']) === '下書き作成' && String(r.o['送信状態']) !== '取消'; });
  if (drafts.length) {
    var d = drafts[drafts.length - 1], st = String(d.o['送信状態']);
    out.push('下書きを作成しました（' + stampLabel_(cellDate_(d.o['日時']), now) + '・' + (st === '送信済み' ? '送信済み' : '未送信') + '）');
  }
  var phones = mine.filter(function (r) { return String(r.o['手段']) === '電話'; });
  if (phones.length) { var p = phones[phones.length - 1]; out.push('電話を記録しました（' + str_(p.o['結果'], 20) + '・' + stampLabel_(cellDate_(p.o['日時']), now) + '）'); }
  return out.join('／');
}
/** リードの判断の状態表示：「承認しました（12:03）」など。判断日時から作る */
function decisionStatusLine_(o, now) {
  var dec = String(o['判断'] || '').trim();
  if (!dec) return '';
  var at = stampLabel_(cellDate_(o['判断日時']), now), label = { '承認': '承認しました', '電話': '電話の判断にしました', '保留': '保留にしました', '除外': '除外しました', '施工側確認': '施工側確認にしました', '要再確認': '承認は無効です（要再確認）' }[dec] || dec;
  return label + (at ? '（' + at + '）' : '');
}
function leadCard_(lead, now, acts) {
  var o = lead.o, co = companyForLead_(o), amb = !co && leadCompanyAmbiguous_(o), eff = effectiveDecision_(o, now), medium = o.sales_channel === 'FORM_OK' ? 'form' : o.sales_channel === 'PHONE_FIRST' ? 'phone' : 'email';
  var cid = co ? String(co.row.o['法人ID']) : '', lpPath = String(o.lp_path || '') || lpPathFor_(o.segment);
  var text = fillLp_(String(o['営業文面'] || ''), lpPath, medium, cid);
  return { kind: 'lead', id: String(o.item_id), title: String(o.title || ''), org: String(o.org || ''), priority: String(o.priority || ''), gate: String(o.gate_status || ''), gateReasons: String(o.gate_reasons || ''),
    why: String(o.why_now || ''), url: String(o.source_url || ''), fact: String(o.raw_quote || ''), factNote: '出典の原文', hypothesis: String(o.hypothesis || ''), channel: String(o.sales_channel || ''), channelEvidence: String(o.channel_evidence || ''),
    deadline: leadDay_(o.deadline), decision: eff, invalid: String(o['判断無効理由'] || ''), text: text, phoneScript: String(o['電話台本'] || ''), companyId: cid, hasCompany: !!co, companyAmbiguous: amb, companyNote: amb ? '要確認：同じ名前の法人が複数あります。法人を選んでください（自動では選びません）' : '', lp: lpStatus_(lpPath), next: String(o.next_action || ''),
    statusLine: [decisionStatusLine_(o, now), cid ? activityStatusLine_(cid, now, acts) : ''].filter(Boolean).join('／') };
}
function companyCard_(co, row, now, acts) {
  var o = co.row.o, lead = null;
  (readTable_('リード候補') || { rows: [] }).rows.forEach(function (r) { if (!lead && r.o.gate_status === 'pass' && identityMatch_(coIdent_(o), leadIdent_(r.o))) lead = r.o; });
  lead = lead || {};
  var ch = String(o['提案チャネル'] || lead.sales_channel || ''), medium = ch === 'FORM_OK' ? 'form' : ch === 'PHONE_FIRST' ? 'phone' : 'email';
  var lpPath = String(lead.lp_path || '') || lpPathFor_(lead.segment || o['業種区分']);
  return { kind: 'company', id: String(o['法人ID']), title: String(o['法人名'] || ''), org: String(o['法人名'] || ''), priority: '', gate: '', why: row ? row[2] : '', url: String(o['取得元URL'] || o['公式URL'] || ''), fact: '公開情報：' + String(o['公開連絡先'] || '（記載なし）'), factNote: '法人シートの記録',
    hypothesis: String(lead.hypothesis || ''), channel: ch, channelEvidence: String(o['営業用メール取得元'] || ''), deadline: '', decision: '', invalid: '', text: fillLp_(String(o['提案文面'] || lead['営業文面'] || ''), lpPath, medium, String(o['法人ID'])),
    phoneScript: String(o['提案電話台本'] || lead['電話台本'] || ''), companyId: String(o['法人ID']), hasCompany: true, lp: lpStatus_(lpPath), draftBlock: typeof companyDraftBlock_ === 'function' ? companyDraftBlock_(String(o['法人ID'])) : '', next: row ? row[4] : '',
    dupNote: String(o['検証状態'] || '').indexOf('重複の可能性') === 0 || (row && String(row[2]).indexOf('重複の可能性') >= 0) ? '重複の可能性：同じURL・メールの別の法人があります。確認するまで下書きは作れません' : '',
    statusLine: [String(o['次回行動']) === '初回連絡の再検討' ? '保留にしました（14日後に再検討）' : '', activityStatusLine_(String(o['法人ID']), now, acts)].filter(Boolean).join('／') };
}
/** 返信カード：返信シートの行から、画面に必要なものだけ（本文の全文は出さない。抜粋は PII を伏せたもの）。読むだけ */
function replyCard_(rv, co, now) {
  var o = rv.o;
  return { kind: 'reply', id: String(o['返信ID']), cls: String(o['分類']), title: String(co['法人名'] || ''), company: String(co['法人名'] || ''), companyId: String(o['法人ID']), category: String(o['分類']), state: String(o['状態']),
    why: '分類：' + o['分類'] + '（根拠：' + o['根拠'] + '）', url: String(co['公式URL'] || ''), next: '', received: str_(o['受信日時'], 30), excerpt: String(o['抜粋'] || ''), evidence: String(o['根拠'] || ''),
    draftText: String(o['返信下書き文'] || ''), slots: String(o['日程候補'] || ''), partnerAsk: String(o['施工側確認事項'] || ''), hasDraft: !!String(o['下書きID'] || '').trim(), handoffAt: str_(o['引き継ぎ日時'], 30), caseNo: String(o['案件番号'] || ''),
    foreign: truthy_(o['別ドメイン']), canDraft: ['営業連絡拒否', '自動返信', '判断不能'].indexOf(String(o['分類'])) < 0 && !truthy_(o['別ドメイン']),
    statusLine: [String(o['状態']) === '対応済み' ? '対応済みにしました' : '', String(o['下書きID'] || '').trim() ? '返信の下書きを作成しました（未送信）' : '', String(o['引き継ぎ日時'] || '').trim() ? '施工パートナーへ引き継ぎました（' + stampLabel_(cellDate_(o['引き継ぎ日時']), now) + '）' : ''].filter(Boolean).join('／') };
}
/** サイドバーのデータ（7つの節）。読むだけ */
function sidebarData() {
  guardAdmin_();
  var now = new Date(), model = todayModel_(now), by = {};
  model.sections.forEach(function (s) { by[s.name] = s; });
  var leadsT = readTable_('リード候補'), leadById = {}, acts = (readTable_('営業活動') || { rows: [] }).rows;
  if (leadsT) leadsT.rows.forEach(function (r) { leadById[String(r.o.item_id)] = r; });
  var cards = (by['今日営業するべき上位5件'].rows.slice(0, 5)).map(function (r) {
    if (r.meta.kind === 'lead' && leadById[r.meta.id]) return leadCard_(leadById[r.meta.id], now, acts);
    var co = findCompanyById_(r.meta.id);
    return co ? companyCard_(co, r, now, acts) : null;
  }).filter(Boolean);
  // 営業連絡の承認待ち（法人）も候補として出す（上位5件の枠は超えない）
  (by['営業連絡の承認待ち'].rows).forEach(function (r) {
    if (cards.length >= 5 || cards.some(function (c) { return c.id === r.meta.id || c.companyId === r.meta.id; })) return;
    var co = findCompanyById_(r.meta.id);
    if (co) cards.push(companyCard_(co, r, now, acts));
  });
  var merge = function (names) {
    var rows = [], seen = {};
    names.forEach(function (n) { by[n].rows.forEach(function (r) { var k = r.meta.ck || r.meta.id; if (seen[k] === undefined) { seen[k] = rows.length; rows.push(r); } else if (r.meta.lv > rows[seen[k]].meta.lv) rows[seen[k]] = r; }); });
    return rows;
  };
  var companies = (readTable_('法人') || { rows: [] }).rows, coById = {}, repById = {};
  companies.forEach(function (r) { coById[String(r.o['法人ID'])] = r.o; });
  ((readTable_('返信') || { rows: [] }).rows).forEach(function (r) { repById[String(r.o['返信ID'])] = r; });
  var replyView = function (rows, n) { return rows.slice(0, n || 10).map(function (r) { var rv = repById[r.meta.id]; return rv ? replyCard_(rv, coById[String(rv.o['法人ID'])] || {}, now) : rowsView_([r], 1)[0]; }); };
  // 施工パートナーへの確認待ち：返信・案件・リードの行。返信の行は依頼文・回答の記録に必要な情報つき
  var partner = by['施工パートナーへの確認待ち'].rows.slice(0, 10).map(function (r) {
    var v = rowsView_([r], 1)[0];
    if (r.meta.kind === 'reply' && repById[r.meta.id]) { var c = replyCard_(repById[r.meta.id], coById[String(repById[r.meta.id].o['法人ID'])] || {}, now); c.why = v.why; c.next = v.next; return c; }
    v.canAnswer = true; return v;
  });
  return { ok: true, generatedAt: nowStr_(now), run: runStatusView_(now), candidates: cards, replies: replyView(by['新着返信'].rows), partner: partner, followups: rowsView_(by['次回連絡が必要な会社'].rows),
    waiting: rowsView_(merge(['返信・見積・成約待ち', '見積・報酬請求・入金待ち', '報酬請求・入金待ち'])), blockers: blockers_() };
}
/** 承認：判断を「承認」にする（送らない・下書きも作らない）。法人カードは「下書き作成」が承認を兼ねる */
function sbApprove(id) {
  guardAdmin_();
  if (sbIsCompany_(id)) return fail_('use_draft', '法人の文面の承認は、管理画面の「下書き・承認」で行います（承認してから、「下書き作成」を押します）');
  return setLeadDecision_(id, '承認', currentUser_(), '営業画面から承認', new Date());
}
function sbHold(id) {
  guardAdmin_();
  if (sbIsCompany_(id)) {
    var r = updateCompany_(id, { '次回行動': '初回連絡の再検討', '次回行動日': dayStr_(new Date(Date.now() + 14 * 86400000)) }, new Date(), { who: currentUser_(), reason: '営業画面から保留（14日後に再検討）' });
    return r.ok ? { ok: true, decision: '保留' } : r;
  }
  return setLeadDecision_(id, '保留', currentUser_(), '営業画面から保留', new Date());
}
function sbExclude(id, reason) {
  guardAdmin_();
  var why = str_(reason, 200).trim() || '営業画面から除外';
  if (sbIsCompany_(id)) {
    var now = new Date(), r = updateCompany_(id, { '除外': 'YES', '次回行動': '', '次回行動日': '' }, now, { who: currentUser_(), reason: why });
    if (!r.ok) return r;
    // 除外も、拒否と同じ連鎖：未送信の Gmail 下書き（初回・返信）を取り消し、同じ会社のリードを除外にする
    var bl = withLock_(function () { return blockCompany_(id, '除外（法人の除外・自動）', now); });
    return { ok: true, decision: '除外', drafts: bl.drafts, leads: bl.leads, message: bl.drafts || bl.leads ? '未送信の下書き ' + bl.drafts + ' 件を取消、リード ' + bl.leads + ' 件を除外しました' : '' };
  }
  return setLeadDecision_(id, '除外', currentUser_(), why, new Date());
}
/** 施工側確認：判断を「施工側確認」にして、施工パートナーへの確認依頼の文面を返す（必要な項目だけ） */
function sbPartnerCheck(id) {
  guardAdmin_();
  var q = buildPartnerQuestion_(id, {});
  if (!q.ok) return q;
  if (!sbIsCompany_(id)) { var r = setLeadDecision_(id, '施工側確認', currentUser_(), '営業画面から施工側確認', new Date()); if (!r.ok) return r; }
  return { ok: true, decision: sbIsCompany_(id) ? '' : '施工側確認', text: q.text };
}
/** 文面修正（保存）：リードの営業文面／法人の提案文面を保存する。禁止語などの点検結果（problems）を返す（保存は止めない。下書き作成の時に止まる） */
function sbSaveText(id, text) {
  guardAdmin_();
  text = str_(text, 20000);
  if (!text.trim()) return fail_('body', '文面が空です');
  var problems = outreachTextProblems_('', fillLp_(text, '/x/', 'email', 'C-0000'), { optOut: false }).filter(function (p) { return p.indexOf('運営者情報') < 0 && p.indexOf('プレースホルダ') < 0; });
  var who = currentUser_();
  if (sbIsCompany_(id)) {
    var u = updateCompany_(id, { '提案文面': text }, new Date(), { who: who, reason: '営業画面で文面を修正' });
    return u.ok ? { ok: true, problems: problems } : u;
  }
  return withLock_(function () {
    var f = findLead_(id);
    if (!f) return fail_('not_found', '候補が見つかりません');
    setCellByName_(f.table.sheet, f.table.headers, f.row.n, '営業文面', cellFor_('営業文面', text));
    recordHistory_('リード候補', String(f.row.o.item_id), '営業文面', cardTrunc_(String(f.row.o['営業文面'] || ''), 120), cardTrunc_(text, 120), who, '営業画面で文面を修正（長さ ' + text.length + '）', new Date());
    return { ok: true, problems: problems };
  });
}
function splitSubject_(text) {
  var m = /^\s*件名[:：]\s*(.+)\n+/.exec(String(text));
  return m ? { subject: m[1].trim(), body: String(text).slice(m[0].length) } : { subject: '修繕のご相談窓口のご案内（愛媛修繕デスク）', body: String(text) };
}
/** 本文に、受信拒否の一文と運営者情報が無ければ末尾に足す（下書きを作る前の整え。送らない） */
function composeOutreachBody_(body) {
  var b = String(body).replace(/\r\n?/g, '\n').trim();
  if (!OPT_OUT_RE.test(nfkc_(b))) b += '\n\n' + OPT_LINE_;
  var sb = signature_();
  if (b.indexOf(sb) < 0) b += '\n\n' + sb;
  return b;
}
/**
 * 下書き作成：Gmail の下書きを作る（送らない）。承認者＝いま操作している人。リードは先に「承認」が必要。
 * 文面（編集した textarea の内容）が渡されたらそれを使い、無ければ保存済みの文面
 */
function sbDraft(id, text) {
  guardAdmin_();
  var now = new Date(), who = currentUser_();
  if (!isHumanName_(who) || who === '（不明）') return fail_('no_approver', '操作している人を特定できません。スクリプト プロパティ OUTREACH_APPROVER_NAME を設定してください');
  var cid, channel, base = { approver: who };
  if (sbIsCompany_(id)) {
    var co = findCompanyById_(id);
    if (!co) return fail_('not_found', '法人が見つかりません');
    if (typeof draftApprovedEmail_ === 'function') return draftApprovedEmail_(String(id), now);       // 管理プロジェクト：法人カードの下書きは、承認済み・監査済みのメール文面だけ（「下書き作成が承認を兼ねる」経路は廃止）。規約確認・ゲート・使う時点の再確認もここで行う
    // 法人カード：法人の「提案チャネル」（記録）が必要。既定のチャネルは持たない（無ければ、同じ会社でゲートが通ったリードのチャネル）。ゲート（同じ会社のリード・営業受付条件）は createOutreachDraft_ が最新の状態で再確認する
    cid = id; channel = String(co.row.o['提案チャネル'] || '').trim();
    if (!channel) { var gl = (readTable_('リード候補') || { rows: [] }).rows.filter(function (r) { return r.o.gate_status === 'pass' && LEAD_CHANNELS.indexOf(String(r.o.sales_channel || '')) >= 0 && identityMatch_(coIdent_(co.row.o), leadIdent_(r.o)); })[0]; channel = gl ? String(gl.o.sales_channel) : ''; }
    if (!channel) return fail_('channel', '法人に「提案チャネル」の記録がありません（EMAIL_OK／FORM_OK／PHONE_FIRST と、営業用メールの取得元）');
    base.to = String(co.row.o['営業用メール'] || ''); base.segment = String(co.row.o['業種区分'] || '');
    text = str_(text, 20000) || String(co.row.o['提案文面'] || '');
  } else {
    var f = findLead_(id);
    if (!f) return fail_('not_found', '候補が見つかりません');
    var o = f.row.o;
    if (effectiveDecision_(o, now) !== '承認') return fail_('not_approved', '先に「承認」を押してください（承認が無効・期限切れのときは、もう一度承認します）');
    var c = companyForLead_(o);
    if (!c && leadCompanyAmbiguous_(o)) return fail_('ambiguous', '「' + str_(o.org, 60) + '」に当たる法人が複数あります（要確認）。人が法人を選ぶまで下書きは作りません');
    if (!c) return fail_('no_company', '法人シートに「' + str_(o.org, 60) + '」がありません。法人（営業用メールと取得元つき）を登録してください');
    if (o.gate_status !== 'pass' || !leadNotExpired_(o, dayStr_(now)) || LEAD_CHANNELS.indexOf(String(o.sales_channel || '')) < 0) return fail_('gate', 'ゲート・期限・営業チャネルを満たしていません（承認は無効です）');
    cid = String(c.row.o['法人ID']); channel = String(o.sales_channel || ''); base.to = String(c.row.o['営業用メール'] || ''); base.route = String(o.route || ''); base.lpPath = String(o.lp_path || ''); base.segment = String(o.segment || ''); base.leadId = String(o.item_id);
    text = str_(text, 20000) || String(o['営業文面'] || '');
  }
  if (!text.trim()) return fail_('body', '文面がありません');
  var sp = splitSubject_(text);
  base.subject = sp.subject; base.body = composeOutreachBody_(sp.body); base.channel = channel;
  if (/^PHONE/i.test(channel)) base.summary = '電話での営業連絡（営業画面から記録・下書きなし）';
  return createOutreachDraft_(cid, base, now);
}
/** 電話した（結果入力）：営業活動に記録し、法人の次回行動を入れる。営業お断りは、再連絡禁止・失注・リードの除外まで反映する。リードは「保留」にして上位から外す */
function sbPhone(id, result, memo, nextDate) {
  guardAdmin_();
  var now = new Date(), who = currentUser_();
  result = str_(result, 30).trim();
  var ext = PHONE_RESULTS_EXT_[result];
  if (PHONE_RESULTS.indexOf(result) < 0 && !ext) return fail_('invalid', '結果の値が不正です');
  nextDate = str_(nextDate, 20).trim();
  if (nextDate && !/^\d{4}\/\d{2}\/\d{2}$/.test(nextDate)) return fail_('invalid', '次回行動日は yyyy/MM/dd で指定してください');
  if (!isHumanName_(who) || who === '（不明）') return fail_('no_approver', '操作している人を特定できません');
  var cid, leadId = '', lead = null;
  if (sbIsCompany_(id)) cid = id;
  else {
    var f = findLead_(id);
    if (!f) return fail_('not_found', '候補が見つかりません');
    lead = f.row.o; leadId = String(lead.item_id);
    if (typeof isPartnerSideName_ === 'function' && isPartnerSideName_(lead.org || lead.title)) return fail_('partner_side', '施工パートナー候補（協力会社）と同じ会社です。顧客向けの電話の記録は作りません');
    if (blockedCompanyOfLead_(lead)) return fail_('excluded', '除外・再連絡禁止の法人です。電話の記録は作りません（拒否・除外した会社に、新しい法人を作ることも、連絡することもしません）');
    var c = companyForLead_(lead);              // 同一判定は厳密（法人ID・法人番号・名前の完全一致）。複数に当たるときは人が選ぶ
    if (!c && leadCompanyAmbiguous_(lead)) return fail_('ambiguous', '「' + str_(lead.org, 60) + '」に当たる法人が複数あります（要確認）。人が法人を選ぶまで記録しません');
    if (c) cid = String(c.row.o['法人ID']);
    else {
      var added = addCompany_({ '法人名': str_(lead.org, 100) || str_(lead.title, 100), '業種区分': str_(lead.segment, 40), '取得元URL': str_(lead.source_url, 300), '取得日': dayStr_(now), '検証状態': '要確認' }, now);
      if (!added.ok) return fail_('invalid', '法人を登録できませんでした');
      cid = added.id;                           // 既存の法人（同じ会社の別の書き方を含む）に当たったときは、その法人に付ける
    }
  }
  var cf = findCompanyById_(cid);
  if (!cf) return fail_('not_found', '法人が見つかりません');
  if (typeof partnerSideNameOfCompany_ === 'function' && partnerSideNameOfCompany_(cf.row.o)) return fail_('partner_side', '施工パートナー候補（協力会社）と同じ会社です。顧客向けの電話の記録は作りません');
  if (result !== '営業お断り' && typeof sendPrereqProblem_ === 'function') { var preq = sendPrereqProblem_(now); if (preq) return fail_('prereq', preq); }       // 電話も営業連絡。前提条件が未完了の間は記録しない（ただし「営業お断り」は、連絡を止める記録なので、常に残せる）
  if (result !== '営業お断り' && typeof outreachApprovalProblem_ === 'function') { var apv = outreachApprovalProblem_(cid, 'phone', now); if (apv) return fail_('not_approved', apv); }       // 電話の台本も、承認済みで、使う時点の再確認を通ったものだけ（「営業お断り」は、連絡を止める記録なので常に残せる）
  if (isBlockedCo_(cf.row.o) || blockedTwin_(cf.row.o)) return fail_('excluded', '除外・再連絡禁止の法人です。電話の記録は作りません（拒否・除外した会社に、新しい法人を作ることも、連絡することもしません）');
  if (truthy_(cf.row.o['電話不可'])) return fail_('phone_blocked', '返信で電話は不要との連絡がありました。電話の記録は作りません（メールは人の判断）');
  var nextBy = ext ? [ext.next, ext.days || 0] : { '担当者と話せた': ['資料送付の可否を確認して連絡する', 3], '不在・折返し': ['折り返しの電話をする', 1], '担当者不明': ['担当者を確認して再度電話する', 3], 'その他': ['', 0], '営業お断り': ['', 0] }[result];
  var due = result === '営業お断り' ? '' : (nextDate || (ext && ext.calDays ? dayStr_(new Date(now.getTime() + ext.calDays * 86400000)) : nextBy[1] ? addBizDayStr_(now, nextBy[1]) : ''));
  var note = str_(memo, 200).trim();
  var rec = recordActivityAndUpdateCompany_({ '法人ID': cid, '担当者': who, '手段': '電話', '内容要約': '電話：' + result + (note ? '／' + note : ''), '結果': result, '承認者': who, '次回行動': nextBy[0], '次回行動日': due }, now);
  if (!rec.ok) return rec;
  if (result === '営業お断り') {
    withLock_(function () {
      updateCompanyLocked_(cid, { '再連絡禁止': true, '営業段階': '失注', '失注理由': '電話で営業お断り', '次回行動': '', '次回行動日': '', '再営業予定日': '' }, now, { who: who, reason: '電話で営業お断り' });
      blockCompany_(cid, '営業連絡拒否（自動）', now);
    });
  } else {
    if (ext && ext.stage) withLock_(function () { advanceCompany_(cid, ext.stage, ext.resale ? { '再営業予定日': due } : {}, now); });     // 段階は上げるだけ（下げない）
    if (ext && ext.phoneBlock) updateCompany_(cid, { '電話不可': true }, now, { who: who, reason: '電話：番号違い（確認できるまで電話しない）' });
    if (leadId) setLeadDecision_(leadId, '保留', who, '電話済み（' + result + '）', now);
  }
  return { ok: true, activityId: rec.id, companyId: cid, result: result, nextAction: nextBy[0], nextDate: due };
}

// ---------- 営業画面：返信カード・施工パートナーへの確認のボタン（ID を渡して下の関数を呼ぶだけ。何も送らない） ----------
var REPLY_ID_RE = /^R-\d{4,}$/;
function sbWho_() { var who = currentUser_(); return !isHumanName_(who) || who === '（不明）' ? '' : who; }
function sbReply_(id) {
  id = str_(id, 20).trim();
  if (!REPLY_ID_RE.test(id)) return null;
  return findReply_(id);
}
/** 返信の下書き文を見せる（Gmail の下書きはまだ作らない）。作れない返信（拒否・自動返信・判断不能・別ドメイン・作成済み・除外の法人）は理由を返す */
function sbReplyPreview(replyId) {
  guardAdmin_();
  var f = sbReply_(replyId);
  if (!f) return fail_('not_found', '返信が見つかりません');
  var r = f.row.o, cat = String(r['分類']);
  if (['営業連絡拒否', '自動返信', '判断不能'].indexOf(cat) >= 0) return fail_('category', cat + 'の返信には、返信の下書きを作りません' + (cat === '判断不能' ? '（人が読んで、手で返信するか「対応済み」にします）' : ''));
  if (truthy_(r['別ドメイン'])) return fail_('foreign_domain', '別ドメインの差出人です。人が確認してから手で返信してください');
  var comp = findCompanyById_(String(r['法人ID']));
  if (!comp) return fail_('not_found', '法人が見つかりません');
  if (isBlockedCo_(comp.row.o)) return fail_('do_not_contact', '除外・再連絡禁止の法人です');
  if (String(r['下書きID'] || '').trim()) return fail_('already', '返信の下書きは作成済みです（Gmail の下書きを開いて確認してください）');
  var text = String(r['返信下書き文'] || '');
  if (!text.trim()) return fail_('body', '返信下書き文が空です');
  return { ok: true, text: text, category: cat, problems: outreachTextProblems_('', text, { optOut: false }) };
}
/** 返信の Gmail 下書きを作る（送らない）。text が渡されたら、先に返信下書き文として保存する（手直しの反映）。承認者は操作している人 */
function sbReplyDraft(replyId, text) {
  guardAdmin_();
  var who = sbWho_();
  if (!who) return fail_('no_approver', '操作している人を特定できません。スクリプト プロパティ OUTREACH_APPROVER_NAME を設定してください');
  var pv = sbReplyPreview(replyId);
  if (!pv.ok) return pv;
  text = str_(text, 20000);
  if (text.trim() && text !== pv.text) {
    var f = sbReply_(replyId);
    withLock_(function () { setReplyCells_(f, { '返信下書き文': text }); });
  }
  var r = createReplyDraft_(str_(replyId, 20).trim(), who, new Date());
  return r.ok ? { ok: true, draftId: r.draftId, message: '返信の下書きを作りました（送っていません。Gmail で内容を確認して、自分で送ります）' } : r;
}
/** 日程候補を見せる（予定は作らない）。返信に保存された候補。無ければ、いまのカレンダーの空きから出す（保存しない） */
function sbReplySlots(replyId) {
  guardAdmin_();
  var f = sbReply_(replyId);
  if (!f) return fail_('not_found', '返信が見つかりません');
  var saved = String(f.row.o['日程候補'] || '').trim();
  if (saved) return { ok: true, slots: saved.split('\n'), source: 'saved', text: saved };
  var sl = proposeSlots_(new Date());
  return { ok: true, slots: sl.slots, source: sl.source, text: sl.slots.join('\n'), message: sl.source === 'placeholder' ? 'カレンダーの空きを取れませんでした。候補日は自分で入れてください' : '保存された候補はないため、いまの空きから出しました（予定は作っていません）' };
}
/** 施工パートナーへの引き継ぎカードの文面（読むだけ。同意が取れるまで連絡先は載せない） */
function sbHandoff(replyId) {
  guardAdmin_();
  var id = str_(replyId, 20).trim();
  if (!REPLY_ID_RE.test(id)) return fail_('invalid', '返信のIDではありません');
  var c = buildHandoffCard_(id);
  return c.ok ? { ok: true, text: c.text, line: c.line, consent: c.consent } : c;
}
/** カードを施工パートナーへ渡した（LINE に貼った）ことを記録する */
function sbHandoffSent(replyId) {
  guardAdmin_();
  var who = sbWho_();
  if (!who) return fail_('no_approver', '操作している人を特定できません');
  return markHandoffSent_(str_(replyId, 20).trim(), who, new Date());
}
function sbReplyDone(replyId) {
  guardAdmin_();
  var who = sbWho_();
  if (!who) return fail_('no_approver', '操作している人を特定できません');
  return markReplyHandled_(str_(replyId, 20).trim(), who);
}
/** 施工パートナーへの確認依頼文（読むだけ）。id は 返信ID（R-…）・案件番号・法人ID・リードのID */
function sbPartnerText(id) {
  guardAdmin_();
  id = str_(id, 60).trim();
  if (REPLY_ID_RE.test(id)) { var h = sbHandoff(id); return h.ok ? { ok: true, text: h.line + '\n\n----\n' + h.text, line: h.line } : h; }
  var q = buildPartnerQuestion_(id, {});
  return q.ok ? { ok: true, text: q.text } : q;
}
var PARTNER_ANSWERS = ['対応可', '条件付きで対応可', '対応不可'];
/** 台帳（施工能力）に1行を足す・更新する。台帳に無い項目は追加する */
function upsertCapability_(kind, item, patch, who, now) {
  var r = updateCapability_(kind, item, patch, who, now);
  if (r.ok || r.error !== 'not_found') return r;
  return withLock_(function () {
    var ss = SpreadsheetApp.openById(prop_('SHEET_ID')), sh = ss.getSheetByName(CAP_SHEET);
    if (!sh) return fail_('setup', 'setupSales を実行してください');
    appendObj_(sh, headersOf_(sh), { '区分': kind, '項目': item, '内容': str_(patch['内容'], 300), '状態': patch['状態'], '根拠': str_(patch['根拠'], 200), '確認日': dayStr_(now || new Date()), '確認者': str_(who, 100) });
    return { ok: true, added: true };
  });
}
/**
 * 施工パートナーの回答を記録する。id は 返信ID／案件番号／リードのID。result は 対応可／条件付きで対応可／対応不可、memo は根拠（必須：対応不可・条件付き）。
 *  - 返信：施工側確認事項に回答を足し、「施工パートナー確認待ち」を「新着」に戻す（回答を踏まえて返信を作る）。案件番号があれば案件のメモに残す
 *  - 案件：メモに回答を足し、対応可否の回答日時（初回のみ）を入れる。営業段階は変えない
 *  - リード：リードの工種を施工能力の台帳に書く（対応可→確認済み／対応不可→対応不可／条件付き→確認済み＋条件）。「施工側確認」の判断は外す（人が判断し直す）
 */
function sbPartnerAnswer(id, result, memo) {
  guardAdmin_();
  var now = new Date(), who = sbWho_();
  id = str_(id, 60).trim(); result = str_(result, 20).trim(); memo = str_(memo, 300).trim();
  if (PARTNER_ANSWERS.indexOf(result) < 0) return fail_('invalid', '回答の値が不正です（' + PARTNER_ANSWERS.join('／') + '）');
  if (!who) return fail_('no_approver', '操作している人を特定できません。スクリプト プロパティ OUTREACH_APPROVER_NAME を設定してください');
  if (result !== '対応可' && !memo) return fail_('invalid', '「' + result + '」の回答には、条件・理由（メモ）が必要です');
  var line = '回答（' + dayStr_(now) + ' 記録：' + who + '）：' + result + (memo ? '／' + memo : '');
  if (REPLY_ID_RE.test(id)) {
    var f = findReply_(id);
    if (!f) return fail_('not_found', '返信が見つかりません');
    var r = f.row.o, patch = { '施工側確認事項': str_((String(r['施工側確認事項'] || '') ? r['施工側確認事項'] + '\n' : '') + line, 1000) };
    if (String(r['状態']) === '施工パートナー確認待ち') patch['状態'] = '新着';
    withLock_(function () { setReplyCells_(f, patch); });
    if (String(r['案件番号'] || '')) appendCaseMemo_(String(r['案件番号']), '施工パートナーの' + line);
    return { ok: true, recorded: 'reply', message: '回答を記録しました。「新着返信」に戻しました（回答を踏まえて返信の下書きを作ります）' };
  }
  var cf = findCaseRow_(id);
  if (cf) {
    appendCaseMemo_(id, '施工パートナーの' + line);
    var fa = findCaseRow_(id);
    if (fa && !String(fa.row.o['対応可否回答（feasibility_at）'] || '').trim()) withLock_(function () { setCaseCell_(fa, '対応可否回答（feasibility_at）', nowStr_(now)); });
    return { ok: true, recorded: 'case', message: '案件のメモに回答を記録しました（営業段階は変えていません）' };
  }
  var lf = findLead_(id);
  if (!lf) return fail_('not_found', '返信・案件・候補が見つかりません');
  var trades = capNames_(lf.row.o.trades);
  if (!trades.length) return fail_('no_trade', 'この候補には工種の記録がありません。施工能力の台帳（シート「施工能力」）に直接記録してください');
  var state = result === '対応不可' ? '対応不可' : '確認済み', basis = '施工パートナーの回答（' + dayStr_(now) + '・営業画面）：' + result + (memo ? '／' + memo : ''), done = [];
  for (var i = 0; i < trades.length; i++) {
    var u = upsertCapability_('工種', trades[i], { '状態': state, '根拠': basis, '内容': result === '条件付きで対応可' ? '条件：' + memo : '' }, who, now);
    if (!u.ok) return u;
    done.push(trades[i]);
  }
  if (String(lf.row.o['判断']) === '施工側確認') setLeadDecision_(id, '', who, '施工パートナーの回答を記録（' + result + '）：判断を外して判断し直す', now);
  return { ok: true, recorded: 'capability', trades: done, message: '施工能力の台帳に記録しました（' + done.join('・') + '＝' + state + '）。次の夜間処理で、ゲートに反映されます' };
}

// @admin-ui-begin（公開受付プロジェクトのビルドからは除く：画面（HtmlService）を使う部分）
var SIDEBAR_HTML_ = [
  '<!doctype html><html><head><base target="_top"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><style>',
  'body{font:13px/1.5 sans-serif;margin:0;padding:8px;color:#1b2430;background:#fff}',
  'details{margin:8px 0;border-top:2px solid #1b2430}',
  'summary{font-size:14px;font-weight:bold;padding:4px 0;cursor:pointer}',
  '.card{border:1px solid #c5ccd6;border-radius:6px;padding:8px;margin:6px 0}.card h3{font-size:13px;margin:0 0 4px}.meta{color:#4a5565;font-size:12px}',
  '.pill{display:inline-block;padding:1px 8px;border-radius:10px;font-weight:bold;font-size:12px}.ok{background:#d6f0dc;color:#14532d}.bad{background:#fbd5d5;color:#7f1d1d}.warn{background:#fdecc8;color:#78350f}',
  'textarea{width:100%;box-sizing:border-box;height:220px;font:12px/1.5 sans-serif;resize:vertical}input[type=text],select{box-sizing:border-box;width:100%;margin:2px 0;font:12px sans-serif}',
  'button{margin:2px 2px 0 0;padding:4px 7px;font-size:12px;cursor:pointer}',
  '.fact{background:#eef6ee;padding:4px;margin:3px 0}.hyp{background:#fff6e0;padding:4px;margin:3px 0}.msg{margin:4px 0;font-weight:bold}',
  '.status{margin:4px 0;padding:3px 6px;background:#e8f1fb;border-left:4px solid #2563eb;font-weight:bold;font-size:12px}',
  '.box{border:1px dashed #7b8696;border-radius:4px;padding:6px;margin:6px 0;background:#fafbfc}.box pre{white-space:pre-wrap;word-break:break-all;margin:4px 0;font:12px/1.5 sans-serif;max-height:260px;overflow:auto}',
  'a{word-break:break-all}ul{padding-left:16px;margin:4px 0}.note{font-size:11px;color:#4a5565;font-weight:normal}',
  '</style></head><body><div><button id="reload">更新</button> <span class="meta" id="gen"></span></div><div id="out">読み込み中…</div><script>',
  'var out=document.getElementById("out"),openMap={};',
  'function el(t,p,k){var e=document.createElement(t);if(p){for(var a in p){if(a==="text")e.textContent=p[a];else if(a==="cls")e.className=p[a];else e.setAttribute(a,p[a]);}}(k||[]).forEach(function(c){if(c)e.appendChild(c);});return e}',
  'function sec(t,n,kids,forceOpen,label){var d=el("details",null,[el("summary",{text:t+"（"+(label||n+"件")+"）"})].concat(kids));var o=openMap[t];if(o===undefined)o=forceOpen!==undefined?forceOpen:n>0;if(o)d.setAttribute("open","");d.addEventListener("toggle",function(){openMap[t]=d.open});return d}',
  'function link(u){return u&&/^https?:\\/\\//.test(u)?el("a",{href:u,target:"_blank",text:u}):el("span",{text:u||""})}',
  'function copy(t,msg){var done=function(){msg.textContent="コピーしました";msg.className="msg"};var fb=function(){var x=document.createElement("textarea");x.value=t;document.body.appendChild(x);x.select();try{document.execCommand("copy");done()}catch(e){msg.textContent="コピーできません。選択して手でコピーしてください";msg.className="msg bad"}document.body.removeChild(x)};if(navigator.clipboard&&navigator.clipboard.writeText)navigator.clipboard.writeText(t).then(done,fb);else fb()}',
  'function call(fn,args,msg,done){msg.textContent="処理中…";msg.className="msg";var r=google.script.run.withSuccessHandler(function(x){var ok=x&&x.ok;msg.textContent=ok?"完了"+(x.message?"："+x.message:""):"できません："+((x&&(x.message||x.error))||"");msg.className="msg "+(ok?"":"bad");if(done)done(x)}).withFailureHandler(function(e){msg.textContent="エラー："+e.message;msg.className="msg bad"});r[fn].apply(r,args)}',
  'function btn(l,fn,getArgs,msg,after){var x=el("button",{text:l,type:"button"});x.onclick=function(){call(fn,getArgs(),msg,function(r){if(after)after(r);else if(r&&r.ok&&fn!=="sbSaveText")load()})};return x}',
  'function box(host,title,text,extra){var old=host.querySelector(".box");if(old)host.removeChild(old);var m=el("div",{cls:"msg"});var kids=[el("b",{text:title})];if(text){var cp=el("button",{text:"コピー",type:"button"});cp.onclick=function(){copy(text,m)};kids.push(el("pre",{text:text}),cp)}var cl=el("button",{text:"閉じる",type:"button"});kids.push(cl);var b=el("div",{cls:"box"},kids.concat(extra||[]).concat([m]));cl.onclick=function(){host.removeChild(b)};host.appendChild(b);return b}',
  'function statusLine(c){return c.statusLine?el("div",{cls:"status",text:c.statusLine}):null}',
  'function phoneBtn(c,msg){var x=el("button",{text:"電話した(結果入力)",type:"button"});x.onclick=function(){var r=prompt("結果を入力（担当者と話せた／不在・折返し／営業お断り／担当者不明／その他）");if(!r)return;var m=prompt("メモ（任意）")||"";call("sbPhone",[c.id,r,m],msg,function(x){if(x&&x.ok)load()})};return x}',
  'function card(c){var ta=el("textarea");ta.value=c.text||"";var msg=el("div",{cls:"msg"});var b=function(l,fn,g){return btn(l,fn,g,msg)};',
  'var pill=c.lp&&!c.lp.ok?el("span",{cls:"pill warn",text:"LP未接続"}):null;var dp=c.dupNote?el("div",{cls:"pill warn",text:c.dupNote}):null;var inv=c.decision==="要再確認"?el("div",{cls:"pill bad",text:"承認は無効：要再確認 "+(c.invalid||"")}):null;',
  'var host=el("div",{cls:"card"},[el("h3",{text:c.title}),el("div",{cls:"meta",text:(c.priority?c.priority+" / ":"")+(c.gate?"ゲート "+c.gate+" / ":"")+"チャネル "+(c.channel||"未記録")+(c.deadline?" / 期限 "+c.deadline:"")+(c.decision?" / 判断 "+c.decision:"")}),inv,pill,dp,statusLine(c),',
  'el("div",null,[el("b",{text:"なぜ今："}),el("span",{text:c.why})]),el("div",null,[el("b",{text:"根拠URL："}),link(c.url)]),',
  'el("div",{cls:"fact"},[el("b",{text:"確認できた事実"}),el("span",{cls:"note",text:"（"+c.factNote+"）"}),el("div",{text:c.fact})]),c.channelEvidence?el("div",{cls:"meta",text:"チャネルの根拠："+c.channelEvidence}):null,',
  'el("div",{cls:"hyp"},[el("b",{text:"仮説（先方には未確認）："}),el("div",{text:c.hypothesis||"（なし）"})]),ta,',
  'b("承認","sbApprove",function(){return[c.id]}),(c.draftBlock?el("div",{cls:"pill warn",text:c.draftBlock}):b("下書き作成","sbDraft",function(){return[c.id,ta.value]})),b("文面修正(保存)","sbSaveText",function(){return[c.id,ta.value]}),',
  'phoneBtn(c,msg),b("保留","sbHold",function(){return[c.id]}),b("除外","sbExclude",function(){return[c.id,prompt("除外の理由（任意）")||""]}),',
  'btn("施工側確認","sbPartnerCheck",function(){return[c.id]},msg,function(r){if(r&&r.ok&&r.text)box(host,"施工パートナーへの確認依頼文",r.text)}),msg]);return host}',
  'function replyCard(c){var msg=el("div",{cls:"msg"});var host=el("div",{cls:"card"},[el("h3",{text:c.title+"　["+c.cls+"]"}),el("div",{cls:"meta",text:"受信 "+(c.received||"")+(c.state?" / 状態 "+c.state:"")+(c.caseNo?" / 案件 "+c.caseNo:"")}),statusLine(c),',
  'c.foreign?el("div",{cls:"pill warn",text:"別ドメインの差出人：人が確認"}):null,el("div",null,[el("b",{text:"返信の抜粋："}),el("div",{text:c.excerpt||"（なし）"})]),el("div",{cls:"meta",text:c.why}),c.next?el("div",null,[el("b",{text:"次にやること："}),el("span",{text:c.next})]):null,msg]);',
  'host.insertBefore(el("div",null,[',
  'btn("返信の下書きを作成","sbReplyPreview",function(){return[c.id]},msg,function(r){if(!r||!r.ok)return;var ta=el("textarea");ta.value=r.text;var pr=r.problems&&r.problems.length?el("div",{cls:"msg bad",text:"点検：このままでは下書きを作れません："+r.problems.join("／")}):null;var m2=el("div",{cls:"msg"});var go=el("button",{text:"この内容で下書きを作成（送りません）",type:"button"});go.onclick=function(){call("sbReplyDraft",[c.id,ta.value],m2,function(x){if(x&&x.ok)load()})};box(host,"返信の下書き文（確認してから作成。手直ししてもよい。Gmail の下書きができるだけで、送信はしません）","",[ta,pr,go,m2]);msg.textContent="下書き文を確認してください"}),',
  'btn("日程候補を表示","sbReplySlots",function(){return[c.id]},msg,function(r){if(r&&r.ok)box(host,"日程候補（予定は作りません）",r.text||"")}),',
  'btn("施工パートナーへ引き継ぎ","sbHandoff",function(){return[c.id]},msg,function(r){if(!r||!r.ok)return;var m3=el("div",{cls:"msg"});var line=el("button",{text:"LINE用の短縮版をコピー",type:"button"});line.onclick=function(){copy(r.line,m3)};var sent=el("button",{text:"渡した（記録）",type:"button"});sent.onclick=function(){call("sbHandoffSent",[c.id],m3,function(x){if(x&&x.ok)load()})};box(host,"引き継ぎカード"+(r.consent?"":"（顧客の同意前：連絡先は載せていません）"),r.text,[line,sent,m3])}),',
  'btn("対応済みにする","sbReplyDone",function(){return[c.id]},msg)]),msg);return host}',
  'function partnerCard(c){var msg=el("div",{cls:"msg"});var host=el("div",{cls:"card"},[el("h3",{text:c.title||c.id}),el("div",{cls:"meta",text:"["+c.cls+"] "+c.why}),statusLine(c),c.next?el("div",null,[el("b",{text:"次にやること："}),el("span",{text:c.next})]):null,c.url?el("div",null,[link(c.url)]):null,msg]);',
  'host.insertBefore(el("div",null,[',
  'btn("確認依頼文を表示","sbPartnerText",function(){return[c.id]},msg,function(r){if(r&&r.ok)box(host,"施工パートナーへの確認依頼文",r.text)}),',
  '(function(){var x=el("button",{text:"回答を記録",type:"button"});x.onclick=function(){var old=host.querySelector(".box");if(old)host.removeChild(old);var sel=el("select");["対応可","条件付きで対応可","対応不可"].forEach(function(o){sel.appendChild(el("option",{value:o,text:o}))});var memo=el("input",{type:"text",placeholder:"条件・理由（対応不可・条件付きは必須）／回答者・根拠"});var m4=el("div",{cls:"msg"});var go=el("button",{text:"回答を記録する",type:"button"});go.onclick=function(){call("sbPartnerAnswer",[c.id,sel.value,memo.value],m4,function(r){if(r&&r.ok)load()})};var b=el("div",{cls:"box"},[el("b",{text:"施工パートナーの回答"}),sel,memo,go,m4]);host.appendChild(b)};return x})()]),msg);return host}',
  'function list(rows){if(!rows.length)return el("div",{cls:"meta",text:"該当なし（0件）"});return el("ul",null,rows.map(function(r){return el("li",null,[el("b",{text:r.title+" "}),el("span",{cls:"meta",text:"["+r.cls+"] "+r.why+" → "+r.next}),r.url?el("div",null,[link(r.url)]):null])}))}',
  'function cards(rows,mk){return rows.length?rows.map(mk):[el("div",{cls:"meta",text:"該当なし（0件）"})]}',
  'function render(d){document.getElementById("gen").textContent=d.generatedAt;var r=d.run,rs,rOpen=false;',
  'if(!r.found){rs=el("div",null,[el("span",{cls:"pill warn",text:"記録なし"}),el("span",{text:" "+r.text})]);rOpen=true}else{var cls=r.verdict==="failed"?"bad":r.verdict==="partial"?"warn":"ok";rOpen=r.verdict==="failed"||r.verdict==="partial"||r.stale;',
  'rs=el("div",null,[el("span",{cls:"pill "+cls,text:r.text}),el("span",{cls:"meta",text:" 最終 "+r.finished+(r.stale?"（"+r.ageDays+"日前・記録が止まっています）":"")+" 追加 "+r.added+" 更新 "+r.updated+" 無効化 "+r.invalidated}),',
  'el("ul",null,r.steps.map(function(s){return el("li",null,[el("span",{cls:"pill "+(s.status==="error"?"bad":s.status==="skipped"?"warn":"ok"),text:s.status==="error"?"失敗":s.status==="zero"?"0件":s.status==="skipped"?"未実行":"ok"}),el("span",{cls:"meta",text:" "+s.name+(s.count!==null?" ("+s.count+")":"")+" "+s.detail})])}))])}',
  'var bl=d.blockers.length?el("ul",null,d.blockers.map(function(b){return el("li",null,[el("b",{text:b.label}),el("div",{cls:"meta",text:b.detail})])})):el("div",{cls:"meta",text:"なし"});',
  'out.textContent="";[sec("1. 夜間処理の実行状況",r.found?r.steps.length:0,[rs],rOpen,r.found?r.text:"記録なし"),sec("2. 今日営業すべき候補（最大5件）",d.candidates.length,cards(d.candidates,card)),sec("3. 新着返信",d.replies.length,cards(d.replies,replyCard)),sec("4. 施工パートナーへの確認待ち",d.partner.length,cards(d.partner,partnerCard)),sec("5. 次回連絡が必要な会社",d.followups.length,[list(d.followups)]),sec("6. 見積・成約・報酬の対応待ち",d.waiting.length,[list(d.waiting)]),sec("7. 営業開始を妨げている未確定事項",d.blockers.length,[bl])].forEach(function(s){out.appendChild(s)})}',
  'function load(){google.script.run.withSuccessHandler(render).withFailureHandler(function(e){out.textContent="読み込めません："+e.message}).sidebarData()}',
  'document.getElementById("reload").onclick=load;load();',
  '</script></body></html>'
].join('\n');
function showOperatorSidebar() {
  guardAdmin_();
  var html = HtmlService.createHtmlOutput(SIDEBAR_HTML_).setTitle('営業画面');
  SpreadsheetApp.getUi().showSidebar(html);
  return { ok: true };
}
// @admin-ui-end

function onOpen() {
  try {
    SpreadsheetApp.getUi().createMenu('運営メニュー')
      .addItem('営業画面を開く', 'showOperatorSidebar')
      .addSeparator()
      .addItem('案件カード作成（初回）', 'showCaseCard').addItem('案件カード作成（受託後）', 'showCaseCardAccepted')
      .addSeparator()
      .addItem('リード候補の取込', 'showLeadImport').addItem('判断日時を記録', 'runStampLeadDecisions')
      .addItem('TODAY_ACTIONS を作り直す', 'runBuildTodayActions').addItem('TODAY_ACTIONS の毎朝自動更新を設定', 'installTodayTrigger')
      .addSeparator()
      .addSeparator()
      .addItem('スレッドの同期（送信確認・返信の取込）', 'runSyncOutreach').addItem('引き継ぎカード', 'runHandoffCard').addItem('返信の下書きを作る（送りません）', 'runReplyDraft').addItem('返信を対応済みにする', 'runMarkReplyHandled')
      .addItem('作業時間を記録（準備・管理）', 'logPrepTime').addItem('作業時間を記録（電話）', 'logCallTime').addItem('作業時間を記録（商談・訪問）', 'logMeetingTime')
      .addItem('商談報告のテンプレート', 'showMeetingReportTemplate').addItem('商談報告の取り込み', 'showMeetingReportImport').addItem('営業の指標', 'showOutreachMetrics')
      .addItem('スレッド同期の1時間ごと自動実行を設定（任意）', 'installOutreachSyncTrigger')
      .addSeparator()
      .addItem('営業台帳のシートを整える（setupSales）', 'runSetupSales')
      .addItem('テスト案件の確認（削除しない）', 'runPurgeTestCasesDryRun').addItem('テスト案件を削除…', 'runPurgeTestCasesExecute')
      .addItem('古い写真の確認（削除しない）', 'runPurgeOldPhotosDryRun').addItem('古い写真をゴミ箱へ…', 'runPurgeOldPhotosExecute')
      .addToUi();
  } catch (e) { console.error(e); }
  try { SpreadsheetApp.getActive().toast('毎朝は「運営メニュー → 営業画面を開く」から始めます', '営業画面', 8); } catch (e) { /* 通知を出せない環境 */ }
}

// ---- 運営者が使う操作（名前に _ が付かず、引数が要らない）。結果はダイアログに出す（ダイアログが使えない場所では戻り値だけ） ----
function showResult_(title, obj) {
  try { var ui = SpreadsheetApp.getUi(); ui.alert(title, JSON.stringify(obj, null, 2), ui.ButtonSet.OK); } catch (e) { console.warn(title + ' ' + JSON.stringify(obj)); }
  return obj;
}
/** 実行前に YES/NO で確認する。ダイアログが使えない（確認できない）ときは実行しない */
function confirmRun_(title, message) {
  try { var ui = SpreadsheetApp.getUi(); return ui.alert(title, message, ui.ButtonSet.YES_NO) === ui.Button.YES; } catch (e) { return false; }
}
function runSetupSales() { guardAdmin_(); return showResult_('setupSales', setupSales()); }
function runPurgeTestCasesDryRun() { guardAdmin_(); return showResult_('テスト案件の確認（削除しません）', purgeTestCases_(true)); }
function runPurgeTestCasesExecute() {
  guardAdmin_();
  var dry = purgeTestCases_(true);
  if (!dry.count) return showResult_('テスト案件', { ok: true, count: 0, message: '削除する対象はありません', skipped: dry.skipped });
  if (!confirmRun_('テスト案件を削除しますか？', '次の ' + dry.count + ' 件の行を削除し、写真フォルダをゴミ箱へ移します。\n' + dry.cases.join('\n'))) return showResult_('テスト案件', { ok: false, error: '中止しました（何も削除していません）' });
  return showResult_('テスト案件を削除しました', purgeTestCases_(false));
}
function runPurgeOldPhotosDryRun() { guardAdmin_(); return showResult_('古い写真の確認（削除しません）', purgeOldPhotos_(undefined, true)); }
function runPurgeOldPhotosExecute() {
  guardAdmin_();
  var dry = purgeOldPhotos_(undefined, true);
  if (!dry.ok) return showResult_('古い写真', dry);
  if (!dry.count) return showResult_('古い写真', { ok: true, count: 0, message: '対象はありません', skipped: dry.skipped });
  if (!confirmRun_('写真フォルダをゴミ箱へ移しますか？', '次の ' + dry.count + ' 件の写真フォルダをゴミ箱へ移します（30日間は復元できます）。\n' + dry.cases.join('\n'))) return showResult_('古い写真', { ok: false, error: '中止しました（何も削除していません）' });
  return showResult_('写真フォルダをゴミ箱へ移しました', purgeOldPhotos_(undefined, false));
}

function showCaseCard() { guardAdmin_(); return showCaseCardDialog_(false); }
function showCaseCardAccepted() { guardAdmin_(); return showCaseCardDialog_(true); }
function showCaseCardDialog_(accepted) {
  var ui = SpreadsheetApp.getUi();
  var a = ui.prompt('案件カード作成', '案件番号（例：MAT-20261005-001）', ui.ButtonSet.OK_CANCEL);
  if (a.getSelectedButton() !== ui.Button.OK) return null;
  var b = ui.prompt('回答期限', '回答期限（例：12/20 18時まで。空欄なら【要設定】）', ui.ButtonSet.OK_CANCEL);
  if (b.getSelectedButton() !== ui.Button.OK) return null;
  var res = accepted ? buildCaseCardAccepted_(a.getResponseText(), b.getResponseText()) : buildCaseCard_(a.getResponseText(), b.getResponseText());
  var text = caseCardDialogText_(res);
  ui.alert(accepted ? '案件カード（受託後）' : '案件カード', text, ui.ButtonSet.OK);
  return text;
}

// @intake-entry-begin（管理プロジェクトのビルドではこの区間を除く。doGet は AdminApp.gs が持つ）
function doPost(e) {
  try {
    var d = JSON.parse((e && e.postData && e.postData.contents) || '{}');
    if (d.website) return json_({ ok: true });              // スパム対策：人には見えない欄が入力されていたら黙って破棄
    var now = new Date();
    if (d.action === 'lead_import') return json_(handleLeadImport_(d, now));
    if (d.action === 'capability_export') return json_(handleCapabilityExport_(d, now));
    if (d.action === 'queue_export') return json_(handleQueueExport_(d, now));
    if (d.action === 'queue_import') return json_(handleQueueImport_(d, now));
    if (d.action === 'queue_status') return json_(handleQueueStatus_(d, now));
    if (d.action === 'queue_heartbeat') return json_(handleQueueHeartbeat_(d, now));
    if (d.action === 'queue_partial') return json_(handleQueuePartial_(d, now));
    if (d.formType === 'case') return json_(handleCase_(d, now));
    if (d.formType === 'partner') return json_(handlePartner_(d, now));
    return json_({ ok: false, error: 'unknown_form' });
  } catch (err) {
    console.error(err);
    return json_({ ok: false, error: 'server' });
  }
}

/** ブラウザで URL を開いたときの動作確認用 */
function doGet() { return json_({ ok: true, service: '愛媛修繕デスク・売却前おまかせデスク 案件受付' }); }
// @intake-entry-end
