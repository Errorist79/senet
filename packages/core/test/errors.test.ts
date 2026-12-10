import assert from 'node:assert/strict';
import test from 'node:test';
import {
  AmountFormatError,
  AmountWindowError,
  VOUCHER_ERROR_NAMES,
  CredentialTypeError,
  DeadlineMismatchError,
  ExpiryWindowError,
  NETWORK_ID_BYTES,
  NetworkMismatchError,
  PAYLOAD_VERSION,
  PayloadVersionError,
  RecipientAddressError,
  SdkVersionError,
  StaleLedgerError,
  UnknownAssetError,
  UnknownContractError,
  VoucherError,
  VoucherFormatError,
  networkTag,
} from '../src/index.js';
import { TESTNET_XLM_CONFIG } from '../src/index.js';

/** Every error the library raises, so a consumer can list what it must handle. */
const errors: readonly VoucherError[] = [
  new VoucherFormatError('the entry carries no address credentials'),
  new PayloadVersionError(2, PAYLOAD_VERSION),
  new NetworkMismatchError(
    '7ac33997',
    networkTag(TESTNET_XLM_CONFIG.network),
    TESTNET_XLM_CONFIG.network,
  ),
  new CredentialTypeError(1, 9, 2, 10),
  new DeadlineMismatchError(1000, 2000),
  new ExpiryWindowError(9000, 8640),
  new AmountWindowError(2_000_000_000n, 1_000_000_000n),
  new SdkVersionError('17.0.1', 16, 3),
  new RecipientAddressError('MAAA', 'a muxed account address'),
  new UnknownContractError('CAAA', ['CBBB']),
  new AmountFormatError('1.5x', 7),
  new UnknownAssetError(
    { assetCode: 'USDC', assetIssuer: 'GAAA' },
    TESTNET_XLM_CONFIG.network,
    [TESTNET_XLM_CONFIG],
  ),
  new StaleLedgerError(7201, 7200),
];

test('every error is a VoucherError and an Error', () => {
  for (const error of errors) {
    assert.ok(error instanceof VoucherError);
    assert.ok(error instanceof Error);
  }
});

test('every error states its own name as text', () => {
  // The name is part of the contract, so it lives in the source rather than in
  // the constructor. A bundler renames a class, and a name taken from the
  // constructor would become a short meaningless one in a built application.
  assert.deepEqual(
    errors.map((error) => error.name),
    [
      'VoucherFormatError',
      'PayloadVersionError',
      'NetworkMismatchError',
      'CredentialTypeError',
      'DeadlineMismatchError',
      'ExpiryWindowError',
      'AmountWindowError',
      'SdkVersionError',
      'RecipientAddressError',
      'UnknownContractError',
      'AmountFormatError',
      'UnknownAssetError',
      'StaleLedgerError',
    ],
  );
});

test('the published list names every error that the library raises', () => {
  for (const error of errors) {
    assert.ok(
      VOUCHER_ERROR_NAMES.some((name) => name === error.name),
      `${error.name} is missing from the published list`,
    );
  }
  assert.equal(new Set(VOUCHER_ERROR_NAMES).size, VOUCHER_ERROR_NAMES.length);
});

test('the list names the two errors that only the decoder raises', () => {
  // These have no instance in the list above, because a payload reader raises
  // them, and a consumer still has to know that they exist.
  for (const name of ['RemainingLifeError', 'UriFormatError']) {
    assert.ok(VOUCHER_ERROR_NAMES.some((one) => one === name));
  }
});

test('every error carries a message that says what went wrong', () => {
  for (const error of errors) {
    assert.ok(error.message.length > 0);
  }
});

test('a payload version error names both versions', () => {
  const error = new PayloadVersionError(2, PAYLOAD_VERSION);
  assert.equal(error.found, 2);
  assert.equal(error.expected, PAYLOAD_VERSION);
});

test('a network mismatch names the identifier and the passphrase', () => {
  const expected = networkTag(TESTNET_XLM_CONFIG.network);
  const error = new NetworkMismatchError('7ac33997', expected, TESTNET_XLM_CONFIG.network);
  assert.equal(error.found.length, NETWORK_ID_BYTES * 2);
  assert.equal(error.expected, expected);
  assert.equal(error.expectedNetwork, TESTNET_XLM_CONFIG.network);
});

test('a deadline mismatch reports the lifetime that the payer would lose', () => {
  const error = new DeadlineMismatchError(1000, 2000);
  assert.match(error.message, /1000/);
  assert.match(error.message, /2000/);
});

test('an SDK version error names the version that it needs', () => {
  const error = new SdkVersionError('17.0.1', 16, 3);
  assert.equal(error.found, '17.0.1');
  assert.equal(error.expectedMajor, 16);
  assert.equal(error.expectedMinorMin, 3);
});

test('an amount window error names the amount and the cap', () => {
  const error = new AmountWindowError(2_000_000_000n, 1_000_000_000n);
  assert.equal(error.amount, 2_000_000_000n);
  assert.equal(error.maxAmount, 1_000_000_000n);
});
