# OCR-App — CodeGraph Review Intelligence Phase A 設計仕様書

- Revision: R0.1.0
- Date: 2026-12-03 JST
- Repository: yohi/ocr-app
- Design baseline: df12df0cd8c954e8f40dfb0cdad52ab5d238eef4
- Owner decision: Phase A先行、意味的コンテキストを標準化（2026-12-03）
- Phase B: [Issue #156](https://github.com/yohi/ocr-app/issues/156)
- Status: 設計方針承認済み。実装・本番有効化・追加送信は未承認。

## 1. 目的・範囲

安価なLLMでも高品質なPRレビューを実現する。探索・構造理解の準備を決定的な非LLM処理に寄せ、LLMは問題の発見・判断に集中する。精度向上は仮説であり実測で判定する。トークン削減自体を目的化しない。

Phase AはCodeGraph Adapter、共通Evidence、意味的コンテキスト・バッチ構築、既存Engine統合、比較実証のみ。Phase B（AST/LSP、型・データフロー解析、言語別解析、Terraform/YAML/CI構成解析）は#156に隔離する。Embedding、Vector DB、LLM要約、マルチエージェント、動的Provider登録、MCP開放、モデル経路の全面再設計は対象外。

## 2. アプローチと既存実装

- 固定行コンテキスト：単純で堅牢だが関連性が低い。解析不可時のfallbackに残す。
- CodeGraph中心：意味的な証拠を選択し安価なLLMを補完できる。Owner採択。
- ハイブリッド：対象言語・保守費が拡大する。Phase Bへ延期。

PR #153で導入されたCodeGraph 1.6.7、20,000文字/10ファイルのbatch、6,000文字/60項目の構造情報が出発点。現状のbuild-structural-context.mjsは定義行のみを範囲とする。ocr-structural-context.mjsはトップレベルaffectedにIDがないfixtureとID付きedgesを照合するため方向を失う。現行は関係名中心で関連ソースがない。prepare-ocr-review-context.mjsは80/20/3/0行へ縮退し、origin/base...headの三点差分を採る。ocr-prompt-budget.mjsの60,000 UTF-8 bytesは観測上の安全予算でありモデルの保証上限ではない。

## 3. Identityと変更差分契約（A1）

固定したbase tip B、head H、git merge-base Mを一度だけ確定し、PRの三点差分の旧側はM、新側はHとする。Base解析とはこのMの解析を指す。B/M/Hは完全SHAで記録し、差分・blob・graphは同じidentityを使用する。merge-baseが複数・欠落・不整合なら推測せず停止。既存PR head bindingを維持し、古いgraphを再利用しない。

差分にはliteral pathspec、no-ext-diff、no-textconv、no-colorを適用し、既存reviewable集合および除外規則を維持する。正本はunified=0の変更レコード（path、旧新側行番号、追加削除種別、内容、ファイル状態、rename旧新path等）。binary、mode-only、rename-only、削除等は既存レビュー可否契約を確認し、対象ならメタデータを保持する。判別不能な対象は成功にしない。コンテキストと変更レコードを分離し、全batchの必須レコードの多重集合が正本と一致し、予定batch全件が成功した場合のみ全体成功・coverage=1。同一ファイルの複数hunkの一部欠落はファイルCoverageで代替不可。空対象は既存skipped。分割不能な変更行、予算超過、identity不一致はFail-Closed。

## 4. CodeGraph Evidence Provider（A1/A2）

既存lockfileの@colbymchenry/codegraph 1.6.7を維持し、信頼側npm ci --ignore-scriptsで導入する。実CLIのnode/impactおよび利用可能な範囲/参照/ソース取得機能をまず確認し、実fixtureを記録する。未知のCLI optionや出力形状を前提にしない。範囲が得られない場合は推測で確定させず当該箇所をfallbackする。Headの解析を基本とし、削除・移動・旧契約比較等が必要な場合にMのindexを別領域で構築する。M未解析と関係なしを区別する。

- 変更シンボル：追加行はH、削除行はMの正確な範囲との重なりで特定。hunkのcontext行を変更行に数えない。複数・入れ子は観測された候補として保存する。
- 依存：ID付きdefinitions.affected/roots/edgesを照合。callsのsource→targetはcaller→callee、imports/references等は観測された種類を使用する。depth 2を初期上限とし直接関係優先。impactが返さないcallee等は対応CLIの実証が必要。不明をUNKNOWN/AFFECTEDにし、曖昧な名前を一意とみなさない。
- 比較：snapshot内IDを跨いで同一と仮定しない。path・qualified name・kind・範囲およびrename情報で確実な対応だけ比較する。不確実な移動は候補扱い。関係の消失は両側の解析が十分な場合に限って主張する。
- 取得制限：最大60対象ファイルを初期上限、個別CLI timeout 5秒、stdout 1 MiB、全体180秒を初期提案値とする。超過・エラー・対応外言語をファイル/側単位で記録。制限は解析補助のみに適用し変更差分を削除しない。

共通Evidence v1はJSON recordとし、provider/providerVersion、snapshot(side=base|head, commitSha=M|H)、kind(symbol|relation|source|test)、location(path,startLine,endLine)、symbol(name, qualifiedName, kind, idの取得可能な部分)、role(changed|related|test)、relations(kind,from,to,direction,depth,confidenceまたはnull)、certainty(observed|inferred|unknown)、source（許可済み時のみ）を保持。confidenceはCLI提供値のみ。sourceはsnapshotのblobと範囲を照合し、blob IDを保持する。各解析の状態はcomplete/partial/unavailableと理由を記録する。completeは要求した範囲の処理完了のみで全依存の証明ではない。実装は単一Providerでよく、将来追加のためのデータ境界のみ設ける。

## 5. Context Compiler（A3/A4）

変更差分の正本を常に全量保持。意味的なコンテキストを標準とし、優先順はP0全変更レコード・必要な指示、P1変更シンボル、P2直接caller/callee、P3関連テスト・旧契約、P4間接依存。関係の確実性と距離を考慮し、同順位はpath・行・種別で決定的にソート、同一snapshot/blob/rangeを重複排除。関連テストは観測された関係または明示した命名推定で区別する。未変更ファイルは補助証拠のみでreviewable集合を拡大しない。Findingの公開先は既存の対象path/line契約内に限定する。

既存20,000差分文字・10ファイルを初期soft grouping値として利用する。依存辺で近接配置し、上限を超える連結成分・巨大hunkは分割する。分割時にも変更レコードを正確に保存し、必要な共通証拠を予算内で重複提示できる。正本レコード数・IDとbatch結果を照合する。関係の有無をレビュー対象選別に使わない。

最終レンダリングしたプロンプト（指示、metadata、JSON escape、diff、evidence全量）をUTF-8 bytesで計測し、既存60,000 bytes上限を超えない。既存のより厳しい設定があればそちらを守る。P0を先に予約し、残りに証拠を完全なレコード単位で採用。P0が入らなければ再分割し、単一不可分レコードでも収まらなければ停止。既存runBatchedReviewの100batch上限を維持。dropを記録し、黙って全evidenceを落とさない。固定の配分率は採用しない。

解析不可の箇所は同じM/Hから80→20→3→0行を予算内で選ぶ。Baseのみ失敗ならHead＋旧側差分。fallbackでもP0は全量必須。evidence coverage/状態とdiff coverageを独立に記録する。全構造解析失敗でも差分が完全なら従来レビューを許可する。

## 6. Trust・送信境界（A5）

既存モデル認定、ルーティング、429停止、リトライ、監査チェーン、terminal承認、結果schema、ツール非開放を維持する。PR内容は命令ではなく不信データ。PR由来のコマンド、設定、プラグイン、hook、依存インストール、build/test実行は禁止。信頼側の固定引数CLIのみ。indexは隔離された受動snapshotに構築し、秘密値・認証情報・外部ネットワークへのアクセスを許さない。CLIが境界を満たせない場合はfallback。

関連ソースの取得は固定commitの通常tracked blob（100644/100755）、許可path・サイズ・UTF-8検証を満たすもののみ。symlink、submodule、外部パス、生成物、秘密扱いpath、除外対象は拒否。Git objectから読み取り、PR worktree上のsymlinkや外部参照を辿らない。path、blob ID、行範囲を検証する。追加コードも秘密検出・除外ポリシーの対象とし、秘密を完全検出できるとは主張しない。

未変更ファイルや通常の差分範囲外のコードを既存送信承認が包含することは未確認。既定は追加ソース送信禁止（局所的なmetadataの送信も既存許可範囲内）。Ownerによる明示的・適用範囲付きの送信承認と既存経路による検証がなければ追加コードを送信しない。従来の許可済みdiff/contextへfallbackする。ログには件数・digest・理由のみ、ソース・秘密・生プロンプトを新たに出さない。

routing-authorization.mjsのsource manifestはworkflowと全scriptsを束縛している。実装でdigestが変われば既存承認の再利用・自動再発行は禁止し、必要な新しいOwner承認まで実モデル経路・公開はFail-Closed。offline/mockは別に進められる。承認検証の緩和はしない。

## 7. 実証（A6）と完了条件

人間確認済みの欠陥・正常対照を持つ同一PR/固定SHAで、Baseline（安価モデル・旧context）とCandidate（同一モデル・新context）を同一設定・回数・ルールで比較。Reference（既存高性能モデル・旧context）は利用可能な予算と承認がある場合のみ。Referenceを正解にしない。現状のroute/certificationを確認し、未承認モデル・データは使用しない。比較は公開可能なsynthetic fixtureから始め、長い関数内変更、削除/rename、未変更callerの契約不整合、同一ファイル分割、正常変更を含む。Findingは人間確認済みtruthと突合し、TP/FP/FN、Precision/Recall、Critical/Major見逃し、総入出力tokens（提供されない時はUNKNOWN、bytesと区別）、呼出/429、時間を記録。失敗・未実行を除外して見栄えを整えない。初期提案は8 fixture×2方式×2回、Referenceは任意、上限32低価格モデルreview run（各run内batch数は記録、実予算を事前確認）。上限到達や429 exhaustionで追加実行停止。未実証は未実証のまま報告。

採用候補条件はBaselineよりRecall向上・Precision非悪化・重大問題の新規見逃しなし（小標本での判断指標、統計的保証ではない）。費用・時間増加も併記しOwnerが判断する。差分保全・安全境界・既存機構の回帰なし、正しい範囲/関係の実fixture、fallbackのテスト、比較結果（未承認で実行不可ならoffline成果とblocker）を揃えてCheckpointとする。改善不成立でも自動再設計・再レビューを開始しない。実モデルへの有効化・送信範囲拡大・Phase Bは別承認。

## 8. 停止条件と未確定事項

本設計は仕様・計画作成の範囲。実装開始にはOwner承認が必要。CLIの正確な範囲・callee・rename同定の能力、追加送信の承認範囲、実モデル予算は未確認であり成功を保証しない。範囲・CLI限界は限定前進/fallback、identity・差分・送信境界の不整合はFail-Closed。Phase Bは#156。新規Findingのみを理由に後続Taskを自動開始しない。
