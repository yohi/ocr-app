import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { parseSymbolMap, hunksFromDiff, buildStructuralContext } from './build-structural-context.mjs';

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

test('structural context is unavailable when no impacts were parsed', () => {
  const source = readFileSync(new URL('./fixtures/codegraph-impact-1.6.7.json', import.meta.url), 'utf8');
  const unavailable = buildStructuralContext({
    context: { diff: '', reviewable_files: [] },
    runCommand: () => source,
  });
  assert.equal(unavailable.available, false);
});
