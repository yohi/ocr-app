import assert from 'node:assert/strict';
import test from 'node:test';
import { createReviewHeadGuard, reviewStopCode } from './review-head-guard.mjs';

const expectedSha = 'a'.repeat(40);
const identity = { token: 'test-token', targetRepo: 'owner/repo', prNumber: 1, expectedSha };

test('HEAD guard polls authoritative current HEAD, latches stale state and stops its timer', async () => {
  let current = expectedSha, polls = 0, callback, removed;
  const guard = createReviewHeadGuard({ ...identity,
    fetchHead: async input => { polls++; assert.ok(input.signal); return current; },
    schedule: (fn, ms) => { callback = fn; assert.equal(ms, 15_000); return 7; },
    unschedule: id => { removed = id; },
  });
  assert.equal(await guard.check(), true);
  guard.start();
  current = 'b'.repeat(40);
  callback();
  assert.equal(await guard.check(), false);
  assert.equal(reviewStopCode(guard.signal), 'HEAD_CHANGED');
  current = expectedSha;
  assert.equal(await guard.check(), false);
  assert.equal(polls, 2);
  guard.stop();
  assert.equal(removed, 7);
});

test('HEAD guard fails closed on API failure or malformed HEAD without leaking error detail', async () => {
  for (const fetchHead of [async () => { throw new Error('secret-token'); }, async () => 'invalid']) {
    const guard = createReviewHeadGuard({ ...identity, fetchHead });
    assert.equal(await guard.check(), false);
    assert.equal(reviewStopCode(guard.signal), 'HEAD_VALIDATION_FAILED');
    guard.stop();
  }
});

test('HEAD guard coalesces concurrent checks and ignores a response after disposal', async () => {
  let resolve, calls = 0;
  const guard = createReviewHeadGuard({ ...identity,
    fetchHead: () => { calls++; return new Promise(done => { resolve = done; }); },
  });
  const first = guard.check();
  const second = guard.check();
  assert.equal(calls, 1);
  guard.stop();
  resolve('b'.repeat(40));
  assert.deepEqual(await Promise.all([first, second]), [false, false]);
  assert.equal(guard.signal.aborted, false);
});
