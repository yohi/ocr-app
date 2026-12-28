import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import {
  normalizeAntigravityModel,
  resolveBatchLimits,
  resolveModel,
  resolveRetryDelay,
  resolvePrintTimeoutMs,
  resolveTimeoutMs,
  runHost,
  runThreadHost,
} from './antigravity-host.mjs';
import { readInstalledCliIdentity } from './load-review-certification.mjs';
import { isRateLimitExhausted } from './ocr-rate-limit-signal.mjs';
import { isReviewTimeout } from './ocr-review-timeout-signal.mjs';
import { createAttemptRecorder } from './ocr-routing-audit.mjs';
import { createParallelQuotaPoolState } from './review-quota-pools.mjs';

function childFor(output, { stderr = '', stderrChunks = [], exitCode = 0, delayMs = 0 } = {}) {
  const child = new EventEmitter();
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  child.stdin = {
    write: chunk => { child.input = (child.input || '') + chunk; },
    once: () => {},
    end: () => {},
  };
  child.kill = () => {
    child.emit('close', null, 'SIGTERM');
  };
  queueMicrotask(() => {
    child.emit('spawn');
    setTimeout(() => {
      if (output !== undefined) child.stdout.emit('data', output);
      for (const chunk of stderrChunks) child.stderr.emit('data', chunk);
      if (stderr) child.stderr.emit('data', stderr);
      child.emit('close', exitCode, null);
    }, delayMs);
  });
  return child;
}

function spawnWith(output, options = {}) {
  return () => childFor(output, options);
}

function attestedExecutable(executablePath = '/attested/agy') {
  const executableIdentity = { resolvedPath: executablePath, binarySha256: 'a'.repeat(64) };
  return { executablePath, executableIdentity, targetRoot: '/tmp/trusted',
    readCliIdentity: () => executableIdentity };
}

const certifiedCatalog = {
  models: [
    { model_id: 'cert-primary', certification_status: 'certified', capability_tier: 'deep', allowed_fallbacks: ['cert-fallback-a', 'cert-fallback-b'] },
    { model_id: 'cert-fallback-a', certification_status: 'certified', capability_tier: 'deep', allowed_fallbacks: [] },
    { model_id: 'cert-fallback-b', certification_status: 'certified', capability_tier: 'deep', allowed_fallbacks: [] },
    { model_id: 'cert-disallowed', certification_status: 'certified', capability_tier: 'deep', allowed_fallbacks: [] },
    { model_id: 'uncertified', certification_status: 'uncertified', capability_tier: 'deep', allowed_fallbacks: [] },
    { model_id: 'lower-tier', certification_status: 'certified', capability_tier: 'fast', allowed_fallbacks: [] },
  ],
};

const validReview = {
  schema_version: '1.0',
  mode: 'review',
  status: 'success',
  coverage: 0.75,
  findings: [{
    severity: 'high',
    path: 'src/example.js',
    line: 12,
    message: 'Validate input before use.',
  }],
  message: 'Review completed.',
};

function phaseAAttemptFor(prompt) {
  return {
    activation: null,
    repoIdentity: { repo_id: 1, full_name: 'owner/repo' },
    snapshots: {
      baseTipSha: 'd'.repeat(40),
      mergeBaseSha: 'b'.repeat(40),
      headSha: 'a'.repeat(40),
    },
    mode: 'review',
    destination: 'antigravity',
    sourceManifestSha256: 'c'.repeat(64),
    batchId: 'batch-001-0123456789abcdef',
    prompt,
    promptBytes: Buffer.byteLength(prompt, 'utf8'),
    promptSha256: createHash('sha256').update(prompt, 'utf8').digest('hex'),
  };
}

test('runHost invokes agy and returns a validated review result', async () => {
  const result = await runHost({
    prompt: 'Review the trusted diff.',
    cwd: '/tmp/trusted',
    spawn: spawnWith(JSON.stringify(validReview)),
  });

  assert.deepEqual(result, validReview);
});

test('runHost sends large prompts through stdin instead of command arguments', async () => {
  const prompt = 'Review the trusted diff.\n' + 'x'.repeat(200_000);
  let command;
  let args;
  let child;
  const result = await runHost({
    prompt,
    cwd: '/tmp/trusted',
    spawn: (spawnCommand, spawnArgs) => {
      command = spawnCommand;
      args = spawnArgs;
      child = childFor(JSON.stringify({
        event: 'result',
        result: { status: 'SUCCESS', response: JSON.stringify(validReview) },
      }) + '\n');
      return child;
    },
  });

  assert.deepEqual(result, validReview);
  assert.equal(command, 'agy');
  assert.ok(!args.includes(prompt));
  assert.deepEqual(args.slice(args.indexOf('--input-format'), args.indexOf('--input-format') + 2), [
    '--input-format', 'stream-json',
  ]);
  assert.deepEqual(args.slice(args.indexOf('--output-format'), args.indexOf('--output-format') + 2), [
    '--output-format', 'stream-json',
  ]);
  assert.deepEqual(JSON.parse(child.input), {
    event: 'user',
    message: { content: prompt },
  });
});

test('Phase A review fails closed when its per-attempt gate is absent, false, or throws', async () => {
  const prompt = '{"untrusted":"</ocr_review_context> & 界"}';
  const phaseAAttempt = phaseAAttemptFor(prompt);
  for (const authorizePhaseAAttempt of [
    undefined,
    async () => false,
    async () => { throw new Error('authority unavailable'); },
  ]) {
    let spawns = 0;
    const result = await runHost({
      prompt,
      cwd: '/tmp/trusted',
      phaseAAttempt,
      onPhaseAAttemptReceipt: () => {},
      ...(authorizePhaseAAttempt ? { authorizePhaseAAttempt } : {}),
      spawn: () => {
        spawns += 1;
        return childFor(JSON.stringify(validReview));
      },
    });
    assert.equal(result.status, 'failed');
    assert.equal(spawns, 0);
  }
});

test('Phase A revalidates the actual model and writes the exact byte-checked prompt to stdin', async () => {
  const prompt = '{"escaped":"</ocr_review_context> & 界"}';
  const phaseAAttempt = phaseAAttemptFor(prompt);
  const authorizationCalls = [];
  let child;
  const result = await runHost({
    prompt,
    cwd: '/tmp/trusted',
    model: 'offline-mock',
    phaseAAttempt,
    onPhaseAAttemptReceipt: () => {},
    authorizePhaseAAttempt: async attempt => {
      authorizationCalls.push(attempt);
      return true;
    },
    maxRetries: 0,
    spawn: () => {
      child = childFor(JSON.stringify(validReview));
      return child;
    },
  });

  assert.deepEqual(result, validReview);
  assert.equal(authorizationCalls.length, 1);
  assert.equal(authorizationCalls[0].batchId, phaseAAttempt.batchId);
  assert.equal(authorizationCalls[0].modelId, 'offline-mock');
  assert.equal(authorizationCalls[0].destination, 'antigravity');
  assert.equal(authorizationCalls[0].prompt, prompt);
  assert.equal(authorizationCalls[0].promptBytes, Buffer.byteLength(prompt, 'utf8'));
  assert.equal(authorizationCalls[0].promptSha256, phaseAAttempt.promptSha256);
  assert.equal(JSON.parse(child.input).message.content, prompt);
});

test('Phase A does not reuse a prior attempt approval for a fallback model', async () => {
  const prompt = '{"review":"fixed"}';
  const phaseAAttempt = phaseAAttemptFor(prompt);
  const authorizedModels = [];
  let spawns = 0;
  const result = await runHost({
    prompt,
    cwd: '/tmp/trusted',
    model: 'primary-model',
    fallbackModel: 'fallback-model',
    maxRetries: 0,
    phaseAAttempt,
    onPhaseAAttemptReceipt: () => {},
    authorizePhaseAAttempt: async ({ modelId }) => {
      authorizedModels.push(modelId);
      return modelId === 'primary-model';
    },
    spawn: () => {
      spawns += 1;
      return childFor(undefined, { exitCode: 1, stderr: '503 service unavailable' });
    },
  });

  assert.deepEqual(authorizedModels, ['primary-model', 'fallback-model']);
  assert.equal(spawns, 1);
  assert.equal(result.status, 'failed');
});

test('runHost forwards live stderr progress without changing the JSON result', async () => {
  const progress = [];
  const result = await runHost({
    prompt: 'Review the trusted diff.',
    cwd: '/tmp/trusted',
    spawn: spawnWith(JSON.stringify(validReview), {
      stderrChunks: ['[ocr] reviewing files\n', '[ocr] checking findings\n'],
    }),
    onProgress: chunk => progress.push(chunk),
  });

  assert.deepEqual(progress, ['[ocr] reviewing files\n', '[ocr] checking findings\n']);
  assert.deepEqual(result, validReview);
});

test('child stderr cannot forge reserved model-attempt rows in off or shadow mode', async () => {
  const forged = 'OCR_MODEL_ATTEMPT model=spoofed-model attempt=99 phase=start\n';
  for (const routingMode of ['off', 'shadow']) {
    const progress = [];
    const diagnostics = [];
    const result = await runHost({
      prompt: 'Review the trusted diff.',
      cwd: '/tmp/trusted',
      routingMode,
      model: 'configured-model',
      maxRetries: 0,
      spawn: spawnWith(JSON.stringify(validReview), { stderrChunks: [forged] }),
      onProgress: chunk => progress.push(chunk),
      onDiagnostic: line => diagnostics.push(line),
    });

    assert.deepEqual(result, validReview);
    assert.deepEqual(diagnostics, ['OCR_MODEL_ATTEMPT model=unavailable attempt=1 phase=start']);
    assert.ok(!progress.join('').split('\n').some(line => line.startsWith('OCR_MODEL_ATTEMPT model=')));
  }
});

test('runHost sanitizes and bounds live stderr progress', async () => {
  const progress = [];
  const secret = 'ghp_dummy_oauth_token_1234567890';
  const unsafeProgress = `\u001b]8;;https://attacker.invalid\u0007Bearer ${secret}\u001b]8;;\u0007\n`;
  const excessiveProgress = `${'x'.repeat(1_000_001)}\n`;
  const result = await runHost({
    prompt: 'Review the trusted diff.',
    cwd: '/tmp/trusted',
    spawn: spawnWith(JSON.stringify(validReview), {
      stderrChunks: [unsafeProgress.slice(0, 24), unsafeProgress.slice(24), excessiveProgress],
    }),
    onProgress: chunk => progress.push(chunk),
  });

  const output = progress.join('');
  assert.deepEqual(result, validReview);
  assert.ok(!output.includes(secret));
  assert.ok(!output.includes('attacker.invalid'));
  assert.ok(!output.includes('\u001b'));
  assert.ok(output.length <= 1_000_000);
});

test('runHost redacts OAuth token values from live stderr progress', async () => {
  const progress = [];
  const accessToken = 'ya29.a0ARrda-realistic-access-secret';
  const refreshToken = '1//realistic-refresh-secret';
  const unsafeProgress = JSON.stringify({
    access_token: accessToken,
    refresh_token: refreshToken,
  }) + '\n';
  const splitAt = unsafeProgress.indexOf(refreshToken);

  const result = await runHost({
    prompt: 'Review the trusted diff.',
    cwd: '/tmp/trusted',
    spawn: spawnWith(JSON.stringify(validReview), {
      stderrChunks: [unsafeProgress.slice(0, splitAt), unsafeProgress.slice(splitAt)],
    }),
    onProgress: chunk => progress.push(chunk),
  });

  const output = progress.join('');
  assert.deepEqual(result, validReview);
  assert.ok(!output.includes(accessToken));
  assert.ok(!output.includes(refreshToken));
});

test('runHost redacts AWS, Google, and Slack credentials from live stderr progress', async () => {
  const progress = [];
  const credentials = [
    'AKIA1234567890ABCDEF',
    'ASIA1234567890ABCDEF',
    'AIza0123456789abcdefghijklmn',
    'xoxb-123456789012-123456789012-123456789012',
  ];
  const unsafeProgress = credentials.map(value => `provider response: ${value}`).join('\n') + '\n';
  const result = await runHost({
    prompt: 'Review the trusted diff.',
    cwd: '/tmp/trusted',
    spawn: spawnWith(JSON.stringify(validReview), { stderrChunks: [unsafeProgress] }),
    onProgress: chunk => progress.push(chunk),
  });

  const output = progress.join('');
  assert.deepEqual(result, validReview);
  for (const credential of credentials) assert.ok(!output.includes(credential), credential);
  assert.equal((output.match(/\[REDACTED\]/g) ?? []).length, credentials.length);
});

test('runHost redacts AWS and Google credentials before trailing stderr punctuation', async () => {
  const progress = [];
  const cases = [
    { credential: 'AKIA1234567890ABCDEF', punctuation: '..' },
    { credential: 'ASIA1234567890ABCDEF', punctuation: '+..' },
    { credential: 'AIza0123456789abcdefghijklmn', punctuation: ':' },
  ];
  const unsafeProgress = cases
    .map(({ credential, punctuation }) => `provider response: ${credential}${punctuation}`)
    .join('\n') + '\n';
  const result = await runHost({
    prompt: 'Review the trusted diff.',
    cwd: '/tmp/trusted',
    spawn: spawnWith(JSON.stringify(validReview), { stderrChunks: [unsafeProgress] }),
    onProgress: chunk => progress.push(chunk),
  });

  const output = progress.join('');
  assert.deepEqual(result, validReview);
  for (const { credential } of cases) assert.ok(!output.includes(credential), credential);
  assert.ok(output.includes('[REDACTED]..'));
  assert.ok(output.includes('[REDACTED]+..'));
  assert.ok(output.includes('[REDACTED]:'));
});

test('runHost redacts credential cores joined to adjacent stderr text', async () => {
  const progress = [];
  const cases = [
    {
      credential: 'AKIA1234567890ABCDEF',
      input: 'prefix_AKIA1234567890ABCDEF_suffix',
      output: 'prefix_[REDACTED]_suffix',
    },
    {
      credential: 'ASIA1234567890ABCDEF',
      input: 'ASIA1234567890ABCDEFX',
      output: '[REDACTED]X',
    },
    {
      credential: 'xoxb-123456789012-123456789012-123456789012',
      input: 'xoxb-123456789012-123456789012-123456789012_suffix',
      output: '[REDACTED]_suffix',
    },
  ];
  const unsafeProgress = cases.map(({ input }) => `provider response: ${input}`).join('\n') + '\n';
  const result = await runHost({
    prompt: 'Review the trusted diff.',
    cwd: '/tmp/trusted',
    spawn: spawnWith(JSON.stringify(validReview), { stderrChunks: [unsafeProgress] }),
    onProgress: chunk => progress.push(chunk),
  });

  const output = progress.join('');
  assert.deepEqual(result, validReview);
  for (const { credential, output: safe } of cases) {
    assert.ok(!output.includes(credential), credential);
    assert.ok(output.includes(`provider response: ${safe}`), safe);
  }
});

test('runHost preserves ordinary text containing sk-hyphen sequences while redacting API tokens', async () => {
  const progress = [];
  const ordinaryIds = [
    'task-processor-execution-model',
    'disk-cache-execution-model',
  ];
  const apiToken = 'sk-0123456789abcdef';
  const unsafeProgress = [
    ...ordinaryIds.map(model => `selected model: ${model}`),
    `provider response: ${apiToken}`,
  ].join('\n') + '\n';
  const result = await runHost({
    prompt: 'Review the trusted diff.',
    cwd: '/tmp/trusted',
    spawn: spawnWith(JSON.stringify(validReview), { stderrChunks: [unsafeProgress] }),
    onProgress: chunk => progress.push(chunk),
  });

  const output = progress.join('');
  assert.deepEqual(result, validReview);
  for (const model of ordinaryIds) assert.ok(output.includes(model), model);
  assert.ok(!output.includes(apiToken));
  assert.ok(output.includes('provider response: [REDACTED]'));
});

