// ブラウザ QA：全ルート × ブレークポイントで横スクロール・コンソールエラー・リンク・フォーム等を検証し、スクリーンショットを保存
// 使い方: node scripts/qa.mjs [baseURL]   （省略時はローカルサーバーを起動）
import { chromium } from 'playwright';
import { mkdirSync, writeFileSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { serve } from './serve.mjs';
import { routeFonts } from './pw.mjs';

const arg = process.argv[2];
let srv;
const BASE = arg || 'http://localhost:4173/ehime-shuzen-desk/';
if (!arg) srv = await serve(4173);
const WRITE = process.env.QA_WRITE === '1'; // 1 のときだけ docs/screenshots と harness/qa-result.json を更新する
const SHOT_DIR = new URL('../docs/screenshots/', import.meta.url).pathname;
mkdirSync(SHOT_DIR, { recursive: true });

const REPAIR = BASE + 'repair/';
const SALE = BASE + 'sale-support/';
// 分岐ページ・2サイトのトップ・共通ページは全幅で、愛媛修繕デスクの業種別ページはスマホとPCの2幅で確認する
const routes = ['', 'repair/', 'sale-support/', 'partner/', 'privacy/', 'credits/', 'repair/kanri/', 'repair/kaitori/', 'repair/shop/'];
const SUB_ONLY = (r) => /^repair\/\w+\/$/.test(r);
const widths = [390, 430, 768, 1024, 1240, 1440];
const shots = { '': ['desktop', 'mobile'], 'repair/': ['desktop', 'mobile'], 'sale-support/': ['desktop', 'mobile'], 'partner/': ['mobile'] };
const results = { base: BASE, date: new Date().toISOString(), checks: [], failures: [] };
const fail = (m) => { results.failures.push(m); };
const ok = (m) => { results.checks.push(m); };


// 文単位の検査（。で分ける）。未確認の対応範囲・見積形式の語を含む文に、ヘッジが無ければ、その文を返す。
// ヘッジの語は、絶対の言い回し・速さの約束・内訳／お渡しの約束を免除しない（これらはヘッジがあっても失敗）
const CLAIM_RES = [/小さな修繕/, /小修繕/, /[1１一]か所/, /水まわり|水回り/, /電気/, /照明/, /清掃/, /クリーニング/, /屋根/, /見積.*(?:分け|内訳|区分)|(?:分け|内訳|区分).*見積/];
const HEDGE_RE = /対応可否|確認のうえ|ご相談ください/;
const ABSOLUTE_RE = /必ず|確実に|絶対|どこでも|どこへでも|いつでも/;
const SPEED_RE = /当日|翌日|翌週|即|すぐに伺|最短|\d+日以内/;
const DELIVERABLE_RE = /内訳|お渡し/;
export function unhedgedClaims(text) {
  return String(text).split('。').map((x) => x.trim()).filter(Boolean).filter((x) =>
    ABSOLUTE_RE.test(x) || SPEED_RE.test(x) ||
    (DELIVERABLE_RE.test(x) && !/施工パートナー/.test(x)) ||
    (CLAIM_RES.some((r) => r.test(x)) && !HEDGE_RE.test(x)));
}
// 自己検査：ヘッジ語があっても、絶対・速さ・内訳／お渡しの約束は失敗する。条件つきの普通の文は通る
for (const [s, want] of [
  ['小さな修繕でも、確認のうえ必ず対応します', true], ['屋根の補修も対応可否を確認のうえ、すぐに伺います', true], ['確認のうえ、愛媛県のどこへでも伺います', true], ['ご相談ください。いつでもお電話を', true], ['対応可否を確認のうえ、確実に回答します', true],
  ['対応可否を確認のうえ、当日中に回答します', true], ['ご相談ください。翌日にご連絡します', true], ['確認のうえ、翌週には伺えます', true], ['最短で対応します', true], ['確認のうえ3日以内に回答します', true],
  ['施工前の写真と工事内容の内訳をお渡しします', true], ['内訳のご案内の方法は調整します', true], ['写真をお渡しします', true],
  ['施工パートナーと確認のうえ、施工前の写真と工事内容の内訳をお渡しします', false], ['内訳つきの見積は、施工パートナーが確認のうえ提出します', false], ['屋根の補修は対応可否を確認のうえご案内します', false], ['まずはご相談ください', false]
]) if (unhedgedClaims(s).length > 0 !== want) { fail(`unhedgedClaims self-test: ${s} → ${!want}`); }


/* ---------- 営業条件・受付エリアの文言検査（2026-12-13 オーナー決定） ----------
   dist/ の全 HTML・JS・XML（本文・meta・OGP・JSON-LD・属性を含む生のテキスト）を対象にする。
   1) 未確認の営業条件（無料・小修繕・1案件から）と、松山周辺に限る受付エリアの言い方は、どこにも出してはならない。
   2) 全ページが、愛媛県全域の法人・事業者様からの相談受付の文言を、同じ言い回しで載せていること（フッターで全ページに載る）。
   許可リスト（例外）は理由を必ず書く。理由なしの例外は追加しない。 */
const DIST_DIR = new URL('../dist/', import.meta.url).pathname;
const walk = (d) => readdirSync(d).flatMap((f) => { const q = d + f; return statSync(q).isDirectory() ? walk(q + '/') : [q]; });
const BANNED = [
  ['無料', /無料/],
  ['小修繕', /小修繕/],
  ['1案件から', /[1１一]案件から|[1１]件から|[1１]物件から/],
  ['松山周辺（受付エリアの限定）', /松山周辺|松山市[・、]?近郊|松山・近郊|松山市近郊|松山市を中心|ほか近郊|松山市・松前町・伊予市・東温市・砥部町/],
];
// 受付エリアの正本。build.mjs の AREA_STATEMENT と同じ文言でなければならない（ここは build.mjs を読み込まず、別に持つ）
const AREA_STATEMENT = '愛媛県全域の法人・事業者様からのご相談を受け付けます。対応できるかは、所在地・工事内容・時期を伺ったうえでお返事します。';
// 許可リスト：パス → 理由
const AREA_ALLOW = {
  'contact/index.html': '旧URLからの転送ページ（noindex）。本文を持たず、表示せずに /repair/ へ即時転送する',
  'kanri/index.html': '旧URLからの転送ページ（noindex）。本文を持たず、表示せずに /repair/kanri/ へ即時転送する',
  'kaitori/index.html': '旧URLからの転送ページ（noindex）。本文を持たず、表示せずに /repair/kaitori/ へ即時転送する',
  'shop/index.html': '旧URLからの転送ページ（noindex）。本文を持たず、表示せずに /repair/shop/ へ即時転送する',
};
// meta description に「愛媛県全域」が必要なページ（補助ページ credits・privacy・404 は、サービスの案内ではないため対象外）
const AREA_META_PAGES = ['index.html', 'repair/index.html', 'repair/kanri/index.html', 'repair/kaitori/index.html', 'repair/shop/index.html', 'sale-support/index.html', 'partner/index.html'];
const flat = (h) => h.replace(/<[^>]+>/g, '').replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/\s+/g, '');
const SELF = [['無料', '相談無料', true], ['小修繕', '小修繕の手配', true], ['1案件から', '1案件から', true], ['松山周辺（受付エリアの限定）', '松山周辺の事業者様向け', true], ['松山周辺（受付エリアの限定）', '松山市・近郊で募集', true], ['松山周辺（受付エリアの限定）', '松山市・伊予市・東温市（愛媛県全域のうち）', false], ['無料', '愛媛県全域の法人・事業者様', false]];
for (const [name, sample, want] of SELF) if (BANNED.find(([n]) => n === name)[1].test(sample) !== want) fail(`banned-term self-test: ${name} / ${sample}`);
{
  const files = walk(DIST_DIR).filter((f) => /\.(html|js|xml)$/.test(f));
  const bannedHits = {};
  let areaOk = 0, areaAllowed = 0, metaOk = 0;
  for (const f of files) {
    const rel = f.slice(DIST_DIR.length);
    const raw = readFileSync(f, 'utf8');
    for (const [name, re] of BANNED) { const m = raw.match(re); if (m) { (bannedHits[name] ||= []).push(`${rel} 「${m[0]}」`); } }
    if (!rel.endsWith('.html')) continue;
    if (AREA_ALLOW[rel]) { areaAllowed++; continue; }
    const foot = (raw.match(/<footer[\s\S]*?<\/footer>/) || [''])[0];
    if (!flat(foot).includes(AREA_STATEMENT)) fail(`${rel}: フッターに受付エリアの正本文言がありません`); else areaOk++;
    const desc = (raw.match(/<meta name="description" content="([^"]*)"/) || [])[1] || '';
    if (AREA_META_PAGES.includes(rel)) {
      if (!desc.includes('愛媛県全域')) fail(`${rel}: meta description に「愛媛県全域」がありません`); else metaOk++;
      if (!(raw.match(/<meta property="og:description" content="([^"]*)"/) || [])[1]?.includes('愛媛県全域')) fail(`${rel}: og:description に「愛媛県全域」がありません`);
    }
    // 受付エリアを「どこでも対応できる」と読める言い方は不可（案件ごとの判断であることが前提）
    if (/(愛媛県全域|県内全域|県内どこ)[^。]{0,12}(対応可能|対応いたします|対応します|お伺いします|伺います)/.test(flat(raw))) fail(`${rel}: 愛媛県全域で対応できると読める言い方があります`);
  }
  for (const [name, hits] of Object.entries(bannedHits)) fail(`禁止表現「${name}」が dist/ に残っています: ${hits.slice(0, 6).join(' / ')}${hits.length > 6 ? ` ほか${hits.length - 6}件` : ''}`);
  // 構造化データ：対応エリアは「愛媛県」（県全体）で、市町の限定や無料などの語を含まないこと
  const ld = [...readFileSync(DIST_DIR + 'repair/index.html', 'utf8').matchAll(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/g)].map((m) => JSON.parse(m[1]));
  const svc = ld.flatMap((g) => g['@graph'] || []).find((n) => n['@type'] === 'Service');
  if (!svc) fail('JSON-LD: Service がありません');
  else {
    if (!svc.areaServed || svc.areaServed.name !== '愛媛県') fail('JSON-LD: areaServed が「愛媛県」（県全体）ではありません: ' + JSON.stringify(svc.areaServed));
    if (!String(svc.description || '').includes(AREA_STATEMENT)) fail('JSON-LD: Service.description に受付エリアの正本文言がありません');
  }
  ok(`copy gate: ${files.length} files scanned, banned terms 0 hits (${BANNED.map(([n]) => n).join(' / ')}); area statement on ${areaOk} pages (+${areaAllowed} allowlisted redirects), area meta on ${metaOk} pages, JSON-LD areaServed checked`);
}

const browser = await chromium.launch();
const linkSet = new Set();

for (const w of widths) {
  const ctx = await browser.newContext({ viewport: { width: w, height: w < 768 ? 844 : 900 }, deviceScaleFactor: 1 });
  await routeFonts(ctx);
  for (const r of routes) {
    if (SUB_ONLY(r) && w !== 390 && w !== 1440) continue;
    const page = await ctx.newPage();
    const errors = [];
    page.on('console', (m) => { if (m.type() === 'error') errors.push(m.text()); });
    page.on('pageerror', (e) => errors.push(String(e)));
    page.on('requestfailed', (req) => { if (!/fonts\.g/.test(req.url())) errors.push('requestfailed ' + req.url()); });
    const res = await page.goto(BASE + r, { waitUntil: 'networkidle' });
    if (res.status() !== 200) fail(`${r || '/'} @${w}: status ${res.status()}`);
    await page.evaluate(() => document.fonts.ready);
    const m = await page.evaluate(async () => {
      const de = document.documentElement;
      const over = [];
      document.querySelectorAll('body *').forEach((el) => {
        const rc = el.getBoundingClientRect();
        if (rc.width && (rc.right > de.clientWidth + 1 || rc.left < -1) && getComputedStyle(el).position !== 'fixed' && !el.closest('.gnav') && !el.closest('.skip')) over.push(el.tagName + '.' + el.className);
      });
      return {
        sw: de.scrollWidth, cw: de.clientWidth, over: over.slice(0, 5),
        imgsNoAlt: [...document.querySelectorAll('img:not([alt])')].length,
        svgNoLabel: [...document.querySelectorAll('svg[role="img"]')].filter((s) => !s.getAttribute('aria-labelledby') && !s.getAttribute('aria-label')).length,
        h1: document.querySelectorAll('h1').length,
        title: document.title, desc: document.querySelector('meta[name="description"]')?.content,
        og: document.querySelector('meta[property="og:image"]')?.content,
        icon: document.querySelector('link[rel="icon"]')?.href,
        links: [...document.querySelectorAll('a[href]')].map((a) => a.href),
        unlabeled: [...document.querySelectorAll('input:not([type=hidden]), select, textarea')].filter((el) => !(el.labels && el.labels.length) && !el.getAttribute('aria-labelledby') && !el.getAttribute('aria-label')).map((el) => el.name),
        smallTap: [...document.querySelectorAll('a.btn, button')].filter((el) => { const b = el.getBoundingClientRect(); return b.width && b.height < 40; }).length,
        narrowHeads: innerWidth < 768 ? [...document.querySelectorAll('h1, h2')].filter((h) => h.getBoundingClientRect().width && h.getBoundingClientRect().width < de.clientWidth * 0.7 && !h.closest('.cta__box, .rel')).map((h) => h.textContent.trim().slice(0, 12)) : [],
        orphanLines: [...document.querySelectorAll('h1, h2, h3, main p, main li, main dd, main th, main td, main small, main figcaption, .faq summary, .prep__list span, .facts__v')].filter((h) => h.offsetParent !== null).map((h) => {
          const counts = [];
          const walker = document.createTreeWalker(h, NodeFilter.SHOW_TEXT);
          let node;
          while ((node = walker.nextNode())) {
            // 同じブロックの文字だけを数える（子ブロックの文字は別に評価する）
            if (node.parentElement !== h && !node.parentElement.matches('a, .nw, .mark, strong, em, small')) continue;
            if (node.parentElement !== h && node.parentElement.matches('small') && getComputedStyle(node.parentElement).display === 'block') continue;
            for (let i = 0; i < node.length; i++) {
              if (/\s/.test(node.data[i])) continue;
              const r = document.createRange(); r.setStart(node, i); r.setEnd(node, i + 1);
              const rect = r.getClientRects()[0];
              if (!rect) continue;
              const top = Math.round(rect.top);
              const line = counts.find((c) => Math.abs(c.top - top) < 6);
              if (line) line.n++; else counts.push({ top, n: 1 });
            }
          }
          counts.sort((x, y) => x.top - y.top);
          return counts.length > 1 && counts.some((c, i) => c.n <= (i === counts.length - 1 ? 2 : 1)) ? h.textContent.trim().slice(0, 14) : null;
        }).filter(Boolean),
        areaStrongLines: [...document.querySelectorAll('.area__table td strong')].map((el) => Math.round(el.getBoundingClientRect().height / ((v) => Number.isFinite(v) ? v : parseFloat(getComputedStyle(el).fontSize) * 1.5)(parseFloat(getComputedStyle(el).lineHeight)))).filter((n) => n > 2).length,
        stickyCovers: await (async () => {
          const bar = document.querySelector('.mobile-cta');
          if (!bar || getComputedStyle(bar).display === 'none') return false;
          window.scrollTo({ top: document.documentElement.scrollHeight, behavior: 'instant' });
          await new Promise((r) => setTimeout(r, 120));
          const last = document.querySelector('.site-footer__note');
          const covers = !bar.classList.contains('is-hidden') && last.getBoundingClientRect().bottom > bar.getBoundingClientRect().top + 1;
          window.scrollTo({ top: 0, behavior: 'instant' });
          return covers;
        })(),
        placeholderText: /(lorem|ipsum|ダミー|TODO|XXX|000-0000|○○)/i.test(document.body.innerText),
      };
    });
    if (m.sw > m.cw) fail(`${r || '/'} @${w}: horizontal scroll ${m.sw}>${m.cw} ${m.over.join(',')}`);
    else ok(`${r || '/'} @${w}: no horizontal overflow`);
    if (m.over.length) fail(`${r || '/'} @${w}: elements outside viewport ${m.over.join(',')}`);
    if (m.imgsNoAlt || m.svgNoLabel) fail(`${r || '/'}: missing alt/labels`);
    if (m.h1 !== 1) fail(`${r || '/'}: h1 count ${m.h1}`);
    if (!m.title || !m.desc || !m.og || !m.icon) fail(`${r || '/'}: meta missing`);
    if (m.unlabeled.length) fail(`${r || '/'}: unlabeled inputs ${m.unlabeled}`);
    if (m.smallTap) fail(`${r || '/'} @${w}: ${m.smallTap} tap targets < 40px`);
    if (m.narrowHeads.length) fail(`${r || '/'} @${w}: headings squeezed ${m.narrowHeads.join(',')}`);
    if (m.orphanLines.length) fail(`${r || '/'} @${w}: last line with <=2 chars: ${m.orphanLines.join(' / ')}`);
    if (m.areaStrongLines) fail(`${r || '/'} @${w}: area table place list wraps over 2 lines`);
    if (m.stickyCovers) fail(`${r || '/'} @${w}: sticky CTA covers the end of the page`);
    if (m.placeholderText) fail(`${r || '/'}: placeholder-like text found`);
    if (errors.length) fail(`${r || '/'} @${w}: console errors ${errors.join(' | ')}`);
    m.links.forEach((l) => linkSet.add(l.split('#')[0]));

    const kind = w === 1440 ? 'desktop' : w === 390 ? 'mobile' : null;
    if (WRITE && kind && shots[r]?.includes(kind)) {
      const name = (r.replace(/\/$/, '').replace(/\//g, '-') || 'top') + '-' + kind + '.png';
      await page.screenshot({ path: SHOT_DIR + name, fullPage: true });
    }
    await page.close();
  }
  await ctx.close();
}

// internal links
const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, reducedMotion: 'reduce' });
await routeFonts(ctx);
const req = ctx.request;
for (const l of linkSet) {
  if (!l.startsWith(BASE.replace(/\/$/, ''))) continue;
  const r = await req.get(l);
  if (r.status() !== 200) fail(`broken link ${l} -> ${r.status()}`);
}
ok(`internal links checked: ${[...linkSet].filter((l) => l.startsWith(BASE.replace(/\/$/, ''))).length}`);
for (const p of ['sitemap.xml', 'robots.txt', 'assets/og.png', 'assets/og-repair.png', 'assets/og-sale.png', 'assets/favicon.svg', 'assets/apple-touch-icon.png']) {
  const r = await req.get(BASE + p);
  if (r.status() !== 200) fail(`${p} -> ${r.status()}`); else ok(`${p} 200`);
}
const nf = await req.get(BASE + 'no-such-page/');
if (nf.status() !== 404) fail(`404 status ${nf.status()}`); else ok('404 returns 404');
const nfBody = await nf.text();
{
  const pr = await ctx.newPage();
  await pr.goto(SALE + '#flow', { waitUntil: 'networkidle' });
  await pr.waitForTimeout(300);
  await pr.mouse.wheel(0, 2500); await pr.waitForTimeout(400);
  const y1 = await pr.evaluate(() => scrollY);
  await pr.reload({ waitUntil: 'networkidle' }); await pr.waitForTimeout(600);
  const y2 = await pr.evaluate(() => scrollY);
  await pr.close();
  if (Math.abs(y2 - y1) > 40) fail(`reload with #hash jumps: ${y1} -> ${y2}`); else ok('reload keeps scroll position with #hash');
}
if (/href="#(?!main")/.test(nfBody)) fail('404 has in-page anchors that do not exist there'); else ok('404 links are all absolute');
if (!nfBody.includes('お探しのページが見つかりませんでした')) fail('404 body');

