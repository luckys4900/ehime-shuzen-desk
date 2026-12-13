// backend/partner-app/PartnerApp.gs を、Google のサービスを模したオブジェクトの上で実行して検証する（実環境の確認は README.md の手順）。
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import assert from 'node:assert/strict';

const SRC = readFileSync(new URL('../backend/partner-app/PartnerApp.gs', import.meta.url), 'utf8');
const HTML = readFileSync(new URL('../backend/partner-app/partner.html', import.meta.url), 'utf8');

function makeEnv({ email = 'a@example.com', emails = 'a@example.com, b@example.com' } = {}) {
  const st = { email, writes: [], sheets: {}, formulas: 0 };
  const props = { PARTNER_EMAILS: emails, PARTNER_SHEET_ID: 'psheet' };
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
    SpreadsheetApp: { openById: (id) => { assert.equal(id, 'psheet'); return { getSheetByName: (n) => (st.sheets[n] ? mkSheet(n) : null), insertSheet: (n) => { st.sheets[n] = mk(); return mkSheet(n); } }; } },
    HtmlService: { createHtmlOutput: (h) => ({ html: h, setTitle() { return this; } }), createHtmlOutputFromFile: (f) => ({ file: f, setTitle() { return this; }, addMetaTag() { return this; } }) },
    console,
  };
  vm.createContext(env);
  vm.runInContext(SRC, env);
  env.now_ = () => new Date('2026-12-13T03:00:00Z'); // 2026-12-13 12:00 JST
  st.sheets['担当案件'] = { rows: [env.CASE_HEADERS.slice()] };
  st.sheets['回答'] = { rows: [env.ANSWER_HEADERS.slice()] };
  const addCase = (no, mail, extra = {}) => {
    const o = { 案件番号: no, 割当日: '2026-12-10', 工事種別: '外壁補修', 物件エリア: '松山市三番町', 建物種別: '戸建て', 修繕内容: '外壁のひび割れ', 顧客の希望: 'できるだけ早く', 希望時期: '年内', 写真フォルダURL: '', 現地調査の要否: '要', 管理者メモ: '', 回答期限: '2026-12-20', 状態: '回答待ち', 担当者メール: mail, ...extra };
    st.sheets['担当案件'].rows.push(env.CASE_HEADERS.map((h) => o[h] ?? ''));
  };
  addCase('MAT-001', 'a@example.com');
  addCase('MAT-002', 'b@example.com');
  addCase('MAT-003', 'A@Example.com', { 状態: '完了' });
  addCase('MAT-004', 'a@example.com', { 回答期限: '2026-12-15' });
  const answers = () => st.sheets['回答'].rows.slice(1).map((r) => Object.fromEntries(env.ANSWER_HEADERS.map((h, i) => [h, r[i]])));
  return { env, st, addCase, answers };
}
const run = (fn) => { try { return { v: fn() }; } catch (e) { return { err: String(e.message) }; } };
const denied = (r) => assert.ok(r.err && /権限がありません/.test(r.err), 'denied: ' + JSON.stringify(r));

let passed = 0;
const t = (name, fn) => { fn(); passed++; console.log('ok -', name); };

