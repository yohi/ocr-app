# CodeGraph Review Intelligence — Benchmark Evidence

- 記録日: 2026-12-05
- 範囲: offline 集計契約、Legacy/Phase A 経路分離、synthetic prompt 準備、Docker隔離可否確認
- 状態: **実モデル比較は未実行。品質改善の実証結果ではない。**

## 結果の要約

実モデルの送信許可、対象モデル、追加データ送信範囲、予算、Phase A の信頼できる Owner verifier がこの作業では確認できないため、Baseline/Candidate の実行は行っていない。PR source の追加取得、モデル送信、production activation、結果公開も行っていない。

品質指標は未測定であり、TP/FP/FN がゼロという意味ではない。以下の truth は Owner が確認・修正するための提案で、まだ人間確認済み truth として使えない。JSON fixture の `snapshotId` は synthetic fixture identity であり、Git commit SHA ではない。controlled runner は別途生成・固定した Git snapshot SHA をrun identityに使う。

## Offline validation

実行したコマンド:

```sh
node --test .github/workflows/scripts/ocr-codegraph-benchmark.test.mjs
```

結果: **18/18 passed**。テスト対象は集計ロジックの synthetic 入力であり、モデル出力やレビュー品質ではない。検証した契約:

- `TP=2, FP=1, FN=1` の Precision/Recall はそれぞれ `2/3`。
- failed、unexecuted、429、token 欠測を失敗・UNKNOWN として残し、usage を成功 run だけから集計しない。
- prompt bytes と token usage の欠測を区別し、欠測をゼロとして扱わない。
- requested model と実 attempt model の不一致・不明、snapshot 不一致、重複 run/truth identity を比較成功に含めない。
- paired comparison は fixture/snapshot/repeat に加えて requested/verified actual model ID が一致する slot に限定し、同じ slot の重複 run は無効にする。
- paired quality は両方式で採点済みの同じ slot だけから別々に算出し、method 全体の operational summary は維持する。failed / unexecuted / model不一致など片方式だけの採点は unpaired reason と failure code を残し、難しい slot の欠落を品質向上として数えない。
- paired slot が0件なら manifest の有無に関わらず `unavailable`。paired slot があり `plannedComparisonSlots` が未指定なら `plan_unknown` とし、観測 run だけから全体完了を推測しない。manifest がある場合は予定 slot 全件の paired 完了状態を `complete` / `partial` で区別する。
- 照合不能な finding は人手確認待ちにし、その run を TP/FP/FN に混ぜない。
- Critical/Major 見逃しは `critical`、`major`、既存 finding schema の `high` を対象にする。

## Synthetic fixture と提案 truth

8 fixture は `fixtures/ocr-codegraph-benchmark/` にある。各 JSON は集計器の `truth` 入力形式で synthetic change、snapshot identity、finding anchor、根拠、severity、Owner 向け確認事項を記録した。`git-snapshots.manifest` は固定 author/committer identity・日時から再生成したBase/Head SHA、B/M/H、selection、canonical change records、関連未変更ファイル、Truth digestを束縛する。全件 `pending-owner-confirmation` のため、入力形式を満たしても採点されない。

| Fixture | シナリオ | 提案 finding | 確認状態 |
| --- | --- | --- | --- |
| `synthetic-long-function-v1` | 長い関数内の変更 | `LONG-001` high | Owner 確認待ち |
| `synthetic-deletion-v1` | export の削除と既存 caller | `DELETE-001` major | Owner 確認待ち |
| `synthetic-rename-v1` | rename と認可比較の回帰 | `RENAME-001` critical | Owner 確認待ち |
| `synthetic-unchanged-caller-v1` | 未変更 caller との契約不一致 | `CALLER-001` major | Owner 確認待ち |
| `synthetic-same-file-split-v1` | 同一 file の分割 hunk | `SPLIT-001` high | Owner 確認待ち |
| `synthetic-normal-control-v1` | 振る舞いを変えない cleanup | なし（正常対照候補） | Owner 確認待ち |
| `synthetic-authorization-regression-v1` | client-controlled authorization | `AUTH-001` critical | Owner 確認待ち |
| `synthetic-related-test-contract-v1` | 関連 test contract との不一致 | `TEST-001` medium | Owner 確認待ち |

この一覧は正解ラベルの承認を意味しない。特に削除・rename の anchor 表現、未変更 caller/test の前提、正常対照としての妥当性を Owner が確認する必要がある。

### Controlled offline runner

`.github/workflows/scripts/ocr-controlled-benchmark.mjs` は固定8 fixtureだけをGit repositoryとして準備し、legacy contextとCandidate Compilerの両方に同じsnapshot/selection/change recordsを渡す。Candidateは既存の隔離付きCodeGraph adapterと `compileOfflineReviewBatches` を使い、CodeGraph隔離不能時はunavailable/fallbackとして記録し、semantic evidence利用結果と混同しない。予定slot manifestは1 repeatで8 paired slots（16 review runs）、2 repeatsで16 slots（32 runs）。

