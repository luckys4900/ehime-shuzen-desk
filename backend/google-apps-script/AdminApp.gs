/**
 * 管理画面（ADMIN）。スプレッドシートに紐づく管理プロジェクトのウェブアプリ（実行＝アクセスしたユーザー／アクセス＝自分のみ）。
 *  - doGet が admin.html を返す。画面から呼べる関数（末尾が _ でないもの）はすべて、最初の1行が requireRole_('ADMIN')。
 *  - クライアントはロールも本人も送らない。サーバーが Session.getActiveUser() と ADMIN_EMAILS（スクリプト プロパティ）で決める。
 *  - ADMIN_EMAILS が空なら全拒否（設定の案内だけを出す）。
 *  - 業務ロジックは Code.gs・Sales.gs を再利用し、ここは薄い包み（読み取り用の画面データの組み立てと、引数の検査）だけ。
 * 末尾が _ の関数は google.script.run から呼ばれない。
 */

// ---------------------------------------------------------------------
// ロール検査
// ---------------------------------------------------------------------
function adminEmails_() {
  return String(prop_('ADMIN_EMAILS', '')).toLowerCase().split(/[\s,;，、]+/).filter(Boolean);
}
/** 状態だけ調べる（投げない）：{ok, reason: 'not_set'|'no_identity'|'forbidden', email} */
function adminAccess_() {
  var list = adminEmails_(), email = '';
  try { email = String(Session.getActiveUser().getEmail() || '').trim().toLowerCase(); } catch (e) { email = ''; }
  if (!list.length) return { ok: false, reason: 'not_set', email: '' };
  if (!email) return { ok: false, reason: 'no_identity', email: '' };
  if (list.indexOf(email) < 0) return { ok: false, reason: 'forbidden', email: email };
  return { ok: true, reason: '', email: email };
}
/** すべての画面用関数の最初に呼ぶ。通らなければ例外（何も返さない）。戻り値は本人のメール */
function requireRole_(role) {
  if (role !== 'ADMIN') throw new Error('権限がありません');
  var a = adminAccess_();
  if (!a.ok) throw new Error(a.reason === 'not_set' ? '管理者が未登録です（スクリプト プロパティ ADMIN_EMAILS を設定してください）' : a.reason === 'no_identity' ? 'ログイン中のアカウントを確認できません' : '権限がありません（管理者として登録されていません）');
  return a.email;
}

function doGet() {
  var a = adminAccess_();
  var msg = {
    not_set: ['管理画面の準備ができていません', '管理者のメールアドレスがまだ登録されていません。Apps Script の「プロジェクトの設定」→「スクリプト プロパティ」に <b>ADMIN_EMAILS</b>（あなたのGoogleアカウントのメール。複数はカンマ区切り）を追加してから、もう一度開いてください。'],
    no_identity: ['ログインを確認できません', 'Googleアカウントでログインした状態で開いてください。'],
    forbidden: ['この画面は使えません', 'このアカウントは管理者として登録されていません。']
  };
  if (!a.ok) return HtmlService.createHtmlOutput('<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><body style="font-family:sans-serif;padding:24px;line-height:1.7"><h2>' + msg[a.reason][0] + '</h2><p>' + msg[a.reason][1] + '</p></body>').setTitle('愛媛修繕デスク 管理画面');
  return HtmlService.createHtmlOutputFromFile('admin').setTitle('愛媛修繕デスク 管理画面').addMetaTag('viewport', 'width=device-width, initial-scale=1');
}

