# OCR-App — CodeGraph Review Intelligence Phase A Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking. Owner承認前に実行しない。

**Goal:** 安価なLLMに変更箇所と必要な関連証拠を提供し、既存レビュー基盤の安全性を維持して品質向上を実証する。

**Architecture:** 固定B/M/Hから検証済みselection・変更正本と隔離CodeGraph証拠を構築。共通Evidenceを決定的に選択・分割し、明示DTOと単一rendererで検証済みpromptを既存Engineへ渡す。構造解析失敗はfallback、selection・差分欠落・権限不一致はFail-Closed。

**Tech Stack:** Node.js ESM、node:test、Git、既存CodeGraph 1.6.7、OCR CLI 1.14.4、GitHub Actions、既存runnerのDocker隔離。

**Spec:** [設計仕様書 R0.1.1](../specs/2026-12-03-codegraph-review-intelligence-design.md)

## Global Constraints

- Baseline: df12df0cd8c954e8f40dfb0cdad52ab5d238eef4。Reviewed HEAD: 9facc87b443f048946033ab7d5f4e5a474c19338。branch: feature/codegraph-review-intelligence。実装開始時に承認された文書HEAD/branch/worktreeを確認。差異時はreset/rebase/上書きせずOwner判断。
- Owner文書受入、Implementation GO、正式Gate解除は未承認。今回の是正は文書のみ。以下のTaskは将来の実装手順であり実行許可ではない。
- preview前に固定base tip B、head H、唯一のmerge-base M、trusted rule digestを確定。旧側はM。verified selection、全変更レコード・予定batch成功必須。
- 60,000 UTF-8 bytes（より厳しい既存設定優先）、20,000差分文字/10ファイル初期soft grouping、100batch上限。CodeGraph 1.6.7、depth 2、最大60対象ファイル、CLI timeout 5秒/1 MiB、全体180秒（初期値）。
- 隔離はSpec §4.1のDocker方式のみ。成立不能時は非隔離実行せずfallback。新規外部環境・権限拡大は別承認。
- 追加ソース・新規送信範囲Evidenceは拒否固定。routing承認、モデル認定、追加送信、Phase A実モデル有効化を区別。全4モード・全attemptで共通gate、未検証承認は拒否。既存承認・source manifest束縛・認定・429・terminal・監査・ツール禁止を維持。offline/mockは追加承認を待たない。
- Phase B（#156）対象外。PRコード実行禁止。CI・既存テストの回帰を新規と既知失敗に分ける。変更は限定し、独立レビューをTaskごとに機械的に追加しない。
- Ownerが実装を承認したら作業branchを使用。Task間の検証・commitは論理単位で、必要なら同一PRにまとめる。自動merge/releaseなし。

## File Map

以下のscriptsはすべて .github/workflows/scripts/ 配下。各変更モジュールに対応.test.mjsを持つ。

| Task | Files / 責務 |
| --- | --- |
| 1 | prepare-ocr-review-context.mjs（固定identity・verified selection・rules/context）、ocr-diff-files.mjs（台帳・正本）、check-opencodereview-contract.mjs / opencodereview-contract.mjs（既存1.14.4契約確認）、ocr-engine.yml（preview前のidentity確定・引数・検証順序） |
| 2 | build-structural-context.mjs（snapshot builder、隔離lifecycle/CLI runner）、ocr-structural-context.mjs（範囲/関係解析）、fixtures/codegraph-*、必要な信頼側image構築用scripts/codegraph-sandbox.Dockerfile、ocr-engine.yml（信頼側依存供給と隔離実行の接続のみ） |
| 3 | 新規ocr-review-evidence.mjs（正規化・blob provenance・拒否固定の送信境界）、必要なAdapter連携 |
| 4 | 新規ocr-review-context-compiler.mjs（DTO、単一renderer、plan/coverage）、ocr-review-batches.mjs、ocr-prompt-budget.mjs |
| 5 | ocr-engine.yml（Compiler/Engine統合）、run-batched-review.mjs（batch正本/receipt）、run-routing-review.mjs、antigravity-host.mjs（全review attemptの共通gate）、ocr-review-pipeline.test.mjs、ocr-routing-workflow.test.mjs、関連既存manifest/監査テスト |
| 6 | 新規ocr-codegraph-benchmark.mjs/.test.mjs、fixtures/、docs/superpowers/evidence/2026-12-03-codegraph-review-intelligence-benchmark.md |

