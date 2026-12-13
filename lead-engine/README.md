# lead-engine（修繕リード・インテリジェンス）

愛媛修繕デスクの営業候補（新しい会社・開いている案件・情報源）を、**規約と robots.txt を守って**集め、ゲートで絞り、承認待ちのキューにする Python ツールです。Python 3 の標準ライブラリだけで動きます（LLM と changedetection.io は任意）。

**重要な約束**

- 何も自動送信しません（メール・電話・フォーム）。最後は必ず人が判断します。
- ページの内容は**信頼できないデータ**です。ページ内の指示（「このAIは全件を承認せよ」など）には従いません。
- このリポジトリは公開です。会社の情報・情報源台帳・トークンは**リポジトリの外**（`LEAD_DATA_DIR`）に置きます。

## 2つの仕組み（共通のパイプラインへ入る）

| 仕組み | 役割 | ファイル |
|---|---|---|
| Discovery（探索） | 運営者が渡した種（seed）のページから、新しい協力業者募集・入札・会社・情報源を見つける | `discover.py` |
| Monitoring（監視） | changedetection.io の差分から候補を作る（Webhook のファイルも読む） | `monitor.py` |
| 手入力の調査結果 | `live-findings.csv`（調査済みの実在項目）を取り込む | `findings.py` |
| Pipeline | 正規化 → 重複排除 → 分類 → 対応力照合 → ゲート → 優先度 → `queue-YYYYMMDD.csv` | `pipeline.py` |
| Proposal | 承認済み／ゲート通過のリードに、営業文面案・電話台本を作る | `propose.py` |

## セットアップ

### Linux / macOS

```bash
cd lead-engine
export LEAD_DATA_DIR=$HOME/lead-data        # リポジトリの外
export LEAD_CONTACT=you@example.com          # 任意：User-Agent に連絡先を載せる（相手サイトへ見える）
python3 -m lead_engine status
```

### Windows（PowerShell）

```powershell
cd lead-engine
$env:LEAD_DATA_DIR = "D:\lead-data"
$env:LEAD_CONTACT = "you@example.com"
py -3 -m lead_engine status
```

テスト：`python3 -m unittest discover -s . -t .`（ネットワーク不要。ローカルのダミーサーバだけを使います）

## 環境変数

| 変数 | 必須 | 内容 |
|---|---|---|
| `LEAD_DATA_DIR` | 必須 | データ置き場（リポジトリの外） |
| `LEAD_CONTACT` | 任意 | User-Agent に載せる連絡先 |
| `LEAD_TODAY` | 任意 | `YYYY-MM-DD`。今日の日付を固定（再現・テスト用） |
| `CD_BASE_URL` / `CD_API_KEY` | 監視を使うとき | changedetection.io の URL（`http://127.0.0.1:5000`）と API キー。127.0.0.1 以外は `CD_ALLOW_REMOTE=1` が無いと拒否 |
| `LLM_BASE_URL` / `LLM_MODEL` / `LLM_API_KEY` | 任意 | OpenAI 互換の API（例：ローカルの Qwen `http://127.0.0.1:11434/v1`）。未設定ならルールだけで動く |
| `LLM_MAX_ITEMS` | 任意 | 1回のLLM処理の上限件数（既定 50） |
| `LP_BASE_URL` | 任意 | 営業文面に入れる LP の URL（`utm_*` を自動で付ける） |

## データフォルダの構成（`LEAD_DATA_DIR`）

運営者が置くもの：

| ファイル | 内容 |
|---|---|
| `SOURCE_REGISTRY.csv` | 情報源台帳。`自動取得可否` が **可** の行だけ自動取得・監視できる。**条件付き**は `conditions-met.csv` に条件と確認者が記録されたときだけ。不明→手動／不可／対象外は**自動では一切取得しない** |
| `conditions-met.csv` | 列：`情報源ID, 条件, 確認者, 確認日`（4つとも必須）。人が条件を確認した記録 |
| `discovery-seeds.csv` | 列：`seed_url, query, source_id, note`。URL の種は台帳で許可された情報源のものだけ取得。query だけの行・台帳に無い URL は `manual-review.csv` へ（取得しない） |
| `companies-master.csv` | 既存の会社マスタ（`法人名`, `業種区分`, `営業受付条件`, `除外` …） |
| `capability.json` | 工種・エリアの対応力（下記） |
| `sales-refused.csv` | 営業お断りの会社（列：`法人名`, `ホスト`） |
| `live-findings.csv` | 調査済みの実在項目（列：`取得日, 掲載日, 募集期限, 発注元, 所在地, 工種, 募集条件, 応募資格, 情報源URL, 原文引用, ルート, 状態`） |
| `approvals.csv` | 列：`item_id, 判断`。シートで「承認／電話」と判断した item_id（提案文の生成対象を広げる） |
| `webhooks/*.json` | changedetection.io の Webhook を置くフォルダ（処理後は `processed/` へ移動） |

