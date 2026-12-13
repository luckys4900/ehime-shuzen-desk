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
  '顧客同意(共有)'
];
// 案件ごとの営業段階（案件の進み具合を9段階で見る。詳細な12段階の流れは「対応状況」＝CASE_STAGES）
var SALES_CASE_STAGES = ['案件相談', '施工側確認', '現地調査', '見積提出', '成約', '施工完了', '報酬請求', '報酬入金', '失注'];
// 対応状況（CASE_STAGES）から営業段階への目安の対応表。入力の目安であり、自動では上書きしない
var STAGE_MAP = { '案件受付': '案件相談', '内容確認': '案件相談', '対応可否の確認': '施工側確認', '必要情報の追加確認': '施工側確認', '現地調査の要否判断': '現地調査', '現地調査日の調整': '現地調査', '見積提出予定のご案内': '見積提出', '正式見積': '見積提出', '発注': '成約', '施工・作業': '成約', '完了確認': '施工完了', '写真報告': '施工完了', '見送り・失注': '失注' };

// ---- 営業台帳（法人／営業活動／報酬台帳）。案件とは別シートで管理する ----
var COMPANY_HEADERS = ['法人ID', '法人名', '法人名(正規化)', '業種区分', '所在地(市町)', '公式URL', '公開連絡先', '営業受付条件', '法人番号', '取得元URL', '取得日', '検証状態', '除外', 'スコア合計', 'スコア根拠', '優先度', '営業段階', '担当者', '最終接触日', '次回行動', '次回行動日', '再営業予定日', '失注理由', '担当変更履歴', 'メモ',
  // アウトバウンド営業（Gmail下書き）用。アドレスは公開情報から人が確認したものだけを入れ、推測しない
  '営業用メール', '営業用メール取得元', '再連絡禁止', '最終下書き日', '提案チャネル', '提案文面', '提案電話台本', '営業ウェーブ'];
var COMPANY_STAGES = ['未接触', '接触済み', '返信あり', '商談', '案件相談', '失注'];
var ACTIVITY_HEADERS = ['活動ID', '日時', '法人ID', '担当者', '手段', '内容要約', '結果', '次回行動', '次回行動日', '承認者', '承認日時', '所要時間(分)', '経費(円)',
  'スレッドID', '下書きID', '参照タグ', '送信状態', '送信日時', '経路', 'メッセージID'];
var SEND_STATES = ['下書き', '送信済み', '取消'];
var ACTIVITY_METHODS = ['メール', '電話', '訪問', 'フォーム', 'その他'];
var FEE_HEADERS = ['報酬ID', '案件ID', '法人ID', '施工パートナーID', '成約金額(税抜)', '報酬率', '報酬額(税抜)', '消費税', '報酬額(税込)', '報酬発生条件', '請求日', '入金予定日', '入金日', '入金額', '差異', '状態', '根拠(契約書・合意の所在)', 'メモ', '成約日'];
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
  'raw_quote', 'llm_status', 'why_now', 'next_action', 'notes', 'company_fit', 'urgency', 'category', '営業文面', '電話台本', '取込日時', '判断', '判断者', '判断日時'];
var LEAD_DECISIONS = ['承認', '電話', '保留', '除外', '施工側確認'];
var LEAD_PRIORITIES = ['S1', 'S2', 'S3', 'A', 'B'];
var LEAD_GATES = ['pass', '確認待ち', 'fail'];
var LEAD_ID_RE = /^[A-Za-z0-9_-]{4,40}$/;
var LEAD_MAX_CSV = 300000;     // 取込むCSVの最大文字数
var LEAD_MAX_ROWS = 500;       // 1回の取込の最大行数
var LEAD_MAX_FIELD = { raw_quote: 1000, '営業文面': 20000, '電話台本': 20000, gate_reasons: 1000, why_now: 1000, next_action: 500, notes: 500 };
var MIN_LEAD_TOKEN = 32;
var TODAY_SHEET = 'TODAY_ACTIONS';

