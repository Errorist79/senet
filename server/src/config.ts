import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { Asset, Networks } from '@stellar/stellar-sdk';
import {
  TESTNET_USDC_CONFIG,
  TESTNET_USDC_ISSUER,
  TESTNET_XLM_CONFIG,
  USDC_CODE,
  nativeTokenId,
} from 'senet-voucher';
import type { VoucherConfig } from 'senet-voucher';

/** The Soroban RPC that the service reads and submits through. */
export const TESTNET_RPC_URL = 'https://soroban-testnet.stellar.org';

/** Horizon, which serves the balance of a classic account. */
export const TESTNET_HORIZON_URL = 'https://horizon-testnet.stellar.org';

/** The service that creates and funds a testnet account. */
export const TESTNET_FRIENDBOT_URL = 'https://friendbot.stellar.org';

/**
 * The smart account code that a new passkey account runs.
 *
 * This is the canonical wallet code of passkey-kit 0.20.1, first published
 * with 0.17.0. Its constructor requires a passkey proof for this address on
 * this network. A passkey binds to the code that created its account, so a
 * change here strands every account that people already created.
 * https://github.com/stellar/passkey-kit/blob/v0.20.1/docs/deployments-2026-09-01.md
 */
export const TESTNET_WALLET_WASM_HASH =
  '97ce047884106b1c6c3bb40b8973cc48db1c4dad95c9e20462bf2c701daa764e';

/**
 * The name that this deployment serves under.
 *
 * The application names no relying party, because the browser derives one from
 * the origin that served the page. This constant is the expectation that a
 * release declares, and a check compares it against the origin.
 *
 * No environment variable overrides it, on purpose. A declaration works as a
 * check only while it stays inconvenient to change. A service that demanded
 * the value would receive the new name from the operator who moves it. The
 * check would then compare that value against itself, and the move would pass
 * unrecorded. Moving the name is a commit, and this is the line that changes.
 */
export const RP_ID = 'senet.hoodrun.io';

/** Everything that the service needs to run. */
export interface ServerConfig {
  /**
   * The voucher contracts that the service accepts, XLM first and USDC second.
   *
   * The contract inside a signed entry selects one of them. The service never
   * reads the asset from a request.
   */
  readonly vouchers: readonly VoucherConfig[];
  readonly rpcUrl: string;
  readonly horizonUrl: string;
  readonly friendbotUrl: string;
  /** The smart account code that a new passkey account runs. */
  readonly walletWasmHash: string;
  /** The domain that a passkey binds to. */
  readonly rpId: string;
  /** One funded secret key per channel account. */
  readonly channelSecrets: readonly string[];
  /**
   * Where the listener keeps its position.
   *
   * Both processes read this from one place. The listener writes the file and
   * the status route reads it. A second definition of the path would let the
   * two disagree about which file is the truth.
   */
  readonly listenerStatePath: string;
  /**
   * Where the service keeps the redemptions that a merchant screen reads.
   *
   * A file rather than memory. A restart would otherwise lose a confirmation,
   * and nothing would refill it, because the listener re-delivers only what a
   * receiver never accepted.
   */
  readonly redemptionStorePath: string;
  /**
   * Signs the payee-presented payment requests that this domain produces.
   *
   * The public key of this secret must be the one that the domain publishes.
   * A wallet checks a signature against the published key. A service that
   * holds another key produces requests that fail in a wallet, and that fail
   * nowhere else.
   */
  readonly sep7SigningSecret: string;
}

/**
 * Read a `.env` file into the process environment.
 *
 * The keys stay on the host and they never enter the repository. `ENV_FILE`
 * names the file when the working directory is not the one that holds it. A
 * missing file is not a failure, because a deployment may set the variables
 * another way.
 */
export function loadEnvFile(path?: string): void {
  const file = path ?? process.env['ENV_FILE'] ?? resolve(process.cwd(), '.env');
  if (existsSync(file)) process.loadEnvFile(file);
}

/** Read a variable that the service cannot run without. */
function required(name: string): string {
  const value = process.env[name];
  if (value === undefined || value === '') {
    throw new Error(`${name} is not set, and the service cannot start without it`);
  }
  return value;
}

/** Read a variable that carries a default. */
function optional(name: string, fallback: string): string {
  const value = process.env[name];
  return value === undefined || value === '' ? fallback : value;
}

