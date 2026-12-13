# 本番化ランブック（production-runbook）

対象：愛媛修繕デスク（`/repair/`）・売却前おまかせデスク（`/sale-support/`）。作成：`sales-foundation` ブランチ（STEP 6：本番化の最小準備）。

このリポジトリは**公開**です。テスト用の値に、実在の会社名・個人名・電話番号・メールアドレスを使わないでください。本ランブックに書いた手順はすべて、運営者（オーナー）が自分の Google アカウントで実施します。各ゲートは、**運営者の承認**（確認した日付と承認者を記録）が揃うまで次へ進みません。

---

## 1. 本番前ゲート（各項目に運営者の承認が必要）

| # | ゲート | 完了の条件 | 承認（日付・承認者） |
|---|---|---|---|
| G1 | 契約条件の確定（`PARTNER_READY`） | 施工パートナーとの契約条件（発注・請求・施工責任・写真報告・報酬）が書面で確定し、`harness/state.json` の `sales_foundation.PARTNER_READY` を true にできる | |
| G2 | 運営者情報の設定 | `site.config.json` の `operator`（name / address / phone / phoneHours / email / invoiceNumber / insurance / licensePolicy）を実在の値で設定。架空の値は入れない | |
| G3 | 個人情報の取扱いの確定 | `/privacy/` の「記載案」を、運営者・窓口・保管期間・写真の保存期間（`PHOTO_RETENTION_MONTHS`）を確定して法務確認のうえ本文化 | |
| G4 | Apps Script のデプロイ | 下記「2. E2E」の手順1〜5まで完了（`setup()`・`setupSales()`・スクリプトプロパティ・ウェブアプリ公開）。コードを更新したときは「デプロイを管理」→ 鉛筆アイコン → バージョン「新バージョン」→ デプロイ（`/exec` は古いバージョンのまま動き続けるため） | |
| G5 | `formEndpoint` の設定 | ウェブアプリURLを `site.config.json` の `formEndpoint` に設定（**G6 に合格してから**本番ブランチへ） | |
| G6 | E2E 合格 | 下記「2. E2E」の全項目を確認し、テスト案件を `purgeTestCases_` で削除済み。`sales_foundation.e2e_live_passed` を true に更新 | |
| G7 | GA4（任意） | `ga4MeasurementId` を設定する場合のみ。GA4 側で `site_type` をカスタムディメンションに登録 | |
| G8 | `PRODUCTION=1` ビルド | `PRODUCTION=1 node build.mjs` で noindex と robots.txt の Disallow が外れることを確認。ワークフローへの環境変数追加は人が行う | |
| G9 | PR #2 のマージ | PR #2（`main-9c3jqk` → `main`）を**人が**レビューしてマージ。エージェントはマージしない。マージ・公開後は下記「2. E2E」の手順12（本番URLでのスモークテスト）を行う | |

順序の目安：G1〜G3（事業判断）→ G4 → G6（E2E。G5 の前に、ローカルビルドまたは `e2e-live.mjs` で実施）→ G5 → G7 → G8 → G9。`main` と `main-9c3jqk` への push は GitHub Pages の公開（`.github/workflows/pages.yml`）を起動するため、G5〜G9 は最後にまとめて行います。

---

## 2. E2E の手順（テスト案件で通す）

目的：フォーム → 案件番号 → スプレッドシートの行 → 通知メール → サービス区分 → 営業経路 を、実際の Google 環境で**テスト案件のみ**で確認する。テスト案件は案件番号が `TEST-MAT-…`（本番の連番は進まない）、対応状況は「見送り・失注」、メモは「E2E テスト」、件名は `[TEST]` 付き、`ref=C-TEST` は実在の法人ではありません（テスト案件は法人に触れません）。写真は保存されます（確認のため）。

**テストモードの条件（`Code.gs` の `isTestCase_`）**：payload の `test` が真偽値の `true` **かつ** `e2e_token` がスクリプト プロパティ `E2E_TOKEN` と一致するときだけ。`E2E_TOKEN` は**既定で未設定＝テストモードは無効**で、未設定のあいだは `test:true` を送っても通常の案件になります。トークンが一致しない送信、会社名が `【テスト】` で始まるだけの送信は、**通常の案件として処理**され、メモに注意書き（「test フラグあり・トークン不一致…」「会社名が【テスト】だが…」）が入ります。

