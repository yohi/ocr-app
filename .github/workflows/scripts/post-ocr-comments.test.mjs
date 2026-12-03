import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';
import fs from 'node:fs/promises';
import { readFileSync } from 'node:fs';
import https from 'node:https';
import os from 'node:os';
import path from 'node:path';
import { afterEach, mock, test } from 'node:test';

import { run } from './post-ocr-comments.mjs';
import { reviewModelCatalogSha256 } from './review-model-catalog-source.mjs';

const temporaryDirectories = [];
const catalogFixture = JSON.parse(readFileSync(new URL('../config/review-model-catalog.json', import.meta.url), 'utf8'));

function catalogWithModel(modelId) {
  const catalog = structuredClone(catalogFixture);
  const certified = catalog.models.find(entry => entry.certification_status === 'certified');
  catalog.models.push({ ...certified, model_id: modelId,
    certification_reference: `sha256:${'e'.repeat(64)}`, allowed_fallbacks: [] });
  return {
    OCR_REVIEW_MODEL_CATALOG_JSON: JSON.stringify(catalog),
    OCR_REVIEW_MODEL_CATALOG_SHA256: reviewModelCatalogSha256(catalog),
  };
}

async function createResultFile(content) {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'post-ocr-comments-'));
  temporaryDirectories.push(directory);
  const resultPath = path.join(directory, 'result.json');
  await fs.writeFile(resultPath, JSON.stringify(content), 'utf8');
  return resultPath;
}

function installHttpsMock(outcomes, existingReviewComments = [], onRequest) {
  const requests = [];

  mock.method(https, 'request', (options, callback) => {
    const request = new EventEmitter();
    let requestBody = '';

    request.write = (chunk) => {
      requestBody += chunk;
    };
    request.end = () => {
      const isReviewCommentLookup = options.method === 'GET' &&
        /\/pulls\/\d+\/comments\?per_page=/.test(options.path);
      const isReviewThreadLookup = options.method === 'POST' && options.path === '/graphql';
      const outcome = isReviewCommentLookup
        ? { data: existingReviewComments, status: 200 }
        : isReviewThreadLookup
          ? {
            data: {
              data: {
                node: {
                  reviewThreads: {
                    nodes: existingReviewComments.length > 0
                      ? [{
                        isResolved: false,
                        comments: {
                          nodes: existingReviewComments.map(comment => ({
                            author: comment.user,
                            body: comment.body,
                            line: comment.line,
                            outdated: false,
                            path: comment.path,
                          })),
                        },
                      }]
                      : [],
                    pageInfo: { hasNextPage: false, endCursor: null },
                  },
                },
              },
            },
            status: 200,
          }
          : outcomes.shift();
      assert.ok(outcome, 'received an unexpected GitHub API request');
      onRequest?.({ method: options.method, path: options.path });
      if (!options.path.includes('/comments?per_page=') && !isReviewThreadLookup) {
        requests.push({
          body: requestBody ? JSON.parse(requestBody) : undefined,
          method: options.method,
          path: options.path,
        });
      }

      queueMicrotask(() => {
        if (outcome.error) {
          request.emit('error', outcome.error);
          return;
        }

        const response = new EventEmitter();
        response.statusCode = outcome.status;
        callback(response);
        if (outcome.data !== undefined) {
          response.emit('data', JSON.stringify(outcome.data));
        }
        response.emit('end');
      });
    };
    request.destroy = (error) => request.emit('error', error);

    return request;
  });

  return requests;
}

function validComment(body = 'Review this line') {
  return { body, line: 1, path: 'src/example.js' };
}

function reviewSetup(outcomes, summaryOutcome = { data: {}, status: 201 }) {
  return [
    { data: { head: { sha: 'head-sha' }, node_id: 'PR_node_id' }, status: 200 },
    {
      data: [{ filename: 'src/example.js', patch: '@@ -1 +1 @@\n+updated line' }],
      status: 200,
    },
    ...outcomes,
    { data: [], status: 200 },
    summaryOutcome,
  ];
}

async function runWith(comments, outcomes) {
  return runWithResult({ comments }, outcomes);
}

afterEach(async () => {
  mock.restoreAll();
  await Promise.all(temporaryDirectories.splice(0).map((directory) => fs.rm(directory, { force: true, recursive: true })));
});

test('posts a Summary issue comment when the comments array is empty', async () => {
  // Given
  const outcomes = [
    { data: [], status: 200 },
    { data: [], status: 200 },
    { data: {}, status: 201 },
  ];

  // When
  const { exitCode, requests } = await runWithResult(
    { comments: [], summary: { elapsed: '1s' } },
    outcomes,
  );

  // Then
  assert.equal(exitCode, 0);
  assert.equal(requests.length, 2);
  assert.equal(requests[1].method, 'POST');
  assert.equal(requests[1].path, '/repos/owner/repo/issues/123/comments');
  assert.match(requests[1].body.body, /0 件のコメント \/ 0 ファイル \/ 所要時間: 1s/);
});

test('posts an informative Summary when the review has no findings', async () => {
  const outcomes = [
    { data: [{ filename: 'src/example.js', patch: '@@ -1 +1 @@\n+updated line' }], status: 200 },
    { data: [], status: 200 },
    { data: {}, status: 201 },
  ];

  const { exitCode, requests } = await runWithResult(
    { comments: [], coverage: 0.8, summary: { elapsed: '1s' } },
    outcomes,
  );

  assert.equal(exitCode, 0);
  const body = requests.at(-1).body.body;
  assert.match(body, /レビュー結果: 指摘なし/);
  assert.match(body, /レビュー対象: 1 ファイル/);
  assert.match(body, /カバレッジ: 80%/);
  assert.match(body, /所要時間: 1s/);
  assert.match(body, /`src\/example\.js`/);
});

test('reports zero changed files without inventing file details', async () => {
  const { exitCode, requests } = await runWithResult(
    { comments: [], coverage: 0, summary: {} },
    [{ data: [], status: 200 }, { data: [], status: 200 }, { data: {}, status: 201 }],
  );

  assert.equal(exitCode, 0);
  assert.match(requests.at(-1).body.body, /レビュー対象: 0 ファイル/);
  assert.doesNotMatch(requests.at(-1).body.body, /変更ファイル/);
});

