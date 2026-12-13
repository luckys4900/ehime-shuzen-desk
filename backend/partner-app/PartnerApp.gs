// 愛媛修繕デスク：協力会社（パートナー）用ページ。マスター台帳（CRM）とは別のプロジェクト・別のスプレッドシート。
// 【単体（スタンドアロン）プロジェクト】オーナーが所有し、どのスプレッドシートにも紐づけない。シートは PARTNER_SHEET_ID（スクリプト プロパティ）で開く。
//   シートの編集者（パートナー）はスクリプトを編集できない。スクリプトの編集者はオーナーだけ。コンテナ紐づけ（getActive 系・onOpen）は使わない。
// デプロイ：実行＝アクセスしたユーザー／アクセス＝Googleアカウントを持つ全員（＋下の許可リスト照合）。詳細は README.md。
// このファイルは外部ライブラリに依存しない純粋な Apps Script（ブラウザ内のデモ用モックでも動かせる）。
// 顧客の氏名・電話・メールの列は、このプロジェクトにもパートナー用シートにも存在しない。

var CASE_SHEET = '担当案件';
var ANSWER_SHEET = '回答';
// 担当案件の「顧客同意(共有)」は管理側が書く印（同意済み＝○など）。パートナーが編集できるシートなので、これだけを信じず、
// 状態（終了系）・担当者メールとも突き合わせる。印が無い・空・読めない列が無い場合は、写真リンクを出さない（出さない側に倒す）。
var CONSENT_COL = '顧客同意(共有)';
var CASE_HEADERS = ['案件番号', '割当日', '工事種別', '物件エリア', '建物種別', '修繕内容', '顧客の希望', '希望時期', '写真フォルダURL', '現地調査の要否', '管理者メモ', '回答期限', '状態', '担当者メール'];
var ANSWER_HEADERS = ['回答ID', '案件番号', '日時', '種別', '値', '金額', '日付', '写真フォルダURL', 'メモ', '取込状態', '回答者メール'];
var ANSWER_KINDS = ['対応可否', '現地確認日', '見積', '施工日程', '進捗', '完了', '報告'];
var FEASIBILITY = ['対応可', '条件付き', '対応不可'];
var PROGRESS_STAGES = ['発注済', '着工', '工事中', '完了確認待ち'];
var REPORT_KINDS = ['問題発生', '追加工事の相談', '質問', 'その他'];
var CLOSED_STATES = ['完了', '終了', 'クローズ', 'キャンセル', '取消', '失注', '対応不可'];
var MAX_AMOUNT = 9000000000;
var MAX_SHORT = 200;     // 理由・一言メモ
var MAX_LONG = 1000;     // 報告本文
var MAX_MAXDAYS = 1100;  // 日付は今日から約3年先まで

// ---- 共通 -------------------------------------------------------------------------------------------------

/** 数式として解釈されうる文字列の先頭に ' を付ける（管理側 Code.gs の cell_ と同じ方式） */
function cell_(v) {
  if (typeof v !== 'string' || v === '') return v;
  if (v.charAt(0) === "'") return v;
  return (/^\s*[=+\-@]/.test(v) || /^[\t\r\n]/.test(v) || /^0\d+$/.test(v)) ? "'" + v : v;
}
function now_() { return new Date(); }
function today_() { return Utilities.formatDate(now_(), 'Asia/Tokyo', 'yyyy-MM-dd'); }
function fail_(msg) { throw new Error(msg); }

/** 本人確認。許可リスト（スクリプトプロパティ PARTNER_EMAILS）に載っていない・メールが取れない・リストが空のときは必ず拒否 */
function requirePartner_() {
  var email = '';
  try { email = String(Session.getActiveUser().getEmail() || '').trim().toLowerCase(); } catch (e) { email = ''; }
  var raw = PropertiesService.getScriptProperties().getProperty('PARTNER_EMAILS') || '';
  var list = String(raw).toLowerCase().split(/[\s,;、]+/).filter(function (s) { return s; });
  if (!email || !list.length || list.indexOf(email) < 0) fail_('このページを開く権限がありません。管理者にお問い合わせください。');
  return email;
}