// ---------------------------------------------------------------------
// 画面用の共通部品（末尾 _ ＝画面から呼べない）
// ---------------------------------------------------------------------
function plain_(v) {
  return JSON.parse(JSON.stringify(v, function (k, x) { return Object.prototype.toString.call(this[k]) === '[object Date]' ? nowStr_(this[k]) : x; }));
}
function T_(n) { return (readTable_(n) || { rows: [] }).rows; }
function byKey_(rows, key) { var m = {}; rows.forEach(function (r) { m[String(r.o[key])] = r.o; }); return m; }
function res_(r) { return plain_(r && r.ok === false ? { ok: false, error: r.error || 'error', message: r.message || (r.fields ? '入力を確認してください：' + r.fields.join('、') : r.error) || 'できませんでした', fields: r.fields || [], problems: r.problems || [] } : r); }
function runLabel_(v) {
  var m = { ok: ['正常', 'ok'], zero: ['0件（新しい候補が無かった）', 'ok'], partial: ['一部失敗', 'warn'], failed: ['失敗', 'bad'], none: ['記録なし', 'warn'], stale: ['古い（長く動いていない）', 'warn'] };
  return m[v] || ['不明', 'warn'];
}
function nightView_(now) {
  var r = runStatusView_(now), lab = runLabel_(r.stale ? 'stale' : r.verdict);
  var STEP_JP = { discover: '候補を探す', pipeline: '評価する', push: '台帳へ取り込む', capability_sync: '施工できる工事の一覧を更新する' };
  var steps = (r.steps || []).map(function (s) { return { name: STEP_JP[String(s.name)] || s.name, label: s.status === 'error' ? '失敗' : s.status === 'zero' ? '0件' : s.status === 'skipped' ? '未実行' : '正常', tone: s.status === 'error' ? 'bad' : s.status === 'skipped' ? 'warn' : 'ok', count: s.count, detail: s.detail }; });
  var expl = { failed: '夜間の取り込みが失敗しています。「新しい候補が無い」のではなく、取得できていません。', partial: '一部の情報源が失敗しました。動いた分は取り込み済みです。', zero: '取り込みは動きましたが、新しい候補は0件でした（異常ではありません）。', ok: '正常に取り込みました。', none: 'まだ夜間処理の記録がありません。', stale: '夜間処理が長く動いていません。タスク スケジューラとネットワークを確認してください。' };
  return { found: r.found, verdict: r.stale ? 'stale' : r.verdict, label: lab[0], tone: lab[1], text: r.text, message: expl[r.stale ? 'stale' : r.verdict] || '', steps: steps, finished: r.finished || '', received: r.received || '', count: r.count || 0, added: r.added || 0, updated: r.updated || 0, ageDays: r.ageDays };
}
/** 日時を日本語の表記（2026年12月13日 15:04）にそろえる。Date でも yyyy/MM/dd HH:mm:ss の文字列でも。日付だけのときは時刻を付けない。読めない値はそのまま文字にする */
function jpDate_(v) {
  if (v === '' || v === null || v === undefined) return '';
  var s;
  if (Object.prototype.toString.call(v) === '[object Date]') { if (isNaN(v.getTime())) return ''; s = Utilities.formatDate(v, TZ, 'yyyy/MM/dd HH:mm'); }
  else s = String(v).trim();
  var m = /^(\d{4})[\/-](\d{1,2})[\/-](\d{1,2})(?:[ T](\d{1,2}):(\d{2})(?::\d{2})?)?$/.exec(s);
  if (!m) return String(v);
  var day = m[1] + '年' + Number(m[2]) + '月' + Number(m[3]) + '日';
  return m[4] === undefined || (Number(m[4]) === 0 && m[5] === '00') ? day : day + ' ' + pad_(m[4], 2) + ':' + m[5];
}
/** 会社の「再連絡できない理由」（無ければ ''）。見えるようにするだけで、判断は createOutreachDraft_ が行う */
function blockNote_(c, acts, now) {
  if (/^yes$/i.test(String(c['除外'] || '').trim())) return '除外された会社です（連絡しません）';
  if (truthy_(c['再連絡禁止'])) return '再連絡禁止の会社です（先方から断られた、または除外）';
  var cid = String(c['法人ID']), dd = limitDays_('OUTREACH_DEDUPE_DAYS', 90), last = null;
  acts.forEach(function (r) { if (String(r.o['法人ID']) === cid && String(r.o['結果']) === '下書き作成' && String(r.o['送信状態']) !== '取消') { var d = cellDate_(r.o['日時']); if (d && (!last || d > last)) last = d; } });
  if (last && now.getTime() - last.getTime() <= dd * 86400000) return dayStr_(new Date(last.getTime() + dd * 86400000)) + ' まで再連絡できません（' + dd + '日以内に下書き済み）';
  if (String(c['検証状態'] || '').indexOf('重複の可能性') === 0) return '重複の可能性：同じURL・メールの別の会社があります。確認するまで下書きは作れません';
  return '';
}
function approvalState_(a) {
  if (!a) return 'none';
  if (String(a.o['承認']) === '承認済み') return 'approved';
  if (String(a.o['承認']) === '保留') return 'hold';
  if (String(a.o['承認']) === '除外') return 'excluded';
  if (String(a.o['承認']) === '要再確認') return 'recheck';
  if (String(a.o['承認']) === '要再監査') return 'reaudit';
  if (String(a.o['状態']) === '合格' && String(a.o['送付保留'] || '').trim()) return 'sendblock';
  return String(a.o['状態']) === '合格' ? 'ready' : String(a.o['状態']) === '未監査' ? 'unaudited' : 'fail';
}
function msgView_(a, hist) {
  if (!a) return null;
  var o = a.o, scores = {};
  AUDIT_SCORE_KEYS.forEach(function (k) { scores[k] = o[k]; });
  return { version: o['版'], subject: String(o['件名']), body: String(o['本文']), total: o['合計点'], scores: scores, hardFail: truthy_(o['重大欠陥']), findings: String(o['指摘'] || '').split('\n').filter(Boolean), note: String(o['修正履歴'] || ''), failReason: String(o['不合格理由'] || ''), nextAction: String(o['対応案'] || ''), sendBlock: String(o['送付保留'] || ''), state: String(o['状態']), approval: String(o['承認'] || ''), approver: String(o['承認者'] || ''), approvedAt: jpDate_(o['承認日時']), status: approvalState_(a),
    history: (hist || []).map(function (h) { return { version: h.o['版'], failReason: String(h.o['不合格理由'] || ''), nextAction: String(h.o['対応案'] || ''), subject: String(h.o['件名']), body: String(h.o['本文']), note: String(h.o['修正履歴'] || ''), approver: String(h.o['承認者'] || ''), approvedAt: jpDate_(h.o['承認日時']), total: h.o['合計点'], state: String(h.o['状態']), approval: String(h.o['承認'] || ''), findings: String(h.o['指摘'] || '').split('\n').filter(Boolean).slice(0, 5) }; }) };
}
function evalView_(ev) {
  if (!ev) return null;
  var sc = {};
  PROSPECT_SCORE_COLS_.forEach(function (k) { sc[k] = ev[k]; });
  return { runDate: String(ev['実行日']), gate: String(ev['ゲート']), total: ev['合計'], rank: String(ev['優先順位'] || ''), scores: sc, reason: String(ev['営業する理由'] || ''), hypothesis: String(ev['需要仮説'] || ''), evidenceUrl: String(ev['根拠URL'] || ''), confirmedAt: String(ev['確認日'] || ''), facts: String(ev['確認済み事実'] || ''), guess: String(ev['推測'] || ''), unknowns: String(ev['未確定事項'] || ''), channel: String(ev['推奨チャネル'] || ''), lp: String(ev['推奨LP'] || ''), rankNote: String(ev['順位変更の記録'] || ''), rankCompare: (function () { try { return ev['順位比較'] ? JSON.parse(String(ev['順位比較'])) : null; } catch (e) { return null; } })() };
}
/** 会社1社の画面データ（一覧用の軽い版 detail=false／詳細・カード用 detail=true） */
function companyView_(c, ctx, detail) {
  var cid = String(c['法人ID']), ev = ctx.evals[cid] || null, au = ctx.audits.latest[cid] || {}, hist = ctx.audits.all[cid] || {};
  var views = {}, ap = {};
  ['email', 'form', 'phone'].forEach(function (ch) { ap[ch] = approvalState_(au[ch]); if (detail) views[ch] = msgView_(au[ch], (hist[ch] || []).filter(function (h) { return !au[ch] || h.n !== au[ch].n; }).reverse()); });
  var acts = ctx.acts.filter(function (r) { return String(r.o['法人ID']) === cid; });
  var did = function (method, res) { return acts.some(function (r) { return String(r.o['手段']) === method && (!res || String(r.o['結果']) === res) && String(r.o['送信状態']) !== '取消'; }); };
  var draftAct = acts.filter(function (r) { return String(r.o['結果']) === '下書き作成' && String(r.o['送信状態']) !== '取消'; }).pop();
  var done = { email: !!draftAct, form: did('フォーム', '発信記録'), phone: did('電話') };
  var formUrl = String(c['問い合わせフォームURL'] || '');
  var steps = {
    email: ap.email !== 'approved' ? 'approve' : !draftAct ? 'draft' : String(draftAct.o['送信状態']) === '送信済み' ? 'sent' : 'send_in_gmail',
    form: ap.form !== 'approved' ? 'approve' : done.form ? 'sent' : !formUrl ? 'need_url' : 'send',
    phone: ap.phone !== 'approved' ? 'approve' : 'call'
  };
  var recKey = ev ? channelKey_(ev['推奨チャネル']) : '', cur = channelKey_(c['提案チャネル']);
  var main = recKey || cur || 'email';
  var v = { id: cid, name: String(c['法人名']), kind: String(c['業種区分'] || ''), city: String(c['所在地(市町)'] || ''), stage: String(c['営業段階'] || ''), rank: ev ? String(ev['優先順位'] || '') : String(c['優先度'] || ''), total: ev ? ev['合計'] : (c['スコア合計'] === '' ? null : c['スコア合計']), gate: ev ? String(ev['ゲート']) : '',
    channel: main, approval: ap, steps: steps, done: done, nextAction: String(c['次回行動'] || ''), nextDate: dueDay_(c['次回行動日']), hasEval: !!ev,
    blocked: isBlockedCo_(c) || !!blockedTwin_(c, ctx.companies), lost: String(c['営業段階']) === '失注', blockNote: blockNote_(c, ctx.acts, ctx.now), formUrl: formUrl };
  if (!detail) return v;
  v.officialUrl = String(c['公式URL'] || ''); v.publicContact = String(c['公開連絡先'] || ''); v.phone = phoneOf_(c['公開連絡先']); v.email = String(c['営業用メール'] || ''); v.emailSource = String(c['営業用メール取得元'] || '');
  v.phoneBlocked = truthy_(c['電話不可']); v.wave = String(c['営業ウェーブ'] || ''); v.lostReason = String(c['失注理由'] || ''); v.verification = String(c['検証状態'] || ''); v.lastContact = String(c['最終接触日'] ? dayStr_(cellDate_(c['最終接触日']) || ctx.now) : '');
  var tm = companyTerms_(cid, ev, ctx.audits.latest[cid]), cf = String(c['規約ページなし確認'] || '').trim();
  v.terms = { code: tm.code, note: tm.note, label: tm.label, confirmed: tm.code === 'NO_TERMS_PAGE' && !!cf, confirmedAt: cf };
  v.eval = evalView_(ev); v.messages = views;
  v.log = ctx.hist.filter(function (r) { return String(r.o['対象ID']) === cid || (String(r.o['対象シート']) === '文面監査' && String(r.o['対象ID']) === cid); }).slice(-25).reverse().map(function (r) { return { at: jpDate_(r.o['日時']), field: String(r.o['項目']), before: String(r.o['変更前']), after: String(r.o['変更後']), who: String(r.o['変更者']), reason: String(r.o['理由']) }; });
  v.timeline = acts.slice(-12).reverse().map(function (r) { return { at: jpDate_(r.o['日時']), method: String(r.o['手段']), summary: String(r.o['内容要約']), result: String(r.o['結果']), state: String(r.o['送信状態'] || '') }; });
  v.replies = ctx.replies.filter(function (r) { return String(r.o['法人ID']) === cid; }).map(function (r) { return { id: String(r.o['返信ID']), category: String(r.o['分類']), state: String(r.o['状態']), received: jpDate_(r.o['受信日時']) }; });
  v.cases = ctx.cases.filter(function (r) { return String(r.o['法人ID']) === cid; }).map(function (r) { return { no: String(r.o['案件番号']), stage: String(r.o['営業段階']), area: String(r.o['物件エリア']) }; });
  return v;
}
function ctx_(now) {
  var companies = T_('法人');
  return { now: now || new Date(), hist: T_(HISTORY_SHEET), companies: companies, evals: latestEvals_(), audits: auditsByCompany_(), acts: T_('営業活動'), replies: T_('返信'), cases: T_('案件') };
}
function sortByRank_(a, b) { return rankKey_(a.rank) - rankKey_(b.rank) || (Number(b.total) || 0) - (Number(a.total) || 0); }
/** 今日やる営業先：承認済みの文面があり、そのチャネルの最初の連絡がまだ（会社の評価が高い順）。除外・禁止・失注は出さない */
function todayTasks_(ctx) {
  var out = [];
  ctx.companies.forEach(function (r) {
    var c = r.o, v = companyView_(c, ctx, false);
    if (v.blocked || v.lost || /^yes$/i.test(String(c['除外'] || ''))) return;
    if (outreachStopReason_(c, ctx.acts, ctx.replies, ctx.cases, ctx.now)) return;                // 再連絡できない期間・返信あり・案件あり・段階が過ぎた会社は、今日の営業に出さない
    var open = ['email', 'form', 'phone'].filter(function (ch) { return v.approval[ch] === 'approved' && !approveProblem_(v.id, ch, ctx.audits.latest[v.id] && ctx.audits.latest[v.id][ch], ctx.evals[v.id]) && !v.done[ch] && !(ch === 'phone' && truthy_(c['電話不可'])); });
    if (!open.length) return;
    v.channel = open.indexOf(v.channel) >= 0 ? v.channel : open[0]; v.openChannels = open;
    out.push(v);
  });
  return out.sort(sortByRank_);
}
function followups_(ctx) {
  var out = [], today = dayStr_(ctx.now);
  ctx.companies.forEach(function (r) {
    var c = r.o, d1 = dueDay_(c['次回行動日']), d2 = dueDay_(c['再営業予定日']), d = d1 && d1 <= today ? d1 : (d2 && d2 <= today ? d2 : '');
    if (!d || isBlockedCo_(c) || /^yes$/i.test(String(c['除外'] || ''))) return;
    if (String(c['営業段階']) === '失注' && !(d2 && d2 <= today)) return;
    var v = companyView_(c, ctx, false), days = Math.round((jstDate_(+today.slice(0, 4), +today.slice(5, 7), +today.slice(8, 10)).getTime() - jstDate_(+d.slice(0, 4), +d.slice(5, 7), +d.slice(8, 10)).getTime()) / 86400000);
    v.due = d; v.overdueDays = days; v.dueKind = d1 && d1 <= today ? '次回連絡日' : '再営業予定日'; out.push(v);
  });
  return out.sort(function (a, b) { return b.overdueDays - a.overdueDays || sortByRank_(a, b); });
}
/** 案件の版：段階・金額・担当・同意・日付・メモの長さから作る（どれかが変わると変わる）。管理側の書き込みは、画面が読んだ版と違えば拒否する */
function caseVersion_(o) { return [o['営業段階'], o['見積金額'], o['成約金額'], o['成約'], o['施工パートナーID'], o['顧客同意(共有)'], o['発注（ordered_at）'], o['完了（completed_at）'], String(o['メモ'] || '').length].map(function (v) { return v === undefined || v === null ? '' : (Object.prototype.toString.call(v) === '[object Date]' ? v.getTime() : String(v)); }).join('|'); }
/** 版の検査を、書き込みと同じロックの中で行う（ロックを取ってから案件の行を読み直し、版を比べ、同じ版のときだけ書く）。expectedVersion を省略したときは検査しない（サーバー側の呼び出しとの互換） */
function withVersion_(no, expected, fn) {
  if (expected === undefined || expected === null || expected === '') return fn();
  return withLock_(function () {
    var f = findCaseRow_(str_(no, 60));
    if (f && caseVersion_(f.row.o) !== String(expected)) return res_(fail_('version_conflict', '他の更新があります。再読み込みしてください'));
    return fn();
  });
}
/** パートナーの提示額（履歴の最新）。まだ見積にしていない金額だけ返す。無ければ null */
function proposedQuote_(no, quote, hist) {
  var last = null;
  (hist || []).forEach(function (h) { if (String(h.o['対象シート']) === '案件' && String(h.o['対象ID']) === String(no) && String(h.o['項目']) === 'パートナー提示額') { var m = /^(\d+)円/.exec(String(h.o['変更後'])); if (m) last = Number(m[1]); } });
  return last !== null && last !== quote ? last : null;
}
function caseView_(r, ctx, coById) {
  var o = r.o, c = coById[String(o['法人ID'])] || {}, st = String(o['営業段階'] || '');
  var next = { '案件相談': '施工パートナーに割り当てる', '施工側確認': 'パートナーの回答を待つ（取り込みボタンで確認）', '現地調査': 'パートナーの見積を待つ', '見積提出': '見積の返事を確認し、成約か失注を記録する', '成約': '施工の完了を確認して「施工完了」にする', '施工完了': '報酬を作る', '報酬請求': '入金を記録する', '報酬入金': '完了', '失注': '' }[st] || '';
  var fee = ctx.fees.filter(function (f) { return String(f.o['案件ID']) === String(o['案件番号']) && String(f.o['状態']) !== '取消'; })[0];
  var qv = o['見積金額'] === '' ? null : Number(o['見積金額']), pq = ['施工側確認', '現地調査', '見積提出'].indexOf(st) >= 0 ? proposedQuote_(o['案件番号'], qv, ctx.hist) : null;
  if (pq !== null) next = '提示額を確認して見積にする';
  var holdR = caseHoldReason_(o); if (holdR) next = '保留：' + holdR;
  var dts = (ctx.tasks || []).filter(function (x) { return String(x.o['案件番号']) === String(o['案件番号']) && String(x.o['状態']) === '未完了'; }).map(function (x) { return { id: String(x.o['タスクID']), partnerName: String(x.o['パートナー名']), folderUrl: String(x.o['フォルダURL']), reason: String(x.o['理由']) }; });
  return { driveTasks: dts, individual: { flag: truthy_(o['個人物件']), excluded: /^対象外/.test(String(o['対象区分'] || '')), checks: INDIV_CHECKS_.map(function (c) { return { key: c[0], label: c[1], ok: truthy_(o[c[0]]) }; }), hold: holdR }, proposedQuote: pq, version: caseVersion_(o), no: String(o['案件番号']), company: String(c['法人名'] || o['会社名'] || ''), companyId: String(o['法人ID'] || ''), area: String(o['物件エリア'] || ''), stage: st, next: next, partnerId: String(o['施工パートナーID'] || ''), consent: truthy_(o['顧客同意(共有)']), quote: o['見積金額'] === '' ? null : Number(o['見積金額']), won: truthy_(o['成約']), amount: o['成約金額'] === '' ? null : Number(o['成約金額']),
    wonDate: dayOrBlank_(o['発注（ordered_at）']), completedAt: dayOrBlank_(o['完了（completed_at）']), memo: cardTrunc_(String(o['メモ'] || ''), 400), consultation: cardTrunc_(String(o['相談内容'] || ''), 120), work: cardTrunc_(String(o['相談内容'] || ''), 200), workPrefill: extractTrades_(String(o['相談内容'] || '')).length ? cardTrunc_(String(o['相談内容'] || ''), 200) : '', partnerName: partnerLabel_(o['施工パートナーID']), feeId: fee ? String(fee.o['報酬ID']) : '', partnerCompleted: st === '成約' && !String(o['完了（completed_at）'] || '').trim() && (ctx.hist || []).some(function (h) { return String(h.o['対象シート']) === '案件' && String(h.o['対象ID']) === String(o['案件番号']) && String(h.o['項目']) === 'パートナー完了報告日'; }), received: dayOrBlank_(o['受付日時']), service: String(o['サービス'] || '') };
}
/** パートナーの表示名（IDではなく、屋号） */
function partnerLabel_(pid) {
  pid = String(pid || '').trim(); if (!pid) return '';
  var r = T_('協力事業者').filter(function (x) { return String(x.o['受付番号']) === pid; })[0];
  return r ? String(r.o['会社名・屋号'] || pid) : pid;
}
var PARTNER_STATUS_LABEL_ = { GREEN: '良好', TEST_READY: 'テスト用に準備済み', YELLOW: '要確認', RED: '不可', '': '状態なし' };
function dayOrBlank_(v) { var d = cellDate_(v); return d ? dayStr_(d) : ''; }
function feeView_(f) {
  var o = f.o;
  return { id: String(o['報酬ID']), caseNo: String(o['案件ID']), companyId: String(o['法人ID'] || ''), amount: o['成約金額(税抜)'], rate: o['報酬率'], fee: o['報酬額(税抜)'], tax: o['消費税'], total: o['報酬額(税込)'], state: String(o['状態']), invoiceDate: dayOrBlank_(o['請求日']), dueDate: dayOrBlank_(o['入金予定日']), paidDate: dayOrBlank_(o['入金日']), paid: o['入金額'] === '' ? null : Number(o['入金額']), diff: o['差異'] === '' ? null : Number(o['差異']), memo: String(o['メモ'] || ''), recalc: truthy_(o['要再計算']) };
}
function replyView_(r, coById, caseById) {
  var o = r.o, c = coById[String(o['法人ID'])] || {}, base = replyCard_(r, c, new Date());
  var cs = caseById[String(o['案件番号'] || '')];
  base.received = jpDate_(o['受信日時']); base.handoffAt = jpDate_(o['引き継ぎ日時']);
  base.consent = truthy_(o['顧客同意(共有)']) || (cs ? truthy_(cs['顧客同意(共有)']) : false); base.caseStage = cs ? String(cs['営業段階']) : '';
  base.canClassify = String(o['分類']) === '判断不能' && String(o['状態']) !== '対応済み';
  base.canCase = !String(o['案件番号'] || '') && ['営業連絡拒否', '自動返信', '判断不能'].indexOf(String(o['分類'])) < 0 && !isBlockedCo_(c);
  return base;
}
/** 未確定事項を、プログラムの言葉を使わない文にする（元の文は「技術者向け」に残す） */
var PLAIN_BLOCKERS_ = {
  SENDER_BLOCK: ['運営者情報（メールの署名）がまだ入っていません', '営業メールの署名に必要です。入れるまで、下書きを作れません。'],
  gmailScope: ['Gmailを使う許可を、まだ確認していません', '初期設定の「テスト下書きを作って消す」を押して、権限が動くことを確かめます。このシステムは、メールを自動では送りません（下書きまでです）。'],
  formEndpoint: ['サイトの問い合わせフォームが、この仕組みにつながっているか確認できていません', 'サイトを作った人（または担当の方）と、フォームから送った内容がここに届くことを確かめて、初期設定の「サイトのフォーム接続を確認した」を押します。'],
  LP_BASE_URL: ['営業文面から案内する本番のページ（ホームページ）のURLが未設定です', '文面の「ここにサイトのURLが入ります」の部分を置き換えられません。初期設定でURLを登録します。'],
  PRODUCTION_LP_OK: ['本番のページとして確認できていません', 'デモ用のURLのままでは、下書きを作りません。本番のページを公開してから、初期設定で「接続を確認して保存」を押します。'],
  FEE_RATE: ['報酬率がまだ決まっていません', '決まるまで、報酬は作れません。決まったら初期設定で入力します。'],
  LEAD_IMPORT_TOKEN: ['夜間の自動取り込み用の合言葉が、未設定または短すぎます', '初期設定の「新しい合言葉を作る」を押し、表示された値を、夜間処理を動かすパソコン側の設定に入れます。'],
  NOTIFY_EMAIL: ['通知を受け取るメールが未設定です', '案件が届いたときの通知メールが届きません。初期設定で入力します。'],
  night_run: ['夜間の候補取り込みの状況を確認してください', 'パソコン側の夜間処理が、動いていない、または失敗しています。「夜間処理」の画面で内容を確認します。'],
  capability_sync: ['施工できる工事の一覧が、最新になっていません（前回の内容で判定しています）', '一覧の更新が失敗しています。直るまで、判定が古い可能性があります。']
};
function plainBlockers_() {
  return blockers_().map(function (b) {
    var p = PLAIN_BLOCKERS_[b.key];
    return p ? { key: b.key, label: p[0], detail: p[1], tech: b.label + '／' + b.detail } : { key: b.key, label: b.label, detail: b.detail, tech: '' };
  });
}
function setupItems_() {
  var p = function (k) { return String(prop_(k, '')).trim(); }, has = function (k) { return !!p(k); };
  var tail = function (k) { var v = p(k); return v ? '設定済み（末尾4文字：' + v.slice(-4) + '）' : ''; };
  return [
    { key: 'SENDER_BLOCK', label: '運営者情報（メールの署名）', need: 'required', set: has('SENDER_BLOCK'), shown: has('SENDER_BLOCK') ? p('SENDER_BLOCK') : '', why: '営業メールの署名に必要です。無いと下書きを作れません' },
    { key: 'NOTIFY_EMAIL', label: '通知を受け取るメール', need: 'required', set: has('NOTIFY_EMAIL'), shown: p('NOTIFY_EMAIL'), why: '案件が届いたときの通知先です' },
    { key: 'LP_BASE_URL', label: '本番のランディングページのURL', need: 'required', set: has('LP_BASE_URL') && truthy_(p('PRODUCTION_LP_OK')), shown: p('LP_BASE_URL'), why: 'デモのURLのままだと下書きを作りません（接続を確認すると自動で本番扱いになります）' },
    { key: 'GMAIL_SCOPE_CONFIRMED', label: 'Gmailの権限の確認', need: 'required', set: truthy_(p('GMAIL_SCOPE_CONFIRMED')), shown: '', why: 'テスト下書きを作って消して、権限が動くことを確かめます' },
    { key: 'FORM_ENDPOINT_CONFIRMED', label: 'サイトの問い合わせフォームの接続', need: 'required', set: truthy_(p('FORM_ENDPOINT_CONFIRMED')), shown: '', why: 'サイトのフォームが、この仕組みにつながったか（人が確認します）', tech: 'site.config.json の formEndpoint／スクリプト プロパティ FORM_ENDPOINT_CONFIRMED' },
    { key: 'LEAD_IMPORT_TOKEN', label: '夜間取り込みの合言葉', need: 'required', set: p('LEAD_IMPORT_TOKEN').length >= MIN_LEAD_TOKEN, shown: tail('LEAD_IMPORT_TOKEN'), why: '夜間の自動取り込みが使う合言葉です（32文字以上）。取り込みを受け付ける側（公開受付）にも、同じ値を設定します', tech: 'スクリプト プロパティ LEAD_IMPORT_TOKEN（lead_import の認証）' },
    { key: 'FEE_RATE', label: '報酬率・消費税・端数', need: 'later', set: has('FEE_RATE'), shown: has('FEE_RATE') ? '報酬率 ' + p('FEE_RATE') + (p('DEMO_FEE_NOTE') ? '（' + p('DEMO_FEE_NOTE') + '）' : '') + '／消費税 ' + (p('TAX_RATE') || '0.10') + '／端数 ' + (p('FEE_ROUNDING') || 'floor') : '', why: '確定してから入力します。未確定のあいだは報酬を作れません' },
    { key: 'OUTREACH_APPROVERS', label: '承認する人', need: 'optional', set: has('OUTREACH_APPROVERS') || adminEmails_().length > 0, shown: p('OUTREACH_APPROVERS'), why: 'ログイン中のアカウントが承認者になります（追加の人だけ登録）' },
    { key: 'OUTREACH_DAILY_CAP', label: '上限・保管期間', need: 'optional', set: true, shown: '1日の下書き上限 ' + prop_('OUTREACH_DAILY_CAP', '5') + '件／重複を避ける日数 ' + prop_('OUTREACH_DEDUPE_DAYS', '90') + '日／写真の保管 ' + (p('PHOTO_RETENTION_MONTHS') || '未設定'), why: '既定のままでも使えます' },
    { key: 'ANTHROPIC_API_KEY', label: 'AI実行方式（手動編集／PC・Claude Code／クラウドAI）', need: 'optional', set: true, shown: aiSettings_().modeLabel + '／クラウドAI方式：' + (has('ANTHROPIC_API_KEY') ? 'APIキー登録済み' : '未設定（APIキー未登録）') + '（' + AI_UNVERIFIED + '）／定時自動実行：無効（公式な確認待ち）', why: '既定は手動編集方式です。承認・下書き・営業管理・案件・パートナー連携は、AIなしで使えます。ただし、文面を自分で直したあとは、監査に通るまで承認できません（監査は「PC・Claude Code方式」で依頼するか、「クラウドAI方式」で行います。手動編集方式では、直した文面を監査する手段がありません。直す前の合格した版に戻すことはできます）' },
    { key: 'SEND_PREREQS', label: '送付の前提条件', need: 'required', set: sendPrereqState_(new Date()).allOk, shown: sendPrereqState_(new Date()).allOk ? 'すべて確認済み' : '未確認：' + sendPrereqState_(new Date()).missing.join('・'), why: 'すべて確認するまで、送信の記録・下書きの作成はできません（承認はできます）。1項目ずつ確認した日付を入れます' },
    { key: 'QUEUE_TOKEN', label: '修正依頼キューの合言葉', need: 'optional', set: p('QUEUE_TOKEN').length >= MIN_LEAD_TOKEN, shown: tail('QUEUE_TOKEN'), why: 'PCのClaude Codeで文面を直すときに使います（費用はかかりません）' },
    { key: 'PARTNER_SHEETS', label: '施工パートナーのシート', need: 'required', set: has('PARTNER_SHEETS'), shown: has('PARTNER_SHEETS') ? partnerSheetList_().length + '社分を登録' : '', why: '協力会社ごとに、パートナー用のスプレッドシートを用意して、名前・メール・シートのURLを登録します', tech: 'スクリプト プロパティ PARTNER_SHEETS（{"メール":"シートID"} の形で保存されます）' }
  ];
}