test('warns and returns zero when every comment is invalid', async () => {
  // Given
  const warn = mock.method(console, 'warn', () => {});

  // When
  const { exitCode, requests } = await runWith([null, { path: 'src/example.js' }], []);

  // Then
  assert.equal(exitCode, 0);
  assert.equal(requests.length, 0);
  assert.equal(warn.mock.calls.length, 2);
});

test('posts only valid comments when the result contains invalid and valid elements', async () => {
  // Given
  const warn = mock.method(console, 'warn', () => {});

  // When
  const { exitCode, requests } = await runWith(
    [null, validComment()],
    reviewSetup([{ data: {}, status: 200 }]),
  );

  // Then
  assert.equal(exitCode, 0);
  assert.equal(warn.mock.calls.length, 1);
  assert.equal(requests.length, 4);
  assert.equal(requests[2].body.comments.length, 1);
});

test('posts a batch review when GitHub accepts the review request', async () => {
  // Given
  // When
  const { exitCode, requests } = await runWith(
    [validComment('Inspect this')],
    reviewSetup([{ data: {}, status: 201 }]),
  );

  // Then
  assert.equal(exitCode, 0);
  assert.equal(requests.length, 4);
  assert.equal(requests[2].method, 'POST');
  assert.equal(requests[2].path, '/repos/owner/repo/pulls/123/reviews');
  assert.deepEqual(requests[2].body, {
    body: '',
    comments: [{
      body: '```\nInspect this\n```\n\n---\n*Posted by OpenCodeReview*',
      line: 1,
      path: 'src/example.js',
      side: 'RIGHT',
    }],
    commit_id: 'head-sha',
    event: 'COMMENT',
  });
});

test('posts findings for a changed Markdown file through the normal review path', async () => {
  // Given
  const result = {
    findings: [{ body: 'Document the new workflow contract', line: 8, path: 'README.md' }],
  };
  const outcomes = [
    { data: { head: { sha: 'head-sha' } }, status: 200 },
    {
      data: [{ filename: 'README.md', patch: '@@ -8 +8 @@\n+updated documentation' }],
      status: 200,
    },
    { data: {}, status: 201 },
    { data: [], status: 200 },
    { data: {}, status: 201 },
  ];

  // When
  const { exitCode, requests } = await runWithResult(result, outcomes);

  // Then
  assert.equal(exitCode, 0);
  assert.equal(requests[2].path, '/repos/owner/repo/pulls/123/reviews');
  assert.deepEqual(requests[2].body.comments[0], {
    body: '```\nDocument the new workflow contract\n```\n\n---\n*Posted by OpenCodeReview*',
    line: 8,
    path: 'README.md',
    side: 'RIGHT',
  });
});

test('falls back to individual comments when GitHub rejects the batch review', async () => {
  // Given
  // When
  const { exitCode, requests } = await runWith(
    [validComment('First'), validComment('Second')],
    reviewSetup([
      { data: { message: 'Validation Failed' }, status: 422 },
      { data: {}, status: 201 },
      { data: {}, status: 201 },
    ]),
  );

  // Then
  assert.equal(exitCode, 0);
  assert.equal(requests.length, 6);
  assert.equal(requests[3].path, '/repos/owner/repo/pulls/123/comments');
  assert.deepEqual(requests[3].body, {
    body: '```\nFirst\n```\n\n---\n*Posted by OpenCodeReview*',
    commit_id: 'head-sha',
    line: 1,
    path: 'src/example.js',
    side: 'RIGHT',
  });
  assert.deepEqual(requests[4].body, {
    body: '```\nSecond\n```\n\n---\n*Posted by OpenCodeReview*',
    commit_id: 'head-sha',
    line: 1,
    path: 'src/example.js',
    side: 'RIGHT',
  });
});

test('continues individual posting and returns one when an individual request fails', async () => {
  // Given
  // When
  const { exitCode, requests } = await runWith(
    [validComment('First'), validComment('Second')],
    reviewSetup([
      { data: {}, status: 422 },
      { data: { message: 'unprocessable' }, status: 422 },
      { data: {}, status: 201 },
    ]),
  );

  // Then
  assert.equal(exitCode, 1);
  assert.equal(requests.length, 5);
  assert.equal(requests[4].body.body, '```\nSecond\n```\n\n---\n*Posted by OpenCodeReview*');
});

test('propagates a batch transport error without an individual fallback', async () => {
  // Given
  const transportError = new Error('network unavailable');
  const resultPath = await createResultFile({ comments: [validComment()] });
  const requests = installHttpsMock(
    reviewSetup([{ error: transportError }]),
  );

  // When
  const result = run({
    args: ['--repo', 'owner/repo', '--pr', '123', '--result', resultPath],
    token: 'test-token',
  });

  // Then
  await assert.rejects(result, transportError);
  assert.equal(requests.length, 3);
});

test('normalizes OCR-format comments (content, end_line) to body and line', async () => {
  // Given
  // When
  const { exitCode, requests } = await runWith(
    [{ path: 'src/example.js', content: 'OCR comment', end_line: 1 }],
    reviewSetup([{ data: {}, status: 201 }]),
  );

  // Then
  assert.equal(exitCode, 0);
  assert.equal(requests[2].body.comments.length, 1);
  assert.equal(requests[2].body.comments[0].body, '```\nOCR comment\n```\n\n---\n*Posted by OpenCodeReview*');
  assert.equal(requests[2].body.comments[0].line, 1);
});

test('prefers body/line over content/end_line when both are present', async () => {
  // Given
  // When
  const { exitCode, requests } = await runWith(
    [{ path: 'src/example.js', body: 'Preferred', line: 1, content: 'Ignored', end_line: 99 }],
    reviewSetup([{ data: {}, status: 201 }]),
  );

  // Then
  assert.equal(exitCode, 0);
    assert.equal(requests[2].body.comments[0].body, '```\nPreferred\n```\n\n---\n*Posted by OpenCodeReview*');
    assert.equal(requests[2].body.comments[0].line, 1);
});

test('falls back to start_line when end_line is missing in OCR format', async () => {
  // Given
  // When
  const { exitCode, requests } = await runWith(
    [{ path: 'src/example.js', content: 'Start only', start_line: 1 }],
    reviewSetup([{ data: {}, status: 201 }]),
  );

  // Then
  assert.equal(exitCode, 0);
    assert.equal(requests[2].body.comments[0].line, 1);
  });

