// The assets that an evidence run can move, and how a run names their rows.
//
// This module imports nothing. A producer answers `--list` from a repository
// export that holds no built output, and the answer depends on the asset. The
// asset codes therefore stand here as text. `acceptedConfigs` in
// `evidence-set.mjs` holds them equal to the library's list before a run
// spends anything.

/** The flag that selects the asset of a run. */
export const ASSET_FLAG = '--asset';

/** The asset of a run that names none. The rows that came first move XLM. */
export const DEFAULT_ASSET = 'XLM';

/**
 * The prefix of a row name, for each asset.
 *
 * The XLM rows came first, and their names stay as they are. A USDC row
 * carries a prefix, so a USDC row never takes the name of an XLM row.
 */
export const ROW_PREFIX = Object.freeze({ XLM: '', USDC: 'usdc-' });

/** The variable that names the contract of one asset. The service reads the same name. */
export function contractVariable(assetCode) {
  return `${assetCode}_CONTRACT_ID`;
}

/** The row that archives a passkey redemption from a phone, before the prefix of its asset. */
const DEVICE_ROW = 'passkey-fresh';

/** The name of the phone redemption row of one asset. The XLM row keeps the name that came first. */
export function deviceRowName(assetCode) {
  return `${ROW_PREFIX[assetCode]}${DEVICE_ROW}`;
}

/**
 * Take `--asset CODE` out of a list of arguments.
 *
 * The result holds the asset and the arguments that remain, so a caller reads
 * its other flags with no knowledge of this one.
 */
export function takeAsset(args) {
  const at = args.indexOf(ASSET_FLAG);
  if (at === -1) return { assetCode: DEFAULT_ASSET, rest: args };
  const assetCode = args[at + 1];
  if (assetCode === undefined || !Object.hasOwn(ROW_PREFIX, assetCode)) {
    throw new Error(`${ASSET_FLAG} takes one of ${Object.keys(ROW_PREFIX).join(', ')}`);
  }
  return { assetCode, rest: [...args.slice(0, at), ...args.slice(at + 2)] };
}
