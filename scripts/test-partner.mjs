// backend/partner-app/PartnerApp.gs を、Google のサービスを模したオブジェクトの上で実行して検証する（実環境の確認は README.md の手順）。
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import assert from 'node:assert/strict';

const SRC = readFileSync(new URL('../backend/partner-app/PartnerApp.gs', import.meta.url), 'utf8');
const HTML = readFileSync(new URL('../backend/partner-app/partner.html', import.meta.url), 'utf8');

function makeEnv({ email = 'a@example.com', emails = 'a@example.com, b@example.com', sheetId = 'psheet' } = {}) {
  const st = { email, writes: [], sheets: {}, formulas: 0 };
  const props = { PARTNER_EMAILS: emails }; if (sheetId) props.PARTNER_SHEET_ID = sheetId;
  const mk = () => ({ rows: [] });
  const book = { names: {} };
  const sheet = (n) => st.sheets[n];
  const mkSheet = (n) => ({
    getDataRange: () => ({ getValues: () => sheet(n).rows.map((r) => r.slice()) }),
    getLastRow: () => sheet(n).rows.length,
    appendRow: (r) => { st.writes.push(n); sheet(n).rows.push(r.map((x) => { if (typeof x === 'string' && /^\s*[=+\-@]/.test(x)) st.formulas++; return typeof x === 'string' && x.startsWith("'") ? x.slice(1) : x; })); },
  });
  const env = {
    Session: { getActiveUser: () => ({ getEmail: () => st.email }) },
    PropertiesService: { getScriptProperties: () => ({ getProperty: (k) => (k in props ? props[k] : null) }) },
    LockService: { getScriptLock: () => ({ waitLock() {}, releaseLock() {} }) },
    Utilities: {
      formatDate: (d, tz, f) => {
        const j = new Date(d.getTime() + 9 * 3600e3), p = (n) => String(n).padStart(2, '0');
        return f.replace('yyyy', j.getUTCFullYear()).replace('MM', p(j.getUTCMonth() + 1)).replace('dd', p(j.getUTCDate())).replace('HH', p(j.getUTCHours())).replace('mm', p(j.getUTCMinutes())).replace('ss', p(j.getUTCSeconds()));
      },
    },
    SpreadsheetApp: { getActiveSpreadsheet: () => { throw new Error('standalone project: getActiveSpreadsheet must not be used'); }, openById: (id) => { assert.equal(id, 'psheet'); return { getSheetByName: (n) => (st.sheets[n] ? mkSheet(n) : null), insertSheet: (n) => { st.sheets[n] = mk(); return mkSheet(n); } }; } },
    HtmlService: { createHtmlOutput: (h) => ({ html: h, setTitle() { return this; } }), createHtmlOutputFromFile: (f) => ({ file: f, setTitle() { return this; }, addMetaTag() { return this; } }) },
    console,
  };
  vm.createContext(env);
  vm.runInContext(SRC, env);
  env.now_ = () => new Date('2026-12-13T03:00:00Z'); // 2026-12-13 12:00 JST
  st.sheets['担当案件'] = { rows: [env.CASE_HEADERS.concat(['顧客同意(共有)'])] };   // 管理側が足す同意の印の列
  st.sheets['回答'] = { rows: [env.ANSWER_HEADERS.slice()] };
  const addCase = (no, mail, extra = {}) => {
    const o = { 案件番号: no, 割当日: '2026-12-10', 工事種別: '外壁補修', 物件エリア: '松山市三番町', 建物種別: '戸建て', 修繕内容: '外壁のひび割れ', 顧客の希望: 'できるだけ早く', 希望時期: '年内', 写真フォルダURL: '', 現地調査の要否: '要', 管理者メモ: '', 回答期限: '2026-12-20', 状態: '回答待ち', 担当者メール: mail, ...extra };
    st.sheets['担当案件'].rows.push(st.sheets['担当案件'].rows[0].map((h) => o[h] ?? ''));
  };
  addCase('MAT-001', 'a@example.com');
  addCase('MAT-002', 'b@example.com');
  addCase('MAT-003', 'A@Example.com', { 状態: '完了' });
  addCase('MAT-004', 'a@example.com', { 回答期限: '2026-12-15' });
  const answers = () => st.sheets['回答'].rows.slice(1).map((r) => Object.fromEntries(env.ANSWER_HEADERS.map((h, i) => [h, r[i]])));
  return { env, st, addCase, answers };
}
const run = (fn) => { try { return { v: fn() }; } catch (e) { return { err: String(e.message) }; } };
const yes = (env, no = 'MAT-001') => env.answerFeasibility(no, '対応可', '');   // 順序の最初の関門を通す
const denied = (r) => assert.ok(r.err && /権限がありません/.test(r.err), 'denied: ' + JSON.stringify(r));

let passed = 0;
const pending = [];
const t = (name, fn) => { const r = fn(); if (r && typeof r.then === 'function') { pending.push(async () => { await r; passed++; console.log('ok -', name); }); } else { passed++; console.log('ok -', name); } };

