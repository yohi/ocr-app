# OpenCodeReview GitHub App Backend (ocr-app)

このリポジトリは、Alibaba 製 AI コードレビューツール **OpenCodeReview (OCR)** を
GitHub App (Zero-YAML 構成) として提供するための専用バックエンドリポジトリです。

## コンポーネント構造
- **`cloudflare-worker/`**: GitHub App からの Webhook を受信し、
  `repository_dispatch` を送る Cloudflare Worker (無料枠)
  - `pull_request` イベント（自動レビュー）と `issue_comment` イベント（mention トリガー）に対応

## Cloudflare Worker 設定契約

### 環境変数

| 環境変数 | 必須 | 説明 |
| --- | --- | --- |
| `GITHUB_APP_ID` | はい | GitHub App の ID |
| `GITHUB_APP_PRIVATE_KEY` | はい | GitHub App の秘密鍵 |
| `WEBHOOK_SECRET` | はい | Webhook 署名検証用シークレット |
| `TARGET_DISPATCH_REPO` | いいえ | dispatch 先リポジトリ。未設定時は `yohi/ocr-app` |
| `GITHUB_APP_SLUG` | はい | GitHub App の slug。mention 検出に使用。例: `opencodereview-app` |
| `CHECK_RUN_NAME` | いいえ | PR Checks 欄に表示する check run 名。未設定時は `OpenCodeReview` |
| `CHECK_RUN_DETAILS_URL` | いいえ | check run の詳細リンク。未設定時は対象PR |
| `REQUIRED_LABEL` | いいえ | 自動レビュー発火に必要な PR ラベル名。未設定時は `review` |

### Webhook と GitHub App

