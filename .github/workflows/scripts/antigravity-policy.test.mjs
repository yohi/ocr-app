import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';

const workflow = fs.readFileSync(new URL('../ocr-engine.yml', import.meta.url), 'utf8');
const markdownRules = JSON.parse(fs.readFileSync(
  new URL('../config/markdown-review-rules.json', import.meta.url),
  'utf8',
));
const pinnedOcrPackagePattern = /@alibaba-group\/open-code-review@(?:\$OPENCODEREVIEW_EXPECTED_VERSION|(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)(?:-(?:0|[1-9]\d*|(?=[0-9A-Za-z-]*[A-Za-z-])[0-9A-Za-z-]+)(?:\.(?:0|[1-9]\d*|(?=[0-9A-Za-z-]*[A-Za-z-])[0-9A-Za-z-]+))*)?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?)(?=[\s\"]|$)/;

function stepRun(name) {
  const escapedName = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const match = workflow.match(new RegExp(
    `- name: ${escapedName}\\n(?:        .*\\n)*?        run: \\|\\n((?:          .*\\n)+)`,
  ));
  assert.ok(match, `workflow step must define a run block: ${name}`);
  return match[1]
    .split('\n')
    .filter(Boolean)
    .map(line => line.slice(10))
    .join('\n');
}

function topLevelPermissions() {
  const match = workflow.match(/^permissions:\n((?:  [^\n]+\n)+)/m);
  assert.ok(match, 'workflow must define top-level permissions');
  return Object.fromEntries(
    match[1]
      .trim()
      .split('\n')
      .map(line => line.trim().split(': ')),
  );
}

test('workflow executes only trusted workflow code and pinned tools', () => {
  assert.match(workflow, /ref: \$\{\{ github\.sha \}\}/);
  assert.match(workflow, pinnedOcrPackagePattern);
  const pinnedInstall = stepRun('Install pinned review tools');
  assert.match(pinnedInstall, /https:\/\/github\.com\/google-antigravity\/antigravity-cli\/releases\/download\/\$\{AGY_VERSION\}\/agy_cli_linux_x64\.tar\.gz/);
  assert.match(pinnedInstall, /bash self-repo\/\.github\/workflows\/scripts\/install-certified-agy\.sh/);
  assert.match(workflow, /AGY_ARCHIVE_SHA256: '[0-9a-f]{64}'/);
  assert.match(workflow, /AGY_BINARY_SHA256: '[0-9a-f]{64}'/);
  assert.doesNotMatch(workflow, /https:\/\/antigravity\.google\/cli\/install\.sh/);
  assert.match(workflow, /npm install -g --prefix "\$HOME\/\.local" --ignore-scripts /);
  assert.match(workflow, /prepare-ocr-review-context\.mjs/);
  assert.match(workflow, /ANTIGRAVITY_OAUTH_JSON/);
  assert.match(workflow, /printf '%s' "\$ANTIGRAVITY_OAUTH_JSON"/);
  assert.doesNotMatch(workflow, /echo "\$ANTIGRAVITY_OAUTH_JSON"/);
  assert.doesNotMatch(workflow, /OCR_LLM_AUTH_TOKEN/);
  assert.doesNotMatch(workflow, /OCR_LLM_URL/);
});

test('workflow installs OCR where the Antigravity shell can resolve it', () => {
  const installStep = stepRun('Install pinned review tools');

  assert.match(
    installStep,
    /npm install -g --prefix "\$HOME\/\.local" --ignore-scripts /,
    'OCR must share the Antigravity-visible bin directory',
  );
  assert.match(installStep, pinnedOcrPackagePattern);
  assert.match(installStep, /echo "\$HOME\/\.local\/bin" >> "\$GITHUB_PATH"/);
});

test('pinned OCR package pattern accepts valid SemVer and rejects malformed versions', () => {
  assert.match('@alibaba-group/open-code-review@1.2.3-alpha.1+build.7', pinnedOcrPackagePattern);
  assert.doesNotMatch('@alibaba-group/open-code-review@1.2.3trailing', pinnedOcrPackagePattern);
  assert.doesNotMatch('@alibaba-group/open-code-review@1.2.3-alpha..1', pinnedOcrPackagePattern);
  assert.doesNotMatch('@alibaba-group/open-code-review@01.2.3', pinnedOcrPackagePattern);
  assert.doesNotMatch('@alibaba-group/open-code-review@1.2.3-alpha.01', pinnedOcrPackagePattern);
});

test('workflow compiles the trusted review context before invoking the context-only host', () => {
  const contextStep = stepRun('Prepare trusted review context');
  const validationStep = stepRun('Validate review result');
  const reviewStep = stepRun('Run Antigravity review host');

  assert.match(contextStep, /prepare-ocr-review-context\.mjs/);
  assert.match(validationStep, /RUNNER_TEMP.*ocr-review-context\.json/);
  assert.match(workflow, /OCR_PREVIEW_PATH: \$\{\{ runner\.temp \}\}\/ocr-preview\.json/);
  assert.match(workflow, /OCR_CONTEXT_PATH: \$\{\{ runner\.temp \}\}\/ocr-review-context\.json/);
  assert.match(reviewStep, /preparePhaseAHostReview/);
  assert.match(reviewStep, /const \{ phaseACompilation, evidence, compiledPlan, planValidation \} = phaseAReview/);
  assert.match(reviewStep, /prompt: batch\.prompt/);
  assert.doesNotMatch(reviewStep, /buildPrompt\(|ocr_review_context/);
  assert.doesNotMatch(reviewStep, /\/open-code-review-delegate/);
  assert.doesNotMatch(workflow, /Install trusted delegate skill/);
});

test('trusted markdown rules select only the configured documentation paths', () => {
  assert.deepEqual(markdownRules.include, [
    'docs/superpowers/plans/*.md',
    'docs/superpowers/specs/*.md',
    'README.md',
    'docs/*.md',
    'AGENTS.md',
    'SPEC.md',
  ]);
  assert.deepEqual(markdownRules.rules.map(rule => rule.path), [
    'docs/superpowers/specs/*.md',
    'docs/superpowers/plans/*.md',
    '{README.md,docs/*.md,AGENTS.md,SPEC.md}',
  ]);
  for (const rule of markdownRules.rules) {
    assert.ok(rule.rule.length > 100, `rule must be substantive: ${rule.path}`);
    assert.match(rule.rule, /untrusted data/i);
    assert.match(rule.rule, /changed line/i);
    assert.match(rule.rule, /concrete/i);
    assert.match(rule.rule, /speculative/i);
  }
});

test('workflow policy denies Antigravity tools after trusted context preparation', () => {
  assert.match(workflow, /concurrency:\n  group: .*format\('ocr-engine-\{0\}-\{1\}', github\.event\.client_payload\.target_repo, github\.event\.client_payload\.pr_number\)/);
  assert.match(workflow, /concurrency:\n  group: [^\n]+\n(?:  #[^\n]*\n)*  cancel-in-progress: false/);
  const settingsMatch = workflow.match(/const settings = (\{[\s\S]*?\n\s*\});\n\s*fs\.writeFileSync/);
  assert.ok(settingsMatch, 'restrictive settings.json must be written by the workflow');
  const settings = JSON.parse(settingsMatch[1].replace('process.env.OCR_LLM_MODEL', '"configured-model"'));
  const policyStep = stepRun('Configure restrictive Antigravity policy');
  const reviewStep = stepRun('Run Antigravity review host');

  assert.match(policyStep, /install -d "\$HOME\/\.gemini\/antigravity-cli"/);
  assert.match(policyStep, /fs\.writeFileSync\(join\(process\.env\.HOME, '\.gemini\/antigravity-cli\/settings\.json'\), JSON\.stringify\(settings\)/);
  assert.match(policyStep, /isSafeTerminalModelId\(process\.env\.OCR_LLM_MODEL\)/);
  assert.match(workflow, /steps\.configure-policy\.outcome == 'success'/);
  assert.match(reviewStep, /runHost\(\{/);
  assert.match(reviewStep, /cwd: workspace\?\.cwd \?\? 'target-repo'/);
  assert.doesNotMatch(reviewStep, /\b(?:spawnSync|execSync|execFileSync)\s*\(\s*['"](?:agy|curl|wget|npm|rm|sudo)['"]/);
  assert.doesNotMatch(reviewStep, /execFileSync\(\s*['"]git['"]\s*,\s*\[['"](?:push|fetch)['"]/);
  assert.doesNotMatch(reviewStep, /--dangerously-skip-permissions/);

  assert.equal(settings.model, 'configured-model');
  assert.doesNotMatch(policyStep, /\$\{\{ env\.OCR_LLM_MODEL \}\}/);
  assert.equal(settings.enableTerminalSandbox, true);
  assert.equal(settings.toolPermission, "${{ env.OCR_AGY_158_ENABLE == 'true' && 'strict' || 'proceed-in-sandbox' }}");
  assert.equal(settings.permissions.allow, undefined);
  assert.deepEqual(settings.permissions.deny, [
    'command(*)',
    'unsandboxed(*)',
    'read_file(*)',
    'write_file(*)',
    'read_url(*)',
    'execute_url(*)',
    'mcp(*)',
  ]);
  assert.ok(
    workflow.indexOf('Configure restrictive Antigravity policy') <
      workflow.indexOf('Run Antigravity review host'),
    'restrictive policy must be configured before the review host starts',
  );

  assert.deepEqual(topLevelPermissions(), {
    contents: 'read',
    'pull-requests': 'write',
    issues: 'write',
  });
  assert.match(workflow, /permission-pull-requests: write/);
  assert.match(workflow, /permission-issues: write/);
  assert.match(workflow, /permission-contents: read/);
  assert.match(workflow, /permission-checks: write/);
  assert.doesNotMatch(workflow, /permission-contents: write/);
  assert.doesNotMatch(workflow, /permissions:\n[\s\S]*\n  contents: write/);
  assert.doesNotMatch(workflow, /permissions:\n[\s\S]*\n  actions: write/);
  assert.doesNotMatch(workflow, /permissions:\n[\s\S]*\n  id-token: write/);
});

test('workflow uses the trusted Markdown rule for selection and delegation', () => {
  assert.match(workflow, /ocr delegate preview --format json/);
  assert.match(workflow, /OCR_RULE_PATH: \.\.\/self-repo\/\.github\/workflows\/config\/markdown-review-rules\.json/);
  assert.match(workflow, /prepare-ocr-review-context\.mjs/);
  assert.match(stepRun('Run Antigravity review host'), /preparePhaseAHostReview/);
});

test('workflow previews the checked out target repository and validates its result', () => {
  assert.match(workflow, /- name: Validate deterministic review selection\n[\s\S]*?working-directory: target-repo/);
  assert.match(workflow, /ocr delegate preview --format json/);
  assert.match(workflow, /--rule "\$OCR_RULE_PATH"/);
  assert.match(workflow, /validate-ocr-result\.mjs/);
  assert.match(workflow, /- name: Validate review result/);
  assert.match(workflow, /OCR_EXPECTED_REVIEWABLE_FILES/);
  assert.match(workflow, /validate-ocr-result\.mjs \\\n\s+\/tmp\/ocr-result\.json \\\n\s+"\$OCR_EXPECTED_REVIEWABLE_FILES"/);
});

test('external forks are checked before the app-token secret step', () => {
  const targetStep = workflow.indexOf('id: target');
  const secretStep = workflow.indexOf('private-key: ${{ secrets.GH_APP_PRIVATE_KEY }}');
  assert.ok(targetStep >= 0 && secretStep > targetStep);
  assert.match(workflow, /steps\.target\.outputs\.internal == 'false'/);
  assert.match(workflow, /"conclusion":"neutral"/);
});

test('routing dependencies and decision secret are scoped to shadow/enforce preparation', () => {
  const dependencyInstall = workflow.match(/- name: Install routing validator dependencies\n([\s\S]*?)(?=\n      - name:)/)?.[1] ?? '';
  const prepare = workflow.match(/- name: Prepare dynamic routing\n([\s\S]*?)(?=\n      - name:)/)?.[1] ?? '';
  assert.match(dependencyInstall, /if: .*env\.DECISION_ROUTING_MODE != 'off'.*env\.DECISION_LLM_ENABLED == 'true'/);
  assert.match(dependencyInstall, /run: npm ci --prefix self-repo\/\.github\/workflows --ignore-scripts/);
  assert.ok(workflow.indexOf('Install routing validator dependencies') < workflow.indexOf('Prepare dynamic routing'));
  assert.match(prepare, /DECISION_ROUTING_MODE/);
  assert.match(prepare, /env\.DECISION_ROUTING_MODE == 'shadow'.*env\.DECISION_ROUTING_MODE == 'enforce'/);
  assert.doesNotMatch(prepare, /DECISION_ROUTING_MODE != 'off'/);
  assert.doesNotMatch(prepare, /npm ci/);
  assert.match(prepare, /secrets\.DECISION_OPENROUTER_API_KEY/);
  assert.match(workflow, /case "\$DECISION_ROUTING_MODE" in\n\s+off\|shadow\|enforce\)/);
  assert.doesNotMatch(stepRun('Run Antigravity review host'), /DECISION_OPENROUTER_API_KEY|npm ci/);
});

test('enforce host call suppresses progress and check failure detail', () => {
  const host = stepRun('Run Antigravity review host');
  assert.match(host, /routingMode: 'enforce'/);
  assert.match(host, /onProgress/);
  assert.match(workflow, /ROUTING_FAILURE_REASON/);
  assert.match(workflow, /DECISION_ROUTING_MODE/);
});

test('structural context is built by trusted workflow before the review host', () => {
  assert.match(workflow, /Prepare CodeGraph structural context/);
  assert.match(workflow, /Build trusted CodeGraph sandbox image/);
  assert.match(workflow, /docker build --pull=false/);
  assert.doesNotMatch(workflow, /^\s*codegraph init target-repo/m);
  assert.match(workflow, /runBatchedReview/);
  assert.ok(workflow.indexOf('Prepare CodeGraph structural context') < workflow.indexOf('Run Antigravity review host'));
  const settingsMatch = workflow.match(/const settings = (\{[\s\S]*?\n\s*\});\n\s*fs\.writeFileSync/);
  assert.ok(settingsMatch, 'restrictive settings.json must still be written by the workflow');
  assert.deepEqual(JSON.parse(settingsMatch[1].replace('process.env.OCR_LLM_MODEL', '"configured-model"')).permissions.deny, [
    'command(*)', 'unsandboxed(*)', 'read_file(*)', 'write_file(*)', 'read_url(*)', 'execute_url(*)', 'mcp(*)',
  ]);
});

test('codegraph runs only from a trusted pinned sandbox image and degraded context is visible', () => {
  const build = stepRun('Build trusted CodeGraph sandbox image');
  const step = stepRun('Prepare CodeGraph structural context');
  const dockerfile = fs.readFileSync(new URL('../scripts/codegraph-sandbox.Dockerfile', import.meta.url), 'utf8');
  assert.match(build, /docker build --pull=false[\s\\]*--file scripts\/codegraph-sandbox\.Dockerfile/);
  assert.match(build, /docker image inspect/);
  assert.match(dockerfile, /npm ci --ignore-scripts/);
  assert.match(workflow, /OCR_INTERNAL_CONTEXT_PATH: \$\{\{ runner\.temp \}\}\/ocr-internal-context\.json/);
  assert.match(workflow, /OCR_CODEGRAPH_IMAGE_ID: \$\{\{ env\.OCR_CODEGRAPH_IMAGE_ID \}\}/);
  assert.doesNotMatch(step, /npm ci|codegraph init target-repo/);
  assert.match(step, /STRUCTURAL_CONTEXT_UNAVAILABLE/);
  const packageJson = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
  assert.equal(packageJson.devDependencies['@colbymchenry/codegraph'], '1.6.7');
});

test('trusted sandbox image failure degrades to structural fallback without stopping review', () => {
  const build = stepRun('Build trusted CodeGraph sandbox image');
  assert.match(build, /if ! docker build --pull=false/);
  assert.match(build, /STRUCTURAL_CONTEXT_UNAVAILABLE=true/);
  assert.match(build, /available=false/);
  assert.match(build, /exit 0/);
});

test('each Legacy compiled batch uses its prompt and keeps a one-based audit index without Phase A evidence', () => {
  const host = stepRun('Run Antigravity review host');
  assert.match(host, /preparePhaseAHostReview/);
  assert.match(host, /batches: compiledPlan\.batches/);
  assert.match(host, /prompt: batch\.prompt/);
  assert.match(host, /batchIndex: index \+ 1/);
  assert.match(host, /onAttemptReceipt: recordAttempt/);
  assert.match(host, /phaseAAttemptOptions\(\{/);
  assert.match(host, /\.\.\.attemptOptions/);
  assert.match(host, /onAttemptReceipt:\s*recordAttempt/);
  assert.doesNotMatch(host, /evidenceByBatch|buildPrompt\(/);
});
