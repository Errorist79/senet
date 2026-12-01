import { Keypair, Networks } from '@stellar/stellar-sdk';
import { formatAmount, parseAmount } from './amount.js';
import { XLM_CODE } from './config.js';
import type { VoucherConfig } from './config.js';
import { UnknownAssetError, UriFormatError } from './errors.js';

/**
 * SEP-7 `web+stellar:` request URIs: build, sign, verify and parse.
 *
 * A signature proves which domain produced the request. A wallet reads
 * `origin_domain`, fetches that domain's Stellar information file, takes
 * `URI_REQUEST_SIGNING_KEY`, and verifies the signature over the request.
 * https://github.com/stellar/stellar-protocol/blob/master/ecosystem/sep-0007.md
 */

/** Where the Stellar information file sits, relative to the domain root. */
export const STELLAR_TOML_PATH = '/.well-known/stellar.toml';

/** The URI scheme that SEP-7 registers. */
export const SEP7_SCHEME = 'web+stellar:';

/** The operation that asks a wallet to pay. */
const PAY_OPERATION = 'pay';

/** The prefix that SEP-7 puts in front of a request before it signs it. */
const SEP7_SIGNING_PREFIX = 'stellar.sep.7 - URI Scheme';

/** The query parameter that carries the signature. It is always last. */
const SIGNATURE_PARAM = 'signature';

/** The query parameter that names the network that a request is for. */
const NETWORK_PARAM = 'network_passphrase';

/** The query parameters of a `pay` request that the typed reader reads. */
const DESTINATION_PARAM = 'destination';
const AMOUNT_PARAM = 'amount';
const ASSET_CODE_PARAM = 'asset_code';
const ASSET_ISSUER_PARAM = 'asset_issuer';

/**
 * The `pay` parameters that a voucher payment cannot obey.
 *
 * SEP-7 asks the wallet to put `memo` of type `memo_type` on the transaction,
 * and to send the signed transaction to `callback` instead of the network. The
 * voucher contract moves funds with no memo, and the service submits the
 * transaction itself. A reader that dropped these parameters would pay a
 * request in a way that the payee did not ask for.
 */
const UNSUPPORTED_PAY_PARAMS = ['memo', 'memo_type', 'callback'] as const;

/** The refusal of a `pay` request without a destination. */
const NO_DESTINATION = 'a pay request needs a destination';

/** The width of the zero padding in a SEP-7 signature payload, in bytes. */
const SIGNING_PAD_BYTES = 36;

/** The value of the last padding byte, which SEP-7 fixes at 4. */
const SIGNING_PAD_MARKER = 4;

/** The fields of a `pay` request. A request needs a destination and a network. */
export interface PayUriFields {
  readonly destination: string;
  /**
   * The passphrase of the network that the payment is for.
   *
   * SEP-7 makes this field optional, and a wallet reads a request without it
   * as a request for the public network. A testnet request that left it out
   * would ask a wallet to move real funds. The builder therefore requires it.
   */
  readonly networkPassphrase: string;
  readonly amount?: string | undefined;
  readonly assetCode?: string | undefined;
  readonly assetIssuer?: string | undefined;
  readonly memo?: string | undefined;
  readonly memoType?: string | undefined;
  readonly msg?: string | undefined;
  readonly originDomain?: string | undefined;
}

/** What a payee asks for, in one accepted asset. */
export interface PayRequestFields {
  readonly destination: string;
  /** The configuration of the asset that the destination receives. */
  readonly asset: VoucherConfig;
  /** The amount in the smallest unit of the asset. */
  readonly amount: bigint;
  readonly msg?: string | undefined;
  readonly originDomain?: string | undefined;
}

/** A `pay` request for one accepted asset, as a reader reads it. */
export interface PayRequest {
  readonly destination: string;
  /** The configuration whose asset contract moves the funds. */
  readonly asset: VoucherConfig;
  /** The amount in the smallest unit of the asset, or `null` when the payer chooses it. */
  readonly amount: bigint | null;
}

/** A request split into the text that a signature covers and the signature. */
export interface SignedParts {
  readonly signed: string;
  readonly signature: string;
}

/** What a request carries, read back. */
export interface ParsedUri {
  readonly operation: string;
  readonly fields: Readonly<Record<string, string>>;
}

/**
 * The result of a verification.
 *
 * A wallet must tell a person which of the failures happened, so this reports
 * a reason rather than a boolean.
 */