const exported = [...SRC.matchAll(/^function (\w+)\(/gm)].map((m) => m[1]).filter((n) => !n.endsWith('_'));

t('exported functions are the expected set', () => {
  assert.deepEqual(exported.sort(), ['answerFeasibility', 'doGet', 'getMyCase', 'listMyCases', 'markComplete', 'sendReport', 'setSchedule', 'setSiteVisitDate', 'submitQuote', 'updateProgress'].sort());
});
t('every exported function calls requirePartner_ first (source scan)', () => {
  for (const n of exported) {
    const body = SRC.slice(SRC.indexOf('function ' + n + '(')).split('{').slice(1).join('{');
    const first = body.split('\n').map((l) => l.trim()).filter((l) => l && !l.startsWith('//'))[0];
    assert.match(first, /requirePartner_\(\)/, n + ' must start with requirePartner_: ' + first);
  }
});
t('unlisted, empty and unknown emails are denied everywhere', () => {
  for (const [email, emails] of [['x@example.com', 'a@example.com'], ['', 'a@example.com'], ['a@example.com', ''], ['a@example.com', '   '], [undefined, 'a@example.com']]) {
    const { env, st } = makeEnv({ email, emails });
    st.email = email;
    const calls = [() => env.listMyCases(), () => env.getMyCase('MAT-001'), () => env.answerFeasibility('MAT-001', '対応可', ''), () => env.setSiteVisitDate('MAT-001', '2027-01-05'),
      () => env.submitQuote('MAT-001', 1000), () => env.setSchedule('MAT-001', '2027-01-05', ''), () => env.updateProgress('MAT-001', '着工'), () => env.markComplete('MAT-001', '', 'x'), () => env.sendReport('MAT-001', 'x')];
    for (const c of calls) denied(run(c));
    assert.equal(st.writes.length, 0);
  }
});
t('doGet shows a denial page to strangers and the app to partners', () => {
  const a = makeEnv({ email: 'x@example.com' });
  assert.match(a.env.doGet().html, /ご利用できません/);
  const b = makeEnv();
  assert.equal(b.env.doGet().file, 'partner');
});
t('listMyCases returns only own cases (case-insensitive email), unanswered first by deadline, closed last', () => {
  const { env } = makeEnv();
  const r = env.listMyCases();
  assert.deepEqual(Array.from(r.cases, (c) => c.caseNo), ['MAT-004', 'MAT-001', 'MAT-003']);
  assert.equal(r.cases[0].needsAnswer, true);
  assert.equal(r.cases[2].closed, true);
  assert.match(r.cases[0].nextAction, /回答/);
  const other = makeEnv({ email: 'b@example.com' }).env.listMyCases();
  assert.deepEqual(Array.from(other.cases, (c) => c.caseNo), ['MAT-002']);
});
t('成約済み: the admin marks 状態=成約済み; quote / feasibility / visit buttons are hidden and refused, execution actions stay; the case is not closed', () => {
  const { env, st, addCase, answers } = makeEnv(); addCase('MAT-010', 'a@example.com'); yes(env, 'MAT-010'); { const rs = st.sheets['担当案件'].rows; rs[rs.length - 1][rs[0].indexOf('状態')] = '成約済み'; }
  const c = env.listMyCases().cases.find((x) => x.caseNo === 'MAT-010'); assert.equal(c.closed, false); assert.ok(!c.actions.includes('quote') && !c.actions.includes('answer') && !c.actions.includes('visit')); assert.ok(c.actions.includes('progress') && c.actions.includes('complete'));
  assert.match(c.nextAction, /成約済みのため見積は変更できません/);
  for (const fn of [() => env.submitQuote('MAT-010', 480000, ''), () => env.answerFeasibility('MAT-010', '対応可', ''), () => env.setSiteVisitDate('MAT-010', '2026-12-20', '')]) { const r = run(fn); assert.ok(r.err && /成約済みのため見積は変更できません/.test(r.err), JSON.stringify(r)); }
  assert.equal(answers().length, 1);
  assert.equal(run(() => env.updateProgress('MAT-010', '着工', '')).err, undefined); assert.equal(answers().length, 2);
});
t('before the first assignment (no 担当案件 / 回答 sheet yet): listMyCases returns an empty list, getMyCase says not assigned, writes fail clearly; the screen has the empty-state text', () => {
  const { env, st } = makeEnv(); delete st.sheets['担当案件']; delete st.sheets['回答'];
  const l = env.listMyCases(); assert.equal(l.cases.length, 0);
  assert.match(String(run(() => env.getMyCase('MAT-001')).err), /担当ではありません/);
  const w = run(() => env.answerFeasibility('MAT-001', '対応可', '')); assert.ok(w.err && !/シート「/.test(w.err) || /担当ではありません|シート/.test(w.err), JSON.stringify(w));
  assert.ok(HTML.includes('まだ割り当てられた案件はありません。管理者から案件が届くと、ここに表示されます。'));
  const e2 = makeEnv(); delete e2.st.sheets['回答']; assert.ok(e2.env.listMyCases().cases.length > 0);                 // 回答シートだけ無い場合も、一覧は読める
});
t('overdue deadline is flagged', () => {
  const { env, addCase } = makeEnv();
  addCase('MAT-009', 'a@example.com', { 回答期限: '2026-12-01' });
  assert.equal(env.listMyCases().cases.find((c) => c.caseNo === 'MAT-009').overdue, true);
});
t("getMyCase of another partner's or unknown case is refused with the same message", () => {
  const { env } = makeEnv();
  const a = run(() => env.getMyCase('MAT-002')), b = run(() => env.getMyCase('NOPE-1'));
  assert.match(a.err, /担当ではありません/);
  assert.equal(a.err, b.err);
  assert.ok(run(() => env.getMyCase('')).err);
  assert.equal(env.getMyCase('MAT-001').caseNo, 'MAT-001');
});
t("writes to another partner's case are refused and write nothing", () => {
  const { env, st } = makeEnv();
  assert.match(run(() => env.answerFeasibility('MAT-002', '対応可', '')).err, /担当ではありません/);
  assert.match(run(() => env.submitQuote('MAT-002', 1000)).err, /担当ではありません/);
  assert.equal(st.writes.length, 0);
});
t('answerFeasibility: values and required reason', () => {
  const { env, answers } = makeEnv();
  assert.ok(run(() => env.answerFeasibility('MAT-001', 'たぶん', '')).err);
  assert.match(run(() => env.answerFeasibility('MAT-001', '対応不可', '')).err, /理由/);
  assert.match(run(() => env.answerFeasibility('MAT-001', '条件付き', 'あ'.repeat(201))).err, /200文字/);
  const c = env.answerFeasibility('MAT-001', '条件付き', '来週なら可');
  assert.equal(c.status, '現地確認日待ち');
  assert.match(c.nextAction, /現地確認/);
  assert.equal(answers().length, 1);
  assert.equal(answers()[0]['回答者メール'], 'a@example.com');
  assert.equal(answers()[0]['取込状態'], '未取込');
  assert.equal(env.answerFeasibility('MAT-004', '対応可', '').status, '現地確認日待ち');
});
t('dates: bad, impossible, past and far-future are rejected', () => {
  const { env, st } = makeEnv();
  yes(env); const w0 = st.writes.length;
  for (const d of ['', 'あした', '2026-02-30', '2027-13-01', '2026-12-12', '2020-01-01', '2031-01-01', '2026/12/1x', '=1+1']) assert.ok(run(() => env.setSiteVisitDate('MAT-001', d)).err, 'should reject ' + d);
  assert.ok(run(() => env.setSchedule('MAT-001', '2026-12-20', '2026-12-19')).err);
  assert.ok(run(() => env.setSchedule('MAT-001', '2026-12-12', '')).err);
  assert.equal(st.writes.length, w0);
  assert.ok(env.setSiteVisitDate('MAT-001', '2026-12-13'));  // 今日は可
  assert.ok(env.setSchedule('MAT-001', '2026/12/20', '2026-12-25'));
});
t('amounts: only positive integers up to 9,000,000,000', () => {
  const { env, answers, st } = makeEnv();
  yes(env); const w0 = st.writes.length;
  for (const a of [-1, 0, 1.5, '1.5', '-100', '九十', '', null, 9000000001, '9,000,000,001', 1e12, '1e5', 'NaN', Infinity]) assert.ok(run(() => env.submitQuote('MAT-001', a)).err, 'should reject ' + a);
  assert.equal(st.writes.length, w0);
  env.submitQuote('MAT-001', '480,000', 'メモ');
  env.submitQuote('MAT-001', 9000000000);
  const a = answers();
  assert.equal(a[1]['金額'], 480000);
  assert.equal(a[2]['金額'], 9000000000);
  assert.equal(typeof a[1]['金額'], 'number');
});
t('formula-injection text is stored as text (cell_) and length is capped', () => {
  const { env, answers, st } = makeEnv();
  env.answerFeasibility('MAT-001', '条件付き', '=HYPERLINK("http://x","y")');
  env.submitQuote('MAT-001', 1000);
  env.updateProgress('MAT-001', '着工', '+cmd|calc');
  env.sendReport('MAT-001', '@SUM(1)', 'その他');
  env.markComplete('MAT-001', '', '-2+3');
  assert.equal(st.formulas, 0);
  assert.equal(answers().length, 5);
  assert.ok(run(() => env.sendReport('MAT-001', 'x'.repeat(1001))).err);
  assert.ok(run(() => env.sendReport('MAT-001', '   ')).err);
  assert.equal(env.cell_('=1'), "'=1");
  assert.equal(env.cell_('@a'), "'@a");
  assert.equal(env.cell_('通常'), '通常');
});
t('photo links: only drive.google.com folder/file URLs', () => {
  const { env, answers } = makeEnv();
  yes(env); env.submitQuote('MAT-001', 1000); env.updateProgress('MAT-001', '着工');
  for (const u of ['http://drive.google.com/drive/folders/abc', 'https://evil.example/drive.google.com/drive/folders/abc', 'https://drive.google.com.evil.example/drive/folders/abc', 'https://drive.google.com/', 'javascript:alert(1)', 'https://example.com/a.jpg', 'https://docs.google.com/document/d/abc', 'https://drive.google.com/drive/folders/' + 'a'.repeat(400)]) {
    assert.ok(run(() => env.markComplete('MAT-001', u, '')).err, 'should reject ' + u);
  }
  assert.match(run(() => env.markComplete('MAT-001', '', '')).err, /どちらか/);
  env.markComplete('MAT-001', 'https://drive.google.com/drive/folders/1AbC_d-E?usp=sharing', '');
  assert.equal(answers().at(-1)['写真フォルダURL'], 'https://drive.google.com/drive/folders/1AbC_d-E?usp=sharing');
  const { env: e2 } = makeEnv();
  yes(e2); e2.submitQuote('MAT-001', 1000); e2.updateProgress('MAT-001', '着工');
  assert.ok(e2.markComplete('MAT-001', 'https://drive.google.com/file/d/1AbC/view', ''));
});
t('closed case: all writes refused, nothing appended', () => {
  const { env, st } = makeEnv();
  const calls = [() => env.answerFeasibility('MAT-003', '対応可', ''), () => env.setSiteVisitDate('MAT-003', '2027-01-05'), () => env.submitQuote('MAT-003', 1000), () => env.setSchedule('MAT-003', '2027-01-05', ''),
    () => env.updateProgress('MAT-003', '着工'), () => env.markComplete('MAT-003', '', 'x'), () => env.sendReport('MAT-003', 'x')];
  for (const c of calls) assert.match(run(c).err, /終了/);
  assert.equal(st.writes.length, 0);
  assert.equal(env.getMyCase('MAT-003').closed, true);
});
t('full flow persists state: answer -> visit -> quote -> schedule -> progress -> complete -> report', () => {
  const { env, answers } = makeEnv();
  assert.equal(env.getMyCase('MAT-001').status, '回答待ち');
  assert.equal(env.answerFeasibility('MAT-001', '対応可', '').status, '現地確認日待ち');
  assert.equal(env.setSiteVisitDate('MAT-001', '2026-12-18', '午前').status, '見積待ち');
  assert.equal(env.submitQuote('MAT-001', 350000).status, '日程待ち');
  assert.equal(env.setSchedule('MAT-001', '2027-01-10', '2027-01-14').status, '施工中');
  assert.equal(env.updateProgress('MAT-001', '工事中', '順調').history.at(-1).value, '工事中');
  assert.equal(env.markComplete('MAT-001', 'https://drive.google.com/drive/folders/zzz', '').status, '完了報告済み');
  assert.match(run(() => env.updateProgress('MAT-001', '工事中')).err, /完了を報告済み/);
  const r = env.sendReport('MAT-001', '追加の相談です', '追加工事の相談');   // 完了後も連絡はできる
  assert.equal(r.history.at(-1).kind, '報告');
  assert.equal(env.getMyCase('MAT-001').history.length, 7);
  assert.equal(answers().length, 7);
  assert.ok(run(() => env.updateProgress('MAT-001', 'x')).err);
  assert.ok(run(() => env.sendReport('MAT-001', 'x', '変な種類')).err);
});
t('a partner never sees another partner\'s answers', () => {
  const { env, st } = makeEnv();
  env.answerFeasibility('MAT-001', '対応可', '');
  st.email = 'b@example.com';
  env.answerFeasibility('MAT-002', '対応不可', '忙しい');
  assert.equal(env.getMyCase('MAT-002').history.length, 1);
  st.email = 'a@example.com';
  assert.equal(env.getMyCase('MAT-001').history.length, 1);
});
t('writes go to 回答 only; 担当案件 is never modified', () => {
  const { env, st } = makeEnv();
  const before = JSON.stringify(st.sheets['担当案件']);
  env.answerFeasibility('MAT-001', '対応可', '');
  env.submitQuote('MAT-001', 1000);
  env.sendReport('MAT-001', 'こんにちは');
  assert.ok(st.writes.length === 3 && st.writes.every((w) => w === '回答'));
  assert.equal(JSON.stringify(st.sheets['担当案件']), before);
});
t('no customer contact fields in the schema, outputs or the page', () => {
  const { env, addCase } = makeEnv();
  const bad = /氏名|お名前|担当者名|電話|TEL|メールアドレス|住所|tel|phone|name|報酬|粗利|成約/i;
  for (const h of [...env.CASE_HEADERS, ...env.ANSWER_HEADERS]) if (h !== '担当者メール' && h !== '回答者メール') assert.ok(!bad.test(h), h);
  addCase('MAT-020', 'a@example.com', { 修繕内容: '連絡は 090-1234-5678 または taro@example.com へ', 管理者メモ: '電話 089 123 4567', 写真フォルダURL: 'https://evil.example/x' });
  const d = env.getMyCase('MAT-020');
  const dump = JSON.stringify(d) + JSON.stringify(env.listMyCases());
  assert.ok(!/090-1234|taro@|089 123|5678/.test(dump), dump);
  assert.equal(d.photoFolderUrl, '');
  assert.ok(!('担当者メール' in d) && !/b@example\.com/.test(dump));
  const keys = Object.keys(d);
  for (const k of keys) assert.ok(!/name|tel|phone|mail|fee|price|sales/i.test(k), k);
});
t('photo folder from admin is shown only when it is a Drive URL', () => {
  const { env, addCase } = makeEnv();
  addCase('MAT-021', 'a@example.com', { 写真フォルダURL: 'https://drive.google.com/drive/folders/okok', '顧客同意(共有)': '同意済み' });
  assert.equal(env.getMyCase('MAT-021').photoFolderUrl, 'https://drive.google.com/drive/folders/okok');
});
t('M4: photo link hidden when closed, when consent mark is missing/blank, or the column is absent', () => {
  const U = 'https://drive.google.com/drive/folders/okok';
  const { env, st, addCase } = makeEnv();
  addCase('P-1', 'a@example.com', { 写真フォルダURL: U, '顧客同意(共有)': '同意済み' });
  addCase('P-2', 'a@example.com', { 写真フォルダURL: U, '顧客同意(共有)': '' });
  addCase('P-3', 'a@example.com', { 写真フォルダURL: U });                                      // 印の列が無い行（空）
  addCase('P-4', 'a@example.com', { 写真フォルダURL: U, '顧客同意(共有)': '同意済み', 状態: '取消' });
  addCase('P-5', 'a@example.com', { 写真フォルダURL: U, '顧客同意(共有)': '○', 状態: ' 完 了 ' });
  addCase('P-6', 'a@example.com', { 写真フォルダURL: U, '顧客同意(共有)': '取消' });
  addCase('P-7', 'a@example.com', { 写真フォルダURL: U, '顧客同意(共有)': '○', 状態: '失注' });
  assert.equal(env.getMyCase('P-1').photoFolderUrl, U);
  for (const n of ['P-2', 'P-3', 'P-4', 'P-5', 'P-6', 'P-7']) assert.equal(env.getMyCase(n).photoFolderUrl, '', n);
  assert.ok(!JSON.stringify(env.listMyCases()).includes('okok'), 'list never carries the photo link');
  // 印の列そのものが無いシートでも出さない
  const sh = st.sheets['担当案件'].rows, ci = sh[0].indexOf('顧客同意(共有)');
  sh.forEach((r) => r.splice(ci, 1));
  assert.equal(env.getMyCase('P-1').photoFolderUrl, '');
});
t('M4: removed from the case (担当者メール changed) -> no access to the link at all', () => {
  const { env, addCase } = makeEnv();
  addCase('P-8', 'b@example.com', { 写真フォルダURL: 'https://drive.google.com/drive/folders/okok', '顧客同意(共有)': '同意済み' });
  assert.match(run(() => env.getMyCase('P-8')).err, /担当ではありません/);
  addCase('P-9', '', { 写真フォルダURL: 'https://drive.google.com/drive/folders/okok', '顧客同意(共有)': '同意済み' });
  assert.match(run(() => env.getMyCase('P-9')).err, /担当ではありません/);
});
t('M4: a closed case returns no link even right after a write', () => {
  const { env, st, addCase } = makeEnv();
  addCase('P-10', 'a@example.com', { 写真フォルダURL: 'https://drive.google.com/drive/folders/okok', '顧客同意(共有)': '同意済み' });
  assert.equal(env.getMyCase('P-10').photoFolderUrl, 'https://drive.google.com/drive/folders/okok');
  const rows = st.sheets['担当案件'].rows, i = env.CASE_HEADERS.indexOf('状態'), r = rows.find((x) => x[0] === 'P-10');
  r[i] = '終了';
  assert.equal(env.getMyCase('P-10').photoFolderUrl, '');
  assert.match(run(() => env.answerFeasibility('P-10', '対応可', '')).err, /終了/);
});
t('M6: standalone project - needs PARTNER_SHEET_ID, never getActiveSpreadsheet, no installer/onOpen', () => {
  assert.ok(!/getActiveSpreadsheet|getActive\(|SpreadsheetApp\.getUi|function onOpen|installPartnerSheets/.test(SRC.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '')));
  const { env } = makeEnv({ sheetId: '' });
  assert.match(run(() => env.listMyCases()).err, /設定されていません/);
  assert.equal(run(() => makeEnv().env.listMyCases()).v.cases.length > 0, true);
});
t('missing sheet or column gives a clear error, not partial data', () => {
  const { env, st } = makeEnv();
  st.sheets['担当案件'].rows[0] = st.sheets['担当案件'].rows[0].filter((h) => h !== '担当者メール');
  assert.match(run(() => env.listMyCases()).err, /担当者メール/);
  st.sheets['担当案件'].rows[0] = env.CASE_HEADERS.slice();
  delete st.sheets['回答'];
  assert.equal(run(() => env.getMyCase('MAT-001')).err, undefined);                         // 読み取りは、回答シートが無くても（回答なしとして）動く
  assert.match(run(() => env.answerFeasibility('MAT-001', '対応可', '')).err, /回答/);          // 書き込みは、はっきりしたエラーで失敗する
});
t('partner.html: window.API adapter, no innerHTML, no admin or contact fields', () => {
  assert.match(HTML, /window\.API\s*=\s*window\.API\s*\|\|/);
  assert.match(HTML, /google\.script\.run/);
  assert.ok(!/innerHTML/.test(HTML));
  assert.match(HTML, /width=device-width/);
  assert.ok(!/google\.script\.run/.test(HTML.replace(/window\.API = window\.API \|\|[\s\S]*?\n\};/, '')), 'google.script.run only inside the adapter');
  for (const n of ['listMyCases', 'getMyCase', 'answerFeasibility', 'setSiteVisitDate', 'submitQuote', 'setSchedule', 'updateProgress', 'markComplete', 'sendReport']) assert.ok(HTML.includes("'" + n + "'"), n);
  assert.ok(!/電話番号|メールアドレス|報酬/.test(HTML.replace('お客様のお名前・電話番号・メールは、この画面には出ません', '')));
});

