import assert from 'node:assert/strict';
import test from 'node:test';
import { Address, Keypair, Networks, StrKey, xdr } from '@stellar/stellar-sdk';
import {
  CHANNEL_RESERVE_STROOPS,
  INCLUSION_FEE_STROOPS,
  MAX_ATTEMPTS,
  MAX_DEPLOY_FEE_STROOPS,
  MAX_PASSKEY_REQUEST_FEE_STROOPS,
  MAX_REDEEM_FEE_STROOPS,
  MIN_CHANNEL_BALANCE_STROOPS,
  TESTNET_WALLET_WASM_HASH,
  payerCeilingFor,
  readConfig,
  retryable,
  walletDeploymentAddress,
} from '../src/index.js';
import type { SubmitResult, Stage } from '../src/index.js';
import {
  TESTNET_USDC_CONFIG,
  TESTNET_XLM_CONFIG,
  TESTNET_XLM_CONTRACT_ID,
  USDC_CODE,
  XLM_CODE,
  nativeTokenId,
} from 'senet-voucher';
import { deployment } from './fixtures.js';

/**
 * The whole fees that requests declared on testnet on 4 October 2026, in
 * stroops: the most of each kind, at a rent rate of 5,403 stroops per KB.
 */
const MEASURED_REDEEM_BID_STROOPS = 49_334n;
const MEASURED_PASSKEY_REDEEM_BID_STROOPS = 52_035n;
const MEASURED_PAY_BID_STROOPS = 45_411n;
const RENT_RATE_4_OCTOBER_2026 = 5_403;

/**
 * The whole fees that USDC redemptions from a key declared on testnet on
 * 1 December 2026, at a rent rate of 2,068 stroops per KB. Each one created a
 * persistent `Balance` entry in the USDC asset contract.
 */
const MEASURED_FIRST_USDC_REDEEM_BID_STROOPS = 254_650n;
const MEASURED_USDC_REDEEM_NEW_BALANCE_BID_STROOPS = 253_512n;
const RENT_RATE_1_DECEMBER_2026 = 2_068;

/**
 * The whole fees that passkey requests declared on testnet on 2 December 2026,
 * at a rent rate of 2,069 stroops per KB. The wallet ran the code of
 * passkey-kit 0.20.1, and the run for each asset deployed its own account.
 */
const MEASURED_PASSKEY_XLM_REDEEM_BID_STROOPS = 31_015n;
const MEASURED_PASSKEY_USDC_REDEEM_BID_STROOPS = 31_415n;
const MEASURED_DEPLOY_BID_STROOPS = 7_848_121n;
const MEASURED_SECOND_DEPLOY_BID_STROOPS = 7_204_493n;
const RENT_RATE_2_DECEMBER_2026 = 2_069;

/**
 * What an idle wallet extends in one request, and the network settings that
 * price it.
 *
 * The meta of a deployment gives the three entries of a wallet 1,204 bytes. A
 * request can also extend up to three asset balances by 30 days, and one such
 * extension measured 587,890 stroops on 4 October 2026.
 */
const WALLET_ENTRY_BYTES = 1_204;
const PERSISTENT_RENT_RATE_DENOMINATOR = 1_215;
const MAX_EXTENSION_LEDGERS = 3_110_399;
const MEASURED_BALANCE_EXTENSION_STROOPS = 587_890n;
const BALANCES_PER_REQUEST = 3;
const BYTES_PER_KB = 1_024;

/** The network setting `rentFee1KbSorobanStateSizeHigh`, in stroops per KB. */
const HIGHEST_RENT_RATE = 10_000;

/** The margin that the derivation adds for the spread between requests of one kind. */
const DERIVATION_MARGIN = 1.1;

/** A result with only the two fields that the retry rule reads. */
function resultOf(outcome: SubmitResult['outcome'], stage: Stage): SubmitResult {
  return {
    outcome,
    stage,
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
    detail: '',
  };
}

