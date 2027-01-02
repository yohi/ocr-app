import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

const runner = new URL('./ocr-native-benchmark.mjs', import.meta.url);
const account = 'a'.repeat(32);
const token = 'synthetic-run-token-never-send';
const gateway = 'ocr-app-byok-poc';
const fixtureIds = ['synthetic-authorization-regression-v1', 'synthetic-normal-control-v1'];
const path = 'src/admin/authorize.js';
const nativeBinary = process.env.OCR_PINNED_BINARY_FOR_TEST;

const cli = args => spawnSync(process.execPath, [fileURLToPath(runner), ...args], {
  env: { PATH: process.env.PATH }, encoding: 'utf8', timeout: 10_000,
});

test('live CLI defaults to help and rejects non-terminal runs and arbitrary inputs', () => {
  const help = cli([]);
  assert.equal(help.status, 0, help.stderr);
  assert.match(help.stdout, /--run/);
  assert.match(cli(['--run']).stderr, /BENCHMARK_TERMINAL_REQUIRED/);
  for (const input of ['--model=gemini', '--fixture=08-related-test-contract.json', '--repo=.']) {
    const rejected = cli(['--run', input]);
    assert.equal(rejected.status, 1);
    assert.match(rejected.stderr, /BENCHMARK_ARGUMENTS_INVALID/);
  }
});

function response({ status = 200, calls = [] } = {}) {
  return Response.json({
    model: 'glm-5.3-flash',
    usage: { prompt_tokens: 5, completion_tokens: 2 },
    choices: [{
      finish_reason: calls.length > 0 ? 'tool_calls' : 'stop',
      message: { role: 'assistant', content: '', tool_calls: calls },
    }],
  }, { status });
}

function call(name, args = {}) {
  return { id: `call_${name}`, type: 'function', function: { name, arguments: JSON.stringify(args) } };
}

// The genuine forwarder and fixture repositories remain in use; stand in for
// OCR's process and Cloudflare's HTTP response.
function fakeOcr({
  requests = 2, model = 'glm-5.3-flash', toolResultId = '',
  authorizationFindings = [{ start_line: 3, severity: 'critical', content: 'Synthetic finding with a private marker' }],
  controlFindings = [],
} = {}) {
  const script = `
    import fs from 'node:fs';
    const [repo, base, head, file, preview, home, count, model, toolResultId, findings] = process.argv.slice(1);
    if (fs.existsSync(repo + '/.github') || fs.existsSync(repo + '/git-snapshots.manifest')) process.exit(2);
    if (preview === 'true') {
      console.log(JSON.stringify({ files: [{ path: file, will_review: true }] }));
    } else {
      const provider = JSON.parse(fs.readFileSync(home + '/config.json')).custom_providers['ocr-app-gateway'];
      if (provider.max_retries !== 0) process.exit(3);
      let prior = [];
      for (let i = 0; i < Number(count); i++) {
        const reply = await fetch(provider.url + '/chat/completions', {
          method: 'POST',
          headers: { authorization: 'Bearer ' + provider.api_key, 'content-type': 'application/json' },
          body: JSON.stringify({ model, messages: [{ role: 'user', content: 'synthetic' },
            ...prior.map(call => ({ role: 'tool', tool_call_id: toolResultId || call.id, content: 'done' }))],
            tools: ['code_comment', 'task_done', 'file_read'].map(name => ({ type: 'function', function: { name } })) }),
        });
        if (reply.ok) prior = (await reply.json()).choices[0].message.tool_calls;
      }
      const files = [{ path: file }];
      console.log(JSON.stringify({ status: 'complete', manifest: { terminal_state: 'complete',
        input: { resolved_base: base, resolved_head: head }, execution: { ocr_version: 'v1.15.2',
        provider: 'ocr-app-gateway', model: provider.model }, coverage: { selected: files, completed: files } },
        comments: JSON.parse(findings).map(finding => ({ ...finding, path: file })) }));
    }`;
  return (_binary, args, options) => {
    const param = name => args[args.indexOf(name) + 1];
    const repo = param('--repo');
    assert.ok(realpathSync(repo).includes('/ocr-native-benchmark-'));
    assert.ok(!repo.startsWith(`${process.cwd()}/`));
    assert.ok(realpathSync(param('--rule')).includes('/ocr-native-benchmark-'));
    assert.equal(options.env.OCR_POC_CF_AIG_TOKEN, undefined);
    assert.equal(options.env.GH_TOKEN, undefined);
    const authorization = existsSync(`${repo}/${path}`);
    return spawn(process.execPath, ['--input-type=module', '-e', script, repo, param('--from'), param('--to'),
      authorization ? path : 'src/format.js', String(args.includes('--preview')),
      options.cwd, String(requests), model, toolResultId,
      JSON.stringify(authorization ? authorizationFindings : controlFindings)], options);
  };
}

