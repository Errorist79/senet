/**
 * Muxed addresses that no payment can go to.
 *
 * `@stellar/stellar-sdk` 17.4.0 encoded both, because release 16 cannot encode
 * a `W` address. Each one carries the muxed identifier 7.
 */

/** The testnet voucher contract as a CAP-84 muxed contract address. */
export const MUXED_CONTRACT = 'WADGZVNCAFRHJ44P33RODTVXGXCX5EMVCYFHYFMGWNFYVILC556XGAAAAAAAAAAAA52MI';

/** The account of the seed of 32 bytes of 9, as a muxed account address. */
export const MUXED_ACCOUNT = 'MD6ROJBYLKQMOW3E7N4M2YBPUHMZD7PL65VRHRMO24BOVSBV5H3BQAAAAAAAAAAAA6LO4';