/** Run `body` with a chosen environment, and put the old one back. */
function withEnv(values: Record<string, string | undefined>, body: () => void): void {
  const saved = new Map<string, string | undefined>();
  for (const [name, value] of Object.entries(values)) {
    saved.set(name, process.env[name]);
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  try {
    body();
  } finally {
    for (const [name, value] of saved) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  }
}

test('a bad sequence number is safe to try again', () => {
  assert.equal(retryable(resultOf('BAD_SEQUENCE', 'send')), true);
  assert.equal(retryable(resultOf('BAD_SEQUENCE', 'apply')), true);
});

test('a timeout before the network is safe to try again', () => {
  assert.equal(retryable(resultOf('TIMEOUT', 'simulate')), true);
  assert.equal(retryable(resultOf('TIMEOUT', 'send')), true);
});

test('a timeout at the poll stage is never tried again', () => {
  // The transaction carries a hash and it may still apply. A second attempt
  // would send the same voucher while the first one is still in flight.
  assert.equal(retryable(resultOf('TIMEOUT', 'poll')), false);
});

test('a spent voucher is never tried again', () => {
  assert.equal(retryable(resultOf('NONCE_CONSUMED', 'simulate')), false);
  assert.equal(retryable(resultOf('SUCCESS', 'apply')), false);
  assert.equal(retryable(resultOf('AUTH_EXPIRED', 'simulate')), false);
  assert.equal(retryable(resultOf('BAD_SIGNATURE', 'simulate')), false);
  assert.equal(retryable(resultOf('PAYER_INSUFFICIENT_BALANCE', 'simulate')), false);
  assert.equal(retryable(resultOf('CONTRACT_REJECTED', 'simulate')), false);
  assert.equal(retryable(resultOf('APPLY_FAILED', 'apply')), false);
  assert.equal(retryable(resultOf('UNKNOWN', 'apply')), false);
});

test('the attempt count leaves room for one retry and stays small', () => {
  assert.ok(MAX_ATTEMPTS >= 2);
  assert.ok(MAX_ATTEMPTS <= 5);
});

/** A measured fee at the highest rent rate below the target state size, with the margin. */
function derived(bid: bigint, measuredRate: number): number {
  return (Number(bid) * HIGHEST_RENT_RATE * DERIVATION_MARGIN) / measuredRate;
}

test('every ceiling covers its measured request at the highest rent rate, below the channel floor', () => {
  // A ceiling under the cost of a request refuses that request. A channel at
  // the floor must keep its minimum balance after it pays a whole ceiling.
  // Otherwise the network refuses the transaction before it runs.
  for (const [ceiling, bid, rate] of [
    [MAX_REDEEM_FEE_STROOPS, MEASURED_REDEEM_BID_STROOPS, RENT_RATE_4_OCTOBER_2026],
    [MAX_REDEEM_FEE_STROOPS, MEASURED_FIRST_USDC_REDEEM_BID_STROOPS, RENT_RATE_1_DECEMBER_2026],
    [MAX_REDEEM_FEE_STROOPS, MEASURED_USDC_REDEEM_NEW_BALANCE_BID_STROOPS, RENT_RATE_1_DECEMBER_2026],
    [MAX_PASSKEY_REQUEST_FEE_STROOPS, MEASURED_PASSKEY_REDEEM_BID_STROOPS, RENT_RATE_4_OCTOBER_2026],
    [MAX_PASSKEY_REQUEST_FEE_STROOPS, MEASURED_PAY_BID_STROOPS, RENT_RATE_4_OCTOBER_2026],
    [MAX_PASSKEY_REQUEST_FEE_STROOPS, MEASURED_PASSKEY_XLM_REDEEM_BID_STROOPS, RENT_RATE_2_DECEMBER_2026],
    [MAX_PASSKEY_REQUEST_FEE_STROOPS, MEASURED_PASSKEY_USDC_REDEEM_BID_STROOPS, RENT_RATE_2_DECEMBER_2026],
    [MAX_DEPLOY_FEE_STROOPS, MEASURED_DEPLOY_BID_STROOPS, RENT_RATE_2_DECEMBER_2026],
    [MAX_DEPLOY_FEE_STROOPS, MEASURED_SECOND_DEPLOY_BID_STROOPS, RENT_RATE_2_DECEMBER_2026],
  ] as const) {
    assert.ok(Number(ceiling) > derived(bid, rate), `${ceiling} does not cover ${bid} at ${rate}`);
    assert.ok(ceiling + CHANNEL_RESERVE_STROOPS <= MIN_CHANNEL_BALANCE_STROOPS);
  }
});

test('the passkey ceiling covers a request from a wallet that sat idle for the longest TTL', () => {
  // Such a request extends the entries of the wallet across the whole TTL. A
  // lower ceiling refuses it, the extension never happens, and the wallet
  // stays stuck.
  const walletRent =
    ((WALLET_ENTRY_BYTES * HIGHEST_RENT_RATE) / BYTES_PER_KB / PERSISTENT_RENT_RATE_DENOMINATOR) *
    MAX_EXTENSION_LEDGERS;
  const balances =
    (BALANCES_PER_REQUEST * Number(MEASURED_BALANCE_EXTENSION_STROOPS) * HIGHEST_RENT_RATE) /
    RENT_RATE_4_OCTOBER_2026;
  const request =
    (Number(MEASURED_PASSKEY_USDC_REDEEM_BID_STROOPS) * HIGHEST_RENT_RATE) / RENT_RATE_2_DECEMBER_2026;
  assert.ok(
    Number(MAX_PASSKEY_REQUEST_FEE_STROOPS) > (walletRent + balances + request) * DERIVATION_MARGIN,
  );
});

test('a key never spends what a passkey account or a deployment may spend', () => {
  // A key runs no authorization code, so nothing in its request extends an
  // account. Its ceiling stays far below the other two.
  assert.ok(MAX_REDEEM_FEE_STROOPS < MAX_DEPLOY_FEE_STROOPS);
  assert.ok(MAX_REDEEM_FEE_STROOPS < MAX_PASSKEY_REQUEST_FEE_STROOPS);
});

/** The code entry that a contract runs, by the hash of its Wasm. */
function wasm(hash: string): xdr.ContractExecutable {
  return xdr.ContractExecutable.contractExecutableWasm(Buffer.from(hash, 'hex'));
}

const WALLET_WASM = TESTNET_WALLET_WASM_HASH;
const OTHER_WASM = 'c93a39a97541555caf3136dfa13dc33e1592ce492a07ad2f00d050352f98bf55';

test('only a passkey wallet gets the passkey ceiling', () => {
  const key = Keypair.random().publicKey();
  assert.equal(payerCeilingFor(key, null, WALLET_WASM), MAX_REDEEM_FEE_STROOPS);
  assert.equal(payerCeilingFor(TESTNET_XLM_CONTRACT_ID, wasm(WALLET_WASM), WALLET_WASM), MAX_PASSKEY_REQUEST_FEE_STROOPS);
  // A contract that runs code of its owner's choice spends no more than a key.
  assert.equal(payerCeilingFor(TESTNET_XLM_CONTRACT_ID, wasm(OTHER_WASM), WALLET_WASM), MAX_REDEEM_FEE_STROOPS);
  assert.equal(payerCeilingFor(TESTNET_XLM_CONTRACT_ID, null, WALLET_WASM), MAX_REDEEM_FEE_STROOPS);
});

test('the deploy route pays only for a deployment of the wallet code', () => {
  const deployer = Keypair.random().publicKey();
  const created = walletDeploymentAddress(deployment(WALLET_WASM, deployer, Buffer.alloc(32)), WALLET_WASM, Networks.TESTNET);
  assert.ok(created !== null && StrKey.isValidContract(created));
  assert.equal(walletDeploymentAddress(deployment(OTHER_WASM, deployer, Buffer.alloc(32)), WALLET_WASM, Networks.TESTNET), null);
  // A call into any contract is not a deployment, whatever it does.
  const call = xdr.HostFunction.hostFunctionTypeInvokeContract(
    new xdr.InvokeContractArgs({
      contractAddress: Address.fromString(TESTNET_XLM_CONTRACT_ID).toScAddress(),
      functionName: 'redeem',
      args: [],
    }),
  );
  assert.equal(walletDeploymentAddress(call, WALLET_WASM, Networks.TESTNET), null);
});

test('the deploy route names the address that the deployment creates', () => {
  // The reply names the account that the caller stores. It follows from the
  // deployer, the salt and the network, and from nothing that the caller says.
  const deployer = Keypair.random().publicKey();
  const address = (salt: Buffer, network: string): string | null =>
    walletDeploymentAddress(deployment(WALLET_WASM, deployer, salt), WALLET_WASM, network);
  const first = address(Buffer.alloc(32), Networks.TESTNET);
  assert.equal(address(Buffer.alloc(32), Networks.TESTNET), first);
  assert.notEqual(address(Buffer.alloc(32, 1), Networks.TESTNET), first);
  assert.notEqual(address(Buffer.alloc(32), Networks.PUBLIC), first);
});

test('the inclusion fee is a part of the measured bid', () => {
  assert.ok(INCLUSION_FEE_STROOPS < MEASURED_REDEEM_BID_STROOPS);
});

test('the configuration needs at least one channel key', () => {
  withEnv({ FEEPAYER_CHANNELS: undefined }, () => {
    assert.throws(() => readConfig(), /FEEPAYER_CHANNELS is not set/);
  });
  withEnv({ FEEPAYER_CHANNELS: ' , ' }, () => {
    assert.throws(() => readConfig(), /cannot pay any fee/);
  });
});

test('the configuration refuses one key that appears twice', () => {
  const secret = Keypair.random().secret();
  withEnv({ FEEPAYER_CHANNELS: `${secret},${secret}` }, () => {
    assert.throws(() => readConfig(), /names one key twice/);
  });
});

test('the configuration takes the testnet defaults, XLM first and USDC second', () => {
  withEnv(
    {
      FEEPAYER_CHANNELS: Keypair.random().secret(),
      SEP7_SIGNING_SECRET: Keypair.random().secret(),
      NETWORK_PASSPHRASE: undefined,
      XLM_CONTRACT_ID: undefined,
      USDC_CONTRACT_ID: undefined,
      RPC_URL: undefined,
      HORIZON_URL: undefined,
    },
    () => {
      const config = readConfig();
      assert.equal(config.channelSecrets.length, 1);
      // The defaults are the library's own testnet contracts, field by field.
      assert.deepEqual(config.vouchers, [TESTNET_XLM_CONFIG, TESTNET_USDC_CONFIG]);
      assert.deepEqual(
        config.vouchers.map((voucher) => voucher.assetCode),
        [XLM_CODE, USDC_CODE],
      );
    },
  );
});

test('the configuration takes an operator override for each contract', () => {
  // A redeploy changes a contract, and an operator names the new one here
  // without a code change. The values are any contracts other than the defaults.
  const redeployedXlm = nativeTokenId(Networks.TESTNET);
  const redeployedUsdc = TESTNET_USDC_CONFIG.tokenId;
  withEnv(
    {
      FEEPAYER_CHANNELS: Keypair.random().secret(),
      SEP7_SIGNING_SECRET: Keypair.random().secret(),
      XLM_CONTRACT_ID: redeployedXlm,
      USDC_CONTRACT_ID: redeployedUsdc,
      RPC_URL: 'https://rpc.example.test',
    },
    () => {
      const config = readConfig();
      assert.deepEqual(
        config.vouchers.map((voucher) => voucher.contractId),
        [redeployedXlm, redeployedUsdc],
      );
      // A new contract moves the same asset, so the token stays the one that
      // the asset and the network name.
      assert.deepEqual(
        config.vouchers.map((voucher) => voucher.tokenId),
        [TESTNET_XLM_CONFIG.tokenId, TESTNET_USDC_CONFIG.tokenId],
      );
      assert.equal(config.rpcUrl, 'https://rpc.example.test');
    },
  );
});

test('the configuration refuses one contract under both assets', () => {
  withEnv(
    {
      FEEPAYER_CHANNELS: Keypair.random().secret(),
      SEP7_SIGNING_SECRET: Keypair.random().secret(),
      XLM_CONTRACT_ID: undefined,
      USDC_CONTRACT_ID: TESTNET_XLM_CONTRACT_ID,
    },
    () => {
      assert.throws(() => readConfig(), /name one contract/);
    },
  );
});