Workflowの変更はTask 1でselection/identity、Task 2で隔離準備、Task 5で送信・統合に限定する。Task 5完了前の中間commitを実モデル有効化・本番公開しない。既存承認Registry・dossier・Lockfileは変更しない。実際のテスト基盤と既存CIのコマンドを事前確認して再利用する。

## Review Focus

- B!=M、base tip移動、preview失敗と空対象、rename/delete・除外 → Task 1。
- 長い関数内部・同名・ID欠落・timeout・隔離不能・host情報漏洩 → Task 2。
- symlink/submodule、秘密・除外、未承認source/metadata → Task 3。
- DTOへの全records混入、UTF-8/JSON escape、同一fileの一部hunk欠落 → Task 4。
- 全4モードの実送信・retry/fallback/terminal、旧承認、evidence上書き、Compiler異常bypass、429停止 → Task 5。

## Task 1: 固定snapshotと変更正本

**Files:** prepare-ocr-review-context.mjs、ocr-diff-files.mjs、check-opencodereview-contract.mjs、opencodereview-contract.mjs、各.test.mjs、.github/workflows/ocr-engine.yml（preview部分）、ocr-routing-workflow.test.mjs。

**Responsibilities:** previewより前の固定identity、既存選択意味の維持、全変更台帳と選択検証、正本生成。

**Consumes:** checkout済みGit object、payloadのrepo/head binding、baseRef、trusted rule。

**Produces / Interfaces:** resolveReviewSnapshots({baseRef,commitSha,cwd,runCommand}) -> Promise<{baseTipSha,mergeBaseSha,headSha}>。validateBoundPreview({preview,snapshots,changedFiles,ruleDigest}) -> {reviewableFiles,excludedFiles,complete,issues}。changedFilesは固定M/Hの全変更台帳（path、oldPath/newPath、status、rename等）。extractChangeRecords({diff,snapshots}) -> {records,complete,issues}。recordはid、path、oldPath/newPath、side、line、kind、contentを持つ。mode/rename-only等のmetadata recordも一意IDを持つ。idは固定SHA・path・種別・座標・内容・出現ordinalから決定する。InternalContextはsnapshots、verified selection、ruleDigest、rules、records、fallback diff（既存diff互換）を保持する。モデルDTOとは別型。

**Dependencies:** なし。Task 2/3/4/5がこの固定identityを消費する。

- [ ] RED: B!=M、H固定、base ref移動後もB/M/Hを再解決しない。複数merge-base/欠落はreject。previewのfrom/to/merge_base不一致、件数異常、対象欠落/重複/交差、正常除外、rename/delete、preview失敗≠正常空集合をassert。80行contextを変更に数えず、追加削除・rename・同名内容の別行・mode-onlyのIDが異なること、曖昧な対象はcomplete=falseをassert。Workflowでは固定identity stepがpreviewより前にあることをassert。
- [ ] RED command: `node --test .github/workflows/scripts/{prepare-ocr-review-context,ocr-diff-files,opencodereview-contract,check-opencodereview-contract,ocr-routing-workflow}.test.mjs`。新規assertionが旧挙動でFAILすること。テストファイルの実在・新規作成を確認してから実行。
- [ ] OCR 1.14.4の既存contract checkを固定synthetic Git履歴（B!=M）で拡張。`ocr delegate preview --format json --rule <trusted-rule> --from B --to H` の実出力と旧ref指定時の対象選択を比較し、from/toがB/H、merge_baseがMに解決されることを確認。満たさない場合はselection failedとして停止し可変ref/独自分類へ切替しない。実CLI未実行をPASSとしない。
- [ ] Minimum GREEN: Workflowでpreview前にB/M/H・rule digestを確定し固定SHAを伝播。固定M/H全変更台帳とpreview集合を照合してからrules/正本を生成。literal pathspec、no-ext-diff、no-textconvでunified=0および80/20/3/0 fallbackを生成。旧新path/metadataの既存契約を保持。verified空集合のみskipped。不正はfailed/coverage=0、model起動なし。InternalContextは内部に限定しspreadで送信しない。
- [ ] GREEN command: REDと同じnode --test、および拡張した既存実CLI contract check。新規/既存テストPASS（既知失敗は別記）、実CLI契約は実測時のみPASS。
- [ ] Commit boundary: Task 1対象のみ（feat: bind review selection and changes to immutable snapshots）。

## Task 2: CodeGraph Adapterの精度改善と隔離