// ---- 追加：順序・終了・重複・版・同意前・通信失敗 ---------------------------------------------------------------
const rowsOf = (st) => st.sheets['回答'].rows.length - 1;
const setState = (env, st, no, state) => {
  const rows = st.sheets['担当案件'].rows, ci = rows[0].indexOf('案件番号'), si = rows[0].indexOf('状態');
  rows.find((r, i) => i > 0 && r[ci] === no)[si] = state;
};

t('1. step order is enforced on the server (answer first; 対応不可 closes; complete needs quote + schedule/progress)', () => {
  const { env, st } = makeEnv();
  const earlyOf = (env) => [() => env.setSiteVisitDate('MAT-001', '2027-01-05'), () => env.submitQuote('MAT-001', 1000), () => env.setSchedule('MAT-001', '2027-01-05', ''),
    () => env.updateProgress('MAT-001', '着工'), () => env.markComplete('MAT-001', '', 'x')];
  const early = earlyOf(env);
  for (const c of early) assert.match(run(c).err, /先に対応可否を回答してください/);
  assert.equal(rowsOf(st), 0);
  assert.ok(env.sendReport('MAT-001', '質問です', '質問'));   // 連絡は対応可否の前でも可
  yes(env);
  assert.match(run(() => env.markComplete('MAT-001', '', 'x')).err, /見積と施工日程/);
  env.submitQuote('MAT-001', 1000);
  assert.match(run(() => env.markComplete('MAT-001', '', 'x')).err, /見積と施工日程/);
  env.setSchedule('MAT-001', '2027-01-05', '');
  assert.equal(env.markComplete('MAT-001', '', 'x').status, '完了報告済み');
  // 見積＋進捗でも完了できる
  const b = makeEnv(); yes(b.env); b.env.submitQuote('MAT-001', 1000); b.env.updateProgress('MAT-001', '着工');
  assert.ok(b.env.markComplete('MAT-001', '', 'x'));
  // 対応不可：以降の操作は閉じる（連絡だけ可）
  const c = makeEnv(); c.env.answerFeasibility('MAT-001', '対応不可', '忙しい');
  const n0 = rowsOf(c.st);
  for (const f of [() => c.env.answerFeasibility('MAT-001', '対応可', ''), ...earlyOf(c.env)]) assert.match(run(f).err, /対応不可/);
  assert.equal(rowsOf(c.st), n0);
  assert.deepEqual(Array.from(c.env.getMyCase('MAT-001').actions), ['report']);
  assert.ok(c.env.sendReport('MAT-001', 'やはり可能です', 'その他'));
});

