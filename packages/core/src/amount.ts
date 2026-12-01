import { ASSET_DECIMALS } from './constants.js';
import { AmountFormatError } from './errors.js';

/** The smallest units in one whole unit of an asset that this library moves. */
export const UNITS_PER_WHOLE = 10n ** BigInt(ASSET_DECIMALS);

/** A decimal amount with up to `ASSET_DECIMALS` places and no sign. */
const DECIMAL_AMOUNT = new RegExp(`^(\\d+)(?:\\.(\\d{1,${ASSET_DECIMALS}}))?$`);

/**
 * Decimal text as an amount in the smallest unit of the asset.
 *
 * A person types a decimal amount, Horizon reports one, and a payment request
 * carries one. The ledger counts whole smallest units. The function multiplies
 * rather than parsing a float, because a float loses the last places.
 */
export function parseAmount(text: string): bigint {
  const match = DECIMAL_AMOUNT.exec(text);
  if (match === null) throw new AmountFormatError(text, ASSET_DECIMALS);
  const [, whole = '0', fraction = ''] = match;
  return BigInt(whole) * UNITS_PER_WHOLE + BigInt(fraction.padEnd(ASSET_DECIMALS, '0'));
}

/** An amount in the smallest unit of the asset, as decimal text with every place. */
export function formatAmount(units: bigint): string {
  const sign = units < 0n ? '-' : '';
  const size = units < 0n ? -units : units;
  const fraction = (size % UNITS_PER_WHOLE).toString().padStart(ASSET_DECIMALS, '0');
  return `${sign}${size / UNITS_PER_WHOLE}.${fraction}`;
}
