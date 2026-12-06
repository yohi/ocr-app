import fs from 'node:fs';
import { execFile as nodeExecFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { promisify } from 'node:util';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { tmpdir } from 'node:os';
import {
  buildStructuralEvidence, parseImpactJson, resolveChangedSymbols,
} from './ocr-structural-context.mjs';
import { preferBoundaryReason } from './ocr-phase-a-reasons.mjs';
import { parseReviewDiff } from './ocr-diff-files.mjs';

const execFile = promisify(nodeExecFile);
const MAX_FILES = 60;
const MAX_SYMBOLS_PER_SIDE = 120;
const MAX_COMMAND_MS = 5000;
const MAX_TOTAL_MS = 180_000;
const MAX_OUTPUT_BYTES = 1024 * 1024;
const MAX_SNAPSHOT_BLOB_BYTES = 5 * 1024 * 1024;
const MAX_SNAPSHOT_BYTES = 100 * 1024 * 1024;
const MAX_TREE_ENTRIES = 20_000;
const SANDBOX_UID = 65532;
const SANDBOX_GID = 65532;
const SHA_PATTERN = /^[0-9a-f]{40}$/i;
const IMAGE_ID_PATTERN = /^sha256:[0-9a-f]{64}$/i;
const SAFE_SYMBOL = /^[A-Za-z0-9_$#.\-]{1,128}$/;
const CODEGRAPH_SHIM = '/opt/codegraph/node_modules/@colbymchenry/codegraph/npm-shim.js';
const RUNTIME_PATH = '/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin';
const TMPFS_SPEC = 'rw,noexec,nosuid,nodev,size=67108864';
const RESERVED_SEGMENTS = new Set([
  '.git', '.codegraph', '.opencodereview', '.agents', '.claude', '.cursor', '.opencode',
  '.ssh', '.aws', '.kube', '.gnupg', '.terraform',
]);
const INSTRUCTION_FILES = new Set([
  'agents.md', 'claude.md', 'gemini.md', 'copilot-instructions.md', '.cursorrules',
]);
const GENERATED_SEGMENTS = new Set([
  'generated', '__generated__', 'dist', 'build', 'coverage',
  '.next', '.nuxt', '.output', 'target', 'node_modules', '.cache',
]);

function compareText(left, right) {
  return left < right ? -1 : left > right ? 1 : 0;
}

function safePath(value) {
  return typeof value === 'string' &&
    value.length > 0 &&
    value.length <= 256 &&
    !/[\u0000-\u001f\u007f]/.test(value) &&
    !value.startsWith('/') &&
    !value.startsWith('\\') &&
    !/^[a-z]:/i.test(value) &&
    !value.includes('\\') &&
    value.split('/').every(segment => segment.length > 0 && segment !== '.' && segment !== '..');
}

function isSensitivePath(value) {
  const lower = value.toLowerCase();
  const segments = lower.split('/');
  const file = segments.at(-1) ?? '';
  return segments.some(segment =>
    RESERVED_SEGMENTS.has(segment) ||
    segment.startsWith('.env') ||
    /(^|[-_.])(secret|credentials?|token)([-_.]|$)/.test(segment)) ||
    INSTRUCTION_FILES.has(file) ||
    ['.npmrc', '.netrc', 'id_rsa', 'id_ed25519', 'known_hosts'].includes(file) ||
    /\.(?:pem|key|p12|pfx|keystore|tfstate)(?:\.|$)/.test(file);
}

function isGeneratedPath(value) {
  return value.toLowerCase().split('/').some(segment => GENERATED_SEGMENTS.has(segment));
}

function isRegularBlob(entry) {
  return entry?.type === 'blob' && ['100644', '100755'].includes(entry.mode);
}

function normalizeBlobBytes(value) {
  if (Buffer.isBuffer(value)) return value;
  if (typeof value === 'string') return Buffer.from(value, 'utf8');
  return null;
}

function isWithin(root, filePath) {
  const pathFromRoot = relative(root, filePath);
  return pathFromRoot !== '' && pathFromRoot !== '..' &&
    !pathFromRoot.startsWith(`..${sep}`) && !isAbsolute(pathFromRoot);
}

function entryCollisions(entries) {
  const keys = new Map();
  const byPath = new Map();
  const collisions = new Set();
  for (const entry of entries) {
    const key = entry.path.toLocaleLowerCase('en-US');
    const prior = keys.get(key);
    if (prior) {
      collisions.add(prior.path);
      collisions.add(entry.path);
    } else {
      keys.set(key, entry);
    }
    byPath.set(entry.path, entry);
  }
  for (const entry of entries) {
    let parent = '';
    const segments = entry.path.split('/');
    for (const segment of segments.slice(0, -1)) {
      parent = parent ? `${parent}/${segment}` : segment;
      const ancestor = byPath.get(parent);
      if (ancestor) {
        collisions.add(entry.path);
        collisions.add(ancestor.path);
      }
    }
  }
  return collisions;
}

export async function materializeSnapshot({
  commitSha, side, readTree, readBlob, destination, excludedPaths = [],
  maxBlobBytes = MAX_SNAPSHOT_BLOB_BYTES, maxSnapshotBytes = MAX_SNAPSHOT_BYTES,
  budgetAvailable = () => true,
} = {}) {
  if (
    !SHA_PATTERN.test(commitSha ?? '') ||
    !['base', 'head'].includes(side) ||
    typeof readTree !== 'function' ||
    typeof readBlob !== 'function' ||
    typeof destination !== 'string' ||
    !isAbsolute(destination)
  ) {
    throw new Error('CODEGRAPH_SNAPSHOT_INPUT_INVALID');
  }
  const root = resolve(destination);
  await fs.promises.mkdir(root, { recursive: false, mode: 0o750 });
  await fs.promises.chmod(root, 0o750);
  const issues = [];
  const excluded = new Set(Array.isArray(excludedPaths) ? excludedPaths : []);
  let timeoutRecorded = false;
  const budgetExpired = () => {
    if (budgetAvailable()) return false;
    if (!timeoutRecorded) {
      issues.push('SNAPSHOT_TOTAL_TIMEOUT');
      timeoutRecorded = true;
    }
    return true;
  };
  const snapshotResult = blobManifest => {
    const sortedIssues = [...issues].sort(compareText);
    return Object.freeze({
      root,
      side,
      commitSha: commitSha.toLowerCase(),
      blobManifest: Object.freeze(blobManifest),
      issues: Object.freeze(sortedIssues),
    });
  };
  if (budgetExpired()) {
    const indexMount = join(root, '.codegraph');
    await fs.promises.mkdir(indexMount, { recursive: false, mode: 0o550 });
    await fs.promises.chmod(indexMount, 0o550);
    return snapshotResult([]);
  }
  const tree = await readTree(commitSha);
  if (budgetExpired()) {
    const indexMount = join(root, '.codegraph');
    await fs.promises.mkdir(indexMount, { recursive: false, mode: 0o550 });
    await fs.promises.chmod(indexMount, 0o550);
    return snapshotResult([]);
  }
  if (!Array.isArray(tree) || tree.length > MAX_TREE_ENTRIES) {
    throw new Error('CODEGRAPH_SNAPSHOT_TREE_INVALID');
  }

  const candidates = [];
  for (const entry of tree) {
    if (budgetExpired()) break;
    if (!isRegularBlob(entry)) {
      issues.push(entry?.mode === '120000'
        ? 'SNAPSHOT_SYMLINK_EXCLUDED'
        : entry?.mode === '160000' || entry?.type === 'commit'
          ? 'SNAPSHOT_SUBMODULE_EXCLUDED'
          : 'SNAPSHOT_ENTRY_UNSUPPORTED');
      continue;
    }
    if (
      !safePath(entry.path) ||
      !SHA_PATTERN.test(entry.objectId ?? '')
    ) {
      issues.push('SNAPSHOT_PATH_UNSAFE');
      continue;
    }
    if (isSensitivePath(entry.path)) {
      issues.push('SNAPSHOT_PROTECTED_PATH_EXCLUDED');
      continue;
    }
    if (isGeneratedPath(entry.path)) {
      issues.push('SNAPSHOT_GENERATED_PATH_EXCLUDED');
      continue;
    }
    if (excluded.has(entry.path)) {
      issues.push('SNAPSHOT_SELECTION_EXCLUDED');
      continue;
    }
    if (Number.isSafeInteger(entry.size) && entry.size > maxBlobBytes) {
      issues.push('SNAPSHOT_BLOB_TOO_LARGE');
      continue;
    }
    const filePath = resolve(root, ...entry.path.split('/'));
    if (!isWithin(root, filePath)) {
      issues.push('SNAPSHOT_PATH_UNSAFE');
      continue;
    }
    candidates.push({ ...entry, filePath });
  }

  const collisions = entryCollisions(candidates);
  const blobManifest = [];
  let totalBytes = 0;
  for (const entry of candidates) {
    if (budgetExpired()) break;
    if (collisions.has(entry.path)) {
      issues.push('SNAPSHOT_PATH_COLLISION');
      continue;
    }
    let bytes;
    try {
      bytes = normalizeBlobBytes(await readBlob(entry.objectId, commitSha));
    } catch {
      if (budgetExpired()) break;
      issues.push('SNAPSHOT_BLOB_UNAVAILABLE');
      continue;
    }
    if (budgetExpired()) break;
    if (!bytes) {
      issues.push('SNAPSHOT_BLOB_INVALID');
      continue;
    }
    if (bytes.length > maxBlobBytes || totalBytes + bytes.length > maxSnapshotBytes) {
      issues.push('SNAPSHOT_BLOB_TOO_LARGE');
      continue;
    }
    let writeAttempted = false;
    try {
      const directory = dirname(entry.filePath);
      await fs.promises.mkdir(directory, { recursive: true, mode: 0o750 });
      let current = directory;
      while (isWithin(root, current)) {
        await fs.promises.chmod(current, 0o750);
        if (current === root) break;
        current = dirname(current);
      }
      writeAttempted = true;
      await fs.promises.writeFile(entry.filePath, bytes, { flag: 'wx', mode: 0o440 });
      await fs.promises.chmod(entry.filePath, 0o440);
    } catch (error) {
      if (writeAttempted && error?.code !== 'EEXIST') {
        try {
          await fs.promises.rm(entry.filePath, { force: true });
        } catch {
          throw new Error('CODEGRAPH_SNAPSHOT_CLEANUP_FAILED');
        }
      }
      issues.push('SNAPSHOT_WRITE_FAILED');
      continue;
    }
    totalBytes += bytes.length;
    blobManifest.push(Object.freeze({
      path: entry.path,
      mode: entry.mode,
      objectId: entry.objectId.toLowerCase(),
      side,
      bytes: bytes.length,
    }));
  }
  // This trusted empty mount point is never populated from the Git tree.
  const indexMount = join(root, '.codegraph');
  await fs.promises.mkdir(indexMount, { recursive: false, mode: 0o550 });
  await fs.promises.chmod(indexMount, 0o550);
  return snapshotResult(blobManifest);
}

function parseGitTreeOutput(output) {
  let source;
  try {
    source = new TextDecoder('utf-8', { fatal: true }).decode(output);
  } catch {
    throw new Error('CODEGRAPH_SNAPSHOT_TREE_INVALID');
  }
  const entries = [];
  for (const record of source.split('\0')) {
    if (!record) continue;
    const tab = record.indexOf('\t');
    if (tab < 0) throw new Error('CODEGRAPH_SNAPSHOT_TREE_INVALID');
    const [mode, type, objectId, sizeValue] = record.slice(0, tab).split(' ');
    const path = record.slice(tab + 1);
    const size = /^\d+$/.test(sizeValue ?? '') ? Number(sizeValue) : null;
    entries.push({ mode, type, objectId, size, path });
    if (entries.length > MAX_TREE_ENTRIES) throw new Error('CODEGRAPH_SNAPSHOT_TREE_INVALID');
  }
  return entries;
}

function gitTreeReader(repositoryRoot) {
  return async (commitSha, timeoutMs = MAX_TOTAL_MS) => {
    const { stdout } = await execFile('git', [
      '-C', repositoryRoot, 'ls-tree', '-r', '-l', '-z', '--full-tree', commitSha,
    ], {
      encoding: null,
      timeout: Math.max(1, Math.min(MAX_TOTAL_MS, timeoutMs)),
      maxBuffer: 50 * 1024 * 1024,
    });
    return parseGitTreeOutput(stdout);
  };
}

function gitBlobReader(repositoryRoot) {
  return async (objectId, _commitSha, timeoutMs = MAX_TOTAL_MS) => {
    const { stdout } = await execFile('git', [
      '-C', repositoryRoot, 'cat-file', 'blob', objectId,
    ], {
      encoding: null,
      timeout: Math.max(1, Math.min(MAX_TOTAL_MS, timeoutMs)),
      maxBuffer: MAX_SNAPSHOT_BLOB_BYTES + 1,
    });
    return stdout;
  };
}

function dockerRunner(args, options = {}) {
  return execFile('docker', args, {
    encoding: 'utf8',
    timeout: options.timeout ?? MAX_COMMAND_MS,
    maxBuffer: options.maxBuffer ?? MAX_OUTPUT_BYTES,
  }).then(({ stdout, stderr }) => ({ stdout, stderr }));
}

function fixedEnvArgs() {
  return [
    '-i',
    `PATH=${RUNTIME_PATH}`,
    'HOME=/tmp',
    'TMPDIR=/tmp',
    'LANG=C.UTF-8',
    'CODEGRAPH_TELEMETRY=0',
  ];
}

function containerCommand(runtimeArgs) {
  return [...fixedEnvArgs(), 'node', ...runtimeArgs];
}

function validRuntimeInputs({
  snapshot, indexRoot, imageIdentity, runner, runtimeArgs, supplementalGroupIds,
}) {
  return snapshot &&
    ['base', 'head'].includes(snapshot.side) &&
    typeof snapshot.root === 'string' &&
    isAbsolute(snapshot.root) &&
    typeof indexRoot === 'string' &&
    isAbsolute(indexRoot) &&
    resolve(snapshot.root) !== resolve(indexRoot) &&
    isWithin(resolve(dirname(snapshot.root)), resolve(snapshot.root)) &&
    IMAGE_ID_PATTERN.test(imageIdentity ?? '') &&
    typeof runner === 'function' &&
    Array.isArray(supplementalGroupIds) &&
    supplementalGroupIds.length <= 2 &&
    supplementalGroupIds.every(groupId =>
      Number.isSafeInteger(groupId) && groupId >= 0 && groupId <= 0xffff_ffff &&
      groupId !== SANDBOX_GID) &&
    new Set(supplementalGroupIds).size === supplementalGroupIds.length &&
    Array.isArray(runtimeArgs) &&
    runtimeArgs.every(value => typeof value === 'string' && !/[\u0000-\u001f\u007f]/.test(value));
}

function validCodeGraphArgs(args) {
  if (
    !Array.isArray(args) ||
    args.length === 0 ||
    args.length > 32 ||
    !args.every(value => typeof value === 'string' && value.length <= 512 &&
      !/[\u0000-\u001f\u007f]/.test(value))
  ) return false;

  if (args[0] === 'init') {
    return args.length === 4 &&
      args[1] === '--yes' &&
      args[2] === '--local-only' &&
      args[3] === '/workspace';
  }
  if (args[0] === 'node') {
    if (args[1] !== '--file' && !SAFE_SYMBOL.test(args[1] ?? '')) return false;
    const fileIndex = args.indexOf('--file');
    const pathIndex = args.indexOf('-p');
    if (fileIndex < 0 || !safePath(args[fileIndex + 1]) ||
      pathIndex < 0 || args[pathIndex + 1] !== '/workspace') return false;
    return args.every((value, index) =>
      index === 0 ||
      index === 1 ||
      (index === fileIndex + 1 && safePath(value)) ||
      (index === pathIndex + 1 && value === '/workspace') ||
      ['--file', '--symbols-only', '-p'].includes(value));
  }
  if (args[0] === 'impact') {
    if (!SAFE_SYMBOL.test(args[1] ?? '') || !args.includes('--json')) return false;
    const pathIndex = args.indexOf('-p');
    const depthIndex = args.indexOf('-d');
    const fileIndex = args.indexOf('-f');
    return pathIndex >= 0 && args[pathIndex + 1] === '/workspace' &&
      depthIndex >= 0 && args[depthIndex + 1] === '2' &&
      (fileIndex < 0 || safePath(args[fileIndex + 1])) &&
      args.every((value, index) =>
        index <= 1 ||
        (index === pathIndex + 1 && value === '/workspace') ||
        (index === depthIndex + 1 && value === '2') ||
        (index === fileIndex + 1 && safePath(value)) ||
        ['--json', '-d', '-f', '-p'].includes(value));
  }
  return false;
}

function errorReason(error) {
  if (error?.code === 'ETIMEDOUT' || error?.code === 'ERR_CHILD_PROCESS_TIMEOUT') return 'timeout';
  if (error?.signal === 'SIGTERM' && error?.killed === true) return 'timeout';
  if (error?.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') return 'output_limit';
  if (error?.code === 'ENOENT') return 'docker_unavailable';
  return 'runner_error';
}

function inspectMatches(inspect, {
  snapshot, indexRoot, imageIdentity, runtimeArgs, supplementalGroupIds,
}) {
  if (!Array.isArray(inspect) || inspect.length !== 1) return false;
  const container = inspect[0];
  const host = container?.HostConfig;
  const config = container?.Config;
  const mounts = container?.Mounts;
  const cpuBounded = host?.NanoCpus === 1_000_000_000 ||
    (host?.CpuQuota === 100_000 && host?.CpuPeriod === 100_000);
  if (
    container?.Image !== imageIdentity ||
    config?.User !== `${SANDBOX_UID}:${SANDBOX_GID}` ||
    JSON.stringify(host?.GroupAdd ?? []) !== JSON.stringify(supplementalGroupIds.map(String)) ||
    JSON.stringify(config?.Entrypoint) !== JSON.stringify(['/usr/bin/env']) ||
    config?.WorkingDir !== '/workspace' ||
    JSON.stringify(config?.Cmd) !== JSON.stringify(containerCommand(runtimeArgs)) ||
    host?.NetworkMode !== 'none' ||
    !['', 'private'].includes(host?.PidMode ?? '') ||
    host?.IpcMode !== 'private' ||
    host?.ReadonlyRootfs !== true ||
    host?.Privileged !== false ||
    JSON.stringify(host?.CapDrop) !== JSON.stringify(['ALL']) ||
    !host?.SecurityOpt?.includes('no-new-privileges:true') ||
    host?.Memory !== 536870912 ||
    !cpuBounded ||
    host?.PidsLimit !== 128 ||
    !Array.isArray(host?.Devices) ||
    host.Devices.length !== 0 ||
    host?.Tmpfs?.['/tmp'] !== TMPFS_SPEC ||
    !Array.isArray(mounts) ||
    mounts.length !== 2
  ) return false;

  const bindMounts = mounts.filter(mount => mount.Type === 'bind');
  const source = bindMounts.find(mount => mount.Destination === '/workspace');
  const index = bindMounts.find(mount => mount.Destination === '/workspace/.codegraph');
  return bindMounts.length === 2 &&
    source?.Source === resolve(snapshot.root) &&
    source?.RW === false &&
    index?.Source === resolve(indexRoot) &&
    index?.RW === true;
}

async function runContainer({
  snapshot, indexRoot, imageIdentity, runtimeArgs, supplementalGroupIds = [], runner = dockerRunner,
  limits = {},
} = {}) {
  if (!validRuntimeInputs({
    snapshot, indexRoot, imageIdentity, runner, runtimeArgs, supplementalGroupIds,
  })) {
    return { status: 'unavailable', stdout: '', reason: 'input_invalid', cleanupComplete: true };
  }
  const timeoutMs = Math.max(1, Math.min(MAX_COMMAND_MS, limits.timeoutMs ?? MAX_COMMAND_MS));
  const maxBuffer = Math.max(1, Math.min(MAX_OUTPUT_BYTES, limits.maxBuffer ?? MAX_OUTPUT_BYTES));
  const deadline = performance.now() + timeoutMs;
  const runOperation = async (args, outputLimit = MAX_OUTPUT_BYTES) => {
    const operationTimeout = Math.max(0, Math.ceil(deadline - performance.now()));
    if (operationTimeout === 0) {
      const error = new Error('CODEGRAPH_OPERATION_TIMEOUT');
      error.code = 'ETIMEDOUT';
      throw error;
    }
    return runner(args, {
      encoding: 'utf8',
      timeout: Math.min(MAX_COMMAND_MS, operationTimeout),
      maxBuffer: outputLimit,
    });
  };
  const cleanupOptions = { encoding: 'utf8', timeout: MAX_COMMAND_MS, maxBuffer: MAX_OUTPUT_BYTES };
  const name = `ocr-codegraph-${randomUUID()}`;
  let createAttempted = false;
  let createSucceeded = false;
  let timedOut = false;
  let result = { status: 'unavailable', stdout: '', reason: 'runner_error', cleanupComplete: true };

  try {
    const imageResult = await runOperation([
      'image', 'inspect', '--format', '{{.Id}}', imageIdentity,
    ]);
    if (String(imageResult?.stdout ?? '').trim() !== imageIdentity) {
      result = { ...result, reason: 'image_identity_mismatch' };
    } else {
      const createArgs = [
        'create',
        '--name', name,
        '--user', `${SANDBOX_UID}:${SANDBOX_GID}`,
        ...supplementalGroupIds.flatMap(groupId => ['--group-add', String(groupId)]),
        '--workdir', '/workspace',
        '--network', 'none',
        '--ipc', 'private',
        '--read-only',
        '--cap-drop', 'ALL',
        '--security-opt', 'no-new-privileges:true',
        '--memory', '536870912',
        '--cpus', '1',
        '--pids-limit', '128',
        '--tmpfs', `/tmp:${TMPFS_SPEC}`,
        '--mount', `type=bind,src=${resolve(snapshot.root)},dst=/workspace,readonly`,
        '--mount', `type=bind,src=${resolve(indexRoot)},dst=/workspace/.codegraph`,
        '--entrypoint', '/usr/bin/env',
        '--pull=never',
        imageIdentity,
        ...containerCommand(runtimeArgs),
      ];
      createAttempted = true;
      const created = await runOperation(createArgs);
      createSucceeded = String(created?.stdout ?? '').trim().length > 0;
      if (!createSucceeded) {
        result = { ...result, reason: 'container_create_failed' };
      } else {
        let inspect;
        try {
          const inspected = await runOperation(['inspect', name]);
          inspect = JSON.parse(String(inspected?.stdout ?? ''));
        } catch (error) {
          timedOut = errorReason(error) === 'timeout';
          result = { ...result, reason: timedOut ? 'timeout' : 'isolation_mismatch' };
        }
        if (
          result.reason === 'runner_error' &&
          !inspectMatches(inspect, {
            snapshot, indexRoot, imageIdentity, runtimeArgs, supplementalGroupIds,
          })
        ) {
          result = { ...result, reason: 'isolation_mismatch' };
        } else if (result.reason === 'runner_error') {
          try {
            const started = await runOperation(['start', '--attach', name], maxBuffer);
            result = {
              status: 'complete',
              stdout: String(started?.stdout ?? ''),
              reason: null,
              cleanupComplete: true,
            };
          } catch (error) {
            timedOut = errorReason(error) === 'timeout';
            result = { ...result, reason: errorReason(error) };
          }
        }
      }
    }
  } catch (error) {
    timedOut = errorReason(error) === 'timeout';
    result = { ...result, reason: errorReason(error) };
  } finally {
    if (createAttempted) {
      if (timedOut) {
        try {
          await runner(['kill', name], cleanupOptions);
        } catch {
          // `rm --force` below remains the final stop attempt.
        }
      }
      try {
        await runner(['rm', '--force', name], cleanupOptions);
      } catch {
        result = {
          status: 'unavailable',
          stdout: '',
          reason: 'cleanup_failed',
          cleanupComplete: false,
        };
      }
    }
  }
  return result;
}

export async function runIsolatedCodeGraph({
  snapshot, cliArgs, indexRoot, imageIdentity, supplementalGroupIds = [],
  limits, runner = dockerRunner,
  isolationVerified = false,
} = {}) {
  if (isolationVerified !== true) {
    return { status: 'unavailable', stdout: '', reason: 'isolation_unverified', cleanupComplete: true };
  }
  if (!validCodeGraphArgs(cliArgs)) {
    return { status: 'unavailable', stdout: '', reason: 'cli_args_invalid', cleanupComplete: true };
  }
  return runContainer({
    snapshot,
    indexRoot,
    imageIdentity,
    runtimeArgs: [CODEGRAPH_SHIM, ...cliArgs],
    supplementalGroupIds,
    limits,
    runner,
  });
}

const PROBE_SCRIPT = `(async () => {
const fs = require('node:fs');
const net = require('node:net');
const packageJson = JSON.parse(fs.readFileSync('/opt/codegraph/node_modules/@colbymchenry/codegraph/package.json', 'utf8'));
const sourceProbe = '/workspace/.ocr-isolation-source-probe';
const indexProbe = '/workspace/.codegraph/.ocr-isolation-index-probe';
let sourceWritable = false;
let indexWritable = false;
try { fs.writeFileSync(sourceProbe, 'probe'); sourceWritable = true; fs.unlinkSync(sourceProbe); } catch {}
try { fs.writeFileSync(indexProbe, 'probe'); indexWritable = true; fs.unlinkSync(indexProbe); } catch {}
let networkBlocked = false;
await new Promise(resolve => {
  const socket = net.createConnection({ host: '192.0.2.1', port: 81 });
  const finish = blocked => { networkBlocked = blocked; socket.destroy(); resolve(); };
  socket.setTimeout(500, () => finish(true));
  socket.once('connect', () => finish(false));
  socket.once('error', () => finish(true));
});
console.log(JSON.stringify({
  uid: process.getuid(),
  envKeys: Object.keys(process.env).sort((left, right) =>
    left < right ? -1 : left > right ? 1 : 0),
  sourceWritable,
  indexWritable,
  hostCanaryVisible: fs.existsSync(process.argv[1]),
  networkBlocked,
  codegraphVersion: packageJson.version,
}));
})().catch(() => { process.exitCode = 1; });
`;
const PROBE_EVAL = `eval(Buffer.from('${Buffer.from(PROBE_SCRIPT, 'utf8').toString('base64')}', 'base64').toString('utf8'))`;

export async function probeIsolatedCodeGraph({
  snapshot, indexRoot, imageIdentity, supplementalGroupIds = [], limits, runner = dockerRunner,
} = {}) {
  if (
    !snapshot ||
    !['base', 'head'].includes(snapshot.side) ||
    typeof snapshot.root !== 'string' ||
    !isAbsolute(snapshot.root) ||
    typeof indexRoot !== 'string' ||
    !isAbsolute(indexRoot) ||
    !Array.isArray(supplementalGroupIds) ||
    !IMAGE_ID_PATTERN.test(imageIdentity ?? '') ||
    typeof runner !== 'function'
  ) {
    return { status: 'unavailable', stdout: '', reason: 'probe_input_invalid', cleanupComplete: true };
  }

  const hostCanaryPath = join(dirname(snapshot.root), `.ocr-host-canary-${randomUUID()}`);
  let canaryCreated = false;
  let result;
  try {
    await fs.promises.writeFile(hostCanaryPath, 'host-only-canary', { flag: 'wx', mode: 0o600 });
    canaryCreated = true;
      result = await runContainer({
        snapshot,
        indexRoot,
        imageIdentity,
        supplementalGroupIds,
        runtimeArgs: ['-e', PROBE_EVAL, hostCanaryPath],
        runner,
        limits: {
          ...limits,
          timeoutMs: Math.min(limits?.timeoutMs ?? MAX_COMMAND_MS, MAX_COMMAND_MS),
        },
      });
    if (result.status !== 'complete') return result;
    let checks;
    try {
      checks = JSON.parse(result.stdout.trim());
    } catch {
      result = { ...result, status: 'unavailable', stdout: '', reason: 'probe_output_invalid' };
      return result;
    }
    const expectedEnv = ['CODEGRAPH_TELEMETRY', 'HOME', 'LANG', 'PATH', 'TMPDIR'];
    const verified = checks?.uid === 65532 &&
      JSON.stringify(checks.envKeys) === JSON.stringify(expectedEnv) &&
      checks.sourceWritable === false &&
      checks.indexWritable === true &&
      checks.hostCanaryVisible === false &&
      checks.networkBlocked === true &&
      checks.codegraphVersion === '1.6.7';
    result = verified
      ? { ...result, stdout: '', reason: null }
      : { ...result, status: 'unavailable', stdout: '', reason: 'probe_failed' };
    return result;
  } catch (error) {
    result = {
      status: 'unavailable', stdout: '', reason: errorReason(error), cleanupComplete: true,
    };
    return result;
  } finally {
    if (canaryCreated) {
      try {
        await fs.promises.unlink(hostCanaryPath);
      } catch {
        if (result) {
          result.status = 'unavailable';
          result.stdout = '';
          result.reason = 'cleanup_failed';
          result.cleanupComplete = false;
        }
      }
    }
  }
}

export function hunksFromDiff(diff) {
  const hunks = [];
  for (const segment of parseReviewDiff(diff).segments) {
    for (const line of segment.lines) {
      if (!line.startsWith('@@ ') || !safePath(segment.path)) continue;
      const match = / \+(\d+)(?:,(\d+))?/.exec(line);
      if (!match) continue;
      const startLine = Number(match[1]);
      const count = match[2] === undefined ? 1 : Number(match[2]);
      hunks.push({
        file: segment.path,
        startLine,
        endLine: startLine + Math.max(0, count - 1),
      });
    }
  }
  return hunks;
}

export function parseSymbolMap(source, file) {
  if (typeof source !== 'string' || !safePath(file)) return [];
  const symbols = [];
  for (const line of source.split('\n')) {
    const match = /^- `([^`]+)` \([^)]*\).*?:(\d+)\s*$/.exec(line.trim());
    if (!match || !SAFE_SYMBOL.test(match[1])) continue;
    const lineNumber = Number(match[2]);
    symbols.push({ file, name: match[1], line: lineNumber, endLine: lineNumber });
    if (symbols.length >= MAX_SYMBOLS_PER_SIDE) break;
  }
  return symbols;
}

function parseSymbolInventory(source, file, side) {
  if (typeof source !== 'string' || !safePath(file)) return [];
  const symbols = [];
  for (const line of source.split('\n')) {
    const match = /^- `([^`]+)` \(([^)]{1,64})\).*?:(\d+)\s*$/.exec(line.trim());
    if (!match || !SAFE_SYMBOL.test(match[1])) continue;
    const lineNumber = Number(match[3]);
    if (!Number.isSafeInteger(lineNumber) || lineNumber < 1) continue;
    symbols.push({
      side, file, name: match[1], kind: match[2], line: lineNumber,
      startLine: lineNumber, endLine: null,
    });
    if (symbols.length >= MAX_SYMBOLS_PER_SIDE) break;
  }
  return symbols;
}

export function parseNodeOutput(source) {
  if (typeof source !== 'string' || Buffer.byteLength(source, 'utf8') > MAX_OUTPUT_BYTES) return [];
  const parsed = [];
  let priorEnd = 0;
  let searchFrom = 0;
  while (true) {
    const opening = source.indexOf('```', searchFrom);
    if (opening < 0) break;
    const openingLineEnd = source.indexOf('\n', opening + 3);
    if (openingLineEnd < 0) break;
    const contentStart = openingLineEnd + 1;
    const closing = source.indexOf('\n```', contentStart);
    if (closing < 0) break;
    const contentEnd = source[closing - 1] === '\r' ? closing - 1 : closing;
    const heading = source.slice(priorEnd, opening);
    const content = source.slice(contentStart, contentEnd);
    priorEnd = closing + 4;
    searchFrom = priorEnd;
    const nameMatch = [...heading.matchAll(/^\*\*([^*\r\n]+)\*\* \(([^)\r\n]+)\)\s*$/gm)].at(-1);
    const locationMatch = [...heading.matchAll(/^\*\*Location:\*\* (.+):(\d+)\s*$/gm)].at(-1);
    if (!nameMatch || !locationMatch || !SAFE_SYMBOL.test(nameMatch[1])) continue;
    const file = locationMatch[1];
    const startLine = Number(locationMatch[2]);
    if (!safePath(file) || !Number.isSafeInteger(startLine) || startLine < 1) continue;

    const sourceLines = content.split(/\r?\n/);
    const lineNumbers = [];
    let complete = sourceLines.length > 0;
    for (const sourceLine of sourceLines) {
      const numbered = /^(\d+)\t/.exec(sourceLine);
      if (!numbered) {
        complete = false;
        break;
      }
      lineNumbers.push(Number(numbered[1]));
    }
    if (
      !complete ||
      lineNumbers[0] !== startLine ||
      lineNumbers.some((line, index) => index > 0 && line !== lineNumbers[index - 1] + 1)
    ) continue;
    parsed.push(Object.freeze({
      file,
      name: nameMatch[1],
      kind: nameMatch[2],
      startLine,
      endLine: lineNumbers.at(-1),
    }));
  }
  const unique = new Map();
  for (const symbol of parsed) {
    unique.set(`${symbol.file}\0${symbol.name}\0${symbol.startLine}\0${symbol.endLine}`, symbol);
  }
  return [...unique.values()];
}

function emptyResult(reason = 'internal_context_unavailable') {
  return Object.freeze({
    available: false,
    status: 'unavailable',
    reason,
    cleanupComplete: true,
    evidence: '',
    relations: Object.freeze([]),
    byFile: Object.freeze({}),
    statusByFile: Object.freeze({}),
  });
}

function resultStatus(bySide) {
  const statuses = Object.values(bySide).filter(side => side.status !== 'not_required');
  const complete = statuses.filter(side => side.status === 'complete').length;
  if (complete === statuses.length && statuses.length > 0) return 'complete';
  if (complete > 0 || statuses.some(side => side.status === 'partial')) return 'partial';
  return 'unavailable';
}

function boundedLimits(limits = {}) {
  const totalMs = Number.isFinite(limits.maxTotalMs)
    ? Math.max(1, Math.min(MAX_TOTAL_MS, limits.maxTotalMs))
    : MAX_TOTAL_MS;
  return {
    maxTotalMs: totalMs,
    timeoutMs: Number.isFinite(limits.timeoutMs)
      ? Math.max(1, Math.min(MAX_COMMAND_MS, limits.timeoutMs))
      : MAX_COMMAND_MS,
    maxBuffer: Number.isFinite(limits.maxBuffer)
      ? Math.max(1, Math.min(MAX_OUTPUT_BYTES, limits.maxBuffer))
      : MAX_OUTPUT_BYTES,
  };
}

function recordFile(record) {
  return record.side === 'base'
    ? (record.oldPath ?? record.path)
    : (record.newPath ?? record.path);
}

function safeRunResult(value) {
  if (!value || typeof value !== 'object') {
    return { status: 'unavailable', stdout: '', reason: 'runner_result_invalid', cleanupComplete: true };
  }
  return {
    status: value.status === 'complete' ? 'complete' : 'unavailable',
    stdout: typeof value.stdout === 'string' ? value.stdout : '',
    reason: typeof value.reason === 'string' ? value.reason : null,
    cleanupComplete: value.cleanupComplete !== false,
  };
}

export async function buildStructuralContext({
  context,
  cliPath = 'codegraph',
  root = process.cwd(),
  runCommand,
  isolationProbe = probeIsolatedCodeGraph,
  readTree,
  readBlob,
  imageIdentity = process.env.OCR_CODEGRAPH_IMAGE_ID,
  limits,
  now = () => performance.now(),
} = {}) {
  const internal = context?.internalContext ?? context;
  const selection = internal?.verifiedSelection;
  if (
    !internal ||
    !Array.isArray(internal.records) ||
    !internal.snapshots ||
    selection?.complete !== true ||
    !Array.isArray(selection.reviewableFiles) ||
    !Array.isArray(selection.excludedFiles)
  ) return emptyResult('internal_context_unavailable');
  if (internal.records.length === 0) return emptyResult('no_changed_records');
  if (
    !SHA_PATTERN.test(internal.snapshots.headSha ?? '') ||
    (internal.records.some(record => record?.side === 'base') &&
      !SHA_PATTERN.test(internal.snapshots.mergeBaseSha ?? ''))
  ) return emptyResult('snapshot_identity_invalid');

  if (selection.excludedFiles.some(file =>
    file?.status === 'renamed' && !safePath(file.oldPath))) {
    return emptyResult('internal_context_unavailable');
  }
  const reviewable = new Set(selection.reviewableFiles.map(file => file?.path).filter(safePath));
  const excluded = new Set(
    selection.excludedFiles.flatMap(file => [file?.path, file?.oldPath]).filter(safePath),
  );
  for (const record of internal.records) {
    if (!record || !excluded.has(record.path)) continue;
    for (const path of [record.oldPath, record.newPath]) {
      if (safePath(path)) excluded.add(path);
    }
  }
  const statusByFile = {};
  const recordsByFile = new Map();
  for (const record of internal.records) {
    if (
      !record ||
      typeof record.id !== 'string' ||
      !['base', 'head'].includes(record.side) ||
      !safePath(record.path) ||
      !safePath(recordFile(record)) ||
      !reviewable.has(record.path)
    ) {
      continue;
    }
    let fileRecords = recordsByFile.get(record.path);
    if (!fileRecords) {
      fileRecords = [];
      recordsByFile.set(record.path, fileRecords);
    }
    fileRecords.push(record);
    statusByFile[record.path] ??= null;
  }
  const filePaths = [...recordsByFile.keys()];
  if (filePaths.length === 0) return emptyResult('no_reviewable_line_records');

  const analyzedFiles = new Set(filePaths.slice(0, MAX_FILES));
  for (const file of filePaths) {
    if (!analyzedFiles.has(file)) {
      statusByFile[file] = Object.freeze({
        status: 'unavailable',
        reason: 'file_limit',
        selected: Object.freeze([]),
        unresolved: Object.freeze(recordsByFile.get(file).map(record => ({
          recordId: record.id, reason: 'FILE_LIMIT',
        }))),
        bySide: Object.freeze({}),
      });
    }
  }

  const requestedSides = ['head', 'base'].filter(side =>
    filePaths.slice(0, MAX_FILES).some(file =>
      recordsByFile.get(file).some(record => record.side === side)));
  const clock = typeof now === 'function' ? now : () => performance.now();
  const effectiveLimits = boundedLimits(limits);
  const startedAt = clock();
  const deadline = startedAt + effectiveLimits.maxTotalMs;
  const remainingMs = () => Math.max(0, Math.floor(deadline - clock()));
  const workRoot = await fs.promises.mkdtemp(join(tmpdir(), 'ocr-codegraph-'));
  const allSymbols = [];
  const allImpacts = [];
  const relations = [];
  const evidenceRecords = [];
  const byFile = {};
  let cleanupComplete = true;
  let fatalCleanup = false;
  const sideState = new Map();
  const repositoryRoot = resolve(root);
  const treeReader = readTree ?? gitTreeReader(repositoryRoot);
  const blobReader = readBlob ?? gitBlobReader(repositoryRoot);
  const isolatedRun = runCommand ?? (async (_cliPath, cliArgs, options) =>
    runIsolatedCodeGraph({
      snapshot: options.snapshot,
      cliArgs,
      indexRoot: options.indexRoot,
      imageIdentity: options.imageIdentity,
      supplementalGroupIds: options.supplementalGroupIds,
      limits: { timeoutMs: options.timeoutMs, maxBuffer: options.maxBuffer },
      isolationVerified: options.isolationVerified,
    }));

  try {
    for (const side of requestedSides) {
      if (remainingMs() <= 0) {
        sideState.set(side, {
          status: 'unavailable', reason: 'total_timeout', issues: ['TOTAL_TIMEOUT'],
        });
        continue;
      }
      const commitSha = side === 'base'
        ? internal.snapshots.mergeBaseSha
        : internal.snapshots.headSha;
      const snapshotRoot = join(workRoot, `snapshot-${side}`);
      const indexRoot = join(workRoot, `index-${side}`);
      let snapshot;
      try {
        await fs.promises.mkdir(indexRoot, { recursive: false, mode: 0o770 });
        await fs.promises.chmod(indexRoot, 0o770);
        snapshot = await materializeSnapshot({
          commitSha,
          side,
          readTree: sha => treeReader(sha, remainingMs()),
          readBlob: (objectId, sha) => blobReader(objectId, sha, remainingMs()),
          destination: snapshotRoot,
          excludedPaths: [...excluded],
          budgetAvailable: () => remainingMs() > 0,
        });
      } catch {
        sideState.set(side, {
          status: 'unavailable',
          reason: remainingMs() <= 0 ? 'total_timeout' : 'snapshot_unavailable',
          issues: [remainingMs() <= 0 ? 'TOTAL_TIMEOUT' : 'SNAPSHOT_UNAVAILABLE'],
        });
        continue;
      }

      if (
        remainingMs() <= 0 ||
        snapshot.issues.includes('SNAPSHOT_TOTAL_TIMEOUT')
      ) {
        sideState.set(side, {
          status: 'unavailable', reason: 'total_timeout', issues: ['TOTAL_TIMEOUT'],
        });
        continue;
      }

      const state = {
        status: snapshot.issues.length > 0 ? 'partial' : 'complete',
        reason: snapshot.issues.length > 0 ? 'snapshot_partial' : null,
        issues: [...snapshot.issues],
        snapshot,
        indexRoot,
        supplementalGroupIds: [...new Set([
          (await fs.promises.stat(snapshot.root)).gid,
          (await fs.promises.stat(indexRoot)).gid,
        ])].filter(groupId => groupId !== SANDBOX_GID).sort((left, right) => left - right),
      };
      sideState.set(side, state);

      let probeResult;
      try {
        probeResult = safeRunResult(await isolationProbe({
          snapshot,
          indexRoot,
          supplementalGroupIds: state.supplementalGroupIds,
          imageIdentity,
          limits: {
            ...effectiveLimits,
            timeoutMs: Math.min(effectiveLimits.timeoutMs, remainingMs()),
          },
        }));
      } catch {
        probeResult = { status: 'unavailable', stdout: '', reason: 'probe_failed', cleanupComplete: true };
      }
      if (probeResult.cleanupComplete === false) {
        cleanupComplete = false;
        fatalCleanup = true;
        state.status = 'unavailable';
        state.reason = 'cleanup_failed';
        break;
      }
      if (probeResult.status !== 'complete') {
        state.status = 'unavailable';
        state.reason = probeResult.reason ?? 'isolation_unverified';
        continue;
      }
      if (remainingMs() <= 0) {
        state.status = 'unavailable';
        state.reason = 'total_timeout';
        if (!state.issues.includes('TOTAL_TIMEOUT')) state.issues.push('TOTAL_TIMEOUT');
        continue;
      }

      let initResult;
      try {
        initResult = safeRunResult(await isolatedRun(cliPath, [
          'init', '--yes', '--local-only', '/workspace',
        ], {
          snapshot,
          indexRoot,
          supplementalGroupIds: state.supplementalGroupIds,
          imageIdentity,
          timeoutMs: Math.min(effectiveLimits.timeoutMs, MAX_COMMAND_MS, remainingMs()),
          maxBuffer: effectiveLimits.maxBuffer,
          isolationVerified: true,
        }));
      } catch (error) {
        initResult = { status: 'unavailable', stdout: '', reason: errorReason(error), cleanupComplete: true };
      }
      if (initResult.cleanupComplete === false) {
        cleanupComplete = false;
        fatalCleanup = true;
        state.status = 'unavailable';
        state.reason = 'cleanup_failed';
        break;
      }
      if (initResult.status !== 'complete') {
        state.status = 'unavailable';
        state.reason = initResult.reason ?? 'index_unavailable';
      }
    }

    const symbolCallCounts = new Map();
    for (const reviewPath of filePaths.slice(0, MAX_FILES)) {
      if (fatalCleanup) break;
      const fileRecords = recordsByFile.get(reviewPath);
      const bySide = {};
      const selectedForFile = [];
      const unresolvedForFile = [];
      const fileSymbols = [];
      const fileImpacts = [];

      for (const side of ['head', 'base']) {
        const sideRecords = fileRecords.filter(record => record.side === side);
        if (sideRecords.length === 0) {
          bySide[side] = {
            status: 'not_required', reason: null, selected: [], unresolved: [],
          };
          continue;
        }
        const state = sideState.get(side);
        if (!state || state.status === 'unavailable') {
          bySide[side] = {
            status: 'unavailable',
            reason: state?.reason ?? 'side_unavailable',
            selected: [],
            unresolved: sideRecords.map(record => ({ recordId: record.id, reason: 'SIDE_UNAVAILABLE' })),
          };
          unresolvedForFile.push(...bySide[side].unresolved);
          continue;
        }
        const sidePath = recordFile(sideRecords[0]);
        if (!state.snapshot.blobManifest.some(entry => entry.path === sidePath)) {
          bySide[side] = {
            status: 'unavailable',
            reason: 'target_blob_unavailable',
            selected: [],
            unresolved: sideRecords.map(record => ({ recordId: record.id, reason: 'TARGET_BLOB_UNAVAILABLE' })),
          };
          unresolvedForFile.push(...bySide[side].unresolved);
          continue;
        }
        if (remainingMs() <= 0) {
          bySide[side] = {
            status: 'unavailable',
            reason: 'total_timeout',
            selected: [],
            unresolved: sideRecords.map(record => ({ recordId: record.id, reason: 'TOTAL_TIMEOUT' })),
          };
          unresolvedForFile.push(...bySide[side].unresolved);
          continue;
        }

        const sideIssueReasons = [];
        const invoke = async args => {
          try {
            return safeRunResult(await isolatedRun(cliPath, args, {
              snapshot: state.snapshot,
              indexRoot: state.indexRoot,
              supplementalGroupIds: state.supplementalGroupIds,
              imageIdentity,
              timeoutMs: Math.min(effectiveLimits.timeoutMs, MAX_COMMAND_MS, remainingMs()),
              maxBuffer: effectiveLimits.maxBuffer,
              isolationVerified: true,
            }));
          } catch (error) {
            return {
              status: 'unavailable', stdout: '', reason: errorReason(error), cleanupComplete: true,
            };
          }
        };
        const symbolOutput = await invoke([
          'node', '--file', sidePath, '--symbols-only', '-p', '/workspace',
        ]);
        if (symbolOutput.cleanupComplete === false) {
          cleanupComplete = false;
          fatalCleanup = true;
          bySide[side] = {
            status: 'unavailable', reason: 'cleanup_failed', selected: [],
            unresolved: sideRecords.map(record => ({ recordId: record.id, reason: 'CLEANUP_FAILED' })),
          };
          unresolvedForFile.push(...bySide[side].unresolved);
          break;
        }
        if (symbolOutput.status !== 'complete') {
          bySide[side] = {
            status: 'unavailable',
            reason: symbolOutput.reason ?? 'symbol_inventory_unavailable',
            selected: [],
            unresolved: sideRecords.map(record => ({ recordId: record.id, reason: 'SYMBOL_INVENTORY_UNAVAILABLE' })),
          };
          unresolvedForFile.push(...bySide[side].unresolved);
          continue;
        }

        const inventory = parseSymbolInventory(symbolOutput.stdout, sidePath, side);
        if (inventory.length === 0) {
          bySide[side] = {
            status: 'unavailable', reason: 'symbols_unavailable', selected: [],
            unresolved: sideRecords.map(record => ({ recordId: record.id, reason: 'SYMBOLS_UNAVAILABLE' })),
          };
          unresolvedForFile.push(...bySide[side].unresolved);
          continue;
        }

        const ranges = [];
        let rangeIssue = false;
        for (const symbol of inventory) {
          if (remainingMs() <= 0) {
            rangeIssue = true;
            break;
          }
          const callsUsed = symbolCallCounts.get(side) ?? 0;
          if (callsUsed >= MAX_SYMBOLS_PER_SIDE) {
            rangeIssue = true;
            break;
          }
          symbolCallCounts.set(side, callsUsed + 1);
          const nodeOutput = await invoke([
            'node', symbol.name, '--file', sidePath, '-p', '/workspace',
          ]);
          if (nodeOutput.cleanupComplete === false) {
            cleanupComplete = false;
            fatalCleanup = true;
            // Keep the original reason; a boundary violation is recorded even
            // when cleanup also fails so both events remain observable.
            sideIssueReasons.push(nodeOutput.reason ?? 'cleanup_failed');
            rangeIssue = true;
            break;
          }
          if (nodeOutput.status !== 'complete') {
            sideIssueReasons.push(nodeOutput.reason ?? 'symbol_range_unavailable');
            rangeIssue = true;
            continue;
          }
          for (const range of parseNodeOutput(nodeOutput.stdout)) {
            if (
              range.file === sidePath &&
              range.name === symbol.name &&
              range.startLine === symbol.startLine
            ) {
              ranges.push({
                ...symbol,
                id: null,
                qualifiedName: null,
                startLine: range.startLine,
                endLine: range.endLine,
              });
            }
          }
        }
        const resolved = resolveChangedSymbols({ records: sideRecords, symbols: ranges });
        const sourceBlob = state.snapshot.blobManifest.find(entry => entry.path === sidePath);
        const snapshotIdentity = Object.freeze({
          side,
          commitSha: state.snapshot.commitSha,
        });
        const sourceProvenance = Object.freeze({
          mode: sourceBlob.mode,
          blobId: sourceBlob.objectId,
        });
        const sideSelected = resolved.selected.map(item => {
          const selected = Object.freeze({
            ...item,
            line: item.startLine,
            certainty: 'observed',
            snapshot: snapshotIdentity,
            source: sourceProvenance,
          });
          evidenceRecords.push(Object.freeze({
            kind: 'symbol',
            snapshot: snapshotIdentity,
            location: Object.freeze({
              path: item.file,
              startLine: item.startLine,
              endLine: item.endLine,
            }),
            symbol: Object.freeze({
              name: item.name,
              qualifiedName: item.qualifiedName,
              kind: item.kind,
              id: item.symbolId,
            }),
            role: 'changed',
            relations: Object.freeze([]),
            certainty: 'observed',
            source: sourceProvenance,
          }));
          return selected;
        });
        const sideUnresolved = [
          ...resolved.unresolved,
          ...(rangeIssue ? sideRecords.map(record => ({
            recordId: record.id, reason: 'SOURCE_RANGE_INCOMPLETE',
          })) : []),
        ];

        const impactCache = new Map();
        for (const selected of sideSelected) {
          const key = `${selected.file}\0${selected.name}\0${selected.startLine}`;
          if (impactCache.has(key)) continue;
          if (remainingMs() <= 0) {
            sideIssueReasons.push('timeout');
            sideUnresolved.push({ recordId: selected.recordId, reason: 'IMPACT_TIMEOUT' });
            continue;
          }
          impactCache.set(key, true);
          const impactOutput = await invoke([
            'impact', selected.name, '--json', '-d', '2', '-f', selected.file, '-p', '/workspace',
          ]);
          if (impactOutput.cleanupComplete === false) {
            cleanupComplete = false;
            fatalCleanup = true;
            sideIssueReasons.push(impactOutput.reason ?? 'cleanup_failed');
            break;
          }
          if (impactOutput.status !== 'complete') {
            sideIssueReasons.push(impactOutput.reason ?? 'impact_unavailable');
            sideUnresolved.push({ recordId: selected.recordId, reason: 'IMPACT_UNAVAILABLE' });
            continue;
          }
          try {
            const parsed = parseImpactJson(impactOutput.stdout, {
              maxSymbols: MAX_SYMBOLS_PER_SIDE,
              anchor: { file: selected.file, name: selected.name, startLine: selected.startLine },
            });
            fileImpacts.push(parsed);
            allImpacts.push(parsed);
            for (const issue of parsed.issues) {
              sideUnresolved.push({
                recordId: selected.recordId,
                reason: `IMPACT_${issue}`,
              });
            }
            for (const relation of parsed.relations) {
              const from = Object.freeze({
                id: relation.from.id,
                path: relation.from.file,
                name: relation.from.name,
                kind: relation.from.kind,
                startLine: relation.from.line,
                endLine: relation.from.line,
              });
              const to = Object.freeze({
                id: relation.to.id,
                path: relation.to.file,
                name: relation.to.name,
                kind: relation.to.kind,
                startLine: relation.to.line,
                endLine: relation.to.line,
              });
              const relationValue = Object.freeze({
                from: relation.from.file,
                to: relation.to.file,
                kind: relation.kind,
                direction: relation.direction,
                fromSymbol: relation.from.name,
                toSymbol: relation.to.name,
                confidence: relation.confidence,
                snapshot: snapshotIdentity,
                fromNode: from,
                toNode: to,
                depth: null,
                certainty: 'observed',
                source: sourceProvenance,
              });
              relations.push(relationValue);
              evidenceRecords.push(Object.freeze({
                kind: 'relation',
                snapshot: snapshotIdentity,
                location: Object.freeze({
                  path: selected.file,
                  startLine: selected.startLine,
                  endLine: selected.endLine,
                }),
                symbol: Object.freeze({
                  name: selected.name,
                  qualifiedName: selected.qualifiedName,
                  kind: selected.kind,
                  id: selected.symbolId,
                }),
                role: 'related',
                relations: Object.freeze([Object.freeze({
                  kind: relation.kind,
                  from,
                  to,
                  direction: relation.direction,
                  depth: null,
                  confidence: relation.confidence,
                })]),
                certainty: 'observed',
                source: sourceProvenance,
              }));
            }
          } catch {
            sideUnresolved.push({ recordId: selected.recordId, reason: 'IMPACT_INVALID' });
          }
        }

        const sideStatus = sideUnresolved.length === 0 && state.status === 'complete'
          ? 'complete'
          : sideSelected.length > 0 || state.status === 'partial' ? 'partial' : 'unavailable';
        // Boundary-classified failures win over ordinary analysis deficiencies
        // so compile-time classification can terminate instead of falling back.
        const sideReason = sideStatus === 'complete'
          ? null
          : preferBoundaryReason([...sideIssueReasons, state.reason]);
        bySide[side] = {
          status: sideStatus,
          reason: sideReason,
          selected: sideSelected,
          unresolved: sideUnresolved,
        };
        selectedForFile.push(...sideSelected);
        unresolvedForFile.push(...sideUnresolved);
        fileSymbols.push(...sideSelected);
      }

      const fileStatus = resultStatus(bySide);
      const fileEvidence = buildStructuralEvidence({
        symbols: fileSymbols,
        impacts: fileImpacts,
      });
      if (fileSymbols.length > 0 || fileImpacts.length > 0) {
        byFile[reviewPath] = fileEvidence;
        allSymbols.push(...fileSymbols.map(symbol => ({
          file: symbol.file, name: symbol.name, line: symbol.line,
        })));
      }
      statusByFile[reviewPath] = Object.freeze({
        status: fileStatus,
        reason: fileStatus === 'complete' ? null : 'structural_evidence_partial',
        selected: Object.freeze(selectedForFile),
        unresolved: Object.freeze(unresolvedForFile),
        bySide: Object.freeze(Object.fromEntries(Object.entries(bySide).map(([side, value]) => [
          side, Object.freeze({
            ...value,
            selected: Object.freeze(value.selected),
            unresolved: Object.freeze(value.unresolved),
          }),
        ]))),
      });
    }
  } finally {
    try {
      await fs.promises.rm(workRoot, { recursive: true, force: true });
    } catch {
      cleanupComplete = false;
      fatalCleanup = true;
    }
  }

  const available = allSymbols.length > 0 || allImpacts.length > 0;
  const statuses = Object.values(statusByFile);
  const completeCount = statuses.filter(item => item?.status === 'complete').length;
  const overallStatus = fatalCleanup
    ? 'unavailable'
    : completeCount === statuses.length && statuses.length > 0
      ? 'complete'
      : completeCount > 0 || available ? 'partial' : 'unavailable';
  const uniqueRelations = new Map();
  for (const relation of relations) {
    uniqueRelations.set(
      `${relation.snapshot.side}\0${relation.snapshot.commitSha}\0${relation.from}\0${relation.to}\0${relation.kind}\0${relation.fromSymbol}\0${relation.toSymbol}`,
      relation,
    );
  }
  const propagatedReasons = statuses.flatMap(item => [
    ...(item?.bySide ? Object.values(item.bySide).map(side => side?.reason) : []),
    item?.reason,
  ]);
  return Object.freeze({
    available: available && !fatalCleanup,
    status: overallStatus,
    reason: fatalCleanup
      ? 'cleanup_failed'
      : preferBoundaryReason(propagatedReasons, null),
    cleanupComplete,
    evidence: available && !fatalCleanup
      ? buildStructuralEvidence({ symbols: allSymbols, impacts: allImpacts })
      : '',
    evidenceRecords: Object.freeze(fatalCleanup ? [] : evidenceRecords),
    relations: Object.freeze([...uniqueRelations.values()]),
    byFile: Object.freeze(byFile),
    statusByFile: Object.freeze(statusByFile),
  });
}

function unavailable() {
  return emptyResult('structural_context_unavailable');
}

if (process.argv[1] && import.meta.url === `file://${process.argv[1]}`) {
  try {
    const contextPath = process.env.OCR_INTERNAL_CONTEXT_PATH;
    const outputPath = process.env.OCR_STRUCTURAL_PATH;
    if (!contextPath || !outputPath) throw new Error('OCR_STRUCTURAL_PATHS_REQUIRED');
    const context = JSON.parse(fs.readFileSync(contextPath, 'utf8'));
    const result = await buildStructuralContext({
      context,
      root: process.env.OCR_TARGET_ROOT ?? process.cwd(),
      imageIdentity: process.env.OCR_CODEGRAPH_IMAGE_ID,
    });
    fs.writeFileSync(outputPath, JSON.stringify(result));
    if (process.env.GITHUB_OUTPUT) {
      fs.appendFileSync(process.env.GITHUB_OUTPUT,
        `cleanup_safe=${result.cleanupComplete ? 'true' : 'false'}\n`);
    }
    console.log(`Structural context: status=${result.status} files=${Object.keys(result.statusByFile).length}`);
    if (!result.available || !result.cleanupComplete) {
      console.error(result.cleanupComplete
        ? 'STRUCTURAL_CONTEXT_UNAVAILABLE'
        : 'CODEGRAPH_CLEANUP_FAILED');
      process.exitCode = 1;
    }
  } catch {
    console.error('STRUCTURAL_CONTEXT_UNAVAILABLE');
    try {
      if (process.env.OCR_STRUCTURAL_PATH) {
        fs.writeFileSync(process.env.OCR_STRUCTURAL_PATH, JSON.stringify(unavailable()));
      }
      if (process.env.GITHUB_OUTPUT) {
        fs.appendFileSync(process.env.GITHUB_OUTPUT, 'cleanup_safe=false\n');
      }
    } catch { /* best effort */ }
    process.exitCode = 1;
  }
}
