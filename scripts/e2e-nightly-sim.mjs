// 夜間バッチの通し試験（ローカルで完結。実在のサイト・Google・Gmail には一切つながない）。
//  lead-engine（Python）を本当に動かし、ローカルの「架空の情報源」から発見 → pipeline → propose → push し、
//  push 先は Code.gs（模擬の Google 環境の上）をそのまま動かす HTTP スタブ。シートの結果・TODAY_ACTIONS・営業画面のデータまで確かめる。
//   1 発見 2 pipeline 3 propose 4 push 5 取込 6 TODAY／サイドバー 7 期限が変わった2回目（更新＋承認の無効化） 8 失敗した夜（失敗 ≠ 0件） 9 何も新しくない夜（0件） 10 一部の情報源だけ失敗（一部失敗）
// 使い方：node scripts/e2e-nightly-sim.mjs   （python3 が必要。各ステップの PASS/FAIL を表示。失敗があれば終了コード 1）
import assert from 'node:assert/strict';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { mkdtempSync, writeFileSync, readFileSync, existsSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { makeEnv } from './test-backend.mjs';

const J = (v) => JSON.parse(JSON.stringify(v));
const TOKEN = 'N'.repeat(40);
const ENGINE = new URL('../lead-engine/', import.meta.url).pathname;
const dd = mkdtempSync(join(tmpdir(), 'nightly-sim-'));

// ---- GAS（Code.gs を模擬の Google 環境で動かし、HTTP の入口だけを付ける）----
const E = makeEnv(); const { env, props } = E;
env.setupSales();
Object.assign(props, { LEAD_IMPORT_TOKEN: TOKEN, LEAD_IMPORT_RATE_PER_10MIN: '100', OUTREACH_APPROVER_NAME: '架空 太郎' });
env.updateCapability_('資格・許可', '資格・許可', { 状態: '確認済み', 根拠: '施工パートナー（架空）', 内容: '建設業許可' }, '施工パートナー');
const gas = http.createServer((req, res) => {
  let b = ''; req.on('data', (c) => { b += c; });
  req.on('end', () => { const out = E.post(JSON.parse(b)); res.setHeader('Content-Type', 'application/json'); res.end(JSON.stringify(out)); });
});

// ---- 架空の情報源（公告ページ）----
let page = null, status = 200;
const pageHtml = (deadline) => `<html><body><ul><li><a href="/notice/1.html">壁面の原状回復工事 見積合わせ公告</a> 株式会社テスト管理 松山市 掲載日 令和8年12月1日 提出期限 ${deadline}まで 建設業許可が必要 お問い合わせはフォームから</li></ul></body></html>`;
const site = http.createServer((req, res) => {
  if (req.url.startsWith('/robots.txt')) { res.setHeader('Content-Type', 'text/plain'); return res.end('User-agent: *\nAllow: /\n'); }
  const broken = req.url.startsWith('/seed2.html');                                     // 2つ目の情報源は、いつも壊れている（一部失敗の試験用）
  res.statusCode = broken ? 500 : status; res.setHeader('Content-Type', 'text/html; charset=utf-8'); res.end(!broken && status === 200 ? page : 'error');
});
const listen = (s) => new Promise((r) => s.listen(0, '127.0.0.1', () => r(s.address().port)));
const gasPort = await listen(gas), sitePort = await listen(site);
const csv = (name, head, rows) => writeFileSync(join(dd, name), '﻿' + [head.join(','), ...rows.map((r) => r.join(','))].join('\n') + '\n', 'utf8');
csv('SOURCE_REGISTRY.csv', ['情報源ID', 'ルート(A-F)', '名称', '公式URL', '自動取得可否', '許容される取得間隔', '確認日'], [['SRC-SIM', 'E', '架空の情報源', `http://127.0.0.1:${sitePort}/seed.html`, '可', '1日1回以下', '2026-12-13']]);
csv('discovery-seeds.csv', ['seed_url', 'source_id'], [[`http://127.0.0.1:${sitePort}/seed.html`, 'SRC-SIM']]);
csv('companies-master.csv', ['法人名', '営業チャネル', 'チャネル根拠', '窓口の文面'], [['株式会社テスト管理', 'FORM_OK', '法人のお問い合わせフォーム（架空）', '法人のお客様向けの窓口']]);

// 夜間バッチを1回動かす。待ち時間（ホストごとの10秒の間隔）だけ飛ばす：time.sleep を空にして起動する（試験だけの措置）
function nightly() {
  return new Promise((resolve) => {
    const env2 = { ...process.env, LEAD_DATA_DIR: dd, LEAD_TODAY: '2026-12-13', GAS_WEBAPP_URL: `http://127.0.0.1:${gasPort}/exec`, LEAD_IMPORT_TOKEN: TOKEN, NO_PROXY: '127.0.0.1,localhost', no_proxy: '127.0.0.1,localhost', PYTHONDONTWRITEBYTECODE: '1', LP_BASE_URL: 'https://lp.sample-desk.jp' };
    for (const k of ['HTTP_PROXY', 'HTTPS_PROXY', 'http_proxy', 'https_proxy', 'ALL_PROXY']) delete env2[k];
    const code = "import time, sys; time.sleep = lambda s: None\nfrom lead_engine.cli import main\nsys.exit(main(['run-nightly']))";
    const p = spawn('python3', ['-c', code], { cwd: ENGINE, env: { ...env2, PYTHONPATH: ENGINE } });
    let err = ''; p.stderr.on('data', (c) => { err += c; }); p.stdout.on('data', () => {});
    p.on('close', (c) => { const sp = join(dd, 'state', 'nightly-state.json'); resolve({ code: c, err, state: existsSync(sp) ? JSON.parse(readFileSync(sp, 'utf8')) : { steps: {} } }); });
  });
}
const leadRow = () => { const r = E.rows['リード候補'][0]; return Object.fromEntries(env.LEAD_HEADERS.map((h, i) => [h, r[i] instanceof Date ? r[i].toISOString() : r[i]])); };
const hist = () => E.rows['判断履歴'].map((r) => Object.fromEntries(E.hdr['判断履歴'].map((h, i) => [h, r[i]])));
const lastRun = () => J(env.runStatusView_(new Date()));
const steps = (s) => Object.fromEntries(Object.entries(s.steps).map(([k, v]) => [k, v.status]));

const results = [];
async function step(name, fn) {
  let ok = true, err = '';
  try { await fn(); } catch (e) { ok = false; err = String((e && e.message) || e).split('\n').slice(0, 5).join(' | '); }
  results.push(ok); console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${err ? '\n      ' + err : ''}`);
}

let r1;
await step('1. 発見：ローカルの架空の情報源から候補を拾う（台帳が「可」の URL だけ。施工能力は台帳から取得）', async () => {
  page = pageHtml('令和20年1月10日');
  r1 = await nightly();
  assert.equal(r1.code, 0, r1.err.slice(0, 300));
  const s = steps(r1.state);
  assert.equal(s.capability_sync, 'ok'); assert.equal(s.discover, 'ok'); assert.equal(r1.state.steps.discover.count, 1);
  const cap = JSON.parse(readFileSync(join(dd, 'capability.json'), 'utf8'));
  assert.deepEqual(cap.qualifications_held, ['建設業許可']); assert.equal(cap.trades['一般的な建物修繕'], 'confirmed'); assert.equal(cap.core_areas.length, 20);
});
await step('2. pipeline：ゲート（工種・エリア・応募資格・窓口・営業チャネル）をすべて通る', async () => {
  assert.equal(steps(r1.state).pipeline, 'ok'); assert.equal(r1.state.steps.pipeline.count, 1);
  const q = readFileSync(join(dd, 'queue-20261213.csv'), 'utf8'); assert.ok(q.includes('株式会社テスト管理') && q.includes('FORM_OK') && q.includes(',pass,'), q.slice(0, 400));
});
await step('3. propose：文面案を作る（フィンガープリント入り・LPは {LP_URL}）', async () => {
  assert.equal(steps(r1.state).propose, 'ok'); assert.equal(r1.state.steps.propose.count, 1);
  const md = readFileSync(join(dd, 'proposals', readFileSync(join(dd, 'proposals-20261213.csv'), 'utf8').match(/L-[0-9a-f]{14}/)[0] + '.md'), 'utf8');
  assert.match(md, /入力フィンガープリント：[0-9a-f]{16}/); assert.ok(md.includes('/repair/?utm_source=sales&utm_medium=email&utm_campaign=2027q1&ref={法人ID}#form'));
});
await step('4. push：CSV の貼り付けなしで、行と実行状況を GAS へ送る（トークンは環境変数だけ）', async () => {
  assert.equal(steps(r1.state).push, 'ok'); assert.equal(r1.state.steps.push.count, 1);
  assert.ok(!JSON.stringify(r1.state).includes(TOKEN));                                                                // 状態ファイルにトークンは残らない
});
await step('5. 取込：リード候補に1行（追加）、夜間処理シートに実行状況。ゲート pass・チャネル・LP・文面・仮説が入る', () => {
  assert.equal(E.rows['リード候補'].length, 1); const o = leadRow();
  assert.deepEqual([o.gate_status, o.sales_channel, o.lp_path, o.segment, o.deadline, o.priority], ['pass', 'FORM_OK', '/repair/#form', '具体的な修繕案件の発注元', '2038-01-10', 'S1']);
  assert.ok(o['営業文面'].includes('{LP_URL}') && o.hypothesis && o['エンジン文面'] === o['営業文面']);
  assert.equal(E.rows['夜間処理'].length, 1); const run = lastRun(); assert.deepEqual([run.verdict, run.status, run.count, run.added], ['ok', 'ok', 1, 1]);
  assert.equal(o['判断'], '');
});
await step('6. 画面：TODAY_ACTIONS の上位5件と営業画面の7節（夜間処理=1件、候補カード、未確定事項）', () => {
  env.buildTodayActions(); const g = E.grids['TODAY_ACTIONS'];
  assert.ok(g.some((r) => r[0] === '今日営業するべき上位5件（1件）') && g.some((r) => r[7] === o0().item_id));
  const d = J(env.sidebarData()); assert.equal(d.run.text, '1件'); assert.equal(d.run.verdict, 'ok'); assert.equal(d.candidates.length, 1);
  const c = d.candidates[0]; assert.deepEqual([c.channel, c.gate, c.fact.startsWith('壁面の原状回復工事'), c.hypothesis.length > 0], ['FORM_OK', 'pass', true, true]); assert.ok(c.text.includes('utm_source=sales') && !c.text.includes('{LP_URL}'));
  assert.ok(d.blockers.some((b) => b.key === 'capability') && d.blockers.some((b) => b.key === 'FEE_RATE'));
  assert.equal(J(env.sbApprove(c.id)).ok, true); assert.equal(leadRow()['判断'], '承認');                                  // item_id は一度も打たない
  assert.ok(hist().some((h) => h['項目'] === '判断' && h['変更後'] === '承認' && h['変更者'] === '架空 太郎'));
});
function o0() { return leadRow(); }
let r2;
await step('7. 期限が変わった2回目：同じ item_id を更新し、承認を無効（要再確認）にする。文面案は作り直し（.prev を残す）', async () => {
  page = pageHtml('令和20年1月31日');
  r2 = await nightly(); assert.equal(r2.code, 0, r2.err.slice(0, 300));
  assert.equal(r2.state.steps.pipeline.count, 1); assert.match(r2.state.steps.pipeline.detail, /refreshed=1/); assert.equal(r2.state.steps.propose.count, 1);
  assert.equal(E.rows['リード候補'].length, 1);                                                                           // 新しい行は増えない
  const o = leadRow(); assert.equal(o.deadline, '2038-01-31'); assert.equal(o['判断'], '要再確認'); assert.ok(o['判断無効理由'].includes('deadline') && o['判断無効理由'].includes('元の判断：承認'));
  assert.ok(hist().some((h) => h['項目'] === '判断' && h['変更前'] === '承認' && h['変更後'] === '要再確認' && h['変更者'] === 'システム（取込）'));
  const id = o.item_id; assert.ok(existsSync(join(dd, 'proposals', id + '.md.prev')));
  const run = lastRun(); assert.deepEqual([run.verdict, run.updated, run.invalidated], ['ok', 1, 1]);
  env.buildTodayActions(); const g = E.grids['TODAY_ACTIONS'];
  assert.ok(g.some((r) => r[0] === '今日営業するべき上位5件（0件）'));                                                         // 無効な承認は「実行できる」行に出ない
  assert.ok(g.some((r) => r[7] === id && String(r[4]).startsWith('【要再確認】')));                                          // 要再確認の候補として出る
  assert.equal(J(env.sidebarData()).candidates.length, 0);
});
await step('8. 失敗した夜：情報源が 500 → 画面は「失敗」（0件ではない）。行は送らず、既存の行は変わらない', async () => {
  status = 500; const r = await nightly(); status = 200;
  assert.equal(r.code, 1); assert.equal(steps(r.state).discover, 'source_error'); assert.equal(steps(r.state).pipeline, 'skipped');
  assert.equal(E.rows['夜間処理'].length, 3); const run = lastRun();
  assert.deepEqual([run.verdict, run.text, run.status, run.steps.find((s) => s.name === 'discover').status], ['failed', '失敗', 'failed', 'error']);
  assert.equal(E.rows['リード候補'].length, 1); assert.equal(leadRow()['判断'], '要再確認');
  assert.ok(J(env.blockers_()).some((b) => b.key === 'night_run' && b.label.includes('失敗')));
});
await step('9. 成功して新しいものが無い夜：「0件」（緑）。失敗とは別。同じ run_id の再送は二度取り込まない', async () => {
  const r = await nightly(); assert.equal(r.code, 0, r.err.slice(0, 300));
  const run = lastRun(); assert.deepEqual([run.verdict, run.text, run.status, run.count], ['zero', '0件', 'ok', 0]);
  assert.equal(E.rows['夜間処理'].length, 4);
  const again = E.post({ action: 'lead_import', token: TOKEN, csv: '', run: { run_id: r.state.run_id, status: 'ok', started: 'x', finished: 'y', steps: {} } });
  assert.equal(again.run, 'duplicate'); assert.equal(E.rows['夜間処理'].length, 4);
  assert.ok(!J(env.blockers_()).some((b) => b.key === 'night_run'));
});
await step('10. 一部の情報源だけ失敗した夜：動いた情報源の行は取り込み、画面は「一部失敗」（黄色）。失敗した情報源は run に残る', async () => {
  const reg = readFileSync(join(dd, 'SOURCE_REGISTRY.csv'), 'utf8').trimEnd().split('\n'), seeds = readFileSync(join(dd, 'discovery-seeds.csv'), 'utf8').trimEnd().split('\n');
  const row2 = reg[1].replace('SRC-SIM', 'SRC-BAD').replace('seed.html', 'seed2.html').replace('架空の情報源', '壊れた架空の情報源');
  writeFileSync(join(dd, 'SOURCE_REGISTRY.csv'), reg.concat(row2).join('\n') + '\n', 'utf8'); writeFileSync(join(dd, 'discovery-seeds.csv'), seeds.concat(`http://127.0.0.1:${sitePort}/seed2.html,SRC-BAD`).join('\n') + '\n', 'utf8');
  page = pageHtml('令和20年2月5日');
  const r = await nightly(); assert.equal(steps(r.state).discover, 'source_error'); assert.equal(steps(r.state).pipeline, 'ok');
  const run = lastRun(); assert.deepEqual([run.verdict, run.status], ['partial', 'partial']); assert.ok(run.text.includes('一部失敗')); assert.equal(run.updated, 1);          // 動いた情報源の更新は届いている
  assert.equal(leadRow().deadline, '2038-02-05'); assert.ok(J(env.blockers_()).some((b) => b.key === 'night_run' && b.label.includes('一部失敗')));
  assert.equal(E.rows['夜間処理'].length, 5);
});

gas.close(); site.close(); rmSync(dd, { recursive: true, force: true });
const bad = results.filter((x) => !x).length;
console.log(bad ? `\n${bad} step(s) FAILED` : `\n${results.length}/${results.length} steps PASS`);
process.exit(bad ? 1 : 0);