**Files:** build-structural-context.mjs、ocr-structural-context.mjs、各.test.mjs、fixtures/codegraph-*、必要なscripts/codegraph-sandbox.Dockerfile、.github/workflows/ocr-engine.yml（隔離準備部分）。

**Responsibilities:** 固定Git blobから受動snapshot構築、信頼側依存供給、Docker隔離lifecycle、範囲・関係・側別診断。

**Consumes:** Task 1 InternalContext/snapshots/records、trusted lockfile、確認済みrunner Docker/image identity。

**Produces / Interfaces:** materializeSnapshot({commitSha,side,readTree,readBlob,destination}) -> {root,blobManifest,issues}。runIsolatedCodeGraph({snapshot,cliArgs,indexRoot,imageIdentity,limits,runner}) -> {status,stdout,reason}。resolveChangedSymbols({records,symbols}) -> {selected,unresolved}。parseGraphRelations({impactJson,anchor}) -> {relations,issues}。buildStructuralContext({context,cliPath,root,runCommand}) -> 既存fields＋evidence/statusByFile（runCommandは隔離runner経由のみ、host直接CLIなし）。symbol rangeは実CLIで確認した値のみ。snapshot間の一致は確実な対応のみ。

**Dependencies:** Task 1。Task 3/4がEvidenceを使用。

- [ ] 固定1.6.7実CLIをSpec §4.1の隔離条件下で安全なsynthetic repoに適用し、node、impact、範囲・関連情報・index位置の取得方法と実出力をfixture化。callee等が取得不可ならUNKNOWN。実CLI/隔離不可は未実証、推測コマンドを実装しない。
- [ ] RED: 10–150行の関数内120行変更、削除側M、同名複数、ID付きdefinitions.affected、top-level IDなし、calls方向・imports、ambiguity、timeout/60ファイル/180秒上限をassert。片側失敗はpartial。snapshot builderがsymlink/submodule/.git/PR設定/外部path/秘密扱い/除外blobを取り込まない。起動引数・mount・env・image IDの検査で非root/read-only/network none/no credentials/別side index/cap-drop等をassert。Docker不在・probe失敗・mount不一致・index位置不明時CLI未起動、正本保持fallback。timeout/例外でkill/remove・cleanup、停止不能でモデル送信拒否。
- [ ] RED command: `node --test .github/workflows/scripts/{build-structural-context,ocr-structural-context}.test.mjs`。旧実装の直接CLIまたは隔離契約欠落で新規test FAIL。
- [ ] Minimum GREEN: trusted image供給（digest固定ベース、既存lockfile、npm ci --ignore-scripts、PR入力なし）と解析を分離。Spec §4.1のDockerのみ。Git object由来の通常blob、read-only snapshot、side別writable index、限定tmpfs、非root、cap-drop ALL、no-new-privileges、network none、private PID/IPC、resource制限、env allowlist、pull禁止。host checkout/HOME/.git/credentials/socketをmountしない。H基本・必要時Mの別index。事前probeに失敗なら非隔離実行せずfallback。depth 2、5秒/1 MiB、60対象/180秒上限とfinally cleanupを適用。範囲・エッジ・関連テストの観測/推定を区別する。
- [ ] GREEN command: REDと同じnode --testでPASS。利用可能な既存runnerでsynthetic canary probe（source書込み拒否、index書込み可、非root、host canary/credentials非可視、外部network不可、M/H分離、timeout/cleanup）を実施し結果を記録。実際の隔離をmock PASSで代替しない。runnerで成立しない場合はfallback確認を報告し追加権限・外部環境の導入をHOLD。
- [ ] Commit boundary: Task 2対象のみ（feat: resolve isolated codegraph evidence accurately）。

## Task 3: Evidence正規化とソース送信境界

**Files:** 新規ocr-review-evidence.mjs/.test.mjs、必要なAdapter連携。

**Responsibilities:** v1 Evidence、固定blob provenance、内部取得と実送信の分離、追加送信拒否固定。

**Consumes:** Task 1 snapshots/verified selection、Task 2 evidence/statusByFile、既存許可済みデータ範囲の確認結果。

