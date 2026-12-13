/**
 * 文面の監査・版管理・修正依頼キュー（公開受付プロジェクトと管理プロジェクトの両方に入れる共通部分）。AIの呼び出し・APIキーは一切含まない。
 *  - 文面は（法人ID・チャネル・版）で管理する。文面を直す（手・AI・キュー）と必ず新しい版になり、前の版の承認は無効（要再監査）になる
 *  - 会社の情報（チャネル・根拠・受付条件・ゲート）が変わると、その会社の承認は「要再確認」になる
 *  - 修正依頼キュー：画面で依頼を登録 → オーナーのPCで処理（Claude Code）→ queue_export／queue_import（QUEUE_TOKEN で認証）
 */
var AUDIT_RUBRIC = [['個別最適化', 20], ['相手企業のメリット', 20], ['事実・根拠の正確性', 15], ['信頼感・自然さ', 15], ['押し売り感の少なさ', 10], ['返信・相談のしやすさ', 10], ['簡潔さ', 10]];
var AUDIT_RUBRIC_VERSION = 'rubric-v1', AUDIT_PASS_SCORE = 85;
var QUEUE_MAX_EXPORT = 20, QUEUE_MAX_BYTES = 400000;

/** 履歴に1行残す（ロックを取って書く）。画面経由のすべての変更はこれで 判断履歴 に残す */
function logHistory_(sheetName, targetId, field, before, after, reason, now) {
  return withLock_(function () { return recordHistory_(sheetName, targetId, field, before, after, currentUser_(), reason, now || new Date()); });
}
function whoHuman_() { var w = currentUser_(); return !isHumanName_(w) || w === '（不明）' ? '' : w; }
// 共通の小さな部品
function num_(v) { var n = typeof v === 'number' ? v : Number(String(v === undefined || v === null ? '' : v).replace(/[,\s]/g, '').replace(/点$/, '')); return isFinite(n) && String(v === undefined || v === null ? '' : v).trim() !== '' ? n : null; }
function httpsUrl_(v, max) {
  var s = str_(v, max || 300).trim();
  return /^https:\/\/[^\s"'<>\\]+$/i.test(s) && !/[\u0000-\u001f]/.test(s) ? s : '';
}
function channelKey_(v) {
  var s = String(v || '').trim().toLowerCase();
  if (/^(email|mail|メール|email_ok)$/.test(s)) return 'email';
  if (/^(form|フォーム|form_ok)$/.test(s)) return 'form';
  if (/^(phone|電話|phone_first|phone_ok|tel)$/.test(s)) return 'phone';
  return '';
}
function channelCode_(key) { return { email: 'EMAIL_OK', form: 'FORM_OK', phone: 'PHONE_FIRST' }[key] || ''; }
function channelLabel_(key) { return { email: 'メール', form: 'フォーム', phone: '電話' }[key] || ''; }
function versionCmp_(a, b) {
  var x = Number(a), y = Number(b);
  if (isFinite(x) && isFinite(y)) return x - y;
  return String(a) < String(b) ? -1 : String(a) > String(b) ? 1 : 0;
}

// ---------------------------------------------------------------------
// 営業先評価・文面監査の読み出し
// ---------------------------------------------------------------------
/** 会社ごとの最新の評価（取り込みの最後の行）。{法人ID: row.o} */
function latestEvals_() {
  var out = {};
  ((readTable_(PROSPECT_SHEET) || { rows: [] }).rows).forEach(function (r) { out[String(r.o['法人ID'])] = r.o; });
  return out;
}
/** 会社×チャネルごとの最新版の監査。{法人ID: {email:{o,n}, form:…, phone:…}}。履歴は all */
function auditsByCompany_() {
  var out = {}, all = {};
  ((readTable_(AUDIT_SHEET) || { rows: [] }).rows).forEach(function (r) {
    var cid = String(r.o['法人ID']), ch = String(r.o['チャネル']);
    (all[cid] = all[cid] || {})[ch] = (all[cid][ch] || []).concat([r]);
    out[cid] = out[cid] || {};
    var cur = out[cid][ch];
    if (!cur || versionCmp_(r.o['版'], cur.o['版']) >= 0) out[cid][ch] = r;
  });
  return { latest: out, all: all };
}
function latestAudit_(cid, ch) { var a = auditsByCompany_().latest[cid]; return a && a[ch] ? a[ch] : null; }

/**
 * 取り込みの法人ID（CSV・JSON の値）から、法人シートの法人IDを引く。取込IDの対応（営業先評価の「取込ID」列）を先に見る。
 * 対応が無いときだけ、同じIDの実在の法人に当てる（名前が分かるときは、名前が一致する場合だけ。別の会社のIDに誤って結びつけない）。無ければ ''
 */
function resolveCompanyId_(importId, name) {
  var id = str_(importId, 40).trim();
  if (!id) return '';
  var hit = '';
  ((readTable_(PROSPECT_SHEET) || { rows: [] }).rows).forEach(function (r) { if (String(r.o['取込ID']) === id && r.o['法人ID']) hit = String(r.o['法人ID']); });
  if (hit) return hit;
  var f = findCompanyById_(id);
  if (!f) return '';
  if (name && normalizeCompanyName_(str_(name, 200)) !== normalizeCompanyName_(String(f.row.o['法人名'] || ''))) return '';
  return id;
}

function companyFacts_(cid) {
  var f = findCompanyById_(cid), ev = latestEvals_()[cid] || {}, c = f ? f.row.o : {};
  var caps = capRows_().filter(function (r) { return r['区分'] === '工種' && r['状態'] === '確認済み'; }).map(function (r) { return String(r['項目']); });
  var facts = String(ev['確認済み事実'] || '');
  return { name: String(c['法人名'] || ''), kind: String(c['業種区分'] || ''), city: String(c['所在地(市町)'] || ''), facts: facts, guess: String(ev['推測'] || ''), unknowns: String(ev['未確定事項'] || ''), evidenceUrl: String(ev['根拠URL'] || ''), hypothesis: String(ev['需要仮説'] || ''), trades: caps };
}

/** 「」の中の引用が、確認済みの事実・会社名・依頼文のどれかに含まれているか。含まれない引用の一覧を返す */
function badQuotes_(text, fa, instruction) {
  var hay = nfkc_(fa.facts + '\n' + fa.name + '\n' + (instruction || '')), bad = [], re = /「([^「」]{1,200})」|“([^”]{1,200})”/g, m;
  while ((m = re.exec(String(text)))) { var q = nfkc_(m[1] || m[2]).trim(); if (q && hay.indexOf(q) < 0) bad.push(q); }
  return bad;
}

function revisionTextProblems_(subject, body, fa, instruction) {
  var p = outreachTextProblems_(subject, body, { optOut: false, lpPath: '/x/' }).filter(function (x) { return x.indexOf('運営者情報') < 0 && x.indexOf('プレースホルダ') < 0; });
  if (/\{(?!LP_URL\})[^{}\n]{0,40}\}|【要[^】]*】|【署名】/.test(String(body))) p.push('未置換のプレースホルダが残っています');
  badQuotes_(subject + '\n' + body, fa, instruction).forEach(function (q) { p.push('確認済みの事実にない引用：「' + q + '」'); });
  return p;
}

