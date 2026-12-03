const LEGACY_CREDENTIAL_PATTERNS = Object.freeze([
  /^(?:gh[pousr]_|github_pat_|oauth|ya29\.|1\/\/)/i,
  /^sk-[a-z0-9_-]{16,}$/i,
]);
// Search token cores within IDs/log text, with provider-specific token boundaries.
const CREDENTIAL_CORE_PATTERNS = Object.freeze([
  /(?:gh[pousr]_|github_pat_)[A-Za-z0-9_-]*/i,
  /(?<![A-Za-z0-9])sk-[a-z0-9_-]{16,}/i,
  /ya29\.[a-z0-9._~-]+/i,
  /1\/\/[a-z0-9._~-]+/i,
  /(?:akia|asia)[a-z0-9]{16}/i,
  /AIza[A-Za-z0-9_-]{20,}/i,
  /(?:xox[a-z]-|xoxe\.xox[a-z]-|xapp-)[A-Za-z0-9.-]{12,}/i,
]);
const CREDENTIAL_CANDIDATE = /[A-Za-z0-9][A-Za-z0-9._:/+-]*/g;

export function isCredentialShapedModelId(value) {
  return typeof value === 'string' && (
    LEGACY_CREDENTIAL_PATTERNS.some(pattern => pattern.test(value))
    || CREDENTIAL_CORE_PATTERNS.some(pattern => pattern.test(value))
  );
}

export function redactCredentialShapedModelIds(value) {
  let redacted = String(value ?? '');
  for (const pattern of CREDENTIAL_CORE_PATTERNS) {
    const globalPattern = new RegExp(pattern.source, `${pattern.flags}g`);
    redacted = redacted.replace(globalPattern, '[REDACTED]');
  }
  return redacted.replace(CREDENTIAL_CANDIDATE, candidate =>
    LEGACY_CREDENTIAL_PATTERNS.some(pattern => pattern.test(candidate)) ? '[REDACTED]' : candidate);
}
