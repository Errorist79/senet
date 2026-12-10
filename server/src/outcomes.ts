import { Address, xdr } from '@stellar/stellar-sdk';

/**
 * The outcome vocabulary. Every redeem returns exactly one of these values.
 *
 * A caller branches on the value and never on the text beside it.
 * `NONCE_CONSUMED` and `AUTH_EXPIRED` are the two that a merchant must tell
 * apart, because a new signature repairs the second and nothing repairs the
 * first.
 */
export const OUTCOMES = [
  'SUCCESS',
  'NONCE_CONSUMED',
  'AUTH_EXPIRED',
  'BAD_SIGNATURE',
  'PAYER_INSUFFICIENT_BALANCE',
  'RECIPIENT_NO_TRUSTLINE',
  'CONTRACT_REJECTED',
  'APPLY_FAILED',
  'BAD_SEQUENCE',
  'FEE_PAYER_UNDERFUNDED',
  'NO_CHANNEL_FREE',
  'FEE_ABOVE_CEILING',
  'TIMEOUT',
  'UNKNOWN',
] as const;

/** One outcome of a redeem. */
export type Outcome = (typeof OUTCOMES)[number];

/** Where a redeem stopped. */
export type Stage = 'precheck' | 'simulate' | 'send' | 'poll' | 'apply';

/** One typed error that the host raised, with the contract that emitted it. */
export interface HostError {
  /** The error type, such as `sceAuth` or `sceContract`. */
  readonly type: string;
  /** A code name for most types, and a number for `sceContract`. */
  readonly code: string | number | null;
  /** The contract that emitted the error, when the event names one. */
  readonly contractId: string | null;
  /** The addresses that the error event carries as its arguments. */
  readonly addresses: readonly string[];
}

/** An outcome and the values that the classifier read to reach it. */
export interface Classification {
  readonly outcome: Outcome;
  readonly contractErrorCode: string | number | null;
  readonly errorOrigin: string | null;
}

/** What the classifier knows about the transfer inside a request. */
export interface TransferContext {
  /** The token contracts that the accepted voucher contracts move. */
  readonly tokenIds: readonly string[];
  /** The address that receives the funds, or `null` for a request that moves none. */
  readonly recipient: string | null;
}

/**
 * The Stellar Asset Contract error codes that the classifier names.
 *
 * Release v30.0.1 of `rs-soroban-env` defines them in
 * `soroban-env-host/src/builtin_contracts/contract_error.rs`, lines 24 and 27.
 * The classifier names no other code of that contract. Code 11,
 * `BalanceDeauthorizedError`, is an example. The contract raises it for the
 * payer and for the recipient alike, and its event names neither. The
 * classifier therefore cannot say whose balance it is.
 */
const SAC_BALANCE_ERROR = 10;
const SAC_TRUSTLINE_MISSING_ERROR = 13;

/**
 * The messages that the asset contract writes beside `BalanceError` when the
 * spender holds too little.
 *
 * Release v30.0.1 of `rs-soroban-env` writes them in
 * `soroban-env-host/src/builtin_contracts/stellar_asset_contract/balance.rs`.
 * A passkey account keeps its balance inside the asset contract, and a short
 * balance there fails at lines 184 and 204. A classic account or trustline
 * fails at lines 476 and 621.
 */
const SHORT_BALANCE_MESSAGE =
  /balance is not sufficient to spend|resulting balance is not within the allowed range/;

/** Read a message out of a caught value of unknown type. */
export function errorText(caught: unknown): string {
  if (caught instanceof Error) return caught.message;
  if (typeof caught === 'string') return caught;
  try {
    return JSON.stringify(caught) ?? String(caught);
  } catch {
    return String(caught);
  }
}

/** The code of one typed error, which is a number only for a contract error. */
function errorCode(error: xdr.ScError): string | number | null {
  if (error.switch().name === 'sceContract') return Number(error.contractCode());
  return error.code().name;
}

/**
 * The typed errors that a set of diagnostic events carries, in the order that
 * the host raised them.
 *
 * The host escalates an error outwards, so the last entry is the outermost one
 * and it names the failure. A signature from the wrong key raises an
 * `sceContract` error inside the account contract first, and an `sceAuth`
 * error outside it. A reader that takes the first entry calls that a contract
 * rejection, which is wrong.
 */
export function hostErrors(events: readonly xdr.DiagnosticEvent[] | null): HostError[] {
  const found: HostError[] = [];
  for (const event of events ?? []) {
    try {
      const inner = event.event();
      // The SDK declares an XDR `Hash` as an opaque array, and it hands back a
      // Buffer at run time. `Buffer.isBuffer` is the narrowest check that
      // inspects the value rather than trusting the declaration.
      const contractHash = inner.contractId();
      const contractId = Buffer.isBuffer(contractHash)
        ? Address.contract(contractHash).toString()
        : null;
      const body = inner.body().v0();
      const addresses = eventAddresses(body.data());
      for (const topic of body.topics()) {
        if (topic.switch().name !== 'scvError') continue;
        const error = topic.error();
        found.push({ type: error.switch().name, code: errorCode(error), contractId, addresses });
      }
    } catch {
      // An event that does not decode carries no typed signal. The fallback on
      // the message text still runs, so this loses nothing.
    }
  }
  return found;
}

