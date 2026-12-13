// 検証用サーバー（架空データ）：管理者とパートナー（施工パートナーA）が、別々のブラウザ・別々の利用者として「同じ案件データ」を共有することを確かめるための土台。
//  - 本物の管理用 Apps Script（Code/Review/Sales/Ai/AdminApp）と、本物のパートナー用 Apps Script（PartnerApp、会社ごとに別プロジェクト）を、
//    1つの共有メモリ上のスプレッドシート置き場の上で、サーバー側（Node の vm）で実行する。
//  - 利用者は /login で選ぶ（HttpOnly クッキー）。リクエストごとに Session.getActiveUser().getEmail() をその人にする。
//  - 画面は本物の admin.html（/admin）と partner.html（/partner）。google.script.run の代わりに /rpc/... へ POST する薄い差し替えだけを入れる。
//  - 本番の Google ログイン・Apps Script のデプロイ・Sheets の遅延や上限・実機のスマホは、ここでは確かめられない。
// 使い方：node scripts/shared-demo-server.mjs [ポート]   （既定は空きポート。127.0.0.1 のみ。4173 は使わない）
import http from 'node:http';
import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { createWorld, USERS } from './lib/shared-store.mjs';

const root = new URL('../', import.meta.url);
const ADMIN_HTML = readFileSync(new URL('backend/google-apps-script/admin.html', root), 'utf8');
const PARTNER_HTML = readFileSync(new URL('backend/partner-app/partner.html', root), 'utf8');
const BANNER_TEXT = '検証用サーバー（架空データ）— 本番ではGoogleログインで認証';
const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

// 本物の google.script.run と同じ使い方（withSuccessHandler / withFailureHandler / withUserObject / 関数名で呼ぶ）。サーバーへは {fn, args} を POST するだけ
const shim = (rpcPath) => `<script>
(function(){
  var URL_=${JSON.stringify(rpcPath)};
  function chain(ok,ng,uo){return new Proxy({},{get:function(t,name){
    if(name==='withSuccessHandler')return function(f){return chain(f,ng,uo)};
    if(name==='withFailureHandler')return function(g){return chain(ok,g,uo)};
    if(name==='withUserObject')return function(u){return chain(ok,ng,u)};
    if(typeof name!=='string'||name==='then')return undefined;
    return function(){var args=Array.prototype.slice.call(arguments);
      fetch(URL_,{method:'POST',credentials:'same-origin',headers:{'Content-Type':'application/json'},body:JSON.stringify({fn:String(name),args:args})})
        .then(function(r){return r.json()}).then(function(j){
          if(j&&j.ok){if(ok)ok(j.result,uo)}else if(ng)ng({message:(j&&j.error)||'失敗しました'},uo);else console.error(j&&j.error)})
        .catch(function(e){if(ng)ng({message:'通信に失敗しました：'+e.message},uo)});}
  }})}
  window.google={script:{run:chain(null,null,undefined),host:{close:function(){}}}};
})();
</script>`;
const bar = (email, other) => `<div id="verify-bar" style="background:#7a2e00;color:#fff;font:600 12px/1.5 system-ui,'Hiragino Sans','Noto Sans JP',sans-serif;padding:5px 10px;display:flex;flex-wrap:wrap;gap:4px 10px;align-items:center;position:relative;z-index:2147483000"><span>${esc(BANNER_TEXT)}</span><span style="opacity:.9">ログイン中：<b data-testid="who">${esc(email)}</b></span><a href="/logout" style="color:#fff;margin-left:auto">ログアウト／切替</a>${other || ''}</div>`;
function inject(html, email, rpcPath, extra) {
  const head = (m) => m + `\n${shim(rpcPath)}`;
  let out = html.replace(/<head[^>]*>/i, head);
  out = out.replace(/<body[^>]*>/i, (m) => m + bar(email, extra));
  return out;
}
const page = (title, body) => `<!doctype html><html lang="ja"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${esc(title)}</title><style>body{font-family:system-ui,'Hiragino Sans','Noto Sans JP',sans-serif;margin:0;background:#f6f6f4;color:#222}main{padding:16px;max-width:560px;margin:0 auto}button{font:inherit;min-height:48px;padding:8px 14px;margin:6px 0;width:100%;text-align:left;border:1px solid #888;border-radius:10px;background:#fff}a{color:#0b5}</style></head><body><div style="background:#7a2e00;color:#fff;font:600 12px/1.5 system-ui;padding:5px 10px">${esc(BANNER_TEXT)}</div><main>${body}</main></body></html>`;

