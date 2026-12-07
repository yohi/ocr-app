import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createReviewWorkerWorkspaces } from './review-worker-workspaces.mjs';

test('parallel worker homes are private and separate, with only allowlisted CLI inputs', () => {
  const root = fs.mkdtempSync(join(tmpdir(), 'ocr-worker-test-'));
  try {
    const home = join(root, 'home');
    const config = join(home, '.gemini', 'antigravity-cli');
    fs.mkdirSync(config, { recursive: true });
    fs.writeFileSync(join(config, 'settings.json'), '{"permissions":{"deny":["command(*)"]}}');
    fs.writeFileSync(join(config, 'oauth.json'), 'dummy-credential');
    fs.writeFileSync(join(config, 'untrusted-extra'), 'not-copied');
    const value = createReviewWorkerWorkspaces({ runTemp: root, count: 3,
      env: { HOME: home, PATH: '/trusted/bin', GITHUB_TOKEN: 'must-not-copy', CENTRAL_GITHUB_TOKEN: 'must-not-copy' } });
    assert.equal(new Set(value.workers.map(worker => worker.cwd)).size, 3);
    assert.equal(new Set(value.workers.map(worker => worker.childEnvironment.HOME)).size, 3);
    for (const worker of value.workers) {
      const copied = join(worker.childEnvironment.HOME, '.gemini', 'antigravity-cli');
      assert.equal(fs.readFileSync(join(copied, 'settings.json'), 'utf8'), fs.readFileSync(join(config, 'settings.json'), 'utf8'));
      assert.equal(fs.statSync(join(copied, 'oauth.json')).mode & 0o777, 0o600);
      assert.equal(fs.existsSync(join(copied, 'untrusted-extra')), false);
      assert.equal(worker.childEnvironment.GITHUB_TOKEN, undefined);
      assert.equal(worker.childEnvironment.CENTRAL_GITHUB_TOKEN, undefined);
      assert.equal(worker.childEnvironment.AGY_CLI_DISABLE_AUTO_UPDATE, 'true');
      assert.equal(fs.existsSync(join(worker.cwd, '.git')), false);
    }
    value.cleanup();
    assert.ok(value.workers.every(worker => !fs.existsSync(worker.cwd)));
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});