function nextVersion_(cid, ch) {
  var al = (auditsByCompany_().all[cid] || {})[ch] || [], max = 0;
  al.forEach(function (r) { var n = Number(r.o['版']); if (isFinite(n) && n > max) max = n; });
  return Math.floor(max) + 1;
}


// ---------------------------------------------------------------------
// 文面監査の行の書き込み（版管理）
// ---------------------------------------------------------------------
/** 新しい版を1行足す。同じ会社・チャネルの、より低い最新版が承認済みだったら「要再監査」にする（文面が変わったので承認は無効） */
function appendAuditVersion_(cid, ch, row) {
  return withLock_(function () {
    var t = mustTable_(AUDIT_SHEET), prev = null;
    t.rows.forEach(function (r) { if (String(r.o['法人ID']) === cid && String(r.o['チャネル']) === ch && (!prev || versionCmp_(r.o['版'], prev.o['版']) >= 0)) prev = r; });
    var invalidated = false;
    if (prev && versionCmp_(row['版'], prev.o['版']) > 0) {
      if (String(prev.o['承認']) === '承認済み') {
        setCellByName_(t.sheet, t.headers, prev.n, '承認', '要再監査'); invalidated = true;
        setCellByName_(t.sheet, t.headers, prev.n, '修正履歴', cellFor_('修正履歴', (String(prev.o['修正履歴'] || '') ? String(prev.o['修正履歴']) + '／' : '') + '版' + row['版'] + ' が作られたため、この版の承認は無効（要再監査）'));
        recordHistory_('文面監査', cid, '承認の無効化', '版' + prev.o['版'] + ' 承認済み', '要再監査', currentUser_(), channelLabel_(ch) + '：文面が変わったため（新しい版 ' + row['版'] + '）', new Date());
      }
    }
    row['監査ID'] = nextSeqId_('U', 5); appendObj_(t.sheet, t.headers, row);
    return { id: row['監査ID'], invalidated: invalidated };
  });
}
/** 監査の結果の部分（点数・指摘・状態）を検証して整える。text＝{subject, body} は機械点検（禁止語・引用）に使う。返値 {ok, fields} か {ok:false, reason} */
function auditFields_(it, subject, body, cid) {
  var total = num_(it.score_total);
  if (total === null || total < 0 || total > 100) return { ok: false, reason: 'score_total は0〜100' };
  var sc = it.scores && typeof it.scores === 'object' && !Array.isArray(it.scores) ? it.scores : {}, scoreVals = {};
  for (var k = 0; k < AUDIT_SCORE_KEYS.length; k++) {
    var key = AUDIT_SCORE_KEYS[k];
    if (sc[key] === undefined || sc[key] === null || sc[key] === '') { scoreVals[key] = ''; continue; }
    var v = num_(sc[key]);
    if (v === null || v < 0 || v > 100) return { ok: false, reason: '点数が不正：' + key };
    scoreVals[key] = v;
  }
  var findings = Array.isArray(it.findings) ? it.findings.filter(function (x) { return typeof x === 'string' && x.trim(); }).slice(0, 30).map(function (x) { return str_(x, 300).trim(); }) : [];
  var given = nfkc_(str_(it.status, 20)).trim().toLowerCase(), state = /^(合格|pass|ok)$/.test(given) ? '合格' : /^(不合格|fail|ng)$/.test(given) ? '不合格' : '';
  if (!state) return { ok: false, reason: 'status は 合格／不合格' };
  var hard = it.hard_fail === true;
  if (hard) { state = '不合格'; findings.unshift('重大欠陥あり（hard_fail）'); }
  // 機械点検（禁止語・確認済みの事実にない引用）。署名・受信拒否文はあとから足すので、その分は見ない
  var machine = revisionTextProblems_(subject, body, companyFacts_(cid), '');
  if (machine.length) { state = '不合格'; machine.forEach(function (p) { findings.push('機械点検：' + p); }); }
  return { ok: true, fields: { total: total, scores: scoreVals, findings: findings, state: state, hard: hard } };
}
/** 既存の版の行に、監査の結果を書く。不合格になった版の承認は取り消す */
function applyAuditToRow_(a, f, note) {
  var wasApproved = String(a.o['承認']) === '承認済み';
  withLock_(function () {
    var t = mustTable_(AUDIT_SHEET), n = a.n;
    setCellByName_(t.sheet, t.headers, n, '合計点', f.total);
    AUDIT_SCORE_KEYS.forEach(function (k) { setCellByName_(t.sheet, t.headers, n, k, f.scores[k] === undefined ? '' : f.scores[k]); });
    setCellByName_(t.sheet, t.headers, n, '重大欠陥', f.hard ? 'TRUE' : ''); setCellByName_(t.sheet, t.headers, n, '指摘', cellFor_('指摘', f.findings.join('\n')));
    setCellByName_(t.sheet, t.headers, n, '状態', f.state);
    setCellByName_(t.sheet, t.headers, n, '不合格理由', cellFor_('不合格理由', f.state === '合格' ? '' : f.failReason || '')); setCellByName_(t.sheet, t.headers, n, '対応案', f.state === '合格' ? '' : f.nextAction || '');
    if ((f.state !== '合格' && wasApproved) || (f.state === '合格' && ['保留', '要再確認'].indexOf(String(a.o['承認'])) >= 0)) { setCellByName_(t.sheet, t.headers, n, '承認', ''); setCellByName_(t.sheet, t.headers, n, '承認者', ''); setCellByName_(t.sheet, t.headers, n, '承認日時', ''); }       // 不合格になった承認は取り消す。再監査で合格した「保留」「要再確認」は、承認待ちに戻す
    setCellByName_(t.sheet, t.headers, n, '修正履歴', cellFor_('修正履歴', (String(a.o['修正履歴'] || '') ? String(a.o['修正履歴']) + '／' : '') + note + '：' + f.total + '点・' + f.state));
  });
  return { wasApproved: wasApproved };
}
/** 会社の情報（チャネル・根拠・受付条件・ゲート）が変わったとき：その会社の承認済みの文面を「要再確認」にする */
function invalidateApprovals_(cid, reason, now) {
  var al = auditsByCompany_().latest[cid] || {}, n = 0;
  withLock_(function () {
    var t = mustTable_(AUDIT_SHEET);
    Object.keys(al).forEach(function (ch) { if (String(al[ch].o['承認']) === '承認済み') { setCellByName_(t.sheet, t.headers, al[ch].n, '承認', '要再確認'); n++; } });
  });
  if (n) recordHistory_('文面監査', cid, '承認の無効化', '承認済み ' + n + '件', '要再確認', currentUser_(), reason, now || new Date());
  return n;
}
// ---------------------------------------------------------------------
// 文面監査の取り込み（JSON）。承認はしない（承認は人だけ）
// ---------------------------------------------------------------------
function importMessageAudits_(jsonText, now) {
  now = now || new Date();
  var arr;
  if (typeof jsonText !== 'string' || !jsonText.trim()) return { ok: false, error: 'empty', message: 'JSON が空です' };
  if (jsonText.length > 2000000) return { ok: false, error: 'too_large', message: 'JSON が大きすぎます' };
  try { arr = JSON.parse(jsonText); } catch (e) { return { ok: false, error: 'json', message: 'JSON として読めません' }; }
  if (!Array.isArray(arr)) return { ok: false, error: 'not_array', message: '配列（[ … ]）で渡してください' };
  if (arr.length > 1000) return { ok: false, error: 'too_many', message: '1回に取り込めるのは 1000 件までです' };
  var res = { ok: true, items: arr.length, added: 0, unchanged: 0, failed: 0, rejected: [] };
  arr.forEach(function (it, i) {
    var r = importAuditItem_(it, now);
    if (!r.ok) { if (res.rejected.length < 30) res.rejected.push({ item: i + 1, reason: r.reason }); return; }
    if (r.unchanged) res.unchanged++; else { res.added++; if (r.state === '不合格') res.failed++; }
  });
  logHistory_(AUDIT_SHEET, dayStr_(now), '取込', '', res.added + '件を追加（不合格 ' + res.failed + '・拒否 ' + res.rejected.length + '）', '文面監査の取り込み', now);
  return res;
}
function importAuditItem_(it, now) {
  if (!it || typeof it !== 'object' || Array.isArray(it)) return { ok: false, reason: '項目がオブジェクトではない' };
  var cid = resolveCompanyId_(it['法人ID']);
  if (!cid) return { ok: false, reason: '法人IDが見つからない（先に営業先評価を取り込む）' };
  var ch = channelKey_(it.channel);
  if (!ch) return { ok: false, reason: 'channel は email／form／phone' };
  var cof = findCompanyById_(cid); if (cof && partnerSideNameOfCompany_(cof.row.o)) return { ok: false, reason: '施工パートナー候補（協力会社）と同じ会社です。顧客向けの文面は取り込みません' };
  var ver = it.version;
  if (!(typeof ver === 'number' && isFinite(ver) && ver >= 0) && !(typeof ver === 'string' && /^[A-Za-z0-9._\-]{1,20}$/.test(ver))) return { ok: false, reason: 'version が不正' };
  var body = typeof it.body === 'string' ? it.body : '', subject = typeof it.subject === 'string' ? it.subject.replace(/[\r\n]+/g, ' ').trim() : '';
  if (!body.trim() || body.length > 20000) return { ok: false, reason: '本文が空、または長すぎる' };
  if (subject.length > 200) return { ok: false, reason: '件名が長すぎる' };
  if (ch !== 'phone' && !subject) return { ok: false, reason: '件名が空（メール・フォーム）' };
  var af = auditFields_(it, subject, body, cid);
  if (!af.ok) return af;
  var sb = it.send_block === undefined || it.send_block === null ? '' : (typeof it.send_block === 'string' ? str_(it.send_block, 100).trim() : null);
  if (sb === null) return { ok: false, reason: 'send_block は文字列' };
  var tcode = termsCodeOf_(it.terms_check === undefined || it.terms_check === null ? '' : it.terms_check); if (tcode === null) return { ok: false, reason: 'terms_check は OK／NO_TERMS_PAGE／RESTRICTED／FETCH_FAILED（または空）' };
  var tnote = typeof it.terms_check_note === 'string' ? str_(it.terms_check_note, 300).trim() : '';
  if (tcode === 'OK' && !tnote) return { ok: false, reason: 'terms_check=OK には、確認した内容（terms_check_note）が必要です（OK は、実際に規約ページを読んで確認したときだけ）' };
  var f = af.fields, al = auditsByCompany_().all[cid] || {}, prev = (al[ch] || []).filter(function (r) { return versionCmp_(r.o['版'], ver) === 0; })[0];
  if (prev) {
    if (String(prev.o['本文']) === body && String(prev.o['件名']) === subject) {
      if (String(prev.o['送付保留'] || '') !== sb || String(prev.o['規約確認'] || '') !== tcode || String(prev.o['規約確認メモ'] || '') !== tnote) withLock_(function () { var t = mustTable_(AUDIT_SHEET); setCellByName_(t.sheet, t.headers, prev.n, '送付保留', cellFor_('送付保留', sb)); setCellByName_(t.sheet, t.headers, prev.n, '規約確認', cellFor_('規約確認', tcode)); setCellByName_(t.sheet, t.headers, prev.n, '規約確認メモ', cellFor_('規約確認メモ', tnote)); });
        if (String(prev.o['承認']) === '承認済み' && typeof revalidateApproval_ === 'function') revalidateApproval_(cid, ch, now);       // 同じ版で規約確認などだけが変わった：条件を満たさなくなっていたら、すぐ「要再確認」にする       // 文面は同じで、送付保留だけが変わった
      return { ok: true, unchanged: true, state: String(prev.o['状態']) };
    }
    return { ok: false, reason: '同じ版（' + ver + '）に別の内容がある。版を上げて取り込む（承認済みの文面は上書きしません）' };
  }
  var row = { '法人ID': cid, 'チャネル': ch, '版': ver, '件名': subject, '本文': body, '合計点': f.total, '重大欠陥': f.hard ? 'TRUE' : '', '指摘': f.findings.join('\n'), '状態': f.state, '承認': '', '承認者': '', '承認日時': '', '修正履歴': '取り込み', '取込日時': nowStr_(now), '送付保留': sb, '規約確認': tcode, '規約確認メモ': tnote };
  AUDIT_SCORE_KEYS.forEach(function (key) { row[key] = f.scores[key]; });
  appendAuditVersion_(cid, ch, row);
  return { ok: true, state: f.state };
}
/** 手で直した文面を新しい版として保存する（状態は「未監査」。監査が済むまで承認できない） */
function saveNewVersion_(cid, ch, subject, body, note, now) {
  now = now || new Date();
  var ver = nextVersion_(cid, ch);
  var row = { '法人ID': cid, 'チャネル': ch, '版': ver, '件名': subject, '本文': body, '合計点': '', '重大欠陥': '', '指摘': '', '状態': '未監査', '承認': '', '承認者': '', '承認日時': '', '修正履歴': note, '取込日時': nowStr_(now) };
  AUDIT_SCORE_KEYS.forEach(function (k) { row[k] = ''; });
  var r = appendAuditVersion_(cid, ch, row);
  return { ok: true, version: ver, invalidated: r.invalidated };
}

