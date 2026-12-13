// サイトの「プレビュー（未公開）」一式を dist-preview/ に作る。静的ホスティング（ディレクトリの index を補わない・/ehime-shuzen-desk/ の基準パスが無い場所）でも
// そのまま見られるように、内部リンクを相対パス（…/index.html）に書き換える。noindex と「プレビュー（未公開）」の帯を付ける。
// 使い方：node scripts/build-preview.mjs [出力先（既定 dist-preview）]
import { readFileSync, writeFileSync, readdirSync, statSync, rmSync, mkdirSync, existsSync, cpSync, mkdtempSync } from 'node:fs';
import { join, relative, dirname, sep, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';

const root = fileURLToPath(new URL('../', import.meta.url));
const SITE_URL = (/const SITE_URL = '([^']+)'/.exec(readFileSync(join(root, 'build.mjs'), 'utf8')) || [])[1];
const BASE = new URL(SITE_URL).pathname;           // /ehime-shuzen-desk/
const walk = (d) => readdirSync(d).flatMap((f) => { const p = join(d, f); return statSync(p).isDirectory() ? walk(p) : [p]; });

export function buildPreview(out) {
  const tmp = mkdtempSync(join(tmpdir(), 'preview-'));
  try {
    execFileSync(process.execPath, [join(root, 'build.mjs')], { env: { ...process.env, OUT_DIR: tmp }, stdio: 'ignore' });
    rmSync(out, { recursive: true, force: true }); mkdirSync(out, { recursive: true });
    cpSync(tmp, out, { recursive: true });
  } finally { rmSync(tmp, { recursive: true, force: true }); }
  const missing = [];
  for (const f of walk(out).filter((x) => x.endsWith('.html'))) {
    const rel = relative(out, f), depth = rel.split(sep).length - 1, prefix = depth ? '../'.repeat(depth) : './';
    let html = readFileSync(f, 'utf8');
    const conv = (u) => {                           // 内部リンクなら、相対パス（ディレクトリは index.html を補う）にする。外部・mailto・tel・# はそのまま
      let p = null;
      if (u.startsWith(SITE_URL)) p = u.slice(SITE_URL.length);
      else if (u.startsWith(BASE)) p = u.slice(BASE.length);
      else if (/^(?:[a-z][a-z0-9+.-]*:|\/\/|\/|#)/i.test(u) || u === '') return u;
      else p = null;
      if (p === null) {                              // 相対リンク（./ ../ や assets/…）：ディレクトリで終わるものに index.html を補う
        const m0 = /^([^?#]*)([?#].*)?$/.exec(u), pa = m0[1], tl = m0[2] || '';
        return (pa === '' ? '' : pa === '.' || pa.endsWith('/') ? pa + 'index.html' : pa) + tl;
      }
      const m = /^([^?#]*)([?#].*)?$/.exec(p), path = m[1], tail = m[2] || '';
      const file = path === '' || path.endsWith('/') ? path + 'index.html' : path;
      return prefix + file + tail;
    };
    html = html.replace(/<link\b[^>]*>/gi, (tag) => /rel="(canonical|alternate)"/i.test(tag) ? '' : tag);                     // 公開URLを指す canonical は付けない
    html = html.replace(/\s(href|src)="([^"]*)"/gi, (all, a, u) => ` ${a}="${conv(u)}"`);
    html = html.replace(/<meta name="robots"[^>]*>/gi, '').replace('</head>', '<meta name="robots" content="noindex,nofollow"></head>');
    html = html.replace(/(<body[^>]*>)/i, '$1<div role="note" style="background:#7a2e00;color:#fff;text-align:center;padding:6px 10px;font:600 14px/1.5 system-ui,sans-serif">プレビュー（未公開）：確認用です。検索には載りません</div>');
    writeFileSync(f, html);
    for (const m of html.matchAll(/\s(?:href|src)="([^"#?]*)/g)) {     // 参照先のファイルが実在すること
      const u = m[1]; if (!u || /^(https?:|mailto:|tel:|data:|javascript:)/.test(u)) continue;
      const target = resolve(dirname(f), u); if (!existsSync(target)) missing.push(`${rel} -> ${u}`);
    }
  }
  writeFileSync(join(out, 'robots.txt'), 'User-agent: *\nDisallow: /\n');
  if (existsSync(join(out, 'sitemap.xml'))) rmSync(join(out, 'sitemap.xml'));
  if (missing.length) throw new Error('リンク切れ：\n' + missing.slice(0, 20).join('\n'));
  return { out, pages: walk(out).filter((x) => x.endsWith('.html')).length };
}
if (process.argv[1] === fileURLToPath(import.meta.url)) { const r = buildPreview(join(root, process.argv[2] || 'dist-preview')); console.log('built ->', r.out, r.pages + ' pages'); }
