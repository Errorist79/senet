import { API_BASE, RELEASE_PATH, REQUEST_TIMEOUT_MS } from './config.js';
import { isUnits } from './dom.js';

/**
 * The client for the service.
 *
 * Every reply arrives as a value of unknown shape, so each reader inspects the
 * fields that it uses. The application never assumes a shape that it did not
 * check.
 */

/** A refusal that the service reported, with the code that names it. */
export class ServiceError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = 'ServiceError';
  }
}

/** One voucher contract that the service accepts, and the asset that it moves. */
export interface ContractReply {
  readonly assetCode: string;
  /** The issuer of a classic asset, or `null` for the native asset. */
  readonly assetIssuer: string | null;
  readonly contractId: string;
  readonly tokenId: string;
  /** The largest voucher that the contract accepts, in the asset's smallest unit. */
  readonly maxAmount: string;
  readonly maxTtlLedgers: number;
}

/** The chain identities that the service names. */
export interface ChainConfig {
  readonly network: string;
  readonly networkTag: string;
  readonly rpcUrl: string;
  readonly walletWasmHash: string;
  readonly contracts: readonly ContractReply[];
}

/** What one account deployment produced. */
export interface DeployReply {
  readonly outcome: string;
  readonly hash: string | null;
  readonly contractId: string;
}

/** What one address holds of one asset. */
export interface BalanceReply {
  readonly address: string;
  readonly assetCode: string;
  /** The amount in the asset's smallest unit, or `null` when the address holds none. */
  readonly amount: string | null;
  readonly source: string;
}

/** The latest ledger that the service saw. */
export interface Ledger {
  readonly sequence: number;
  readonly readAtIso: string;
}

/** What one redeem produced. */
export interface RedeemReply {
  readonly outcome: string;
  readonly stage: string;
  readonly hash: string | null;
  readonly ledger: number | null;
  readonly feeChargedStroops: string | null;
  readonly voucherId: string;
  /** The voucher contract that the entry authorizes. */
  readonly contractId: string;
  readonly assetCode: string;
  /** The amount in the asset's smallest unit. */
  readonly amount: string;
  readonly payer: string;
  readonly recipient: string;
  readonly detail: string;
}

/** A plain object, whose values stay unknown until a reader checks one. */
function asObject(value: unknown, what: string): Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new ServiceError('MALFORMED_REPLY', `the service sent no ${what}`);
  }
  return { ...value };
}

function text(fields: Record<string, unknown>, key: string): string {
  const value = fields[key];
  if (typeof value !== 'string') {
    throw new ServiceError('MALFORMED_REPLY', `the reply carries no ${key}`);
  }
  return value;
}

function textOrNothing(fields: Record<string, unknown>, key: string): string | null {
  const value = fields[key];
  return typeof value === 'string' ? value : null;
}

/** An amount in the smallest unit. A screen converts it to a number, so it must hold one. */
function units(fields: Record<string, unknown>, key: string): string {
  const value = text(fields, key);
  if (!isUnits(value)) {
    throw new ServiceError('MALFORMED_REPLY', `the reply carries no whole number for ${key}`);
  }
  return value;
}

function unitsOrNothing(fields: Record<string, unknown>, key: string): string | null {
  const value = textOrNothing(fields, key);
  return value !== null && isUnits(value) ? value : null;
}

function count(fields: Record<string, unknown>, key: string): number {
  const value = fields[key];
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new ServiceError('MALFORMED_REPLY', `the reply carries no ${key}`);
  }
  return value;
}

function countOrNothing(fields: Record<string, unknown>, key: string): number | null {
  const value = fields[key];
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

/** Turn a failure reply into a typed error. */
function refusal(fields: Record<string, unknown>, status: number): ServiceError {
  const error = fields['error'];
  if (error !== null && typeof error === 'object') {
    const inner: Record<string, unknown> = { ...error };
    const code = inner['code'];
    const message = inner['message'];
    if (typeof code === 'string' && typeof message === 'string') {
      return new ServiceError(code, message);
    }
  }
  return new ServiceError('SERVICE_FAILED', `the service answered ${status}`);
}

/** Call the service, and turn every failure into a `ServiceError`. */
async function call(path: string, body?: unknown): Promise<Record<string, unknown>> {
  const request: RequestInit =
    body === undefined
      ? { method: 'GET', signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) }
      : {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(body),
          signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
        };
  let response: Response;
  try {
    response = await fetch(`${API_BASE}${path}`, request);
  } catch {
    throw new ServiceError('NO_NETWORK', 'the application could not reach the service');
  }
  let parsed: unknown;
  try {
    parsed = await response.json();
  } catch {
    throw new ServiceError('MALFORMED_REPLY', 'the service sent no JSON');
  }
  const fields = asObject(parsed, 'reply');
  if (!response.ok) throw refusal(fields, response.status);
  return fields;
}