/**
 * Build the configuration from the environment.
 *
 * The channel secrets are the one value with no default. A service with no
 * channel account cannot pay a fee, so it refuses to start rather than fail on
 * the first request.
 */
export function readConfig(): ServerConfig {
  const network = optional('NETWORK_PASSPHRASE', Networks.TESTNET);
  const channelSecrets = required('FEEPAYER_CHANNELS')
    .split(',')
    .map((secret) => secret.trim())
    .filter((secret) => secret !== '');
  if (channelSecrets.length === 0) {
    throw new Error('FEEPAYER_CHANNELS is empty, and the service cannot pay any fee');
  }
  if (new Set(channelSecrets).size !== channelSecrets.length) {
    throw new Error(
      'FEEPAYER_CHANNELS names one key twice. Two channels that share a key ' +
        'share a sequence number, and every second transaction fails.',
    );
  }
  // The token addresses follow from the asset and the network. No variable can
  // then name a token that disagrees with the asset that a screen shows.
  const vouchers: readonly VoucherConfig[] = [
    {
      ...TESTNET_XLM_CONFIG,
      network,
      contractId: optional('XLM_CONTRACT_ID', TESTNET_XLM_CONFIG.contractId),
      tokenId: nativeTokenId(network),
    },
    {
      ...TESTNET_USDC_CONFIG,
      network,
      contractId: optional('USDC_CONTRACT_ID', TESTNET_USDC_CONFIG.contractId),
      tokenId: new Asset(USDC_CODE, TESTNET_USDC_ISSUER).contractId(network),
    },
  ];
  // One contract under two assets would move one token and show another. The
  // service selects a configuration by its contract, so it would also select
  // the first one for both.
  if (new Set(vouchers.map((voucher) => voucher.contractId)).size !== vouchers.length) {
    throw new Error('XLM_CONTRACT_ID and USDC_CONTRACT_ID name one contract');
  }
  return {
    vouchers,
    rpcUrl: optional('RPC_URL', TESTNET_RPC_URL),
    horizonUrl: optional('HORIZON_URL', TESTNET_HORIZON_URL),
    friendbotUrl: optional('FRIENDBOT_URL', TESTNET_FRIENDBOT_URL),
    walletWasmHash: optional('WALLET_WASM_HASH', TESTNET_WALLET_WASM_HASH),
    rpId: RP_ID,
    channelSecrets,
    listenerStatePath: optional('LISTENER_STATE_FILE', './listener.json'),
    redemptionStorePath: optional('REDEMPTION_STORE_FILE', './redemptions.json'),
    sep7SigningSecret: required('SEP7_SIGNING_SECRET'),
  };
}

/** What the listener needs, which the API service does not. */
export interface ListenerConfig {
  /** Where one redemption message goes. */
  readonly webhookUrl: string;
  /**
   * The ledger that a first start reads from, when no position exists.
   *
   * Nothing means the latest ledger at that moment. Such a listener reports
   * what happens next. It does not replay a week of history to a receiver
   * that already saw it.
   */
  readonly startLedger: number | null;
}

/** Read what the listener needs. */
export function readListenerConfig(): ListenerConfig {
  const startLedger = optional('LISTENER_START_LEDGER', '');
  const parsed = startLedger === '' ? null : Number(startLedger);
  if (parsed !== null && !Number.isSafeInteger(parsed)) {
    throw new Error(`LISTENER_START_LEDGER is ${startLedger}, which is not a ledger number`);
  }
  return {
    webhookUrl: required('WEBHOOK_URL'),
    startLedger: parsed,
  };
}

/**
 * Whether a URL names this machine.
 *
 * The SDK refuses a plain HTTP endpoint unless a caller allows it, which is
 * the right default: a URL that crosses a network and carries no encryption
 * exposes everything on it. A URL that never leaves the machine crosses no
 * network, so the rule protects nothing there, and a developer with a local
 * RPC needs it.
 *
 * The test is the host and not the scheme, so a plain HTTP address anywhere
 * else is still refused.
 */
export function isLoopbackUrl(url: string): boolean {
  try {
    const host = new URL(url).hostname;
    return host === 'localhost' || host === '127.0.0.1' || host === '::1' || host === '[::1]';
  } catch {
    return false;
  }
}