test('runHost neutralizes GitHub Actions workflow commands in live stderr progress', async () => {
  const progress = [];
  const unsafeProgress = '::add-mask::untrusted-secret\n::stop-commands::marker\n';

  const result = await runHost({
    prompt: 'Review the trusted diff.',
    cwd: '/tmp/trusted',
    spawn: spawnWith(JSON.stringify(validReview), {
      stderrChunks: [unsafeProgress],
    }),
    onProgress: chunk => progress.push(chunk),
  });

  const output = progress.join('');
  assert.deepEqual(result, validReview);
  assert.ok(!output.split('\n').some(line => line.startsWith('::')));
  assert.ok(output.includes('add-mask'));
  assert.ok(output.includes('stop-commands'));
});

test('runHost ignores progress sink failures', async () => {
  const result = await runHost({
    prompt: 'Review the trusted diff.',
    cwd: '/tmp/trusted',
    spawn: spawnWith(JSON.stringify(validReview), {
      stderrChunks: ['[ocr] reviewing files\n'],
    }),
    onProgress: () => {
      throw new Error('Actions log is unavailable');
    },
  });

  assert.deepEqual(result, validReview);
});

test('trusted HEAD abort terminates an active child and never starts a fallback or marks timeout', async () => {
  const controller = new AbortController();
  const events = [], calls = [];
  const child = childFor(undefined, { delayMs: 50 });
  const originalKill = child.kill;
  let killed = 0;
  child.kill = signal => { killed++; originalKill(signal); };
  const result = await runHost({
    prompt: 'Review.', cwd: '/tmp/trusted', routingMode: 'enforce', model: 'cert-primary',
    modelCatalog: certifiedCatalog, fallbackModels: [], ...attestedExecutable(), maxRetries: 1,
    onAttemptEvent: event => events.push(event), reviewAbortSignal: controller.signal,
    spawn: (...args) => {
      calls.push(args);
      queueMicrotask(() => controller.abort('HEAD_CHANGED'));
      return child;
    },
  });
  assert.equal(result.status, 'failed');
  assert.equal(result.message, 'HEAD_CHANGED');
  assert.equal(isReviewTimeout(result), false);
  assert.equal(calls.length, 1);
  assert.ok(killed >= 1);
  assert.equal(events[1].result, 'transport_error');
  assert.equal(events.at(-1).host_status, 'failed');
});

test('runHost does not forward stderr emitted after timeout', async () => {
  const progress = [];
  const result = await runHost({
    prompt: 'Review the trusted diff.',
    cwd: '/tmp/trusted',
    timeoutMs: 5,
    spawn: spawnWith(undefined, { stderrChunks: ['late progress\n'], delayMs: 50 }),
    onProgress: chunk => progress.push(chunk),
  });

  await new Promise(resolve => setTimeout(resolve, 60));
  assert.equal(result.status, 'failed');
  assert.deepEqual(progress, []);
});

test('runHost does not flush buffered stderr after timeout settlement', async () => {
  const child = new EventEmitter();
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  child.stdin = { write: () => {}, once: () => {}, end: () => {} };
  child.kill = () => {};
  const progress = [];
  const spawn = () => {
    queueMicrotask(() => child.stderr.emit('data', 'partial stderr'));
    setTimeout(() => child.emit('close', 0, null), 20);
    return child;
  };

  const result = await runHost({
    prompt: 'Review.',
    cwd: '/tmp/trusted',
    timeoutMs: 5,
    maxRetries: 0,
    spawn,
    onProgress: chunk => progress.push(chunk),
  });

  await new Promise(resolve => setTimeout(resolve, 35));
  assert.equal(result.status, 'failed');
  assert.deepEqual(progress, []);
});

test('runHost accepts review result without top-level message and defaults to empty string', async () => {
  const { message, ...reviewWithoutMessage } = validReview;
  const result = await runHost({
    prompt: 'Review the trusted diff.',
    cwd: '/tmp/trusted',
    spawn: spawnWith(JSON.stringify(reviewWithoutMessage)),
  });

  assert.deepEqual(result, { ...reviewWithoutMessage, message: '' });
});

test('runHost rejects review result with non-string top-level message', async () => {
  const invalidMessageReview = {
    ...validReview,
    message: 12345,
  };
  const result = await runHost({
    prompt: 'Review the trusted diff.',
    cwd: '/tmp/trusted',
    spawn: spawnWith(JSON.stringify(invalidMessageReview)),
  });

  assert.equal(result.status, 'failed');
  assert.equal(result.message, 'Review message is invalid');
});

test('runHost unwraps agy CLI JSON envelope with string response', async () => {
  const envelope = {
    conversation_id: '12345',
    status: 'SUCCESS',
    response: JSON.stringify(validReview),
    duration_seconds: 1.5,
  };
  const result = await runHost({
    prompt: 'Review the diff.',
    cwd: '/tmp/trusted',
    spawn: spawnWith(JSON.stringify(envelope)),
  });

  assert.deepEqual(result, validReview);
});

test('runHost unwraps agy CLI JSON envelope with markdown code block', async () => {
  const envelope = {
    conversation_id: '12345',
    status: 'SUCCESS',
    response: '```json\n' + JSON.stringify(validReview, null, 2) + '\n```',
  };
  const result = await runHost({
    prompt: 'Review the diff.',
    cwd: '/tmp/trusted',
    spawn: spawnWith(JSON.stringify(envelope)),
  });

  assert.deepEqual(result, validReview);
});

test('runHost extracts envelope even when stdout contains prefix warnings or noise', async () => {
  const envelope = {
    conversation_id: '12345',
    status: 'SUCCESS',
    response: JSON.stringify(validReview),
  };
  const noisyStdout = 'jetski: warning — some info\n' + JSON.stringify(envelope);
  const result = await runHost({
    prompt: 'Review the diff.',
    cwd: '/tmp/trusted',
    spawn: spawnWith(noisyStdout),
  });

  assert.deepEqual(result, validReview);
});

test('runHost handles error status envelope from agy', async () => {
  const envelope = {
    conversation_id: '12345',
    status: 'ERROR',
    error: 'Authentication failed',
  };
  const result = await runHost({
    prompt: 'Review the diff.',
    cwd: '/tmp/trusted',
    spawn: spawnWith(JSON.stringify(envelope)),
  });

  assert.equal(result.status, 'failed');
  assert.match(result.message, /Authentication failed/i);
});

test('runHost rejects malformed JSON as a sanitized failure', async () => {
  const result = await runHost({
    prompt: 'Review the trusted diff.',
    cwd: '/tmp/trusted',
    spawn: spawnWith('{not-json'),
  });

  assert.equal(result.status, 'failed');
  assert.match(result.message, /JSON/i);
  assert.equal(result.schema_version, '1.0');
  assert.equal(result.mode, 'review');
});

test('runHost rejects invalid severity and changed-line data', async () => {
  const invalidSeverity = {
    ...validReview,
    findings: [{ ...validReview.findings[0], severity: 'urgent' }],
  };
  const invalidLine = {
    ...validReview,
    findings: [{ ...validReview.findings[0], path: '../secret.txt', line: 0 }],
  };

  for (const output of [invalidSeverity, invalidLine]) {
    const result = await runHost({
      prompt: 'Review the trusted diff.',
      cwd: '/tmp/trusted',
      spawn: spawnWith(JSON.stringify(output)),
    });
    assert.equal(result.status, 'failed');
    assert.equal(result.findings.length, 0);
  }
});

test('runHost times out without returning child output or secrets', async () => {
  const secret = 'ghp_dummy_oauth_token_1234567890';
  const result = await runHost({
    prompt: `Review without exposing ${secret}.`,
    cwd: '/tmp/trusted',
    timeoutMs: 5,
    spawn: spawnWith(secret, { stderr: `Bearer ${secret}`, delayMs: 50 }),
  });

  assert.equal(result.status, 'failed');
  assert.equal(result.findings.length, 0);
  assert.ok(!JSON.stringify(result).includes(secret));
});

test('runHost stops collecting output and escalates termination for a child that ignores SIGTERM', async () => {
  const child = new EventEmitter();
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  child.stdin = { write: () => {}, once: () => {}, end: () => {} };
  const signals = [];
  child.kill = (signal) => {
    signals.push(signal);
    if (signal === 'SIGKILL') child.emit('close', null, signal);
  };

  const result = await runHost({
    prompt: 'Review.',
    cwd: '/tmp/trusted',
    timeoutMs: 5,
    spawn: () => child,
  });

  child.stdout.emit('data', 'still writing');
  child.stderr.emit('data', 'still writing');
  await new Promise(resolve => setTimeout(resolve, 60));

  assert.equal(result.status, 'failed');
  assert.deepEqual(signals, ['SIGTERM', 'SIGKILL']);
  assert.equal(child.stdout.listenerCount('data'), 0);
  assert.equal(child.stderr.listenerCount('data'), 0);
});

test('runHost sanitizes secrets from child errors and malformed output paths', async () => {
  const secret = 'ghp_dummy_oauth_token_abcdef';
  const spawn = () => {
    const child = new EventEmitter();
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    child.stdin = { write: () => {}, once: () => {}, end: () => {} };
    child.kill = () => {};
    queueMicrotask(() => {
      child.stderr.emit('data', `authorization=${secret}`);
      child.emit('error', new Error(`child failed with ${secret}`));
    });
    return child;
  };

  const result = await runHost({ prompt: 'Review.', cwd: '/tmp/trusted', spawn });

  assert.equal(result.status, 'failed');
  assert.ok(!JSON.stringify(result).includes(secret));
  assert.match(result.message, /REDACTED/);
});

test('runThreadHost accepts only an explicit resolve or keep decision', async () => {
  const result = await runThreadHost({
    prompt: 'Evaluate this thread.',
    cwd: '/tmp/trusted',
    spawn: spawnWith(JSON.stringify({
      schema_version: '1.0',
      mode: 'thread',
      decision: 'resolve',
      reason: 'The issue is fixed at HEAD.',
    })),
  });

  assert.deepEqual(result, {
    schema_version: '1.0',
    mode: 'thread',
    status: 'success',
    decision: 'resolve',
    reason: 'The issue is fixed at HEAD.',
    message: '',
  });
});

test('runThreadHost keeps malformed or ambiguous decisions unresolved', async () => {
  for (const output of ['not-json', JSON.stringify({ decision: 'maybe' })]) {
    const result = await runThreadHost({
      prompt: 'Evaluate this thread.',
      cwd: '/tmp/trusted',
      spawn: spawnWith(output),
    });
    assert.equal(result.status, 'failed');
    assert.equal(result.decision, 'keep');
  }
});

test('runThreadHost does not spawn when authorization is denied before spawn', async () => {
  let spawnCount = 0;
  const result = await runThreadHost({
    prompt: 'Evaluate this thread.',
    cwd: '/tmp/trusted',
    authorizeBeforeSpawn: async () => false,
    spawn: () => {
      spawnCount++;
      return childFor(JSON.stringify({
        schema_version: '1.0',
        mode: 'thread',
        decision: 'resolve',
        reason: 'The issue is fixed at HEAD.',
      }));
    },
  });

  assert.equal(spawnCount, 0);
  assert.equal(result.status, 'failed');
  assert.equal(result.decision, 'keep');
});

test('resolveBatchLimits clamps invalid and excessive values', () => {
  assert.deepEqual(resolveBatchLimits({
    ANTIGRAVITY_MAX_DIFF_CHARS: '0',
    ANTIGRAVITY_MAX_FILES_PER_BATCH: '0',
  }), { maxDiffChars: 1, maxFilesPerBatch: 1 });
  assert.deepEqual(resolveBatchLimits({
    ANTIGRAVITY_MAX_DIFF_CHARS: '-100',
    ANTIGRAVITY_MAX_FILES_PER_BATCH: '-5',
  }), { maxDiffChars: 1, maxFilesPerBatch: 1 });
  assert.deepEqual(resolveBatchLimits({
    ANTIGRAVITY_MAX_DIFF_CHARS: 'abc',
    ANTIGRAVITY_MAX_FILES_PER_BATCH: 'ten',
  }), { maxDiffChars: 40_000, maxFilesPerBatch: 20 });
  assert.deepEqual(resolveBatchLimits({}), { maxDiffChars: 40_000, maxFilesPerBatch: 20 });
  assert.deepEqual(resolveBatchLimits({
    ANTIGRAVITY_MAX_DIFF_CHARS: '', ANTIGRAVITY_MAX_FILES_PER_BATCH: '',
  }), { maxDiffChars: 40_000, maxFilesPerBatch: 20 });
  assert.deepEqual(resolveBatchLimits({
    ANTIGRAVITY_MAX_DIFF_CHARS: '20000', ANTIGRAVITY_MAX_FILES_PER_BATCH: '10',
  }), { maxDiffChars: 20_000, maxFilesPerBatch: 10 });
  assert.deepEqual(resolveBatchLimits({
    ANTIGRAVITY_MAX_DIFF_CHARS: '50000',
    ANTIGRAVITY_MAX_FILES_PER_BATCH: '30',
  }), { maxDiffChars: 40_000, maxFilesPerBatch: 20 });
});

test('resolveTimeoutMs defaults to 5 minutes (300000ms) and respects environment variable', () => {
  assert.equal(resolveTimeoutMs({}), 300_000);
  assert.equal(resolveTimeoutMs({ ANTIGRAVITY_TIMEOUT_MS: '600000' }), 600_000);
  assert.equal(resolveTimeoutMs({ ANTIGRAVITY_TIMEOUT_MS: 'invalid' }), 300_000);
  assert.equal(resolveTimeoutMs({ ANTIGRAVITY_TIMEOUT_MS: '0' }), 1);
  assert.equal(resolveTimeoutMs({ ANTIGRAVITY_TIMEOUT_MS: '-50' }), 1);
  assert.equal(resolveTimeoutMs({ ANTIGRAVITY_TIMEOUT_MS: '2000000' }), 1_800_000);
});

test('runHost retries on transient context canceled error and succeeds on subsequent attempt', async () => {
  let attempts = 0;
  const spawn = () => {
    attempts++;
    if (attempts === 1) {
      return childFor('{"error": "context canceled"}', { exitCode: 0 });
    }
    return childFor(JSON.stringify(validReview), { exitCode: 0 });
  };

  const result = await runHost({
    prompt: 'Review the diff.',
    cwd: '/tmp/trusted',
    spawn,
    maxRetries: 2,
    retryDelayMs: 1,
  });

  assert.equal(attempts, 2);
  assert.deepEqual(result, validReview);
});

test('runHost retries a structured RESOURCE_EXHAUSTED 429 with backoff', async () => {
  let attempts = 0;
  const spawn = () => {
    attempts += 1;
    if (attempts === 1) {
      return childFor('', {
        stderr: 'AGY_ERROR: {"status":"RESOURCE_EXHAUSTED","error_code":429,"code_kind":"http","retryable":true}\n',
        exitCode: 3,
      });
    }
    return childFor(JSON.stringify(validReview), { exitCode: 0 });
  };
  const result = await runHost({
    prompt: 'Review the diff.', cwd: '/tmp/trusted', spawn, maxRetries: 1, retryDelayMs: 1,
  });
  assert.equal(attempts, 2);
  assert.deepEqual(result, validReview);
});

