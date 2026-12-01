/**
 * The decimal places of every amount that Horizon reports.
 *
 * Horizon writes each balance as a decimal string with seven places, for the
 * native asset and for a classic asset alike.
 */
const HORIZON_DECIMAL_PLACES = 7;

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
 * A Horizon amount in the smallest unit of its asset.
 *
 * The conversion multiplies rather than parses a float, because a float loses
 * the last places.
 */
function smallestUnits(text: string): bigint | null {
  const [whole, fraction] = text.split('.');
  if (whole === undefined || !/^[0-9]+$/.test(whole)) return null;
  const places = (fraction ?? '').padEnd(HORIZON_DECIMAL_PLACES, '0').slice(0, HORIZON_DECIMAL_PLACES);
  if (!/^[0-9]+$/.test(places)) return null;
  return BigInt(whole) * 10n ** BigInt(HORIZON_DECIMAL_PLACES) + BigInt(places);
}

/**
 * The native balance in a Horizon account reply, in stroops.
 *
 * Horizon answers with a JSON body of unknown shape, so the reader inspects
 * every field that it uses.
 */
function nativeBalanceStroops(body: unknown): bigint | null {
  const native = balanceEntries(body).find((entry) => entry.asset_type === 'native');
  return native === undefined ? null : smallestUnits(native.balance);
}

/** Fetch one account from Horizon, or nothing when Horizon does not know it. */
async function fetchAccount(horizonUrl: string, address: string): Promise<unknown> {
  const response = await fetch(`${horizonUrl}/accounts/${address}`);
  if (response.status === 404) return null;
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
 * account carries no native balance.
 */
export async function accountBalanceStroops(
  horizonUrl: string,
  address: string,
): Promise<bigint | null> {
  const response = await fetch(`${horizonUrl}/accounts/${address}`);
  if (!response.ok) return null;
  const body: unknown = await response.json();
  return nativeBalanceStroops(body);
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
  const balance = smallestUnits(entry.balance);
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