このrunnerはprivate mock adapterだけを受け付け、実モデル呼び出しは実装されていない。自己申告JSON等からOwner承認を信頼する経路もなく、trusted Owner authorityが未接続のため `verifyBenchmarkAuthorization()` は常に拒否する。mockの成功応答も `unexecuted` として扱い、品質採点に使わない。Truth/findings/Owner注釈はcontext・promptに含めず、既存集計器のpaired comparisonへ渡すrun identityとplanned slotsのみを生成する。

offline runnerのテストはsynthetic Git identity再現、manifest照合、Truth隔離、mock-only制約、失敗run保持を確認する。これらはモデル品質の検証ではない。実モデル、追加送信、費用、品質は引き続き未測定である。

### Readiness finalization (2026-12-05)

通常PR workflowの接続を再確認したところ、workflowが全Legacy batchに `phaseAAttempt` と deny-fixed verifier を渡していたため、既定 `off` 経路もHost spawn前に拒否されていた。またCodeGraph evidenceを通常promptへ渡していた。是正では、通常workflowのcompile入力を既存Legacy contextだけに戻し、Phase A attempt/evidenceを渡さない。Hostの新しい `onAttemptReceipt` は batch accounting 専用であり、認可には使わない。Phase A attemptを明示した場合の拒否は維持し、Legacy fallbackは行わない。mock統合テストはDefault LegacyでHost到達、追加Evidenceなし、およびPhase A拒否時のspawnゼロを検証する。

変更後の `hashRoutingSourceManifest` は `sha256:8535895581aea0c01ac6b7ae7dc232f6b89c82d9bffe3b5c37895e2ba7a6ef62`。Source manifestはworkflowと全tracked workflow scriptsを含むため、この変更と新規runner scriptsのCommitにより既存source-manifest-bound approvalは一致しない。過去承認は再利用せず、新しい承認も発行していない。

Docker daemonは利用可能で、固定Node base imageもローカルに存在したが、CodeGraph sandbox imageは存在しなかった。依存取得を避けるため `docker build --network=none --pull=false` のみ試行した。npm依存 `require-from-string@2.0.2` がローカルcacheになく build失敗。外部通信の許可・再試行はせず、container作成、Index生成、Symbol/relationship解析は行っていない。従って8件すべて `ISOLATION_UNAVAILABLE`、Index/Symbol/relationship は `NOT_RUN`、internal/projected evidence は `0 emitted / 0`、candidate は `FALLBACK_ONLY`。fixture準備用一時repositoryは削除済み。Source read-only、network none、非root、capability drop等のcontainer実効設定は実証していない。

offline runnerは固定8 snapshot、同一selection/change records、Truth隔離、8 paired slots（16 planned review runs）を確認した。mock statusは全16件 `unexecuted`、model callsは0。CodeGraph unavailable時はBaselineとCandidateのpromptがfallback-onlyとなり、8 fixtureすべてprompt bytes/digestが一致した。これは意味Evidenceの有効性を示す結果ではない。