// ---------------------------------------------------------------------
// 画面から呼べる関数（すべて requireRole_('ADMIN') から始まる）
// ---------------------------------------------------------------------
function adminWho() { requireRole_('ADMIN'); return { email: adminAccess_().email }; }

function adminHome() {
  requireRole_('ADMIN');
  var now = new Date(), cx = ctx_(now); cx.fees = T_('報酬台帳');
  var tasks = todayTasks_(cx), fu = followups_(cx), model = todayModel_(now), by = {};
  model.sections.forEach(function (s) { by[s.name] = s; });
  var replies = cx.replies.filter(function (r) { return String(r.o['状態']) === '新着'; }).length;
  var legacy = (by['今日営業するべき上位5件'] || { rows: [] }).rows.filter(function (r) { return r.meta.kind === 'lead'; }).length;
  var pst = partnerStatus_(), bl = plainBlockers_(), bulk = bulkCandidates_().items.length;
  var wait = cx.cases.filter(function (r) { return ['施工側確認', '現地調査', '見積提出'].indexOf(String(r.o['営業段階'])) >= 0; }).length;
  var toFee = cx.cases.filter(function (r) { return String(r.o['営業段階']) === '施工完了' && !cx.fees.some(function (f) { return String(f.o['案件ID']) === String(r.o['案件番号']) && String(f.o['状態']) !== '取消'; }); }).length;
  var toWon = cx.cases.filter(function (r) { return String(r.o['営業段階']) === '見積提出'; }).length;
  var payWait = cx.fees.filter(function (f) { return ['未請求', '請求済', '差異あり'].indexOf(String(f.o['状態'])) >= 0; }).length;
  var night = nightView_(now), counts = { tasks: sendPrereqProblem_(now) ? 0 : tasks.length + legacy, replies: replies, followups: fu.length, partner: pst.pending, cases: wait, pay: payWait, blockers: bl.length, bulk: bulk };
  var cosH = byKey_(T_('法人'), '法人ID'), proposedN = cx.cases.filter(function (r) { return caseView_(r, cx, cosH).proposedQuote !== null; }).length;
  var openTaskN = T_(TASK_SHEET).filter(function (r) { return String(r.o['状態']) === '未完了'; }).length;
  var next = [];
  if (openTaskN) next.push({ label: 'Driveの写真フォルダの共有を解除する（忘れないように）', screen: 'cases', count: openTaskN });
  if (night.tone !== 'ok') next.push({ label: '夜間処理を確認する（' + night.label + '）', screen: 'night', count: 0 });
  if (replies) next.push({ label: '新しい返信を読む', screen: 'replies', count: replies });
  if (proposedN) next.push({ label: 'パートナーの提示額を確認して見積にする', screen: 'cases', count: proposedN });
  if (pst.pending) next.push({ label: 'パートナーの回答を取り込む', screen: 'partner', count: pst.pending });
  if (bulk) next.push({ label: '承認できる文面を確認する', screen: 'drafts', count: bulk });
  if (counts.tasks) next.push({ label: '今日の営業を始める', screen: 'today', count: counts.tasks });
  if (fu.length) next.push({ label: '期日が来たフォローアップ', screen: 'followups', count: fu.length });
  if (toWon) next.push({ label: '見積の返事を確認して成約・失注を記録', screen: 'quotes', count: toWon });
  if (toFee) next.push({ label: '報酬を作る', screen: 'fees', count: toFee });
  if (payWait) next.push({ label: '報酬の請求・入金を確認', screen: 'fees', count: payWait });
  var prs = sendPrereqState_(now); if (!prs.allOk) next.push({ label: '送付の前提条件を確認する（未確認：' + prs.missing.length + '件）', screen: 'setup', count: prs.missing.length });
  if (bl.length) next.push({ label: '初期設定の未確定事項', screen: 'setup', count: bl.length });
  return plain_({ ok: true, user: currentUser_(), night: night, counts: counts, next: next, blockers: bl.slice(0, 3), blockerTotal: bl.length, feeRateSet: !!String(prop_('FEE_RATE', '')).trim(), generatedAt: nowStr_(now) });
}

