import { fetchCurrentHead } from './check-pr-head.mjs';

// Only trusted runner observations can stop a review. Do not consume
// model output, dispatch arrival order, or a mutable target file as evidence.
export function reviewStopCode(signal) {
  if (!signal?.aborted) return null;
  return signal.reason === 'HEAD_CHANGED' ? 'HEAD_CHANGED' : 'HEAD_VALIDATION_FAILED';
}

export function createReviewHeadGuard({
  token, targetRepo, prNumber, expectedSha, fetchHead = fetchCurrentHead,
  schedule = setInterval, unschedule = clearInterval,
} = {}) {
  const controller = new AbortController();
  let pending = null;
  let timer = null;
  let stopped = false;
  const validIdentity = typeof token === 'string' && token.length > 0 &&
    /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(targetRepo ?? '') &&
    /^[1-9][0-9]*$/.test(String(prNumber)) &&
    /^[a-f0-9]{40}$/.test(expectedSha ?? '');

  async function check() {
    if (stopped || controller.signal.aborted) return false;
    if (!pending) {
      pending = (async () => {
        let code = null;
        try {
          if (!validIdentity) throw new Error('HEAD_VALIDATION_FAILED');
          const current = await fetchHead({ token, targetRepo, prNumber,
            signal: AbortSignal.timeout(5_000) });
          if (typeof current !== 'string' || !/^[a-f0-9]{40}$/.test(current)) {
            throw new Error('HEAD_VALIDATION_FAILED');
          }
          if (current !== expectedSha) code = 'HEAD_CHANGED';
        } catch {
          code = 'HEAD_VALIDATION_FAILED';
        }
        if (!stopped && code && !controller.signal.aborted) controller.abort(code);
        return !stopped && !controller.signal.aborted;
      })();
    }
    const active = pending;
    try { return await active; }
    finally { if (pending === active) pending = null; }
  }

  function start() {
    if (stopped || timer !== null || controller.signal.aborted) return;
    timer = schedule(() => { void check(); }, 15_000);
    timer?.unref?.();
  }

  function stop() {
    stopped = true;
    if (timer !== null) unschedule(timer);
    timer = null;
  }

  return Object.freeze({ signal: controller.signal, check, start, stop });
}
