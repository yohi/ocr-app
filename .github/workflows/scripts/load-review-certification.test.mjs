import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { chmodSync, lstatSync, mkdtempSync, mkdirSync, readFileSync, realpathSync, rmSync, symlinkSync, truncateSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { loadVerifiedCertification, loadPinnedCliInventory, readInstalledCliIdentity } from './load-review-certification.mjs';

const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const NOW = '2026-01-01T00:00:00.000Z';
const EXPIRY = '2027-01-01T00:00:00.000Z';

function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'certification-'));
  const home = mkdtempSync(join(tmpdir(), 'agy-home-'));
  mkdirSync(join(home, '.local/bin'), { recursive: true });
  const evidence = new Map();
  const binary = Buffer.from('binary');
  const inventory = {
    schema_version: '1', cli_version: '9.0.0', cli_binary_sha256: hash(binary),
    models: ['model-a'], observed_at: NOW, expires_at: EXPIRY,
  };
  const inventoryBytes = Buffer.from(JSON.stringify(inventory));
  const certification = {
    schema_version: '1', model_id: 'model-a', capability_tier: 'fast', catalog_version: '2.0.0',
    issued_at: NOW, expires_at: EXPIRY, capability_evidence_sha256: hash(Buffer.from('capability dossier')),
    cli_evidence_sha256: hash(inventoryBytes),
  };
  const certBytes = Buffer.from(JSON.stringify(certification));
  evidence.set('cert.json', certBytes);
  evidence.set('inventory.json', inventoryBytes);
  evidence.set('capability.json', Buffer.from('capability dossier'));
  writeFileSync(join(root, 'cert.json'), certBytes);
  writeFileSync(join(root, 'inventory.json'), inventoryBytes);
  writeFileSync(join(root, 'capability.json'), evidence.get('capability.json'));
  writeFileSync(join(home, '.local/bin/agy'), binary, { mode: 0o755 });
  chmodSync(join(home, '.local/bin/agy'), 0o755);
  const registry = {
    schema_version: '1', revoked_refs: [], activations: [],
    approvals: [
      { ref: 'OWNER-CERT', kind: 'model', repo_id: 1, full_name: 'org/repo', subject_sha256: `sha256:${hash(certBytes)}`, issued_at: NOW, expires_at: EXPIRY },
      { ref: 'OWNER-CAPABILITY', kind: 'model', repo_id: 1, full_name: 'org/repo', subject_sha256: `sha256:${certification.capability_evidence_sha256}`, issued_at: NOW, expires_at: EXPIRY },
      { ref: 'OWNER-CLI', kind: 'cli_inventory', repo_id: 1, full_name: 'org/repo', subject_sha256: `sha256:${hash(inventoryBytes)}`, issued_at: NOW, expires_at: EXPIRY },
    ],
  };
  const index = {
    schema_version: '1',
    certifications: [{ path: 'cert.json', sha256: hash(certBytes), approval_ref: 'OWNER-CERT' }],
    cli_inventory: { path: 'inventory.json', sha256: hash(inventoryBytes), approval_ref: 'OWNER-CLI' },
  };
  const catalog = { catalog_version: '2.0.0', models: [{ model_id: 'model-a', capability_tier: 'fast', catalog_version: '2.0.0', certification_status: 'certified', certification_reference: `sha256:${hash(certBytes)}` }] };
  const readEvidence = path => {
    const absolute = join(root, path);
    const stat = lstatSync(absolute);
    if (!stat.isFile() || stat.isSymbolicLink()) throw new Error('not a regular evidence file');
    return evidence.get(path) ?? readFileSync(absolute);
  };
  return { root, home, binary, evidence, certification, inventory, registry, index, catalog, readEvidence };
}

function refreshCertification(f) {
  const bytes = Buffer.from(JSON.stringify(f.certification));
  f.evidence.set('cert.json', bytes);
  writeFileSync(join(f.root, 'cert.json'), bytes);
  f.index.certifications[0].sha256 = hash(bytes);
  f.registry.approvals.find(item => item.ref === 'OWNER-CERT').subject_sha256 = `sha256:${hash(bytes)}`;
  f.catalog.models[0] = {
    ...f.catalog.models[0], certification_reference: `sha256:${hash(bytes)}`,
  };
  return bytes;
}

