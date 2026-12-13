/**
 * 営業の中核（管理プロジェクトにだけ入る。公開受付プロジェクトには入れない）。Code.gs と同じグローバルを使う。
 *  - 営業先評価（会社の評価）と文面監査（文面の評価）の取り込み・承認（一括は「合格」かつゲートが PASS のものだけ）
 *  - フォーム営業の「送信した」記録、営業文面（署名・受信拒否つき）の組み立て
 *  - 施工パートナー連携：案件の割り当て（担当案件シートへ伏字で書く）と、回答の取り込み（検証してからマスター台帳へ）
 * 末尾が _ の関数は google.script.run から呼べない。画面から呼ぶ入口は AdminApp.gs（すべて requireRole_('ADMIN') から始まる）。
 */

// ---------------------------------------------------------------------
// 共通
// ---------------------------------------------------------------------
function gateOf_(v) {
  var s = nfkc_(str_(v, 30)).trim().toLowerCase();
  if (/^(pass|通過|合格|ok|○)$/.test(s)) return 'PASS';
  if (/^(fail|不可|不通過|ng|×|不合格)$/.test(s)) return 'FAIL';
  return '確認待ち';
}
function rankKey_(v) {
  var s = nfkc_(str_(v, 20)).trim().toUpperCase();
  if (/^\d+$/.test(s)) return Number(s);
  var i = ['S1', 'S2', 'S3', 'S', 'A', 'B', 'C', 'D'].indexOf(s);
  return i >= 0 ? i + 1 : 99;
}

// ---------------------------------------------------------------------
// 営業先評価の取り込み（prospect-scores.csv）。承認はしない
// ---------------------------------------------------------------------
var PROSPECT_CSV_REQUIRED_ = ['法人ID', '法人名', 'ゲート', '合計'];
var PROSPECT_SCORE_COLS_ = ['修繕需要との適合性', '継続発注の可能性', '施工能力との一致', '需要仮説の根拠', '営業経路の明確さ', '提案内容の差別化', '合計'];
function importProspectScores_(csvText, now) {
  now = now || new Date();
  if (typeof csvText !== 'string' || !csvText.trim()) return { ok: false, error: 'empty', message: 'CSV が空です' };
  if (csvText.length > LEAD_MAX_CSV) return { ok: false, error: 'too_large', message: 'CSV が大きすぎます' };
  var parsed = parseCsvEx_(csvText), rows = parsed.rows;
  if (!rows.length) return { ok: false, error: 'empty', message: 'CSV が空です' };
  var head = rows[0].map(function (h) { return nfkc_(h).trim(); });
  var miss = PROSPECT_CSV_REQUIRED_.filter(function (h) { return head.indexOf(h) < 0; });
  if (miss.length) return { ok: false, error: 'header', message: '見出しがありません：' + miss.join('、') };
  if (rows.length - 1 > LEAD_MAX_ROWS) return { ok: false, error: 'too_many', message: '1回に取り込めるのは ' + LEAD_MAX_ROWS + ' 行までです' };
  var res = { ok: true, run: dayStr_(now), rows: 0, evaluated: 0, companiesAdded: 0, companiesUpdated: 0, blocked: 0, rejected: [], malformed: parsed.malformed };
  for (var i = 1; i < rows.length; i++) {
    var o = {};
    head.forEach(function (h, j) { o[h] = rows[i][j] === undefined ? '' : String(rows[i][j]).trim(); });
    res.rows++;
    var r1 = importProspectRow_(o, now);
    if (!r1.ok) { if (res.rejected.length < 30) res.rejected.push({ row: i + 1, name: str_(o['法人名'], 40), reason: r1.reason }); continue; }
    res.evaluated++;
    if (r1.added) res.companiesAdded++; else if (r1.updated) res.companiesUpdated++;
    if (r1.blocked) res.blocked++;
  }
  logHistory_(PROSPECT_SHEET, res.run, '取込', '', res.evaluated + '社を取り込み（拒否 ' + res.rejected.length + '）', '営業先評価の取り込み', now);
  return res;
}
/** 規約確認の値（OK／NO_TERMS_PAGE／RESTRICTED／FETCH_FAILED。空＝未実施）。不正なら null */
function termsCodeOf_(v) { var s = nfkc_(str_(v, 30)).trim().toUpperCase(); if (!s) return ''; return TERMS_CODES.indexOf(s) >= 0 ? s : null; }
var TERMS_LABEL_ = { OK: '確認済み・制限なし', NO_TERMS_PAGE: '規約ページなし（確認した範囲）', RESTRICTED: '制限あり', FETCH_FAILED: '取得できず（人が画面で確認）', '': '未確認' };
/** 規約確認の厳しさの順（大きいほど厳しい）：RESTRICTED > FETCH_FAILED > 未確認 > NO_TERMS_PAGE > OK */
var TERMS_RANK_ = { RESTRICTED: 5, FETCH_FAILED: 4, '': 3, NO_TERMS_PAGE: 2, OK: 1 };
/** 複数の値（会社の評価・文面）のうち、最も厳しいもの。値が書かれていない（空）ものは、無いものとして数え、すべて空のときだけ未確認 */
function termsMostRestrictive_(list) {
  var best = null;
  list.forEach(function (x) { var c = termsCodeOf_(x.code) || ''; if (!c) return; if (!best || TERMS_RANK_[c] > TERMS_RANK_[best.code]) best = { code: c, note: x.note || '' }; });
  return best || { code: '', note: '' };
}
/** その文面に効く規約確認：会社単位。会社の評価の値と、その会社のすべてのチャネルの文面の値（companyTerms_ と同じ集合）のうち、最も厳しいもの。
 *  どれか1つのチャネルが RESTRICTED なら、会社のすべてのチャネルが承認できない（規約は、サイト単位の事実）。値が空のものは「書かれていない」として無視し、すべて空のときだけ未確認。
 *  terms_check=OK は、実際に規約ページを読んで確認したときだけ出す約束（取り込みでは、確認内容のメモが必須）。 */
function termsEffective_(a, ev, auds) {
  var rows = auds || (a ? (auditsByCompany_().latest[String(a.o['法人ID'])] || {}) : {});
  var list = [{ code: ev ? ev['規約確認'] : '', note: ev ? String(ev['規約確認メモ'] || '') : '' }];
  ['email', 'form', 'phone'].forEach(function (ch) { if (rows[ch]) list.push({ code: rows[ch].o['規約確認'], note: String(rows[ch].o['規約確認メモ'] || '') }); });
  if (a) list.push({ code: a.o['規約確認'], note: String(a.o['規約確認メモ'] || '') });
  return termsMostRestrictive_(list);
}
/** 使う時点（下書き・送信の記録・今日の営業）での承認の再確認。承認のあとに、規約確認・送付保留・ゲート・施工パートナー側・除外などで条件を満たさなくなっていたら、承認を「要再確認」にして、理由を返す（無ければ ''） */
function revalidateApproval_(cid, ch, now) {
  now = now || new Date();
  var a = latestAudit_(cid, ch), ev = latestEvals_()[cid];
  if (!a || String(a.o['承認']) !== '承認済み') return '';
  var p = approveProblem_(cid, ch, a, ev);
  if (!p) return '';
  withLock_(function () { var t = mustTable_(AUDIT_SHEET); setCellByName_(t.sheet, t.headers, a.n, '承認', '要再確認'); });
  recordHistory_('文面監査', cid, '承認の無効化', '承認済み', '要再確認', currentUser_(), '使う時点の再確認で、条件を満たさなくなっていた：' + p, now);
  return p;
}
/** 下書き・送信の記録の前に：その会社・チャネルの文面が「承認済み」で、使う時点の再確認も通ること。無ければ理由 */
function outreachApprovalProblem_(cid, ch, now) {
  var a = latestAudit_(cid, ch);
  if (!a || String(a.o['承認']) !== '承認済み') return '承認済みの文面がありません（文面を監査して承認してから、下書きを作ります）';
  var rv = revalidateApproval_(cid, ch, now || new Date());
  return rv ? '承認が無効になりました（要再確認）：' + rv : '';
}
/** 台帳のサイドバーに出す、法人カードの「下書き」を出せない理由（承認済みのメール文面が無い／条件を満たさない）。無ければ '' */
function companyDraftBlock_(cid) {
  var a = latestAudit_(cid, 'email');
  if (!a || String(a.o['承認']) !== '承認済み') return '承認済みの文面がありません（承認は、管理画面の「下書き・承認」から）';
  return approveProblem_(cid, 'email', a, latestEvals_()[cid]) || '';
}
/** 規約確認による承認の可否（承認できない理由。無ければ ''） */
function termsProblem_(company, a, ev, auds) {
  var t = termsEffective_(a, ev, auds), n = t.note ? '（' + t.note + '）' : '';
  if (t.code === 'OK') return '';
  if (t.code === 'RESTRICTED') return '規約に制限があります' + n + '。承認できません';
  if (t.code === 'FETCH_FAILED') return '規約ページを取得できませんでした' + n + '。人が画面で確認するまで承認できません';
  if (t.code === 'NO_TERMS_PAGE') return String(company['規約ページなし確認'] || '').trim() ? '' : '規約ページが見つかりませんでした' + n + '。「規約ページなしを確認（人が画面で確認）」を記録すると承認できます';
  return '規約確認が未実施です（規約確認：未確認）。確認が済むまで承認できません';
}
function importProspectRow_(o, now) {
  var importId = str_(o['法人ID'], 40), name = str_(o['法人名'], 200);
  if (!importId || !/^[A-Za-z0-9_\-]{1,40}$/.test(importId)) return { ok: false, reason: '法人IDが不正' };
  if (!name) return { ok: false, reason: '法人名が空' };
  var total = num_(o['合計']);
  if (total === null || total < 0 || total > 100) return { ok: false, reason: '合計は0〜100の数字' };
  var bad = PROSPECT_SCORE_COLS_.filter(function (k) { return o[k] !== '' && o[k] !== undefined && (num_(o[k]) === null || num_(o[k]) < 0 || num_(o[k]) > 100); });
  if (bad.length) return { ok: false, reason: '点数が不正：' + bad.join('、') };
  var ch = o['推奨チャネル'] ? channelKey_(o['推奨チャネル']) : '';
  if (o['推奨チャネル'] && !ch) return { ok: false, reason: '推奨チャネルは メール／フォーム／電話（email／form／phone）' };
  if (isPartnerSideName_(name)) return { ok: false, reason: '施工パートナー候補（協力会社）と同じ会社です。顧客の営業先には入れません' };
  var tc = termsCodeOf_(o['terms_check']); if (tc === null) return { ok: false, reason: 'terms_check は OK／NO_TERMS_PAGE／RESTRICTED／FETCH_FAILED（または空）' };
  if (tc === 'OK' && !str_(o['terms_check_note'], 300).trim()) return { ok: false, reason: 'terms_check=OK には、確認した内容（terms_check_note）が必要です（OK は、実際に規約ページを読んで確認したときだけ）' };
  var rk = rankCompareFromRow_(o);
  var cid = resolveCompanyId_(importId, name), added = false, blocked = false, updated = false;
  if (!cid) {
    var a = addCompany_({ '法人名': name, '業種区分': str_(o['業種'], 40), '所在地(市町)': str_(o['市町'], 40), '取得元URL': httpsUrl_(o['根拠URL']), '取得日': str_(o['確認日'], 20), '検証状態': '要確認' }, now);
    if (!a.ok) return { ok: false, reason: '法人を登録できません' };
    cid = a.id; added = !a.duplicate; blocked = !!a.blocked;
  }
  var f = findCompanyById_(cid);
  if (!f) return { ok: false, reason: '法人が見つかりません' };
  if (isBlockedCo_(f.row.o)) blocked = true;       // 点数の取り込みは連絡ではないので、その会社自身が除外・再連絡禁止かだけ見る（連絡の側は blockedTwin_ も見る）
  var ev = { '評価ID': '', '実行日': dayStr_(now), '取込ID': importId, '法人ID': cid, '法人名': name, '業種': str_(o['業種'], 40), '市町': str_(o['市町'], 40), 'ゲート': gateOf_(o['ゲート']),
    '合計': total, '優先順位': str_(o['優先順位'], 20), '営業する理由': str_(o['営業する理由'], 1000), '需要仮説': str_(o['需要仮説'], 1000), '根拠URL': str_(o['根拠URL'], 300), '確認日': str_(o['確認日'], 20),
    '確認済み事実': str_(o['確認済み事実'], 2000), '推測': str_(o['推測'], 2000), '未確定事項': str_(o['未確定事項'], 2000), '推奨チャネル': ch, '順位変更の記録': rk.note, '順位比較': rk.json, '規約確認': tc, '規約確認メモ': str_(o['terms_check_note'], 300), '推奨LP': str_(o['推奨LP'], 100), '取込日時': nowStr_(now) };
  PROSPECT_SCORE_COLS_.forEach(function (k) { if (k !== '合計') ev[k] = o[k] === '' || o[k] === undefined ? '' : num_(o[k]); });
  var prevEv = latestEvals_()[cid];
  withLock_(function () { var t = mustTable_(PROSPECT_SHEET); ev['評価ID'] = nextSeqId_('E', 5); appendObj_(t.sheet, t.headers, ev); });
  if (prevEv && (String(prevEv['規約確認'] || '') !== tc || String(prevEv['規約確認メモ'] || '') !== str_(o['terms_check_note'], 300))) {       // 規約確認の値かメモが変わった：「規約ページなし」の人の確認は無効（確認は評価ごとに1回）。OK 以外になったら、承認も無効
    if (String(f.row.o['規約ページなし確認'] || '').trim()) withLock_(function () { setCellByName_(f.table.sheet, f.table.headers, f.row.n, '規約ページなし確認', ''); });
    if (tc !== 'OK') invalidateApprovals_(cid, '規約確認が変わったため（' + (tc || '未確認') + '）', now);
  }
  if (prevEv && (String(prevEv['ゲート']) !== ev['ゲート'] || String(prevEv['推奨チャネル']) !== ev['推奨チャネル'] || String(prevEv['根拠URL']) !== ev['根拠URL'])) invalidateApprovals_(cid, '会社の評価（ゲート・チャネル・根拠）が変わったため', now);
  if (!blocked) {      // 拒否・除外した会社の状態は触らない。段階・次回行動・承認にも触らない（承認は人だけ）
    var cur = f.row.o, patch = { 'スコア合計': total, 'スコア根拠': cardTrunc_(ev['営業する理由'], 300), '優先度': ev['優先順位'] };
    if (!String(cur['提案チャネル'] || '').trim() && ch) patch['提案チャネル'] = channelCode_(ch);
    if (!String(cur['業種区分'] || '').trim() && ev['業種']) patch['業種区分'] = ev['業種'];
    if (!String(cur['所在地(市町)'] || '').trim() && ev['市町']) patch['所在地(市町)'] = ev['市町'];
    if (!String(cur['取得元URL'] || '').trim() && httpsUrl_(ev['根拠URL'])) patch['取得元URL'] = ev['根拠URL'];
    var u = updateCompany_(cid, patch, now, { who: currentUser_(), reason: '営業先評価の取り込み' });
    updated = !!u.ok;
  }
  return { ok: true, id: cid, added: added, updated: updated, blocked: blocked };
}