async function evaluate(options = {}) {
  const { runNativeBenchmark } = await import(runner);
  const sends = [];
  const questions = [];
  const env = {
    PATH: process.env.PATH, HOME: process.env.HOME,
    OCR_POC_CF_AIG_ACCOUNT_ID: account, OCR_POC_CF_AIG_GATEWAY_ID: gateway,
    OCR_POC_CF_AIG_TOKEN: token, GH_TOKEN: 'no-repository-credential',
    ...options.env,
  };
  const result = await runNativeBenchmark({
    ...options, env, terminal: options.terminal ?? true,
    ask: async prompt => {
      questions.push(prompt);
      return options.answers?.shift() ?? (questions.length === 1 ? 'RUN' : '');
    },
    resolveBinary: () => nativeBinary ?? process.execPath,
    spawn: options.sandbox ? undefined : (options.spawn ?? fakeOcr()),
    fetchImpl: async (url, init) => {
      sends.push({ url, init });
      return options.reply?.(sends.length) ?? response({
        calls: [call(sends.length % 2 ? 'code_comment' : 'task_done')],
      });
    },
  });
  return { result, sends, questions, env };
}

test('owner evaluation sends only the two fixed fixtures in order and reports technical results without grading unconfirmed truth', async () => {
  const { result, sends, env } = await evaluate({ spawn: fakeOcr({ requests: 12 }) });
  assert.deepEqual(result.runs.map(run => run.fixtureId), fixtureIds);
  assert.deepEqual(result.runs.map(run => run.status), ['success', 'success']);
  assert.equal(result.ocrInvocations, 2);
  assert.equal(result.providerRequests, 24);
  assert.equal(sends.length, 24);
  assert.equal(result.runs[0].toolResultObserved, true);
  assert.equal(result.runs[0].evaluationStatus, 'passed');
  assert.equal(result.runs[0].inputTokens, 60);
  assert.equal(result.runs[0].scopeValid, true);
  assert.deepEqual(result.runs[0].findingLocations, [{ path, line: 3, severity: 'critical' }]);
  assert.equal(result.score.scoredRuns, 0);
  assert.equal(result.score.tp, null);
  assert.equal(env.OCR_POC_CF_AIG_TOKEN, undefined);
  assert.doesNotMatch(JSON.stringify(result), /synthetic-run-token|private marker/);
  for (const { url, init } of sends) {
    assert.equal(url, `https://gateway.ai.cloudflare.com/v1/${account}/${gateway}/custom-ollama-cloud/chat/completions`);
    assert.equal(init.headers['cf-aig-no-wholesale'], 'true');
    assert.equal(init.headers['cf-aig-collect-log'], 'false');
    assert.equal(init.headers['cf-aig-collect-log-payload'], 'false');
    assert.equal(init.headers['cf-aig-skip-cache'], 'true');
    assert.equal(init.headers['cf-aig-max-attempts'], '1');
    const body = JSON.parse(init.body);
    assert.equal(body.model, 'glm-5.3-flash');
    assert.deepEqual(body.tools.map(tool => tool.function.name), ['code_comment', 'task_done']);
    assert.doesNotMatch(init.body, /AUTH-001|ownerNotes|no-repository-credential|synthetic-run-token/);
  }
});

test('a tool call without its matching result leaves 07 unscored while terminal-only 06 can score', async () => {
  for (const requests of [1, 2]) {
    const { result, questions } = await evaluate({
      spawn: fakeOcr({ requests, toolResultId: 'unrelated-tool-call',
        controlFindings: [{ start_line: 2, severity: 'low', content: 'Synthetic control finding' }] }),
      reply: index => response({ calls: [call(index === 1 ? 'code_comment' : 'task_done')] }),
      answers: ['RUN', 'yes', 'fp'],
    });
    const [authorization, control] = result.runs;
    assert.equal(authorization.status, 'success');
    assert.equal(authorization.toolCalls, requests);
    assert.equal(authorization.toolResultObserved, false);
    assert.equal(authorization.evaluationStatus, 'incomplete');
    assert.equal(authorization.evaluationReason, 'tool_result_not_observed');
    assert.equal(control.status, 'success');
    assert.equal(control.toolCalls, requests);
    assert.equal(control.toolResultObserved, false);
    assert.equal(control.evaluationStatus, 'passed');
    assert.equal(questions.length, 3);
    assert.ok(!questions.some(question => question.includes('AUTH-001')));
    assert.equal(result.score.scoredRuns, 1);
    assert.equal(result.score.fp, 1);
  }
});

