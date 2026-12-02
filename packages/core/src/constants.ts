/**
 * Every number the voucher rules depend on, with the reason for its value.
 *
 * This file defines every value that more than one module uses. A second copy
 * of a value is how the two deadlines came apart in earlier work.
 */

/**
 * The protocol's target ledger close time, in milliseconds.
 *
 * `ledgerTargetCloseTimeMilliseconds` is an on-chain configuration setting.
 * This target does not predict each observed interval between ledgers.
 */
export const LEDGER_TARGET_CLOSE_MS = 5000;

/**
 * The measured mean ledger close time on testnet, in seconds.
 *
 * The source is `scripts/out/ledger-close/ledger-close-2026-12-01.json`: the
 * 120,936 intervals from ledger 5908183 to ledger 6029119, 2026-11-24 to
 * 2026-12-01, read from the millisecond close times of CAP-88. The mean is
 * exactly (last close - first close) / 120,936 = 604,683,650 ms / 120,936 =
 * 5000.030181 ms. The value rounds up to the microsecond, because a divisor
 * above the mean moves the estimate behind the network and not ahead of it.
 */
export const LEDGER_MEAN_CLOSE_SECONDS = 5.000031;

/**
 * Ledgers added to an offline estimate as a safety margin.
 *
 * The margin is zero. A positive margin increases the chance that a voucher
 * exceeds the contract's limit on its remaining life.
 */
export const LEDGER_ESTIMATE_MARGIN_LEDGERS = 0;

/**
 * Ledgers that an offline deadline keeps free below the contract's lifetime cap.
 *
 * At the cap, an estimate one ledger ahead of the RPC node that simulates gives
 * `TtlTooLong`. After one ledger interval offline, a slow ledger, a fast device
 * clock or a late ingestion can put the estimate one ledger ahead. A margin of
 * zero therefore fails at the cap. With two free ledgers, the two hour limit
 * also covers the ingestion delay and the lag between RPC nodes. The cost is
 * ten seconds of a 12 hour voucher, and a shorter lifetime loses nothing.
 */
export const OFFLINE_CAP_HEADROOM_LEDGERS = 2;

/**
 * The oldest ledger reading from which a device mints offline, in seconds.
 *
 * The estimate must stay at most `OFFLINE_CAP_HEADROOM_LEDGERS` ahead of the
 * latest ledger of the RPC node that simulates. These errors share that room:
 *
 * - Close times: no interval in the measurement file is below 5000 ms. The
 *   run excess of 2048 ledgers is at most 177 ms over 2048 x 5000 ms, and a
 *   shorter run has no more. That costs 177 / 5000 = 0.0354 ledger.
 * - The ingestion delay from a close to the RPC latest ledger: one poll of 18
 *   ledgers observed 394 to 1268 ms. That costs 1268 / 5000 = 0.2536 ledger.
 * - The device clock: a phone with no network keeps time from its own crystal.
 *   The largest fast drift that Guggenberger et al. (MMM 2015) measured is
 *   416.76 ppm. The rule assumes 500 ppm fast, which costs 0.7200 ledger at
 *   7200 s. A slow clock moves the estimate behind, where room is ample.
 *
 * The remainder at 7200 s is 2 - 0.0354 - 0.2536 - 0.7200 = 0.9910 ledger,
 * about 4.95 s. It covers the unmeasured lag between the RPC node that gave
 * the ledger reading and the node that simulates, and ingestion delays above
 * 1268 ms.
 */
export const OFFLINE_STALENESS_LIMIT_SECONDS = 7200;

/** The voucher lifetimes that an application offers, in ledgers. */
export const LIFETIMES = {
  '5m': 60,
  '15m': 180,
  '1h': 720,
  '12h': 8640,
} as const;

/** A lifetime name that an application can offer. */
export type LifetimeName = keyof typeof LIFETIMES;

/** The lifetime that an application selects when the payer chooses none. */
export const DEFAULT_LIFETIME_LEDGERS = LIFETIMES['15m'];

/**
 * The longest lifetime that both testnet voucher contracts accept, in ledgers.
 *
 * Each contract stores its own `max_ttl_ledgers` and refuses a longer voucher
 * with `TtlTooLong`, code 7. A configuration carries this value for its
 * contract, so that the library refuses the voucher before the payer signs it.
 * The service compares each configuration with its contract when it starts.
 */
