# OCR-App — CodeGraph Review Intelligence Phase A 設計仕様書

- Revision: R0.1.1（F-001〜F-004限定文書是正案）
- Date: 2026-12-03 JST
- Repository: yohi/ocr-app
- Branch: feature/codegraph-review-intelligence
- Design baseline: df12df0cd8c954e8f40dfb0cdad52ab5d238eef4
- Reviewed HEAD: 9facc87b443f048946033ab7d5f4e5a474c19338
- Owner decision: Phase A先行、意味的コンテキストを標準化（2026-12-03）
- Phase B: [Issue #156](https://github.com/yohi/ocr-app/issues/156)
- Status: 是正案・Owner文書受入未承認。Implementation GO・正式Gate解除・本番有効化・追加送信・実モデル実行は未承認。

## 1. 目的・範囲

安価なLLMでも高品質なPRレビューを実現する。探索・構造理解の準備を決定的な非LLM処理に寄せ、LLMは問題の発見・判断に集中する。精度向上は仮説であり実測で判定する。トークン削減、文書完成度、Findingゼロを目的化しない。判断権限はHuman Ownerにある。

Phase AはCodeGraph Adapter、共通Evidence、意味的コンテキスト・バッチ構築、既存Engine統合、比較実証のみ。Phase B（AST/LSP、型・データフロー解析、言語別解析、Terraform/YAML/CI構成解析）は#156に隔離する。Embedding、Vector DB、LLM要約、マルチエージェント、動的Provider登録、MCP開放、モデル経路の全面再設計は対象外。

## 2. アプローチと既存実装

- 固定行コンテキスト：単純で堅牢だが関連性が低い。解析不可時のfallbackに残す。
- CodeGraph中心：意味的な証拠を選択し安価なLLMを補完できる。Owner採択。
- ハイブリッド：対象言語・保守費が拡大する。Phase Bへ延期。

PR #153で導入されたCodeGraph 1.6.7、20,000文字/10ファイルのbatch、6,000文字/60項目の構造情報が出発点。現状のbuild-structural-context.mjsは定義行のみを範囲とする。ocr-structural-context.mjsはトップレベルaffectedにIDがないfixtureとID付きedgesを照合するため方向を失う。現行は関係名中心で関連ソースがない。prepare-ocr-review-context.mjsは80/20/3/0行へ縮退し、origin/base...headの三点差分を採る。ocr-prompt-budget.mjsの60,000 UTF-8 bytesは観測上の安全予算でありモデルの保証上限ではない。

## 3. Identityと変更差分契約（A1、F-004）

### 3.1 Previewより前の固定

信頼側Workflowはcheckout後、OCR CLI previewより前にbase tip B、payloadで束縛されたhead H、唯一のgit merge-base Mを一度だけ確定する。PRの三点差分の旧側はM、新側はHとする。Base解析とはMの解析を指す。B/M/Hは完全SHAで記録し、既存PR head bindingおよび対象repo/run identityに束縛する。merge-baseが複数・欠落・不整合なら推測せず停止。以後origin/baseを再解決しない。base ref移動による暗黙のsnapshot更新は禁止する。ルールは信頼側の既存ルールファイルとそのdigestに固定し、preview・rule resolutionで同一内容を用いる。

現行Workflow（L188–218）はOCR CLI 1.14.4の `ocr delegate preview --format json --rule <trusted-rule> --from origin/$BASE_REF --to $COMMIT_SHA` をcontext構築前に実行する。既存check-opencodereview-contract.mjsとopencodereview-contract.mjsにはpreviewのfrom/to/merge_base、件数・対象リストの検証がある。ただし実CLIのSHA引数受理・出力表現とB!=Mの意味は未実証。Task 1で固定synthetic Git履歴による既存contract checkを拡張して確認する。Phase Aの固定呼出は `--from B --to H`（完全SHA）とし、CLIのfrom/toがB/H、merge_baseがMに解決されることを検証する。CLIがこの契約を満たさなければPhase Aのpreviewを失敗とし、可変refの再利用・独自分類への置換をしない。旧previewとの意味の一致も固定refのfixtureで確認し、既存の選択規則を変更しない。

### 3.2 Selectionの検証

信頼側で固定M/Hの全変更ファイル台帳（path、旧新path、status、rename等のメタデータ）を既存previewと同じdiff/rename意味で生成する。reviewable/excludedの各リストは有効なidentity、件数、path/status、除外理由を検証し、重複や両集合の交差がなく、両集合のunionが台帳に完全一致することを確認する。renameは旧新pathの対応で比較し、削除は旧側pathを保持する。正常な除外は必須変更正本の対象外とするが、台帳・選択検証からは除外しない。対象規則の評価は固定されたtrusted ruleを用いる。判別不能なbinary、mode-only、rename-only等の既存レビュー可否は実CLI契約で確認し、勝手に対象化・除外しない。

固定Identityとverified selectionをreviewable/excluded選択、rule resolution、canonical change records、fallback diff、CodeGraph index、source blob取得へ伝播する。正しく検証されたreviewable空集合のみskipped。preview失敗・不正JSON・対象集合不整合・取得失敗はfailed、coverage=0とし、ルール・モデルの起動に進めない。CodeGraphの関係情報によって対象集合を減らさない。

### 3.3 変更正本

差分にはliteral pathspec、no-ext-diff、no-textconv、no-colorを適用し、既存reviewable集合および除外規則を維持する。正本は固定M/Hのunified=0の変更レコード（path、旧新側行番号、追加削除種別、内容、ファイル状態、rename旧新path等）。binary、mode-only、rename-only、削除等は既存レビュー可否契約を確認し、対象ならメタデータを保持する。判別不能な対象は成功にしない。コンテキストと変更レコードを分離し、全batchの必須レコードの多重集合が正本と一致し、予定batch全件が成功した場合のみ全体成功・coverage=1。同一ファイルの複数hunkの一部欠落はファイルCoverageで代替不可。分割不能な変更行、予算超過、identity不一致はFail-Closed。

## 4. CodeGraph Evidence Provider（A1/A2、F-002）

既存lockfileの@colbymchenry/codegraph 1.6.7を維持し、信頼側npm ci --ignore-scriptsで導入する。実CLIのnode/impactおよび利用可能な範囲/参照/ソース取得機能をまず確認し、実fixtureを記録する。未知のCLI optionや出力形状を前提にしない。範囲が得られない場合は推測で確定させず当該箇所をfallbackする。Headの解析を基本とし、削除・移動・旧契約比較等が必要な場合にMのindexを別領域で構築する。M未解析と関係なしを区別する。

- 変更シンボル：追加行はH、削除行はMの正確な範囲との重なりで特定。hunkのcontext行を変更行に数えない。複数・入れ子は観測された候補として保存する。
- 依存：ID付きdefinitions.affected/roots/edgesを照合。callsのsource→targetはcaller→callee、imports/references等は観測された種類を使用する。depth 2を初期上限とし直接関係優先。impactが返さないcallee等は対応CLIの実証が必要。不明をUNKNOWN/AFFECTEDにし、曖昧な名前を一意とみなさない。
- 比較：snapshot内IDを跨いで同一と仮定しない。path・qualified name・kind・範囲およびrename情報で確実な対応だけ比較する。不確実な移動は候補扱い。関係の消失は両側の解析が十分な場合に限って主張する。
- 取得制限：最大60対象ファイルを初期上限、個別CLI timeout 5秒、stdout 1 MiB、全体180秒を初期提案値とする。超過・エラー・対応外言語をファイル/側単位で記録。制限は解析補助のみに適用し変更差分を削除しない。

### 4.1 隔離実行契約

方式は既存ubuntu-latest runnerのDockerコンテナに限定する。新規外部環境・privileged・権限拡大は不要とする設計であり、Docker可用性と以下の隔離条件の成立はTask 2で実証する。非隔離CLI、checkout上の直接実行、別sandbox方式への自動切替は禁止。

- 信頼側snapshot builderが固定M/Hに対してGit tree/blobを列挙・読み取り、通常tracked blob（mode 100644/100755）だけを専用run一時領域へ書く。git checkout/archiveのhook/filterやPR由来コードを実行しない。pathの絶対・親参照・制御文字・衝突・予約名・書き込み先外への逸脱を拒否し、symlink（120000）、submodule（160000）、.git、PR由来CodeGraph設定/プラグイン、秘密扱い・除外対象を取り込まない。対象の取りこぼしは構造解析partial/unavailableとして扱い、差分正本に影響させない。snapshotのファイルmodeは非実行としblob identityを記録する。
- 依存供給段階はPRデータと分離した信頼側。既存lockfileとdigestで固定したNode実行用ベースイメージを使い、trusted packageのみnpm ci --ignore-scriptsで取得して実行用imageを準備する。PRのDockerfile、package.json、npm設定、スクリプトを使用しない。image ID/digestとCLI identityを検証後、解析はそのローカルimageのみ（pull禁止）。依存取得に必要な通信は解析コンテナに継承しない。ベースイメージdigestはTask 2で信頼済み供給元から確定・記録し、未確認なら実行しない。
- 解析はM/Hそれぞれ専用コンテナ・indexを使用。mountは当該snapshotのread-onlyと当該side専用index領域のread-writeのみ。CLI 1.6.7のindex位置を実CLIで確認し、snapshot内の予約indexパスに限り別mountを重ねる。その他のsource領域は書き込み不可。index位置を制限できない場合はfallback。root filesystem read-only、/tmpのみサイズ制限付きtmpfs、非root（専用UID/GID）、cap-drop ALL、no-new-privileges、既定seccomp、network none、private PID/IPC、PID/メモリ/CPU制限。host PID/IPC/network、device、Docker socket、checkout、.git、HOME、credentials、runner temp全体、他side/indexをmountしない。環境変数は明示allowlist（PATH、専用HOME/TMPDIR、必要なlocaleのみ）。token・OAuth・クラウド認証・proxy環境を渡さない。entrypointは信頼側の固定CLI/引数のみ。
- 起動前にDockerの利用可能性、mount解決先、image identity、設定を検証。解析前に同一制約で受動probeを行い、read-only source、専用indexだけの書き込み、非root、資格情報非継承、host canary非可視、外部network/host network非接続を確認する。probe不成立・設定不一致・timeout・エラーは該当sideをSTRUCTURAL_CONTEXT_UNAVAILABLE（部分成功ならpartial）として扱い、解析を開始/継続しない。個別5秒/1 MiB、全体180秒で停止し、名前/IDで当該コンテナをkill/removeする。finallyでコンテナ、side別snapshot/index/一時データを削除する。cleanup失敗は記録し、残留コンテナが停止できない場合はそのrunのモデル送信を停止する。追加のhost権限や外部環境が必要ならOwner判断までHOLD、通常差分のoffline作業は継続可。

共通Evidence v1はJSON recordとし、provider/providerVersion、snapshot(side=base|head, commitSha=M|H)、kind(symbol|relation|source|test)、location(path,startLine,endLine)、symbol(name, qualifiedName, kind, idの取得可能な部分)、role(changed|related|test)、relations(kind,from,to,direction,depth,confidenceまたはnull)、certainty(observed|inferred|unknown)、source（取得・送信境界に従う）を保持。confidenceはCLI提供値のみ。sourceはsnapshotのblobと範囲を照合し、blob IDを保持する。各解析の状態はcomplete/partial/unavailableと理由を記録する。completeは要求した範囲の処理完了のみで全依存の証明ではない。実装は単一Providerでよく、将来追加のためのデータ境界のみ設ける。

## 5. Context Compiler（A3/A4、F-003）

変更差分の正本を常に全量保持。意味的なコンテキストを標準とし、優先順はP0全変更レコード・必要な指示、P1変更シンボル、P2直接caller/callee、P3関連テスト・旧契約、P4間接依存。関係の確実性と距離を考慮し、同順位はpath・行・種別で決定的にソート、同一snapshot/blob/rangeを重複排除。関連テストは観測された関係または明示した命名推定で区別する。未変更ファイルは補助証拠のみでreviewable集合を拡大しない。Findingの公開先は既存の対象path/line契約内に限定する。

既存20,000差分文字・10ファイルを初期soft grouping値として利用する。依存辺で近接配置し、上限を超える連結成分・巨大hunkは分割する。分割時にも変更レコードを正確に保存し、必要な共通証拠を予算内で重複提示できる。正本レコード数・IDとbatch結果を照合する。関係の有無をレビュー対象選別に使わない。

### 5.1 単一送信契約

次の6層は別の型とし、内部情報を暗黙に送信しない。

| 層 | 正本・責務 |
| --- | --- |
| InternalContext | snapshots、verified selection、rulesとdigest、全変更records、fallback diff。信頼側のみ。 |
| InternalEvidence | 共通Evidence v1、解析状態、provenance、取得制限・診断。信頼側のみ。 |
| BatchPlan | id、files、recordIds、diff、evidence（送信許可済みのみ）、dto、prompt、promptBytes、promptSha256。Compilerが一意に構築。 |
| ModelReviewDTO | base_ref、commit_sha、reviewable_files（当該batchのみ、path/status）、excluded_files（既存許可済みmetadataのみ、path/status/exclude_reason）、rules（既存schema・該当batchに必要な許可済みルール）、diff（当該batchのみ）、evidence（当該batchの許可済み投影）。 |
| RenderedPrompt | 共通rendererがDTOから生成した検証済みUTF-8文字列。byte数とSHA-256で束縛。 |
| ExecutionReceipt | 信頼側でbatch ID、recordIds、promptSha256、attempt index/model、成功/失敗/未実行を関連付ける。モデル自己申告を正本としない。 |

DTOは明示allowlistで新規構築する。nested fieldも既存schemaと許可済みEvidence投影で限定し、内部context/evidenceのspreadを禁止する。DTOのevidenceはBatchPlan.evidenceからの単一投影であり、独立した第二の注入源ではない。全変更records、他batchの差分、raw graph、診断、未承認sourceを送信しない。rulesは既存ルールの意味・指示を変更せず、選択根拠を内部記録する。モデル向け指示は「当該batchの差分」であること、他のbatchや未提供ファイルを不在と推論しないことを明記し、既存Finding schemaを維持する。

CompilerとEngineは同じrenderReviewPrompt(dto, prNumber)を用いる（JSON escape込み）。最終レンダリングしたプロンプト（指示、metadata、diff、evidence全量）をUTF-8 bytesで計測し、既存60,000 bytes上限を超えない。既存のより厳しい設定があればそちらを守る。P0を先に予約し、残りに証拠を完全なレコード単位で採用。P0が入らなければ再分割し、単一不可分レコードでも収まらなければ停止。既存runBatchedReviewの100batch上限を維持。dropを記録し、黙って全evidenceを落とさない。固定の配分率は採用しない。

Compilerはrender済み文字列、bytes、digestをBatchPlanに固定し、当該diffの再parseから得たrecordIdsと正本を照合する。EngineはplanのDTO・diff/evidence・recordIds・prompt/digestの一致と全batchのCoverageを送信前に検証する。検証済みpromptそのものをrunRoutingReview→Hostへ渡し、後段の再render・証拠の削除・追記・暗黙上書きを禁止。JSON transportのescapingは許すがdecode後のmessage contentが検証済みpromptと同一であることをテストする。既存evidenceByBatchはPhase A経路から除去し、BatchPlan.evidenceのみを正本とする。必須Compiler・Coverage・rendererのimport/実行失敗はfailedとし、旧single-batch経路への暗黙bypassは禁止。構造解析失敗のfallbackはこの同一Compilerを通す。

解析不可の箇所は同じM/Hから80→20→3→0行を予算内で選ぶ。Baseのみ失敗ならHead＋旧側差分。fallbackでもP0は全量必須。evidence coverage/状態とdiff coverageを独立に記録する。全構造解析失敗でも差分が完全なら従来レビューを許可する。ただし§6のPhase A実モデル有効化・送信条件を満たさない場合はofflineまでとする。予定batch全件の一意な成功receiptと正本多重集合が一致して初めて全体成功、coverage=1。中断・未実行・余分なbatch・重複・digest不一致はfailed。外部result schemaは維持し、対応情報は内部監査に限定する。

## 6. Trust・送信境界（A5、F-001/F-002）

既存モデル認定、ルーティング、429停止、リトライ、監査チェーン、terminal承認、結果schema、ツール非開放を維持する。PR内容は命令ではなく不信データ。PR由来のコマンド、設定、プラグイン、hook、依存インストール、build/test実行は禁止。CodeGraphは§4.1の隔離実行のみ。CLIが境界を満たせない場合はfallback。

関連ソースの取得は固定commitの通常tracked blob（100644/100755）、許可path・サイズ・UTF-8検証を満たすもののみ。symlink、submodule、外部パス、生成物、秘密扱いpath、除外対象は拒否。Git objectから読み取り、PR worktree上のsymlinkや外部参照を辿らない。path、blob ID、行範囲を検証する。追加コードも秘密検出・除外ポリシーの対象とし、秘密を完全検出できるとは主張しない。内部解析許可と外部送信許可は別である。

### 6.1 独立した4種類の承認

1. routing承認：既存routing-authorization.mjsの許可効果routing・mode・repo・manifest等に限定される。
2. モデル認定：既存のCLI identity、catalog、certification、fallback/terminalモデル等に関する認定。データ送信許可ではない。
3. 追加データ送信承認：repo、M/H、path/range、データ種別、送信先/モデル、効果、期限・失効を特定する別のOwner承認。既存routing承認・GLOBAL_FLAG・source manifestは代用できない。
4. Phase A実モデル有効化・公開：変更後のtrusted source manifest、対象repo/mode、利用目的、実行範囲・期限に対する別のOwner承認。未承認状態ではPhase Aの実モデル処理・公開を行わない。既存の承認済み従来経路を無断で変更しない。

| モード | 現行経路 | Phase Aで必要な条件 |
| --- | --- | --- |
| off | runRoutingReviewから直接legacy Host | Phase A有効化と送信境界を共通Host gateで検証。既存legacyモデル規則を維持。routing承認の存在を仮定しない。 |
| off + Global Opt-in | GLOBAL_FLAGによる起動、pinned model/terminal認定 | GLOBAL_FLAGを追加送信・Phase A有効化と扱わず、共通gateと既存認定をAND。 |
| shadow | routing startup承認＋legacy Host（routeなしの場合も） | 既存shadow承認と共通gateをAND。shadowを送信免除にしない。 |
| enforce | routing startup承認・認定済みroute | 既存承認・モデル認定と共通gateをAND。 |

既存routing承認のschemaには追加path/snapshot/送信先許可がなく、実環境での追加データ送信承認範囲は未確認。Phase Aの最小実装では `authorizeSource(...) -> {allowed:false, reason:'ADDITIONAL_EGRESS_NOT_APPROVED'}` の拒否固定契約とする。未変更ソース、従来許可済みdiff/context外のソースおよび新たな外部送信範囲のEvidence（関係metadataを含む）を実モデルDTOに含めない。従来送信が許可された範囲は既存経路の契約に照らして明示的に確認できるものだけとし、不明は拒否。offline/mockでは固定syntheticデータのみを使って完全な意味的contextを検証できる。拒否固定を解除する機構・Registry変更は今回設計/実装しない。別途Owner承認・検証可能な経路が整うまで追加送信はHOLD。新機能の実モデル有効化自体が未承認なら、従来範囲への縮退を理由にPhase Aから送信しない。

### 6.2 最終送信責務

信頼側のocr-engine.ymlのPhase A統合処理がDTO allowlist、承認済みEvidence、完全Coverage、promptBytes/digest、Phase A activation identityを検証して実行する。追加データはTask 3で拒否し、Task 5の共通gateが最終promptに禁止データがないことを確認する。run-routing-review.mjsのoff直接Host分岐を含む全review Host経路へ、既存authorizeBeforeSpawnとAND合成したPhase A gateを伝播する。Phase A reviewではgate未供給・例外・不明は拒否。信頼側antigravity-host.mjsのreadChildで各spawn直前に、当該attemptの実model ID/送信先、現時点の許可/期限・失効、manifest、固定snapshot、batch ID、prompt digestとUTF-8 bytesを確認する。初回、retry、fallback、terminal attemptのすべてで同じ検証済みpromptとgateを使用し、既存routing/model認定の再検証を弱めない。送信直前のstdin message contentが検証済みpromptと一致しない場合も送信せず停止。gate拒否は非retryのfailed。別モデルへのfallbackで回避しない。既存thread経路と旧review契約の変更は対象外（Phase Aデータを持ち込まない）。routing decision等の別送信先にもPhase A内部context/Evidenceを渡さず、既存決定用許可済み入力に限定する。

routing-authorization.mjsのsource manifestはworkflowと全scriptsを束縛する。実装でdigestが変われば旧digestの承認の再利用・自動再発行は禁止。shadow/enforceでは適用される既存承認の一致が必要であり、off/Global Opt-inでもそれだけではPhase A有効化できない。全モードで変更後manifestに対するOwner有効化承認と検証可能な既存条件が成立するまでPhase A実モデル送信・結果公開はFail-Closed。追加送信は別承認・別途検証経路が必要であり本Phaseでは拒否固定。承認情報を信頼側で検証できない場合のPhase A activationも拒否固定とし、未検証のflag/環境変数で許可しない。offline/mockは追加承認を待たず進められる。ログは件数・digest・理由のみ、ソース・秘密・生プロンプトを新たに出さない。

## 7. 実証（A6）と完了条件

人間確認済みの欠陥・正常対照を持つ同一PR/固定SHAで、Baseline（安価モデル・旧context）とCandidate（同一モデル・新context）を同一設定・回数・ルールで比較。Reference（既存高性能モデル・旧context）は利用可能な予算と承認がある場合のみ。Referenceを正解にしない。現状のroute/certificationを確認し、未承認モデル・データは使用しない。比較は公開可能なsynthetic fixtureから始め、長い関数内変更、削除/rename、未変更callerの契約不整合、同一ファイル分割、正常変更を含む。Findingは人間確認済みtruthと突合し、TP/FP/FN、Precision/Recall、Critical/Major見逃し、総入出力tokens（提供されない時はUNKNOWN、bytesと区別）、呼出/429、時間を記録。失敗・未実行を除外して見栄えを整えない。初期提案は8 fixture×2方式×2回、Referenceは任意、上限32低価格モデルreview run（各run内batch数は記録、実予算を事前確認）。上限到達や429 exhaustionで追加実行停止。未実証は未実証のまま報告。

各runにrequested model ID、actual attempted model IDs、fallback model IDs、fixture/snapshot identity、Baseline/Candidate、successful/failed/unexecuted、prompt bytes、input/output tokens、model calls、retry/429、elapsed timeを記録する。actual modelが異なる、または確認できないrunは同一モデル比較の成功に含めず、別集計し理由を示す。追加送信/実モデル有効化未承認の場合はoffline/mock成果のみ報告して停止する。拒否固定の追加Evidenceを送信して比較を成立させない。

採用候補条件はBaselineよりRecall向上・Precision非悪化・重大問題の新規見逃しなし（小標本での判断指標、統計的保証ではない）。費用・時間増加も併記しOwnerが判断する。差分保全・安全境界・既存機構の回帰なし、正しい範囲/関係の実fixture、fallbackのテスト、比較結果（未承認で実行不可ならoffline成果とblocker）を揃えてCheckpointとする。改善不成立でも自動再設計・再レビューを開始しない。実モデルへの有効化・送信範囲拡大・Phase Bは別承認。

## 8. 停止条件と未確定事項

本是正はF-001〜F-004の文書2件のみ。CLIの正確な範囲・callee・rename同定、OCR 1.14.4の固定SHA preview、Docker隔離成立、追加送信承認範囲、実モデル予算・品質効果は未実証。CLI/隔離の限界は限定前進/fallback、selection/identity・差分・送信境界不整合はFail-Closed。追加送信・実モデル有効化を検証できない場合は拒否固定でoffline/mockを進められる（実装開始自体は別承認）。新規環境構築や権限拡大はOwner承認を必要とする。Phase Bは#156。

是正結果のOwner受入・Implementation GO・正式Gate解除は未承認。追加調査、独立レビュー、再訂正、実装、Commit/Push、PR/Issue/Release変更を自動開始しない。checkpoint: HUMAN_OWNER_DECISION。stop_here: true。