test('skips comments with invalid line numbers', async () => {
  // Given
  const warn = mock.method(console, 'warn', () => {});

  // When
  const { exitCode, requests } = await runWith(
    [
      { path: 'src/example.js', body: 'zero', line: 0 },
      { path: 'src/example.js', body: 'negative', line: -1 },
      { path: 'src/example.js', body: 'decimal', line: 1.5 },
      validComment('valid'),
    ],
    reviewSetup([{ data: {}, status: 201 }]),
  );

  // Then
  assert.equal(exitCode, 0);
  assert.equal(requests[2].body.comments.length, 1);
  assert.equal(requests[2].body.comments[0].line, 1);
  assert.equal(warn.mock.calls.length, 3);
});

test('skips OCR-format comments with invalid end_line or start_line', async () => {
  // Given
  const warn = mock.method(console, 'warn', () => {});

  // When
  const { exitCode, requests } = await runWith(
    [
      { path: 'src/example.js', content: 'zero end', end_line: 0 },
      { path: 'src/example.js', content: 'negative start', start_line: -1 },
      validComment('valid'),
    ],
    reviewSetup([{ data: {}, status: 201 }]),
  );

  // Then
  assert.equal(exitCode, 0);
  assert.equal(requests[2].body.comments.length, 1);
  assert.equal(requests[2].body.comments[0].line, 1);
  assert.equal(warn.mock.calls.length, 2);
});

async function runWithResult(result, outcomes, existingReviewComments = [], outputPath) {
  const resultPath = await createResultFile(result);
  const requests = installHttpsMock(outcomes, existingReviewComments);
  const exitCode = await run({
    args: ['--repo', 'owner/repo', '--pr', '123', '--result', resultPath],
    token: 'test-token',
    outputPath,
  });

  return { exitCode, requests };
}

test('exports the PR summary comment URL for the Check Run output', async () => {
  // Given
  const outputPath = path.join(await fs.mkdtemp(path.join(os.tmpdir(), 'ocr-check-output-')), 'github-output');
  temporaryDirectories.push(path.dirname(outputPath));
  const outcomes = [
    { data: [{ filename: 'src/example.js' }], status: 200 },
    { data: [], status: 200 },
    { data: { html_url: 'https://github.com/owner/repo/pull/123#issuecomment-456' }, status: 201 },
  ];

  // When
  const { exitCode } = await runWithResult({ status: 'success', findings: [] }, outcomes, [], outputPath);

  // Then
  assert.equal(exitCode, 0);
  assert.equal(await fs.readFile(outputPath, 'utf8'), 'review_url=https://github.com/owner/repo/pull/123#issuecomment-456\n');
});

test('posts one Summary issue comment with generated counts and all valid findings', async () => {
  // Given
  const result = {
    comments: [
      { body: 'First finding', line: 2, path: 'src/alpha.js' },
      { body: 'Second finding', line: 4, path: 'src/beta.js' },
    ],
    summary: { elapsed: '1m2s' },
  };
  const outcomes = [
    { data: { head: { sha: 'head-sha' } }, status: 200 },
    {
      data: [
        { filename: 'src/alpha.js', patch: '@@ -2 +2 @@\n+alpha updated' },
        { filename: 'src/beta.js', patch: '@@ -4 +4 @@\n+beta updated' },
      ],
      status: 200,
    },
    { data: {}, status: 201 },
    { data: [], status: 200 },
    { data: {}, status: 201 },
  ];

  // When
  const { exitCode, requests } = await runWithResult(result, outcomes);

  // Then
  assert.equal(exitCode, 0);
  assert.equal(requests.length, 4);
  assert.equal(requests[3].method, 'POST');
  assert.equal(requests[3].path, '/repos/owner/repo/issues/123/comments');
  const summaryBody = requests[3].body.body;
  assert.match(summaryBody, /^## 📋 OpenCodeReview Summary\n<!-- antigravity-ocr-summary -->/);
  assert.match(summaryBody, /OpenCodeReview — LLM Summary/);
  assert.match(summaryBody, /判断特化LLMモデル（設定）/);
  assert.match(summaryBody, /レビュー実行モデル（監査記録） \| 未確定/);
  assert.match(summaryBody, /2 件のコメント \/ 2 ファイル \/ 所要時間: 1m2s/);
  assert.match(summaryBody, /\| `src\/alpha\.js` \| 1 \|/);
  assert.match(summaryBody, /\| `src\/beta\.js` \| 1 \|/);
  assert.match(summaryBody, /\[src\/alpha\.js:2\]\nFirst finding/);
  assert.match(summaryBody, /\[src\/beta\.js:4\]\nSecond finding/);
  assert.match(summaryBody, /\n\n---\n\*Posted by OpenCodeReview\*$/);
});

test('PR Summary reports decision model configuration without publishing its ID', async () => {
  const resultPath = await createResultFile({ comments: [], summary: {} });
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'ocr-summary-evidence-'));
  temporaryDirectories.push(directory);
  const requests = installHttpsMock([
    { data: [], status: 200 },
    { data: [], status: 200 },
    { data: { head: { sha: 'a'.repeat(40) } }, status: 200 },
    { data: {}, status: 201 },
  ]);
  const exitCode = await run({
    args: ['--repo', 'owner/repo', '--pr', '123', '--result', resultPath],
    token: 'test-token',
    expectedSha: 'a'.repeat(40),
    env: {
      OCR_REVIEW_MODEL_CATALOG_JSON: JSON.stringify(catalogFixture),
      OCR_REVIEW_MODEL_CATALOG_SHA256: reviewModelCatalogSha256(catalogFixture),
      DECISION_ROUTING_MODE: 'off',
      DECISION_LLM_ENABLED: 'true',
      DECISION_LLM_MODEL_ID: 'parallel/decisions-fast:free',
      GITHUB_RUN_ID: '123',
      GITHUB_RUN_ATTEMPT: '1',
      RUNNER_TEMP: directory,
      OCR_LLM_MODEL: 'gemini-3.8-flash-medium',
    },
    authorizeBeforeMutation: async () => true,
  });
  assert.equal(exitCode, 0);
  const body = requests.at(-1).body.body;
  assert.match(body, /判断特化LLM \| 有効/);
  assert.ok(body.includes('判断特化LLMモデル（設定） | 設定済み（ID非表示）'));
  assert.doesNotMatch(body, /parallel\/decisions-fast:free/);
  assert.match(body, /レビュー既定モデル（設定） \| `gemini-3\.8-flash-medium`/);
  assert.match(body, /レビュー実行モデル（監査記録） \| 未確定（有効な監査記録なし）/);
  assert.doesNotMatch(body, /レビュー実行モデル（監査記録） \| `gemini-3\.8-flash-medium`/);
  assert.match(body, /0 件のコメント \/ 0 ファイル/);
});

