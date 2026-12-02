import assert from 'node:assert/strict';
import test from 'node:test';
import {
  AmountWindowError,
  DEFAULT_LIFETIME_LEDGERS,
  ExpiryWindowError,
  LEDGER_ESTIMATE_MARGIN_LEDGERS,
  LEDGER_MEAN_CLOSE_SECONDS,
  LEDGER_TARGET_CLOSE_MS,
  LIFETIMES,
  MIN_REMAINING_LEDGERS,
  OFFLINE_CAP_HEADROOM_LEDGERS,
  OFFLINE_STALENESS_LIMIT_SECONDS,
  RemainingLifeError,
  StaleLedgerError,
  TESTNET_CONFIGS,
  TESTNET_XLM_CONFIG,
  assertAmount,
  assertFreshLedger,
  assertLifetime,
  assertRemainingLife,
  estimateLedger,
  offlineExpireAt,
  remainingLedgers,
} from '../src/index.js';

test('an estimate with no elapsed time is the ledger the device saw', () => {
  assert.equal(estimateLedger(1000, 0), 1000);
});

test('an estimate counts one ledger per mean close time', () => {
  assert.equal(estimateLedger(1000, LEDGER_MEAN_CLOSE_SECONDS), 1001);
  // Half a second on either side of the tenth ledger keeps the floor away from
  // a rounding error in the product.
  assert.equal(estimateLedger(1000, LEDGER_MEAN_CLOSE_SECONDS * 10 + 0.5), 1010);
  assert.equal(estimateLedger(1000, LEDGER_MEAN_CLOSE_SECONDS * 10 - 0.5), 1009);
});

test('the estimate never runs behind the protocol floor', () => {
  // A ledger cannot close faster than the floor, so the real ledger over any
  // window is at most `elapsed / floor`. The estimate must not exceed it.
  const elapsedSeconds = 3600;
  const fastest = Math.floor(elapsedSeconds / (LEDGER_TARGET_CLOSE_MS / 1000));
  assert.ok(estimateLedger(0, elapsedSeconds) <= fastest);
});

test('the safety margin is zero', () => {
  assert.equal(LEDGER_ESTIMATE_MARGIN_LEDGERS, 0);
});

test('an offline deadline is the estimate plus the lifetime', () => {
  const config = TESTNET_XLM_CONFIG;
  assert.equal(offlineExpireAt(config, 5000, 0, LIFETIMES['15m']), 5000 + LIFETIMES['15m']);
  assert.equal(offlineExpireAt(config, 5000, 0, DEFAULT_LIFETIME_LEDGERS), 5180);
});

test('a reading at the staleness limit passes', () => {
  assert.equal(assertFreshLedger(OFFLINE_STALENESS_LIMIT_SECONDS), OFFLINE_STALENESS_LIMIT_SECONDS);
  assert.equal(assertFreshLedger(0), 0);
  assert.equal(
    offlineExpireAt(TESTNET_XLM_CONFIG, 5000, OFFLINE_STALENESS_LIMIT_SECONDS, LIFETIMES['15m']),
    estimateLedger(5000, OFFLINE_STALENESS_LIMIT_SECONDS) + LIFETIMES['15m'],
  );
});

test('a reading one second past the limit raises StaleLedgerError', () => {
  const elapsed = OFFLINE_STALENESS_LIMIT_SECONDS + 1;
  assert.throws(
    () => assertFreshLedger(elapsed),
    (error: unknown) => {
      assert.ok(error instanceof StaleLedgerError);
      assert.equal(error.elapsedSeconds, elapsed);
      assert.equal(error.limitSeconds, OFFLINE_STALENESS_LIMIT_SECONDS);
      return true;
    },
  );
});

test('an offline deadline from a stale reading raises StaleLedgerError', () => {
  for (const config of TESTNET_CONFIGS) {
    for (const ledgers of Object.values(LIFETIMES)) {
      assert.throws(
        () => offlineExpireAt(config, 5000, OFFLINE_STALENESS_LIMIT_SECONDS + 1, ledgers),
        StaleLedgerError,
      );
    }
  }
});