**Produces / Interfaces:** normalizeEvidence({records,snapshots}) -> {evidence,issues}（spec §4 v1）。authorizeSource({repoIdentity,snapshots,path,range,destination,modelId,effect}) -> {allowed:false,reason:'ADDITIONAL_EGRESS_NOT_APPROVED'}（Phase A実送信で拒否固定）。selectAuthorizedSource({evidence,snapshots,readBlob,authorizeSource}) -> {source,reason}。readBlobは固定commitのblob mode/id/bytesを返す信頼側adapter。projectAuthorizedEvidence({evidence,legacyScope,mode}) -> {evidence,denied}。mode=realでは追加source/未承認metadataを拒否、mode=offlineは固定synthetic fixtureのみ。offlineを実Hostに接続しない。

**Dependencies:** Task 1/2。Task 4/5が送信許可済みprojectionを消費。

- [ ] RED: 通常blob・行範囲一致時のみ内部取得、未承認、別SHA、外部path、symlink 120000、submodule 160000、秘密扱い/除外path、不正UTF-8、巨大blobは拒否。routing承認、モデル認定、GLOBAL_FLAG、manifest一致だけでは追加送信不可。off/off+Global Opt-in/shadow/enforceでauthorizeSourceが拒否固定。未承認source/関係metadataがreal projectionに含まれない。certaintyとconfidenceを混同しない。synthetic mockのみ完全なEvidenceを利用可。
- [ ] RED command: `node --test .github/workflows/scripts/ocr-review-evidence.test.mjs`。未実装または拒否契約欠落でFAIL。
- [ ] Minimum GREEN: 正規化・blob provenance・範囲検証を実装。authorizeSourceは拒否固定、既存承認を流用しない。追加metadataも既存範囲が証明できなければ拒否。許可済み従来diff/contextに限定する。承認Registryや解除機構は新設しない。Task 5が最終promptと実モデル有効化を別途検証する。
- [ ] GREEN command: 同node --testでPASS。不信文字列が命令として扱われず、ログにsourceが出ないことを確認。
- [ ] Commit boundary: Task 3対象のみ（feat: normalize and deny unapproved review evidence egress）。

## Task 4: 意味的Compilerと差分保全batch

**Files:** 新規ocr-review-context-compiler.mjs/.test.mjs、ocr-review-batches.mjs/.test.mjs、ocr-prompt-budget.mjs/.test.mjs。

**Responsibilities:** 内部正本・Evidence、BatchPlan、allowlist DTO、単一renderer、最終prompt・Coverage束縛。

**Consumes:** Task 1 InternalContext/records、Task 3許可済みEvidence projection、limits、PR番号。

**Produces / Interfaces:** buildModelReviewDTO({context,batch}) -> ModelReviewDTO（spec §5.1の明示allowlist、nested fieldsも限定）。renderReviewPrompt(dto,prNumber) -> string。compileReviewBatches({context,evidence,limits,prNumber,renderPrompt=renderReviewPrompt}) -> {batches,coverage,diagnostics}。BatchPlanはid、files、recordIds、diff、evidence、dto、prompt、promptBytes、promptSha256。verifyChangeCoverage({expectedRecords,batches}) -> {complete,missing,unexpected,duplicate}（batch.diff再parseからID導出し自己申告と照合）。validateBatchPlan({context,batches,limits,prNumber}) -> {complete,issues}（DTO、digest、render、全件Coverageの検証。render再計算は検証のみで送信文字列は変更しない）。

**Dependencies:** Task 1/3。Task 5は同じrenderer・検証済みpromptを利用。

- [ ] RED: P0全量・P1〜P4順、同順位安定、関連証拠重複排除、未変更fileがreviewableに入らない。batch AのDTOにbatch Bのrecords・diff・内部診断が入らない。未承認source/metadataをDTOに混入させない。unified=80 fallbackは同M/Hで縮退しP0欠落なし。60,000bytesちょうど許可/60,001拒否、CJK・JSON escape込み、巨大単一行拒否、同一file複数hunkの一部欠落/重複、diffとrecordIds不一致、連結成分超過分割、100batch超過、prompt改変/digest不一致を検出。
- [ ] RED command: `node --test .github/workflows/scripts/{ocr-review-context-compiler,ocr-review-batches,ocr-prompt-budget}.test.mjs`。新規contract未実装でFAIL。
- [ ] Minimum GREEN: P0固定、依存関係を考慮してgrouping、残予算に完全な許可済みevidence recordを採用。明示allowlistでDTOを構築し内部spread禁止。実render後にbytesとdigestを固定、再分割・正本多重集合照合。解析不可の箇所は既存80/20/3/0 contextを予算内で利用。必須差分の切断禁止。diagnosticsは理由・件数のみ。BatchPlan.evidenceを唯一のEvidence正本とする。
- [ ] GREEN command: 同node --testでPASS、deterministic再実行で同batch構成・prompt digestを確認。
- [ ] Commit boundary: Task 4対象のみ（feat: compile semantic review batches）。

