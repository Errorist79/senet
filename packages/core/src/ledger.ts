import {
  LEDGER_ESTIMATE_MARGIN_LEDGERS,
  LEDGER_MEAN_CLOSE_SECONDS,
  MIN_REMAINING_LEDGERS,
  OFFLINE_CAP_HEADROOM_LEDGERS,
  OFFLINE_STALENESS_LIMIT_SECONDS,
} from './constants.js';
import type { VoucherConfig } from './config.js';
import { ExpiryWindowError, RemainingLifeError, StaleLedgerError } from './errors.js';

/**
 * Estimate the current ledger from the last one the device saw.
 *
 * A payer who mints a voucher offline cannot read the ledger, so the device
 * counts forward from its cached reading. The divisor is the measured mean
 * close time. The estimate can run ahead of or behind the current ledger.
 */
export function estimateLedger(lastSeenLedger: number, elapsedSeconds: number): number {
  return (
    lastSeenLedger +
    Math.floor(elapsedSeconds / LEDGER_MEAN_CLOSE_SECONDS) +
    LEDGER_ESTIMATE_MARGIN_LEDGERS
  );
}

/**
 * Refuse a ledger reading that is too old for an offline mint.
 *
 * The error of the estimate grows with the age of the ledger reading, mostly
 * because the device clock runs free with no network. A negative age means
 * that the device clock moved back after the device read the ledger. The real
 * age is then not known, so this function refuses that age too. The test is
 * true only for a number in the range, so `NaN` fails it.
 */
export function assertFreshLedger(elapsedSeconds: number): number {
  if (!(elapsedSeconds >= 0 && elapsedSeconds <= OFFLINE_STALENESS_LIMIT_SECONDS)) {
    throw new StaleLedgerError(elapsedSeconds, OFFLINE_STALENESS_LIMIT_SECONDS);
  }
  return elapsedSeconds;
}

/**
 * Refuse a lifetime that the contract will not accept.
 *
 * The contract compares the requested lifetime against its stored
 * `max_ttl_ledgers` and refuses a longer one. The refusal arrives after the
 * payer signed and after the merchant scanned, so the library refuses first.
 */
export function assertLifetime(config: VoucherConfig, lifetimeLedgers: number): number {
  if (
    !Number.isSafeInteger(lifetimeLedgers) ||
    lifetimeLedgers < 1 ||
    lifetimeLedgers > config.maxTtlLedgers
  ) {
    throw new ExpiryWindowError(lifetimeLedgers, config.maxTtlLedgers);
  }
  return lifetimeLedgers;
}

/**
 * The `expire_at` of a voucher that a device mints offline.
 *
 * The result feeds both the contract argument and the host credential field.
 * One value, computed once, is what keeps the two deadlines equal.
 *
 * At the contract cap, an estimate one ledger ahead of the RPC node that simulates
 * already gives `TtlTooLong`. A limit on the age of a ledger reading cannot
 * prevent that error. The deadline therefore stays
 * `OFFLINE_CAP_HEADROOM_LEDGERS` below the cap. A shorter lifetime keeps its
 * full length, because the cap leaves it room.
 *
 * A configuration is an interface that a caller can fill with any cap. A cap
 * at or below the headroom leaves no offline lifetime, so the function raises
 * `ExpiryWindowError` with that empty window.
 */
export function offlineExpireAt(
  config: VoucherConfig,
  lastSeenLedger: number,
  elapsedSeconds: number,
  lifetimeLedgers: number,
): number {
  const fresh = assertFreshLedger(elapsedSeconds);
  const requested = assertLifetime(config, lifetimeLedgers);
  const offlineMax = config.maxTtlLedgers - OFFLINE_CAP_HEADROOM_LEDGERS;
  if (offlineMax < 1) throw new ExpiryWindowError(lifetimeLedgers, offlineMax);
  return estimateLedger(lastSeenLedger, fresh) + Math.min(requested, offlineMax);
}

/**
 * The ledgers of life that remain in a voucher.
 *
 * The result goes negative once the voucher passes its deadline. A caller that
 * only shows a number therefore needs no separate check for an expiry.
 */
export function remainingLedgers(expireAt: number, currentLedger: number): number {
  return expireAt - currentLedger;
}

/**
 * Refuse a voucher that would expire during the payment.
 *
 * A merchant simulates and then submits. A voucher that expires in between
 * fails in a way that looks the same as a bad voucher. The scanner refuses it
 * at the scan, where the payer is still there.
 */
export function assertRemainingLife(
  expireAt: number,
  currentLedger: number,
  required = MIN_REMAINING_LEDGERS,
): number {
  const remaining = remainingLedgers(expireAt, currentLedger);
  if (remaining < required) throw new RemainingLifeError(remaining, required);
  return remaining;
}