export type UriVerification =
  | { readonly verified: true; readonly signedText: string }
  | { readonly verified: false; readonly reason: string };

/**
 * The bytes that a SEP-7 signature covers.
 *
 * The payload is 35 zero bytes, then the byte 4, then the prefix joined to the
 * request with no separator. `uri` must already carry `origin_domain`, and it
 * must not carry a signature.
 */
function signaturePayload(uri: string): Buffer {
  const padding = Buffer.alloc(SIGNING_PAD_BYTES);
  padding[SIGNING_PAD_BYTES - 1] = SIGNING_PAD_MARKER;
  return Buffer.concat([padding, Buffer.from(`${SEP7_SIGNING_PREFIX}${uri}`, 'utf8')]);
}

/**
 * Build an unsigned `pay` request.
 *
 * Every value goes through `URLSearchParams`, so a caller passes plain text
 * and escapes nothing itself.
 */
export function buildPayUri(fields: PayUriFields): string {
  if (fields.destination === '') {
    throw new UriFormatError(NO_DESTINATION);
  }
  // A caller in plain JavaScript can leave the field out, and the type checker
  // never sees that caller. The check therefore runs at run time too.
  if (!fields.networkPassphrase) {
    throw new UriFormatError('a pay request needs the passphrase of its network');
  }
  const params = new URLSearchParams();
  params.set(DESTINATION_PARAM, fields.destination);
  // The order follows the parameter list of SEP-7. The network comes before
  // the origin domain, so the signature covers it like every other field.
  const optional: readonly [string, string | undefined][] = [
    [AMOUNT_PARAM, fields.amount],
    [ASSET_CODE_PARAM, fields.assetCode],
    [ASSET_ISSUER_PARAM, fields.assetIssuer],
    ['memo', fields.memo],
    ['memo_type', fields.memoType],
    ['msg', fields.msg],
    [NETWORK_PARAM, fields.networkPassphrase],
    ['origin_domain', fields.originDomain],
  ];
  for (const [name, value] of optional) {
    if (value !== undefined && value !== '') params.set(name, value);
  }
  return `${SEP7_SCHEME}${PAY_OPERATION}?${params.toString()}`;
}

/** Refuse a `pay` amount of zero, which asks for no payment. */
function aboveZero(amount: bigint): bigint {
  if (amount <= 0n) {
    throw new UriFormatError(
      `a pay request asks for an amount above zero, and this one asks for ${amount}`,
    );
  }
  return amount;
}

/**
 * Build an unsigned `pay` request for one accepted asset.
 *
 * SEP-7 reads a request without an asset as a request for XLM. The native
 * asset therefore adds no asset parameters. A classic asset adds its code and
 * its issuer, because the code alone does not identify an asset. The request
 * names the network of the asset.
 */
export function buildPayRequest(fields: PayRequestFields): string {
  const { asset } = fields;
  return buildPayUri({
    destination: fields.destination,
    networkPassphrase: asset.network,
    amount: formatAmount(aboveZero(fields.amount)),
    assetCode: asset.assetIssuer === null ? undefined : asset.assetCode,
    assetIssuer: asset.assetIssuer ?? undefined,
    msg: fields.msg,
    originDomain: fields.originDomain,
  });
}

/**
 * Sign a request, and append the signature as the last parameter.
 *
 * SEP-7 puts the signature last so that a wallet recovers the signed text by
 * cutting the request at the signature parameter.
 */
export function signUri(uri: string, signerSecret: string): string {
  if (uri.includes(`&${SIGNATURE_PARAM}=`)) {
    throw new UriFormatError('the request already carries a signature');
  }
  const signature = Keypair.fromSecret(signerSecret).sign(signaturePayload(uri));
  return `${uri}&${SIGNATURE_PARAM}=${encodeURIComponent(signature.toString('base64'))}`;
}

/** Split a signed request, or report nothing when it carries no signature. */
export function splitSignature(uri: string): SignedParts | null {
  const marker = `&${SIGNATURE_PARAM}=`;
  const at = uri.indexOf(marker);
  if (at === -1) return null;
  return {
    signed: uri.slice(0, at),
    signature: decodeURIComponent(uri.slice(at + marker.length)),
  };
}

