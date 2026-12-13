// clasp で 3つの Apps Script プロジェクトを「作成（または連携）→ コードを送る(push)」まで進め、
// 残りの手作業（デプロイ設定・スクリプト プロパティ）を画面に出す。
//
// 自動：dist-gas のビルド／プロジェクトの作成または連携／.clasp.json の作成（private/clasp/ ＝ git管理外）／clasp push
// 手作業（理由つきで画面に出す）：
//   ・clasp login（Googleの公式ログイン。オーナー本人が行う）  ← 認証情報は clasp が管理。このスクリプトは ~/.clasprc.json を読まない・コピーしない
//   ・Apps Script API のオン（script.google.com/home/usersettings。アカウント設定でありAPIからは変えられない）
//   ・初回の権限の許可（OAuthの同意画面。本人が画面で押す必要がある）
//   ・ウェブアプリのデプロイ（「誰がアクセスできるか」は事故の影響が大きいので、人が画面で確認して決める）
//   ・スクリプト プロパティ（合言葉・メール等。秘密を自動で入れない。オーナーが自分で入力する）
//   ・Googleドライブの共有（共有先はオーナーが決める）
//
// 使い方：node scripts/clasp/setup-gas.mjs [--dry-run] [--env prod|test] [--only intake,admin,partner] [--partner <短い名前>] [--sheet-id <台帳のIDまたはURL>]
//                                          [--link intake=<scriptId>] [--push-only] [--help]
//   --partner <短い名前>：協力会社を1社追加する（③を1社につき1プロジェクト。例：--partner b）。他の2つは作らない
// このスクリプトは clasp の「create」「push」だけを呼ぶ。deploy・ログイン・プロパティ設定は呼ばない。
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, writeFileSync, readFileSync, readdirSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildGas } from '../build-gas.mjs';
import { formatCommand, claspSpawn } from './lib.mjs';

const root = fileURLToPath(new URL('../../', import.meta.url));
const OUT = join(root, 'dist-gas');

const PROJECTS = {
  intake: { title: '愛媛修繕デスク 受付（公開）', label: '① 公開受付', type: 'standalone' },
  admin: { title: '愛媛修繕デスク 管理画面', label: '② 管理画面', type: 'sheets' },
  partner: { title: '愛媛修繕デスク パートナー画面', label: '③ パートナー画面', type: 'standalone' }
};

// ---- 引数 ----
const argv = process.argv.slice(2);
const flag = (n) => argv.includes(n);
const val = (n) => { const i = argv.indexOf(n); return i >= 0 ? argv[i + 1] : undefined; };
// --env test：検証用の別プロジェクト一式（名前に【テスト】が付く。本番とは別の保存先なので混ざらない）。既定は prod（本番）
const ENV = val('--env') || 'prod';
if (!/^(prod|test)$/.test(ENV)) { console.error('[NG] --env は prod か test'); process.exit(2); }
const STATE = join(root, 'private', 'clasp', ENV);   // private/ は .gitignore 済み。scriptId はここにだけ置く
const TPFX = ENV === 'test' ? '【テスト】' : '';
const links = {};
argv.forEach((a, i) => { if (a === '--link' && argv[i + 1]) { const [k, v] = argv[i + 1].split('='); links[k] = v; } });
if (flag('--help') || flag('-h')) {
  console.log(readFileSync(fileURLToPath(import.meta.url), 'utf8').split('\n').slice(0, 19).join('\n'));
  process.exit(0);
}
const DRY = flag('--dry-run');
const PUSH_ONLY = flag('--push-only');
const PARTNER = val('--partner');
if (PARTNER !== undefined && !/^[a-z0-9][a-z0-9-]{0,19}$/.test(PARTNER)) { console.error('[NG] --partner は半角の英小文字・数字・ハイフン（20文字まで。例：b）'); process.exit(2); }
// 協力会社ごとに③を1つずつ作る（1つの③は1社・1シート。シートを2社で共有しない）。追加分は private/clasp/<env>/partner-<名前>/
if (PARTNER) PROJECTS['partner-' + PARTNER] = { title: '愛媛修繕デスク パートナー画面（' + PARTNER + '）', label: '③ パートナー画面（協力会社 ' + PARTNER + '）', type: 'standalone', dist: 'partner', text: 'partner' };
let only = PARTNER ? ['partner-' + PARTNER] : (val('--only') || 'intake,admin,partner').split(',').map((s) => s.trim()).filter(Boolean);
if (PUSH_ONLY && !PARTNER && !val('--only') && existsSync(STATE)) {     // 更新時：作成済みの追加パートナー（partner-*）も一緒に送る
  for (const d of readdirSync(STATE)) if (/^partner-[a-z0-9][a-z0-9-]{0,19}$/.test(d) && existsSync(join(STATE, d, '.clasp.json'))) {
    PROJECTS[d] = { title: '愛媛修繕デスク パートナー画面（' + d.slice(8) + '）', label: '③ パートナー画面（協力会社 ' + d.slice(8) + '）', type: 'standalone', dist: 'partner', text: 'partner' };
    only.push(d);
  }
}
for (const o of only) if (!PROJECTS[o]) { console.error('[NG] --only に未知の名前：' + o); process.exit(2); }
const distOf = (p) => PROJECTS[p].dist || p;
let sheetId = val('--sheet-id');
if (sheetId) { const m = sheetId.match(/\/d\/([A-Za-z0-9_-]+)/); if (m) sheetId = m[1]; if (!/^[A-Za-z0-9_-]{20,}$/.test(sheetId)) { console.error('[NG] --sheet-id の形が違います（台帳のURLかIDを入れてください）'); process.exit(2); } }