**トークンは16文字以上**：サーバーは16文字未満の `E2E_TOKEN` を**無効（未設定と同じ）として扱い**、テストモードは無効のままです（`console.warn` に記録）。`e2e-live.mjs` も16文字未満のトークンは実行を拒否します（`openssl rand -hex 16` なら32文字）。

トークンの扱い：テストの直前に推測されにくい値を作り（例：`openssl rand -hex 16`）、スクリプト プロパティ `E2E_TOKEN` に設定し、**テストが終わったらプロパティを削除**します（再び無効になります）。トークンはリポジトリ・チャット・メールの営業リンクに書かないでください。サイトは URL に `?e2e=<トークン>` があるときだけテスト送信モードになり（「テスト送信モード」の案内が出ます）、トークンの値を `e2e_token` として送ります。`?e2e=` の値が空、または無い通常のURLでは、表示も `test` の送信もされません。ページを開くとすぐ、トークンはメモリへ移し、表示中のURLから `e2e` を取り除きます（他のパラメータは残る）。送る `page`・流入元・GA4 の `page_location` にはトークンは含まれません。

1. **GAS をデプロイ**：Google アカウントで https://script.google.com に新規プロジェクトを作り、`backend/google-apps-script/Code.gs` と `appsscript.json` を貼り付ける。
2. **`setup()` を実行**：台帳スプレッドシート（案件・協力事業者）と写真フォルダが作られる。権限の確認は許可する。
3. **`setupSales()` を実行**：法人・営業活動・報酬台帳のシートが追加され、案件に営業用の列が追加される（何度実行しても安全）。
4. **スクリプトプロパティを設定**：`NOTIFY_EMAIL`（運営者自身のアドレス。テストでは顧客に届かない宛先にする）、必要なら `CASE_PREFIX`（既定 `MAT`）、`PHOTO_RETENTION_MONTHS`（G3 で確定した場合）、`RATE_LIMIT_PER_10MIN`（案件相談フォームの10分あたりの受付上限。既定 30）、`RATE_LIMIT_PARTNER_PER_10MIN`（協力事業者フォーム。既定 10。案件とは別の枠）、`RATE_LIMIT_EMAIL_PER_10MIN`（同じメールアドレスの上限。既定 5）。超えると「busy」を返し、行も写真も作らない。枠が埋まった最初の1回だけ、運営者（`NOTIFY_EMAIL`）へ件数入り・個人情報なしの通知メールが届く（同じ10分の枠では再送しない）。サイトは「ただいま受付が混み合っています。しばらく時間をおいて…」と案内する。テストの直前に `E2E_TOKEN`（上記。未設定のままならテストモードは無効）。
5. **ウェブアプリとして公開**：「デプロイ」→「新しいデプロイ」→ 種類「ウェブアプリ」、実行ユーザー＝自分、アクセス＝全員。URL（`https://script.google.com/macros/s/…/exec`）を控える。ブラウザで開くと `{"ok":true,...}` が表示される。**コードを更新したあとは**「デプロイを管理」→ 既存のデプロイの鉛筆アイコン →「バージョン：新バージョン」→「デプロイ」。これを忘れると `/exec` は古いコードのまま動く。**`Code.gs` を更新・デプロイするたびに `setupSales()` を再実行する**（新しい列の見出しが台帳に足される。値は列名で書くため、見出しが無い列の値は黙って失われる。何度実行しても安全）。
6. **本番公開用のブランチには `formEndpoint` を入れない**。次のどちらかで確認する。
   - 6a. `e2e-live.mjs` で直接（推奨・最初に実施）
   - 6b. ローカルビルドでブラウザ確認：`SITE_CONFIG_OVERRIDE='{"formEndpoint":"<URL>"}' OUT_DIR=/tmp/e2e-dist node build.mjs` →  `node -e "import('./scripts/serve.mjs').then(m=>m.serve(4173,'/tmp/e2e-dist/'))"`（`site.config.json` は書き換えない）。非本番ブランチ（`main` / `main-9c3jqk` 以外）に `formEndpoint` を入れて push する場合も、Pages は起動しないが、確認後に必ず戻す。
