import { randomBytes } from 'node:crypto';
import { linkSync, lstatSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { assertRunBindingValid, assertRunBindingEquals } from './ocr-run-binding.mjs';
import { evaluateRoutingStartup } from './routing-authorization.mjs';
import { loadVerifiedCertification, loadPinnedCliInventory } from './load-review-certification.mjs';

const INVALID = 'ROUTING_EXECUTION_CONTEXT_INVALID';
const DENIED = 'ROUTING_ACTIVATION_DENIED';
const LIMIT = 64 * 1024;
const KEYS = ['schema_version', 'binding', 'repo_identity', 'authorization', 'certification_refs', 'cli_inventory_sha256', 'cli_binary_sha256'];

function failure(code, reason) {
  throw Object.assign(new Error(code), { code, ...(reason ? { reason } : {}) });
}

function exact(value, keys) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    && Object.getPrototypeOf(value) === Object.prototype && Object.keys(value).length === keys.length
    && keys.every(key => Object.hasOwn(value, key));
}

function digestMatches(contextDigest, trustedDigest) {
  return typeof trustedDigest === 'string' && contextDigest === trustedDigest.replace(/^sha256:/, '');
}

function validContext(context) {
  const legacyBinding = exact(context?.binding, ['workflowRunId', 'runAttempt', 'headSha', 'mode']);
  const optedInBinding = exact(context?.binding, ['workflowRunId', 'runAttempt', 'headSha', 'mode', 'decisionLlmEnabled']);
  const routingBinding = exact(context?.binding, ['workflowRunId', 'runAttempt', 'headSha', 'mode', 'decisionLlmEnabled', 'reviewModelRoutingEnabled']);
  if (!exact(context, KEYS) || context.schema_version !== '1' || (!legacyBinding && !optedInBinding && !routingBinding)
    || !exact(context.repo_identity, ['repoId', 'fullName', 'headSha'])
    || !exact(context.authorization, ['policy_sha256', 'catalog_sha256', 'source_manifest_sha256', 'approval_refs'])
    || !Array.isArray(context.authorization.approval_refs) || !context.authorization.approval_refs.every(v => typeof v === 'string')
    || !Array.isArray(context.certification_refs) || !context.certification_refs.every(v => typeof v === 'string')
    || ![context.authorization.policy_sha256, context.authorization.catalog_sha256, context.authorization.source_manifest_sha256]
      .every(v => typeof v === 'string' && /^[0-9a-f]{64}$/.test(v))
    || ![context.cli_inventory_sha256, context.cli_binary_sha256].every(v => v === null || (typeof v === 'string' && /^[0-9a-f]{64}$/.test(v)))) return false;
  try { assertRunBindingValid(context.binding); } catch { return false; }
  return Number.isSafeInteger(context.repo_identity.repoId) && context.repo_identity.repoId > 0
    && typeof context.repo_identity.fullName === 'string' && /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(context.repo_identity.fullName)
    && context.repo_identity.headSha === context.binding.headSha;
}

export function writeRoutingExecutionContext({ runTemp, context, fileSystem = { ...{ writeFileSync, linkSync, unlinkSync } } }) {
  let temp;
  try {
    if (typeof runTemp !== 'string' || !runTemp || !validContext(context)) return failure(INVALID);
    const destination = join(runTemp, 'ocr-routing-execution-context.json');
    temp = join(runTemp, `.ocr-routing-execution-context-${randomBytes(12).toString('hex')}.tmp`);
    fileSystem.writeFileSync(temp, `${JSON.stringify(context)}\n`, { flag: 'wx', mode: 0o600 });
    fileSystem.linkSync(temp, destination);
    fileSystem.unlinkSync(temp);
    temp = undefined;
  } catch { failure(INVALID); }
  finally {
    if (temp) {
      // Ignore cleanup failures so they do not replace the normalized error above.
      try { fileSystem.unlinkSync(temp); } catch { }
    }
  }
}

export function readRoutingExecutionContext({ runTemp, expectedBinding, fileSystem = { lstatSync, readFileSync } }) {
  try {
    try { assertRunBindingValid(expectedBinding); }
    catch { return failure(INVALID, 'RUN_BINDING_MISMATCH'); }
    const path = join(runTemp, 'ocr-routing-execution-context.json');
    const stat = fileSystem.lstatSync(path);
    if (!stat.isFile() || stat.isSymbolicLink() || stat.size > LIMIT) return failure(INVALID, 'CONTEXT_READ_INVALID');
    const bytes = fileSystem.readFileSync(path);
    if (bytes.byteLength > LIMIT) return failure(INVALID, 'CONTEXT_READ_INVALID');
    const context = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
    if (!validContext(context)) return failure(INVALID, 'CONTEXT_SCHEMA_INVALID');
    try { assertRunBindingEquals(expectedBinding, context.binding, true); }
    catch { return failure(INVALID, 'RUN_BINDING_MISMATCH'); }
    return context;
  } catch (error) {
    if (error?.code === INVALID && ['CONTEXT_READ_INVALID', 'CONTEXT_SCHEMA_INVALID', 'RUN_BINDING_MISMATCH'].includes(error.reason)) throw error;
    return failure(INVALID, 'CONTEXT_READ_INVALID');
  }
}

