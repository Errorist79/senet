import {
  Contract,
  Keypair,
  Operation,
  StrKey,
  Transaction,
  TransactionBuilder,
  rpc,
  xdr,
} from '@stellar/stellar-sdk';
import {
  TX_TIMEOUT_SECONDS,
  assertRecipient,
  configForContract,
  entryContractId,
  networkOf,
  readVoucher,
  redeemArgs,
} from 'senet-voucher';
import type { DecodedVoucher, VoucherConfig } from 'senet-voucher';
import { Channel, ChannelPool } from './channels.js';
import type { ServerConfig } from './config.js';
import {
  INCLUSION_FEE_STROOPS,
  MAX_ATTEMPTS,
  MAX_PASSKEY_REQUEST_FEE_STROOPS,
  MAX_REDEEM_FEE_STROOPS,
  MIN_CHANNEL_BALANCE_STROOPS,
  POLL_ATTEMPTS,
  POLL_INTERVAL_MS,
} from './constants.js';
import { accountTrustline } from './horizon.js';
import type { TrustlineReader } from './horizon.js';
import { readDeployedLimits } from './limits.js';
import type { DeployedLimits } from './limits.js';
import { classify, errorText } from './outcomes.js';
import type { Outcome, Stage, TransferContext } from './outcomes.js';
import { assertTrustline } from './trustline.js';

/** The contract function that a voucher authorizes. */
const REDEEM_FUNCTION = 'redeem';

/**
 * The fee ceiling for a redemption or a payment, which depends on the payer.
 *
 * A passkey wallet runs its own authorization code, and that code can extend
 * the wallet's TTL during the request. A key signs without contract code. Any
 * other contract runs code that its owner chose, so it gets the ceiling of a
 * key. The service pays the larger ceiling only for wallet code that it knows.
 *
 * @param executable the code that the payer runs, or `null` for a key or for
 *   a contract that the network does not hold
 */
export function payerCeilingFor(
  payer: string,
  executable: xdr.ContractExecutable | null,
  walletWasmHash: string,
): bigint {
  const wallet =
    StrKey.isValidContract(payer) &&
    executable !== null &&
    executable.switch().name === 'contractExecutableWasm' &&
    executable.wasmHash().toString('hex') === walletWasmHash.toLowerCase();
  return wallet ? MAX_PASSKEY_REQUEST_FEE_STROOPS : MAX_REDEEM_FEE_STROOPS;
}

/** What one submission produced. The service returns this and it raises nothing. */
export interface SubmitResult {
  readonly outcome: Outcome;
  readonly stage: Stage;
  /** The ledger hash, when the transaction reached the network. */
  readonly hash: string | null;
  /** The ledger that applied the transaction. */
  readonly ledger: number | null;
  /** The whole fee that the service bid, in stroops. */
  readonly declaredFeeStroops: string | null;
  /** The fee that the network took, in stroops. */
  readonly feeChargedStroops: string | null;
  /** The contract error code, when a contract raised one. */
  readonly contractErrorCode: string | number | null;
  /** The contract that refused first, when the events name one. */
  readonly errorOrigin: string | null;
  /** The transaction result code, such as `txFailed`. */
  readonly resultCode: string | null;
  /** The operation result code, such as `invokeHostFunctionTrapped`. */
  readonly operationResultCode: string | null;
  /** Which attempt produced this outcome, counting from one. */
  readonly attempt: number;
  readonly elapsedMs: number;
  /** The channel account that paid, when the service took one. */
  readonly channel: string | null;
  /** The text that the classifier read. It belongs in a log, not in a branch. */
  readonly detail: string;
}

/** One redeem, with the terms that the signed entry carried and the contract that it named. */
export interface RedeemRecord extends SubmitResult {
  readonly voucher: DecodedVoucher;
  readonly contract: VoucherConfig;
}

/** The fields that every stage carries, so no result grows key by key. */
const EMPTY: Omit<SubmitResult, 'outcome' | 'stage' | 'detail'> = {
  hash: null,
  ledger: null,
  declaredFeeStroops: null,
  feeChargedStroops: null,
  contractErrorCode: null,
  errorOrigin: null,
  resultCode: null,
  operationResultCode: null,
  attempt: 1,
  elapsedMs: 0,
  channel: null,
};

/** The transaction result code, such as `txBadSeq`. */
export function resultCodeOf(result: xdr.TransactionResult | undefined): string | null {
  return result === undefined ? null : result.result().switch().name;
}

/**
 * The operation result code, such as `invokeHostFunctionTrapped`.
 *
 * A trapped host function does not say why it trapped. The reason lives in the
 * diagnostic events, which the classifier reads instead.
 */