// ---------------------------------------------------------------------
// 承認（文面ごと）。一括は「合格」かつ会社のゲートが PASS のものだけ。承認は必ず会社ごとに履歴へ
// ---------------------------------------------------------------------
/** 承認できない理由（無ければ ''）。ev＝その会社の最新の評価 */
function approveProblem_(cid, ch, a, ev) {
  var f = findCompanyById_(cid);
  if (!f) return '法人が見つかりません';
  if (isBlockedCo_(f.row.o) || blockedTwin_(f.row.o)) return '除外・再連絡禁止の会社です';
  if (partnerSideNameOfCompany_(f.row.o)) return '施工パートナー候補（協力会社）と同じ会社です。顧客向けの営業文面は承認できません（顧客向けと協力会社向けは混ぜません）';
  if (!a) return 'この会社の' + channelLabel_(ch) + 'の文面監査がありません';
  if (String(a.o['状態']) !== '合格') return '文面監査が不合格です（指摘を直して新しい版を取り込む）';
  if (['保留', '除外', '要再確認'].indexOf(String(a.o['承認'])) >= 0) return '承認できません（' + String(a.o['承認']) + '）。新しい版を作るか、再監査して合格すると、承認待ちに戻ります';
  if (String(a.o['送付保留'] || '').trim()) return '品質は合格ですが、送付保留中です（' + String(a.o['送付保留']).trim() + '）';
  if (!ev) return '営業先評価がありません（会社の評価が未取込）';
  if (String(ev['ゲート']) !== 'PASS') return '会社のゲートが PASS ではありません（' + String(ev['ゲート']) + '）';
  if (String(f.row.o['営業段階']) === '失注') return '失注の会社です';
  var tp = termsProblem_(f.row.o, a, ev); if (tp) return tp;
  return '';
}
function approveAudit_(cid, ch, now) {
  now = now || new Date();
  var who = whoHuman_();
  if (!who) return fail_('no_approver', '操作している人を特定できません（承認者は人だけです）');
  cid = str_(cid, 20); ch = channelKey_(ch);
  if (!ch) return fail_('invalid', 'チャネルが不正です');
  var a = latestAudit_(cid, ch), ev = latestEvals_()[cid];
  var prob = approveProblem_(cid, ch, a, ev);
  if (prob) return fail_('not_approvable', prob);
  if (String(a.o['承認']) === '承認済み') return { ok: true, already: true, channel: ch, version: a.o['版'] };
  withLock_(function () {
    var t = mustTable_(AUDIT_SHEET), n = a.n;
    setCellByName_(t.sheet, t.headers, n, '承認', '承認済み'); setCellByName_(t.sheet, t.headers, n, '承認者', cellFor_('承認者', who)); setCellByName_(t.sheet, t.headers, n, '承認日時', cellFor_('承認日時', nowStr_(now)));
  });
  var f = findCompanyById_(cid), c = f.row.o, patch = {};
  if (!String(c['提案チャネル'] || '').trim()) patch['提案チャネル'] = channelCode_(ch);
  var text = ch === 'phone' ? String(a.o['本文']) : '件名：' + a.o['件名'] + '\n\n' + a.o['本文'];
  if (ch === 'phone') patch['提案電話台本'] = text; else if (channelCode_(ch) === (patch['提案チャネル'] || c['提案チャネル']) || !String(c['提案文面'] || '').trim()) patch['提案文面'] = text;
  if (String(c['営業段階']) === '未接触' && !String(c['次回行動'] || '').trim()) { patch['次回行動'] = '初回連絡'; patch['次回行動日'] = dayStr_(now); }
  updateCompany_(cid, patch, now, { who: who, reason: '文面の承認' });
  logHistory_('法人', cid, '文面承認', '', channelLabel_(ch) + ' 版' + a.o['版'] + '（合計' + a.o['合計点'] + '点）', '文面監査に合格した文面を承認', now);
  return { ok: true, channel: ch, version: a.o['版'] };
}
/** 保留・除外の印を、その会社の最新版すべての 承認 列に付ける（承認済みは取り消す） */
function markAuditApproval_(cid, mark, now) {
  var al = auditsByCompany_().latest[cid] || {}, who = whoHuman_();
  withLock_(function () {
    var t = mustTable_(AUDIT_SHEET);
    Object.keys(al).forEach(function (ch) {
      setCellByName_(t.sheet, t.headers, al[ch].n, '承認', mark); setCellByName_(t.sheet, t.headers, al[ch].n, '承認者', cellFor_('承認者', who)); setCellByName_(t.sheet, t.headers, al[ch].n, '承認日時', cellFor_('承認日時', nowStr_(now || new Date())));
    });
  });
}
function holdCompany_(cid, now) {
  now = now || new Date();
  var r = sbHold(str_(cid, 20));
  if (!r.ok) return r;
  markAuditApproval_(cid, '保留', now);
  logHistory_('法人', cid, '文面承認', '', '保留（14日後に再検討）', '営業先カードから保留', now);
  return { ok: true, decision: '保留' };
}
function excludeCompany_(cid, reason, now) {
  now = now || new Date();
  if (!str_(reason, 200).trim()) return fail_('invalid', '除外の理由を選んでください');
  var r = sbExclude(str_(cid, 20), reason);
  if (!r.ok) return r;
  markAuditApproval_(cid, '除外', now);
  return r;
}
/** 一括承認の候補：最新版が合格・未承認・会社のゲートが PASS・除外でない。ほかは理由つきで数える */
function bulkCandidates_() {
  var ev = latestEvals_(), au = auditsByCompany_().latest, co = {}, out = [], skipped = { fail: 0, gate: 0, blocked: 0, done: 0, unaudited: 0, held: 0, sendBlock: 0, terms: 0 };
  ((readTable_('法人') || { rows: [] }).rows).forEach(function (r) { co[String(r.o['法人ID'])] = r.o; });
  Object.keys(au).forEach(function (cid) {
    Object.keys(au[cid]).forEach(function (ch) {
      var a = au[cid][ch], c = co[cid];
      if (!c) return;
      if (String(a.o['承認']) === '承認済み') { skipped.done++; return; }
      if (isBlockedCo_(c) || partnerSideNameOfCompany_(c)) { skipped.blocked++; return; }
      if (['保留', '除外', '要再確認'].indexOf(String(a.o['承認'])) >= 0) { skipped.held++; return; }
      if (String(a.o['状態']) === '合格' && String(a.o['送付保留'] || '').trim()) { skipped.sendBlock++; return; }
      if (String(a.o['状態']) === '未監査') { skipped.unaudited++; return; }
      if (String(a.o['状態']) !== '合格') { skipped.fail++; return; }
      if (!ev[cid] || String(ev[cid]['ゲート']) !== 'PASS') { skipped.gate++; return; }
      if (termsProblem_(c, a, ev[cid], au[cid])) { skipped.terms++; return; }
      out.push({ cid: cid, name: String(c['法人名']), channel: ch, version: a.o['版'], score: a.o['合計点'], rank: String(ev[cid]['優先順位'] || ''), total: ev[cid]['合計'], subject: String(a.o['件名']) });
    });
  });
  out.sort(function (x, y) { return rankKey_(x.rank) - rankKey_(y.rank) || Number(y.total) - Number(x.total); });
  return { items: out, skipped: skipped };
}
function bulkApprove_(items, now) {
  now = now || new Date();
  if (!Array.isArray(items) || items.length > 200) return fail_('invalid', '一括承認の対象が不正です');
  var res = { ok: true, approved: 0, refused: [] };
  items.forEach(function (it) {
    var r = approveAudit_(it && it.cid, it && it.channel, now);
    if (r.ok) res.approved++; else res.refused.push({ cid: str_(it && it.cid, 20), channel: str_(it && it.channel, 10), reason: r.message || r.error });
  });
  return res;
}

