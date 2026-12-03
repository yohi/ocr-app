# OCR-App — CodeGraph Review Intelligence Phase A Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking. Owner承認前に実行しない。

**Goal:** 安価なLLMに変更箇所と必要な関連証拠を提供し、既存レビュー基盤の安全性を維持して品質向上を実証する。

**Architecture:** 固定M/Hから変更正本とCodeGraph証拠を構築。共通Evidenceを決定的に選択・分割し、既存Engineへ渡す。構造解析失敗はfallback、差分欠落・権限不一致はFail-Closed。

**Tech Stack:** Node.js ESM、node:test、Git、既存CodeGraph 1.6.7、GitHub Actions。

**Spec:** [設計仕様書](../specs/2026-12-03-codegraph-review-intelligence-design.md)

## Global Constraints

- Baseline: df12df0cd8c954e8f40dfb0cdad52ab5d238eef4。実装開始時にbranch/headを確認し、別変更との衝突があれば限定して調整。
- 固定base tip B、head H、merge-base M。旧側はM。全変更レコード・予定batch成功必須。
- 60,000 UTF-8 bytes（より厳しい既存設定優先）、20,000差分文字/10ファイル初期soft grouping、100batch上限。CodeGraph 1.6.7、depth 2、最大60対象ファイル、CLI timeout 5秒/1 MiB、全体180秒（初期値）。
- 追加ソース送信は既定拒否。既存承認・source manifest束縛・認定・429・terminal・監査・ツール禁止を維持。実モデル有効化と送信拡大は別承認。
- Phase B（#156）対象外。PRコード実行禁止。CI・既存テストの回帰を新規と既知失敗に分ける。変更は限定し、独立レビューをTaskごとに機械的に追加しない。
- Ownerが実装を承認したら作業branchを使用。Task間の検証・commitは論理単位で、必要なら同一PRにまとめる。自動merge/releaseなし。

## File Map

以下の新規ファイルはすべて .github/workflows/scripts/ 配下。既存のprepare-ocr-review-context.mjs、ocr-diff-files.mjs、build-structural-context.mjs、ocr-structural-context.mjs、ocr-review-batches.mjs、run-batched-review.mjs、ocr-prompt-budget.mjsおよび対応.test.mjsを限定変更。新規ocr-review-evidence.mjs（正規化）、ocr-review-context-compiler.mjs（選択/分割/予算）、ocr-codegraph-benchmark.mjs（offline比較fixture・集計）、各対応.test.mjs。統合は.github/workflows/ocr-engine.ymlと既存ocr-review-pipeline.test.mjs、ocr-routing-workflow.test.mjs。実CLI fixtureはscripts/fixtures/下、実証結果はdocs/superpowers/evidence/に記録。実際のテスト基盤と既存CIのコマンドを事前確認して再利用する。

## Review Focus

- base tip移動、複数merge-base、旧側をbase tipと誤認 → Task 1の固定identityテスト。
- 長い関数内部・同名・ID欠落・timeout → Task 2の実fixtureと縮退テスト。
- symlink/submodule、秘密・除外、未承認未変更ソース → Task 3の送信境界テスト。
- UTF-8とJSON escapeで上限超過、同一fileの一部hunk欠落 → Task 4の予算・正本照合テスト。
- 429で後続batch未実行、source manifest変更で旧承認無効 → Task 5の統合テスト。

## Task 1: 固定snapshotと変更正本

**Files:** prepare-ocr-review-context.mjs、ocr-diff-files.mjs、各.test.mjs。

**Interfaces:** resolveReviewSnapshots({baseRef,commitSha,cwd,runCommand}) -> Promise<{baseTipSha,mergeBaseSha,headSha}>。extractChangeRecords({diff,snapshots}) -> {records,complete,issues}。recordはid、path、oldPath/newPath、side、line、kind、contentを持つ。mode/rename-only等のmetadata recordも一意IDを持つ。idは固定SHA・path・種別・座標・内容・出現ordinalから決定する。

- [ ] RED: 三点差分の旧側がMであるfixtureでB!=M、H固定、base ref再解決なしをassert。複数merge-base/欠落はreject。80行contextを変更に数えず、追加削除・rename・同名内容の別行・mode-onlyのIDが異なること、曖昧な対象はcomplete=falseをassert。
- [ ] `node --test .github/workflows/scripts/prepare-ocr-review-context.test.mjs .github/workflows/scripts/ocr-diff-files.test.mjs` で新規test RED確認。
- [ ] 固定M/Hでunified=0正本と既存fallback差分を生成。literal pathspec、no-ext-diff、no-textconvを使用。既存buildReviewContext結果へのadditive fieldとしてsnapshots/recordsを追加し、既存diff互換を保つ。差分metadataの既存契約確認、判別不能時は失敗。
- [ ] 同コマンド GREEN、旧テストの回帰確認。
- [ ] 対象ファイルのみcommit（feat: bind review changes to immutable snapshots）。