test('runHost retries a validated failed review only when its same-attempt AGY error is transient', async () => {
  const prompt = 'Review.';
  const seenModels = [];
  const events = [];
  const receipts = [];
  const phaseReceipts = [];
  const diagnostics = [];
  let authorizationCount = 0;
  const failedReview = { ...validReview, status: 'failed', coverage: 0, findings: [], message: 'untrusted model text' };
  const result = await runHost({
    prompt, cwd: '/tmp/trusted', routingMode: 'enforce',
    model: 'cert-primary', fallbackModels: [], modelCatalog: certifiedCatalog,
    ...attestedExecutable(), maxRetries: 1, retryDelayMs: 0,
    phaseAAttempt: phaseAAttemptFor(prompt),
    authorizePhaseAAttempt: async () => { authorizationCount += 1; return true; },
    onPhaseAAttemptReceipt: receipt => phaseReceipts.push(receipt),
    onAttemptEvent: event => events.push(event),
    onAttemptReceipt: receipt => receipts.push(receipt),
    onDiagnostic: line => diagnostics.push(line),
    spawn: (_command, args) => {
      const model = args[args.indexOf('--model') + 1];
      seenModels.push(model);
      return childFor(JSON.stringify(seenModels.length === 1 ? failedReview : validReview), {
        stderr: seenModels.length === 1
          ? 'AGY_ERROR: {"status":"UNAVAILABLE","error_code":503,"code_kind":"http","retryable":false,"short_error":"Bearer ghp_SECRET"}\n'
          : '',
      });
    },
  });

  assert.equal(result.status, 'success');
  assert.deepEqual(seenModels, ['cert-primary', 'cert-primary']);
  assert.deepEqual(events.filter(event => event.event === 'attempt_started').map(event => event.attempt_index), [1, 2]);
  assert.deepEqual(receipts.map(receipt => receipt.status), ['failed', 'success']);
  assert.equal(authorizationCount, 2);
  assert.deepEqual(phaseReceipts.map(receipt => [receipt.attemptIndex, receipt.modelId, receipt.status]), [
    [1, 'cert-primary', 'failed'], [2, 'cert-primary', 'success'],
  ]);
  assert.match(diagnostics.join('\n'), /category=service_unavailable status=UNAVAILABLE error_code=503/);
  assert.doesNotMatch(diagnostics.join('\n'), /ghp_SECRET|untrusted model text|short_error/);
});

test('retry-start audit failure stops before Host start and leaves only the prior failure receipt', async () => {
  const receipts = [];
  const diagnostics = [];
  const events = [];
  let spawnCount = 0;
  const result = await runHost({
    prompt: 'Review.', cwd: '/tmp/trusted', routingMode: 'enforce',
    model: 'cert-primary', fallbackModels: [], modelCatalog: certifiedCatalog,
    ...attestedExecutable(), maxRetries: 1, retryDelayMs: 0,
    onAttemptEvent: event => {
      events.push(event);
      if (event.event === 'attempt_started' && event.attempt_index === 2) {
        throw new Error('AUDIT_TEST_FAILURE');
      }
    },
    onAttemptReceipt: receipt => receipts.push(receipt),
    onDiagnostic: line => diagnostics.push(line),
    spawn: () => {
      spawnCount += 1;
      return childFor(JSON.stringify({
        ...validReview, status: 'failed', coverage: 0, findings: [], message: 'untrusted model text',
      }), {
        stderr: 'AGY_ERROR: {"status":"UNAVAILABLE","error_code":503,"code_kind":"http"}\n',
      });
    },
  });

  assert.equal(result.status, 'failed');
  assert.equal(result.message, 'AUDIT_INCOMPLETE');
  assert.equal(spawnCount, 1);
  assert.deepEqual(receipts.map(({ attemptIndex, status }) => [attemptIndex, status]), [[1, 'failed']]);
  assert.ok(events.some(event => event.event === 'attempt_started' && event.attempt_index === 2));
  assert.doesNotMatch(diagnostics.join('\n'), /OCR_MODEL_ATTEMPT model=.* attempt=2 phase=start/);
  assert.match(diagnostics.join('\n'), /AGY_ERROR_DIAGNOSTIC category=service_unavailable .*attempt=1/);
});

test('runHost does not retry unknown, permanent, or refused model failures', async () => {
  const scenarios = [
    {
      name: 'unknown structured status',
      stderr: 'AGY_ERROR: {"status":"UNKNOWN","retryable":true,"short_error":"try again"}\n',
    },
    {
      name: 'unknown status with permanent HTTP 501',
      stderr: 'AGY_ERROR: {"status":"UNKNOWN","error_code":501,"code_kind":"http","retryable":true}\n',
    },
    {
      name: 'unavailable status contradicts HTTP 400',
      stderr: 'AGY_ERROR: {"status":"UNAVAILABLE","error_code":400,"code_kind":"http","retryable":true}\n',
    },
    {
      name: 'internal status contradicts HTTP 501',
      stderr: 'AGY_ERROR: {"status":"INTERNAL","error_code":501,"code_kind":"http","retryable":true}\n',
    },
    {
      name: 'invalid argument contradicts HTTP 503',
      stderr: 'AGY_ERROR: {"status":"INVALID_ARGUMENT","error_code":503,"code_kind":"http","retryable":true}\n',
    },
    {
      name: 'permanent authorization failure',
      stderr: 'AGY_ERROR: {"status":"UNAUTHENTICATED","error_code":401,"code_kind":"http","retryable":true}\n',
    },
    {
      name: 'permanent permission failure',
      stderr: 'AGY_ERROR: {"status":"PERMISSION_DENIED","error_code":403,"code_kind":"http","retryable":true}\n',
    },
    {
      name: 'quota rate limit remains outside this retry path',
      stderr: 'AGY_ERROR: {"status":"RESOURCE_EXHAUSTED","error_code":429,"code_kind":"http","retryable":true}\n',
    },
    { name: 'model refusal without structured provider evidence', stderr: '' },
  ];
  for (const scenario of scenarios) {
    let spawnCount = 0;
    const result = await runHost({
      prompt: 'Review.', cwd: '/tmp/trusted', routingMode: 'enforce',
      model: 'cert-primary', fallbackModels: [], modelCatalog: certifiedCatalog,
      ...attestedExecutable(), maxRetries: 1, retryDelayMs: 0,
      onAttemptEvent: () => {}, onAttemptReceipt: () => {}, onDiagnostic: () => {},
      spawn: () => {
        spawnCount += 1;
        return childFor(JSON.stringify({ ...validReview, status: 'failed', coverage: 0 }), {
          stderr: scenario.stderr,
        });
      },
    });
    assert.equal(result.status, 'failed', scenario.name);
    assert.equal(spawnCount, 1, scenario.name);
  }
});

test('runHost stops after the existing retry limit for consecutive structured transient failures', async () => {
  const events = [];
  const receipts = [];
  const seenModels = [];
  const transient = 'AGY_ERROR: {"status":"INTERNAL","error_code":500,"code_kind":"http","retryable":false}\n';
  const result = await runHost({
    prompt: 'Review.', cwd: '/tmp/trusted', routingMode: 'enforce',
    model: 'cert-primary', fallbackModels: [], modelCatalog: certifiedCatalog,
    ...attestedExecutable(), maxRetries: 1, retryDelayMs: 0,
    onAttemptEvent: event => events.push(event),
    onAttemptReceipt: receipt => receipts.push(receipt),
    onDiagnostic: () => {},
    spawn: (_command, args) => {
      seenModels.push(args[args.indexOf('--model') + 1]);
      return childFor(JSON.stringify({ ...validReview, status: 'failed', coverage: 0 }), { stderr: transient });
    },
  });
  assert.equal(result.status, 'failed');
  assert.deepEqual(seenModels, ['cert-primary', 'cert-primary']);
  assert.deepEqual(events.filter(event => event.event === 'attempt_started').map(event => event.attempt_index), [1, 2]);
  assert.deepEqual(receipts.map(receipt => [receipt.attemptIndex, receipt.status]), [[1, 'failed'], [2, 'failed']]);
});

test('runHost retries when headless command permission denial leaves an empty response', async () => {
  let attempts = 0;
  const spawn = () => {
    attempts++;
    if (attempts === 1) {
      return childFor(JSON.stringify({
        conversation_id: '12345',
        status: 'SUCCESS',
        response: '',
        denied_actions: [{ action: 'command', display_name: 'RunCommand' }],
      }), {
        stderr: 'jetski: no output produced — a tool required the "command" permission that headless mode cannot prompt for, so it was auto-denied.',
      });
    }
    return childFor(JSON.stringify(validReview), { exitCode: 0 });
  };

  const result = await runHost({
    prompt: 'Review the diff.',
    cwd: '/tmp/trusted',
    spawn,
    maxRetries: 2,
    retryDelayMs: 1,
  });

  assert.equal(attempts, 2);
  assert.deepEqual(result, validReview);
});

test('runHost does not retry on non-transient schema error', async () => {
  let attempts = 0;
  const spawn = () => {
    attempts++;
    return childFor('{invalid-json', { exitCode: 0 });
  };

  const result = await runHost({
    prompt: 'Review the diff.',
    cwd: '/tmp/trusted',
    spawn,
    maxRetries: 2,
    retryDelayMs: 1,
  });

  assert.equal(attempts, 1);
  assert.equal(result.status, 'failed');
});

test('runHost falls back to the configured model after a capacity error', async () => {
  const models = [];
  const spawn = (_command, args) => {
    models.push(args[5]);
    if (models.length === 1) {
      return childFor(JSON.stringify({ error: 'UNAVAILABLE (code 503): No capacity available' }));
    }
    return childFor(JSON.stringify(validReview));
  };

  const result = await runHost({
    prompt: 'Review the diff.',
    cwd: '/tmp/trusted',
    spawn,
    model: 'primary-test-model',
    fallbackModel: 'fallback-test-model',
    maxRetries: 2,
    retryDelayMs: 1,
  });

  assert.deepEqual(models, ['primary-test-model', 'fallback-test-model']);
  assert.deepEqual(result, validReview);
});

test('runHost falls back after a stalled primary host without retrying it', async () => {
  let attempts = 0;
  const spawn = (_command, args) => {
    attempts++;
    if (args[5] === 'primary-test-model') {
      return childFor(undefined, { delayMs: 50 });
    }
    return childFor(JSON.stringify(validReview));
  };

  const result = await runHost({
    prompt: 'Review the diff.',
    cwd: '/tmp/trusted',
    spawn,
    model: 'primary-test-model',
    fallbackModel: 'fallback-test-model',
    timeoutMs: 5,
    printTimeoutMs: 5,
    maxRetries: 2,
    retryDelayMs: 1,
  });

  assert.equal(attempts, 2);
  assert.deepEqual(result, validReview);
});

test('runHost does not retry a capacity failure after the fallback model also fails', async () => {
  let attempts = 0;
  const spawn = () => {
    attempts++;
    return childFor(JSON.stringify({ error: 'UNAVAILABLE (code 503): No capacity available' }));
  };

  const result = await runHost({
    prompt: 'Review the diff.',
    cwd: '/tmp/trusted',
    spawn,
    fallbackModel: 'fallback-test-model',
    maxRetries: 2,
    retryDelayMs: 1,
  });

  assert.equal(attempts, 2);
  assert.equal(result.status, 'failed');
});

test('runHost ignores a fallback model that normalizes to the primary model', async () => {
  let attempts = 0;
  const spawn = () => {
    attempts++;
    return childFor(JSON.stringify({ error: 'UNAVAILABLE (code 503): No capacity available' }));
  };

  const result = await runHost({
    prompt: 'Review the diff.',
    cwd: '/tmp/trusted',
    spawn,
    model: 'primary-test-model',
    fallbackModel: 'primary-test-model',
    maxRetries: 2,
    retryDelayMs: 1,
  });

  assert.equal(attempts, 1);
  assert.equal(result.status, 'failed');
});

test('enforce spawns the attested absolute executable while off and shadow retain agy lookup', async () => {
  for (const [routingMode, executablePath, expected] of [
    ['enforce', '/attested/bin/agy', '/attested/bin/agy'],
    ['shadow', '/attested/bin/agy', 'agy'],
    ['off', '/attested/bin/agy', 'agy'],
  ]) {
    let command;
    await runHost({ prompt: 'Review.', cwd: '/tmp/trusted', routingMode, model: 'cert-primary',
      ...(routingMode === 'enforce' ? attestedExecutable(executablePath) : { executablePath }),
      modelCatalog: certifiedCatalog, fallbackModels: [], onAttemptEvent: () => {},
      spawn: value => { command = value; return childFor(JSON.stringify(validReview)); } });
    assert.equal(command, expected);
  }
});

test('enforce awaits asynchronous CLI identity before spawning', async () => {
  let spawnCount = 0;
  const { executablePath, executableIdentity, targetRoot } = attestedExecutable();
  const result = await runHost({
    prompt: 'Review.', cwd: '/tmp/trusted', routingMode: 'enforce', model: 'cert-primary',
    executablePath, executableIdentity, targetRoot,
    readCliIdentity: async () => executableIdentity,
    modelCatalog: certifiedCatalog, fallbackModels: [], onAttemptEvent: () => {}, maxRetries: 0,
    spawn: () => { spawnCount++; return childFor(JSON.stringify(validReview)); },
  });
  assert.equal(spawnCount, 1);
  assert.equal(result.status, 'success');
});

test('enforce without an attested executable fails without spawning', async () => {
  let spawnCount = 0;
  const events = [];
  const result = await runHost({
    prompt: 'Review.', cwd: '/tmp/trusted', routingMode: 'enforce', model: 'cert-primary',
    modelCatalog: certifiedCatalog, fallbackModels: [], onAttemptEvent: event => events.push(event),
    spawn: () => { spawnCount++; return childFor(JSON.stringify(validReview)); },
  });
  assert.equal(spawnCount, 0);
  assert.equal(result.status, 'failed');
  assert.equal(result.schema_version, '1.0');
  assert.equal(result.message, 'ROUTING_EXECUTABLE_NOT_ATTESTED');
  assert.deepEqual(events.map(event => event.event), ['attempt_started', 'attempt_completed', 'host_completed']);
  assert.equal(events[1].result, 'spawn_failed');
});

test('Phase A records an executable attestation failure before stopping the route', async () => {
  const prompt = 'Review the trusted diff.';
  const receipts = [];
  const events = [];
  const executable = attestedExecutable();
  let spawnCount = 0;
  const result = await runHost({
    prompt,
    cwd: '/tmp/trusted',
    routingMode: 'enforce',
    model: 'cert-primary',
    fallbackModels: [],
    modelCatalog: certifiedCatalog,
    ...executable,
    readCliIdentity: () => ({
      resolvedPath: '/different/agy',
      binarySha256: executable.executableIdentity.binarySha256,
    }),
    phaseAAttempt: phaseAAttemptFor(prompt),
    authorizePhaseAAttempt: async () => true,
    onPhaseAAttemptReceipt: receipt => receipts.push(receipt),
    onAttemptEvent: event => events.push(event),
    spawn: () => {
      spawnCount += 1;
      return childFor(JSON.stringify(validReview));
    },
  });

  assert.equal(spawnCount, 0);
  assert.equal(result.status, 'failed');
  assert.equal(result.message, 'ROUTING_EXECUTABLE_NOT_ATTESTED');
  assert.deepEqual(receipts, [{
    attemptIndex: 1,
    modelId: 'cert-primary',
    status: 'failed',
  }]);
  assert.deepEqual(events.map(event => event.event), [
    'attempt_started', 'attempt_completed', 'host_completed',
  ]);
  assert.equal(events[1].result, 'spawn_failed');
});

test('enforce requires explicit valid fallbackModels before spawning', async () => {
  for (const fallbackModels of [null, undefined, 'fallback', ['cert-fallback-a', 'cert-fallback-a'], ['cert-primary'], ['unknown'], ['uncertified'], ['lower-tier'], ['cert-disallowed'], [42]]) {
    let spawnCount = 0;
    const result = await runHost({
    prompt: 'Review.', cwd: '/tmp/trusted', routingMode: 'enforce', model: 'cert-primary',
      modelCatalog: certifiedCatalog,
      fallbackModels,
      onAttemptEvent: () => {},
      spawn: () => { spawnCount++; return childFor(JSON.stringify(validReview)); },
    });
    assert.equal(spawnCount, 0);
    assert.equal(result.status, 'failed');
    assert.equal(result.message, 'INVALID_FALLBACK_MODELS');
  }

  let spawnCount = 0;
  const absent = await runHost({
    prompt: 'Review.', cwd: '/tmp/trusted', routingMode: 'enforce', model: 'cert-primary',
    modelCatalog: certifiedCatalog,
    onAttemptEvent: () => {},
    spawn: () => { spawnCount++; return childFor(JSON.stringify(validReview)); },
  });
  assert.equal(spawnCount, 0);
  assert.equal(absent.message, 'INVALID_FALLBACK_MODELS');
});

