const invalidMode = Object.freeze({
  valid: false,
  mode: 'off',
  reason: 'PHASE_A_CONFIGURATION_INVALID',
});

export function resolvePhaseAMode(value) {
  if (value === undefined || value === null || value === '' || value === 'off') {
    return Object.freeze({ valid: true, mode: 'off', reason: null });
  }
  if (value === 'enabled') {
    return Object.freeze({ valid: true, mode: 'enabled', reason: null });
  }
  return invalidMode;
}