// ---------------------------------------------------------------------
// 修正依頼キュー（API を使わずに、オーナーのPCの Claude Code で処理する）
// ---------------------------------------------------------------------
var QUEUE_STATES = ['未処理', '処理中', '完了', 'エラー', '取消', '旧版のため破棄'];
/** リースの期限（日時）。文字列でも時刻まで読む（cellDate_ は日付だけ） */
function leaseTime_(v) {
  if (Object.prototype.toString.call(v) === '[object Date]') return isNaN(v.getTime()) ? null : v;
  var m = /^(\d{4})\/(\d{1,2})\/(\d{1,2}) (\d{1,2}):(\d{2}):(\d{2})$/.exec(String(v || '').trim());
  return m ? new Date(Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4] - 9, +m[5], +m[6])) : null;
}
function queueRows_() { return (readTable_(QUEUE_SHEET) || { rows: [] }).rows; }
/** 画面から依頼を登録する。最新版の文面と指示だけを入れる（個人情報は入れない）。同じ版に未処理の依頼があれば重ねない */
var QUEUE_AUDIT_ONLY_ = '【監査のみ】';
function enqueueRevision_(cid, ch, instruction, now, auditOnly) {
  now = now || new Date();
  cid = str_(cid, 20); ch = channelKey_(ch);
  var who = whoHuman_();
  if (!who) return fail_('no_approver', '操作している人を特定できません');
  var f = findCompanyById_(cid);
  if (!f || !ch) return fail_('invalid', '会社またはチャネルが不正です');
  if (isBlockedCo_(f.row.o)) return fail_('blocked', '除外・再連絡禁止の会社の文面は依頼できません');
  var a = latestAudit_(cid, ch);
  if (!a) return fail_('no_message', 'もとの文面がありません');
  var ins = auditOnly ? QUEUE_AUDIT_ONLY_ + '文面は直さず、監査だけをお願いします' : str_(instruction, 500).trim();
  if (queueRows_().some(function (r) { return String(r.o['法人ID']) === cid && String(r.o['channel']) === ch && String(r.o['対象version']) === String(a.o['版']) && ['未処理', '処理中'].indexOf(String(r.o['状態'])) >= 0; })) return fail_('already', 'この版にはすでに修正依頼があります（処理が済むまで重ねて登録しません）');
  var id = withLock_(function () { var t = mustTable_(QUEUE_SHEET), rid = nextSeqId_('Q', 4); appendObj_(t.sheet, t.headers, { '依頼ID': rid, '法人ID': cid, 'channel': ch, '対象version': a.o['版'], '修正指示': ins || '（指示なし：監査と、必要なら直しをお願いします）', '監査基準': AUDIT_RUBRIC_VERSION, '状態': '未処理', '結果version': '', '依頼者': who, '依頼日時': nowStr_(now), '処理日時': '', 'エラー内容': '' }); return rid; });
  logHistory_('修正依頼', id, '登録', '', channelLabel_(ch) + ' 版' + a.o['版'], ins || '指示なし', now);
  return { ok: true, id: id };
}
function cancelRevision_(id, now) {
  id = str_(id, 20);
  var r = queueRows_().filter(function (x) { return String(x.o['依頼ID']) === id; })[0];
  if (!r) return fail_('not_found', '依頼が見つかりません');
  if (['未処理', '処理中'].indexOf(String(r.o['状態'])) < 0) return fail_('invalid', 'この依頼は取り消せません（' + r.o['状態'] + '）');
  withLock_(function () { var t = mustTable_(QUEUE_SHEET); setCellByName_(t.sheet, t.headers, r.n, '状態', '取消'); setCellByName_(t.sheet, t.headers, r.n, '処理日時', nowStr_(now || new Date())); });
  logHistory_('修正依頼', id, '状態', String(r.o['状態']), '取消', '画面から取消', now || new Date());
  return { ok: true };
}
function queueSet_(rowN, vals) { withLock_(function () { var t = mustTable_(QUEUE_SHEET); Object.keys(vals).forEach(function (k) { setCellByName_(t.sheet, t.headers, rowN, k, cellFor_(k, vals[k])); }); }); }
/** 合言葉（QUEUE_TOKEN）の確認 → レート制限の順。lead_import と同じ作り（定数時間の照合。違う呼び出しは別の枠で数える） */
function queueGate_(d, now) {
  var tok = prop_('QUEUE_TOKEN', '');
  var good = tok.length >= MIN_LEAD_TOKEN && typeof d.token === 'string' && tokenEquals_(d.token, tok);
  if (!good) {
    try { var bad = rateCheck_(now, 'queue_bad', ''); if (!bad.ok) sendBusyAlert_(bad.alert); } catch (e) { console.error(e); }
    return { ok: false, error: 'unauthorized' };
  }
  var rl = withLock_(function () { return rateCheck_(now, 'queue', ''); });
  if (!rl.ok) { sendBusyAlert_(rl.alert); return { ok: false, error: 'rate' }; }
  return null;
}
/** 期限の切れたリース（処理中）を未処理に戻す。これが「取りこぼしなし」の保証（PCが止まっても依頼は消えない） */
function sweepLeases_(now) {
  var n = 0;
  queueRows_().forEach(function (r) {
    if (String(r.o['状態']) !== '処理中') return;
    var exp = leaseTime_(r.o['lease_expires']);
    if (!exp || exp.getTime() <= now.getTime()) { queueSet_(r.n, { '状態': '未処理', 'lease_id': '', 'lease_expires': '' }); n++; }
  });
  return n;
}
/** 未処理の依頼を貸し出す（リース）。貸し出し中の依頼は、期限が切れるまで二度と渡さない（重複なし）。渡すのは文面・指示・会社の公開情報の引用だけ（連絡先などの個人情報は渡さない） */
function handleQueueExport_(d, now) {
  var denied = queueGate_(d, now);
  if (denied) return denied;
  return withLock_(function () {                                               // 貸し出しの判定と書き込みを、ひとつのロックの中で行う（同時に2台が取っても重複しない）
  var max = Math.min(Math.max(Math.floor(Number(d.max)) || QUEUE_MAX_EXPORT, 1), QUEUE_MAX_EXPORT), mins = limitFromProp_('QUEUE_LEASE_MINUTES', 30), items = [];
  sweepLeases_(now);
  queueRows_().filter(function (r) { return String(r.o['状態']) === '未処理'; }).slice(0, max).forEach(function (r) {
    var cid = String(r.o['法人ID']), ch = String(r.o['channel']), a = ((auditsByCompany_().all[cid] || {})[ch] || []).filter(function (x) { return String(x.o['版']) === String(r.o['対象version']); })[0];
    if (!a) { queueSet_(r.n, { '状態': 'エラー', '処理日時': nowStr_(now), 'エラー内容': '対象の版が見つかりません' }); return; }
    var fa = companyFacts_(cid), url = httpsUrl_(fa.evidenceUrl);
    var facts = maskPii_(fa.facts, []).split(/\n+/).map(function (x) { return x.trim(); }).filter(Boolean).slice(0, 30).map(function (q) { return { quote: str_(q, 300), url: url }; });
    var lease = Utilities.getUuid(), exp = new Date(now.getTime() + mins * 60000);
    items.push({ 依頼ID: String(r.o['依頼ID']), 法人ID: cid, channel: ch, 対象version: a.o['版'], subject: String(a.o['件名']), body: String(a.o['本文']), facts: facts, instruction: String(r.o['修正指示']), rubric_version: String(r.o['監査基準']), lease_id: lease, lease_expires: nowStr_(exp) });
    queueSet_(r.n, { '状態': '処理中', '処理日時': nowStr_(now), 'lease_id': lease, 'lease_expires': nowStr_(exp) });
  });
  return { ok: true, count: items.length, items: items };
  });
}