function adminToday() {
  requireRole_('ADMIN');
  var now = new Date(), cx = ctx_(now), tasks = todayTasks_(cx).map(function (v) { return companyView_(cx.companies.filter(function (r) { return String(r.o['法人ID']) === v.id; })[0].o, cx, true); });
  var tm = todayModel_(now), top = (tm.sections.filter(function (s) { return s.name === '今日営業するべき上位5件'; })[0] || { rows: [] }).rows;
  var leadsT = readTable_('リード候補'), leadById = {}, acts = cx.acts;
  if (leadsT) leadsT.rows.forEach(function (r) { leadById[String(r.o.item_id)] = r; });
  var leads = top.filter(function (r) { return r.meta.kind === 'lead' && leadById[r.meta.id] && !isPartnerSideName_(String(leadById[r.meta.id].o.org || leadById[r.meta.id].o.title || '')); }).map(function (r) { return leadCard_(leadById[r.meta.id], now, acts); });
  var preBlock = sendPrereqProblem_(now) ? '送付の前提条件が未完了のため、今日の営業は表示されません' : '';       // 前提条件が未完了の間は、カードを出さない（押しても送れないものを「今日やること」に見せない）
  if (preBlock) { tasks = []; leads = []; }
  return plain_({ ok: true, prereqBlock: preBlock, tasks: tasks.map(function (v) { v.openChannels = ['email', 'form', 'phone'].filter(function (ch) { return v.approval[ch] === 'approved' && !v.done[ch] && !approveProblem_(v.id, ch, cx.audits.latest[v.id] && cx.audits.latest[v.id][ch], cx.evals[v.id]); }); return v; }).filter(function (v) { return v.openChannels.length > 0; }), leads: leads, phoneChoices: PHONE_RESULT_CHOICES, limit: limitFromProp_('OUTREACH_DAILY_CAP', 5) });
}

function termsCounts_(cx) {
  var n = { ok: 0, noPage: 0, noPageConfirmed: 0, restricted: 0, failed: 0, none: 0 };
  Object.keys(cx.evals).forEach(function (cid) {
    var tm = companyTerms_(cid, cx.evals[cid], cx.audits.latest[cid]), co = cx.companies.filter(function (r) { return String(r.o['法人ID']) === cid; })[0];
    if (tm.code === 'OK') n.ok++; else if (tm.code === 'NO_TERMS_PAGE') { n.noPage++; if (co && String(co.o['規約ページなし確認'] || '').trim()) n.noPageConfirmed++; } else if (tm.code === 'RESTRICTED') n.restricted++; else if (tm.code === 'FETCH_FAILED') n.failed++; else n.none++;
  });
  return n;
}
/** 営業の流れの件数と、それぞれの分母。「送付可能（今）」が0のときは、理由を1行で返す */
function funnel_(cx) {
  var evs = cx.evals, ids = Object.keys(evs), gateOk = ids.filter(function (id) { return String(evs[id]['ゲート']) === 'PASS'; });
  var ranked = gateOk.map(function (id) { return { id: id, rank: String(evs[id]['優先順位'] || ''), total: Number(evs[id]['合計']) || 0 }; }).sort(function (a, b) { return rankKey_(a.rank) - rankKey_(b.rank) || b.total - a.total; });
  var prioIds = {}; ranked.slice(0, 20).forEach(function (x) { prioIds[x.id] = true; });
  var started = {}; cx.acts.forEach(function (r) { var cid0 = String(r.o['法人ID']); if (prioIds[cid0] && String(r.o['送信状態']) !== '取消' && (['下書き作成', '発信記録'].indexOf(String(r.o['結果'])) >= 0 || String(r.o['手段']) === '電話')) started[cid0] = true; });       // 初期アプローチ：優先の会社のうち、下書き・フォーム送信・電話のどれかを記録したもの（分子は、分母の中の数）
  var msgTotal = 0, msgPass = 0, sendable = 0, au = cx.audits.latest, co = {};
  cx.companies.forEach(function (r) { co[String(r.o['法人ID'])] = r.o; });
  var did = function (cid, ch) { return cx.acts.some(function (r) { return String(r.o['法人ID']) === cid && String(r.o['送信状態']) !== '取消' && (ch === 'email' ? String(r.o['結果']) === '下書き作成' : ch === 'form' ? (String(r.o['手段']) === 'フォーム' && String(r.o['結果']) === '発信記録') : String(r.o['手段']) === '電話'); }); };
  var pre = sendPrereqProblem_(cx.now), stopOf = {};
  Object.keys(au).forEach(function (cid) {
    Object.keys(au[cid]).forEach(function (ch) {
      var a = au[cid][ch]; msgTotal++; if (String(a.o['状態']) === '合格') msgPass++;
      var c = co[cid]; if (!c || String(a.o['承認']) !== '承認済み' || did(cid, ch)) return;
      if (!(cid in stopOf)) stopOf[cid] = isBlockedCo_(c) || !!outreachStopReason_(c, cx.acts, cx.replies, cx.cases, cx.now);
      var ready = ch === 'email' ? !!String(c['営業用メール'] || '').trim() && !!httpsUrl_(c['営業用メール取得元']) : ch === 'form' ? !!httpsUrl_(c['問い合わせフォームURL']) : !!phoneOf_(c['公開連絡先']) && !truthy_(c['電話不可']);       // 送れる準備（宛先・フォームURL・電話番号）ができているものだけ
      if (!stopOf[cid] && !pre && ready && !approveProblem_(cid, ch, a, cx.evals[cid])) sendable++;
    });
  });
  var bulk = bulkCandidates_().items.length, approvedOpen = 0;
  Object.keys(au).forEach(function (cid) { Object.keys(au[cid]).forEach(function (ch) { if (String(au[cid][ch].o['承認']) === '承認済み' && String(au[cid][ch].o['状態']) === '合格') approvedOpen++; }); });
  return { companies: { evaluated: ids.length, gateOk: gateOk.length, priority: Math.min(20, gateOk.length), reserve: Math.max(0, Math.min(10, gateOk.length - 20)), started: Object.keys(started).length, terms: termsCounts_(cx) },
    messages: { total: msgTotal, passed: msgPass, bulk: bulk, approved: approvedOpen, sendable: sendable }, sendableReason: sendable === 0 ? (pre || (approvedOpen === 0 ? '承認済みの文面がまだありません（承認は、送信ではありません）' : '承認済みの文面は、すべて送付済みか、連絡できない会社のものです')) : '' };
}
/** 営業先の一覧（軽い版。絞り込みは画面側） */
function adminProspects() {
  requireRole_('ADMIN');
  var cx = ctx_(new Date());
  var items = cx.companies.map(function (r) { return companyView_(r.o, cx, false); }).sort(function (a, b) { return (b.hasEval - a.hasEval) || sortByRank_(a, b); });
  return plain_({ ok: true, items: items, waves: WAVES, stages: COMPANY_STAGES, funnel: funnel_(cx) });
}
/** 営業先カード（詳細）。会社の評価・文面・監査・未確定事項・履歴 */
function adminProspectCard(companyId) {
  requireRole_('ADMIN');
  var f = findCompanyById_(str_(companyId, 20));
  if (!f) return res_(fail_('not_found', '会社が見つかりません'));
  return plain_({ ok: true, card: companyView_(f.row.o, ctx_(new Date()), true) });
}
var COMPANY_EDITABLE_ = ['営業受付条件', '公式URL', '公開連絡先', '問い合わせフォームURL', '営業用メール', '営業用メール取得元', '営業ウェーブ', '次回行動', '次回行動日', '業種区分', '所在地(市町)', 'メモ', '検証状態', '失注理由', '営業段階', '提案チャネル', '再営業予定日'];
function adminSaveCompany(companyId, patch) {
  requireRole_('ADMIN');
  var now = new Date(), cid = str_(companyId, 20), p = {};
  if (!patch || typeof patch !== 'object') return res_(fail_('invalid', '入力がありません'));
  var bad = Object.keys(patch).filter(function (k) { return COMPANY_EDITABLE_.indexOf(k) < 0; });
  if (bad.length) return res_(fail_('invalid', '変えられない項目があります：' + bad.join('、')));
  var old = findCompanyById_(cid);
  if (!old) return res_(fail_('not_found', '会社が見つかりません'));
  Object.keys(patch).forEach(function (k) { p[k] = typeof patch[k] === 'string' ? patch[k].trim() : patch[k]; });
  if (typeof p['営業用メール'] === 'string') p['営業用メール'] = p['営業用メール'].toLowerCase();
  if (p['問い合わせフォームURL'] !== undefined && p['問い合わせフォームURL'] !== '' && !httpsUrl_(p['問い合わせフォームURL'])) return res_(fail_('invalid', '問い合わせフォームのURLは https:// から始まる形式で入れてください'));
  if (p['営業用メール'] !== undefined && p['営業用メール'] !== '' && (!emailOf_(p['営業用メール']) || emailOf_(p['営業用メール']) !== String(p['営業用メール']).toLowerCase())) return res_(fail_('invalid', '営業用メールの形式が違います（小文字のメールアドレス1つ。推測では入れない）'));
  if (p['営業用メール取得元'] !== undefined && p['営業用メール取得元'] !== '' && !httpsUrl_(p['営業用メール取得元'])) return res_(fail_('invalid', '取得元は、アドレスが載っている公開ページのURL（https://）を入れてください'));
  ['次回行動日', '再営業予定日'].forEach(function (k) { if (p[k]) { var d = String(p[k]).replace(/-/g, '/'); p[k] = d; } });
  var badDate = ['次回行動日', '再営業予定日'].filter(function (k) { return p[k] && !realDate_(String(p[k])); });
  if (badDate.length) return res_(fail_('invalid', '日付は yyyy/MM/dd の実在する日付で入れてください'));
  if (p['営業段階'] && COMPANY_STAGES.indexOf(p['営業段階']) < 0) return res_(fail_('invalid', '営業段階が不正です'));
  if (p['営業ウェーブ'] && WAVES.indexOf(p['営業ウェーブ']) < 0) return res_(fail_('invalid', '営業ウェーブは 1／2／3+ です'));
  var r = updateCompany_(cid, p, now, { who: currentUser_(), reason: '管理画面から更新（' + Object.keys(p).join('・') + '）' });
  if (r.ok) Object.keys(p).forEach(function (k) { if (['問い合わせフォームURL', '営業用メール', '営業用メール取得元', '営業ウェーブ', '次回行動日', '再営業予定日', '提案チャネル', '公式URL'].indexOf(k) >= 0) logHistory_('法人', cid, k, old.row.o[k], p[k], '管理画面から更新', now); });
  // 空だった項目を初めて入れるのは、準備であって変更ではない
  if (r.ok) { var inv = ['提案チャネル', '営業用メール取得元', '営業用メール', '公式URL', '営業受付条件', '問い合わせフォームURL'].filter(function (k) { return p[k] !== undefined && String(old.row.o[k] || '') !== '' && String(p[k]) !== String(old.row.o[k]); }); if (inv.length) r.invalidated = invalidateApprovals_(cid, '会社の情報が変わったため（' + inv.join('・') + '）', now); }
  return res_(r);
}
function adminAddCompany(c) {
  requireRole_('ADMIN');
  c = c || {};
  var p = { '法人名': str_(c.name, 100).trim(), '公式URL': httpsUrl_(c.url), '業種区分': str_(c.kind, 40), '所在地(市町)': str_(c.city, 40), '営業用メール': str_(c.email, 200).trim().toLowerCase(), '営業用メール取得元': httpsUrl_(c.emailSource), '問い合わせフォームURL': httpsUrl_(c.formUrl), '検証状態': '要確認' };
  if (!p['法人名']) return res_(fail_('invalid', '会社名を入れてください'));
  if (isPartnerSideName_(p['法人名'])) return res_(fail_('partner_side', '施工パートナー候補（協力会社）と同じ会社です。顧客の営業先には入れません（顧客向けと協力会社向けは混ぜません）'));
  if (p['営業用メール'] && !emailOf_(p['営業用メール'])) return res_(fail_('invalid', '営業用メールの形式が違います'));
  var r = addCompany_(p, new Date());
  if (r.ok && !r.duplicate) logHistory_('法人', r.id, '追加', '', p['法人名'], '管理画面から追加', new Date());
  return res_(r);
}

