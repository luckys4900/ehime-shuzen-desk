// 3つの Apps Script プロジェクトを dist-gas/ に組み立てる（dist-gas は .gitignore）。
//   intake  … 公開受付（フォームの doPost・lead_import・capability_export）。Gmail・カレンダーの権限なし。実行＝自分／アクセス＝全員
//   admin   … 管理画面（スプレッドシートに紐づける）。Code.gs＋Sales.gs＋AdminApp.gs＋admin.html。実行＝アクセスしたユーザー／アクセス＝自分のみ
//   partner … 施工パートナー用（backend/partner-app/ の中身をそのまま）。オーナーが持つ【単体（スタンドアロン）プロジェクト】。どのシートにも紐づけない（PARTNER_SHEET_ID で開く）
// 使い方：node scripts/build-gas.mjs [出力先（既定 dist-gas）]
import { readFileSync, writeFileSync, mkdirSync, rmSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const gas = join(root, 'backend/google-apps-script'), partner = join(root, 'backend/partner-app');
const SCOPE = (s) => 'https://www.googleapis.com/auth/' + s;

const manifests = {
  intake: { timeZone: 'Asia/Tokyo', exceptionLogging: 'STACKDRIVER', runtimeVersion: 'V8',
    oauthScopes: [SCOPE('spreadsheets'), SCOPE('drive'), SCOPE('script.send_mail')],       // 通知メール（MailApp）のための send_mail。Gmail・カレンダーは持たない
    webapp: { executeAs: 'USER_DEPLOYING', access: 'ANYONE_ANONYMOUS' } },
  admin: { timeZone: 'Asia/Tokyo', exceptionLogging: 'STACKDRIVER', runtimeVersion: 'V8',
    oauthScopes: [SCOPE('spreadsheets'), SCOPE('drive'), SCOPE('script.send_mail'), 'https://mail.google.com/', SCOPE('calendar.readonly'), SCOPE('script.scriptapp'), SCOPE('script.container.ui'), SCOPE('script.external_request'), SCOPE('userinfo.email')],
    webapp: { executeAs: 'USER_ACCESSING', access: 'MYSELF' } },
  partner: { timeZone: 'Asia/Tokyo', exceptionLogging: 'STACKDRIVER', runtimeVersion: 'V8',
    oauthScopes: [SCOPE('spreadsheets'), SCOPE('userinfo.email')],
    webapp: { executeAs: 'USER_ACCESSING', access: 'ANYONE' } }
};
export const AI_RE = /ANTHROPIC|api\.anthropic|aiCall_|aiRewrite_|aiAudit_|UrlFetchApp|x-api-key/;
const w = (dir, name, text) => { mkdirSync(dir, { recursive: true }); writeFileSync(join(dir, name), text); };
const j = (o) => JSON.stringify(o, null, 2) + '\n';

/** sendNow_（送付の前提条件の「いま」）は、管理側のバンドルの中で1回だけ定義され、どこでも再代入されないこと（本番で時刻を差し替えられない） */
export function assertSingleSendNow(sources) {
  const all = Object.entries(sources).map(([name, src]) => [name, String(src).replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '')]);
  const defs = all.reduce((n, [, s]) => n + (s.match(/function\s+sendNow_\s*\(/g) || []).length, 0);
  if (defs !== 1) throw new Error('sendNow_ must be defined exactly once in the admin bundle (found ' + defs + ')');
  for (const [name, s] of all) if (/\bsendNow_\s*=[^=]/.test(s)) throw new Error('sendNow_ must not be reassigned in the admin bundle (' + name + ')');
}
export function buildGas(out) {
  rmSync(out, { recursive: true, force: true });
  const code = readFileSync(join(gas, 'Code.gs'), 'utf8');
  // intake：Code.gs だけ（AdminApp・Sales・admin.html は入れない）
  const review = readFileSync(join(gas, 'Review.gs'), 'utf8');
  const intakeCode = code.replace(/\/\/ @admin-ui-begin[\s\S]*?\/\/ @admin-ui-end\n?/g, '');
  if (intakeCode === code) throw new Error('admin-ui markers not found in Code.gs');
  for (const [name, src] of [['Code.gs', intakeCode], ['Review.gs', review]]) if (/HtmlService/.test(src)) throw new Error('intake bundle must not use HtmlService (' + name + ')');
  w(join(out, 'intake'), 'Code.gs', intakeCode); w(join(out, 'intake'), 'Review.gs', review); w(join(out, 'intake'), 'appsscript.json', j(manifests.intake));
  // admin：doPost/doGet（公開受付の入口）を除いた Code.gs ＋ Sales.gs ＋ AdminApp.gs ＋ admin.html
  const adminCode = code.replace(/\/\/ @intake-entry-begin[\s\S]*?\/\/ @intake-entry-end\n?/, '');
  if (adminCode === code) throw new Error('intake-entry marker not found in Code.gs');
  assertSingleSendNow({ 'Code.gs': adminCode, 'Review.gs': review, 'Sales.gs': readFileSync(join(gas, 'Sales.gs'), 'utf8'), 'Ai.gs': readFileSync(join(gas, 'Ai.gs'), 'utf8'), 'AdminApp.gs': readFileSync(join(gas, 'AdminApp.gs'), 'utf8') });
  w(join(out, 'admin'), 'Code.gs', adminCode);
  w(join(out, 'admin'), 'Review.gs', review);
  w(join(out, 'admin'), 'Sales.gs', readFileSync(join(gas, 'Sales.gs'), 'utf8'));
  w(join(out, 'admin'), 'Ai.gs', readFileSync(join(gas, 'Ai.gs'), 'utf8'));
  w(join(out, 'admin'), 'AdminApp.gs', readFileSync(join(gas, 'AdminApp.gs'), 'utf8'));
  w(join(out, 'admin'), 'admin.html', readFileSync(join(gas, 'admin.html'), 'utf8'));
  w(join(out, 'admin'), 'appsscript.json', j(manifests.admin));
  // partner：backend/partner-app/ の中身（管理用のコードは入れない）
  if (existsSync(join(partner, 'PartnerApp.gs'))) {
    w(join(out, 'partner'), 'PartnerApp.gs', readFileSync(join(partner, 'PartnerApp.gs'), 'utf8'));
    w(join(out, 'partner'), 'partner.html', readFileSync(join(partner, 'partner.html'), 'utf8'));
    w(join(out, 'partner'), 'appsscript.json', j(manifests.partner));
  }
  // partner は単体プロジェクト：シートへの紐づけを前提にした呼び出し（getActive* ・onOpen・UI）が入っていたらビルドを止める
  if (existsSync(join(out, 'partner', 'PartnerApp.gs'))) {
    const src = readFileSync(join(out, 'partner', 'PartnerApp.gs'), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
    if (/getActiveSpreadsheet|getActive\(\)|SpreadsheetApp\.getUi|function\s+onOpen\b|onOpen\s*=|createMenu/.test(src)) throw new Error('partner/PartnerApp.gs must be standalone (no getActive*/onOpen/UI)');
  }
  // AIのコード・APIキーは管理プロジェクトだけ。公開受付とパートナーに入っていたらビルドを止める
  for (const p of ['intake', 'partner']) for (const f of ['Code.gs', 'Review.gs', 'PartnerApp.gs', 'partner.html']) {
    const file = join(out, p, f);
    if (existsSync(file) && AI_RE.test(readFileSync(file, 'utf8'))) throw new Error(`AI code or key found in ${p}/${f}`);
  }
  return out;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const out = join(root, process.argv[2] || 'dist-gas');
  buildGas(out);
  console.log('built ->', out, '\n  intake/  公開受付（貼り付け先：公開受付プロジェクト）\n  admin/   管理画面（スプレッドシートに紐づけたプロジェクト）\n  partner/ 施工パートナー（オーナー所有の単体プロジェクト。シートには紐づけない）');
}
