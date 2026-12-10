/**
 * The failure vocabulary of this library.
 *
 * A consumer branches on a class, never on a message. Each class carries the
 * values that produced the failure, so a caller can report the failure without
 * parsing text.
 */

/**
 * The base class of every error this library raises.
 *
 * Each class states its own name rather than taking it from the constructor.
 * A bundler renames a class. A name read from the constructor therefore turns
 * into a short meaningless one in a built application. The vocabulary that a
 * consumer branches on then stops existing where it matters most.
 */
export class VoucherError extends Error {
  constructor(name: string, message: string) {
    super(message);
    this.name = name;
  }
}

/** The bytes or the entry do not hold a voucher of the expected shape. */
export class VoucherFormatError extends VoucherError {
  constructor(message: string) {
    super('VoucherFormatError', message);
  }
}

/** The payload starts with a version byte this reader does not know. */
export class PayloadVersionError extends VoucherError {
  constructor(
    readonly found: number,
    readonly expected: number,
  ) {
    super(
      'PayloadVersionError',
      `the payload declares version ${found} and this reader accepts version ` +
        `${expected}. Update the reader, or ask the payer for a version ` +
        `${expected} voucher.`,
    );
  }
}

/** The payload names a network other than the configured one. */
export class NetworkMismatchError extends VoucherError {
  constructor(
    readonly found: string,
    readonly expected: string,
    readonly expectedNetwork: string,
  ) {
    super(
      'NetworkMismatchError',
      `the payload names network ${found} and this reader is configured for ` +
        `${expected} (${expectedNetwork}). The voucher belongs to another network.`,
    );
  }
}

/**
 * The entry authorizes a voucher contract that the reader does not accept.
 *
 * The contract address inside the signed entry selects the asset. A reader
 * that accepted any contract would take a code for a contract that moves
 * another asset, or nothing. The refusal comes before any network request.
 */
export class UnknownContractError extends VoucherError {
  constructor(
    readonly contractId: string,
    readonly accepted: readonly string[],
  ) {
    super(
      'UnknownContractError',
      `the voucher is for contract ${contractId}, and this reader accepts only ` +
        `${accepted.join(', ')}. Do not accept this code.`,
    );
  }
}

/**
 * The entry does not carry CAP-71 address-bound credentials.
 *
 * A legacy `ADDRESS` credential signs a preimage that does not name the
 * address which authorizes the call. One signature then serves every address.
 * This error stops a voucher that falls back to the legacy arm.
 */
export class CredentialTypeError extends VoucherError {
  constructor(
    readonly discriminant: number,
    readonly envelopeType: number,
    readonly expectedDiscriminant: number,
    readonly expectedEnvelopeType: number,
  ) {
    super(
      'CredentialTypeError',
      `the entry carries credential discriminant ${discriminant} and envelope ` +
        `type ${envelopeType}, and CAP-71 address binding needs discriminant ` +
        `${expectedDiscriminant} with envelope type ${expectedEnvelopeType}. ` +
        `A signature that is not address bound is replayable across addresses.`,
    );
  }
}

/**
 * The contract argument `expire_at` and the host field
 * `signature_expiration_ledger` hold different numbers.
 *
 * Both fields bound the voucher and the effective lifetime is the smaller of
 * the two. The contract cannot read the host field, so the contract cannot
 * catch the divergence. This error is where it is caught.
 */
export class DeadlineMismatchError extends VoucherError {
  constructor(
    readonly signatureExpirationLedger: number,
    readonly expireAt: number,
  ) {
    super(
      'DeadlineMismatchError',
      `signature_expiration_ledger is ${signatureExpirationLedger} and expire_at ` +
        `is ${expireAt}. The voucher would live ` +
        `${Math.min(signatureExpirationLedger, expireAt)} ledgers, not the number ` +
        `the payer chose. Both fields must come from one computed value.`,
    );
  }
}

/**
 * The requested lifetime falls outside the window the contract accepts, or
 * outside the narrower window of an offline mint.
 */
export class ExpiryWindowError extends VoucherError {
  constructor(
    readonly lifetimeLedgers: number,
    readonly maxLifetimeLedgers: number,
  ) {
    super(
      'ExpiryWindowError',
      `the voucher asks for ${lifetimeLedgers} ledgers of lifetime and the ` +
        `window is 1 to ${maxLifetimeLedgers}. Outside that window, the contract ` +
        `can refuse the redeem after the payer signed it.`,
    );
  }
}

/** The amount falls outside the window that the contract accepts. */
export class AmountWindowError extends VoucherError {
  constructor(
    readonly amount: bigint,
    readonly maxAmount: bigint,
  ) {
    super(
      'AmountWindowError',
      `the voucher carries ${amount} of the token's smallest unit and the ` +
        `contract accepts 1 to ${maxAmount}. The contract would refuse the ` +
        `redeem after the payer signed it.`,
    );
  }
}

