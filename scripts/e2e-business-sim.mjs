// 事業フローのシミュレーション（ローカルで完結。Google には何も送らない）。
// backend/google-apps-script/Code.gs を、test-backend.mjs の Google サービス模擬環境で実行し、
// 「営業 → 問い合わせ → 案件 → 協力会社 → 見積 → 成約 → 報酬 → 入金」の一連を、架空のデータだけで通す。
// 実際の Google 環境での送信テストは scripts/e2e-live.mjs（運営者のデプロイが必要）。違いは docs/production-runbook.md を参照。
// 使い方：node scripts/e2e-business-sim.mjs   （各ステップの PASS/FAIL を stderr に、機械可読の要約 JSON を stdout に出す。失敗があれば終了コード 1）
import { readFileSync } from 'node:fs';
import assert from 'node:assert/strict';
import { makeEnv } from './test-backend.mjs';

// テスト専用の仮定値。実際の報酬率ではなく、Code.gs・README の既定値にもしない（報酬率は未確定）。この値はシミュレーションの中のスクリプト プロパティにだけ入れる
const SIM_FEE_RATE = '0.10';
const E2E_TOKEN = 'sim-e2e-token-0123456789';          // 16文字以上（短いと無効）。架空
const J = (v) => JSON.parse(JSON.stringify(v));
const png = 'data:image/jpeg;base64,' + Buffer.from('fake-jpeg-bytes').toString('base64');
const CODE = readFileSync(new URL('../backend/google-apps-script/Code.gs', import.meta.url), 'utf8');

const results = [];
const gaps = [];
let current = '';
function step(name, op, fn) {
  const rec = { case: current, step: name, operator: op || null, status: 'PASS' };
  try { fn(); } catch (e) { rec.status = 'FAIL'; rec.error = String(e && e.message || e).split('\n').slice(0, 6).join(' | '); }
  results.push(rec);
  console.error(`${rec.status}  [${current}] ${name}${op ? '   ← 運営者の操作：' + op : ''}${rec.error ? '\n      ' + rec.error : ''}`);
  return rec.status === 'PASS';
}
const gap = (id, text) => { gaps.push({ id, text }); console.error(`GAP   [${current}] ${text}`); };

// ---- 架空のデータ（実在の会社・個人・連絡先は使わない） ----
const FAKE = { company: 'テスト不動産株式会社', url: 'https://www.example.com/', name: '試験 花子', tel: '090-5550-0101', email: 'hanako.shiken@example.com', address: '愛媛県松山市テスト町3丁目4-5 テストハイツ201' };
let emailSeq = 0;
const inquiry = (over = {}) => ({
  formType: 'case', business_line: 'repair_desk', site_type: 'repair', company: FAKE.company, name: FAKE.name, tel: FAKE.tel, email: `sim${++emailSeq}@example.com`, area: '松山市', address: FAKE.address,
  segment: '管理会社', ptype: '賃貸マンション', occupancy: '空室', urgency: '早めに対応したい', timing: '来月中', intent: '見積の相談', services: ['退去後の小修繕'],
  note: `補足：${FAKE.name} ${FAKE.tel}`, entry: 'utm_source=sales&utm_medium=email&utm_campaign=sim&ref=C-0001 | landing=/repair/', offer: 'first', page: 'https://example.invalid/repair/',
  photos: [{ name: 'sim.jpg', dataUrl: png }], ...over,
});

const E = makeEnv();
const { env, post, rows, files, mails, props, col, folderParent, formulas, trashed } = E;
props.E2E_TOKEN = E2E_TOKEN;
props.FEE_RATE = SIM_FEE_RATE;                         // テスト専用の仮定値（上記）

const FH = env.FEE_HEADERS;
const caseRow = (id) => rows['案件'].find((r) => col(r, '案件番号') === id);
const feeRows = (id) => rows['報酬台帳'].filter((r) => r[FH.indexOf('案件ID')] === id);
const feeCol = (r, h) => r[FH.indexOf(h)];
const pii = (text, extra = []) => [FAKE.company, '試験', '花子', '5550', 'hanako.shiken', 'example.com', '3丁目4-5', 'テストハイツ', '201', 'folders/', ...extra].filter((x) => text.includes(x));
const sumPart = (arr) => arr.reduce((a, b) => a + b, 0);

