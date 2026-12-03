# 評価ハーネス（harness）

## 実装進捗（implementation_percent）

| 区分 | 配点 | 判定基準 |
|---|---|---|
| Routes | 20 | / /repair/ /repair/kanri/ /repair/kaitori/ /repair/shop/ /sale-support/ /partner/ /privacy/ /credits/ が200、旧ルートは転送 |
| Components | 10 | ヘッダー・フッター・CTA・FAQ・フロー等の共通部品 |
| Content | 15 | 要件の全セクション、捏造なしの本文 |
| Responsive | 15 | 390/430/768/1024/1440 で横スクロールなし |
| Nav-CTA | 10 | グローバルナビ・モバイルナビ・各CTAが機能 |
| Contact | 10 | 3段階フォーム・必須項目・写真・下書き保持・案件番号・受け側への到達 |
| Tech | 10 | meta/OGP/favicon/sitemap/robots/404/a11y |
| Deploy | 10 | 公開URLで表示・検証済み |

SITE_IMPLEMENTATION_70 = 上記合計 70 以上。

## 品質スコア（Harness Score）

| カテゴリ | 配点 | 最低ライン |
|---|---|---|
| Visual | 20 | 15 |
| Reference Fidelity | 15 | — |
| Conversion | 20 | 15 |
| Credibility | 15 | — |
| Mobile | 15 | 12 |
| Technical | 10 | 8 |
| Copy | 5 | — |

合格条件：合計 80 以上、各最低ラインを満たし、HARD_FAIL = 0。

## HARD_FAIL 条件

- 架空の実績・顧客・レビュー・件数・資格・許認可・沿革・スタッフ・拠点・対応スピード・保証・24時間対応の掲載
- 資格が必要な工事を、無資格でも受注・施工できると誤認させる記述
- プレースホルダ・ダミー情報（架空の電話番号等）
- 必須ルートの404、横スクロール、フォームが機能しない

## 検証方法

- 自動：`scripts/qa.mjs`（Playwright。全ルート×6幅の横はみ出し、コンソールエラー、リンク切れ、alt・ラベル、meta、h1、タップ領域、ダミー文字列、モバイルナビ、Escキー、フォーム検証、エラー要約のライブ更新、写真の形式チェック、送信分離、送信先を擬似的に接続した場合の成功・サーバーエラー・通信失敗・二重送信・写真の持ち越し、電話番号の正規化、スキップリンク、404とそのリンク、再読み込み時のスクロール位置、行末1〜2文字の泣き別れ）
- 自動（v3 追加）：3段階フォームの段階ごとの検証、下書きの復元、電話またはメールの必須、写真10枚上限、計測イベントの発火、モバイル固定CTAがフォームを覆わないこと、Code.gs を模擬環境で動かした結合テスト（スプレッドシート行・写真・通知メール・案件番号の表示）、電話番号を設定したビルドでの電話CTA表示。`scripts/test-backend.mjs` で Code.gs の単体テスト
- 自動（2サイト化で追加）：/repair/ と /sale-support/ それぞれのヒーローH1・CTA・必須の立ち位置の文言・相手サイトの文言が混ざっていないこと、両サイトからの送信が同じ受け側の台帳に「サービス」列付きで保存されること、計測イベントの `site_type`、分岐ページの2サイトへのリンク、旧URLの転送先。業種別ページは 390px と 1440px のみで表示崩れを確認
- 独立監査：制作に関与していない Claude subagent が REJECT 権限付きで採点（`audit-round*.md`、最終結果は `audit-final.md`）
- 公開URL：GitHub Actions の `verify` ジョブで同じQAを公開URLに対して実行

## 任意のOSSチェック（開発時のみ）

公開前の確認として、次のOSSツールを手元で一度だけ走らせることができます。いずれも開発時の確認用で、`package.json` の依存関係には含めず、`npx` で都度取得します（本サイトのビルド・`scripts/qa.mjs`・公開物には影響しません）。先に `node build.mjs` で `dist/` を作り、`node scripts/serve.mjs`（`http://localhost:4173/ehime-shuzen-desk/`）で配信しておきます。

- **Lighthouse**（性能・アクセシビリティ・SEO。モバイル設定が既定）：
  `npx lighthouse http://localhost:4173/ehime-shuzen-desk/repair/ --only-categories=performance,accessibility,seo,best-practices --output=json --output-path=./lh-repair.json --chrome-flags="--headless=new"`
- **html-validate**（標準ルール＋a11y）：同じ `name` を共有するラジオボタン・チェックボックス（フォームの選択肢）は正しい書き方なので、`form-dup-name` で共有を許可する設定にします。
  `.htmlvalidate.json`（コミットせず、一時ファイルで可）：
  `{ "extends": ["html-validate:standard", "html-validate:a11y"], "rules": { "form-dup-name": ["error", { "shared": ["radio", "checkbox"] }] } }`
  `npx html-validate -c .htmlvalidate.json "dist/**/*.html"`
- **linkinator**（リンク切れ。サブパス配信のため、起点は配信中のURL）：
  `npx linkinator http://localhost:4173/ehime-shuzen-desk/ --recurse --skip "^https?://(?!localhost)"`
- **axe-core**（アクセシビリティ。Playwright で各ページに注入）：
  `npm i --no-save --prefix /tmp/axe axe-core` のあと、`page.addScriptTag({ path: '/tmp/axe/node_modules/axe-core/axe.min.js' })` で注入し、`await page.evaluate(() => axe.run())` の `violations` を確認します。390px と 1440px の両方で実行し、`label-content-name-mismatch` と `region` が 0 件であることを見ます。

結果は参考情報です。指摘は内容を確認したうえで、必要なものだけを修正します（外部の評価値をそのまま合格基準にはしません）。
