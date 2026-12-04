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

8 fixture は `fixtures/ocr-codegraph-benchmark/` にある。各 JSON は集計器の `truth` 入力形式で synthetic change、snapshot identity、finding anchor、根拠、severity、Owner 向け確認事項に加え、完全なBase/Head source treeを記録した。`git-snapshots.manifest` は固定 author/committer identity・日時から再生成したBase/Head SHA、B/M/H、selection、canonical Git change records、関連未変更ファイル、source-tree digest、Truth digestを束縛する。Manifest digest は `ce6ff178d3a4ef62da084a76b771edb14e014ce1c7cbcce155aaed5f57f1a33d`。全件 `pending-owner-confirmation` のため、入力形式を満たしても採点されない。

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

`.github/workflows/scripts/ocr-controlled-benchmark.mjs` は固定8 fixtureの完全なBase/Head treeからGit repositoryを準備し、legacy contextとCandidate Compilerの両方に同じsnapshot/selection/change recordsを渡す。Candidateは `compileBenchmarkReviewBatches` の閉じたBenchmark Evidence projectionを使用する。Production compilerは従来のreal evidence認可のみを使用し、このprojectionを読み込まない。予定slot manifestは1 repeatで8 paired slots（16 review runs）、2 repeatsで16 slots（32 runs）。

このrunnerはprivate mock adapterだけを受け付け、実モデル呼び出しは実装されていない。自己申告JSON等からOwner承認を信頼する経路もなく、trusted Owner authorityが未接続のため `verifyBenchmarkAuthorization()` は常に拒否する。mockの成功応答も `unexecuted` として扱い、品質採点に使わない。Truth/findings/Owner注釈はcontext・promptに含めず、既存集計器のpaired comparisonへ渡すrun identityとplanned slotsのみを生成する。

offline runnerのテストは完全なsource tree、Base/Headの構文とfixture契約、synthetic Git identity再現、manifest照合、Truth隔離、mock-only制約、失敗run保持を確認する。これらはモデル品質の検証ではない。実モデル、追加送信、費用、品質は引き続き未測定である。

### Readiness finalization (2026-12-05)

通常PR workflowの接続を再確認したところ、workflowが全Legacy batchに `phaseAAttempt` と deny-fixed verifier を渡していたため、既定 `off` 経路もHost spawn前に拒否されていた。またCodeGraph evidenceを通常promptへ渡していた。是正では、通常workflowのcompile入力を既存Legacy contextだけに戻し、Phase A attempt/evidenceを渡さない。Hostの新しい `onAttemptReceipt` は batch accounting 専用であり、認可には使わない。Phase A attemptを明示した場合の拒否は維持し、Legacy fallbackは行わない。mock統合テストはDefault LegacyでHost到達、追加Evidenceなし、およびPhase A拒否時のspawnゼロを検証する。

変更後の `hashRoutingSourceManifest` は `sha256:8535895581aea0c01ac6b7ae7dc232f6b89c82d9bffe3b5c37895e2ba7a6ef62`。Source manifestはworkflowと全tracked workflow scriptsを含むため、この変更と新規runner scriptsのCommitにより既存source-manifest-bound approvalは一致しない。過去承認は再利用せず、新しい承認も発行していない。

前記は依存を取得しない方針で実施した初回の試行結果であり、今回の最終観測ではない。Final runではDockerfileと `package.json` / `package-lock.json` だけの最小build contextを用い、固定base image `node:24.22.3-bookworm-slim@sha256:873f586f3794f52281bd039bf02c048a0be08fde619338f9941bad1eb6b34530`、lockfile SHA-256 `0033c83bb637d99b6c857c77bc76fc589b5be3bb89cb9ff63d3ab7e2b26dd536`、`npm ci --ignore-scripts --no-audit --no-fund` でimageを再構築した。ネットワークは依存取得を含むbuild時のみ有効、CodeGraph解析containerは全実行で `--network none`。CodeGraph package version `1.6.7`、再構築image ID `sha256:1346ab5b63334e13649a72b49b2578090eb754cd743a1bfc9985c7ff066713af`。isolation probeはUID 65532、source read-only、index write-only、host canary不可視、network blockedを確認し、全fixture cleanupは成功した。

ローカルDocker daemonはrootlessで、標準runnerが渡すhost supplemental GID `1000` はcontainer内mount permissionに対応しなかった。そのため今回の手動controlled analysisでは、rootless user namespace上でhostユーザーのprimary groupに対応するcontainer GID `0` のみを追加してprobeとCodeGraphを実行した。containerは引き続きUID/GID `65532:65532`、capability全drop、read-only rootfs/source、`no-new-privileges`、network none、memory/CPU/PID制限を維持した。rootful runner環境で同じgid mappingが使えることは `NOT_VERIFIED`。通常runnerのこの環境での再現性も未確認であり、ローカルmapping回避はProduction設定へ追加していない。

最終的なoffline prompt comparison は **READY_WITH_LIMITATION**。Deletion fixture の `src/legacy-token.js` は既存の意図的なsensitive-path filterに該当し、snapshotから除外されていた。synthetic module/importの両方を中立名 `legacy-parser.js` に変更し、security filter自体は変更せず再実行した。8/8 fixtureで実CodeGraph symbol evidenceがCandidate promptへ投影され、8/8でBaseline/Candidate prompt bytesとSHA-256が異なる。change-record coverageとcleanupは全fixtureでcomplete/pass。Structural statusは7件 `complete`、renameは`partial`（renameに伴うimport/declaration行に `NO_OVERLAPPING_SYMBOL` / `NON_LINE_RECORD` が残る）。したがって全fixtureで同等の完全structural evidenceがあるとは主張しない。正常対照を含めCandidate contextが変化すること自体は品質向上の証明ではない。TruthはすべてOwner確認待ちで、モデル品質評価・実モデルbenchmarkは **NOT_RUN** のまま。