/** リースの確認：{row} か null（番号・lease_id が一致し、処理中で、期限内のものだけ） */
function liveLease_(d, now) {
  var id = str_(d && d['依頼ID'], 20), lease = str_(d && d.lease_id, 60), req = queueRows_().filter(function (x) { return String(x.o['依頼ID']) === id; })[0];
  if (!req || !lease || String(req.o['状態']) !== '処理中' || String(req.o['lease_id']) !== lease) return null;
  var exp = leaseTime_(req.o['lease_expires']);
  return exp && exp.getTime() > now.getTime() ? req : null;
}
/** リースを30分延ばす（lease_id が一致し、期限が切れていないときだけ） */
function handleQueueHeartbeat_(d, now) {
  var denied = queueGate_(d, now);
  if (denied) return denied;
  var req = liveLease_(d, now);
  if (!req) return { ok: false, error: 'lease' };
  var exp = nowStr_(new Date(now.getTime() + 30 * 60000));
  queueSet_(req.n, { 'lease_expires': exp });
  return { ok: true, lease_expires: exp };
}
/** 途中のラウンドの結果を保存する（（依頼ID・round）ごとに1回だけ。同じ round を重ねて送っても何も変えない）。画面には「処理中（n回目）」と出る */
function handleQueuePartial_(d, now) {
  var denied = queueGate_(d, now);
  if (denied) return denied;
  var req = liveLease_(d, now), round = Math.floor(Number(d.round));
  if (!req) return { ok: false, error: 'lease' };
  if (!isFinite(round) || round < 1 || round > 10 || !d.partial || typeof d.partial !== 'object') return { ok: false, error: 'bad_request' };
  if (round <= (Number(req.o['途中回数']) || 0)) return { ok: true, duplicate: true };
  queueSet_(req.n, { '途中回数': round, '途中結果': maskPii_(JSON.stringify(d.partial), []).slice(0, 2000) });
  recordHistory_('修正依頼', String(req.o['依頼ID']), '途中結果', '', round + '回目', '修正依頼キュー', '途中のラウンドを保存', now);
  return { ok: true, round: round };
}
/** 件数だけを返す */
function handleQueueStatus_(d, now) {
  var denied = queueGate_(d, now);
  if (denied) return denied;
  sweepLeases_(now);
  var c = { 未処理: 0, 処理中: 0, 完了: 0, エラー: 0, 取消: 0, 旧版のため破棄: 0 };
  queueRows_().forEach(function (r) { if (c[String(r.o['状態'])] !== undefined) c[String(r.o['状態'])]++; });
  return { ok: true, counts: c };
}
/**
 * 処理結果を受け取る。lease_id が一致するものだけ受け付け、同じ（依頼ID・lease_id）を2回受け取っても結果は1つ（冪等）。
 * 完了：文面（new_version）は点検（禁止語・引用・プレースホルダ）に通ったものだけを新しい版として保存し、最後の監査（audits の最後）が 合格／不合格 を決める。承認は絶対にしない。
 * 保留：リースを返して未処理に戻す（エラーにしない。利用上限に達したときなど）
 */