export async function startServer({ port = 0, host = '127.0.0.1' } = {}) {
  const world = createWorld();
  const sessions = new Map();           // セッションID -> メール
  const log = [];                       // 検証用：RPC の記録（誰が・どの関数を・結果）
  const cookieOf = (req) => { const m = /(?:^|;\s*)sid=([A-Za-z0-9_-]+)/.exec(req.headers.cookie || ''); return m ? m[1] : ''; };
  const userOf = (req) => sessions.get(cookieOf(req)) || '';
  const send = (res, code, body, type = 'text/html; charset=utf-8', extra = {}) => { res.writeHead(code, { 'Content-Type': type, 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', ...extra }); res.end(body); };
  const readBody = (req) => new Promise((ok, ng) => { let b = ''; req.on('data', (c) => { b += c; if (b.length > 2e6) { ng(new Error('too large')); req.destroy(); } }); req.on('end', () => ok(b)); req.on('error', ng); });
  const deployOf = (email) => (USERS[email] && USERS[email].deploy) || 'a';

  const server = http.createServer(async (req, res) => {
    try {
      const u = new URL(req.url, 'http://x'), p = u.pathname, email = userOf(req);
      if (p === '/' ) return send(res, 200, page('検証用サーバー', `<h1>検証用サーバー（架空データ）</h1><p><a href="/login">ログイン（利用者を選ぶ）</a></p>${email ? `<p>ログイン中：${esc(email)}</p><p><a href="/admin">/admin</a>　<a href="/partner">/partner</a></p>` : ''}`));
      if (p === '/login' && req.method === 'GET') {
        const next = u.searchParams.get('next') || '/';
        const btns = Object.entries(USERS).map(([e, v]) => `<form method="post" action="/login"><input type="hidden" name="next" value="${esc(next)}"><button name="email" value="${esc(e)}" data-user="${esc(e)}"><b>${esc(e)}</b><br>${esc(v.label)}</button></form>`).join('');
        return send(res, 200, page('ログイン（検証用）', `<h1>利用者を選ぶ</h1><p>架空の利用者です。選ぶとこのブラウザだけに、HttpOnly のセッションが入ります。</p>${btns}`));
      }
      if (p === '/login' && req.method === 'POST') {
        const f = new URLSearchParams(await readBody(req)), e = f.get('email') || '';
        if (!USERS[e]) return send(res, 400, page('エラー', '<p>その利用者は選べません。</p>'));
        const sid = randomBytes(18).toString('base64url'); sessions.set(sid, e);
        let next = f.get('next') || '/'; if (!/^\/[A-Za-z0-9_\/-]*$/.test(next)) next = '/';
        return send(res, 303, '', 'text/plain', { Location: next, 'Set-Cookie': `sid=${sid}; HttpOnly; SameSite=Strict; Path=/` });
      }
      if (p === '/logout') { sessions.delete(cookieOf(req)); return send(res, 303, '', 'text/plain', { Location: '/login', 'Set-Cookie': 'sid=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0' }); }
      // ---- ページ（本物の doGet が返すものを使う：権限のない人には拒否ページ）----
      if (p === '/admin' || p === '/partner' || /^\/partner\/[ab]$/.test(p)) {
        if (!email) return send(res, 303, '', 'text/plain', { Location: '/login?next=' + encodeURIComponent(p) });
        const isAdmin = p === '/admin', d = isAdmin ? '' : (p.split('/')[2] || deployOf(email));
        const g = world.doGet(isAdmin ? 'admin' : 'partner', d, email);
        if (g.file === 'admin') return send(res, 200, inject(ADMIN_HTML, email, '/rpc/admin'));
        if (g.file === 'partner') return send(res, 200, inject(PARTNER_HTML, email, '/rpc/partner/' + d));
        return send(res, 200, inject(g.content, email, '/rpc/none'));
      }
      // ---- RPC（google.script.run の相当）：ログイン済みなら、そのメールで本物の関数を呼ぶ。公開関数（末尾が _ でない）だけ ----
      const m = /^\/rpc\/(admin|partner)(?:\/([ab]))?$/.exec(p);
      if (m && req.method === 'POST') {
        if (!email) return send(res, 401, JSON.stringify({ ok: false, error: 'ログインしていません' }), 'application/json');
        let body; try { body = JSON.parse(await readBody(req)); } catch (e) { return send(res, 400, JSON.stringify({ ok: false, error: '不正なリクエスト' }), 'application/json'); }
        const d = m[2] || deployOf(email);
        const out = world.rpc(m[1], d, email, body.fn, body.args);
        log.push({ app: m[1], deploy: m[1] === 'partner' ? d : '', email, fn: body.fn, ok: out.ok, error: out.error || '' });
        return send(res, 200, JSON.stringify(out), 'application/json');
      }
      send(res, 404, page('見つかりません', '<p>見つかりません。</p>'));
    } catch (e) { send(res, 500, page('エラー', '<p>' + esc(e.message) + '</p>')); }
  });
  await new Promise((ok) => server.listen(port, host, ok));
  const url = `http://${host}:${server.address().port}`;
  return { server, url, world, sessions, log, close: () => new Promise((ok) => server.close(ok)) };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const port = Number(process.argv[2] || 0);
  if (port === 4173) { console.error('4173 は他の検証で使うため使えません'); process.exit(1); }
  const s = await startServer({ port });
  console.log('検証用サーバー（架空データ）：' + s.url + '/login');
  console.log('  管理者 admin@example.com ／ 施工パートナーA partner-a@example.com ／ パートナーB other@example.com ／ 部外者 stranger@example.com');
}