test('a reading newer than the device clock raises StaleLedgerError', () => {
  // The clock moved back after the device read the ledger, so the real age is
  // not known.
  for (const elapsed of [-0.001, -1, -OFFLINE_STALENESS_LIMIT_SECONDS]) {
    assert.throws(
      () => offlineExpireAt(TESTNET_XLM_CONFIG, 5000, elapsed, LIFETIMES['5m']),
      (error: unknown) => {
        assert.ok(error instanceof StaleLedgerError);
        assert.equal(error.elapsedSeconds, elapsed);
        return true;
      },
    );
  }
});

test('an age that is not a finite number raises StaleLedgerError', () => {
  for (const elapsed of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
    assert.throws(() => assertFreshLedger(elapsed), StaleLedgerError);
  }
});

test('an offline deadline at the cap keeps the headroom below the cap', () => {
  for (const config of TESTNET_CONFIGS) {
    assert.equal(
      offlineExpireAt(config, 5000, 0, config.maxTtlLedgers),
      5000 + config.maxTtlLedgers - OFFLINE_CAP_HEADROOM_LEDGERS,
    );
    assert.equal(offlineExpireAt(config, 5000, 0, LIFETIMES['1h']), 5000 + LIFETIMES['1h']);
  }
});

test('a configuration with a cap at or below the headroom raises ExpiryWindowError', () => {
  const config = { ...TESTNET_XLM_CONFIG, maxTtlLedgers: OFFLINE_CAP_HEADROOM_LEDGERS };
  assert.throws(
    () => offlineExpireAt(config, 5000, 0, 1),
    (error: unknown) => {
      assert.ok(error instanceof ExpiryWindowError);
      assert.equal(error.maxLifetimeLedgers, 0);
      return true;
    },
  );
});

/**
 * The worst case from which the staleness limit comes.
 *
 * No interval is below 5000 ms. In the measurement, a run of n ledgers, for n
 * up to 2048, lasts at most n x 5000 + 177 ms. Here the whole excess comes
 * first, so ledger k closes k x 5000 + 177 ms after ledger 0.
 *
 * The RPC node that simulates shows each ledger 1268 ms after its close, the
 * largest observed ingestion delay. It also trails the node that gave the
 * ledger reading by 4900 ms, which is the remainder of the derivation, rounded
 * down. The device reads ledger 0 at its close, and its clock runs 500 ppm
 * fast. The check reads the estimate one millisecond before each ledger
 * appears, where the estimate runs furthest ahead.
 */
function largestLeadAtOrBelowLimit(): number {
  const runExcessMs = 177;
  const ingestionDelayMs = 1268;
  const nodeLagMs = 4900;
  const clockRate = 1 + 500e-6;
  let lead = 0;
  for (let ledger = 1; ; ledger += 1) {
    const realMs =
      ledger * LEDGER_TARGET_CLOSE_MS + runExcessMs + ingestionDelayMs + nodeLagMs - 1;
    const elapsedSeconds = (realMs * clockRate) / 1000;
    if (elapsedSeconds > OFFLINE_STALENESS_LIMIT_SECONDS) return lead;
    lead = Math.max(lead, estimateLedger(0, elapsedSeconds) - (ledger - 1));
  }
}

test('up to the limit, the estimate runs at most the headroom ahead', () => {
  assert.ok(largestLeadAtOrBelowLimit() <= OFFLINE_CAP_HEADROOM_LEDGERS);
});

test('a slow first ledger puts the estimate one ledger ahead', () => {
  // The slowest measured interval is 5103 ms. At 5.102 s after a close, the
  // next ledger is still open and the estimate counts it already. This is why
  // a margin of zero at the cap fails after one interval offline.
  assert.equal(estimateLedger(0, 5.102), 1);
});