// mobile nav + form behaviour
const page = await ctx.newPage();
const errs = [];
page.on('pageerror', (e) => errs.push(String(e)));
await page.goto(SALE, { waitUntil: 'networkidle' });
await page.click('.menu-btn');
if (!(await page.isVisible('#gnav'))) fail('mobile nav does not open'); else ok('mobile nav opens');
if ((await page.getAttribute('.menu-btn', 'aria-expanded')) !== 'true') fail('aria-expanded not updated');
await page.keyboard.press('Escape');
if (await page.isVisible('#gnav')) fail('mobile nav does not close with Escape'); else ok('mobile nav closes with Escape');
await page.click('.menu-btn');
await page.click('#gnav a[href$="#faq"]');
await page.waitForTimeout(500);
const navOk = await page.evaluate(() => location.hash === '#faq' && !document.getElementById('gnav').classList.contains('is-open') && Math.abs(document.getElementById('faq').getBoundingClientRect().top) < 140);
if (!navOk) fail('mobile nav anchor link'); else ok('mobile nav anchor jumps to section and closes menu');

{ const robots = await (await req.get(BASE + 'robots.txt')).text(); if (!/Disallow: \//.test(robots)) fail('demo robots.txt should disallow'); else ok('demo robots.txt disallows indexing'); }

// ---- 旧URLは新しいページへ転送される（旧トップのページ内リンクは売却前おまかせデスクへ） ----
for (const [from, to] of [['kanri/', 'repair/kanri/'], ['kaitori/', 'repair/kaitori/'], ['shop/', 'repair/shop/'], ['contact/', 'repair/#form'], ['kanri/?utm_source=qa&offer=feasibility', 'repair/kanri/?utm_source=qa&offer=feasibility'], ['contact/?type=kanri', 'repair/?seg=kanri#form'], ['#form', 'sale-support/#form']]) {
  const p2 = await ctx.newPage();
  await p2.goto(BASE + from, { waitUntil: 'networkidle' });
  const u = new URL(p2.url());
  if (u.pathname + u.search + u.hash !== new URL(BASE + to).pathname + new URL(BASE + to).search + new URL(BASE + to).hash) fail(`redirect ${from} -> ${p2.url()}`); else ok(`old URL ${from || '/'} -> ${to}`);
  await p2.close();
}
// ---- 分岐ページ：2つのサイトへのリンク ----
{
  const p2 = await ctx.newPage();
  await p2.goto(BASE, { waitUntil: 'networkidle' });
  const hub = await p2.evaluate(() => [...document.querySelectorAll('main a.hub-card')].map((a) => new URL(a.href).pathname));
  const want = [new URL(REPAIR).pathname, new URL(SALE).pathname];
  if (want.some((w) => !hub.includes(w)) || (await p2.locator('main form').count())) fail('hub links: ' + hub); else ok('hub page links to /repair/ and /sale-support/ (no form on the hub)');
  await p2.close();
}

// ---- 文言：2サイトそれぞれのヒーローと立ち位置、根拠のない表現・架空情報がないこと ----
const COPY = {
  repair: { url: REPAIR, h1: 'いまの施工会社はそのままで。', cta: '具体的な案件を相談する', minCtas: 5,
    must: ['愛媛県の法人・事業者様向け', '建物修繕の相談窓口', '修繕案件を相談する', 'ご相談の流れ', 'もう一つの修繕相談窓口', '普段の工事は、いつもの施工会社へ。', '手が回らない時だけ、愛媛修繕デスクへ。', '御社のお取引先への営業', '必要な許可・資格を有する', '写真で対応可否を確認', '案件を送った後に', '見積提出予定のご案内', '管理会社様', '買取再販事業者様', '店舗・施設運営者様', AREA_STATEMENT],
    mustNot: ['残置物', '草刈り', '第二施工店', '施工窓口', 'ハウスクリーニング', '水栓', '換気扇', '小修繕も', '1件から', '写真で見積', '繁忙期も'] },
  sale: { url: SALE, h1: '売却前の現地対応を、外注でご相談いただけます。', cta: '具体的な案件を相談する', minCtas: 6,
    must: ['不動産会社向け｜売却前の現地対応・物件整備窓口', '具体的な案件を相談する', '写真で対応可否を確認', '案件を送った後に', '見積提出予定のご案内', AREA_STATEMENT, '既存業者との併用OK', '物件の所在地・写真・希望時期', '現地確認・状況整理', '完了確認', '写真報告', '書式サンプル｜実案件ではありません', 'いつもの業者は、そのままで大丈夫です。', '第二の手配先', '既存業者の置き換えではありません', 'ご相談例', '必要な許可を有する事業者'],
    mustNot: ['第二施工店'] },
};
for (const [key, c] of Object.entries(COPY)) {
  await page.goto(c.url, { waitUntil: 'networkidle' });
  // 表示幅で隠す区切り記号（｜）なども含めて判定するため、本文テキスト（textContent）を使う
  const text = await page.evaluate(() => document.body.textContent.replace(/\s+/g, ' '));
  const banned = ['地域最安', '最安', 'どんな工事でも', '何でもできます', '安心施工', '自社職人', '自社施工します', 'ご自宅の修繕でお困り', '施工実績', 'お客様の声', '24時間', '即日対応', '満足度', '000-0000'];
  const hits = banned.filter((w) => text.includes(w));
  if (hits.length) fail(`${key}: banned wording: ` + hits.join(',')); else ok(`${key}: no banned / unsupported wording`);
  const h1 = (await page.textContent('h1')).replace(/\s/g, '');
  const heroCta = (await page.textContent('.hero a[data-track="hero_cta_click"]')).trim();
  if (h1 !== c.h1 || heroCta !== c.cta) fail(`${key}: hero ${h1} / ${heroCta}`); else ok(`${key}: hero H1 and CTA "${c.cta}"`);
  const miss = c.must.filter((w) => !text.includes(w));
  const wrong = c.mustNot.filter((w) => text.includes(w));
  if (miss.length || wrong.length) fail(`${key}: copy missing ${miss.join(',')} / should not appear ${wrong.join(',')}`); else ok(`${key}: positioning copy present, other service's wording absent`);
  const ctas = await page.locator('main a[href$="#form"], .site-footer__cta a[href$="#form"]').count();
  if (ctas < c.minCtas) fail(`${key}: CTA count to #form ${ctas}`); else ok(`${key}: CTAs to the form: ${ctas}`);
  if (await page.locator('a[href^="tel:"]').count()) fail(`${key}: phone link shown without a configured number`); else ok(`${key}: no phone CTA while phone is not configured`);
}
// 受付エリア：フォームの市町村の選択肢は愛媛県の全20市町＋「その他（愛媛県内）」。協力事業者の対応エリアも同じ
{
  const MUNIS = ['松山市', '今治市', '新居浜市', '西条市', '四国中央市', '上島町', '伊予市', '東温市', '久万高原町', '松前町', '砥部町', '宇和島市', '八幡浜市', '大洲市', '西予市', '内子町', '伊方町', '松野町', '鬼北町', '愛南町', 'その他（愛媛県内）'];
  for (const [label, url, sel] of [['repair', REPAIR, '#area option:not([value=""])'], ['sale', SALE, '#area option:not([value=""])'], ['partner', BASE + 'partner/', 'input[name="p_area"]']]) {
    await page.goto(url, { waitUntil: 'networkidle' });
    const vals = await page.$$eval(sel, (els) => els.map((e) => e.value || e.textContent));
    const missing = MUNIS.filter((m) => !vals.includes(m));
    const extra = vals.filter((v) => !MUNIS.includes(v));
    if (missing.length || extra.length) fail(`${label}: area choices missing ${missing} / unexpected ${extra}`); else ok(`${label}: area choices cover all 20 Ehime municipalities + その他（愛媛県内）`);
  }
}
// 未確認の約束が、愛媛修繕デスクの全ページ（トップ・分岐3ページ）に残っていないこと
for (const sub of ['', 'kanri/', 'kaitori/', 'shop/']) {
  await page.goto(REPAIR + sub, { waitUntil: 'networkidle' });
  const t = await page.evaluate(() => document.body.textContent.replace(/\s+/g, ' '));
  const hit = ['小修繕も', '1件から', '写真で見積', '繁忙期も', '小修繕', '写真見積', '全域対応可能', '全域が対象'].filter((w) => t.includes(w));
  if (hit.length) fail(`repair/${sub}: unconfirmed claim wording: ` + hit.join(',')); else ok(`repair/${sub}: no unconfirmed-claim wording`);
  // 言い換えにも効く、文単位の確認：未確認の対応範囲・見積の形式に当たる語が、ヘッジ（対応可否・確認のうえ・ご相談ください）の無い文にあれば失敗
  const sentHits = unhedgedClaims(t);
  if (sentHits.length) fail(`repair/${sub}: unhedged claim sentence: ` + sentHits.join(' / ')); else ok(`repair/${sub}: every scope/quote claim sentence carries a hedge`);
}

// ---- 案件相談フォーム（デモモード）：3ステップ・入力チェック・写真・下書き・計測 ----
const events = [];
await page.exposeFunction('__qaEvent', (n) => events.push(n));
await page.addInitScript(() => document.addEventListener('osd:track', (e) => window.__qaEvent(e.detail.name + '|' + e.detail.params.site_type)));
await page.goto(SALE, { waitUntil: 'networkidle' });
await page.evaluate(() => { try { localStorage.clear(); } catch (e) {} });
await page.reload({ waitUntil: 'networkidle' });
await page.click('.hero a[href="#form"]');
await page.waitForTimeout(400);
const formTop = await page.evaluate(() => document.getElementById('form').getBoundingClientRect().top);
if (Math.abs(formTop) > 120) fail('hero CTA does not scroll to form: ' + formTop); else ok('hero CTA scrolls to the form');
const stickyHidden = await page.evaluate(() => document.querySelector('.mobile-cta').classList.contains('is-hidden'));
if (!stickyHidden) fail('sticky CTA still shown over the form'); else ok('sticky CTA hides while the form is on screen');
await page.click('[data-next="2"]');
if (!(await page.isVisible('[data-step="1"]')) || !(await page.textContent('#services-err'))) fail('step 1 not validated'); else ok('step 1 requires a service, error under field');
await page.locator('label.choice:has(input[value="残置物・片付け"])').click();
await page.locator('label.choice:has(input[value="草刈り・外回り"])').click();
if (await page.textContent('#services-err')) fail('service error not cleared');
// お客様の種別：必須（未選択のままでは進めない）。個人（直接）を選ぶと注記が出る（送信は止めない）。法人を選ぶと注記は消える
await page.click('[data-next="2"]');
if (!(await page.isVisible('[data-step="1"]')) || !(await page.textContent('[id="お客様の種別-err"]'))) fail('お客様の種別 is not required on step 1'); else ok('step 1 requires お客様の種別');
{
  const vals = await page.$$eval('input[name="お客様の種別"]', (els) => els.map((e) => e.value));
  if (vals.join() !== '法人,法人経由の個人物件,個人') fail('お客様の種別 values: ' + vals.join()); else ok('お客様の種別 options: 法人 / 法人経由の個人物件 / 個人');
  if (await page.isVisible('#ctype-note')) fail('individual note visible before choosing 個人');
  await page.locator('label.choice:has(input[name="お客様の種別"][value="個人"])').click();
  const noteTxt = (await page.isVisible('#ctype-note')) ? await page.textContent('#ctype-note') : '';
  if (!/直接のご相談はお受けしていません/.test(noteTxt) || !/法人を通じて/.test(noteTxt)) fail('individual note not shown for 個人: ' + noteTxt); else ok('choosing 個人 shows the "not accepted directly / go through a company" note');
  await page.locator('label.choice:has(input[name="お客様の種別"][value="法人"])').click();
  if (await page.isVisible('#ctype-note')) fail('individual note still visible for 法人'); else ok('note hidden again for 法人');
}
await page.click('[data-next="2"]');
if (!(await page.isVisible('[data-step="2"]'))) fail('did not move to step 2'); else ok('moves to step 2 on the same page');
const realJpg = (await import('node:fs')).readFileSync(new URL('../src/assets/photos/akiya_kitchen-l.jpg', import.meta.url));
await page.setInputFiles('#photos', [1, 2, 3, 4, 5, 6].map((i) => ({ name: `p${i}.jpg`, mimeType: 'image/jpeg', buffer: realJpg })).concat([{ name: 'doc.pdf', mimeType: 'application/pdf', buffer: Buffer.from('x') }]));
await page.waitForFunction(() => document.querySelectorAll('.js-thumbs li').length === 6, null, { timeout: 8000 }).catch(() => {});
const nThumb = await page.locator('.js-thumbs li img').count();
if (nThumb !== 6) fail('photo previews ' + nThumb); else ok('6 photos previewed (multi-select), non-photo rejected');
await page.setInputFiles('#photos', [7, 8, 9, 10, 11].map((i) => ({ name: `q${i}.jpg`, mimeType: 'image/jpeg', buffer: realJpg })));
await page.waitForTimeout(1500);
const nThumb2 = await page.locator('.js-thumbs li').count();
const capMsg = await page.textContent('#photos-err');
if (nThumb2 !== 10 || !/上限/.test(capMsg)) fail(`photo cap: ${nThumb2} ${capMsg}`); else ok('photo cap of 10 enforced with message');
await page.click('[data-next="3"]');
if (!(await page.textContent('#area-err'))) fail('area required not enforced'); else ok('step 2 requires area');
await page.selectOption('#area', '松山市');
await page.locator('label.choice:has(input[name="ptype"][value="戸建"])').click();
await page.click('[data-next="3"]');
await page.fill('#company', 'テスト不動産');
// 途中で再読み込みしても入力が残る
await page.reload({ waitUntil: 'networkidle' });
const restored = await page.evaluate(() => ({ step: [...document.querySelectorAll('.cstep')].find((f) => !f.hidden)?.dataset.step, company: document.getElementById('company').value, svc: [...document.querySelectorAll('[name=services]:checked')].map((x) => x.value).join(','), area: document.getElementById('area').value, note: !document.getElementById('draft-note').hidden }));
if (restored.step !== '3' || restored.company !== 'テスト不動産' || restored.svc !== '残置物・片付け,草刈り・外回り' || restored.area !== '松山市' || !restored.note) fail('draft not restored: ' + JSON.stringify(restored)); else ok('draft restored after reload (step, text, checkboxes, select)');
await page.fill('#name', '山田');
await page.click('#case-form button[type="submit"]');
if (!/どちらか/.test(await page.textContent('#contact-err'))) fail('tel-or-email rule not enforced'); else ok('either phone or email is required');
await page.fill('#email', 'bad');
await page.click('#case-form button[type="submit"]');
if (!/形式/.test(await page.textContent('#contact-err'))) fail('email format'); else ok('email format checked');
await page.fill('#email', 'info@example.co.jp');
await page.click('#case-form button[type="submit"]');
await page.waitForTimeout(300);
const demo = await page.evaluate(() => ({ shown: !document.getElementById('case-done').hidden, id: document.getElementById('case-id').textContent, text: document.getElementById('case-text').textContent, stepper: document.querySelector('.stepper').offsetParent !== null }));
if (!demo.shown || !/^MAT-\d{8}-001$/.test(demo.id) || !/デモ|送信されていません/.test(demo.text) || demo.stepper) fail('demo done panel: ' + JSON.stringify(demo)); else ok('demo mode: honest not-sent message with case number format example');
for (const ev of ['hero_cta_click', 'form_start', 'service_select', 'photo_upload', 'form_submit']) {
  if (!events.includes(ev + '|sale_support')) fail('event not fired: ' + ev + ' ' + events.join(',')); else ok('event fired with site_type=sale_support: ' + ev);
}
{
  const p3 = await ctx.newPage();
  const ev2 = [];
  await p3.exposeFunction('__qaEvent', (n) => ev2.push(n));
  await p3.addInitScript(() => document.addEventListener('osd:track', (e) => window.__qaEvent(e.detail.name)));
  await p3.goto(SALE, { waitUntil: 'networkidle' });
  await p3.click('.mobile-cta a[href$="#form"]');
  if (!ev2.includes('sticky_cta_click')) fail('sticky_cta_click not fired'); else ok('event fired: sticky_cta_click');
  await p3.close();
}

// ---- 本番接続（送信先を差し替え）：保存先へ届く内容・案件番号・失敗時の扱い ----
// site: 'sale'（売却前おまかせデスク）または 'repair'（愛媛修繕デスク）。どちらも同じフォームのエンジンと送信先を使う
// 「お客様の種別」（必須）。送信テストでは、売却前＝法人、愛媛修繕＝法人経由の個人物件を選ぶ。QA_CTYPE_OVERRIDE で上書きできる
let QA_CTYPE_OVERRIDE = null;
async function caseSend(handler, site = 'sale', e2e = false) {
  const p2 = await ctx.newPage();
  await p2.addInitScript((u) => { window.EHIME_FORM_ENDPOINT = u; try { localStorage.clear(); } catch (e) {} }, BASE + '__qa_endpoint');
  const bodies = [];
  const evs = [];
  await p2.exposeFunction('__qaEv', (n) => evs.push(n));
  await p2.addInitScript(() => document.addEventListener('osd:track', (e) => window.__qaEv(e.detail.name + '|' + e.detail.params.site_type)));
  await p2.route('**/__qa_endpoint', async (route) => { bodies.push(route.request().postData() || ''); await handler(route); });
  if (site === 'sale') {
    await p2.goto(SALE + '?utm_source=qa&utm_campaign=sales-test' + (e2e !== false ? '&e2e=' + (e2e === true ? '1' : e2e) : ''), { waitUntil: 'networkidle' });
    await p2.click('.hero a[data-track="hero_cta_click"]');
    await p2.locator(`label.choice:has(input[name="お客様の種別"][value="${QA_CTYPE_OVERRIDE || '法人'}"])`).click();
    await p2.locator('label.choice:has(input[name="status"][value="媒介中"])').click();
    await p2.locator('label.choice:has(input[value="空室清掃"])').click();
    await p2.locator('label.choice:has(input[value="草刈り・外回り"])').click();
    await p2.locator('label.choice:has(input[name="timing"][value="急ぎ"])').click();
    await p2.fill('#note', '内覧前に清掃したい');
  } else {
    await p2.goto(REPAIR + 'kanri/?offer=second', { waitUntil: 'networkidle' });
    await p2.click('.phero a.btn--primary');
    await p2.waitForLoadState('networkidle');
    await p2.click('.hero a[data-track="hero_cta_click"]');
    await p2.click('.hero a[data-intent="feasibility"]');
    await p2.locator(`label.choice:has(input[name="お客様の種別"][value="${QA_CTYPE_OVERRIDE || '法人経由の個人物件'}"])`).click();
    await p2.locator('label.choice:has(input[value="建具・設備まわり"])').click();
    await p2.locator('label.choice:has(input[name="reason"][value="繁忙で手が回らない"])').click();
    await p2.locator('label.choice:has(input[name="urgency"][value="早めに対応したい"])').click();
    await p2.fill('#note', '退去後のドア調整');
  }
  await p2.click('[data-next="2"]');
  await p2.setInputFiles('#photos', [1, 2].map((i) => ({ name: `room${i}.jpg`, mimeType: 'image/jpeg', buffer: realJpg })));
  await p2.waitForFunction(() => document.querySelectorAll('.js-thumbs li').length === 2, null, { timeout: 8000 }).catch(() => {});
  await p2.selectOption('#area', '伊予市');
  await p2.fill('#address', '伊予市米湊');
  await p2.click('[data-next="3"]');
  await p2.fill('#company', site === 'sale' ? '伊予不動産' : '伊予管理'); await p2.fill('#name', '佐藤'); await p2.fill('#tel', '（089）912−3456');
  const btn = p2.locator('#case-form button[type="submit"]');
  await btn.click(); await btn.click({ force: true }).catch(() => {});
  await p2.waitForTimeout(900);
  const e2eNotice = await p2.evaluate(() => { const n = document.querySelector('.e2e-note'); const b = document.querySelector('#case-form button[type="submit"]'); return n ? n.textContent + '|' + (n.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING ? 'before-submit' : 'after') : ''; });
  const out = await p2.evaluate((line) => ({ doneText: document.getElementById('case-text').textContent, done: !document.getElementById('case-done').hidden, id: document.getElementById('case-id').textContent, err: document.querySelector('[data-status-for="case-form"]').hidden ? '' : document.querySelector('[data-status-for="case-form"]').textContent, draft: (() => { try { return localStorage.getItem('osd-case-draft-v1-' + line); } catch (e) { return 'x'; } })(), thumbs: document.querySelectorAll('.js-thumbs li').length, disabled: document.querySelector('#case-form button[type="submit"]').disabled }), site === 'sale' ? 'sale_support' : 'repair_desk');
  out.url = p2.url();
  await p2.close();
  out.e2eNotice = e2eNotice;
  return { out, bodies, evs };
}
const live = await caseSend((route) => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ ok: true, caseId: 'MAT-20261005-007' }) }));
if (live.bodies.length !== 1) fail('live send count ' + live.bodies.length); else ok('one request per submit (double submit guarded)');
{
  let j0 = {}; try { j0 = JSON.parse(live.bodies[0] || '{}'); } catch (e) { /* 下で失敗 */ }
  if (j0['お客様の種別'] !== '法人') fail('sale payload お客様の種別: ' + j0['お客様の種別']); else ok('sale payload carries お客様の種別=法人');
  QA_CTYPE_OVERRIDE = '個人';
  const ind = await caseSend((route) => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ ok: true, caseId: 'MAT-20261005-008' }) }), 'sale');
  const jr = await caseSend((route) => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ ok: true, caseId: 'MAT-20261005-009' }) }), 'repair');
  QA_CTYPE_OVERRIDE = null;
  const ji = JSON.parse(ind.bodies[0] || '{}');
  if (ji['お客様の種別'] !== '個人' || !ind.out.done) fail('個人（直接）の送信が止まった、または種別が送られていない: ' + ji['お客様の種別'] + ' done=' + ind.out.done); else ok('個人（直接）でも送信でき、お客様の種別=個人 が送られる（台帳側で対象外）');
  if (/担当者から対応方法をご連絡します/.test(ind.out.doneText) || !/対象外/.test(ind.out.doneText)) fail('個人（直接）の完了文が連絡を約束している: ' + ind.out.doneText); else ok('個人（直接）の完了画面は、対象外と案内し、連絡を約束しない');
  const jj = JSON.parse(jr.bodies[0] || '{}');
  if (jj['お客様の種別'] !== '個人') fail('repair payload お客様の種別: ' + jj['お客様の種別']); else ok('repair payload carries お客様の種別');
  const viaCorp = await caseSend((route) => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ ok: true, caseId: 'MAT-20261005-010' }) }), 'repair');
  if (JSON.parse(viaCorp.bodies[0] || '{}')['お客様の種別'] !== '法人経由の個人物件') fail('repair payload default 法人経由の個人物件'); else ok('repair payload carries お客様の種別=法人経由の個人物件');
}
{
  let j = {};
  try { j = JSON.parse(live.bodies[0] || '{}'); } catch (e) { fail('payload is not JSON'); }
  const okPayload = j.formType === 'case' && j.business_line === 'sale_support' && j.intent === '見積の相談' && j.site_type === 'sale_support' && /utm_source=qa&utm_campaign=sales-test/.test(j.entry) && j.company === '伊予不動産' && j.name === '佐藤' && j.tel === '0899123456' && j.area === '伊予市' && j.address === '伊予市米湊' && j.status === '媒介中' && j.timing === '急ぎ' && j.note === '内覧前に清掃したい'
    && Array.isArray(j.services) && j.services.join() === '空室清掃,草刈り・外回り' && Array.isArray(j.photos) && j.photos.length === 2 && /^data:image\/jpeg;base64,/.test(j.photos[0].dataUrl) && !('website' in j);
  if (!okPayload) fail('payload content: ' + JSON.stringify({ ...j, photos: (j.photos || []).length })); else ok('sale payload: business_line=sale_support, entry (utm), all fields, services array, 2 compressed photos, normalized phone');
  const kb = Math.round((j.photos?.[0]?.dataUrl.length || 0) / 1024);
  if (kb > 900) fail('photo not compressed: ' + kb + 'KB'); else ok(`photo compressed before sending (~${kb}KB base64)`);
}
if (!live.out.done || live.out.id !== 'MAT-20261005-007') fail('case number not shown: ' + JSON.stringify(live.out)); else ok('case number from backend shown after submit');
if (live.out.draft) fail('draft not cleared after successful send'); else ok('draft cleared after successful send');
{
  // ?e2e=1 のときだけテスト送信モード（案内表示と payload.test=true）。通常の送信には test を付けない
  if ('test' in JSON.parse(live.bodies[0] || '{}') || live.out.e2eNotice) fail('normal visit shows e2e notice or sends test: ' + live.out.e2eNotice); else ok('e2e: normal visit has no test notice and payload has no test flag');
  const e2e = await caseSend((route) => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ ok: true, caseId: 'TEST-MAT-20261005-001' }) }), 'sale', true);
  const ej = JSON.parse(e2e.bodies[0] || '{}');
  if (ej.test !== true || ej.e2e_token !== '1' || !/^テスト送信モード/.test(e2e.out.e2eNotice) || !/before-submit$/.test(e2e.out.e2eNotice)) fail('e2e mode: ' + JSON.stringify({ t: ej.test, n: e2e.out.e2eNotice })); else ok('e2e: ?e2e=1 shows テスト送信モード notice above the submit button and sends test:true');
  const okFetch = (route) => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ ok: true, caseId: 'TEST-MAT-20261005-001' }) });
  const tk = await caseSend(okFetch, 'sale', 'qa-token-9Z');
  const tj = JSON.parse(tk.bodies[0] || '{}');
  if (tj.test !== true || tj.e2e_token !== 'qa-token-9Z' || !/^テスト送信モード/.test(tk.out.e2eNotice)) fail('e2e token: ' + JSON.stringify({ t: tj.test, k: tj.e2e_token })); else ok('e2e: ?e2e=<token> sends the token value as e2e_token (server decides whether it matches)');
  // N-02：トークンは表示中の URL から取り除く（他のパラメータは残す）。送る payload.page・流入元にも含めない
  if (/e2e=/.test(tk.out.url) || !/utm_source=qa&utm_campaign=sales-test/.test(tk.out.url)) fail('e2e token left in the visible URL (or other params lost): ' + tk.out.url); else ok('e2e: the token is stripped from the visible URL after load; other query params are kept');
  if (/e2e|qa-token-9Z/.test(tj.page || '') || /e2e|qa-token-9Z/.test(tj.entry || '') || /utm_source=qa&utm_campaign=sales-test/.test(tj.page || '') === false) fail('payload.page/entry include e2e: ' + tj.page + ' | ' + tj.entry); else ok('e2e: payload.page and entry do not contain the e2e token (the token is only sent as e2e_token)');
  const te = await caseSend(okFetch, 'sale', '');
  const tej = JSON.parse(te.bodies[0] || '{}');
  if ('test' in tej || 'e2e_token' in tej || te.out.e2eNotice) fail('empty ?e2e= must not enable test mode: ' + JSON.stringify(tej)); else ok('e2e: an empty ?e2e= does not enable test mode');
}
const l500 = await caseSend((route) => route.fulfill({ status: 500, body: 'x' }));
if (l500.out.done || !/送信できませんでした/.test(l500.out.err) || l500.out.thumbs !== 2 || l500.out.disabled) fail('server error handling: ' + JSON.stringify(l500.out)); else ok('server error: message shown, photos kept, button re-enabled');
const lbad = await caseSend((route) => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ ok: false, error: 'invalid' }) }));
if (lbad.out.done) fail('backend rejection treated as success'); else ok('backend {ok:false} is not treated as success');
const lbusy = await caseSend((route) => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ ok: false, error: 'busy' }) }));
if (lbusy.out.done || !/混み合っています/.test(lbusy.out.err) || !/しばらく時間をおいて/.test(lbusy.out.err) || /送信できませんでした/.test(lbusy.out.err) || lbusy.out.thumbs !== 2 || lbusy.out.disabled) fail('busy message: ' + JSON.stringify(lbusy.out)); else ok('backend {ok:false,error:busy} shows the dedicated "try again later" message (not the generic error); photos kept, button re-enabled');
const lnet = await caseSend((route) => route.abort('failed'));
if (!/通信に失敗/.test(lnet.out.err)) fail('network failure message: ' + lnet.out.err); else ok('network failure message shown');