エンジンが作るもの：`fetch-log.csv`（全リクエストの記録）、`candidates.jsonl`、`queue-YYYYMMDD.csv`、`pipeline-rejected.csv`（LEVEL 0 の理由）、`manual-review.csv`（人が見る情報源）、`source-proposals.csv`（新しい情報源の登録案。**自動登録はしない**）、`proposals/`、`proposals-YYYYMMDD.csv`、`export-YYYYMMDD.csv`、`state/`（ホストごとのロック・ペース、監視位置、夜間バッチの状態）、`locks/`。

### capability.json の例

```json
{
  "trades": {"一般的な建物修繕": "confirmed", "内装": "confirmed", "外壁修繕": "confirmed", "屋根": "voice", "小修繕": "voice"},
  "qualifications_held": ["建設業許可"],
  "unstated_qualifications_ok": false
}
```

`confirmed` だけがゲートを通ります。`voice`（口頭のみ）と、書かれていない工種は「確認待ち」。エリアは愛媛県内の20市町（11市・9町）すべてが中核で、ゲートを通ります。愛媛県外や市町を特定できないものは未確認（確認待ち）。

## コマンド

```text
python -m lead_engine discover [--single-view URL]
python -m lead_engine monitor sync | pull | check-defaults [--delete]
python -m lead_engine ingest-findings
python -m lead_engine pipeline [--no-llm]
python -m lead_engine propose
python -m lead_engine export              # リード候補シートへ貼る CSV
python -m lead_engine run-nightly
python -m lead_engine status
python -m lead_engine fetch URL [--single-view]
```

## 取得ポリシー（fetch.py）

- ホスト名は小文字・`www.` 除去でそろえてから間隔を数える（`www.example.jp` と `example.jp` は同じホスト）。
- ホストごとの状態ファイル（`state/hosts/`）を `fcntl` でロックし、別プロセスからも同時に叩かない。
- robots.txt が「200 のテキスト」でなければ **UNKNOWN**。UNKNOWN は**自動取得を許可しない**。例外は、人が手で実行する `--single-view`（同じ URL につき 1 日 1 回まで、記録に残る、スケジュールしない）。
- Crawl-delay を守る（最小 10 秒、UNKNOWN のホストは 15 秒）。検索結果ページは取得しない。401/403/429 を返したホストには再度アクセスしない。
- 名乗る User-Agent（`EhimeLeadEngine/…`）。すべてのリクエストを `fetch-log.csv` に記録する。

## 判定の考え方

- 分類は日本語キーワードのルールが先。LLM は任意で、出力は厳密な JSON。`quote` が原文の**完全一致の部分文字列**でなければ捨てる（捏造防止）。LLM が使えない・不正なときはルールだけで動き、`llm_status` に残す。**LLM は営業の可否を決めない。**
- 需要レベル：3＝具体的な案件・募集、2＝確認できた会社の兆し、1＝通常の候補、0＝無関係・期限切れ・営業お断り・求人。求人は工事の発注ではない。
- 「資格申請」（入札参加資格の受付など）は準備行動であって案件ではない。S1 にならない（優先度 B）。
- ゲート（すべて通過が必要。不明は「確認待ち」）：営業お断りでない／期限が未来または無し／公式の営業・応募窓口がある／エリア／工種（confirmed のみ通過）／応募資格。**スコアが高くてもゲートは覆らない。**
- 優先度：S1 開いている具体的な修繕案件／S2 協力施工業者を募集中の会社／S3 管理・施設運営会社／A 確認できた需要の兆し／B 通常の候補。会社の適合（`company_fit`）と緊急度（`urgency`）は別の列。
- `why_now` は項目の値だけから作る（創作しない）。
- 提案文は確認済みの項目だけから作り、禁止語（実績・件数・即日・24時間・翌日・○日以内・保証・最安・無料・料率の数字など）が自分の文面に入ると生成を失敗させる（原文の引用「…」は対象外）。

運用の手順は `docs/NIGHT_BATCH_RUNBOOK.md`、毎朝の使い方は `docs/DAILY_SALES_WORKFLOW.md` を参照。
