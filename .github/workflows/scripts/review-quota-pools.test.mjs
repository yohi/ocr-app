import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

import {
  createQuotaPoolState,
  DEFAULT_MAX_RECOVERY_PROBES,
  DEFAULT_POOL_TTL_MS,
  MAX_POOL_TTL_MS,
  parseQuotaPoolConfig,
  resolvePoolTtlMs,
} from './review-quota-pools.mjs';

const POOL_CONFIG = {
  schema_version: '1',
  max_recovery_probes: 1,
  pools: [
    { pool_id: 'claude', models: ['claude-opus-test-high', 'claude-sonnet-test-high'] },
    { pool_id: 'gemini', models: ['gemini-4-test-neon-high'] },
  ],
};

function createTestState({ config = POOL_CONFIG, ttlMs = 300_000, maxRecoveryProbes, nowMs } = {}) {
  const clock = { now: 1_000 };
  const state = createQuotaPoolState({
    config: maxRecoveryProbes === undefined ? config : { ...config, max_recovery_probes: maxRecoveryProbes },
    ttlMs,
    nowMs: nowMs ?? (() => clock.now),
  });
  return { state, clock };
}

test('parseQuotaPoolConfig maps each model to its pool by exact id', () => {
  const parsed = parseQuotaPoolConfig(POOL_CONFIG);
  assert.equal(parsed.maxRecoveryProbes, 1);
  assert.equal(parsed.modelPools.get('claude-opus-test-high'), 'claude');
  assert.equal(parsed.modelPools.get('claude-sonnet-test-high'), 'claude');
  assert.equal(parsed.modelPools.get('gemini-4-test-neon-high'), 'gemini');
  assert.equal(parsed.modelPools.get('unknown-model'), undefined);
});

test('parseQuotaPoolConfig rejects invalid pool configurations', () => {
  const invalid = [
    null,
    undefined,
    [],
    'pools',
    { schema_version: '2', pools: [] },
    { schema_version: '1', pools: 'claude' },
    { schema_version: '1', pools: [null] },
    { schema_version: '1', pools: [{ pool_id: 'Bad-Upper', models: ['m1'] }] },
    { schema_version: '1', pools: [{ pool_id: 'a', models: [] }] },
    { schema_version: '1', pools: [{ pool_id: 'a', models: ['m1'], }, { pool_id: 'a', models: ['m2'] }] },
    { schema_version: '1', pools: [{ pool_id: 'a', models: ['m1', 'm1'] }] },
    { schema_version: '1', pools: [{ pool_id: 'a', models: ['m1'] }, { pool_id: 'b', models: ['m1'] }] },
    { schema_version: '1', pools: [{ pool_id: 'a', models: ['../escape'] }] },
    { schema_version: '1', pools: [{ pool_id: 'a', models: [`sk-${'a'.repeat(24)}`] }] },
    { schema_version: '1', max_recovery_probes: -1, pools: [] },
    { schema_version: '1', max_recovery_probes: 2, pools: [] },
  ];
  for (const config of invalid) {
    assert.throws(() => parseQuotaPoolConfig(config), undefined, JSON.stringify(config) ?? 'null');
  }
});

test('parseQuotaPoolConfig accepts an empty pool list', () => {
  const parsed = parseQuotaPoolConfig({ schema_version: '1', max_recovery_probes: 0, pools: [] });
  assert.equal(parsed.maxRecoveryProbes, 0);
  assert.equal(parsed.modelPools.size, 0);
});

test('checked-in quota pools use only exact model ids in the registry fixture', () => {
  const catalog = JSON.parse(readFileSync(new URL('../config/review-model-catalog.json', import.meta.url), 'utf8'));
  const config = JSON.parse(readFileSync(new URL('../config/review-model-quota-pools.json', import.meta.url), 'utf8'));
  const registeredModels = new Set(catalog.models.map(entry => entry.model_id));
  const parsed = parseQuotaPoolConfig(config);
  for (const modelId of parsed.modelIds) {
    assert.equal(registeredModels.has(modelId), true, `unregistered quota pool model: ${modelId}`);
  }
});