7. **スクリプトで送信**（2事業×1件のテスト案件）：

   ```bash
   E2E_CONFIRM=yes E2E_TOKEN='<スクリプト プロパティの E2E_TOKEN と同じ値>' ENDPOINT='https://script.google.com/macros/s/…/exec' node scripts/e2e-live.mjs
   ```

   `E2E_CONFIRM=yes`・`E2E_TOKEN`・`ENDPOINT`（`https://script.google.com/macros/s/…/exec` の形だけ）のどれかが欠けると送信せず終了します（終了コード 2）。`ok:true`・`TEST-` 形式の案件番号・事業区分の応答を自動で確認し、失敗すると終了コード 1 になります。
8. **ブラウザで確認**（6b のローカルサイト、または G5 前の確認用環境）：

   ```
   /repair/?e2e=<E2E_TOKEN>&utm_source=sales&utm_medium=email&utm_campaign=2027q1&ref=C-TEST
   ```

   **営業メールのテンプレートや顧客向けのリンクに `?e2e=` を絶対に付けない**こと（このURLは運営者の確認専用で、共有しない）。会社名は必ず `【テスト】` で始め、架空の値だけを入れる。「テスト送信モード」の表示が送信ボタンの上に出ること、写真付きで送信して `TEST-` の案件番号が表示されることを確認。`/sale-support/?e2e=<E2E_TOKEN>&…` も同様に。`?e2e=` が無い（または値が空の）通常のURLでは表示も `test` の送信もされません。トークンを間違えると、通常の案件として記録される（`MAT-…`・メモに注意書き）ので、その行は手で削除する。
9. **各項目を確認する**（チェックリスト）：
   - [ ] 「案件」シートに行がある（案件番号が `TEST-MAT-yyyymmdd-nnn`、会社名が `【テスト】…`）
   - [ ] サービス区分：`repair_desk` / `sale_support` が事業ごとに正しい（サービス列も一致）
   - [ ] 対応状況＝見送り・失注、メモ＝E2E テスト、写真枚数＝1（ブラウザは送った枚数）
   - [ ] 営業経路＝`utm_source=sales&utm_medium=email&utm_campaign=2027q1&ref=C-TEST`、流入元にも同じ値がある
   - [ ] 法人ID は空、法人ID(候補・要確認) も空（法人台帳の営業段階は変わらない）
   - [ ] **電話番号が `0000000000` のまま**（先頭の 0 が消えて `0` になっていない。セルに文字列として入っている）。郵便番号・法人番号など先頭が 0 の数字も同様
   - [ ] **受付日時が日時として入っている**（Sheets が日時に変換する。`purgeOldPhotos_` は日時セルを前提に動く）
   - [ ] セルに数式として解釈された値（`=…`）が無い。テスト用に会社名を `=1+1` にした送信が、文字列 `=1+1` のまま入る（数式として計算されない）
   - [ ] 写真が JPEG/PNG/WebP/HEIC/HEIF 以外（PDF・SVG・GIF）のときは保存されず、案件は受け付けられる（写真枚数が減る）
   - [ ] 通知メールが失敗した場合（送信上限など）でも、顧客の画面は成功になり、メモに「通知失敗」が入る（実環境での確認は任意：`NOTIFY_EMAIL` を一時的に不正にしても `MailApp` は例外にならないことが多い）
   - [ ] ドライブの写真フォルダ（`TEST-MAT-…`）に写真がある
   - [ ] 通知メールが届き、件名が `[TEST]【案件相談｜…】TEST-MAT-…` で始まる
   - [ ] 本番の連番（`MAT-…` の行・`SEQ_MAT_…`）が進んでいない
   - [ ] ブラウザの完了画面に同じ案件番号が表示された