test('an attempted thirteenth send or the first 429 ends the session without a second review', async () => {
  for (const [reply, sent, status] of [
    [() => response(), 12, 'request_limit'],
    [() => response({ status: 429 }), 1, 'http_429'],
    [() => { throw new Error(token); }, 1, 'transport'],
  ]) {
    const { result, sends } = await evaluate({ spawn: fakeOcr({ requests: 15 }), reply });
    assert.equal(result.ocrInvocations, 1);
    assert.equal(sends.length, sent);
    assert.equal(result.providerRequests, sent);
    assert.equal(result.runs[0].reason, status);
    assert.equal(result.runs[0].modelCalls, sent);
    assert.deepEqual(result.runs[0].actualAttemptedModelIds, ['ollama-cloud/glm-5.3-flash']);
    assert.equal(result.runs[1].status, 'unexecuted');
    assert.deepEqual(result.runs[1].actualAttemptedModelIds, []);
    assert.doesNotMatch(JSON.stringify(result), new RegExp(token));
  }
});

test('an expired session blocks sends even after OCR has started', async () => {
  let time = 0;
  const { result, sends } = await evaluate({
    now: () => time,
    reply: () => {
      time = 600_001;
      return response({ calls: [call('task_done')] });
    },
  });
  assert.equal(sends.length, 1);
  assert.equal(result.runs[0].reason, 'session_expired');
  assert.equal(result.runs[1].status, 'unexecuted');
});

test('expired admission never spawns OCR, and the per-review deadline stops further sends', async () => {
  let ticks = 0;
  const expired = await evaluate({ now: () => ticks++ === 0 ? 0 : 600_000,
    spawn: () => assert.fail('must not spawn') });
  assert.equal(expired.result.ocrInvocations, 0);
  assert.equal(expired.sends.length, 0);
  assert.ok(expired.result.runs.every(run => run.status === 'unexecuted'));

  let time = 0;
  const timedOut = await evaluate({ now: () => time, reply: () => {
    time = 240_000;
    return response({ calls: [call('task_done')] });
  } });
  assert.equal(timedOut.sends.length, 1);
  assert.equal(timedOut.result.runs[0].reason, 'timeout');
  assert.equal(timedOut.result.runs[1].status, 'unexecuted');
});

test('a non-PoC gateway or unattended launch is denied before a process starts', async () => {
  for (const [options, code] of [
    [{ env: { OCR_POC_CF_AIG_GATEWAY_ID: 'production' } }, 'BENCHMARK_GATEWAY_INVALID'],
    [{ terminal: false }, 'BENCHMARK_TERMINAL_REQUIRED'],
    [{ env: { GITHUB_ACTIONS: 'true' } }, 'BENCHMARK_TERMINAL_REQUIRED'],
    [{ answers: ['no'] }, 'BENCHMARK_OWNER_DECLINED'],
  ]) {
    await assert.rejects(evaluate({ ...options, spawn: () => assert.fail('must not spawn') }), { message: code });
  }
});

test('a request for a different model cannot reach the gateway', async () => {
  const { result, sends } = await evaluate({ spawn: fakeOcr({ model: 'gemini' }) });
  assert.equal(sends.length, 0);
  assert.equal(result.runs[0].reason, 'unexpected_request');
  assert.equal(result.runs[0].modelCalls, 0);
  assert.deepEqual(result.runs[0].actualAttemptedModelIds, []);
  assert.equal(result.runs[1].status, 'unexecuted');
});

test('an Owner-confirmed false positive with long evidence remains scorable', async () => {
  const { result } = await evaluate({
    spawn: fakeOcr({
      controlFindings: [{ start_line: 2, severity: 'low', content: 'x'.repeat(513) }],
    }),
    answers: ['RUN', '', 'yes', 'fp'],
  });
  assert.deepEqual(result.runs[1].findingDecisions, [
    { findingIndex: 1, path: 'src/format.js', line: 2, severity: 'low', adjudication: 'false_positive' },
  ]);
  assert.equal(result.score.scoredRuns, 1);
  assert.equal(result.score.fp, 1);
});

