// 検証用：管理（Code/Review/Sales/Ai/AdminApp）と、パートナー用（PartnerApp）の本物の Apps Script を、
// 「1つの共有スプレッドシート置き場」の上で動かす。管理者のマスター台帳と、パートナー会社ごとのPARTNERシートは同じ置き場にある。
// 呼び出しのたびに Session.getActiveUser().getEmail() をその人のメールにする（リクエスト単位。同期処理なので他のリクエストへ漏れない）。
// すべて架空データ（example.com・555番号）。実在の会社・個人は使わない。
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { makeAdminEnv } from './gas-env.mjs';

const root = new URL('../../', import.meta.url);
const read = (p) => readFileSync(new URL(p, root), 'utf8');

export const USERS = {
  'admin@example.com': { label: '管理者（ADMIN）', role: 'admin' },
  'partner-a@example.com': { label: 'パートナーA（施工パートナー）', role: 'partner', deploy: 'a' },
  'other@example.com': { label: 'パートナーB：架空設備工業（別会社）', role: 'partner', deploy: 'b' },
  'stranger@example.com': { label: '部外者（権限なし）', role: 'none' },
};
export const PARTNER_SHEETS = { a: 'psheet-A-0000000001', b: 'psheet-B-0000000001' };
export const PARTNER_EMAIL = { a: 'partner-a@example.com', b: 'other@example.com' };