function refreshInventory(f) {
  const bytes = Buffer.from(JSON.stringify(f.inventory));
  f.evidence.set('inventory.json', bytes);
  writeFileSync(join(f.root, 'inventory.json'), bytes);
  f.index.cli_inventory.sha256 = hash(bytes);
  f.registry.approvals.find(item => item.ref === 'OWNER-CLI').subject_sha256 = `sha256:${hash(bytes)}`;
}

function addStaleCertification(f) {
  f.inventory.models.push('model-b');
  refreshInventory(f);
  f.certification.cli_evidence_sha256 = hash(Buffer.from(JSON.stringify(f.inventory)));
  refreshCertification(f);

  const capabilityBytes = Buffer.from('model-b capability dossier');
  const certification = {
    schema_version: '1',
    model_id: 'model-b',
    capability_tier: 'fast',
    catalog_version: '2.0.0',
    issued_at: NOW,
    expires_at: EXPIRY,
    capability_evidence_sha256: hash(capabilityBytes),
    cli_evidence_sha256: hash(Buffer.from(JSON.stringify(f.inventory))),
  };
  const certBytes = Buffer.from(JSON.stringify(certification));
  f.evidence.set('cert-b.json', certBytes);
  f.evidence.set('capability-b.json', capabilityBytes);
  writeFileSync(join(f.root, 'cert-b.json'), certBytes);
  writeFileSync(join(f.root, 'capability-b.json'), capabilityBytes);
  f.index.certifications.push({
    path: 'cert-b.json',
    sha256: hash(certBytes),
    approval_ref: 'OWNER-CERT-B',
  });
  f.registry.approvals.push(
    { ref: 'OWNER-CERT-B', kind: 'model', repo_id: 1, full_name: 'org/repo', subject_sha256: `sha256:${hash(certBytes)}`, issued_at: NOW, expires_at: EXPIRY },
    { ref: 'OWNER-CAPABILITY-B', kind: 'model', repo_id: 1, full_name: 'org/repo', subject_sha256: `sha256:${certification.capability_evidence_sha256}`, issued_at: NOW, expires_at: EXPIRY },
  );
  return {
    model_id: 'model-b',
    capability_tier: 'fast',
    catalog_version: '2.0.0',
    certification_status: 'certified',
    certification_reference: `sha256:${hash(certBytes)}`,
  };
}

function verify(f, overrides = {}) {
  return loadVerifiedCertification({
    catalog: f.catalog, index: f.index, registry: f.registry, repoIdentity: { repo_id: 1, full_name: 'org/repo' },
    now: NOW, readEvidence: f.readEvidence, cliBinarySha256: hash(f.binary), ...overrides,
  });
}

function cleanup(f) {
  rmSync(f.root, { recursive: true, force: true });
  rmSync(f.home, { recursive: true, force: true });
}

test('rejects catalog self-endorsement without approved index evidence', () => {
  assert.throws(() => loadVerifiedCertification({ catalog: { models: [{ certification_status: 'certified', certification_reference: 'sha256:fake' }] } }), { message: 'REVIEW_CERTIFICATION_INVALID' });
});

test('ignores valid stale certification evidence for removed or non-active models', () => {
  for (const disposition of ['removed', 'revoked']) {
    const f = fixture();
    try {
      const staleModel = addStaleCertification(f);
      if (disposition === 'revoked') {
        f.catalog.models.push({
          ...staleModel,
          certification_status: 'revoked',
          certification_reference: null,
        });
      }
      const result = verify(f);
      assert.deepEqual(result.verifiedCertificationRefs.map(reference => reference.model_id), ['model-a']);
      assert.deepEqual(result.cliAvailableModels, ['model-a', 'model-b']);
    } finally {
      cleanup(f);
    }
  }
});

test('rejects a certified catalog model without exactly one matching index entry', () => {
  const f = fixture();
  try {
    f.catalog.models.push({
      model_id: 'model-b',
      capability_tier: 'fast',
      catalog_version: '2.0.0',
      certification_status: 'certified',
      certification_reference: `sha256:${'b'.repeat(64)}`,
    });
    assert.throws(() => verify(f), { message: 'REVIEW_CERTIFICATION_INVALID' });
  } finally {
    cleanup(f);
  }
});