10. **ref 紐づけの確認（候補の列）**：台帳の「法人」シートに架空の法人（例：法人名 `【テスト】E2E法人`）を `addCompany_({法人名:'【テスト】E2E法人'})` で作る。**テストモード無し**（`?e2e=` 無し）で `/repair/?utm_source=sales&utm_medium=email&utm_campaign=2027q1&ref=<その法人ID>` から会社名 `【テスト】…` の案件を1件送る。案件行の `法人ID(候補・要確認)` に法人IDが入り、メモに「ref一致：要確認」、`法人ID` 列は空のまま、法人シートの営業段階は**変わらない**ことを確認する。確認後、その案件行と架空の法人行を**手で削除**する（この案件は `TEST-` ではないので `purgeTestCases_` の対象外。写真フォルダがあればゴミ箱へ）。
11. **テスト案件を削除**：Apps Script のエディタで `purgeTestCases_()`（既定は dryRun。対象の案件番号が一覧される）を実行し、対象が TEST- だけであることを確認してから `purgeTestCases_(false)` を実行（行を削除し、写真フォルダをゴミ箱へ）。対象は「案件番号が `TEST-` で始まり、**かつ**メモに `E2E テスト` を含む行」だけです。メモが違う `TEST-` の行は `skipped` に返されるだけで消えません（手で確認して削除）。本番の `MAT-` 行は対象外。**終わったらスクリプト プロパティ `E2E_TOKEN` を削除する**。
12. **本番URLでのスモークテスト（G5・G9 の後）**：公開した本番サイトのフォームから、**通常の案件として**会社名 `【テスト】公開確認` の案件を1件送る（`?e2e=` は付けない＝`MAT-…` で記録される）。案件行・通知メール・完了画面の案件番号が揃うことを確認し、**その行と写真フォルダを手で削除**する（本番の連番は1つ進む）。台帳に残すと営業の集計が汚れる。
13. 合格したら `harness/state.json` の `sales_foundation.e2e_live_passed` を true にし、G6 の承認を記録する。

---

## 2b. 2種類の E2E を区別する

| | (a) Google 実環境の送信 E2E | (b) 事業フローのシミュレーション |
|---|---|---|
| スクリプト | `scripts/e2e-live.mjs` | `scripts/e2e-business-sim.mjs` |
| 何を確かめるか | 運営者がデプロイした Apps Script・スプレッドシート・ドライブ・メールが、実際に動くこと（フォーム → 案件番号 → 行 → 写真 → 通知。応答の `business_line` も照合） | `Code.gs` の業務ロジックが、営業 → 問い合わせ → 案件 → 協力会社 → 見積 → 成約 → 報酬 → 入金／辞退／取消／追加工事／入金不足 まで一貫して動くこと（PASS/FAIL を stderr に、要約 JSON を stdout に出す） |
| 実行場所・前提 | 運営者のデプロイ（`ENDPOINT`・`E2E_TOKEN`・`E2E_CONFIRM=yes`）が必要。テスト案件を実際に送信する | ローカルだけ。Google に何も送らない。Google サービスは `scripts/test-backend.mjs` の模擬環境 |
| データ | `【テスト】` の架空データ（`TEST-` 番号）。確認後に `purgeTestCases_` で削除 | `テスト不動産株式会社`・`example.com`・`555` の電話番号などの明らかな架空値。報酬率 `0.10` は**シミュレーション内だけのテスト専用の仮定値**で、実際の報酬率ではない |
| 合格の意味 | G6（E2E 合格）の条件の一部 | 実環境の代わりにはならない。実環境の権限・共有設定・メール到達は (a) と手動確認でしか確かめられない |

どちらも `node scripts/test-backend.mjs`（単体）とは別です。変更後は (b) をいつでも実行でき、デプロイのたびに (a) を実行します。

---

## 3. ロールバック

