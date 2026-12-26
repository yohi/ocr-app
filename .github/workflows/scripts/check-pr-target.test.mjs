import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { parseRepository, isInternalPullRequest, run } from './check-pr-target.mjs';

test('parses owner/repository values without accepting malformed targets', () => {
  assert.deepEqual(parseRepository('acme/project'), { owner: 'acme', repo: 'project' });
  assert.throws(() => parseRepository('project'), /owner\/repo/);
  assert.throws(() => parseRepository('acme/project/extra'), /owner\/repo/);
  assert.throws(() => parseRepository('acme\n/project'), /owner\/repo/);
  assert.throws(() => parseRepository('acme/ pro\rject'), /owner\/repo/);
});

test('marks same-repository pull requests internal and forks external', () => {
  assert.equal(isInternalPullRequest({ baseRepo: 'acme/project', headRepo: 'acme/project' }), true);
  assert.equal(isInternalPullRequest({ baseRepo: 'acme/project', headRepo: 'contributor/project' }), false);
  assert.equal(isInternalPullRequest({ baseRepo: 'acme/project', headRepo: '' }), false);
});

test('classifies an unknown head repository as external', () => {
  const directory = mkdtempSync(join(tmpdir(), 'check-pr-target-'));
  try {
    // Actions renders a null or absent client_payload.head_repo as an empty string.
    for (const headRepo of ['', undefined, 'not-a-repository']) {
      const result = run({
        env: { TARGET_REPO: 'acme/project', BASE_REPO: 'acme/project', HEAD_REPO: headRepo },
        outputPath: join(directory, 'output'),
      });
      assert.equal(result.internal, false, `head_repo=${headRepo}`);
    }
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test('runs nothing but the neutral completion for a pull request that is not internal', () => {
  const workflow = readFileSync(new URL('../ocr-engine.yml', import.meta.url), 'utf8');
  assert.match(workflow, /^ {10}HEAD_REPO: \$\{\{ github\.event\.client_payload\.head_repo \}\}$/m);

  const steps = workflow.split(/^ {4}steps:$/m)[1].split(/^(?= {6}- )/m).slice(1);
  const classification = steps.findIndex((step) => step.includes('check-pr-target.mjs'));
  assert.notEqual(classification, -1);

  const [neutral, ...guarded] = steps.slice(classification + 1);
  assert.match(neutral, /^ {8}if: steps\.target\.outputs\.internal == 'false' && /m);
  assert.ok(guarded.length > 0);
  for (const step of guarded) {
    const condition = step.match(/^ {8}if: (.*)$/m)?.[1] ?? '';
    const name = step.split('\n')[0].trim();
    // internal must be a conjunct of its own, never an alternative joined with ||
    assert.match(condition, /(?:^|&& )steps\.target\.outputs\.internal == 'true'(?= &&|$)/, name);
  }
});
