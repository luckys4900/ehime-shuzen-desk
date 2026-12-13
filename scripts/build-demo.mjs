// 体験版（デモ）の静的バンドルを作る：dist-demo/admin/index.html と dist-demo/partner/index.html（どちらも自己完結：JS・CSS は埋め込み、外部の読み込みなし）。
// 本物の Code.gs／Review.gs／Sales.gs／Ai.gs／AdminApp.gs／PartnerApp.gs を、ブラウザ内のメモリ上の Google 模擬の上で動かす。送信・ネットワークは存在しない。
// 使い方：node scripts/build-demo.mjs [出力先（既定 dist-demo）]
import { readFileSync, writeFileSync, mkdirSync, rmSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const rd = (p) => readFileSync(join(root, p), 'utf8');
const gas = (n) => rd('backend/google-apps-script/' + n);
const LABEL_ONE_BROWSER = 'この体験版は1台のブラウザ内だけで動きます。端末間共有の検証は別途実施';
const FORBIDDEN = [/\bfetch\s*\(/, /XMLHttpRequest/, /sendBeacon/, /WebSocket/, /EventSource/, /<script[^>]*\ssrc=/i, /<link\b/i, /@import/, /url\(\s*['"]?https?:/i, /importScripts/, /navigator\.serviceWorker/];

export function buildDemo(out) {
  rmSync(out, { recursive: true, force: true });
  const adminCode = [gas('Code.gs').replace(/\/\/ @intake-entry-begin[\s\S]*?\/\/ @intake-entry-end\n?/, ''), gas('Review.gs'), gas('Sales.gs'), gas('Ai.gs'), gas('AdminApp.gs')].join('\n');
  const partnerPath = 'backend/partner-app/PartnerApp.gs';
  if (!existsSync(join(root, partnerPath))) throw new Error('backend/partner-app/PartnerApp.gs がありません');
  const partnerCode = rd(partnerPath), partnerHtml = rd('backend/partner-app/partner.html'), adminHtml = gas('admin.html');
  const esc = (s) => s.replace(/<\//g, '<\\/');
  const codeJs = `window.__DEMO_CODE__=${esc(JSON.stringify({ admin: adminCode, partner: partnerCode }))};`;
  const runtime = ['demo/gas-mock.js', 'demo/seed.js', 'demo/runtime.js'].map((p) => `/* ${p} */\n` + rd(p)).join('\n');
  const css = `
.demo-banner{position:fixed;top:0;left:0;right:0;z-index:2147483000;background:#7a2e00;color:#fff;font:600 13px/1.4 system-ui,"Hiragino Sans","Noto Sans JP",sans-serif;padding:6px 10px;display:flex;flex-wrap:wrap;gap:6px 12px;align-items:center}
.demo-banner b{font-size:14px}.demo-banner small{font-weight:400;opacity:.95}
.demo-banner button{font:inherit;min-height:44px;min-width:44px;padding:4px 12px;border-radius:8px;border:1px solid #fff;background:transparent;color:#fff;cursor:pointer}
.demo-banner button[aria-pressed=true]{background:#fff;color:#7a2e00}
.demo-banner .sp{flex:1}
@media (max-width:700px){.demo-banner{display:grid;grid-template-columns:repeat(3,1fr);gap:4px 6px}.demo-banner b,.demo-banner small{grid-column:1/-1}.demo-banner .sp{display:none}.demo-banner button{font-size:11px;padding:2px 4px;line-height:1.25}}`;
  const banner = (switcher) => `<div class="demo-banner" role="region" aria-label="デモの案内"><b>デモ環境：架空データ・送信機能なし</b><small>${LABEL_ONE_BROWSER}</small>${switcher ? '<span class="sp"></span><button id="v-admin" aria-pressed="true">管理者（オーナー）視点</button><button id="v-partner" aria-pressed="false">ザキさん視点（パートナー）</button>' : '<span class="sp"></span>'}<button id="demo-reset">デモを最初からやり直す</button></div>`;
  // confirm() は表示先によっては使えないため、2回押しで確認する（1回目で文言が変わり、5秒以内にもう一度押すと戻す）
  const resetJs = `(function(){var b=document.getElementById('demo-reset'),t=b.textContent,arm=0,tm;b.onclick=function(){if(arm){clearTimeout(tm);__demo.reset();return;}arm=1;b.textContent='もう一度押すと最初の状態に戻します';tm=setTimeout(function(){arm=0;b.textContent=t;},5000);};})();`;
  const head = (t) => `<!doctype html><html lang="ja"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><meta name="robots" content="noindex,nofollow"><title>${t}</title><style>${css}</style></head>`;
  // ---- 管理（オーナー）：外側のページに、管理画面とパートナー画面を iframe（srcdoc）で入れる。視点は切り替えられる ----
  const adminInner = adminHtml.replace('<body>', '<body><script>window.__DEMO__=true;window.google={script:{run:parent.__demo.makeRun()}};</script>');
  const partnerInner = partnerHtml.replace('<script>', '<script>window.API={call:function(n,a){return parent.__demo.partnerCall(n,a);}};</script>\n<script>');
  const shell = `${head('愛媛修繕デスク 管理画面（デモ）')}<body style="margin:0;height:100dvh;display:flex;flex-direction:column;background:#222">${banner(true)}<div id="bh" style="flex:none"></div>
<iframe id="f-admin" title="管理画面" style="flex:1;border:0;width:100%;background:#fff"></iframe><iframe id="f-partner" title="パートナー画面" style="flex:1;border:0;width:100%;background:#fff;display:none"></iframe>
<script>${esc(codeJs)}</script><script>${esc(runtime)}</script>
<script>
var A=${esc(JSON.stringify(adminInner))},P=${esc(JSON.stringify(partnerInner))};
var bh=document.getElementById('bh'),ban=document.querySelector('.demo-banner');function fit(){bh.style.height=ban.offsetHeight+'px';}fit();addEventListener('resize',fit);
var fa=document.getElementById('f-admin'),fp=document.getElementById('f-partner');fa.srcdoc=A;fp.srcdoc=P;
function view(v){fa.style.display=v==='admin'?'block':'none';fp.style.display=v==='admin'?'none':'block';document.getElementById('v-admin').setAttribute('aria-pressed',v==='admin');document.getElementById('v-partner').setAttribute('aria-pressed',v!=='admin');fit();if(v==='admin'){try{fa.contentWindow.__adminRender&&fa.contentWindow.__adminRender();}catch(e){}}else{fp.srcdoc=P;}}
document.getElementById('v-admin').onclick=function(){view('admin');fa.srcdoc=A;};document.getElementById('v-partner').onclick=function(){view('partner');};
${resetJs}
</script></body></html>`;
  // ---- パートナー（単独のページ・スマホ向け）：同じ localStorage の状態を共有する ----
  const partnerPage = partnerHtml.replace('<title>愛媛修繕デスク 協力会社ページ</title>', '<title>愛媛修繕デスク 協力会社ページ（デモ）</title><meta name="robots" content="noindex,nofollow">')
    .replace('</style>', `${css}body{padding-top:var(--demo-h,92px)}header{top:var(--demo-h,92px)!important}</style>`)
    .replace('<body>', () => '<body>' + banner(false))
    .replace('<script>', () => `<script>${esc(codeJs)}</script><script>${esc(runtime)}</script><script>window.API={call:function(n,a){return __demo.partnerCall(n,a);}};${resetJs}(function(){var b=document.querySelector('.demo-banner');function f(){document.documentElement.style.setProperty('--demo-h',b.offsetHeight+'px');}f();addEventListener('resize',f);})();</script>\n<script>`);
  // 検査：ネットワークに出る手段が入っていないこと（本物の GAS コードの文字列は除く：デモの環境には UrlFetchApp が存在しないので、呼ばれても動かない。画面のHTML（partner.html・admin.html）は別に検査する）
  for (const [name, html] of [['admin', shell], ['partner', partnerPage]]) for (const re of FORBIDDEN) if (re.test(html.split(esc(codeJs)).join('').split(esc(JSON.stringify(adminInner))).join('').split(esc(JSON.stringify(partnerInner))).join(''))) throw new Error(`forbidden pattern ${re} in ${name}`);
  for (const [n, h] of [['admin.html', adminHtml], ['partner.html', partnerHtml], ['runtime', runtime]]) for (const re of FORBIDDEN) if (re.test(h)) throw new Error(`forbidden pattern ${re} in ${n}`);
  mkdirSync(join(out, 'admin'), { recursive: true }); mkdirSync(join(out, 'partner'), { recursive: true });
  writeFileSync(join(out, 'admin/index.html'), shell); writeFileSync(join(out, 'partner/index.html'), partnerPage);
  writeFileSync(join(out, 'index.html'), `${head('愛媛修繕デスク 体験版')}<body style="font-family:system-ui;padding:80px 16px 16px">${banner(false).replace(/<button id="demo-reset">.*?<\/button>/, '')}<h1>愛媛修繕デスク 体験版</h1><p><a href="admin/index.html">管理画面（オーナー・ザキさん視点の切り替えつき）</a></p><p><a href="partner/index.html">パートナー画面（スマホ向け・単独）</a></p></body></html>`);
  return out;
}
if (process.argv[1] === fileURLToPath(import.meta.url)) { const o = join(root, process.argv[2] || 'dist-demo'); buildDemo(o); console.log('built ->', o); }
