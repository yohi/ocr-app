# Sonar重複率のテスト整理 実装計画

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** PR #163 の新規コード重複率を3%以下にし、Sonar Quality Gateを通す。

**Architecture:** 回復probe関連テストの繰り返し準備・`runHost` 呼び出しをテストローカルヘルパーに集約する。個別テストのケース名、入力差分、期待値は保ち、本番コードとSonar設定には触れない。

**Tech Stack:** Node.js built-in test runner (`node:test`), JavaScript ES modules

**Spec:** `docs/superpowers/specs/2026-12-06-sonar-duplication-test-refactor-design.md`

## Global Constraints

- 変更対象は `.github/workflows/scripts/antigravity-host.test.mjs` のみ。
- 本番コード、Sonar設定、ゲートしきい値、テストの期待動作は変更しない。
- PR分析後の `new_duplicated_lines_density` は3%以下を目標とする。

## Review Focus

- 事前の認可拒否 — `ROUTING_ACTIVATION_DENIED` とprobe返却が維持されることを既存テストで確認する。
- 実行ファイル検証失敗 — `ROUTING_EXECUTABLE_NOT_ATTESTED` とprobe返却が維持されることを既存テストで確認する。
- 同期spawn失敗とspawn前の非同期エラー — probeが返却され、次の候補で再試行できることを既存テストで確認する。
- spawn後のchildエラー — probeが消費されたままで、budget exhaustedとなることを既存テストで確認する。
- pool枯渇・期限切れprobe — 候補skip、rate-limit marker、probe上限の既存テストが維持されることをスクリプト全体テストで確認する。

---

### Task 1: 回復probeテストの重複を共通化

**Files:**
- Modify: `.github/workflows/scripts/antigravity-host.test.mjs` — 回復probe関連テスト群

**Interfaces:**
- ヘルパーは同ファイル内でテスト専用とし、clock、spawn動作、必要な`runHost` optionを受け取る。
- 戻り値には`runHost`結果とquota pool stateを含め、テストごとの固有assertionは各テストに残す。

- [ ] **Step 1: 対象テスト群の現状を確認**

`an expired recovery probe`で始まるテスト群について、初期pool状態、spawn挙動、各テスト固有の結果検証を記録する。

- [ ] **Step 2: テストファイル内に共通ヘルパーを追加**

固定のpool状態生成、clock進行、`runHost`呼び出しを集約する。各テストは認可、実行ファイル検証、同期・非同期spawnの差分と固有assertionを明示する。

- [ ] **Step 3: 対象テストを実行**

Run: `node --test .github/workflows/scripts/antigravity-host.test.mjs`

Expected: 全テストPASS。特にprobe返却と消費の既存ケースが個別に維持される。

- [ ] **Step 4: 全workflow scriptテストを実行**

Run: `node --test .github/workflows/scripts/*.test.mjs`

Expected: 全テストPASS。

- [ ] **Step 5: PRのSonar再分析で品質ゲートを確認**

Expected: `new_duplicated_lines_density` が3%以下となり、SonarCloud Code Analysisが成功する。再分析がまだ完了していない場合は、ローカルテスト成功とSonar未確認を区別して報告する。