// ---------------------------------------------------------------------
// 営業文面（署名・受信拒否つき）とフォーム営業
// ---------------------------------------------------------------------
/** コピー・下書きに使う文面。承認前でも最新版を返す（approved で区別）。email／form は署名と受信拒否の一文を足した全文 */
function outreachText_(cid, ch) {
  ch = channelKey_(ch);
  var f = findCompanyById_(str_(cid, 20));
  if (!f || !ch) return fail_('invalid', '会社またはチャネルが不正です');
  var a = latestAudit_(f.row.o['法人ID'], ch);
  if (!a) return fail_('no_message', 'この会社の' + channelLabel_(ch) + 'の文面がありません');
  var ev = latestEvals_()[String(f.row.o['法人ID'])] || {}, c = f.row.o;
  var lpPath = String(ev['推奨LP'] || '').charAt(0) === '/' ? String(ev['推奨LP']) : lpPathFor_(c['業種区分']);
  var medium = ch, subject = String(a.o['件名']), raw = fillLp_(String(a.o['本文']), lpPath, medium, String(c['法人ID']));
  var out = { ok: true, channel: ch, version: a.o['版'], approved: String(a.o['承認']) === '承認済み', state: String(a.o['状態']), lpPath: lpPath, subject: subject };
  if (ch === 'phone') { out.body = raw; out.text = raw; out.problems = []; return out; }
  var body = composeOutreachBody_(raw);
  out.body = body; out.text = '件名：' + subject + '\n\n' + body;
  out.problems = outreachTextProblems_(subject, body, { optOut: true, lpPath: lpPath });
  return out;
}
/** 営業先の文面（承認済み）でメールの Gmail 下書きを作る（送らない）。承認者＝いま操作している人 */
/** 営業連絡（初回）を出してはいけない理由（無ければ ''）。再連絡できない期間・除外・禁止・重複／返信がある／案件がある／段階が営業連絡を過ぎている。今日の営業の一覧と、送信・下書きの記録の両方がこれを使う */
function outreachStopReason_(c, acts, replies, cases, now) {
  var b = blockNote_(c, acts, now); if (b) return b;
  if (partnerSideNameOfCompany_(c)) return '施工パートナー候補（協力会社）と同じ会社です。顧客向けの営業連絡は出しません';
  var cid = String(c['法人ID']);
  if (replies.some(function (r) { return String(r.o['法人ID']) === cid; })) return '返信が来ている会社です（「返信」の画面から対応します。新しい営業連絡は出しません）';
  if (cases.some(function (r) { return String(r.o['法人ID']) === cid; })) return '案件になっている会社です（「案件」の画面から進めます。新しい営業連絡は出しません）';
  var st = String(c['営業段階'] || '');
  if (['返信あり', '商談', '案件相談', '失注'].indexOf(st) >= 0) return '営業の段階が「' + st + '」です（最初の営業連絡の段階は過ぎています）';
  return '';
}
function outreachStopNow_(c, now) { return outreachStopReason_(c, (readTable_('営業活動') || { rows: [] }).rows, (readTable_('返信') || { rows: [] }).rows, (readTable_('案件') || { rows: [] }).rows, now); }
function draftApprovedEmail_(cid, now) {
  now = now || new Date();
  var who = whoHuman_();
  if (!who) return fail_('no_approver', '操作している人を特定できません');
  var cf0 = findCompanyById_(cid); if (cf0 && partnerSideNameOfCompany_(cf0.row.o)) return fail_('partner_side', '施工パートナー候補（協力会社）と同じ会社です。顧客向けの下書きは作りません');
  var t = outreachText_(cid, 'email');
  if (!t.ok) return t.error === 'no_message' ? fail_('not_approved', '承認済みの文面がありません（文面を監査して承認してから、下書きを作ります）') : t;
  if (!t.approved) return fail_('not_approved', 'この文面はまだ承認されていません（先に承認してください）');
  var rvE = revalidateApproval_(cid, 'email', now); if (rvE) return fail_('approval_invalid', '承認が無効になりました（要再確認）：' + rvE);
  var c = findCompanyById_(cid).row.o;
  var stop = outreachStopNow_(c, now); if (stop) return fail_('outreach_stopped', stop);
  var pre = sendPrereqProblem_(now); if (pre) return fail_('prereq', pre);
  var r = createOutreachDraft_(String(c['法人ID']), { subject: t.subject, body: t.body, to: String(c['営業用メール'] || ''), channel: 'EMAIL_OK', approver: who, segment: String(c['業種区分'] || ''), lpPath: t.lpPath, route: 'prospect', summary: '' }, now);
  if (r.ok) logHistory_('法人', cid, '下書き作成', '', 'メール 版' + t.version + '（' + r.activityId + '）', '承認済みの文面で下書きを作成（送っていない）', now);
  return r;
}
/** フォームに送った（人が送ったあとに押す）。承認済みでないと記録しない。次回行動日の既定は7日後 */
function recordFormSent_(cid, opts, now) {
  now = now || new Date(); opts = opts || {};
  var who = whoHuman_();
  if (!who) return fail_('no_approver', '操作している人を特定できません');
  var f = findCompanyById_(str_(cid, 20));
  if (!f) return fail_('not_found', '法人が見つかりません');
  var c = f.row.o, t = outreachText_(cid, 'form');
  if (!t.ok) return t;
  if (!t.approved) return fail_('not_approved', 'この会社のフォーム文面はまだ承認されていません。承認してから送ってください');
  var rvF = revalidateApproval_(String(c['法人ID']), 'form', now); if (rvF) return fail_('approval_invalid', '承認が無効になりました（要再確認）：' + rvF);
  if (!httpsUrl_(c['問い合わせフォームURL'])) return fail_('no_form_url', '問い合わせフォームのURLが未登録です（「フォームを開く」の前に登録してください）');
  if (t.problems.length) return fail_('body', '文面に問題があります：' + t.problems.join('／'));
  var next = str_(opts.nextDate, 20).trim() || dayStr_(new Date(now.getTime() + 7 * 86400000));
  if (!/^\d{4}\/\d{2}\/\d{2}$/.test(next)) return fail_('invalid', '次回連絡日は yyyy/MM/dd で入れてください');
  if (next < dayStr_(now)) return fail_('invalid', '次回連絡日が過去です');
  var dup = ((readTable_('営業活動') || { rows: [] }).rows).filter(function (x) { return String(x.o['法人ID']) === String(c['法人ID']) && String(x.o['手段']) === 'フォーム' && String(x.o['結果']) === '発信記録'; });
  if (dup.length) return fail_('already_recorded', 'フォームの送信は記録済みです（' + dup[dup.length - 1].o['活動ID'] + '）。二重には記録しません');
  var stop = outreachStopNow_(c, now); if (stop) return fail_('outreach_stopped', stop);
  var pre = sendPrereqProblem_(now); if (pre) return fail_('prereq', pre);
  var r = createOutreachDraft_(String(c['法人ID']), { channel: 'FORM_OK', approver: who, summary: 'フォームで営業連絡を送信（人が送信・' + t.text.length + '字' + (str_(opts.memo, 200).trim() ? '／' + str_(opts.memo, 200).trim() : '') + '）', lpPath: t.lpPath, segment: String(c['業種区分'] || ''), route: 'prospect' }, now);
  if (!r.ok) return r;
  updateCompany_(String(c['法人ID']), { '次回行動': 'フォーム送信後の確認（返信がなければ電話かメールで連絡）', '次回行動日': next }, now, { who: who, reason: 'フォーム送信後の次回連絡日' });
  logHistory_('法人', String(c['法人ID']), 'フォーム送信', '', '版' + t.version + '・次回連絡 ' + next + '（' + r.activityId + '）', '人がフォームから送信した記録', now);
  return { ok: true, activityId: r.activityId, nextDate: next };
}
/** 電話の結果（選択式）。結果ごとの段階・次の行動・日付は sbPhone（PHONE_RESULTS_EXT_）が決める */
function recordPhoneResult_(cid, result, memo, nextDate) {
  var r = sbPhone(str_(cid, 20), result, memo, nextDate);
  if (r.ok) logHistory_('法人', str_(cid, 20), '電話の結果', '', str_(result, 30) + (r.nextDate ? '・次回 ' + r.nextDate : ''), '電話の結果を記録', new Date());
  return r;
}
function phoneOf_(publicContact) {
  var m = /(?:\+?81[-\s]?|0)\d{1,4}[-‐\s]\d{1,4}[-‐\s]\d{3,4}/.exec(nfkc_(str_(publicContact, 400)));
  return m ? m[0] : '';
}