/** 単体プロジェクト：必ず PARTNER_SHEET_ID で開く（getActiveSpreadsheet は使わない）。未設定なら拒否 */
function openBook_() {
  var id = PropertiesService.getScriptProperties().getProperty('PARTNER_SHEET_ID');
  if (!id) fail_('パートナー用シートが設定されていません。管理者にお問い合わせください。');
  return SpreadsheetApp.openById(id);
}
function readTable_(name, headers, optional) {
  var sh = openBook_().getSheetByName(name);
  if (!sh && optional) return { sheet: null, head: [], rows: [] };       // 読み取りだけ：最初の割り当ての前は、シートがまだ無い（案件なしとして扱う）
  if (!sh) fail_('シート「' + name + '」がありません。管理者にお問い合わせください。');
  var values = sh.getDataRange().getValues();
  var head = (values[0] || []).map(function (h) { return String(h).trim(); });
  headers.forEach(function (h) { if (head.indexOf(h) < 0) fail_('シート「' + name + '」に列「' + h + '」がありません。管理者にお問い合わせください。'); });
  var rows = [];
  for (var i = 1; i < values.length; i++) {
    var o = {};
    for (var c = 0; c < head.length; c++) o[head[c]] = values[i][c];
    rows.push(o);
  }
  return { sheet: sh, head: head, rows: rows };
}
function str_(v) {
  if (v instanceof Date) return Utilities.formatDate(v, 'Asia/Tokyo', 'yyyy-MM-dd');
  return v === null || v === undefined ? '' : String(v).trim();
}
function dateStr_(v) {
  var s = str_(v);
  var m = /^(\d{4})[\/-](\d{1,2})[\/-](\d{1,2})/.exec(s);
  if (!m) return s;
  return m[1] + '-' + ('0' + m[2]).slice(-2) + '-' + ('0' + m[3]).slice(-2);
}
/** 万一、管理者が伏字にし損ねても、電話番号・メールらしい並びは出さない（二重の防御） */
function mask_(s) {
  return String(s || '')
    .replace(/[A-Za-z0-9._%+\-]+@[A-Za-z0-9.\-]+\.[A-Za-z]{2,}/g, '＊＊＊')
    .replace(/(?:\+?81[-\s]?)?0\d{1,4}[-ー\s]?\d{1,4}[-ー\s]?\d{3,4}/g, '＊＊＊');
}