/** Read one accepted contract out of the configuration reply. */
function contractReply(value: unknown): ContractReply {
  const fields = asObject(value, 'contract');
  const issuer = fields['assetIssuer'];
  // The native asset has no issuer, and the service sends `null` for it.
  const assetIssuer = typeof issuer === 'string' ? issuer : null;
  if (issuer !== null && assetIssuer === null) {
    throw new ServiceError('MALFORMED_REPLY', 'the reply carries no assetIssuer');
  }
  return {
    assetCode: text(fields, 'assetCode'),
    assetIssuer,
    contractId: text(fields, 'contractId'),
    tokenId: text(fields, 'tokenId'),
    maxAmount: units(fields, 'maxAmount'),
    maxTtlLedgers: count(fields, 'maxTtlLedgers'),
  };
}

/** Read the chain identities. */
export async function fetchConfig(): Promise<ChainConfig> {
  const fields = await call('/config');
  const contracts = fields['contracts'];
  if (!Array.isArray(contracts)) {
    throw new ServiceError('MALFORMED_REPLY', 'the reply carries no contracts');
  }
  return {
    network: text(fields, 'network'),
    networkTag: text(fields, 'networkTag'),
    rpcUrl: text(fields, 'rpcUrl'),
    walletWasmHash: text(fields, 'walletWasmHash'),
    contracts: contracts.map(contractReply),
  };
}

/**
 * Submit an account deployment that the registration already authorized.
 *
 * The service answers with the address that the deployment creates. It derives
 * that address from the host function, so the request names none.
 */
export async function submitDeploy(request: {
  hostFunction: string;
  auth: readonly string[];
}): Promise<DeployReply> {
  const fields = await call('/deploy', request);
  return {
    outcome: text(fields, 'outcome'),
    hash: textOrNothing(fields, 'hash'),
    contractId: text(fields, 'contractId'),
  };
}

/** Ask the test network to fund an address, and wait for the funds. */
export async function fundAddress(address: string): Promise<string | null> {
  const fields = await call('/fund', { address });
  return unitsOrNothing(fields, 'balanceStroops');
}

/** Read what one address holds. */
export async function fetchBalance(address: string, assetCode: string): Promise<BalanceReply> {
  const fields = await call(
    `/balance?address=${encodeURIComponent(address)}&asset=${encodeURIComponent(assetCode)}`,
  );
  return {
    address: text(fields, 'address'),
    assetCode: text(fields, 'assetCode'),
    amount: unitsOrNothing(fields, 'amount'),
    source: text(fields, 'source'),
  };
}

/** Read the latest ledger. */
export async function fetchLedger(): Promise<Ledger> {
  const fields = await call('/ledger');
  return { sequence: count(fields, 'sequence'), readAtIso: text(fields, 'readAtIso') };
}

/** Submit one voucher, and name the recipient. */
export async function submitRedeem(entryXdr: string, recipient: string): Promise<RedeemReply> {
  const fields = await call('/redeem', { entryXdr, recipient });
  return {
    outcome: text(fields, 'outcome'),
    stage: text(fields, 'stage'),
    hash: textOrNothing(fields, 'hash'),
    ledger: countOrNothing(fields, 'ledger'),
    feeChargedStroops: unitsOrNothing(fields, 'feeChargedStroops'),
    voucherId: text(fields, 'voucherId'),
    contractId: text(fields, 'contractId'),
    assetCode: text(fields, 'assetCode'),
    amount: units(fields, 'amount'),
    payer: text(fields, 'payer'),
    recipient: text(fields, 'recipient'),
    detail: textOrNothing(fields, 'detail') ?? '',
  };
}

