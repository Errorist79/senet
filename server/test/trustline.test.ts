import assert from 'node:assert/strict';
import test from 'node:test';
import { Keypair } from '@stellar/stellar-sdk';
import { TESTNET_USDC_CONFIG, TESTNET_USDC_ISSUER, TESTNET_XLM_CONFIG, USDC_CODE } from 'senet-voucher';
import { TrustlineError, assertTrustline, readTrustline, trustlineRefusal } from '../src/index.js';
import type { Trustline, TrustlineReader } from '../src/index.js';

/**
 * The refusal of a recipient that cannot receive a classic asset.
 *
 * Every case runs with a reader that the test supplies, so no case reads the
 * network. The reader also counts its calls, because a check that skips a
 * recipient must skip the read as well.
 */

const RECIPIENT = Keypair.random().publicKey();
/** A smart account, which holds its balance inside the token contract. */
const CONTRACT_RECIPIENT = TESTNET_XLM_CONFIG.contractId;

/** A reader that answers one trustline for every address, and counts its calls. */
function reader(answer: Trustline | null): { read: TrustlineReader; calls: () => number } {
  let calls = 0;
  return {
    read: () => {
      calls += 1;
      return Promise.resolve(answer);
    },
    calls: () => calls,
  };
}

test('the check refuses a G recipient with no USDC trustline as RECIPIENT_NO_TRUSTLINE', async () => {
  const { read } = reader(null);
  assert.equal(await trustlineRefusal(TESTNET_USDC_CONFIG, RECIPIENT, read), 'RECIPIENT_NO_TRUSTLINE');
  await assert.rejects(assertTrustline(TESTNET_USDC_CONFIG, RECIPIENT, read), (error: unknown) => {
    assert.ok(error instanceof TrustlineError);
    assert.equal(error.code, 'RECIPIENT_NO_TRUSTLINE');
    assert.equal(error.recipient, RECIPIENT);
    assert.equal(error.assetCode, USDC_CODE);
    return true;
  });
});

test('the check refuses a trustline without the issuer authorization, with its own code', async () => {
  const { read } = reader({ authorized: false, balance: 0n });
  assert.equal(
    await trustlineRefusal(TESTNET_USDC_CONFIG, RECIPIENT, read),
    'RECIPIENT_TRUSTLINE_NOT_AUTHORIZED',
  );
});

test('an authorized trustline passes, whatever it holds', async () => {
  const { read } = reader({ authorized: true, balance: 0n });
  assert.equal(await trustlineRefusal(TESTNET_USDC_CONFIG, RECIPIENT, read), null);
  await assert.doesNotReject(assertTrustline(TESTNET_USDC_CONFIG, RECIPIENT, read));
});

test('a contract recipient skips the check and the read', async () => {
  const { read, calls } = reader(null);
  assert.equal(await trustlineRefusal(TESTNET_USDC_CONFIG, CONTRACT_RECIPIENT, read), null);
  assert.equal(calls(), 0);
});

test('the native asset skips the check and the read', async () => {
  const { read, calls } = reader(null);
  assert.equal(await trustlineRefusal(TESTNET_XLM_CONFIG, RECIPIENT, read), null);
  assert.equal(calls(), 0);
});

test('the issuer of the asset skips the check and the read', async () => {
  // The issuer holds no trustline for its own asset, and it still receives it.
  const { read, calls } = reader(null);
  assert.equal(await trustlineRefusal(TESTNET_USDC_CONFIG, TESTNET_USDC_ISSUER, read), null);
  assert.equal(calls(), 0);
});

test('a reader that fails refuses nothing, and the simulation judges the transfer', async () => {
  const failing: TrustlineReader = () => Promise.reject(new Error('Horizon answered 503'));
  assert.equal(await trustlineRefusal(TESTNET_USDC_CONFIG, RECIPIENT, failing), null);
});

/** One account reply, in the shape that Horizon serves. */
function account(balances: readonly Record<string, unknown>[]): unknown {
  return { id: RECIPIENT, balances };
}

const NATIVE = { asset_type: 'native', balance: '10000.0000000' };

test('the Horizon reader finds the USDC trustline by its code and its issuer', () => {
  const body = account([
    NATIVE,
    {
      asset_type: 'credit_alphanum4',
      asset_code: USDC_CODE,
      asset_issuer: TESTNET_USDC_ISSUER,
      balance: '12.3456789',
      is_authorized: true,
    },
  ]);
  assert.deepEqual(readTrustline(body, USDC_CODE, TESTNET_USDC_ISSUER), {
    authorized: true,
    balance: 123_456_789n,
  });
});

test('a USDC trustline to another issuer is no trustline for this asset', () => {
  const body = account([
    NATIVE,
    {
      asset_type: 'credit_alphanum4',
      asset_code: USDC_CODE,
      asset_issuer: Keypair.random().publicKey(),
      balance: '50.0000000',
      is_authorized: true,
    },
  ]);
  assert.equal(readTrustline(body, USDC_CODE, TESTNET_USDC_ISSUER), null);
});

test('a trustline that Horizon marks as not authorized reads as such', () => {
  const body = account([
    {
      asset_type: 'credit_alphanum4',
      asset_code: USDC_CODE,
      asset_issuer: TESTNET_USDC_ISSUER,
      balance: '0.0000000',
      is_authorized: false,
    },
  ]);
  assert.deepEqual(readTrustline(body, USDC_CODE, TESTNET_USDC_ISSUER), {
    authorized: false,
    balance: 0n,
  });
});

test('an account that Horizon does not know has no trustline', () => {
  // The reader turns a 404 into an empty body, and the body names nothing.
  assert.equal(readTrustline(null, USDC_CODE, TESTNET_USDC_ISSUER), null);
});

test('a trustline whose balance Horizon writes in no amount form reads as no trustline', () => {
  const body = account([
    {
      asset_type: 'credit_alphanum4',
      asset_code: USDC_CODE,
      asset_issuer: TESTNET_USDC_ISSUER,
      balance: 'twelve',
      is_authorized: true,
    },
  ]);
  assert.equal(readTrustline(body, USDC_CODE, TESTNET_USDC_ISSUER), null);
});
