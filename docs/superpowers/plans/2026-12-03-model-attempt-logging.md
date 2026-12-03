# CI ログへの利用モデル出力 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** レビュー実行の全試行で、使用モデルを `OCR_MODEL_ATTEMPT` 行として Actions ログに出力し、成功・失敗・キャンセルの別なくフォールバックの推移を追えるようにする。

**Architecture:** フォーマッタとパーサーを `ocr-public-failure.mjs` に置き、`antigravity-host.mjs` が各試行の開始時に `onDiagnostic` 経由で 1 行 emit する。ワークフローの `onDiagnostic` が新しい行種を_filter に追加_して `console.error` に流す。既存の監査・公開診断スキーマは変更しない。

**Tech Stack:** Node.js ESM、node:test、既存の `.github/workflows/scripts` モジュール構成。

**Spec:** `docs/superpowers/specs/2026-12-03-model-attempt-logging-design.md`

## Global Constraints

- 公開診断は固定 enum のみ。モデル ID は `^[A-Za-z0-9][A-Za-z0-9._:/+-]{0,127}$` で検証し、不合格なら固定トークン `unavailable` を出す。
- 行形式は `OCR_MODEL_ATTEMPT model=<id> attempt=<n> phase=start` のみ。`phase` は `start`  fixed。
- `attempt` は 1..9999 の整数のみ。範囲外なら `1` に落とす。
- 生の stdout / stderr / シークレット / プロンプト本文を出力しない。
- `GITHUB_ENV`、`GITHUB_OUTPUT`、監査レコード、公開チェックラン診断のスキーマは変更しない。
- テストコマンドは常にリポジトリルートから `node --test .github/workflows/scripts/*.test.mjs`。

## Review Focus

- 成功した試行: 開始行が出ること（Task 2 の成功ケースのテスト）。
- 不正なモデル ID（改行・Bearer 文字列）: `unavailable` になり、元の文字列がログに出ないこと（Task 1 / Task 2）。
- `onDiagnostic` が throw してもレビュー判定が変わらないこと（Task 2 の既存テスト）。
- 試行番号の上限: 10000 以上は `1` に丸められ、パーサーも 9999 を超える行を拒否すること（Task 1）。
- ワークフローの filter: 新しい行種が `console.error` を通る一方、`GITHUB_ENV` には書き込まれないこと（Task 3）。

---

### Task 1: フォーマッタとパーサー

**Files:**
- Modify: `.github/workflows/scripts/ocr-public-failure.mjs:1-55`（定数と関数のnear に追加）
- Test: `.github/workflows/scripts/ocr-public-failure.test.mjs:1-10`（import を更新し、末尾にテスト追加）

**Interfaces:**
- Consumes: なし。
- Produces:
  - `formatModelAttemptDiagnostic({ model, attempt }) -> string` — `OCR_MODEL_ATTEMPT model=<id|unavailable> attempt=<1..9999> phase=start` を返す。
  - `parseModelAttemptDiagnostic(line) -> { model: string, attempt: string, phase: 'start' } | null` — 完全一致のみ受け付ける。

- [ ] **Step 1: 失敗するテストを書く**

`ocr-public-failure.test.mjs` の import に `formatModelAttemptDiagnostic, parseModelAttemptDiagnostic` を追加し、次を末尾に追加:

```js
test('model attempt diagnostic round-trips a pinned model id and bounded attempt', () => {
  const line = formatModelAttemptDiagnostic({ model: 'gemini-4-hydrogen-high', attempt: 3 });
  assert.equal(line, 'OCR_MODEL_ATTEMPT model=gemini-4-hydrogen-high attempt=3 phase=start');
  assert.deepEqual(parseModelAttemptDiagnostic(line),
    { model: 'gemini-4-hydrogen-high', attempt: '3', phase: 'start' });
});

test('model attempt diagnostic bounds ids and attempts and rejects hostile lines', () => {
  assert.equal(formatModelAttemptDiagnostic({ model: 'Bearer ghp_SECRET\nfoo', attempt: 1 }),
    'OCR_MODEL_ATTEMPT model=unavailable attempt=1 phase=start');
  assert.equal(formatModelAttemptDiagnostic({ model: 'valid-id', attempt: 10000 }),
    'OCR_MODEL_ATTEMPT model=valid-id attempt=1 phase=start');
  const invalid = [
    'OCR_MODEL_ATTEMPT model=valid-id attempt=1 phase=other',
    'OCR_MODEL_ATTEMPT model=valid-id attempt=0 phase=start',
    'OCR_MODEL_ATTEMPT model=valid-id attempt=10000 phase=start',
    'OCR_MODEL_ATTEMPT model=Bearer ghp_SECRET attempt=1 phase=start',
    'OCR_MODEL_ATTEMPT model=valid-id attempt=1 phase=start\ninjected',
  ];
  for (const line of invalid) assert.equal(parseModelAttemptDiagnostic(line), null);
});
```