test('posts a zero-finding Summary when every finding was already posted', async () => {
  const duplicate = validComment('The cpu-power-agent-hint is missing.');

  const { exitCode, requests } = await runWithResult(
    { comments: [duplicate], coverage: 1 },
    reviewSetup([]),
    [{
      body: `\`\`\`\n${duplicate.body}\n\`\`\`\n\n---\n*Posted by OpenCodeReview*`,
      line: duplicate.line,
      path: duplicate.path,
      user: { login: 'opencodereview-app[bot]' },
    }],
  );

  assert.equal(exitCode, 0);
  assert.equal(requests.length, 3);
  assert.match(requests[2].body.body, /0 件のコメント \/ 0 ファイル/);
  assert.match(requests[2].body.body, /レビュー結果: 指摘なし/);
  assert.doesNotMatch(requests[2].body.body, /cpu-power-agent-hint/);
});

test('summarizes only findings that remain after duplicate filtering', async () => {
  const duplicate = validComment('The cpu-power-agent-hint is missing.');
  const unique = validComment('A different finding on this line.');

  const { exitCode, requests } = await runWithResult(
    { comments: [duplicate, unique] },
    reviewSetup([{ data: {}, status: 201 }]),
    [{
      body: `\`\`\`\n${duplicate.body}\n\`\`\`\n\n---\n*Posted by OpenCodeReview*`,
      line: duplicate.line,
      path: duplicate.path,
      user: { login: 'opencodereview-app[bot]' },
    }],
  );

  assert.equal(exitCode, 0);
  assert.equal(requests[2].body.comments.length, 1);
  assert.match(requests[2].body.comments[0].body, /different finding/);
  assert.match(requests[3].body.body, /1 件のコメント \/ 1 ファイル/);
  assert.match(requests[3].body.body, /different finding/);
  assert.doesNotMatch(requests[3].body.body, /cpu-power-agent-hint/);
});

test('sorts Summary file rows by UTF-16 code unit regardless of input order', async () => {
  // Given
  const result = {
    comments: [
      { body: 'Umlaut finding', line: 2, path: 'src/ä.js' },
      { body: 'Zed finding', line: 4, path: 'src/z.js' },
    ],
  };
  const outcomes = [
    { data: { head: { sha: 'head-sha' } }, status: 200 },
    {
      data: [
        { filename: 'src/ä.js', patch: '@@ -2 +2 @@\n+umlaut updated' },
        { filename: 'src/z.js', patch: '@@ -4 +4 @@\n+zed updated' },
      ],
      status: 200,
    },
    { data: {}, status: 201 },
    { data: [], status: 200 },
    { data: {}, status: 201 },
  ];

  // When
  const { exitCode, requests } = await runWithResult(result, outcomes);

  // Then
  assert.equal(exitCode, 0);
  const summaryBody = requests[3].body.body;
  assert.ok(summaryBody.indexOf('| `src/z.js` | 1 |') < summaryBody.indexOf('| `src/ä.js` | 1 |'));
});

test('posts a Summary when valid comments have no diff positions', async () => {
  // Given
  const outcomes = [
    { data: { head: { sha: 'head-sha' } }, status: 200 },
    {
      data: [{ filename: 'src/example.js', patch: '@@ -1 +10 @@\n+updated line' }],
      status: 200,
    },
    { data: [], status: 200 },
    { data: {}, status: 201 },
  ];

  // When
  const { exitCode, requests } = await runWithResult(
    { comments: [validComment('Outside the diff')] },
    outcomes,
  );

  // Then
  assert.equal(exitCode, 0);
  assert.equal(requests.length, 3);
  assert.equal(requests[2].path, '/repos/owner/repo/issues/123/comments');
  assert.match(requests[2].body.body, /\[src\/example\.js:1\]\nOutside the diff/);
});

test('uses one longer fence around a Summary containing triple backticks', async () => {
  // Given
  const result = {
    comments: [validComment('```js\nconsole.log(1)\n```')],
    summary: {},
  };

  // When
  const { exitCode, requests } = await runWithResult(
    result,
    reviewSetup([{ data: {}, status: 201 }]),
  );

  // Then
  assert.equal(exitCode, 0);
  assert.match(
    requests[3].body.body,
    /\n\n````text\n\[src\/example\.js:1\]\n```js\nconsole\.log\(1\)\n```\n````\n\n---/,
  );
});

test('does not post a Summary when no comments are valid', async () => {
  // Given
  const warn = mock.method(console, 'warn', () => {});

  // When
  const { exitCode, requests } = await runWithResult(
    { comments: [null, { path: 'src/example.js' }], summary: { elapsed: '2s' } },
    [],
  );

  // Then
  assert.equal(exitCode, 0);
  assert.equal(requests.length, 0);
  assert.equal(warn.mock.calls.length, 2);
});

test('returns one when posting the Summary comment fails after inline review', async () => {
  // Given
  const error = mock.method(console, 'error', () => {});

  // When
  const { exitCode, requests } = await runWithResult(
    { comments: [validComment()] },
    reviewSetup(
      [{ data: {}, status: 201 }],
      { data: { message: 'Forbidden' }, status: 403 },
    ),
  );

  // Then
  assert.equal(exitCode, 1);
  assert.equal(requests.length, 4);
  assert.equal(requests[2].path, '/repos/owner/repo/pulls/123/reviews');
  assert.equal(requests[3].path, '/repos/owner/repo/issues/123/comments');
  assert.equal(error.mock.calls.length, 1);
});

test('posts inline review then Summary for an OCR-format result', async () => {
  // Given
  const result = {
    comments: [{ content: 'OCR finding', end_line: 1, path: 'src/example.js' }],
    summary: { elapsed: '2s' },
  };

  // When
  const { exitCode, requests } = await runWithResult(
    result,
    reviewSetup([{ data: {}, status: 201 }]),
  );

  // Then
  assert.equal(exitCode, 0);
  assert.equal(requests.length, 4);
  assert.equal(requests[2].path, '/repos/owner/repo/pulls/123/reviews');
  assert.equal(requests[3].path, '/repos/owner/repo/issues/123/comments');
  assert.match(requests[3].body.body, /\[src\/example\.js:1\]\nOCR finding/);
  assert.match(requests[3].body.body, /所要時間: 2s/);
});