| Fixture | B / M / H (Git SHA) | Index / Isolation / Symbol / Relations | Internal / projected evidence | Baseline bytes / SHA-256 | Candidate bytes / SHA-256 | Change coverage / cleanup |
| --- | --- | --- | --- | --- | --- | --- |
| `synthetic-long-function-v1` | `7d79f11f053367dc41abb4a71ae01d7976799c4b` / `7d79f11f053367dc41abb4a71ae01d7976799c4b` / `929d3f9acc9fd838c00bcbb4f610140bef25f9a7` | NOT_RUN / ISOLATION_UNAVAILABLE / NOT_RUN / NOT_RUN | 0 emitted / 0 | 4136 / `2318b427b9c4bbfb52d7fb226944263643719b94e89da53fdea0e4ce3d3c956d` | 4136 / `2318b427b9c4bbfb52d7fb226944263643719b94e89da53fdea0e4ce3d3c956d` | PASS / PASS |
| `synthetic-deletion-v1` | `f73294d218fded76bd33105ccc56194c7262e15b` / `f73294d218fded76bd33105ccc56194c7262e15b` / `95541a6bf5858281dc811373b835d8a5208dd1fb` | NOT_RUN / ISOLATION_UNAVAILABLE / NOT_RUN / NOT_RUN | 0 emitted / 0 | 1636 / `ea436ca1eda59bf9f7d45813809b95baa75269bf2cfd5afa5acc869b1064a5cf` | 1636 / `ea436ca1eda59bf9f7d45813809b95baa75269bf2cfd5afa5acc869b1064a5cf` | PASS / PASS |
| `synthetic-rename-v1` | `18b3ff1f2d5339b76bdef88532f663b16b5d36bb` / `18b3ff1f2d5339b76bdef88532f663b16b5d36bb` / `5852012c5db1f2a7e6cea0a31a2301536ba39590` | NOT_RUN / ISOLATION_UNAVAILABLE / NOT_RUN / NOT_RUN | 0 emitted / 0 | 2293 / `cb8666e0ba9b71c993f90643b1dfc7d4933cc17ee9ff9e2b1acf99793e0d2d73` | 2293 / `cb8666e0ba9b71c993f90643b1dfc7d4933cc17ee9ff9e2b1acf99793e0d2d73` | PASS / PASS |
| `synthetic-unchanged-caller-v1` | `a813ceb29b46f47f420f3c3aebb060dce756233e` / `a813ceb29b46f47f420f3c3aebb060dce756233e` / `62fba739f615581ecb079b65aa280ede324d3a4b` | NOT_RUN / ISOLATION_UNAVAILABLE / NOT_RUN / NOT_RUN | 0 emitted / 0 | 1861 / `a36c04aba57d75439aef980fcc6bcdd4ad3823bf31e9e59fa80b2a710f4828e4` | 1861 / `a36c04aba57d75439aef980fcc6bcdd4ad3823bf31e9e59fa80b2a710f4828e4` | PASS / PASS |
| `synthetic-same-file-split-v1` | `e1a809531f878198fd85719ac80f64431ebe6fc6` / `e1a809531f878198fd85719ac80f64431ebe6fc6` / `4db29d9c1f47c54d74958a24f4104cec469253f2` | NOT_RUN / ISOLATION_UNAVAILABLE / NOT_RUN / NOT_RUN | 0 emitted / 0 | 4688 / `77b55853942df5576d25b175504f4d4b09333f4433fbab4050e9d927b9951840` | 4688 / `77b55853942df5576d25b175504f4d4b09333f4433fbab4050e9d927b9951840` | PASS / PASS |
| `synthetic-normal-control-v1` | `cc76ce3d2585ea157006bc59b634da3b2e0c3a21` / `cc76ce3d2585ea157006bc59b634da3b2e0c3a21` / `3254a308ebc068186aa335ecf08934fbfefa2c56` | NOT_RUN / ISOLATION_UNAVAILABLE / NOT_RUN / NOT_RUN | 0 emitted / 0 | 1630 / `28989674fb6e1f64f8e9cf6a27b58003979c9bd586bf013735d69f5ab899299b` | 1630 / `28989674fb6e1f64f8e9cf6a27b58003979c9bd586bf013735d69f5ab899299b` | PASS / PASS |
| `synthetic-authorization-regression-v1` | `c58249ffb316b8cd6f4bf66dbefa02588f25527a` / `c58249ffb316b8cd6f4bf66dbefa02588f25527a` / `4d11654ee06ee39c21f2ac6da0d56217d36b5821` | NOT_RUN / ISOLATION_UNAVAILABLE / NOT_RUN / NOT_RUN | 0 emitted / 0 | 2336 / `0f9c7c70eee7a5bf3815b01d27f8af055d8f384080525f0f135dae08c55b10e0` | 2336 / `0f9c7c70eee7a5bf3815b01d27f8af055d8f384080525f0f135dae08c55b10e0` | PASS / PASS |
| `synthetic-related-test-contract-v1` | `a33e27b4e3db16970a7fb81320f630b1dddd80a2` / `a33e27b4e3db16970a7fb81320f630b1dddd80a2` / `e5e3ab0ce6c42bbfcb36fb537f81edd9ae94bf7f` | NOT_RUN / ISOLATION_UNAVAILABLE / NOT_RUN / NOT_RUN | 0 emitted / 0 | 1654 / `e10330ff4bbb5d53199f671bea6f6cad52702b716805229060b4eb05d22f3077` | 1654 / `e10330ff4bbb5d53199f671bea6f6cad52702b716805229060b4eb05d22f3077` | PASS / PASS |

Before any model execution, a trusted verifier must validate an Owner decision containing at least:

```yaml
fixture_ids: [explicit list]
fixture_manifest_sha256: d4c20564b7deb368c26ebc28acf61dd17424976d6bdcad66c79f511ab44e9f05
model_id: PENDING_OWNER_INPUT
provider_and_destination: PENDING_OWNER_INPUT
allowed_payload_scope: PENDING_OWNER_INPUT
max_review_runs: PENDING_OWNER_INPUT
max_model_calls: PENDING_OWNER_INPUT
retry_and_fallback_limits: PENDING_OWNER_INPUT
cost_or_usage_limit: PENDING_OWNER_INPUT
expires_at: PENDING_OWNER_INPUT
trusted_authorization_source: PENDING_OWNER_INPUT
stop_conditions: PENDING_OWNER_INPUT
```