// ---- clasp 実行（create / push だけ） ----
const ALLOWED = new Set(['create', 'push', '--version', 'show-authorized-user']);
function clasp(args, cwd) {
  if (!ALLOWED.has(args[0])) throw new Error('このスクリプトが呼べない clasp コマンドです：' + args[0]);
  const shown = formatCommand(args);                 // 実際に実行する形と同じ引用で表示する
  if (DRY) { console.log('  [dry-run] (' + relative(root, cwd) + ') ' + shown); return { status: 0, dry: true }; }
  console.log('  > ' + shown);
  const c = claspSpawn(args);                        // shell は使わない（引数の分割・注入を防ぐ）。認証は clasp 自身が行う
  return spawnSync(c.file, c.args, { cwd, stdio: 'inherit', ...c.options });
}

function step(t) { console.log('\n=== ' + t + ' ==='); }
const fail = (m) => { console.error('\n[NG] ' + m); process.exit(1); };

// 1. ビルド
step('1. dist-gas をビルド（環境：' + ENV + (ENV === 'test' ? '＝検証用。架空データだけ使う' : '＝本番') + '）');
buildGas(OUT);
for (const p of only) if (!existsSync(join(OUT, distOf(p)))) fail(p + ' のビルド結果がありません');
console.log('  built -> ' + relative(root, OUT) + ' (' + only.join(', ') + ')');

// 2. 事前確認（dry-run では clasp が無くても通す）
step('2. clasp の確認');
if (DRY) console.log('  [dry-run] clasp のインストール・ログイン確認は省略します');
else {
  const cv = claspSpawn(['--version']); const v = spawnSync(cv.file, cv.args, { encoding: 'utf8', ...cv.options });
  if (v.status !== 0) fail('clasp が見つかりません。scripts/clasp/1-install-clasp.bat（または npm install -g @google/clasp）を先に実行してください。');
  console.log('  clasp ' + String(v.stdout).trim());
  const ca = claspSpawn(['show-authorized-user']); const a = spawnSync(ca.file, ca.args, { encoding: 'utf8', ...ca.options });
  if (a.status !== 0 || /not logged in|no credentials/i.test(String(a.stdout) + String(a.stderr))) fail('clasp にログインしていません。scripts/clasp/2-login.bat（clasp login）を先に実行してください。');
  console.log('  ログイン済み（アカウントの中身は表示しません）');
}

