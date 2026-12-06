import assert from 'node:assert/strict';
import { execFile as nodeExecFile } from 'node:child_process';
import fs from 'node:fs';
import { lstat, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';
import * as structural from './build-structural-context.mjs';
const { parseSymbolMap, hunksFromDiff, buildStructuralContext } = structural;
const execFile = promisify(nodeExecFile);

function expectedRuntimeCommand(cliArgs) {
  return [
    '-i',
    'PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin',
    'HOME=/tmp',
    'TMPDIR=/tmp',
    'LANG=C.UTF-8',
    'CODEGRAPH_TELEMETRY=0',
    'node',
    '/opt/codegraph/node_modules/@colbymchenry/codegraph/npm-shim.js',
    ...cliArgs,
  ];
}

test('parseSymbolMap reads the pinned node --symbols-only output', () => {
  const source = readFileSync(new URL('./fixtures/codegraph-symbols-1.6.7.txt', import.meta.url), 'utf8');
  assert.deepEqual(parseSymbolMap(source, 'a.js'), [
    { file: 'a.js', name: 'run', line: 1, endLine: 1 },
    { file: 'a.js', name: 'caller', line: 2, endLine: 2 },
  ]);
});

test('hunksFromDiff maps git hunks to new-side line ranges', () => {
  const diff = 'diff --git a/a.js b/a.js\n@@ -1,2 +1,3 @@\n+x\n+y\n';
  assert.deepEqual(hunksFromDiff(diff), [{ file: 'a.js', startLine: 1, endLine: 3 }]);
});

test('structural context is unavailable when no impacts were parsed', async () => {
  const source = readFileSync(new URL('./fixtures/codegraph-impact-1.6.7.json', import.meta.url), 'utf8');
  const unavailable = await buildStructuralContext({
    context: { diff: '', reviewable_files: [] },
    runCommand: () => source,
  });
  assert.equal(unavailable.available, false);
});

test('parseNodeOutput extracts the complete source range observed from CodeGraph 1.6.7', () => {
  assert.equal(typeof structural.parseNodeOutput, 'function',
    'the pinned node source output parser must be available');
  const source = readFileSync(new URL('./fixtures/codegraph-node-1.6.7.txt', import.meta.url), 'utf8');
  assert.deepEqual(structural.parseNodeOutput(source), [
    { file: 'src/a.js', name: 'target', kind: 'function', startLine: 3, endLine: 135 },
  ]);

  const truncated = source.replace('134\t  return helper(value130);', '134\t  return helper(value130);').replace('135\t}', '');
  assert.deepEqual(structural.parseNodeOutput(truncated), [],
    'a non-contiguous or incomplete source block must not become a confirmed range');
});

test('parseNodeOutput handles repeated unterminated fence markers within the bounded output size', () => {
  const unterminated = '```'.repeat(10_000);
  assert.equal(Buffer.byteLength(unterminated, 'utf8') < 1024 * 1024, true);
  assert.deepEqual(structural.parseNodeOutput(unterminated), []);
});

test('materializeSnapshot copies only safe regular Git blobs into a non-executable passive tree', async () => {
  assert.equal(typeof structural.materializeSnapshot, 'function',
    'the passive Git snapshot builder must be available');
  const root = await mkdtemp(join(tmpdir(), 'codegraph-snapshot-test-'));
  const destination = join(root, 'head');
  const blobReads = [];
  const previousUmask = process.umask(0o077);
  let result;
  try {
    result = await structural.materializeSnapshot({
      commitSha: 'a'.repeat(40),
      side: 'head',
      destination,
      readTree: async commitSha => {
        assert.equal(commitSha, 'a'.repeat(40));
        return [
          { mode: '100644', type: 'blob', objectId: '1'.repeat(40), path: 'src/changed.js' },
          { mode: '100755', type: 'blob', objectId: '2'.repeat(40), path: 'bin/tool.js' },
          { mode: '120000', type: 'blob', objectId: '3'.repeat(40), path: 'external-link' },
          { mode: '160000', type: 'commit', objectId: '4'.repeat(40), path: 'vendor/module' },
          { mode: '100644', type: 'blob', objectId: '5'.repeat(40), path: '../escape.js' },
          { mode: '100644', type: 'blob', objectId: '6'.repeat(40), path: '.git/config' },
          { mode: '100644', type: 'blob', objectId: '7'.repeat(40), path: '.codegraph/config.json' },
          { mode: '100644', type: 'blob', objectId: '8'.repeat(40), path: '.opencodereview/rules.json' },
          { mode: '100644', type: 'blob', objectId: '9'.repeat(40), path: '.env.production' },
          { mode: '100644', type: 'blob', objectId: 'a'.repeat(40), path: 'docs/excluded.md' },
          { mode: '100644', type: 'blob', objectId: 'b'.repeat(40), path: 'src/generated/client.ts' },
        ];
      },
      readBlob: async objectId => {
        blobReads.push(objectId);
        return Buffer.from(`blob ${objectId}\n`);
      },
      excludedPaths: ['docs/excluded.md'],
    });
  } finally {
    process.umask(previousUmask);
  }

  try {
    assert.equal(result.root, destination);
    assert.equal((await lstat(destination)).mode & 0o777, 0o750);
    assert.equal((await lstat(join(destination, 'src'))).mode & 0o777, 0o750);
    assert.equal((await lstat(join(destination, 'src/changed.js'))).mode & 0o777, 0o440);
    assert.equal((await lstat(join(destination, '.codegraph'))).mode & 0o777, 0o550);
    assert.deepEqual(result.blobManifest.map(({ path, mode, side }) => ({ path, mode, side })), [
      { path: 'src/changed.js', mode: '100644', side: 'head' },
      { path: 'bin/tool.js', mode: '100755', side: 'head' },
    ]);
    assert.deepEqual(blobReads, ['1'.repeat(40), '2'.repeat(40)],
      'unsafe, generated, configured, and excluded paths must not be read as blobs');
    assert.equal(await readFile(join(destination, 'src/changed.js'), 'utf8'), `blob ${'1'.repeat(40)}\n`);
    assert.equal((await lstat(join(destination, 'bin/tool.js'))).mode & 0o111, 0,
      'snapshot files must be non-executable regardless of Git mode');
    assert.equal(result.issues.length >= 6, true);
    assert.ok(result.issues.includes('SNAPSHOT_GENERATED_PATH_EXCLUDED'));
    await assert.rejects(() => lstat(join(root, 'escape.js')), { code: 'ENOENT' });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('materializeSnapshot removes a file when its final permission check fails', async () => {
  const root = await mkdtemp(join(tmpdir(), 'codegraph-snapshot-chmod-test-'));
  const destination = join(root, 'head');
  const filePath = join(destination, 'src/changed.js');
  const originalChmod = fs.promises.chmod;
  fs.promises.chmod = async (path, mode) => {
    if (path === filePath) throw new Error('simulated chmod failure');
    return originalChmod(path, mode);
  };
  let result;
  try {
    result = await structural.materializeSnapshot({
      commitSha: 'a'.repeat(40),
      side: 'head',
      destination,
      readTree: async () => [{
        mode: '100644', type: 'blob', objectId: '1'.repeat(40), path: 'src/changed.js',
      }],
      readBlob: async () => Buffer.from('snapshot content'),
    });
  } finally {
    fs.promises.chmod = originalChmod;
  }

  try {
    assert.ok(result.issues.includes('SNAPSHOT_WRITE_FAILED'));
    assert.deepEqual(result.blobManifest, []);
    await assert.rejects(() => lstat(filePath), { code: 'ENOENT' });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('buildStructuralContext does not use a snapshot when failed-file cleanup cannot be confirmed', async () => {
  const root = await mkdtemp(join(tmpdir(), 'codegraph-snapshot-cleanup-failure-test-'));
  const originalChmod = fs.promises.chmod;
  const originalRm = fs.promises.rm;
  let probeCalls = 0;
  let codeGraphCalls = 0;
  fs.promises.chmod = async (path, mode) => {
    if (String(path).endsWith('/src/a.js')) throw new Error('simulated chmod failure');
    return originalChmod(path, mode);
  };
  fs.promises.rm = async (path, options) => {
    if (String(path).endsWith('/src/a.js')) throw new Error('simulated residue cleanup failure');
    return originalRm(path, options);
  };
  try {
    const result = await buildStructuralContext({
      context: {
        snapshots: { headSha: 'c'.repeat(40) },
        verifiedSelection: {
          complete: true,
          reviewableFiles: [{ path: 'src/a.js', status: 'modified' }],
          excludedFiles: [],
        },
        records: [
          { id: 'add-a', path: 'src/a.js', newPath: 'src/a.js', side: 'head', line: 1, kind: 'add' },
        ],
      },
      root,
      imageIdentity: `sha256:${'d'.repeat(64)}`,
      readTree: async () => [{
        mode: '100644', type: 'blob', objectId: '1'.repeat(40), path: 'src/a.js',
      }],
      readBlob: async () => Buffer.from('source'),
      isolationProbe: async () => {
        probeCalls += 1;
        return { status: 'complete', cleanupComplete: true };
      },
      runCommand: async () => {
        codeGraphCalls += 1;
        return { status: 'complete', stdout: '', cleanupComplete: true };
      },
    });

    assert.equal(result.status, 'unavailable');
    assert.equal(result.statusByFile['src/a.js'].bySide.head.reason, 'snapshot_unavailable');
    assert.equal(probeCalls, 0);
    assert.equal(codeGraphCalls, 0);
  } finally {
    fs.promises.chmod = originalChmod;
    fs.promises.rm = originalRm;
    await rm(root, { recursive: true, force: true });
  }
});

test('tree collision checks scale with path depth and still reject parent paths', async () => {
  const root = await mkdtemp(join(tmpdir(), 'codegraph-snapshot-collision-test-'));
  const destination = join(root, 'head');
  const entries = [
    ...Array.from({ length: 1_000 }, (_, index) => ({
      mode: '100644',
      type: 'blob',
      objectId: index.toString(16).padStart(40, '0'),
      path: `src/file-${String(index).padStart(4, '0')}.js`,
    })),
    { mode: '100644', type: 'blob', objectId: 'a'.repeat(40), path: 'src/parent' },
    { mode: '100644', type: 'blob', objectId: 'b'.repeat(40), path: 'src/parent/child.js' },
  ];
  const originalStartsWith = String.prototype.startsWith;
  let startsWithCalls = 0;
  String.prototype.startsWith = function countedStartsWith(...args) {
    startsWithCalls += 1;
    return originalStartsWith.apply(this, args);
  };
  let result;
  try {
    result = await structural.materializeSnapshot({
      commitSha: 'a'.repeat(40),
      side: 'head',
      destination,
      readTree: async () => entries,
      readBlob: async () => Buffer.from('x'),
    });
  } finally {
    String.prototype.startsWith = originalStartsWith;
    await rm(root, { recursive: true, force: true });
  }

  assert.ok(startsWithCalls < entries.length * 20,
    `path-prefix comparisons must be bounded, got ${startsWithCalls}`);
  assert.ok(result.issues.includes('SNAPSHOT_PATH_COLLISION'));
  assert.equal(result.blobManifest.length, 1_000);
});

test('buildStructuralContext resolves a long changed function independently in base and head snapshots', async () => {
  const root = await mkdtemp(join(tmpdir(), 'codegraph-context-test-'));
  const nodeSource = readFileSync(new URL('./fixtures/codegraph-node-1.6.7.txt', import.meta.url), 'utf8');
  const calls = [];
  const commits = { base: 'b'.repeat(40), head: 'c'.repeat(40) };
  const ids = { base: 'function:base-target', head: 'function:head-target' };
  const impactFor = side => JSON.stringify({
    symbol: 'target',
    targets: [{
      name: 'target', kind: 'function', filePath: 'src/a.js', startLine: 3, id: ids[side],
    }],
    definitions: [{
      definition: {
        name: 'target', kind: 'function', filePath: 'src/a.js', startLine: 3, id: ids[side],
      },
      roots: [ids[side]],
      affected: [
        { id: ids[side], name: 'target', kind: 'function', filePath: 'src/a.js', startLine: 3 },
        { id: `${side}-caller`, name: 'caller', kind: 'function', filePath: 'src/b.js', startLine: 2 },
      ],
      edges: [{
        source: `${side}-caller`, target: ids[side], kind: 'calls',
        metadata: { confidence: 0.9 },
      }],
    }],
    affected: [{ name: 'caller', kind: 'function', filePath: 'src/b.js', startLine: 2 }],
  });

  try {
    const result = await buildStructuralContext({
      context: {
        snapshots: {
          baseTipSha: 'a'.repeat(40), mergeBaseSha: commits.base, headSha: commits.head,
        },
        verifiedSelection: { complete: true, reviewableFiles: [{ path: 'src/a.js', status: 'modified' }], excludedFiles: [] },
        records: [
          { id: 'add-120', path: 'src/a.js', oldPath: 'src/a.js', newPath: 'src/a.js', side: 'head', line: 120, kind: 'add' },
          { id: 'delete-120', path: 'src/a.js', oldPath: 'src/a.js', newPath: 'src/a.js', side: 'base', line: 120, kind: 'delete' },
        ],
      },
      root,
      imageIdentity: `sha256:${'d'.repeat(64)}`,
      readTree: async commitSha => [{
        mode: '100644', type: 'blob',
        objectId: commitSha === commits.base ? '1'.repeat(40) : '2'.repeat(40),
        path: 'src/a.js',
      }],
      readBlob: async objectId => Buffer.from(`synthetic ${objectId}\n`),
      isolationProbe: async ({ snapshot, indexRoot, supplementalGroupIds }) => {
        assert.equal((await lstat(snapshot.root)).mode & 0o777, 0o750);
        assert.equal((await lstat(indexRoot)).mode & 0o777, 0o770);
        const hostGroupIds = [...new Set([
          (await stat(snapshot.root)).gid,
          (await stat(indexRoot)).gid,
        ])].filter(gid => gid !== 65532).sort((left, right) => left - right);
        assert.deepEqual(supplementalGroupIds, hostGroupIds);
        return {
          status: 'complete', stdout: '', reason: null, cleanupComplete: true,
          side: snapshot.side, indexRoot,
        };
      },
      runCommand: async (_cliPath, args, options) => {
        calls.push({ args, options });
        const side = options.snapshot.side;
        if (args[0] === 'init') return { status: 'complete', stdout: '', reason: null, cleanupComplete: true };
        if (args[0] === 'node' && args.includes('--symbols-only')) {
          return { status: 'complete', stdout: '- `target` (function) (value) — :3\n', reason: null, cleanupComplete: true };
        }
        if (args[0] === 'node') {
          return { status: 'complete', stdout: nodeSource, reason: null, cleanupComplete: true };
        }
        if (args[0] === 'impact') {
          return { status: 'complete', stdout: impactFor(side), reason: null, cleanupComplete: true };
        }
        throw new Error(`unexpected CodeGraph command: ${args[0]}`);
      },
    });

    assert.equal(result.available, true);
    assert.equal(result.statusByFile['src/a.js'].status, 'complete');
    assert.deepEqual(result.statusByFile['src/a.js'].selected.map(item => ({
      recordId: item.recordId,
      side: item.side,
      startLine: item.startLine,
      endLine: item.endLine,
      snapshot: item.snapshot,
      source: item.source,
    })), [
      {
        recordId: 'add-120', side: 'head', startLine: 3, endLine: 135,
        snapshot: { side: 'head', commitSha: commits.head },
        source: { mode: '100644', blobId: '2'.repeat(40) },
      },
      {
        recordId: 'delete-120', side: 'base', startLine: 3, endLine: 135,
        snapshot: { side: 'base', commitSha: commits.base },
        source: { mode: '100644', blobId: '1'.repeat(40) },
      },
    ]);
    assert.deepEqual(result.relations.map(item => item.snapshot).sort((left, right) =>
      left.side.localeCompare(right.side)), [
      { side: 'base', commitSha: commits.base },
      { side: 'head', commitSha: commits.head },
    ]);
    const initCalls = calls.filter(call => call.args[0] === 'init');
    assert.deepEqual(initCalls.map(call => call.options.snapshot.side).sort(), ['base', 'head']);
    assert.notEqual(initCalls[0].options.indexRoot, initCalls[1].options.indexRoot,
      'base and head must use isolated CodeGraph indexes');
    assert.ok(calls.every(call => call.options.timeoutMs <= 5000 && call.options.maxBuffer <= 1024 * 1024));
    assert.match(result.evidence, /target caller/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('buildStructuralContext keeps head evidence when base CodeGraph analysis fails', async () => {
  const root = await mkdtemp(join(tmpdir(), 'codegraph-partial-context-test-'));
  const nodeSource = readFileSync(new URL('./fixtures/codegraph-node-1.6.7.txt', import.meta.url), 'utf8');
  try {
    const result = await buildStructuralContext({
      context: {
        snapshots: { mergeBaseSha: 'b'.repeat(40), headSha: 'c'.repeat(40) },
        verifiedSelection: { complete: true, reviewableFiles: [{ path: 'src/a.js', status: 'modified' }], excludedFiles: [] },
        records: [
          { id: 'add-120', path: 'src/a.js', newPath: 'src/a.js', side: 'head', line: 120, kind: 'add' },
          { id: 'delete-120', path: 'src/a.js', oldPath: 'src/a.js', side: 'base', line: 120, kind: 'delete' },
        ],
      },
      root,
      imageIdentity: `sha256:${'d'.repeat(64)}`,
      readTree: async commitSha => [{
        mode: '100644', type: 'blob', objectId: commitSha === 'b'.repeat(40) ? '1'.repeat(40) : '2'.repeat(40),
        path: 'src/a.js',
      }],
      readBlob: async () => Buffer.from('synthetic source\n'),
      isolationProbe: async ({ snapshot }) => ({
        status: 'complete', stdout: '', reason: null, cleanupComplete: true, side: snapshot.side,
      }),
      runCommand: async (_cliPath, args, options) => {
        if (options.snapshot.side === 'base') {
          return { status: 'unavailable', stdout: '', reason: 'timeout', cleanupComplete: true };
        }
        if (args[0] === 'init') return { status: 'complete', stdout: '', reason: null, cleanupComplete: true };
        if (args[0] === 'node' && args.includes('--symbols-only')) {
          return { status: 'complete', stdout: '- `target` (function) (value) — :3\n', reason: null, cleanupComplete: true };
        }
        if (args[0] === 'node') return { status: 'complete', stdout: nodeSource, reason: null, cleanupComplete: true };
        const targetId = 'function:head-target';
        const target = {
          id: targetId, name: 'target', kind: 'function',
          filePath: 'src/a.js', startLine: 3,
        };
        return {
          status: 'complete',
          stdout: JSON.stringify({
            symbol: 'target',
            targets: [target],
            definitions: [{
              definition: target,
              roots: [targetId],
              affected: [target],
              edges: [],
            }],
            affected: [],
          }),
          reason: null,
          cleanupComplete: true,
        };
      },
    });

    assert.equal(result.available, true);
    assert.equal(result.statusByFile['src/a.js'].status, 'partial');
    assert.equal(result.statusByFile['src/a.js'].bySide.base.status, 'unavailable');
    assert.equal(result.statusByFile['src/a.js'].bySide.head.status, 'complete');
    assert.match(result.evidence, /changed src\/a\.js:target/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('a partial-only CodeGraph side remains available as partial', async () => {
  const root = await mkdtemp(join(tmpdir(), 'codegraph-partial-only-test-'));
  const nodeSource = readFileSync(new URL('./fixtures/codegraph-node-1.6.7.txt', import.meta.url), 'utf8');
  const commitSha = 'c'.repeat(40);
  const targetId = 'function:head-target';
  try {
    const result = await buildStructuralContext({
      context: {
        snapshots: { headSha: commitSha },
        verifiedSelection: {
          complete: true,
          reviewableFiles: [{ path: 'src/a.js', status: 'modified' }],
          excludedFiles: [],
        },
        records: [
          { id: 'add-120', path: 'src/a.js', newPath: 'src/a.js', side: 'head', line: 120, kind: 'add' },
        ],
      },
      root,
      imageIdentity: `sha256:${'d'.repeat(64)}`,
      readTree: async () => [
        { mode: '100644', type: 'blob', objectId: '1'.repeat(40), path: 'src/a.js' },
        { mode: '120000', type: 'blob', objectId: '2'.repeat(40), path: 'unsupported-link' },
      ],
      readBlob: async () => Buffer.from('synthetic source\n'),
      isolationProbe: async () => ({
        status: 'complete', stdout: '', reason: null, cleanupComplete: true,
      }),
      runCommand: async (_cliPath, args) => {
        if (args[0] === 'init') return { status: 'complete', stdout: '', cleanupComplete: true };
        if (args[0] === 'node' && args.includes('--symbols-only')) {
          return {
            status: 'complete',
            stdout: '- `target` (function) (value) — :3\n',
            cleanupComplete: true,
          };
        }
        if (args[0] === 'node') {
          return { status: 'complete', stdout: nodeSource, cleanupComplete: true };
        }
        return {
          status: 'complete',
          stdout: JSON.stringify({
            symbol: 'target',
            targets: [{
              name: 'target', kind: 'function', filePath: 'src/a.js',
              startLine: 3, id: targetId,
            }],
            definitions: [{
              definition: {
                name: 'target', kind: 'function', filePath: 'src/a.js',
                startLine: 3, id: targetId,
              },
              roots: [targetId],
              affected: [{
                id: targetId, name: 'target', kind: 'function',
                filePath: 'src/a.js', startLine: 3,
              }],
              edges: [],
            }],
            affected: [],
          }),
          cleanupComplete: true,
        };
      },
    });

    assert.equal(result.available, true);
    assert.equal(result.statusByFile['src/a.js'].status, 'partial');
    assert.equal(result.statusByFile['src/a.js'].bySide.head.status, 'partial');
    assert.deepEqual(result.statusByFile['src/a.js'].selected.map(item => item.recordId), ['add-120']);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('missing impact anchor IDs preserve changed-symbol evidence and mark the side partial', async () => {
  const root = await mkdtemp(join(tmpdir(), 'codegraph-anchor-missing-test-'));
  const nodeSource = readFileSync(new URL('./fixtures/codegraph-node-1.6.7.txt', import.meta.url), 'utf8');
  const commitSha = 'c'.repeat(40);
  try {
    const result = await buildStructuralContext({
      context: {
        snapshots: { headSha: commitSha },
        verifiedSelection: {
          complete: true,
          reviewableFiles: [{ path: 'src/a.js', status: 'modified' }],
          excludedFiles: [],
        },
        records: [
          { id: 'add-120', path: 'src/a.js', newPath: 'src/a.js', side: 'head', line: 120, kind: 'add' },
        ],
      },
      root,
      imageIdentity: `sha256:${'d'.repeat(64)}`,
      readTree: async () => [
        { mode: '100644', type: 'blob', objectId: '1'.repeat(40), path: 'src/a.js' },
      ],
      readBlob: async () => Buffer.from('synthetic source\n'),
      isolationProbe: async () => ({
        status: 'complete', stdout: '', reason: null, cleanupComplete: true,
      }),
      runCommand: async (_cliPath, args) => {
        if (args[0] === 'init') return { status: 'complete', stdout: '', cleanupComplete: true };
        if (args[0] === 'node' && args.includes('--symbols-only')) {
          return {
            status: 'complete',
            stdout: '- `target` (function) (value) — :3\n',
            cleanupComplete: true,
          };
        }
        if (args[0] === 'node') {
          return { status: 'complete', stdout: nodeSource, cleanupComplete: true };
        }
        return {
          status: 'complete',
          stdout: JSON.stringify({
            symbol: 'target',
            targets: [{
              name: 'target', kind: 'function', filePath: 'src/a.js', startLine: 3,
            }],
            definitions: [{
              definition: {
                name: 'target', kind: 'function', filePath: 'src/a.js', startLine: 3,
              },
              roots: [],
              affected: [{
                name: 'target', kind: 'function', filePath: 'src/a.js', startLine: 3,
              }],
              edges: [],
            }],
            affected: [],
          }),
          cleanupComplete: true,
        };
      },
    });

    assert.equal(result.available, true);
    assert.equal(result.statusByFile['src/a.js'].status, 'partial');
    assert.equal(result.statusByFile['src/a.js'].bySide.head.status, 'partial');
    assert.deepEqual(result.statusByFile['src/a.js'].selected.map(item => item.recordId), ['add-120']);
    assert.ok(result.statusByFile['src/a.js'].bySide.head.unresolved.some(item =>
      item.recordId === 'add-120' && item.reason === 'IMPACT_ANCHOR_ID_MISSING'));
    assert.match(result.evidence, /changed src\/a\.js:target/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('buildStructuralContext caps structural analysis at 60 target files without dropping records', async () => {
  const root = await mkdtemp(join(tmpdir(), 'codegraph-file-limit-test-'));
  const records = Array.from({ length: 61 }, (_, index) => ({
    id: `change-${index}`, path: `src/file-${index}.js`, newPath: `src/file-${index}.js`,
    side: 'head', line: 1, kind: 'add',
  }));
  const calls = [];
  try {
    const result = await buildStructuralContext({
      context: {
        snapshots: { headSha: 'c'.repeat(40) },
        verifiedSelection: { complete: true, reviewableFiles: records.map(record => ({ path: record.path, status: 'modified' })), excludedFiles: [] },
        records,
      },
      root,
      imageIdentity: `sha256:${'d'.repeat(64)}`,
      readTree: async () => records.map((record, index) => ({
        mode: '100644', type: 'blob', objectId: index.toString(16).padStart(40, '0'), path: record.path,
      })),
      readBlob: async () => Buffer.from('synthetic source\n'),
      isolationProbe: async ({ snapshot }) => ({
        status: 'complete', stdout: '', reason: null, cleanupComplete: true, side: snapshot.side,
      }),
      runCommand: async (_cliPath, args, options) => {
        calls.push({ args, options });
        if (args[0] === 'init') return { status: 'complete', stdout: '', reason: null, cleanupComplete: true };
        return { status: 'complete', stdout: '', reason: null, cleanupComplete: true };
      },
    });

    assert.equal(Object.keys(result.statusByFile).length, 61);
    assert.equal(calls.filter(call => call.args[0] === 'node').length, 60);
    assert.equal(result.statusByFile['src/file-60.js'].reason, 'file_limit');
    assert.equal(result.statusByFile['src/file-60.js'].status, 'unavailable');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('buildStructuralContext stops snapshot work at the 180-second total budget', async () => {
  const root = await mkdtemp(join(tmpdir(), 'codegraph-total-timeout-test-'));
  let clock = 0;
  let blobReads = 0;
  let probes = 0;
  let commands = 0;
  try {
    const result = await buildStructuralContext({
      context: {
        snapshots: { headSha: 'c'.repeat(40) },
        verifiedSelection: {
          complete: true,
          reviewableFiles: [{ path: 'src/a.js', status: 'modified' }],
          excludedFiles: [],
        },
        records: [
          { id: 'add-1', path: 'src/a.js', newPath: 'src/a.js', side: 'head', line: 1, kind: 'add' },
        ],
      },
      root,
      imageIdentity: `sha256:${'d'.repeat(64)}`,
      readTree: async () => {
        clock = 180_001;
        return [{ mode: '100644', type: 'blob', objectId: '1'.repeat(40), path: 'src/a.js' }];
      },
      readBlob: async () => { blobReads += 1; return Buffer.from('source'); },
      now: () => clock,
      isolationProbe: async () => { probes += 1; return { status: 'complete' }; },
      runCommand: async () => { commands += 1; return { status: 'complete', stdout: '' }; },
    });

    assert.equal(result.status, 'unavailable');
    assert.equal(result.statusByFile['src/a.js'].status, 'unavailable');
    assert.equal(result.statusByFile['src/a.js'].bySide.head.reason, 'total_timeout');
    assert.equal(blobReads, 0);
    assert.equal(probes, 0);
    assert.equal(commands, 0);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('buildStructuralContext bounds the isolation probe by the remaining total budget', async () => {
  const root = await mkdtemp(join(tmpdir(), 'codegraph-probe-budget-test-'));
  let clock = 0;
  let probeTimeout;
  let runCommands = 0;
  try {
    await buildStructuralContext({
      context: {
        snapshots: { headSha: 'c'.repeat(40) },
        verifiedSelection: {
          complete: true,
          reviewableFiles: [{ path: 'src/a.js', status: 'modified' }],
          excludedFiles: [],
        },
        records: [
          { id: 'add-1', path: 'src/a.js', newPath: 'src/a.js', side: 'head', line: 1, kind: 'add' },
        ],
      },
      root,
      imageIdentity: `sha256:${'d'.repeat(64)}`,
      readTree: async () => {
        clock = 179_900;
        return [{ mode: '100644', type: 'blob', objectId: '1'.repeat(40), path: 'src/a.js' }];
      },
      readBlob: async () => Buffer.from('source'),
      now: () => clock,
      isolationProbe: async ({ limits }) => {
        probeTimeout = limits.timeoutMs;
        return { status: 'unavailable', reason: 'probe_failed', cleanupComplete: true };
      },
      runCommand: async () => {
        runCommands += 1;
        throw new Error('CodeGraph must not start when the isolation probe fails');
      },
    });

    assert.equal(probeTimeout, 100);
    assert.equal(runCommands, 0, 'a failed probe must prevent init and all CodeGraph commands');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('buildStructuralContext does not start init after the deadline expires during the probe', async () => {
  const root = await mkdtemp(join(tmpdir(), 'codegraph-probe-expired-test-'));
  let clock = 0;
  let runCommands = 0;
  try {
    const result = await buildStructuralContext({
      context: {
        snapshots: { headSha: 'c'.repeat(40) },
        verifiedSelection: {
          complete: true,
          reviewableFiles: [{ path: 'src/a.js', status: 'modified' }],
          excludedFiles: [],
        },
        records: [
          { id: 'add-1', path: 'src/a.js', newPath: 'src/a.js', side: 'head', line: 1, kind: 'add' },
        ],
      },
      root,
      imageIdentity: `sha256:${'d'.repeat(64)}`,
      limits: { maxTotalMs: 100 },
      readTree: async () => [{
        mode: '100644', type: 'blob', objectId: '1'.repeat(40), path: 'src/a.js',
      }],
      readBlob: async () => Buffer.from('source'),
      now: () => clock,
      isolationProbe: async () => {
        clock = 101;
        return { status: 'complete', cleanupComplete: true };
      },
      runCommand: async () => {
        runCommands += 1;
        return { status: 'complete', stdout: '', cleanupComplete: true };
      },
    });

    assert.equal(runCommands, 0);
    assert.equal(result.statusByFile['src/a.js'].bySide.head.status, 'unavailable');
    assert.equal(result.statusByFile['src/a.js'].bySide.head.reason, 'total_timeout');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('buildStructuralContext marks unresolved impact when the deadline expires after range resolution', async () => {
  const root = await mkdtemp(join(tmpdir(), 'codegraph-impact-expired-test-'));
  const nodeSource = readFileSync(new URL('./fixtures/codegraph-node-1.6.7.txt', import.meta.url), 'utf8');
  let clock = 0;
  let impactCalls = 0;
  try {
    const result = await buildStructuralContext({
      context: {
        snapshots: { headSha: 'c'.repeat(40) },
        verifiedSelection: {
          complete: true,
          reviewableFiles: [{ path: 'src/a.js', status: 'modified' }],
          excludedFiles: [],
        },
        records: [
          { id: 'add-1', path: 'src/a.js', newPath: 'src/a.js', side: 'head', line: 120, kind: 'add' },
        ],
      },
      root,
      imageIdentity: `sha256:${'d'.repeat(64)}`,
      limits: { maxTotalMs: 100 },
      readTree: async () => [{
        mode: '100644', type: 'blob', objectId: '1'.repeat(40), path: 'src/a.js',
      }],
      readBlob: async () => Buffer.from('source'),
      now: () => clock,
      isolationProbe: async () => ({ status: 'complete', cleanupComplete: true }),
      runCommand: async (_cliPath, args) => {
        if (args[0] === 'init') return { status: 'complete', stdout: '', cleanupComplete: true };
        if (args[0] === 'node' && args.includes('--symbols-only')) {
          return {
            status: 'complete',
            stdout: '- `target` (function) (value) — :3\n',
            cleanupComplete: true,
          };
        }
        if (args[0] === 'node') {
          clock = 101;
          return { status: 'complete', stdout: nodeSource, cleanupComplete: true };
        }
        if (args[0] === 'impact') impactCalls += 1;
        return { status: 'complete', stdout: '', cleanupComplete: true };
      },
    });

    const side = result.statusByFile['src/a.js'].bySide.head;
    assert.equal(impactCalls, 0, 'an impact query must not start after the deadline');
    assert.equal(side.status, 'partial');
    assert.ok(side.unresolved.some(item =>
      item.recordId === 'add-1' && item.reason === 'IMPACT_TIMEOUT'));
    assert.equal(result.status, 'partial');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('buildStructuralContext stops initializing sides after probe cleanup fails', async () => {
  const root = await mkdtemp(join(tmpdir(), 'codegraph-probe-cleanup-stop-test-'));
  const baseSha = 'b'.repeat(40);
  const headSha = 'c'.repeat(40);
  const treeReads = [];
  const probedSides = [];
  const initializedSides = [];
  try {
    const result = await buildStructuralContext({
      context: {
        snapshots: { mergeBaseSha: baseSha, headSha },
        verifiedSelection: {
          complete: true,
          reviewableFiles: [{ path: 'src/a.js', status: 'modified' }],
          excludedFiles: [],
        },
        records: [
          { id: 'add-a', path: 'src/a.js', newPath: 'src/a.js', side: 'head', line: 1, kind: 'add' },
          { id: 'delete-a', path: 'src/a.js', oldPath: 'src/a.js', side: 'base', line: 1, kind: 'delete' },
        ],
      },
      root,
      imageIdentity: `sha256:${'d'.repeat(64)}`,
      readTree: async commitSha => {
        treeReads.push(commitSha);
        return [{
          mode: '100644', type: 'blob', objectId: commitSha === baseSha ? '1'.repeat(40) : '2'.repeat(40),
          path: 'src/a.js',
        }];
      },
      readBlob: async () => Buffer.from('source'),
      isolationProbe: async ({ snapshot }) => {
        probedSides.push(snapshot.side);
        return snapshot.side === 'head'
          ? { status: 'unavailable', reason: 'cleanup_failed', cleanupComplete: false }
          : { status: 'complete', cleanupComplete: true };
      },
      runCommand: async (_cliPath, args, options) => {
        if (args[0] === 'init') initializedSides.push(options.snapshot.side);
        return { status: 'complete', stdout: '', cleanupComplete: true };
      },
    });

    assert.deepEqual(probedSides, ['head']);
    assert.deepEqual(treeReads, [headSha]);
    assert.deepEqual(initializedSides, []);
    assert.equal(result.status, 'unavailable');
    assert.equal(result.cleanupComplete, false);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('buildStructuralContext excludes the old path of an excluded rename from snapshots', async () => {
  const root = await mkdtemp(join(tmpdir(), 'codegraph-excluded-rename-test-'));
  const baseSha = 'b'.repeat(40);
  const headSha = 'c'.repeat(40);
  const blobReads = [];
  try {
    await buildStructuralContext({
      context: {
        snapshots: { mergeBaseSha: baseSha, headSha },
        verifiedSelection: {
          complete: true,
          reviewableFiles: [{ path: 'src/a.js', status: 'modified' }],
          excludedFiles: [{
            path: 'docs/new-private.md', oldPath: 'docs/old-private.md',
            status: 'renamed', exclude_reason: 'policy',
          }],
        },
        records: [
          { id: 'add-a', path: 'src/a.js', newPath: 'src/a.js', side: 'head', line: 1, kind: 'add' },
          { id: 'delete-a', path: 'src/a.js', oldPath: 'src/a.js', side: 'base', line: 1, kind: 'delete' },
        ],
      },
      root,
      imageIdentity: `sha256:${'d'.repeat(64)}`,
      readTree: async commitSha => commitSha === baseSha
        ? [
          { mode: '100644', type: 'blob', objectId: '1'.repeat(40), path: 'src/a.js' },
          { mode: '100644', type: 'blob', objectId: '2'.repeat(40), path: 'docs/old-private.md' },
        ]
        : [
          { mode: '100644', type: 'blob', objectId: '3'.repeat(40), path: 'src/a.js' },
          { mode: '100644', type: 'blob', objectId: '4'.repeat(40), path: 'docs/new-private.md' },
        ],
      readBlob: async objectId => {
        blobReads.push(objectId);
        return Buffer.from('source');
      },
      isolationProbe: async () => ({
        status: 'unavailable', reason: 'probe_failed', cleanupComplete: true,
      }),
      runCommand: async () => {
        throw new Error('CodeGraph must not start after a failed probe');
      },
    });

    assert.ok(!blobReads.includes('2'.repeat(40)),
      'the excluded rename source must not be read from the base snapshot');
    assert.ok(!blobReads.includes('4'.repeat(40)),
      'the excluded rename destination must not be read from the head snapshot');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('structural context entrypoint fails closed when it cannot report cleanup state', async () => {
  const root = await mkdtemp(join(tmpdir(), 'codegraph-entrypoint-failure-test-'));
  const contextPath = join(root, 'invalid-context.json');
  const resultPath = join(root, 'structural-context.json');
  const outputPath = join(root, 'github-output');
  try {
    await writeFile(contextPath, '{invalid json');
    await writeFile(outputPath, '');
    await assert.rejects(() => execFile(process.execPath, [
      new URL('./build-structural-context.mjs', import.meta.url).pathname,
    ], {
      encoding: 'utf8',
      env: {
        ...process.env,
        OCR_INTERNAL_CONTEXT_PATH: contextPath,
        OCR_STRUCTURAL_PATH: resultPath,
        GITHUB_OUTPUT: outputPath,
      },
    }));

    assert.match(await readFile(outputPath, 'utf8'), /(?:^|\n)cleanup_safe=false(?:\n|$)/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('runIsolatedCodeGraph refuses execution until a Docker isolation probe is verified', async () => {
  assert.equal(typeof structural.runIsolatedCodeGraph, 'function',
    'the isolated CodeGraph runner must be available');
  let invocations = 0;
  const result = await structural.runIsolatedCodeGraph({
    snapshot: { root: '/tmp/snapshot-head', side: 'head' },
    cliArgs: ['node', '--file', 'src/changed.js', '--symbols-only', '-p', '/workspace'],
    indexRoot: '/tmp/index-head',
    imageIdentity: `sha256:${'a'.repeat(64)}`,
    runner: async () => { invocations += 1; return { stdout: '' }; },
  });

  assert.equal(result.status, 'unavailable');
  assert.equal(result.reason, 'isolation_unverified');
  assert.equal(invocations, 0, 'an unverified sandbox must never start CodeGraph');
});

test('isolation probe runs in a fresh process without parent-module bindings', async () => {
  const root = await mkdtemp(join(tmpdir(), 'codegraph-probe-script-test-'));
  const snapshot = { root: join(root, 'snapshot'), side: 'head' };
  const indexRoot = join(root, 'index');
  const imageIdentity = `sha256:${'a'.repeat(64)}`;
  const supplementalGroupIds = [1001];
  let createArgs;
  let probeOutput = '';
  let probeProcessError = null;
  const runner = async args => {
    if (args[0] === 'image') return { stdout: `${imageIdentity}\n` };
    if (args[0] === 'create') {
      createArgs = args;
      return { stdout: 'container-id\n' };
    }
    if (args[0] === 'inspect') {
      const command = createArgs.slice(createArgs.indexOf(imageIdentity) + 1);
      return {
        stdout: JSON.stringify([{
          Image: imageIdentity,
          Config: {
            User: '65532:65532',
            Entrypoint: ['/usr/bin/env'],
            WorkingDir: '/workspace',
            Cmd: command,
          },
          HostConfig: {
            NetworkMode: 'none',
            IpcMode: 'private',
            PidMode: 'private',
            ReadonlyRootfs: true,
            Privileged: false,
            CapDrop: ['ALL'],
            SecurityOpt: ['no-new-privileges:true'],
            Memory: 536870912,
            CpuQuota: 100000,
            CpuPeriod: 100000,
            PidsLimit: 128,
            GroupAdd: supplementalGroupIds.map(String),
            Devices: [],
            Tmpfs: { '/tmp': 'rw,noexec,nosuid,nodev,size=67108864' },
          },
          Mounts: [
            { Type: 'bind', Source: snapshot.root, Destination: '/workspace', RW: false },
            { Type: 'bind', Source: indexRoot, Destination: '/workspace/.codegraph', RW: true },
          ],
        }]),
      };
    }
    if (args[0] === 'start') {
      const command = createArgs.slice(createArgs.indexOf(imageIdentity) + 1);
      const nodeIndex = command.indexOf('node');
      const env = Object.fromEntries(command.slice(1, nodeIndex).map(value => {
        const separator = value.indexOf('=');
        return [value.slice(0, separator), value.slice(separator + 1)];
      }));
      const bootstrap = `
        const Module = require('node:module');
        const { EventEmitter } = require('node:events');
        const originalLoad = Module._load;
        Module._load = function(request, parent, isMain) {
          if (request === 'node:fs') return {
            readFileSync(path) {
              if (path === '/opt/codegraph/node_modules/@colbymchenry/codegraph/package.json') {
                return '{"version":"1.6.7"}';
              }
              throw new Error('unexpected probe file read');
            },
            writeFileSync(path) {
              if (path === '/workspace/.ocr-isolation-source-probe') {
                throw new Error('source mount is read-only');
              }
              if (path !== '/workspace/.codegraph/.ocr-isolation-index-probe') {
                throw new Error('unexpected probe file write');
              }
            },
            unlinkSync() {},
            existsSync() { return false; },
          };
          if (request === 'node:net') return {
            createConnection() {
              const socket = new EventEmitter();
              socket.setTimeout = () => socket;
              socket.destroy = () => {};
              const once = socket.once.bind(socket);
              socket.once = (event, callback) => {
                once(event, callback);
                if (event === 'error') process.nextTick(() => socket.emit('error', new Error('blocked')));
                return socket;
              };
              return socket;
            },
          };
          return originalLoad.call(this, request, parent, isMain);
        };
        process.getuid = () => 65532;
      `;
      try {
        const child = await execFile(process.execPath, [
          '-e',
          `${bootstrap}\n${command[nodeIndex + 2]}`,
          command[nodeIndex + 3],
        ], { encoding: 'utf8', env });
        probeOutput = child.stdout;
      } catch (error) {
        probeProcessError = error;
      }
      return { stdout: probeOutput };
    }
    if (args[0] === 'rm') return { stdout: '' };
    throw new Error(`unexpected Docker operation ${args[0]}`);
  };

  try {
    const originalUnlink = fs.promises.unlink;
    let cleanupFailureResult;
    try {
      fs.promises.unlink = async () => {
        throw new Error('simulated canary cleanup failure');
      };
      cleanupFailureResult = await structural.probeIsolatedCodeGraph({
        snapshot,
        indexRoot,
        imageIdentity,
        supplementalGroupIds,
        runner,
      });
    } finally {
      fs.promises.unlink = originalUnlink;
    }

    assert.equal(cleanupFailureResult.status, 'unavailable');
    assert.equal(cleanupFailureResult.reason, 'cleanup_failed');
    assert.equal(cleanupFailureResult.cleanupComplete, false);

    const result = await structural.probeIsolatedCodeGraph({
      snapshot,
      indexRoot,
      imageIdentity,
      supplementalGroupIds,
      runner,
    });

    assert.equal(probeProcessError, null,
      `the embedded isolation probe must run independently: ${probeProcessError?.stderr ?? ''}`);
    assert.equal(result.status, 'complete');
    assert.deepEqual(JSON.parse(probeOutput), {
      uid: 65532,
      envKeys: ['CODEGRAPH_TELEMETRY', 'HOME', 'LANG', 'PATH', 'TMPDIR'],
      sourceWritable: false,
      indexWritable: true,
      hostCanaryVisible: false,
      networkBlocked: true,
      codegraphVersion: '1.6.7',
    });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('runIsolatedCodeGraph verifies Docker confinement and removes its container', async () => {
  assert.equal(typeof structural.runIsolatedCodeGraph, 'function',
    'the isolated CodeGraph runner must be available');
  const imageIdentity = `sha256:${'a'.repeat(64)}`;
  const calls = [];
  const cliArgs = ['node', '--file', 'src/changed.js', '--symbols-only', '-p', '/workspace'];
  const inspect = [{
    Image: imageIdentity,
    Config: {
      User: '65532:65532',
      Entrypoint: ['/usr/bin/env'],
      WorkingDir: '/workspace',
      Cmd: expectedRuntimeCommand(cliArgs),
    },
    HostConfig: {
      NetworkMode: 'none',
      IpcMode: 'private',
      PidMode: 'private',
      ReadonlyRootfs: true,
      Privileged: false,
      CapDrop: ['ALL'],
      SecurityOpt: ['no-new-privileges:true'],
      Memory: 536870912,
      PidsLimit: 128,
      GroupAdd: ['1001'],
      Devices: [],
      Tmpfs: { '/tmp': 'rw,noexec,nosuid,nodev,size=67108864' },
      NanoCpus: 1000000000,
      CpuQuota: 0,
      CpuPeriod: 0,
    },
    Mounts: [
      { Type: 'bind', Source: '/tmp/snapshot-head', Destination: '/workspace', RW: false },
      { Type: 'bind', Source: '/tmp/index-head', Destination: '/workspace/.codegraph', RW: true },
    ],
  }];
  const runner = async (args, options) => {
    calls.push({ args, options });
    if (args[0] === 'image') return { stdout: `${imageIdentity}\n` };
    if (args[0] === 'create') return { stdout: 'container-id\n' };
    if (args[0] === 'inspect') return { stdout: JSON.stringify(inspect) };
    if (args[0] === 'start') return { stdout: 'observed CodeGraph output\n' };
    if (args[0] === 'rm') return { stdout: '' };
    throw new Error(`unexpected Docker operation ${args[0]}`);
  };

  const result = await structural.runIsolatedCodeGraph({
    snapshot: { root: '/tmp/snapshot-head', side: 'head' },
    cliArgs,
    indexRoot: '/tmp/index-head',
    supplementalGroupIds: [1001],
    imageIdentity,
    isolationVerified: true,
    limits: { timeoutMs: 75, maxBuffer: 2 * 1024 * 1024 },
    runner,
  });

  assert.deepEqual(result, {
    status: 'complete',
    stdout: 'observed CodeGraph output\n',
    reason: null,
    cleanupComplete: true,
  });
  const create = calls.find(call => call.args[0] === 'create').args;
  assert.ok(create.includes('--network'));
  assert.ok(create.includes('none'));
  assert.ok(create.includes('--read-only'));
  assert.ok(create.includes('--cap-drop'));
  assert.ok(create.includes('ALL'));
  assert.ok(create.includes('--security-opt'));
  assert.ok(create.includes('no-new-privileges:true'));
  assert.ok(!create.includes('--pid'),
    'Docker defaults to a private PID namespace; unsupported explicit "private" is omitted');
  assert.ok(create.includes('--ipc'));
  assert.ok(create.includes('--memory'));
  assert.ok(create.includes('--cpus'));
  assert.ok(create.includes('1'));
  assert.ok(create.includes('--pids-limit'));
  assert.ok(create.includes('--tmpfs'));
  assert.ok(create.includes('--pull=never'));
  assert.ok(create.includes('--user'));
  assert.ok(create.includes('65532:65532'));
  assert.deepEqual(
    create.flatMap((value, index) => value === '--group-add' ? [create[index + 1]] : []),
    ['1001'],
  );
  assert.ok(create.some(value => value.includes('src=/tmp/snapshot-head') &&
    value.includes('dst=/workspace') && value.endsWith('readonly')));
  assert.ok(create.some(value => value.includes('src=/tmp/index-head') &&
    value.includes('dst=/workspace/.codegraph') && !value.endsWith('readonly')));
  assert.ok(!create.some(value => /TOKEN|SECRET|CREDENTIAL|GITHUB/i.test(value)));
  assert.ok(calls.some(call => call.args[0] === 'rm' && call.args.includes('--force')));
  const start = calls.find(call => call.args[0] === 'start');
  assert.ok(start.options.timeout <= 75);
  assert.equal(start.options.maxBuffer, 1024 * 1024);
  assert.ok(calls
    .filter(call => ['image', 'create', 'inspect'].includes(call.args[0]))
    .every(call => call.options.timeout <= 75),
  'image identity checks and container setup must share the caller’s remaining budget');
});

test('runIsolatedCodeGraph blocks a mismatched Docker inspect and cleans up on timeout', async () => {
  assert.equal(typeof structural.runIsolatedCodeGraph, 'function',
    'the isolated CodeGraph runner must be available');
  const imageIdentity = `sha256:${'a'.repeat(64)}`;
  const createInspect = (networkMode, cliArgs) => [{
    Image: imageIdentity,
    Config: {
      User: '65532:65532',
      Entrypoint: ['/usr/bin/env'],
      WorkingDir: '/workspace',
      Cmd: expectedRuntimeCommand(cliArgs),
    },
    HostConfig: {
      NetworkMode: networkMode,
      IpcMode: 'private',
      PidMode: 'private',
      ReadonlyRootfs: true,
      Privileged: false,
      CapDrop: ['ALL'],
      SecurityOpt: ['no-new-privileges:true'],
      Memory: 536870912,
      PidsLimit: 128,
      GroupAdd: ['1001'],
      Devices: [],
      Tmpfs: { '/tmp': 'rw,noexec,nosuid,nodev,size=67108864' },
      NanoCpus: 1000000000,
      CpuQuota: 0,
      CpuPeriod: 0,
    },
    Mounts: [
      { Type: 'bind', Source: '/tmp/snapshot-head', Destination: '/workspace', RW: false },
      { Type: 'bind', Source: '/tmp/index-head', Destination: '/workspace/.codegraph', RW: true },
    ],
  }];

  for (const scenario of [
    { label: 'network mismatch', networkMode: 'bridge', startError: null, wantReason: 'isolation_mismatch' },
    { label: 'create timeout', networkMode: 'none', createError: Object.assign(new Error('timeout'), { code: 'ETIMEDOUT' }), startError: null, wantReason: 'timeout' },
    { label: 'timeout', networkMode: 'none', startError: Object.assign(new Error('timeout'), { code: 'ETIMEDOUT' }), wantReason: 'timeout' },
    {
      label: 'execFile SIGTERM timeout',
      networkMode: 'none',
      startError: Object.assign(new Error('timed out'), { signal: 'SIGTERM', killed: true }),
      wantReason: 'timeout',
    },
  ]) {
    const calls = [];
    const cliArgs = ['impact', 'changed', '--json', '-d', '2', '-p', '/workspace'];
    const result = await structural.runIsolatedCodeGraph({
      snapshot: { root: '/tmp/snapshot-head', side: 'head' },
      cliArgs,
      indexRoot: '/tmp/index-head',
      supplementalGroupIds: [1001],
      imageIdentity,
      isolationVerified: true,
      runner: async args => {
        calls.push(args);
        if (args[0] === 'image') return { stdout: `${imageIdentity}\n` };
        if (args[0] === 'create' && scenario.createError) throw scenario.createError;
        if (args[0] === 'create') return { stdout: 'container-id\n' };
        if (args[0] === 'inspect') return { stdout: JSON.stringify(createInspect(scenario.networkMode, cliArgs)) };
        if (args[0] === 'start' && scenario.startError) throw scenario.startError;
        if (args[0] === 'kill' || args[0] === 'rm') return { stdout: '' };
        return { stdout: '' };
      },
    });
    assert.equal(result.status, 'unavailable', scenario.label);
    assert.equal(result.reason, scenario.wantReason, scenario.label);
    assert.ok(calls.some(args => args[0] === 'rm' && args.includes('--force')),
      `${scenario.label} must remove its container`);
    if (scenario.startError) {
      assert.ok(calls.some(args => args[0] === 'kill'), 'a timed-out container must be killed');
    } else {
      assert.ok(!calls.some(args => args[0] === 'start'), 'an unverified container must not start');
    }
  }
});

test('runIsolatedCodeGraph reports cleanup failure after an inspect mismatch', async () => {
  const imageIdentity = `sha256:${'a'.repeat(64)}`;
  const cliArgs = ['impact', 'changed', '--json', '-d', '2', '-p', '/workspace'];
  const inspect = [{
    Image: imageIdentity,
    Config: {
      User: '65532:65532',
      Entrypoint: ['/usr/bin/env'],
      WorkingDir: '/workspace',
      Cmd: expectedRuntimeCommand(cliArgs),
    },
    HostConfig: {
      NetworkMode: 'bridge',
      IpcMode: 'private',
      PidMode: '',
      ReadonlyRootfs: true,
      Privileged: false,
      CapDrop: ['ALL'],
      SecurityOpt: ['no-new-privileges:true'],
      Memory: 536870912,
      NanoCpus: 1000000000,
      CpuQuota: 0,
      CpuPeriod: 0,
      PidsLimit: 128,
      GroupAdd: ['1001'],
      Devices: [],
      Tmpfs: { '/tmp': 'rw,noexec,nosuid,nodev,size=67108864' },
    },
    Mounts: [
      { Type: 'bind', Source: '/tmp/snapshot-head', Destination: '/workspace', RW: false },
      { Type: 'bind', Source: '/tmp/index-head', Destination: '/workspace/.codegraph', RW: true },
    ],
  }];
  const calls = [];
  const result = await structural.runIsolatedCodeGraph({
    snapshot: { root: '/tmp/snapshot-head', side: 'head' },
    cliArgs,
    indexRoot: '/tmp/index-head',
    supplementalGroupIds: [1001],
    imageIdentity,
    isolationVerified: true,
    runner: async args => {
      calls.push(args);
      if (args[0] === 'image') return { stdout: `${imageIdentity}\n` };
      if (args[0] === 'create') return { stdout: 'container-id\n' };
      if (args[0] === 'inspect') return { stdout: JSON.stringify(inspect) };
      if (args[0] === 'rm') throw new Error('cannot remove container');
      return { stdout: '' };
    },
  });

  assert.equal(result.status, 'unavailable');
  assert.equal(result.reason, 'cleanup_failed');
  assert.equal(result.cleanupComplete, false);
  assert.ok(calls.some(args => args[0] === 'rm' && args.includes('--force')));
  assert.ok(!calls.some(args => args[0] === 'start'));
});

import { preparePhaseACompilation } from './ocr-phase-a-workflow.mjs';

function phaseAContextFor(records) {
  const headSha = 'c'.repeat(40);
  return {
    internalContext: {
      snapshots: { baseTipSha: 'a'.repeat(40), mergeBaseSha: 'b'.repeat(40), headSha },
      verifiedSelection: {
        complete: true,
        reviewableFiles: [{ path: 'src/a.js', status: 'modified' }],
        excludedFiles: [],
      },
      records,
      fallbackDiff: '',
    },
    legacyContext: {
      base_ref: 'master',
      commit_sha: headSha,
      reviewable_files: [{ path: 'src/a.js', status: 'modified' }],
      excluded_files: [],
      rules: { schema_version: '1', groups: [] },
      diff: 'diff --git a/src/a.js b/src/a.js\n+++ b/src/a.js\n@@ -1 +1 @@\n+const target = 1;',
    },
  };
}

function nodeOutputFor(name, startLine, endLine) {
  const content = [];
  for (let line = startLine; line <= endLine; line += 1) {
    content.push(`${line}\tconst ${name} = ${line};`);
  }
  return [
    `**${name}** (function)`,
    `**Location:** src/a.js:${startLine}`,
    '```js',
    ...content,
    '```',
    '',
  ].join('\n');
}

function boundaryViolationFixture(failingRangeCommand) {
  return {
    isolationProbe: async () => ({ status: 'complete', stdout: '', reason: null, cleanupComplete: true }),
    runCommand: async (_cliPath, args, _options) => {
      if (args[0] === 'init') return { status: 'complete', stdout: '', reason: null, cleanupComplete: true };
      if (args[0] === 'node' && args.includes('--symbols-only')) {
        return {
          status: 'complete',
          stdout: '- `target` (function) (value) — :3\n- `other` (function) (value) — :7\n',
          reason: null,
          cleanupComplete: true,
        };
      }
      return failingRangeCommand(args);
    },
  };
}

test('a boundary violation during symbol range resolution stays terminal instead of collapsing to evidence_partial', async () => {
  const root = await mkdtemp(join(tmpdir(), 'codegraph-range-boundary-test-'));
  try {
    const result = await buildStructuralContext({
      context: {
        snapshots: { baseTipSha: 'a'.repeat(40), mergeBaseSha: 'b'.repeat(40), headSha: 'c'.repeat(40) },
        verifiedSelection: { complete: true, reviewableFiles: [{ path: 'src/a.js', status: 'modified' }], excludedFiles: [] },
        records: [
          { id: 'add-3', path: 'src/a.js', oldPath: 'src/a.js', newPath: 'src/a.js', side: 'head', line: 3, kind: 'add', content: 'const target = 3;' },
        ],
      },
      root,
      imageIdentity: `sha256:${'d'.repeat(64)}`,
      readTree: async () => [{ mode: '100644', type: 'blob', objectId: '2'.repeat(40), path: 'src/a.js' }],
      readBlob: async () => Buffer.from('synthetic source\n'),
      ...boundaryViolationFixture(() =>
        ({ status: 'unavailable', stdout: '', reason: 'runner_result_invalid', cleanupComplete: true })),
    });

    assert.equal(result.statusByFile['src/a.js'].bySide.head.reason, 'runner_result_invalid');
    assert.equal(result.reason, 'runner_result_invalid');
    // Terminal classification: the boundary reason must abort compilation with
    // no model execution and no Legacy fallback.
    assert.throws(() => preparePhaseACompilation({
      requestedMode: 'enabled',
      routingMode: 'enforce',
      routingAuthorized: true,
      context: phaseAContextFor([
        { id: 'add-3', path: 'src/a.js', newPath: 'src/a.js', side: 'head', line: 3, kind: 'add', content: 'const target = 3;' },
      ]),
      structuralContext: result,
    }), /PHASE_A_BOUNDARY_FAILURE/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('a boundary violation during impact analysis stays terminal after partial symbol success', async () => {
  const root = await mkdtemp(join(tmpdir(), 'codegraph-impact-boundary-test-'));
  try {
    const result = await buildStructuralContext({
      context: {
        snapshots: { baseTipSha: 'a'.repeat(40), mergeBaseSha: 'b'.repeat(40), headSha: 'c'.repeat(40) },
        verifiedSelection: { complete: true, reviewableFiles: [{ path: 'src/a.js', status: 'modified' }], excludedFiles: [] },
        records: [
          { id: 'add-3', path: 'src/a.js', oldPath: 'src/a.js', newPath: 'src/a.js', side: 'head', line: 3, kind: 'add', content: 'const target = 3;' },
        ],
      },
      root,
      imageIdentity: `sha256:${'d'.repeat(64)}`,
      readTree: async () => [{ mode: '100644', type: 'blob', objectId: '2'.repeat(40), path: 'src/a.js' }],
      readBlob: async () => Buffer.from('synthetic source\n'),
      ...boundaryViolationFixture(args => (args[0] === 'impact'
        ? { status: 'unavailable', stdout: '', reason: 'runner_result_invalid', cleanupComplete: true }
        : { status: 'complete', stdout: nodeOutputFor('target', 3, 4), reason: null, cleanupComplete: true })),
    });

    assert.equal(result.available, true);
    assert.equal(result.status, 'partial');
    assert.equal(result.statusByFile['src/a.js'].bySide.head.reason, 'runner_result_invalid');
    // Partially successful evidence acquisition must not mask the boundary
    // violation: compilation still refuses to run and no fallback proceeds.
    assert.throws(() => preparePhaseACompilation({
      requestedMode: 'enabled',
      routingMode: 'enforce',
      routingAuthorized: true,
      context: phaseAContextFor([
        { id: 'add-3', path: 'src/a.js', newPath: 'src/a.js', side: 'head', line: 3, kind: 'add', content: 'const target = 3;' },
      ]),
      structuralContext: result,
    }), /PHASE_A_BOUNDARY_FAILURE/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('a boundary violation after other symbols resolved keeps selected evidence but stays terminal', async () => {
  const root = await mkdtemp(join(tmpdir(), 'codegraph-partial-boundary-test-'));
  try {
    const result = await buildStructuralContext({
      context: {
        snapshots: { baseTipSha: 'a'.repeat(40), mergeBaseSha: 'b'.repeat(40), headSha: 'c'.repeat(40) },
        verifiedSelection: { complete: true, reviewableFiles: [{ path: 'src/a.js', status: 'modified' }], excludedFiles: [] },
        records: [
          { id: 'add-3', path: 'src/a.js', oldPath: 'src/a.js', newPath: 'src/a.js', side: 'head', line: 3, kind: 'add', content: 'const target = 3;' },
          { id: 'add-7', path: 'src/a.js', oldPath: 'src/a.js', newPath: 'src/a.js', side: 'head', line: 7, kind: 'add', content: 'const other = 7;' },
        ],
      },
      root,
      imageIdentity: `sha256:${'d'.repeat(64)}`,
      readTree: async () => [{ mode: '100644', type: 'blob', objectId: '2'.repeat(40), path: 'src/a.js' }],
      readBlob: async () => Buffer.from('synthetic source\n'),
      ...boundaryViolationFixture(args => (args[1] === 'other'
        ? { status: 'unavailable', stdout: '', reason: 'runner_result_invalid', cleanupComplete: true }
        : { status: 'complete', stdout: nodeOutputFor(args[1], 3, 4), reason: null, cleanupComplete: true })),
    });

    assert.equal(result.available, true);
    assert.equal(result.evidenceRecords.some(record =>
      record.kind === 'symbol' && record.symbol.name === 'target'), true);
    assert.equal(result.statusByFile['src/a.js'].bySide.head.reason, 'runner_result_invalid');
    assert.throws(() => preparePhaseACompilation({
      requestedMode: 'enabled',
      routingMode: 'enforce',
      routingAuthorized: true,
      context: phaseAContextFor([
        { id: 'add-3', path: 'src/a.js', newPath: 'src/a.js', side: 'head', line: 3, kind: 'add', content: 'const target = 3;' },
      ]),
      structuralContext: result,
    }), /PHASE_A_BOUNDARY_FAILURE/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('ordinary range unavailability keeps the original fallback reason and the authorized Legacy downgrade', async () => {
  const root = await mkdtemp(join(tmpdir(), 'codegraph-range-fallback-test-'));
  try {
    const result = await buildStructuralContext({
      context: {
        snapshots: { baseTipSha: 'a'.repeat(40), mergeBaseSha: 'b'.repeat(40), headSha: 'c'.repeat(40) },
        verifiedSelection: { complete: true, reviewableFiles: [{ path: 'src/a.js', status: 'modified' }], excludedFiles: [] },
        records: [
          { id: 'add-3', path: 'src/a.js', oldPath: 'src/a.js', newPath: 'src/a.js', side: 'head', line: 3, kind: 'add', content: 'const target = 3;' },
        ],
      },
      root,
      imageIdentity: `sha256:${'d'.repeat(64)}`,
      readTree: async () => [{ mode: '100644', type: 'blob', objectId: '2'.repeat(40), path: 'src/a.js' }],
      readBlob: async () => Buffer.from('synthetic source\n'),
      ...boundaryViolationFixture(() => ({ status: 'unavailable', stdout: '', reason: 'timeout', cleanupComplete: true })),
    });

    assert.equal(result.cleanupComplete, true);
    assert.equal(result.statusByFile['src/a.js'].bySide.head.reason, 'timeout');
    assert.equal(result.reason, 'timeout');
    const downgraded = preparePhaseACompilation({
      requestedMode: 'enabled',
      routingMode: 'enforce',
      routingAuthorized: true,
      context: phaseAContextFor([
        { id: 'add-3', path: 'src/a.js', newPath: 'src/a.js', side: 'head', line: 3, kind: 'add', content: 'const target = 3;' },
      ]),
      structuralContext: result,
    });
    assert.equal(downgraded.actualMode, 'legacy');
    assert.equal(downgraded.downgraded, true);
    assert.equal(downgraded.reason, 'timeout');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

function phaseAStructuralFor(evidenceRecords) {
  return {
    available: true,
    status: 'complete',
    reason: null,
    cleanupComplete: true,
    evidenceRecords,
  };
}

function phaseAHeadSymbolClaim(overrides = {}) {
  return {
    kind: 'symbol',
    snapshot: { side: 'head', commitSha: 'c'.repeat(40) },
    location: { path: 'src/a.js', startLine: 1, endLine: 1 },
    symbol: { name: 'resource-1', qualifiedName: 'a.resource-1' },
    role: 'changed',
    relations: [],
    certainty: 'observed',
    source: { mode: '100644', blobId: 'e'.repeat(40) },
    ...overrides,
  };
}

function phaseATokenlessSymbolClaim(overrides = {}) {
  return phaseAHeadSymbolClaim({
    location: { path: 'src/a.js', startLine: 4, endLine: 6 },
    symbol: { name: 'transform', qualifiedName: 'a.transform' },
    ...overrides,
  });
}

function phaseARelationRecordFor(owner) {
  return {
    kind: 'relation',
    snapshot: owner.snapshot,
    location: owner.location,
    symbol: owner.symbol,
    role: 'changed',
    relations: [{
      kind: 'calls',
      from: {
        id: `function:${owner.symbol.name}`,
        path: 'src/caller.js',
        name: 'caller',
        kind: 'function',
        startLine: 20,
        endLine: 20,
      },
      to: {
        id: `symbol:${owner.symbol.name}`,
        path: owner.location.path,
        name: owner.symbol.name,
        kind: 'function',
        startLine: owner.location.startLine,
        endLine: owner.location.endLine,
      },
      direction: 'outgoing',
      depth: 1,
      confidence: 0.9,
    }],
    certainty: 'observed',
    source: { mode: '100644', blobId: 'e'.repeat(40) },
  };
}

test('an ordinary body change without a token binding adopts partial evidence instead of stopping the review', () => {
  const records = [
    { id: 'add-1', path: 'src/a.js', oldPath: 'src/a.js', newPath: 'src/a.js', side: 'head', line: 1, kind: 'add', content: 'const resource-1 = 1;' },
    { id: 'add-5', path: 'src/a.js', oldPath: 'src/a.js', newPath: 'src/a.js', side: 'head', line: 5, kind: 'add', content: '  return deepClone();' },
  ];
  const tokenlessClaim = phaseATokenlessSymbolClaim();
  const prepared = preparePhaseACompilation({
    requestedMode: 'enabled',
    routingMode: 'enforce',
    routingAuthorized: true,
    context: phaseAContextFor(records),
    structuralContext: phaseAStructuralFor([
      phaseAHeadSymbolClaim(),
      tokenlessClaim,
      phaseARelationRecordFor(tokenlessClaim),
    ]),
  });

  // Outcome A: non-adoptable evidence is discarded, the adopted symbol keeps
  // CodeGraph-enhanced review, and the not-adopted file region stays covered by
  // the Legacy context (no review stop, no security failure).
  assert.equal(prepared.actualMode, 'codegraph');
  assert.equal(prepared.downgraded, false);
  assert.deepEqual(
    prepared.evidence.map(record => [record.kind, record.symbol.name]),
    [['symbol', 'resource-1']]);
  assert.equal(prepared.acceptedEvidenceCount, 1);
  assert.equal(prepared.droppedEvidenceCount, 2);
  assert.equal(prepared.notAdoptableEvidenceCount, 2);
});

test('a fully non-adoptable structural result downgrades to the standalone Legacy review', () => {
  const tokenlessClaim = phaseATokenlessSymbolClaim();
  const prepared = preparePhaseACompilation({
    requestedMode: 'enabled',
    routingMode: 'enforce',
    routingAuthorized: true,
    context: phaseAContextFor([
      { id: 'add-5', path: 'src/a.js', oldPath: 'src/a.js', newPath: 'src/a.js', side: 'head', line: 5, kind: 'add', content: '  return deepClone();' },
    ]),
    structuralContext: phaseAStructuralFor([
      tokenlessClaim,
      phaseARelationRecordFor(tokenlessClaim),
    ]),
  });

  // Outcome B: safe Legacy degradation with the existing fallback naming rule,
  // no CodeGraph evidence or relation mixing, and no security failure.
  assert.equal(prepared.actualMode, 'legacy');
  assert.equal(prepared.downgraded, true);
  assert.equal(prepared.reason, 'no_adoptable_structural_evidence');
  assert.deepEqual(prepared.evidence, []);
  assert.equal(prepared.notAdoptableEvidenceCount, 2);
});

test('a verified scope lie in the structural claims stays terminal even when other claims authorize', () => {
  const records = [
    { id: 'add-1', path: 'src/a.js', oldPath: 'src/a.js', newPath: 'src/a.js', side: 'head', line: 1, kind: 'add', content: 'const resource-1 = 1;' },
  ];
  assert.throws(() => preparePhaseACompilation({
    requestedMode: 'enabled',
    routingMode: 'enforce',
    routingAuthorized: true,
    context: phaseAContextFor(records),
    structuralContext: phaseAStructuralFor([
      phaseAHeadSymbolClaim(),
      phaseAHeadSymbolClaim({ location: { path: 'src/ghost.js', startLine: 1, endLine: 1 } }),
    ]),
  }), /PHASE_A_EVIDENCE_SCOPE_INVALID/);
});

test('a structural claim whose range overlaps no canonical change record stays terminal', () => {
  assert.throws(() => preparePhaseACompilation({
    requestedMode: 'enabled',
    routingMode: 'enforce',
    routingAuthorized: true,
    context: phaseAContextFor([
      { id: 'add-1', path: 'src/a.js', oldPath: 'src/a.js', newPath: 'src/a.js', side: 'head', line: 1, kind: 'add', content: 'const resource-1 = 1;' },
    ]),
    structuralContext: phaseAStructuralFor([
      phaseAHeadSymbolClaim({ location: { path: 'src/a.js', startLine: 9, endLine: 10 } }),
    ]),
  }), /PHASE_A_EVIDENCE_SCOPE_INVALID/);
});