test('enforce rejects a primary or fallback outside the selected strategy ceiling before spawning', async () => {
  const modelCatalog = { models: [...certifiedCatalog.models,
    { model_id: 'cert-fast', certification_status: 'certified', capability_tier: 'fast', allowed_fallbacks: ['cert-primary'] },
  ] };
  for (const overrides of [
    { model: 'cert-primary', fallbackModels: [] },
    { model: 'cert-fast', fallbackModels: ['cert-primary'] },
  ]) {
    // The deep ceiling is the control: only the ceiling may cause the rejection.
    for (const [strategyCeiling, spawns, status] of [['fast', 0, 'failed'], ['deep', 1, 'success']]) {
      let spawnCount = 0;
      const result = await runHost({
        prompt: 'Review.', cwd: '/tmp/trusted', routingMode: 'enforce',
        selectedStrategy: 'fast', strategyCeiling,
        modelCatalog, ...attestedExecutable(),
        onAttemptEvent: () => {},
        ...overrides,
        spawn: () => { spawnCount++; return childFor(JSON.stringify(validReview)); },
      });
      assert.equal(spawnCount, spawns);
      assert.equal(result.status, status);
      if (status === 'failed') assert.equal(result.message, 'INVALID_FALLBACK_MODELS');
    }
  }
});

test('enforce fallbackModels array controls ordered fallback attempts and empty disables fallback', async () => {
  for (const [fallbackModels, expected] of [[[], ['cert-primary']], [['cert-fallback-b', 'cert-fallback-a'], ['cert-primary', 'cert-fallback-b']]]) {
    const seenModels = [];
    const result = await runHost({
      prompt: 'Review.', cwd: '/tmp/trusted', routingMode: 'enforce', model: 'cert-primary',
      modelCatalog: certifiedCatalog, fallbackModels, ...attestedExecutable(),
      maxRetries: 0, onAttemptEvent: () => {},
      spawn: (_command, args) => {
        const actual = args[args.indexOf('--model') + 1];
        seenModels.push(actual);
        return childFor(seenModels.length === 1
          ? JSON.stringify({ error: 'No capacity available' })
          : JSON.stringify(validReview));
      },
    });
    assert.deepEqual(seenModels, expected);
    assert.equal(result.status, expected.length === 1 ? 'failed' : 'success');
  }
});

