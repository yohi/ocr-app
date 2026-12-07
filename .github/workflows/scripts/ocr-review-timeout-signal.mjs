// Trust-side signal: JSON returned by a model cannot request a recovery run.
const observedTimeouts = new WeakSet();

export function markReviewTimeout(result) {
  if (result && typeof result === 'object' && result.status === 'failed') observedTimeouts.add(result);
  return result;
}

export function isReviewTimeout(result) {
  return result !== null && typeof result === 'object' && observedTimeouts.has(result);
}
