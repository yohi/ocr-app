import { isCredentialShapedModelId } from './credential-shaped-model-id.mjs';

export const DEFAULT_POOL_TTL_MS = 5 * 60 * 1000;
export const MAX_POOL_TTL_MS = 30 * 60 * 1000;
export const DEFAULT_MAX_RECOVERY_PROBES = 1;
export const MAX_RECOVERY_PROBES = 1;

const MODEL_ID = /^[A-Za-z0-9][A-Za-z0-9._:/+-]{0,127}$/;
const POOL_ID = /^[a-z][a-z0-9_-]{0,31}$/;
const MAX_POOLS = 32;
const MAX_MODELS_PER_POOL = 64;

function exactKeys(value, expected) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    && Object.getPrototypeOf(value) === Object.prototype
    && Object.keys(value).length === expected.length
    && expected.every(key => Object.hasOwn(value, key));
}

export function parseQuotaPoolConfig(config) {
  if (config === null || typeof config !== 'object' || Array.isArray(config)
    || Object.getPrototypeOf(config) !== Object.prototype
    || !['schema_version', 'pools'].every(key => Object.hasOwn(config, key))
    || Reflect.ownKeys(config).some(key => typeof key !== 'string'
      || !['schema_version', 'pools', 'max_recovery_probes'].includes(key))
    || config.schema_version !== '1'
    || !Array.isArray(config.pools) || config.pools.length > MAX_POOLS) {
    throw new Error('REVIEW_QUOTA_POOL_CONFIG_INVALID');
  }
  const maxRecoveryProbes = Object.hasOwn(config, 'max_recovery_probes')
    ? config.max_recovery_probes
    : DEFAULT_MAX_RECOVERY_PROBES;
  if (!Number.isSafeInteger(maxRecoveryProbes) || maxRecoveryProbes < 0 || maxRecoveryProbes > MAX_RECOVERY_PROBES) {
    throw new Error('REVIEW_QUOTA_POOL_CONFIG_INVALID');
  }

  const modelPools = new Map();
  const poolIds = new Set();
  for (const pool of config.pools) {
    if (!exactKeys(pool, ['pool_id', 'models']) || typeof pool.pool_id !== 'string'
      || !POOL_ID.test(pool.pool_id) || poolIds.has(pool.pool_id)
      || !Array.isArray(pool.models) || pool.models.length === 0
      || pool.models.length > MAX_MODELS_PER_POOL
      || !pool.models.every(model => typeof model === 'string' && MODEL_ID.test(model)
        && !isCredentialShapedModelId(model))
      || new Set(pool.models).size !== pool.models.length) {
      throw new Error('REVIEW_QUOTA_POOL_CONFIG_INVALID');
    }
    poolIds.add(pool.pool_id);
    for (const model of pool.models) {
      if (modelPools.has(model)) throw new Error('REVIEW_QUOTA_POOL_CONFIG_INVALID');
      modelPools.set(model, pool.pool_id);
    }
  }

  return Object.freeze({
    modelPools,
    maxRecoveryProbes,
    poolIds: Object.freeze([...poolIds]),
    modelIds: Object.freeze([...modelPools.keys()]),
  });
}

function checkedTtl(value) {
  if (!Number.isSafeInteger(value) || value < 1 || value > MAX_POOL_TTL_MS) {
    throw new Error('REVIEW_QUOTA_POOL_TTL_INVALID');
  }
  return value;
}

export function resolvePoolTtlMs(env = process.env) {
  const value = env?.OCR_QUOTA_POOL_TTL_MS;
  if (typeof value !== 'string' || !/^-?\d+$/.test(value)) return DEFAULT_POOL_TTL_MS;
  const parsed = Number(value);
  if (parsed <= 0) return 1;
  if (!Number.isSafeInteger(parsed)) return MAX_POOL_TTL_MS;
  return Math.min(parsed, MAX_POOL_TTL_MS);
}