test('omits elapsed from the Summary when it is not a string', async () => {
  // Given
  const result = {
    comments: [validComment()],
    summary: { elapsed: 2 },
  };

  // When
  const { exitCode, requests } = await runWithResult(
    result,
    reviewSetup([{ data: {}, status: 201 }]),
  );

  // Then
  assert.equal(exitCode, 0);
  assert.doesNotMatch(requests[3].body.body, /所要時間/);
});

test('posts a skip comment when OCR status is skipped with a message', async () => {
  // Given
  // When
  const { exitCode, requests } = await runWithResult(
    { status: 'skipped', message: 'No supported files changed.', comments: [] },
    [{ data: { id: 1 }, status: 201 }],
  );

  // Then
  assert.equal(exitCode, 0);
  assert.equal(requests.length, 1);
  assert.equal(requests[0].method, 'POST');
  assert.equal(requests[0].path, '/repos/owner/repo/issues/123/comments');
  assert.equal(requests[0].body.body, '⏭️ OpenCodeReview skipped: No supported files changed.');
});

test('posts a default skip comment when OCR status is skipped without a message', async () => {
  // Given
  // When
  const { exitCode, requests } = await runWithResult(
    { status: 'skipped', comments: [] },
    [{ data: { id: 1 }, status: 201 }],
  );

  // Then
  assert.equal(exitCode, 0);
  assert.equal(requests.length, 1);
  assert.equal(requests[0].body.body, '⏭️ OpenCodeReview skipped: No supported files changed.');
});

test('returns one when posting skip comment fails', async () => {
  // Given
  // When
  const { exitCode, requests } = await runWithResult(
  { status: 'skipped', message: 'No supported files changed.', comments: [] },
  [{ data: { message: 'Forbidden' }, status: 403 }],
  );

  // Then
  assert.equal(exitCode, 1);
  assert.equal(requests.length, 1);
    assert.equal(requests[0].body.body, '⏭️ OpenCodeReview skipped: No supported files changed.');
});

test('wraps each review comment body in a code block', async () => {
  // Given
  // When
  const { exitCode, requests } = await runWith(
    [validComment('Inspect this')],
    reviewSetup([{ data: {}, status: 201 }]),
  );

  // Then
  assert.equal(exitCode, 0);
  assert.equal(
    requests[2].body.comments[0].body,
    '```\nInspect this\n```\n\n---\n*Posted by OpenCodeReview*',
  );
});

test('uses a longer fence when the comment body contains triple backticks', async () => {
  // Given
  // When
  const { exitCode, requests } = await runWith(
    [validComment('```js\nconsole.log(1)\n```')],
    reviewSetup([{ data: {}, status: 201 }]),
  );

  // Then
  assert.equal(exitCode, 0);
  assert.equal(
    requests[2].body.comments[0].body,
    '````\n```js\nconsole.log(1)\n```\n````\n\n---\n*Posted by OpenCodeReview*',
  );
});

test('uses an even longer fence for long backtick runs in the body', async () => {
  // Given
  // When
  const { exitCode, requests } = await runWith(
    [validComment('````\ncode\n````')],
    reviewSetup([{ data: {}, status: 201 }]),
  );

  // Then
  assert.equal(exitCode, 0);
  assert.equal(
    requests[2].body.comments[0].body,
    '`````\n````\ncode\n````\n`````\n\n---\n*Posted by OpenCodeReview*',
  );
});