// 3. 作成または連携 → push
const pending = [];      // 完了後に画面へ出す手作業
let skippedAdmin = false;
for (const p of only) {
  const meta = PROJECTS[p];
  const dir = join(STATE, p);
  const cj = join(dir, '.clasp.json');
  const rootDir = relative(dir, join(OUT, distOf(p))).split('\\').join('/');
  step('3-' + p + '. ' + meta.label);
  if (!DRY) mkdirSync(dir, { recursive: true });
  let skipped = false, created = false;

  if (links[p]) {                                    // 既存プロジェクトに連携
    if (!/^[A-Za-z0-9_-]{20,}$/.test(links[p])) fail('--link ' + p + ' の scriptId の形が違います');
    if (DRY) console.log('  [dry-run] .clasp.json を ' + relative(root, cj) + ' に作る（既存プロジェクトに連携。rootDir=' + rootDir + '）');
    else { writeFileSync(cj, JSON.stringify({ scriptId: links[p], rootDir }, null, 2) + '\n'); console.log('  連携しました：' + relative(root, cj)); }
  } else if (existsSync(cj)) {
    console.log('  作成済み：' + relative(root, cj) + '（新規作成は行わず、コードだけ更新します）');
  } else if (PUSH_ONLY) {
    console.log('  まだ作成されていないので、スキップします（--push-only は更新専用）。');
    continue;
  } else {
    let args;
    if (p === 'admin') {
      if (!sheetId) {                                // 台帳が無いと、台帳に紐づけて作れない
        skippedAdmin = skipped = true;
        console.log('  台帳のIDがまだ無いので、② 管理画面は今回は作りません。');
        console.log('  先に ① で setup() を実行して台帳を作り、そのIDを --sheet-id に付けて、もう一度実行してください。');
        if (!DRY) continue; else console.log('  [dry-run] --sheet-id 付きの場合のコマンド例を下に出します');
      }
      args = ['create', '--type', 'sheets', '--parentId', sheetId || '<台帳ID>', '--title', TPFX + meta.title, '--rootDir', rootDir];
    } else args = ['create', '--type', 'standalone', '--title', TPFX + meta.title, '--rootDir', rootDir];
    if (!(skipped && !DRY)) {
      const r = clasp(args, dir);
      if (r.status !== 0) fail(meta.label + ' の作成に失敗しました。Apps Script API がオンか（script.google.com/home/usersettings）、ログイン中のアカウントを確認してください。');
      created = true;
    }
  }
  if (skipped && !DRY) continue;
  // clasp create は rootDir に雛形の appsscript.json を書くことがある（権限の指定が消える）。作成直後はビルドし直して、ビルド結果を正として送る
  if (created && !DRY) buildGas(OUT);
  const r = clasp(['push', '--force'], dir);
  if (r.status !== 0) fail(meta.label + ' の push に失敗しました。');
  pending.push(p);
}

if (PUSH_ONLY && !pending.length && !DRY) fail('更新できるプロジェクトがありません。先に 3-setup-gas.bat で作成してください。');

if (PUSH_ONLY) {
  console.log('\n' + (DRY ? '（試し実行）' : '更新の push が終わりました。') + 'デプロイの反映：Apps Script →「デプロイ」→「デプロイを管理」→ 鉛筆 →「バージョン：新バージョン」→「デプロイ」（URLは変わりません）。');
  if (DRY) console.log('[dry-run] 何も送信していません。');
  process.exit(0);
}