export function revalidateRoutingExecutionContext({ context, expectedBinding, trustedInputs, repoIdentity, now, cliBinarySha256 }) {
  try {
    if (!validContext(context)) return failure(INVALID, 'CONTEXT_SCHEMA_INVALID');
    try { assertRunBindingEquals(expectedBinding, context.binding, true); }
    catch { return failure(INVALID, 'RUN_BINDING_MISMATCH'); }
    const offModeRouting = expectedBinding.mode === 'off'
      && (expectedBinding.decisionLlmEnabled === true || expectedBinding.reviewModelRoutingEnabled === true);
    if (context.repo_identity.repoId !== repoIdentity.repo_id || context.repo_identity.fullName !== repoIdentity.full_name
      || context.repo_identity.headSha !== expectedBinding.headSha) return failure(INVALID, 'REPO_IDENTITY_MISMATCH');
    if (!digestMatches(context.authorization.policy_sha256, trustedInputs.policySha256)) return failure(INVALID, 'POLICY_DIGEST_MISMATCH');
    if (!digestMatches(context.authorization.catalog_sha256, trustedInputs.catalogSha256)) return failure(INVALID, 'CATALOG_DIGEST_MISMATCH');
    if (!digestMatches(context.authorization.source_manifest_sha256, trustedInputs.sourceManifestSha256)) return failure(INVALID, 'SOURCE_MANIFEST_MISMATCH');
    let startupAuthorization;
    if (offModeRouting) {
      if (context.authorization.approval_refs.length !== 0) return failure(INVALID, 'OPT_IN_APPROVAL_REFS_INVALID');
      startupAuthorization = { authorized: true, reason: 'GLOBAL_FLAG', approvalRefs: [] };
    } else {
      startupAuthorization = evaluateRoutingStartup({
        mode: expectedBinding.mode, repoIdentity: { repo_id: repoIdentity.repo_id, full_name: repoIdentity.full_name },
        registry: trustedInputs.registry, operationalDossiers: trustedInputs.operationalDossiers,
        policySha256: trustedInputs.policySha256, catalogSha256: trustedInputs.catalogSha256,
        sourceManifestSha256: trustedInputs.sourceManifestSha256, now,
      });
      if (!startupAuthorization.authorized || startupAuthorization.approvalRefs.join('\0') !== context.authorization.approval_refs.join('\0')) return failure(DENIED, 'STARTUP_APPROVAL_MISMATCH');
    }
    if (trustedInputs.needsModel) {
      if (context.cli_binary_sha256 === null || context.cli_inventory_sha256 === null) return failure(INVALID, 'CLI_IDENTITY_MISSING');
      if (context.cli_binary_sha256 !== cliBinarySha256) return failure(INVALID, 'CLI_DIGEST_MISMATCH');
    }
    let certifiedBundle = null;
    if (trustedInputs.needsModel) {
      if (trustedInputs.index?.cli_inventory?.sha256 !== context.cli_inventory_sha256) return failure(DENIED, 'CLI_INVENTORY_DIGEST_MISMATCH');
      if (offModeRouting) {
        if (context.certification_refs.length !== 0) return failure(INVALID, 'OPT_IN_CERTIFICATION_REFS_INVALID');
        const pinned = loadPinnedCliInventory({ index: trustedInputs.index,
          readEvidence: trustedInputs.readEvidence, cliBinarySha256 });
        certifiedBundle = { catalog: trustedInputs.catalog,
          evidence: { certification_refs: [], cli_available_models: pinned.cliAvailableModels,
            inventorySha256: pinned.inventorySha256, cliBinarySha256: pinned.cliBinarySha256,
            index: trustedInputs.index,
            revokedRefs: trustedInputs.registry?.revoked_refs,
            readEvidence: trustedInputs.readEvidence } };
      } else {
        const verified = loadVerifiedCertification({ catalog: trustedInputs.catalog, index: trustedInputs.index,
          registry: trustedInputs.registry, repoIdentity, now, readEvidence: trustedInputs.readEvidence, cliBinarySha256 });
        if (verified.cliAvailableModels.length === 0) return failure(DENIED, 'CERTIFICATION_VALIDATION_FAILED');
        if (context.certification_refs.some(ref => !verified.verifiedCertificationRefs.some(item => item.certification_reference === ref))) return failure(DENIED, 'CERTIFICATION_REFERENCE_MISMATCH');
        certifiedBundle = {
          catalog: trustedInputs.catalog,
          evidence: {
            certification_refs: verified.verifiedCertificationRefs,
            cli_available_models: verified.cliAvailableModels,
          },
        };
      }
    } else if (context.certification_refs.length !== 0 || context.cli_inventory_sha256 !== null || context.cli_binary_sha256 !== null) return failure(INVALID, 'UNEXPECTED_MODEL_EVIDENCE');
    return { startupAuthorization, certifiedBundle };
  } catch (error) {
    if (error?.code === INVALID || error?.code === DENIED) throw error;
    return failure(DENIED, 'CERTIFICATION_VALIDATION_FAILED');
  }
}