/** Read the operation and the parameters out of a request. */
export function parseUri(uri: string): ParsedUri {
  if (!uri.startsWith(SEP7_SCHEME)) {
    throw new UriFormatError(`the request does not use the ${SEP7_SCHEME} scheme`);
  }
  const rest = uri.slice(SEP7_SCHEME.length);
  const mark = rest.indexOf('?');
  const operation = mark === -1 ? rest : rest.slice(0, mark);
  const params = new URLSearchParams(mark === -1 ? '' : rest.slice(mark + 1));
  const fields: Record<string, string> = {};
  for (const [name, value] of params) fields[name] = value;
  return { operation, fields };
}

/**
 * The value of one parameter, or `null` when the request leaves it out.
 *
 * The builder writes no empty parameter, so the reader reads an empty one as
 * one that the request leaves out.
 */
function present(request: ParsedUri, name: string): string | null {
  const value = request.fields[name];
  return value === undefined || value === '' ? null : value;
}

/**
 * Read a `pay` request for one accepted asset.
 *
 * The asset of the request selects the configuration, and with it the asset
 * contract that moves the funds. SEP-7 reads a request without an asset code
 * as a request for XLM. The reader refuses a code and an issuer that no
 * configuration on the network of the request holds. That includes the known
 * code with another issuer. It also refuses a request with `memo`,
 * `memo_type` or `callback`. This judges no signature.
 */
export function readPayRequest(configs: readonly VoucherConfig[], uri: string): PayRequest {
  const request = parseUri(uri);
  if (request.operation !== PAY_OPERATION) {
    throw new UriFormatError(
      `the request asks for the ${request.operation} operation, and this reader reads only ${PAY_OPERATION}`,
    );
  }
  const destination = present(request, DESTINATION_PARAM);
  if (destination === null) throw new UriFormatError(NO_DESTINATION);
  for (const name of UNSUPPORTED_PAY_PARAMS) {
    if (present(request, name) !== null) {
      throw new UriFormatError(
        `the request carries the ${name} parameter, and a voucher payment cannot do what it asks`,
      );
    }
  }
  const asked = {
    assetCode: present(request, ASSET_CODE_PARAM) ?? XLM_CODE,
    assetIssuer: present(request, ASSET_ISSUER_PARAM),
  };
  const network = requestNetwork(request);
  const asset = configs.find(
    (config) =>
      config.network === network &&
      config.assetCode === asked.assetCode &&
      config.assetIssuer === asked.assetIssuer,
  );
  if (asset === undefined) throw new UnknownAssetError(asked, network, configs);
  const amount = present(request, AMOUNT_PARAM);
  return { destination, asset, amount: amount === null ? null : aboveZero(parseAmount(amount)) };
}

/**
 * The network that a request is for.
 *
 * SEP-7 says that a request needs `network_passphrase` only for a network
 * other than the public one. A request without it is therefore for the public
 * network. A reader that compares this value with its own network refuses such
 * a request, unless the reader runs on the public network.
 */
export function requestNetwork(request: ParsedUri): string {
  return request.fields[NETWORK_PARAM] ?? Networks.PUBLIC;
}

/** Verify a signed request against a domain's request signing key. */
export function verifyUri(uri: string, signingKeyPublic: string | null): UriVerification {
  const parts = splitSignature(uri);
  if (parts === null) {
    return { verified: false, reason: 'the request carries no signature' };
  }
  if (signingKeyPublic === null || signingKeyPublic === '') {
    return { verified: false, reason: 'the domain publishes no request signing key' };
  }
  let matches = false;
  try {
    matches = Keypair.fromPublicKey(signingKeyPublic).verify(
      signaturePayload(parts.signed),
      Buffer.from(parts.signature, 'base64'),
    );
  } catch {
    return { verified: false, reason: 'the signing key is not a valid public key' };
  }
  return matches
    ? { verified: true, signedText: parts.signed }
    : { verified: false, reason: 'the signature does not match the request' };
}

/**
 * Read the request signing key out of a Stellar information file.
 *
 * This reads one known key from a small file that a domain publishes about
 * itself. A whole file parser would be a dependency for one line, so the
 * reader is deliberately narrow: it matches the key at the start of a line,
 * outside any table, under either quoting style.
 */
export function readUriSigningKey(tomlText: string): string | null {
  const found = tomlText.match(/^\s*URI_REQUEST_SIGNING_KEY\s*=\s*["']([A-Z0-9]+)["']/m);
  return found?.[1] ?? null;
}
