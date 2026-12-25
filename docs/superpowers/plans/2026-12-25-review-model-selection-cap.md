# レビューモデル選択の上限 実装計画

> **実装者向け:** 各タスクを順に実行し、チェック項目を完了してください。テストを先に追加してから実装します。

**目標:** 判断LLMの助言が過剰なモデルを選んでも、通常リスクのレビューでは決定的なポリシー上限を越えないようにする。

**方式:** 既存のリスク判定を使い、判断LLMはレビュー層を提案するだけにする。信頼側のモデル選択処理が提案を上限内に制限し、選択失敗時にも上限を維持する。上限内に認定済みモデルがなければ、上位モデルへ昇格せず失敗として扱う。

**技術:** Node.js ES modules、`node:test`、既存のActions workflow scriptsとJSON catalog。

**設計:** `docs/superpowers/specs/2026-12-25-review-model-selection-cap-design.md`

## 全体制約

- 判断LLMはモデルIDではなくレビュー層の助言だけを返す。
- 通常時の上限と高リスク時の昇格条件は、信頼側の決定的ポリシーで強制する。
- 選択失敗時も通常時の上限を維持し、上位モデルへ暗黙に昇格しない。
- 上限をprimary modelと全fallback候補に適用する。
- 明示的なdecision LLM opt-inがあるmode `off`も対象にし、decision LLMを使わない既存経路は変えない。
- モデルIDは実行時に検証済みの既存カタログからだけ選ぶ。
- 生の差分や秘密は新たにログへ出さない。モデル名と固定分類値だけを記録する。
- 実モデルでの品質・費用比較は、別途承認がない限り行わない。

## 確認観点

- リスク判定の欠落・未知値: 上位層へ昇格せず、決定的な安全側の挙動を維持する。Task 1でテストする。
- 判断LLMが上位層を提案する通常変更: 上限を適用して低コスト層を選ぶ。Task 1でテストする。
- 高リスク変更: 既存のリスク条件が許可する場合だけ上位層を選べる。Task 1でテストする。
- 通常変更のfallback policyに上位モデルが含まれる場合: 上限外候補は実行されない。Task 1でテストする。
- 上限内に認定済みモデルがない場合: 上位モデルへ切り替えず失敗とする。Task 1でテストする。
- 直列化・監査ログへの値の伝播: 提案、リスク下限、上限、選択モデル、実行モデルを区別して記録する。Task 2でテストする。

---

### Task 1: 決定的な戦略上限を適用する

**Files:**
- Modify: `.github/workflows/scripts/select-review-model.mjs`
- Test: `.github/workflows/scripts/select-review-model.test.mjs`
- Read-only reference: `.github/workflows/config/review-model-catalog.json`

**Interfaces:**
- Existing input: `selectReviewRoute({ ... })`
- Preserve existing route result field meanings. Add `decisionProposal`, `riskFloor`, and `strategyCeiling` as the normalized LLM proposal, deterministic risk minimum, and deterministic maximum. Invalid or absent `risk_floor` fails before model resolution; `proposedStrategy` remains the effective strategy proposal after policy.
- Existing catalog mapping remains `fast` → `gemini-3.8-flash-medium`, `deep` → `claude-opus-5-5-high`; do not add or recertify models.

- [ ] **Step 1: 通常リスクで上位提案が制限される失敗テストを追加する**

`selectReviewRoute` に通常リスクと `deep` の提案を渡し、`decisionProposal === 'deep'`、`riskFloor === 'fast'`、`strategyCeiling === 'fast'`、`proposedStrategy === 'fast'`、`selectedStrategy === 'fast'`、選択モデルと全fallback候補が `fast` tier以下であることを検証する。明示的decision LLM opt-in付きの `off` modeにも同じ上限を適用する。

- [ ] **Step 2: 高リスクと選択失敗のテストを追加する**

既存リスク条件が `deep` floorを返す場合にだけ `deep` が許されること、判断LLMの失敗・不正応答・低confidence・deep提案では `fast` floorを越えないこと、未知のrisk floorはモデル起動前に失敗することを検証する。

- [ ] **Step 3: 上限内モデル不在の失敗テストを追加する**

選択可能な認定済みモデルが上限内にない場合、primary modelとfallbackのどちらでも上位モデルを選択せず失敗結果を返すことを検証する。

- [ ] **Step 4: 対象テストが失敗することを確認する**

Run: `node --test .github/workflows/scripts/select-review-model.test.mjs`

Expected: 新規テストが、上限適用または失敗時の安全側契約が未実装であるため失敗する。

- [ ] **Step 5: 既存リスク判定とcatalogを使って最小実装する**

`selectReviewRoute` 内で提案と決定的上限を分離し、既存のrisk floorから上限を決める。`fast` floorではcatalogに宣言されたdeep-tier fallbackも除外する。`deep` floorのdowngrade防止と既存認定検査は維持する。decision LLM opt-in付き `off` modeにも上限を適用し、legacy decision-less pathは変更しない。

- [ ] **Step 6: selectorテストを実行する**

