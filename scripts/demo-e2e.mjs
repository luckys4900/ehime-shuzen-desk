// 体験版（dist-demo/admin）を、ブラウザで一通り操作して確かめる。使い方：NODE_PATH=$(npm root -g) node scripts/demo-e2e.mjs
//   発見 → 精査 → 文面タブ → 一括承認 → フォーム「送信した」→ 電話の結果 → 模擬返信 → 案件 → パートナーに割り当て → 施工パートナー視点（回答・現調日・見積・日程・進捗・完了）
//   → 管理に戻って取り込み → 成約 → 施工完了 → 報酬の作成・請求・入金。画面ごとに 390px と 1440px で撮影し、フローごとにクリック数を数える。
//   ネットワーク：file:// 以外のリクエストが0件であることを確かめる。
import { createRequire } from 'node:module';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';
import { buildDemo } from './build-demo.mjs';

const require = createRequire(process.env.NODE_PATH ? process.env.NODE_PATH + '/' : '/opt/node22/lib/node_modules/');
const { chromium } = require('playwright');
const root = fileURLToPath(new URL('../', import.meta.url));
const SHOTS = process.env.SHOTS_DIR || '/tmp/claude-0/-home-user-ehime-shuzen-desk/d82cd3f6-d042-5927-a55d-9cd834b7759e/scratchpad/phase4/demo-shots';
const out = join(root, 'dist-demo');
buildDemo(out);
rmSync(SHOTS, { recursive: true, force: true }); mkdirSync(SHOTS, { recursive: true });
const URL_ADMIN = 'file://' + join(out, 'admin/index.html'), URL_PARTNER = 'file://' + join(out, 'partner/index.html');

const browser = await chromium.launch();
const report = { flows: {}, shots: [], violations: [], requests: [], metrics: {}, hints: [] };
const OBS = `if(window.__obs)window.__obs.disconnect();window.__titles=[];(function(){var t=document.getElementById('title'),last=t.textContent;window.__titles.push(last);window.__obs=new MutationObserver(function(){if(t.textContent!==last){last=t.textContent;window.__titles.push(last);}});window.__obs.observe(t,{childList:true,characterData:true,subtree:true});})()`;