t('2. closed case (状態 set by admin on the partner sheet) rejects ALL writes, including reports', () => {
  for (const state of ['完了', '終了', 'クローズ', 'キャンセル', '取消', '失注', '対応不可', ' クローズ ', '終　了'.replace('　', '')]) {
    const { env, st } = makeEnv();
    yes(env); env.submitQuote('MAT-001', 1000);           // 作業の途中で
    setState(env, st, 'MAT-001', state);                   // 管理者が状態を変更
    const n0 = rowsOf(st);
    const calls = [() => env.answerFeasibility('MAT-001', '対応可', ''), () => env.setSiteVisitDate('MAT-001', '2027-01-05'), () => env.submitQuote('MAT-001', 2000), () => env.setSchedule('MAT-001', '2027-01-05', ''),
      () => env.updateProgress('MAT-001', '着工'), () => env.markComplete('MAT-001', '', 'x'), () => env.sendReport('MAT-001', 'x')];
    for (const c of calls) assert.match(run(c).err, /終了/, state);
    assert.equal(rowsOf(st), n0, state);
    const v = env.getMyCase('MAT-001');
    assert.equal(v.closed, true); assert.deepEqual(Array.from(v.actions), []);
  }
  const { env, st } = makeEnv();
  setState(env, st, 'MAT-001', '対応中');   // 閉じていない状態なら通常どおり
  assert.ok(yes(env));
});

