// No trusted Owner activation verifier exists in Phase A. Legacy routing,
// model certification, manifests, and environment flags are not substitutes.
export function authorizePhaseAAttempt() {
  return false;
}
