import { readFileSync, renameSync, writeFileSync } from 'node:fs';
import type { rpc } from '@stellar/stellar-sdk';
import { XLM_CODE, configForAsset } from 'senet-voucher';
import type { VoucherConfig } from 'senet-voucher';
import type { ServerConfig } from './config.js';
import { EVENT_PAGE_LIMIT } from './constants.js';
import { readRedemption } from './events.js';
import type { RedemptionMessage } from './events.js';

/**
 * The redemptions that a merchant screen confirms from.
 *
 * A merchant screen once said `paid` because a submission returned. This store
 * holds what the chain published instead, so the screen confirms from the
 * contract's own event.
 *
 * Nothing here trusts the caller. A post carries a pointer to an event. The
 * service reads that event from the chain, and it stores what the chain said.
 * A caller that sends a well formed lie stores nothing. No later reader has to
 * disbelieve a record.
 *
 * The store is a file. A store in memory would lose a confirmation on a
 * restart, and nothing would refill it. The listener re-delivers only what a
 * receiver never accepted. A merchant would keep a payment that the chain
 * took, and a screen that can never confirm it.
 */

/** What one caller claims, which is a pointer and nothing more. */
export interface RedemptionClaim {
  /** The event on the feed. The service reads the truth from this. */
  readonly eventId: string;
  /** The ledger that holds it, which bounds the lookup to one ledger. */
  readonly ledger: number;
}

/** Everything that the store holds. */
interface Stored {
  readonly redemptions: readonly RedemptionMessage[];
}

/** One store file, and the contract of the records in it that name none. */
export interface RedemptionStore {
  readonly path: string;
  /**
   * The contract of a stored record that names no contract and no asset.
   *
   * The service wrote such a record before it accepted a second asset. It then
   * read the events of the XLM contract of its configuration, and of no other.
   * Every such record is therefore an XLM redemption on that contract. The
   * reader fills in the two fields rather than drop the record. A dropped
   * record would turn a payment that the chain took into one that a merchant
   * screen can never confirm.
   */
  readonly beforeSecondAsset: VoucherConfig;
}

/** The store of one service configuration. */
export function redemptionStore(
  config: Pick<ServerConfig, 'redemptionStorePath' | 'vouchers'>,
): RedemptionStore {
  return {
    path: config.redemptionStorePath,
    beforeSecondAsset: configForAsset(config.vouchers, XLM_CODE),
  };
}

/** Read the store, or nothing when no file exists yet. */
export function readStore(store: RedemptionStore): readonly RedemptionMessage[] {
  let raw: string;
  try {
    raw = readFileSync(store.path, 'utf8');
  } catch {
    return [];
  }
  try {
    const parsed: unknown = JSON.parse(raw);
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return [];
    const fields: Record<string, unknown> = { ...parsed };
    const held: unknown = fields['redemptions'];
    if (!Array.isArray(held)) return [];
    const kept: RedemptionMessage[] = [];
    for (const one of held) {
      const message = readStoredMessage(one, store.beforeSecondAsset);
      if (message !== null) kept.push(message);
    }
    return kept;
  } catch {
    // A truncated store reads as empty. The listener re-delivers nothing that
    // it already delivered, so an operator repairs this rather than the code.
    return [];
  }
}

/** One stored message, when the value on disk still fits the shape. */
function readStoredMessage(
  value: unknown,
  beforeSecondAsset: VoucherConfig,
): RedemptionMessage | null {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return null;
  const fields: Record<string, unknown> = { ...value };
  const text = (key: string): string | null => {
    const held = fields[key];
    return typeof held === 'string' ? held : null;
  };
  const count = (key: string): number | null => {
    const held = fields[key];
    return typeof held === 'number' ? held : null;
  };
  const voucherId = text('voucher_id');
  const payer = text('payer');
  const recipient = text('recipient');
  const amount = text('amount');
  const contractId = text('contract_id');
  const assetCode = text('asset_code');
  const txHash = text('tx_hash');
  const closedAt = text('ledger_closed_at');
  const eventId = text('event_id');
  const expireAt = count('expire_at');
  const ledger = count('ledger');
  // A record with one of the two fields is not an old record. It is a record
  // that does not fit, and the reader guesses nothing for it.
  const asset =
    contractId !== null && assetCode !== null
      ? { contractId, assetCode }
      : contractId === null && assetCode === null
        ? { contractId: beforeSecondAsset.contractId, assetCode: beforeSecondAsset.assetCode }
        : null;
  if (
    voucherId === null ||
    payer === null ||
    recipient === null ||
    amount === null ||
    asset === null ||
    txHash === null ||
    closedAt === null ||
    eventId === null ||
    expireAt === null ||
    ledger === null
  ) {
    return null;
  }
  return {
    voucher_id: voucherId,
    payer,
    recipient,
    amount,
    contract_id: asset.contractId,
    asset_code: asset.assetCode,
    expire_at: expireAt,
    tx_hash: txHash,
    ledger,
    ledger_closed_at: closedAt,
    event_id: eventId,
  };
}

/**
 * Add one redemption, and give back what the store now holds for it.
 *
 * Delivery is at least once, so the same redemption arrives more than once and
 * that is normal rather than a fault. The event identifier names one
 * redemption exactly, so a second arrival changes nothing and answers the same
 * way as the first.
 */
export function addRedemption(
  store: RedemptionStore,
  message: RedemptionMessage,
): { held: readonly RedemptionMessage[]; added: boolean } {
  const held = readStore(store);
  if (held.some((one) => one.event_id === message.event_id)) {
    return { held, added: false };
  }
  const next: Stored = { redemptions: [...held, message] };
  const temporary = `${store.path}.writing`;
  writeFileSync(temporary, `${JSON.stringify(next)}\n`);
  renameSync(temporary, store.path);
  return { held: next.redemptions, added: true };
}

/** Read the event for one voucher in the specified transaction. */
export function findRedemption(
  store: RedemptionStore,
  voucherId: string,
  txHash: string,
): RedemptionMessage | null {
  return readStore(store).find((one) => one.voucher_id === voucherId && one.tx_hash === txHash) ?? null;
}

/**
 * Read one redemption from the chain, given a pointer to it.
 *
 * The lookup covers one ledger, because the pointer names it. It reads the
 * events of every accepted contract, because the pointer does not name the
 * contract. The service returns what the contract published, and a pointer
 * that names no such event returns nothing.
 *
 * This is what makes a confirmation true because the chain says so, rather
 * than true because a service that we trust said so. The difference is the
 * whole claim of the merchant screen.
 */
export async function readFromChain(
  server: Pick<rpc.Server, 'getEvents'>,
  contracts: readonly VoucherConfig[],
  claim: RedemptionClaim,
): Promise<RedemptionMessage | null> {
  const page = await server.getEvents({
    startLedger: claim.ledger,
    // The end of the window is exclusive, so one ledger is [N, N + 1). With
    // both bounds at N the window holds nothing. Every confirmation then
    // fails, and the listener holds its cursor on the first redemption that it
    // tries to deliver. Measured against this contract: a window ending at the
    // itself returns no events, and one ending at the next returns the event.
    endLedger: claim.ledger + 1,
    filters: [{ type: 'contract', contractIds: contracts.map((one) => one.contractId) }],
    limit: EVENT_PAGE_LIMIT,
  });
  const found = page.events.find((one) => one.id === claim.eventId);
  return found === undefined ? null : readRedemption(contracts, found);
}