t('3. duplicate submits: the same requestId (replay / double click) writes one row; new ids still write', () => {
  const { env, st, answers } = makeEnv();
  const r1 = env.answerFeasibility('MAT-001', '対応可', '', undefined, 'req-aaaaaaaa1');
  const r2 = env.answerFeasibility('MAT-001', '対応可', '', undefined, 'req-aaaaaaaa1');
  assert.equal(rowsOf(st), 1);
  assert.equal(r1.caseNo, r2.caseNo);
  env.submitQuote('MAT-001', 5000, '', undefined, 'req-quote0001');
  env.submitQuote('MAT-001', 5000, '', undefined, 'req-quote0001');
  env.submitQuote('MAT-001', 5000, '', undefined, 'req-quote0001');
  assert.equal(rowsOf(st), 2);
  env.submitQuote('MAT-001', 5000, '', undefined, 'req-quote0002');   // 本当に新しい送信は通る
  env.sendReport('MAT-001', '同じ文面', 'その他', 'req-report001'); env.sendReport('MAT-001', '同じ文面', 'その他', 'req-report001');
  assert.equal(rowsOf(st), 4);
  assert.equal(answers()[0]['回答ID'], 'ANS-req-aaaaaaaa1');
  assert.equal(new Set(answers().map((a) => a['回答ID'])).size, 4);
  // 識別子なし（従来どおり）は、その都度追記
  env.submitQuote('MAT-001', 6000); env.submitQuote('MAT-001', 6000);
  assert.equal(rowsOf(st), 6);
  // 完了の再送：成功扱いで追記しない。完了後に新しい識別子の更新は拒否
  env.setSchedule('MAT-001', '2027-01-05', '');
  env.markComplete('MAT-001', '', 'x', undefined, 'req-done0001');
  const n = rowsOf(st);
  assert.equal(env.markComplete('MAT-001', '', 'x', undefined, 'req-done0001').status, '完了報告済み');
  assert.equal(rowsOf(st), n);
  assert.match(run(() => env.markComplete('MAT-001', '', 'x', undefined, 'req-done0002')).err, /完了を報告済み/);
  // 識別子が他の案件・他人のものと衝突したら拒否。形式不正も拒否
  assert.match(run(() => env.answerFeasibility('MAT-004', '対応可', '', undefined, 'req-aaaaaaaa1')).err, /重複/);
  assert.ok(run(() => env.answerFeasibility('MAT-004', '対応可', '', undefined, 'a b')).err);
  assert.ok(run(() => env.answerFeasibility('MAT-004', '対応可', '', undefined, 'x')).err);
  // 終了した案件では、再送も拒否
  setState(env, st, 'MAT-001', '完了');
  assert.match(run(() => env.markComplete('MAT-001', '', 'x', undefined, 'req-done0001')).err, /終了/);
});