test('an out-of-diff finding fails validation before it can be scored', async () => {
  const { result } = await evaluate({ spawn: fakeOcr({
    authorizationFindings: [{ start_line: 1, severity: 'critical', content: 'Outside the changed lines' }],
  }) });
  assert.equal(result.runs[0].reason, 'finding_out_of_scope');
  assert.equal(result.runs[0].schemaValid, true);
  assert.equal(result.runs[0].scopeValid, false);
  assert.equal(result.runs[1].status, 'unexecuted');
  assert.equal(result.score.scoredRuns, 0);
});

test('operator confirmation and adjudication reuse the scorer without changing fixture truth', async () => {
  const truth = new URL('../../../fixtures/ocr-codegraph-benchmark/07-authorization-regression.json', import.meta.url);
  const before = readFileSync(truth, 'utf8');
  const { result, questions } = await evaluate({ answers: ['RUN', 'yes', 'tp', 'yes'] });
  assert.equal(result.score.scoredRuns, 2);
  assert.equal(result.score.tp, 1);
  assert.equal(result.score.fp, 0);
  assert.equal(result.score.fn, 0);
  assert.match(questions[2], /Synthetic finding/);
  assert.deepEqual(result.runs[0].findingDecisions, [
    { findingIndex: 1, path, line: 3, severity: 'critical', adjudication: 'true_positive', truthFindingId: 'AUTH-001' },
  ]);
  assert.doesNotMatch(JSON.stringify(result.runs[0].findingDecisions), /private marker/);
  assert.equal(readFileSync(truth, 'utf8'), before);
});

test('TP input cannot bind AUTH-001 to a different finding or an ambiguous candidate', async () => {
  for (const severities of [['medium'], ['medium', 'critical'], ['critical', 'critical']]) {
    const { result } = await evaluate({
      spawn: fakeOcr({ authorizationFindings: severities.map(severity => ({
        start_line: 3, severity, content: 'Synthetic finding with a private marker',
      })) }),
      answers: ['RUN', 'yes', ...severities.map(() => 'tp'), 'yes'],
    });
    assert.equal(result.score.scoredRuns, 1);
    assert.equal(result.score.tp, 0);
    assert.equal(result.score.fn, 0);
    const [first, second] = result.runs[0].findingDecisions;
    assert.equal(first.adjudication, 'unresolved');
    assert.equal(first.truthFindingId, undefined);
    if (!second) continue;
    if (severities[0] === 'medium') {
      assert.equal(second.adjudication, 'true_positive');
      assert.equal(second.truthFindingId, 'AUTH-001');
    } else {
      assert.equal(second.adjudication, 'unresolved');
      assert.equal(second.truthFindingId, undefined);
    }
  }
});

test('pinned Native binary runs the real sandbox for both fixtures with no real provider', {
  skip: !nativeBinary || !existsSync('/usr/bin/bwrap'),
}, async () => {
  assert.equal(createHash('sha256').update(readFileSync(nativeBinary)).digest('hex'),
    '298a7fde6d3f9b9fe16f0fd29e280f2cfb1e1386a9fae2956a7ae3020dce4e2a');
  const fixture = new URL('../../../fixtures/ocr-codegraph-benchmark/07-authorization-regression.json', import.meta.url);
  const changedLine = JSON.parse(readFileSync(fixture, 'utf8')).sources.head[path].split('\n')[2].trim();
  const { result, sends } = await evaluate({
    sandbox: true,
    reply: index => response({ calls: [index === 1
      ? call('code_comment', { path, comments: [{ content: 'Authorization check uses untrusted input',
        existing_code: changedLine, suggestion_code: '', severity: 'critical', category: 'bug' }] })
      : call('task_done')] }),
  });
  assert.deepEqual(result.runs.map(({ status, reason }) => [status, reason]), [['success', null], ['success', null]]);
  assert.deepEqual(result.runs[0].findingLocations, [{ path, line: 3, severity: 'critical' }]);
  assert.equal(result.runs[0].toolResultObserved, true);
  assert.equal(result.runs[0].evaluationStatus, 'passed');
  assert.equal(result.runs[1].toolCalls, 1);
  assert.equal(result.runs[1].toolResultObserved, false);
  assert.equal(result.runs[1].evaluationStatus, 'passed');
  assert.equal(sends.length, 3);
  for (const { init } of sends) {
    assert.doesNotMatch(init.body, /AUTH-001|ownerNotes|no-repository-credential|synthetic-run-token/);
    assert.ok(JSON.parse(init.body).tools.every(tool =>
      ['task_done', 'code_comment', 'submit_review_groups'].includes(tool.function.name)));
  }
});