// 共通：問い合わせ → 案件番号 → 通知 → 行
function intake(label, over, expect) {
  const out = {};
  step('問い合わせ（フォーム payload）→ 案件番号を発番', 'なし（公開フォームから自動）', () => {
    const r = post(inquiry(over));
    assert.equal(r.ok, true); assert.match(r.caseId, /^MAT-\d{8}-\d{3}$/); assert.equal(r.business_line, expect.line);
    out.id = r.caseId;
  });
  step('通知メール（模擬）が案件番号つきで届く', 'なし（自動）', () => {
    const m = mails.at(-1);
    assert.equal(m.to, 'desk@example.com'); assert.ok(m.subject.includes(out.id) && m.subject.includes(expect.service)); assert.ok(!m.subject.startsWith('[TEST]'));
  });
  step('CRM 行：サービス区分・サービス・営業経路・法人ID候補・段階が正しい', '案件シートの確認', () => {
    const r = caseRow(out.id);
    assert.equal(col(r, 'サービス区分'), expect.line); assert.equal(col(r, 'サービス'), expect.service);
    assert.equal(col(r, '営業経路'), 'utm_source=sales&utm_medium=email&utm_campaign=sim&ref=C-0001');
    assert.equal(col(r, '法人ID'), ''); assert.equal(col(r, '法人ID(候補・要確認)'), 'C-0001'); assert.match(col(r, 'メモ'), /ref一致：要確認/);
    assert.equal(col(r, '営業段階'), '案件相談'); assert.equal(col(r, '対応状況'), '案件受付'); assert.equal(col(r, '写真枚数'), 1);
    for (const [k, v] of Object.entries(expect.fields || {})) assert.equal(col(r, k), v, k);
  });
  return out;
}
function photoCheck(id) {
  step('写真が案件ごとの制限フォルダに保存される（PHOTO_FOLDER_ID 配下・共有設定を変えない）', 'ドライブのフォルダは担当者のアカウントだけに共有（README）', () => {
    assert.ok(files.some((f) => f.folder === id)); assert.equal(folderParent[id], 'folder1');
    assert.equal(env.isCaseFolder_(id, id), true);
    assert.match(col(caseRow(id), '写真フォルダ'), new RegExp('^https://drive\\.example/folders/' + id + '$'));
    assert.ok(!/setSharing|setSharing|Access\.ANYONE|addViewer|addEditor/.test(CODE));               // コードは共有設定を一切いじらない（リンク共有にしない）
  });
}
function cardNoPii(id, deadline) {
  step('案件カード（初回）に会社名・担当者名・電話・メール・住所の全体・写真URLが無い', 'メニュー「運営メニュー → 案件カード作成（初回）」（buildCaseCard_）', () => {
    const c = J(env.buildCaseCard_(id, deadline));
    assert.equal(c.ok, true); assert.deepEqual(pii(c.text), [], c.text);
    assert.ok(c.text.includes(id) && c.text.includes('町名まで：松山市テスト町') && c.text.includes('写真は受託回答後に共有します')); assert.ok(!c.internalNote.includes('http'));
  });
}
function operatorConfirmsCompany(id) {
  step('法人IDを人が確認して記入（候補は自動確定しない）', '案件シート「法人ID」列（updateCaseFields_）', () => {
    assert.equal(col(caseRow(id), '法人ID'), ''); assert.equal(env.updateCaseFields_(id, { 法人ID: 'C-0001' }).ok, true); assert.equal(col(caseRow(id), '法人ID'), 'C-0001');
  });
}
function partnerAccepts(id, partnerId) {
  step('施工側確認 → 協力会社が受託 → 受託後カード（住所の全体・写真URLを足し、連絡先は載せない）', '案件シート「営業段階」「施工パートナーID」列（setCaseSalesStage_／updateCaseFields_）→ 「案件カード作成（受託後）」', () => {
    assert.equal(env.buildCaseCardAccepted_(id).ok, false);                                       // 受託前は作れない
    assert.equal(env.setCaseSalesStage_(id, '施工側確認').ok, true);
    assert.equal(env.updateCaseFields_(id, { 施工パートナーID: partnerId }).ok, true);
    assert.equal(env.setCaseSalesStage_(id, '現地調査').ok, true);
    const c = J(env.buildCaseCardAccepted_(id, '12/20'));
    assert.equal(c.ok, true);
    assert.ok(c.text.includes('物件住所：' + FAKE.address) && /写真フォルダ：https:\/\/drive\.example\/folders\//.test(c.text));
    assert.deepEqual(pii(c.text, []).filter((x) => !['3丁目4-5', 'テストハイツ', '201', 'folders/'].includes(x)), []);           // 住所と写真URL以外の個人情報は無い
    assert.ok(!c.text.includes(FAKE.tel) && !c.text.includes(FAKE.email));
  });
}

// ============ 事前準備：法人の登録と承認つきの営業活動 ============
current = '準備';
step('法人を登録（架空）', '「法人」シート（addCompany_）', () => {
  assert.deepEqual(J(env.addCompany_({ 法人名: FAKE.company, 公式URL: FAKE.url, 業種区分: '不動産管理', '所在地(市町)': '松山市' })), { ok: true, id: 'C-0001', duplicate: false });
});
step('承認者なしの発信は記録できない／承認つきの発信は記録でき、法人が「接触済み」になる（所要時間・経費つき）', '「営業活動」シート（recordActivityAndUpdateCompany_）', () => {
  const a = { 法人ID: 'C-0001', 担当者: '担当A', 手段: 'メール', 内容要約: '初回のご案内（架空）', '所要時間(分)': 20, '経費(円)': 0 };
  assert.equal(env.recordActivityAndUpdateCompany_(a).ok, false); assert.equal(rows['営業活動'].length, 0);
  assert.equal(env.recordActivityAndUpdateCompany_({ ...a, 承認者: '承認者B' }).ok, true);
  assert.equal(rows['営業活動'].length, 1); assert.equal(rows['営業活動'][0][env.ACTIVITY_HEADERS.indexOf('所要時間(分)')], 20);
  assert.equal(rows['法人'][0][env.COMPANY_HEADERS.indexOf('営業段階')], '接触済み');
});
const companyBefore = JSON.stringify(rows['法人']);

// ============ A：退去後の小修繕（repair）。受付から入金まで ============
current = 'A 退去後の小修繕';
{
  const A = intake('A', {}, { line: 'repair_desk', service: '愛媛修繕デスク' });
  photoCheck(A.id);
  operatorConfirmsCompany(A.id);
  cardNoPii(A.id, '12/20 18時');
  partnerAccepts(A.id, 'PTN-20270101-001');
  step('見積を入力（見積提出）', '案件シート「見積金額」「対応状況」「営業段階」列', () => {
    assert.equal(env.updateCaseFields_(A.id, { 見積金額: 170000, 対応状況: '正式見積' }).ok, true); assert.equal(env.setCaseSalesStage_(A.id, '見積提出').ok, true);
    assert.equal(col(caseRow(A.id), '見積金額'), 170000);
  });
  step('成約 → 報酬を作成（成約金額が基準）', '案件シート「成約」「成約金額」列 → createFeeForCase_（報酬台帳に1行）', () => {
    assert.equal(env.updateCaseFields_(A.id, { 成約: 'YES', 成約金額: 180000 }).ok, true); assert.equal(env.setCaseSalesStage_(A.id, '成約').ok, true);
    const f = J(env.createFeeForCase_(A.id, { 報酬発生条件: '(テスト：条件を記入)', 根拠: '(テスト：合意の所在)', 成約日: '2027/03/01' }));
    assert.deepEqual([f.ok, f.fee, f.tax, f.total], [true, 18000, 1800, 19800]);
    const r = feeRows(A.id); assert.equal(r.length, 1);
    assert.equal(feeCol(r[0], '成約金額(税抜)'), 180000); assert.equal(feeCol(r[0], '状態'), '未請求'); assert.equal(feeCol(r[0], '法人ID'), 'C-0001'); assert.equal(feeCol(r[0], '施工パートナーID'), 'PTN-20270101-001');
    assert.equal(Number(feeCol(r[0], '報酬率')), Number(SIM_FEE_RATE));
  });
  step('請求（請求済）', '報酬台帳「請求日」「入金予定日」「状態」列（markFeeInvoiced_）、案件の営業段階を 施工完了 → 報酬請求', () => {
    const id = feeCol(feeRows(A.id)[0], '報酬ID');
    assert.equal(env.markFeeInvoiced_(id, '2027/03/31', '2027/04/30').ok, true); assert.equal(feeCol(feeRows(A.id)[0], '状態'), '請求済');
    assert.equal(env.setCaseSalesStage_(A.id, '施工完了').ok, true); assert.equal(env.setCaseSalesStage_(A.id, '報酬請求').ok, true);
  });
  step('入金を突合（金額ぴったり）→ 入金済・差異 0', '報酬台帳「入金日」「入金額」「差異」「状態」列（recordPayment_）、案件の営業段階を 報酬入金', () => {
    const id = feeCol(feeRows(A.id)[0], '報酬ID');
    assert.deepEqual([env.recordPayment_(id, '2027/04/25', 19800).status, env.recordPayment_(id, '2027/04/25', 19800).diff], ['入金済', 0]);
    const r = feeRows(A.id)[0]; assert.equal(feeCol(r, '状態'), '入金済'); assert.equal(feeCol(r, '差異'), 0); assert.equal(feeCol(r, '入金額'), 19800);
    assert.equal(env.setCaseSalesStage_(A.id, '報酬入金').ok, true); assert.equal(col(caseRow(A.id), '営業段階'), '報酬入金');
  });
  step('入金済の報酬は取消・再請求できない', 'cancelFee_／markFeeInvoiced_ が拒否', () => {
    const id = feeCol(feeRows(A.id)[0], '報酬ID');
    assert.equal(env.cancelFee_(id, 'テスト').error, 'already_paid'); assert.equal(env.markFeeInvoiced_(id, '2027/05/01').error, 'already_paid');
  });
}

// ============ B：外壁・屋根（repair）。見積より大きい金額で成約 ============
current = 'B 外壁・屋根';
{
  const B = intake('B', { services: ['外壁・屋根の補修'] }, { line: 'repair_desk', service: '愛媛修繕デスク' });
  photoCheck(B.id); operatorConfirmsCompany(B.id); cardNoPii(B.id); partnerAccepts(B.id, 'PTN-20270101-002');
  step('見積 250,000 円を提出', '案件シート「見積金額」「営業段階」列', () => {
    assert.equal(env.updateCaseFields_(B.id, { 見積金額: 250000 }).ok, true); assert.equal(env.setCaseSalesStage_(B.id, '見積提出').ok, true);
  });
  step('成約は 480,000 円（見積より大きい）→ 報酬は成約金額 480,000 円で計算（見積金額ではない）', '案件シート「成約金額」列 → createFeeForCase_', () => {
    env.updateCaseFields_(B.id, { 成約: 'YES', 成約金額: 480000 }); env.setCaseSalesStage_(B.id, '成約');
    const f = J(env.createFeeForCase_(B.id, { 成約日: '2027/03/10' }));
    assert.deepEqual([f.ok, f.fee, f.tax, f.total], [true, 48000, 4800, 52800]);
    assert.equal(feeCol(feeRows(B.id)[0], '成約金額(税抜)'), 480000); assert.notEqual(feeCol(feeRows(B.id)[0], '報酬額(税抜)'), 25000);
  });
  step('見積に対する報酬（25,000円）にはならない／二重登録は拒否', 'createFeeForCase_ を再実行', () => {
    assert.equal(feeRows(B.id).length, 1); assert.match(env.createFeeForCase_(B.id).error, /登録済み/);
  });
}

// ============ C：売却前の物件整備（sale_support） ============
current = 'C 売却前の物件整備';
{
  const C = intake('C', { business_line: 'sale_support', site_type: 'sale_support', status: '媒介中', features: ['残置物あり', '庭木が茂っている'], services: ['残置物・片付け', '空室清掃'], ptype: '戸建て', segment: '' },
    { line: 'sale_support', service: '売却前おまかせデスク', fields: { 売却工程: '媒介中', '物件の状況': '残置物あり、庭木が茂っている', 相談内容: '残置物・片付け、空室清掃' } });
  step('売却用の項目（売却工程・物件の状況）が案件行に入る／サービス区分は sale_support', '案件シートの確認', () => {
    assert.equal(col(caseRow(C.id), 'サービス区分'), 'sale_support'); assert.equal(col(caseRow(C.id), '売却工程'), '媒介中');
  });
  photoCheck(C.id); cardNoPii(C.id);
  step('売却前の案件も同じ段階・カード・報酬の流れに乗る（成約 → 報酬の作成まで）', 'updateCaseFields_ → setCaseSalesStage_ → createFeeForCase_', () => {
    operatorConfirmsCompanyQuiet(C.id);
    env.updateCaseFields_(C.id, { 施工パートナーID: 'PTN-20270101-003', 見積金額: 90000, 成約: 'YES', 成約金額: 90000 }); env.setCaseSalesStage_(C.id, '成約');
    const f = J(env.createFeeForCase_(C.id)); assert.deepEqual([f.ok, f.fee, f.total], [true, 9000, 9900]);
  });
}
function operatorConfirmsCompanyQuiet(id) { assert.equal(env.updateCaseFields_(id, { 法人ID: 'C-0001' }).ok, true); }

// ============ D：協力会社が辞退 → 失注 ============
current = 'D 協力会社が辞退';
{
  const D = intake('D', { services: ['建具・設備まわり'] }, { line: 'repair_desk', service: '愛媛修繕デスク' });
  step('施工側確認 → 辞退 → 失注（失注理由が必須）', '案件シート「営業段階」列＋メモの「失注理由：…」（setCaseSalesStage_）', () => {
    assert.equal(env.setCaseSalesStage_(D.id, '施工側確認').ok, true);
    assert.deepEqual(J(env.setCaseSalesStage_(D.id, '失注')).fields, ['失注理由']); assert.equal(col(caseRow(D.id), '営業段階'), '施工側確認');
    assert.equal(env.setCaseSalesStage_(D.id, '失注', '協力会社が日程の都合で辞退').ok, true);
    assert.equal(col(caseRow(D.id), '営業段階'), '失注'); assert.match(col(caseRow(D.id), 'メモ'), /失注理由：協力会社が日程の都合で辞退/);
  });
  step('報酬の行は作られない（作成も拒否される）／受託後カードも作れない', 'createFeeForCase_ ／ buildCaseCardAccepted_', () => {
    assert.match(env.createFeeForCase_(D.id).error, /成約以降/); assert.equal(feeRows(D.id).length, 0);
    assert.equal(env.buildCaseCardAccepted_(D.id).ok, false);
  });
}

// ============ E：成約後のキャンセル、追加工事、入金の差異 ============
current = 'E 取消・追加工事・差異';
function toClosed(over, amount, partner) {
  const X = intake('E', over, { line: 'repair_desk', service: '愛媛修繕デスク' }).id;
  operatorConfirmsCompanyQuiet(X);
  env.updateCaseFields_(X, { 施工パートナーID: partner, 見積金額: amount, 成約: 'YES', 成約金額: amount }); env.setCaseSalesStage_(X, '成約');
  const f = J(env.createFeeForCase_(X)); assert.equal(f.ok, true);
  return { id: X, fee: f };
}
{
  const E1 = toClosed({ services: ['内装の小修繕'] }, 200000, 'PTN-20270101-004');
  step('E1 成約後にキャンセル：報酬が取消になり、入金の記録は拒否される', '報酬台帳「状態」列（cancelFee_・理由必須）／案件を 失注（理由つき）', () => {
    const feeId = feeCol(feeRows(E1.id)[0], '報酬ID');
    assert.equal(env.markFeeInvoiced_(feeId, '2027/03/31').ok, true);
    assert.deepEqual(J(env.cancelFee_(feeId, ' ')).fields, ['取消理由']);
    assert.equal(env.cancelFee_(feeId, '成約後に先方がキャンセル').status, '取消');
    assert.equal(env.setCaseSalesStage_(E1.id, '失注', '成約後キャンセル').ok, true);
    assert.equal(feeCol(feeRows(E1.id)[0], '状態'), '取消'); assert.match(feeCol(feeRows(E1.id)[0], 'メモ'), /取消：成約後に先方がキャンセル/);
    assert.deepEqual(J(env.recordPayment_(feeId, '2027/04/25', 22000)), { ok: false, error: 'cancelled' });
    assert.equal(env.markFeeInvoiced_(feeId, '2027/04/01').error, 'cancelled'); assert.equal(feeCol(feeRows(E1.id)[0], '入金額'), '');
  });

  const E2 = toClosed({ services: ['外構の補修'] }, 200000, 'PTN-20270101-005');
  step('E2a 追加工事（50,000円）：同じ案件IDの報酬は二重に作れない（台帳は1案件1行）', 'createFeeForCase_ を再実行して確認', () => {
    env.updateCaseFields_(E2.id, { 成約金額: 250000 });
    assert.match(env.createFeeForCase_(E2.id).error, /登録済み/);
    assert.equal(feeRows(E2.id).length, 1); assert.equal(feeCol(feeRows(E2.id)[0], '成約金額(税抜)'), 200000);          // 既存の行は自動では変わらない
    gap('E2-1', '報酬台帳に「追加工事」の概念が無い：1案件IDにつき有効な報酬は1行。成約金額を増やしても既存の報酬行は再計算されず、差額の行も作れない。');
  });
  step('E2b 未入金のうちは「取消して再作成」で追加分を含めた金額にできる（履歴は取消行に残る）', '報酬台帳（cancelFee_ → 成約金額を更新 → createFeeForCase_）', () => {
    const old = feeCol(feeRows(E2.id)[0], '報酬ID');
    assert.equal(env.cancelFee_(old, '追加工事 50,000円により成約金額を 250,000円に変更').status, '取消');
    const f = J(env.createFeeForCase_(E2.id, { メモ: '追加工事を含む（旧 ' + old + '）' }));
    assert.deepEqual([f.ok, f.fee, f.total], [true, 25000, 27500]);
    const rs = feeRows(E2.id); assert.equal(rs.length, 2); assert.deepEqual(rs.map((r) => feeCol(r, '状態')), ['取消', '未請求']);
    gap('E2-2', '取消して再作成する方法は、請求書を発行済みだと請求の取り消し・再発行が人の作業になる（台帳は請求書番号を持たない）。');
  });
  step('E2c 入金済のあとに追加工事：取消は拒否される。追加分は別の行（案件ID に「-追加1」を付ける運用）で登録する', '報酬台帳に手で createFee_（案件ID＝<案件番号>-追加1、成約金額＝追加分のみ）', () => {
    const cur = feeCol(feeRows(E2.id)[1], '報酬ID');
    assert.equal(env.markFeeInvoiced_(cur, '2027/03/31').ok, true); assert.equal(env.recordPayment_(cur, '2027/04/25', 27500).status, '入金済');
    assert.equal(env.cancelFee_(cur, '追加工事').error, 'already_paid');
    env.updateCaseFields_(E2.id, { 成約金額: 300000 });                                                                 // さらに追加 50,000円
    assert.match(env.createFeeForCase_(E2.id).error, /登録済み/);
    const f = J(env.createFee_({ 案件ID: E2.id + '-追加1', 法人ID: 'C-0001', 施工パートナーID: 'PTN-20270101-005', 成約金額: 50000, 報酬発生条件: '追加工事（テスト）', 根拠: '(テスト：追加の合意の所在)', メモ: '案件 ' + E2.id + ' の追加工事分' }));
    assert.deepEqual([f.ok, f.fee, f.total], [true, 5000, 5500]);
    gap('E2-3', '入金済のあとの追加工事には専用の機能が無い。「<案件番号>-追加1」という別の案件IDで行を足す手作業の運用になり、案件との紐づけは文字列の規則（台帳の列は増えない）に頼る。');
  });
  const E3 = toClosed({ services: ['水回りの小修繕'] }, 100000, 'PTN-20270101-006');
  step('E3 入金不足（請求 11,000円 に対して 10,000円）→ 差異あり・差異 -1,000', '報酬台帳「入金額」（recordPayment_）', () => {
    const id = feeCol(feeRows(E3.id)[0], '報酬ID');
    env.markFeeInvoiced_(id, '2027/03/31');
    const r = J(env.recordPayment_(id, '2027/04/25', 10000)); assert.deepEqual([r.ok, r.status, r.diff], [true, '差異あり', -1000]);
    assert.equal(feeCol(feeRows(E3.id)[0], '状態'), '差異あり'); assert.equal(feeCol(feeRows(E3.id)[0], '差異'), -1000);
  });
  step('E3b 不足分（1,000円）が後から入金されても、差異は自動では消えない（最後の入金額で上書きされる）', 'recordPayment_ を再実行して確認', () => {
    const id = feeCol(feeRows(E3.id)[0], '報酬ID');
    const r = J(env.recordPayment_(id, '2027/05/10', 1000)); assert.deepEqual([r.status, r.diff], ['差異あり', -10000]);
    const ok = J(env.recordPayment_(id, '2027/05/10', 11000)); assert.equal(ok.status, '入金済');
    gap('E3-1', '分割入金・不足分の後払いは累計されない：入金額は直近の1回で上書きされる。合計額を人が計算して入れる運用（差異あり → 合計を入力で 入金済）。');
  });
}

// ============ TEST モード：除外と purge、法人に触れない ============
current = 'TEST モード';
{
  const T = {};
  step('E2E_TOKEN（16文字以上）つきのテスト送信は TEST- 番号・見送り・失注・E2E テスト・[TEST] で、本番の連番は進まない', 'なし（自動）', () => {
    const realBefore = Object.keys(props).filter((k) => /^SEQ_MAT_/.test(k)).map((k) => props[k]).join();
    const r = post(inquiry({ test: true, e2e_token: E2E_TOKEN, company: '【テスト】シミュレーション' }));
    assert.match(r.caseId, /^TEST-MAT-\d{8}-001$/); T.id = r.caseId;
    const row = caseRow(T.id);
    assert.equal(col(row, '対応状況'), '見送り・失注'); assert.equal(col(row, '営業段階'), '失注'); assert.equal(col(row, 'メモ'), 'E2E テスト'); assert.match(mails.at(-1).subject, /^\[TEST\]/);
    assert.equal(Object.keys(props).filter((k) => /^SEQ_MAT_/.test(k)).map((k) => props[k]).join(), realBefore);
  });
  step('テスト送信は ref=C-0001 でも法人に触れず、候補にもならない', 'なし', () => {
    assert.equal(col(caseRow(T.id), '法人ID(候補・要確認)'), ''); assert.equal(col(caseRow(T.id), '法人ID'), '');
    assert.equal(JSON.stringify(rows['法人']), companyBefore);
  });
  step('16文字未満の E2E_TOKEN ではテストモードにならない（通常の案件として処理）', 'なし', () => {
    const S = makeEnv(); S.props.E2E_TOKEN = 'too-short-15char'.slice(0, 15);
    assert.match(S.post(inquiry({ test: true, e2e_token: S.props.E2E_TOKEN })).caseId, /^MAT-/);
  });
  step('purgeTestCases_ は既定が確認のみ。実行すると TEST- 行だけを削除し、本番の行・法人は残る', '「運営メニュー → テスト案件を削除…」（runPurgeTestCasesExecute。YES/NO で確認）／purgeTestCases_', () => {
    const realIds = rows['案件'].filter((r) => !/^TEST-/.test(col(r, '案件番号'))).map((r) => col(r, '案件番号'));
    const dry = J(env.purgeTestCases_()); assert.deepEqual([dry.dryRun, dry.count], [true, 1]); assert.ok(caseRow(T.id));
    const done = J(env.purgeTestCases_(false)); assert.equal(done.count, 1); assert.equal(caseRow(T.id), undefined);
    assert.deepEqual(rows['案件'].map((r) => col(r, '案件番号')), realIds); assert.equal(trashed.length, 1);
    assert.equal(JSON.stringify(rows['法人']), companyBefore);
  });
}

// ============ 全体の整合 ============
current = '全体';
step('数式として解釈された書き込みが1件も無い／報酬率はコードに無い（テスト専用の値は props にだけある）', 'なし', () => {
  assert.deepEqual(formulas, []);
  assert.ok(!/FEE_RATE['"]?\s*[:=]\s*['"]?0?\.\d/.test(CODE)); assert.equal(makeEnv().props.FEE_RATE, undefined);
  assert.equal(sumPart(rows['報酬台帳'].map((r) => Number(feeCol(r, '報酬率')) === Number(SIM_FEE_RATE) ? 1 : 0)), rows['報酬台帳'].length);
});

const failed = results.filter((r) => r.status === 'FAIL');
const summary = {
  ok: failed.length === 0, total: results.length, passed: results.length - failed.length, failed: failed.length,
  note: `報酬率 ${SIM_FEE_RATE} はシミュレーションだけの「テスト専用の仮定値」。実際の報酬率ではなく、Code.gs・README の既定値でもない`,
  byCase: Object.fromEntries([...new Set(results.map((r) => r.case))].map((c) => [c, { passed: results.filter((r) => r.case === c && r.status === 'PASS').length, failed: results.filter((r) => r.case === c && r.status === 'FAIL').length }])),
  gaps, steps: results,
};
console.log(JSON.stringify(summary, null, 2));
console.error(`\n${summary.ok ? 'ALL PASS' : 'FAILED'}: ${summary.passed}/${summary.total} steps, ${gaps.length} GAP(s)`);
process.exit(summary.ok ? 0 : 1);
