import assert from 'node:assert/strict';
import test from 'node:test';
import { AmountFormatError, UNITS_PER_WHOLE, formatAmount, parseAmount } from '../src/index.js';

test('a decimal amount reads as whole smallest units, with no float loss', () => {
  assert.equal(parseAmount('100'), 100n * UNITS_PER_WHOLE);
  assert.equal(parseAmount('0.0000001'), 1n);
  assert.equal(parseAmount('12.34'), 123_400_000n);
  // 0.1 + 0.2 in a float is 0.30000000000000004, which would round wrongly.
  assert.equal(parseAmount('0.3'), 3_000_000n);
  assert.equal(parseAmount('0'), 0n);
});

test('a text that is not an amount raises AmountFormatError', () => {
  for (const text of ['', '1.', '.5', '-1', '1.12345678', '1e3', ' 1', 'abc', '1,5']) {
    assert.throws(() => parseAmount(text), AmountFormatError, text);
  }
});

test('an amount formats with every decimal place and reads back the same', () => {
  for (const units of [0n, 1n, 123_400_000n, 1_000_000_000n, 9_007_199_254_740_993n]) {
    assert.equal(parseAmount(formatAmount(units)), units);
  }
  assert.equal(formatAmount(123_400_000n), '12.3400000');
  assert.equal(formatAmount(-1n), '-0.0000001');
});
