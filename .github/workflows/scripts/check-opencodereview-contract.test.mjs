import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import test from 'node:test';

import * as contractCheck from './check-opencodereview-contract.mjs';
import { readChangedFiles } from './ocr-diff-files.mjs';

test('resolves git and OpenCodeReview without searching PATH', () => {
  assert.deepEqual(contractCheck.getExecutablePaths({ HOME: '/home/runner' }), {
    git: '/usr/bin/git',
    ocr: '/home/runner/.local/bin/ocr',
  });
});

test('contract fixture keeps B ahead of its unique merge base while H remains checked out', async () => {
  assert.equal(typeof contractCheck.createFixture, 'function',
    'the synthetic fixture builder must be available');
  const root = await mkdtemp(join(tmpdir(), 'opencodereview-contract-test-'));
  try {
    const fixture = await contractCheck.createFixture(root, '/usr/bin/git');
    assert.notEqual(fixture.baseTipSha, fixture.mergeBaseSha);
    assert.equal(fixture.headSha, execFileSync('/usr/bin/git', ['rev-parse', 'HEAD'], {
      cwd: fixture.repoPath, encoding: 'utf8',
    }).trim());
    assert.equal(execFileSync('/usr/bin/git', [
      'merge-base', fixture.baseTipSha, fixture.headSha,
    ], { cwd: fixture.repoPath, encoding: 'utf8' }).trim(), fixture.mergeBaseSha);
    const changedFiles = await readChangedFiles({
      snapshots: {
        baseTipSha: fixture.baseTipSha,
        mergeBaseSha: fixture.mergeBaseSha,
        headSha: fixture.headSha,
      },
      cwd: fixture.repoPath,
    });
    assert.deepEqual(changedFiles.map(file => file.path).sort(), ['README.md', 'notes.md']);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