| 状況 | 戻し方 |
|---|---|
| フォームが動かない／誤送信が多い | `site.config.json` の `formEndpoint` を `null` に戻して push（デモ動作に戻り、何も送信されない）。再ビルド・再公開は Pages の `deploy` が自動で行う |
| 公開サイトに問題がある | 問題のコミットを `git revert`（履歴は書き換えない）して push。`gh-pages` は次のデプロイで入れ替わる。PR #2 マージ後の巻き戻しは、マージコミットを revert する |
| 検索に載せたくない（公開直後の不備） | `PRODUCTION=1` を外して再ビルド（noindex と Disallow が戻る） |
| Apps Script を差し替えたい | 「デプロイを管理」で旧バージョンに戻す。`Code.gs` の変更は列を追加するだけで既存列の位置は変えないため、台帳はそのまま使える |
| 台帳に誤って本番外の行が入った | テスト案件は `purgeTestCases_`。それ以外の行は手動で削除（連番は戻らない） |
| 短時間にスパムが届く／通知メールの上限に達した／「受付の上限に達しました」の通知が届いた | 実際の問い合わせが落ちていないか、電話・メールを確認する。必要なら `RATE_LIMIT_PER_10MIN` を調整（受付は「busy」で止まり、行・写真・メールを作らない）。通知メールの失敗は受付に影響せず、案件のメモに「通知失敗」が入る（台帳を直接確認する） |
| 写真を誤って保存した | 該当の案件フォルダを削除。保存期間の整理は `purgeOldPhotos_(months, false)`（既定は確認のみ） |
| スクリプトプロパティ `SEQ_*` を消してしまった／プロジェクトを作り直す | **`SEQ_*`（連番）は絶対に削除しない**（消すと連番が 001 に戻り、案件番号が重複する。L-10）。作り直す場合は、台帳の最大の連番を `SEQ_*` に設定してから使う |
| 通知メールの宛先を間違えた | スクリプトプロパティ `NOTIFY_EMAIL` を修正（再デプロイ不要） |

---

## 4. 前回監査の指摘の現在地（AUD-001〜011）

出典：`docs/audit-target80.md`（82/100、HARD_FAIL 0・CRITICAL 0）。判定は 2026-12 時点のソース（`sales-foundation`）。**resolved**＝解消、**open-business**＝運営者の決定待ち、**open-technical**＝実装で対応可能で未対応。いずれの指摘も監査後にコードで対応した記録はなく（`git log` に AUD- の言及なし）、未対応のまま残っています。

| ID | 指摘 | 判定 | 根拠 |
|---|---|---|---|
| AUD-001 | 受付連絡の目安・受付時間 | open-business | `site.config.json` の `operator.phoneHours` が `null`、`operator.phone` も `null`。`docs/business-assumptions.md` H 節に「何営業日以内か」が未決と記載 |
| AUD-002 | 契約・請求の相手 | open-business | `src/sites/repair/pages/index.html` の FAQ は「見積をご案内する際に、契約・請求の…書面でお示しします」まで。`business-assumptions.md` C 節の契約・請求・責任主体はすべて「未確定」。`operations.paymentTerms` も `null` |
| AUD-003 | /repair/ と kanri に書式サンプルがない | open-technical | 「書式サンプル」は `src/sites/sale/pages/index.html` の3か所のみ。`src/sites/repair/` には無い。ただし掲載する書式は運営者の実運用に合わせる必要がある（`business-assumptions.md` E 節） |
| AUD-004 | 費用の説明が2サイトで不統一 | open-business | repair FAQ「費用が発生する場合は、作業に入る前に…」、sale FAQ「ご相談は無料です。現地調査に費用がかかる場合は…」と文言が異なる。費用の扱いは `business-assumptions.md` H 節で未決 |
| AUD-005 | kanri/shop の写真が場面に合わない | open-technical | `src/assets/photos/` に差し替え素材なし。`docs/known-limitations.md` 1 のとおり写真はイメージ素材。本番では自社の現場写真（掲載許諾済み）に差し替える方針 |
| AUD-006 | 業種ページの12段階が同じ文面で長い | open-technical | `src/partials/ladder.html` を共通で使用（`kanri` など各ページで同一）。業種別の短縮は未実施 |
| AUD-007 | kaitori の見出し「止めない」 | open-technical | `src/sites/repair/pages/kaitori.html:8` が「物件の商品化を、止めない施工窓口。」のまま（顧客指定コピーの可能性があり、変更は運営者判断を伴う） |
| AUD-008 | 相談方法の箱が1項目 | open-technical | 電話は `operator.phone` 未設定のため非表示で、相談方法はフォームのみのまま（G2 で電話を設定すると解消する見込み。未検証） |
| AUD-009 | 業種ページ末尾CTAの seg | resolved（要確認） | `src/sites/repair/pages/kanri.html` の複数のCTAが `?seg=kanri#form` を付けている（`href="{{site}}?seg=kanri#form"`）。QA の seg 検証に含まれる。末尾CTA全体の網羅は未再確認 |
| AUD-010 | CONTACT の必要情報が業種共通 | resolved | `contact.html` は PR #2 で削除済み（`git diff --stat`：`src/pages/contact.html | 171 -`）。`/contact/` は `/repair/#form` へ転送され、必要情報は業種別フォーム（`src/sites/*/partials/form-step1.html`）に移った |
| AUD-011 | sale のヒーロー写真 | open-technical | `src/sites/sale/pages/index.html` のヒーローは `{{photo:kitaroom|家具がなく、無垢材の床と白い壁が明るい室内|hero__bg…}}` のまま。素材写真である点は known-limitations 1 に記載 |