test('Hydrogen Medium and High share the Gemini quota pool', () => {
  const config = JSON.parse(readFileSync(new URL('../config/review-model-quota-pools.json', import.meta.url), 'utf8'));
  const parsed = parseQuotaPoolConfig(config);
  assert.equal(parsed.modelPools.get('gemini-4-hydrogen-medium'), 'gemini');
  assert.equal(parsed.modelPools.get('gemini-4-hydrogen-high'), 'gemini');

  const { state } = createTestState({ config });
  state.observeRateLimited('gemini-4-hydrogen-high');
  assert.equal(state.evaluate('gemini-4-hydrogen-medium').blocked, true);
});

test('unknown models form an implicit singleton pool without guessing other pools', () => {
  const { state } = createTestState();
  const gate = state.evaluate('unknown-model-9');
  assert.equal(gate.blocked, false);
  assert.equal(gate.poolId, 'model:unknown-model-9');
  assert.equal(gate.recoveryProbe, false);
});

test('a rate-limit observation marks the pool and later attempts on the same pool are blocked', () => {
  const { state } = createTestState();
  state.evaluate('claude-opus-test-high');
  const observed = state.observeRateLimited('claude-opus-test-high');
  assert.equal(observed.poolId, 'claude');
  assert.equal(observed.marks, 1);
  assert.equal(observed.expiresAtMs, 1_000 + 300_000);

  const blockedBeforeExpiry = state.evaluate('claude-sonnet-test-high');
  assert.equal(blockedBeforeExpiry.blocked, true);
  assert.equal(blockedBeforeExpiry.reason, 'pool_unavailable');
  assert.equal(blockedBeforeExpiry.poolId, 'claude');

  const otherPool = state.evaluate('gemini-4-test-neon-high');
  assert.equal(otherPool.blocked, false);
  assert.equal(otherPool.poolId, 'gemini');
});

test('a singleton pool mark never blocks a different unknown model', () => {
  const { state } = createTestState({ config: { schema_version: '1', pools: [] } });
  state.observeRateLimited('unknown-a');
  assert.equal(state.evaluate('unknown-a').blocked, true);
  assert.equal(state.evaluate('unknown-b').blocked, false);
});

test('an expired pool allows one bounded recovery probe and blocks after the probe budget', () => {
  const { state, clock } = createTestState({ ttlMs: 100_000 });
  state.observeRateLimited('claude-opus-test-high');

  clock.now = 101_000;
  const expiredGate = state.evaluate('claude-opus-test-high');
  assert.equal(expiredGate.blocked, false);
  assert.equal(expiredGate.recoveryProbe, true);

  clock.now = 101_500;
  const probed = state.observeRateLimited('claude-opus-test-high');
  assert.equal(probed.marks, 2);
  assert.equal(probed.recoveryProbe, true);

  clock.now = 300_000;
  const exhausted = state.evaluate('claude-opus-test-high');
  assert.equal(exhausted.blocked, true);
  assert.equal(exhausted.reason, 'probes_exhausted');
  assert.equal(exhausted.recoveryProbe, false);
});

test('cancelRecoveryProbe refunds an unstarted recovery probe reservation', () => {
  const { state, clock } = createTestState({ ttlMs: 100_000 });
  state.observeRateLimited('claude-opus-test-high');
  clock.now = 101_000;

  const reserved = state.evaluate('claude-opus-test-high');
  assert.equal(reserved.recoveryProbe, true);
  assert.equal(typeof state.cancelRecoveryProbe, 'function');
  const cancelled = state.cancelRecoveryProbe('claude-opus-test-high');
  assert.equal(cancelled.cancelled, true);

  const retried = state.evaluate('claude-sonnet-test-high');
  assert.equal(retried.blocked, false);
  assert.equal(retried.recoveryProbe, true);
});

test('recovery probes are disabled entirely when the budget is zero', () => {
  const { state, clock } = createTestState({ ttlMs: 100_000, maxRecoveryProbes: 0 });
  state.observeRateLimited('claude-opus-test-high');
  clock.now = 500_000;
  const gate = state.evaluate('claude-opus-test-high');
  assert.equal(gate.blocked, true);
  assert.equal(gate.reason, 'probes_exhausted');
});