// ---------------------------------------------------------------------
// 設定（スクリプト プロパティ）。画面から書けるのは許可リストの非秘密だけ。値は履歴に残さない（「変更した」とだけ）
// ---------------------------------------------------------------------
var SETTING_KEYS_ = {
  NOTIFY_EMAIL: { kind: 'email_list' }, SENDER_BLOCK: { kind: 'text', max: 600 }, LP_BASE_URL: { kind: 'https' }, PRODUCTION_LP_OK: { kind: 'bool' }, GMAIL_SCOPE_CONFIRMED: { kind: 'bool' },
  FORM_ENDPOINT_CONFIRMED: { kind: 'bool' }, FEE_RATE: { kind: 'rate' }, TAX_RATE: { kind: 'rate' }, FEE_ROUNDING: { kind: 'enum', list: ['floor', 'round'] },
  OUTREACH_APPROVERS: { kind: 'text', max: 300 }, OUTREACH_FROM_EMAIL: { kind: 'email' }, OUTREACH_DAILY_CAP: { kind: 'int', min: 1, max: 50 }, OUTREACH_DEDUPE_DAYS: { kind: 'int', min: 1, max: 365 },
  OUTREACH_ADDRESS_DAILY_CAP: { kind: 'int', min: 1, max: 20 }, APPROVAL_VALID_DAYS: { kind: 'int', min: 1, max: 180 }, PHOTO_RETENTION_MONTHS: { kind: 'int', min: 1, max: 120 },
  AI_EXEC_MODE: { kind: 'enum', list: ['manual', 'pc_claude_code', 'cloud_api'] }, AI_CHECK_AUTORELOAD_OFF_DATE: { kind: 'date' }, AI_CHECK_SPEND_LIMIT_DATE: { kind: 'date' }, AI_REAL_BALANCE_YEN: { kind: 'int', min: 0, max: 100000000 }, AI_REAL_BALANCE_DATE: { kind: 'date' }, AI_DAILY_SETS: { kind: 'int', min: 1, max: 50 }, AI_MONTHLY_CAP_YEN: { kind: 'int', min: 100, max: 100000 }, AI_JPY_PER_USD: { kind: 'int', min: 50, max: 500 }, QUEUE_LEASE_MINUTES: { kind: 'int', min: 5, max: 240 }, PARTNER_SHEET_ID: { kind: 'id' }, PARTNER_SHEETS: { kind: 'json_map' }
};
function validateSetting_(key, v) {
  var d = SETTING_KEYS_[key];
  if (!d) return { ok: false, message: 'この設定は画面から変えられません' };
  v = typeof v === 'boolean' ? String(v) : str_(v, 2000).trim();
  switch (d.kind) {
    case 'bool': if (!/^(true|false)$/i.test(v)) return { ok: false, message: 'はい／いいえ で指定してください' }; return { ok: true, value: v.toLowerCase() };
    case 'email': if (!emailOf_(v) || emailOf_(v) !== v.toLowerCase()) return { ok: false, message: 'メールアドレスの形式が違います' }; return { ok: true, value: v.toLowerCase() };
    case 'email_list': var parts = v.split(/[,，、\s]+/).filter(Boolean); if (!parts.length || parts.some(function (x) { return !emailOf_(x) || emailOf_(x) !== x.toLowerCase(); })) return { ok: false, message: 'メールアドレスをカンマ区切りで入れてください' }; return { ok: true, value: parts.join(',') };
    case 'https': if (!httpsUrl_(v, 200) || /[?#]/.test(v)) return { ok: false, message: 'https:// から始まるURL（?や#なし）を入れてください' }; return { ok: true, value: v.replace(/\/+$/, '') };
    case 'rate': { var n = Number(v); if (!v || !isFinite(n) || n < 0 || n > 1) return { ok: false, message: '0〜1 の小数で入れてください（形式の例：0.07。実際の率ではありません）' }; return { ok: true, value: v }; }
    case 'int': { var k = Number(v); if (!/^\d{1,9}$/.test(v) || k < d.min || k > d.max) return { ok: false, message: d.min + '〜' + d.max + ' の整数で入れてください' }; return { ok: true, value: String(k) }; }
    case 'enum': if (d.list.indexOf(v) < 0) return { ok: false, message: '選択肢から選んでください' }; return { ok: true, value: v };
    case 'text': if (!v || v.length > d.max || /[\u0000-\u0008\u000b\u000c\u000e-\u001f]/.test(v)) return { ok: false, message: '空、または長すぎます' }; return { ok: true, value: v };
    case 'date': if (!/^\d{4}\/\d{2}\/\d{2}$/.test(v) || !realDate_(v)) return { ok: false, message: 'yyyy/MM/dd の実在する日付で入れてください' }; return { ok: true, value: v };
    case 'id': if (!/^[A-Za-z0-9_\-]{10,100}$/.test(v)) return { ok: false, message: 'スプレッドシートのIDの形式が違います' }; return { ok: true, value: v };
    case 'json_map': {
      var m; try { m = JSON.parse(v); } catch (e) { return { ok: false, message: 'JSON の形式が違います' }; }
      var ks = m && typeof m === 'object' && !Array.isArray(m) ? Object.keys(m) : null;
      if (ks && ks.length !== Object.keys(ks.reduce(function (o, e) { o[String(m[e])] = 1; return o; }, {})).length) return { ok: false, message: '同じシートを、2つのメールに登録できません（パートナーごとに別のシートにしてください）' };
      if (!ks || ks.length > 50 || ks.some(function (e) { return !emailOf_(e) || emailOf_(e) !== e.toLowerCase() || !/^[A-Za-z0-9_\-]{10,100}$/.test(String(m[e])); })) return { ok: false, message: '{"メール":"シートID"} の形式で入れてください' };
      return { ok: true, value: JSON.stringify(m) };
    }
  }
  return { ok: false, message: '不正です' };
}
function saveSetting_(key, value, now) {
  var v = validateSetting_(key, value);
  if (!v.ok) return fail_('invalid', v.message);
  if (key === 'FEE_RATE' && Number(v.value) === 0) return fail_('invalid', '報酬率が 0 です。確定していないときは空のままにしてください');
  props_().setProperty(key, v.value);
  if (key === 'AI_EXEC_MODE') props_().deleteProperty('AI_STOP_REASON');       // 方式を選び直したら、停止を解除する（人が選ぶ）
  logHistory_('設定', key, key, '', '変更した', '初期設定画面から変更（値は履歴に残しません）', now || new Date());
  return { ok: true };
}

// ---------------------------------------------------------------------
// 施工パートナー連携（管理側）。パートナー用シートは「信頼しない入力」。マスター台帳はパートナーに共有しない
// ---------------------------------------------------------------------
var P_CASE_SHEET = '担当案件', P_ANS_SHEET = '回答';
var P_CASE_HEADERS = ['案件番号', '割当日', '工事種別', '物件エリア', '建物種別', '修繕内容', '顧客の希望', '希望時期', '写真フォルダURL', '現地調査の要否', '管理者メモ', '回答期限', '状態', '担当者メール', '更新日時', '顧客同意(共有)'];
var P_ANS_HEADERS = ['回答ID', '案件番号', '日時', '種別', '値', '金額', '日付', '写真フォルダURL', 'メモ', '取込状態', '回答者メール'];
var P_KINDS = ['対応可否', '現地確認日', '見積', '施工日程', '進捗', '完了', '報告'];
var P_FEAS = ['対応可', '条件付き', '対応不可'], P_PROGRESS = ['発注済', '着工', '工事中', '完了確認待ち'], P_REPORT = ['問題発生', '追加工事の相談', '質問', 'その他'];
var P_CLOSED = ['完了', '終了', 'クローズ', 'キャンセル', '取消', '失注', '対応不可'];
var P_PARTNER_OK = ['GREEN', 'TEST_READY'];
var P_MAX_ROWS = 200;
var P_AFTER_WON_ = ['施工日程', '進捗', '完了', '報告'];        // 成約後もパートナーから受け付ける種類（金額・見積・可否は受け付けない）
var P_CLOSE_AT_WON_ = false;                                   // true にすると、成約した時点でパートナー用シートの状態を「終了」にして、以後の回答をすべて止める（施工の連絡も止まる）

/** パートナーごとのスプレッドシートID：スクリプト プロパティ PARTNER_SHEETS（{"メール":"シートID"}）、無ければ PARTNER_SHEET_ID */
function partnerSheetIds_() {
  var map = {}, def = str_(prop_('PARTNER_SHEET_ID', ''), 100).trim();
  try { var m = JSON.parse(String(prop_('PARTNER_SHEETS', '{}'))); Object.keys(m).forEach(function (k) { map[String(k).toLowerCase()] = String(m[k]); }); } catch (e) { map = {}; }
  if (Object.keys(map).length) def = '';       // PARTNER_SHEETS があるときは、既定のシート（PARTNER_SHEET_ID）へは切り替えない（登録の無いパートナーの案件を、別のパートナーのシートへ書かない）
  return { map: map, def: def };
}
/** そのシートIDを登録しているメールの数（2以上は設定の誤り・細工：どのパートナーの回答か決められない） */
function sheetOwnerCount_(sid) { var s = partnerSheetIds_(), n = 0; Object.keys(s.map).forEach(function (e) { if (s.map[e] === sid) n++; }); return n; }
function partnerSheetFor_(email) {
  var s = partnerSheetIds_(), id = s.map[String(email || '').toLowerCase()] || s.def;
  return id || '';
}
function partnerTable_(id, name, headers) {
  var ss = SpreadsheetApp.openById(id), sh = ss.getSheetByName(name);
  if (!sh) { sh = ss.insertSheet(name); sh.appendRow(headers); sh.setFrozenRows(1); }
  var values = sh.getDataRange().getValues(), head = (values[0] || []).map(function (h) { return String(h).trim(); }), rows = [];
  for (var i = 1; i < values.length; i++) { var o = {}; for (var c = 0; c < head.length; c++) o[head[c]] = values[i][c] === undefined ? '' : values[i][c]; rows.push({ n: i + 1, o: o }); }
  return { sheet: sh, headers: head, rows: rows };
}
function dateOnly_(v) {
  if (Object.prototype.toString.call(v) === '[object Date]') return dayStr_(v);
  var m = /^(\d{4})[\/-](\d{1,2})[\/-](\d{1,2})/.exec(String(v || '').trim());
  return m ? m[1] + '/' + pad_(m[2], 2) + '/' + pad_(m[3], 2) : '';
}
function realDate_(s) {        // yyyy/MM/dd が実在する日付か
  var m = /^(\d{4})\/(\d{2})\/(\d{2})$/.exec(s);
  if (!m) return false;
  var d = new Date(Date.UTC(+m[1], +m[2] - 1, +m[3]));
  return d.getUTCFullYear() === +m[1] && d.getUTCMonth() === +m[2] - 1 && d.getUTCDate() === +m[3];
}

var EHIME_MUNI_ = ['松山市', '今治市', '宇和島市', '八幡浜市', '新居浜市', '西条市', '大洲市', '伊予市', '四国中央市', '西予市', '東温市', '上島町', '久万高原町', '松前町', '砥部町', '内子町', '伊方町', '松野町', '鬼北町', '愛南町'];
/** 町名として自然か（漢字・かなの地名だけ。敬称・「方」「宅」・数字・建物名・個人名らしい表記が混ざれば不可） */
function plausibleTown_(town, known) {
  if (!town || town.length > 8 || !/^[\u4e00-\u9fff\u3040-\u30ffー々]+$/.test(town)) return false;
  if (/[方宅様殿氏]|さん|の家|近く|付近|ハイツ|マンション|アパート|コーポ|ビル|荘|メゾン|号|階|室/.test(town)) return false;
  return maskPii_(town, known || []) === town;
}
/** パートナーに書く物件エリア：市町（＋自然な町名）だけ。読み取れない・怪しいときは捨てる（町名を捨てて市町だけにする／市町も不明なら空） */
function safeArea_(addr, free, known) {
  var src = nfkc_(str_(addr, 300)), p = addressParts_(addr), fromFree = false;
  if (!p.municipality) { src = nfkc_(str_(free, 300)); p = addressParts_(free); fromFree = true; }
  if (!p.municipality) return '';
  if (EHIME_MUNI_.indexOf(p.municipality) < 0 && !CARD_PREF_RE_.test(src)) return '';          // 県名の無い自由記述は、愛媛県の市町と一致するときだけ
  if (maskPii_(p.municipality, known) !== p.municipality) return '';
  return p.municipality + (plausibleTown_(p.town, fromFree ? known : []) ? p.town : '');       // 物件住所（住所欄）から取れた町名は、氏名の照合を省く（住所と氏名が同じ字でも町名は残す）。自由記述から取れたときは、氏名の照合も通す
}
/** 案件を協力会社に割り当てる：案件番号の内容を伏字にして、その会社のパートナー用シートの 担当案件 に1行書く。管理者だけが呼ぶ（AdminApp が requireRole_ を通す） */
function assignCaseToPartner_(caseNo, opts, now) {
  now = now || new Date(); opts = opts || {};
  var who = whoHuman_();
  if (!who) return fail_('no_approver', '操作している人を特定できません');
  var cf = findCaseRow_(caseNo);
  if (!cf) return fail_('not_found', '案件が見つかりません');
  var o = cf.row.o, no = String(o['案件番号']);
  if (['失注', '報酬入金'].indexOf(String(o['営業段階'])) >= 0) return fail_('closed', 'この案件は終了しています');
  var hold = caseHoldReason_(o); if (hold) return fail_('case_hold', hold);
  var pid = str_(opts.partnerId, 40).trim(), pr = ((readTable_('協力事業者') || { rows: [] }).rows).filter(function (r) { return String(r.o['受付番号']) === pid; })[0];
  if (!pr) return fail_('partner', '協力事業者が見つかりません');
  if (P_PARTNER_OK.indexOf(String(pr.o['状態'])) < 0) return fail_('partner_status', 'この協力事業者の状態（' + String(pr.o['状態'] || '未設定') + '）では割り当てできません（GREEN または TEST_READY）');
  var email = emailOf_(pr.o['メールアドレス']);
  if (!email) return fail_('partner_email', '協力事業者のメールアドレスが登録されていません');
  var sid = partnerSheetFor_(email);
  if (sid && sheetOwnerCount_(sid) > 1) return fail_('partner_sheet', 'このシートは複数のパートナーに登録されています。パートナーごとに別のシートにしてください');
  if (!sid) return fail_('partner_sheet', 'この協力会社（' + email + '）のパートナー用シートが登録されていません。初期設定の「施工パートナーのシート」で、このパートナーを追加してください');
  var deadline = str_(opts.deadline, 20).trim();
  if (deadline && !realDate_(deadline)) return fail_('invalid', '回答期限は yyyy/MM/dd で入れてください');
  var consent = truthy_(o['顧客同意(共有)']);
  var known = [o['会社名'], normalizeCompanyName_(o['会社名']).length >= 3 ? normalizeCompanyName_(o['会社名']) : '', o['ご担当者名'], o['電話番号'], o['メールアドレス'], /\d/.test(str_(o['物件住所'])) ? o['物件住所'] : ''];
  str_(o['ご担当者名'], 100).split(/[\s　]+/).forEach(function (p) { known.push(p); });
  var work = opts.work === undefined ? str_(o['相談内容'], 300).trim() : str_(opts.work, 300).trim();       // 工事内容：画面では必須（案件の内容を初期値にして入力）。引数が無い古い呼び出しは、案件の相談内容を使う
  if (opts.work !== undefined && work === str_(o['相談内容'], 300).trim() && !extractTrades_(work).length) return fail_('work_required', '工事内容に、問い合わせの文面がそのまま入っています。どの工事か（外壁・屋根・水回りなど）を書いてください');
  if (!work) return fail_('work_required', '工事内容を入れてください（施工パートナーが、対応できるかを判断する材料です）');
  var parts = addressParts_(o['物件住所']), trades = extractTrades_(work + ' ' + String(o['補足説明'] || ''));
  var row = {
    '案件番号': no, '割当日': dayStr_(now), '工事種別': trades.join('・') || cardTrunc_(maskPii_(o['相談の種類'], known), 40), '物件エリア': safeArea_(o['物件住所'], o['物件エリア'], known),
    '建物種別': cardTrunc_(maskPii_(o['物件・建物種別'], known), 40), '修繕内容': cardTrunc_(maskPii_(work, known), 200), '顧客の希望': cardTrunc_(maskPii_(String(o['補足説明'] || '') + ' ' + String(o['緊急度'] || ''), known), 200),
    '希望時期': cardTrunc_(maskPii_(o['希望時期'], known), 40), '写真フォルダURL': consent ? httpsUrl_(o['写真フォルダ']) : '', '現地調査の要否': str_(opts.siteVisit, 10) === '不要' ? '不要' : '要',
    '管理者メモ': cardTrunc_(maskPii_(opts.memo, known), 200), '回答期限': deadline, '状態': '回答待ち', '担当者メール': email, '更新日時': nowStr_(now), '顧客同意(共有)': consent ? '同意済み' : ''
  };
  var ex;
  var res = withLock_(function () {
    partnerTable_(sid, P_ANS_SHEET, P_ANS_HEADERS);       // 回答シートも（無ければ）用意する
    var t = partnerTable_(sid, P_CASE_SHEET, P_CASE_HEADERS);
    ex = t.rows.filter(function (r) { return String(r.o['案件番号']) === no; })[0];
    if (ex) {
      Object.keys(row).forEach(function (k) { if (t.headers.indexOf(k) >= 0 && k !== '状態') setCellByName_(t.sheet, t.headers, ex.n, k, cellFor_(k, row[k])); });
      if (['取消', '失注', '完了', '終了'].indexOf(String(ex.o['状態'])) >= 0 && t.headers.indexOf('状態') >= 0) setCellByName_(t.sheet, t.headers, ex.n, '状態', '回答待ち');       // 担当を戻したときは、もう一度回答できるようにする
      return { reassigned: true };
    }
    appendObj_(t.sheet, t.headers, row);
    return { reassigned: false };
  });
  var prevPid = String(o['施工パートナーID'] || '');
  var oldSheets = {};
  partnerIdsForCase_(no, prevPid).forEach(function (q) { var s = partnerSheetOfPid_(q); if (s && s !== sid) oldSheets[s] = true; });       // これまでにこの案件を預けたすべてのシート（今回のシート以外）
  Object.keys(oldSheets).forEach(function (s) { closeSheetRow_(s, no, '取消', true); });
  partnerIdsForCase_(no, prevPid).forEach(function (q) { if (q !== pid) createDriveUnshareTask_(no, q, '担当を変更したため（前のパートナー）', now); });                                                  // 担当を変えたら、前のパートナーのシートの案件は閉じ、写真リンク・個人に関わる欄を消す
  setCaseCell_(cf, '施工パートナーID', pid);
  if (String(o['営業段階']) === '案件相談') moveCaseStage_(no, '施工側確認', '施工パートナーへ割り当て', who);
  logHistory_('案件', no, '施工パートナー割当', String(o['施工パートナーID'] || ''), pid + (consent ? '（同意あり・写真フォルダ共有）' : '（同意なし・写真フォルダは共有しない）'), '案件を協力会社に割り当て', now);
  return { ok: true, caseNo: no, partnerId: pid, reassigned: res.reassigned, photoShared: !!row['写真フォルダURL'] };
}
/** 管理側で担当案件の行を変えたら、更新日時を書く（パートナーの古い画面からの上書きを、パートナー側が検出する）。列が無いシートでは何もしない */
function stampPartnerRow_(t, rowN, now) { if (t.headers.indexOf('更新日時') >= 0) setCellByName_(t.sheet, t.headers, rowN, '更新日時', cellFor_('更新日時', nowStr_(now || new Date()))); }
function partnerRows_(sid, name, headers) { try { return partnerTable_(sid, name, headers); } catch (e) { return null; } }

/** 回答1行の検証。返値 {ok, reason} または {ok:true, kind, apply:{…}}。値は信頼しない */
function validatePartnerAnswer_(a, assigned, master, now, sheetId) {
  var kind = String(a['種別'] || '').trim();
  if (P_KINDS.indexOf(kind) < 0) return { ok: false, reason: '種別が不正' };
  if (!assigned) return { ok: false, reason: '担当外の案件（担当案件にない）' };
  if (!master) return { ok: false, reason: '案件が台帳にありません' };
  var mpid = str_(master.row.o['施工パートナーID']).trim();
  if (!mpid) return { ok: false, reason: '台帳で担当が割り当てられていない案件' };
  // パートナー用シートは信頼しない：台帳の担当パートナーのシートに書かれた、そのパートナー本人の回答だけを受け付ける
  var pe = partnerEmailOfPid_(mpid);
  if (!pe || !sheetId || partnerSheetFor_(pe) !== sheetId || sheetOwnerCount_(sheetId) > 1) return { ok: false, reason: '台帳の担当パートナーのシートではない（担当外）' };
  var by = emailOf_(a['回答者メール']);
  if (!by || by !== pe || by !== emailOf_(assigned.o['担当者メール'])) return { ok: false, reason: '回答者が担当者ではない' };
  // 終了かどうかは、台帳の段階で決める（パートナーが書ける「状態」は見ない）
  var stg = String(master.row.o['営業段階'] || '');
  if (stg === '失注') return { ok: false, reason: '受付不可（失注）', history: true };
  // 成約の段階では、お金に関わらない施工の連絡（日程・進み具合・完了報告・連絡）だけ受け付ける。見積・対応可否・現地確認日は受け付けない。施工完了以降は、すべて受け付けない
  var sti = STAGE_ORDER_.indexOf(stg);
  if (sti > STAGE_ORDER_.indexOf('成約') || (sti === STAGE_ORDER_.indexOf('成約') && P_AFTER_WON_.indexOf(kind) < 0)) return { ok: false, reason: '受付不可（成約済み）', history: true };
  var v = str_(a['値'], 300).trim(), memo = str_(a['メモ'], 1000).trim(), today = dayStr_(now), max = dayStr_(new Date(now.getTime() + 1100 * 86400000));
  var dateOk = function (s, notBefore, maxDays) { var d = dateOnly_(s), mx = maxDays ? dayStr_(new Date(now.getTime() + maxDays * 86400000)) : max; return d && realDate_(d) && d >= (notBefore || '2020/01/01') && d <= mx ? d : ''; };
  var out = { ok: true, kind: kind, value: v, memo: memo, at: a['日時'] };
  if (memo.length > 1000 || /[\u0000-\u0008\u000b\u000c\u000e-\u001f]/.test(memo)) return { ok: false, reason: 'メモが長すぎる・制御文字' };
  if (kind === '対応可否') {
    if (P_FEAS.indexOf(v) < 0) return { ok: false, reason: '対応可否の値が不正' };
    if (v !== '対応可' && !memo) return { ok: false, reason: '条件・理由が必要' };
  } else if (kind === '現地確認日') {
    var d1 = dateOk(a['日付'] || v, today); if (!d1) return { ok: false, reason: '現地確認日が不正（実在する日付・過去不可）' }; out.date = d1;
  } else if (kind === '見積') {
    var amt = yen_(typeof a['金額'] === 'number' ? a['金額'] : String(a['金額']).trim()); if (amt === null) return { ok: false, reason: '見積金額が不正（1〜9,000,000,000 の整数）' }; out.amount = amt;
  } else if (kind === '施工日程') {
    var d2 = dateOk(a['日付'], undefined, 366); if (!d2) return { ok: false, reason: '開始日が不正（実在する日付・1年より先は不可）' }; out.date = d2;
    var m = /〜(\d{4}[\/-]\d{1,2}[\/-]\d{1,2})$/.exec(v);
    if (v.indexOf('〜') >= 0) { var d3 = m ? dateOk(m[1], d2, 366) : ''; if (!d3) return { ok: false, reason: '終了予定日が不正' }; out.endDate = d3; }
  } else if (kind === '進捗') {
    if (P_PROGRESS.indexOf(v) < 0) return { ok: false, reason: '進捗の値が不正' };
  } else if (kind === '完了') {
    var url = str_(a['写真フォルダURL'], 300).trim();
    if (url && !httpsUrl_(url)) return { ok: false, reason: '写真フォルダURLが不正（https のみ）' };
    if (!url && !memo) return { ok: false, reason: '写真フォルダURLかメモが必要' };
    out.photoUrl = url;
  } else if (kind === '報告') {
    if (P_REPORT.indexOf(v) < 0) return { ok: false, reason: '報告の種類が不正' };
    if (!memo) return { ok: false, reason: '報告の内容が必要' };
  }
  return out;
}
// ---- 営業段階の遷移表（サーバー側で強制）。飛ばし・戻しは「訂正」（adminCorrect：理由が必須・履歴に残る）だけ ----
var STAGE_NEXT_ = { '案件相談': ['施工側確認', '失注'], '施工側確認': ['現地調査', '見積提出', '失注'], '現地調査': ['見積提出', '失注'], '見積提出': ['成約', '失注'], '成約': ['施工完了'], '施工完了': ['報酬請求'], '報酬請求': ['報酬入金'], '報酬入金': [], '失注': [] };
var STAGE_ORDER_ = ['案件相談', '施工側確認', '現地調査', '見積提出', '成約', '施工完了', '報酬請求', '報酬入金'];
function moveCaseStage_(no, stage, reason, who) {
  var f = findCaseRow_(no);
  if (!f) return fail_('not_found', '案件が見つかりません');
  var cur = String(f.row.o['営業段階'] || '案件相談');
  if (cur === stage) return { ok: true, stage: stage, unchanged: true };
  if ((STAGE_NEXT_[cur] || []).indexOf(stage) < 0) return fail_('stage_order', '段階は順番に進めます（「' + cur + '」→「' + stage + '」はできません）。飛ばす・戻すときは「訂正」から、理由を書いて行います');
  return setCaseSalesStage_(no, stage, reason, who);
}
/** パートナーの回答に応じて、段階を（見積提出まで）1つずつ進める。戻さない・飛ばさない */
function advanceCaseStage_(no, stage, who, reason) {
  var target = STAGE_ORDER_.indexOf(stage);
  for (var i = 0; i < 8; i++) {
    var f = findCaseRow_(no);
    if (!f) return;
    var cur = STAGE_ORDER_.indexOf(String(f.row.o['営業段階']));
    if (cur < 0 || cur >= target) return;
    var nxt = STAGE_ORDER_[cur + 1];
    if (cur + 1 < target && nxt === '現地調査' && target === 3 && String(f.row.o['営業段階']) === '施工側確認') nxt = stage;      // 現地調査が不要な案件は、施工側確認から直接
    var r = moveCaseStage_(no, nxt, reason, who);
    if (!r.ok) return;
  }
}
/** 案件を預けた（預けたことのある）パートナーID：今の担当＋判断履歴の「施工パートナー割当」から集める */
function partnerIdsForCase_(no, curPid) {
  var ids = {}; if (String(curPid || '').trim()) ids[String(curPid).trim()] = true;
  ((readTable_(HISTORY_SHEET) || { rows: [] }).rows).forEach(function (h) {
    if (String(h.o['対象シート']) !== '案件' || String(h.o['対象ID']) !== String(no) || String(h.o['項目']) !== '施工パートナー割当') return;
    var b = String(h.o['変更前'] || '').trim(), a = String(h.o['変更後'] || '').split('（')[0].trim();
    if (/^PTN-/.test(b)) ids[b] = true; if (/^PTN-/.test(a)) ids[a] = true;
  });
  return Object.keys(ids);
}
function partnerSheetOfPid_(pid) {
  var pr = ((readTable_('協力事業者') || { rows: [] }).rows).filter(function (r) { return String(r.o['受付番号']) === String(pid); })[0];
  return pr ? partnerSheetFor_(emailOf_(pr.o['メールアドレス'])) : '';
}
function partnerEmailOfPid_(pid) {
  var pr = ((readTable_('協力事業者') || { rows: [] }).rows).filter(function (r) { return String(r.o['受付番号']) === String(pid); })[0];
  return pr ? emailOf_(pr.o['メールアドレス']) : '';
}
var P_PERSONAL_COLS_ = ['写真フォルダURL', '顧客同意(共有)', '修繕内容', '顧客の希望', '管理者メモ'];
/** 1つのパートナー用シートの、その案件の行を直す。state＝状態（空なら変えない）／wipe＝写真リンクと個人に関わる欄を消す／photoOnly＝写真リンクと同意の印だけ消す。返値：行があったか */
function closeSheetRow_(sid, no, state, wipe, photoOnly) {
  return withLock_(function () {
    var t = partnerTable_(sid, P_CASE_SHEET, P_CASE_HEADERS), row = t.rows.filter(function (r) { return String(r.o['案件番号']) === String(no); })[0];
    if (!row) return false;
    if (state) setCellByName_(t.sheet, t.headers, row.n, '状態', state);
    if (wipe || photoOnly) (photoOnly ? ['写真フォルダURL', '顧客同意(共有)'] : P_PERSONAL_COLS_).forEach(function (k) { if (t.headers.indexOf(k) >= 0) setCellByName_(t.sheet, t.headers, row.n, k, ''); });
    stampPartnerRow_(t, row.n);
    return true;
  });
}
/** パートナー用シートの「状態」を閉じる（完了・失注・取消・終了）。閉じるとパートナーは回答を出せない。wipe なら、これまでに預けたすべてのシートで、写真リンクと個人に関わる欄も消す。返値 {ok, closed} */
function setPartnerCaseState_(no, partnerId, state, wipe) {
  var own = partnerSheetOfPid_(partnerId);
  return withLock_(function () {
    var closed = own ? closeSheetRow_(own, no, state, !!wipe) : false;
    if (wipe) partnerIdsForCase_(no, partnerId).forEach(function (q) { var s = partnerSheetOfPid_(q); if (s && s !== own) closeSheetRow_(s, no, '', true); });
    return { ok: true, closed: closed };
  });
}
function closePartnerCase_(no, state) {
  var f = findCaseRow_(no);
  if (!f || !String(f.row.o['施工パートナーID'] || '').trim()) return { ok: true, closed: false };
  var r = setPartnerCaseState_(no, String(f.row.o['施工パートナーID']), state, ['終了', '成約済み'].indexOf(state) < 0);       // 成約（終了・成約済み）では、施工に必要な内容は消さない。失注・完了では消す
  if (['完了', '失注', '取消'].indexOf(state) >= 0) createDriveUnshareTask_(no, String(f.row.o['施工パートナーID']), '案件が終了したため（' + state + '）', new Date());
  if (r.closed) logHistory_('案件', String(no), 'パートナー用シートの状態', '', state, 'パートナーがこれ以上回答できないよう、案件を閉じた', new Date());
  return r;
}
/** 顧客の同意の取り消し・付与を、パートナー用シートの写真フォルダのリンクに反映する。取り消しは、これまでに預けたすべてのシートからリンクを消す。Driveの共有設定は人が行う */
function syncPartnerConsent_(no, consent) {
  var f = findCaseRow_(no);
  if (!f || !String(f.row.o['施工パートナーID'] || '').trim()) return { ok: true, synced: false };
  var cur = String(f.row.o['施工パートナーID']);
  return withLock_(function () {
    var synced = false;
    if (!consent) { partnerIdsForCase_(no, cur).forEach(function (q) { var s = partnerSheetOfPid_(q); if (s && closeSheetRow_(s, no, '', false, true)) synced = true; createDriveUnshareTask_(no, q, '顧客の同意が取り消されたため', new Date()); }); return { ok: true, synced: synced }; }
    var sid = partnerSheetOfPid_(cur);
    if (!sid) return { ok: true, synced: false };
    var t = partnerTable_(sid, P_CASE_SHEET, P_CASE_HEADERS), row = t.rows.filter(function (r) { return String(r.o['案件番号']) === String(no); })[0];
    if (!row) return { ok: true, synced: false };
    setCellByName_(t.sheet, t.headers, row.n, '写真フォルダURL', cellFor_('写真フォルダURL', httpsUrl_(f.row.o['写真フォルダ'])));
    if (t.headers.indexOf('顧客同意(共有)') >= 0) setCellByName_(t.sheet, t.headers, row.n, '顧客同意(共有)', '同意済み');
    stampPartnerRow_(t, row.n);
    return { ok: true, synced: true };
  });
}
/** 検証済みの回答をマスター台帳へ反映する。段階は進めるだけ（成約・報酬請求・入金はパートナーからは変えられない） */
function applyPartnerAnswer_(r, no, id, now) {
  var proposed = false, f = findCaseRow_(no), nowS = nowStr_(now), who = 'パートナー取込', note = function (t) { appendCaseMemo_(no, 'パートナー回答（' + r.kind + '）：' + t); };
  var setCol = function (h, v) { var g = findCaseRow_(no); if (g) setCaseCell_(g, h, v); };
  if (r.kind === '対応可否') { setCol('対応可否回答（feasibility_at）', nowS); note(r.value + (r.memo ? '／' + r.memo : '')); if (r.value !== '対応不可') advanceCaseStage_(no, '施工側確認', who, 'パートナーの回答'); }
  else if (r.kind === '現地確認日') { setCol('現調日確定（site_visit_scheduled_at）', r.date); note(r.date + (r.memo ? '／' + r.memo : '')); advanceCaseStage_(no, '現地調査', who, 'パートナーが現地調査日を登録'); }
  else if (r.kind === '見積') {
    // パートナーの金額は台帳の見積金額を直接変えない（「パートナー提示額」として記録するだけ）。採用は管理者が、管理画面で adminQuote から行う。新しさの比較にパートナーが書ける日時は使わない
    recordHistory_('案件', no, 'パートナー提示額', '', r.amount + '円（候補・台帳の見積金額 ' + (yen_(f.row.o['見積金額']) === null ? '未記録' : f.row.o['見積金額'] + '円') + ' は変えていません）', 'パートナー取込', '回答 ' + id + '：管理画面で確認して、採用するときに見積として記録する', now);
    note(r.amount + '円（税抜）' + (r.memo ? '／' + r.memo : '') + '＝パートナー提示額（候補）。台帳の見積には入れていません。管理画面で確認して採用する');
    proposed = true; }
  else if (r.kind === '施工日程') { if (String(f.row.o['着工（work_start_at）'] || '').trim()) recordHistory_('案件', no, 'パートナー提示の施工日程', '', r.date + (r.endDate ? '〜' + r.endDate : '') + '（台帳の着工日 ' + dayOrBlank_(f.row.o['着工（work_start_at）']) + ' は変えていません）', 'パートナー取込', '回答 ' + id + '：着工日が記録済みのため、台帳は変えない', now); else setCol('着工（work_start_at）', r.date); note('開始 ' + r.date + (r.endDate ? '・完了予定 ' + r.endDate : '') + (r.memo ? '／' + r.memo : '')); }
  else if (r.kind === '進捗') {
    if (r.value === '発注済') { if (!String(f.row.o['発注（ordered_at）'] || '').trim()) setCol('発注（ordered_at）', nowS); }
    else if (r.value === '着工') { if (!String(f.row.o['着工（work_start_at）'] || '').trim()) setCol('着工（work_start_at）', nowS); }
    note(r.value + (r.memo ? '／' + r.memo : ''));
  } else if (r.kind === '完了') {
    // 台帳の完了日・段階は、パートナーの報告では変えない（管理者が確認して「施工完了」にしたときだけ入る）。報告は履歴と案件メモに残す
    if (r.photoUrl) setCol('写真報告（report_at）', nowS);
    recordHistory_('案件', no, 'パートナー完了報告日', '', dayStr_(now) + (r.photoUrl ? '・完了写真あり' : '・写真なし（メモのみ）'), 'パートナー取込', '回答 ' + id + '：パートナーの完了報告（台帳の完了日は変えていません）', now);
    note('完了報告' + (r.photoUrl ? '・完了写真あり（' + r.photoUrl + '）' : '') + (r.memo ? '／' + r.memo : '') + '。施工完了にするかは管理画面で確認する');
  } else if (r.kind === '報告') note(r.value + '／' + r.memo);
  recordHistory_('案件', no, 'パートナー回答 ' + id, '', r.kind + '：' + str_(r.value, 60), 'パートナー取込', '回答の取り込み', now);
  return { ok: true, proposed: proposed };
}
/** パートナー用シートの回答を取り込む（時間トリガー・ボタン）。検証に通った行だけ反映し、取込済／取込エラーを書き戻す。全体をひとつのロックの中で行う（同時実行で二重に反映しない） */
function pullPartnerResponses_(now) {
  now = now || new Date();
  return withLock_(function () {
  var ids = {}, s = partnerSheetIds_();
  Object.keys(s.map).forEach(function (e) { ids[s.map[e]] = true; });
  if (s.def) ids[s.def] = true;
  var res = { ok: true, sheets: Object.keys(ids).length, imported: 0, errors: 0, skipped: 0, details: [] };
  if (!res.sheets) return { ok: false, error: 'not_configured', message: 'パートナー用シート（PARTNER_SHEETS／PARTNER_SHEET_ID）が未設定です' };
  var hist = (readTable_(HISTORY_SHEET) || { rows: [] }).rows;
  Object.keys(ids).forEach(function (sid) {
    var cases, ans;
    try { cases = partnerTable_(sid, P_CASE_SHEET, P_CASE_HEADERS); ans = partnerTable_(sid, P_ANS_SHEET, P_ANS_HEADERS); } catch (e) { res.details.push({ sheet: sid.slice(0, 6) + '…', error: 'シートを開けません' }); res.errors++; return; }
    var done = 0;
    ans.rows.forEach(function (r) {
      var st = String(r.o['取込状態'] || '').trim();
      if (st && st !== '未取込') return;
      if (done >= P_MAX_ROWS) { res.skipped++; return; }
      done++;
      var id = str_(r.o['回答ID'], 200).trim(), no = str_(r.o['案件番号'], 60).trim();
      var mark = function (text) { setCellByName_(ans.sheet, ans.headers, r.n, '取込状態', cellFor_('取込状態', text)); };
      var fail = function (why, rec) { mark('取込エラー：' + why); res.errors++; res.details.push({ id: id, caseNo: no, error: why }); if (rec) recordHistory_('案件', no, 'パートナー回答 ' + id, '', why, 'パートナー取込', '台帳の段階により受け付けなかった（' + str_(r.o['種別'], 20) + '）', now); };
      if (!/^[A-Za-z0-9_\-]{4,100}$/.test(id)) return fail('回答IDが不正');
      if (hist.some(function (h) { return String(h.o['項目']) === 'パートナー回答 ' + id; })) return fail('回答IDが取込済みと重複');
      var assigned = cases.rows.filter(function (c) { return String(c.o['案件番号']) === no; })[0];
      var master = findCaseRow_(no);
      var v = validatePartnerAnswer_(r.o, assigned, master, now, sid);
      if (!v.ok) { if (v.history) hist.push({ o: { '項目': 'パートナー回答 ' + id } }); return fail(v.reason, v.history); }
      var ap = applyPartnerAnswer_(v, no, id, now);
      if (!ap.ok) return fail('反映できません（' + (ap.error || '') + (ap.fields ? '：' + ap.fields.join('、') : '') + '）');
      hist.push({ o: { '項目': 'パートナー回答 ' + id } });
      mark(ap.proposed ? '取込済（パートナー提示額として記録）' : '取込済'); res.imported++; if (ap.proposed) res.proposed = (res.proposed || 0) + 1;
    });
  });
  if (res.imported || res.errors) logHistory_('案件', 'PARTNER', 'パートナー回答の取込', '', res.imported + '件取込・' + res.errors + '件エラー', 'パートナー用シートからの取り込み', now);
  return res;
  });
}
/** 管理画面用：担当案件と、案件ごとの最新の回答 */
function partnerStatus_() {
  var s = partnerSheetIds_(), ids = {};
  Object.keys(s.map).forEach(function (e) { ids[s.map[e]] = true; }); if (s.def) ids[s.def] = true;
  var out = [], pending = 0;
  Object.keys(ids).forEach(function (sid) {
    var cases = partnerRows_(sid, P_CASE_SHEET, P_CASE_HEADERS), ans = partnerRows_(sid, P_ANS_SHEET, P_ANS_HEADERS);
    if (!cases) return;
    cases.rows.forEach(function (c) {
      var no = String(c.o['案件番号']), mine = ans ? ans.rows.filter(function (a) { return String(a.o['案件番号']) === no; }) : [], latest = {};
      mine.forEach(function (a) { latest[String(a.o['種別'])] = { kind: String(a.o['種別']), value: String(a.o['値'] || ''), amount: a.o['金額'] === '' ? '' : Number(a.o['金額']), date: dateOnly_(a.o['日付']), photo: String(a.o['写真フォルダURL'] || ''), memo: String(a.o['メモ'] || ''), state: String(a.o['取込状態'] || '未取込') }; });
      var unread = mine.filter(function (a) { return !/^(取込済|取込エラー)/.test(String(a.o['取込状態'] || '')); }).length; pending += unread;
      out.push({ caseNo: no, assignedAt: dateOnly_(c.o['割当日']), state: String(c.o['状態']), email: String(c.o['担当者メール'] || ''), deadline: dateOnly_(c.o['回答期限']), latest: latest, unimported: unread, errors: mine.filter(function (a) { return /^取込エラー/.test(String(a.o['取込状態'] || '')); }).map(function (a) { return String(a.o['取込状態']); }) });
    });
  });
  return { items: out, pending: pending, configured: Object.keys(ids).length > 0 };
}
function installPartnerPullTrigger_() {
  ScriptApp.getProjectTriggers().forEach(function (t) { if (t.getHandlerFunction() === 'pullPartnerResponsesTrigger_') ScriptApp.deleteTrigger(t); });
  ScriptApp.newTrigger('pullPartnerResponsesTrigger_').timeBased().everyMinutes(15).create();
  return { ok: true };
}
/** トリガー用（時間トリガーは管理者本人の権限で動く） */
function pullPartnerResponses() { guardAdmin_(); return pullPartnerResponses_(new Date()); }
/** 時間トリガー専用（15分おき） */
function pullPartnerResponsesTrigger_() { return pullPartnerResponses_(new Date()); }

// ---------------------------------------------------------------------
// 案件の金額・段階の「訂正」（完了・成約済みの案件を直す唯一の入口）。理由が必須で、変更前後・変更者・日時・理由が履歴に残る
// ---------------------------------------------------------------------
/** 要再計算の報酬の「差額の調整」：新しい成約金額で報酬を計算し直して、報酬カードを更新する。入金済みなら、入金額との差異を出す。理由が必須・履歴に残す */
function adjustFee_(feeId, reason, now) {
  now = now || new Date();
  var who = whoHuman_(), why = str_(reason, 300).trim();
  if (!who) return fail_('no_approver', '操作している人を特定できません');
  if (why.length < 4) return fail_('reason', '調整の理由を書いてください（4文字以上）');
  return withLock_(function () {
    var fe = findFeeRow_(feeId);
    if (!fe) return fail_('not_found', '報酬が見つかりません');
    var o = fe.row.o, t = fe.table, st = String(o['状態']);
    if (st === '取消') return fail_('cancelled', '取消済みの報酬です');
    if (!truthy_(o['要再計算'])) return fail_('not_needed', 'この報酬は再計算の必要がありません');
    var cf = findCaseRow_(String(o['案件ID']));
    var amount = cf ? yen_(cf.row.o['成約金額']) : null;
    if (amount === null) return fail_('no_amount', '案件の成約金額が見つかりません');
    var c = calcFee_(amount, o['報酬率'], prop_('FEE_ROUNDING', 'floor'), prop_('TAX_RATE', '0.10'));
    if (!c.ok) return fail_('rate', '報酬率が確定していません');
    var oldTotal = Number(o['報酬額(税込)']) || 0, vals = { '成約金額(税抜)': amount, '報酬額(税抜)': c.fee, '消費税': c.tax, '報酬額(税込)': c.total, '要再計算': '' }, diff = null, status = st;
    var paid = o['入金額'] === '' || o['入金額'] === undefined ? null : yen_(o['入金額']);
    if (paid !== null && st !== '未請求' && st !== '請求済') { var rec = reconcile_(c.total, paid); if (rec.ok) { diff = rec.diff; status = rec.status; vals['差異'] = rec.diff; vals['状態'] = rec.status; } }
    vals['メモ'] = (String(o['メモ'] || '') ? String(o['メモ']) + '／' : '') + '【差額の調整】' + oldTotal + '円 → ' + c.total + '円（' + why + '）' + (diff !== null ? '。入金額との差異 ' + diff + '円' : '');
    Object.keys(vals).forEach(function (k) { if (t.headers.indexOf(k) >= 0) setCellByName_(t.sheet, t.headers, fe.row.n, k, cellFor_(k, vals[k])); });
    recordHistory_('報酬台帳', String(o['報酬ID']), '差額の調整', oldTotal + '円', c.total + '円', who, why + (diff !== null ? '（入金額との差異 ' + diff + '円・状態 ' + status + '）' : ''), now);
    return { ok: true, id: String(o['報酬ID']), oldTotal: oldTotal, newTotal: c.total, diff: diff, state: status };
  });
}
var CORRECT_FIELDS_ = ['見積金額', '成約金額', '成約日', '完了日', '営業段階'];
function correctCase_(no, field, newValue, reason, now) {
  now = now || new Date();
  var why = str_(reason, 300).trim(), who = whoHuman_();
  if (!who) return fail_('no_approver', '操作している人を特定できません');
  if (why.length < 4) return fail_('reason', '訂正の理由を書いてください（なぜ直すのか。4文字以上）');
  if (CORRECT_FIELDS_.indexOf(field) < 0) return fail_('invalid', '訂正できる項目は ' + CORRECT_FIELDS_.join('・') + ' です');
  return withLock_(function () {
    var f = findCaseRow_(no);
    if (!f) return fail_('not_found', '案件が見つかりません');
    var o = f.row.o, cn = String(o['案件番号']), stage = String(o['営業段階']), oldV, newV, col;
    if (field === '見積金額' || field === '成約金額') { newV = yen_(newValue); if (newV === null) return fail_('invalid', YEN_ERROR); col = field; oldV = o[field]; }
    else if (field === '成約日' || field === '完了日') { newV = str_(newValue, 20).replace(/-/g, '/'); if (!realDate_(newV)) return fail_('invalid', '日付は実在する日付で入れてください'); col = field === '成約日' ? '発注（ordered_at）' : '完了（completed_at）'; oldV = o[col] ? dayStr_(cellDate_(o[col]) || now) : ''; }
    else { newV = str_(newValue, 20); if (SALES_CASE_STAGES.indexOf(newV) < 0) return fail_('invalid', '段階が不正です'); col = '営業段階'; oldV = stage; }
    var holdC = caseHoldReason_(o);
    if (holdC && !(field === '営業段階' && ['案件相談', '失注'].indexOf(newV) >= 0)) return fail_('case_hold', holdC);       // 保留中・対象外の案件は、「訂正」でも先へ進めない
    if (field === '営業段階' && STAGE_ORDER_.indexOf(newV) >= STAGE_ORDER_.indexOf('成約') && (yen_(o['成約金額']) === null || !truthy_(o['成約']))) return fail_('contract_required', '成約以降への訂正は、成約金額と成約の記録が必要です（先に「成約にする」から記録します）');
    if (field === '成約金額' && STAGE_ORDER_.indexOf(stage) < STAGE_ORDER_.indexOf('成約')) return fail_('invalid', 'まだ成約していません（成約は「成約にする」で記録します）');
    if (field === '完了日' && STAGE_ORDER_.indexOf(stage) < STAGE_ORDER_.indexOf('施工完了')) return fail_('invalid', 'まだ施工完了ではありません');
    if (String(oldV) === String(newV)) return fail_('invalid', '値が変わっていません');
    setCaseCell_(f, col, newV);
    recordHistory_('案件', cn, '訂正：' + field, oldV, newV, who, why, now);
    var out = { ok: true, field: field, old: oldV, value: newV, fee: '' };
    if (field === '成約金額') {                                                    // 報酬台帳：未請求なら同じロックの中で再計算、請求済み以降は「要再計算」の印（黙って食い違わせない）
      var t = mustTable_('報酬台帳'), fee = t.rows.filter(function (r) { return String(r.o['案件ID']) === cn && String(r.o['状態']) !== '取消'; })[0];
      if (fee) {
        var st = String(fee.o['状態']), rate = prop_('FEE_RATE', ''), c = calcFee_(newV, rate, prop_('FEE_ROUNDING', 'floor'), prop_('TAX_RATE', '0.10'));
        if (st === '未請求' && c.ok) {
          ['成約金額(税抜)', '報酬額(税抜)', '消費税', '報酬額(税込)', '要再計算'].forEach(function (k, i) { setCellByName_(t.sheet, t.headers, fee.n, k, [newV, c.fee, c.tax, c.total, ''][i]); });
          recordHistory_('報酬台帳', String(fee.o['報酬ID']), '再計算', fee.o['報酬額(税込)'], c.total, who, '成約金額の訂正に伴う再計算：' + why, now); out.fee = '再計算しました';
        } else {
          setCellByName_(t.sheet, t.headers, fee.n, '要再計算', 'TRUE'); setCellByName_(t.sheet, t.headers, fee.n, 'メモ', cellFor_('メモ', (String(fee.o['メモ'] || '') ? String(fee.o['メモ']) + '／' : '') + '【要再計算】成約金額が ' + oldV + ' → ' + newV + ' に訂正されました（' + why + '）'));
          recordHistory_('報酬台帳', String(fee.o['報酬ID']), '要再計算', '', 'TRUE', who, '成約金額の訂正（' + st + 'のため自動では変えない）：' + why, now); out.fee = '報酬は「要再計算」にしました（' + st + '）';
        }
      }
    }
    return out;
  });
}

// =====================================================================
// 確認タスク：Drive写真フォルダの共有を解除する（人が行う）。Drive の共有設定は、コードでは一切変えない
// =====================================================================
function taskTable_() { ensureSheet_(SpreadsheetApp.openById(prop_('SHEET_ID')), TASK_SHEET, TASK_HEADERS); return mustTable_(TASK_SHEET); }
function openTasks_() { return ((readTable_(TASK_SHEET) || { rows: [] }).rows).filter(function (r) { return String(r.o['状態']) === '未完了'; }); }
/** 同意の取り消し・担当の変更（前のパートナー）・案件の終了のときに、「共有の解除」タスクを作る。フォルダのリンクが無い案件、同じ案件×パートナーで未完了のものがあるときは作らない */
function createDriveUnshareTask_(no, pid, reason, now) {
  now = now || new Date(); pid = String(pid || '').trim();
  var f = findCaseRow_(no); if (!f || !pid) return null;
  var url = httpsUrl_(f.row.o['写真フォルダ']); if (!url) return null;
  var name = partnerLabel_(pid);
  return withLock_(function () {
    var t = taskTable_(), ex = t.rows.filter(function (r) { return String(r.o['種別']) === 'Drive共有の解除' && String(r.o['案件番号']) === String(no) && String(r.o['パートナーID']) === pid && String(r.o['状態']) === '未完了'; })[0];
    if (ex) return String(ex.o['タスクID']);
    var id = nextSeqId_('T', 4);
    appendObj_(t.sheet, t.headers, { 'タスクID': id, '種別': 'Drive共有の解除', '案件番号': String(no), 'パートナーID': pid, 'パートナー名': name, 'フォルダURL': url, '状態': '未完了', '作成日時': nowStr_(now), '理由': str_(reason, 200) });
    recordHistory_('案件', String(no), '確認タスク作成', '', 'Drive写真フォルダの共有を解除（' + name + '）', currentUser_(), str_(reason, 200), now);
    return id;
  });
}
/** 「解除した」：人が Drive で共有を外したあとに押す。だれが・いつを履歴に残す */
function completeTask_(taskId, now) {
  now = now || new Date();
  var who = whoHuman_(); if (!who) return fail_('no_approver', '操作している人を特定できません');
  return withLock_(function () {
    var t = taskTable_(), r = t.rows.filter(function (x) { return String(x.o['タスクID']) === String(taskId); })[0];
    if (!r) return fail_('not_found', 'タスクが見つかりません');
    if (String(r.o['状態']) === '完了') return fail_('already', 'すでに完了しています');
    setCellByName_(t.sheet, t.headers, r.n, '状態', '完了'); setCellByName_(t.sheet, t.headers, r.n, '完了者', who); setCellByName_(t.sheet, t.headers, r.n, '完了日時', nowStr_(now));
    recordHistory_('案件', String(r.o['案件番号']), '確認タスク完了', 'Drive写真フォルダの共有を解除（' + r.o['パートナー名'] + '）', '解除した', who, '人がDriveで共有を外したと記録（' + nowStr_(now) + '）', now);
    return { ok: true, id: String(taskId) };
  });
}

// =====================================================================
// 施工パートナー候補（顧客の営業先とは別管理）。顧客向けの営業文面・下書き・承認・今日の営業には、決して入らない
// =====================================================================
function candidateRows_() { return ((readTable_(CANDIDATE_SHEET) || { rows: [] }).rows); }
/** その会社名が、施工パートナー候補・協力事業者と同じ会社か（表記ゆれを吸収して照合） */
function isPartnerSideName_(name) {
  var key = normalizeCompanyName_(str_(name, 200)); if (!key || key.length < 2) return false;
  var hit = candidateRows_().some(function (r) { return String(r.o['状態']) !== '見送り' && normalizeCompanyName_(String(r.o['会社名'])) === key; });
  return hit || ((readTable_('協力事業者') || { rows: [] }).rows).some(function (r) { return normalizeCompanyName_(String(r.o['会社名・屋号'] || '')) === key; });
}
function partnerSideNameOfCompany_(c) { return isPartnerSideName_(String(c['法人名'] || '')); }
var CANDIDATE_CSV_REQUIRED_ = ['会社名'];
/** 施工パートナー候補の取り込み（CSV：会社名・工種・市町・出所・状態・根拠URL・根拠メモ・備考）。顧客の営業先（法人）と同じ会社は取り込まない */
function importPartnerCandidates_(csvText, now) {
  now = now || new Date();
  if (typeof csvText !== 'string' || !csvText.trim()) return { ok: false, error: 'empty', message: 'CSV が空です' };
  if (csvText.length > LEAD_MAX_CSV) return { ok: false, error: 'too_large', message: 'CSV が大きすぎます' };
  var parsed = parseCsvEx_(csvText), rows = parsed.rows;
  if (!rows.length) return { ok: false, error: 'empty', message: 'CSV が空です' };
  var head = rows[0].map(function (h) { return nfkc_(h).trim(); });
  if (head.indexOf('会社名') < 0) return { ok: false, error: 'header', message: '見出しがありません：会社名' };
  var res = { ok: true, added: 0, updated: 0, rejected: [] }, companies = ((readTable_('法人') || { rows: [] }).rows);
  for (var i = 1; i < rows.length && i <= LEAD_MAX_ROWS; i++) {
    var o = {}; head.forEach(function (h, j) { o[h] = rows[i][j] === undefined ? '' : String(rows[i][j]).trim(); });
    var name = str_(o['会社名'], 200), key = normalizeCompanyName_(name), st = str_(o['状態'], 20) || '未確認';
    var rej = function (why) { if (res.rejected.length < 30) res.rejected.push({ row: i + 1, name: str_(name, 40), reason: why }); };
    if (!name || key.length < 2) { rej('会社名が空'); continue; }
    if (CANDIDATE_STATES.indexOf(st) < 0) { rej('状態は ' + CANDIDATE_STATES.join('／') + ' から選びます'); continue; }
    if (!str_(o['出所'], 200)) { rej('出所（どこで見つけたか）が必要です'); continue; }
    if (!httpsUrl_(o['根拠URL']) && !str_(o['根拠メモ'], 500)) { rej('根拠（URL か メモ）が必要です'); continue; }
    if (companies.some(function (c) { return normalizeCompanyName_(String(c.o['法人名'])) === key; })) { rej('顧客の営業先（法人）に同じ会社があります。顧客向けと協力会社向けは、混ぜません'); continue; }
    var patch = { '会社名': name, '工種': str_(o['工種'], 100), '市町': str_(o['市町'], 40), '出所': str_(o['出所'], 200), '状態': st, '根拠URL': httpsUrl_(o['根拠URL']), '根拠メモ': str_(o['根拠メモ'], 500), '備考': str_(o['備考'], 300) };
    var up = withLock_(function () {
      var t = ensureCandidateTable_(), ex = t.rows.filter(function (r) { return normalizeCompanyName_(String(r.o['会社名'])) === key; })[0];
      if (ex) { Object.keys(patch).forEach(function (k) { if (t.headers.indexOf(k) >= 0) setCellByName_(t.sheet, t.headers, ex.n, k, cellFor_(k, patch[k])); }); return 'updated'; }
      patch['候補ID'] = nextSeqId_('PC', 4); patch['取込日時'] = nowStr_(now); appendObj_(t.sheet, t.headers, patch); return 'added';
    });
    if (up === 'added') res.added++; else res.updated++;
  }
  logHistory_(CANDIDATE_SHEET, dayStr_(now), '取込', '', res.added + '件追加・' + res.updated + '件更新（拒否 ' + res.rejected.length + '）', '施工パートナー候補の取り込み', now);
  return res;
}
function ensureCandidateTable_() { ensureSheet_(SpreadsheetApp.openById(prop_('SHEET_ID')), CANDIDATE_SHEET, CANDIDATE_HEADERS); return mustTable_(CANDIDATE_SHEET); }

// =====================================================================
// 送付の前提条件（オーナーが1項目ずつ確認して日付を入れる）。未確認がある間は、送信の記録・下書きの作成を拒否する（承認はできる）
// =====================================================================
var SEND_PREREQS_ = [['operator', '運営者情報'], ['domain', 'ドメイン'], ['terms', '事業条件確定'], ['expert', '専門家確認'], ['startdate', '営業開始日（2027/01/06以降）'], ['google', 'Google実環境検証'], ['owner', 'オーナー承認']];
var SEND_START_MIN_ = '2027/01/06';
function sendPrereqMap_() { var m = {}; try { m = JSON.parse(String(prop_('SEND_PREREQS', '{}'))) || {}; } catch (e) { m = {}; } return m; }
/** 「いま」：送付の前提条件（営業開始日）の判定に使う時刻。試験では差し替える（本番は差し替えない） */
function sendNow_() { return new Date(); }
function sendPrereqState_(now) {
  var m = sendPrereqMap_(), today = dayStr_(sendNow_());
  var items = SEND_PREREQS_.map(function (p) {
    var d = String(m[p[0]] || ''), ok = !!d && realDate_(d);
    if (ok && p[0] === 'startdate') {         // 営業開始日：2027/01/06 以降の日付で、しかも今日（日本時間）がその日以降になって初めて有効
      if (d < SEND_START_MIN_) return { key: p[0], label: p[1], date: d, checked: true, ok: false, note: '営業開始日は ' + SEND_START_MIN_ + ' 以降です' };
      if (today < d) return { key: p[0], label: p[1], date: d, checked: true, ok: false, note: '営業開始日（' + d + '）まで送れません' };
    } else if (ok && d > today) return { key: p[0], label: p[1], date: d, checked: true, ok: false, note: '確認した日付が未来です（' + d + '）' };
    return { key: p[0], label: p[1], date: ok ? d : '', checked: ok, ok: ok, note: '' };
  });
  return { items: items, allOk: items.every(function (i) { return i.ok; }), missing: items.filter(function (i) { return !i.ok; }).map(function (i) { return i.label + (i.note && i.date ? '（' + i.note + '）' : ''); }) };
}
/** 送ってはいけない理由（無ければ ''）。前提条件に未確認が1つでもあれば理由を返す */
function sendPrereqProblem_(now) {
  var s = sendPrereqState_(now);
  return s.allOk ? '' : '送付の前提条件が未完了です（未確認：' + s.missing.join('・') + '）。初期設定の「送付の前提条件」を確認してください。承認はできますが、送信の記録・下書きの作成はできません';
}
function setSendPrereq_(key, checked, date, now) {
  now = now || new Date();
  var who = whoHuman_(); if (!who) return fail_('no_approver', '操作している人を特定できません');
  var def = SEND_PREREQS_.filter(function (p) { return p[0] === key; })[0];
  if (!def) return fail_('invalid', '項目が不正です');
  var m = sendPrereqMap_(), before = m[key] || '', d = str_(date, 20).replace(/-/g, '/').trim();
  if (checked) {
    if (!d || !realDate_(d)) return fail_('invalid', '確認した日付（yyyy/MM/dd）を入れてください');
    if (key === 'startdate' && d < SEND_START_MIN_) return fail_('invalid', '営業開始日は ' + SEND_START_MIN_ + ' 以降の日付にしてください');
    if (key !== 'startdate' && d > dayStr_(sendNow_())) return fail_('invalid', '確認した日付は、今日以前にしてください（未来の日付は入れられません）');
    m[key] = d;
  } else delete m[key];
  props_().setProperty('SEND_PREREQS', JSON.stringify(m));
  logHistory_('設定', 'SEND_PREREQS', def[1], before, checked ? d + '（確認：' + who + '）' : '未確認に戻した', '送付の前提条件', now);
  return { ok: true, state: sendPrereqState_(now) };
}

// =====================================================================
// 法人経由の個人所有物件・入居者宅：確認が済むまで保留（割り当て・成約できない）。直接の個人は対象外
// =====================================================================
var INDIV_CHECKS_ = [['契約主体確認', '契約主体'], ['請求先確認', '請求先'], ['施工責任確認', '施工責任'], ['入室許可確認', '入室許可'], ['個人情報共有同意確認', '個人情報共有の同意']];
function caseHoldReason_(o) {
  if (/^対象外/.test(String(o['対象区分'] || ''))) return '対象外（個人直接）の案件です。直接の個人のご相談は、現在は扱いません';
  if (!truthy_(o['個人物件'])) return '';
  var miss = INDIV_CHECKS_.filter(function (c) { return !truthy_(o[c[0]]); }).map(function (c) { return c[1]; });
  return miss.length ? '個人所有物件・入居者宅の確認が済んでいないため、保留です（未確認：' + miss.join('・') + '）。すべて確認するまで、割り当て・成約はできません' : '';
}
function setCaseIndividual_(no, flag, now) {
  var f = findCaseRow_(no); if (!f) return fail_('not_found', '案件が見つかりません');
  var who = whoHuman_(); if (!who) return fail_('no_approver', '操作している人を特定できません');
  withLock_(function () { setCaseCell_(findCaseRow_(no), '個人物件', flag ? 'TRUE' : ''); });
  var pid0 = String(f.row.o['施工パートナーID'] || '').trim();
  if (flag && pid0 && !truthy_(f.row.o['個人物件'])) {       // すでに割り当て済み：パートナー用シートの行を閉じ、写真リンクと個人に関わる欄を消し、Drive共有の解除タスクを作る
    partnerIdsForCase_(no, pid0).forEach(function (q) { var s = partnerSheetOfPid_(q); if (s) closeSheetRow_(s, no, q === pid0 ? '取消' : '', true); createDriveUnshareTask_(no, q, '個人所有物件・入居者宅として保留にしたため', now || new Date()); });
    logHistory_('案件', String(no), 'パートナー用シートの状態', '', '取消', '個人所有物件・入居者宅の確認が済むまで、パートナーへの共有を止めた', now || new Date());
  }
  logHistory_('案件', String(no), '個人所有物件・入居者宅', truthy_(f.row.o['個人物件']) ? '該当' : '', flag ? '該当（確認が済むまで保留）' : '該当しない', '法人経由の個人所有物件・入居者宅の扱い', now || new Date());
  return { ok: true };
}
function setCaseCheck_(no, key, flag, now) {
  var def = INDIV_CHECKS_.filter(function (c) { return c[0] === key; })[0]; if (!def) return fail_('invalid', '確認項目が不正です');
  var f = findCaseRow_(no); if (!f) return fail_('not_found', '案件が見つかりません');
  if (!whoHuman_()) return fail_('no_approver', '操作している人を特定できません');
  withLock_(function () { setCaseCell_(findCaseRow_(no), key, flag ? 'TRUE' : ''); });
  logHistory_('案件', String(no), def[1] + 'の確認', truthy_(f.row.o[key]) ? '確認済み' : '未確認', flag ? '確認済み' : '未確認', '個人所有物件・入居者宅の確認項目', now || new Date());
  return { ok: true };
}

// =====================================================================
// 順位変更の記録（任意）：文章＋比較（2社を並べる）。取り込みの任意の列「順位変更の記録」「順位比較」（JSON）
// 順位比較の形：{ "a": 側, "b": 側, "reason": "", "approver": "", "date": "" } ／ 側＝{ "label", "rank", "scores": {軸: 点}, "evidence", "feasibility", "channel", "terms" }
// =====================================================================
function rankSide_(s) {
  if (!s || typeof s !== 'object' || Array.isArray(s)) return null;
  var sc = {}, keys = s.scores && typeof s.scores === 'object' && !Array.isArray(s.scores) ? Object.keys(s.scores).slice(0, 12) : [];
  keys.forEach(function (k) { var n = Number(s.scores[k]); if (isFinite(n) && n >= 0 && n <= 100) sc[str_(k, 30)] = n; });
  return { label: str_(s.label, 60), rank: str_(s.rank, 20), scores: sc, evidence: str_(s.evidence, 300), feasibility: str_(s.feasibility, 200), channel: str_(s.channel, 30), terms: str_(s.terms, 100) };
}
function rankCompareFromRow_(o) {
  var note = str_(o['順位変更の記録'], 1000).trim(), raw = String(o['順位比較'] === undefined ? '' : o['順位比較']).trim(), json = '';
  if (raw && raw.length <= 6000) {
    try {
      var j = JSON.parse(raw), a = rankSide_(j && j.a), b = rankSide_(j && j.b);
      if (a && b) json = JSON.stringify({ a: a, b: b, reason: str_(j.reason, 500), approver: str_(j.approver, 60), date: str_(j.date, 20) });
    } catch (e) { json = ''; }
  }
  return { note: note, json: json };
}

// =====================================================================
// 規約確認（会社ごと）：承認の可否に効く。規約ページが無い会社は、人が画面で確認したと記録したときだけ承認できる
// =====================================================================
/** 会社単位の規約確認（評価の値、無ければ文面監査の値）。{code, note, label} */
function companyTerms_(cid, ev, auditsOfCompany) {
  var list = [{ code: ev ? ev['規約確認'] : '', note: ev ? String(ev['規約確認メモ'] || '') : '' }];
  ['email', 'form', 'phone'].forEach(function (ch) { var a = auditsOfCompany && auditsOfCompany[ch]; if (a) list.push({ code: a.o['規約確認'], note: String(a.o['規約確認メモ'] || '') }); });
  var e = termsMostRestrictive_(list);
  return { code: e.code, note: e.note, label: e.code === 'RESTRICTED' ? '制限あり（' + (e.note || '理由の記載なし') + '）' : TERMS_LABEL_[e.code] };
}
function confirmNoTerms_(cid, now) {
  now = now || new Date();
  var who = whoHuman_(); if (!who) return fail_('no_approver', '操作している人を特定できません');
  var f = findCompanyById_(cid); if (!f) return fail_('not_found', '会社が見つかりません');
  var tm = companyTerms_(cid, latestEvals_()[cid], auditsByCompany_().latest[cid]);
  if (tm.code !== 'NO_TERMS_PAGE') return fail_('not_needed', 'この会社は「規約ページなし」ではありません（規約確認：' + tm.label + '）');
  var stamp = nowStr_(now) + ' ' + who;
  withLock_(function () { setCellByName_(f.table.sheet, f.table.headers, f.row.n, '規約ページなし確認', cellFor_('規約ページなし確認', stamp)); });
  logHistory_('法人', cid, '規約ページなしを確認', '', '規約ページなしを確認（人が画面で確認）：' + stamp, '規約ページなし＝承認の前に、人が確認した記録', now);
  return { ok: true, confirmedAt: stamp };
}
