import { createHash } from 'node:crypto';
import { isReviewApiModel, isReviewRuntimeAvailable, reviewApiRuntimeSha256 } from './review-api-routes.mjs';

const HASH = /^[0-9a-f]{64}$/;
const DATE = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/;
const CERTIFICATION_KEYS = [
  'schema_version', 'model_id', 'capability_tier', 'catalog_version',
  'issued_at', 'expires_at', 'capability_evidence_sha256', 'cli_evidence_sha256',
];
// Schema 2 binds an API runtime instead of an agy inventory entry. The two
// versions are not interchangeable: agy evidence never certifies an API route.
const API_CERTIFICATION_KEYS = [...CERTIFICATION_KEYS.slice(0, -1), 'runtime_evidence_sha256', 'gateway_identity_sha256'];
const INVENTORY_KEYS = [
  'schema_version', 'cli_version', 'cli_binary_sha256', 'models', 'observed_at', 'expires_at',
];

function isRecord(value, keys) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    && Object.getPrototypeOf(value) === Object.prototype
    && Object.keys(value).length === keys.length
    && keys.every(key => Object.hasOwn(value, key) && value[key] !== undefined);
}

function validDate(value) {
  return typeof value === 'string' && DATE.test(value) && Number.isFinite(Date.parse(value))
    && new Date(value).toISOString() === value;
}

function validEvidencePath(path) {
  return typeof path === 'string' && path.length > 0 && !path.startsWith('/')
    && !path.includes('\\') && !path.split('/').some(part => !part || part === '.' || part === '..');
}

function digest(bytes) {
  return createHash('sha256').update(bytes).digest('hex');
}

// Returns the hash-bound certificate and its index entry, or null. It does not
// decide revocation or expiry. May throw on unreadable evidence.
function readCertification(model, index, readEvidence) {
  const sha256 = model.certification_reference.slice('sha256:'.length);
  const matching = index.certifications.filter(entry => entry?.sha256 === sha256);
  if (matching.length !== 1) return null;
  const entry = matching[0];
  if (!isRecord(entry, ['path', 'sha256', 'approval_ref'])
    || !validEvidencePath(entry.path) || !HASH.test(entry.sha256)
    || typeof entry.approval_ref !== 'string' || !entry.approval_ref) return null;

  const bytes = readEvidence(entry.path);
  if (!(Buffer.isBuffer(bytes) || bytes instanceof Uint8Array) || bytes.byteLength > 65_536
    || digest(bytes) !== sha256) return null;
  const certification = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
  const apiModel = isReviewApiModel(model.model_id);
  if (!isRecord(certification, apiModel ? API_CERTIFICATION_KEYS : CERTIFICATION_KEYS)
    || certification.schema_version !== (apiModel ? '2' : '1')
    || certification.model_id !== model.model_id
    || certification.capability_tier !== model.capability_tier
    || certification.catalog_version !== model.catalog_version
    || !HASH.test(certification.capability_evidence_sha256)
    || (apiModel
      ? certification.runtime_evidence_sha256 !== reviewApiRuntimeSha256(model.model_id)
        || !HASH.test(certification.gateway_identity_sha256)
      : !HASH.test(certification.cli_evidence_sha256))
    || !validDate(certification.issued_at) || !validDate(certification.expires_at)
    || Date.parse(certification.issued_at) >= Date.parse(certification.expires_at)) return null;
  return { entry, certification };
}

// The Gateway and period an API certification allows. The API Host enforces
// both at send and accept time. Revocation stays with validatePinnedModelCertification,
// which the routing authorization runs against the current registry per attempt.
export function readApiCertificationBinding({ modelId, catalog, index, readEvidence } = {}) {
  try {
    const models = catalog.models.filter(model => model?.model_id === modelId);
    if (!isReviewApiModel(modelId) || models.length !== 1 || models[0].certification_status !== 'certified') return null;
    const certification = readCertification(models[0], index, readEvidence)?.certification;
    return certification ? Object.freeze({
      gatewayIdentitySha256: certification.gateway_identity_sha256,
      issuedAtMs: Date.parse(certification.issued_at),
      expiresAtMs: Date.parse(certification.expires_at),
    }) : null;
  } catch {
    return null;
  }
}