test('a validated response from a pool member clears the temporary pool state', () => {
  const { state } = createTestState();
  state.observeRateLimited('claude-opus-test-high');
  const cleared = state.observeSuccess('claude-sonnet-test-high');
  assert.equal(cleared.poolId, 'claude');
  assert.equal(cleared.cleared, true);
  assert.equal(state.evaluate('claude-opus-test-high').blocked, false);
});

test('quota pool usage survives cooldown clearing across same-pool models', () => {
  const { state, clock } = createTestState({ ttlMs: 100_000 });
  state.observeRateLimited('claude-opus-test-high');
  clock.now = 101_000;

  const recoveryProbe = state.evaluate('claude-opus-test-high');
  assert.equal(recoveryProbe.recoveryProbe, true);
  assert.equal(state.observeSuccess('claude-sonnet-test-high').cleared, true);
  assert.equal(state.evaluate('claude-opus-test-high').recoveryProbe, false);

  state.observeRateLimited('claude-sonnet-test-high');
  clock.now = 202_000;
  const exhausted = state.evaluate('claude-opus-test-high');
  assert.equal(exhausted.blocked, true);
  assert.equal(exhausted.reason, 'probes_exhausted');
  assert.equal(exhausted.recoveryProbe, false);
});

test('pool state stays empty when no observation ever happened', () => {
  const { state } = createTestState();
  const cleared = state.observeSuccess('claude-opus-test-high');
  assert.equal(cleared.cleared, false);
  assert.equal(state.evaluate('claude-opus-test-high').blocked, false);
});

test('createQuotaPoolState rejects malformed options', () => {
  assert.throws(() => createQuotaPoolState({ config: POOL_CONFIG, ttlMs: -1 }));
  assert.throws(() => createQuotaPoolState({ config: POOL_CONFIG, ttlMs: MAX_POOL_TTL_MS + 1 }));
  assert.throws(() => createQuotaPoolState({ config: POOL_CONFIG, ttlMs: Number.NaN }));
  assert.throws(() => createQuotaPoolState({ config: POOL_CONFIG, maxRecoveryProbes: 0 }));
  assert.throws(() => createQuotaPoolState({ config: POOL_CONFIG, maxRecoveryProbes: -1 }));
  assert.throws(() => createQuotaPoolState({ config: { ...POOL_CONFIG, max_recovery_probes: 1.5 } }));
});

test('resolvePoolTtlMs falls back to the documented default and clamps owner values', () => {
  assert.equal(DEFAULT_POOL_TTL_MS, 300_000);
  assert.equal(DEFAULT_MAX_RECOVERY_PROBES, 1);
  assert.equal(resolvePoolTtlMs({}), DEFAULT_POOL_TTL_MS);
  assert.equal(resolvePoolTtlMs({ OCR_QUOTA_POOL_TTL_MS: '45000' }), 45_000);
  assert.equal(resolvePoolTtlMs({ OCR_QUOTA_POOL_TTL_MS: 'not-a-number' }), DEFAULT_POOL_TTL_MS);
  assert.equal(resolvePoolTtlMs({ OCR_QUOTA_POOL_TTL_MS: '0' }), 1);
  assert.equal(resolvePoolTtlMs({ OCR_QUOTA_POOL_TTL_MS: '-5' }), 1);
  assert.equal(resolvePoolTtlMs({ OCR_QUOTA_POOL_TTL_MS: '9999999999' }), MAX_POOL_TTL_MS);
});

test('TTL parsing clamps unsafe negative and positive integers to opposite bounds', () => {
  assert.equal(resolvePoolTtlMs({ OCR_QUOTA_POOL_TTL_MS: '-9007199254740992' }), 1);
  assert.equal(resolvePoolTtlMs({ OCR_QUOTA_POOL_TTL_MS: '9007199254740992' }), MAX_POOL_TTL_MS);
});
