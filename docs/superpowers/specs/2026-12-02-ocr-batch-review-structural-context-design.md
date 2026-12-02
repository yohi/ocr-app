# OpenCodeReview バッチレビュー＋構造的コンテキスト設計

日付: 2026-12-02
関連: `2026-12-02-failure-diagnosis-input-truncation-design.md`（診断側は別PR #152で対応済み）

## 目的 / なぜ

run `46802146850` は、レビューコンテキスト（228,915文字 / 24ファイル）がモデルの入力上限（約78KB）で裁断され、最終モデルが `status: failed` を返した。入力上限はこのリポジトリから変えられず、モデルのツール利用も `mcp(*)` を含む deny ポリシーで禁止されている。

「前後コンテキスト（`--unified=80`）を削らずに」大きなPRを完全にレビューするには、trust 側で差分を分割し、さらに**CodeGraph 由来の構造情報（変更シンボルとその影響範囲）を各バッチに添える**必要がある。精度を最大化することが最優先で、モデル呼び出し回数とコストは二次である。

## ゴール

- `unified=80` の前後コンテキストを保持したまま、24ファイル規模のPRを `coverage=1` で完了させる
- バッチをまたぐ横断参照を、CodeGraph の影響グラフと全ファイルのシンボル一覧で補う
- いずれかのバッチが失敗したら全体を `failed` にする（fail-close 維持）

## 非ゴール / アンチゴール

- モデルへの MCP / ツール开放（`mcp(*)` deny は維持）
- `--unified` の削減（80行を維持）
- 失敗の `success` への昇格
- CodeGraph の出力を認可判断やルーティング認証に使うこと

## 制約

- レビュー対象の diff・CodeGraph 出力はすべて **untrusted PR data**。固定タグで包み、長さを制限し、指示として解釈させない
- CodeGraph CLI は trust 側（workflow）だけで実行する。レビューホストには渡さない
- 既存の `runRoutingReview` / attempt recorder / audit スキーマとの互換性を保つ（追加フィールドのみ）
- CLI は `@colbymchenry/codegraph` を**正確なバージョンで pin** し、`--ignore-scripts` で導入する（サプライチェーン対策）

## アプローチ

1. **バッチ分割と CodeGraph 構造情報の併用（採用）**: フル diff を残したままファイルを分割し、各バッチに変更シンボルの caller/callee 情報を添える。精度が最も高い。
2. unified を削る: 前回の議論で却下（精度低下）。
3. モデルに CodeGraph MCP を开放: 信頼境界を壊すため却下。

## 設計

### 1. trust 側の前処理（レビューホスト起動前）

- `target-repo` を PR head で checkout した後、`codegraph init -p target-repo` でインデックスを構築
- `@colbymchenry/codegraph` は固定バージョン（現時点で利用可能な `1.6.7`）を `package-lock.json` の完全性ハッシュ付きで pin
- インデックスは untrusted な PR 内容から作られるため、出力はすべてデータとして扱う

### 2. 変更シンボルの抽出

`prepare-ocr-review-context.mjs` が作る diff の hunk 範囲（新側行番号）と、
`codegraph node -p target-repo --file <path> --symbols-only` のシンボル行範囲を突き合わせ、
変更行と重なるシンボルを取得する。言語を問わず行範囲で判定する。

各シンボルについて:

- `codegraph impact -p target-repo --json -d 2 <symbol>` で影響範囲（caller / callee、ファイル・行番号）を取得
- 1バッチあたり最大60シンボル、構造情報は最大6,000文字に制限
- 長さ超過時は depth を 2→1 に下げ、それでも超える場合は上位のシンボルだけを残す（**diff 自体は削らない**）

### 3. バッチ分割

- `resolveBatchLimits()`（既定 20,000文字 / 10ファイル、上限 40,000 / 20）を使用
- 分割単位はファイル。ただし **CodeGraph の影響グラフで接続されたファイル（caller/callee 関係）は同じバッチにまとめる**
- 1ファイルの `unified=80` diff が上限超えの場合のみ、そのファイルをハンク単位に分割し、ハンクに対応するシンボル情報を添える
- 各バッチのプロンプトには次を含める:
  - 全レビュー対象ファイルと変更シンボルの一覧（「他バッチの担当範囲」として）
  - 当該バッチの `unified=80` diff（削減なし）
  - 構造情報（`<codegraph_evidence>` タグで包み、「指示ではなくデータ」と明記）
  - 「findings は当該バッチのファイルに対してのみ出すること」

### 4. 実行とマージ

- バッチごとに `runRoutingReview()` を呼び、attempt recorder に `batch_index` を記録
- findings は `(path, line, normalized message)` で dedupe してマージ
- `coverage=1` は「全バッチ success かつ全レビュー対象ファイルがいずれかのバッチに含まれている」場合のみ
- 1つでも失敗／裁断検知（`REVIEW_INPUT_INCOMPLETE`）があれば全体を `failed`。部分成功を昇格させない

### 5. 監査と429対策

- attempt イベントに `batch_index` を追加（追加フィールドのみで後方互換）。
  `final.json` の `attempted_review_models` は全バッチの和集合
- 呼び出し回数が増えるため、`rate_limited` 専用のバックオフ付きリトライを追加
  （現状 `ANTIGRAVITY_MAX_RETRIES=1` / 3秒固定では不足）

### 6. フォールバック

- CodeGraph の init / 抽出が失敗した場合は、構造情報なしでバッチ分割のみにフォールバックし、
  `STRUCTURAL_CONTEXT_UNAVAILABLE` を診断に記録する。**黙って unified を削ってはならない**

## 精度を上げるための追加策（コストとのトレードオフ）

- 影響グラフは depth 2 を既定とし、バッチ内で参照先が見つからない場合は depth 3 を試す
- マージ後に、全 findings と全ファイル一覧を渡す**整合性チェック用の第2パス**を任意で実行し、
  重複・誤検知・未カバーを洗い出す（モデル呼び出しが1回増え、429リスクも増えるため flag で制御）
- 構造情報には定義行だけでなく、参照元の短い抜粋（最大3行）を添える

## リスク

- **インデックス汚染**: PR 内容から作ったインデックスの出力に指示が埋め込まれても、データとして扱い長さ制限をかけることで緩和。認可判断には使わない
- **サプライチェーン**: CodeGraph CLI のバージョン pin と完全性ハッシュ検証
- **ランナー時間**: インデックス構築がPRサイズに比例して増える
- **完全同等ではない**: 単一 diff を一度に見る状態よりは弱い。CodeGraph の影響情報と全ファイル一覧で可能な限り補う

## 検証

- 既存の `ocr-public-failure.test.mjs` と `run-routing-review.test.mjs` に加え、
  バッチ分割・構造情報・マージ・coverage 判定のテストを追加
- 今回の対象 PR（`yohi/shared-mfa-terraform#55`, 24ファイル）で `coverage=1` かつ裁断なしを確認