// ---- 結合：2サイトの送信内容を、同じバックエンド（Code.gs を模擬環境で実行）へ渡す ----
{
  const { makeEnv } = await import('./test-backend.mjs');
  const be = makeEnv();
  const today = be.env.Utilities.formatDate(new Date(), 'Asia/Tokyo', 'yyyyMMdd');
  const toBackend = (route) => route.fulfill({ status: 200, contentType: 'application/json', body: be.env.doPost({ postData: { contents: route.request().postData() } }).text });
  const rs = await caseSend(toBackend, 'sale');
  const rr = await caseSend(toBackend, 'repair');
  const [sr, rrow] = be.rows['案件'];
  const okSale = sr && be.col(sr, 'サービス') === '売却前おまかせデスク' && be.col(sr, 'サービス区分') === 'sale_support' && be.col(sr, '会社名') === '伊予不動産' && be.col(sr, '売却工程') === '媒介中' && be.col(sr, '相談内容') === '空室清掃、草刈り・外回り' && be.col(sr, '写真枚数') === 2 && /utm_source=qa/.test(be.col(sr, '流入元'));
  const okRepair = rrow && be.col(rrow, 'サービス') === '愛媛修繕デスク' && be.col(rrow, 'サービス区分') === 'repair_desk' && be.col(rrow, '会社名') === '伊予管理' && be.col(rrow, '業種') === '管理会社' && be.col(rrow, '普段の施工会社で対応できない理由') === '繁忙で手が回らない' && be.col(rrow, '相談内容') === '建具・設備まわり' && be.col(rrow, '相談の種類') === '対応可否の確認' && be.col(rrow, '入口コピー') === 'second' && /offer=second/.test(be.col(rrow, '流入元'));
  if (!okSale || !okRepair || be.rows['案件'].length !== 2) fail('backend sheet rows: ' + JSON.stringify(be.rows['案件'].map((r) => r.slice(0, 20)))); else ok('contract: both sites land in the same sheet, told apart by サービス (sale_support / repair_desk); seg preset and utm entry saved');
  if (be.files.length !== 4 || !be.files.every((f) => f.type === 'image/jpeg')) fail('backend drive files: ' + JSON.stringify(be.files.map((f) => [f.folder, f.type]))); else ok('contract: photos from both sites saved per case folder in Drive');
  if (be.mails.length !== 2 || !/【案件相談｜売却前おまかせデスク】/.test(be.mails[0].subject) || !/【案件相談｜愛媛修繕デスク】/.test(be.mails[1].subject)) fail('backend mail: ' + JSON.stringify(be.mails.map((m) => m.subject))); else ok('contract: notification mail subject names the service');
  if (rs.out.id !== `MAT-${today}-001` || rr.out.id !== `MAT-${today}-002`) fail('contract case ids on page: ' + JSON.stringify([rs.out, rr.out])); else ok('contract: case numbers issued by the shared backend are shown on each site');
  if (!rs.evs.includes('quote_request_click|sale_support') || !rr.evs.includes('feasibility_check_click|repair')) fail('two-level CTA events: ' + rs.evs.join(',') + ' / ' + rr.evs.join(','));
  else ok('two-level CTA: quote_request_click / feasibility_check_click fire and set 相談の種類; ?offer= recorded as 入口コピー');
  for (const ev of ['hero_cta_click', 'form_start', 'photo_upload', 'form_submit']) {
    if (!rr.evs.includes(ev + '|repair')) fail('repair event not fired: ' + ev + ' ' + rr.evs.join(',')); else ok('event fired with site_type=repair: ' + ev);
  }
}