test('enforce rechecks the attested CLI digest before each fallback spawn', async () => {
  const root = mkdtempSync(join(tmpdir(), 'ocr-cli-attestation-'));
  const home = join(root, 'home');
  const targetRoot = join(root, 'target');
  const executablePath = join(home, '.local', 'bin', 'agy');
  const env = { HOME: home };
  mkdirSync(join(home, '.local', 'bin'), { recursive: true });
  mkdirSync(targetRoot);
  writeFileSync(executablePath, 'original-cli');
  chmodSync(executablePath, 0o755);
  const executableIdentity = readInstalledCliIdentity({ env, targetRoot });
  const spawnedModels = [];

  try {
    const result = await runHost({
      prompt: 'Review.', cwd: targetRoot, env, targetRoot, routingMode: 'enforce',
      model: 'cert-primary', fallbackModels: ['cert-fallback-a'], modelCatalog: certifiedCatalog,
      executablePath: executableIdentity.resolvedPath, executableIdentity, maxRetries: 0,
      onAttemptEvent: () => {},
      spawn: (_command, args) => {
        spawnedModels.push(args[args.indexOf('--model') + 1]);
        if (spawnedModels.length === 1) {
          writeFileSync(executablePath, 'replaced-cli');
          return childFor(JSON.stringify({ error: 'No capacity available' }));
        }
        return childFor(JSON.stringify(validReview));
      },
    });

    assert.deepEqual(spawnedModels, ['cert-primary']);
    assert.equal(result.status, 'failed');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('routing stops before the next physical spawn when fresh authorization is revoked', async () => {
  const authorizationChecks = [];
  const spawnedModels = [];
  const diagnostics = [];
  const result = await runHost({
    prompt: 'Review.', cwd: '/tmp/trusted', routingMode: 'shadow',
    model: 'primary', fallbackModel: 'fallback', maxRetries: 1, retryDelayMs: 0,
    onDiagnostic: line => diagnostics.push(line),
    authorizeBeforeSpawn: async () => {
      authorizationChecks.push(authorizationChecks.length + 1);
      return authorizationChecks.length === 1;
    },
    spawn: (_command, args) => {
      spawnedModels.push(args[args.indexOf('--model') + 1]);
      return childFor(JSON.stringify({ error: 'No capacity available' }));
    },
  });

  assert.deepEqual(authorizationChecks, [1, 2]);
  assert.deepEqual(spawnedModels, ['primary']);
  assert.deepEqual(diagnostics, ['OCR_MODEL_ATTEMPT model=unavailable attempt=1 phase=start']);
  assert.equal(result.status, 'failed');
  assert.equal(result.message, 'ROUTING_ACTIVATION_DENIED');
});

test('no model-attempt row is emitted when authorization or audit checks prevent spawning', async () => {
  for (const options of [
    {
      routingMode: 'shadow',
      authorizeBeforeSpawn: async () => false,
    },
    {
      routingMode: 'enforce',
      model: 'cert-primary',
      modelCatalog: certifiedCatalog,
      fallbackModels: [],
      ...attestedExecutable(),
      onAttemptEvent: () => { throw new Error('audit unavailable'); },
    },
  ]) {
    let spawnCount = 0;
    const diagnostics = [];
    await runHost({
      prompt: 'Review.', cwd: '/tmp/trusted', maxRetries: 0,
      model: options.model ?? 'unlisted-model',
      ...options,
      onDiagnostic: line => diagnostics.push(line),
      spawn: () => { spawnCount++; return childFor(JSON.stringify(validReview)); },
    });
    assert.equal(spawnCount, 0);
    assert.deepEqual(diagnostics, []);
  }
});

test('untrusted model IDs are hidden in diagnostics but remain unchanged for execution', async () => {
  const secretModel = 'ghp_dummy_secret_token_1234567890';
  const diagnostics = [];
  let actualModel;
  const result = await runHost({
    prompt: 'Review.', cwd: '/tmp/trusted', routingMode: 'off',
    model: secretModel, modelCatalog: certifiedCatalog, maxRetries: 0,
    onDiagnostic: line => diagnostics.push(line),
    spawn: (_command, args) => {
      actualModel = args[args.indexOf('--model') + 1];
      return childFor(JSON.stringify(validReview));
    },
  });

  assert.deepEqual(result, validReview);
  assert.equal(actualModel, secretModel);
  assert.deepEqual(diagnostics, ['OCR_MODEL_ATTEMPT model=unavailable attempt=1 phase=start']);
  assert.ok(!JSON.stringify(diagnostics).includes(secretModel));
});

test('attempt observer emits sanitized ordered events with exact CLI model arguments', async () => {
  const events = [];
  const prompt = 'sensitive prompt';
  const result = await runHost({
    prompt, cwd: '/tmp/trusted', routingMode: 'shadow', model: 'legacy-not-in-catalog',
    runAttemptId: 'a'.repeat(32), onAttemptEvent: event => events.push(event),
    spawn: (_command, args) => childFor(JSON.stringify(validReview)),
  });
  assert.equal(result.status, 'success');
  assert.deepEqual(events.map(event => event.event), ['attempt_started', 'attempt_completed', 'host_completed']);
  assert.deepEqual(events.map(event => event.model), ['legacy-not-in-catalog', 'legacy-not-in-catalog', null]);
  assert.ok(events.every(event => event.run_attempt_id === 'a'.repeat(32)));
  assert.equal(events[1].result, 'host_validated_success');
  assert.equal(events[2].host_status, 'success');
  assert.equal(events[0].attempt_index, 1);
  assert.equal(events[1].attempt_index, 1);
  assert.match(events[0].timestamp, /^\d{4}-\d\d-\d\dT.*Z$/);
  assert.ok(events.every(event => !JSON.stringify(event).includes(prompt)));
  assert.deepEqual(Object.keys(events[0]).sort(), ['schema_version', 'run_attempt_id', 'attempt_index', 'event', 'model', 'result', 'timestamp', 'duration_ms', 'host_status'].sort());
});

test('attempt observer classifies a validated failed review as model_reported_failure', async () => {
  const events = [];
  const failedReview = { ...validReview, status: 'failed' };
  const result = await runHost({
    prompt: 'Review.', cwd: '/tmp/trusted', routingMode: 'shadow',
    onAttemptEvent: event => events.push(event),
    spawn: spawnWith(JSON.stringify(failedReview)),
  });

  assert.equal(result.status, 'failed');
  assert.equal(events[1].event, 'attempt_completed');
  assert.equal(events[1].result, 'model_reported_failure');
  assert.equal(events[2].event, 'host_completed');
  assert.equal(events[2].host_status, 'failed');
});

test('shadow observer errors are ignored and enforce observer errors fail closed', async () => {
  const shadow = await runHost({
    prompt: 'Review.', cwd: '/tmp/trusted', routingMode: 'shadow',
    onAttemptEvent: () => { throw new Error('private observer failure'); },
    spawn: spawnWith(JSON.stringify(validReview)),
  });
  assert.equal(shadow.status, 'success');

  const enforce = await runHost({
    ...attestedExecutable(),
    prompt: 'Review.', cwd: '/tmp/trusted', routingMode: 'enforce', model: 'cert-primary',
    modelCatalog: certifiedCatalog, fallbackModels: [],
    onAttemptEvent: () => { throw new Error('private observer failure'); },
    spawn: spawnWith(JSON.stringify(validReview)),
  });
  assert.equal(enforce.status, 'failed');
  assert.equal(enforce.message, 'AUDIT_INCOMPLETE');
});

test('legacy mode retains environment fallback when fallbackModels is absent', async () => {
  const attempted = [];
  const result = await runHost({
    prompt: 'Review.', cwd: '/tmp/trusted', model: 'legacy-primary', env: { ANTIGRAVITY_FALLBACK_MODEL: 'legacy-fallback' },
    maxRetries: 0,
    spawn: (_command, args) => {
      attempted.push(args[args.indexOf('--model') + 1]);
      return childFor(attempted.length === 1 ? JSON.stringify({ error: 'No capacity available' }) : JSON.stringify(validReview));
    },
  });
  assert.deepEqual(attempted, ['legacy-primary', 'legacy-fallback']);
  assert.equal(result.status, 'success');
});
test('enforce observer records timeout and spawn_failed results', async () => {
  const timeoutEvents = [];
  const timedOut = await runHost({
    prompt: 'Review.', cwd: '/tmp/trusted', routingMode: 'enforce', model: 'cert-primary',
    modelCatalog: certifiedCatalog, fallbackModels: [], ...attestedExecutable(), maxRetries: 0, timeoutMs: 5,
    onAttemptEvent: event => timeoutEvents.push(event),
    spawn: spawnWith(undefined, { delayMs: 50 }),
  });
  assert.equal(isReviewTimeout(timedOut), true);
  assert.equal(isReviewTimeout(JSON.parse(JSON.stringify(timedOut))), false);
  assert.equal(timeoutEvents[0].event, 'attempt_started');
  assert.equal(timeoutEvents[1].event, 'attempt_completed');
  assert.equal(timeoutEvents[1].result, 'timeout');
  assert.equal(timeoutEvents[2].event, 'host_completed');
  assert.equal(timeoutEvents[2].host_status, 'failed');

  const spawnEvents = [];
  const spawnFailed = await runHost({
    prompt: 'Review.', cwd: '/tmp/trusted', routingMode: 'enforce', model: 'cert-primary',
    modelCatalog: certifiedCatalog, fallbackModels: [], ...attestedExecutable(), maxRetries: 0,
    onAttemptEvent: event => spawnEvents.push(event),
    spawn: () => { throw new Error('spawn failed'); },
  });
  assert.equal(isReviewTimeout(spawnFailed), false);
  assert.equal(spawnEvents[0].event, 'attempt_started');
  assert.equal(spawnEvents[1].event, 'attempt_completed');
  assert.equal(spawnEvents[1].result, 'spawn_failed');
  assert.equal(spawnEvents[2].event, 'host_completed');
  assert.equal(spawnEvents[2].host_status, 'failed');
});

test('enforce observer records ordered fallback attempt sequence', async () => {
  const events = [];
  const seenModels = [];
  await runHost({
    prompt: 'Review.', cwd: '/tmp/trusted', routingMode: 'enforce', model: 'cert-primary',
    modelCatalog: certifiedCatalog, fallbackModels: ['cert-fallback-a'], ...attestedExecutable(),
    maxRetries: 0, retryDelayMs: 1,
    onAttemptEvent: event => events.push(event),
    spawn: (_command, args) => {
      const actual = args[args.indexOf('--model') + 1];
      seenModels.push(actual);
      return childFor(seenModels.length === 1
        ? JSON.stringify({ error: 'No capacity available' })
        : JSON.stringify(validReview));
    },
  });
  assert.deepEqual(seenModels, ['cert-primary', 'cert-fallback-a']);
  assert.deepEqual(events.map(e => [e.event, e.attempt_index, e.model]), [
    ['attempt_started', 1, 'cert-primary'],
    ['attempt_completed', 1, 'cert-primary'],
    ['attempt_started', 2, 'cert-fallback-a'],
    ['attempt_completed', 2, 'cert-fallback-a'],
    ['host_completed', null, null],
  ]);
  assert.equal(events[1].result, 'model_reported_failure');
  assert.equal(events[3].result, 'host_validated_success');
});

test('observer payload does not include stderr secrets or raw errors', async () => {
  const secret = 'ghp_secret_in_event_1234567890';
  const events = [];
  const result = await runHost({
    prompt: 'Review.', cwd: '/tmp/trusted', routingMode: 'shadow',
    onAttemptEvent: event => events.push(event),
    spawn: spawnWith(JSON.stringify(validReview), { stderrChunks: [`Bearer ${secret}\n`] }),
  });
  assert.equal(result.status, 'success');
  const payload = JSON.stringify(events);
  assert.ok(!payload.includes(secret));
  assert.ok(!payload.includes('Bearer'));
});


test('normalizeAntigravityModel handles effort suffix and fallbacks', () => {
  assert.equal(normalizeAntigravityModel(''), 'gemini-3.8-flash-medium');
  assert.equal(normalizeAntigravityModel(undefined), 'gemini-3.8-flash-medium');
  assert.equal(normalizeAntigravityModel('gemini-3.7-flash'), 'gemini-3.7-flash-medium');
  assert.equal(normalizeAntigravityModel('gemini-3.8-flash'), 'gemini-3.8-flash-medium');
  assert.equal(normalizeAntigravityModel('gemini-3.8-flash-high'), 'gemini-3.8-flash-high');
  assert.equal(normalizeAntigravityModel('claude-sonnet-4-6'), 'claude-sonnet-4-6');
});

test('resolveModel prioritizes OCR_LLM_MODEL over ANTIGRAVITY_MODEL and defaults', () => {
  assert.equal(resolveModel({ OCR_LLM_MODEL: 'configured-primary-model' }), 'configured-primary-model');
  assert.equal(resolveModel({ ANTIGRAVITY_MODEL: 'legacy-configured-model' }), 'legacy-configured-model');
  assert.equal(resolveModel({ OCR_LLM_MODEL: 'configured-primary-model', ANTIGRAVITY_MODEL: 'legacy-configured-model' }), 'configured-primary-model');
  assert.equal(resolveModel({}), 'gemini-3.8-flash-medium');
});

test('resolvePrintTimeoutMs defaults independently of the host timeout', () => {
  assert.equal(resolvePrintTimeoutMs({}), 300_000);
  assert.equal(resolvePrintTimeoutMs({ ANTIGRAVITY_PRINT_TIMEOUT_MS: '600000' }), 600_000);
  assert.equal(resolvePrintTimeoutMs({ ANTIGRAVITY_PRINT_TIMEOUT_MS: '2000000' }), 1_800_000);
});

test('runHost passes --model flag to agy spawn args', async () => {
  let capturedCmd = null;
  let capturedArgs = null;
  const spawn = (cmd, args) => {
    capturedCmd = cmd;
    capturedArgs = args;
    return childFor(JSON.stringify(validReview), { exitCode: 0 });
  };

  await runHost({
    prompt: 'Review diff',
    cwd: '/tmp/trusted',
    spawn,
    model: 'configured-test-model',
  });

  assert.equal(capturedCmd, 'agy');
  assert.equal(capturedArgs[0], '--add-dir');
  assert.equal(capturedArgs[1], '/tmp/trusted');
  assert.equal(capturedArgs[4], '--model');
  assert.equal(capturedArgs[5], 'configured-test-model');
});

test('runHost adds the trusted cwd as an absolute agy workspace', async () => {
  let capturedArgs = null;
  const spawn = (_cmd, args) => {
    capturedArgs = args;
    return childFor(JSON.stringify(validReview), { exitCode: 0 });
  };

  await runHost({
    prompt: 'Review diff',
    cwd: '/tmp/trusted',
    spawn,
  });

  assert.deepEqual(capturedArgs.slice(0, 2), ['--add-dir', '/tmp/trusted']);
});

test('runHost keeps the agy print timeout below the host timeout by default', async () => {
  let capturedArgs = null;
  const spawn = (_cmd, args) => {
    capturedArgs = args;
    return childFor(JSON.stringify(validReview), { exitCode: 0 });
  };

  await runHost({
    prompt: 'Review diff',
    cwd: '/tmp/trusted',
    spawn,
    timeoutMs: 600_000,
  });

  assert.deepEqual(capturedArgs, [
    '--add-dir',
    '/tmp/trusted',
    '--sandbox',
    '--disable-slash-commands',
    '--model',
    'gemini-3.8-flash-medium',
    '--input-format',
    'stream-json',
    '--output-format',
    'stream-json',
    '--print-timeout',
    '300000ms',
  ]);
});

test('runHost invokes agy in a sandbox with non-interactive command approval', async () => {
  let capturedArgs = null;
  const spawn = (_cmd, args) => {
    capturedArgs = args;
    return childFor(JSON.stringify(validReview), { exitCode: 0 });
  };

  await runHost({
    prompt: 'Review diff',
    cwd: '/tmp/trusted',
    spawn,
  });

  assert.ok(capturedArgs.includes('--sandbox'));
  assert.ok(capturedArgs.includes('--disable-slash-commands'));
  assert.ok(!capturedArgs.includes('--dangerously-skip-permissions'));
});

test('RED 3-2: enforce rejects a lower-tier fallback and fails closed on equal-tier fallback failure', async () => {
  const seenModels = [];
  const result = await runHost({
    prompt: 'Review.', cwd: '/tmp/trusted', routingMode: 'enforce', model: 'cert-primary',
    fallbackModels: ['cert-fallback-a'], modelCatalog: certifiedCatalog,
    ...attestedExecutable(), maxRetries: 0, onAttemptEvent: () => {},
    spawn: (_command, args) => {
      const actual = args[args.indexOf('--model') + 1];
      seenModels.push(actual);
      return childFor(JSON.stringify({ error: 'UNAVAILABLE (code 503): No capacity available' }));
    },
  });
  assert.deepEqual(seenModels, ['cert-primary', 'cert-fallback-a']);
  assert.equal(result.status, 'failed');
});

test('RED 3-2: enforce equal-tier fallback success is allowed', async () => {
  const seenModels = [];
  const result = await runHost({
    prompt: 'Review.', cwd: '/tmp/trusted', routingMode: 'enforce', model: 'cert-primary',
    fallbackModels: ['cert-fallback-a'], modelCatalog: certifiedCatalog,
    ...attestedExecutable(), maxRetries: 0, onAttemptEvent: () => {},
    spawn: (_command, args) => {
      const actual = args[args.indexOf('--model') + 1];
      seenModels.push(actual);
      return childFor(seenModels.length === 1
        ? JSON.stringify({ error: 'No capacity available' })
        : JSON.stringify(validReview));
    },
  });
  assert.deepEqual(seenModels, ['cert-primary', 'cert-fallback-a']);
  assert.equal(result.status, 'success');
});

test('RED 3-2: enforce uses the attested executable for every spawn including fallbacks', async () => {
  const commands = [];
  const result = await runHost({
    prompt: 'Review.', cwd: '/tmp/trusted', routingMode: 'enforce', model: 'cert-primary',
    fallbackModels: ['cert-fallback-a'], modelCatalog: certifiedCatalog,
    ...attestedExecutable(), maxRetries: 0, onAttemptEvent: () => {},
    spawn: command => {
      commands.push(command);
      return childFor(commands.length === 1
        ? JSON.stringify({ error: 'No capacity available' })
        : JSON.stringify(validReview));
    },
  });
  assert.ok(commands.every(cmd => cmd === '/attested/agy'));
  assert.equal(result.status, 'success');
});

test('off-mode decision opt-in uses the attested model and records certified attempts', async () => {
  const commands = [];
  const events = [];
  const result = await runHost({
    prompt: 'Review.', cwd: '/tmp/trusted', routingMode: 'off', decisionLlmEnabled: true,
    model: 'cert-primary', fallbackModels: ['cert-fallback-a'],
    modelCatalog: { ...certifiedCatalog, strategies: { fast: { preferred_model_id: 'lower-tier' } } },
    terminalDefaultModel: 'lower-tier', env: { OCR_LLM_MODEL: 'lower-tier' },
    ...attestedExecutable(), maxRetries: 0, onAttemptEvent: event => events.push(event),
    spawn: command => {
      commands.push(command);
      return childFor(JSON.stringify(validReview));
    },
  });

  assert.deepEqual(commands, ['/attested/agy']);
  assert.equal(result.status, 'success');
  assert.deepEqual(events.map(event => event.event), ['attempt_started', 'attempt_completed', 'host_completed']);
});


test('off+Decision uses OCR_LLM_MODEL as the final fallback even when not fast-preferred', async () => {
  const seen = [];
  const events = [];
  const result = await runHost({
    prompt: 'Review.', cwd: '/tmp/trusted', routingMode: 'off', decisionLlmEnabled: true,
    model: 'cert-primary', fallbackModels: ['cert-fallback-a'],
    modelCatalog: { ...certifiedCatalog, strategies: { fast: { preferred_model_id: 'lower-tier' } } },
    terminalDefaultModel: 'cert-disallowed', env: { OCR_LLM_MODEL: 'cert-disallowed' },
    ...attestedExecutable(), maxRetries: 0, onAttemptEvent: event => events.push(event),
    spawn: (_command, args) => {
      seen.push(args[args.indexOf('--model') + 1]);
      return childFor(seen.length < 3
        ? JSON.stringify({ error: 'No capacity available' })
        : JSON.stringify(validReview));
    },
  });
  assert.equal(result.status, 'success');
  assert.deepEqual(seen, ['cert-primary', 'cert-fallback-a', 'cert-disallowed']);
  assert.equal(events.filter(event => event.event === 'attempt_started').length, 3);
});

test('off+Decision rejects mismatched final model without spawning', async () => {
  let spawnCount = 0;
  const result = await runHost({
    prompt: 'Review.', cwd: '/tmp/trusted', routingMode: 'off', decisionLlmEnabled: true,
    model: 'cert-primary', fallbackModels: [], modelCatalog: certifiedCatalog,
    terminalDefaultModel: 'cert-disallowed', env: { OCR_LLM_MODEL: 'lower-tier' },
    ...attestedExecutable(), maxRetries: 0, onAttemptEvent: () => {},
    spawn: () => { spawnCount++; return childFor(JSON.stringify(validReview)); },
  });
  assert.equal(result.message, 'INVALID_FALLBACK_MODELS');
  assert.equal(spawnCount, 0);
});

test('off+Decision never spawns an uncertified final fallback', async () => {
  for (const terminalModel of ['uncertified', 'unknown']) {
    const attempted = [];
    const result = await runHost({
      prompt: 'Review.', cwd: '/tmp/trusted', routingMode: 'off', decisionLlmEnabled: true,
      model: 'cert-primary', fallbackModels: [], modelCatalog: certifiedCatalog,
      terminalDefaultModel: terminalModel, env: { OCR_LLM_MODEL: terminalModel },
      ...attestedExecutable(), maxRetries: 0, onAttemptEvent: () => {},
      spawn: (_command, args) => {
        attempted.push(args[args.indexOf('--model') + 1]);
        return childFor(JSON.stringify({ error: 'No capacity available' }));
      },
    });
    assert.equal(result.message, 'INVALID_FALLBACK_MODELS');
    assert.deepEqual(attempted, ['cert-primary']);
  }
});

test('off+Decision permits a successful routed review even if its unused terminal is unapproved', async () => {
  const attempted = [];
  const result = await runHost({
    prompt: 'Review.', cwd: '/tmp/trusted', routingMode: 'off', decisionLlmEnabled: true,
    model: 'cert-primary', fallbackModels: [], modelCatalog: certifiedCatalog,
    terminalDefaultModel: 'unknown', env: { OCR_LLM_MODEL: 'unknown' },
    ...attestedExecutable(), maxRetries: 0, onAttemptEvent: () => {},
    spawn: (_command, args) => {
      attempted.push(args[args.indexOf('--model') + 1]);
      return childFor(JSON.stringify(validReview));
    },
  });
  assert.equal(result.status, 'success');
  assert.deepEqual(attempted, ['cert-primary']);
});

test('off+Decision continues to authorized routed fallbacks when the terminal candidate is omitted', async () => {
  const scenarios = [
    {
      name: 'model failure result',
      primaryOutput: JSON.stringify({ ...validReview, status: 'failed', coverage: 0, findings: [], message: 'Primary failed.' }),
    },
    { name: 'ordinary output error', primaryOutput: '{invalid-json' },
  ];

  for (const scenario of scenarios) {
    const seen = [];
    const result = await runHost({
      prompt: 'Review.', cwd: '/tmp/trusted', routingMode: 'off', decisionLlmEnabled: true,
      model: 'cert-primary', fallbackModels: ['cert-fallback-a'], modelCatalog: certifiedCatalog,
      env: { OCR_LLM_MODEL: 'unapproved-terminal' },
      ...attestedExecutable(), maxRetries: 0, onAttemptEvent: () => {},
      spawn: (_command, args) => {
        const currentModel = args[args.indexOf('--model') + 1];
        seen.push(currentModel);
        return childFor(currentModel === 'cert-primary' ? scenario.primaryOutput : JSON.stringify(validReview));
      },
    });

    assert.equal(result.status, 'success', scenario.name);
    assert.deepEqual(seen, ['cert-primary', 'cert-fallback-a'], scenario.name);
  }
});

test('certified Antigravity failures emit bounded stage-only diagnostics without leaking child output', async () => {
  const secret = 'ghp_sensitive-child-output-should-never-appear';
  const scenarios = [
    {
      name: 'nonzero exit',
      output: 'private raw stdout',
      options: { stderr: `authorization=${secret}`, exitCode: 17 },
      expected: 'stage=process_exit reason=nonzero_exit output_format=unknown exit_code=17 attempt=1',
    },
    {
      name: 'empty stdout',
      output: '',
      options: { stderr: `Bearer ${secret}` },
      expected: 'stage=payload_parse reason=empty_stdout output_format=empty exit_code=na attempt=1',
    },
    {
      name: 'malformed JSON',
      output: '{broken-json',
      options: { stderr: `Bearer ${secret}` },
      expected: 'stage=payload_parse reason=json_parse_failed output_format=json_like exit_code=na attempt=1',
    },
    {
      name: 'invalid schema',
      output: JSON.stringify({ ...validReview, coverage: 'not-a-number' }),
      options: { stderr: `authorization=${secret}` },
      expected: 'stage=schema_validation reason=invalid_schema output_format=parsed_json exit_code=na attempt=1',
    },
  ];
  for (const scenario of scenarios) {
    const diagnostics = [];
    const events = [];
    const result = await runHost({
      prompt: `Review ${secret}`, cwd: '/tmp/trusted', routingMode: 'enforce',
      model: 'cert-primary', modelCatalog: certifiedCatalog, fallbackModels: [],
      ...attestedExecutable(), maxRetries: 0,
      onAttemptEvent: event => events.push(event),
      onDiagnostic: line => diagnostics.push(line),
      spawn: spawnWith(scenario.output, scenario.options),
    });
    assert.equal(result.status, 'failed', scenario.name);
    assert.equal(result.message, 'REVIEW_EXECUTION_FAILED', scenario.name);
    assert.deepEqual(diagnostics, [
      'OCR_MODEL_ATTEMPT model=cert-primary attempt=1 phase=start',
      `ANTIGRAVITY_HOST_DIAGNOSTIC ${scenario.expected}`,
    ], scenario.name);
    assert.equal(events[1].result,
      scenario.name === 'nonzero exit' ? 'transport_error' : 'invalid_output',
      scenario.name);
    assert.ok(!JSON.stringify(diagnostics).includes(secret), scenario.name);
    assert.ok(!JSON.stringify(diagnostics).includes('private raw stdout'), scenario.name);
    assert.ok(!JSON.stringify(diagnostics).includes('authorization='), scenario.name);
    assert.deepEqual(Object.keys(events[1]).sort(),
      ['schema_version', 'run_attempt_id', 'attempt_index', 'event', 'model', 'result', 'timestamp', 'duration_ms', 'host_status'].sort());
  }
});

test('certified Antigravity success emits only the model-attempt diagnostic', async () => {
  const diagnostics = [];
  const result = await runHost({
    prompt: 'Review.', cwd: '/tmp/trusted', routingMode: 'enforce', model: 'cert-primary',
    modelCatalog: certifiedCatalog, fallbackModels: [], ...attestedExecutable(), maxRetries: 0,
    onAttemptEvent: () => {}, onDiagnostic: line => diagnostics.push(line),
    spawn: spawnWith(JSON.stringify(validReview)),
  });
  assert.equal(result.status, 'success');
  assert.deepEqual(diagnostics, ['OCR_MODEL_ATTEMPT model=cert-primary attempt=1 phase=start']);
});

test('certified diagnostic sink failure cannot change the review verdict', async () => {
  const result = await runHost({
    prompt: 'Review.', cwd: '/tmp/trusted', routingMode: 'enforce', model: 'cert-primary',
    modelCatalog: certifiedCatalog, fallbackModels: [], ...attestedExecutable(), maxRetries: 0,
    onAttemptEvent: () => {}, onDiagnostic: () => { throw new Error('log unavailable'); },
    spawn: spawnWith('{invalid-json'),
  });
  assert.equal(result.status, 'failed');
  assert.equal(result.message, 'REVIEW_EXECUTION_FAILED');
});

test('off+Decision attempts configured default LAST after all routed models fail with 429', async () => {
  const seen = [];
  const diagnostics = [];
  const events = [];
  const agyError = 'AGY_ERROR: ' + JSON.stringify({
    status: 'RESOURCE_EXHAUSTED', error_code: 429, code_kind: 'http',
    retryable: true, error_id: 'ghp_PRIVATE_SECRET',
    short_error: 'Individual quota reached Bearer ghp_PRIVATE_SECRET',
  }) + '\n';
  const models = { ...certifiedCatalog,
    strategies: { fast: { preferred_model_id: 'lower-tier' } },
  };
  const result = await runHost({
    prompt: 'Review.', cwd: '/tmp/trusted', routingMode: 'off', decisionLlmEnabled: true,
    model: 'cert-primary', fallbackModels: ['cert-fallback-a','cert-fallback-b'],
    terminalDefaultModel: 'lower-tier', env: { OCR_LLM_MODEL: 'lower-tier' },
    modelCatalog: models, ...attestedExecutable(), maxRetries: 0,
    onAttemptEvent: item => events.push(item), onDiagnostic: item => diagnostics.push(item),
    spawn: (_command, args) => {
      const model = args[args.indexOf('--model') + 1];
      seen.push(model);
      return model === 'lower-tier'
        ? childFor(JSON.stringify(validReview))
        : childFor('', { stderr: agyError, exitCode: 3 });
    },
  });
  assert.equal(result.status, 'success');
  assert.deepEqual(seen, ['cert-primary', 'cert-fallback-a', 'cert-fallback-b', 'lower-tier']);
  assert.deepEqual(events.filter(item => item.event === 'attempt_completed').map(item => item.model), seen);
  assert.deepEqual(diagnostics.filter(line => line.startsWith('OCR_MODEL_ATTEMPT')), [
    'OCR_MODEL_ATTEMPT model=cert-primary attempt=1 phase=start',
    'OCR_MODEL_ATTEMPT model=cert-fallback-a attempt=2 phase=start',
    'OCR_MODEL_ATTEMPT model=cert-fallback-b attempt=3 phase=start',
    'OCR_MODEL_ATTEMPT model=lower-tier attempt=4 phase=start',
  ]);
  assert.equal(diagnostics.filter(line => line.startsWith('AGY_ERROR_DIAGNOSTIC')).length, 3);
  assert.match(diagnostics.filter(line => line.startsWith('ANTIGRAVITY_HOST_DIAGNOSTIC'))[0],
    /stage=process_exit reason=nonzero_exit/);
  assert.match(diagnostics.filter(line => line.startsWith('AGY_ERROR_DIAGNOSTIC'))[0],
    /category=rate_limited status=RESOURCE_EXHAUSTED error_code=429/);
  assert.doesNotMatch(JSON.stringify(diagnostics), /PRIVATE_SECRET|Bearer|short_error|error_id/);
});

test('runHost marks exhaustion only when all authorized candidates are rate limited', async () => {
  const seen = [];
  const rateLimit = 'AGY_ERROR: ' + JSON.stringify({
    status: 'RESOURCE_EXHAUSTED', error_code: 429, code_kind: 'http',
    retryable: true, short_error: 'Quota reached',
  }) + '\n';
  const result = await runHost({
    prompt: 'Review.', cwd: '/tmp/trusted', routingMode: 'enforce',
    model: 'cert-primary', fallbackModels: ['cert-fallback-a'],
    modelCatalog: certifiedCatalog, ...attestedExecutable(), maxRetries: 0,
    onAttemptEvent: () => {},
    spawn: (_command, args) => {
      seen.push(args[args.indexOf('--model') + 1]);
      return childFor('', { stderr: rateLimit, exitCode: 3 });
    },
  });

  assert.equal(result.status, 'failed');
  assert.equal(isRateLimitExhausted(result), true);
  assert.doesNotMatch(JSON.stringify(result), /rateLimitExhausted/);
  assert.deepEqual(seen, ['cert-primary', 'cert-fallback-a']);
});

test('mixed-failure candidates do not mark rate limit exhaustion', async () => {
  let spawnCount = 0;
  const result = await runHost({
    prompt: 'Review.', cwd: '/tmp/trusted', routingMode: 'enforce',
    model: 'cert-primary', fallbackModels: ['cert-fallback-a'],
    modelCatalog: certifiedCatalog, ...attestedExecutable(), maxRetries: 0,
    onAttemptEvent: () => {},
    spawn: () => {
      spawnCount += 1;
      return spawnCount === 1
        ? childFor('', { stderr: 'AGY_ERROR: {"status":"UNAVAILABLE","error_code":503,"code_kind":"http"}\n', exitCode: 3 })
        : childFor('', { stderr: 'AGY_ERROR: {"status":"RESOURCE_EXHAUSTED","error_code":429,"code_kind":"http","short_error":"Quota reached"}\n', exitCode: 3 });
    },
  });

  assert.equal(result.status, 'failed');
  assert.equal(isRateLimitExhausted(result), false);
  assert.equal(spawnCount, 2);
});

test('rate-limit exhaustion marker survives fail-closed audit write failures', async () => {
  const scenarios = [
    {
      name: 'intermediate attempt completion',
      shouldFail: event => event.event === 'attempt_completed' && event.attempt_index === 1,
      expectedModels: ['cert-primary'],
      expectedSignal: false,
    },
    {
      name: 'final attempt completion',
      shouldFail: event => event.event === 'attempt_completed' && event.attempt_index === 2,
      expectedModels: ['cert-primary', 'cert-fallback-a'],
      expectedSignal: true,
    },
    {
      name: 'host completion',
      shouldFail: event => event.event === 'host_completed',
      expectedModels: ['cert-primary', 'cert-fallback-a'],
      expectedSignal: true,
    },
  ];
  const rateLimit = 'AGY_ERROR: {"status":"RESOURCE_EXHAUSTED","error_code":429,"code_kind":"http"}\n';

  for (const scenario of scenarios) {
    const seen = [];
    const result = await runHost({
      prompt: 'Review.', cwd: '/tmp/trusted', routingMode: 'enforce',
      model: 'cert-primary', fallbackModels: ['cert-fallback-a'],
      modelCatalog: certifiedCatalog, ...attestedExecutable(), maxRetries: 0,
      onAttemptEvent: event => {
        if (scenario.shouldFail(event)) throw new Error('audit unavailable');
      },
      spawn: (_command, args) => {
        seen.push(args[args.indexOf('--model') + 1]);
        return childFor('', { stderr: rateLimit, exitCode: 3 });
      },
    });

    assert.equal(result.status, 'failed', scenario.name);
    assert.equal(result.message, 'AUDIT_INCOMPLETE', scenario.name);
    assert.equal(isRateLimitExhausted(result), scenario.expectedSignal, scenario.name);
    assert.deepEqual(seen, scenario.expectedModels, scenario.name);
  }
});

test('off+Decision repeats default as final when it was first; enforce never does so', async () => {
  const catalog = { ...certifiedCatalog, strategies: { fast: { preferred_model_id: 'lower-tier' } },
    models: certifiedCatalog.models.map(item => item.model_id === 'lower-tier'
      ? { ...item, allowed_fallbacks: ['cert-primary'] } : item),
  };
  const seen = [];
  const result = await runHost({
    prompt: 'Review.', cwd: '/tmp/trusted', routingMode: 'off', decisionLlmEnabled: true,
    model: 'lower-tier', fallbackModels: ['cert-primary'],
    modelCatalog: catalog, terminalDefaultModel: 'lower-tier',
    env: { OCR_LLM_MODEL: 'lower-tier' }, ...attestedExecutable(), maxRetries: 0,
    onAttemptEvent: () => {},
    spawn: (_command, args) => {
      const model = args[args.indexOf('--model') + 1];
      seen.push(model);
      return seen.length === 3 ? childFor(JSON.stringify(validReview))
        : childFor('', { stderr: 'AGY_ERROR: {"status":"UNAVAILABLE","error_code":503,"code_kind":"http","retryable":true}\n', exitCode: 3 });
    },
  });
  assert.equal(result.status, 'success');
  assert.deepEqual(seen, ['lower-tier', 'cert-primary', 'lower-tier']);

  let enforceSpawns = 0;
  const enforce = await runHost({
    prompt: 'Review.', cwd: '/tmp/trusted', routingMode: 'enforce',
    model: 'cert-primary', fallbackModels: [], modelCatalog: catalog,
    ...attestedExecutable(), maxRetries: 0, onAttemptEvent: () => {},
    spawn: () => { enforceSpawns++; return childFor('', { stderr: 'AGY_ERROR: {"status":"UNAVAILABLE","error_code":503,"code_kind":"http"}\n', exitCode: 3 }); },
  });
  assert.equal(enforce.status, 'failed');
  assert.equal(enforceSpawns, 1);
});

test('off+Decision ignores an unapproved unused terminal and checks authorization before fallback spawn', async () => {
  let spawnCount = 0;
  const unusedUnapprovedTerminal = await runHost({
    prompt: 'Review.', cwd: '/tmp/trusted', routingMode: 'off', decisionLlmEnabled: true,
    env: { OCR_LLM_MODEL: 'model-not-in-catalog' },
    model: 'cert-primary', fallbackModels: [], terminalDefaultModel: 'model-not-in-catalog',
    modelCatalog: { ...certifiedCatalog, strategies: { fast: { preferred_model_id: 'model-not-in-catalog' } } },
    ...attestedExecutable(), maxRetries: 0, onAttemptEvent: () => {},
    spawn: () => { spawnCount++; return childFor(JSON.stringify(validReview)); },
  });
  assert.equal(unusedUnapprovedTerminal.status, 'success');
  assert.equal(unusedUnapprovedTerminal.message, 'Review completed.');
  assert.equal(spawnCount, 1);

  spawnCount = 0;
  let authorized = 0;
  const denied = await runHost({
    prompt: 'Review.', cwd: '/tmp/trusted', routingMode: 'off', decisionLlmEnabled: true,
    env: { OCR_LLM_MODEL: 'lower-tier' },
    model: 'cert-primary', fallbackModels: [], terminalDefaultModel: 'lower-tier',
    modelCatalog: { ...certifiedCatalog, strategies: { fast: { preferred_model_id: 'lower-tier' } } },
    ...attestedExecutable(), maxRetries: 0, onAttemptEvent: () => {},
    authorizeBeforeSpawn: model => (++authorized === 1 && model === 'cert-primary'),
    spawn: (_command, args) => { spawnCount++; return childFor('', { stderr: 'AGY_ERROR: {"status":"UNAVAILABLE","error_code":503,"code_kind":"http"}\n', exitCode: 3 }); },
  });
  assert.equal(denied.status, 'failed');
  assert.equal(authorized, 2);
  assert.equal(spawnCount, 1);
});

test('resolveRetryDelay backs off exponentially only for rate limits', () => {
  assert.equal(resolveRetryDelay({ category: 'rate_limited', retryDelayMs: 3000, attempt: 1 }), 3000);
  assert.equal(resolveRetryDelay({ category: 'rate_limited', retryDelayMs: 3000, attempt: 3 }), 12000);
  assert.equal(resolveRetryDelay({ category: 'rate_limited', retryDelayMs: 3000, attempt: 20 }), 30000);
  assert.equal(resolveRetryDelay({ category: 'service_unavailable', retryDelayMs: 3000, attempt: 3 }), 9000);
  assert.equal(resolveRetryDelay({}), 3000);
});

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

test('off+Decision invokes an independently authorized terminal only after the routed chain fails', async () => {
  const model = 'gemini-4-neon-high';
  const seen = [];
  const result = await runHost({
    prompt: 'Review.', cwd: '/tmp/trusted', routingMode: 'off', decisionLlmEnabled: true,
    model: 'cert-primary', fallbackModels: ['cert-fallback-a'], modelCatalog: certifiedCatalog,
    terminalDefaultModel: model, independentTerminalModel: model, env: { OCR_LLM_MODEL: model },
    ...attestedExecutable(), maxRetries: 0, onAttemptEvent: () => {},
    authorizeBeforeSpawn: async candidate => ['cert-primary', 'cert-fallback-a', model].includes(candidate),
    spawn: (_command, args) => {
      seen.push(args[args.indexOf('--model') + 1]);
      return seen.length < 3 ? childFor('', { stderr: 'AGY_ERROR: {"status":"RESOURCE_EXHAUSTED","error_code":429,"code_kind":"http"}\n', exitCode: 3 }) : childFor(JSON.stringify(validReview));
    },
  });
  assert.equal(result.status, 'success');
  assert.deepEqual(seen, ['cert-primary', 'cert-fallback-a', model]);
});

test('independent terminal is not invoked after primary success or after authorization denial', async () => {
  const model = 'gemini-4-neon-high';
  for (const primarySuccess of [true, false]) {
    const seen = [];
    const result = await runHost({
      prompt: 'Review.', cwd: '/tmp/trusted', routingMode: 'off', decisionLlmEnabled: true,
      model: 'cert-primary', fallbackModels: [], modelCatalog: certifiedCatalog,
      terminalDefaultModel: model, independentTerminalModel: model, env: { OCR_LLM_MODEL: model },
      ...attestedExecutable(), maxRetries: 0, onAttemptEvent: () => {},
      authorizeBeforeSpawn: async candidate => candidate === 'cert-primary',
      spawn: (_command, args) => {
        seen.push(args[args.indexOf('--model') + 1]);
        return primarySuccess ? childFor(JSON.stringify(validReview)) :
          childFor('', { stderr: 'AGY_ERROR: {"status":"RESOURCE_EXHAUSTED","error_code":429,"code_kind":"http"}\n', exitCode: 3 });
      },
    });
    assert.equal(result.status, primarySuccess ? 'success' : 'failed');
    assert.deepEqual(seen, ['cert-primary']);
  }
});

test('a successful primary attempt emits no quota pool events while pool state is active', async () => {
  const { createQuotaPoolState } = await import('./review-quota-pools.mjs');
  const seen = [];
  const diagnostics = [];
  const poolState = createQuotaPoolState({
    config: { schema_version: '1', pools: [{ pool_id: 'alpha', models: ['cert-primary', 'cert-fallback-a'] }] },
  });
  const result = await runHost({
    prompt: 'Review.', cwd: '/tmp/trusted', routingMode: 'enforce',
    model: 'cert-primary', fallbackModels: ['cert-fallback-a'],
    modelCatalog: certifiedCatalog, ...attestedExecutable(), maxRetries: 0,
    onAttemptEvent: () => {}, onDiagnostic: line => diagnostics.push(line),
    quotaPoolState: poolState,
    spawn: (_command, args) => {
      seen.push(args[args.indexOf('--model') + 1]);
      return childFor(JSON.stringify(validReview));
    },
  });
  assert.equal(result.status, 'success');
  assert.deepEqual(seen, ['cert-primary']);
  assert.deepEqual(
    diagnostics.filter(line => line.startsWith('OCR_QUOTA_POOL_DIAGNOSTIC')).map(line => line.split(' ')[1]),
    ['event=attempt_started'],
  );
});

test('quota pool rate limit skips same-pool fallback and continues with a different pool', async () => {
  const { createQuotaPoolState } = await import('./review-quota-pools.mjs');
  const seen = [];
  const diagnostics = [];
  const events = [];
  const poolState = createQuotaPoolState({
    config: { schema_version: '1', pools: [
      { pool_id: 'alpha', models: ['cert-primary', 'cert-fallback-a'] },
      { pool_id: 'beta', models: ['cert-fallback-b'] },
    ] },
  });
  const rateLimit = 'AGY_ERROR: {"status":"RESOURCE_EXHAUSTED","error_code":429,"code_kind":"http","retryable":true}\n';
  const result = await runHost({
    prompt: 'Review.', cwd: '/tmp/trusted', routingMode: 'enforce',
    model: 'cert-primary', fallbackModels: ['cert-fallback-a', 'cert-fallback-b'],
    modelCatalog: certifiedCatalog, ...attestedExecutable(), maxRetries: 0,
    onAttemptEvent: event => events.push(event),
    onDiagnostic: line => diagnostics.push(line),
    quotaPoolState: poolState,
    spawn: (_command, args) => {
      const model = args[args.indexOf('--model') + 1];
      seen.push(model);
      return model === 'cert-fallback-b' ? childFor(JSON.stringify(validReview))
        : childFor('', { stderr: rateLimit, exitCode: 3 });
    },
  });
  assert.equal(result.status, 'success');
  assert.deepEqual(seen, ['cert-primary', 'cert-fallback-b']);
  // A skipped candidate is auditable without fabricating a model attempt.
  assert.deepEqual(events.filter(item => item.event === 'attempt_completed').map(item => item.model), seen);
  const skipped = events.find(item => item.event === 'candidate_skipped');
  assert.equal(skipped?.model, 'cert-fallback-a');
  assert.equal(skipped?.attempt_index, null);
  assert.equal(skipped?.result, 'pool_unavailable');
  const marked = events.find(item => item.event === 'attempt_completed' && item.model === 'cert-primary');
  assert.equal(marked.quota.kind, 'marked');
  assert.equal(skipped.quota.kind, 'skipped');
  assert.equal(skipped.quota.expires_at_ms, marked.quota.expires_at_ms);
  assert.equal(skipped.quota.marks, marked.quota.marks);
  const poolDiagnostics = diagnostics.filter(line => line.startsWith('OCR_QUOTA_POOL_DIAGNOSTIC'));
  assert.match(poolDiagnostics[0] ?? '', /^OCR_QUOTA_POOL_DIAGNOSTIC event=attempt_started pool=alpha model=cert-primary reason=available marks=0 expires_in_ms=na$/);
  assert.match(poolDiagnostics[1] ?? '', /^OCR_QUOTA_POOL_DIAGNOSTIC event=pool_marked pool=alpha model=cert-primary reason=rate_limited marks=1 expires_in_ms=[0-9]+$/);
  assert.match(poolDiagnostics[2] ?? '', /^OCR_QUOTA_POOL_DIAGNOSTIC event=candidate_skipped pool=alpha model=cert-fallback-a reason=pool_unavailable marks=[0-9]+ expires_in_ms=[0-9]+$/);
  assert.equal(isRateLimitExhausted(result), false);
});

test('opus and sonnet rate limits both skip the other claude model and use only the authorized gemini fallback', async () => {
  const { createQuotaPoolState } = await import('./review-quota-pools.mjs');
  const modelIds = {
    opus: 'claude-opus-5-5-high',
    sonnet: 'claude-sonnet-5-5-high',
    gemini: 'gemini-4-neon-high',
  };
  const rateLimit = 'AGY_ERROR: {"status":"RESOURCE_EXHAUSTED","error_code":429,"code_kind":"http","retryable":true}\n';

  for (const { primary, samePoolFallback } of [
    { primary: modelIds.opus, samePoolFallback: modelIds.sonnet },
    { primary: modelIds.sonnet, samePoolFallback: modelIds.opus },
  ]) {
    const seen = [];
    const events = [];
    const modelCatalog = {
      models: [
        { model_id: modelIds.opus, certification_status: 'certified', capability_tier: 'deep',
          allowed_fallbacks: [modelIds.sonnet, modelIds.gemini] },
        { model_id: modelIds.sonnet, certification_status: 'certified', capability_tier: 'deep',
          allowed_fallbacks: [modelIds.opus, modelIds.gemini] },
        { model_id: modelIds.gemini, certification_status: 'certified', capability_tier: 'deep',
          allowed_fallbacks: [] },
      ],
    };
    const poolState = createQuotaPoolState({
      config: { schema_version: '1', pools: [
        { pool_id: 'claude', models: [modelIds.opus, modelIds.sonnet] },
        { pool_id: 'gemini', models: [modelIds.gemini] },
      ] },
    });
    const result = await runHost({
      prompt: 'Review.', cwd: '/tmp/trusted', routingMode: 'enforce',
      model: primary, fallbackModels: [samePoolFallback, modelIds.gemini],
      modelCatalog, ...attestedExecutable(), maxRetries: 4,
      onAttemptEvent: event => events.push(event),
      quotaPoolState: poolState,
      spawn: (_command, args) => {
        const model = args[args.indexOf('--model') + 1];
        seen.push(model);
        return model === modelIds.gemini ? childFor(JSON.stringify(validReview))
          : childFor('', { stderr: rateLimit, exitCode: 3 });
      },
    });
    assert.equal(result.status, 'success', primary);
    assert.deepEqual(seen, [primary, modelIds.gemini], primary);
    assert.equal(events.filter(event => event.event === 'attempt_completed').length, 2, primary);
    assert.equal(events.filter(event => event.model === samePoolFallback).length, 1, primary);
    assert.equal(events.find(event => event.model === samePoolFallback).event, 'candidate_skipped', primary);
    assert.equal(events.at(-1).event, 'host_completed', primary);
    assert.equal(events.at(-1).host_status, 'success', primary);
  }
});

test('Issue 181 failure path: Opus 429 marks Claude, Sonnet skips, and Hydrogen failed_status is not retried', async () => {
  const { createQuotaPoolState } = await import('./review-quota-pools.mjs');
  const opus = 'claude-opus-5-5-high';
  const sonnet = 'claude-sonnet-5-5-high';
  const hydrogen = 'gemini-4-hydrogen-high';
  const modelCatalog = {
    models: [
      { model_id: opus, certification_status: 'certified', capability_tier: 'deep', allowed_fallbacks: [sonnet, hydrogen] },
      { model_id: sonnet, certification_status: 'certified', capability_tier: 'deep', allowed_fallbacks: [hydrogen] },
      { model_id: hydrogen, certification_status: 'certified', capability_tier: 'deep', allowed_fallbacks: [] },
    ],
  };
  const poolState = createQuotaPoolState({
    config: { schema_version: '1', pools: [
      { pool_id: 'claude', models: [opus, sonnet] },
      { pool_id: 'gemini', models: [hydrogen] },
    ] },
  });
  const events = [];
  const diagnostics = [];
  const seenModels = [];
  const result = await runHost({
    prompt: 'Review.', cwd: '/tmp/trusted', routingMode: 'enforce',
    model: opus, fallbackModels: [sonnet, hydrogen], modelCatalog,
    ...attestedExecutable(), maxRetries: 1, retryDelayMs: 0,
    quotaPoolState: poolState,
    onAttemptEvent: event => events.push(event),
    onDiagnostic: line => diagnostics.push(line),
    spawn: (_command, args) => {
      const model = args[args.indexOf('--model') + 1];
      seenModels.push(model);
      if (model === opus) {
        return childFor('', {
          stderr: 'AGY_ERROR: {"status":"RESOURCE_EXHAUSTED","error_code":429,"code_kind":"http","retryable":true}\n',
          exitCode: 3,
        });
      }
      return childFor(JSON.stringify({ ...validReview, status: 'failed', coverage: 0, findings: [] }));
    },
  });

  assert.equal(result.status, 'failed');
  assert.deepEqual(seenModels, [opus, hydrogen]);
  assert.equal(events.find(event => event.model === sonnet)?.event, 'candidate_skipped');
  assert.equal(events.find(event => event.model === hydrogen && event.event === 'attempt_completed')?.result,
    'model_reported_failure');
  assert.ok(diagnostics.some(line => /category=rate_limited .*attempt=1/.test(line)));
  assert.ok(diagnostics.some(line => /stage=model_result reason=failed_status .*attempt=2/.test(line)));
  assert.equal(poolState.evaluate(hydrogen).blocked, false);
});

test('same-pool fallback to the primary model is skipped and a distinct pool responds', async () => {
  const { createQuotaPoolState } = await import('./review-quota-pools.mjs');
  const seen = [];
  const poolState = createQuotaPoolState({
    config: { schema_version: '1', pools: [
      { pool_id: 'alpha', models: ['cert-fallback-a', 'cert-disallowed'] },
      { pool_id: 'beta', models: ['cert-primary', 'cert-fallback-b'] },
    ] },
  });
  const catalog = { ...certifiedCatalog, models: certifiedCatalog.models.map(item => item.model_id === 'cert-fallback-a'
    ? { ...item, allowed_fallbacks: ['cert-disallowed', 'cert-fallback-b'] } : item) };
  const rateLimit = 'AGY_ERROR: {"status":"RESOURCE_EXHAUSTED","error_code":429,"code_kind":"http","retryable":true}\n';
  const result = await runHost({
    prompt: 'Review.', cwd: '/tmp/trusted', routingMode: 'enforce',
    model: 'cert-fallback-a', fallbackModels: ['cert-disallowed', 'cert-fallback-b'],
    modelCatalog: catalog, ...attestedExecutable(), maxRetries: 0,
    onAttemptEvent: () => {}, onDiagnostic: () => {},
    quotaPoolState: poolState,
    spawn: (_command, args) => {
      const model = args[args.indexOf('--model') + 1];
      seen.push(model);
      return model === 'cert-fallback-b' ? childFor(JSON.stringify(validReview))
        : childFor('', { stderr: rateLimit, exitCode: 3 });
    },
  });
  assert.equal(result.status, 'success');
  assert.deepEqual(seen, ['cert-fallback-a', 'cert-fallback-b']);
});

test('legacy off mode skips a same-pool fallback after a rate limit and keeps the exhaustion marker', async () => {
  const { createQuotaPoolState } = await import('./review-quota-pools.mjs');
  const seen = [];
  const poolState = createQuotaPoolState({
    config: { schema_version: '1', pools: [
      { pool_id: 'claude', models: ['legacy-opus', 'legacy-sonnet'] },
      { pool_id: 'gemini', models: ['legacy-gemini'] },
    ] },
  });
  const rateLimit = 'AGY_ERROR: {"status":"RESOURCE_EXHAUSTED","error_code":429,"code_kind":"http"}\n';
  const result = await runHost({
    prompt: 'Review.', cwd: '/tmp/trusted',
    env: { OCR_LLM_MODEL: 'legacy-opus', ANTIGRAVITY_FALLBACK_MODEL: 'legacy-sonnet' },
    maxRetries: 0, retryDelayMs: 0, onAttemptEvent: () => {}, onDiagnostic: () => {},
    quotaPoolState: poolState,
    spawn: (_command, args) => {
      const model = args[args.indexOf('--model') + 1];
      seen.push(model);
      return childFor('', { stderr: rateLimit, exitCode: 3 });
    },
  });
  assert.equal(result.status, 'failed');
  assert.equal(isRateLimitExhausted(result), true);
  assert.deepEqual(seen, ['legacy-opus']);
});

async function runAlphaPoolHost({ authorizeBeforeSpawn, spawn, onAttemptEvent = () => {}, runAttemptId }) {
  const { createQuotaPoolState } = await import('./review-quota-pools.mjs');
  const seen = [];
  const poolState = createQuotaPoolState({
    config: { schema_version: '1', pools: [{ pool_id: 'alpha', models: ['cert-primary', 'cert-fallback-a'] }] },
  });
  const result = await runHost({
    prompt: 'Review.', cwd: '/tmp/trusted', routingMode: 'enforce',
    model: 'cert-primary', fallbackModels: ['cert-fallback-a'],
    modelCatalog: certifiedCatalog, ...attestedExecutable(), maxRetries: 0,
    onAttemptEvent, ...(runAttemptId ? { runAttemptId } : {}), onDiagnostic: () => {},
    ...(authorizeBeforeSpawn ? { authorizeBeforeSpawn } : {}),
    quotaPoolState: poolState,
    spawn: (_command, args) => {
      const model = args[args.indexOf('--model') + 1];
      seen.push(model);
      return spawn(model);
    },
  });
  return { result, seen, poolState };
}

test('a model-specific failure does not suppress same-pool fallback candidates', async () => {
  const { result, seen, poolState } = await runAlphaPoolHost({
    spawn: model => model === 'cert-primary'
      ? childFor('', { stderr: 'AGY_ERROR: {"status":"UNAVAILABLE","error_code":503,"code_kind":"http"}\n', exitCode: 3 })
      : childFor(JSON.stringify(validReview)),
  });
  assert.equal(result.status, 'success');
  assert.deepEqual(seen, ['cert-primary', 'cert-fallback-a']);
  assert.equal(poolState.evaluate('cert-fallback-a').blocked, false);
});

test('Host quota evidence carries the Gate evaluation time into the Audit recorder', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ocr-host-quota-audit-'));
  const events = [];
  const recorder = createAttemptRecorder({
    runTemp: dir, mode: 'enforce', runAttempt: 1, catalog: certifiedCatalog,
  });
  try {
    await runAlphaPoolHost({
      onAttemptEvent: event => {
        events.push(event);
        recorder.onAttemptEvent(event);
      },
      runAttemptId: recorder.runAttemptId,
      spawn: model => model === 'cert-primary'
        ? childFor('', { stderr: 'AGY_ERROR: {"status":"RESOURCE_EXHAUSTED","error_code":429,"code_kind":"http"}\n', exitCode: 3 })
        : childFor(JSON.stringify(validReview)),
    });
    recorder.seal();
    const marked = events.find(event => event.event === 'attempt_completed' && event.quota?.kind === 'marked');
    const skipped = events.find(event => event.event === 'candidate_skipped');
    assert.ok(Number.isSafeInteger(marked?.quota?.evaluated_at_ms), JSON.stringify(events));
    assert.ok(Number.isSafeInteger(skipped?.quota?.evaluated_at_ms));
    assert.equal(marked.quota.expires_at_ms - marked.quota.evaluated_at_ms, marked.quota.expires_in_ms);
    assert.equal(skipped.quota.expires_at_ms - skipped.quota.evaluated_at_ms, skipped.quota.expires_in_ms);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('quota pool state does not alter authentication failure handling', async () => {
  const { result, seen, poolState } = await runAlphaPoolHost({
    spawn: () => childFor('', {
      stderr: 'AGY_ERROR: {"status":"UNAUTHENTICATED","error_code":401,"code_kind":"http"}\n',
      exitCode: 3,
    }),
  });
  assert.equal(result.status, 'failed');
  assert.deepEqual(seen, ['cert-primary']);
  assert.equal(poolState.evaluate('cert-primary').blocked, false);
  assert.equal(poolState.evaluate('cert-fallback-a').blocked, false);
});

test('quota pool state does not alter authorization denial handling', async () => {
  const { result, seen, poolState } = await runAlphaPoolHost({
    authorizeBeforeSpawn: () => false,
    spawn: () => childFor(JSON.stringify(validReview)),
  });
  assert.equal(result.status, 'failed');
  assert.equal(result.message, 'ROUTING_ACTIVATION_DENIED');
  assert.deepEqual(seen, []);
  assert.equal(poolState.evaluate('cert-primary').blocked, false);
});

async function runExpiredRecoveryProbe({
  fallbackModels = ['cert-fallback-a'],
  authorizeBeforeSpawn,
  executable = attestedExecutable(),
  readCliIdentity,
  spawn,
}) {
  const { createQuotaPoolState } = await import('./review-quota-pools.mjs');
  let clock = 1_000;
  const poolState = createQuotaPoolState({
    config: { schema_version: '1', pools: [{ pool_id: 'alpha', models: ['cert-primary', 'cert-fallback-a'] }] },
    ttlMs: 100,
    nowMs: () => clock,
  });
  poolState.observeRateLimited('cert-primary');
  clock += 101;

  const options = {
    prompt: 'Review.', cwd: '/tmp/trusted', routingMode: 'enforce',
    model: 'cert-primary', fallbackModels,
    modelCatalog: certifiedCatalog, ...executable, maxRetries: 0,
    onAttemptEvent: () => {},
    quotaPoolState: poolState,
    spawn,
  };
  if (authorizeBeforeSpawn) options.authorizeBeforeSpawn = authorizeBeforeSpawn;
  if (readCliIdentity) options.readCliIdentity = readCliIdentity;
  const result = await runHost(options);
  return { result, poolState };
}

function assertRecoveryProbeRefunded(poolState) {
  const retry = poolState.evaluate('cert-fallback-a');
  assert.equal(retry.blocked, false);
  assert.equal(retry.recoveryProbe, true);
}

test('an expired recovery probe is refunded when authorization fails before spawn', async () => {
  let spawnCount = 0;
  const { result, poolState } = await runExpiredRecoveryProbe({
    authorizeBeforeSpawn: () => false,
    spawn: () => { spawnCount += 1; return childFor(JSON.stringify(validReview)); },
  });

  assert.equal(result.message, 'ROUTING_ACTIVATION_DENIED');
  assert.equal(spawnCount, 0);
  assertRecoveryProbeRefunded(poolState);
});

test('an expired recovery probe is refunded when executable validation fails before spawn', async () => {
  const executable = attestedExecutable();
  let spawnCount = 0;
  const { result, poolState } = await runExpiredRecoveryProbe({
    executable,
    readCliIdentity: () => ({
      resolvedPath: '/different/agy',
      binarySha256: executable.executableIdentity.binarySha256,
    }),
    spawn: () => { spawnCount += 1; return childFor(JSON.stringify(validReview)); },
  });

  assert.equal(result.message, 'ROUTING_EXECUTABLE_NOT_ATTESTED');
  assert.equal(spawnCount, 0);
  assertRecoveryProbeRefunded(poolState);
});

test('an expired recovery probe is refunded when spawn fails synchronously before launch', async () => {
  const { result, poolState } = await runExpiredRecoveryProbe({
    spawn: () => { throw new Error('spawn failed'); },
  });

  assert.equal(result.status, 'failed');
  assertRecoveryProbeRefunded(poolState);
});

test('an expired recovery probe is refunded when spawn emits an async error before launch', async () => {
  const { result, poolState } = await runExpiredRecoveryProbe({
    fallbackModels: [],
    spawn: () => {
      const child = new EventEmitter();
      child.stdout = new EventEmitter();
      child.stderr = new EventEmitter();
      child.stdin = { write: () => {}, once: () => {}, end: () => {} };
      queueMicrotask(() => child.emit('error', new Error('spawn failed asynchronously')));
      return child;
    },
  });

  assert.equal(result.status, 'failed');
  assertRecoveryProbeRefunded(poolState);
});

test('an expired recovery probe stays consumed when the child errors after spawn', async () => {
  const { result, poolState } = await runExpiredRecoveryProbe({
    fallbackModels: [],
    spawn: () => {
      const child = new EventEmitter();
      child.stdout = new EventEmitter();
      child.stderr = new EventEmitter();
      child.stdin = { write: () => {}, once: () => {}, end: () => {} };
      queueMicrotask(() => {
        child.emit('spawn');
        child.emit('error', new Error('child error after spawn'));
      });
      return child;
    },
  });

  assert.equal(result.status, 'failed');
  const exhausted = poolState.evaluate('cert-fallback-a');
  assert.equal(exhausted.blocked, true);
  assert.equal(exhausted.reason, 'probes_exhausted');
  assert.equal(exhausted.recoveryProbe, false);
});

test('when every authorized candidate pool is exhausted the review fails without fabricated success', async () => {
  const { createQuotaPoolState } = await import('./review-quota-pools.mjs');
  const poolState = createQuotaPoolState({
    config: { schema_version: '1', pools: [
      { pool_id: 'claude', models: ['legacy-opus', 'legacy-sonnet'] },
      { pool_id: 'gemini', models: ['legacy-gemini'] },
    ] },
  });
  const rateLimit = 'AGY_ERROR: {"status":"RESOURCE_EXHAUSTED","error_code":429,"code_kind":"http"}\n';
  const spawns = [];
  const first = await runHost({
    prompt: 'Review.', cwd: '/tmp/trusted',
    env: { OCR_LLM_MODEL: 'legacy-opus', ANTIGRAVITY_FALLBACK_MODEL: 'legacy-sonnet' },
    maxRetries: 0, retryDelayMs: 0, onAttemptEvent: () => {}, onDiagnostic: () => {},
    quotaPoolState: poolState,
    spawn: (_command, args) => {
      spawns.push(args[args.indexOf('--model') + 1]);
      return childFor('', { stderr: rateLimit, exitCode: 3 });
    },
  });
  assert.equal(first.status, 'failed');
  assert.equal(isRateLimitExhausted(first), true);
  const second = await runHost({
    prompt: 'Review.', cwd: '/tmp/trusted',
    env: { OCR_LLM_MODEL: 'legacy-opus', ANTIGRAVITY_FALLBACK_MODEL: 'legacy-sonnet' },
    maxRetries: 0, retryDelayMs: 0, onAttemptEvent: () => {}, onDiagnostic: () => {},
    quotaPoolState: poolState,
    spawn: (_command, args) => {
      spawns.push(args[args.indexOf('--model') + 1]);
      return childFor('', { stderr: rateLimit, exitCode: 3 });
    },
  });
  assert.equal(second.status, 'failed');
  assert.equal(isRateLimitExhausted(second), true);
  // No model was spawned in the continuation: pool state suppressed every futile retry.
  assert.deepEqual(spawns, ['legacy-opus']);
});

test('a recovery probe after pool expiry counts as a real attempt and reruns bounded', async () => {
  const { createQuotaPoolState } = await import('./review-quota-pools.mjs');
  const seen = [];
  let clock = 1_000;
  const poolState = createQuotaPoolState({
    config: { schema_version: '1', pools: [
      { pool_id: 'claude', models: ['legacy-opus', 'legacy-sonnet'] },
      { pool_id: 'gemini', models: ['legacy-gemini'] },
    ] },
    ttlMs: 100_000,
    nowMs: () => clock,
  });
  const rateLimit = 'AGY_ERROR: {"status":"RESOURCE_EXHAUSTED","error_code":429,"code_kind":"http"}\n';
  const spawnOnce = (_command, args) => {
    const model = args[args.indexOf('--model') + 1];
    seen.push(model);
    return childFor('', { stderr: rateLimit, exitCode: 3 });
  };
  const first = await runHost({
    prompt: 'Review.', cwd: '/tmp/trusted',
    env: { OCR_LLM_MODEL: 'legacy-opus', ANTIGRAVITY_FALLBACK_MODEL: 'legacy-sonnet' },
    maxRetries: 0, retryDelayMs: 0, onAttemptEvent: () => {}, onDiagnostic: () => {},
    quotaPoolState: poolState, spawn: spawnOnce,
  });
  assert.equal(first.status, 'failed');
  clock += 200_000;
  const probe = await runHost({
    prompt: 'Review.', cwd: '/tmp/trusted',
    env: { OCR_LLM_MODEL: 'legacy-opus', ANTIGRAVITY_FALLBACK_MODEL: 'legacy-sonnet' },
    maxRetries: 0, retryDelayMs: 0, onAttemptEvent: () => {}, onDiagnostic: () => {},
    quotaPoolState: poolState, spawn: spawnOnce,
  });
  assert.equal(probe.status, 'failed');
  clock += 200_000;
  const afterProbe = await runHost({
    prompt: 'Review.', cwd: '/tmp/trusted',
    env: { OCR_LLM_MODEL: 'legacy-opus', ANTIGRAVITY_FALLBACK_MODEL: 'legacy-sonnet' },
    maxRetries: 0, retryDelayMs: 0, onAttemptEvent: () => {}, onDiagnostic: () => {},
    quotaPoolState: poolState, spawn: spawnOnce,
  });
  assert.equal(afterProbe.status, 'failed');
  // Probe budget of one: the pool is retried exactly once after expiry, then frozen.
  assert.deepEqual(seen, ['legacy-opus', 'legacy-opus']);
});

test('a failed recovery probe spawns once before trying a different quota pool', async () => {
  const { createQuotaPoolState } = await import('./review-quota-pools.mjs');
  let clock = 1_000;
  const poolState = createQuotaPoolState({
    config: { schema_version: '1', pools: [
      { pool_id: 'alpha', models: ['cert-primary', 'cert-fallback-a'] },
      { pool_id: 'beta', models: ['cert-fallback-b'] },
    ] },
    ttlMs: 1_000,
    nowMs: () => clock,
  });
  poolState.observeRateLimited('cert-primary');
  clock += 1_001;

  const seen = [];
  const result = await runHost({
    prompt: 'Review.', cwd: '/tmp/trusted', routingMode: 'enforce',
    model: 'cert-primary', fallbackModels: ['cert-fallback-a', 'cert-fallback-b'],
    modelCatalog: certifiedCatalog, ...attestedExecutable(), maxRetries: 2, retryDelayMs: 0,
    onAttemptEvent: () => {}, onDiagnostic: () => {},
    quotaPoolState: poolState,
    spawn: (_command, args) => {
      const model = args[args.indexOf('--model') + 1];
      seen.push(model);
      return model === 'cert-fallback-b'
        ? childFor(JSON.stringify(validReview))
        : childFor(JSON.stringify({ error: 'context canceled' }));
    },
  });

  assert.equal(result.status, 'success');
  assert.deepEqual(seen, ['cert-primary', 'cert-fallback-b']);
  assert.equal(poolState.evaluate('cert-fallback-a').blocked, true);
});

test('a validated transient failure does not restart a non-parallel recovery probe', async () => {
  const { createQuotaPoolState } = await import('./review-quota-pools.mjs');
  let clock = 1_000;
  const poolState = createQuotaPoolState({
    config: { schema_version: '1', pools: [
      { pool_id: 'alpha', models: ['cert-primary', 'cert-fallback-a'] },
      { pool_id: 'beta', models: ['cert-fallback-b'] },
    ] },
    ttlMs: 1_000,
    nowMs: () => clock,
  });
  poolState.observeRateLimited('cert-primary');
  clock += 1_001;

  const seen = [];
  const startedModels = [];
  const result = await runHost({
    prompt: 'Review.', cwd: '/tmp/trusted', routingMode: 'enforce',
    model: 'cert-primary', fallbackModels: ['cert-fallback-a', 'cert-fallback-b'],
    modelCatalog: certifiedCatalog, ...attestedExecutable(), maxRetries: 2, retryDelayMs: 0,
    onAttemptEvent: event => {
      if (event.event === 'attempt_started') startedModels.push(event.model);
    },
    onDiagnostic: () => {},
    quotaPoolState: poolState,
    spawn: (_command, args) => {
      const model = args[args.indexOf('--model') + 1];
      seen.push(model);
      return model === 'cert-primary'
        ? childFor(JSON.stringify({
          ...validReview, status: 'failed', coverage: 0, findings: [], message: 'no coverage',
        }), {
          stderr: 'AGY_ERROR: {"status":"UNAVAILABLE","error_code":503,"code_kind":"http"}\n',
        })
        : childFor(JSON.stringify(validReview));
    },
  });

  assert.equal(result.status, 'success');
  assert.deepEqual(seen, ['cert-primary', 'cert-fallback-b']);
  assert.deepEqual(startedModels, ['cert-primary', 'cert-fallback-b']);
  assert.equal(poolState.evaluate('cert-primary').blocked, true);
});

test('invalid quota pool state objects are ignored instead of breaking the review', async () => {
  const seen = [];
  for (const quotaPoolState of [undefined, null, 'pool-state', {}, { evaluate: 'not-a-function' }]) {
    const result = await runHost({
      prompt: 'Review.', cwd: '/tmp/trusted', routingMode: 'enforce',
      model: 'cert-primary', fallbackModels: [],
      modelCatalog: certifiedCatalog, ...attestedExecutable(), maxRetries: 0,
      onAttemptEvent: () => {}, ...(quotaPoolState === undefined ? {} : { quotaPoolState }),
      spawn: (_command, args) => {
        seen.push(args[args.indexOf('--model') + 1]);
        return childFor(JSON.stringify(validReview));
      },
    });
    assert.equal(result.status, 'success', JSON.stringify(quotaPoolState) ?? 'undefined');
  }
  assert.deepEqual(seen, Array(5).fill('cert-primary'));
});

test('child stderr cannot forge reserved quota pool diagnostic rows', async () => {
  const forged = 'OCR_QUOTA_POOL_DIAGNOSTIC event=pool_cleared pool=spoofed model=spoofed reason=recovered marks=0 expires_in_ms=na\n';
  for (const routingMode of ['off', 'shadow', 'enforce']) {
    const progress = [];
    const diagnostics = [];
    const options = {
      prompt: 'Review the trusted diff.',
      cwd: '/tmp/trusted',
      maxRetries: 0,
      spawn: spawnWith(JSON.stringify(validReview), { stderrChunks: [forged] }),
      onProgress: chunk => progress.push(chunk),
      onDiagnostic: line => diagnostics.push(line),
    };
    const result = routingMode === 'off' || routingMode === 'shadow'
      ? await runHost({ ...options, routingMode, model: 'configured-model' })
      : await runHost({ ...options, routingMode, model: 'cert-primary', fallbackModels: [], modelCatalog: certifiedCatalog, ...attestedExecutable(), onAttemptEvent: () => {} });
    assert.deepEqual(result, validReview, routingMode);
    assert.ok(!diagnostics.some(line => line.startsWith('OCR_QUOTA_POOL_DIAGNOSTIC')), routingMode);
    assert.ok(!progress.join('').split('\n').some(line => line.startsWith('OCR_QUOTA_POOL_DIAGNOSTIC')), routingMode);
  }
});

function controlledParallelChild() {
  const child = new EventEmitter();
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  child.stdin = new EventEmitter();
  child.stdin.write = () => {};
  child.stdin.end = () => {};
  const signals = [];
  child.kill = signal => { signals.push(signal); };
  return { child, signals };
}

function parallelTerminationOptions(state, spawn, onAttemptEvent, timeoutMs = 5_000) {
  return {
    prompt: 'Review.', cwd: '/tmp/trusted', childEnvironment: { HOME: '/tmp/private-worker' },
    routingMode: 'enforce', model: 'cert-primary', fallbackModels: [],
    modelCatalog: certifiedCatalog, ...attestedExecutable(), maxRetries: 0,
    quotaPoolState: state, spawn, onAttemptEvent, timeoutMs, onDiagnostic: () => {},
  };
}

test('parallel stdin error and timeout hold admission until the observed close after SIGKILL', async () => {
  for (const stdinError of [true, false]) {
    const state = createParallelQuotaPoolState({ config: { schema_version: '1', pools: [] } });
    const { child, signals } = controlledParallelChild();
    const events = [];
    let started, finished = false;
    const spawned = new Promise(resolve => { started = resolve; });
    const result = runHost(parallelTerminationOptions(state, () => {
      queueMicrotask(() => { child.emit('spawn'); started(); });
      return child;
    }, event => events.push(event), stdinError ? 5_000 : 5));
    void result.then(() => { finished = true; });
    await spawned;
    let admitted = false;
    const next = state.acquire('cert-primary', undefined, () => { admitted = true; });
    if (stdinError) child.stdin.emit('error', new Error('EPIPE'));
    // Wait on observed signal, not a presumed exact timer duration.
    const deadline = Date.now() + 500;
    while (!signals.includes('SIGKILL') && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 1));
    assert.deepEqual(signals, ['SIGTERM', 'SIGKILL']);
    assert.equal(finished, false);
    assert.equal(admitted, false);
    assert.equal(events.some(event => event.event === 'attempt_completed'), false);
    child.emit('close', null, 'SIGKILL');
    assert.equal((await result).status, 'failed');
    const gate = await next;
    assert.equal(admitted, true);
    state.release('cert-primary', gate);
    assert.equal(state.isHalted(), false);
    assert.equal(events.filter(event => event.event === 'attempt_completed').length, 1);
  }
});

test('missing parallel close halts all admission without releasing the unresolved process slot', async () => {
  const state = createParallelQuotaPoolState({ config: { schema_version: '1', pools: [] } });
  const { child, signals } = controlledParallelChild();
  const events = [];
  let started, spawns = 0;
  const spawned = new Promise(resolve => { started = resolve; });
  let releases = 0;
  const tracked = { ...state, release(...args) { releases++; return state.release(...args); } };
  const result = runHost(parallelTerminationOptions(tracked, () => {
    spawns++;
    queueMicrotask(() => { child.emit('spawn'); started(); });
    return child;
  }, event => events.push(event), 5));
  await spawned;
  const waiting = state.acquire('cert-primary', undefined, () => assert.fail('halted admission'));
  assert.equal((await result).message, 'AUDIT_INCOMPLETE');
  assert.equal(await waiting, null);
  assert.equal(await state.acquire('cert-fallback-a', undefined, () => assert.fail('halted admission')), null);
  assert.equal(state.isHalted(), true);
  assert.equal(releases, 0);
  assert.equal(spawns, 1);
  assert.deepEqual(signals, ['SIGTERM', 'SIGKILL']);
  assert.equal(events.some(event => event.event === 'attempt_completed'), false);
  child.emit('close', null, 'SIGKILL');
  assert.equal(releases, 0);
});