Run: `node --test .github/workflows/scripts/select-review-model.test.mjs`

Expected: 新規回帰テストはPASS。既知のベースライン失敗2件（`HEAD abort at the final write boundary...`、`workflow compiles only the Phase A helper projection...`）は別途記録し、変更による新規失敗がないこと。

### Task 2: 選択根拠と上限をroute・監査summaryへ伝播する

**Files:**
- Modify: `.github/workflows/scripts/prepare-review-routing.mjs`
- Modify: `.github/workflows/scripts/write-model-summary.mjs`
- Test: `.github/workflows/scripts/prepare-review-routing.test.mjs`
- Test: `.github/workflows/scripts/write-model-summary.test.mjs`

**Interfaces:**
- Task 1のroute結果を入力として使う。
- Route serialization schemaをversion 2へ上げ、`decision_proposal`、`risk_floor`、`strategy_ceiling`をenum検証する。no-review routeでは3つともnull、それ以外では`strategy_ceiling === risk_floor`を要求する。
- summaryに `decisionProposal`、`proposedStrategy`、`riskFloor`、`strategyCeiling`、`selectedStrategy`、選択モデル、実行モデルを明示する。
- 既存のsummary schemaと許可値検証を維持し、差分・秘密・自由形式の理由文は追加しない。

- [ ] **Step 1: routeの直列化・読込で新しい固定値が保たれるテストを追加する**

`serializeSelectedReviewRoute` と `readSelectedReviewRoute` の往復でLLM提案・effective proposal・リスク下限・上限・選択戦略が保持されること、不正値が拒否されることをテストする。

- [ ] **Step 2: model summaryの監査項目テストを追加する**

formatされたsummaryで提案、リスク下限、上限、選択モデル、実行モデルがそれぞれ判別できること、欠落・不正値が固定の安全な値に正規化されることをテストする。

- [ ] **Step 3: 関連テストが失敗することを確認する**

Run: `node --test .github/workflows/scripts/prepare-review-routing.test.mjs .github/workflows/scripts/write-model-summary.test.mjs`

Expected: 新しいroute/summary項目の契約テストが失敗する。

- [ ] **Step 4: route serializationとsummary生成へ固定値を通す**

許可リストでroute項目をコピーし、モデル選択と実行結果を混同しない。既存の監査契約を拡張する場合はschema/version利用箇所も同じ変更内で更新する。

- [ ] **Step 5: 関連テストを実行する**

Run: `node --test .github/workflows/scripts/prepare-review-routing.test.mjs .github/workflows/scripts/write-model-summary.test.mjs`

Expected: 全テストがPASS。

### Task 3: workflow経路で上限逸脱がないことを確認する

**Files:**
- Test: `.github/workflows/scripts/ocr-routing-workflow.test.mjs`
- Test: `.github/workflows/scripts/ocr-routing-entrypoints.test.mjs`
- Modify: `.github/workflows/scripts/run-routing-review.mjs`
- Test: `.github/workflows/scripts/run-routing-review.test.mjs`

**Interfaces:**
- Task 1の選択結果とTask 2の監査項目を既存workflow経路で使用する。
- Host spawn前の再認定でも、catalog fallbackをrouteの `strategyCeiling` で絞ってから照合する。再認定時に上限外fallbackを復活させない。
- 既存の認定・routing authorization・publish gateを弱めない。

- [ ] **Step 1: 通常リスク・高リスク・選択失敗のworkflow回帰テストを追加する**

通常リスクでOpus提案があっても `fast` までに制限されること、高リスク条件時のみ既存ポリシーの上位層を選べること、selector失敗時に上位fallbackへ昇格しないことを検証する。
さらに、Host spawn前の再認定resolverがdeep fallbackを返しても、`fast` ceilingのrouteが拒否されず、Hostへdeep候補を渡さないことを検証する。

- [ ] **Step 2: 対象workflowテストが失敗することを確認する**

Run: `node --test .github/workflows/scripts/ocr-routing-workflow.test.mjs .github/workflows/scripts/ocr-routing-entrypoints.test.mjs .github/workflows/scripts/run-routing-review.test.mjs`

Expected: 新しい上限契約が未接続の経路で失敗する。

- [ ] **Step 3: 必要なroute伝播だけを接続する**

既存workflowの認証・認定・公開制御は維持し、selector出力と監査値が実行側まで同じroute bindingで伝播するようにする。実行直前のcertification recheckは同じceiling helperを使う。新しいモデル、外部送信、model fallbackは追加しない。

- [ ] **Step 4: 関連テストを実行する**

Run: `node --test .github/workflows/scripts/ocr-routing-workflow.test.mjs .github/workflows/scripts/ocr-routing-entrypoints.test.mjs .github/workflows/scripts/run-routing-review.test.mjs`

Expected: 全テストがPASS。

- [ ] **Step 5: workflow script全体のテストを実行する**

Run: `node --test .github/workflows/scripts/*.test.mjs`

Expected: 実モデル呼び出しは発生しない。既知のベースライン失敗は変更前の失敗記録と照合して報告し、新規失敗がないこと。