// Advisory routing ignores certificate expiration here (the API Host enforces
// it for API routes; this also audits finished runs), but the immutable,
// model-specific evidence and the exact pinned CLI inventory remain required.
export function validatePinnedModelCertification({ model, evidence } = {}) {
  try {
    const available = evidence?.cliAvailableModels;
    const index = evidence?.index;
    const inventorySha256 = evidence?.inventorySha256;
    const revokedRefs = evidence?.revokedRefs;
    if (!model || model.certification_status !== 'certified'
      || typeof model.model_id !== 'string' || !model.model_id
      || !['fast', 'deep'].includes(model.capability_tier)
      || typeof model.catalog_version !== 'string' || !model.catalog_version
      || typeof model.certification_reference !== 'string'
      || !/^sha256:[0-9a-f]{64}$/.test(model.certification_reference)
      || !isRecord(index, ['schema_version', 'certifications', 'cli_inventory'])
      || index.schema_version !== '1'
      || !Array.isArray(available) || !available.every(id => typeof id === 'string' && id.length > 0)
      || new Set(available).size !== available.length || !isReviewRuntimeAvailable(model.model_id, available)
      || !HASH.test(inventorySha256)
      || !HASH.test(evidence.cliBinarySha256)
      || !isRecord(index?.cli_inventory, ['path', 'sha256', 'approval_ref'])
      || index.cli_inventory.sha256 !== inventorySha256
      || !validEvidencePath(index.cli_inventory.path)
      || typeof index.cli_inventory.approval_ref !== 'string' || !index.cli_inventory.approval_ref
      || !Array.isArray(index.certifications)
      || !Array.isArray(revokedRefs) || !revokedRefs.every(ref => typeof ref === 'string')
      || revokedRefs.includes(index.cli_inventory.approval_ref)
      || typeof evidence.readEvidence !== 'function') return null;

    const inventoryBytes = evidence.readEvidence(index.cli_inventory.path);
    if (!(Buffer.isBuffer(inventoryBytes) || inventoryBytes instanceof Uint8Array)
      || inventoryBytes.byteLength > 65_536 || digest(inventoryBytes) !== inventorySha256) return null;
    const inventory = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(inventoryBytes));
    if (!isRecord(inventory, INVENTORY_KEYS) || inventory.schema_version !== '1'
      || typeof inventory.cli_version !== 'string' || !inventory.cli_version
      || !HASH.test(inventory.cli_binary_sha256)
      || inventory.cli_binary_sha256 !== evidence.cliBinarySha256
      || !Array.isArray(inventory.models) || !inventory.models.every(id => typeof id === 'string' && id.length > 0)
      || new Set(inventory.models).size !== inventory.models.length
      || !validDate(inventory.observed_at) || !validDate(inventory.expires_at)
      || Date.parse(inventory.observed_at) >= Date.parse(inventory.expires_at)
      || inventory.models.length !== available.length
      || inventory.models.some((id, index) => id !== available[index])) return null;

    const verified = readCertification(model, index, evidence.readEvidence);
    if (!verified || revokedRefs.includes(verified.entry.approval_ref)) return null;
    return { approvalRef: verified.entry.approval_ref };
  } catch {
    return null;
  }
}

// Off+Decision terminal models supplement the resolved route only when the
// pinned catalog, certification evidence, and exact CLI inventory approve them.
export function isPinnedTerminalModelApproved(catalog, modelId, evidence) {
  if (typeof modelId !== 'string' || !Array.isArray(catalog?.models)) return false;
  const models = catalog.models.filter(model => model?.model_id === modelId);
  if (models.length !== 1 || models[0].certification_status !== 'certified') return false;
  const available = evidence?.cliAvailableModels;
  return Array.isArray(available) && available.includes(modelId)
    && validatePinnedModelCertification({ model: models[0], evidence }) !== null;
}
