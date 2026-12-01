import assert from 'node:assert/strict';
import test from 'node:test';
import { Asset, Networks, hash } from '@stellar/stellar-sdk';
import {
  NETWORK_ID_BYTES,
  PAYLOAD_PREFIX_BYTES,
  PAYLOAD_VERSION,
  TESTNET_CONFIGS,
  TESTNET_USDC_CONFIG,
  TESTNET_USDC_CONTRACT_ID,
  TESTNET_XLM_CONFIG,
  TESTNET_XLM_CONTRACT_ID,
  UnknownContractError,
  configForAsset,
  configForContract,
  nativeTokenId,
  networkId,
  networkOf,
  networkTag,
} from '../src/index.js';

test('the network id is the hash of the network passphrase', () => {
  const expected = new Uint8Array(hash(Buffer.from(Networks.TESTNET, 'utf8')));
  assert.deepEqual(networkId(Networks.TESTNET), expected);
  assert.equal(networkId(Networks.TESTNET).length, 32);
});

test('the network identifier is the first bytes of the network id', () => {
  const tag = networkTag(Networks.TESTNET);
  assert.equal(tag.length, NETWORK_ID_BYTES * 2);
  assert.equal(
    tag,
    Buffer.from(networkId(Networks.TESTNET).subarray(0, NETWORK_ID_BYTES)).toString('hex'),
  );
});

test('the public network carries a different identifier', () => {
  assert.notEqual(networkTag(Networks.TESTNET), networkTag(Networks.PUBLIC));
  assert.notEqual(networkTag(Networks.TESTNET), networkTag(Networks.FUTURENET));
  assert.notEqual(networkTag(Networks.PUBLIC), networkTag(Networks.FUTURENET));
});

test('the native token address follows the network', () => {
  assert.equal(nativeTokenId(Networks.TESTNET), Asset.native().contractId(Networks.TESTNET));
  assert.notEqual(nativeTokenId(Networks.TESTNET), nativeTokenId(Networks.PUBLIC));
});

test('the testnet XLM contract moves the native asset', () => {
  assert.equal(TESTNET_XLM_CONFIG.network, Networks.TESTNET);
  assert.equal(TESTNET_XLM_CONFIG.contractId, TESTNET_XLM_CONTRACT_ID);
  assert.equal(TESTNET_XLM_CONFIG.tokenId, nativeTokenId(Networks.TESTNET));
  assert.equal(TESTNET_XLM_CONFIG.assetIssuer, null);
});

test('the testnet USDC contract moves the asset contract of Circle testnet USDC', () => {
  assert.equal(TESTNET_USDC_CONFIG.network, Networks.TESTNET);
  assert.equal(TESTNET_USDC_CONFIG.contractId, TESTNET_USDC_CONTRACT_ID);
  // The address that the network reports for the asset contract, read on
  // 2026-12-01. The value in the configuration derives from the issuer.
  assert.equal(
    TESTNET_USDC_CONFIG.tokenId,
    'CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA',
  );
});

test('each accepted contract moves another asset', () => {
  const tokens = new Set(TESTNET_CONFIGS.map((config) => config.tokenId));
  const contracts = new Set(TESTNET_CONFIGS.map((config) => config.contractId));
  assert.equal(tokens.size, TESTNET_CONFIGS.length);
  assert.equal(contracts.size, TESTNET_CONFIGS.length);
});

test('the list returns the configuration of an accepted contract', () => {
  assert.equal(configForContract(TESTNET_CONFIGS, TESTNET_USDC_CONTRACT_ID), TESTNET_USDC_CONFIG);
  assert.equal(configForAsset(TESTNET_CONFIGS, 'XLM'), TESTNET_XLM_CONFIG);
});

test('the list refuses a contract that it does not hold, and names the list', () => {
  const stranger = nativeTokenId(Networks.TESTNET);
  assert.throws(
    () => configForContract(TESTNET_CONFIGS, stranger),
    (error: unknown) => {
      assert.ok(error instanceof UnknownContractError);
      assert.equal(error.contractId, stranger);
      assert.deepEqual(error.accepted, [TESTNET_XLM_CONTRACT_ID, TESTNET_USDC_CONTRACT_ID]);
      return true;
    },
  );
});

test('a list of contracts on two networks has no network', () => {
  const mixed = [TESTNET_XLM_CONFIG, { ...TESTNET_USDC_CONFIG, network: Networks.PUBLIC }];
  assert.throws(() => networkOf(mixed), /more than one network/);
  assert.throws(() => networkOf([]), /empty/);
  assert.equal(networkOf(TESTNET_CONFIGS), Networks.TESTNET);
});

test('the payload prefix is one version byte and the network identifier', () => {
  assert.equal(PAYLOAD_PREFIX_BYTES, 1 + NETWORK_ID_BYTES);
  assert.ok(PAYLOAD_VERSION >= 0 && PAYLOAD_VERSION <= 255);
});
