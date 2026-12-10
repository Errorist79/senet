import { STORAGE_KEYS } from '@senet/storage';
import { isUnits } from './dom.js';

/**
 * What the browser remembers between visits.
 *
 * Every read checks what it found, because local storage holds text that an
 * earlier version of this application wrote. A value that no longer fits reads
 * as absent, and the application asks for it again.
 *
 * Every write catches a failure, because a browser may refuse local storage.
 * Correctness never depends on these values. The account is the one whose loss
 * costs a person their voucher list, and the chain still holds their funds.
 */

/** The smart account that this device holds a passkey for. */
export interface StoredAccount {
  /** The passkey credential, as the authenticator names it. */
  readonly keyId: string;
  /** The smart account's contract address. */
  readonly contractId: string;
  /** The transaction that deployed it. */
  readonly deployHash: string | null;
  /**
   * The origin that created this account.
   *
   * A passkey binds to the domain that created it, so an account created under
   * one name cannot sign under another. The account survives a change of name
   * and the passkey does not, and nothing on chain says so. This value is what
   * lets the screen say it.
   *
   * An account stored by an earlier version carries no origin, and the screen
   * says nothing rather than guessing.
   */
  readonly origin: string | null;
}

/** The last ledger that this device saw, and when it saw it. */
export interface StoredLedger {
  readonly sequence: number;
  readonly seenAtMs: number;
}

/**
 * The chain identities, as the service last reported them.
 *
 * The voucher contracts are not here. The build carries its own list, and it
 * reads and signs every voucher with that list.
 */
export interface StoredChain {
  readonly network: string;
  readonly rpcUrl: string;
  readonly walletWasmHash: string;
  /**
   * Whether the service named the same voucher contracts and network as this
   * build. When it did not, the two can read one code in two different ways.
   */
  readonly agrees: boolean;
}

/** Read one stored text as JSON, or nothing when it is absent or does not parse. */
function readJson(key: string): unknown {
  try {
    const stored = window.localStorage.getItem(key);
    return stored === null ? null : JSON.parse(stored);
  } catch {
    return null;
  }
}

/** The fields of one value, or nothing when it is not a plain object. */
function fieldsOf(value: unknown): Record<string, unknown> | null {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return null;
  return { ...value };
}

/** Read one stored value, or nothing when it is absent or no longer fits. */
function read(key: string): Record<string, unknown> | null {
  return fieldsOf(readJson(key));
}

/** Read every entry of a stored list that still fits, and drop the others. */
function readList<T extends object>(key: string, readOne: (fields: Record<string, unknown>) => T | null): T[] {
  const parsed = readJson(key);
  if (!Array.isArray(parsed)) return [];
  const found: T[] = [];
  for (const one of parsed) {
    const fields = fieldsOf(one);
    const entry = fields === null ? null : readOne(fields);
    if (entry !== null) found.push(entry);
  }
  return found;
}

/** Write one value, and carry on when the browser refuses. */
function write(key: string, value: unknown): void {
  try {
    window.localStorage.setItem(key, JSON.stringify(value));
  } catch {
    // A browser that refuses storage still runs every screen.
  }
}

function text(fields: Record<string, unknown>, key: string): string | null {
  const value = fields[key];
  return typeof value === 'string' && value !== '' ? value : null;
}