export function operationResultCodeOf(
  result: xdr.TransactionResult | undefined,
): string | null {
  if (result === undefined) return null;
  const inner = result.result();
  const name = inner.switch().name;
  if (name !== 'txSuccess' && name !== 'txFailed') return null;
  const operation = inner.results()[0];
  if (operation === undefined || operation.switch().name !== 'opInner') return null;
  const tr = operation.tr();
  if (tr.switch().name !== 'invokeHostFunction') return null;
  return tr.invokeHostFunctionResult().switch().name;
}

/**
 * Whether a second attempt is safe.
 *
 * A bad sequence number means the network took nothing, so a retry spends
 * nothing twice. A timeout before the poll stage means the transaction never
 * reached the network. A timeout at the poll stage is different, because the
 * transaction carries a hash and it may still apply. The service reports that
 * timeout with the hash and leaves the resolution to the caller, rather than
 * sending the same voucher a second time.
 */
export function retryable(result: SubmitResult): boolean {
  if (result.outcome === 'BAD_SEQUENCE') return true;
  return result.outcome === 'TIMEOUT' && result.stage !== 'poll';
}

/**
 * The fee-payer.
 *
 * The payer signs an authorization entry that names no recipient. This service
 * chooses the recipient, builds the transaction, simulates it in enforcing
 * mode, signs as the source account and pays the fee.
 */
export class FeePayer {
  private readonly pool: ChannelPool;

  private readonly server: rpc.Server;

  /** The one network of every accepted contract. */
  private readonly network: string;

  /** The token contracts that the accepted voucher contracts move. */
  private readonly tokenIds: readonly string[];

  private deployed: readonly DeployedLimits[] | null = null;

  /**
   * @param readTrustline reads the trustline of a recipient. A test supplies
   *   its own, so that the refusals run with no network.
   */
  constructor(
    private readonly config: ServerConfig,
    private readonly readTrustline: TrustlineReader = (address, assetCode, assetIssuer) =>
      accountTrustline(config.horizonUrl, address, assetCode, assetIssuer),
  ) {
    this.server = new rpc.Server(config.rpcUrl);
    this.network = networkOf(config.vouchers);
    this.tokenIds = config.vouchers.map((voucher) => voucher.tokenId);
    this.pool = new ChannelPool(
      config.channelSecrets.map(
        (secret) => new Channel(Keypair.fromSecret(secret), this.server, config.horizonUrl),
      ),
    );
  }

  /**
   * Prepare the service, and refuse to start when something does not agree.
   *
   * The service reads each channel's sequence number once. It also reads the
   * stored limits of every accepted contract, and compares each one with its
   * configuration. A payer must never sign a voucher that the contract then
   * refuses.
   */
  async start(): Promise<this> {
    this.deployed = await readDeployedLimits(this.server, this.config.vouchers);
    await Promise.all(this.pool.all.map((channel) => channel.load()));
    return this;
  }

  /** The limits that each accepted contract enforces, read once at start. */
  get contractLimits(): readonly DeployedLimits[] | null {
    return this.deployed;
  }

  get addresses(): string[] {
    return this.pool.all.map((channel) => channel.address);
  }

  /** The channel balances in stroops, with an unknown reading left as null. */
  async balances(): Promise<Record<string, bigint | null>> {
    const readings = await Promise.all(
      this.pool.all.map(async (channel): Promise<[string, bigint | null]> => [
        channel.address,
        await channel.balance(),
      ]),
    );
    return Object.fromEntries(readings);
  }

  /**
   * Whether any channel still holds enough to pay a fee.
   *
   * A channel whose balance did not read counts as funded. A refusal on a
   * failed Horizon call would turn a monitoring problem into an outage, and the
   * network judges the transaction anyway.
   */
  async hasFundedChannel(): Promise<boolean> {
    const readings = await Promise.all(this.pool.all.map((channel) => channel.balance()));
    return readings.some((balance) => balance === null || balance >= MIN_CHANNEL_BALANCE_STROOPS);
  }

  /**
   * The channels that fell under the floor.
   *
   * An operator watches this list. It fills before the service cannot pay, and
   * not after.
   */
  async lowChannels(): Promise<string[]> {
    const balances = await this.balances();
    return Object.entries(balances)
      .filter(([, balance]) => balance !== null && balance < MIN_CHANNEL_BALANCE_STROOPS)
      .map(([address]) => address);
  }

