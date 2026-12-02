const CREDENTIAL_PATTERNS = Object.freeze([
  /^(?:gh[pousr]_|github_pat_|sk-[a-z0-9_-]{16,}$|oauth|ya29\.|1\/\/)/i,
  /^(?:akia|asia)[a-z0-9]{16}$/i,
  /^AIza[A-Za-z0-9_-]{20,}$/i,
  /^(?:xox[a-z]-|xoxe\.xox[a-z]-|xapp-)[A-Za-z0-9.-]{12,}$/i,
]);

export function isCredentialShapedModelId(value) {
  return typeof value === 'string' && CREDENTIAL_PATTERNS.some(pattern => pattern.test(value));
}