function count(fields: Record<string, unknown>, key: string): number | null {
  const value = fields[key];
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

/** The account on this device. */
export function getAccount(): StoredAccount | null {
  const fields = read(STORAGE_KEYS.account);
  if (fields === null) return null;
  const keyId = text(fields, 'keyId');
  const contractId = text(fields, 'contractId');
  if (keyId === null || contractId === null) return null;
  return {
    keyId,
    contractId,
    deployHash: text(fields, 'deployHash'),
    origin: text(fields, 'origin'),
  };
}

export function setAccount(account: StoredAccount): void {
  write(STORAGE_KEYS.account, account);
}

/** Forget the account on this device. The chain still holds the funds. */
export function clearAccount(): void {
  try {
    window.localStorage.removeItem(STORAGE_KEYS.account);
  } catch {
    // Nothing to do. The screen reports what it can still read.
  }
}

/** The last ledger that this device saw. */
export function getLedger(): StoredLedger | null {
  const fields = read(STORAGE_KEYS.ledger);
  if (fields === null) return null;
  const sequence = count(fields, 'sequence');
  const seenAtMs = count(fields, 'seenAtMs');
  if (sequence === null || seenAtMs === null) return null;
  return { sequence, seenAtMs };
}

export function setLedger(ledger: StoredLedger): void {
  write(STORAGE_KEYS.ledger, ledger);
}

/** The seconds since this device saw a ledger, by the device clock. */
export function ledgerAgeSeconds(ledger: StoredLedger): number {
  return (Date.now() - ledger.seenAtMs) / 1000;
}

/**
 * The chain identities that the service reported.
 *
 * The application keeps them because a payer mints with no network. The signer
 * needs the account code at that moment.
 */
export function getChain(): StoredChain | null {
  const fields = read(STORAGE_KEYS.chain);
  if (fields === null) return null;
  const network = text(fields, 'network');
  const rpcUrl = text(fields, 'rpcUrl');
  const walletWasmHash = text(fields, 'walletWasmHash');
  const agrees = fields['agrees'];
  if (
    network === null ||
    rpcUrl === null ||
    walletWasmHash === null ||
    typeof agrees !== 'boolean'
  ) {
    return null;
  }
  return { network, rpcUrl, walletWasmHash, agrees };
}

export function setChain(chain: StoredChain): void {
  write(STORAGE_KEYS.chain, chain);
}

/** One voucher that this device minted. */
export interface StoredVoucher {
  /** The identifier that the payer and the merchant share. */
  readonly voucherId: string;
  /** The amount in the smallest unit of the asset that `contractId` moves. */
  readonly amount: string;
  /** The voucher contract that the entry authorizes, and that a void submits to. */
  readonly contractId: string;
  /** The asset that the contract moves, as the screen shows it. */
  readonly assetCode: string;
  /** The ledger after which the contract refuses it. */
  readonly expireAt: number;
  readonly mintedAtMs: number;
  /** The whole payload, as the code carries it. */
  readonly payloadBase64: string;
  /** `active` until the payer voids it, or a merchant takes it. */
  readonly state: 'active' | 'void';
  /** The transaction that voided it. */
  readonly voidHash: string | null;
}

/** Read one stored voucher, or nothing when it no longer fits. */
function readVoucher(fields: Record<string, unknown>): StoredVoucher | null {
  const voucherId = text(fields, 'voucherId');
  const amount = text(fields, 'amount');
  const contractId = text(fields, 'contractId');
  const assetCode = text(fields, 'assetCode');
  const payloadBase64 = text(fields, 'payloadBase64');
  const expireAt = count(fields, 'expireAt');
  const mintedAtMs = count(fields, 'mintedAtMs');
  const state = fields['state'];
  if (
    voucherId === null ||
    amount === null ||
    !isUnits(amount) ||
    contractId === null ||
    assetCode === null ||
    payloadBase64 === null ||
    expireAt === null ||
    mintedAtMs === null
  ) {
    return null;
  }
  return {
    voucherId,
    amount,
    contractId,
    assetCode,
    expireAt,
    mintedAtMs,
    payloadBase64,
    state: state === 'void' ? 'void' : 'active',
    voidHash: text(fields, 'voidHash'),
  };
}

/**
 * The vouchers that this device minted.
 *
 * The list is what a payer sees, and it is the only place a minted voucher
 * exists until a merchant takes it. A voucher that this list loses is money
 * that nobody can spend until it expires.
 */
export function getVouchers(): StoredVoucher[] {
  return readList(STORAGE_KEYS.vouchers, readVoucher);
}

export function setVouchers(vouchers: readonly StoredVoucher[]): void {
  write(STORAGE_KEYS.vouchers, vouchers);
}

/**
 * What one account held of one asset, and when the service reported it.
 *
 * A payer with no network sees this value, so it carries the time of the read.
 * A number without that time looks like a fresh one.
 */
export interface StoredBalance {
  readonly address: string;
  readonly assetCode: string;
  /** The amount in the asset's smallest unit, or `null` when the account held none. */
  readonly amount: string | null;
  readonly readAtMs: number;
}

/** Read one stored balance, or nothing when it no longer fits. */
function readBalance(fields: Record<string, unknown>): StoredBalance | null {
  const address = text(fields, 'address');
  const assetCode = text(fields, 'assetCode');
  const readAtMs = count(fields, 'readAtMs');
  const amount = fields['amount'];
  const units = typeof amount === 'string' && isUnits(amount) ? amount : null;
  if (address === null || assetCode === null || readAtMs === null) return null;
  if (amount !== null && units === null) return null;
  return { address, assetCode, amount: units, readAtMs };
}

/**
 * The last balance that the service reported for one account and one asset.
 *
 * The read names the account. A balance of another account that this device
 * held earlier therefore never answers for this one.
 */
export function getBalance(address: string, assetCode: string): StoredBalance | null {
  return (
    readList(STORAGE_KEYS.balances, readBalance).find(
      (one) => one.address === address && one.assetCode === assetCode,
    ) ?? null
  );
}

/** Keep one balance in place of the earlier one for the same account and asset. */
export function setBalance(balance: StoredBalance): void {
  const others = readList(STORAGE_KEYS.balances, readBalance).filter(
    (one) => one.address !== balance.address || one.assetCode !== balance.assetCode,
  );
  write(STORAGE_KEYS.balances, [balance, ...others]);
}

/** The account that a merchant sends funds to. */
export function getMerchantAddress(): string {
  try {
    return window.localStorage.getItem(STORAGE_KEYS.merchant) ?? '';
  } catch {
    return '';
  }
}

export function setMerchantAddress(address: string): void {
  try {
    window.localStorage.setItem(STORAGE_KEYS.merchant, address);
  } catch {
    // A merchant retypes the address on the next visit, and nothing else breaks.
  }
}
