// The statistics over a run of ledger close times.
//
// Every function here takes numbers and returns numbers, so a test can check
// each value against a series that a person can sum by hand. The command that
// reads the network lives in `measure-ledger-close.mjs`.

/** The percentiles of the close interval that the summary reports. */
export const PERCENTILES = [1, 5, 50, 95, 99, 99.9];

/**
 * The window lengths, in ledgers, for the drift of the ledger estimate.
 *
 * The lengths double from one ledger to 16384 ledgers, about 23 hours. The
 * longest voucher lifetime that the contract accepts is 8640 ledgers, so the
 * series covers it.
 */
export const DRIFT_LEDGERS = Array.from({ length: 15 }, (_, power) => 2 ** power);

/** The interval from each close time to the next one. */
export function intervals(closeTimesMs) {
  return closeTimesMs.slice(1).map((closeTime, index) => closeTime - closeTimesMs[index]);
}

/**
 * The nearest-rank percentile of an ascending series.
 *
 * The nearest rank returns a value that the series holds. An interpolated
 * percentile can name an interval that no ledger took.
 */
export function percentile(ascending, percent) {
  // The product comes first. The fraction 0.999 has no exact binary form. With
  // the fraction first, the rank of p99.9 over 1000 values comes out as 1000.
  const rank = Math.ceil((percent * ascending.length) / 100);
  return ascending[Math.max(rank, 1) - 1];
}

/** The smallest and the largest sum over each run of `length` neighbours. */
export function windowExtremes(values, length) {
  let sum = values.slice(0, length).reduce((total, value) => total + value, 0);
  let min = sum;
  let max = sum;
  for (let end = length; end < values.length; end += 1) {
    sum += values[end] - values[end - length];
    min = Math.min(min, sum);
    max = Math.max(max, sum);
  }
  return { min, max };
}

/**
 * How far an estimate from the mean interval moves from the real ledger.
 *
 * A device that sees no ledger divides the elapsed time by the mean interval.
 * Over the slowest run of `ledgers` ledgers, that division counts more ledgers
 * than closed, so the estimate runs ahead. Over the fastest run it counts
 * fewer, so the estimate runs behind.
 */
export function drift(intervalsMs, meanMs) {
  return DRIFT_LEDGERS.filter((ledgers) => ledgers <= intervalsMs.length).map((ledgers) => {
    const { min, max } = windowExtremes(intervalsMs, ledgers);
    return {
      ledgers,
      fastestMs: min,
      slowestMs: max,
      estimateAheadLedgers: max / meanMs - ledgers,
      estimateBehindLedgers: ledgers - min / meanMs,
    };
  });
}

/** The summary of a series of close intervals in milliseconds. */
export function summarize(intervalsMs) {
  const count = intervalsMs.length;
  if (count === 0) throw new Error('a summary needs one interval at least');
  const meanMs = intervalsMs.reduce((total, value) => total + value, 0) / count;
  // The divisor is the count and not the count less one. The series is every
  // interval in the window, not a sample from a larger set.
  const variance = intervalsMs.reduce((total, value) => total + (value - meanMs) ** 2, 0) / count;
  const ascending = [...intervalsMs].sort((a, b) => a - b);
  const middle = Math.floor(count / 2);
  const medianMs = count % 2 === 1 ? ascending[middle] : (ascending[middle - 1] + ascending[middle]) / 2;
  return {
    count,
    meanMs,
    medianMs,
    stdDevMs: Math.sqrt(variance),
    minMs: ascending[0],
    maxMs: ascending[count - 1],
    percentilesMs: Object.fromEntries(
      PERCENTILES.map((percent) => [`p${percent}`, percentile(ascending, percent)]),
    ),
    drift: drift(intervalsMs, meanMs),
  };
}