  /**
   * Redeem one voucher.
   *
   * The terms come out of the signed entry and never out of the request. The
   * caller supplies only the recipient, which the entry deliberately omits.
   * The contract inside the entry selects the configuration, and an entry for
   * any other contract fails with `UnknownContractError`. `readVoucher` runs
   * the credential and deadline invariants, and it throws when the entry
   * fails one of them.
   */
  async redeem(
    entry: xdr.SorobanAuthorizationEntry,
    recipient: string,
  ): Promise<RedeemRecord> {
    // The contract that the entry names selects the configuration, and the
    // terms are then read against that one configuration.
    const contract = configForContract(this.config.vouchers, entryContractId(entry));
    const voucher = readVoucher(contract, entry);
    // The trustline, the ceiling and the channel check read the network, so
    // the recipient check comes first. A refusal then costs no request.
    assertRecipient(recipient);
    await this.assertTrustline(contract, recipient);
    const ceiling = await this.payerCeiling(voucher.payer);
    const result = await this.withChannel((channel) =>
      new TransactionBuilder(channel.next(), {
        fee: INCLUSION_FEE_STROOPS.toString(),
        networkPassphrase: this.network,
      })
        .addOperation(
          Operation.invokeContractFunction({
            contract: contract.contractId,
            function: REDEEM_FUNCTION,
            args: redeemArgs(voucher, recipient),
            auth: [entry],
          }),
        )
        .setTimeout(TX_TIMEOUT_SECONDS)
        .build(),
      ceiling,
      { tokenIds: this.tokenIds, recipient },
    );
    return { ...result, voucher, contract };
  }

  /**
   * Refuse a recipient that cannot receive the asset of one contract.
   *
   * It raises `TrustlineError` before any fee. The token contract would refuse
   * the transfer on chain, and the simulation would name the token as the
   * contract that refused.
   */
  async assertTrustline(contract: VoucherConfig, recipient: string): Promise<void> {
    await assertTrustline(contract, recipient, this.readTrustline);
  }

  /**
   * The fee ceiling for a request from this payer, from the code that it runs.
   *
   * A failed read gives the ceiling of a key. That can refuse a large request
   * from a real wallet, and the payer can then try again. It never lets an
   * unknown contract spend the larger ceiling.
   */
  async payerCeiling(payer: string): Promise<bigint> {
    if (!StrKey.isValidContract(payer)) return payerCeilingFor(payer, null, this.config.walletWasmHash);
    let executable: xdr.ContractExecutable | null = null;
    try {
      const { entries } = await this.server.getLedgerEntries(new Contract(payer).getFootprint());
      executable = entries[0]?.val.contractData().val().instance().executable() ?? null;
    } catch {
      executable = null;
    }
    return payerCeilingFor(payer, executable, this.config.walletWasmHash);
  }

  /**
   * Submit one host function that the caller already authorized.
   *
   * A smart account deployment and a SEP-7 payment arrive this way. The party
   * that authorized the call holds no account of its own, so this service
   * supplies the source account and the fee. The caller names the ceiling of
   * its route, because a deployment and a payment cost different amounts.
   *
   * @param recipient the address that receives the funds, or `null` for a call
   *   that moves none
   */
  async invoke(
    hostFunction: xdr.HostFunction,
    auth: readonly xdr.SorobanAuthorizationEntry[],
    maxFeeStroops: bigint,
    recipient: string | null,
  ): Promise<SubmitResult> {
    return this.withChannel((channel) =>
      new TransactionBuilder(channel.next(), {
        fee: INCLUSION_FEE_STROOPS.toString(),
        networkPassphrase: this.network,
      })
        .addOperation(Operation.invokeHostFunction({ func: hostFunction, auth: [...auth] }))
        .setTimeout(TX_TIMEOUT_SECONDS)
        .build(),
      maxFeeStroops,
      { tokenIds: this.tokenIds, recipient },
    );
  }

