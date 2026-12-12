// 本番の Apps Script（ウェブアプリ）へ「テスト案件」を送り、結果を確認する結合テスト。Node 18+ / 依存なし。
// 使い方：E2E_CONFIRM=yes ENDPOINT=https://script.google.com/macros/s/XXXX/exec node scripts/e2e-live.mjs
// 送るのは test:true のテスト案件だけ（案件番号は TEST- 付き・対応状況は見送り・失注）。実在の会社・個人の情報は使わない。
// 手順の全体は docs/production-runbook.md を参照。

if (process.env.E2E_CONFIRM !== 'yes') {
  console.error('中止：実際にテスト案件を送信します。送信先を確認のうえ、E2E_CONFIRM=yes を付けて実行してください。');
  console.error('例：E2E_CONFIRM=yes ENDPOINT=https://script.google.com/macros/s/XXXX/exec node scripts/e2e-live.mjs');
  process.exit(2);
}
const ENDPOINT = process.env.ENDPOINT;
if (!ENDPOINT || !/^https:\/\//.test(ENDPOINT)) {
  console.error('中止：環境変数 ENDPOINT に Apps Script ウェブアプリの URL（https://…/exec）を指定してください。');
  process.exit(2);
}

// 1x1 ピクセルの最小 JPEG（実在の写真・個人情報を含まない）
const TINY_JPEG = Buffer.from('/9j/4AAQSkZJRgABAQEASABIAAD/2wBDAP//////////////////////////////////////////////////////////////////////////////////////wgALCAABAAEBAREA/8QAFBABAAAAAAAAAAAAAAAAAAAAAP/aAAgBAQABPxA=', 'base64');
if (TINY_JPEG[0] !== 0xff || TINY_JPEG[1] !== 0xd8) { console.error('内部エラー：テスト画像が不正です'); process.exit(2); }
const dataUrl = 'data:image/jpeg;base64,' + TINY_JPEG.toString('base64');

const stamp = new Date().toISOString().replace(/\D/g, '').slice(0, 12);
const entry = 'utm_source=sales&utm_medium=email&utm_campaign=2027q1&ref=C-TEST | landing=/e2e-live/';
// main.js の送信内容（formType / business_line / site_type / entry / offer / page / photos[{name,dataUrl}] / tel は数字のみ）に合わせる
const common = {
  formType: 'case', test: true, company: '【テスト】E2E確認用', name: 'テスト担当', tel: '0000000000', email: '', area: '松山市', address: 'テスト用住所',
  note: 'E2E 結合テスト ' + stamp + '（実在の依頼ではありません）', entry, offer: '', page: 'https://example.invalid/e2e-live/',
  photos: [{ name: 'e2e.jpg', dataUrl }],
};
const cases = [
  { line: 'repair_desk', label: '愛媛修繕デスク', body: { ...common, business_line: 'repair_desk', site_type: 'repair', segment: '管理会社', services: ['建具・設備まわり'], reason: ['繁忙で手が回らない'], urgency: '早めに対応したい', intent: '対応可否の確認' } },
  { line: 'sale_support', label: '売却前おまかせデスク', body: { ...common, business_line: 'sale_support', site_type: 'sale_support', status: '媒介中', services: ['空室清掃', '小修繕'], timing: '急ぎ', intent: '見積の相談' } },
];

let failed = 0;
const sent = [];
for (const c of cases) {
  try {
    const res = await fetch(ENDPOINT, { method: 'POST', headers: { 'Content-Type': 'text/plain;charset=utf-8' }, body: JSON.stringify(c.body), redirect: 'follow' });
    const text = await res.text();
    let j; try { j = JSON.parse(text); } catch (e) { j = null; }
    const errs = [];
    if (!res.ok) errs.push('HTTP ' + res.status);
    if (!j) errs.push('応答が JSON ではありません: ' + text.slice(0, 120));
    else {
      if (j.ok !== true) errs.push('ok:true ではありません: ' + JSON.stringify(j));
      if (!/^TEST-[A-Z]+-\d{8}-\d{3}$/.test(String(j.caseId))) errs.push('案件番号が TEST- 形式ではありません: ' + j.caseId);
      if (j.business_line !== undefined && j.business_line !== c.line) errs.push('business_line の応答が一致しません: ' + j.business_line);
    }
    if (errs.length) { failed++; console.error(`NG  ${c.line}: ${errs.join(' / ')}`); }
    else { console.log(`OK  ${c.line}: ${j.caseId}`); sent.push({ line: c.line, label: c.label, id: j.caseId }); }
  } catch (e) { failed++; console.error(`NG  ${c.line}: 送信に失敗しました（${e.message}）`); }
}

console.log('\n=== 手動で確認すること（すべて確認できたら E2E 合格） ===');
for (const s of sent) {
  console.log(`\n[${s.id}]（${s.label}）`);
  console.log(`  [ ] スプレッドシート「案件」に行がある：案件番号=${s.id} / サービス区分=${s.line} / サービス=${s.label}`);
  console.log('  [ ] 対応状況=見送り・失注、メモ=E2E テスト、写真枚数=1、会社名=【テスト】E2E確認用');
  console.log('  [ ] 営業経路=utm_source=sales&utm_medium=email&utm_campaign=2027q1&ref=C-TEST、流入元にも同じ utm/ref が含まれる');
  console.log('  [ ] 法人ID は空（ref=C-TEST は実在の法人に紐づかない）');
  console.log(`  [ ] Drive の写真フォルダ（${s.id}）に e2e.jpg が1枚ある`);
  console.log(`  [ ] 通知メールを受信した：件名が [TEST]【案件相談｜${s.label}】${s.id}… で始まる`);
}
console.log('\n[ ] 本番の連番（MAT-…）が進んでいない／本番の案件行が増えていない');
console.log('[ ] 確認後、Apps Script で purgeTestCases_() を実行して対象を確認 → purgeTestCases_(false) で削除');
if (failed) { console.error(`\n失敗：${failed} 件`); process.exit(1); }
console.log('\n自動チェックは合格しました（残りは上の手動確認）。');