// ---- 承認・保留・除外（文面ごと／会社ごと）----
function adminApprove(companyId, channel) { requireRole_('ADMIN'); return res_(approveAudit_(companyId, channel, new Date())); }
function adminBulkCandidates() { requireRole_('ADMIN'); return plain_(Object.assign({ ok: true }, bulkCandidates_())); }
function adminBulkApprove(items) { requireRole_('ADMIN'); return res_(bulkApprove_(items, new Date())); }
function adminHold(companyId) { requireRole_('ADMIN'); return res_(holdCompany_(companyId, new Date())); }
function adminExclude(companyId, reason) { requireRole_('ADMIN'); return res_(excludeCompany_(companyId, reason, new Date())); }
function adminUnblock(companyId, reason) {
  requireRole_('ADMIN');
  var now = new Date(), cid = str_(companyId, 20), f = findCompanyById_(cid);
  if (!f) return res_(fail_('not_found', '会社が見つかりません'));
  if (!str_(reason, 200).trim()) return res_(fail_('invalid', '解除する理由を入れてください（履歴に残ります）'));
  var r = updateCompany_(cid, { '除外': '', '再連絡禁止': '' }, now, { who: currentUser_(), reason: '再連絡禁止・除外の解除：' + str_(reason, 150) });
  return res_(r.ok ? { ok: true } : r);
}

// ---- 文面・営業連絡 ----
function adminOutreachText(companyId, channel) { requireRole_('ADMIN'); return res_(outreachText_(companyId, channel)); }
function adminDraftEmail(companyId) {
  requireRole_('ADMIN');
  var r = draftApprovedEmail_(str_(companyId, 20), new Date());
  if (r.ok) r.gmailUrl = 'https://mail.google.com/mail/u/0/#drafts';
  return res_(r);
}
function adminFormSent(companyId, nextDate, memo) { requireRole_('ADMIN'); return res_(recordFormSent_(str_(companyId, 20), { nextDate: nextDate, memo: memo }, new Date())); }
function adminPhoneResult(companyId, result, memo, nextDate) { requireRole_('ADMIN'); return res_(recordPhoneResult_(companyId, result, memo, nextDate)); }
/** 既存のリード候補カードの操作（承認・保留・除外・下書き・電話）。ID を渡すだけで、検証は Code.gs の関数が行う */
function adminLeadAction(itemId, action, arg1, arg2) {
  requireRole_('ADMIN');
  var id = str_(itemId, 60);
  if (action === 'approve') return res_(sbApprove(id));
  if (action === 'hold') return res_(sbHold(id));
  if (action === 'exclude') return res_(sbExclude(id, arg1));
  if (action === 'draft') { var pre = sendPrereqProblem_(new Date()); if (pre) return res_(fail_('prereq', pre)); return res_(sbDraft(id, arg1)); }
  if (action === 'phone') return res_(sbPhone(id, arg1, arg2));
  return res_(fail_('invalid', '操作が不正です'));
}
function adminFollowups() { requireRole_('ADMIN'); return plain_({ ok: true, items: followups_(ctx_(new Date())) }); }
function adminHold14(companyId) { requireRole_('ADMIN'); var r = sbHold(str_(companyId, 20)); if (r.ok) logHistory_('法人', str_(companyId, 20), '保留', '', '14日後に再検討', '管理画面から保留', new Date()); return res_(r); }
function adminLose(companyId, reason) {
  requireRole_('ADMIN');
  var why = str_(reason, 200).trim();
  if (!why) return res_(fail_('invalid', '失注の理由を選んでください'));
  var r = updateCompany_(str_(companyId, 20), { '営業段階': '失注', '失注理由': why, '次回行動': '', '次回行動日': '' }, new Date(), { who: currentUser_(), reason: '失注：' + why });
  return res_(r);
}
function adminSync() {
  requireRole_('ADMIN');
  var r = syncOutreachThreads_(new Date());
  return res_(r && r.ok === false ? r : { ok: true, result: r });
}

// ---- 返信・引き継ぎ ----
function adminReplies() {
  requireRole_('ADMIN');
  var cos = byKey_(T_('法人'), '法人ID'), cs = byKey_(T_('案件'), '案件番号');
  var rows = T_('返信').filter(function (r) { return String(r.o['状態']) !== '対応済み'; });
  var done = T_('返信').filter(function (r) { return String(r.o['状態']) === '対応済み'; }).slice(-3);
  return plain_({ ok: true, items: rows.map(function (r) { return replyView_(r, cos, cs); }), done: done.map(function (r) { return replyView_(r, cos, cs); }), categories: REPLY_CATEGORIES });
}
function adminReplyPreview(replyId) { requireRole_('ADMIN'); return res_(sbReplyPreview(replyId)); }
function adminReplyDraft(replyId, text) { requireRole_('ADMIN'); var r = sbReplyDraft(replyId, text); if (r.ok) r.gmailUrl = 'https://mail.google.com/mail/u/0/#drafts'; return res_(r); }
function adminReplySlots(replyId) { requireRole_('ADMIN'); return res_(sbReplySlots(replyId)); }
function adminHandoff(replyId) { requireRole_('ADMIN'); return res_(sbHandoff(replyId)); }
function adminHandoffSent(replyId) { requireRole_('ADMIN'); return res_(sbHandoffSent(replyId)); }
function adminReplyDone(replyId) { requireRole_('ADMIN'); return res_(sbReplyDone(replyId)); }
function adminSetConsent(replyId, flag) {
  requireRole_('ADMIN');
  var id = str_(replyId, 20), who = whoHuman_(), now = new Date();
  if (!who) return res_(fail_('no_approver', '操作している人を特定できません'));
  var f = sbReply_(id);
  if (!f) return res_(fail_('not_found', '返信が見つかりません'));
  var val = flag === true || flag === 'true' ? 'TRUE' : '';
  withLock_(function () { var fr = findReply_(id); setCellByName_(fr.table.sheet, fr.table.headers, fr.row.n, '顧客同意(共有)', val); });
  var no = String(f.row.o['案件番号'] || '');
  if (no) { var cf = findCaseRow_(no); if (cf) withLock_(function () { setCaseCell_(findCaseRow_(no), '顧客同意(共有)', val); }); }
  logHistory_('返信', id, '顧客同意(共有)', f.row.o['顧客同意(共有)'], val || '（取り消し）', val ? '顧客の同意を記録（連絡先・写真の共有を可にする）' : '顧客の同意を取り消し', now);
  var ps = no ? syncPartnerConsent_(no, !!val) : { synced: false };
  return res_({ ok: true, consent: !!val, partnerSheetUpdated: !!ps.synced, note: !val && ps.synced ? 'パートナー用シートの写真フォルダのリンクを消しました。Driveのフォルダの共有設定からも、パートナーのアカウントを外してください（この画面は共有設定を変えません）' : '' });
}
function adminReclassify(replyId, category) {
  requireRole_('ADMIN');
  var id = str_(replyId, 20), cat = str_(category, 30), now = new Date(), who = whoHuman_();
  if (!who) return res_(fail_('no_approver', '操作している人を特定できません'));
  if (REPLY_CATEGORIES.indexOf(cat) < 0 || cat === '判断不能' || cat === '自動返信') return res_(fail_('invalid', '分類が不正です'));
  var f = sbReply_(id);
  if (!f) return res_(fail_('not_found', '返信が見つかりません'));
  if (String(f.row.o['分類']) !== '判断不能') return res_(fail_('invalid', '再分類できるのは「判断不能」の返信だけです'));
  var cid = String(f.row.o['法人ID']);
  if (cat === '営業連絡拒否') {
    updateCompany_(cid, { '再連絡禁止': true, '営業段階': '失注', '失注理由': '営業連絡拒否（人が分類）', '次回行動': '', '次回行動日': '', '再営業予定日': '' }, now, { who: who, reason: '人が営業連絡拒否と分類' });
    withLock_(function () { blockCompany_(cid, '営業連絡拒否（人が分類）', now); });
  } else if (cat === '現時点で不要') updateCompany_(cid, { '営業段階': '失注', '失注理由': '現時点で不要（人が分類）', '次回行動': '', '次回行動日': '' }, now, { who: who, reason: '人が現時点で不要と分類' });
  else withLock_(function () { advanceCompany_(cid, cat === '具体的な案件相談' ? '案件相談' : '返信あり', { '最終接触日': dayStr_(now) }, now); });
  var patch = { '分類': cat, '根拠': str_(f.row.o['根拠'], 200) + '／人が再分類（' + who + '）', '承認者': who };
  if (cat === '営業連絡拒否' || cat === '現時点で不要') patch['状態'] = '対応済み';
  else patch['返信下書き文'] = replyText_(cat, {});
  withLock_(function () { setReplyCells_(findReply_(id), patch); });
  logHistory_('返信', id, '分類', '判断不能', cat, '人が再分類', now);
  return res_({ ok: true, category: cat });
}
function adminCreateCase(replyId) {
  requireRole_('ADMIN');
  var id = str_(replyId, 20), now = new Date(), who = whoHuman_();
  if (!who) return res_(fail_('no_approver', '操作している人を特定できません'));
  var f = sbReply_(id);
  if (!f) return res_(fail_('not_found', '返信が見つかりません'));
  if (String(f.row.o['案件番号'] || '')) return res_(fail_('already', 'この返信には案件があります（' + f.row.o['案件番号'] + '）'));
  var comp = findCompanyById_(String(f.row.o['法人ID']));
  if (!comp || isBlockedCo_(comp.row.o)) return res_(fail_('blocked', '除外・再連絡禁止の会社の返信から案件は作れません'));
  if (['営業連絡拒否', '自動返信', '判断不能'].indexOf(String(f.row.o['分類'])) >= 0) return res_(fail_('category', 'この分類の返信からは案件を作りません'));
  var no = withLock_(function () { return createCaseFromReply_(comp, id, String(f.row.o['抜粋'] || ''), now); });
  if (!no) return res_(fail_('failed', '案件を作れませんでした'));
  withLock_(function () { setReplyCells_(findReply_(id), { '案件番号': no, '状態': '施工パートナー確認待ち', '承認者': who }); });
  logHistory_('案件', no, '作成', '', '返信 ' + id + ' から作成', '返信から案件を作成', now);
  return res_({ ok: true, caseNo: no });
}