### 事業前提の未決事項（`docs/business-assumptions.md`）

| 項目 | 判定 | 根拠 |
|---|---|---|
| 運営者情報・所在地（2 節） | open-business | `operator.*` がすべて `null`。`build.mjs` は未設定時に「正式公開時に掲載します」を表示 |
| 電話番号・受付時間（2 節） | open-business | `operator.phone` / `phoneHours` が `null`。電話CTAは非表示 |
| 作業事例・お客様の声（2 節） | open-business | 不掲載のまま（「ご相談例」のみ。実案件の掲載許諾が必要） |
| 許認可・資格（2 節）／廃棄物・有資格作業の手順（3 節） | open-business | `operator.licensePolicy` が `null`。確認手順は未決 |
| 相談無料・現調・見積の費用（3 節・H 節） | open-business | `salePolicies.freeConsultation: true`（以前のご指示）だが、現調・見積の費用は未決（AUD-004 と同じ） |
| 相見積歓迎・顧問契約不要（A 節） | open-business | `salePolicies.competitiveQuotesWelcome` / `noRetainer` が `null`（非表示） |
| 鍵預かり・キーボックス・入室（B 節） | open-business | `operations.keyHandling` が `null`。「立会い不要」は掲載していない |
| 契約・請求・責任の構造（C 節） | open-business | AUD-002 と同じ。C 節の主体がすべて「未確定」 |
| 保険・インボイス（D 節） | open-business | `operator.insurance` / `invoiceNumber` が `null` |
| 書式サンプル4点の実運用可否（E 節） | open-business | sale に4点掲載済み。実際に作成・送付できるか未確認 |
| 社内の目標（SLA）（F 節） | open-business | 日数・時間の約束は未掲載。台帳に段階日時の列を用意（実績が貯まってから決める） |
| 個人情報の取扱い（3 節） | open-business | `src/pages/privacy.html` は「記載案」と明記。窓口は「本番公開時に掲載」 |
| 写真の保存期間・容量（3 節） | open-business | `PHOTO_RETENTION_MONTHS` 未設定のままだと `purgeOldPhotos_` は何もしない（`test-backend.mjs` で検証） |
| 受け側の実環境での動作 | open-technical | `known-limitations.md` 3「実際の Google 環境ではまだ動かしていない」。本ランブックの E2E で解消する |
| GA4 | open-technical（任意） | `ga4MeasurementId` が `null`。イベントは実装済み |

---

## 5. PR #2 と main の差分の要約

`git diff --stat origin/main origin/main-9c3jqk`：**79 ファイル変更、6,866 追加・2,257 削除**（PR #2 head：`40d211866f6a57b2baeacf14dee2eb8b5341f8ce`。CI は deploy・verify とも成功）。`sales-foundation` はこの上に積んだ追加分で、PR #2 の差分には含まれません。

