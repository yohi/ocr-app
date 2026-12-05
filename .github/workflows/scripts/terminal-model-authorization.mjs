import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { lstatSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { isCredentialShapedModelId } from './credential-shaped-model-id.mjs';
import { parseAgyModelsEnvelope } from './agy-google-ai-pro-model-probe.mjs';
import { assertSerializedRunBindingMatches } from './ocr-run-binding.mjs';
import { isPinnedTerminalModelApproved } from './pinned-model-certification.mjs';

const MODEL_ID = /^[A-Za-z0-9][A-Za-z0-9._:/+-]{0,127}$/;
const SHA = /^[a-f0-9]{64}$/;
const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const filename = 'terminal-authorization.json';

export function isSafeTerminalModelId(model) {
  return typeof model === 'string' && MODEL_ID.test(model) && !isCredentialShapedModelId(model);
}

// Stable independent revocation reference; it does not create or imply a certification.
export const terminalRevocationRef = model => 'OWNER-TERMINAL-MODEL-' + hash(model).toUpperCase();

export function terminalModelDenialReason({ model, catalog, evidence }) {
  if (!isSafeTerminalModelId(model)) return 'invalid_model';
  if (!Array.isArray(catalog?.models) || !Array.isArray(evidence?.revokedRefs) ||
      !Array.isArray(evidence?.index?.certifications) || typeof evidence?.readEvidence !== 'function') {
    return 'authority_unavailable';
  }
  if (catalog.models.some(item => item.model_id === model &&
      ['suspended', 'revoked'].includes(item.certification_status)) ||
      evidence.revokedRefs.includes(terminalRevocationRef(model))) return 'revoked';
  // An existing model revocation must survive removal from the runtime catalog.
  // Resolve only revoked index entries; no certification is required for a new terminal.
  try {
    for (const item of evidence.index.certifications) {
      if (!evidence.revokedRefs.includes(item.approval_ref)) continue;
      const bytes = evidence.readEvidence(item.path);
      if (!(bytes instanceof Uint8Array) || bytes.byteLength > 65536 ||
          hash(bytes) !== item.sha256) return 'authority_unavailable';
      const cert = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
      if (!isSafeTerminalModelId(cert.model_id)) return 'authority_unavailable';
      if (cert.model_id === model) return 'revoked';
    }
  } catch { return 'authority_unavailable'; }
  return null;
}

// No prompt, target cwd, or PR data. Reuse the existing trusted agy models protocol.
export function probeTerminalModelAvailability({ model, cliIdentity, env = process.env, execute = execFileSync }) {
  if (!isSafeTerminalModelId(model) || !SHA.test(cliIdentity?.binarySha256 ?? '') ||
      typeof cliIdentity?.resolvedPath !== 'string' || !cliIdentity.resolvedPath.startsWith('/') ||
      typeof env.RUNNER_TEMP !== 'string' || !env.RUNNER_TEMP.startsWith('/')) return false;
  try {
    const childEnv = Object.fromEntries(['HOME', 'PATH', 'LANG', 'LC_ALL', 'TMPDIR', 'XDG_CONFIG_HOME',
      'XDG_CACHE_HOME', 'SSL_CERT_FILE', 'SSL_CERT_DIR'].filter(key => typeof env[key] === 'string')
      .map(key => [key, env[key]]));
    childEnv.AGY_CLI_DISABLE_AUTO_UPDATE = 'true';
    const output = execute(cliIdentity.resolvedPath, ['--output-format', 'json', 'models'], {
      cwd: env.RUNNER_TEMP, env: childEnv, encoding: 'utf8', timeout: 90_000,
      maxBuffer: 256 * 1024, stdio: ['ignore', 'pipe', 'pipe'],
    });
    return parseAgyModelsEnvelope(output).has(model);
  } catch { return false; }
}

function expectedProof({ binding, route, model, cliIdentity, repoIdentity, ownerConfigurationExplicitlyConfigured }) {
  assertSerializedRunBindingMatches(binding, route);
  if (ownerConfigurationExplicitlyConfigured !== true || binding.mode !== 'off' || binding.decisionLlmEnabled !== true ||
      model !== route.terminal_model_id || !isSafeTerminalModelId(model) ||
      !SHA.test(cliIdentity?.binarySha256 ?? '') ||
      !Number.isSafeInteger(repoIdentity?.repo_id) || repoIdentity.repo_id < 1 ||
      typeof repoIdentity.full_name !== 'string' || !/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repoIdentity.full_name)) {
    throw new Error('ROUTING_ACTIVATION_DENIED');
  }
  return {
    schema_version: '1', source: 'owner_configured_live_cli', model_id: model,
    owner_configuration_explicitly_configured: true,
    workflow_run_id: binding.workflowRunId, run_attempt: binding.runAttempt,
    head_sha: binding.headSha, effective_mode: 'off', decision_llm_enabled: true,
    cli_binary_sha256: cliIdentity.binarySha256, repo_id: repoIdentity.repo_id,
    repo: repoIdentity.full_name,
  };
}