/**
 * Which build this application is, as the deployment named it.
 *
 * The answer comes from the origin and not from the service. It describes the
 * files that a person runs, and not the chain that they run against. A
 * deployment that publishes no identity gives nothing, and the screen says so
 * rather than inventing a name.
 */
export async function fetchRelease(): Promise<string | null> {
  try {
    const response = await fetch(RELEASE_PATH);
    if (!response.ok) return null;
    const parsed: unknown = await response.json();
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    const fields: Record<string, unknown> = { ...parsed };
    const commit = fields['commit'];
    return typeof commit === 'string' && commit !== '' ? commit : null;
  } catch {
    return null;
  }
}

/** What the chain published about one redemption, as the feed holds it. */
export interface Redemption {
  readonly voucher_id: string;
  readonly payer: string;
  readonly recipient: string;
  readonly amount: string;
  readonly contract_id: string;
  readonly asset_code: string;
  readonly tx_hash: string;
  readonly ledger: number;
  readonly ledger_closed_at: string;
  readonly event_id: string;
}

/**
 * Ask the feed what the chain published for one voucher.
 *
 * The answer comes from the contract's own event, and not from the reply that
 * the submission returned. A submission says that the network accepted a
 * transaction. Only the event says that the contract paid.
 */
export async function fetchRedemption(voucherId: string, transactionHash: string): Promise<Redemption | null> {
  const reply = await call(
    `/redemption?voucherId=${encodeURIComponent(voucherId)}&txHash=${encodeURIComponent(transactionHash)}`,
  );
  const found = reply['redemption'];
  if (found === null || typeof found !== 'object' || Array.isArray(found)) return null;
  const fields: Record<string, unknown> = { ...found };
  const text = (key: string): string | null => {
    const value = fields[key];
    return typeof value === 'string' ? value : null;
  };
  const ledger = fields['ledger'];
  const voucher = text('voucher_id');
  const payer = text('payer');
  const recipient = text('recipient');
  const amount = text('amount');
  const contractId = text('contract_id');
  const assetCode = text('asset_code');
  const txHash = text('tx_hash');
  const closedAt = text('ledger_closed_at');
  const eventId = text('event_id');
  if (
    voucher === null ||
    payer === null ||
    recipient === null ||
    amount === null ||
    !isUnits(amount) ||
    contractId === null ||
    assetCode === null ||
    txHash === null ||
    closedAt === null ||
    eventId === null ||
    typeof ledger !== 'number'
  ) {
    return null;
  }
  return {
    voucher_id: voucher,
    payer,
    recipient,
    amount,
    contract_id: contractId,
    asset_code: assetCode,
    tx_hash: txHash,
    ledger,
    ledger_closed_at: closedAt,
    event_id: eventId,
  };
}

/** One signed payee-presented request, and the domain that vouches for it. */
export interface PayeeRequest {
  readonly uri: string;
  readonly originDomain: string;
}

/** Ask the service to sign a request for a payment to this account. */
export async function requestPayment(
  destination: string,
  assetCode: string,
  amount: string,
  msg: string,
): Promise<PayeeRequest> {
  const body =
    msg === '' ? { destination, assetCode, amount } : { destination, assetCode, amount, msg };
  const fields = await call('/payee-request', body);
  return { uri: text(fields, 'uri'), originDomain: text(fields, 'originDomain') };
}

/** What one payment of a payee-presented request produced. */
export interface PayReply {
  readonly outcome: string;
  readonly hash: string | null;
  readonly ledger: number | null;
  readonly to: string;
  readonly assetCode: string;
  /** The amount in the asset's smallest unit. */
  readonly amount: string;
}

/** Pay a request that a passkey authorized. */
export async function submitPayment(request: {
  from: string;
  to: string;
  assetCode: string;
  amount: string;
  entryXdr: string;
}): Promise<PayReply> {
  const fields = await call('/pay', request);
  return {
    outcome: text(fields, 'outcome'),
    hash: textOrNothing(fields, 'hash'),
    ledger: countOrNothing(fields, 'ledger'),
    to: text(fields, 'to'),
    assetCode: text(fields, 'assetCode'),
    amount: units(fields, 'amount'),
  };
}
