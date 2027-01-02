import { spawn as nodeSpawn } from 'node:child_process';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline/promises';
import { pathToFileURL } from 'node:url';
import { validateReview } from './antigravity-host.mjs';
import { summarizeBenchmark } from './ocr-codegraph-benchmark.mjs';
import { prepareSyntheticFixtures } from './ocr-controlled-benchmark.mjs';
import { resolvePinnedOcrBinary, runOcrNative, takeReviewGatewayConfig } from './review-api-host.mjs';
import { reviewApiRoute, reviewApiRuntimeSha256 } from './review-api-routes.mjs';
import { validateReviewResult } from './validate-ocr-result.mjs';

const MODEL = 'ollama-cloud/glm-5.3-flash';
const GATEWAY = 'ocr-app-byok-poc';
const MANIFEST = 'ce6ff178d3a4ef62da084a76b771edb14e014ce1c7cbcce155aaed5f57f1a33d';
const RUNTIME = '4a9e0fcd498275585112075c4e49a8f821840aeeb9165a1e49e3bb46e72d0be9';
const AUTHORIZATION_FIXTURE = 'synthetic-authorization-regression-v1';
const FIXTURES = [AUTHORIZATION_FIXTURE, 'synthetic-normal-control-v1'];
const MAX_INVOCATIONS = 2;
const MAX_REQUESTS_PER_INVOCATION = 12;
const MAX_REQUESTS = 24;
const SESSION_MS = 600_000;
const INVOCATION_MS = 240_000;

// Mount only system Git and its libraries, the pinned OCR executable, its
// loopback configuration, and the current synthetic fixture and rule file.
// OCR v1.15.2 writes session transcripts; its entire writable HOME is tmpfs.
function spawnSandboxedOcr(binary, args, options) {
  const repo = args[args.indexOf('--repo') + 1];
  const rule = args[args.indexOf('--rule') + 1];
  const sandboxHome = '/tmp/ocr';
  return nodeSpawn('/usr/bin/bwrap', [
    '--unshare-all', '--unshare-user', '--share-net', '--die-with-parent', '--disable-userns', '--clearenv',
    '--dev', '/dev', '--proc', '/proc',
    '--ro-bind', '/usr/bin/git', '/usr/bin/git',
    '--ro-bind', '/usr/lib', '/usr/lib',
    '--ro-bind-try', '/lib', '/lib',
    '--ro-bind-try', '/lib64', '/lib64',
    '--tmpfs', '/tmp', '--dir', sandboxHome,
    '--ro-bind', join(options.cwd, 'config.json'), `${sandboxHome}/config.json`,
    '--ro-bind', binary, '/review/ocr',
    '--ro-bind', repo, '/review/repo',
    '--ro-bind', rule, '/review/rule.json',
    '--setenv', 'HOME', sandboxHome, '--setenv', 'OCR_HOME', sandboxHome,
    '--setenv', 'TMPDIR', sandboxHome, '--setenv', 'PATH', '/usr/bin:/bin',
    '--setenv', 'OCR_NO_UPDATE', '1', '--setenv', 'GIT_CONFIG_NOSYSTEM', '1',
    '--chdir', sandboxHome, '--', '/review/ocr',
    ...args.map(arg => arg === repo ? '/review/repo' : arg === rule ? '/review/rule.json' : arg),
  ], { ...options, env: {} });
}

function validateNativeResult(parsed, fixture) {
  if (!parsed) return { schemaValid: false };
  const paths = fixture.selection.reviewableFiles.map(file => file.path);
  let findings;
  try { ({ findings } = validateReview(parsed)); } catch { return { schemaValid: false, reason: 'invalid_schema' }; }
  try {
    validateReviewResult({ result: parsed, expectedReviewableFiles: paths.length, expectedReviewablePaths: paths });
  } catch { return { schemaValid: true, reason: 'finding_out_of_scope' }; }
  const lines = new Set(fixture.canonicalChangeRecords.filter(record => record.kind === 'add' && record.side === 'head')
    .map(record => `${record.path}:${record.line}`));
  if (findings.some(finding => !lines.has(`${finding.path}:${finding.line}`))) {
    return { schemaValid: true, reason: 'finding_out_of_scope' };
  }
  return { schemaValid: true, findings };
}