function handleQueueImport_(d, now) {
  var denied = queueGate_(d, now);
  if (denied) return denied;
  if (!Array.isArray(d.results) || d.results.length > QUEUE_MAX_EXPORT || JSON.stringify(d.results).length > QUEUE_MAX_BYTES) return { ok: false, error: 'bad_request' };
  return withLock_(function () {
  sweepLeases_(now);
  var res = { ok: true, done: 0, errors: 0, released: 0, duplicate: 0, rejected: 0, stale: 0 };
  d.results.forEach(function (it) {
    var id = str_(it && it['依頼ID'], 20), lease = str_(it && it.lease_id, 60), req = queueRows_().filter(function (x) { return String(x.o['依頼ID']) === id; })[0];
    if (!req || !lease || String(req.o['lease_id']) !== lease) { res.rejected++; return; }
    var st = String(req.o['状態']);
    if (st === '完了' || st === 'エラー' || st === '旧版のため破棄') { res.duplicate++; return; }                 // 同じ結果をもう一度受け取っても、何も変えない
    if (st !== '処理中') { res.rejected++; return; }
    var status = str_(it.status, 10);
    var latestNow = latestAudit_(String(req.o['法人ID']), String(req.o['channel']));
    if (status !== '保留' && (!latestNow || String(latestNow.o['版']) !== String(req.o['対象version']) || (it['対象version'] !== undefined && String(it['対象version']) !== String(req.o['対象version'])))) { queueSet_(req.n, { '状態': '旧版のため破棄', '処理日時': nowStr_(now), 'エラー内容': '文面が更新されたため結果を捨てました' }); res.stale++; res.status = 'stale'; return; }
    if (status === '保留') { queueSet_(req.n, { '状態': '未処理', 'lease_id': '', 'lease_expires': '', '処理日時': nowStr_(now) }); res.released++; return; }
    var fail = function (why) { queueSet_(req.n, { '状態': 'エラー', '処理日時': nowStr_(now), 'エラー内容': str_(why, 200) }); res.errors++; };
    if (status === 'エラー') return fail(str_(it.error, 150) || 'PC側の処理でエラー');
    if (status !== '完了') { res.rejected++; return; }
    var cid = String(req.o['法人ID']), ch = String(req.o['channel']);
    var audits = Array.isArray(it.audits) ? it.audits.filter(function (x) { return x && typeof x === 'object'; }) : [];
    if (!audits.length || audits.length > 10) return fail('監査の結果がありません');
    var cur = ((auditsByCompany_().all[cid] || {})[ch] || []).filter(function (x) { return String(x.o['版']) === String(req.o['対象version']); })[0];
    if (!cur) return fail('対象の版が見つかりません');
    var nv = it.new_version, hasText = !!nv && typeof nv === 'object' && typeof nv.body === 'string' && nv.body.trim() !== '';
    var subject = hasText ? (typeof nv.subject === 'string' ? nv.subject.replace(/[\r\n]+/g, ' ').trim() : '') : String(cur.o['件名']), body = hasText ? nv.body : String(cur.o['本文']);
    if (hasText && (body.length > 20000 || subject.length > 200 || (ch !== 'phone' && !subject))) return fail('文面の形式が不正');
    var problems = revisionTextProblems_(subject, body, companyFacts_(cid), String(req.o['修正指示']));
    if (hasText && problems.length) return fail('点検に通りません：' + problems.slice(0, 3).join('／'));
    var final = audits[audits.length - 1], af = auditFields_(final, subject, body, cid);
    if (!af.ok) return fail(af.reason);
    var fr = it.fail_reason === undefined || it.fail_reason === null ? '' : str_(it.fail_reason, 300).trim(), na = it.next_action === undefined || it.next_action === null ? '' : str_(it.next_action, 20).trim();
    if (na && QUEUE_NEXT_ACTIONS.indexOf(na) < 0) return fail('next_action が不正です');
    af.fields.failReason = fr; af.fields.nextAction = na;
    var rounds = audits.map(function (x, i) { return 'ラウンド' + (x.round || i + 1) + (x.model ? '(' + str_(x.model, 40) + ')' : '') + ':' + (num_(x.score_total) === null ? '?' : num_(x.score_total)) + '点'; }).join('→');
    var resultVer;
    if (hasText) {
      var ver = nextVersion_(cid, ch), row = { '法人ID': cid, 'チャネル': ch, '版': ver, '件名': subject, '本文': body, '合計点': af.fields.total, '重大欠陥': af.fields.hard ? 'TRUE' : '', '指摘': af.fields.findings.join('\n'), '状態': af.fields.state, '承認': '', '承認者': '', '承認日時': '', '修正履歴': '修正依頼 ' + id + '（Claude Code・' + rounds + '）元：版' + cur.o['版'] + '／指示：' + str_(req.o['修正指示'], 100), '取込日時': nowStr_(now), '不合格理由': af.fields.state === '合格' ? '' : af.fields.failReason, '対応案': af.fields.state === '合格' ? '' : af.fields.nextAction };
      AUDIT_SCORE_KEYS.forEach(function (k) { row[k] = af.fields.scores[k]; });
      appendAuditVersion_(cid, ch, row); resultVer = ver;
    } else { applyAuditToRow_(cur, af.fields, '修正依頼 ' + id + '（監査のみ・' + rounds + '）'); resultVer = cur.o['版']; }
    queueSet_(req.n, { '状態': '完了', '結果version': resultVer, '処理日時': nowStr_(now), 'エラー内容': '' });
    recordHistory_('修正依頼', id, '状態', '処理中', '完了（版' + resultVer + '・' + af.fields.state + '）', '修正依頼キュー', '結果の取り込み（承認はしていません）', now);
    res.done++;
  });
  return res;
  });
}
