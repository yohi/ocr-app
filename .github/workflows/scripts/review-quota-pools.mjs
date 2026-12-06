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
