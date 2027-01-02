import { fetchCurrentRoutingAuthorization } from './routing-authorization.mjs';
import { evaluateRoutingStartup } from './routing-authorization.mjs';
import { readInstalledCliIdentity as defaultReadInstalledCliIdentity } from './load-review-certification.mjs';
import { readRoutingExecutionContext, revalidateRoutingExecutionContext } from './routing-execution-context.mjs';
import { assertSerializedRunBindingMatches } from './ocr-run-binding.mjs';
import { validateRoutingDecisionRecord } from './ocr-routing-audit.mjs';
import { authorizePhaseAAttempt as authorizePhaseAAttemptThroughRoute } from './ocr-phase-a-attempt-gate.mjs';
import { resolvePhaseAMode } from './ocr-phase-a-config.mjs';
import { terminalModelDenialReason, probeTerminalModelAvailability, writeTerminalAuthorization } from './terminal-model-authorization.mjs';
import { normalizeAntigravityModel } from './antigravity-host.mjs';
import { isReviewRuntimeAvailable } from './review-api-routes.mjs';
import { GLM_CANARY_MODEL } from './review-glm-canary.mjs';

const STRATEGY_RANK = Object.freeze({ fast: 0, deep: 1 });

function denied(code) {
  const error = Object.assign(new Error(code), { code });
  throw error;
}

function failedResult(mode, reason) {
  return mode === 'thread'
    ? { schema_version: '1.0', mode: 'thread', status: 'failed', decision: 'keep', reason: '', message: reason }
    : { schema_version: '1.0', mode: 'review', status: 'failed', coverage: 0, findings: [], message: reason };
}

function skippedResult(mode) {
  return mode === 'thread'
    ? { schema_version: '1.0', mode: 'thread', status: 'skipped', decision: 'keep', reason: '', message: 'REVIEW_SKIPPED_NO_REVIEWABLE_FILES' }
    : { schema_version: '1.0', mode: 'review', status: 'skipped', coverage: 0, findings: [], message: 'REVIEW_SKIPPED_NO_REVIEWABLE_FILES' };
}