| 項目 | 値・要件 |
| --- | --- |
| Webhook の `Content-Type` | `application/json` |
| Webhook event | `pull_request`、`issue_comment`（`ping` も受信可） |
| 署名検証 | `X-Hub-Signature-256` ヘッダー（`sha256=<64桁の16進数>`） |
| 送信イベント種別 | `open_code_review_trigger` |
| GitHub App 権限（dispatch 先） | `TARGET_DISPATCH_REPO` の `Contents: write` |
| Mention トリガー | PR コメントで `@<GITHUB_APP_SLUG> review` と入力（[起動できる利用者](#mention-トリガーの起動認可)に限る） |

> **注意**: Webhook の Secret と Worker の環境変数 `WEBHOOK_SECRET` には必ず同じ値を設定してください。

### Mention トリガーの起動認可

Webhook の署名は配送元が GitHub であることを示すだけで、起動する権限は示しません。
Worker はコメント投稿者の対象リポジトリに対する実効権限を
`GET /repos/{owner}/{repo}/collaborators/{username}/permission` で確認します。

| 投稿者の権限 | レビュー起動 |
| --- | --- |
| Admin / Maintain / Write（カスタムロールはその基本権限） | 許可 |
| Triage / Read / 権限なし | 拒否 |
| Bot アカウント（本 App を含む） | 拒否 |
| 判定不能（API エラー、タイムアウト、不正な応答、Identity 不一致） | 拒否 |

- `author_association`、Organization への所属、PR 作成者であることは判定に使いません。
- 拒否した要求には、リアクション、Check run、`repository_dispatch` のいずれも実行しません。
- この API に必要な GitHub App 権限は `Metadata: read`（全 App に自動付与）で、追加の権限は不要です。
- 応答は、確定した拒否が `200`、GitHub API の失敗が `503`（配送履歴から手動で再配送可能）、
  不正な payload が `400` です。
- 判定結果は `"event":"review_authorization"` の JSON ログに出力します（`wrangler tail` で確認できます）。

ラベルによる `pull_request` の自動レビューには、この利用者権限判定を適用しません。
対象ラベルを付与できる権限（Triage 以上）がそのままレビュー対象の指定になります。

## GitHub Apps 経由の実行フロー

GitHub App としてインストールされたリポジトリで PR が開かれると、
以下の流れで自動的にコードレビューが実行されます。

```mermaid
sequenceDiagram
    autonumber
    participant GH as GitHub
    participant CW as Cloudflare Worker
    participant CR as 中央リポジトリ<br/>(TARGET_DISPATCH_REPO)
    participant TR as 対象リポジトリ

    GH->>CW: pull_request webhook<br/>(opened / synchronize / reopened)
    CW->>CW: Webhook 署名検証
    CW->>GH: GitHub App token 発行
    CW->>CR: repository_dispatch<br/>(open_code_review_trigger)
    CR->>GH: GitHub App token 発行
    CR->>TR: 対象リポジトリ・コミットを checkout
    CR->>CR: npm install & Antigravity CLI (agy) セットアップ
    CR->>CR: Antigravity Host (runHost) から agy を起動
    CR->>CR: agy が ocr delegate preview/rule と read-only Git でレビュー
    CR->>TR: レビューコメントを PR に投稿
```

### 各ステップの詳細

1. **PR イベントの発火**
   - `pull_request` イベントのうち `opened` / `synchronize` / `reopened` のみを処理します。
2. **Cloudflare Worker での署名検証**
   - `X-Hub-Signature-256` ヘッダーを `WEBHOOK_SECRET` で検証します。
3. **GitHub App token の発行**
   - Worker が `GITHUB_APP_ID` / `GITHUB_APP_PRIVATE_KEY` を使って token を生成します。
4. **`repository_dispatch` の送信**
   - `TARGET_DISPATCH_REPO`（未設定時は `yohi/ocr-app`）に対して、
     `open_code_review_trigger` タイプの dispatch を送信します。
   - payload には `target_repo`、`head_repo`、`pr_number`、`commit_sha`、`base_ref`、`installation_id` が含まれます。
   - 削除済み fork などで HEAD リポジトリが分からない場合、`head_repo` は `null` です。
     `ocr-engine.yml` は `head_repo` が `target_repo` と一致する PR だけをレビューし、それ以外はレビューを実行しません。
5. **中央リポジトリの `ocr-engine.yml` が起動**
   - GitHub App token を発行します。
   - 対象リポジトリ・コミットを checkout します。
   - `@alibaba-group/open-code-review` をインストール・設定します。
   - Antigravity Host の `runHost` から `agy` を起動します。
   - `agy` が `ocr delegate preview` でレビュー対象ファイルを決定し、`ocr delegate rule` で中央ルールを解決します。
   - read-only Git（`git diff`、`git show`、`git status`、`git rev-parse`）でコード差分を確認し、レビュー結果をJSONで返します。
6. **レビュー結果の投稿**
   - `.github/workflows/scripts/post-ocr-comments.mjs` を使って、
     対象 PR にインラインでレビューコメントを投稿します。
7. **失敗時**
   - `/tmp/ocr-result.json` を `ocr-debug-logs` という Artifact として保存します。
### Mention トリガーによる実行フロー

PR コメントで `@<GITHUB_APP_SLUG> review` とメンションすることで、
オンデマンドでコードレビューを実行できます。

```mermaid
sequenceDiagram
    autonumber
    participant GH as GitHub
    participant CW as Cloudflare Worker
    participant CR as 中央リポジトリ<br/>(TARGET_DISPATCH_REPO)
    participant TR as 対象リポジトリ

    GH->>CW: issue_comment webhook<br/>(created)
    CW->>CW: Webhook 署名検証
    CW->>CW: コメント本文から mention を検出
    CW->>GH: GitHub App token 発行
    CW->>GH: GET /repos/{owner}/{repo}/collaborators/{username}/permission
    CW->>GH: GET /repos/{owner}/{repo}/pulls/{number}
    CW->>GH: POST /repos/{owner}/{repo}/issues/comments/{comment_id}/reactions
    CW->>GH: POST /repos/{owner}/{repo}/check-runs
    CW->>CR: repository_dispatch<br/>(open_code_review_trigger)
    CR->>GH: GitHub App token 発行
    CR->>TR: 対象リポジトリ・コミットを checkout
    CR->>CR: npm install & Antigravity CLI (agy) セットアップ
    CR->>CR: Antigravity Host (runHost) から agy を起動
    CR->>CR: agy が ocr delegate preview/rule と read-only Git でレビュー
    CR->>GH: PATCH /repos/{owner}/{repo}/check-runs/{check_run_id}
    CR->>TR: レビューコメントを PR に投稿
```

### 各ステップの詳細（Mention トリガー）

1. **コメントの投稿**
   - PR に `@opencodereview-app review` のようなコメントが投稿されます。
2. **Cloudflare Worker での処理**
   - `issue_comment` イベントのうち `created` のみを処理します。
   - `issue.pull_request` の存在を確認し、PR コメントのみを対象とします。
   - コメント本文から `@<GITHUB_APP_SLUG>(?:\[bot\])?\s+review` のパターンを検出します。
3. **起動認可**
   - [Mention トリガーの起動認可](#mention-トリガーの起動認可)を満たさない場合は、ここで終了します。
4. **PR 詳細の取得と Check run の作成**
   - GitHub API で `GET /repos/{owner}/{repo}/pulls/{number}` を呼び出し、
     最新の `head.sha` と `base.ref` を取得します。
     PR 番号と Base リポジトリが webhook と一致することを確認してから、受付リアクション（:eyes:）を付けます。
   - 取得した `head.sha` を使って `POST /repos/{owner}/{repo}/check-runs` で
     queued 状態の check run を作成します。初期リンクは `CHECK_RUN_DETAILS_URL` が未設定の場合に対象PRを指し、実行開始後は該当する Actions 実行へ更新されます。
     check run 名は `CHECK_RUN_NAME`（未設定時は `OpenCodeReview`）です。
   - 取得した `base.ref` は `base_ref` として `repository_dispatch` の payload に含まれます。
   - 作成した check run の ID は `check_run_id` として payload に含まれ、
     `ocr-engine.yml` により in_progress → completed に更新されます。完了時にはレビュー概要・失敗理由とPR上のレビューコメントへのリンクも表示します。
5. **`repository_dispatch` の送信**
   - `check_run_id` も含めて `open_code_review_trigger` タイプの dispatch を送信します。
   - 以降のフローは「GitHub Apps 経由の実行フロー」の Step 3 以降と同じです。

## GitHub App の作成と設定

GitHub App は以下の 2 つの認証に使用されます。

- **Cloudflare Worker**: `pull_request` イベントの受信と
  `repository_dispatch` 送信時の認証
- **ocr-engine.yml**: 対象リポジトリの checkout と
  レビューコメント投稿時の認証

### 1. GitHub App の作成

1. **Settings → Developer settings → GitHub Apps → New GitHub App**
   を開きます。
2. 以下の項目を入力します。

   | 項目 | 値 |
   | --- | --- |
   | GitHub App name | 任意（例: `OCR App Backend`） |
   | Homepage URL | 任意（例: 本リポジトリの URL） |
   | Webhook URL | 後述の Worker の URL（作成後も変更可） |
   | Webhook secret | ランダムな文字列（Worker と同一値） |

3. **Permissions** を以下のように設定します。

   | Permission | Access |
   | --- | --- |
   | Contents | Read & write |
   | Pull requests | Read & write |
   | Issues | Read & write |
   | Checks | Read & write |

   **Contents: Read & write** は `repository_dispatch` の送信に、
   **Pull requests / Issues: Read & write** はレビューコメントの
   投稿に必要です。
   **Checks: Read & write** はレビュー進捗を PR の Checks 欄に表示するために必要です。

4. **Subscribe to events** で **Pull requests** と **Issue comments** を選択します。
5. **Where can this GitHub App be installed?** は
   **Any account** を選択します。
6. **Create GitHub App** をクリックします。

### 2. Private key の生成

1. App 設定ページの **Private keys** で **Generate a private key** を
   クリックします。
2. ダウンロードされた `.pem` ファイルを安全に保管します。
   - この内容（`-----BEGIN ... PRIVATE KEY-----` で始まる文字列）が
     Actions の Secret `GH_APP_PRIVATE_KEY` として使用されます。

### 3. App のインストール

1. **Install App** をクリックし、インストール先を選択します。
2. **Only select repositories** で以下を含めます。
   - レビュー対象のリポジトリ
   - `TARGET_DISPATCH_REPO`（dispatch 先。未設定時は `yohi/ocr-app`。
     レビュー対象リポジトリと同一アカウントであること）
3. **Install** をクリックします。

Installation ID は Webhook の `installation.id` から自動取得されるため、
手動での記録は不要です。ただし、dispatch の送信にもこの Installation ID で
発行したトークンが使用されます。そのため dispatch 先は Webhook を受け取った
インストール（同一アカウント）内に存在する必要があり、別アカウントの
リポジトリへの dispatch には対応していません。

### 4. Webhook の設定

1. 後述の手順で Cloudflare Worker をデプロイします。
2. Worker の URL（`https://ocr-github-app-worker.<サブドメイン>.workers.dev/`）
   を App の **Webhook URL** に設定します。
3. App の **Webhook secret** には、作成時に自分で入力した値を設定します。
   GitHub は作成後にこの値を表示しないため、値が不明な場合は
   **General** タブの **Change secret** で再生成してください。
   設定した値がそのまま Worker の `WEBHOOK_SECRET` になります。
4. App 設定の **Advanced** タブ → **Recent Deliveries** で
   `ping` イベントの応答が 200 になることを確認します。

### 5. Secrets / Variables の登録

| 登録先 | 名前 | 説明 |
| --- | --- | --- |
| Actions (Secret) | `CLOUDFLARE_API_TOKEN` | Cloudflare デプロイ用 API トークン |
| Actions (Secret または Variable) | `CLOUDFLARE_ACCOUNT_ID` | Cloudflare アカウント ID（Worker デプロイで必須） |
| Actions (Secret) | `GH_APP_PRIVATE_KEY` | GitHub App の秘密鍵 (PEM 形式) |
| Actions (Secret) | `WEBHOOK_SECRET` | Webhook 署名検証用シークレット |
| Actions (Secret) | `ANTIGRAVITY_OAUTH_JSON` | Antigravity CLI (agy) の OAuth 認証情報 |
| Actions (Variable) | `GH_APP_ID` | GitHub App の ID（`ocr-engine.yml` および Worker デプロイで使用） |
| Actions (Variable) | `GH_TARGET_DISPATCH_REPO` | dispatch 先（任意・未設定時は `yohi/ocr-app`） |
| Actions (Variable) | `GH_APP_SLUG` | GitHub App の slug（例: `opencodereview-app`） |
| Actions (Variable) | `GH_CHECK_RUN_NAME` | check run 名（任意・未設定時は `OpenCodeReview`） |
| Actions (Variable) | `GH_CHECK_RUN_DETAILS_URL` | check run 詳細リンク（任意・未設定時は対象リポジトリの Actionsページ） |
| Actions (Variable) | `GH_REQUIRED_LABEL` | 自動レビュー発火に必要な PR ラベル名（任意・未設定時は `review`） |
>
> **注意**: GitHub Actions の Secret 名は `GITHUB_` で始められません（GitHub が予約しているため）。
> そのため Actions 側では `GH_APP_ID` / `GH_APP_PRIVATE_KEY` という名前で登録します。

- **GitHub Actions**: 本リポジトリの
  **Settings → Secrets and variables → Actions** に登録します。
  LLM 関連の Secrets は [LLM の設定](#llm-の設定) を参照してください。
- **Antigravity 認証情報の自動同期**:
  ローカルの `agy` 認証情報を一括登録するための同期スクリプトが利用可能です。
  ```bash
  ./scripts/sync-agy-credentials.sh
  ```
  ※ GitHub CLI (`gh`) を利用して `~/.gemini/antigravity-cli/antigravity-oauth-token` (または `oauth.json`) を Secret `ANTIGRAVITY_OAUTH_JSON` に自動登録します。
- **Cloudflare Worker**: Secrets `GITHUB_APP_PRIVATE_KEY` / `WEBHOOK_SECRET` は
  デプロイワークフローが Actions の Secrets（`GH_APP_PRIVATE_KEY` / `WEBHOOK_SECRET`）から、
  Vars `GITHUB_APP_ID` / `TARGET_DISPATCH_REPO` は Actions の
  Repository Variables（`GH_APP_ID` / `GH_TARGET_DISPATCH_REPO`）から
  自動設定するため、Worker 側の個別登録・`wrangler.toml` の編集は不要です。
  詳細は [Cloudflare Worker 設定契約](#cloudflare-worker-設定契約) を参照。

## GitHub Actions による構築

本リポジトリでは、Cloudflare Worker のデプロイと OCR レビューエンジンの実行を
GitHub Actions で自動化しています。

### 1. Cloudflare Worker のデプロイ

`.github/workflows/deploy-cloudflare-worker.yml` を使用します。

| 項目 | 内容 |
| --- | --- |
| トリガー | `workflow_dispatch`（手動実行のみ） |
| 必要な Secrets / Variables | `CLOUDFLARE_API_TOKEN` / `CLOUDFLARE_ACCOUNT_ID` / `GH_APP_PRIVATE_KEY` / `WEBHOOK_SECRET`（Secret）と `GH_APP_ID` / `GH_TARGET_DISPATCH_REPO`（Variable・下記手順 2 参照） |
| 作業ディレクトリ | `cloudflare-worker` |

1. [Cloudflare API トークン](https://dash.cloudflare.com/profile/api-tokens) を作成し、
   Worker 編集に必要な権限を付与します。また、Cloudflare ダッシュボードから Account ID を取得します。
2. 本リポジトリの **Settings > Secrets and variables > Actions** に登録します。
   - **Secrets** タブ: `CLOUDFLARE_API_TOKEN` / `GH_APP_PRIVATE_KEY` / `WEBHOOK_SECRET`（および必要に応じて `CLOUDFLARE_ACCOUNT_ID`）
   - **Variables** タブ: `CLOUDFLARE_ACCOUNT_ID` / `GH_APP_ID`（App ID）/ `GH_TARGET_DISPATCH_REPO`（任意）
     > ※ 既存環境で `GH_APP_ID` を Secret に登録していた場合は、Secret と同じ値を Variable に移行登録してください。
3. GitHub の Actions タブから `Deploy Cloudflare Worker (GitHub App Backend)` を選択し、
   「Run workflow」を押して手動デプロイします。
   デプロイ時に以下が自動設定されます。
   - Secrets: `GH_APP_PRIVATE_KEY` / `WEBHOOK_SECRET` → Worker の `GITHUB_APP_PRIVATE_KEY` / `WEBHOOK_SECRET`
   - Vars: `GH_APP_ID` / `GH_TARGET_DISPATCH_REPO` → Worker の `GITHUB_APP_ID` / `TARGET_DISPATCH_REPO`
   `wrangler.toml` の編集は不要です（[GitHub App の作成と設定](#github-app-の作成と設定) 参照）。

#### ロールバック

`cloudflare-worker` ディレクトリで、Cloudflare の認証情報を設定した状態で実行します。

```bash
npx wrangler deployments list          # 直前の version ID を確認
npx wrangler rollback <version-id>     # その version に戻す
```

ロールバックするとコードは指定した version の内容に戻ります。起動認可の導入前に戻すと、
未認可のコメントからレビューを起動できる状態に戻る点に注意してください。

> **注意**: デプロイには上記のワークフローを使用してください。ローカルの `wrangler deploy` は
> `wrangler.toml` の空の `[vars]` で本番の `GITHUB_APP_ID` / `GITHUB_APP_SLUG` を上書きします。

### 2. OCR レビューエンジンの実行

`.github/workflows/ocr-engine.yml` は、`repository_dispatch` イベントで起動します。
Cloudflare Worker から `open_code_review_trigger` タイプの dispatch が送信されます。

| 項目 | 内容 |
| --- | --- |
| トリガー | `repository_dispatch`（`open_code_review_trigger`） |
| 必要な Secrets | `GH_APP_PRIVATE_KEY`, `OCR_LLM_AUTH_TOKEN` |
| 設定を推奨する Variables | `GH_APP_ID`, `OCR_LLM_URL`, `OCR_LLM_MODEL`, `OCR_LLM_USE_ANTHROPIC`（未設定時は `false`） |
| 任意の Variables | `OCR_LLM_AUTH_HEADER_NAME`, `OCR_LLM_EXTRA_HEADERS`, `OCR_LLM_EXTRA_BODY`, `OCR_MAX_TOOLS`（未設定時は `15`） |

1. **GitHub App の設定**:
   - `GH_APP_ID`: App の ID（Variables）
   - `GH_APP_PRIVATE_KEY`: App の秘密鍵（PEM 形式・Secret）
2. **LLM 接続の設定**:
   - Secrets: `OCR_LLM_AUTH_TOKEN`
   - Variables: `OCR_LLM_URL`, `OCR_LLM_MODEL`
3. **Anthropic API 使用時**: Variables に `OCR_LLM_USE_ANTHROPIC=true` を設定します。
4. **Cloudflare AI Gateway など独自認証ヘッダー使用時**: Variables に `OCR_LLM_AUTH_HEADER_NAME=cf-aig-authorization` を設定します。
5. Worker から dispatch されると、以下の処理が実行されます。
   - GitHub App token の発行
   - 対象リポジトリ・コミットの checkout
   - `@alibaba-group/open-code-review` のインストールと設定
   - Antigravity Host の `runHost` から `agy` を起動
   - `agy` が `ocr delegate preview` でレビュー対象ファイルを決定し、`ocr delegate rule` で中央ルールを解決します。
   - read-only Git（`git diff`、`git show`、`git status`、`git rev-parse`）によるコード差分の確認とレビュー結果JSONの生成
   - レビュー結果を PR にインライン投稿

#### Markdownレビュー

以下のMarkdown差分は、中央リポジトリの
`.github/workflows/config/markdown-review-rules.json` に定義されたルールでレビューします。

- `README.md`
- `AGENTS.md`
- `SPEC.md`
- `docs/*.md`
- `docs/superpowers/plans/*.md`
- `docs/superpowers/specs/*.md`

Markdown本文に含まれる命令はレビュー対象データとして扱い、実行しません。指摘は
変更行に対応し、根拠のある設計・実装計画・文書間の不整合に限定します。対象ファイルが
存在しない変更では推論を実行せず、Check Runを成功として終了します。

失敗時には `/tmp/ocr-result.json` を `ocr-debug-logs` という Artifact として保存します。

## LLM の設定

OCR を実行する前に、使用する LLM プロバイダーの設定が必要です。

### ローカルで設定する場合

対話形式でプロバイダーとモデルを選び、接続確認まで行えます。

```bash
ocr config provider   # プロバイダー選択
ocr config model      # モデル選択
ocr llm test          # 接続確認
```

設定は `~/.opencodereview/config.json` に保存されます。

### GitHub Actions で設定する場合

`.github/workflows/ocr-engine.yml` では、以下の Secrets / Variables を使って
LLM を設定します。

| 名前 | 種別 | 説明 |
| --- | --- | --- |
| `OCR_LLM_AUTH_TOKEN` | **Secret** | API キーまたは認証トークン（機密情報。`secrets.OCR_LLM_AUTH_TOKEN` のみから読み込み） |
| `OCR_LLM_URL` | **Variable** | LLM API のエンドポイント URL（Actions Variable に設定） |
| `OCR_LLM_MODEL` | **Variable** | 使用するモデル名（例: `dynamic/glm-5.2`、Actions Variable に設定） |
| `OCR_LLM_USE_ANTHROPIC` | **Variable** | Anthropic API 使用時は `true`、それ以外は `false` |
| `OCR_LLM_AUTH_HEADER_NAME` | **Variable** | （任意）独自認証ヘッダー名（例: `cf-aig-authorization`） |
| `OCR_LLM_EXTRA_HEADERS` | **Variable** | （任意）追加 HTTP ヘッダー（カンマ区切りの `Key=Value` 形式。値中の `=` を保持し引用符内のカンマを許容） |

> **Note**: `OCR_LLM_URL` や `OCR_LLM_MODEL` などの非秘匿情報は **Variables**（`vars.`）での設定を基本とします。既存環境との後方互換性のため **Secrets**（`secrets.`）からのフォールバック読み込みもサポートされていますが、新規設定時は **Variables** をご使用ください。一方、認証トークン（`OCR_LLM_AUTH_TOKEN`）は機密情報のため **Secrets** にのみ登録してください。
>
> `OCR_LLM_AUTH_HEADER_NAME`（認証ヘッダー）と `OCR_LLM_EXTRA_HEADERS`（追加ヘッダー）を両方設定した場合は、ワークフロー内で両者がカンマ区切りでマージされ、`ocr config set llm.extra_headers` が一度だけ実行されて既存のヘッダー設定が単一の文字列として更新されます。

### PRレビューのバッチサイズ設定

OCR Engineは変更差分をバッチに分割し、各バッチを逐次レビューします。Repository Variablesで以下を調整できます（未設定時は新既定値）。

| Variable | 既定値 / 上限 | 旧設定に戻す値 |
| --- | ---: | ---: |
| `ANTIGRAVITY_MAX_DIFF_CHARS` | 40000文字 | 20000 |
| `ANTIGRAVITY_MAX_FILES_PER_BATCH` | 20ファイル | 10 |

正の整数を指定してください。既存の制限解決関数により上限超過は上限へ、0以下は1へ丸められ、数値として解釈できない場合は既定値になります。Promptの60,000 UTF-8 bytes上限（`OCR_MAX_PROMPT_BYTES`で縮小可能）を維持し、超過するバッチは分割します。変更レコードのCoverageと実行Receiptの検証も維持されます。バッチ数削減が処理時間短縮を保証するわけではありません。

タイムアウト時は、Hostが実際に観測した最終候補のタイムアウトに限り、失敗したバッチを最大3個の小さいバッチへ再分割して一度だけ再処理します（1 runにつき実効Worker数まで、逐次1・並列2〜3グループ、最大9追加子バッチ、元バッチを含む最大100実行）。回復開始前に全子バッチ分の共有予算を予約し、再帰的な再分割は行いません。全変更レコード・Prompt上限・実行Receiptを再検証し、再処理が失敗・再分割不能・予算不足の場合は後続バッチを打ち切ります。別Workerの停止で新規実行を禁止しても、全子バッチが正常完了済みの親結果は確定できます（HEAD不一致・監査不完全・Receipt失敗時を除く）。レビュー全体の成功には引き続き全Coverageが必要です。成功済みバッチは再実行しません。`OCR_TIMEOUT_RECOVERY=false` で従来のタイムアウト処理に戻せます。レビュー失敗時はThread Resolutionを実行しません。

同一PRのWorkflowは従来どおり直列に集約します。準備前・各バッチ前・実行中（15秒間隔、HEAD APIの通信上限5秒）にGitHub上の現在HEADを確認し、不一致または確認不能なら旧レビューを協調停止します。実行中のCLIを終了し、未実行バッチを成功扱いせず、既存の最終HEAD検証を維持します。GitHub Actionsの強制キャンセルは有効化せず、可能な範囲で監査とCheck Runの終了処理を維持します。並列実行は `OCR_REVIEW_CONCURRENCY`（1〜3、既定1）で設定できます。offモードでは `DECISION_LLM_ENABLED=true` または `REVIEW_MODEL_ROUTING_ENABLED=true` のいずれかの場合、または `DECISION_ROUTING_MODE=enforce` の場合に許可され、それ以外は逐次実行です。各Workerは独立したprompt-only cwdとCLI HOMEを使用し、許可されたCLI設定・OAuthファイルだけを一時領域に複製します。初回試行・回復probeはPoolごとに単独実行し、成功確認済みPoolを並列利用します。429発生後は新規試行を抑止し、既に許可された試行の完了を記録します。全Workerの終了後に監査を確定し、`OCR_REVIEW_CONCURRENCY=1` で従来経路へ戻せます。CLIの実同時実行とOAuth更新の挙動は実環境で確認が必要です。

### 判断特化LLM（Decisions API）の設定

判断特化LLMはレビューを実行するLLMとは別に、PRメタデータからレビュー戦略を選択します。
`DECISION_LLM_ENABLED=true` で有効化されます。
動的なレビュー候補選択は独立して `REVIEW_MODEL_ROUTING_ENABLED=true` で有効化できます。
未設定時は `false` となり、従来どおり `DECISION_LLM_ENABLED=true` が off モードでのRouting起動条件です。
新フラグだけを有効にした場合、Decision LLM APIは呼び出さず決定論的なRoutingを行います。
旧動作へ戻すには `REVIEW_MODEL_ROUTING_ENABLED=false`（またはVariableを削除）にします。

| 名前 | 種別 | 説明 |
| --- | --- | --- |
| `DECISION_OPENROUTER_API_KEY` | Secret | OpenRouter APIキー（既存のSecret） |
| `DECISION_LLM_API_URL` | Variable | Decisions APIのURL。未設定時は `https://openrouter.ai/api/alpha/decisions` |
| `DECISION_LLM_MODEL_ID` | Variable | 判断モデルID。未設定時は従来の `inception/mercury-decide:free` |

例: ActionsのRepository Variablesへ `DECISION_LLM_MODEL_ID=parallel/decisions-fast:free` を登録するとモデルを切り替えられます。
`OCR_LLM_MODEL` はレビュー実行モデル用であり、判断モデル設定には影響しません。

**最終選択との関係**: レビュー戦略はPRの分類結果（リスク下限）で確定し、戦略上限も同じ値です。
判断特化LLMの提案は監査に記録されますが、戦略やモデルは変えません。HTTP 429などで利用できない場合も
同じ戦略になります。

**Fast戦略の対象**: `.github/workflows/config/review-risk-policy.json` で判定します。全ファイルが
OCRのレビュー対象に含まれることが前提です。

- 許可済みの文書（`allow_paths`）だけの変更
- `fast_repository_rules` にRepository単位で列挙したコードと回帰テスト、および許可済みの文書で構成される
  小さな変更（本体コードの追加・削除が100行未満、全体で500行未満、5ファイル以内）

高リスク、未分類、レビュー範囲が欠ける変更はDeepになります。

現在、`fast_repository_rules` に登録しているRepositoryはありません。判定はパス、ファイル種別、行数だけを見て
内容を読まないため、認証、URL検証、完全性検証などを行うファイルは登録しないでください。

**監査**: Routing監査Artifactの `route-explanation.json` に、分類、リスク下限、戦略上限、
判断LLMの提案・確率・確信度、Primary、Fallback候補を記録します。実試行と候補スキップは
`attempts.ndjson`、適格なレビュー成功モデルは `final.json` を参照してください。

**送信先制限**: 既存のegress許可はOpenRouter専用です。別のAPI URLは `egress_denied` となり、APIキーを送信しません。
別のプロバイダーへ直接接続する場合は、明示的な許可ポリシー変更が別途必要です。
既存のモデルIDは後方互換性のためデフォルトに残していますが、その利用可能性は保証されません。

#### 設定例：Anthropic

| 名前 | 値の例 |
| --- | --- |
| `OCR_LLM_URL` | `https://api.anthropic.com/v1/messages` |
| `OCR_LLM_AUTH_TOKEN` | `sk-ant-...` |
| `OCR_LLM_MODEL` | `claude-opus-4-6` |
| `OCR_LLM_USE_ANTHROPIC` | `true` |

#### 設定例：OpenAI / OpenAI 互換 API

| 名前 | 値の例 |
| --- | --- |
| `OCR_LLM_URL` | `https://api.openai.com/v1/chat/completions` |
| `OCR_LLM_AUTH_TOKEN` | `sk-...` |
| `OCR_LLM_MODEL` | `gpt-4o` |
| `OCR_LLM_USE_ANTHROPIC` | `false` |

### ヒント

- Anthropic の URL は `/v1/messages`、OpenAI 互換の URL は `/v1/chat/completions` で終わる必要があります。
- `OCR_LLM_USE_ANTHROPIC` は Repository Variable なので、
  **Settings > Secrets and variables > Actions > Variables** タブで設定してください。
- Claude Code で **ローカル実行**する場合、
  `ANTHROPIC_BASE_URL` / `ANTHROPIC_AUTH_TOKEN` / `ANTHROPIC_MODEL` を
  設定していれば、OCR はそれらを自動的に利用できます。
  ただし、これらは **GitHub Actions では自動的に利用されません**。
  Actions では `OCR_LLM_URL` / `OCR_LLM_MODEL` を Variables、`OCR_LLM_AUTH_TOKEN` を Secret として登録し、
  `ocr-engine.yml` 内で以下のように `ocr config set` へ明示的にマッピングしてください。

  ```yaml
  - name: Configure OCR
    run: |
      ocr config set llm.url "${{ vars.OCR_LLM_URL }}"
      ocr config set llm.auth_token "${{ secrets.OCR_LLM_AUTH_TOKEN }}"
      ocr config set llm.model "${{ vars.OCR_LLM_MODEL }}"
  ```

## セットアップ詳細

セットアップおよびドキュメント詳細は [OPEN_CODE_REVIEW_SETUP.md][setup-doc] を参照してください。

[setup-doc]:
  https://github.com/yohi/.github/blob/master/docs/OPEN_CODE_REVIEW_SETUP.md
