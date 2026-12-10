import { networkOf, networkTag } from 'senet-voucher';
import type { VoucherConfig } from 'senet-voucher';
import { MIN_CHANNEL_BALANCE_STROOPS } from '../constants.js';
import { readBalance } from '../balance.js';
import { readListenerState } from '../events.js';
import type { ListenerState } from '../events.js';
import type { RouteContext } from './router.js';
import { requireAsset, requireParameter } from './transport.js';

/**
 * One accepted voucher contract, as the application reads it.
 *
 * A limit travels as decimal text, because a 128 bit amount does not fit in a
 * JSON number.
 */
export interface ContractReply {
  readonly assetCode: string;
  /** The issuer of a classic asset, or `null` for the native asset. */
  readonly assetIssuer: string | null;
  readonly contractId: string;
  readonly tokenId: string;
  /** The largest voucher that the contract accepts, in the smallest unit of its token. */
  readonly maxAmount: string;
  readonly maxTtlLedgers: number;
}

/** What the application needs to know about the chain that it talks to. */
export interface ConfigReply {
  readonly network: string;
  readonly networkTag: string;
  readonly rpcUrl: string;
  /** The smart account code that a new passkey account runs. */
  readonly walletWasmHash: string;
  /**
   * The domain that this deployment serves under.
   *
   * The application names no relying party, because the browser derives one
   * from the origin that served the page. This value tells an operator which
   * name the deployment expects, so a mismatch is visible before a person
   * finds it as a refused registration.
   */
  readonly rpId: string;
  /** The accepted voucher contracts, XLM first. */
  readonly contracts: readonly ContractReply[];
}

/** The latest ledger that the service saw. */
export interface LedgerReply {
  readonly sequence: number;
  /** The RPC reports the protocol version as text, and this route repeats it. */
  readonly protocolVersion: string;
  /** When the service read the ledger, so a device can count forward. */
  readonly readAtIso: string;
}

/** One address's balance of one asset. */
export interface BalanceReply {
  readonly address: string;
  readonly assetCode: string;
  /** The smallest unit of the asset, or null when the address holds no balance entry. */
  readonly amount: string | null;
  /** Where the value came from, so a caller can report it. */
  readonly source: string;
}

/** The limits that one contract held when the service started. */
export interface ContractStatus {
  readonly contractId: string;
  readonly assetCode: string;
  readonly maxAmount: string;
  readonly maxTtlLedgers: number;
}

/** What an operator watches. */
export interface StatusReply {
  readonly channels: Record<string, string | null>;
  readonly lowChannels: readonly string[];
  readonly minChannelBalanceStroops: string;
  /** The on-chain limits of each accepted contract, or nothing before the service starts. */
  readonly contracts: readonly ContractStatus[];
  /**
   * What the listener's own file says.
   *
   * The file is the truth and this is a view of it. The service keeps no idea
   * of the listener's state. A second idea can disagree with the file while
   * both look healthy, which is worse than either one alone.
   */
  readonly listener: ListenerState;
}

/** One accepted contract in the shape that the configuration route returns. */
export function contractReply(voucher: VoucherConfig): ContractReply {
  return {
    assetCode: voucher.assetCode,
    assetIssuer: voucher.assetIssuer,
    contractId: voucher.contractId,
    tokenId: voucher.tokenId,
    maxAmount: voucher.maxAmount.toString(),
    maxTtlLedgers: voucher.maxTtlLedgers,
  };
}

/**
 * The chain identities.
 *
 * The application reads these once and it holds no copy of its own. The
 * service is therefore the one place that names the contracts and the network.
 */
export function configRoute(context: RouteContext): ConfigReply {
  const { vouchers } = context.config;
  const network = networkOf(vouchers);
  return {
    network,
    networkTag: networkTag(network),
    rpcUrl: context.config.rpcUrl,
    walletWasmHash: context.config.walletWasmHash,
    rpId: context.config.rpId,
    contracts: vouchers.map(contractReply),
  };
}

/**
 * The latest ledger.
 *
 * A device that mints a voucher offline counts forward from the last ledger
 * that it saw. It reads this route while it still has a network.
 */
export async function ledgerRoute(context: RouteContext): Promise<LedgerReply> {
  const latest = await context.server.getLatestLedger();
  return {
    sequence: latest.sequence,
    protocolVersion: latest.protocolVersion,
    readAtIso: new Date().toISOString(),
  };
}

/**
 * One address's balance of one accepted asset.
 *
 * A classic account and a smart account keep their balances in different
 * places. This route answers for both kinds. A person who holds a passkey
 * account does not need to know which kind it is.
 *
 * The caller names the asset. A default would show a person the balance of
 * one asset beside an amount in another.
 */
export async function balanceRoute(
  context: RouteContext,
  url: URL,
): Promise<BalanceReply> {
  const address = requireParameter(url, 'address');
  const voucher = requireAsset(context.config.vouchers, requireParameter(url, 'asset'));
  const balance = await readBalance(context.config.horizonUrl, context.server, voucher, address);
  return {
    address,
    assetCode: voucher.assetCode,
    amount: balance.amount === null ? null : balance.amount.toString(),
    source: balance.source,
  };
}

/** The channel balances, the ones under the floor, and the limits of each contract. */
export async function statusRoute(context: RouteContext): Promise<StatusReply> {
  const balances = await context.feePayer.balances();
  return {
    channels: Object.fromEntries(
      Object.entries(balances).map(([address, stroops]) => [
        address,
        stroops === null ? null : stroops.toString(),
      ]),
    ),
    lowChannels: await context.feePayer.lowChannels(),
    minChannelBalanceStroops: MIN_CHANNEL_BALANCE_STROOPS.toString(),
    contracts: (context.feePayer.contractLimits ?? []).map(({ config, limits }) => ({
      contractId: config.contractId,
      assetCode: config.assetCode,
      maxAmount: limits.maxAmount.toString(),
      maxTtlLedgers: limits.maxTtlLedgers,
    })),
    listener: readListenerState(context.config.listenerStatePath),
  };
}
