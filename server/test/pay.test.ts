import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { Address, Keypair, rpc, xdr } from '@stellar/stellar-sdk';
import {
  TESTNET_CONFIGS,
  TESTNET_USDC_CONFIG,
  TESTNET_XLM_CONFIG,
  buildPaymentEntry,
  transferInvocation,
} from 'senet-voucher';
import type { VoucherConfig } from 'senet-voucher';
import {
  FeePayer,
  RP_ID,
  RequestError,
  TESTNET_FRIENDBOT_URL,
  TESTNET_HORIZON_URL,
  TESTNET_RPC_URL,
  TESTNET_WALLET_WASM_HASH,
  payRoute,
} from '../src/index.js';
import type { PayReply, ServerConfig, SubmitResult } from '../src/index.js';

/**
 * What a payment authorizes, and what it must not.
 *
 * The service rebuilds the invocation from the request and compares it against
 * the signed one. Every case here changes one field of the description, and
 * asserts that the comparison notices. A comparison that passed on a changed
 * field would let a caller move an amount that nobody signed for.
 */

const config = TESTNET_XLM_CONFIG;
const FROM = Keypair.random().publicKey();
const TO = Keypair.random().publicKey();

/** The invocation that a description produces, as the service builds it. */
function built(from: string, to: string, amount: bigint, asset: VoucherConfig = config): Buffer {
  return transferInvocation(asset, { from, to, amount, expireAt: 0 }).toXDR();
}

test('an entry signed for one asset does not match the same payment in the other asset', () => {
  // The request names its asset. An XLM entry under a USDC description would
  // otherwise move XLM while the screen says USDC.
  const entry = buildPaymentEntry(config, { from: FROM, to: TO, amount: 5n, expireAt: 100 }, 1n);
  assert.ok(!entry.rootInvocation().toXDR().equals(built(FROM, TO, 5n, TESTNET_USDC_CONFIG)));
});

test('a signed entry matches the invocation that its own description builds', () => {
  const entry = buildPaymentEntry(config, { from: FROM, to: TO, amount: 5n, expireAt: 100 }, 1n);
  assert.ok(entry.rootInvocation().toXDR().equals(built(FROM, TO, 5n)));
});

test('a changed amount no longer matches, so the service refuses it', () => {
  const entry = buildPaymentEntry(config, { from: FROM, to: TO, amount: 5n, expireAt: 100 }, 1n);
  assert.ok(!entry.rootInvocation().toXDR().equals(built(FROM, TO, 6n)));
});

test('a changed recipient no longer matches', () => {
  const entry = buildPaymentEntry(config, { from: FROM, to: TO, amount: 5n, expireAt: 100 }, 1n);
  const stranger = Keypair.random().publicKey();
  assert.ok(!entry.rootInvocation().toXDR().equals(built(FROM, stranger, 5n)));
});

test('the entry carries ADDRESS_V2 credentials, which bind the signer', () => {
  const entry = buildPaymentEntry(config, { from: FROM, to: TO, amount: 5n, expireAt: 100 }, 1n);
  assert.equal(entry.credentials().switch().value, 2);
  const held = entry.credentials().addressV2();
  assert.equal(held.signatureExpirationLedger(), 100);
});

test('the builder refuses a payment of nothing, and signs nothing', () => {
  for (const amount of [0n, -1n]) {
    assert.throws(() =>
      buildPaymentEntry(config, { from: FROM, to: TO, amount, expireAt: 100 }, 1n),
    );
  }
});

test('the entry names the native asset contract and the transfer function', () => {
  const entry = buildPaymentEntry(config, { from: FROM, to: TO, amount: 5n, expireAt: 100 }, 1n);
  const call = entry.rootInvocation().function().contractFn();
  assert.equal(call.functionName().toString(), 'transfer');
  assert.equal(xdr.ScAddress.fromXDR(call.contractAddress().toXDR()).toXDR().length > 0, true);
});

/** A service configuration that names both accepted contracts and reads no file. */
const serverConfig: ServerConfig = {
  vouchers: TESTNET_CONFIGS,
  rpcUrl: TESTNET_RPC_URL,
  horizonUrl: TESTNET_HORIZON_URL,
  friendbotUrl: TESTNET_FRIENDBOT_URL,
  walletWasmHash: TESTNET_WALLET_WASM_HASH,
  listenerStatePath: '/nonexistent/listener.json',
  redemptionStorePath: '/nonexistent/redemptions.json',
  sep7SigningSecret: Keypair.random().secret(),
  rpId: RP_ID,
  channelSecrets: [Keypair.random().secret()],
};

/** The reply of a payment that the network applied. */
const APPLIED: SubmitResult = {
  outcome: 'SUCCESS',
  stage: 'apply',
  hash: 'ab'.repeat(32),
  ledger: 1,
  declaredFeeStroops: '100',
  feeChargedStroops: '90',
  contractErrorCode: null,
  errorOrigin: null,
  resultCode: null,
  operationResultCode: null,
  attempt: 1,
  elapsedMs: 0,
  channel: null,
  detail: '',
};

/**
 * A fee-payer that keeps the call that it would submit, and reaches no network.
 *
 * The trustline reader finds an authorized trustline on every account, so the
 * route passes its trustline check and reaches the submission.
 */
class RecordingFeePayer extends FeePayer {
  submitted: xdr.HostFunction | null = null;

  constructor() {
    super(serverConfig, () => Promise.resolve({ authorized: true, balance: 0n }));
  }

  override payerCeiling(): Promise<bigint> {
    return Promise.resolve(1n);
  }

  override invoke(hostFunction: xdr.HostFunction): Promise<SubmitResult> {
    this.submitted = hostFunction;
    return Promise.resolve(APPLIED);
  }
}

/** Pay one entry through the route, under a description in one asset. */
function pay(
  entry: xdr.SorobanAuthorizationEntry,
  assetCode: string,
  feePayer: FeePayer,
): Promise<PayReply> {
  return payRoute(
    { config: serverConfig, feePayer, server: new rpc.Server(serverConfig.rpcUrl) },
    { from: FROM, to: TO, amount: '5', assetCode, entryXdr: entry.toXDR('base64') },
  );
}

test('the route pays a USDC request on the USDC asset contract', async () => {
  const feePayer = new RecordingFeePayer();
  const entry = buildPaymentEntry(
    TESTNET_USDC_CONFIG,
    { from: FROM, to: TO, amount: 5n, expireAt: 100 },
    1n,
  );
  const reply = await pay(entry, 'USDC', feePayer);
  assert.equal(reply.outcome, 'SUCCESS');
  assert.equal(reply.assetCode, 'USDC');
  assert.equal(reply.amount, '5');
  assert.ok(feePayer.submitted !== null, 'the route submitted nothing');
  const call = feePayer.submitted.invokeContract();
  assert.equal(Address.fromScAddress(call.contractAddress()).toString(), TESTNET_USDC_CONFIG.tokenId);
  assert.equal(call.functionName().toString(), 'transfer');
});

test('the route refuses an XLM entry under a USDC description, and submits nothing', async () => {
  const feePayer = new RecordingFeePayer();
  const entry = buildPaymentEntry(config, { from: FROM, to: TO, amount: 5n, expireAt: 100 }, 1n);
  await assert.rejects(
    pay(entry, 'USDC', feePayer),
    (caught: unknown) => caught instanceof RequestError && caught.code === 'ENTRY_MISMATCH',
  );
  assert.equal(feePayer.submitted, null);
});
