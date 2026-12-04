# CodeGraph Review Intelligence — Benchmark Evidence

- 記録日: 2026-12-04
- 範囲: offline の集計契約テストと synthetic fixture の準備のみ
- 状態: **実モデル比較は未実行。品質改善の実証結果ではない。**

## 結果の要約

実モデルの送信許可、対象モデル、追加データ送信範囲、予算、Phase A の信頼できる Owner verifier がこの作業では確認できないため、Baseline/Candidate の実行は行っていない。PR source の追加取得、モデル送信、production activation、結果公開も行っていない。

品質指標は未測定であり、TP/FP/FN がゼロという意味ではない。以下の truth は Owner が確認・修正するための提案で、まだ人間確認済み truth として使えない。fixture の `snapshotId` は synthetic fixture identity であり、Git commit SHA ではない。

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

8 fixture は `fixtures/ocr-codegraph-benchmark/` にある。各 JSON は集計器の `truth` 入力形式で synthetic change、snapshot identity、finding anchor、根拠、severity、Owner 向け確認事項を記録した。全件 `pending-owner-confirmation` のため、入力形式を満たしても採点されない。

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

## 提案する実モデル比較（未実行）

提案規模は **8 fixture × 2方式（Baseline/Candidate）× 2 repeat = 最大32 review run**。各 run 内の batch/model call 数は別に記録する。Reference model は任意で、今回の計画には含めない。

| 項目 | 今回の記録 |
| --- | --- |
| Baseline / Candidate | 全32 slot が `unexecuted` |
| 実行を止めた理由 | `PHASE_A_MODEL_ACTIVATION_NOT_APPROVED`。trusted Owner verifier、実行用 model ID、送信範囲、budget の承認を確認できない |
| requested model ID | 未選定・未承認 |
| actual attempted model IDs / fallback model IDs | `[]` / `[]`（attempt 自体なし） |
| fixture/snapshot identity | 上表の synthetic fixture ID。Git SHA ではない |
| prompt bytes / input tokens / output tokens | UNKNOWN（比較用 prompt を実行・計測していない） |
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