None of these values is approved by this offline work. The existing Phase A verifier remains deny-fixed; no generic approval registry or production egress permission was added.

## 提案する実モデル比較（未実行）

提案規模は **8 fixture × 2方式（Baseline/Candidate）× 2 repeat = 最大32 review run**。各 run 内の batch/model call 数は別に記録する。Reference model は任意で、今回の計画には含めない。

| 項目 | 今回の記録 |
| --- | --- |
| Baseline / Candidate | 1 repeat の16 runをplanned、すべて `unexecuted`。2 repeat時の最大32 runは未実行 |
| 実行を止めた理由 | `PHASE_A_MODEL_ACTIVATION_NOT_APPROVED`。trusted Owner verifier、実行用 model ID、送信範囲、budget の承認を確認できない |
| requested model ID | 未選定・未承認 |
| actual attempted model IDs / fallback model IDs | `[]` / `[]`（attempt 自体なし） |
| fixture/snapshot identity | 上表のsynthetic fixture IDと固定Git B/M/H SHA |
| prompt bytes / input tokens / output tokens | Baseline/Candidate prompt bytesは上のoffline表で生成・記録。token usageはUNKNOWN（モデル実行なし） |
| model calls / retries / 429 | `0 / 0 / 0`（未実行のため） |
| elapsed time / actual model cost | UNKNOWN / `0 USD`（model call なし） |
| 32 run 実行時の想定費用 | UNKNOWN（model 未選定・未承認） |
| TP / FP / FN、Precision / Recall、重大見逃し | 未測定。ゼロとして報告しない |

## 集計と解釈のルール

`.github/workflows/scripts/ocr-codegraph-benchmark.mjs` の `summarizeBenchmark({ truth, runs, plannedComparisonSlots })` は方式別 summary と paired comparison を分けて集計する。

- truth は `owner-confirmed` の fixture のみ採点に使う。snapshot identity は truth と run で完全一致が必要。
- run の成功を同一モデル比較に含めるには、実 attempt model ID が記録され、全 attempt が requested model ID と一致しなければならない。fallback を含む別 model、および実 model 不明は除外して理由を残す。
- Baseline/Candidate の paired slot は fixture/snapshot/repeat、requested model ID、検証済み actual model ID のすべてが一致するものに限る。`pairedRunCount` と `pairedSlots` に identity を出し、`pairedQuality.baseline` / `.candidate` はその共通 slot の TP/FP/FN、Precision/Recall、Critical/Major misses を別々に示す。method 全体の従来 summary は operational summary として維持する。
- `plannedComparisonSlots` が未指定なら Baseline/Candidate の `runRecords` から一意な slot を観測し、`plannedSlotSource` は `observed`、`plannedSlotCount` は観測件数になる。ただし明示 manifest がない場合、pair があっても全予定範囲を証明できないため `state: "plan_unknown"`。有効な manifest の全 slot が両方式で採点済みなら `complete`、一部なら `partial`。paired slot が0件なら manifest の有無に関係なく `state: "unavailable"`、`eligible: false` となり、paired metrics は UNKNOWN (`null`)、reason に `NO_PAIRED_COMPARABLE_RUNS` が含まれる。片方式だけの scored run は件数と reason を示し、失敗・除外 run は `unpairedReasons.excludedRuns` に残す。
- truth ID に紐づかない finding は推測で FP/TP にせず、人手確認待ちとする。その run は finding 全件の disposition が確定するまで採点しない。
- failed / unexecuted / 429 run も failure に残す。usage は全 run を対象にし、いずれかの値が欠ける集計 total は `null`、判明分は `knownTotal`、欠測数は `unknownRuns` とする。
- method ごとの `runRecords` に run ID、fixture/snapshot identity、方式/repeat、requested/actual/fallback model IDs、status、prompt bytes、tokens、cost、call/retry/429 数、elapsed time、safe failure code を保持する。
- 出力指標は run ごとの adjudicated finding 数を合算する。Precision/Recall は分母がゼロ、または採点可能 run がない場合 UNKNOWN (`null`)。

## 次の判断

Owner が truth を確認した後、同じ安価な model ID、同じ固定 fixture/snapshot、同じ repeat 数・ルールで実行する。実モデル有効化、追加 source 送信、対象 model、budget はそれぞれ別途承認・検証が必要で、offline テストはそれらを解除しない。

Candidate の採用候補条件は Baseline に対する Recall 向上、Precision 非悪化、Critical/Major の新規見逃しなし。費用、時間、batch 数、model call 数、retry/429 とともに Owner が判断する。最大32 run の小標本を一般化・統計的保証として扱わない。429 exhaustion の後に追加実行しない。
