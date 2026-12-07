import fs from 'node:fs';
import { join, resolve } from 'node:path';

export function createReviewWorkerWorkspaces({ runTemp, env = process.env, count } = {}) {
  if (!Number.isSafeInteger(count) || count < 2 || count > 3 ||
      typeof runTemp !== 'string' || !runTemp.startsWith('/') ||
      typeof env.HOME !== 'string' || !env.HOME.startsWith('/')) throw new Error('REVIEW_WORKSPACE_INVALID');
  const root = fs.mkdtempSync(join(resolve(runTemp), 'ocr-review-workers-'));
  const cleanup = () => fs.rmSync(root, { recursive: true, force: true });
  try {
    fs.chmodSync(root, 0o700);
    const workers = Array.from({ length: count }, (_, index) => {
      const worker = join(root, String(index));
      const cwd = join(worker, 'workspace');
      const home = join(worker, 'home');
      const config = join(home, '.gemini', 'antigravity-cli');
      for (const directory of [cwd, config, join(worker, 'tmp'), join(worker, 'cache'),
        join(worker, 'config'), join(worker, 'data'), join(worker, 'state')]) {
        fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
      }
      fs.mkdirSync(join(cwd, '.opencodereview'), { mode: 0o700 });
      for (const name of ['settings.json', 'oauth.json', 'antigravity-oauth-token']) {
        const source = join(env.HOME, '.gemini', 'antigravity-cli', name);
        let stat;
        try { stat = fs.lstatSync(source); }
        catch (error) { if (error?.code === 'ENOENT' && name !== 'settings.json') continue; throw error; }
        if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 1024 * 1024) throw new Error('REVIEW_WORKSPACE_INVALID');
        fs.writeFileSync(join(config, name), fs.readFileSync(source), { flag: 'wx', mode: 0o600 });
      }
      // Keep the restrictive settings in the CLI's expected home location;
      // only the child environment changes, never the attestation environment.
      const childEnv = Object.fromEntries(['PATH', 'LANG', 'LC_ALL', 'SSL_CERT_FILE', 'SSL_CERT_DIR']
        .filter(key => typeof env[key] === 'string').map(key => [key, env[key]]));
      return Object.freeze({ cwd, childEnvironment: Object.freeze({ ...childEnv,
        AGY_CLI_DISABLE_AUTO_UPDATE: 'true', HOME: home,
        XDG_CONFIG_HOME: join(worker, 'config'), XDG_CACHE_HOME: join(worker, 'cache'),
        XDG_DATA_HOME: join(worker, 'data'), XDG_STATE_HOME: join(worker, 'state'),
        TMPDIR: join(worker, 'tmp') }) });
    });
    return Object.freeze({ workers: Object.freeze(workers), cleanup });
  } catch {
    cleanup();
    throw new Error('REVIEW_WORKSPACE_INVALID');
  }
}
