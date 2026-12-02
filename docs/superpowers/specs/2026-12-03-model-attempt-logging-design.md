# 2026-12-03 CI ログへの利用モデル出力 — 短い設計

## 目的 / なぜ

run 46951507799 では `RESOURCE_EXHAUSTED / 429` が記録されたが、公開診断に行番号・ exit code はあっても**モデル名がなかった**。結果として「Gemini の枠が残っているのに 429 が出た」のか「Claude 側の 429 の afterward Gemini にフォールバックしたのか」をログだけでは判定できず、実行を長く見てキャンセルしてしまった。各試行で使用するモデルを CI ログに出力し、失敗してもフォールバックの推移を追えるようにする。

## ゴール / 非ゴール / アンチゴール

- ゴール: レビュー実行の**全試行**について、開始時に `model` と `attempt` が Actions ログに残ること。成功した試行も残ること。
- 非ゴール: チェックランの公開診断内容の変更、監査レコードのスキーマ変更、ルーティング挙動の変更。
- アンチゴール: モデル名に起因するログ注入、シークレットやプロンプト本文の出力。

## 制約

- 公開診断は固定 enum のみという設計方針がある。モデル ID は catalog / run-bound route 由来の値だが、出力前に厳密な正規表現で検証し、不正値は固定トークンに落とす。
- ワークフローの `onDiagnostic` は既存 2 種類の行しかログに流さない（`.github/workflows/ocr-engine.yml:485-489`）。新しい行はここを通す必要がある。
- 成功した試行は既存の `ANTIGRAVITY_HOST_DIAGNOSTIC` を出さない。したがって「成功モデル」をログで見るには、開始時の行が必須。

## 検討した方法と選択

- A: 既存 `ANTIGRAVITY_HOST_DIAGNOSTIC` に `model=` を追加。変更は小さいが失敗時のみで、成功モデルが分からない。目的を満たさない。
- **B（選択）: 新行 `OCR_MODEL_ATTEMPT model=<id> attempt=<n> phase=start` を各試行の開始時に出力。** 失敗・成功の別なく残り、「今どのモデルを待っているか」も分かる。host 側 emit、パーサー、workflow の via 書換え、テストが必要。
- C: 選択ルートを 1 行だけ出力。最小だがフォールバックの推移が見えない。

## 実装の詳細（B）

1. `.github/workflows/scripts/ocr-public-failure.mjs`
   - `parseModelAttemptDiagnostic(line)` を追加。`OCR_MODEL_ATTEMPT model=([A-Za-z0-9._:/+-]{1,128}|unavailable) attempt=[1-9][0-9]{0,3} phase=start` の完全一致のみ受け付け、それ以外は `null`。
   - 既存の公開診断（`publicFailureDiagnosticFromEnv`）には手を入れない。
2. `.github/workflows/scripts/antigravity-host.mjs`
   - `runMode` のループ内、`currentIndex` 採番直後（子プロセス spawn 前）に `onDiagnostic(...)` でモデル試行行を emit。
   - モデル ID は `^[A-Za-z0-9][A-Za-z0-9._:/+-]{0,127}$` で検証し、不合格なら `unavailable` を出力。
   - 行の生成は `onDiagnostic` 経由（既存の診断と同じ経路）。生の例外や stdout は出さない。
3. `.github/workflows/ocr-engine.yml`
   - `onDiagnostic` に `parseModelAttemptDiagnostic` を追加し、3 種類のいずれかなら `console.error(line)` する。
   - `GITHUB_ENV` への書き込みは既存 2 種類のみのまま（今回はログのみ）。
4. テスト
   - `antigravity-host.test.mjs`: 各試行で開始行が出ること、成功ケースでも出ること、不正モデル ID が `unavailable` になること。
   - `ocr-public-failure.test.mjs`: パーサーの受け付け/拒否（改行・过量長・未知 enum の拒否）。
   - `ocr-routing-entrypoints.test.mjs`: `ocr-public-failure.mjs` のモックに新パーサーを追加。

## 残る判断

なし。実装は writing-plans → 実行の流れで行う。