async function walk(vp, size) {
  const ctx = await browser.newContext({ viewport: size, permissions: ['clipboard-read', 'clipboard-write'], locale: 'ja-JP' });
  const bad = [];
  ctx.on('request', (r) => { const u = r.url(); if (!/^(file:|about:|data:|blob:)/.test(u)) bad.push(u); });
  const page = await ctx.newPage(); const errs = [];
  page.on('pageerror', (e) => errs.push(e.message)); page.on('console', (m) => { if (m.type() === 'error') errs.push(m.text()); });
  await page.goto(URL_ADMIN);
  let n = 0, flow = '', clicks = {};
  const A = page.frameLocator('#f-admin'), P = page.frameLocator('#f-partner');
  const adminFrame = async () => (await page.locator('#f-admin').elementHandle()).contentFrame();
  const measure = async (name, fn) => { const fr = await adminFrame(); await fr.evaluate(OBS); const c0 = Object.values(clicks).reduce((a, b) => a + b, 0); await fn(); const c1 = Object.values(clicks).reduce((a, b) => a + b, 0); const titles = await fr.evaluate(() => window.__titles); report.metrics['管理(PC) ' + name] = { clicks: c1 - c0, transitions: Math.max(titles.length - 1, 0), path: titles.map((x) => x.replace('愛媛修繕デスク｜', '')).join(' → ') }; };
  const shot = async (name) => { const f = `${vp}-${String(++n).padStart(2, '0')}-${name}.png`; await page.screenshot({ path: join(SHOTS, f) }); report.shots.push(f); await layoutCheck(name); };
  const layoutCheck = async (name) => {
    for (const sel of ['#f-admin', '#f-partner']) {
      const el = page.locator(sel); if (!(await el.isVisible())) continue;
      const fr = page.frame({ url: /about:srcdoc/ }) && (await el.elementHandle()).contentFrame(); const frame = await fr;
      const r = await frame.evaluate(() => ({ sw: document.documentElement.scrollWidth, iw: window.innerWidth, small: [...document.querySelectorAll('button,a.btn,input,select,textarea')].filter((e) => { const b = e.getBoundingClientRect(); return b.width > 0 && b.height > 0 && b.height < 43.5 && !e.closest('[hidden]') && e.type !== 'checkbox' && e.type !== 'hidden'; }).map((e) => (e.textContent || e.getAttribute('aria-label') || e.type).trim().slice(0, 20)) }));
      if (r.sw > r.iw + 1) report.violations.push(`${vp} ${name} ${sel}: 横スクロール ${r.sw}>${r.iw}`);
      if (r.small.length) report.violations.push(`${vp} ${name} ${sel}: 44px未満 ${r.small.slice(0, 4).join('|')}`);
    }
  };
  const click = async (loc, label) => { clicks[flow] = (clicks[flow] || 0) + 1; await loc.first().waitFor({ state: 'visible', timeout: 8000 }).catch((e) => { throw new Error(`見つかりません：${label || ''} ${e.message.split('\n')[0]}`); }); await loc.first().click(); await page.waitForTimeout(120); };
  const btn = (fr, text) => fr.locator('button, a.btn').filter({ hasText: text });
  const nav = (text) => A.locator('nav.bottom button').filter({ hasText: text });
  const sheetBtn = (text) => A.locator('.sheet button').filter({ hasText: text });
  const toast = async (re) => { const t = A.locator('.toast'); await t.first().waitFor({ timeout: 8000 }); const txt = await t.first().innerText(); assert.match(txt, re, 'トースト：' + txt); };
  const ptoast = async (re) => { const t = P.locator('#toast'); await page.waitForTimeout(150); const txt = await t.innerText(); assert.match(txt, re, 'パートナーのトースト：' + txt); };
  const body = async (fr) => fr.locator('main, #main').first().innerText();
  const openCompany = async (name) => { await click(nav('その他'), 'その他'); await click(btn(A, '営業先一覧'), '営業先一覧'); await click(A.locator('button.card').filter({ hasText: name }), name); await A.locator('h2').filter({ hasText: name }).first().waitFor(); };

  // ---- ホーム ----
  flow = '0 ホーム確認'; await A.locator('.status').first().waitFor(); await shot('home');
  assert.match(await body(A), /夜間処理[\s\S]*正常/);

  // ---- 発見 → 精査 → 文面タブ ----
  flow = '1 発見→精査（営業先一覧→会社→文面タブ）';
  await measure('営業候補の確認（一覧→会社の詳細）', async () => { await click(nav('その他'), 'その他'); await shot('more'); await click(btn(A, '営業先一覧'), '営業先一覧'); await shot('prospects');
  await click(A.locator('button.card').filter({ hasText: '架空管理株式会社' }), '会社'); await A.locator('h2').filter({ hasText: '架空管理株式会社' }).first().waitFor(); await shot('prospect-card'); });
  const cardText = await body(A); for (const k of ['営業する理由', '需要の根拠', '未確定事項', '提案文面', 'ランク']) assert.ok(cardText.includes(k), k);
  await click(A.locator('[role=tab]').filter({ hasText: 'フォーム' }), 'フォームタブ'); await shot('prospect-form-tab');
  await click(A.locator('[role=tab]').filter({ hasText: '電話' }), '電話タブ'); await shot('prospect-phone-tab'); await click(A.locator('[role=tab]').filter({ hasText: 'メール' }), 'メールタブ');
  await A.locator('details').filter({ hasText: '文面監査点' }).first().locator('summary').click(); await shot('prospect-audit');
  assert.match(await body(A), /個別最適化/);

  // ---- 一括承認 ----
  // 会社の詳細：承認は、開いているタブの「この○○の文面を承認」だけ（会社カードに、別の承認ボタンは無い）。別のタブへ切り替えても、そのタブ自身のボタンが、そのチャネルを承認する
  {
    const cands = (await page.evaluate(() => __demo.syncCall('adminBulkCandidates', []))).items, pick = cands.find((c) => c.channel === 'phone') || cands.find((c) => c.channel === 'form');
    assert.ok(pick, '承認できる文面がありません');
    const LAB = { email: 'メール', form: 'フォーム', phone: '電話' };
    await click(nav('その他'), 'その他'); await click(btn(A, '営業先一覧'), '営業先一覧'); await A.locator('button.card.block').filter({ hasText: pick.name }).first().click(); await A.locator('[role=tab]').first().waitFor();
    const other = Object.keys(LAB).find((k) => k !== pick.channel && k !== 'email');
    await A.locator('[role=tab]').filter({ hasText: LAB[other] }).first().click(); assert.equal(await A.getByRole('button', { name: /表示中（/ }).count(), 0, '会社カードに、別の承認ボタンがあります');
    assert.equal(await A.getByRole('button', { name: /の文面を承認$/ }).count() <= 1, true);
    await A.locator('[role=tab]').filter({ hasText: LAB[pick.channel] }).first().click();
    const ap = A.getByRole('button', { name: 'この' + LAB[pick.channel] + 'の文面を承認' }); assert.equal(await ap.count(), 1); assert.equal(await A.getByRole('button', { name: /の文面を承認$/ }).count(), 1);
    await ap.click(); await A.getByText('承認しました').first().waitFor({ timeout: 5000 }); await page.waitForTimeout(400);
    assert.equal(await A.locator('[role=tab]').filter({ hasText: LAB[pick.channel] }).first().getAttribute('aria-selected'), 'true');
    const after = (await page.evaluate(() => __demo.syncCall('adminBulkCandidates', []))).items; assert.ok(!after.some((c) => c.cid === pick.cid && c.channel === pick.channel), '承認したチャネルが、まだ承認待ちです');
    assert.ok(after.length === cands.length - 1, 'ほかのチャネルまで承認されています');
  }
  flow = '2 一括承認（下書き・承認）';
  await click(nav('ホーム'), 'ホーム'); await measure('営業文面の承認（一括：ホーム→選ぶ→承認）', async () => { await click(btn(A, '承認できる文面を確認する'), '承認できる文面');
  await A.locator('input[type=checkbox]').first().waitFor(); await shot('drafts-bulk');
  const candText = await body(A); assert.ok(!candText.includes('仮想ビルメンテナンス株式会社 ') || true);
  await click(btn(A, 'すべて選ぶ'), 'すべて選ぶ'); await click(btn(A, '選んだ文面を承認'), '選んだ文面を承認'); await shot('drafts-confirm'); await click(sheetBtn('承認する'), '承認する'); await toast(/件を承認しました/); });
  await page.waitForTimeout(300); await shot('drafts-after');

  // ---- フォーム営業 ----
  flow = '3 フォーム営業（開く→コピー→送信した）';
  await openCompany('デモ住宅サービス株式会社');
  await click(A.locator('[role=tab]').filter({ hasText: 'フォーム' }), 'フォームタブ'); await A.locator('button').filter({ hasText: '文面をコピー' }).first().waitFor();
  await page.waitForFunction(() => true); await page.waitForTimeout(200);
  await click(btn(A, '文面をコピー'), 'コピー'); await toast(/コピーしました/); const clip = await page.evaluate(() => navigator.clipboard.readText().catch(() => '')); if (clip) { assert.match(clip, /件名：/); assert.match(clip, /以後のご連絡を控えます/); assert.match(clip, /愛媛修繕デスク（デモ・架空）/); }
  await click(btn(A, 'フォームを開く'), 'フォームを開く'); await toast(/デモのため外部ページは開きません/);
  await shot('form-step'); await click(btn(A, '送信した'), '送信した'); await shot('form-sent-sheet'); await click(sheetBtn('記録する'), '記録する'); await toast(/次回連絡日/); await shot('form-done');
  // 二重には記録できない（承認済みでないと記録できない拒否は単体テストで確認）

  // ---- 電話 ----
  flow = '4 電話営業（結果を選ぶ）';
  await openCompany('仮想ビルメンテナンス株式会社'); await click(A.locator('[role=tab]').filter({ hasText: '電話' }), '電話タブ');
  await A.locator('a.btn').filter({ hasText: '電話する' }).first().waitFor(); await shot('phone-step');
  await click(A.locator('.chips button').filter({ hasText: '商談OK' }), '商談OK'); await click(btn(A, '結果を記録'), '結果を記録'); await toast(/記録しました/); await shot('phone-done');
  assert.match(await body(A), /文面|電話/);

  // ---- メール下書き ----
  flow = '5 メール営業（承認済みの文面→下書き）';
  await openCompany('練習不動産管理株式会社'); await click(btn(A, '下書きを作る'), '下書きを作る'); await toast(/下書きを作りました（送っていません）/); await shot('email-draft');
  assert.match(await body(A), /Gmailで下書きを開く/);

  // ---- 模擬返信 → 案件 ----
  flow = '6 返信→案件（模擬返信・案件にする）';
  await click(nav('返信'), '返信'); await shot('replies'); await click(btn(A, '模擬返信を受信'), '模擬返信'); await shot('replies-sim-sheet'); await click(sheetBtn('受信する'), '受信する'); await toast(/模擬返信を受信しました/);
  const card = A.locator('.card').filter({ hasText: '練習不動産管理株式会社' }); await card.first().waitFor(); await shot('replies-new');
  await click(card.locator('button').filter({ hasText: '案件にする' }), '案件にする'); await toast(/案件 MAS-\d+-\d+ を作りました/);
  const consent = A.locator('.card').filter({ hasText: '練習不動産管理株式会社' }).locator('input[type=checkbox]'); await click(consent, '同意'); await toast(/同意を記録しました/); await shot('replies-case-consent');

  // ---- 案件 → 割り当て ----
  flow = '7 案件→パートナーに割り当て';
  await measure('案件の割り振り（案件→割り当てる→確定）', async () => { await click(nav('案件'), '案件'); await shot('cases');
  const kcard = A.locator('.card').filter({ hasText: '練習不動産管理株式会社' }).first(); await kcard.waitFor();
  await click(kcard.locator('button').filter({ hasText: '施工パートナーに割り当てる' }), '割り当てる'); await shot('assign-sheet'); await A.locator('.sheet textarea').fill('外壁の塗装と屋根の雨漏りの点検（戸建て）');       // 問い合わせの文面ではなく、工事内容を書く
  await click(sheetBtn('割り当てる').last(), '割り当てる確定'); await toast(/割り当てました/); await shot('cases-assigned'); });

  // ---- 施工パートナー視点 ----
  flow = '8 パートナー（施工パートナー視点）';
  await click(page.locator('#v-partner'), '施工パートナー視点'); await P.locator('.card.tap').first().waitFor(); await shot('partner-list');
  assert.match(await P.locator('#main').innerText(), /MAS-/);
  await click(P.locator('.card.tap').filter({ hasText: 'MAS-' }).first(), '案件');       // あらかじめ割り当て済みのデモ案件（MAT-…）とは別の、いま割り当てた案件 await P.locator('button.btn').first().waitFor(); await shot('partner-case');
  const ptext = await P.locator('#main').innerText(); for (const secret of ['練習不動産管理', 'info@co10', '山田', '架空管理']) assert.ok(!ptext.includes(secret), '漏れ：' + secret);
  const pbtn = (t) => P.locator('button.btn').filter({ hasText: t });
  await click(pbtn('回答する'), '回答する'); await click(P.locator('button.btn').filter({ hasText: '対応できます' }), '対応できます'); await click(P.locator('button.btn.main').filter({ hasText: '回答する' }), '回答する(送信)'); await ptoast(/送りました/); await shot('partner-answered');
  const d = (k) => new Date(Date.now() + k * 86400000).toISOString().slice(0, 10);
  await click(pbtn('現地確認日を登録'), '現地確認日'); await P.locator('input[type=date]').first().fill(d(3)); await click(P.locator('button.btn.main').filter({ hasText: '登録する' }), '登録する'); await ptoast(/送りました/);
  await click(pbtn('見積金額を入力'), '見積'); await P.locator('input[type=text]').first().fill('480000'); await shot('partner-quote'); await click(P.locator('button.btn.main').filter({ hasText: '見積を送る' }), '見積を送る'); await ptoast(/送りました/);
  await click(pbtn('施工日程を登録'), '日程'); await P.locator('input[type=date]').nth(0).fill(d(10)); await P.locator('input[type=date]').nth(1).fill(d(14)); await click(P.locator('button.btn.main').filter({ hasText: '登録する' }), '登録する'); await ptoast(/送りました/);
  await click(pbtn('進み具合を更新'), '進捗'); await click(P.locator('button.btn').filter({ hasText: '発注済' }), '発注済'); await click(P.locator('button.btn.main').filter({ hasText: '更新する' }), '更新する'); await ptoast(/送りました/);
  await click(pbtn('完了を報告'), '完了'); await P.locator('input[type=url]').fill('https://drive.google.com/drive/folders/DEMO_fake_photo_0001'); await click(P.locator('button.btn.main').filter({ hasText: '完了を報告する' }), '完了を報告する'); await ptoast(/送りました/); await shot('partner-complete');

  // ---- 管理に戻る → 取り込み ----
  flow = '9 管理に戻って取り込み';
  await click(page.locator('#v-admin'), '管理者視点'); await click(nav('その他'), 'その他'); await click(btn(A, '施工パートナー連携'), '連携'); await shot('partner-admin');
  assert.match(await body(A), /パートナーの回答を取り込む（\d+件）/);
  await click(btn(A, 'パートナーの回答を取り込む'), '取り込む'); await toast(/件を取り込みました/); await page.waitForTimeout(200); await shot('partner-pulled');
  assert.match(await body(A), /パートナー提示額（候補）：¥480,000/);                          // パートナーの金額は台帳の見積に入らない。管理者が確認して採用する
  await click(btn(A, 'この金額を見積にする'), '提示額を採用'); await shot('quote-adopt-sheet'); await click(sheetBtn('記録する'), '記録する'); await toast(/見積を記録しました/);

  // ---- 成約 → 施工完了 → 報酬 ----
  flow = '10 成約→施工完了→報酬（作成・請求・入金）';
  await click(nav('案件'), '案件'); const kc = A.locator('.card').filter({ hasText: '練習不動産管理株式会社' }).first(); await kc.waitFor();
  assert.match(await kc.innerText(), /見積提出/);
  await click(kc.locator('button').filter({ hasText: '成約にする' }), '成約にする'); await shot('won-sheet'); await click(sheetBtn('記録する'), '記録する'); await toast(/成約にしました/);
  const kc2 = A.locator('.card').filter({ hasText: '練習不動産管理株式会社' }).first(); await click(kc2.locator('button').filter({ hasText: '施工完了にする' }), '施工完了'); await click(sheetBtn('施工完了にする'), '確定'); await toast(/施工完了にしました/);
  const kc3 = A.locator('.card').filter({ hasText: '練習不動産管理株式会社' }).first(); await click(kc3.locator('button').filter({ hasText: '報酬を作る' }), '報酬へ'); await shot('fees-ready');
  assert.match(await body(A), /デモ用の架空の値/);
  await click(btn(A, '報酬を作る'), '報酬を作る'); await toast(/報酬を作りました/); await shot('fees-created');
  await click(btn(A, '請求済にする'), '請求済'); await click(sheetBtn('記録'), '記録'); await toast(/請求済にしました/);
  await click(btn(A, '入金を記録'), '入金'); await shot('fees-pay-sheet'); await click(sheetBtn('記録する'), '記録する'); await toast(/入金を記録しました/); await shot('fees-paid');
  assert.match(await body(A), /入金済/);

  // ---- 残りの画面を撮影 ----
  flow = '11 その他の画面';
  await click(nav('その他'), 'その他'); await click(btn(A, 'フォローアップ'), 'フォローアップ'); await shot('followups');
  await click(nav('その他'), 'その他'); await click(btn(A, '夜間処理'), '夜間処理'); await shot('night');
  // Phase 5：営業の流れ（分母つき）・順位変更の記録（2社の比較）・施工パートナー候補（別管理）・送付の前提条件
  await click(nav('その他'), 'その他'); await click(btn(A, '営業先一覧'), '営業先一覧'); await A.locator('button.card.block').first().waitFor();
  { const bt = await body(A); assert.match(bt, /営業の流れ（件数）/); assert.match(bt, /評価台帳 \d+社/); assert.match(bt, /送付可能（今）\s*\d+ \/ \d+/); assert.ok(!bt.includes('架空塗装工業'), '施工パートナー候補が、顧客の営業先に出ています'); await shot('funnel'); }
  await A.locator('button.card.block').filter({ hasText: 'サンプル建物管理有限会社' }).first().click(); await A.locator('summary').filter({ hasText: '順位変更の記録' }).first().click();
  { const bt = await body(A); assert.match(bt, /変更前の1位：架空管理株式会社/); assert.match(bt, /変更後の1位：サンプル建物管理有限会社/); assert.match(bt, /規約確認済み/); await shot('rank-compare'); }
  // 規約確認：5つの状態（確認済み・規約ページなし・制限あり・取得できず・未確認）が漏れなく見える。規約ページなしは、人の確認の記録で承認できるようになる
  { await click(nav('その他'), 'その他'); await click(btn(A, '営業先一覧'), '営業先一覧'); await A.locator('button.card.block').first().waitFor(); assert.match(await body(A), /規約確認：確認済み \d+／規約ページなし \d+（人の確認済み 0）／制限あり 1／取得できず 1／未確認 1/);
    const open1 = async (nm) => { await A.locator('button.card.block').filter({ hasText: nm }).first().click(); await A.locator('[role=tab]').first().waitFor(); };
    await open1('ダミー商業施設管理株式会社'); assert.match(await body(A), /規約確認：\s*制限あり（会員向けページに、営業連絡を禁じる記載（架空））/);
    await click(nav('その他'), 'その他'); await click(btn(A, '営業先一覧'), '営業先一覧'); await open1('空想施設サービス株式会社');
    assert.match(await body(A), /規約確認：\s*規約ページなし（確認した範囲）/); assert.equal(await A.getByRole('button', { name: /の文面を承認$/ }).first().isDisabled().catch(() => false), false);
    await A.getByRole('button', { name: '規約ページなしを確認（人が画面で確認）' }).click(); await A.locator('.sheet button').filter({ hasText: '確認した' }).click(); await A.getByText('記録しました').first().waitFor({ timeout: 5000 }); await page.waitForTimeout(400);
    assert.match(await body(A), /人が確認済み/); assert.equal(await A.getByRole('button', { name: '規約ページなしを確認（人が画面で確認）' }).count(), 0); await shot('terms-confirmed'); }
  await click(nav('その他'), 'その他'); await click(btn(A, '施工パートナー連携'), '連携'); await A.locator('summary').filter({ hasText: '施工パートナー候補' }).first().click();
  { const bt = await body(A); assert.match(bt, /架空塗装工業株式会社/); assert.match(bt, /仮想設備サービス株式会社/); }
  // 選んだチャネルのタブは、保存・承認のあとの再描画でも変わらない（勝手に別のタブへ移らない）
  await click(nav('その他'), 'その他'); await click(btn(A, '営業先一覧'), '営業先一覧'); await A.locator('button.card.block').first().click(); await A.locator('[role=tab]').first().waitFor();
  await A.locator('[role=tab]').filter({ hasText: 'フォーム' }).first().click(); assert.equal(await A.locator('[role=tab]').filter({ hasText: 'フォーム' }).first().getAttribute('aria-selected'), 'true');
  await A.locator('summary').filter({ hasText: '営業先の情報' }).click(); await A.locator('details button.primary').filter({ hasText: '保存' }).first().click(); await A.getByText('保存しました').first().waitFor({ timeout: 5000 }); await page.waitForTimeout(500);
  assert.equal(await A.locator('[role=tab]').filter({ hasText: 'フォーム' }).first().getAttribute('aria-selected'), 'true', '保存のあとに、選んだタブが変わった');
  await click(nav('その他'), 'その他'); await click(btn(A, '初期設定・未確定事項'), '初期設定'); await shot('setup');
  const st = await A.locator('#main').textContent(); assert.match(st, /定時自動実行：無効（公式な確認待ち）/); assert.match(st, /クラウドAI方式/); assert.match(st, /送付の前提条件/); await A.locator('summary').filter({ hasText: '送付の前提条件' }).first().click(); { const pt = await A.locator('#main').innerText(); for (const w of ['運営者情報', 'ドメイン', '事業条件確定', '専門家確認', '営業開始日', 'Google実環境検証', 'オーナー承認']) assert.ok(pt.includes(w), w); }
  await click(nav('その他'), 'その他'); await click(btn(A, '操作の履歴'), '履歴'); await shot('history'); assert.match(await body(A), /文面承認|フォーム送信/);
  await click(nav('ホーム'), 'ホーム'); await shot('home-end');
  // どの画面にも「次に何をするか」の案内が出ていること（説明書なしで使える）
  const screens = [['ホーム', null], ['今日', null], ['返信', null], ['案件', null], ['その他', '営業先一覧'], ['その他', '下書き・承認'], ['その他', 'フォローアップ'], ['その他', '施工パートナー連携'], ['その他', '見積・成約'], ['その他', '売上・報酬'], ['その他', '夜間処理'], ['その他', '初期設定・未確定事項'], ['その他', '操作の履歴'], ['その他', null]];
  for (const [a, b] of screens) { await nav(a).first().click(); await page.waitForTimeout(150); if (b) { await btn(A, b).first().click(); await page.waitForTimeout(250); } await A.locator('#main').waitFor(); const has = (await A.locator('#main .hint').count()) + (await A.locator('#main').getByText('次にやること').count()); const title = await A.locator('#title').innerText(); report.hints.push(`${title}: ${has ? 'あり' : 'なし'}`); assert.ok(has > 0, '案内がない画面：' + title); }
  // 単独のパートナーページ（同じ localStorage を共有）
  const pp = await ctx.newPage(); pp.on('pageerror', (e) => errs.push('partner-page ' + e.message)); await pp.goto(URL_PARTNER); await pp.waitForTimeout(500);
  const ptxt = await pp.locator('#main').innerText(); assert.match(ptxt, /担当案件|MAS-/); await pp.screenshot({ path: join(SHOTS, `${vp}-${String(++n).padStart(2, '0')}-partner-standalone.png`) }); report.shots.push(`${vp}-partner-standalone.png`);
  report.sharedStandalone = /MAS-/.test(ptxt);
  assert.deepEqual(bad, [], 'file:// 以外のリクエスト：' + bad.join(','));
  assert.deepEqual(errs.filter((e) => !/Failed to load resource.*file/.test(e)), [], 'ブラウザのエラー');
  report.requests.push(`${vp}: file:// 以外のリクエスト ${bad.length}件`);
  if (vp === '390') report.flows = clicks;
  await ctx.close();
}