test('the longest lifetime on offer is the ceiling of each contract', () => {
  for (const config of TESTNET_CONFIGS) {
    assert.equal(config.maxTtlLedgers, LIFETIMES['12h']);
    assert.equal(assertLifetime(config, config.maxTtlLedgers), config.maxTtlLedgers);
  }
});

test('every lifetime on offer passes the window check of each contract', () => {
  for (const config of TESTNET_CONFIGS) {
    for (const ledgers of Object.values(LIFETIMES)) {
      assert.equal(assertLifetime(config, ledgers), ledgers);
    }
  }
});

test('a lifetime past the ceiling of a contract raises ExpiryWindowError', () => {
  for (const config of TESTNET_CONFIGS) {
    assert.throws(
      () => assertLifetime(config, config.maxTtlLedgers + 1),
      (error: unknown) => {
        assert.ok(error instanceof ExpiryWindowError);
        assert.equal(error.maxLifetimeLedgers, config.maxTtlLedgers);
        return true;
      },
    );
    assert.throws(
      () => offlineExpireAt(config, 5000, 0, config.maxTtlLedgers + 1),
      ExpiryWindowError,
    );
  }
});

test('a lifetime of zero or less raises ExpiryWindowError', () => {
  const config = TESTNET_XLM_CONFIG;
  assert.throws(() => assertLifetime(config, 0), ExpiryWindowError);
  assert.throws(() => assertLifetime(config, -1), ExpiryWindowError);
  assert.throws(() => assertLifetime(config, 1.5), ExpiryWindowError);
});

test('an amount at the cap of each contract passes', () => {
  for (const config of TESTNET_CONFIGS) {
    assert.equal(assertAmount(config, config.maxAmount), config.maxAmount);
    assert.equal(assertAmount(config, 1n), 1n);
  }
});

test('an amount one unit above the cap of each contract raises AmountWindowError', () => {
  for (const config of TESTNET_CONFIGS) {
    assert.throws(
      () => assertAmount(config, config.maxAmount + 1n),
      (error: unknown) => {
        assert.ok(error instanceof AmountWindowError);
        assert.equal(error.amount, config.maxAmount + 1n);
        assert.equal(error.maxAmount, config.maxAmount);
        return true;
      },
    );
  }
});

test('the cap of each contract is 100 units of its asset', () => {
  for (const config of TESTNET_CONFIGS) {
    assert.equal(config.maxAmount, 100n * 10_000_000n, config.assetCode);
  }
});

test('an amount of zero or below raises AmountWindowError', () => {
  assert.throws(() => assertAmount(TESTNET_XLM_CONFIG, 0n), AmountWindowError);
  assert.throws(() => assertAmount(TESTNET_XLM_CONFIG, -1n), AmountWindowError);
});

test('a voucher with plenty of life left passes', () => {
  assert.equal(assertRemainingLife(1000, 900), 100);
  assert.equal(remainingLedgers(1000, 900), 100);
});

test('a voucher at the limit passes and a shorter one does not', () => {
  const now = 1000;
  assert.equal(assertRemainingLife(now + MIN_REMAINING_LEDGERS, now), MIN_REMAINING_LEDGERS);
  assert.throws(
    () => assertRemainingLife(now + MIN_REMAINING_LEDGERS - 1, now),
    (error: unknown) => {
      assert.ok(error instanceof RemainingLifeError);
      assert.equal(error.remaining, MIN_REMAINING_LEDGERS - 1);
      assert.equal(error.required, MIN_REMAINING_LEDGERS);
      return true;
    },
  );
});

test('a voucher that already expired reports a negative life', () => {
  assert.equal(remainingLedgers(900, 1000), -100);
  assert.throws(() => assertRemainingLife(900, 1000), RemainingLifeError);
});

test('the headroom covers a simulation and a submission', () => {
  // Each costs about one ledger, and a merchant needs room for both plus slack.
  assert.ok(MIN_REMAINING_LEDGERS >= 2);
});