export function writeTerminalAuthorization({ runTemp, ...input }) {
  const proof = expectedProof(input);
  const path = join(runTemp, 'ocr-routing', filename);
  const bytes = JSON.stringify(proof);
  try { writeFileSync(path, bytes, { flag: 'wx', mode: 0o600 }); }
  catch (error) {
    if (error?.code !== 'EEXIST' || !lstatSync(path).isFile() ||
        lstatSync(path).isSymbolicLink() || lstatSync(path).size > 4096 ||
        readFileSync(path, 'utf8') !== bytes) throw new Error('ROUTING_ACTIVATION_DENIED');
  }
  return proof;
}

export function readTerminalAuthorization({ runTemp, catalog, evidence, ...input }) {
  const path = join(runTemp, 'ocr-routing', filename);
  const expected = expectedProof(input);
  const stat = lstatSync(path);
  if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 4096 ||
      readFileSync(path, 'utf8') !== JSON.stringify(expected) ||
      terminalModelDenialReason({ model: input.model, catalog, evidence })) {
    throw new Error('ROUTING_ACTIVATION_DENIED');
  }
  return expected;
}

export function readAttemptedTerminalAuthorization({ attempts, runTemp, route, ...input }) {
  if (!Array.isArray(attempts) || !isSafeTerminalModelId(route?.terminal_model_id)) {
    throw new Error('ROUTING_ACTIVATION_DENIED');
  }
  const attempted = attempts.some(event => event?.model === route.terminal_model_id);
  const evidence = input.evidence;
  const pinnedEvidence = evidence && {
    ...evidence,
    cliAvailableModels: evidence.cliAvailableModels ?? evidence.cli_available_models,
  };
  const requiresIndependentProof = attempted &&
    !isPinnedTerminalModelApproved(input.catalog, route.terminal_model_id, pinnedEvidence);
  if (!requiresIndependentProof) {
    try { unlinkSync(join(runTemp, 'ocr-routing', filename)); }
    catch (error) {
      if (error?.code !== 'ENOENT') throw new Error('ROUTING_ACTIVATION_DENIED');
    }
    return null;
  }
  try {
    return readTerminalAuthorization({ ...input, runTemp, route,
      model: input.model ?? route.terminal_model_id });
  } catch {
    throw new Error('ROUTING_ACTIVATION_DENIED');
  }
}

// Used by the offline attempt validator only after the workflow has checked
// the trusted runner-local proof against its run, repository, CLI and current authority.
export function independentTerminalForRoute(proof, route, evidence) {
  return proof?.schema_version === '1' && proof.source === 'owner_configured_live_cli' &&
    proof.owner_configuration_explicitly_configured === true &&
    route?.effective_mode === 'off' && route.decision_llm_enabled === true &&
    proof.effective_mode === 'off' && proof.decision_llm_enabled === true &&
    proof.workflow_run_id === route.workflow_run_id && proof.run_attempt === route.run_attempt &&
    proof.head_sha === route.head_sha && isSafeTerminalModelId(proof.model_id) &&
    proof.model_id === route.terminal_model_id && SHA.test(proof.cli_binary_sha256) &&
    proof.cli_binary_sha256 === evidence?.cliBinarySha256 ? proof.model_id : null;
}