/** GAS の規則：google.script.run から呼べるのは、トップレベルで宣言された、末尾が _ でない関数だけ */
export function publicNames(...sources) {
  const out = new Set();
  for (const s of sources) for (const m of s.matchAll(/^function\s+([A-Za-z_$][\w$]*)\s*\(/gm)) if (!m[1].endsWith('_')) out.add(m[1]);
  return out;
}

const isDate = (v) => Object.prototype.toString.call(v) === '[object Date]';
/** google.script.run が受け付けない戻り値（Date・関数・循環）を、実際の Apps Script と同じく失敗にする。undefined は null にする */
export function gasSerializable(v, seen = new Set(), path = '$') {
  if (v === undefined || v === null) return null;
  const t = typeof v;
  if (t === 'function') throw new Error('戻り値に関数が含まれています: ' + path);
  if (t !== 'object') return v;
  if (isDate(v)) throw new Error('戻り値に Date が含まれています（Apps Script は Date を返せません）: ' + path);
  if (seen.has(v)) throw new Error('戻り値が循環しています: ' + path);
  seen.add(v);
  const out = Array.isArray(v) ? v.map((x, i) => gasSerializable(x, seen, path + '[' + i + ']')) : Object.fromEntries(Object.entries(v).map(([k, x]) => [k, gasSerializable(x, seen, path + '.' + k)]));
  seen.delete(v);
  return out;
}

export function createWorld() {
  const adminSrc = read('backend/google-apps-script/Code.gs').replace(/\/\/ @intake-entry-begin[\s\S]*?\/\/ @intake-entry-end\n?/, '') + '\n' + ['Review', 'Sales', 'Ai', 'AdminApp'].map((n) => read(`backend/google-apps-script/${n}.gs`)).join('\n');
  const partnerSrc = read('backend/partner-app/PartnerApp.gs');
  const A = makeAdminEnv({ user: 'admin@example.com', adminEmails: 'admin@example.com', partnerSheets: Object.values(PARTNER_SHEETS) });
  const S = (n) => vm.runInContext(n, A.env);
  // 初期データ（demo/seed.js：本物の関数で作る架空データ）。操作者は管理者
  vm.runInThisContext(read('demo/seed.js'));
  A.setUser('demo-owner@example.com');          // seed.js は ADMIN_EMAILS=demo-owner で投入する（投入後に admin@example.com へ置き換える）
  globalThis.demoSeed(S, A.mock, { partnerSheetId: PARTNER_SHEETS.a, noPreassign: true });       // 検証では、デモ用の「あらかじめ割り当て済みの案件」は作らない（割り当ての操作そのものを確かめるため）
  // 協力会社を2社にする：A＝施工パートナーA、B＝架空設備工業。会社ごとに別のPARTNERスプレッドシート
  const pb = A.mock.book('sheet1'), hd = pb.hdr['協力事業者'], col = (h) => hd.indexOf(h);
  const row = pb.rows['協力事業者'][0];
  row[col('メールアドレス')] = PARTNER_EMAIL.a;
  const rowB = row.slice();
  rowB[col('受付番号')] = 'PTN-20261201-002'; rowB[col('会社名・屋号')] = '架空設備工業（パートナーB）'; rowB[col('ご担当者名')] = '別会社（架空）'; rowB[col('電話番号')] = "05055550102"; rowB[col('メールアドレス')] = PARTNER_EMAIL.b;
  pb.rows['協力事業者'].push(rowB);
  A.props.PARTNER_SHEETS = JSON.stringify({ [PARTNER_EMAIL.a]: PARTNER_SHEETS.a, [PARTNER_EMAIL.b]: PARTNER_SHEETS.b });
  delete A.props.PARTNER_SHEET_ID;
  A.props.ADMIN_EMAILS = 'admin@example.com';
  // パートナー用スクリプト（会社ごとに別プロジェクト・別プロパティ）。同じ置き場を開く
  const deployments = {};
  for (const d of ['a', 'b']) {
    const mock = globalThis.makeGasMock({ user: '', sharedBooks: A.mock.state.books, sheetIds: Object.values(PARTNER_SHEETS) });
    mock.state.props.PARTNER_EMAILS = PARTNER_EMAIL[d];
    mock.state.props.PARTNER_SHEET_ID = PARTNER_SHEETS[d];
    mock.state.props.OWNER_EMAIL = 'admin@example.com';
    vm.createContext(mock.env);
    vm.runInContext(partnerSrc, mock.env);
    deployments[d] = { mock, env: mock.env };
  }
  A.setUser('');
  const adminPublic = publicNames(adminSrc), partnerPublic = publicNames(partnerSrc);
  const all = () => [A.mock, deployments.a.mock, deployments.b.mock];

  /** 1回の呼び出し：その人のメールを（全スクリプトの）Session に設定→実行→必ず空に戻す。*/
  function runAs(email, fn) {
    all().forEach((m) => { m.state.user = email || ''; });
    try { return fn(); } finally { all().forEach((m) => { m.state.user = ''; }); }
  }
  /** google.script.run.fn(...args) の相当。{ok:true,result} か {ok:false,error} */
  function rpc(app, deploy, email, fn, args) {
    const pub = app === 'admin' ? adminPublic : partnerPublic, env = app === 'admin' ? A.env : deployments[deploy].env;
    if (typeof fn !== 'string' || !pub.has(fn) || typeof env[fn] !== 'function') return { ok: false, error: '指定された関数が見つかりません: ' + String(fn).slice(0, 60) };
    try {
      const r = runAs(email, () => gasSerializable(env[fn].apply(null, Array.isArray(args) ? args : [])));
      return { ok: true, result: r };
    } catch (e) { return { ok: false, error: String((e && e.message) || e) }; }
  }
  /** doGet（本物）を呼び、返った HtmlOutput から { file | content } を得る */
  function doGet(app, deploy, email) {
    const env = app === 'admin' ? A.env : deployments[deploy].env;
    const o = runAs(email, () => env.doGet());
    return { file: o.file || '', content: o.content || '', title: o.title || '' };
  }
  const sheetRows = (id, name) => { const b = A.mock.book(id); return (b.rows[name] || []).map((r) => Object.fromEntries((b.hdr[name] || []).map((h, i) => [h, r[i]]))); };
  return { A, S, deployments, rpc, doGet, runAs, sheetRows, adminPublic, partnerPublic, adminSrc, partnerSrc, books: A.mock.state.books };
}