## Task 2: CodeGraph Adapterの精度改善

**Files:** build-structural-context.mjs、ocr-structural-context.mjs、各.test.mjs、fixtures/codegraph-*。

**Interfaces:** resolveChangedSymbols({records,symbols}) -> {selected,unresolved}。parseGraphRelations({impactJson,anchor}) -> {relations,issues}。buildStructuralContext({context,cliPath,root,runCommand}) -> 既存fields＋evidence/statusByFile。symbol rangeは実CLIで確認した値のみ。snapshot間の一致は確実な対応のみ。

- [ ] 固定1.6.7実CLIを安全なsynthetic repoで試し、node、impact、範囲・関連情報の取得方法と実出力をfixture化。callee等が取得不可なら事実を記録してUNKNOWNとする。実CLIが使えなければ未実証とし推測コマンドを実装しない。
- [ ] RED: 10–150行の関数内120行変更、削除側M、同名複数、ID付きdefinitions.affected、top-level IDなし、calls方向・imports、ambiguity、timeout/60ファイル上限/180秒全体上限をassert。片側失敗時にpartial、関係なしとは報告しない。
- [ ] `node --test .github/workflows/scripts/build-structural-context.test.mjs .github/workflows/scripts/ocr-structural-context.test.mjs` RED確認。
- [ ] H基本・必要時Mの受動index。固定snapshotのみ、制約付きCLI、正確な範囲とエッジの照合。depth 2、5秒/1 MiB、60対象/180秒上限を適用。不確実な範囲・関係はfallbackへ。関連テストの観測/推定を区別。
- [ ] 同コマンド GREEN、実fixtureの期待値確認。
- [ ] 対象ファイルのみcommit（feat: resolve codegraph evidence accurately）。

## Task 3: Evidence正規化とソース送信境界

**Files:** 新規ocr-review-evidence.mjs/.test.mjs、必要なAdapter連携。

**Interfaces:** normalizeEvidence({records,snapshots}) -> {evidence,issues}（spec §4 v1）。selectAuthorizedSource({evidence,snapshots,readBlob,authorizeSource}) -> {source,reason}。readBlobは固定commitのblob mode/id/bytesを返す信頼側adapter。authorizeSourceは既存承認経路でrepo・snapshot・path・送信先・効果を検証する関数。未供給・不明・拒否はsourceなし。

- [ ] RED: 通常blob・行範囲一致時のみ許可、未承認、別SHA、外部path、symlink 120000、submodule 160000、秘密扱い/除外path、不正UTF-8、巨大blobは拒否。モデル入力に禁止sourceが含まれない。certaintyとconfidenceを混同しない。
- [ ] `node --test .github/workflows/scripts/ocr-review-evidence.test.mjs` RED確認（未作成時はtest file作成後）。
- [ ] 正規化・blob provenance・範囲検証を実装。既存承認が追加sourceを許す証拠がない場合はdenyを維持。承認設定やモデル認定の自動変更は行わない。source取得/送信は別々に制御。
- [ ] 同コマンド GREEN。不信文字列が命令として扱われず、ログにsourceが出ないことを確認。
- [ ] 対象ファイルのみcommit（feat: normalize and authorize review evidence）。

## Task 4: 意味的Compilerと差分保全batch

**Files:** 新規ocr-review-context-compiler.mjs/.test.mjs、ocr-review-batches.mjs/.test.mjs、ocr-prompt-budget.mjs/.test.mjs。

**Interfaces:** compileReviewBatches({context,evidence,limits,renderPrompt}) -> {batches,coverage,diagnostics}。batchはid、files、recordIds、diff、evidence、promptBytesを持つ。verifyChangeCoverage({expectedRecords,batches}) -> {complete,missing,unexpected,duplicate}。renderPromptは実際の最終文字列を返す注入関数。

- [ ] RED: P0全量・P1〜P4順、同順位安定、関連証拠重複排除、未変更fileがreviewableに入らないこと。unified=80 fallbackは同M/Hで縮退しP0欠落なし。60,000bytesちょうど許可/60,001拒否、CJK・escape込み、巨大単一行拒否、同一file複数hunkの一部欠落/重複検出、連結成分超過分割、100batch超過拒否をassert。
- [ ] `node --test .github/workflows/scripts/ocr-review-context-compiler.test.mjs .github/workflows/scripts/ocr-review-batches.test.mjs .github/workflows/scripts/ocr-prompt-budget.test.mjs` RED確認。
- [ ] P0を固定、依存関係を考慮してgrouping、残予算に完全なevidence recordを採用。実render後にbytesを検証。必要なら再分割し全変更の多重集合を照合。解析不可の箇所は既存80/20/3/0 contextを予算内で利用。必須差分の切断禁止。診断は理由・件数のみ。
- [ ] 同コマンド GREEN、deterministic再実行で同batch構成を確認。
- [ ] 対象ファイルのみcommit（feat: compile semantic review batches）。