export const DEPLOYED_MAX_TTL_LEDGERS = LIFETIMES['12h'];

/**
 * The decimal places of every asset that this library moves.
 *
 * A classic Stellar asset, the native asset included, always carries seven.
 * Both testnet voucher contracts move such an asset.
 */
export const ASSET_DECIMALS = 7;

/**
 * The largest voucher that both testnet voucher contracts accept.
 *
 * The unit is the smallest unit of the token, so the value is 100 XLM in one
 * contract and 100 USDC in the other. Each contract stores its own
 * `max_amount` and refuses a larger voucher. The refusal arrives after the
 * payer signed, so the library refuses first.
 */
export const DEPLOYED_MAX_AMOUNT = 100n * 10n ** BigInt(ASSET_DECIMALS);

/**
 * The ledgers of life that a merchant demands before it takes a voucher.
 *
 * The merchant path costs one simulation and one submission. A voucher can
 * expire between the scan and the apply. That failure looks the same to the
 * merchant as a bad voucher, so the scanner refuses the voucher early instead.
 */
export const MIN_REMAINING_LEDGERS = 6;

/**
 * The `max_time_bound` of a submitted transaction, in seconds.
 *
 * This bounds the transaction, not the voucher. It only has to outlast one
 * simulation and the network's own retry window.
 */
export const TX_TIMEOUT_SECONDS = 120;

/**
 * The credential union discriminant of CAP-71 `ADDRESS_V2` credentials.
 *
 * Discriminant 0 is the source account, 1 is the legacy `ADDRESS` arm, and 2
 * is `ADDRESS_V2`.
 */
export const CREDENTIAL_TYPE_ADDRESS_V2 = 2;

/**
 * The envelope type of the preimage that CAP-71 credentials commit to.
 *
 * Type 9 is `ENVELOPE_TYPE_SOROBAN_AUTHORIZATION`. Its payload omits the
 * address that authorizes the call, so one signature serves every address.
 * Type 10 is `ENVELOPE_TYPE_SOROBAN_AUTHORIZATION_WITH_ADDRESS`. It binds the
 * address into the signed bytes.
 */
export const AUTH_ENVELOPE_TYPE_WITH_ADDRESS = 10;

/**
 * The major version of `@stellar/stellar-sdk` that this library reads.
 *
 * Major 16 uses js-xdr 4, which exposes a decoded XDR struct attribute as a
 * method. Major 17 uses js-xdr 5, which exposes the same attribute as a plain
 * property. This code is method style throughout.
 */
export const EXPECTED_SDK_MAJOR = 16;

/**
 * The lowest minor version that decodes a protocol 30 ledger header.
 *
 * Protocol 30 added two `StellarValue` arms (CAP-88). Release 16.3 throws on
 * them, so it cannot read the latest ledger from RPC. Release 16.4 also
 * carries the whole CAP-71 surface that 16.3 introduced.
 */
export const EXPECTED_SDK_MINOR_MIN = 4;

/**
 * The first byte of a voucher payload.
 *
 * A reader that meets an unknown version stops at the first byte. The reader
 * then names the version that it found. A later payload format therefore
 * ships without a break for every reader in the field.
 */
export const PAYLOAD_VERSION = 1;

/**
 * The width of the network identifier in a voucher payload, in bytes.
 *
 * The identifier is the first bytes of the network id. The network id is the
 * SHA-256 hash of the network passphrase. The set of named Stellar networks is
 * small, so a person can enumerate four-byte identifiers and check that no two
 * collide. The identifier is a check at scan time, not a security boundary.
 * The signed preimage already carries the full network ID. A voucher
 * that reaches the wrong network therefore fails on chain, even after a
 * collision.
 */
export const NETWORK_ID_BYTES = 4;

/**
 * The whole payload prefix width, in bytes: one version byte and the network
 * identifier.
 *
 * A signed entry from a passkey account measures 792 bytes. It measures 900
 * when the browser adds an optional field to the client data that it signs. At
 * error correction level M those payloads take a symbol of version 23 and of
 * version 24. The prefix costs no extra version in either case.
 */
export const PAYLOAD_PREFIX_BYTES = 1 + NETWORK_ID_BYTES;
