import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildStructuralContext } from './build-structural-context.mjs';
import { prepareSyntheticFixtures } from './ocr-controlled-benchmark.mjs';

const imageIdentity = process.env.OCR_CODEGRAPH_IMAGE_ID;
assert.match(imageIdentity ?? '', /^sha256:[0-9a-f]{64}$/);
const destination = await mkdtemp(join(tmpdir(), 'ocr-codegraph-smoke-'));
try {
  const { fixtures, manifestDigest } = await prepareSyntheticFixtures({ destination });
  const fixture = fixtures.find(item => item.fixtureId === 'synthetic-long-function-v1');
  assert.ok(fixture, 'SMOKE_FIXTURE_MISSING');
  const structural = await buildStructuralContext({
    context: {
      snapshots: fixture.snapshots,
      verifiedSelection: { complete: true, ...fixture.selection },
      records: fixture.canonicalChangeRecords,
    },
    root: fixture.repository,
    imageIdentity,
  });
  const path = 'src/invoice.js';
  const symbols = structural.evidenceRecords.filter(record => record.kind === 'symbol');
  const fileStatus = structural.statusByFile[path];
  console.log(JSON.stringify({
    fixtureId: fixture.fixtureId,
    manifestDigest,
    imageIdentity,
    snapshots: fixture.snapshots,
    available: structural.available,
    status: structural.status,
    reason: structural.reason,
    cleanupComplete: structural.cleanupComplete,
    symbolCount: symbols.length,
    sides: Object.fromEntries(['base', 'head'].map(side => [side, {
      status: fileStatus?.bySide?.[side]?.status,
      reason: fileStatus?.bySide?.[side]?.reason,
    }])),
  }, null, 2));
  assert.equal(structural.cleanupComplete, true, 'SMOKE_CLEANUP_FAILED');
  assert.equal(structural.available, true, 'SMOKE_STRUCTURE_UNAVAILABLE');
  assert.equal(structural.status, 'complete', 'SMOKE_STRUCTURE_INCOMPLETE');
  for (const record of fixture.canonicalChangeRecords) {
    const commitSha = record.side === 'base' ? fixture.snapshots.mergeBaseSha : fixture.snapshots.headSha;
    assert.equal(fileStatus?.bySide?.[record.side]?.status, 'complete', 'SMOKE_SIDE_INCOMPLETE');
    assert.ok(symbols.some(symbol =>
      symbol.snapshot.side === record.side &&
      symbol.snapshot.commitSha === commitSha &&
      symbol.location.path === path &&
      symbol.location.startLine <= record.line &&
      symbol.location.endLine >= record.line &&
      symbol.symbol.name === 'calculateInvoice' &&
      symbol.role === 'changed' && symbol.certainty === 'observed'
    ), `SMOKE_CHANGED_SYMBOL_MISSING_${record.side}`);
  }
} finally {
  await rm(destination, { recursive: true, force: true });
}
console.log('CODEGRAPH_SMOKE_PASS');