test('truncates summary comment body to stay within 65536 characters while preserving closing fence and footer', async () => {
  // Given
  const longBody = 'A'.repeat(1000);
  const comments = Array.from({ length: 70 }, () => validComment(longBody));
  const result = { comments, summary: {} };

  // When
  const { exitCode, requests } = await runWithResult(
    result,
    reviewSetup([{ data: {}, status: 201 }]),
  );

  // Then
  assert.equal(exitCode, 0);
  const summaryRequest = requests[requests.length - 1];
  const body = summaryRequest.body.body;

  assert.ok(body.length <= 65536, `Body length ${body.length} exceeds 65536`);
  assert.match(body, /\n\n---\n\*Posted by OpenCodeReview\*$/);
  assert.match(body, /\.{3}（残りは省略）\n```+\n\n---\n\*Posted by OpenCodeReview\*$/);
});

test('posts a failure comment when OCR status is failed with a message', async () => {
  // Given
  // When
  const { exitCode, requests } = await runWithResult(
    { status: 'failed', message: 'LLM connection timeout.', comments: null },
    [{ data: { id: 1 }, status: 201 }],
  );

  // Then
  assert.equal(exitCode, 1);
  assert.equal(requests.length, 1);
  assert.equal(requests[0].method, 'POST');
  assert.equal(requests[0].path, '/repos/owner/repo/issues/123/comments');
  assert.ok(requests[0].body.body.includes('\u274C OpenCodeReview failed: LLM connection timeout.'));
  assert.match(requests[0].body.body, /GitHub Actionsジョブのログ/);
});

test('posts a default failure comment when OCR status is failed without a message', async () => {
  // Given
  // When
  const { exitCode, requests } = await runWithResult(
    { status: 'failed', comments: null },
    [{ data: { id: 1 }, status: 201 }],
  );

  // Then
  assert.equal(exitCode, 1);
  assert.equal(requests.length, 1);
  assert.ok(requests[0].body.body.includes('\u274C OpenCodeReview failed: OpenCodeReview failed to complete the review.'));
  assert.match(requests[0].body.body, /GitHub Actionsジョブのログ/);
});

test('returns one when posting failure comment fails', async () => {
  // Given
  // When
  const { exitCode, requests } = await runWithResult(
    { status: 'failed', message: 'Error', comments: null },
    [{ data: { message: 'Forbidden' }, status: 403 }],
  );

  // Then
  assert.equal(exitCode, 1);
  assert.equal(requests.length, 1);
});

test('updates an existing bot-owned marked Summary instead of creating a duplicate', async () => {
  const result = { comments: [validComment('Updated finding')] };
  const outcomes = [
    { data: { head: { sha: 'head-sha' } }, status: 200 },
    { data: [{ filename: 'src/example.js', patch: '@@ -1 +1 @@\n+updated line' }], status: 200 },
    { data: {}, status: 201 },
    {
      data: [{
        id: 42,
        body: '<!-- antigravity-ocr-summary --> old summary',
        user: { login: 'opencodereview-app' },
      }],
      status: 200,
    },
    { data: {}, status: 200 },
  ];

  const { exitCode, requests } = await runWithResult(result, outcomes);

  assert.equal(exitCode, 0);
  assert.equal(requests.at(-1).method, 'PATCH');
  assert.equal(requests.at(-1).path, '/repos/owner/repo/issues/comments/42');
});

test('updates an existing bot-owned marked Summary found on the second comments page', async () => {
  const result = { comments: [validComment('Updated finding')] };
  const firstPage = Array.from({ length: 100 }, (_, index) => ({
    id: index + 1,
    body: `ordinary comment ${index}`,
    user: { login: 'human-user' },
  }));
  const outcomes = [
    { data: { head: { sha: 'head-sha' } }, status: 200 },
    { data: [{ filename: 'src/example.js', patch: '@@ -1 +1 @@\n+updated line' }], status: 200 },
    { data: {}, status: 201 },
    { data: firstPage, status: 200 },
    {
      data: [{
        id: 44,
        body: '<!-- antigravity-ocr-summary --> old summary',
        user: { login: 'opencodereview-app[bot]' },
      }],
      status: 200,
    },
    { data: {}, status: 200 },
  ];

  const { exitCode, requests } = await runWithResult(result, outcomes);

  assert.equal(exitCode, 0);
  assert.equal(requests.at(-1).method, 'PATCH');
  assert.equal(requests.at(-1).path, '/repos/owner/repo/issues/comments/44');
});

test('rechecks the PR head before posting and refuses stale review results', async () => {
  const resultPath = await createResultFile({ comments: [validComment()] });
  const requests = installHttpsMock([
    { data: { head: { sha: 'initial-sha' } }, status: 200 },
    { data: [{ filename: 'src/example.js', patch: '@@ -1 +1 @@\n+updated line' }], status: 200 },
    { data: { head: { sha: 'new-sha' } }, status: 200 },
  ]);

  await assert.rejects(
    run({
      args: ['--repo', 'owner/repo', '--pr', '123', '--result', resultPath],
      token: 'test-token',
      expectedSha: 'initial-sha',
    }),
    /refusing to publish stale results/,
  );
  assert.equal(requests.filter(request => request.method !== 'GET').length, 0);
});

test('does not modify a user comment containing the Summary marker', async () => {
  const result = { comments: [validComment('New finding')] };
  const outcomes = [
    { data: { head: { sha: 'head-sha' } }, status: 200 },
    { data: [{ filename: 'src/example.js', patch: '@@ -1 +1 @@\n+updated line' }], status: 200 },
    { data: {}, status: 201 },
    {
      data: [{
        id: 43,
        body: '<!-- antigravity-ocr-summary --> user copy',
        user: { login: 'human-user' },
      }],
      status: 200,
    },
    { data: {}, status: 201 },
  ];

  const { exitCode, requests } = await runWithResult(result, outcomes);

  assert.equal(exitCode, 0);
  assert.equal(requests.at(-1).method, 'POST');
  assert.equal(requests.at(-1).path, '/repos/owner/repo/issues/123/comments');
});

test('supports findings array from antigravity host format', async () => {
  const result = {
    schema_version: '1.0',
    mode: 'review',
    status: 'success',
    coverage: 0.8,
    findings: [
      { severity: 'high', path: 'src/example.js', line: 1, message: 'Fix this issue' },
    ],
  };
  const outcomes = [
    { data: { head: { sha: 'head-sha' } }, status: 200 },
    { data: [{ filename: 'src/example.js', patch: '@@ -1 +1 @@\n+updated line' }], status: 200 },
    { data: {}, status: 201 },
    { data: [], status: 200 },
    { data: {}, status: 201 },
  ];

  const { exitCode, requests } = await runWithResult(result, outcomes);

  assert.equal(exitCode, 0);
  assert.equal(requests.length, 4);
  assert.deepEqual(requests[2].body.comments[0], {
    body: '```\nFix this issue\n```\n\n---\n*Posted by OpenCodeReview*',
    line: 1,
    path: 'src/example.js',
    side: 'RIGHT',
  });
});

test('shadow review posting stops before the GitHub mutation when fresh authorization is revoked', async () => {
  const resultPath = await createResultFile({ status: 'failed', message: 'review failed' });
  const requests = installHttpsMock([]);

  await assert.rejects(run({
    args: ['--repo', 'owner/repo', '--pr', '123', '--result', resultPath],
    token: 'test-token',
    env: { DECISION_ROUTING_MODE: 'shadow', TARGET_REPO: 'owner/repo' },
    authorizeBeforeMutation: async () => false,
  }), /ROUTING_ACTIVATION_DENIED/);

  assert.deepEqual(requests, []);
});

test('direct enforce adapter invocation remains denied without publisher authorization', async () => {
  const resultPath = await createResultFile({ status: 'failed', message: 'review failed' });
  const requests = installHttpsMock([]);

  await assert.rejects(run({
    args: ['--repo', 'owner/repo', '--pr', '123', '--result', resultPath],
    token: 'test-token',
    env: { DECISION_ROUTING_MODE: 'enforce', TARGET_REPO: 'owner/repo' },
  }), /ROUTING_ACTIVATION_DENIED/);

  assert.deepEqual(requests, []);
});

test('enforce adapter posts when the publisher supplies its post-Gate authorization', async () => {
  const resultPath = await createResultFile({ status: 'failed', message: 'review failed' });
  const requests = installHttpsMock([{ data: { html_url: 'https://github.com/owner/repo/pull/123#issuecomment-1' }, status: 201 }]);

  const exitCode = await run({
    args: ['--repo', 'owner/repo', '--pr', '123', '--result', resultPath],
    token: 'test-token',
    env: { DECISION_ROUTING_MODE: 'enforce', TARGET_REPO: 'owner/repo' },
    authorizeBeforeMutation: async () => true,
  });

  assert.equal(exitCode, 1);
  assert.equal(requests.length, 1);
  assert.equal(requests[0].method, 'POST');
  assert.equal(requests[0].path, '/repos/owner/repo/issues/123/comments');
});

for (const { mode, repo, target, description } of [
  { mode: 'shadow', repo: undefined, target: 'owner/repo', description: 'missing CLI repo' },
  { mode: 'shadow', repo: 'other/repo', target: 'owner/repo', description: 'mismatched repos' },
  { mode: 'shadow', repo: 'owner/repo', target: undefined, description: 'missing target' },
  { mode: 'shadow', repo: 'owner/repo/extra', target: 'owner/repo/extra', description: 'malformed CLI repo' },
  { mode: 'shadow', repo: 'owner/repo', target: 'bad target', description: 'malformed target repo' },
  { mode: 'future-mode', repo: 'owner/repo', target: 'owner/repo', description: 'unknown mode' },
]) {
  test(`rejects ${description} before API calls despite an allowed callback`, async () => {
    const resultPath = await createResultFile({ status: 'failed', message: 'review failed' });
    let apiCalls = 0;
    let authorizationCalls = 0;

    await assert.rejects(run({
      args: [...(repo === undefined ? [] : ['--repo', repo]), '--pr', '123', '--result', resultPath],
      token: 'test-token',
      env: { DECISION_ROUTING_MODE: mode, TARGET_REPO: target },
      authorizeBeforeMutation: async () => { authorizationCalls++; return true; },
      githubApi: async () => { apiCalls++; return { data: {}, status: 201 }; },
    }));

    assert.equal(apiCalls, 0);
    assert.equal(authorizationCalls, 0);
  });
}

test('allows case-insensitive repo equality in shadow and enforce modes', async t => {
  for (const mode of ['shadow', 'enforce']) {
    await t.test(mode, async () => {
      const resultPath = await createResultFile({ status: 'failed', message: 'review failed' });
      const requests = [];
      const exitCode = await run({
        args: ['--repo', 'OWNER/REPO', '--pr', '123', '--result', resultPath],
        token: 'test-token',
        env: { DECISION_ROUTING_MODE: mode, TARGET_REPO: 'owner/repo' },
        authorizeBeforeMutation: async () => true,
        githubApi: async (method, path) => {
          requests.push({ method, path });
          return { data: { html_url: 'https://github.com/owner/repo/pull/123#issuecomment-1' }, status: 201 };
        },
      });

      assert.equal(exitCode, 1);
      assert.deepEqual(requests, [{ method: 'POST', path: '/issues/123/comments' }]);
    });
  }
});

test('off mode keeps legacy publisher behavior when TARGET_REPO differs', async () => {
  const resultPath = await createResultFile({ status: 'failed', message: 'review failed' });
  const requests = [];
  const exitCode = await run({
    args: ['--repo', 'owner/repo', '--pr', '123', '--result', resultPath],
    token: 'test-token',
    env: { DECISION_ROUTING_MODE: 'off', TARGET_REPO: 'different/repo' },
    authorizeBeforeMutation: async () => true,
    githubApi: async (method, path) => {
      requests.push({ method, path });
      return { data: {}, status: 201 };
    },
  });

  assert.equal(exitCode, 1);
  assert.deepEqual(requests, [{ method: 'POST', path: '/issues/123/comments' }]);
});

test('rejects mismatched expected result digest before any GitHub request', async () => {
  const resultPath = await createResultFile({ status: 'failed', message: 'review failed' });
  const requests = installHttpsMock([{ data: { html_url: 'https://github.com/owner/repo/pull/123#issuecomment-1' }, status: 201 }]);

  await assert.rejects(run({
    args: ['--repo', 'owner/repo', '--pr', '123', '--result', resultPath],
    token: 'test-token',
    expectedResultSha256: '0'.repeat(64),
  }), /PUBLISH_FAILED/);

  assert.deepEqual(requests, []);
});

test('posts parsed result bytes when expected digest matches', async () => {
  const result = { status: 'failed', message: 'review failed' };
  const resultPath = await createResultFile(result);
  const resultSha256 = createHash('sha256').update(JSON.stringify(result)).digest('hex');
  const requests = installHttpsMock([{ data: { html_url: 'https://github.com/owner/repo/pull/123#issuecomment-1' }, status: 201 }]);

  const exitCode = await run({
    args: ['--repo', 'owner/repo', '--pr', '123', '--result', resultPath],
    token: 'test-token',
    expectedResultSha256: resultSha256,
  });

  assert.equal(exitCode, 1);
  assert.equal(requests.length, 1);
  assert.equal(requests[0].method, 'POST');
  assert.equal(requests[0].path, '/repos/owner/repo/issues/123/comments');
});

test('stops individual fallback and summary after fresh authorization denial', async () => {
  const resultPath = await createResultFile({ status: 'success', coverage: 1, findings: [validComment('First'), validComment('Second'), validComment('Third')] });
  const events = [];
  const outcomes = [
    { data: { head: { sha: 'head-sha' }, node_id: 'PR_node_id' }, status: 200 },
    { data: [{ filename: 'src/example.js', patch: '@@ -1 +1 @@\n+updated line' }], status: 200 },
    { data: { head: { sha: 'head-sha' } }, status: 200 },
    { data: { message: 'Validation Failed' }, status: 422 },
    { data: { head: { sha: 'head-sha' } }, status: 200 },
    { data: {}, status: 201 },
    { data: { head: { sha: 'head-sha' } }, status: 200 },
  ];
  const requests = installHttpsMock(outcomes, [], request => events.push(request));
  let authorizationCalls = 0;

  const exitCode = await run({
    args: ['--repo', 'owner/repo', '--pr', '123', '--result', resultPath],
    token: 'test-token',
    expectedSha: 'head-sha',
    env: { DECISION_ROUTING_MODE: 'enforce', TARGET_REPO: 'owner/repo' },
    authorizeBeforeMutation: async () => {
      authorizationCalls++;
      events.push({ authorization: authorizationCalls });
      return authorizationCalls < 3;
    },
  });

  assert.equal(exitCode, 1);
  assert.equal(authorizationCalls, 3);
  assert.equal(requests.filter(request => request.method === 'POST').length, 2);
  const batchAuthorization = events.findIndex(event => event.authorization === 1);
  assert.deepEqual(events.slice(batchAuthorization, batchAuthorization + 3), [
    { authorization: 1 },
    { method: 'GET', path: '/repos/owner/repo/pulls/123' },
    { method: 'POST', path: '/repos/owner/repo/pulls/123/reviews' },
  ]);
  const firstFallbackAuthorization = events.findIndex(event => event.authorization === 2);
  assert.deepEqual(events.slice(firstFallbackAuthorization, firstFallbackAuthorization + 3), [
    { authorization: 2 },
    { method: 'GET', path: '/repos/owner/repo/pulls/123' },
    { method: 'POST', path: '/repos/owner/repo/pulls/123/comments' },
  ]);
  assert.deepEqual(events.at(-1), { authorization: 3 });
});

test('stops individual fallback after a HEAD mismatch', async () => {
  const resultPath = await createResultFile({ status: 'success', coverage: 1, findings: [validComment('First'), validComment('Second')] });
  const outcomes = [
    { data: { head: { sha: 'head-sha' }, node_id: 'PR_node_id' }, status: 200 },
    { data: [{ filename: 'src/example.js', patch: '@@ -1 +1 @@\n+updated line' }], status: 200 },
    { data: { head: { sha: 'head-sha' } }, status: 200 },
    { data: { message: 'Validation Failed' }, status: 422 },
    { data: { head: { sha: 'stale-head' } }, status: 200 },
    { data: { head: { sha: 'head-sha' } }, status: 200 },
    { data: {}, status: 201 },
  ];
  const requests = installHttpsMock(outcomes);
  let authorizationCalls = 0;

  const exitCode = await run({
    args: ['--repo', 'owner/repo', '--pr', '123', '--result', resultPath],
    token: 'test-token',
    expectedSha: 'head-sha',
    env: { DECISION_ROUTING_MODE: 'enforce', TARGET_REPO: 'owner/repo' },
    authorizeBeforeMutation: async () => { authorizationCalls++; return true; },
  });

  assert.equal(exitCode, 1);
  assert.equal(authorizationCalls, 2);
  assert.equal(requests.filter(request => request.method === 'POST' && request.path.endsWith('/comments')).length, 0);
});

test('authorized off-mode failure comment includes fixed diagnosis without raw provider response', async () => {
  const secret = 'Bearer ghp_PRIVATE_TOKEN';
  const resultPath = await createResultFile({ status: 'failed',
    message: `Untrusted raw stderr: ${secret}`, findings: [] });
  const requests = installHttpsMock([{ data: { id: 1 }, status: 201 }]);
  const exitCode = await run({
    args: ['--repo', 'owner/repo', '--pr', '123', '--result', resultPath],
    token: 'test-token',
    env: {
      TARGET_REPO: 'owner/repo',
      DECISION_ROUTING_MODE: 'off', DECISION_LLM_ENABLED: 'true',
      HOST_FAILURE_CODE: 'REVIEW_EXECUTION_FAILED',
      HOST_DIAG_STAGE: 'payload_parse', HOST_DIAG_REASON: 'json_parse_failed',
      HOST_DIAG_FORMAT: 'json_like', HOST_DIAG_EXIT: 'na', HOST_DIAG_ATTEMPT: '1',
    },
    authorizeBeforeMutation: async () => true,
  });
  assert.equal(exitCode, 1);
  assert.equal(requests.length, 1);
  const body = requests[0].body.body;
  assert.match(body, /REVIEW_EXECUTION_FAILED/);
  assert.match(body, /CLI出力の解析/);
  assert.match(body, /有効なJSONを取得できません/);
  assert.doesNotMatch(body, /ghp_PRIVATE_TOKEN|Untrusted raw stderr|Bearer/);
});

test('off-mode failure comment cannot bypass denied mutation authorization', async () => {
  const resultPath = await createResultFile({ status: 'failed', message: 'REVIEW_EXECUTION_FAILED' });
  const requests = installHttpsMock([]);
  await assert.rejects(() => run({
    args: ['--repo', 'owner/repo', '--pr', '123', '--result', resultPath],
    token: 'test-token',
    env: {
      TARGET_REPO: 'owner/repo', DECISION_ROUTING_MODE: 'off',
      DECISION_LLM_ENABLED: 'true', HOST_FAILURE_CODE: 'REVIEW_EXECUTION_FAILED',
    },
    authorizeBeforeMutation: async () => false,
  }), /ROUTING_ACTIVATION_DENIED/);
  assert.equal(requests.length, 0);
});

test('PR Summary uses the active reviewer model from the verified runtime catalog', async () => {
  const externalModel = 'external-provider/reviewer-v2';
  const resultPath = await createResultFile({ comments: [], summary: {} });
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'ocr-summary-runtime-catalog-'));
  temporaryDirectories.push(directory);
  const requests = installHttpsMock([
    { data: [], status: 200 },
    { data: [], status: 200 },
    { data: { head: { sha: 'a'.repeat(40) } }, status: 200 },
    { data: {}, status: 201 },
  ]);
  const exitCode = await run({
    args: ['--repo', 'owner/repo', '--pr', '123', '--result', resultPath],
    token: 'test-token',
    expectedSha: 'a'.repeat(40),
    env: {
      ...catalogWithModel(externalModel),
      DECISION_ROUTING_MODE: 'off',
      DECISION_LLM_ENABLED: 'false',
      GITHUB_RUN_ID: '123',
      GITHUB_RUN_ATTEMPT: '1',
      RUNNER_TEMP: directory,
      OCR_LLM_MODEL: externalModel,
    },
    authorizeBeforeMutation: async () => true,
  });

  assert.equal(exitCode, 0);
  const body = requests.at(-1).body.body;
  assert.match(body, /レビュー既定モデル（設定） \| `external-provider\/reviewer-v2`/);
  assert.doesNotMatch(body, /OCR_REVIEW_MODEL_CATALOG_JSON|certification_reference/);
});

test('approved terminal lower-tier success labels PR summary as degraded', async () => {
  const resultPath = await createResultFile({ status: 'success', findings: [], coverage: 1 });
  const requests = installHttpsMock([
    { data: [], status: 200 }, { data: [], status: 200 }, { data: {}, status: 201 },
  ]);
  const code = await run({
    args: ['--repo', 'owner/repo', '--pr', '123', '--result', resultPath],
    token: 'test-token', expectedSha: undefined,
    env: { TARGET_REPO: 'owner/repo', DECISION_ROUTING_MODE: 'off',
      TERMINAL_FALLBACK_DEGRADED: 'true' },
    authorizeBeforeMutation: async () => true,
  });
  assert.equal(code, 0);
  assert.match(requests.at(-1).body.body, /要求されたDeep品質を満たしたとは判定していません/);
});