export function createQuotaPoolState({
  config,
  ttlMs = DEFAULT_POOL_TTL_MS,
  maxRecoveryProbes,
  nowMs = Date.now,
} = {}) {
  const parsed = parseQuotaPoolConfig(config);
  const ttl = checkedTtl(ttlMs);
  const probeBudget = parsed.maxRecoveryProbes;
  if (maxRecoveryProbes !== undefined && maxRecoveryProbes !== probeBudget) {
    throw new Error('REVIEW_QUOTA_POOL_PROBE_BUDGET_MISMATCH');
  }
  if (typeof nowMs !== 'function') throw new Error('REVIEW_QUOTA_POOL_CLOCK_INVALID');

  const states = new Map();
  const recoveryProbeUsage = new Map();
  const poolFor = modelId => parsed.modelPools.get(modelId) ?? `model:${modelId}`;
  const knownModel = modelId => typeof modelId === 'string' && parsed.modelPools.has(modelId);
  const clearPool = modelId => {
    const poolId = poolFor(modelId);
    const entry = states.get(poolId);
    if (!entry) return Object.freeze({ poolId, cleared: false, marks: 0, expiresAtMs: null });
    states.delete(poolId);
    return Object.freeze({ poolId, cleared: true, marks: entry.marks, expiresAtMs: entry.expiresAtMs });
  };

  return Object.freeze({
    evaluate(modelId) {
      if (typeof modelId !== 'string' || !modelId) throw new Error('REVIEW_QUOTA_POOL_MODEL_INVALID');
      const poolId = poolFor(modelId);
      const entry = states.get(poolId);
      if (!entry) {
        return Object.freeze({
          blocked: false,
          recoveryProbe: false,
          reason: 'available',
          poolId,
          marks: 0,
          expiresAtMs: null,
          expiresInMs: null,
          knownPool: knownModel(modelId),
        });
      }

      const now = nowMs();
      if (!Number.isFinite(now)) throw new Error('REVIEW_QUOTA_POOL_CLOCK_INVALID');
      const expiresInMs = Math.max(0, entry.expiresAtMs - now);
      if (now < entry.expiresAtMs) {
        return Object.freeze({
          blocked: true,
          recoveryProbe: false,
          reason: 'pool_unavailable',
          poolId,
          marks: entry.marks,
          expiresAtMs: entry.expiresAtMs,
          expiresInMs,
          evaluatedAtMs: now,
          knownPool: knownModel(modelId),
        });
      }
      if (entry.probePending) {
        return Object.freeze({
          blocked: true,
          recoveryProbe: false,
          reason: 'probes_exhausted',
          poolId,
          marks: entry.marks,
          expiresAtMs: entry.expiresAtMs,
          expiresInMs,
          evaluatedAtMs: now,
          knownPool: knownModel(modelId),
        });
      }
      const probesUsed = recoveryProbeUsage.get(poolId) ?? 0;
      if (probesUsed >= probeBudget) {
        return Object.freeze({
          blocked: true,
          recoveryProbe: false,
          reason: 'probes_exhausted',
          poolId,
          marks: entry.marks,
          expiresAtMs: entry.expiresAtMs,
          expiresInMs,
          evaluatedAtMs: now,
          knownPool: knownModel(modelId),
        });
      }

      recoveryProbeUsage.set(poolId, probesUsed + 1);
      entry.probePending = true;
      return Object.freeze({
        blocked: false,
        recoveryProbe: true,
        reason: 'expired',
        poolId,
        marks: entry.marks,
        expiresAtMs: entry.expiresAtMs,
        expiresInMs,
        evaluatedAtMs: now,
        knownPool: knownModel(modelId),
      });
    },

    observeRateLimited(modelId) {
      if (typeof modelId !== 'string' || !modelId) throw new Error('REVIEW_QUOTA_POOL_MODEL_INVALID');
      const now = nowMs();
      if (!Number.isFinite(now)) throw new Error('REVIEW_QUOTA_POOL_CLOCK_INVALID');
      const poolId = poolFor(modelId);
      const prior = states.get(poolId);
      const marks = Math.min(9999, (prior?.marks ?? 0) + 1);
      const entry = {
        expiresAtMs: now + ttl,
        marks,
        probePending: false,
      };
      states.set(poolId, entry);
      return Object.freeze({
        poolId,
        marks,
        expiresAtMs: entry.expiresAtMs,
        expiresInMs: ttl,
        evaluatedAtMs: now,
        recoveryProbe: (recoveryProbeUsage.get(poolId) ?? 0) > 0,
        knownPool: knownModel(modelId),
      });
    },

    observeSuccess(modelId) {
      if (typeof modelId !== 'string' || !modelId) throw new Error('REVIEW_QUOTA_POOL_MODEL_INVALID');
      return clearPool(modelId);
    },

    observeOtherFailure(modelId) {
      if (typeof modelId !== 'string' || !modelId) throw new Error('REVIEW_QUOTA_POOL_MODEL_INVALID');
      const poolId = poolFor(modelId);
      const entry = states.get(poolId);
      if (!entry?.probePending) {
        return Object.freeze({ poolId, cleared: false, marks: entry?.marks ?? 0, expiresAtMs: entry?.expiresAtMs ?? null });
      }
      entry.probePending = false;
      return Object.freeze({
        poolId,
        cleared: false,
        marks: entry.marks,
        expiresAtMs: entry.expiresAtMs,
      });
    },

    cancelRecoveryProbe(modelId) {
      if (typeof modelId !== 'string' || !modelId) throw new Error('REVIEW_QUOTA_POOL_MODEL_INVALID');
      const poolId = poolFor(modelId);
      const entry = states.get(poolId);
      if (!entry?.probePending) {
        return Object.freeze({
          poolId,
          cancelled: false,
          marks: entry?.marks ?? 0,
          expiresAtMs: entry?.expiresAtMs ?? null,
        });
      }
      const probesUsed = recoveryProbeUsage.get(poolId) ?? 0;
      if (probesUsed <= 1) recoveryProbeUsage.delete(poolId);
      else recoveryProbeUsage.set(poolId, probesUsed - 1);
      entry.probePending = false;
      return Object.freeze({
        poolId,
        cancelled: true,
        marks: entry.marks,
        expiresAtMs: entry.expiresAtMs,
      });
    },

    diagnosticIdentity(modelId) {
      const configuredPool = typeof modelId === 'string' ? parsed.modelPools.get(modelId) : undefined;
      const safeModel = typeof modelId === 'string' && MODEL_ID.test(modelId)
        && !isCredentialShapedModelId(modelId) && parsed.modelPools.has(modelId)
        ? modelId
        : 'unavailable';
      return Object.freeze({
        poolId: configuredPool ?? 'unavailable',
        modelId: safeModel,
      });
    },
  });
}