export async function runRoutingReview({
  env = process.env,
  context,
  prompt,
  runHost,
  runThreadHost,
  readRoute,
  readDecision,
  readExecutionContext = readRoutingExecutionContext,
  revalidateExecutionContext = revalidateRoutingExecutionContext,
  readInstalledCliIdentity = defaultReadInstalledCliIdentity,
  createRecorder,
  writeResult,
  writeOutput,
  onProgress,
  fetchCurrentAuthorization = fetchCurrentRoutingAuthorization,
  evaluateStartup = evaluateRoutingStartup,
  resolveModels,
  probeTerminalAvailability = probeTerminalModelAvailability,
  persistTerminalAuthorization = writeTerminalAuthorization,
  authorityParams,
  trustedInputs,
  repoIdentity,
  expectedBinding,
  phaseAAttempt,
  authorizePhaseAAttempt: _untrustedPhaseAAuthorizer,
  onPhaseAAttemptReceipt,
  glmCanary = false,
  now = () => new Date().toISOString(),
  ...hostOptions
}) {
  const mode = env?.DECISION_ROUTING_MODE ?? 'off';
  const decisionLlmEnabled = env?.DECISION_LLM_ENABLED === 'true';
  const reviewModelRoutingEnabled = env?.REVIEW_MODEL_ROUTING_ENABLED === 'true';
  const globalOptIn = mode === 'off' && decisionLlmEnabled && hostOptions.mode !== 'thread';
  const offModeRoute = mode === 'off' && (decisionLlmEnabled || reviewModelRoutingEnabled) && hostOptions.mode !== 'thread';
  const appliedRoute = mode === 'enforce' || offModeRoute;
  const host = hostOptions.mode === 'thread' ? runThreadHost : runHost;
  if (glmCanary && (!offModeRoute || !reviewModelRoutingEnabled || decisionLlmEnabled || phaseAAttempt !== undefined)) {
    return failedResult(hostOptions.mode, 'ROUTING_ACTIVATION_DENIED');
  }
  if (phaseAAttempt !== undefined && hostOptions.mode === 'thread') {
    return failedResult('thread', 'PHASE_A_REVIEW_MODE_INVALID');
  }
  const legacy = {
    ...hostOptions,
    env,
    prompt,
    onProgress,
    ...(phaseAAttempt !== undefined
      ? { phaseAAttempt, onPhaseAAttemptReceipt }
      : {}),
  };
  if (mode === 'off' && !offModeRoute) return host(legacy);

  try {
    const { capResolvedModels, resolvePinnedModels, resolveCertifiedModels, isPinnedTerminalModelApproved } =
      await import('./validate-review-model-catalog.mjs');
    if (offModeRoute && (expectedBinding?.mode !== 'off'
      || expectedBinding.decisionLlmEnabled !== decisionLlmEnabled
      || (expectedBinding.reviewModelRoutingEnabled ?? false) !== reviewModelRoutingEnabled)) denied('RUN_BINDING_MISMATCH');
    if (!offModeRoute && !['shadow', 'enforce'].includes(mode)) denied('ROUTING_EXECUTION_CONTEXT_INVALID');
    const authorization = await fetchCurrentAuthorization({ ...authorityParams, now: now() });
    if (!authorization?.registry) denied('ROUTING_ACTIVATION_DENIED');
    const freshInputs = {
      policySha256: trustedInputs?.policySha256,
      catalogSha256: trustedInputs?.catalogSha256,
      sourceManifestSha256: trustedInputs?.sourceManifestSha256,
      index: trustedInputs?.index,
      catalog: trustedInputs?.catalog,
      readEvidence: trustedInputs?.readEvidence,
      readCliIdentity: trustedInputs?.readCliIdentity,
      cliBinarySha256: trustedInputs?.cliBinarySha256,
      registry: authorization.registry,
      operationalDossiers: authorization.operationalDossiers,
      certificationRepoIdentity: trustedInputs?.certificationRepoIdentity,
    };
    const startupAuthorization = offModeRoute ? { authorized: true, reason: 'GLOBAL_FLAG', approvalRefs: [] }
      : evaluateStartup({
        mode,
        repoIdentity,
        registry: freshInputs.registry,
        operationalDossiers: freshInputs.operationalDossiers,
        policySha256: freshInputs.policySha256,
        catalogSha256: freshInputs.catalogSha256,
        sourceManifestSha256: freshInputs.sourceManifestSha256,
        now: now(),
      });
    if (!startupAuthorization.authorized) denied('ROUTING_ACTIVATION_DENIED');
    let route;
    let sealed;
    let cliIdentity = null;
    let certification = null;
    let terminalDefault = null;
    let independentTerminal = null;
    const getCertifiedRouteEvidence = checked => {
      const evidence = checked.certifiedBundle?.evidence;
      const available = new Set(evidence?.cli_available_models ?? evidence?.cliAvailableModels ?? []);
      const models = freshInputs.catalog?.models?.filter(model =>
        isReviewRuntimeAvailable(model.model_id, [...available])) ?? [];
      const resolveEvidence = { verifiedCertificationRefs: evidence?.certification_refs ?? evidence?.verifiedCertificationRefs,
        cliAvailableModels: [...available],
        ...(offModeRoute ? { index: evidence?.index, revokedRefs: evidence?.revokedRefs,
          inventorySha256: evidence?.inventorySha256, cliBinarySha256: evidence?.cliBinarySha256,
          readEvidence: evidence?.readEvidence } : {}) };
      return { models, resolveEvidence };
    };
    const verifyCertifiedRoute = async (checked, attemptedModel = null) => {
      const { models, resolveEvidence } = getCertifiedRouteEvidence(checked);
      const resolver = resolveModels ?? (offModeRoute ? resolvePinnedModels : resolveCertifiedModels);
      const resolved = resolver(offModeRoute ? freshInputs.catalog : { ...freshInputs.catalog, models }, route.selected_strategy, resolveEvidence);
      if (route.strategy_ceiling !== undefined && !Object.hasOwn(STRATEGY_RANK, route.strategy_ceiling)) {
        denied('ROUTING_ACTIVATION_DENIED');
      }
      let canonical;
      try {
        canonical = capResolvedModels(freshInputs.catalog, resolved, route.selected_strategy, route.strategy_ceiling);
      } catch { denied('ROUTING_ACTIVATION_DENIED'); }
      if (canonical.primaryModelId !== route.selected_model_id
        || canonical.allowedFallbackModels.join('\0') !== route.fallback_models.join('\0')) denied('ROUTING_ACTIVATION_DENIED');
      if (offModeRoute && attemptedModel != null && attemptedModel !== route.selected_model_id &&
          !route.fallback_models.includes(attemptedModel) && attemptedModel !== terminalDefault) denied('ROUTING_ACTIVATION_DENIED');
      if (globalOptIn && attemptedModel != null && attemptedModel === terminalDefault) {
        const terminalEntry = freshInputs.catalog?.models?.find(entry => entry.model_id === terminalDefault);
        const terminalWithinCeiling = route.strategy_ceiling === undefined ||
          (terminalEntry && Object.hasOwn(STRATEGY_RANK, terminalEntry.capability_tier) &&
            STRATEGY_RANK[terminalEntry.capability_tier] >= STRATEGY_RANK[route.selected_strategy] &&
            STRATEGY_RANK[terminalEntry.capability_tier] <= STRATEGY_RANK[route.strategy_ceiling]);
        if (!terminalWithinCeiling) denied('ROUTING_ACTIVATION_DENIED');
        if (terminalModelDenialReason({ model: terminalDefault, catalog: freshInputs.catalog, evidence: resolveEvidence }) ||
            (independentTerminal === terminalDefault
              ? env.OCR_LLM_MODEL_EXPLICITLY_CONFIGURED !== 'true' || typeof env.OCR_LLM_MODEL !== 'string' ||
                !env.OCR_LLM_MODEL.trim() || normalizeAntigravityModel(env.OCR_LLM_MODEL) !== terminalDefault
              : !isPinnedTerminalModelApproved(freshInputs.catalog, terminalDefault, resolveEvidence))) {
          denied('ROUTING_ACTIVATION_DENIED');
        }
      }
      return { ...freshInputs.catalog, models };
    };
    const authorizeBeforeSpawn = async attemptedModel => {
      try {
        const current = await fetchCurrentAuthorization({ ...authorityParams, now: now() });
        if (!current?.registry) return false;
        if (offModeRoute) {
          const currentCli = await readInstalledCliIdentity({ env, targetRoot: env.TARGET_REPO_PATH });
          if (!currentCli || typeof currentCli.binarySha256 !== 'string' || !/^[0-9a-f]{64}$/.test(currentCli.binarySha256)
            || currentCli.resolvedPath !== cliIdentity?.resolvedPath || currentCli.binarySha256 !== cliIdentity?.binarySha256) return false;
          const checked = await revalidateExecutionContext({ context: sealed, expectedBinding,
            trustedInputs: { ...freshInputs, registry: current.registry, operationalDossiers: current.operationalDossiers,
              needsModel: route.reviewable_file_count > 0 }, repoIdentity, now: now(), cliBinarySha256: currentCli.binarySha256 });
          if (route.reviewable_file_count > 0) await verifyCertifiedRoute(checked, attemptedModel);
          return true;
        }
        return evaluateStartup({
          mode,
          repoIdentity,
          registry: current.registry,
          operationalDossiers: current.operationalDossiers,
          policySha256: freshInputs.policySha256,
          catalogSha256: freshInputs.catalogSha256,
          sourceManifestSha256: freshInputs.sourceManifestSha256,
          now: now(),
        }).authorized === true;
      } catch {
        return false;
      }
    };
    const runAuthorizedHost = async options => {
      let phaseRouteAuthorizationDenied = false;
      const authorizePhaseAAttempt = phaseAAttempt === undefined
        ? undefined
        : candidate => authorizePhaseAAttemptThroughRoute(candidate, {
          requestedMode: resolvePhaseAMode(env?.OCR_CODEGRAPH_PHASE_A_MODE).mode,
          routeMode: mode,
          decisionLlmEnabled,
          reviewModelRoutingEnabled,
          expectedBinding,
          repoIdentity,
          snapshots: phaseAAttempt.snapshots,
          sourceManifestSha256: trustedInputs?.sourceManifestSha256,
          phaseAAttempt,
          route,
          authorizedTerminalModel: globalOptIn ? terminalDefault : null,
          authorizeBeforeSpawn: async modelId => {
            const authorized = await authorizeBeforeSpawn(modelId);
            if (!authorized) phaseRouteAuthorizationDenied = true;
            return authorized;
          },
        });
      let result = await host({
        ...options,
        authorizeBeforeSpawn,
        ...(authorizePhaseAAttempt ? { authorizePhaseAAttempt } : {}),
      });
      if (phaseRouteAuthorizationDenied && result?.message === 'PHASE_A_ATTEMPT_DENIED') {
        result = { ...result, message: 'ROUTING_ACTIVATION_DENIED' };
      }
      if (result?.status === 'failed' && ['ROUTING_ACTIVATION_DENIED', 'ROUTING_AUTHORITY_UNAVAILABLE'].includes(result.message)) {
        if (writeOutput) await writeOutput('ROUTE_GUARD_FAILED=true');
      }
      return result;
    };
    if (appliedRoute) {
      cliIdentity = await readInstalledCliIdentity({ env, targetRoot: env.TARGET_REPO_PATH });
      if (!cliIdentity || typeof cliIdentity.binarySha256 !== 'string' || !/^[0-9a-f]{64}$/.test(cliIdentity.binarySha256)
        || typeof cliIdentity.resolvedPath !== 'string' || !cliIdentity.resolvedPath) {
        denied('ROUTING_ACTIVATION_DENIED');
      }
    }
    route = await readRoute();
    if (!route) {
      if (mode !== 'shadow') denied('NO_SELECTED_REVIEW_ROUTE');
      return runAuthorizedHost({ ...legacy, routingMode: 'shadow' });
    }
    const glmSelected = route.selected_model_id === GLM_CANARY_MODEL;
    if (glmSelected !== glmCanary || route.fallback_models?.includes(GLM_CANARY_MODEL) ||
        route.terminal_model_id === GLM_CANARY_MODEL ||
        (glmCanary && (route.selected_strategy !== 'fast' || route.risk_floor !== 'fast' ||
          route.strategy_ceiling !== 'fast' || route.reviewable_file_count !== 1 ||
          route.fallback_models?.length !== 0 || route.terminal_model_id !== null))) denied('ROUTING_ACTIVATION_DENIED');
    terminalDefault = globalOptIn ? route.terminal_model_id : null;
    if (globalOptIn && (typeof terminalDefault !== 'string' ||
      !/^[A-Za-z0-9][A-Za-z0-9._:/+-]{0,127}$/.test(terminalDefault))) denied('ROUTING_ACTIVATION_DENIED');
    sealed = await readExecutionContext({ runTemp: env.RUNNER_TEMP, expectedBinding });
    if (!sealed) denied('ROUTING_EXECUTION_CONTEXT_INVALID');
    let decision;
    try {
      decision = await readDecision();
      validateRoutingDecisionRecord(decision);
      assertSerializedRunBindingMatches(expectedBinding, decision);
    } catch (error) {
      if (error?.code === 'RUN_BINDING_INVALID' || error?.code === 'RUN_BINDING_MISMATCH') throw error;
      denied('RUN_BINDING_INVALID');
    }
    if (glmCanary && decision.classification_status !== 'allowlisted_docs_only') denied('ROUTING_ACTIVATION_DENIED');
    if (route.strategy_ceiling !== undefined && route.strategy_ceiling !== null &&
        (route.strategy_ceiling !== route.risk_floor || route.strategy_ceiling !== decision.risk_floor)) {
      denied('ROUTING_ACTIVATION_DENIED');
    }
    if (appliedRoute && route.reviewable_file_count > 0) {
      const checked = await revalidateExecutionContext({ context: sealed, expectedBinding,
        trustedInputs: { ...freshInputs, needsModel: true }, repoIdentity, now: now(),
        cliBinarySha256: cliIdentity.binarySha256 });
      certification = await verifyCertifiedRoute(checked);
      if (globalOptIn) {
        const { resolveEvidence } = getCertifiedRouteEvidence(checked);
        const terminalEntry = freshInputs.catalog?.models?.find(entry => entry.model_id === terminalDefault);
        const terminalWithinCeiling = route.strategy_ceiling === undefined ||
          (terminalEntry && Object.hasOwn(STRATEGY_RANK, terminalEntry.capability_tier) &&
            STRATEGY_RANK[terminalEntry.capability_tier] >= STRATEGY_RANK[route.selected_strategy] &&
            STRATEGY_RANK[terminalEntry.capability_tier] <= STRATEGY_RANK[route.strategy_ceiling]);
        let reason = terminalWithinCeiling
          ? terminalModelDenialReason({ model: terminalDefault, catalog: freshInputs.catalog, evidence: resolveEvidence })
          : 'strategy_ceiling';
        if (!reason && !isPinnedTerminalModelApproved(freshInputs.catalog, terminalDefault, resolveEvidence)) {
          if (env.OCR_LLM_MODEL_EXPLICITLY_CONFIGURED !== 'true') reason = 'owner_configuration_missing';
          else if (typeof env.OCR_LLM_MODEL !== 'string' || !env.OCR_LLM_MODEL.trim() ||
              normalizeAntigravityModel(env.OCR_LLM_MODEL) !== terminalDefault) reason = 'configuration_mismatch';
          else if (!await probeTerminalAvailability({ model: terminalDefault, cliIdentity, env })) reason = 'unavailable';
          else {
            try {
              await persistTerminalAuthorization({ runTemp: env.RUNNER_TEMP, binding: expectedBinding,
                route, model: terminalDefault, cliIdentity, repoIdentity,
                ownerConfigurationExplicitlyConfigured: env.OCR_LLM_MODEL_EXPLICITLY_CONFIGURED === 'true' });
              independentTerminal = terminalDefault;
            } catch { reason = 'authorization_evidence_unavailable'; }
          }
        }
        if (reason) {
          terminalDefault = null;
          try { hostOptions.onDiagnostic?.('OCR_TERMINAL_MODEL_SKIPPED reason=' + reason); } catch {}
        }
      }
    } else {
      await revalidateExecutionContext({ context: sealed, expectedBinding,
        trustedInputs: { ...freshInputs, needsModel: false }, repoIdentity, now: now(), cliBinarySha256: null });
    }
    let recorder = null;
    if (createRecorder) {
      try {
        recorder = await createRecorder({ context: sealed, writeResult, writeOutput,
          catalog: certification ?? trustedInputs?.catalog, mode, decisionLlmEnabled,
          reviewModelRoutingEnabled, independentTerminal });
      } catch (error) {
        if (appliedRoute) throw error;
      }
    }
    if (appliedRoute && route.reviewable_file_count === 0) {
      if (recorder) recorder.seal();
      const result = skippedResult(hostOptions.mode);
      if (writeResult) await writeResult(result);
      return result;
    }
    const isThread = hostOptions.mode === 'thread';
    // The Host reads the Terminal's tier from its catalog, but an independently authorized
    // Terminal can be absent from the pinned inventory. Restore only that entry.
    const terminalEntry = freshInputs.catalog?.models?.find(entry => entry.model_id === independentTerminal);
    const hostCatalog = terminalEntry && !certification.models.includes(terminalEntry)
      ? { ...certification, models: [...certification.models, terminalEntry] }
      : certification;
    return runAuthorizedHost({ ...legacy,
      ...(glmCanary ? { maxRetries: 0 } : {}),
      routingMode: mode,
      decisionLlmEnabled,
      reviewModelRoutingEnabled,
      ...(appliedRoute && route.reviewable_file_count > 0 ? {
        model: route.selected_model_id,
        fallbackModels: [...route.fallback_models],
        ...(route.strategy_ceiling !== undefined ? {
          selectedStrategy: route.selected_strategy,
          strategyCeiling: route.strategy_ceiling,
        } : {}),
        modelCatalog: hostCatalog,
        ...(globalOptIn && terminalDefault ? { terminalDefaultModel: terminalDefault } : {}),
        ...(globalOptIn && independentTerminal ? { independentTerminalModel: independentTerminal } : {}),
        executablePath: cliIdentity.resolvedPath,
        executableIdentity: cliIdentity,
        targetRoot: env.TARGET_REPO_PATH,
        readCliIdentity: readInstalledCliIdentity,
      } : {}),
      ...(appliedRoute ? { onProgress: undefined } : { onProgress }),
      ...(recorder ? { onAttemptEvent: recorder.onAttemptEvent, runAttemptId: recorder.runAttemptId } : {}),
      ...(isThread ? { onProgress: appliedRoute ? undefined : onProgress } : {}),
    });
  } catch (error) {
    const code = ['ROUTING_ACTIVATION_DENIED', 'ROUTING_EXECUTION_CONTEXT_INVALID', 'NO_SELECTED_REVIEW_ROUTE', 'RUN_BINDING_INVALID', 'RUN_BINDING_MISMATCH'].includes(error?.code)
      ? error.code
      : 'ROUTING_ACTIVATION_DENIED';
    if (writeOutput) await writeOutput('ROUTE_GUARD_FAILED=true');
    return failedResult(hostOptions.mode, code);
  }
}