/** A text is not a decimal amount that the ledger can count. */
export class AmountFormatError extends VoucherError {
  constructor(
    readonly text: string,
    readonly decimals: number,
  ) {
    super(
      'AmountFormatError',
      `${text} is not an amount. Write digits, with at most ${decimals} ` +
        `decimal places and no sign.`,
    );
  }
}

/**
 * The voucher has too little life left to take.
 *
 * This is not the same failure as an expired voucher. The voucher is still
 * good, and it will not be good for long enough to survive the simulation and
 * the submission that a redemption needs.
 */
export class RemainingLifeError extends VoucherError {
  constructor(
    readonly remaining: number,
    readonly required: number,
  ) {
    super(
      'RemainingLifeError',
      `the voucher has ${remaining} ledgers of life left and a payment needs ` +
        `${required}. It would expire between the scan and the payment, which ` +
        `looks the same as a bad voucher. Ask the payer for a new one.`,
    );
  }
}

/**
 * The ledger reading is too old for an offline mint, or the device clock moved
 * back after the device read the ledger.
 *
 * The device counts the current ledger forward from its last reading. Past the
 * limit, that count can run further ahead of the network than the contract
 * accepts. A negative age means that the real age is not known.
 */
export class StaleLedgerError extends VoucherError {
  constructor(
    readonly elapsedSeconds: number,
    readonly limitSeconds: number,
  ) {
    super(
      'StaleLedgerError',
      `the device clock says that the ledger reading is ${elapsedSeconds} ` +
        `seconds old, and an offline voucher needs an age from 0 to ` +
        `${limitSeconds} seconds. Read the ledger again with a network.`,
    );
  }
}

/**
 * The address that receives the funds is not an account or a contract.
 *
 * The contract declares the recipient as a plain `Address`, and the token
 * contract stores a balance under a plain address. The host refuses a muxed
 * address in both places. Protocol 30 (CAP-84) added the muxed contract
 * address, which starts with `W`. A refusal after the simulation reads like a
 * bad voucher, so the library refuses first.
 */
export class RecipientAddressError extends VoucherError {
  constructor(
    readonly address: string,
    readonly kind: string,
  ) {
    super(
      'RecipientAddressError',
      `the funds would go to ${kind}. A payment goes only to an account ` +
        `address (G) or a contract address (C). The address is ${address}.`,
    );
  }
}

/** A SEP-7 request does not hold the shape that the standard names. */
export class UriFormatError extends VoucherError {
  constructor(message: string) {
    super('UriFormatError', message);
  }
}

/** An asset as a code and an issuer. The native asset has no issuer. */
export interface AssetName {
  readonly assetCode: string;
  readonly assetIssuer: string | null;
}

/** How a sentence names one asset. */
export function assetLabel(asset: AssetName): string {
  return asset.assetIssuer === null
    ? asset.assetCode
    : `${asset.assetCode} issued by ${asset.assetIssuer}`;
}

/**
 * A SEP-7 request asks for an asset that the reader does not accept.
 *
 * An asset is a code and an issuer together, on one network. Any account can
 * issue an asset under a known code. A request with the known code and another
 * issuer therefore asks for another asset, and the reader refuses it before
 * anybody signs.
 */
export class UnknownAssetError extends VoucherError {
  constructor(
    readonly asked: AssetName,
    readonly network: string,
    readonly accepted: readonly AssetName[],
  ) {
    super(
      'UnknownAssetError',
      `the request asks for ${assetLabel(asked)} on the network "${network}". ` +
        `This reader accepts only ${accepted.map(assetLabel).join(', ')}. ` +
        `Do not pay this request.`,
    );
  }
}

/** The installed `@stellar/stellar-sdk` is not the version this code reads. */
export class SdkVersionError extends VoucherError {
  constructor(
    readonly found: string,
    readonly expectedMajor: number,
    readonly expectedMinorMin: number,
  ) {
    super(
      'SdkVersionError',
      `@stellar/stellar-sdk ${found} is installed and this code needs ` +
        `${expectedMajor}.${expectedMinorMin} or a later ${expectedMajor}.x. ` +
        `Major ${expectedMajor + 1} changes XDR attribute access from a method ` +
        `to a property, and a minor below ${expectedMinorMin} cannot decode a ` +
        `protocol 30 ledger header.`,
    );
  }
}

/**
 * The name of every error this library raises.
 *
 * A consumer reads this list to know what it must handle. A build reads it to
 * check that the names survived. A bundler renames a class, so the name that a
 * built application shows can differ from the name here. Looking in the
 * artifact for these strings is the only way to know.
 */
export const VOUCHER_ERROR_NAMES = [
  'VoucherFormatError',
  'PayloadVersionError',
  'NetworkMismatchError',
  'UnknownContractError',
  'CredentialTypeError',
  'DeadlineMismatchError',
  'ExpiryWindowError',
  'AmountWindowError',
  'AmountFormatError',
  'RemainingLifeError',
  'StaleLedgerError',
  'RecipientAddressError',
  'UriFormatError',
  'UnknownAssetError',
  'SdkVersionError',
] as const;
