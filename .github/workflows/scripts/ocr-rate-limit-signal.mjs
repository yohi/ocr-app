const exhaustedResults = new WeakSet();

export function markRateLimitExhausted(result) {
  if (result && typeof result === 'object') exhaustedResults.add(result);
  return result;
}

export function isRateLimitExhausted(result) {
  return result !== null && typeof result === 'object' && exhaustedResults.has(result);
}
