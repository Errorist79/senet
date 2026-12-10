import { AmountFormatError, parseAmount } from 'senet-voucher';
import { errorText } from './outcomes.js';

/** One balance entry that Horizon reports for an account. */
interface Balance {
  readonly asset_type: string;
  readonly balance: string;
  /** The code of a classic asset. The native entry carries none. */
  readonly asset_code: string | null;
  /** The issuer of a classic asset. The native entry carries none. */
  readonly asset_issuer: string | null;
  /** Whether the issuer lets the holder receive the asset. The native entry carries none. */
  readonly is_authorized: boolean | null;
}

/** A field that holds text, or nothing when it holds anything else. */
function textField(fields: Record<string, unknown>, key: string): string | null {
  const value = fields[key];
  return typeof value === 'string' ? value : null;
}

/** Read one balance entry, or nothing when the value lacks a field that every entry carries. */
function readBalanceEntry(value: unknown): Balance | null {
  if (value === null || typeof value !== 'object') return null;
  const fields: Record<string, unknown> = { ...value };
  const assetType = textField(fields, 'asset_type');
  const balance = textField(fields, 'balance');
  if (assetType === null || balance === null) return null;
  const authorized = fields['is_authorized'];
  return {
    asset_type: assetType,
    balance,
    asset_code: textField(fields, 'asset_code'),
    asset_issuer: textField(fields, 'asset_issuer'),
    is_authorized: typeof authorized === 'boolean' ? authorized : null,
  };
}

/** The balance entries of a Horizon account reply. */
function balanceEntries(body: unknown): Balance[] {
  if (body === null || typeof body !== 'object') return [];
  const fields: Record<string, unknown> = { ...body };
  const balances = fields['balances'];
  if (!Array.isArray(balances)) return [];
  const entries: Balance[] = [];
  for (const one of balances) {
    const entry = readBalanceEntry(one);
    if (entry !== null) entries.push(entry);
  }
  return entries;
}

/**
 * A Horizon amount in the smallest unit of its asset, or nothing when the text
 * is not an amount.
 *
 * Horizon writes seven places, which is the precision of every asset that the
 * library moves. A value that does not parse reads as no amount. Horizon is a
 * source outside this service, and a malformed field in its reply must not
 * turn into a failure of the route that asked.
 */
function horizonAmount(text: string): bigint | null {
  try {
    return parseAmount(text);
  } catch (caught) {
    if (caught instanceof AmountFormatError) return null;
    throw caught;
  }
}

/**
 * The native balance in a Horizon account reply, in stroops.
 *
 * Horizon answers with a JSON body of unknown shape, so the reader inspects
 * every field that it uses.
 */
function nativeBalanceStroops(body: unknown): bigint | null {
  const native = balanceEntries(body).find((entry) => entry.asset_type === 'native');
  return native === undefined ? null : horizonAmount(native.balance);
}

/**
 * Horizon gave no answer about an account, and a later request can give one.
 *
 * A rate limit, a server fault and a request that never reached Horizon say
 * nothing about the account. A caller that waits for funds asks again. Any
 * other failure is a definite answer, and the caller stops.
 */
export class HorizonUnavailableError extends Error {
  constructor(
    readonly address: string,
    readonly detail: string,
  ) {
    super(`Horizon gave no answer for account ${address}: ${detail}`);
    this.name = 'HorizonUnavailableError';
  }
}

/**
 * Fetch one account from Horizon, or nothing when Horizon does not know it.
 *
 * A 404 is a definite answer: the network holds no such account yet.
 */
async function fetchAccount(horizonUrl: string, address: string): Promise<unknown> {
  let response: Response;
  try {
    response = await fetch(`${horizonUrl}/accounts/${address}`);
  } catch (caught) {
    throw new HorizonUnavailableError(address, errorText(caught));
  }
  if (response.status === 404) return null;
  // 429 is a rate limit and 5xx is a server fault.
  if (response.status === 429 || response.status >= 500) {
    throw new HorizonUnavailableError(address, `Horizon answered ${response.status}`);
  }
  if (!response.ok) {
    throw new Error(`Horizon answered ${response.status} for account ${address}`);
  }
  const body: unknown = await response.json();
  return body;
}

/**
 * Read an account's native balance, in stroops.
 *
 * The reply is `null` when Horizon does not know the account, and when the
 * account carries no native balance. A transient failure of Horizon raises
 * `HorizonUnavailableError`, and any other failure raises a plain `Error`.
 */
export async function accountBalanceStroops(
  horizonUrl: string,
  address: string,
): Promise<bigint | null> {
  return nativeBalanceStroops(await fetchAccount(horizonUrl, address));
}

/** One account's trustline for one classic asset. */
export interface Trustline {
  /**
   * Whether the issuer lets the account receive the asset.
   *
   * An issuer with the revocable flag can take this away. The trustline then
   * stays, and every transfer to the account fails.
   */
  readonly authorized: boolean;
  /** What the account holds, in the smallest unit of the asset. */
  readonly balance: bigint;
}

/**
 * Read the trustline for one classic asset, from the account reply of Horizon.
 *
 * The code and the issuer together name an asset. A match on the code alone
 * would accept a trustline to another issuer's asset of the same name.
 */
export function readTrustline(
  body: unknown,
  assetCode: string,
  assetIssuer: string,
): Trustline | null {
  const entry = balanceEntries(body).find(
    (one) => one.asset_code === assetCode && one.asset_issuer === assetIssuer,
  );
  if (entry === undefined) return null;
  const balance = horizonAmount(entry.balance);
  if (balance === null) return null;
  return { authorized: entry.is_authorized === true, balance };
}

/**
 * Read where an account stands for one classic asset.
 *
 * The answer is `null` when the account carries no trustline for the asset,
 * and when the network holds no such account. The asset cannot reach the
 * account in either case. Any other failure of Horizon raises, because it
 * proves nothing about the trustline.
 */
export type TrustlineReader = (
  address: string,
  assetCode: string,
  assetIssuer: string,
) => Promise<Trustline | null>;

/**
 * Read an account's trustline for one classic asset from Horizon.
 *
 * Horizon serves every balance of an account in one reply, with the code, the
 * issuer and the authorization flag of each trustline. The balance route reads
 * the same reply, so the refusal and the balance that a screen shows come from
 * one source. A read of the trustline entry through the RPC would need a
 * second decoder for the same fact.
 */
export async function accountTrustline(
  horizonUrl: string,
  address: string,
  assetCode: string,
  assetIssuer: string,
): Promise<Trustline | null> {
  return readTrustline(await fetchAccount(horizonUrl, address), assetCode, assetIssuer);
}

/**
 * Ask the test network to create and fund an address.
 *
 * The service answers 400 when the address already exists, which is not a
 * failure here, because the address then holds a balance already. It also
 * funds a contract address, and it moves the token instead of the creation of
 * an account.
 */
export async function friendbotFund(friendbotUrl: string, address: string): Promise<boolean> {
  const response = await fetch(`${friendbotUrl}?addr=${encodeURIComponent(address)}`);
  if (response.ok) return true;
  if (response.status === 400) return false;
  throw new Error(`the funding service answered ${response.status} for ${address}`);
}