- [ ] **Step 2: 失敗を確認**

Run: `node --test .github/workflows/scripts/ocr-public-failure.test.mjs`
Expected: FAIL — `formatModelAttemptDiagnostic is not a function`。

- [ ] **Step 3: 2 関数を実装**

`ocr-public-failure.mjs` に `MODEL_ATTEMPT_ID = /^[A-Za-z0-9][A-Za-z0-9._:/+-]{0,127}$/` と `formatModelAttemptDiagnostic` / `parseModelAttemptDiagnostic` を追加。パーサーはテンプレートリテラルを RegExp に変換して `^...$` の完全一致でチェックし、適合しなければ `null`。既存の `publicFailureDiagnosticFromEnv` には触れない。

- [ ] **Step 4: テスト通過を確認**

Run: `node --test .github/workflows/scripts/ocr-public-failure.test.mjs`
Expected: PASS。

- [ ] **Step 5: コミット**

```bash
git add .github/workflows/scripts/ocr-public-failure.mjs .github/workflows/scripts/ocr-public-failure.test.mjs
git commit -m "feat(ocr): add bounded model-attempt diagnostic format"
```

---

### Task 2: 全試行の開始時にモデルを emit

**Files:**
- Modify: `.github/workflows/scripts/antigravity-host.mjs:1-10`（import）、`:561-563`（ループ内）
- Test: `.github/workflows/scripts/antigravity-host.test.mjs:1248-1310, 1326-1357`

**Interfaces:**
- Consumes: `formatModelAttemptDiagnostic({ model, attempt })`（Task 1）。
- Produces: 各試行につき 1 行 `OCR_MODEL_ATTEMPT ... phase=start`。`onDiagnostic` に渡る。

- [ ] **Step 1: 失敗するテストを書く**

`antigravity-host.test.mjs` を更新:

1. `:1289` の `assert.deepEqual(diagnostics, [...])` を、先頭に `OCR_MODEL_ATTEMPT model=cert-primary attempt=1 phase=start` を入れた 2 要素配列に変更。
2. `:1310` の `assert.deepEqual(diagnostics, [])` を `assert.deepEqual(diagnostics, ['OCR_MODEL_ATTEMPT model=cert-primary attempt=1 phase=start'])` に変更し、テスト名を `certified Antigravity success emits only the model-attempt diagnostic` に変更。
3. `:1354-1355` の `diagnostics[0]` / `[1]` を `[1]` / `[2]` にずらし、先頭 4 要素が各モデルの開始行（`cert-primary`, `cert-fallback-a`, `cert-fallback-b`, `lower-tier`）であることを `assert.deepEqual` で検証。
4. 末尾に次を追加:

```js
test('model-attempt diagnostic never echoes a hostile model id', async () => {
  const diagnostics = [];
  await runHost({
    prompt: 'Review.', cwd: '/tmp/trusted', routingMode: 'off',
    model: 'Bearer ghp_SECRET\nfoo', maxRetries: 0,
    onAttemptEvent: () => {}, onDiagnostic: line => diagnostics.push(line),
    spawn: spawnWith(JSON.stringify(validReview)),
  });
  assert.equal(diagnostics[0], 'OCR_MODEL_ATTEMPT model=unavailable attempt=1 phase=start');
  assert.doesNotMatch(JSON.stringify(diagnostics), /ghp_SECRET|Bearer/);
});
```

- [ ] **Step 2: 失敗を確認**

Run: `node --test .github/workflows/scripts/antigravity-host.test.mjs`
Expected: FAIL — 開始行が出ないため `deepEqual` が失敗。

- [ ] **Step 3: emit を実装**

`antigravity-host.mjs` で `formatModelAttemptDiagnostic` を import。`runMode` の `for (let attempt...)` 内、`const currentIndex = ++attemptIndex;` の直後に次を追加（spawn より前、全モードで実行）:

```js
try {
  onDiagnostic(formatModelAttemptDiagnostic({ model: currentModel, attempt: currentIndex }));
} catch { /* Diagnostic output is best-effort; never change the verdict. */ }
```

- [ ] **Step 4: テスト通過を確認**

Run: `node --test .github/workflows/scripts/antigravity-host.test.mjs`
Expected: PASS（既存の `certified diagnostic sink failure cannot change the review verdict` も PASS のまま）。

- [ ] **Step 5: コミット**

```bash
git add .github/workflows/scripts/antigravity-host.mjs .github/workflows/scripts/antigravity-host.test.mjs
git commit -m "feat(ocr): log model at every review attempt start"
```

---

### Task 3: ワークフローのログ経路を通す

**Files:**
- Modify: `.github/workflows/ocr-engine.yml:347, 485-489`
- Modify: `.github/workflows/scripts/ocr-routing-entrypoints.test.mjs:122`（モック）
- Test: `.github/workflows/scripts/ocr-routing-workflow.test.mjs:46-62` の近くに追加

**Interfaces:**
- Consumes: `parseModelAttemptDiagnostic(line)`（Task 1）。
- Produces: `Run Antigravity review host` ステップのログに `OCR_MODEL_ATTEMPT` 行が出る。

- [ ] **Step 1: 失敗するテストを書く**

`ocr-routing-workflow.test.mjs` に次を追加:

```js
test('Host step logs the model used by every attempt', () => {
  const host = step('Run Antigravity review host');
  assert.match(host, /parseModelAttemptDiagnostic, parseAgyErrorDiagnostic/);
  assert.match(host, /const modelAttempt = parseModelAttemptDiagnostic\(line\)/);
  assert.match(host, /if \(!diagnostic && !agy && !modelAttempt\) return;/);
  assert.match(host, /console\.error\(line\)/);
  assert.doesNotMatch(host, /HOST_MODEL_ATTEMPT=/);
});
```

- [ ] **Step 2: 失敗を確認**

Run: `node --test .github/workflows/scripts/ocr-routing-workflow.test.mjs`
Expected: FAIL — ワークフローがまだ新しい行を通していない。

- [ ] **Step 3: 実装**

`ocr-engine.yml` の host ステップの import を `const { parseHostDiagnostic, parseModelAttemptDiagnostic, parseAgyErrorDiagnostic, safeHostFailureCode } = await import('./self-repo/.github/workflows/scripts/ocr-public-failure.mjs');` の順に変更。`onDiagnostic` を次に変更（`GITHUB_ENV` への書き込み分岐は既存 2 種類のまま）:

```js
onDiagnostic: line => {
  const diagnostic = parseHostDiagnostic(line);
  const agy = parseAgyErrorDiagnostic(line);
  const modelAttempt = parseModelAttemptDiagnostic(line);
  if (!diagnostic && !agy && !modelAttempt) return;
  console.error(line);
  try {
    if (agy) {
      fs.appendFileSync(process.env.GITHUB_ENV, `HOST_AGY_DIAGNOSTIC=${line}\n`);
    } else if (diagnostic) {
      fs.appendFileSync(process.env.GITHUB_ENV, [
        `HOST_DIAG_STAGE=${diagnostic.stage}`,
        `HOST_DIAG_REASON=${diagnostic.reason}`,
        `HOST_DIAG_FORMAT=${diagnostic.outputFormat}`,
        `HOST_DIAG_EXIT=${diagnostic.exitCode}`,
        `HOST_DIAG_ATTEMPT=${diagnostic.attempt}`,
        '',
      ].join('\n'));
    }
  } catch { /* Diagnostic output is best-effort. */ }
},
```

`ocr-routing-entrypoints.test.mjs:122` のモックに `parseModelAttemptDiagnostic: () => null` を追加（既存テストの挙動を変えないため）。

- [ ] **Step 4: 全テスト通過を確認**

Run: `node --test .github/workflows/scripts/*.test.mjs`
Expected: PASS（0 failed）。

- [ ] **Step 5: コミット**

```bash
git add .github/workflows/ocr-engine.yml .github/workflows/scripts/ocr-routing-entrypoints.test.mjs .github/workflows/scripts/ocr-routing-workflow.test.mjs
git commit -m "feat(ocr): surface model-attempt diagnostics in Actions logs"
```
