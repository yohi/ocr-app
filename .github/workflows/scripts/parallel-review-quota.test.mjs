import assert from 'node:assert/strict';
import test from 'node:test';
import { createParallelQuotaPoolState, parseQuotaPoolConfig } from './review-quota-pools.mjs';
import { validateParallelQuotaHistory } from './routing-attempts.mjs';

const config = { schema_version: '1', max_recovery_probes: 1, pools: [{ pool_id: 'shared', models: ['a', 'b'] }] };
const parsed = parseQuotaPoolConfig(config);
const toProof = (kind, gate, recovery = false) => ({ kind, marks: gate.marks,
  expires_at_ms: gate.expiresAtMs, expires_in_ms: gate.expiresInMs, evaluated_at_ms: gate.evaluatedAtMs, recovery_probe: recovery });

test('cold pool serializes first admission; warm overlap retains newer 429 and replays real event order', async () => {
  let now = 1000;
  const state = createParallelQuotaPoolState({ config, ttlMs: 10, nowMs: () => now });
  const events = [];
  const event = (batch, model, kind, result, quota) => events.push({
    schema_version: '1', run_attempt_id: String(batch).repeat(32), batch_index: batch,
    quota_protocol: 'parallel-v1', append_sequence: events.length + 1, attempt_index: kind === 'candidate_skipped' ? null : 1,
    event: kind, model, result, timestamp: new Date(now).toISOString(),
    duration_ms: kind === 'attempt_completed' ? 1 : null, host_status: null, ...(quota ? { quota } : {}),
  });
  const acquire = (batch, model) => state.acquire(model, undefined, gate => {
    if (gate.blocked) event(batch, model, 'candidate_skipped', gate.reason, toProof('skipped', gate));
    else event(batch, model, 'attempt_started', null, toProof('admitted', gate, gate.recoveryProbe));
  });
  const complete = (batch, model, gate, status) => {
    let proof;
    if (status === 'transport_error') proof = toProof('marked', state.observeRateLimited(model, gate), gate.recoveryProbe);
    else {
      state.observeSuccess(model, gate);
      if (gate.recoveryProbe) proof = toProof('probe_consumed', gate, true);
    }
    event(batch, model, 'attempt_completed', status, proof);
    state.release(model, gate);
  };
  const first = await acquire(1, 'a');
  let admitted = false;
  const secondPromise = acquire(2, 'b').then(gate => { admitted = true; return gate; });
  await Promise.resolve();
  assert.equal(admitted, false);
  now++; complete(1, 'a', first, 'host_validated_success');
  const second = await secondPromise;
  const third = await acquire(3, 'a');
  now++; complete(2, 'b', second, 'transport_error');
  now++; complete(3, 'a', third, 'host_validated_success');
  const skipped = await acquire(4, 'a');
  assert.equal(skipped.reason, 'pool_unavailable');
  now += 10;
  const probe = await acquire(5, 'a');
  assert.equal(probe.recoveryProbe, true);
  const next = acquire(6, 'b');
  now++; complete(5, 'a', probe, 'transport_error');
  assert.equal((await next).reason, 'pool_unavailable');
  now += 10;
  assert.equal((await acquire(7, 'b')).reason, 'probes_exhausted');
  assert.equal(validateParallelQuotaHistory(events, parsed, 3), true);
  // Alter a late skip or remove the causal admission proof.
  const forged = structuredClone(events);
  forged.find(value => value.event === 'candidate_skipped').quota.marks++;
  assert.throws(() => validateParallelQuotaHistory(forged, parsed, 3), /AUDIT_EVENT_INVALID/);
  assert.throws(() => validateParallelQuotaHistory(events.filter((value, index) => index !== 0), parsed, 3), /AUDIT_EVENT_INVALID/);
});

test('parallel pool refunds unspawned recovery and lets only one replacement probe in', async () => {
  let now = 1000;
  const state = createParallelQuotaPoolState({ config, ttlMs: 10, nowMs: () => now });
  const acquire = () => state.acquire('a', undefined, () => {});
  const first = await acquire();
  state.observeRateLimited('a', first); state.release('a', first);
  now += 11;
  const probe = await acquire();
  state.cancelRecoveryProbe('a', probe); state.release('a', probe);
  const replacement = await acquire();
  assert.equal(replacement.recoveryProbe, true);
  state.observeOtherFailure('a', replacement); state.release('a', replacement);
  assert.equal((await acquire()).reason, 'probes_exhausted');
});