/**
 * The addresses in the data of one error event.
 *
 * The host writes the data of an error event as a list: the message, then the
 * arguments of the error. Release v30.0.1 of `rs-soroban-env` builds that list
 * in `soroban-env-host/src/events/diagnostic.rs`, lines 84 to 86. It turns a
 * list of more than one value into a vector in `src/events/internal.rs`, lines
 * 137 and 138.
 */
function eventAddresses(data: xdr.ScVal): string[] {
  const values = data.switch().name === 'scvVec' ? (data.vec() ?? []) : [data];
  return values
    .filter((value) => value.switch().name === 'scvAddress')
    .map((value) => Address.fromScAddress(value.address()).toString());
}

/**
 * The outcome of a refusal that started in a token contract.
 *
 * The asset contract raises `TrustlineMissingError` for the payer and for the
 * recipient, and it puts the account in the error event. Release v30.0.1 of
 * `rs-soroban-env` does this in
 * `soroban-env-host/src/builtin_contracts/stellar_asset_contract/balance.rs`,
 * lines 565 to 580. The classifier names the refusal only when that account is
 * the recipient. A missing trustline of the payer stays `UNKNOWN`.
 *
 * `BalanceError` is the short balance of the payer. A passkey payer meets it
 * inside the asset contract, and that path is the same for the native asset
 * and for a classic asset. Its event names no address. The contract also
 * raises it when a classic recipient would pass the limit of its trustline,
 * and the classifier does not tell the two apart. Only a recipient that
 * lowered its own limit below the default can meet that case.
 */
function tokenOutcome(origin: HostError, recipient: string | null): Outcome {
  if (origin.code === SAC_BALANCE_ERROR) return 'PAYER_INSUFFICIENT_BALANCE';
  if (
    origin.code === SAC_TRUSTLINE_MISSING_ERROR &&
    recipient !== null &&
    origin.addresses.includes(recipient)
  ) {
    return 'RECIPIENT_NO_TRUSTLINE';
  }
  return 'UNKNOWN';
}

/**
 * Read a set of typed errors into one outcome, or nothing when none matches.
 *
 * The errors come in the order that the host raised them.
 */
export function classifyHostErrors(
  errors: readonly HostError[],
  context: TransferContext,
): Classification | null {
  const outermost = errors[errors.length - 1];
  const origin = errors[0];
  if (outermost === undefined || origin === undefined) return null;

  if (outermost.type === 'sceAuth') {
    if (outermost.code === 'scecExistingValue') return classification('NONCE_CONSUMED');
    if (outermost.code === 'scecInvalidInput') return classification('AUTH_EXPIRED');
    if (outermost.code === 'scecInvalidAction') return classification('BAD_SIGNATURE');
  }
  if (outermost.type === 'sceContract') {
    // A contract error code means nothing on its own, because the number
    // belongs to whichever contract produced it. The voucher contract re-raises
    // the code that the token contract produced, so the outermost entry cannot
    // say whose code it is. The first entry names the contract that refused.
    const fromToken = origin.contractId !== null && context.tokenIds.includes(origin.contractId);
    const outcome: Outcome = fromToken
      ? tokenOutcome(origin, context.recipient)
      : 'CONTRACT_REJECTED';
    return { outcome, contractErrorCode: outermost.code, errorOrigin: origin.contractId };
  }
  return null;
}

/** An outcome with no contract error beside it. */
function classification(outcome: Outcome): Classification {
  return { outcome, contractErrorCode: null, errorOrigin: null };
}

/**
 * Map one failure to one outcome.
 *
 * The typed host error is the primary signal. The message text is a fallback
 * for the stages that carry no events, such as a rejection at submission.
 */
export function classify(
  text: string,
  events: readonly xdr.DiagnosticEvent[] | null,
  context: TransferContext,
): Classification {
  const typed = classifyHostErrors(hostErrors(events), context);
  if (typed !== null) return typed;

  const head = text.split('\n', 1)[0] ?? '';
  const hostError = head.match(/Error\((\w+), ([^)]+)\)/);
  if (hostError !== null) {
    const kind = hostError[1];
    const code = hostError[2] ?? '';
    if (kind === 'Auth') {
      if (code === 'ExistingValue') return classification('NONCE_CONSUMED');
      if (code === 'InvalidInput' && /signature has expired/.test(text)) {
        return classification('AUTH_EXPIRED');
      }
      if (code === 'InvalidAction') return classification('BAD_SIGNATURE');
    }
    if (kind === 'Contract') {
      const contractErrorCode = Number(code.replace('#', ''));
      const outcome: Outcome = SHORT_BALANCE_MESSAGE.test(text)
        ? 'PAYER_INSUFFICIENT_BALANCE'
        : 'CONTRACT_REJECTED';
      return { outcome, contractErrorCode, errorOrigin: null };
    }
  }
  if (/txBAD_SEQ|txBadSeq|bad sequence/i.test(text)) return classification('BAD_SEQUENCE');
  if (/txINSUFFICIENT_BALANCE|txInsufficientBalance/i.test(text)) {
    return classification('FEE_PAYER_UNDERFUNDED');
  }
  if (/txFAILED|txFailed/.test(text)) return classification('APPLY_FAILED');
  if (/TRY_AGAIN_LATER|tryAgainLater|NOT_FOUND|notFound|timeout|timed out/i.test(text)) {
    return classification('TIMEOUT');
  }
  return classification('UNKNOWN');
}