  /** Hold one channel, and try again only where a retry cannot spend twice. */
  private async withChannel(
    build: (channel: Channel) => Transaction,
    maxFeeStroops: bigint,
    transfer: TransferContext,
  ): Promise<SubmitResult> {
    if (!(await this.hasFundedChannel())) {
      return {
        ...EMPTY,
        outcome: 'FEE_PAYER_UNDERFUNDED',
        stage: 'precheck',
        detail:
          `every channel account holds less than ${MIN_CHANNEL_BALANCE_STROOPS} stroops, ` +
          `so the service cannot pay a fee. Fund the channels and try again.`,
      };
    }
    const channel = this.pool.acquire();
    if (channel === null) {
      return {
        ...EMPTY,
        outcome: 'NO_CHANNEL_FREE',
        stage: 'precheck',
        detail:
          `all ${this.pool.size} channel accounts are in use. One channel serves ` +
          `one transaction per ledger. Try again, or add a channel.`,
      };
    }

    const started = Date.now();
    try {
      let last: SubmitResult = {
        ...EMPTY,
        outcome: 'UNKNOWN',
        stage: 'precheck',
        detail: 'no attempt ran',
      };
      for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt += 1) {
        const result = await this.attempt(channel, build, maxFeeStroops, transfer);
        last = {
          ...result,
          attempt,
          elapsedMs: Date.now() - started,
          channel: channel.address,
        };
        if (!retryable(last)) return last;
        // The network took nothing, so read the sequence number again before
        // the service builds the next attempt.
        await channel.load();
      }
      return last;
    } finally {
      this.pool.release(channel);
    }
  }

  /** One build, one simulation and one submission. */
  private async attempt(
    channel: Channel,
    build: (channel: Channel) => Transaction,
    maxFeeStroops: bigint,
    transfer: TransferContext,
  ): Promise<SubmitResult> {
    const raw = build(channel);

    // Enforcing mode: the entry travels with the transaction, so the host
    // checks the signature, the expiration ledger and the nonce during
    // simulation. A voucher that is already spent fails here and costs nothing.
    let simulation: rpc.Api.SimulateTransactionResponse;
    try {
      simulation = await this.server.simulateTransaction(raw);
    } catch (caught) {
      return this.failed('simulate', errorText(caught), null, transfer);
    }
    if (rpc.Api.isSimulationError(simulation)) {
      return this.failed('simulate', simulation.error, simulation.events, transfer);
    }

    const prepared = rpc.assembleTransaction(raw, simulation).build();
    const declaredFeeStroops = BigInt(prepared.fee);
    if (declaredFeeStroops > maxFeeStroops) {
      return {
        ...EMPTY,
        outcome: 'FEE_ABOVE_CEILING',
        stage: 'simulate',
        declaredFeeStroops: declaredFeeStroops.toString(),
        detail:
          `simulation declared ${declaredFeeStroops} stroops and the service pays ` +
          `at most ${maxFeeStroops} for this work. The call asks for more resources ` +
          `than it should need.`,
      };
    }
    prepared.sign(channel.keypair);
    return this.submit(prepared, declaredFeeStroops.toString(), transfer);
  }

  /** Send one prepared transaction, and wait for the ledger to judge it. */
  private async submit(
    prepared: Transaction,
    declaredFeeStroops: string,
    transfer: TransferContext,
  ): Promise<SubmitResult> {
    let sent: rpc.Api.SendTransactionResponse;
    try {
      sent = await this.server.sendTransaction(prepared);
    } catch (caught) {
      return { ...this.failed('send', errorText(caught), null, transfer), declaredFeeStroops };
    }
    if (sent.status === 'ERROR') {
      const resultCode = resultCodeOf(sent.errorResult);
      const detail = resultCode ?? sent.status;
      return {
        ...this.failed('send', detail, null, transfer),
        hash: sent.hash,
        resultCode,
        declaredFeeStroops,
      };
    }

    let applied: rpc.Api.GetTransactionResponse;
    try {
      applied = await this.server.pollTransaction(sent.hash, {
        attempts: POLL_ATTEMPTS,
        sleepStrategy: () => POLL_INTERVAL_MS,
      });
    } catch (caught) {
      return {
        ...EMPTY,
        outcome: 'TIMEOUT',
        stage: 'poll',
        hash: sent.hash,
        declaredFeeStroops,
        detail: errorText(caught),
      };
    }
    if (applied.status === rpc.Api.GetTransactionStatus.NOT_FOUND) {
      return {
        ...EMPTY,
        outcome: 'TIMEOUT',
        stage: 'poll',
        hash: sent.hash,
        declaredFeeStroops,
        detail: 'the transaction reached no ledger inside the poll window',
      };
    }

    const base = {
      ...EMPTY,
      stage: 'apply' as const,
      hash: sent.hash,
      ledger: applied.ledger,
      declaredFeeStroops,
      feeChargedStroops: applied.resultXdr.feeCharged().toString(),
      resultCode: resultCodeOf(applied.resultXdr),
      operationResultCode: operationResultCodeOf(applied.resultXdr),
    };
    if (applied.status === rpc.Api.GetTransactionStatus.SUCCESS) {
      return { ...base, outcome: 'SUCCESS', detail: '' };
    }
    const detail = base.resultCode ?? applied.status;
    return {
      ...base,
      ...classify(detail, applied.diagnosticEventsXdr ?? null, transfer),
      detail,
    };
  }

  /** One failure, classified, with no stage-specific field filled. */
  private failed(
    stage: Stage,
    detail: string,
    events: readonly xdr.DiagnosticEvent[] | null,
    transfer: TransferContext,
  ): SubmitResult {
    return { ...EMPTY, ...classify(detail, events, transfer), stage, detail };
  }
}