function isDriveUrl_(u) {
  return /^https:\/\/drive\.google\.com\/(drive\/(u\/\d+\/)?folders\/[\w-]+|file\/d\/[\w-]+|open\?id=[\w-]+|folderview\?id=[\w-]+|drive\/u\/\d+\/folders\/[\w-]+)[\w\-\/?#&=.%]*$/.test(u);
}
function checkPhotoUrl_(u) {
  u = String(u === null || u === undefined ? '' : u).trim();
  if (!u) return '';
  if (u.length > 300 || !isDriveUrl_(u)) fail_('写真のリンクは、Googleドライブ（drive.google.com）のフォルダまたはファイルのリンクを貼ってください。');
  return u;
}
function checkText_(v, max, label, required) {
  var s = String(v === null || v === undefined ? '' : v).replace(/\r\n?/g, '\n').trim();
  if (required && !s) fail_(label + 'を入力してください。');
  if (s.length > max) fail_(label + 'は' + max + '文字以内にしてください。');
  return s;
}
/** 'YYYY-MM-DD'（または YYYY/M/D）。実在する日付で、今日以降、約3年先まで。戻り値は 'YYYY-MM-DD' */
function checkDate_(v, label, notBefore) {
  var m = /^(\d{4})[\/-](\d{1,2})[\/-](\d{1,2})$/.exec(String(v === null || v === undefined ? '' : v).trim());
  if (!m) fail_(label + 'は日付（例 2026-12-25）で入力してください。');
  var y = +m[1], mo = +m[2], d = +m[3], dt = new Date(Date.UTC(y, mo - 1, d));
  if (dt.getUTCFullYear() !== y || dt.getUTCMonth() !== mo - 1 || dt.getUTCDate() !== d) fail_(label + 'が存在しない日付です。');
  var s = y + '-' + ('0' + mo).slice(-2) + '-' + ('0' + d).slice(-2);
  var t = today_(), tt = t.split('-');
  var days = (dt.getTime() - Date.UTC(+tt[0], +tt[1] - 1, +tt[2])) / 86400000;
  if (s < t) fail_(label + 'は今日以降の日付にしてください。');
  if (notBefore && s < notBefore) fail_(label + 'は開始日以降にしてください。');
  if (days > MAX_MAXDAYS) fail_(label + 'が先すぎます。日付をご確認ください。');
  return s;
}
/** 正の整数（円）。小数・マイナス・0・桁あふれ・カンマ以外の文字は拒否 */
function checkAmount_(v) {
  var s = String(v === null || v === undefined ? '' : v).replace(/[,，\s円]/g, '');
  if (!/^\d{1,10}$/.test(s)) fail_('見積金額は、円の整数（例 480000）で入力してください。');
  var n = Number(s);
  if (!(n >= 1) || n > MAX_AMOUNT) fail_('見積金額は1円以上、90億円以下で入力してください。');
  return n;
}

// ---- 読み取り（本人の担当案件だけ） -------------------------------------------------------------------------

function myCaseRows_(email) {
  var t = readTable_(CASE_SHEET, CASE_HEADERS, true);
  return t.rows.filter(function (r) { return str_(r['担当者メール']).toLowerCase() === email && str_(r['案件番号']); });
}
function myAnswers_(email, caseNo, table) {
  var t = table || readTable_(ANSWER_SHEET, ANSWER_HEADERS, true);
  return t.rows.filter(function (r) { return str_(r['案件番号']) === caseNo && str_(r['回答者メール']).toLowerCase() === email; })
    .map(function (r) {
      return { id: str_(r['回答ID']), kind: str_(r['種別']), value: str_(r['値']), amount: r['金額'] === '' ? null : Number(r['金額']), date: dateStr_(r['日付']),
        photoUrl: str_(r['写真フォルダURL']), memo: str_(r['メモ']), at: str_(r['日時']), sync: str_(r['取込状態']) };
    });
}
function latest_(answers, kind) {
  var found = null;
  answers.forEach(function (a) { if (a.kind === kind) found = a; });
  return found;
}
/** 管理側が書く同意の印。○・同意・同意済み・はい・TRUE・yes・1 のみ真。空・その他・列なしは偽 */
function consentGiven_(row) { return /^(○|〇|同意|同意済み?|はい|true|yes|y|1)$/i.test(normState_(row[CONSENT_COL])); }
/** 写真フォルダのリンクを返してよいか：終了系でない・同意の印がある・DriveのURL。どれか欠ければ空 */
function photoLinkFor_(row) {
  if (isClosedByAdmin_(row) || !consentGiven_(row)) return '';
  var p = str_(row['写真フォルダURL']);
  return isDriveUrl_(p) ? p : '';
}
function ownerShareAddress_() {
  var v = String(PropertiesService.getScriptProperties().getProperty('OWNER_EMAIL') || '').trim();
  return /^[A-Za-z0-9._%+\-]+@[A-Za-z0-9.\-]+\.[A-Za-z]{2,}$/.test(v) && v.length <= 100 ? v : '';
}
function needsSiteVisit_(row) { return /^(要|必要|あり|はい|yes|y|○|〇|true)/i.test(str_(row['現地調査の要否'])); }
/** 状態の表記ゆれ（全角・前後の空白）を吸収して照合する。管理側が 担当案件 の「状態」にこれらの値を入れると、書き込みはすべて拒否される */
function normState_(v) { var s = str_(v); try { s = s.normalize('NFKC'); } catch (e) { /* 古い環境では正規化なし */ } return s.replace(/\s+/g, ''); }
/** 管理者が成約を記録すると、状態が「成約済み」になる（閉じてはいない）。見積と対応可否・現地確認日は、もう変えられない */
function isWonByAdmin_(row) { return normState_(row['状態']) === '成約済み'; }
var WON_LOCKED_KINDS_ = ['対応可否', '現地確認日', '見積'];
function isClosedByAdmin_(row) { return CLOSED_STATES.indexOf(normState_(row['状態'])) >= 0; }
/** 画面の版。自分の回答の件数＋最後の回答ID＋（あれば）担当案件の任意列「更新日時」。古い画面からの上書きを検出する */
function versionOf_(row, answers) {
  var u = row['更新日時'];
  u = u instanceof Date ? String(u.getTime()) : str_(u);
  return answers.length + ':' + (answers.length ? answers[answers.length - 1].id : '') + '|' + u;
}
/** 番地以下（数字・◯丁目・◯番地）が混ざっていたら切り落とし、市町＋町名までにする（防御。本処理は管理者側） */
function areaOnly_(v) {
  var s = mask_(str_(v)), m = /[0-9０-９]|[一二三四五六七八九十]+(?:丁目|番地)/.exec(s);
  return m ? s.slice(0, m.index).replace(/[\s　\-ー－の]+$/, '') : s;
}

/** 次にやること・状態の表示・使えるボタンを、案件の行と自分の回答履歴から決める */
function progressOf_(row, answers) {
  var f = latest_(answers, '対応可否'), done = latest_(answers, '完了');
  if (isClosedByAdmin_(row)) return { label: '終了', next: 'この案件は終了しました。', actions: [], closed: true, urgent: false };
  if (isWonByAdmin_(row)) return done ? { label: '完了報告済み', next: '完了を報告しました。管理者の確認をお待ちください。', actions: ['report'], closed: false, urgent: false } : { label: '施工中（成約済み）', next: '成約済みのため見積は変更できません。作業の進み具合を更新し、終わったら完了報告をしてください。', actions: ['progress', 'complete', 'schedule', 'report'], closed: false, urgent: false };
  if (!f) return { label: '回答待ち', next: '対応できるか回答してください。', actions: ['answer', 'report'], closed: false, urgent: true };
  if (f.value === '対応不可') return { label: '対応不可', next: '回答済みです。管理者からの連絡をお待ちください。', actions: ['report'], closed: false, urgent: false };
  if (done) return { label: '完了報告済み', next: '完了を報告しました。管理者の確認をお待ちください。', actions: ['report'], closed: false, urgent: false };
  if (needsSiteVisit_(row) && !latest_(answers, '現地確認日')) return { label: '現地確認日待ち', next: '現地確認の日を登録してください。', actions: ['visit', 'report', 'answer'], closed: false, urgent: true };
  if (!latest_(answers, '見積')) return { label: '見積待ち', next: '見積金額を入力してください。', actions: ['quote', 'visit', 'report'], closed: false, urgent: true };
  if (!latest_(answers, '施工日程')) return { label: '日程待ち', next: '施工の予定日を登録してください。', actions: ['schedule', 'quote', 'report'], closed: false, urgent: true };
  return { label: '施工中', next: '作業の進み具合を更新し、終わったら完了報告をしてください。', actions: ['progress', 'complete', 'schedule', 'report'], closed: false, urgent: false };
}
function summary_(row, answers) {
  var p = progressOf_(row, answers), deadline = dateStr_(row['回答期限']);
  var f = latest_(answers, '対応可否');
  return {
    caseNo: str_(row['案件番号']), assignedAt: dateStr_(row['割当日']), workType: str_(row['工事種別']), area: areaOnly_(row['物件エリア']),
    buildingType: str_(row['建物種別']), deadline: deadline, status: p.label, nextAction: p.next, actions: p.actions, closed: p.closed,
    needsAnswer: !f && !p.closed, overdue: !!deadline && !f && !p.closed && deadline < today_(),
  };
}

function listMyCases() {
  var email = requirePartner_();
  var ans = readTable_(ANSWER_SHEET, ANSWER_HEADERS, true).rows;
  var list = myCaseRows_(email).map(function (r) {
    var no = str_(r['案件番号']);
    var mine = ans.filter(function (a) { return str_(a['案件番号']) === no && str_(a['回答者メール']).toLowerCase() === email; })
      .map(function (a) { return { kind: str_(a['種別']), value: str_(a['値']) }; });
    return summary_(r, mine);
  });
  // 新しい・未回答（期限の近い順）→ 作業中 → 終了
  list.sort(function (a, b) {
    var ra = a.closed ? 2 : (a.needsAnswer ? 0 : 1), rb = b.closed ? 2 : (b.needsAnswer ? 0 : 1);
    if (ra !== rb) return ra - rb;
    var da = a.deadline || '9999-12-31', db = b.deadline || '9999-12-31';
    if (da !== db) return da < db ? -1 : 1;
    return a.assignedAt < b.assignedAt ? 1 : -1;
  });
  return { today: today_(), cases: list };
}

function findMyCase_(email, caseNo) {
  caseNo = String(caseNo === null || caseNo === undefined ? '' : caseNo).trim();
  if (!caseNo || caseNo.length > 60) fail_('案件が見つかりません。');
  var rows = myCaseRows_(email).filter(function (r) { return str_(r['案件番号']) === caseNo; });
  if (!rows.length) fail_('この案件は、あなたの担当ではありません。');   // 他者の案件も存在しない案件も同じ文言
  return rows[0];
}

function getMyCase(caseNo) {
  var email = requirePartner_();
  var row = findMyCase_(email, caseNo), no = str_(row['案件番号']);
  var answers = myAnswers_(email, no);
  var s = summary_(row, answers);
  s.repairText = mask_(str_(row['修繕内容']));
  s.wish = mask_(str_(row['顧客の希望']));
  s.wishPeriod = str_(row['希望時期']);
  s.photoFolderUrl = photoLinkFor_(row);   // 終了した案件・同意の印が無い案件では返さない
  s.shareWith = ownerShareAddress_();   // 完了写真の共有先（管理者のアカウント）。スクリプト プロパティ OWNER_EMAIL。無ければ空（画面は「管理者のGoogleアカウント」と表示）
  s.siteVisitNeeded = needsSiteVisit_(row);
  s.adminMemo = mask_(str_(row['管理者メモ']));
  s.version = versionOf_(row, answers);
  s.history = answers.map(function (a) { return { kind: a.kind, value: a.value, amount: a.amount, date: a.date, photoUrl: a.photoUrl, memo: a.memo, at: a.at, sync: a.sync }; });
  return s;
}

// ---- 書き込み（回答シートへの追記のみ） --------------------------------------------------------------------

/** 順序の強制（サーバー側）。画面でボタンを隠すだけでなく、直接呼ばれても守る */
function checkOrder_(kind, answers) {
  if (kind === '報告') return;
  if (latest_(answers, '完了')) fail_('完了を報告済みのため、操作できません。変更は「管理者へ連絡」からお願いします。');
  var f = latest_(answers, '対応可否');
  if (kind === '対応可否') {
    if (f && f.value === '対応不可') fail_('「対応不可」と回答済みのため、操作できません。変更は「管理者へ連絡」からお願いします。');
    return;
  }
  if (!f) fail_('先に対応可否を回答してください。');
  if (f.value === '対応不可') fail_('「対応不可」と回答済みのため、操作できません。変更は「管理者へ連絡」からお願いします。');
  if (kind === '完了' && (!latest_(answers, '見積') || !(latest_(answers, '施工日程') || latest_(answers, '進捗')))) {
    fail_('完了を報告する前に、見積と施工日程（または進み具合）を登録してください。');
  }
}
function checkRequestId_(v) {
  if (v === null || v === undefined || v === '') return '';
  var s = String(v);
  if (!/^[A-Za-z0-9_-]{8,64}$/.test(s)) fail_('送信の識別子が正しくありません。ページを再読み込みしてください。');
  return s;
}

/** 担当・未終了・順序・重複・版を（ロック内で）確かめて回答を1行追記し、更新後の案件を返す。
 *  opts.requestId: 画面が1回の送信ごとに作る識別子（同じ識別子の再送は、追記せずに現在の案件を返す）
 *  opts.expectedVersion: 画面が持っている版（getMyCase の version）。食い違えば上書きせず拒否（報告は対象外） */
function append_(email, caseNo, kind, f, opts) {
  opts = opts || {};
  var rid = checkRequestId_(opts.requestId), no;
  var lock = LockService.getScriptLock();
  lock.waitLock(10000);
  try {
    var row = findMyCase_(email, caseNo);
    no = str_(row['案件番号']);
    if (isClosedByAdmin_(row)) fail_('この案件は終了しているため、操作できません。');
    var t = readTable_(ANSWER_SHEET, ANSWER_HEADERS);
    var answers = myAnswers_(email, no, t);
    if (rid) {
      var dup = t.rows.filter(function (r) { return str_(r['回答ID']) === 'ANS-' + rid; })[0];
      if (dup) {
        if (str_(dup['案件番号']) !== no || str_(dup['回答者メール']).toLowerCase() !== email) fail_('送信の識別子が重複しています。ページを再読み込みしてください。');
        return getMyCase(no);   // 再送：すでに受け付け済み。重複して書かない
      }
    }
    if (isWonByAdmin_(row) && WON_LOCKED_KINDS_.indexOf(kind) >= 0) fail_('成約済みのため見積は変更できません。');
    checkOrder_(kind, answers);
    if (kind !== '報告' && opts.expectedVersion !== undefined && opts.expectedVersion !== null && opts.expectedVersion !== '' && String(opts.expectedVersion) !== versionOf_(row, answers)) {
      fail_('他の更新があります。再読み込みしてください');
    }
    var rec = {
      '回答ID': rid ? 'ANS-' + rid : 'ANS-' + Utilities.formatDate(now_(), 'Asia/Tokyo', 'yyyyMMddHHmmss') + '-' + Math.floor(Math.random() * 9000 + 1000),
      '案件番号': no, '日時': Utilities.formatDate(now_(), 'Asia/Tokyo', 'yyyy/MM/dd HH:mm:ss'), '種別': kind,
      '値': f.value || '', '金額': f.amount === undefined ? '' : f.amount, '日付': f.date || '', '写真フォルダURL': f.photoUrl || '', 'メモ': f.memo || '',
      '取込状態': '未取込', '回答者メール': email,
    };
    t.sheet.appendRow(t.head.map(function (h) { return h in rec ? cell_(rec[h]) : ''; }));
  } finally { lock.releaseLock(); }
  return getMyCase(no);
}

// 書き込み関数の末尾2引数は共通：expectedVersion（画面の版。省略可）, requestId（送信ごとの識別子。省略可）
function answerFeasibility(caseNo, result, reason, expectedVersion, requestId) {
  var email = requirePartner_();
  if (FEASIBILITY.indexOf(result) < 0) fail_('「対応可」「条件付き」「対応不可」から選んでください。');
  var memo = checkText_(reason, MAX_SHORT, '理由', result !== '対応可');
  return append_(email, caseNo, '対応可否', { value: result, memo: memo }, { expectedVersion: expectedVersion, requestId: requestId });
}
function setSiteVisitDate(caseNo, date, memo, expectedVersion, requestId) {
  var email = requirePartner_();
  var d = checkDate_(date, '現地確認日'), m = checkText_(memo, MAX_SHORT, 'メモ', false);
  return append_(email, caseNo, '現地確認日', { value: d, date: d, memo: m }, { expectedVersion: expectedVersion, requestId: requestId });
}
function submitQuote(caseNo, amount, memo, expectedVersion, requestId) {
  var email = requirePartner_();
  var n = checkAmount_(amount), m = checkText_(memo, MAX_SHORT, 'メモ', false);
  return append_(email, caseNo, '見積', { value: String(n), amount: n, memo: m }, { expectedVersion: expectedVersion, requestId: requestId });
}
function setSchedule(caseNo, startDate, endDate, memo, expectedVersion, requestId) {
  var email = requirePartner_();
  var s = checkDate_(startDate, '工事の開始日'), e = endDate ? checkDate_(endDate, '工事の終了予定日', s) : '';
  var m = checkText_(memo, MAX_SHORT, 'メモ', false);
  return append_(email, caseNo, '施工日程', { value: e ? s + '〜' + e : s, date: s, memo: m }, { expectedVersion: expectedVersion, requestId: requestId });
}
function updateProgress(caseNo, stage, memo, expectedVersion, requestId) {
  var email = requirePartner_();
  if (PROGRESS_STAGES.indexOf(stage) < 0) fail_('進み具合を選んでください。');
  var m = checkText_(memo, MAX_SHORT, '一言メモ', false);
  return append_(email, caseNo, '進捗', { value: stage, memo: m }, { expectedVersion: expectedVersion, requestId: requestId });
}
function markComplete(caseNo, photoFolderUrl, note, expectedVersion, requestId) {
  var email = requirePartner_();
  var url = checkPhotoUrl_(photoFolderUrl), m = checkText_(note, MAX_SHORT, 'メモ', false);
  if (!url && !m) fail_('完了写真のリンク、またはメモのどちらかを入力してください。');
  return append_(email, caseNo, '完了', { value: '完了', photoUrl: url, memo: m, date: today_() }, { expectedVersion: expectedVersion, requestId: requestId });
}
function sendReport(caseNo, text, kind, requestId) {
  var email = requirePartner_();
  var k = kind ? String(kind) : 'その他';
  if (REPORT_KINDS.indexOf(k) < 0) fail_('連絡の種類を選んでください。');
  var m = checkText_(text, MAX_LONG, '連絡内容', true);
  return append_(email, caseNo, '報告', { value: k, memo: m }, { requestId: requestId });
}

// シート・見出しの準備は、オーナーが管理画面の「割り当て」（足りないシートと見出しを自動作成）か手作業で行う。
// パートナーのウェブアプリからは、シートを作る関数を呼べないようにしてある（google.script.run で呼ばれるため）。

function doGet() {
  try { requirePartner_(); } catch (e) {
    return HtmlService.createHtmlOutput('<meta name="viewport" content="width=device-width,initial-scale=1"><body style="font-family:sans-serif;padding:24px"><h2>ご利用できません</h2><p>このページは、登録された協力会社の方だけがご利用いただけます。ログインしているGoogleアカウントをご確認ください。</p></body>').setTitle('愛媛修繕デスク');
  }
  return HtmlService.createHtmlOutputFromFile('partner').setTitle('愛媛修繕デスク 協力会社ページ').addMetaTag('viewport', 'width=device-width, initial-scale=1');
}
