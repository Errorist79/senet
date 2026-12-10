import { Account, Contract, Keypair, TransactionBuilder, rpc, scValToNative } from '@stellar/stellar-sdk';
import { TX_TIMEOUT_SECONDS } from 'senet-voucher';
import type { VoucherConfig } from 'senet-voucher';
import { errorText } from './outcomes.js';

/** The function that reports the contract's stored limits. */
const LIMITS_FUNCTION = 'limits';

/**
 * A source account for a read that changes nothing.
 *
 * Simulation needs a source account and a sequence number, and it uses
 * neither. This address is the all-zero ed25519 key, which no one holds.
 */
const READ_ONLY_SOURCE = Keypair.fromRawEd25519Seed(Buffer.alloc(32, 0)).publicKey();

/** The limits that one deployed contract enforces. */
export interface ContractLimits {
  /** The largest voucher that the contract accepts, in the smallest unit of its token. */
  readonly maxAmount: bigint;
  /** The longest lifetime that the contract accepts, in ledgers. */
  readonly maxTtlLedgers: number;
}

/** One accepted contract, and the limits that it held when the service started. */
export interface DeployedLimits {
  readonly config: VoucherConfig;
  readonly limits: ContractLimits;
}

/** The service could not read the contract's limits. */
export class ContractLimitsUnreadableError extends Error {
  constructor(
    readonly contractId: string,
    readonly detail: string,
  ) {
    super(
      `the service could not read the limits of contract ${contractId}: ${detail}. ` +
        `Check that this network carries the contract, and that it holds its limits.`,
    );
    this.name = 'ContractLimitsUnreadableError';
  }
}

/** The deployed contract and its configuration disagree about a limit. */
export class ContractLimitsMismatchError extends Error {
  constructor(
    readonly contractId: string,
    readonly limit: 'max_ttl_ledgers' | 'max_amount',
    readonly deployed: string,
    readonly expected: string,
  ) {
    super(
      `contract ${contractId} holds ${limit} ${deployed} and its configuration holds ` +
        `${expected}. A payer would sign a voucher that the contract then refuses. ` +
        `Deploy a contract that matches, or change the limit in the configuration.`,
    );
    this.name = 'ContractLimitsMismatchError';
  }
}

/** Read a pair of whole numbers out of a decoded return value. */
function readLimits(value: unknown): ContractLimits {
  if (!Array.isArray(value) || value.length !== 2) {
    throw new Error(`${LIMITS_FUNCTION} returned no pair of values`);
  }
  const [amount, ttl] = value;
  if (typeof amount !== 'bigint' && typeof amount !== 'number') {
    throw new Error(`${LIMITS_FUNCTION} returned no amount`);
  }
  if (typeof ttl !== 'number' || !Number.isSafeInteger(ttl)) {
    throw new Error(`${LIMITS_FUNCTION} returned no lifetime`);
  }
  return { maxAmount: BigInt(amount), maxTtlLedgers: ttl };
}

/**
 * Read the limits that one deployed contract enforces.
 *
 * The call is a simulation, so it costs no fee and it changes no ledger.
 */
export async function readContractLimits(
  server: rpc.Server,
  voucher: VoucherConfig,
): Promise<ContractLimits> {
  const transaction = new TransactionBuilder(new Account(READ_ONLY_SOURCE, '0'), {
    fee: '100',
    networkPassphrase: voucher.network,
  })
    .addOperation(new Contract(voucher.contractId).call(LIMITS_FUNCTION))
    .setTimeout(TX_TIMEOUT_SECONDS)
    .build();

  let simulation: rpc.Api.SimulateTransactionResponse;
  try {
    simulation = await server.simulateTransaction(transaction);
  } catch (caught) {
    throw new ContractLimitsUnreadableError(voucher.contractId, errorText(caught));
  }
  if (rpc.Api.isSimulationError(simulation)) {
    throw new ContractLimitsUnreadableError(
      voucher.contractId,
      simulation.error.split('\n', 1)[0] ?? simulation.error,
    );
  }
  const returned = simulation.result?.retval;
  if (returned === undefined) {
    throw new ContractLimitsUnreadableError(
      voucher.contractId,
      `${LIMITS_FUNCTION} returned nothing`,
    );
  }
  try {
    return readLimits(scValToNative(returned));
  } catch (caught) {
    throw new ContractLimitsUnreadableError(voucher.contractId, errorText(caught));
  }
}

/**
 * Refuse a contract whose limits differ from its configuration.
 *
 * The library refuses a lifetime and an amount outside the window of a
 * configuration before the payer signs. Those checks are worth nothing when
 * the deployed contract holds different numbers. Contract code cannot tell
 * the library which numbers it holds. One read at start turns a mismatch that
 * nobody would see into a refusal to start.
 */
export function assertContractLimits(voucher: VoucherConfig, limits: ContractLimits): void {
  if (limits.maxTtlLedgers !== voucher.maxTtlLedgers) {
    throw new ContractLimitsMismatchError(
      voucher.contractId,
      'max_ttl_ledgers',
      String(limits.maxTtlLedgers),
      String(voucher.maxTtlLedgers),
    );
  }
  if (limits.maxAmount !== voucher.maxAmount) {
    throw new ContractLimitsMismatchError(
      voucher.contractId,
      'max_amount',
      limits.maxAmount.toString(),
      voucher.maxAmount.toString(),
    );
  }
}

/**
 * Read the limits of every accepted contract, and refuse any that disagrees.
 *
 * Each contract stores its own limits, so each one meets its own
 * configuration. A check of one contract says nothing about the other.
 */
export async function readDeployedLimits(
  server: rpc.Server,
  vouchers: readonly VoucherConfig[],
): Promise<readonly DeployedLimits[]> {
  return Promise.all(
    vouchers.map(async (config) => {
      const limits = await readContractLimits(server, config);
      assertContractLimits(config, limits);
      return { config, limits };
    }),
  );
}