t('5. stale overwrite: an old version is rejected for schedule/progress (and others); current or omitted version passes', () => {
  const { env, st } = makeEnv();
  yes(env); env.submitQuote('MAT-001', 1000);
  const v0 = env.getMyCase('MAT-001').version;
  assert.ok(v0);
  const other = env.setSchedule('MAT-001', '2027-01-05', '2027-01-06', '', v0);      // v0 は最新なので通る
  assert.notEqual(other.version, v0);
  const n = rowsOf(st);
  const msgRe = /^他の更新があります。再読み込みしてください$/;
  assert.match(run(() => env.setSchedule('MAT-001', '2027-02-01', '', '', v0)).err, msgRe);   // 古い画面からの上書き
  assert.match(run(() => env.updateProgress('MAT-001', '着工', '', v0)).err, msgRe);
  assert.match(run(() => env.submitQuote('MAT-001', 2000, '', v0)).err, msgRe);
  assert.match(run(() => env.markComplete('MAT-001', '', 'x', v0)).err, msgRe);
  assert.equal(rowsOf(st), n);
  assert.ok(env.updateProgress('MAT-001', '着工', '', other.version));
  assert.ok(env.sendReport('MAT-001', '版に関係なく連絡できる', 'その他'));
  assert.ok(env.updateProgress('MAT-001', '工事中'));                                // 版を渡さない従来の呼び方
  // 古い画面での再送でも、受け付け済みの同じ識別子なら成功（重複の判定が先）
  const cur = env.getMyCase('MAT-001').version;
  env.updateProgress('MAT-001', '完了確認待ち', '', cur, 'req-prog0001');
  assert.ok(env.updateProgress('MAT-001', '完了確認待ち', '', cur, 'req-prog0001'));
  // 管理者が任意列「更新日時」を更新したら、それも版に反映される
  const rows = st.sheets['担当案件'].rows;
  rows[0].push('更新日時'); rows.slice(1).forEach((r) => r.push(''));
  const vA = env.getMyCase('MAT-001').version;
  rows[1][rows[0].length - 1] = '2026-12-13 12:30:00';
  assert.notEqual(env.getMyCase('MAT-001').version, vA);
  assert.match(run(() => env.updateProgress('MAT-001', '着工', '', vA)).err, msgRe);
});