// ---- 電話番号を設定したビルド：電話CTAの表示と phone_click（ローカル実行時のみ） ----
if (!arg) {
  const { execFileSync } = await import('node:child_process');
  const { mkdtempSync, rmSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const dir = mkdtempSync(tmpdir() + '/osd-phone-');
  execFileSync(process.execPath, [new URL('../build.mjs', import.meta.url).pathname], { env: { ...process.env, OUT_DIR: dir, SITE_CONFIG_OVERRIDE: JSON.stringify({ operator: { phone: '089-912-3456', phoneHours: '平日 9:00〜18:00' } }) }, stdio: 'ignore' });
  const srv2 = await serve(4174, dir + '/');
  const p4 = await ctx.newPage();
  const ev4 = [];
  await p4.exposeFunction('__qaEv', (n) => ev4.push(n));
  await p4.addInitScript(() => document.addEventListener('osd:track', (e) => window.__qaEv(e.detail.name + '|' + e.detail.params.site_type)));
  await p4.goto('http://localhost:4174/ehime-shuzen-desk/sale-support/', { waitUntil: 'networkidle' });
  const tel = await p4.evaluate(() => ({ n: document.querySelectorAll('a[href="tel:0899123456"]').length, sticky: [...document.querySelectorAll('.mobile-cta a')].map((a) => a.textContent.trim()).join('|'), two: document.querySelector('.mobile-cta').classList.contains('mobile-cta--two') }));
  if (tel.n < 3 || tel.sticky !== '電話で相談|案件を相談する' || !tel.two) fail('phone build: ' + JSON.stringify(tel)); else ok(`phone build: tel links shown (${tel.n}) incl. sticky 電話で相談`);
  await p4.evaluate(() => document.addEventListener('click', (e) => { if (e.target.closest('a[href^="tel:"]')) e.preventDefault(); }));
  await p4.click('.mobile-cta a[href^="tel:"]');
  if (!ev4.includes('phone_click|sale_support')) fail('phone_click not fired ' + ev4); else ok('event fired with site_type=sale_support: phone_click');
  await p4.goto('http://localhost:4174/ehime-shuzen-desk/repair/', { waitUntil: 'networkidle' });
  await p4.evaluate(() => document.addEventListener('click', (e) => { if (e.target.closest('a[href^="tel:"]')) e.preventDefault(); }));
  await p4.click('.mobile-cta a[href^="tel:"]');
  if (!ev4.includes('phone_click|repair')) fail('repair phone_click not fired ' + ev4); else ok('event fired with site_type=repair: phone_click');
  await p4.close(); srv2.close(); rmSync(dir, { recursive: true, force: true });
}

await page.goto(BASE + 'partner/', { waitUntil: 'networkidle' });
await page.click('#partner-form button[type="submit"]');
const pErr = await page.locator('#partner-form .is-invalid').count();
if (pErr < 6) fail('partner empty submit invalid ' + pErr); else ok('partner form validation ' + pErr);

// home header transparency over hero, solid after scroll
await page.goto(SALE, { waitUntil: 'networkidle' });
const over = await page.evaluate(() => document.querySelector('.site-header').classList.contains('is-over'));
await page.evaluate(() => window.scrollTo(0, 800));
await page.waitForTimeout(200);
const solid = await page.evaluate(() => !document.querySelector('.site-header').classList.contains('is-over'));
if (!over || !solid) fail('header over-hero state'); else ok('header transparent on hero, solid after scroll');
// partner mobile CTA
await page.goto(BASE + 'partner/', { waitUntil: 'networkidle' });
const pm = await page.getAttribute('.mobile-cta a', 'href');
if (pm !== '#entry') fail('partner mobile cta ' + pm); else ok('partner mobile CTA goes to #entry');

// keyboard focus visibility
await page.goto(BASE, { waitUntil: 'networkidle' });
await page.keyboard.press('Tab');
const skipVisible = await page.evaluate(() => document.activeElement.classList.contains('skip') && document.activeElement.getBoundingClientRect().left >= 0);
if (!skipVisible) fail('skip link not focusable/visible'); else ok('skip link visible on focus');
if (errs.length) fail('page errors ' + errs.join(' | '));

await browser.close();
if (srv) srv.close();
if (WRITE) writeFileSync(new URL('../harness/qa-result.json', import.meta.url), JSON.stringify(results, null, 2));
results.failures.forEach((f) => console.log('FAIL', f));
console.log(`checks ok: ${results.checks.length}, failures: ${results.failures.length}`);
process.exit(results.failures.length ? 1 : 0);