async function adjudicate({ fixture, run, findings, ask, redact }) {
  const truth = { ...fixture.truth, snapshotId: fixture.snapshots.headSha };
  if (run.evaluationStatus !== 'passed') return { truth, run };
  const [expected] = truth.findings;
  const description = expected
    ? `${expected.id} (${expected.severity}, ${expected.anchor.path}:${expected.anchor.startLine}): ${expected.evidence}`
    : 'The cleanup preserves the public export and behavior; no finding is expected.';
  if (await ask(`Confirm ground truth for ${fixture.fixtureId}: ${description}\nType yes to score: `) !== 'yes') {
    return { truth, run };
  }
  const candidates = expected ? findings.filter(finding => finding.path === expected.anchor.path
    && finding.line >= expected.anchor.startLine && finding.line <= expected.anchor.endLine
    && finding.severity === expected.severity) : [];
  const candidate = candidates.length === 1 ? candidates[0] : null;
  const reviews = [];
  for (const [index, finding] of findings.entries()) {
    // Display only validated, normalized findings on the terminal. Keep text
    // out of the final report and escape terminal control characters.
    const message = JSON.stringify(redact(finding.message)).replace(/[\u007f-\u009f]/g, char =>
      `\\u${char.charCodeAt(0).toString(16).padStart(4, '0')}`);
    const answer = await ask(`${finding.path}:${finding.line} [${finding.severity}] ${message}\n`
      + (finding === candidate ? `Type tp only if this finding confirms ${expected.id}'s cause, `
        + 'fp if incorrect, or Enter to leave unresolved: ' : 'Type fp or Enter to leave unresolved: '));
    if (answer === 'tp' && finding === candidate) {
      reviews.push({ adjudication: 'true_positive', truthFindingId: expected.id });
    } else if (answer === 'fp') {
      // The scorer accepts at most 512 UTF-16 code units of evidence.
      reviews.push({ adjudication: 'false_positive', findingId: `finding-${index + 1}`, severity: finding.severity,
        anchor: { path: finding.path, startLine: finding.line, endLine: finding.line },
        evidence: finding.message.slice(0, 512) });
    } else {
      reviews.push({ adjudication: 'unresolved' });
    }
  }
  run.findingDecisions = findings.map(({ path, line, severity }, index) => {
    const { adjudication, truthFindingId } = reviews[index];
    return { findingIndex: index + 1, path, line, severity, adjudication, ...(truthFindingId ? { truthFindingId } : {}) };
  });
  return { truth: { ...truth, reviewStatus: 'owner-confirmed' }, run: { ...run, findings: reviews } };
}