// ---- 案件・商談・見積・成約 ----
function adminCases() {
  requireRole_('ADMIN');
  var cx = { fees: T_('報酬台帳'), hist: T_(HISTORY_SHEET), tasks: T_(TASK_SHEET) }, cos = byKey_(T_('法人'), '法人ID');
  var items = T_('案件').filter(function (r) { return !/^対象外/.test(String(r.o['対象区分'] || '')); }).filter(function (r) { return String(r.o['法人ID'] || '').trim() || String(r.o['営業段階']) !== '案件相談' || true; }).map(function (r) { return caseView_(r, cx, cos); });
  var partners = T_('協力事業者').map(function (r) { return { id: String(r.o['受付番号']), name: String(r.o['会社名・屋号']), status: String(r.o['状態'] || ''), statusLabel: PARTNER_STATUS_LABEL_[String(r.o['状態'] || '')] || String(r.o['状態'] || ''), email: String(r.o['メールアドレス'] || ''), ok: P_PARTNER_OK.indexOf(String(r.o['状態'])) >= 0 }; });
  return plain_({ ok: true, items: items.reverse(), stages: SALES_CASE_STAGES, partners: partners });
}
function adminCaseDetail(caseNo) {
  requireRole_('ADMIN');
  var f = findCaseRow_(caseNo);
  if (!f) return res_(fail_('not_found', '案件が見つかりません'));
  var v = caseView_(f.row, { fees: T_('報酬台帳') }, byKey_(T_('法人'), '法人ID')), o = f.row.o;
  v.card = buildCaseCard_(String(o['案件番号']), '').text; v.mask = '案件カードは会社名・連絡先を載せない形です';
  return plain_({ ok: true, item: v });
}
function adminStage(caseNo, stage, reason, expectedVersion) {
  requireRole_('ADMIN');
  return withVersion_(caseNo, expectedVersion, function () {
  if (['成約', '施工完了', '報酬請求', '報酬入金'].indexOf(str_(stage, 20)) >= 0) return res_(fail_('stage_order', '「' + stage + '」への変更は、金額などを記録するボタン（成約にする・施工完了にする・報酬）から行います'));
  return res_(moveCaseStage_(str_(caseNo, 60), str_(stage, 30), reason, currentUser_()));
  });
}
function caseClosedForEdit_(st) { return STAGE_ORDER_.indexOf(st) >= STAGE_ORDER_.indexOf('成約') || st === '失注'; }
function adminQuote(caseNo, amount, date, expectedVersion) {
  requireRole_('ADMIN');
  return withVersion_(caseNo, expectedVersion, function () {
  var no = str_(caseNo, 60), now = new Date(), f = findCaseRow_(no);
  if (!f) return res_(fail_('not_found', '案件が見つかりません'));
  if (caseClosedForEdit_(String(f.row.o['営業段階']))) return res_(fail_('closed', 'この案件は成約・完了（または失注）しているため、見積は直接変えられません。直すときは「訂正」から、理由を書いて行います'));
  var up = updateCaseFields_(no, { '見積金額': amount });
  if (!up.ok) return res_(up.error === 'invalid' ? fail_('invalid', '金額は1円以上の整数で入れてください（数字だけ）') : up);
  var d = str_(date, 20).replace(/-/g, '/'); if (d && !realDate_(d)) return res_(fail_('invalid', '日付が不正です'));
  withLock_(function () { setCaseCell_(findCaseRow_(no), '見積提出（quote_at）', d || dayStr_(now)); });
  advanceCaseStage_(no, '見積提出', currentUser_(), '見積を記録');
  logHistory_('案件', no, '見積金額', f.row.o['見積金額'], yen_(amount), '見積を記録', now);
  return res_({ ok: true });
  });
}
/** 成約：記録済みの見積（見積提出の段階）が必要。成約金額が見積と違うときは理由が必須（履歴に残る） */
function adminWon(caseNo, amount, date, reason, expectedVersion) {
  requireRole_('ADMIN');
  return withVersion_(caseNo, expectedVersion, function () {
  var no = str_(caseNo, 60), now = new Date(), f = findCaseRow_(no);
  if (!f) return res_(fail_('not_found', '案件が見つかりません'));
  var holdW = caseHoldReason_(f.row.o); if (holdW) return res_(fail_('case_hold', holdW));
  var st = String(f.row.o['営業段階']), quote = yen_(f.row.o['見積金額']);
  if (STAGE_ORDER_.indexOf(st) >= STAGE_ORDER_.indexOf('成約') || st === '失注') return res_(fail_('closed', '成約・完了済み（または失注）の案件は、成約を直接やり直せません。直すときは「訂正」から、理由を書いて行います'));
  if (quote === null) return res_(fail_('quote_required', '先に見積を記録してください（成約は、記録した見積に対して行います）'));
  if (st !== '見積提出') return res_(fail_('stage_order', '見積を記録した（見積提出）あとに、成約にできます。いまの段階：' + st));
  var amt = yen_(amount);
  if (amt === null) return res_(fail_('invalid', '成約金額は1円以上の整数で入れてください（数字だけ・税抜）'));
  var why = str_(reason, 200).trim();
  if (amt !== quote && why.length < 4) return res_(fail_('reason_required', '成約金額（' + amt + '円）が見積（' + quote + '円）と違います。理由を書いてください'));
  var d = str_(date, 20).replace(/-/g, '/') || dayStr_(now);
  if (!realDate_(d)) return res_(fail_('invalid', '成約日が不正です'));
  var up = updateCaseFields_(no, { '成約金額': amt, '成約': true });
  if (!up.ok) return res_(up);
  withLock_(function () { setCaseCell_(findCaseRow_(no), '発注（ordered_at）', d); });
  var mv = moveCaseStage_(no, '成約', '成約を記録', currentUser_());
  if (!mv.ok) return res_(mv);
  closePartnerCase_(no, P_CLOSE_AT_WON_ ? '終了' : '成約済み');                // 既定は「成約済み」（閉じない）：パートナーの画面は見積・可否のボタンを隠し、施工の連絡だけ受ける。台帳側も見積などは受け付けない
  logHistory_('案件', no, '成約金額', f.row.o['成約金額'], amt, '成約を記録（成約日 ' + d + '・見積 ' + quote + '円' + (amt !== quote ? '・差異の理由：' + why : '') + '）', now);
  return res_({ ok: true });
  });
}
function adminLost(caseNo, reason, expectedVersion) {
  requireRole_('ADMIN');
  return withVersion_(caseNo, expectedVersion, function () {
  var no = str_(caseNo, 60), r = moveCaseStage_(no, '失注', str_(reason, 300).trim() || '', currentUser_());
  if (!str_(reason, 300).trim()) return res_(fail_('invalid', '失注の理由を入れてください'));
  if (r.ok && !r.unchanged) closePartnerCase_(no, '失注');
  return res_(r);
  });
}
function adminCompleted(caseNo, date, expectedVersion) {
  requireRole_('ADMIN');
  return withVersion_(caseNo, expectedVersion, function () {
  var no = str_(caseNo, 60), f = findCaseRow_(no);
  if (!f) return res_(fail_('not_found', '案件が見つかりません'));
  if (String(f.row.o['営業段階']) !== '成約' || yen_(f.row.o['成約金額']) === null || !truthy_(f.row.o['成約'])) return res_(fail_('contract_required', '施工完了にできるのは、成約（成約金額あり）の案件だけです'));
  var d = str_(date, 20).replace(/-/g, '/') || dayStr_(new Date());
  if (!realDate_(d)) return res_(fail_('invalid', '日付が不正です'));
  withLock_(function () { setCaseCell_(findCaseRow_(no), '完了（completed_at）', d); });
  var r = moveCaseStage_(no, '施工完了', '施工の完了を確認', currentUser_());
  if (r.ok) closePartnerCase_(no, '完了');
  return res_(r);
  });
}
/** 訂正：成約・完了した案件の見積・成約金額・日付・段階を直す唯一の入口。理由が必須（履歴に残る） */
function adminCorrect(caseNo, field, newValue, reason, expectedVersion) { requireRole_('ADMIN'); return withVersion_(caseNo, expectedVersion, function () { var r = correctCase_(str_(caseNo, 60), str_(field, 20), newValue, reason, new Date()); if (r.ok && field === '営業段階' && str_(newValue, 20) === '失注') closePartnerCase_(str_(caseNo, 60), '失注'); return res_(r); }); }
function adminImportMeetingReport(companyId, text) {
  requireRole_('ADMIN');
  var r = importMeetingReport_(str_(text, 20000), str_(companyId, 20), { now: new Date() });
  if (r.ok) logHistory_('商談報告', String(r.id), '取込', '', '結果：' + r.result, '商談報告を取り込み', new Date());
  return res_(r);
}
function adminMeetingTemplate() { requireRole_('ADMIN'); return { ok: true, text: meetingReportTemplate_() }; }
function adminMetrics() { requireRole_('ADMIN'); return plain_({ ok: true, metrics: outreachMetrics_({}, new Date()) }); }

// ---- 施工パートナー連携 ----
function adminPartnerStatus() { requireRole_('ADMIN'); return plain_(Object.assign({ ok: true }, partnerStatus_())); }
function adminAssign(caseNo, partnerId, deadline, siteVisit, memo, expectedVersion, work) { requireRole_('ADMIN'); return withVersion_(caseNo, expectedVersion, function () { return res_(assignCaseToPartner_(str_(caseNo, 60), { partnerId: partnerId, deadline: deadline, siteVisit: siteVisit, memo: memo, work: work }, new Date())); }); }
function adminPullPartner() { requireRole_('ADMIN'); return res_(pullPartnerResponses_(new Date())); }
function adminInstallTriggers() { requireRole_('ADMIN'); installPartnerPullTrigger_(); try { installOutreachSyncTrigger(); } catch (e) { /* メニュー専用の呼び出しは対象外 */ } return { ok: true }; }