| Fixture | B / M / H (Git SHA) | Structural / cleanup | Internal / projected symbols | Batches / records / coverage | Baseline → Candidate bytes (Δ) | Baseline SHA-256 → Candidate SHA-256 |
| --- | --- | --- | --- | --- | --- | --- |
| `synthetic-long-function-v1` | `7b7d5aff8d34e7720cc2b5c7e1e679d155f55236` / same / `a2af6deba5a657fdfeea803201e146ef5e02b3cd` | complete / PASS | 2 / 1 (`calculateInvoice`) | 1 / 2 / complete | 7882 → 8041 (+159) | `1655c75703ed0d3158fca2579d16b3bda1796cef955e666ebab922335c113869` → `ac15c05908f439f97c5e26cc1eeaa5797c700929898d857dc31502384eeb8ffd` |
| `synthetic-deletion-v1` | `f040c18c42a86d2a43b8382cd7bd03851a532bbc` / same / `6a6381b74d6b073e61c7db446a2b0f6320eabe1d` | complete / PASS | 4 / 1 (`parseLegacyToken`) | 1 / 2 / complete | 1734 → 1897 (+163) | `57e2187d14d7426946d27a7a99167501bd92559bdcbebf53aa9b987052186cfb` → `ce9b5414b14ee3dea279705844a73f81c903467d52748e768cb025b2f942f93a` |
| `synthetic-rename-v1` | `b46e5b2ee64a569ca8f7064709abba0d8ce62775` / same / `b9bea7b82f9076d9d79fb7ab4544c6d3d7b389b1` | partial / PASS | 6 / 1 (`verifyUserSession`) | 1 / 5 / complete | 2177 → 2346 (+169) | `113532b3ecb0dafe1a5743baffce76733368c82db761dcc2a33fe0fcd028d393` → `5b95644de0dba8474eeafc6d06860cc6e72b9c412e6df3dbdc0957f6c2d3db90` |
| `synthetic-unchanged-caller-v1` | `0d196ea0f99d47983ac5fd64b9f02e21806b0b6a` / same / `8d6ea99313bad7e37deaa5250f7174dfc8b8a2a4` | complete / PASS | 6 / 1 (`findSession`) | 1 / 2 / complete | 1705 → 1864 (+159) | `2e99bca122c6465bb4eb14f2cad1b7b8174facd79ccf374cb0e0701ac342df29` → `cc9e9ca47f9c8088889ab240fd8c3863e326098b06c5d1ac99635679d34a0755` |
| `synthetic-same-file-split-v1` | `2365b7fbc5ea3506d0ad08f2af951d11f0c354aa` / same / `756997381274661c8bafdb559f3f3d75d92b156d` | complete / PASS | 4 / 2 (`readCache`, `refreshCache`) | 1 / 4 / complete | 2955 → 3257 (+302) | `949374b45c2a6c7524303bbeebf8ddd68d4b923a8084fd6a599f34414782fce1` → `b1bec46e3a3ce463999389badc3f9afeabb0e8b12afe837530605399d06c6c4d` |
| `synthetic-normal-control-v1` | `a19048378aee177ff1096ca255d28876cdea8a94` / same / `8d4815670439ef119c738e04361bacd863a28218` | complete / PASS | 7 / 3 (`formatName`, `normalizeDisplayValue`) | 1 / 6 / complete | 1651 → 2114 (+463) | `7a6b03f5ceaf1bf8a0783b3fba770c414972e45b7748aa7ef5485740a95c3d8f` → `2632a49e83e8bec9e87fae4f6ccd10f654906ff16250436cc0c314f3c18ea76f` |
| `synthetic-authorization-regression-v1` | `b5a3c9d1163e73583e2e1891b0a973b88edcd852` / same / `b3aa7109d397981e5766e3181293583eb97222e3` | complete / PASS | 4 / 1 (`canManage`) | 1 / 2 / complete | 1908 → 2066 (+158) | `e8f341efd0c1ede97f26edc17274866427ee234bd182989d0ac0ad3455768619` → `3beb332d91cbe2cfb538825053d7c9e6afa4dc8dae31d7af8be8e8a12b6e7c61` |
| `synthetic-related-test-contract-v1` | `5d702adcde8cdbf36bd846417dbb39aca314cf29` / same / `dc7ef5a3f6d9161a2b97753a594a8fad9929a211` | complete / PASS | 6 / 1 (`parseList`) | 1 / 2 / complete | 1726 → 1879 (+153) | `bbea92240a78852f5f49338a86a7abcb3e486a3bca0b5674bf630cbd41056094` → `f94b82a5135ae13c88f6b0b99dbb7543a719c5310c580373c7fe125e07803ad6` |

全fixtureのchange-record coverageはcomplete、Candidateは各1 batch。Baseline/Candidate prompt bytes合計は45,202 bytes（1 repeat、16 prompt）。最大promptは8,041 bytesで、Compilerの既定上限60,000 bytes以内。2 repeatsなら90,404 bytes（今回のpromptをそのまま再利用した場合）。全fixtureでBaseline/Candidateのprompt digestは異なる。tokenizer/model未選定のためtoken見積りは `NOT_RUN`。将来2 repeatsを計画する場合は最大32 review requests（Baseline 16 / Candidate 16、今回各Candidate 1 batch）だが、これは承認済み実行枠ではない。実model callsは0、cost/token usageはUNKNOWN。

Before any model execution, a trusted verifier must validate an Owner decision containing at least:

```yaml
fixture_ids: [explicit list]
fixture_manifest_sha256: ce6ff178d3a4ef62da084a76b771edb14e014ce1c7cbcce155aaed5f57f1a33d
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