t('6. before consent: list/get responses have no customer name, phone, email or exact address (keys and values)', () => {
  const { env, st } = makeEnv();
  const rows = st.sheets['担当案件'].rows;
  const extra = { 顧客名: '山田太郎', 電話番号: '090-9999-8888', 顧客メール: 'yamada.taro@example.org', 住所: '愛媛県松山市三番町1-2-3', 氏名: '山田太郎', お名前: '山田太郎' };
  Object.keys(extra).forEach((k) => { rows[0].push(k); rows.slice(1).forEach((r) => r.push(extra[k])); });
  rows[1][rows[0].indexOf('物件エリア')] = '松山市三番町1-2-3 山田ビル201';
  rows[1][rows[0].indexOf('顧客の希望')] = '電話は 090-9999-8888、yamada.taro@example.org まで';
  rows[1][rows[0].indexOf('修繕内容')] = '外壁（連絡先 08012345678）';
  yes(env);
  const outs = [env.getMyCase('MAT-001'), env.listMyCases(), env.getMyCase('MAT-004')];
  const dump = JSON.stringify(outs);
  for (const bad of ['山田', '9999', '8888', 'yamada', 'example.org', '1-2-3', '201', '08012345678', 'ビル']) assert.ok(!dump.includes(bad), 'leaked: ' + bad);
  assert.equal(env.getMyCase('MAT-001').area, '松山市三番町');
  const keys = JSON.stringify(outs, (k, v) => (v && typeof v === 'object' && !Array.isArray(v) ? (Object.keys(v).forEach((x) => { if (/顧客|電話|住所|氏名|お名前|メール|name|tel|phone|mail|address/i.test(x)) throw new Error('key present: ' + x); }), v) : v));
  assert.ok(keys);
  for (const c of env.listMyCases().cases) assert.deepEqual(Object.keys(c).sort(), ['actions', 'area', 'assignedAt', 'buildingType', 'caseNo', 'closed', 'deadline', 'nextAction', 'needsAnswer', 'overdue', 'status', 'workType'].sort());
});

// ---- partner.html：最小の偽DOMの上で実際の画面コードを動かす ------------------------------------------------------
function loadPage() {
  const mkEl = (tag) => {
    const e = { tagName: tag, children: [], attrs: {}, listeners: {}, style: {}, value: '', disabled: false, hidden: false, className: '', _text: '' };
    e.classList = { toggle(c, on) { const s = new Set(e.className.split(/\s+/).filter(Boolean)); (on ? s.add(c) : s.delete(c)); e.className = [...s].join(' '); }, contains: (c) => e.className.split(/\s+/).includes(c) };
    e.appendChild = (c) => { e.children.push(c); return c; };
    e.setAttribute = (k, v) => { e.attrs[k] = v; if (k === 'class') e.className = v; if (k === 'value') e.value = v; };
    e.addEventListener = (ev, f) => { (e.listeners[ev] = e.listeners[ev] || []).push(f); };
    e.click = () => { if (e.disabled) return; (e.listeners.click || []).forEach((f) => f({})); if (e.onclick) e.onclick(); };
    Object.defineProperty(e, 'textContent', { get() { return e._text + e.children.map((c) => c.textContent).join(''); }, set(v) { e.children = []; e._text = String(v); } });
    return e;
  };
  const byId = {};
  for (const id of ['main', 'title', 'back', 'toast', 'reload']) byId[id] = mkEl(id === 'main' ? 'main' : 'div');
  const doc = { createElement: mkEl, createTextNode: (x) => ({ textContent: String(x), children: [] }), getElementById: (id) => byId[id] };
  const calls = [];
  const win = { scrollTo() {}, google: undefined };
  const ctx = { document: doc, window: win, setTimeout, clearTimeout, Date, Math, JSON, Promise, Number, Object, Array, String, RegExp, Error };
  win.API = { call: null };
  vm.createContext(ctx);
  const script = HTML.match(/<script>([\s\S]*)<\/script>/)[1];
  return { ctx, win, byId, calls, script, run: () => vm.runInContext(script, ctx) };
}
const walk = (n, out = []) => { out.push(n); (n.children || []).forEach((c) => walk(c, out)); return out; };
const findAll = (root, f) => walk(root).filter((n) => n.tagName && f(n));
const flush = async () => { for (let i = 0; i < 8; i++) await new Promise((r) => setTimeout(r, 0)); };