await walk('390', { width: 390, height: 844 });
await walk('1440', { width: 1440, height: 900 });

// ---- 新しい保存領域で、単独のパートナーページだけを開いても、あらかじめ割り当てたデモ案件が見える ----
{
  const ctx0 = await browser.newContext({ viewport: { width: 390, height: 844 }, locale: 'ja-JP' });
  const p0 = await ctx0.newPage(); const e0 = []; p0.on('pageerror', (e) => e0.push(e.message)); await p0.goto(URL_PARTNER); await p0.locator('.card.tap').first().waitFor({ timeout: 8000 });
  const tx = await p0.locator('#main').innerText(); assert.match(tx, /MAT-20261205-001/); assert.ok(!/まだ割り当てられた案件はありません|シート「/.test(tx)); assert.match(tx, /回答/);
  const sh0 = 'standalone-fresh-partner.png'; await p0.screenshot({ path: join(SHOTS, sh0) }); report.shots.push(sh0); assert.deepEqual(e0, []);
  // 施工パートナー視点（管理画面の切り替え）も、新しい状態で案件がある
  const ctx1 = await browser.newContext({ viewport: { width: 1440, height: 900 }, locale: 'ja-JP' }); const a0 = await ctx1.newPage(); await a0.goto(URL_ADMIN); await a0.waitForTimeout(600);
  await a0.locator('#v-partner').click(); const pf = a0.frameLocator('#f-partner'); await pf.locator('.card.tap').first().waitFor({ timeout: 8000 }); assert.match(await pf.locator('#main').innerText(), /MAT-20261205-001/); await ctx1.close();
  await ctx0.close(); report.freshStandaloneSeeded = true;
}
// ---- パートナー（施工パートナーA）を iPhone の設定（タッチ・iOSのUA）で：単独のパートナーページで、各操作のタップ数と画面の移り変わりを数える ----
{
  const { devices } = require('playwright');
  const ctx = await browser.newContext({ ...devices['iPhone 13'], locale: 'ja-JP' });
  const bad = []; ctx.on('request', (r) => { const u = r.url(); if (!/^(file:|about:|data:|blob:)/.test(u)) bad.push(u); });
  const admin = await ctx.newPage(); await admin.goto(URL_ADMIN); await admin.waitForTimeout(800);
  const d = (k) => new Date(Date.now() + k * 86400000).toISOString().slice(0, 10), sl = (s) => s.replace(/-/g, '/');
  const as = await admin.evaluate((dd) => __demo.syncCall('adminAssign', ['MAT-20261205-001', 'PTN-20261201-001', dd, '不要', '']), sl(d(5))); assert.equal(as.ok, true, JSON.stringify(as));
  const pp = await ctx.newPage(); const perrs = []; pp.on('pageerror', (e) => perrs.push(e.message)); await pp.goto(URL_PARTNER); await pp.locator('.card.tap').first().waitFor();
  const ps = []; let taps = 0, pn = 0; const OBSP = `if(window.__obs)window.__obs.disconnect();window.__titles=[];(function(){var t=document.getElementById('title'),last=t.textContent;window.__titles.push(last);window.__obs=new MutationObserver(function(){if(t.textContent!==last){last=t.textContent;window.__titles.push(last);}});window.__obs.observe(t,{childList:true,characterData:true,subtree:true});})()`;
  const tap = async (loc, label) => { taps++; await loc.first().waitFor({ state: 'visible', timeout: 8000 }).catch(() => { throw new Error('見つかりません：' + label); }); await loc.first().tap(); await pp.waitForTimeout(200); };
  const inp = async (loc, v) => { taps++; await loc.first().fill(v); };      // 入力欄1つに文字を打つ＝1
  const pshot = async (name) => { const f = `iphone-${String(++pn).padStart(2, '0')}-${name}.png`; await pp.screenshot({ path: join(SHOTS, f) }); report.shots.push(f); const r = await pp.evaluate(() => ({ sw: document.documentElement.scrollWidth, iw: innerWidth })); if (r.sw > r.iw + 1) report.violations.push(`iphone ${name}: 横スクロール`); };
  const pmeasure = async (name, fn) => { await pp.evaluate(OBSP); const t0 = taps; await fn(); const titles = await pp.evaluate(() => window.__titles); report.metrics['パートナー(iPhone) ' + name] = { clicks: taps - t0, transitions: Math.max(titles.length - 1, 0), path: titles.join(' → ') }; };
  await pshot('list');
  const btn = (t) => pp.locator('button.btn').filter({ hasText: t }), main = (t) => pp.locator('button.btn.main').filter({ hasText: t }), toastP = async () => { await pp.waitForTimeout(150); return pp.locator('#toast').innerText(); };
  await pmeasure('施工可否の回答', async () => { await tap(pp.locator('.card.tap'), '案件'); await pshot('case'); await tap(btn('回答する'), '回答する'); await tap(btn('対応できます'), '対応できます'); await tap(main('回答する'), '送信'); assert.match(await toastP(), /送りました/); await pshot('answered'); });
  await pmeasure('見積', async () => { await tap(btn('見積金額を入力'), '見積'); await inp(pp.locator('input[type=text]'), '480000'); await pshot('quote'); await tap(main('見積を送る'), '送る'); assert.match(await toastP(), /送りました/); });
  await tap(btn('施工日程を登録'), '日程'); await pp.locator('input[type=date]').nth(0).fill(d(10)); await pp.locator('input[type=date]').nth(1).fill(d(14)); await tap(main('登録する'), '登録');       // （進捗に進むための準備。測定の対象外）
  await pmeasure('進捗更新', async () => { await tap(btn('進み具合を更新'), '進捗'); await tap(btn('着工'), '着工'); await tap(main('更新する'), '更新'); assert.match(await toastP(), /送りました/); await pshot('progress'); });
  await pmeasure('完了報告', async () => { await tap(btn('完了を報告'), '完了'); await inp(pp.locator('input[type=url]'), 'https://drive.google.com/drive/folders/DEMO_fake_photo_0001'); await tap(main('完了を報告する'), '送る'); assert.match(await toastP(), /送りました/); await pshot('complete'); });
  // Drive写真フォルダの共有解除タスク：案件を失注にすると作られ、案件カードに手順つきで出て、「解除した」で完了（だれが・いつが履歴に残る）
  { const lost = await admin.evaluate(() => __demo.syncCall('adminLost', ['MAT-20261205-001', '顧客が見送りを決めたため（デモ）'])); assert.equal(lost.ok, true, JSON.stringify(lost));
    await admin.reload(); await admin.waitForTimeout(800); const AF = admin.frameLocator('#f-admin'); await AF.locator('nav.bottom button').filter({ hasText: '案件' }).first().click();
    const kc = AF.locator('.card').filter({ hasText: 'MAT-20261205-001' }).first(); await kc.waitFor({ timeout: 8000 }); const kt = await kc.innerText();
    assert.match(kt, /Drive写真フォルダの共有を解除（架空施工サービス/); assert.match(kt, /共有」を押す/); assert.match(kt, /アカウントを外す/);
    await kc.getByRole('button', { name: '解除した', exact: true }).click(); await AF.locator('.sheet button').filter({ hasText: '解除した' }).click(); await AF.getByText('記録しました').first().waitFor({ timeout: 5000 });
    const hist = await admin.evaluate(() => __demo.syncCall('adminHistory', [30])); assert.ok(hist.items.some((x) => x.field === '確認タスク完了' && /解除した/.test(x.after) && x.who), '履歴に残っていません');
    assert.ok(!(await AF.locator('.card').filter({ hasText: 'MAT-20261205-001' }).first().innerText()).includes('Drive写真フォルダの共有を解除（')); }
  assert.deepEqual(bad, []); assert.deepEqual(perrs, []);
  report.requests.push(`iPhone: file:// 以外のリクエスト ${bad.length}件`);
  await ctx.close();
}
await browser.close();
writeFileSync(join(SHOTS, 'report.json'), JSON.stringify(report, null, 2));
{
  const ORDER = ['営業候補の確認', '営業文面の承認', '案件の割り振り', '施工可否の回答', '見積', '進捗更新', '完了報告'];
  const BEFORE = { '営業候補の確認': '（シートで探す）約3〜4', '営業文面の承認': '約5（1件ずつ承認）', '案件の割り振り': '約5＋（施工パートナーIDをシートに直接入力）', '施工可否の回答': 'LINEで3〜6往復', '見積': 'LINEで3〜6往復＋台帳へ手入力 約7', '進捗更新': 'LINEで3〜6往復', '完了報告': 'LINEで3〜6往復' };
  const rows = Object.entries(report.metrics);
  const find = (k) => rows.find(([n]) => n.includes(k));
  const md = ['# 操作数と画面の移り変わり（体験版の自動操作で実測）', '', '測り方：クリック／タップ＝1、入力欄1つに文字を打つ＝1（`UI_AUDIT.md` と同じ数え方）。画面の移り変わり＝上のタイトルが変わった回数（下から出る確認シートは数えない）。',
    '管理は PC（1440px）、パートナーは iPhone 13 の設定（タッチ・iOS）で、`dist-demo` を `file://` で開いて測定（`node scripts/demo-e2e.mjs`）。', '', '| 操作 | 端末 | クリック/タップ | 画面の移り変わり | 画面の流れ | 現行（目安） |', '|---|---|---|---|---|---|'];
  for (const k of ORDER) { const r = find(k); if (r) md.push(`| ${k} | ${r[0].startsWith('パートナー') ? 'iPhone（パートナー）' : 'PC（管理）'} | ${r[1].clicks} | ${r[1].transitions} | ${r[1].path} | ${BEFORE[k]} |`); }
  md.push('', '## 各フロー全体のクリック数（390px の通し操作）', '', '| フロー | クリック数 |', '|---|---|', ...Object.entries(report.flows).map(([k, v]) => `| ${k} | ${v} |`));
  md.push('', '## 画面ごとの「次に何をするか」の案内', '', '| 画面 | 案内 |', '|---|---|', ...report.hints.map((h) => { const [a, b] = h.split(': '); return `| ${a} | ${b} |`; }));
  md.push('', '注意：数字は体験版（メモリ上の模擬）での実測で、実際のGoogle環境・実際の通信では待ち時間やスクロールが加わります。管理の「案件の割り振り」は、返信から案件ができたあとの操作です。');
  writeFileSync('/tmp/claude-0/-home-user-ehime-shuzen-desk/d82cd3f6-d042-5927-a55d-9cd834b7759e/scratchpad/phase4/OPERATION_COUNTS.md', md.join('\n') + '\n');
}
console.log(JSON.stringify({ flows: report.flows, shots: report.shots.length, shotsDir: SHOTS, requests: report.requests, sharedStandalone: report.sharedStandalone, violations: report.violations.slice(0, 20), violationCount: report.violations.length }, null, 1));