## Task 5: Engine統合と安全性回帰

**Files:** .github/workflows/ocr-engine.yml、run-batched-review.mjs/.test.mjs、run-routing-review.mjs/.test.mjs、antigravity-host.mjs/.test.mjs、ocr-review-pipeline.test.mjs、ocr-routing-workflow.test.mjs。必要な既存manifest/監査テスト追加のみ。承認registry・dossierを変更しない。

**Responsibilities:** 固定selectionの伝播、単一BatchPlan、実送信の最終検証、全mode/attemptの共通gate、既存外部schema・承認機構維持。

**Consumes:** Task 1 InternalContext、Task 3拒否固定のprojection、Task 4 BatchPlan/validateBatchPlan/renderReviewPrompt、既存routing/model/run binding。

**Produces / Interfaces:** runBatchedReview({context,batches,invokeBatch,writeResult})（Phase A経路のevidenceByBatchを除去）。invokeBatchはBatchPlan＋indexを受ける。ExecutionReceiptは信頼側でbatchId、recordIds、promptSha256、attempt index/model、statusを関連付ける。authorizePhaseAAttempt({activation,repoIdentity,snapshots,mode,modelId,destination,sourceManifestSha256,batchId,prompt,promptBytes,promptSha256,now}) -> boolean（信頼側検証可能なOwner activationがなければfalse、現段階は拒否固定）。runRoutingReviewにPhase A review専用gateを伝播し、既存authorizeBeforeSpawnとAND合成。readChildで各attempt直前の検証を実施。外部result schemaは従来のまま。

**Dependencies:** Task 1〜4。Task 6は実送信承認がなければmockのみ。

- [ ] RED: 統合テストでbatch Aにbatch Bのrecords/全contextが混入しない、未承認source/metadataが最終promptに混入しない、batch.evidenceが消失/重複/上書きされない、検証済みpromptとHostおよびstdin decode後contentが一致、JSON escape込みbytes制限をassert。必須Compiler/Coverage/rendererのimportまたは実行異常で旧single-batch経路・Hostへ到達しない。正本一致＋全予定batch successのみcoverage=1。予定ID/digestと実行結果不一致、重複、同一fileの一部batch未実行（429を含む）はfailed。verified空対象のみskipped、preview失敗はfailed。構造Unavailableでも完全差分を同一Compilerでfallbackできる。
- [ ] RED: off、off+Global Opt-in、shadow（routeなしを含む）、enforceの各経路で追加送信拒否、Phase A gate未供給/false/例外でspawn・stdin送信なし。既存routing承認/GLOBAL_FLAG/モデル認定だけでは許可しない。初回許可を模した後に失効/manifest不一致/別送信先となるretry、fallback、terminalで非retry拒否。既存routing/model guardをAND維持。旧source manifest承認は新manifestに流用しない。実モデル未承認なら公開なし。mockはnetwork/実Hostに接続しない。旧review/threadへのPhase Aデータ混入なし。
- [ ] RED command: `node --test .github/workflows/scripts/{run-batched-review,run-routing-review,antigravity-host,ocr-review-pipeline,ocr-routing-workflow}.test.mjs`。旧spread、evidenceByBatch上書き、single-batch bypassまたはoff gate欠落で新規assertion FAIL。
- [ ] Minimum GREEN: WorkflowでTask 1のverified selectionと固定M/Hを確認→Task 2 Provider→Task 3許可済みprojection→Task 4 Compiler→全BatchPlan検証→既存runRoutingReview。モデル送信contextはDTOのみ。検証済みbatch.promptをそのまま渡し後段の再render・evidence全削除・別注入禁止。必須module異常はfailed。runBatchedReviewは一意な予定batchとreceiptを照合し既存result schemaで統合。
- [ ] Minimum GREEN: ocr-engineの信頼側gateでactivation/egress/coverage/promptを検証。run-routing-reviewのoff直接Hostにもgateを渡し、他modeでは既存authorizeBeforeSpawnとAND。antigravity-hostのreadChildで毎attempt直前に実model/送信先、期限/失効、manifest、snapshot、batch ID、bytes/digestを照合しstdin内容一致を保証。拒否を非retryで停止。追加送信拒否固定および未検証activation拒否を維持し、Registry変更や新規承認管理基盤を作らない。旧review/thread、routing decision送信範囲を変更しない。既存認定・terminal・監査・429制御を迂回しない。
- [ ] GREEN command: REDと同じnode --testでPASS。固定baselineとcandidateで `node --test .github/workflows/scripts/*.test.mjs` を実行し新規回帰を比較。既存CIのoffline validation、actionlintが利用可能なら実行。 `git diff --check`。未実行は理由記録。新manifestのOwner承認未取得・未検証なら実モデル/公開HOLD。
- [ ] Commit boundary: Task 5対象のみ（feat: integrate semantic context into OCR engine）。