## Task 5: Engine統合と安全性回帰

**Files:** .github/workflows/ocr-engine.yml、run-batched-review.mjs/.test.mjs、ocr-review-pipeline.test.mjs、ocr-routing-workflow.test.mjs。必要な既存manifest/監査テスト追加のみ。承認registry・dossierを変更しない。

**Interfaces:** Task 4のcompileReviewBatches出力を既存runBatchedReviewへ接続。予定batch ID/recordIdsと成功結果をtrusted runner側で関連付け、既存外部result schemaは維持。既存validateReviewResult等へ既存形式を渡す。

- [ ] RED: 正本一致＋全予定batch successのみcoverage=1。429停止で未実行batchが同一fileでもfailed、欠落・重複batch failed、空対象skipped。構造Unavailableでも完全差分でfallback成功。未承認sourceが実renderに現れない。新source manifestと旧approvalの不一致で既存起動拒否をassert。
- [ ] `node --test .github/workflows/scripts/run-batched-review.test.mjs .github/workflows/scripts/ocr-review-pipeline.test.mjs .github/workflows/scripts/ocr-routing-workflow.test.mjs` RED確認。
- [ ] workflowで固定M/H→Provider→Compiler→既存runRoutingReviewの順に接続。全batch planを検証し、不完全入力ではmodelを呼ばない。構造補助の失敗をfallbackと区別。trust-only、既存認定・authorization・terminal・監査・429機構を迂回しない。source manifestの新digestが必要な事実を報告し、旧承認で実行しない。
- [ ] 同コマンド GREEN。固定baselineとcandidateで `node --test .github/workflows/scripts/*.test.mjs` を実行し新規回帰を比較。既存CIのoffline validation、actionlintが利用可能なら実行。 `git diff --check`。未実行は理由記録。
- [ ] 対象ファイルのみcommit（feat: integrate semantic context into OCR engine）。

## Task 6: 安価なモデルによる比較実証

**Files:** 新規ocr-codegraph-benchmark.mjs/.test.mjs、fixtures/配下のsynthetic PR truth、docs/superpowers/evidence/2026-12-03-codegraph-review-intelligence-benchmark.md（実行日を記載）。

**Interfaces:** summarizeBenchmark({truth,runs}) -> {tp,fp,fn,precision,recall,criticalMajorMisses,usage,failures}（方式別）。truthは人間確認済みfinding ID/anchor/根拠/重大度。照合不能は人手判定待ち。

- [ ] RED: TP=2 FP=1 FN=1ならPrecision=Recall=2/3、未実行・429・token欠測をUNKNOWNまたはfailureとして記録し成功だけ抽出しない。
- [ ] `node --test .github/workflows/scripts/ocr-codegraph-benchmark.test.mjs` RED確認。
- [ ] 比較集計、固定fixture、実行条件記録を実装。8 fixture（長い関数、削除、rename、未変更caller、同一file分割、正常対照等）を用意しOwnerがtruth確認できる形にする。同一安価モデルのBaseline/Candidate各2回、合計最大32 review runを提案。高性能Referenceは任意。実モデル・追加source・予算は別承認を確認してから実行し、未承認ならofflineまでで停止。429 exhaustionで追加実行停止。
- [ ] 同コマンド GREEN。offline結果と実モデル結果を区別し、比較結果・費用・実行時間・呼出数・429・重大見逃し・限界を記録。baselineよりRecall向上、Precision非悪化、重大問題の新規見逃しなしを採用候補指標としてOwnerへ提示。小標本を一般化しない。
- [ ] 許可範囲の対象のみcommit（test: evaluate low-cost review quality）。

## Owner Checkpoint / Stop

Task 1〜5のoffline成果、差分保全、実CLIで確認できた範囲、回帰検証、Task 6の実測または明確なblockerを報告する。実行されていない比較は成功ではない。追加送信・実モデル・本番有効化は未承認なら停止。残余リスクを即時修正・限定前進・Backlog・停止で分類し、Owner判断を求める。Findingゼロや追加独立レビューを無条件の完了条件にしない。Phase BはIssue #156に記録済みで自動開始しない。