t('4. partner.html: network failure shows an error (not success), keeps input, retries with the same requestId; double click sends once', async () => {
  const pg = loadPage();
  const caseView = (version) => ({ caseNo: 'MAT-001', status: '回答待ち', nextAction: '対応できるか回答してください。', actions: ['answer', 'report'], closed: false, history: [], version, area: '松山市', workType: '外壁', deadline: '', overdue: false });
  const sent = [];
  let mode = 'fail';
  pg.win.API.call = (name, args) => {
    if (name === 'listMyCases') return Promise.resolve({ today: '2026-12-13', cases: [{ ...caseView('v1'), needsAnswer: true }] });
    if (name === 'getMyCase') return Promise.resolve(caseView('v1'));
    sent.push({ name, args });
    if (mode === 'fail') return Promise.reject(new Error('Failed to fetch'));
    if (mode === 'hang') return new Promise(() => {});
    return Promise.resolve({ ...caseView('v2'), status: '現地確認日待ち' });
  };
  pg.run(); await flush();
  const main = pg.byId.main;
  findAll(main, (n) => /card/.test(n.className))[0].click(); await flush();
  findAll(main, (n) => n.tagName === 'button' && n.textContent === '回答する')[0].click(); await flush();
  findAll(main, (n) => n.tagName === 'button' && n.textContent === '条件があれば対応できます')[0].click();
  const memo = findAll(main, (n) => n.tagName === 'textarea')[0]; memo.value = '来週なら可能です';
  const submit = () => findAll(main, (n) => n.tagName === 'button' && /^(回答する|再送信する)$/.test(n.textContent))[0];
  // 失敗：成功メッセージを出さない・入力が残る・再送できる
  submit().click(); await flush();
  assert.equal(sent.length, 1);
  assert.ok(/err/.test(pg.byId.toast.className) && !/送りました/.test(pg.byId.toast.textContent), 'toast must be an error');
  assert.match(main.textContent, /送れていません/);
  assert.equal(pg.byId.title.textContent, '対応できますか');
  assert.equal(findAll(main, (n) => n.tagName === 'textarea')[0].value, '来週なら可能です');
  assert.equal(submit().textContent, '再送信する'); assert.equal(submit().disabled, false);
  // 再送：同じ requestId・同じ版。二重クリックは1回だけ
  mode = 'hang';
  submit().click(); submit().click(); await flush();
  assert.equal(sent.length, 2, 'double click must send once');
  assert.equal(sent[1].args.at(-1), sent[0].args.at(-1), 'retry reuses the requestId');
  assert.equal(sent[0].args.at(-2), 'v1');
  assert.deepEqual(Array.from(sent[0].args.slice(0, 3)), ['MAT-001', '条件付き', '来週なら可能です']);
});

t('M5: completion form guides sharing with the owner only, warns against 「リンクを知っている全員」, has numbered steps', async () => {
  for (const [shareWith, expectText] of [['owner@example.com', 'owner@example.com'], ['', '管理者のGoogleアカウント']]) {
    const pg = loadPage();
    const cv = { caseNo: 'MAT-001', status: '施工中', nextAction: 'x', actions: ['complete'], closed: false, history: [], version: 'v1', area: '松山市', workType: '外壁', deadline: '', overdue: false, shareWith };
    pg.win.API.call = (name) => Promise.resolve(name === 'listMyCases' ? { today: '2026-12-13', cases: [{ ...cv, needsAnswer: false }] } : cv);
    pg.run(); await flush();
    const main = pg.byId.main;
    findAll(main, (n) => /card/.test(n.className))[0].click(); await flush();
    findAll(main, (n) => n.tagName === 'button' && n.textContent === '完了を報告')[0].click(); await flush();
    assert.equal(findAll(main, (n) => n.tagName === 'li').length, 3, 'three numbered steps');
    assert.ok(findAll(main, (n) => n.tagName === 'ol').length === 1);
    assert.ok(main.textContent.includes(expectText), expectText);
    const warn = findAll(main, (n) => /warnbox/.test(n.className))[0];
    assert.ok(warn && /「リンクを知っている全員」にはしないでください/.test(warn.textContent));
    assert.ok(!/リンクを知っている全員.*(選|設定します|にして)/.test(findAll(main, (n) => n.tagName === 'li').map((n) => n.textContent).join('')));
  }
});
t('M5: server returns shareWith only from OWNER_EMAIL (valid address), else empty', () => {
  const { env, st } = makeEnv();
  assert.equal(env.getMyCase('MAT-001').shareWith, '');
  const mk = (v) => { const m = makeEnv(); m.env.PropertiesService.getScriptProperties = () => ({ getProperty: (k) => ({ PARTNER_EMAILS: 'a@example.com', PARTNER_SHEET_ID: 'psheet', OWNER_EMAIL: v })[k] ?? null }); return m.env.getMyCase('MAT-001').shareWith; };
  assert.equal(mk('owner@example.com'), 'owner@example.com');
  assert.equal(mk('not an address <script>'), '');
});
t('minor: validation errors show next to the field with no retry button; network errors keep 再送信する', async () => {
  const pg = loadPage();
  const cv = { caseNo: 'MAT-001', status: '見積待ち', nextAction: 'x', actions: ['quote'], closed: false, history: [], version: 'v1', area: '松山市', workType: '外壁', deadline: '', overdue: false };
  let mode = 'validation', sent = 0;
  pg.win.API.call = (name) => {
    if (name === 'listMyCases') return Promise.resolve({ today: '2026-12-13', cases: [{ ...cv, needsAnswer: false }] });
    if (name === 'getMyCase') return Promise.resolve(cv);
    sent++;
    return Promise.reject(new Error(mode === 'validation' ? 'Error: 見積金額は、円の整数（例 480000）で入力してください。' : 'Failed to fetch'));
  };
  pg.run(); await flush();
  const main = pg.byId.main;
  findAll(main, (n) => /card/.test(n.className))[0].click(); await flush();
  findAll(main, (n) => n.tagName === 'button' && n.textContent === '見積金額を入力')[0].click(); await flush();
  findAll(main, (n) => n.tagName === 'input')[0].value = 'abc';
  const btn = () => findAll(main, (n) => n.tagName === 'button' && /^(見積を送る|再送信する)$/.test(n.textContent))[0];
  btn().click(); await flush();
  assert.equal(sent, 1);
  assert.equal(btn().textContent, '見積を送る', 'no retry label for validation errors');
  assert.ok(!/送れていません|再送信/.test(main.textContent) && !/送れていません/.test(pg.byId.toast.textContent));
  const fe = findAll(main, (n) => /\bfe\b/.test(n.className) && n.style.display === 'block')[0];
  assert.ok(fe && /見積金額は、円の整数/.test(fe.textContent), 'message sits in the field');
  mode = 'network';
  btn().click(); await flush();
  assert.equal(btn().textContent, '再送信する');
  assert.match(main.textContent, /送れていません/);
});

(async () => {
  for (const f of pending) await f();
  console.log(`\n${passed} tests passed`);
})();