## Task 6: 安価なモデルによる比較実証

**Files:** 新規ocr-codegraph-benchmark.mjs/.test.mjs、fixtures/配下のsynthetic PR truth、docs/superpowers/evidence/2026-12-03-codegraph-review-intelligence-benchmark.md（実行日を記載）。

**Interfaces:** summarizeBenchmark({truth,runs}) -> {tp,fp,fn,precision,recall,criticalMajorMisses,usage,failures}（方式別）。truthは人間確認済みfinding ID/anchor/根拠/重大度。照合不能は人手判定待ち。

- [ ] RED: TP=2 FP=1 FN=1ならPrecision=Recall=2/3、未実行・429・token欠測をUNKNOWNまたはfailureとして記録し成功だけ抽出しない。実attemptモデルが異なる/不明runを同一モデル比較成功に含めない。
- [ ] `node --test .github/workflows/scripts/ocr-codegraph-benchmark.test.mjs` RED確認。
- [ ] 比較集計、固定fixture、実行条件記録を実装。8 fixture（長い関数、削除、rename、未変更caller、同一file分割、正常対照等）を用意しOwnerがtruth確認できる形にする。同一安価モデルのBaseline/Candidate各2回、合計最大32 review runを提案。高性能Referenceは任意。実モデル・追加source・予算は別承認を確認してから実行し、未承認または拒否固定で比較に必要な送信ができなければofflineまでで停止。429 exhaustionで追加実行停止。
- [ ] 各runのrequested model ID、actual attempted model IDs、fallback model IDs、fixture/snapshot identity、Baseline/Candidate、successful/failed/unexecuted、prompt bytes、input/output tokens、model calls、retry/429、elapsed timeを記録。異なる/不明の実モデルを同一モデル比較成功に数えない。別集計と理由を記録する。
- [ ] 同コマンド GREEN。offline結果と実モデル結果を区別し、比較結果・費用・実行時間・呼出数・429・重大見逃し・限界を記録。baselineよりRecall向上、Precision非悪化、重大問題の新規見逃しなしを採用候補指標としてOwnerへ提示。小標本を一般化しない。
- [ ] 許可範囲の対象のみcommit（test: evaluate low-cost review quality）。

## Owner Checkpoint / Stop

今回の限定文書是正はここで停止。Task 1〜6の実行はOwnerの明示承認まで開始しない。文書受入・Implementation GO・正式Gate解除は未承認。将来の実装時はTask 1〜5のoffline成果、差分保全、実CLI/隔離で確認できた範囲、回帰検証、Task 6の実測または明確なblockerを報告する。未実証・未実行をPASSとしない。追加送信・実モデル・本番有効化は未承認なら停止。残余リスクを即時修正・限定前進・Backlog・停止で分類しOwner判断を求める。Findingゼロや追加独立レビューを無条件の完了条件にしない。Phase BはIssue #156に記録済みで自動開始しない。追加調査、独立レビュー、再訂正、実装、Commit/Push、PR/Issue/Release変更を自動開始しない。

checkpoint: HUMAN_OWNER_DECISION

stop_here: true

### Subsequent Owner approval record (2026-12-04)

The checkpoint above preserves the earlier stop state. The Owner-authored [PR #159 description](https://github.com/yohi/ocr-app/pull/159) records approval for R0.1.1 document acceptance and limited implementation of Tasks 1–5 plus Task 6's offline portion, citing design-approval HEAD `c214ecde5459b048f2da9fd0d6dd6087867d4912`. This supersedes the execution hold only for that stated scope. It does not approve formal gate release, merge, Release, production activation, real-model execution, additional source sends, or Phase B; those holds remain.