export function createParallelQuotaPoolState({
  config, ttlMs = DEFAULT_POOL_TTL_MS, nowMs = Date.now,
} = {}) {
  const parsed = parseQuotaPoolConfig(config);
  const ttl = checkedTtl(ttlMs);
  const diagnostics = createQuotaPoolState({ config, ttlMs, nowMs });
  const pools = new Map();
  let halted = false;
  const poolFor = model => parsed.modelPools.get(model) ?? `model:${model}`;
  function state(model) {
    if (typeof model !== 'string' || !model) throw new Error('REVIEW_QUOTA_POOL_MODEL_INVALID');
    const id = poolFor(model);
    if (!pools.has(id)) pools.set(id, { id, mark: null, warm: false, used: 0, active: new Set(), waiters: new Set() });
    return pools.get(id);
  }
  const wake = s => { for (const resolve of [...s.waiters]) resolve(); };
  const clock = () => {
    const value = nowMs();
    if (!Number.isSafeInteger(value) || value <= 0) throw new Error('REVIEW_QUOTA_POOL_CLOCK_INVALID');
    return value;
  };
  const evidence = (s, now, recoveryProbe = false) => ({
    poolId: s.id, marks: s.mark?.marks ?? 0, expiresAtMs: s.mark?.expiresAtMs ?? null,
    expiresInMs: s.mark ? Math.max(0, s.mark.expiresAtMs - now) : null,
    evaluatedAtMs: now, recoveryProbe,
  });
  function wait(s, signal) {
    return new Promise(resolve => {
      const done = () => {
        s.waiters.delete(done);
        signal?.removeEventListener('abort', done);
        resolve();
      };
      s.waiters.add(done);
      signal?.addEventListener('abort', done, { once: true });
      if (signal?.aborted) done();
    });
  }
  function requireActive(model, gate) {
    const s = state(model);
    if (!s.active.has(gate) || gate.model !== model) throw new Error('REVIEW_QUOTA_ADMISSION_INVALID');
    return s;
  }
  return Object.freeze({
    parallel: true,
    diagnosticIdentity: diagnostics.diagnosticIdentity,
    isHalted: () => halted,
    halt() {
      halted = true;
      for (const pool of pools.values()) wake(pool);
    },
    async acquire(model, signal, onAdmission) {
      const s = state(model);
      while (!halted && !signal?.aborted) {
        const now = clock();
        if (s.mark && now < s.mark.expiresAtMs) {
          const gate = Object.freeze({ ...evidence(s, now), blocked: true, reason: 'pool_unavailable' });
          onAdmission(gate);
          return gate;
        }
        // Never skip a pending recovery as if it had already been consumed.
        // Wait for all pre-mark attempts to drain before admitting the probe.
        if (s.mark && s.active.size > 0 || !s.mark && !s.warm && s.active.size > 0) {
          await wait(s, signal);
          continue;
        }
        if (s.mark && s.used >= parsed.maxRecoveryProbes) {
          const gate = Object.freeze({ ...evidence(s, now), blocked: true, reason: 'probes_exhausted' });
          onAdmission(gate);
          return gate;
        }
        const recoveryProbe = Boolean(s.mark);
        const gate = { ...evidence(s, now, recoveryProbe), model, blocked: false,
          reason: recoveryProbe ? 'expired' : 'available', cancelled: false };
        if (recoveryProbe) s.used++;
        s.active.add(gate);
        try { onAdmission(gate); } catch (error) {
          s.active.delete(gate);
          if (recoveryProbe) s.used--;
          wake(s);
          throw error;
        }
        return gate;
      }
      return null;
    },
    observeRateLimited(model, gate) {
      const s = requireActive(model, gate);
      if (gate.cancelled) throw new Error('REVIEW_QUOTA_ADMISSION_INVALID');
      const now = clock();
      s.mark = { marks: Math.min(9999, (s.mark?.marks ?? 0) + 1), expiresAtMs: now + ttl };
      s.warm = false;
      return evidence(s, now, gate.recoveryProbe);
    },
    observeSuccess(model, gate) {
      const s = requireActive(model, gate);
      const prior = s.mark;
      if (gate.recoveryProbe && !gate.cancelled) s.mark = null;
      if (!s.mark) s.warm = true;
      return { poolId: s.id, cleared: Boolean(prior && !s.mark), marks: prior?.marks ?? 0 };
    },
    observeOtherFailure(model, gate) {
      const s = requireActive(model, gate);
      return { poolId: s.id, cleared: false, marks: s.mark?.marks ?? 0 };
    },
    cancelRecoveryProbe(model, gate) {
      const s = requireActive(model, gate);
      if (gate.recoveryProbe && !gate.cancelled) {
        gate.cancelled = true;
        s.used--;
      }
    },
    release(model, gate) {
      if (!gate || gate.blocked) return;
      const s = requireActive(model, gate);
      s.active.delete(gate);
      wake(s);
    },
  });
}