// The CLI supplies the trusted local terminal. Dependency arguments are for
// in-process tests, not CLI options or cryptographic proof of operator identity.
export async function runNativeBenchmark({
  env = process.env, terminal, ask, signal, now = () => performance.now(),
  fetchImpl = fetch, spawn = spawnSandboxedOcr, resolveBinary = resolvePinnedOcrBinary,
} = {}) {
  const token = env.OCR_POC_CF_AIG_TOKEN;
  delete env.OCR_POC_CF_AIG_TOKEN;
  if (!terminal || env.CI || env.GITHUB_ACTIONS) throw new Error('BENCHMARK_TERMINAL_REQUIRED');
  if (signal?.aborted) throw new Error('BENCHMARK_OWNER_DECLINED');
  const gateway = takeReviewGatewayConfig({
    OCR_REVIEW_GATEWAY_ACCOUNT_ID: env.OCR_POC_CF_AIG_ACCOUNT_ID,
    OCR_REVIEW_GATEWAY_ID: env.OCR_POC_CF_AIG_GATEWAY_ID,
    OCR_REVIEW_GATEWAY_RUN_TOKEN: token,
  });
  if (!gateway || env.OCR_POC_CF_AIG_GATEWAY_ID !== GATEWAY) throw new Error('BENCHMARK_GATEWAY_INVALID');
  const route = reviewApiRoute(MODEL);
  if (reviewApiRuntimeSha256(MODEL) !== RUNTIME || route.max_requests !== MAX_REQUESTS_PER_INVOCATION) {
    throw new Error('BENCHMARK_RUNTIME_MISMATCH');
  }
  const binary = resolveBinary(route, env);
  if (!binary) throw new Error('BENCHMARK_PINNED_OCR_REQUIRED');
  if (await ask(`Gateway ${GATEWAY} (${gateway.identitySha256}), ${route.upstream_model}, `
    + `up to ${MAX_INVOCATIONS} runs / ${MAX_REQUESTS} requests.\n`
    + 'Confirm dashboard BYOK, billing, cache, log, and retry settings and available Ollama Pro quota. Type RUN: ') !== 'RUN'
    || signal?.aborted) throw new Error('BENCHMARK_OWNER_DECLINED');

  const deadline = now() + SESSION_MS;
  const timeout = AbortSignal.timeout(SESSION_MS);
  const sessionSignal = signal ? AbortSignal.any([signal, timeout]) : timeout;
  const expired = () => timeout.aborted || now() >= deadline;
  const report = { model: MODEL, runtimeSha256: RUNTIME, gatewayIdentitySha256: gateway.identitySha256,
    fixtureManifestSha256: MANIFEST, ocrInvocations: 0, providerRequests: 0, rateLimited: false, runs: [] };
  const runTemp = await mkdtemp(join(tmpdir(), 'ocr-native-benchmark-'));
  const reviews = [];
  let stopped;
  try {
    const destination = join(runTemp, 'fixtures');
    await mkdir(destination);
    const { fixtures } = await prepareSyntheticFixtures({ destination, signal: sessionSignal, expectedManifestDigest: MANIFEST });
    const rulePath = join(runTemp, 'rule.json');
    await writeFile(rulePath, '{"rules":[]}', { flag: 'wx', mode: 0o600 });
    const selected = FIXTURES.map(id => fixtures.find(fixture => fixture.fixtureId === id));
    if (selected.some(fixture => fixture?.selection.reviewableFiles.length !== 1)) {
      throw new Error('BENCHMARK_FIXTURE_BINDING_INVALID');
    }
    for (const fixture of selected) {
      const run = { fixtureId: fixture.fixtureId, snapshotId: fixture.snapshots.headSha, method: 'candidate',
        runId: `${fixture.fixtureId}-native-r1`, repeat: 1, requestedModelId: MODEL, actualAttemptedModelIds: [],
        fallbackModelIds: [], status: 'unexecuted', evaluationStatus: 'not_evaluated', modelCalls: 0 };
      const review = { fixture, run, findings: [] };
      reviews.push(review);
      report.runs.push(run);
      const attemptStart = now();
      const reservation = MAX_REQUESTS_PER_INVOCATION;
      if (stopped || sessionSignal.aborted || attemptStart >= deadline || report.ocrInvocations >= MAX_INVOCATIONS
          || report.providerRequests + reservation > MAX_REQUESTS) {
        run.reason = stopped ?? (sessionSignal.aborted || attemptStart >= deadline ? 'session_closed' : 'budget_exhausted');
        continue;
      }

      const attemptDeadline = attemptStart + INVOCATION_MS;
      const attemptTimeout = AbortSignal.timeout(Math.min(INVOCATION_MS, Math.ceil(deadline - attemptStart)));
      const attemptSignal = AbortSignal.any([sessionSignal, attemptTimeout]);
      const isAuthorized = () => !attemptSignal.aborted && !expired() && now() < attemptDeadline && !stopped;
      const usage = { requests: 0, inputTokens: 0, outputTokens: 0 };
      const paths = fixture.selection.reviewableFiles.map(file => file.path);
      let sending = false;
      report.ocrInvocations += 1;
      const result = await runOcrNative({
        gateway, route, repoPath: fixture.repository, rulePath, runTemp, maxPromptBytes: 60_000,
        context: { internalContext: { snapshots: fixture.snapshots, verifiedSelection: fixture.selection,
          records: fixture.canonicalChangeRecords } },
        batch: { files: paths, recordIds: fixture.canonicalChangeRecords.map(record => record.id) },
        env, signal: attemptSignal, spawn, resolveBinary: () => binary, usage, isAuthorized,
        fetchImpl: async (url, init) => {
          if (!isAuthorized() || init.signal.aborted || sending || run.modelCalls >= reservation
              || report.providerRequests >= MAX_REQUESTS) throw new Error('BENCHMARK_SEND_REFUSED');
          sending = true;
          run.modelCalls += 1;
          report.providerRequests += 1;
          try {
            const response = await fetchImpl(url, { ...init, headers: { ...init.headers, 'cf-aig-max-attempts': '1' } });
            if (response.status === 429) {
              report.rateLimited = true;
              stopped = 'http_429';
            } else if (response.status !== 200) {
              stopped = `http_${response.status}`;
            }
            return response;
          } catch (error) {
            stopped = 'transport';
            throw error;
          } finally { sending = false; }
        },
      }).catch(() => ({ reason: 'native_adapter_failed' }));
      const checked = validateNativeResult(result.parsed, fixture);
      const reason = stopped ?? (expired() ? 'session_expired' : signal?.aborted ? 'session_cancelled'
        : attemptTimeout.aborted || now() >= attemptDeadline ? 'timeout' : result.reason ?? checked.reason
          ?? (checked.schemaValid && !usage.toolCalls ? 'tool_calls_not_observed' : null));
      const success = !reason && checked.schemaValid;
      stopped = success ? null : (reason ?? 'invalid_schema');
      Object.assign(run, {
        status: success ? 'success' : 'failed', reason: stopped, schemaValid: checked.schemaValid,
        scopeValid: checked.schemaValid ? Boolean(checked.findings) : null,
        actualAttemptedModelIds: run.modelCalls > 0 ? [MODEL] : [],
        toolCalls: usage.toolCalls ?? 0, toolResultObserved: usage.toolResultObserved ?? false,
        tokensComplete: run.modelCalls > 0 && run.modelCalls === usage.responsesWithUsage,
        inputTokens: usage.responsesWithUsage ? usage.inputTokens : null,
        outputTokens: usage.responsesWithUsage ? usage.outputTokens : null,
        promptBytes: usage.promptBytes ?? null,
        elapsedMs: Math.round(now() - attemptStart), rateLimits: report.rateLimited ? 1 : 0, retries: 0,
        costUsd: null,
        findingLocations: checked.findings?.map(({ path, line, severity }) => ({ path, line, severity })) ?? null,
      });
      if (success) {
        // A terminal tool can complete 06 without another provider request.
        // The 07 evaluation also requires an observed tool-result round trip.
        const missingToolResult = fixture.fixtureId === AUTHORIZATION_FIXTURE && !run.toolResultObserved;
        run.evaluationStatus = missingToolResult ? 'incomplete' : 'passed';
        run.evaluationReason = missingToolResult ? 'tool_result_not_observed' : null;
      }
      review.findings = checked.findings ?? [];
    }
  } finally {
    await rm(runTemp, { recursive: true, force: true });
  }

  const judged = [];
  for (const review of reviews) {
    judged.push(await adjudicate({ ...review, ask, redact: text => text.replaceAll(token, '[redacted]') }));
  }
  const { methods, truthReview } = summarizeBenchmark({
    truth: judged.map(review => review.truth),
    runs: judged.map(review => review.run).filter(run => run.evaluationStatus !== 'incomplete'),
  });
  const { scoredRuns, tp, fp, fn, precision, recall, criticalMajorMisses } = methods.candidate;
  return { ...report, score: { ...truthReview, scoredRuns, tp, fp, fn, precision, recall, criticalMajorMisses } };
}