// ---- 報酬 ----
function adminFees() {
  requireRole_('ADMIN');
  var cases_ = T_('案件'), fees = T_('報酬台帳').map(function (r) {
    var v = feeView_(r);
    if (v.recalc) { var cs = cases_.filter(function (x) { return String(x.o['案件番号']) === v.caseNo; })[0], na = cs ? yen_(cs.o['成約金額']) : null, c = na === null ? null : calcFee_(na, r.o['報酬率'], prop_('FEE_ROUNDING', 'floor'), prop_('TAX_RATE', '0.10')); v.newAmount = na; v.newTotal = c && c.ok ? c.total : null; }
    return v;
  }), sum = { '未請求': 0, '請求済': 0, '入金済': 0, '差異あり': 0, '取消': 0 }, amt = { '未請求': 0, '請求済': 0, '入金済': 0, '差異あり': 0 };
  fees.forEach(function (f) { sum[f.state] = (sum[f.state] || 0) + 1; if (amt[f.state] !== undefined) amt[f.state] += Number(f.total) || 0; });
  var rateSet = !!String(prop_('FEE_RATE', '')).trim();
  var ready = T_('案件').filter(function (r) { return ['施工完了', '報酬請求'].indexOf(String(r.o['営業段階'])) >= 0 && yen_(r.o['成約金額']) !== null && !fees.some(function (f) { return f.caseNo === String(r.o['案件番号']) && f.state !== '取消'; }); }).map(function (r) { return { no: String(r.o['案件番号']), amount: Number(r.o['成約金額']), stage: String(r.o['営業段階']) }; });
  return plain_({ ok: true, items: fees.reverse(), counts: sum, amounts: amt, feeRateSet: rateSet, feeRateNote: rateSet ? '' : '報酬率未設定（初期設定で決めてください）', rate: rateSet ? String(prop_('FEE_RATE', '')) : '', ready: ready });
}
function adminFeeCreate(caseNo, memo) {
  requireRole_('ADMIN');
  var no = str_(caseNo, 60), now = new Date();
  if (!String(prop_('FEE_RATE', '')).trim()) return res_(fail_('rate', '報酬率未設定（初期設定で決めてください）'));
  var f = findCaseRow_(no);
  if (!f) return res_(fail_('not_found', '案件が見つかりません'));
  if (['施工完了', '報酬請求'].indexOf(String(f.row.o['営業段階'])) < 0 || !truthy_(f.row.o['成約']) || yen_(f.row.o['成約金額']) === null || !String(f.row.o['完了（completed_at）'] || '').trim()) return res_(fail_('completion_required', '報酬は、成約（成約金額あり）かつ施工完了の案件にだけ作れます'));
  var r = createFeeForCase_(no, { '根拠': '管理画面から作成（案件の成約金額）', 'メモ': str_(memo, 200), '成約日': dayOrBlank_(f.row.o['発注（ordered_at）']) }, now);
  if (!r.ok) return res_(r.error === '報酬率未確定' ? fail_('rate', '報酬率未設定（初期設定で決めてください）') : fail_('failed', typeof r.error === 'string' ? r.error : '作成できません'));
  logHistory_('報酬台帳', r.id, '作成', '', '案件 ' + no + '・税込 ' + r.total + '円', '報酬を作成', now);
  return res_(r);
}
function adminFeeInvoice(feeId, invoiceDate, dueDate) {
  requireRole_('ADMIN');
  var id = str_(feeId, 20), now = new Date(), inv = str_(invoiceDate, 20).replace(/-/g, '/') || dayStr_(now), due = str_(dueDate, 20).replace(/-/g, '/');
  if (!realDate_(inv) || (due && !realDate_(due))) return res_(fail_('invalid', '日付は実在する日付で入れてください'));
  var r = markFeeInvoiced_(id, inv, due);
  if (r.ok) { var f = findFeeRow_(id); if (f) advanceCaseStage_(String(f.row.o['案件ID']), '報酬請求', currentUser_(), '報酬を請求済に'); logHistory_('報酬台帳', id, '状態', '未請求', '請求済', '請求日 ' + inv + (due ? '・入金予定日 ' + due : ''), now); }
  return res_(r.ok ? r : (r.error === 'invalid' ? fail_('invalid', '日付が不正です') : fail_('failed', r.error === 'already_paid' ? '入金済のため変えられません' : r.error === 'cancelled' ? '取消済みです' : String(r.error))));
}
function adminFeePay(feeId, paidDate, amount) {
  requireRole_('ADMIN');
  var id = str_(feeId, 20), now = new Date(), d = str_(paidDate, 20).replace(/-/g, '/') || dayStr_(now);
  if (!realDate_(d)) return res_(fail_('invalid', '入金日が不正です'));
  var r = recordPayment_(id, d, amount);
  if (!r.ok) return res_(fail_('invalid', r.error === 'cancelled' ? '取消済みの報酬には記録できません' : String(r.error).indexOf('金額') >= 0 ? '入金額は1円以上の整数で入れてください' : String(r.error)));
  var f = findFeeRow_(id);
  if (f && r.status === '入金済') advanceCaseStage_(String(f.row.o['案件ID']), '報酬入金', currentUser_(), '報酬の入金を確認');
  logHistory_('報酬台帳', id, '入金', '', r.status + '（差異 ' + r.diff + '円）', '入金日 ' + d, now);
  return res_(r);
}
/** 要再計算の報酬：成約金額の訂正に合わせて、差額の調整を記録する（理由が必須）。報酬カードを新しい金額にして、入金済みなら差異（入金額との差）を出す。履歴に残す */
function adminFeeAdjust(feeId, reason) {
  requireRole_('ADMIN');
  return res_(adjustFee_(str_(feeId, 20), reason, new Date()));
}
// ---- Phase 5：確認タスク・個人物件・パートナー候補・送付の前提条件 ----
function adminConfirmNoTerms(companyId) { requireRole_('ADMIN'); return res_(confirmNoTerms_(str_(companyId, 20), new Date())); }
function adminTaskDone(taskId) { requireRole_('ADMIN'); return res_(completeTask_(str_(taskId, 20), new Date())); }
function adminSetCaseIndividual(caseNo, flag) { requireRole_('ADMIN'); return res_(setCaseIndividual_(str_(caseNo, 60), flag === true || flag === 'true', new Date())); }
function adminSetCaseCheck(caseNo, key, flag) { requireRole_('ADMIN'); return res_(setCaseCheck_(str_(caseNo, 60), str_(key, 40), flag === true || flag === 'true', new Date())); }
function adminImportPartnerCandidates(csvText) { requireRole_('ADMIN'); return res_(importPartnerCandidates_(str_(csvText, LEAD_MAX_CSV + 1), new Date())); }
function adminPartnerCandidates() {
  requireRole_('ADMIN');
  return plain_({ ok: true, items: candidateRows_().map(function (r) { return { id: String(r.o['候補ID']), name: String(r.o['会社名']), trade: String(r.o['工種']), city: String(r.o['市町']), source: String(r.o['出所']), state: String(r.o['状態']), evidenceUrl: String(r.o['根拠URL']), evidenceNote: String(r.o['根拠メモ']) }; }), states: CANDIDATE_STATES });
}
function adminSendPrereqs() { requireRole_('ADMIN'); return plain_(Object.assign({ ok: true }, sendPrereqState_(new Date()))); }
function adminSetSendPrereq(key, checked, date) { requireRole_('ADMIN'); return res_(setSendPrereq_(str_(key, 20), checked === true || checked === 'true', date, new Date())); }
function adminFeeCancel(feeId, reason) {
  requireRole_('ADMIN');
  var r = cancelFee_(str_(feeId, 20), reason);
  if (r.ok) logHistory_('報酬台帳', str_(feeId, 20), '状態', '', '取消', str_(reason, 200), new Date());
  return res_(r.ok ? r : fail_('failed', r.error === 'invalid' ? '取消の理由を入れてください' : r.error === 'already_paid' ? '入金済は取り消せません（返金などは人が判断）' : String(r.error)));
}

// ---- 夜間処理・取り込み ----
function adminNight() {
  requireRole_('ADMIN');
  var v = nightView_(new Date());
  var failed = v.steps.filter(function (s) { return s.tone === 'bad'; }).map(function (s) { return s.name; });
  v.tell = v.tone === 'ok' ? '' : '夜間処理（候補の取り込み）が「' + v.label + '」です。' + (failed.length ? '失敗したステップ：' + failed.join('、') + '。' : '') + '最終確認：' + (v.finished || '記録なし') + '。確認をお願いします。';
  return plain_({ ok: true, night: v });
}
function adminImportLeadsCsv(csvText) { requireRole_('ADMIN'); var r = importLeadsFromCsv_(str_(csvText, LEAD_MAX_CSV + 1), { allowTest: false }, new Date()); return res_(r); }
function adminImportScores(csvText) { requireRole_('ADMIN'); return res_(importProspectScores_(csvText, new Date())); }
function adminImportAudits(jsonText) { requireRole_('ADMIN'); return res_(importMessageAudits_(jsonText, new Date())); }