test('reads config-root certification paths only from the routing evidence directory', async () => {
  const root = mkdtempSync(join(tmpdir(), 'routing-evidence-reader-'));
  const config = join(root, '.github/workflows/config');
  const evidence = join(config, 'routing-evidence');
  mkdirSync(evidence, { recursive: true });
  const bytes = Buffer.from('{"schema_version":"1"}');
  writeFileSync(join(evidence, 'inventory.json'), bytes);
  try {
    const { createRoutingEvidenceReader } = await import('./load-review-certification.mjs');
    assert.equal(typeof createRoutingEvidenceReader, 'function');
    const readEvidence = createRoutingEvidenceReader({ trustedRoot: root });
    assert.deepEqual(readEvidence('routing-evidence/inventory.json'), bytes);
    assert.throws(() => readEvidence('routing-evidence/../outside.json'), { message: 'REVIEW_CERTIFICATION_INVALID' });
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('returns exactly resolver evidence for valid certification, capability dossier, and inventory approvals', () => {
  const f = fixture();
  try {
    assert.deepEqual(verify(f), {
      verifiedCertificationRefs: [{ certification_reference: f.catalog.models[0].certification_reference, model_id: 'model-a', capability_tier: 'fast', catalog_version: '2.0.0' }],
      cliAvailableModels: ['model-a'],
    });
  } finally { cleanup(f); }
});

test('rejects a model certification whose CLI evidence digest is not the approved inventory digest', () => {
  const f = fixture();
  try {
    f.certification.cli_evidence_sha256 = '0'.repeat(64);
    refreshCertification(f);
    assert.throws(() => verify(f), { message: 'REVIEW_CERTIFICATION_INVALID' });
  } finally { cleanup(f); }
});

test('rejects tampered bytes and expired or revoked owner approvals', () => {
  for (const mutate of [
    f => {
      const tampered = Buffer.concat([f.evidence.get('cert.json'), Buffer.from(' ')]);
      f.evidence.set('cert.json', tampered);
      writeFileSync(join(f.root, 'cert.json'), tampered);
    },
    f => { f.registry.approvals[0].expires_at = NOW; },
    f => { f.registry.revoked_refs.push('OWNER-CERT'); },
    f => { f.registry.revoked_refs.push('OWNER-CAPABILITY'); },
  ]) {
    const f = fixture();
    try { mutate(f); assert.throws(() => verify(f), { message: 'REVIEW_CERTIFICATION_INVALID' }); }
    finally { cleanup(f); }
  }
});

test('rejects wrong model, tier, and version after refreshed evidence and approval digests', () => {
  for (const field of ['model_id', 'capability_tier', 'catalog_version']) {
    const f = fixture();
    try {
      if (field === 'model_id') {
        f.certification[field] = 'other-model';
      } else if (field === 'capability_tier') {
        f.certification[field] = 'deep';
      } else {
        f.certification[field] = '9.9.9';
      }
      refreshCertification(f);
      if (field === 'model_id') {
        f.inventory.models = ['other-model'];
        refreshInventory(f);
      }
      assert.throws(() => verify(f), { message: 'REVIEW_CERTIFICATION_INVALID' });
    } finally { cleanup(f); }
  }
});

test('accepts the current repository approval when another repository shares the capability digest', () => {
  const f = fixture();
  try {
    const capabilityApproval = f.registry.approvals.find(approval => approval.ref === 'OWNER-CAPABILITY');
    f.registry.approvals.push({ ...capabilityApproval, ref: 'OWNER-CAPABILITY-OTHER', repo_id: 2, full_name: 'other/repo' });
    assert.doesNotThrow(() => verify(f));
  } finally { cleanup(f); }
});

test('accepts the active approval when an expired approval shares its repository and capability digest', () => {
  const f = fixture();
  try {
    const capabilityApproval = f.registry.approvals.find(approval => approval.ref === 'OWNER-CAPABILITY');
    f.registry.approvals.push({ ...capabilityApproval, ref: 'OWNER-CAPABILITY-OLD', expires_at: NOW });
    assert.doesNotThrow(() => verify(f));
  } finally { cleanup(f); }
});

test('rejects duplicate active approvals for the same capability digest and repository', () => {
  const f = fixture();
  try {
    const capabilityApproval = f.registry.approvals.find(approval => approval.ref === 'OWNER-CAPABILITY');
    f.registry.approvals.push({ ...capabilityApproval, ref: 'OWNER-CAPABILITY-DUPLICATE' });
    assert.throws(() => verify(f), { message: 'REVIEW_CERTIFICATION_INVALID' });
  } finally { cleanup(f); }
});

test('rejects cross-repository certification, capability, and inventory approvals', () => {
  for (const reference of ['OWNER-CERT', 'OWNER-CAPABILITY', 'OWNER-CLI']) {
    const f = fixture();
    try {
      f.registry.approvals.find(approval => approval.ref === reference).full_name = 'other/repo';
      assert.throws(() => verify(f), { message: 'REVIEW_CERTIFICATION_INVALID' });
    } finally { cleanup(f); }
  }
});

test('rejects path traversal, absolute paths, and symlink evidence', () => {
  const f = fixture();
  try {
    f.index.certifications[0].path = '../outside.json';
    assert.throws(() => verify(f), { message: 'REVIEW_CERTIFICATION_INVALID' });
    f.index.certifications[0].path = '/outside.json';
    assert.throws(() => verify(f), { message: 'REVIEW_CERTIFICATION_INVALID' });
    writeFileSync(join(f.root, 'link.json'), 'not evidence');
    symlinkSync(join(f.root, 'link.json'), join(f.root, 'alias.json'));
    f.index.certifications[0].path = 'alias.json';
    assert.throws(() => verify(f), { message: 'REVIEW_CERTIFICATION_INVALID' });
  } finally { cleanup(f); }
});

test('rejects evidence files larger than 64 KiB', () => {
  const f = fixture();
  try {
    f.evidence.set('cert.json', Buffer.alloc(65_537));
    writeFileSync(join(f.root, 'cert.json'), f.evidence.get('cert.json'));
    f.index.certifications[0].sha256 = hash(f.evidence.get('cert.json'));
    assert.throws(() => verify(f), { message: 'REVIEW_CERTIFICATION_INVALID' });
  } finally { cleanup(f); }
});

test('rejects duplicate inventory IDs after refreshing inventory and approval digests', () => {
  const f = fixture();
  try {
    f.inventory.models = ['model-a', 'model-a'];
    refreshInventory(f);
    assert.throws(() => verify(f), { message: 'REVIEW_CERTIFICATION_INVALID' });
  } finally { cleanup(f); }
});

test('rejects a wrong installed CLI binary digest', () => {
  const f = fixture();
  try { assert.throws(() => verify(f, { cliBinarySha256: '0'.repeat(64) }), { message: 'REVIEW_CERTIFICATION_INVALID' }); }
  finally { cleanup(f); }
});

test('reads the installed executable identity and rejects target-checkout and swapped PATH executables', () => {
  const f = fixture();
  try {
    const identity = readInstalledCliIdentity({ env: { HOME: f.home, PATH: join(f.root, 'path') }, targetRoot: f.root });
    assert.equal(identity.resolvedPath, realpathSync(join(f.home, '.local/bin/agy')));
    assert.equal(identity.binarySha256, hash(f.binary));
    assert.throws(() => readInstalledCliIdentity({ env: { HOME: f.root }, targetRoot: f.root }), { message: 'REVIEW_CLI_UNAVAILABLE' });
    assert.throws(() => readInstalledCliIdentity({ env: { HOME: f.home }, targetRoot: f.root, resolveExecutable: () => join(f.root, 'path/agy') }), { message: 'REVIEW_CLI_UNAVAILABLE' });
  } finally { cleanup(f); }
});

test('accepts a pinned AGY executable above the old 256 MiB cap but retains the 512 MiB bound', () => {
  const f = fixture();
  const executable = join(f.home, '.local/bin/agy');
  const mib = 1024 * 1024;
  try {
    // Sparse file tests the size gate without allocating or reading hundreds of MiB.
    // The injected readFile isolates size validation; real calls hash actual bytes.
    for (const size of [257 * mib, 512 * mib]) {
      truncateSync(executable, size);
      assert.equal(lstatSync(executable).size, size);
      const identity = readInstalledCliIdentity({
        env: { HOME: f.home }, targetRoot: f.root,
        readFile: () => f.binary,
      });
      assert.equal(identity.resolvedPath, realpathSync(executable));
      assert.equal(identity.binarySha256, hash(f.binary));
    }
    truncateSync(executable, 512 * mib + 1);
    let reads = 0;
    assert.throws(() => readInstalledCliIdentity({
      env: { HOME: f.home }, targetRoot: f.root,
      readFile: () => { reads++; return f.binary; },
    }), { message: 'REVIEW_CLI_UNAVAILABLE' });
    assert.equal(reads, 0, 'oversized binaries must be rejected before reading');
  } finally { cleanup(f); }
});

test('fails closed when CLI resolution or file reads fail', () => {
  const f = fixture();
  try {
    assert.throws(() => readInstalledCliIdentity({ env: { HOME: f.home }, targetRoot: f.root, resolveExecutable: () => { throw new Error('missing'); } }), { message: 'REVIEW_CLI_UNAVAILABLE' });
    assert.throws(() => readInstalledCliIdentity({ env: { HOME: f.home }, targetRoot: f.root, readFile: () => { throw new Error('unreadable'); } }), { message: 'REVIEW_CLI_UNAVAILABLE' });
  } finally { cleanup(f); }
});

test('CLI inventory reports approved model IDs and no live provider capacity claim', () => {
  const f = fixture();
  try {
    const result = verify(f);
    assert.deepEqual(result.cliAvailableModels, ['model-a']);
    assert.equal(Object.hasOwn(result, 'liveProviderCapacity'), false);
  } finally { cleanup(f); }
});

test('RED 3-2: rejects missing owner approval for the CLI inventory', () => {
  const f = fixture();
  try {
    f.registry.approvals = f.registry.approvals.filter(approval => approval.ref !== 'OWNER-CLI');
    assert.throws(() => verify(f), { message: 'REVIEW_CERTIFICATION_INVALID' });
  } finally { cleanup(f); }
});

test('RED 3-2: rejects an old catalog_version in the certification evidence', () => {
  const f = fixture();
  try {
    f.certification.catalog_version = '0.9.0';
    refreshCertification(f);
    assert.throws(() => verify(f), { message: 'REVIEW_CERTIFICATION_INVALID' });
  } finally { cleanup(f); }
});

test('RED 3-2: rejects an inventory raw digest mismatch', () => {
  const f = fixture();
  try {
    const tampered = Buffer.from(JSON.stringify({ ...f.inventory, cli_version: 'tampered' }));
    f.evidence.set('inventory.json', tampered);
    writeFileSync(join(f.root, 'inventory.json'), tampered);
    f.registry.approvals.find(item => item.ref === 'OWNER-CLI').subject_sha256 = `sha256:${hash(tampered)}`;
    f.certification.cli_evidence_sha256 = hash(tampered);
    refreshCertification(f);
    assert.throws(() => verify(f), { message: 'REVIEW_CERTIFICATION_INVALID' });
  } finally { cleanup(f); }
});

test('RED 3-2: rejects a CLI binary digest mismatch against the installed executable', () => {
  const f = fixture();
  try {
    f.inventory.cli_binary_sha256 = '0'.repeat(64);
    refreshInventory(f);
    f.certification.cli_evidence_sha256 = hash(Buffer.from(JSON.stringify(f.inventory)));
    refreshCertification(f);
    assert.throws(() => verify(f), { message: 'REVIEW_CERTIFICATION_INVALID' });
  } finally { cleanup(f); }
});

test('off-mode snapshot works after certification expiry but rejects CLI mismatch and tampering', () => {
  const f = fixture();
  const params = { index: f.index, readEvidence: f.readEvidence, cliBinarySha256: hash(f.binary) };
  try {
    // No synthetic date is passed: a pinned snapshot is not a time-valid approval.
    const pinned = loadPinnedCliInventory(params);
    assert.deepEqual(pinned.cliAvailableModels, ['model-a']);
    assert.equal(pinned.inventorySha256, f.index.cli_inventory.sha256);
    assert.throws(() => verify(f, { now: '2028-01-01T00:00:00.000Z' }),
      { message: 'REVIEW_CERTIFICATION_INVALID' });
    assert.throws(() => loadPinnedCliInventory({ ...params, cliBinarySha256: 'f'.repeat(64) }),
      { message: 'REVIEW_CERTIFICATION_INVALID' });
    assert.throws(() => loadPinnedCliInventory({ ...params,
      index: { ...f.index, cli_inventory: { ...f.index.cli_inventory, sha256: 'f'.repeat(64) } } }),
    { message: 'REVIEW_CERTIFICATION_INVALID' });
    f.inventory.models = ['model-a', 'model-a'];
    refreshInventory(f);
    assert.throws(() => loadPinnedCliInventory(params), { message: 'REVIEW_CERTIFICATION_INVALID' });
  } finally {
    cleanup(f);
  }
});
