// 管理プロジェクト（Code.gs＋Sales.gs＋AdminApp.gs）を、メモリ上の Google 模擬（demo/gas-mock.js）の上で実行する。テスト・ビルド検査用。
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const root = new URL('../../', import.meta.url);
const read = (p) => readFileSync(new URL(p, root), 'utf8');
vm.runInThisContext(read('demo/gas-mock.js'));
const makeGasMock = globalThis.makeGasMock;

// 管理プロジェクト用に doPost/doGet（公開受付の入口）を除いた Code.gs。build-gas.mjs と同じ規則
export function adminCode() {
  return read('backend/google-apps-script/Code.gs').replace(/\/\/ @intake-entry-begin[\s\S]*?\/\/ @intake-entry-end\n?/, '');
}

export const PARTNER_SHEET = 'psheet-0000000001';
export function makeAdminEnv(opts = {}) {
  const user = opts.user === undefined ? 'owner@example.com' : opts.user;
  const sheetIds = ['sheet1', PARTNER_SHEET, ...(opts.partnerSheets || [])];
  const mock = makeGasMock({ user, sheetIds });
  const env = mock.env;
  env.ScriptApp = { getProjectTriggers: () => [], deleteTrigger() {}, newTrigger: () => ({ timeBased: () => ({ everyMinutes: () => ({ create() {} }) }) }) };
  vm.createContext(env);
  for (const code of [opts.fullCode ? read('backend/google-apps-script/Code.gs') : adminCode(), ...['Review', 'Sales', 'Ai', 'AdminApp'].map((n) => read(`backend/google-apps-script/${n}.gs`))]) vm.runInContext(code, env);
  const props = mock.state.props;
  Object.assign(props, { SHEET_ID: 'sheet1', PHOTO_FOLDER_ID: 'folder1', CASE_PREFIX: 'MAT', NOTIFY_EMAIL: 'desk@example.com', LP_BASE_URL: 'https://lp.sample-desk.jp', LP_DEFAULT_PATH: '/repair/', ADMIN_EMAILS: opts.adminEmails === undefined ? 'owner@example.com' : opts.adminEmails,
    SENDER_BLOCK: '――――\n架空デスク株式会社\n運営者：架空 太郎\n連絡先：info@sample-desk.example', PRODUCTION_LP_OK: 'true', FEE_RATE: opts.noFee ? '' : '0.07' });
  if (!opts.noFee) props.FEE_RATE = '0.07'; else delete props.FEE_RATE;
  if (!opts.realClock) env.sendNow_ = () => new Date('2027-02-01T03:00:00Z');       // 送付の前提条件（営業開始日 2027/01/06 以降）の判定の「いま」。試験では、開始日を過ぎた日に固定する
  if (!opts.noPrereqs) props.SEND_PREREQS = JSON.stringify({ operator: '2026/12/01', domain: '2026/12/01', terms: '2026/12/01', expert: '2026/12/01', startdate: '2027/01/06', google: '2026/12/01', owner: '2026/12/01' });       // 送付の前提条件（試験では、すべて確認済みを既定にする）
  // 台帳の初期状態（setup() 相当）
  const hdr = mock.book('sheet1').hdr, rows = mock.book('sheet1').rows;
  hdr['案件'] = env.CASE_HEADERS.slice(); rows['案件'] = [];
  hdr['協力事業者'] = env.PARTNER_HEADERS.slice(); rows['協力事業者'] = [];
  env.ensureSalesSheets_(env.SpreadsheetApp.openById('sheet1'));
  const J = (v) => JSON.parse(JSON.stringify(v));
  const rowsOf = (sheet, id = 'sheet1') => { const b = mock.book(id); return b.rows[sheet].map((r) => Object.fromEntries(b.hdr[sheet].map((h, i) => [h, r[i]]))); };
  const setUser = (u) => { mock.state.user = u; };
  return { mock, env, props, J, rowsOf, setUser, gm: mock.gm, state: mock.state };
}