// 4. 残りの手作業
step('4. 残りは手作業です（自動にしない理由つき）');
const nm = (p) => PROJECTS[p].text || p;
const OPEN = 'ブラウザで https://script.google.com/home を開き、プロジェクトを開く（またはターミナルで clasp open-script）';
const text = {
  intake: [
    '【① 公開受付】',
    ' 1. ' + OPEN + '。名前：' + PROJECTS.intake.title,
    ' 2. 関数選択で setup を選び「実行」→ 権限を許可（OAuth同意は本人だけが押せるため）。台帳と「案件写真」フォルダができる',
    ' 3. 「プロジェクトの設定」→ スクリプト プロパティ（秘密は自動で入れません。あなたが入力）：',
    '      NOTIFY_EMAIL      通知先メール                       （秘密ではない・自分で入力）',
    '      LEAD_IMPORT_TOKEN 32文字以上の合言葉                 （★秘密・自分で作って入力。作り方：scripts/clasp/make-token.bat）',
    '      QUEUE_TOKEN       修正依頼キューを使うときだけ        （★秘密）',
    '      ※ SHEET_ID・PHOTO_FOLDER_ID は setup が自動で入れる。台帳のIDは ② ③ で使うので控える',
    ' 4. 「デプロイ」→「新しいデプロイ」→ 種類「ウェブアプリ」→',
    '      次のユーザーとして実行 = 自分 ／ アクセスできるユーザー = 全員',
    '    （公開フォームの受け口。誰が書き込めるかを決める設定なので、画面で目で確認して押す）',
    ' 5. ウェブアプリのURL（…/exec）を開いて {"ok":true,…} が出るか確認。URLは控える'
  ],
  admin: [
    '【② 管理画面】（台帳に紐づいたプロジェクト）',
    ' 1. 台帳を開く →「拡張機能」→「Apps Script」で開く',
    ' 2. スクリプト プロパティ：',
    '      SHEET_ID・PHOTO_FOLDER_ID  ①と同じ値              （秘密ではない）',
    '      ADMIN_EMAILS               あなたのGoogleメール      （秘密ではない。★空だと全拒否。エディタでだけ設定できる）',
    '      LEAD_IMPORT_TOKEN・QUEUE_TOKEN  ①と同じ値            （★秘密・自分で入力）',
    '      ANTHROPIC_API_KEY          入れない（AIは無効のまま）',
    ' 3. 関数選択で setupSales を選び「実行」→ 権限を許可（Gmail・カレンダー等の確認が出るのは正常）',
    ' 4. 「デプロイ」→「ウェブアプリ」→',
    '      次のユーザーとして実行 = ウェブアプリにアクセスしているユーザー ／ アクセスできるユーザー = 自分のみ',
    ' 5. URLを開いて管理画面が出る。シークレットウィンドウ・別アカウントでは拒否されること'
  ],
  partner: [
    '【③ パートナー画面】（単体プロジェクト。パートナーには共有しない）',
    ' 1. 先に、この協力会社専用の「パートナー用シート」を、ドライブの「パートナー共有」フォルダ内に作る（台帳のコピーは不可。他社と共有しない）',
    ' 2. スクリプト プロパティ：',
    '      PARTNER_SHEET_ID  パートナー用シートのID      （必須）',
    '      PARTNER_EMAILS    この協力会社のGoogleメールだけ（他社・オーナー自身は入れない）',
    '      OWNER_EMAIL       あなたのGoogleメール（推奨）',
    ' 3. 「デプロイ」→「ウェブアプリ」→',
    '      次のユーザーとして実行 = ウェブアプリにアクセスしているユーザー ／ アクセスできるユーザー = Googleアカウントを持つ全員',
    '    （許可リストはコード側で PARTNER_EMAILS と照合する）',
    ' 4. パートナー用シートを、協力会社のアカウントに「編集者」で共有（プロジェクトは共有しない）',
    ' 5. ②の管理画面「初期設定」→「施工パートナーのシート」に メール と シートID を登録'
  ]
};
for (const p of only) {
  if (p === 'admin' && skippedAdmin) { console.log('\n【② 管理画面】未作成。①の setup() で台帳を作ってから --sheet-id <台帳のID> を付けて再実行してください。\n'); continue; }
  console.log('\n' + text[nm(p)].join('\n'));
  if (PARTNER) console.log('\n ※ 協力会社「' + PARTNER + '」専用の③です。この③の PARTNER_SHEET_ID・PARTNER_EMAILS・デプロイURLは、他の協力会社と共有しません（1社＝シート1枚＝③1つ＝URL1つ）。\n   ②の「初期設定 → 施工パートナーのシート」に、この協力会社のメールとシートIDを追加登録してください。');
}
console.log('\n【写真フォルダの共有】案件ごとに、同意が記録されたあとだけ、担当パートナーのアカウントを「閲覧者」で個別に共有（リンク共有は禁止）。');
console.log('\n詳しい手順：docs/OWNER_SETUP_CHECKLIST.md（短い版）／docs/PRODUCTION_SETUP_GUIDE.md（詳細）');
console.log('コードを直したら：scripts/clasp/4-update-code.bat（テスト用は 4-update-code-test.bat）（push のあと、デプロイの「管理 → 編集 → 新バージョン」を手で行う）');
if (DRY) console.log('\n[dry-run] 何も作成・送信していません（dist-gas のビルドだけ行いました）。');
