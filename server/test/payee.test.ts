import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { Keypair, Networks } from '@stellar/stellar-sdk';
import {
  TESTNET_CONFIGS,
  TESTNET_USDC_CONFIG,
  TESTNET_USDC_ISSUER,
  XLM_CODE,
  parseUri,
  readPayRequest,
  requestNetwork,
  verifyUri,
} from 'senet-voucher';
import { payeeRoute } from '../src/http/payee.js';
import { RequestError } from '../src/http/transport.js';

/**
 * The request that this domain produces.
 *
 * Every case verifies against a key rather than against a shape. A request
 * that looks right and carries a signature nobody can check is the fault that
 * this whole task exists to prevent.
 */

const signer = Keypair.random();

/** The values that the route reads, and nothing else. */
const config = {
  rpId: 'senet.hoodrun.io',
  sep7SigningSecret: signer.secret(),
  vouchers: TESTNET_CONFIGS,
};

test('the request carries this domain, and its signature checks against the key', () => {
  const reply = payeeRoute(config, {
    destination: signer.publicKey(),
    assetCode: XLM_CODE,
    amount: '1.5',
  });
  const parsed = parseUri(reply.uri);
  assert.equal(parsed.operation, 'pay');
  assert.equal(parsed.fields['origin_domain'], 'senet.hoodrun.io');
  assert.equal(parsed.fields['amount'], '1.5000000');
  // SEP-7 reads a request without an asset as a request for XLM.
  assert.equal(parsed.fields['asset_code'], undefined);
  const checked = verifyUri(reply.uri, signer.publicKey());
  assert.equal(checked.verified, true);
});

test('a USDC request names the listed issuer, and a payer reads it as the USDC contract', () => {
  const destination = signer.publicKey();
  const reply = payeeRoute(config, { destination, assetCode: 'USDC', amount: '2.25' });
  const parsed = parseUri(reply.uri);
  assert.equal(parsed.fields['asset_code'], 'USDC');
  assert.equal(parsed.fields['asset_issuer'], TESTNET_USDC_ISSUER);
  assert.equal(verifyUri(reply.uri, signer.publicKey()).verified, true);
  assert.deepEqual(readPayRequest(TESTNET_CONFIGS, reply.uri), {
    destination,
    asset: TESTNET_USDC_CONFIG,
    amount: 22_500_000n,
  });
});

test('the request names the network that the service runs on', () => {
  const reply = payeeRoute(config, {
    destination: signer.publicKey(),
    assetCode: XLM_CODE,
    amount: '1',
  });
  const parsed = parseUri(reply.uri);
  // The field must be present. A request without it reads as the public
  // network, and that is the fault that this test exists to catch.
  assert.equal(parsed.fields['network_passphrase'], Networks.TESTNET);
  assert.equal(requestNetwork(parsed), Networks.TESTNET);
  assert.equal(verifyUri(reply.uri, signer.publicKey()).verified, true);
});

test('another key does not verify the same request', () => {
  const reply = payeeRoute(config, {
    destination: signer.publicKey(),
    assetCode: XLM_CODE,
    amount: '1',
  });
  const checked = verifyUri(reply.uri, Keypair.random().publicKey());
  assert.equal(checked.verified, false);
});

/** Whether a route refused with one code. */
function refusedWith(code: string): (caught: unknown) => boolean {
  return (caught) => caught instanceof RequestError && caught.code === code;
}

test('the route refuses an amount that is not a figure, and signs nothing', () => {
  const destination = signer.publicKey();
  for (const amount of ['', 'lots', '1.12345678', '-1']) {
    assert.throws(() => payeeRoute(config, { destination, assetCode: XLM_CODE, amount }));
  }
  assert.throws(
    () => payeeRoute(config, { destination, assetCode: XLM_CODE, amount: '1.12345678' }),
    refusedWith('AmountFormatError'),
  );
  assert.throws(
    () => payeeRoute(config, { destination, assetCode: XLM_CODE, amount: '0' }),
    refusedWith('UriFormatError'),
  );
});

test('the route refuses an asset that no accepted contract moves', () => {
  assert.throws(
    () => payeeRoute(config, { destination: signer.publicKey(), assetCode: 'EURC', amount: '1' }),
    refusedWith('UNKNOWN_ASSET'),
  );
});