async function main(args) {
  if (args.length === 0 || (args.length === 1 && args[0] === '--help')) {
    console.log('Usage: node .github/workflows/scripts/ocr-native-benchmark.mjs --run');
    return;
  }
  if (args.length !== 1 || args[0] !== '--run') throw new Error('BENCHMARK_ARGUMENTS_INVALID');
  if (!process.stdin.isTTY || !process.stdout.isTTY) throw new Error('BENCHMARK_TERMINAL_REQUIRED');
  const abort = new AbortController();
  const terminal = createInterface({ input: process.stdin, output: process.stdout });
  const cancel = () => abort.abort();
  terminal.on('SIGINT', cancel).on('close', cancel);
  process.once('SIGINT', cancel);
  try {
    const report = await runNativeBenchmark({ terminal: true, signal: abort.signal, ask: async prompt => {
      try {
        return await terminal.question(prompt, { signal: AbortSignal.any([abort.signal, AbortSignal.timeout(60_000)]) });
      } catch { return ''; }
    } });
    console.log(JSON.stringify(report, null, 2));
    if (!report.runs.every(run => run.evaluationStatus === 'passed')) process.exitCode = 1;
  } finally {
    process.removeListener('SIGINT', cancel);
    terminal.close();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try { await main(process.argv.slice(2)); } catch (error) {
    const refusalCodes = ['BENCHMARK_ARGUMENTS_INVALID', 'BENCHMARK_TERMINAL_REQUIRED', 'BENCHMARK_OWNER_DECLINED',
      'BENCHMARK_GATEWAY_INVALID', 'BENCHMARK_RUNTIME_MISMATCH', 'BENCHMARK_PINNED_OCR_REQUIRED',
      'BENCHMARK_FIXTURE_BINDING_INVALID', 'SYNTHETIC_FIXTURE_MANIFEST_MISMATCH'];
    console.error(refusalCodes.includes(error?.message) ? error.message : 'BENCHMARK_SETUP_FAILED');
    process.exitCode = 1;
  }
}