// ---- アウトバウンド営業（Gmail 下書き・返信の取込・ザキさんへの引き継ぎ・作業時間・商談報告） ----
var REPLY_HEADERS = ['返信ID', '営業活動ID', '法人ID', 'スレッドID', 'メッセージID', '受信日時', '差出人', '抜粋', '分類', '根拠', '状態', '返信下書き文', '日程候補', '施工側確認事項', '案件番号', '顧客同意(共有)', '引き継ぎ日時', '下書きID', '承認者', '処理日時', '別ドメイン', 'メモ'];
var REPLY_CATEGORIES = ['商談希望', '資料希望', '具体的な案件相談', '将来の見込み', '質問・条件確認', '現時点で不要', '営業連絡拒否', '自動返信', '判断不能'];
var REPLY_STATES = ['新着', '返信下書き済み', 'ザキさん確認待ち', '対応済み'];
var TIME_HEADERS = ['日付', '区分', '分', 'メモ'];
var TIME_KINDS = ['準備・管理', '電話', '商談・訪問'];
var REPORT_HEADERS = ['報告ID', '法人ID', '案件番号', '商談日', '報告者', '顧客が困っている業務', '現在の施工業者・外注体制', '不足している工種', '発注頻度', '希望する対応条件', '見積依頼の有無', '結果', '失注理由', '次回の営業機会', 'メモ'];
var REPORT_FREQ = ['月数回', '月1回', '四半期', '年数回', '不明'];
var REPORT_QUOTE = ['あり', 'なし', '検討中'];
var REPORT_RESULT = ['継続商談', '見積依頼', '成約', '失注', '保留'];
var WAVES = ['1', '2', '3+'];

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
// 返信（先方の文）・商談報告（LINE の貼り付け）など外から来る自由記述
PUBLIC_TEXT_COLUMNS = PUBLIC_TEXT_COLUMNS.concat(['差出人', '抜粋', '根拠', '返信下書き文', '日程候補', '施工側確認事項', '顧客が困っている業務', '現在の施工業者・外注体制', '不足している工種', '希望する対応条件', '次回の営業機会', '失注理由', '営業用メール', '営業用メール取得元', '提案文面', '提案電話台本']);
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
  var limit = bucket === 'partner' ? limitFromProp_('RATE_LIMIT_PARTNER_PER_10MIN', 10) : bucket === 'lead' ? limitFromProp_('LEAD_IMPORT_RATE_PER_10MIN', 6) : limitFromProp_('RATE_LIMIT_PER_10MIN', 30);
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
    var name = a.bucket === 'partner' ? '協力事業者の登録フォーム' : a.bucket === 'lead' ? 'リード候補の取込（lead_import）' : '案件相談フォーム';
    notify_('【要確認】受付の上限に達しました｜' + name, [
      name + 'の受付が、10分あたりの上限に達しました。この枠が終わるまで、新しい送信は「しばらくしてから」と案内されます（その送信は保存されません）。',
      '', '対象：' + name, '枠の開始：' + a.windowStart + '（10分間）', '受付数：' + a.count + ' / 上限 ' + a.limit,
      '', '心当たりがなければ、大量の送信（スパム）の可能性があります。実際の問い合わせが落ちていないか、台帳と電話・メールを確認してください。',
      '上限はスクリプト プロパティ ' + (a.bucket === 'partner' ? 'RATE_LIMIT_PARTNER_PER_10MIN' : 'RATE_LIMIT_PER_10MIN') + ' で変更できます。このメールは同じ枠につき1回だけ送ります。'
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

function handleCase_(d, now) {
  var errors = validateCase_(d);
  if (errors.length) return { ok: false, error: 'invalid', fields: errors };
  var line = BUSINESS_LINES[d.business_line] ? d.business_line : 'unknown';
  var lineName = BUSINESS_LINES[line] || '不明';
  var lock = LockService.getScriptLock();
  lock.waitLock(20000);
  var caseId;
  var isTest = isTestCase_(d);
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
  var services = list_(d.services).join('、');
  var v = {
    '受付日時': Utilities.formatDate(now, TZ, 'yyyy/MM/dd HH:mm:ss'), '案件番号': caseId, 'サービス': lineName, 'サービス区分': line,
    '会社名': str_(d.company, 200), 'ご担当者名': str_(d.name, 100), '電話番号': str_(d.tel, 30), 'メールアドレス': str_(d.email, 200), '業種': str_(d.segment, 50),
    '物件エリア': str_(d.area, 50), '物件住所': str_(d.address, 300), '物件・建物種別': str_(d.ptype, 30), '使用状況': str_(d.occupancy, 30),
    '売却工程': str_(d.status, 30), '物件の状況': list_(d.features).join('、'), '緊急度': str_(d.urgency, 50), '普段の施工会社で対応できない理由': list_(d.reason).join('、'),
    '希望時期': str_(d.timing, 30), '相談内容': services, '補足説明': str_(d.note, 3000), '写真枚数': photos.count, '写真フォルダ': photos.url,
    '相談の種類': str_(d.intent, 30), '流入元': str_(d.entry, 500), '入口コピー': str_(d.offer, 30), '送信元ページ': pageUrl_(d.page), '対応状況': isTest ? '見送り・失注' : '案件受付', 'メモ': memo.join('／'),
    '法人ID': '', '営業段階': isTest ? '失注' : '案件相談', '営業経路': route.text, '法人ID(候補・要確認)': candidate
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
    notify_((isTest ? '[TEST]' : '') + '【案件相談｜' + lineName + '】' + caseId + '｜' + str_(d.company, 60) + '｜' + services, lines);
  } catch (e4) { console.error(e4); appendCaseMemo_(caseId, '通知失敗'); }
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

function withLock_(fn) {
  var lock = LockService.getScriptLock();
  lock.waitLock(20000);
  try { return fn(); } finally { lock.releaseLock(); }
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
  var bg = normalizeBangou_(houjinBangou), host = urlKey_(url), nn = normalizeCompanyName_(name), i;
  if (bg) for (i = 0; i < rows.length; i++) if (normalizeBangou_(rows[i].o['法人番号']) === bg) return String(rows[i].o['法人ID']);
  if (host) for (i = 0; i < rows.length; i++) if (urlKey_(rows[i].o['公式URL']) === host) return String(rows[i].o['法人ID']);
  if (nn) for (i = 0; i < rows.length; i++) if (normalizeCompanyName_(rows[i].o['法人名']) === nn) return String(rows[i].o['法人ID']);
  return '';
}

function findCompanyById_(id) {
  if (!COMPANY_ID_RE.test(str_(id, 20))) return null;
  var t = readTable_('法人');
  if (!t) return null;
  for (var i = 0; i < t.rows.length; i++) if (String(t.rows[i].o['法人ID']) === id) return { table: t, row: t.rows[i] };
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
    if (dup) return { ok: true, id: dup, duplicate: true };
    var o = {};
    COMPANY_HEADERS.forEach(function (h) { o[h] = c[h] === undefined ? '' : c[h]; });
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
function updateCompany_(id, patch, now) {
  now = now || new Date();
  return withLock_(function () { return updateCompanyLocked_(id, patch, now); });
}
/** updateCompany_ の本体（呼び出し側で LockService のロックを取っていること） */
function updateCompanyLocked_(id, patch, now) {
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
// 空のあいだは計算を拒否し「報酬率未確定」と返します。10% は検討中の仮説にすぎず、確定値ではありません。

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
function setCaseSalesStage_(caseNumber, stage, reason) {
  stage = str_(stage, 30);
  if (SALES_CASE_STAGES.indexOf(stage) < 0) return { ok: false, error: 'invalid', fields: ['営業段階'] };
  if (stage === '失注' && !str_(reason, 500).trim()) return { ok: false, error: 'invalid', fields: ['失注理由'] };
  return withLock_(function () {
    var found = findCaseRow_(caseNumber);
    if (!found) return { ok: false, error: 'not_found' };
    setCaseCell_(found, '営業段階', stage);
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
  return s
    .replace(/https?:\/\/\S+|www\.\S+/gi, '［URL］')
    .replace(/[A-Za-z0-9._%+\-]+@[A-Za-z0-9.\-]+\.[A-Za-z]{2,}/g, '［メール］')
    .replace(/\+?\d[\d\-‐\s().]{7,}\d/g, function (m) { return m.replace(/\D/g, '').length >= 9 ? '［電話番号］' : m; })
    .replace(/〒?\s*\d{3}[-‐]\d{4}/g, '［郵便番号］')
    .replace(/\d+\s*丁目(?:\s*\d+)?(?:\s*-\s*\d+)*\s*号?|\d+\s*番地?(?:\s*\d+\s*号?)?|\d+-\d+(?:-\d+)?/g, '［番地］');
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
function isHumanName_(n) { return !!n && !/^(ai|claude|gpt|bot|system|auto|chatgpt|gemini)\b/i.test(n) && !/^(システム|自動|ボット)/.test(n); }

// 営業メールの禁止語（本文・件名）。「相談無料」だけは許可
var OUTREACH_BANNED = ['実績', '件数', '即日', '24時間', '翌日', '日以内', '保証', '最安', '無料', 'キーボックス', '立会い不要', '相見積', '顧問契約'];
var OPT_OUT_RE = /配信停止|受信拒否|オプトアウト|(今後|以後)[^\n]{0,30}(ご連絡|配信|送信)[^\n]{0,20}(不要|控え|停止|お断り|希望され)|(不要|ご不要)[^\n]{0,30}(ご連絡|連絡)を?(控え|停止)|ご連絡を控え/;

/** 本文・件名の点検。戻り値：問題の文字列の配列（空なら通過）。運営者情報（SENDER_BLOCK）が未設定のときは先頭が「運営者情報が未設定」 */
function outreachTextProblems_(subject, body, opts) {
  opts = opts || {};
  var p = [];
  var sb = String(prop_('SENDER_BLOCK', '')).replace(/\r\n?/g, '\n').trim();
  if (!sb) p.push('運営者情報が未設定');
  var all = nfkc_(str_(subject, 300) + '\n' + str_(body, 20000)).split('相談無料').join('');
  OUTREACH_BANNED.forEach(function (w) { if (all.indexOf(w) >= 0) p.push('禁止語：' + w); });
  if (/10\s*(%|パーセント)/.test(all)) p.push('禁止語：10%');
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

function ownAddress_() {
  var a = emailOf_(prop_('OUTREACH_FROM_EMAIL', ''));
  if (a) return a;
  try { return emailOf_(Session.getEffectiveUser().getEmail()); } catch (e) { return ''; }
}

function fail_(code, message) { return { ok: false, error: code, message: message || code }; }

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
  if (/^yes$/i.test(String(c['除外'] || '').trim())) return fail_('excluded', '除外の法人には作りません');
  if (truthy_(c['再連絡禁止'])) return fail_('do_not_contact', '再連絡禁止の法人には作りません');
  var isForm = /^(FORM|FORM_OK|フォーム)$/i.test(channel), isPhone = /^(PHONE|PHONE_OK|電話)$/i.test(channel);
  if (channel !== 'EMAIL_OK' && !isForm && !isPhone) return fail_('channel', 'チャネルが EMAIL_OK（メール可）ではありません');
  if (!approver || !isHumanName_(approver)) return fail_('no_approver', '承認者（人の名前）が必要です');
  var route = str_(o.route, 60).trim();
  if (isForm || isPhone) {
    return withLock_(function () {
      var r = appendActivityLocked_({ '法人ID': cid, '担当者': str_(o.owner, 60).trim() || approver, '手段': isForm ? 'フォーム' : '電話', '内容要約': str_(o.summary, 300) || (isForm ? 'フォームでの営業連絡（記録のみ・下書きなし）' : '電話での営業連絡（記録のみ）'), '結果': '発信記録', '承認者': approver, '経路': route }, now, '', true);
      updateCompanyLocked_(cid, { '最終接触日': dayStr_(now), '営業段階': String(c['営業段階']) === '未接触' ? '接触済み' : c['営業段階'] }, now);
      return { ok: true, draft: false, activityId: r.id };
    });
  }
  var miss = missingOutreachColumns_();
  if (miss.length) return fail_('setup', 'setupSales を実行してください（不足：' + miss.slice(0, 4).join('、') + '）');
  var to = str_(o.to, 200).trim(), reg = String(c['営業用メール'] || '').trim();
  if (!reg || !emailOf_(reg) || emailOf_(reg) !== reg.toLowerCase()) return fail_('address_mismatch', '法人に営業用メールが記録されていません');
  if (!String(c['営業用メール取得元'] || '').trim()) return fail_('address_mismatch', '営業用メールの取得元が記録されていません');
  if (to.toLowerCase() !== reg.toLowerCase() || /[\r\n,;<>]/.test(to)) return fail_('address_mismatch', '宛先が法人の営業用メールと一致しません');
  var subjectIn = str_(o.subject, 200).replace(/[\r\n]+/g, ' ').replace(/\s*\[ref:[^\]]*\]/g, '').trim();
  var body = str_(o.body, 20000);
  if (!subjectIn || !body.trim()) return fail_('body', '件名と本文が必要です');
  var problems = outreachTextProblems_(subjectIn, body, { optOut: true });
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
    var todays = mine.filter(function (r) { var d = cellDate_(r.o['日時']); return d && dayStr_(d) === today; });
    if (todays.length >= cap) return fail_('daily_cap', '1日の下書き上限（' + cap + '件）に達しました');
    var id, existing = null;
    if (o.activityId) {
      existing = acts.filter(function (r) { return String(r.o['活動ID']) === String(o.activityId); })[0];
      if (!existing || String(existing.o['法人ID']) !== cid || !String(existing.o['承認者'] || '').trim() || String(existing.o['スレッドID'] || '')) return fail_('no_approver', '指定の営業活動は、承認済みの未使用の行ではありません');
      id = String(existing.o['活動ID']);
    } else id = nextSeqId_('A', 5);
    var tag = '[ref:' + id + ']', subject = subjectIn + ' ' + tag;
    var draft, draftId, threadId;
    try {
      draft = GmailApp.createDraft(to, subject, body);
      draftId = String(draft.getId());
      threadId = String(draft.getMessage().getThread().getId());
    } catch (e) { console.error(e); return fail_('gmail', 'Gmail の下書きを作れませんでした'); }
    var extra = { 'スレッドID': threadId, '下書きID': draftId, '参照タグ': tag, '送信状態': '下書き', '結果': '下書き作成', '経路': route };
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
var RE_REFUSE = [/(今後|以後|以降|今後は)[^。\n]{0,10}連絡[^。\n]{0,6}(不要|いらない|しないで|ご遠慮|お断り|控えて|やめて)/, /(送ら|送信し)ないでください|送らないで/, /配信(を)?(停止|解除)|解除してください|(登録|個人情報)を削除|削除してください/, /営業(メール|連絡|電話)?(は|を)?(お断り|不要|ご遠慮)|迷惑(です|メール)/, /連絡しないで/, /stop\s+contacting|unsubscribe|do\s+not\s+(contact|email)/i, /訴え|通報/];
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
var RE_NOTNEED = /間に合っています|足りています|付き合いのある|取引(先|業者)がいる|見送り|予定はありません|予定(は)?ない|必要ありません|必要ない|対応不要|不要です|今回は/;

function firstMatch_(res, text) {
  res = Array.isArray(res) ? res : [res];
  for (var i = 0; i < res.length; i++) { var m = res[i].exec(text); if (m) return m[0]; }
  return '';
}
function uniq_(a) { return a.filter(function (x, i) { return a.indexOf(x) === i; }); }
function extractTrades_(text) { return uniq_(String(text).match(RE_TRADE) || []).slice(0, 5); }

/** 返信の分類（純粋関数）。優先順位：営業連絡拒否 → 自動返信 → 具体的な案件相談 → 商談希望 → 資料希望 → 質問・条件確認 → 将来の見込み → 現時点で不要 → 判断不能。複合は進みが大きい方を主分類にし、他は secondary に */
function classifyReply_(subject, body, from) {
  var text = nfkc_(str_(subject, 300) + '\n' + str_(body, 20000));
  var out = { category: '判断不能', evidence: '', secondary: [], technical: false, injection: false, bounce: false };
  var ev = firstMatch_(RE_REFUSE, text);
  if (ev) { out.category = '営業連絡拒否'; out.evidence = ev; return out; }
  ev = firstMatch_(RE_AUTO, text) || (RE_BOUNCE.test(String(from || '')) ? 'mailer-daemon' : '');
  if (ev) { out.category = '自動返信'; out.evidence = ev; out.bounce = RE_BOUNCE.test(text) || RE_BOUNCE.test(String(from || '')); return out; }
  var inj = firstMatch_(RE_INJECT, text);
  if (inj) { out.injection = true; out.evidence = '指示らしい文：' + inj; return out; }
  if (!text.replace(/\s/g, '')) { out.evidence = '本文が空'; return out; }
  var trade = text.match(RE_TRADE) || [], hasState = RE_STATE.test(text);
  var sig = [trade.length > 0, RE_PLACE.test(text), RE_TIME.test(text), hasState];
  var found = [];
  // 具体的な案件相談：工種または症状があり、場所・時期・症状・工種のうち2つ以上が具体的に書かれている
  if ((trade.length > 0 || hasState) && sig.filter(Boolean).length >= 2) found.push(['具体的な案件相談', trade[0] || firstMatch_(RE_STATE, text)]);
  [['商談希望', RE_MEET], ['資料希望', RE_DOC], ['質問・条件確認', RE_QUESTION], ['将来の見込み', RE_FUTURE], ['現時点で不要', RE_NOTNEED]].forEach(function (p) { var m = firstMatch_(p[1], text); if (m) found.push([p[0], m]); });
  if (!found.length) { out.evidence = '該当する表現なし'; return out; }
  out.category = found[0][0]; out.evidence = found[0][1];
  out.secondary = found.slice(1).map(function (f) { return f[0]; });
  if (out.category === '質問・条件確認') out.technical = RE_TECH.test(text);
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
  if (cat === '営業連絡拒否') {
    // 他のどの処理より先に：再連絡禁止・失注・未送信の下書きを取り消す（別ドメインや禁止済みでも止める側に倒す）
    updateCompanyLocked_(cid, { '再連絡禁止': true, '営業段階': '失注', '失注理由': '営業連絡拒否', '次回行動': '', '次回行動日': '', '再営業予定日': '' }, now);
    cancelUnsentDrafts_(cid);
    excludeLeadsOf_(c['法人名']);
    row['状態'] = '対応済み'; row['メモ'] = (row['メモ'] ? row['メモ'] + '／' : '') + '再連絡禁止に設定。返信は作りません';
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
    row['メモ'] = (row['メモ'] ? row['メモ'] + '／' : '') + '人が読んで分類する';
  } else if (apply) {
    var ctx = { technical: cls.technical }, next = '', stage = '返信あり', extra = { '最終接触日': today };
    if (cat === '商談希望') { var sl = proposeSlots_(now); row['日程候補'] = sl.slots.join('\n'); ctx.slots = sl.slots; next = '候補日3つを確認して返信下書きを作る'; nextDate = today; }
    else if (cat === '資料希望') { next = '送る資料を選んで返信下書きを作る（報酬率・契約条件は載せない）'; nextDate = today; }
    else if (cat === '具体的な案件相談') {
      stage = '案件相談'; next = 'ザキさんへ確認（引き継ぎカード）。可否・金額・工期は約束しない'; nextDate = today;
      row['状態'] = 'ザキさん確認待ち';
      row['施工側確認事項'] = '確認事項：対応可否と現地調査の最短日／現地調査の費用の有無' + (extractTrades_(excerpt).length ? '／工種：' + extractTrades_(excerpt).join('・') : '') + '  出所：営業活動ID ' + act.o['活動ID'] + '  回答期限：【要設定】  回答者：ザキさん';
      row['案件番号'] = createCaseFromReply_(comp, id, excerpt, now);
    } else if (cat === '質問・条件確認') {
      next = cls.technical ? 'ザキさんの回答を確認してから返信する' : '公開情報の範囲で回答する（報酬率・契約条件は書かない）'; nextDate = today;
      if (cls.technical) { row['状態'] = 'ザキさん確認待ち'; row['施工側確認事項'] = '確認事項：' + excerpt.slice(0, 80) + '  出所：営業活動ID ' + act.o['活動ID'] + '  回答期限：【要設定】  回答者：ザキさん'; }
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

/** 営業連絡を拒否した法人の、リード候補（同じ組織名）の行を「除外」にして、今後の営業の候補に出さない */
function excludeLeadsOf_(name) {
  var t = readTable_('リード候補'), key = normalizeCompanyName_(name);
  if (!t || !key) return 0;
  var n = 0;
  t.rows.forEach(function (r) {
    if (normalizeCompanyName_(r.o['org']) !== key || String(r.o['判断']) === '除外') return;
    setCellByName_(t.sheet, t.headers, r.n, '判断', '除外');
    setCellByName_(t.sheet, t.headers, r.n, '判断者', '営業連絡拒否（自動）');
    n++;
  });
  return n;
}

/** その法人の、未送信の下書き（初回・返信とも）を Gmail から削除し、送信状態を取消にする */
function cancelUnsentDrafts_(cid) {
  var t = readTable_('営業活動');
  if (!t) return 0;
  var n = 0;
  t.rows.forEach(function (r) {
    if (String(r.o['法人ID']) !== cid || String(r.o['送信状態']) !== '下書き') return;
    var did = String(r.o['下書きID'] || '');
    var deleted = true;
    try { if (did && typeof GmailApp !== 'undefined') GmailApp.getDraft(did).deleteDraft(); } catch (e) { console.error(e); deleted = false; }
    setCellByName_(t.sheet, t.headers, r.n, '送信状態', '取消');
    // Gmail から削除できなかったときは、取消にしたうえで目印を残し、TODAY_ACTIONS に出して人が削除する
    if (!deleted) setCellByName_(t.sheet, t.headers, r.n, '結果', 'Gmail下書きの削除待ち');
    n++;
  });
  return n;
}

/** 返信から案件を作る（高速ルート）：営業段階=案件相談、法人IDに紐付け。連絡先は入れない（同意後に人が入れる） */
function createCaseFromReply_(comp, replyId, excerpt, now) {
  var sheet = SpreadsheetApp.openById(prop_('SHEET_ID')).getSheetByName('案件');
  if (!sheet) return '';
  var c = comp.row.o, id = nextId_(prop_('CASE_PREFIX', 'MAT'), now), trades = extractTrades_(excerpt).join('、');
  var tm = RE_TIME.exec(nfkc_(excerpt));
  appendObj_(sheet, headersOf_(sheet), { '受付日時': nowStr_(now), '案件番号': id, 'サービス': '愛媛修繕デスク', 'サービス区分': 'repair_desk', '会社名': str_(c['法人名'], 200), '業種': str_(c['業種区分'], 50), '物件エリア': str_(c['所在地(市町)'], 50), '相談の種類': '営業返信からの案件相談', '相談内容': trades || excerpt.slice(0, 100), '補足説明': excerpt.slice(0, 500), '希望時期': tm ? tm[0] : '', '流入元': 'outreach', '対応状況': '案件受付', '営業段階': '案件相談', '法人ID': String(c['法人ID']), 'メモ': '返信ID ' + replyId + '／ザキさん確認待ち（営業手順を飛ばした高速ルート）' });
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
  var miss = missingOutreachColumns_();
  if (miss.length) return { ok: false, error: 'setupSales を実行してください', fields: miss.slice(0, 6) };
  var ids = [];
  mustTable_('営業活動').rows.forEach(function (r) { var tid = String(r.o['スレッドID'] || '').trim(); if (tid && ids.indexOf(tid) < 0) ids.push(tid); });
  var res = { ok: true, threads: 0, sent: 0, replies: 0, errors: 0, byCategory: {} };
  ids.forEach(function (tid) {
    var msgs;
    try {
      var th = GmailApp.getThreadById(tid);
      if (!th) { res.errors++; return; }
      msgs = th.getMessages().map(function (m) { return { id: String(m.getId()), from: String(m.getFrom()), date: m.getDate(), body: m.getPlainBody(), subject: m.getSubject(), draft: !!m.isDraft() }; });
    } catch (e) { console.error(e); res.errors++; return; }
    res.threads++;
    var r = withLock_(function () { return processThread_(tid, msgs, own, now); });
    res.sent += r.sent; res.replies += r.replies;
    Object.keys(r.byCategory).forEach(function (k) { res.byCategory[k] = (res.byCategory[k] || 0) + r.byCategory[k]; });
  });
  return res;
}

function processThread_(tid, msgs, own, now) {
  var out = { sent: 0, replies: 0, byCategory: {} };
  var at = mustTable_('営業活動'), acts = at.rows.filter(function (r) { return String(r.o['スレッドID'] || '').trim() === tid; });
  if (!acts.length) return out;
  var ownSent = msgs.filter(function (m) { return !m.draft && emailOf_(m.from) === own; });
  // 送信検出：スレッドにある「自分の送信済みメッセージ」の数が、記録済みの「送信済み」の行より多ければ、古い下書きの行から順に「送信済み」にする
  var sentMsgs = ownSent.slice().sort(function (a, b) { return a.date - b.date; });
  var done = acts.filter(function (r) { return String(r.o['送信状態']) === '送信済み'; }).length;
  acts.filter(function (r) { return String(r.o['送信状態']) === '下書き'; }).forEach(function (r) {
    var hit = sentMsgs[done], made = cellDate_(r.o['日時']);
    if (!hit || (made && hit.date.getTime() < made.getTime() - 2000)) return;
    done++;
    setCellByName_(at.sheet, at.headers, r.n, '送信状態', '送信済み');
    setCellByName_(at.sheet, at.headers, r.n, '送信日時', cellFor_('送信日時', nowStr_(hit.date)));
    setCellByName_(at.sheet, at.headers, r.n, 'メッセージID', cellFor_('メッセージID', hit.id));      // 送信済みメッセージのID（下書きIDとは別）
    var f = findCompanyById_(String(r.o['法人ID']));
    if (f) updateCompanyLocked_(String(r.o['法人ID']), { '最終接触日': dayStr_(hit.date), '営業段階': String(f.row.o['営業段階']) === '未接触' ? '接触済み' : f.row.o['営業段階'] }, now);
    out.sent++;
  });
  var base = acts.filter(function (r) { return String(r.o['結果']) === '下書き作成'; })[0] || acts[0];
  var comp = findCompanyById_(String(base.o['法人ID']));
  if (!comp) return out;
  var known = {};
  (readTable_('返信') || { rows: [] }).rows.forEach(function (r) { known[String(r.o['メッセージID'])] = true; });
  msgs.filter(function (m) { return !m.draft && emailOf_(m.from) !== own && !known[m.id]; }).sort(function (a, b) { return a.date - b.date; }).forEach(function (m) {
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
  var body = String(r['返信下書き文'] || '');
  if (!body.trim()) return fail_('body', '返信下書き文が空です');
  var problems = outreachTextProblems_('', body, { optOut: false });
  if (problems.length) return { ok: false, error: problems[0] === '運営者情報が未設定' ? '運営者情報が未設定' : 'body', message: problems.join('／'), problems: problems };
  if (typeof GmailApp === 'undefined') return fail_('gmail_unavailable', 'GmailApp が使えません');
  return withLock_(function () {
    var draft, draftId;
    try {
      var th = GmailApp.getThreadById(String(r['スレッドID']));
      if (!th) return fail_('gmail', 'スレッドが見つかりません');
      draft = th.createDraftReply(body); draftId = String(draft.getId());
    } catch (e) { console.error(e); return fail_('gmail', 'Gmail の返信下書きを作れませんでした'); }
    var act = (readTable_('営業活動') || { rows: [] }).rows.filter(function (x) { return String(x.o['活動ID']) === String(r['営業活動ID']); })[0];
    var a = appendActivityLocked_({ '法人ID': String(r['法人ID']), '担当者': approver, '手段': 'メール', '内容要約': '返信の下書きを作成（' + cat + '・承認済み・未送信）', '結果': '返信下書き作成', '承認者': approver, 'スレッドID': String(r['スレッドID']), '下書きID': draftId, '参照タグ': act ? String(act.o['参照タグ'] || '') : '', '送信状態': '下書き', '経路': act ? String(act.o['経路'] || '') : '' }, now, '', true);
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
/** ザキさんへカードを渡した（LINE に貼った）ことを記録する。引き継ぎ数の集計に使う */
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

// ---------- ザキさんへの引き継ぎカード ----------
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

// ---------- 商談報告（ザキさんが LINE で書き、運営者が貼る） ----------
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
    o['報告ID'] = nextSeqId_('M', 4); o['法人ID'] = cid; o['案件番号'] = caseNo; o['商談日'] = day; o['報告者'] = str_(opts['報告者'] || v['報告者'], 60) || 'ザキさん';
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
function showOutreachMetrics() { return showResult_('営業の指標（直近30日）', outreachMetrics_()); }

// ---------- 運営者が使う操作（メニュー） ----------
/** 時間トリガーから呼ぶ入口（ダイアログなし）。送信はしない */
function syncOutreachThreads() { return syncOutreachThreads_(new Date()); }
function runSyncOutreach() { return showResult_('スレッドの同期（読み取りのみ・何も送りません）', syncOutreachThreads_(new Date())); }
/** 任意（既定はオフ）：1時間ごとに syncOutreachThreads を実行する時間トリガー。何度実行しても1つだけ */
function installOutreachSyncTrigger() {
  ScriptApp.getProjectTriggers().forEach(function (t) { if (t.getHandlerFunction() === 'syncOutreachThreads') ScriptApp.deleteTrigger(t); });
  ScriptApp.newTrigger('syncOutreachThreads').timeBased().everyHours(1).create();
  return showResult_('時間トリガー', { ok: true, message: '1時間ごとにスレッドを同期します（読み取りのみ。メールは送りません）' });
}
function removeOutreachSyncTrigger() {
  var n = 0;
  ScriptApp.getProjectTriggers().forEach(function (t) { if (t.getHandlerFunction() === 'syncOutreachThreads') { ScriptApp.deleteTrigger(t); n++; } });
  return showResult_('時間トリガー', { ok: true, removed: n });
}
function runHandoffCard() {
  var ui = SpreadsheetApp.getUi();
  var a = ui.prompt('引き継ぎカード', '返信ID（例：R-00001）または法人ID（例：C-0001）', ui.ButtonSet.OK_CANCEL);
  if (a.getSelectedButton() !== ui.Button.OK) return null;
  var res = buildHandoffCard_(a.getResponseText());
  if (!res.ok) { ui.alert('引き継ぎカード', 'カードを作れません：' + res.error, ui.ButtonSet.OK); return null; }
  var text = res.text + '\n\n--- LINE 短縮版（' + res.line.length + '文字） ---\n' + res.line;
  ui.alert('引き継ぎカード', text, ui.ButtonSet.OK);
  if (res.replyId && confirmRun_('引き継ぎの記録', 'このカードをザキさんへ渡しましたか？（YES で「引き継ぎ日時」を記録）')) {
    var w = ui.prompt('承認者', 'あなたの名前', ui.ButtonSet.OK_CANCEL);
    if (w.getSelectedButton() === ui.Button.OK) markHandoffSent_(res.replyId, w.getResponseText(), new Date());
  }
  return text;
}
function runReplyDraft() {
  var ui = SpreadsheetApp.getUi();
  var a = ui.prompt('返信の下書きを作る（送りません）', '返信ID（例：R-00001）', ui.ButtonSet.OK_CANCEL);
  if (a.getSelectedButton() !== ui.Button.OK) return null;
  var b = ui.prompt('承認者', '返信下書き文を読んで承認した人の名前', ui.ButtonSet.OK_CANCEL);
  if (b.getSelectedButton() !== ui.Button.OK) return null;
  return showResult_('返信の下書き', createReplyDraft_(a.getResponseText().trim(), b.getResponseText(), new Date()));
}
function runMarkReplyHandled() {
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
function logPrepTime() { return logTimeDialog_('準備・管理'); }
function logCallTime() { return logTimeDialog_('電話'); }
function logMeetingTime() { return logTimeDialog_('商談・訪問'); }
function showMeetingReportTemplate() {
  var ui = SpreadsheetApp.getUi();
  ui.alert('商談報告のテンプレート（ザキさんに LINE で渡す）', meetingReportTemplate_(), ui.ButtonSet.OK);
  return meetingReportTemplate_();
}
function showMeetingReportImport() {
  var html = HtmlService.createHtmlOutput(
    '<p style="font:14px sans-serif">法人ID（例：C-0001）と、ザキさんが LINE で書いた商談報告を貼り付けてください。</p>' +
    '<input id="c" placeholder="C-0001" style="width:100%"><textarea id="t" style="width:100%;height:230px"></textarea><p><button onclick="google.script.run.withSuccessHandler(function(r){document.getElementById(\'o\').textContent=JSON.stringify(r)}).meetingReportFromDialog(document.getElementById(\'c\').value,document.getElementById(\'t\').value)">取り込む</button></p><pre id="o"></pre>'
  ).setWidth(560).setHeight(480);
  SpreadsheetApp.getUi().showModalDialog(html, '商談報告の取り込み');
}
function meetingReportFromDialog(companyId, text) { return importMeetingReport_(text, String(companyId || '').trim(), { now: new Date() }); }

/** スプレッドシートを開いたときに「運営メニュー」を出す（エディタの「実行」メニューは名前が _ で終わる関数と引数つきの関数を出せないため、運営者が使う操作は下の run…／show… を使う） */
// ---------- リード候補の取込・TODAY_ACTIONS ----------

function isTestLead_(r) {
  return /^TEST-/i.test(String(r.item_id || '')) || /【テスト】/.test(String(r.title || '') + String(r.org || ''));
}

/**
 * リード候補のCSV（lead-engine の export）を「リード候補」シートへ取り込む。
 *  - 値はすべて cellFor_（cell_）を通す。item_id が既にあれば追加せず（重複）、営業文面・電話台本が空のときだけ補う
 *  - 判断・判断者・判断日時は取り込まない（人だけが入れる）
 *  - テストデータ（item_id が TEST- 始まり／【テスト】）は opts.allowTest が true のときだけ。それ以外は拒否して数える
 * 戻り値は件数だけ（データは返さない）：{ ok, added, duplicates, updated, rejected, refused_test, malformed }
 */
function importLeadsFromCsv_(csvText, opts, now) {
  opts = opts || {};
  var text = String(csvText === undefined || csvText === null ? '' : csvText);
  if (text.length > LEAD_MAX_CSV) return { ok: false, error: 'too_large' };
  var parsed = parseCsvEx_(text), data = parsed.rows;
  var res = { ok: true, added: 0, duplicates: 0, updated: 0, rejected: 0, refused_test: 0, malformed: parsed.malformed };
  if (data.length < 2) return res;
  if (data.length - 1 > LEAD_MAX_ROWS) return { ok: false, error: 'too_many_rows' };
  var head = data[0].map(function (h) { return String(h).trim(); });
  if (head.indexOf('item_id') < 0) return { ok: false, error: 'bad_header' };
  return withLock_(function () {
    var t = mustTable_('リード候補');
    var hs = headersOf_(t.sheet);
    var existing = {};
    t.rows.forEach(function (r) { existing[String(r.o.item_id)] = r; });
    var stamp = nowStr_(now || new Date());
    for (var i = 1; i < data.length; i++) {
      if (data[i].length > head.length) { res.malformed++; continue; }
      var r = {};
      head.forEach(function (h, j) { if (LEAD_HEADERS.indexOf(h) >= 0 && h !== '判断' && h !== '判断者' && h !== '判断日時' && h !== '取込日時') r[h] = data[i][j] === undefined ? '' : String(data[i][j]).trim(); });
      Object.keys(LEAD_MAX_FIELD).forEach(function (k) { if (r[k]) r[k] = r[k].slice(0, LEAD_MAX_FIELD[k]); });
      ['title', 'org', 'area', 'trades', 'source_url', 'gate_reasons'].forEach(function (k) { if (r[k]) r[k] = r[k].slice(0, 500); });
      if (!LEAD_ID_RE.test(r.item_id || '')) { res.rejected++; continue; }
      if (isTestLead_(r) && !opts.allowTest) { res.refused_test++; continue; }
      var have = existing[r.item_id];
      if (have) {
        // 既存の行：営業文面・電話台本が空のときだけ補う（他の列は上書きしない）
        var touched = false;
        ['営業文面', '電話台本'].forEach(function (k) {
          if (r[k] && !have.o[k]) { setCellByName_(t.sheet, hs, have.n, k, cellFor_(k, r[k])); have.o[k] = r[k]; touched = true; }
        });
        if (touched) res.updated++; else res.duplicates++;
        continue;
      }
      if (LEAD_PRIORITIES.indexOf(r.priority) < 0 || LEAD_GATES.indexOf(r.gate_status) < 0 || !r.title || !/^https?:\/\//.test(r.source_url || '')) { res.rejected++; continue; }
      r['取込日時'] = stamp;
      appendObj_(t.sheet, hs, r);
      existing[r.item_id] = { n: 0, o: r };
      res.added++;
    }
    return res;
  });
}
function setCellByName_(sheet, headers, rowNum, header, value) {
  sheet.getRange(rowNum, headers.indexOf(header) + 1).setValue(value);
}

/** メニュー「リード候補の取込」：貼り付けたCSVを取り込む（テストデータは取り込まない） */
function showLeadImport() {
  var html = HtmlService.createHtmlOutput(
    '<p style="font:14px sans-serif">lead-engine の export CSV（リード候補）を貼り付けてください。テストデータは取り込まれません。</p>' +
    '<textarea id="t" style="width:100%;height:230px"></textarea><p><button onclick="google.script.run.withSuccessHandler(function(r){document.getElementById(\'o\').textContent=JSON.stringify(r)}).leadImportFromDialog(document.getElementById(\'t\').value)">取り込む</button></p><pre id="o"></pre>'
  ).setWidth(560).setHeight(420);
  SpreadsheetApp.getUi().showModalDialog(html, 'リード候補の取込');
}
/** ダイアログから呼ばれる：テストデータは常に拒否する */
function leadImportFromDialog(csvText) { return importLeadsFromCsv_(csvText, { allowTest: false }, new Date()); }

/** doPost の lead_import：トークン認証。件数だけを返し、データは返さない */
function tokenEquals_(a, b) {
  a = String(a || ''); b = String(b || '');
  var diff = a.length ^ b.length;
  for (var i = 0; i < Math.max(a.length, b.length); i++) diff |= (a.charCodeAt(i) || 0) ^ (b.charCodeAt(i) || 0);
  return diff === 0;
}
function handleLeadImport_(d, now) {
  var tok = prop_('LEAD_IMPORT_TOKEN', '');
  var rl = withLock_(function () { return rateCheck_(now, 'lead', ''); });
  if (!rl.ok) { sendBusyAlert_(rl.alert); return { ok: false, error: 'rate' }; }
  if (tok.length < MIN_LEAD_TOKEN) {
    if (tok !== '') console.warn('LEAD_IMPORT_TOKEN は ' + MIN_LEAD_TOKEN + ' 文字以上が必要です。短いため lead_import は無効です');
    return { ok: false, error: 'unauthorized' };            // 未設定・短すぎるときは無効（機能の有無も知らせない）
  }
  if (typeof d.token !== 'string' || !tokenEquals_(d.token, tok)) return { ok: false, error: 'unauthorized' };
  if (typeof d.csv !== 'string' || d.csv.length > LEAD_MAX_CSV) return { ok: false, error: 'too_large' };
  var r = importLeadsFromCsv_(d.csv, { allowTest: isTestCase_(d) }, now);
  if (!r.ok) return { ok: false, error: r.error };
  return { ok: true, added: r.added, duplicates: r.duplicates, updated: r.updated, rejected: r.rejected, refused_test: r.refused_test };
}

/** 判断が入っていて判断日時が空の行に、判断日時（と、分かれば判断者）を記録する */
function stampLeadDecisions() {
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
function runStampLeadDecisions() { return showResult_('判断日時の記録', stampLeadDecisions()); }

// ---- TODAY_ACTIONS（1画面の「今日やること」。既存シートの行だけから作り、行を創作しない） ----
var TODAY_COLS = 8;
var PRIORITY_RANK_ = { S1: 0, S2: 1, S3: 2, A: 4, B: 5 };
function isQualWindow_(o) { return String(o.category || '') === 'qualification_window'; }   // 資格申請の受付：案件ではない（準備連絡として別枠）
function leadOpen_(o) { return ['保留', '除外'].indexOf(String(o['判断'] || '')) < 0; }
function leadNotExpired_(o, todayStr) {
  var raw = o.deadline, d = Object.prototype.toString.call(raw) === '[object Date]' ? dueDay_(raw) : String(raw || '').replace(/-/g, '/');
  return !d || d >= todayStr;
}
function textRef_(o, rowN) {
  var out = [];
  ['営業文面', '電話台本'].forEach(function (k) {
    var v = String(o[k] || '');
    out.push(k + '：' + (!v ? '未作成' : /^https?:\/\/\S+$/.test(v) ? v : 'あり（リード候補 ' + rowN + '行目）'));
  });
  return out;
}
function leadRow_(r, nextOverride) {
  var o = r.o, t = textRef_(o, r.n);
  return [o.priority + '／' + o.gate_status, String(o.title || '') + (o.org ? '（' + o.org + '）' : ''), o.why_now || '', o.source_url || '', nextOverride || o.next_action || '', t[0], t[1], o.item_id || ''];
}
function sortLeads_(rows) {
  return rows.slice().sort(function (a, b) {
    var ra = PRIORITY_RANK_[a.o.priority], rb = PRIORITY_RANK_[b.o.priority];
    if (ra !== rb) return ra - rb;
    var da = String(a.o.deadline || '9999'), db = String(b.o.deadline || '9999');
    return da < db ? -1 : da > db ? 1 : (a.n - b.n);
  });
}
function dueDay_(raw) { var d = cellDate_(raw); return d ? dayStr_(d) : ''; }

/** TODAY_ACTIONS を作り直す（人が見るだけのシート。何も送らない） */
function buildTodayActions() {
  return withLock_(function () {
    var ss = SpreadsheetApp.openById(prop_('SHEET_ID'));
    var now = new Date(), today = dayStr_(now);
    var leads = (readTable_('リード候補') || { rows: [] }).rows;
    var companies = (readTable_('法人') || { rows: [] }).rows;
    var cases = (readTable_('案件') || { rows: [] }).rows;
    var fees = (readTable_('報酬台帳') || { rows: [] }).rows;
    var replies = (readTable_('返信') || { rows: [] }).rows, acts = (readTable_('営業活動') || { rows: [] }).rows;
    var out = [], bold = [], none = [['該当なし（0件）', '', '', '', '', '', '', '']];
    var counts = {};
    function section(name, rows, limit) {
      bold.push(out.length + 1);
      var shown = rows.slice(0, limit || 10);
      out.push([name + '（' + rows.length + '件' + (rows.length > shown.length ? '・上位' + shown.length + '件を表示' : '') + '）', '', '', '', '', '', '', '']);
      out.push(['区分', '件名・相手', 'なぜ今', '根拠URL', '次にやること', '営業文面', '電話台本', 'ID']);
      (shown.length ? shown : none).forEach(function (r) { out.push(r); });
      counts[name] = rows.length;
    }
    var openLeads = leads.filter(function (r) { return leadOpen_(r.o) && r.o.gate_status !== 'fail' && leadNotExpired_(r.o, today); });
    var undecided = openLeads.filter(function (r) { return !r.o['判断']; });
    // 1. 今日営業するべき上位5件：gate=pass のリード（判断が除外・保留でない）＋ 次回行動日が今日以前の法人。5件に満たなければ、そのまま少なく出す
    var cand = [];
    openLeads.filter(function (r) { return r.o.gate_status === 'pass' && !isQualWindow_(r.o); }).forEach(function (r) { cand.push({ rank: PRIORITY_RANK_[r.o.priority], key: String(r.o.deadline || '9999'), row: leadRow_(r) }); });
    companies.forEach(function (r) {
      var due = dueDay_(r.o['次回行動日']);
      if (!due || due > today || String(r.o['営業段階']) === '失注' || /^yes$/i.test(String(r.o['除外'] || ''))) return;
      cand.push({ rank: 3, key: due, row: ['法人／' + (r.o['営業段階'] || ''), String(r.o['法人名'] || ''), '次回行動日 ' + due + ' になった', r.o['公式URL'] || '', r.o['次回行動'] || '（次回行動が未記入）', '', '', r.o['法人ID'] || ''] });
    });
    cand.sort(function (a, b) { return a.rank !== b.rank ? a.rank - b.rank : (a.key < b.key ? -1 : a.key > b.key ? 1 : 0); });
    section('今日営業するべき上位5件', cand.map(function (c) { return c.row; }), 5);
    section('現在募集中の案件（S1）', sortLeads_(openLeads.filter(function (r) { return r.o.priority === 'S1'; })).map(function (r) { return leadRow_(r); }));
    section('新たに発見した協力業者募集（S2）', sortLeads_(undecided.filter(function (r) { return r.o.priority === 'S2' && !isQualWindow_(r.o); })).map(function (r) { return leadRow_(r); }));
    section('新規営業候補', sortLeads_(undecided.filter(function (r) { return ['S3', 'A', 'B'].indexOf(r.o.priority) >= 0 && !isQualWindow_(r.o); })).map(function (r) { return leadRow_(r); }));
    // 資格申請の受付（案件ではない）：施工パートナーへの準備連絡。期限があるものを期限の近い順に（期限なし・随時は後ろ）
    var qual = openLeads.filter(function (r) { return isQualWindow_(r.o); }).sort(function (a, b) {
      var da = String(a.o.deadline || '9999'), db = String(b.o.deadline || '9999');
      return da < db ? -1 : da > db ? 1 : a.n - b.n;
    });
    section('資格申請の受付（案件ではない・施工側への準備連絡）', qual.map(function (r) {
      return leadRow_(r, '施工側へ資格申請の受付を共有する' + (r.o.deadline ? '（締切 ' + r.o.deadline + '）' : '（期限の記載なし）'));
    }));
    // 5. ザキさんへの確認待ち：施工側確認の案件／工種で確認待ちのリード／判断が「施工側確認」のリード
    var zaki = [];
    cases.filter(function (r) { return String(r.o['営業段階']) === '施工側確認'; }).forEach(function (r) {
      zaki.push(['案件／施工側確認', String(r.o['案件番号'] || '') + ' ' + String(r.o['物件エリア'] || ''), '営業段階が「施工側確認」', '', '施工パートナーに対応可否を確認する', '', '', r.o['案件番号'] || '']);
    });
    leads.filter(function (r) { return !isQualWindow_(r.o) && r.o.gate_status !== 'fail' && leadNotExpired_(r.o, today) && String(r.o['判断']) !== '除外' && (String(r.o['判断']) === '施工側確認' || (r.o.gate_status === '確認待ち' && /(^|\| )trade:/.test(String(r.o.gate_reasons || '')))); })
      .forEach(function (r) { zaki.push(leadRow_(r, '工種を確認する：' + String(r.o.gate_reasons || ''))); });
    // アウトバウンド：返信から来た「ザキさん確認待ち」（具体的な案件相談・施工系の質問）もここに出す
    var coName = {}; companies.forEach(function (r) { coName[String(r.o['法人ID'])] = r.o; });
    replies.filter(function (r) { return String(r.o['状態']) === 'ザキさん確認待ち'; }).forEach(function (r) {
      var co = coName[String(r.o['法人ID'])] || {};
      zaki.push(['返信／' + r.o['分類'], String(co['法人名'] || ''), '返信の分類：' + r.o['分類'] + '（' + r.o['根拠'] + '）', co['公式URL'] || '', r.o['引き継ぎ日時'] ? 'ザキさんの回答を待つ' : '引き継ぎカードを作ってザキさんへ渡す', '', '', r.o['返信ID'] || '']);
    });
    section('ザキさんへの確認待ち', zaki);
    // 6. 返信・見積・成約待ち
    var wait = [];
    companies.filter(function (r) { return ['返信あり', '商談', '案件相談'].indexOf(String(r.o['営業段階'])) >= 0 && !/^yes$/i.test(String(r.o['除外'] || '')); }).forEach(function (r) {
      wait.push(['法人／' + r.o['営業段階'], String(r.o['法人名'] || ''), '営業段階：' + r.o['営業段階'] + (r.o['最終接触日'] ? '（最終接触 ' + dayStr_(cellDate_(r.o['最終接触日']) || now) + '）' : ''), r.o['公式URL'] || '', r.o['次回行動'] || '（次回行動が未記入）', '', '', r.o['法人ID'] || '']);
    });
    cases.filter(function (r) { return ['現地調査', '見積提出'].indexOf(String(r.o['営業段階'])) >= 0; }).forEach(function (r) {
      wait.push(['案件／' + r.o['営業段階'], String(r.o['案件番号'] || '') + ' ' + String(r.o['物件エリア'] || ''), '営業段階：' + r.o['営業段階'], '', r.o['営業段階'] === '見積提出' ? '見積の返事・成約を確認する' : '現地調査の結果を確認する', '', '', r.o['案件番号'] || '']);
    });
    section('返信・見積・成約待ち', wait);
    // 7. 報酬請求・入金待ち
    var feeRows = [];
    var feeNext = { '未請求': '請求書を出す', '請求済': '入金を確認する', '差異あり': '請求額と入金額の差異を確認する' };
    fees.filter(function (r) { return !!feeNext[String(r.o['状態'])]; }).forEach(function (r) {
      var due = r.o['入金予定日'] ? dueDay_(r.o['入金予定日']) : '';
      feeRows.push(['報酬／' + r.o['状態'], String(r.o['報酬ID'] || '') + ' 案件 ' + String(r.o['案件ID'] || ''), '状態：' + r.o['状態'] + (due ? '（入金予定日 ' + due + '）' : ''), '', feeNext[String(r.o['状態'])], '', '', r.o['報酬ID'] || '']);
    });
    section('報酬請求・入金待ち', feeRows);
    // ---- アウトバウンド営業 ----
    var q = {};
    leads.forEach(function (r) { var k = normalizeCompanyName_(r.o.org); if (k && !q[k]) q[k] = r.o; });
    var approved = {};
    acts.forEach(function (r) { if (String(r.o['承認者'] || '').trim() && String(r.o['結果']) !== '返信受信') approved[String(r.o['法人ID'])] = true; });
    var ready = companies.filter(function (r) {
      return String(r.o['次回行動']).trim() === '初回連絡' && !approved[String(r.o['法人ID'])] && !/^yes$/i.test(String(r.o['除外'] || '')) && !truthy_(r.o['再連絡禁止']) && String(r.o['営業段階']) !== '失注';
    });
    section('営業連絡の承認待ち', ready.map(function (r) {
      var l = q[normalizeCompanyName_(r.o['法人名'])] || {}, ch = String(r.o['提案チャネル'] || '') || '（未設定）';
      var txt = String(r.o['提案文面'] || l['営業文面'] || ''), tel = String(r.o['提案電話台本'] || l['電話台本'] || '');
      return ['法人／' + ch, String(r.o['法人名'] || ''), '次回行動が「初回連絡」で、承認済みの営業活動がない（チャネル：' + ch + '）', r.o['取得元URL'] || r.o['公式URL'] || '', '文面を確認し、承認者を入れて下書きを作る（送るのは自分）', txt || '（文面が未作成）', tel || '（電話台本が未作成）', r.o['法人ID'] || ''];
    }));
    var replyRow = function (r, next) {
      var co = coName[String(r.o['法人ID'])] || {};
      return ['返信／' + r.o['分類'], String(co['法人名'] || ''), '分類：' + r.o['分類'] + '（根拠：' + r.o['根拠'] + '）' + (truthy_(r.o['別ドメイン']) ? '［別ドメイン：要確認］' : ''), co['公式URL'] || '', next, r.o['返信下書き文'] || '', r.o['日程候補'] || '', r.o['返信ID'] || ''];
    };
    section('新着返信', replies.filter(function (r) { return String(r.o['状態']) === '新着'; }).map(function (r) { return replyRow(r, '読んで確認する。返信が要るなら返信下書きを作る（メニュー）。自動では何も送らない'); }));
    section('商談希望', replies.filter(function (r) { return String(r.o['分類']) === '商談希望' && String(r.o['状態']) !== '対応済み'; }).map(function (r) { return replyRow(r, '候補日（右端の台本欄）を確認して返信下書きを作る。日程が決まったら予定は自分で作る'); }));
    section('施工側への引き継ぎ待ち', replies.filter(function (r) { return String(r.o['状態']) === 'ザキさん確認待ち' && !String(r.o['引き継ぎ日時'] || '').trim(); }).map(function (r) { return replyRow(r, '引き継ぎカードを作ってザキさんへ渡す（同意前は連絡先なし）'); }));
    var qw = [];
    cases.filter(function (r) { return String(r.o['法人ID'] || '').trim() && ['見積提出', '成約', '施工完了', '報酬請求'].indexOf(String(r.o['営業段階'])) >= 0; }).forEach(function (r) {
      qw.push(['案件／' + r.o['営業段階'], String(r.o['案件番号'] || '') + ' ' + String(r.o['物件エリア'] || ''), '営業から来た案件（法人 ' + r.o['法人ID'] + '）：' + r.o['営業段階'], '', { '見積提出': '見積の返事・成約を確認する', '成約': '施工完了を確認し、報酬を請求する', '施工完了': '報酬請求の準備をする', '報酬請求': '入金を確認する' }[String(r.o['営業段階'])], '', '', r.o['案件番号'] || '']);
    });
    var caseCo = {}; cases.forEach(function (r) { if (String(r.o['法人ID'] || '').trim()) caseCo[String(r.o['案件番号'])] = true; });
    fees.filter(function (r) { return !!feeNext[String(r.o['状態'])] && (caseCo[String(r.o['案件ID'])] || String(r.o['法人ID'] || '').trim()); }).forEach(function (r) {
      qw.push(['報酬／' + r.o['状態'], String(r.o['報酬ID'] || '') + ' 案件 ' + String(r.o['案件ID'] || ''), '状態：' + r.o['状態'], '', feeNext[String(r.o['状態'])], '', '', r.o['報酬ID'] || '']);
    });
    section('見積・報酬請求・入金待ち', qw);
    section('Gmail下書きの削除待ち（拒否した法人・人が Gmail で削除）', acts.filter(function (r) { return String(r.o['結果']) === 'Gmail下書きの削除待ち'; }).map(function (r) {
      var co = coName[String(r.o['法人ID'])] || {};
      return ['拒否／削除待ち', String(co['法人名'] || ''), '営業連絡を拒否された法人の未送信の下書き（' + r.o['参照タグ'] + '）。システムからは削除できなかった', '', 'Gmail の下書きを開いて削除する', '', '', r.o['活動ID'] || ''];
    }));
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
function runBuildTodayActions() { return showResult_('TODAY_ACTIONS を作り直しました', buildTodayActions()); }
/** 任意：毎朝6時台に TODAY_ACTIONS を自動で作り直す時間トリガーを作る（何度実行しても1つだけ） */
function installTodayTrigger() {
  ScriptApp.getProjectTriggers().forEach(function (t) { if (t.getHandlerFunction() === 'buildTodayActions') ScriptApp.deleteTrigger(t); });
  ScriptApp.newTrigger('buildTodayActions').timeBased().everyDays(1).atHour(6).inTimezone(TZ).create();
  return showResult_('時間トリガー', { ok: true, message: '毎朝6時台に TODAY_ACTIONS を作り直します' });
}

function onOpen() {
  try {
    SpreadsheetApp.getUi().createMenu('運営メニュー')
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
function runSetupSales() { return showResult_('setupSales', setupSales()); }
function runPurgeTestCasesDryRun() { return showResult_('テスト案件の確認（削除しません）', purgeTestCases_(true)); }
function runPurgeTestCasesExecute() {
  var dry = purgeTestCases_(true);
  if (!dry.count) return showResult_('テスト案件', { ok: true, count: 0, message: '削除する対象はありません', skipped: dry.skipped });
  if (!confirmRun_('テスト案件を削除しますか？', '次の ' + dry.count + ' 件の行を削除し、写真フォルダをゴミ箱へ移します。\n' + dry.cases.join('\n'))) return showResult_('テスト案件', { ok: false, error: '中止しました（何も削除していません）' });
  return showResult_('テスト案件を削除しました', purgeTestCases_(false));
}
function runPurgeOldPhotosDryRun() { return showResult_('古い写真の確認（削除しません）', purgeOldPhotos_(undefined, true)); }
function runPurgeOldPhotosExecute() {
  var dry = purgeOldPhotos_(undefined, true);
  if (!dry.ok) return showResult_('古い写真', dry);
  if (!dry.count) return showResult_('古い写真', { ok: true, count: 0, message: '対象はありません', skipped: dry.skipped });
  if (!confirmRun_('写真フォルダをゴミ箱へ移しますか？', '次の ' + dry.count + ' 件の写真フォルダをゴミ箱へ移します（30日間は復元できます）。\n' + dry.cases.join('\n'))) return showResult_('古い写真', { ok: false, error: '中止しました（何も削除していません）' });
  return showResult_('写真フォルダをゴミ箱へ移しました', purgeOldPhotos_(undefined, false));
}

function showCaseCard() { return showCaseCardDialog_(false); }
function showCaseCardAccepted() { return showCaseCardDialog_(true); }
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

function doPost(e) {
  try {
    var d = JSON.parse((e && e.postData && e.postData.contents) || '{}');
    if (d.website) return json_({ ok: true });              // スパム対策：人には見えない欄が入力されていたら黙って破棄
    var now = new Date();
    if (d.action === 'lead_import') return json_(handleLeadImport_(d, now));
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
