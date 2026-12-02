import assert from 'node:assert/strict';
import test from 'node:test';
import { intervals, percentile, summarize } from './ledger-close-stats.mjs';

test('intervals subtract each close time from the next one', () => {
  assert.deepEqual(intervals([0, 5000, 10001, 15001]), [5000, 5001, 5000]);
});

test('the summary of a short series matches a sum by hand', () => {
  const summary = summarize([6000, 5000, 4000, 5000]);
  assert.equal(summary.count, 4);
  assert.equal(summary.meanMs, 5000);
  assert.equal(summary.medianMs, 5000);
  // Two deviations of 1000 ms over four intervals give a variance of 500000.
  assert.equal(summary.stdDevMs, Math.sqrt(500000));
  assert.equal(summary.minMs, 4000);
  assert.equal(summary.maxMs, 6000);
});

test('the median of an even count is the mean of the two middle values', () => {
  assert.equal(summarize([5000, 5001, 5003, 5010]).medianMs, 5002);
});

test('a percentile returns the value at its nearest rank', () => {
  const ascending = Array.from({ length: 1000 }, (_, index) => index + 1);
  assert.equal(percentile(ascending, 1), 10);
  assert.equal(percentile(ascending, 50), 500);
  assert.equal(percentile(ascending, 99.9), 999);
  assert.equal(percentile([7], 1), 7);
});

test('drift puts a slow run ahead and a fast run behind the estimate', () => {
  const { meanMs, drift } = summarize([5000, 5000, 6000, 6000, 4000]);
  assert.equal(meanMs, 5200);
  assert.deepEqual(drift.map((one) => one.ledgers), [1, 2, 4]);
  const pair = drift[1];
  assert.equal(pair.fastestMs, 10000);
  assert.equal(pair.slowestMs, 12000);
  assert.equal(pair.estimateAheadLedgers, 12000 / 5200 - 2);
  assert.equal(pair.estimateBehindLedgers, 2 - 10000 / 5200);
});

test('a summary refuses an empty series', () => {
  assert.throws(() => summarize([]), /one interval at least/);
});