const exported = [...SRC.matchAll(/^function (\w+)\(/gm)].map((m) => m[1]).filter((n) => !n.endsWith('_'));

t('exported functions are the expected set', () => {
  assert.deepEqual(exported.sort(), ['answerFeasibility', 'doGet', 'getMyCase', 'installPartnerSheets', 'listMyCases', 'markComplete', 'sendReport', 'setSchedule', 'setSiteVisitDate', 'submitQuote', 'updateProgress'].sort());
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
      () => env.submitQuote('MAT-001', 1000), () => env.setSchedule('MAT-001', '2027-01-05', ''), () => env.updateProgress('MAT-001', '着工'), () => env.markComplete('MAT-001', '', 'x'), () => env.sendReport('MAT-001', 'x'), () => env.installPartnerSheets()];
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
  for (const d of ['', 'あした', '2026-02-30', '2027-13-01', '2026-12-12', '2020-01-01', '2031-01-01', '2026/12/1x', '=1+1']) assert.ok(run(() => env.setSiteVisitDate('MAT-001', d)).err, 'should reject ' + d);
  assert.ok(run(() => env.setSchedule('MAT-001', '2026-12-20', '2026-12-19')).err);
  assert.ok(run(() => env.setSchedule('MAT-001', '2026-12-12', '')).err);
  assert.equal(st.writes.length, 0);
  assert.ok(env.setSiteVisitDate('MAT-001', '2026-12-13'));  // 今日は可
  assert.ok(env.setSchedule('MAT-001', '2026/12/20', '2026-12-25'));
});
t('amounts: only positive integers up to 9,000,000,000', () => {
  const { env, answers, st } = makeEnv();
  for (const a of [-1, 0, 1.5, '1.5', '-100', '九十', '', null, 9000000001, '9,000,000,001', 1e12, '1e5', 'NaN', Infinity]) assert.ok(run(() => env.submitQuote('MAT-001', a)).err, 'should reject ' + a);
  assert.equal(st.writes.length, 0);
  env.submitQuote('MAT-001', '480,000', 'メモ');
  env.submitQuote('MAT-001', 9000000000);
  const a = answers();
  assert.equal(a[0]['金額'], 480000);
  assert.equal(a[1]['金額'], 9000000000);
  assert.equal(typeof a[0]['金額'], 'number');
});
t('formula-injection text is stored as text (cell_) and length is capped', () => {
  const { env, answers, st } = makeEnv();
  env.answerFeasibility('MAT-001', '条件付き', '=HYPERLINK("http://x","y")');
  env.updateProgress('MAT-001', '着工', '+cmd|calc');
  env.sendReport('MAT-001', '@SUM(1)', 'その他');
  env.markComplete('MAT-001', '', '-2+3');
  assert.equal(st.formulas, 0);
  assert.equal(answers().length, 4);
  assert.ok(run(() => env.sendReport('MAT-001', 'x'.repeat(1001))).err);
  assert.ok(run(() => env.sendReport('MAT-001', '   ')).err);
  assert.equal(env.cell_('=1'), "'=1");
  assert.equal(env.cell_('@a'), "'@a");
  assert.equal(env.cell_('通常'), '通常');
});
t('photo links: only drive.google.com folder/file URLs', () => {
  const { env, answers } = makeEnv();
  for (const u of ['http://drive.google.com/drive/folders/abc', 'https://evil.example/drive.google.com/drive/folders/abc', 'https://drive.google.com.evil.example/drive/folders/abc', 'https://drive.google.com/', 'javascript:alert(1)', 'https://example.com/a.jpg', 'https://docs.google.com/document/d/abc', 'https://drive.google.com/drive/folders/' + 'a'.repeat(400)]) {
    assert.ok(run(() => env.markComplete('MAT-001', u, '')).err, 'should reject ' + u);
  }
  assert.match(run(() => env.markComplete('MAT-001', '', '')).err, /どちらか/);
  env.markComplete('MAT-001', 'https://drive.google.com/drive/folders/1AbC_d-E?usp=sharing', '');
  assert.equal(answers().at(-1)['写真フォルダURL'], 'https://drive.google.com/drive/folders/1AbC_d-E?usp=sharing');
  const { env: e2 } = makeEnv();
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
  addCase('MAT-021', 'a@example.com', { 写真フォルダURL: 'https://drive.google.com/drive/folders/okok' });
  assert.equal(env.getMyCase('MAT-021').photoFolderUrl, 'https://drive.google.com/drive/folders/okok');
});
t('missing sheet or column gives a clear error, not partial data', () => {
  const { env, st } = makeEnv();
  st.sheets['担当案件'].rows[0] = st.sheets['担当案件'].rows[0].filter((h) => h !== '担当者メール');
  assert.match(run(() => env.listMyCases()).err, /担当者メール/);
  st.sheets['担当案件'].rows[0] = env.CASE_HEADERS.slice();
  delete st.sheets['回答'];
  assert.match(run(() => env.getMyCase('MAT-001')).err, /回答/);
});
t('installPartnerSheets creates both sheets with headers only', () => {
  const { env, st } = makeEnv();
  st.sheets = {};
  assert.equal(env.installPartnerSheets().ok, true);
  assert.deepEqual(Array.from(st.sheets['担当案件'].rows[0]), Array.from(env.CASE_HEADERS));
  assert.equal(st.sheets['回答'].rows.length, 1);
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
console.log(`\n${passed} tests passed`);