// ---- 初期設定 ----
function adminSetupState() {
  requireRole_('ADMIN');
  var items = setupItems_(), bl = plainBlockers_();
  return plain_({ ok: true, items: items, blockers: bl, identityCheck: { email: adminAccess_().email, note: '個人のGmailでも、ログイン中のメールを取得できるかは、実機での確認が必要です。この画面が開けていれば、管理者側では取得できています。パートナー側はパートナー画面で確認します。' }, partnerSheets: partnerSheetList_(), sendPrereqs: sendPrereqState_(new Date()).items, defaults: { daily: prop_('OUTREACH_DAILY_CAP', '5'), dedupe: prop_('OUTREACH_DEDUPE_DAYS', '90') } });
}
/** 登録済みのパートナー用シート：名前・メール・シートIDの末尾（IDそのものは出さない） */
function partnerSheetList_() {
  var m = {}, names = {};
  try { m = JSON.parse(String(prop_('PARTNER_SHEETS', '{}'))) || {}; } catch (e) { m = {}; }
  try { names = JSON.parse(String(prop_('PARTNER_SHEET_NAMES', '{}'))) || {}; } catch (e2) { names = {}; }
  return Object.keys(m).map(function (e) { return { email: e, name: String(names[e] || ''), idTail: String(m[e]).slice(-6) }; });
}
function adminPartnerSheets() { requireRole_('ADMIN'); return plain_({ ok: true, items: partnerSheetList_() }); }
/** パートナー用シートを1社分登録する（名前・メール・シートのURLまたはID）。内部では {"メール":"シートID"} の形で保存する */
function adminAddPartnerSheet(name, partnerMail, sheetUrlOrId) {
  requireRole_('ADMIN');
  var nm = str_(name, 60).trim(), em = str_(partnerMail, 120).trim().toLowerCase(), raw = str_(sheetUrlOrId, 300).trim();
  var um = /\/spreadsheets\/d\/([A-Za-z0-9_\-]{10,100})/.exec(raw), id = um ? um[1] : raw;
  if (!nm) return res_(fail_('invalid', 'パートナー名を入れてください'));
  if (!emailOf_(em) || emailOf_(em) !== em) return res_(fail_('invalid', 'メールアドレスの形式が違います'));
  if (!/^[A-Za-z0-9_\-]{10,100}$/.test(id)) return res_(fail_('invalid', 'シートのURL（またはID）の形式が違います。スプレッドシートを開いたときのURLを貼ってください'));
  var m = {}, names = {};
  try { m = JSON.parse(String(prop_('PARTNER_SHEETS', '{}'))) || {}; } catch (e) { m = {}; }
  try { names = JSON.parse(String(prop_('PARTNER_SHEET_NAMES', '{}'))) || {}; } catch (e2) { names = {}; }
  var dup = Object.keys(m).filter(function (k) { return k !== em && String(m[k]) === id; })[0];
  if (dup) return res_(fail_('duplicate_sheet', 'このシートは、すでに別のパートナー（' + (names[dup] || dup) + '）に登録されています。パートナーごとに別のシートにしてください'));
  m[em] = id; names[em] = nm;
  var r = saveSetting_('PARTNER_SHEETS', JSON.stringify(m), new Date()); if (!r.ok) return res_(r);
  props_().setProperty('PARTNER_SHEET_NAMES', JSON.stringify(names));
  return { ok: true, items: partnerSheetList_() };
}
function adminRemovePartnerSheet(partnerMail) {
  requireRole_('ADMIN');
  var em = str_(partnerMail, 120).trim().toLowerCase(), m = {}, names = {};
  try { m = JSON.parse(String(prop_('PARTNER_SHEETS', '{}'))) || {}; } catch (e) { m = {}; }
  try { names = JSON.parse(String(prop_('PARTNER_SHEET_NAMES', '{}'))) || {}; } catch (e2) { names = {}; }
  if (!m[em]) return res_(fail_('not_found', '登録がありません'));
  delete m[em]; delete names[em];
  var r = saveSetting_('PARTNER_SHEETS', JSON.stringify(m), new Date()); if (!r.ok && Object.keys(m).length) return res_(r);
  if (!Object.keys(m).length) { props_().deleteProperty('PARTNER_SHEETS'); logHistory_('設定', 'PARTNER_SHEETS', 'PARTNER_SHEETS', '', '空にした', 'パートナー用シートの登録をすべて外した', new Date()); }
  props_().setProperty('PARTNER_SHEET_NAMES', JSON.stringify(names));
  return { ok: true, items: partnerSheetList_() };
}
function adminSaveSetting(key, value) { requireRole_('ADMIN'); return res_(saveSetting_(str_(key, 60), value, new Date())); }
/** 運営者情報（署名）を3つの欄から組み立てて保存する */
function adminSaveSender(company, owner, contact) {
  requireRole_('ADMIN');
  var c = str_(company, 80).trim(), o = str_(owner, 60).trim(), t = str_(contact, 160).trim();
  if (!c || !o || !t) return res_(fail_('invalid', '社名・運営者・連絡先をすべて入れてください'));
  return res_(saveSetting_('SENDER_BLOCK', '――――――――\n' + c + '\n運営者：' + o + '\n連絡先：' + t, new Date()));
}
function adminSaveFee(rate, tax, rounding) {
  requireRole_('ADMIN');
  var a = saveSetting_('FEE_RATE', rate, new Date()); if (!a.ok) return res_(a);
  var b = saveSetting_('TAX_RATE', tax, new Date()); if (!b.ok) return res_(b);
  return res_(saveSetting_('FEE_ROUNDING', rounding, new Date()));
}
/** 新しい合言葉を作る。値を返すのはこの1回だけ（以後は末尾4文字だけ表示） */
function adminGenerateImportToken() {
  requireRole_('ADMIN');
  var t = (Utilities.getUuid() + Utilities.getUuid() + Utilities.getUuid()).replace(/-/g, '').slice(0, 48);     // UUID v4（乱数）から作る
  props_().setProperty('LEAD_IMPORT_TOKEN', t);
  logHistory_('設定', 'LEAD_IMPORT_TOKEN', 'LEAD_IMPORT_TOKEN', '', '変更した', '新しい合言葉を作成（値は履歴に残しません）', new Date());
  return { ok: true, token: t, note: 'この画面を閉じると二度と表示されません。夜間バッチ側と、公開受付プロジェクトの LEAD_IMPORT_TOKEN に同じ値を設定してください' };
}
function adminTestDraft() {
  requireRole_('ADMIN');
  if (typeof GmailApp === 'undefined') return res_(fail_('gmail', 'Gmail が使えません'));
  try {
    var d = GmailApp.createDraft(adminAccess_().email, '【テスト】下書きの確認（自動で削除します）', 'これは権限確認用のテストです。送信されません。'); d.deleteDraft();
  } catch (e) { return res_(fail_('gmail', 'テスト下書きを作れませんでした。Gmailの権限を許可したか確認してください')); }
  return res_(saveSetting_('GMAIL_SCOPE_CONFIRMED', true, new Date()));
}
function adminTestNotify() {
  requireRole_('ADMIN');
  var to = str_(prop_('NOTIFY_EMAIL', ''), 200).split(',')[0];
  if (!to) return res_(fail_('invalid', '通知先が未設定です'));
  try { MailApp.sendEmail({ to: adminAccess_().email, subject: '【テスト】通知の確認', body: 'これはテスト通知です（自分宛て）。' }); } catch (e) { return res_(fail_('mail', 'テスト通知を送れませんでした')); }
  return { ok: true };
}
function adminCheckLp(url) {
  requireRole_('ADMIN');
  var u = str_(url, 200).trim().replace(/\/+$/, '');
  if (!httpsUrl_(u) || /[?#]/.test(u)) return res_(fail_('invalid', 'https:// から始まるURL（?や#なし）を入れてください'));
  if (isDemoHost_(u)) return res_(fail_('demo_host', 'これはデモ用のURLです。本番のURLを入れてください'));
  if (typeof UrlFetchApp === 'undefined') return res_(fail_('no_fetch', 'この環境ではURLを確認できません'));
  var code; try { code = UrlFetchApp.fetch(u, { muteHttpExceptions: true, followRedirects: true }).getResponseCode(); } catch (e) { return res_(fail_('unreachable', 'URLに接続できませんでした')); }
  if (code < 200 || code >= 400) return res_(fail_('unreachable', 'URLを開けませんでした（応答 ' + code + '）'));
  saveSetting_('LP_BASE_URL', u, new Date()); saveSetting_('PRODUCTION_LP_OK', true, new Date());
  return { ok: true };
}
function adminHistory(limit) {
  requireRole_('ADMIN');
  var rows = T_(HISTORY_SHEET).slice(-Math.min(Math.max(Number(limit) || 30, 1), 100)).reverse().map(function (r) { return { at: jpDate_(r.o['日時']), sheet: String(r.o['対象シート']), id: String(r.o['対象ID']), field: String(r.o['項目']), before: String(r.o['変更前']), after: String(r.o['変更後']), who: String(r.o['変更者']), reason: String(r.o['理由']) }; });
  return plain_({ ok: true, items: rows });
}

// ---- 文面の編集・AI・修正依頼キュー ----
/** 手で直す：新しい版（未監査）として保存。前の版の承認は無効になる */
function adminEditMessage(companyId, channel, subject, body, note) {
  requireRole_('ADMIN');
  var cid = str_(companyId, 20), ch = channelKey_(channel), now = new Date();
  if (!whoHuman_()) return res_(fail_('no_approver', '操作している人を特定できません'));
  var f = findCompanyById_(cid), cur = f && ch ? latestAudit_(cid, ch) : null;
  if (!f || !cur) return res_(fail_('not_found', '会社または文面が見つかりません'));
  if (isBlockedCo_(f.row.o)) return res_(fail_('blocked', '除外・再連絡禁止の会社の文面は直せません'));
  var sub = ch === 'phone' ? '' : str_(subject, 300).replace(/[\r\n]+/g, ' ').trim(), b = String(body === undefined || body === null ? '' : body);
  if (!b.trim() || b.length > 20000 || sub.length > 200 || (ch !== 'phone' && !sub)) return res_(fail_('invalid', '件名と本文を入れてください'));
  if (sub === String(cur.o['件名']) && b === String(cur.o['本文'])) return res_(fail_('invalid', '内容が変わっていません'));
  var problems = revisionTextProblems_(sub, b, companyFacts_(cid), '');
  if (problems.length) return res_({ ok: false, error: 'problems', message: '文面に問題があります：' + problems.join('／'), problems: problems });
  var r = saveNewVersion_(cid, ch, sub, b, '手で修正（' + currentUser_() + '）元：版' + cur.o['版'] + (str_(note, 100).trim() ? '／' + str_(note, 100).trim() : ''), now);
  logHistory_('文面監査', cid, '手で修正', '版' + cur.o['版'], '版' + r.version + '（未監査）', channelLabel_(ch), now);
  return res_(r);
}
/** 最後に合格した版に戻す：その版の文面・点数・合格を引き継いだ新しい版を作る（履歴は残す）。承認は自動ではしない（承認待ちに戻るだけ） */
function adminRestorePassed(companyId, channel) {
  requireRole_('ADMIN');
  var cid = str_(companyId, 20), ch = channelKey_(channel), now = new Date();
  var who = whoHuman_(); if (!who) return res_(fail_('no_approver', '操作している人を特定できません'));
  var f = findCompanyById_(cid), cur = f && ch ? latestAudit_(cid, ch) : null;
  if (!f || !cur) return res_(fail_('not_found', '会社または文面が見つかりません'));
  if (isBlockedCo_(f.row.o)) return res_(fail_('blocked', '除外・再連絡禁止の会社の文面は戻せません'));
  return res_(withLock_(function () {
    var al = ((auditsByCompany_().all[cid] || {})[ch] || []).filter(function (r) { return String(r.o['状態']) === '合格'; });
    al.sort(function (a, b) { return versionCmp_(b.o['版'], a.o['版']); });
    var src = al[0];
    if (!src) return fail_('no_passed', '合格した版がありません');
    if (String(cur.o['版']) === String(src.o['版'])) return fail_('already', 'いまの版が、最後に合格した版です（戻す必要はありません）');
    var ver = nextVersion_(cid, ch), o = src.o;
    var row = { '法人ID': cid, 'チャネル': ch, '版': ver, '件名': o['件名'], '本文': o['本文'], '合計点': o['合計点'], '重大欠陥': o['重大欠陥'], '指摘': o['指摘'], '状態': '合格', '承認': '', '承認者': '', '承認日時': '', '修正履歴': '版' + o['版'] + '（合格）に戻した（' + currentUser_() + '）。合格を引き継ぐ・承認は改めて必要', '取込日時': nowStr_(now), '送付保留': o['送付保留'] || '' };
    AUDIT_SCORE_KEYS.forEach(function (k) { row[k] = o[k]; });
    appendAuditVersion_(cid, ch, row);
    logHistory_('文面監査', cid, '合格版に戻す', '版' + cur.o['版'], '版' + ver + '（版' + o['版'] + 'の内容・合格）', channelLabel_(ch), now);
    return { ok: true, version: ver, from: o['版'] };
  }));
}
function adminAiRewrite(companyId, channel, instruction) { requireRole_('ADMIN'); return res_(aiRewrite_(companyId, channel, instruction, new Date())); }
function adminAiAudit(companyId, channel, version) { requireRole_('ADMIN'); return res_(aiAudit_(companyId, channel, version, new Date())); }
function adminAiUsage() { requireRole_('ADMIN'); return plain_(Object.assign({ ok: true }, aiUsage_(new Date()))); }
function adminEnqueueRevision(companyId, channel, instruction) { requireRole_('ADMIN'); return res_(enqueueRevision_(companyId, channel, instruction, new Date())); }
/** 監査だけを PC・Claude Code 方式の修正依頼キューに登録する（文面は直さず、監査の結果だけを受け取る） */
function adminEnqueueAudit(companyId, channel) { requireRole_('ADMIN'); return res_(enqueueRevision_(companyId, channel, '', new Date(), true)); }
function adminCancelRevision(requestId) { requireRole_('ADMIN'); return res_(cancelRevision_(requestId, new Date())); }
function adminRevisionQueue() {
  requireRole_('ADMIN');
  var rows = queueRows_().slice(-30).reverse().map(function (r) { return { companyName: (function () { var f = findCompanyById_(String(r.o['法人ID'])); return f ? String(f.row.o['法人名']) : ''; })(), id: String(r.o['依頼ID']), companyId: String(r.o['法人ID']), channel: String(r.o['channel']), version: r.o['対象version'], instruction: String(r.o['修正指示']), state: String(r.o['状態']), round: Number(r.o['途中回数']) || 0, resultVersion: r.o['結果version'], requestedAt: jpDate_(r.o['依頼日時']), error: String(r.o['エラー内容'] || '') }; });
  var c = { 未処理: 0, 処理中: 0, 完了: 0, エラー: 0, 取消: 0, 旧版のため破棄: 0 }; queueRows_().forEach(function (r) { if (c[String(r.o['状態'])] !== undefined) c[String(r.o['状態'])]++; });
  return plain_({ ok: true, items: rows, counts: c, tokenSet: String(prop_('QUEUE_TOKEN', '')).length >= MIN_LEAD_TOKEN });
}
function adminGenerateQueueToken() {
  requireRole_('ADMIN');
  var t = (Utilities.getUuid() + Utilities.getUuid() + Utilities.getUuid()).replace(/-/g, '').slice(0, 48);
  props_().setProperty('QUEUE_TOKEN', t);
  logHistory_('設定', 'QUEUE_TOKEN', 'QUEUE_TOKEN', '', '変更した', '修正依頼の合言葉を作成（値は履歴に残しません）', new Date());
  return { ok: true, token: t, note: 'この画面を閉じると二度と表示されません。PC側の設定と、公開受付プロジェクトの QUEUE_TOKEN に同じ値を設定してください' };
}
function adminSaveApiKey(key) {
  requireRole_('ADMIN');
  var k = str_(key, 300).trim();
  if (!/^sk-ant-[A-Za-z0-9_\-]{20,250}$/.test(k)) return res_(fail_('invalid', 'APIキーの形式が違います（sk-ant- から始まる文字列）'));
  props_().setProperty('ANTHROPIC_API_KEY', k);
  logHistory_('設定', 'ANTHROPIC_API_KEY', 'ANTHROPIC_API_KEY', '', '変更した', 'AIのAPIキーを登録（値は履歴に残しません・画面にも表示しません）', new Date());
  return { ok: true };
}
