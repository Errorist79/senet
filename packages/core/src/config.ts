import { Asset, Networks, hash } from '@stellar/stellar-sdk';
import { DEPLOYED_MAX_AMOUNT, DEPLOYED_MAX_TTL_LEDGERS, NETWORK_ID_BYTES } from './constants.js';
import { UnknownContractError } from './errors.js';

/**
 * One voucher contract and the asset that it moves.
 *
 * These are values, and not constants inside functions. A later network, a
 * redeployed contract or another asset therefore needs no change to this
 * library. Every field must carry a value. A configuration with a missing
 * field lets a caller build a voucher against one contract, and read it
 * against another.
 */
export interface VoucherConfig {
  /** The network passphrase, whose hash the signed preimage carries. */
  readonly network: string;
  /** The voucher contract that holds the `redeem` function. */
  readonly contractId: string;
  /** The token contract that moves the funds. */
  readonly tokenId: string;
  /** The asset code that a screen shows beside an amount. */
  readonly assetCode: string;
  /** The issuer of a classic asset, or `null` for the native asset. */
  readonly assetIssuer: string | null;
  /** The largest voucher that the contract accepts, in the token's smallest unit. */
  readonly maxAmount: bigint;
  /** The longest voucher lifetime that the contract accepts, in ledgers. */
  readonly maxTtlLedgers: number;
}

/**
 * The network id, which is the SHA-256 hash of the network passphrase.
 *
 * The protocol puts this same value in a transaction signature preimage. The
 * pinned SDK computes the hash, so the call is synchronous. It needs no Web
 * Crypto and no Node module.
 */
export function networkId(network: string): Uint8Array {
  return new Uint8Array(hash(Buffer.from(network, 'utf8')));
}

/**
 * The network identifier that a voucher payload carries, as lower-case hex.
 *
 * It is the first `NETWORK_ID_BYTES` of the network id. A reader compares
 * this value, and it refuses a wrong-network voucher at scan time.
 */
export function networkTag(network: string): string {
  return Buffer.from(networkId(network).subarray(0, NETWORK_ID_BYTES)).toString('hex');
}

/**
 * The native asset's Stellar Asset Contract on one network.
 *
 * The serialized asset and the network passphrase determine the address. It is
 * therefore correct on every network, and nobody writes it down.
 */
export function nativeTokenId(network: string): string {
  return Asset.native().contractId(network);
}

/**
 * The voucher contract for XLM on testnet.
 *
 * A redeploy replaces this value, and it is the one place that holds it.
 */
export const TESTNET_XLM_CONTRACT_ID =
  'CADGZVNCAFRHJ44P33RODTVXGXCX5EMVCYFHYFMGWNFYVILC556XGWBY';

/**
 * The voucher contract for USDC on testnet.
 *
 * It runs the same Wasm as the XLM contract. Its initializer named the USDC
 * asset contract as its token.
 */
export const TESTNET_USDC_CONTRACT_ID =
  'CA4DG62YVXYBUMBVGX4D3VTDHLEIPXWA4TLWYKLOVWGTBGO53NPEMLXE';

/**
 * The issuer of testnet USDC, as Circle's list of USDC addresses names it.
 *
 * https://developers.circle.com/stablecoins/usdc-contract-addresses
 */
export const TESTNET_USDC_ISSUER = 'GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5';

/** The code of the USDC asset. */
export const USDC_CODE = 'USDC';

/** The code of the native asset, as a screen shows it. */
export const XLM_CODE = 'XLM';

/** The XLM voucher contract on testnet. */
export const TESTNET_XLM_CONFIG: VoucherConfig = Object.freeze({
  network: Networks.TESTNET,
  contractId: TESTNET_XLM_CONTRACT_ID,
  tokenId: nativeTokenId(Networks.TESTNET),
  assetCode: XLM_CODE,
  assetIssuer: null,
  maxAmount: DEPLOYED_MAX_AMOUNT,
  maxTtlLedgers: DEPLOYED_MAX_TTL_LEDGERS,
});

/** The USDC voucher contract on testnet. */
export const TESTNET_USDC_CONFIG: VoucherConfig = Object.freeze({
  network: Networks.TESTNET,
  contractId: TESTNET_USDC_CONTRACT_ID,
  tokenId: new Asset(USDC_CODE, TESTNET_USDC_ISSUER).contractId(Networks.TESTNET),
  assetCode: USDC_CODE,
  assetIssuer: TESTNET_USDC_ISSUER,
  maxAmount: DEPLOYED_MAX_AMOUNT,
  maxTtlLedgers: DEPLOYED_MAX_TTL_LEDGERS,
});

/**
 * The voucher contracts that a reader on testnet accepts, one for each asset.
 *
 * The contract address inside a signed entry selects the asset. A reader that
 * accepted any contract would let a payer present a code for a contract that
 * moves something else, or nothing. The list is therefore explicit.
 */
export const TESTNET_CONFIGS: readonly VoucherConfig[] = Object.freeze([
  TESTNET_XLM_CONFIG,
  TESTNET_USDC_CONFIG,
]);

/** The configuration of one accepted contract, or a refusal that names the list. */
export function configForContract(
  configs: readonly VoucherConfig[],
  contractId: string,
): VoucherConfig {
  const found = configs.find((config) => config.contractId === contractId);
  if (found === undefined) {
    throw new UnknownContractError(
      contractId,
      configs.map((config) => config.contractId),
    );
  }
  return found;
}

/** The configuration for one asset code, or a plain error for a code with none. */
export function configForAsset(configs: readonly VoucherConfig[], assetCode: string): VoucherConfig {
  const found = configs.find((config) => config.assetCode === assetCode);
  if (found === undefined) {
    throw new Error(
      `no accepted contract moves ${assetCode}. The accepted assets are ` +
        `${configs.map((config) => config.assetCode).join(', ')}.`,
    );
  }
  return found;
}

/**
 * The one network that every accepted contract runs on.
 *
 * A payload carries one network identifier, and a reader compares it against
 * one network. A list that mixes networks has no such answer, so it is a fault
 * of the caller and not of the voucher.
 */
export function networkOf(configs: readonly VoucherConfig[]): string {
  const [first, ...rest] = configs;
  if (first === undefined) throw new Error('the list of accepted contracts is empty');
  if (rest.some((config) => config.network !== first.network)) {
    throw new Error('the accepted contracts run on more than one network');
  }
  return first.network;
}