主な内訳：
- 実装：`build.mjs`（+372）、`src/assets/main.js`（+475）、`src/assets/style.css`（+514）、`scripts/qa.mjs`（+357）、`scripts/test-backend.mjs`（+124）
- サイト構成：`src/pages/*` → `src/sites/repair/pages/*` への移動、`src/sites/sale/*`（新規の売却前おまかせデスク）、`src/partials/case-form.html`・`ladder.html`（新規）、`src/pages/hub.html`（分岐ページ・新規）
- バックエンド：`backend/google-apps-script/Code.gs`（PR #2 時点で +166。新規）、README、`appsscript.json`
- ドキュメント・画像：`docs/*`、`docs/screenshots/*`（削除・差し替え多数）、`docs/gpt-review/review-bundle.md`（+4,874 の再生成）、写真素材（`src/assets/photos/*`）、OGP画像
- 設定：`site.config.json`（+34。設定項目の新設）、`.github/workflows/pages.yml`（`verify` を `ubuntu-24.04` に固定）

### リスクの高い領域（マージ前に人が見る）

1. **公開サイトが一括で切り替わる**：`main` への push は `pages.yml` の `deploy` を起動し、`gh-pages` を入れ替える。URL 構造が変わる（`/` が分岐ページ、`/repair/…`、`/sale-support/`）。
2. **URLの転送**：`src/pages/contact.html` を削除し、`/contact/`・`/kanri/`・`/kaitori/`・`/shop/` を転送ページ化（`build.mjs`）。既存の営業メール・外部リンクが `/contact/?type=…` で来ても動くか、マージ後に実URLで確認する。
3. **`build.mjs`（+372）と `main.js`（+475）**：フォーム送信・案件番号・流入元（utm/ref）・下書き保存・写真縮小。誤ると送信できない／個人情報が意図しない場所に残る。QA は 116 項目で担保しているが、実環境のフォーム→Sheets は E2E でしか確認できない。
4. **フォームの個人情報**：写真（最大10枚）・連絡先をバックエンドへ送る。`formEndpoint` が `null` の間は送信しない（デモ）。設定した瞬間に実データが流れるため、G3・G5・G6 を満たすまで設定しない。
5. **`Code.gs`（営業台帳・報酬台帳）**：ウェブアプリは「全員がアクセス可」。`doPost` が書き込みのみで、法人・報酬データを返さないことを `test-backend.mjs` が検証している。読み出し処理を `doGet`／`doPost` に追加しないこと。
6. **noindex**：`PRODUCTION=1` なしのビルドは noindex・Disallow。マージだけでは検索に載らない（G8 で人が切り替える）。
7. **写真・画像の差し替えとライセンス**：`/credits/` の出典と `photos.json` の整合。素材は CC BY 2.0 等のため、表示義務が崩れないこと。
8. **ドキュメントとスクリーンショットの大量削除・差し替え**：`docs/screenshots/*`（旧ページの画像を削除）は参照切れがないか確認する。
9. **CI**：`required_checks` は `main` に未設定。保護ルール無しでもマージできてしまうため、人が CI 成功を確認してからマージする。

---

## 6. 補足：テスト案件の安全策（STEP 6）

- `Code.gs`：`isTestCase_`（`test === true` かつ `e2e_token` がスクリプト プロパティ `E2E_TOKEN` と一致。未設定ならテストモード無効）。テストは `TEST-<接頭辞>-yyyymmdd-nnn`（別の連番）、対応状況＝見送り・失注、メモ＝E2E テスト、件名 `[TEST]`、法人ID は紐づけない（営業台帳に触れない）。行と写真は保存する。トークン不一致・会社名が `【テスト】` だけの送信は通常の案件で、メモに注意書き。`purgeTestCases_(dryRun=true)`：`TEST-` かつメモ `E2E テスト` の行だけが対象（既定は確認のみ）。写真フォルダは `PHOTO_FOLDER_ID` の配下で名前が案件番号と一致するものだけをゴミ箱へ。
- `src/assets/main.js`：URL に `?e2e=<トークン>` があるときだけ `test: true` と `e2e_token` を付け、送信ボタンの上に「テスト送信モード」を表示する。
- `scripts/e2e-live.mjs`：`E2E_CONFIRM=yes`・`E2E_TOKEN`・`ENDPOINT`（script.google.com の `/exec` URL）が必要。2事業（repair_desk / sale_support）のテスト案件を送り、結果と手動確認のチェックリストを出力する。
- 検証：`node scripts/test-backend.mjs`（78 件）、`node scripts/qa.mjs`（e2e の確認 6 件・busy の案内 1 件を含む。123 件）。
