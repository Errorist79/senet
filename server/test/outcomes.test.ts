import assert from 'node:assert/strict';
import test from 'node:test';
import { Address, Keypair, Networks, nativeToScVal, xdr } from '@stellar/stellar-sdk';
import { TESTNET_CONFIGS, TESTNET_USDC_CONFIG, nativeTokenId } from 'senet-voucher';
import {
  OUTCOMES,
  classify,
  classifyHostErrors,
  errorText,
  hostErrors,
} from '../src/index.js';
import type { HostError, TransferContext } from '../src/index.js';
import { readHostFailures } from './fixtures.js';

const failures = readHostFailures();
const TOKEN = nativeTokenId(Networks.TESTNET);
/** A request that moves one of the two testnet tokens, XLM first, to no named recipient. */
const TRANSFER: TransferContext = { tokenIds: [TOKEN, TESTNET_USDC_CONFIG.tokenId], recipient: null };

/** The typed error that the host raised outermost, which names the failure. */
function outermost(name: string): { type: string; code: string | number | null } {
  const failure = failures[name];
  assert.ok(failure !== undefined, `the fixture ${name} is missing`);
  const found = hostErrors(failure.events);
  assert.ok(found.length > 0, `${name} carries no typed host error`);
  const last = found[found.length - 1];
  assert.ok(last !== undefined);
  return { type: last.type, code: last.code };
}

/** Classify one recorded failure. */
function classifyFixture(name: string): ReturnType<typeof classify> {
  const failure = failures[name];
  assert.ok(failure !== undefined, `the fixture ${name} is missing`);
  return classify(failure.error, failure.events, TRANSFER);
}

test('a consumed nonce is sceAuth and scecExistingValue', () => {
  assert.deepEqual(outermost('nonceConsumed'), {
    type: 'sceAuth',
    code: 'scecExistingValue',
  });
  assert.equal(classifyFixture('nonceConsumed').outcome, 'NONCE_CONSUMED');
});

test('an expired signature is sceAuth and scecInvalidInput', () => {
  assert.deepEqual(outermost('authExpired'), {
    type: 'sceAuth',
    code: 'scecInvalidInput',
  });
  assert.equal(classifyFixture('authExpired').outcome, 'AUTH_EXPIRED');
});

test('a wrong signature reads the outermost error, not the inner contract code', () => {
  const failure = failures['badSignature'];
  assert.ok(failure !== undefined);
  const found = hostErrors(failure.events);
  assert.equal(found[0]?.type, 'sceContract', 'the account contract refuses first');
  assert.deepEqual(outermost('badSignature'), {
    type: 'sceAuth',
    code: 'scecInvalidAction',
  });
  assert.equal(classifyFixture('badSignature').outcome, 'BAD_SIGNATURE');
});

test('a short payer balance names the contract that refused first', () => {
  const failure = failures['payerInsufficientBalance'];
  assert.ok(failure !== undefined);
  const found = hostErrors(failure.events);
  assert.equal(found[0]?.contractId, TOKEN);
  const got = classifyFixture('payerInsufficientBalance');
  assert.equal(got.outcome, 'PAYER_INSUFFICIENT_BALANCE');
  assert.equal(got.contractErrorCode, 10);
  assert.equal(got.errorOrigin, TOKEN);
});

test('another contract that raises the same code is a contract rejection', () => {
  const failure = failures['payerInsufficientBalance'];
  assert.ok(failure !== undefined);
  // The same events, read by a service configured for a different token.
  const got = classify(failure.error, failure.events, {
    tokenIds: [nativeTokenId(Networks.PUBLIC)],
    recipient: null,
  });
  assert.equal(got.outcome, 'CONTRACT_REJECTED');
});

test('a refusal from any accepted token is a short balance, wherever that token sits in the list', () => {
  const failure = failures['payerInsufficientBalance'];
  assert.ok(failure !== undefined);
  const got = classify(failure.error, failure.events, {
    tokenIds: [TESTNET_USDC_CONFIG.tokenId, TOKEN],
    recipient: null,
  });
  assert.equal(got.outcome, 'PAYER_INSUFFICIENT_BALANCE');
});

test('the typed error wins when the message says something else', () => {
  const failure = failures['nonceConsumed'];
  assert.ok(failure !== undefined);
  const got = classify('HostError: Error(Contract, #5)', failure.events, TRANSFER);
  assert.equal(got.outcome, 'NONCE_CONSUMED');
});

test('the message fallback runs when no event carries a typed error', () => {
  assert.equal(classify('txBadSeq', null, TRANSFER).outcome, 'BAD_SEQUENCE');
  assert.equal(classify('txFailed', null, TRANSFER).outcome, 'APPLY_FAILED');
  assert.equal(classify('txInsufficientBalance', null, TRANSFER).outcome, 'FEE_PAYER_UNDERFUNDED');
  assert.equal(classify('TRY_AGAIN_LATER', null, TRANSFER).outcome, 'TIMEOUT');
  assert.equal(classify('Error(Auth, ExistingValue)', null, TRANSFER).outcome, 'NONCE_CONSUMED');
  assert.equal(classify('Error(Auth, InvalidAction)', null, TRANSFER).outcome, 'BAD_SIGNATURE');
});

test('an expired signature needs the message that names the expiry', () => {
  assert.equal(
    classify('HostError: Error(Auth, InvalidInput)\nsignature has expired', null, TRANSFER).outcome,
    'AUTH_EXPIRED',
  );
  assert.equal(
    classify('HostError: Error(Auth, InvalidInput)', null, TRANSFER).outcome,
    'UNKNOWN',
  );
});

test('a contract error in the message keeps its code', () => {
  const got = classify('HostError: Error(Contract, #7)', null, TRANSFER);
  assert.equal(got.outcome, 'CONTRACT_REJECTED');
  assert.equal(got.contractErrorCode, 7);
});

test('a failure that nothing matches is UNKNOWN, never a guess', () => {
  assert.equal(classify('something new', null, TRANSFER).outcome, 'UNKNOWN');
  assert.equal(classify('', null, TRANSFER).outcome, 'UNKNOWN');
});

test('an event list that does not decode never throws', () => {
  assert.deepEqual(hostErrors(null), []);
  assert.deepEqual(hostErrors([]), []);
});

test('the outcome list holds no duplicate', () => {
  assert.equal(new Set(OUTCOMES).size, OUTCOMES.length);
});

test('a caught value of any shape yields a message', () => {
  assert.equal(errorText(new Error('a message')), 'a message');
  assert.equal(errorText('a string'), 'a string');
  assert.equal(errorText({ code: 7 }), '{"code":7}');
  assert.equal(errorText(undefined), 'undefined');
  const circular: Record<string, unknown> = {};
  circular['self'] = circular;
  assert.equal(errorText(circular), '[object Object]');
});

/*
 * The codes of the Stellar Asset Contract, as release v30.0.1 of
 * `rs-soroban-env` defines them: 10 is `BalanceError`, 11 is
 * `BalanceDeauthorizedError`, and 13 is `TrustlineMissingError`.
 */
const PAYER = Keypair.random().publicKey();
const RECIPIENT = Keypair.random().publicKey();
const USDC_TOKEN = TESTNET_USDC_CONFIG.tokenId;

/**
 * The errors of one refusal in the USDC token, as the voucher contract passes it on.
 *
 * The token raises the error first and names its arguments. The voucher contract
 * then raises the same code, and its event names no address.
 */
function tokenRefusal(code: number, addresses: readonly string[]): HostError[] {
  return [
    { type: 'sceContract', code, contractId: USDC_TOKEN, addresses },
    { type: 'sceContract', code, contractId: TESTNET_USDC_CONFIG.contractId, addresses: [] },
  ];
}

/** A USDC transfer from the payer to the recipient. */
const TO_RECIPIENT: TransferContext = { tokenIds: [TOKEN, USDC_TOKEN], recipient: RECIPIENT };

test('a missing trustline of the recipient is RECIPIENT_NO_TRUSTLINE', () => {
  const got = classifyHostErrors(tokenRefusal(13, [RECIPIENT]), TO_RECIPIENT);
  assert.equal(got?.outcome, 'RECIPIENT_NO_TRUSTLINE');
  assert.equal(got?.contractErrorCode, 13);
  assert.equal(got?.errorOrigin, USDC_TOKEN);
});

test('a missing trustline of the payer is not a refusal of the recipient', () => {
  // The token reads the trustline of the payer first. Its event then names the
  // payer, and the classifier does not blame the recipient for it.
  assert.equal(classifyHostErrors(tokenRefusal(13, [PAYER]), TO_RECIPIENT)?.outcome, 'UNKNOWN');
});

test('a missing trustline in a request with no recipient stays UNKNOWN', () => {
  assert.equal(classifyHostErrors(tokenRefusal(13, [RECIPIENT]), TRANSFER)?.outcome, 'UNKNOWN');
});

test('the balance error of the token is a short payer balance', () => {
  assert.equal(
    classifyHostErrors(tokenRefusal(10, []), TO_RECIPIENT)?.outcome,
    'PAYER_INSUFFICIENT_BALANCE',
  );
});

test('a deauthorized balance stays UNKNOWN, because its event names neither side', () => {
  const got = classifyHostErrors(tokenRefusal(11, []), TO_RECIPIENT);
  assert.equal(got?.outcome, 'UNKNOWN');
  // The code still reaches the caller, so a person can read it.
  assert.equal(got?.contractErrorCode, 11);
});

test('the same code from a contract that is not a token is a contract rejection', () => {
  const fromVoucher: HostError[] = [
    { type: 'sceContract', code: 13, contractId: TESTNET_USDC_CONFIG.contractId, addresses: [RECIPIENT] },
  ];
  assert.equal(classifyHostErrors(fromVoucher, TO_RECIPIENT)?.outcome, 'CONTRACT_REJECTED');
});

/**
 * One diagnostic error event, as the host writes it.
 *
 * The data of an error event is the message, or a list of the message and the
 * arguments of the error.
 */
function errorEvent(contractId: string | null, code: number, data: xdr.ScVal): xdr.DiagnosticEvent {
  return new xdr.DiagnosticEvent({
    inSuccessfulContractCall: false,
    event: new xdr.ContractEvent({
      ext: new xdr.ExtensionPoint(0),
      contractId: contractId === null ? null : new Address(contractId).toScAddress().contractId(),
      type: xdr.ContractEventType.diagnostic(),
      body: new xdr.ContractEventBody(
        0,
        new xdr.ContractEventV0({
          topics: [xdr.ScVal.scvSymbol('error'), xdr.ScVal.scvError(xdr.ScError.sceContract(code))],
          data,
        }),
      ),
    }),
  });
}

test('the reader takes the account out of the data of a trustline error event', () => {
  // The host writes the data of an error event as the message and then the
  // arguments. The asset contract passes the account as the one argument.
  const event = errorEvent(
    null,
    13,
    xdr.ScVal.scvVec([
      xdr.ScVal.scvString('trustline entry is missing for account'),
      new Address(RECIPIENT).toScVal(),
    ]),
  );
  assert.deepEqual(hostErrors([event]), [
    { type: 'sceContract', code: 13, contractId: null, addresses: [RECIPIENT] },
  ]);
});

/*
 * A voucher above the balance of a passkey payer.
 *
 * A passkey account keeps its balance inside the asset contract. Release
 * v30.0.1 of `rs-soroban-env` refuses a short balance there in
 * `soroban-env-host/src/builtin_contracts/stellar_asset_contract/balance.rs`,
 * lines 180 to 206. It raises `BalanceError`, code 10, with one of two
 * messages. The path is the same for the native asset and for a classic asset.
 */
const PASSKEY_PAYER = Address.contract(Buffer.alloc(32, 7)).toString();
const VOUCHER_UNITS = 5_000_000n;
const TO_RECIPIENT_OF_ANY: TransferContext = {
  tokenIds: TESTNET_CONFIGS.map((one) => one.tokenId),
  recipient: RECIPIENT,
};

/** The two refusals of a contract balance: one that holds too little, and one that holds nothing. */
const SHORT_BALANCES: readonly { readonly message: string; readonly args: readonly xdr.ScVal[] }[] = [
  {
    message: 'balance is not sufficient to spend',
    args: [
      nativeToScVal({
        amount: nativeToScVal(VOUCHER_UNITS - 1n, { type: 'i128' }),
        authorized: nativeToScVal(true),
        clawback: nativeToScVal(false),
      }),
      nativeToScVal(VOUCHER_UNITS, { type: 'i128' }),
    ],
  },
  {
    message: 'zero balance is not sufficient to spend',
    args: [nativeToScVal(VOUCHER_UNITS, { type: 'i128' })],
  },
];

/**
 * The events of one short balance, in the order that the host raises them.
 *
 * The asset contract refuses first. The voucher contract then reports the
 * failed call, and it escalates the same code.
 */
function shortBalanceEvents(
  tokenId: string,
  contractId: string,
  refusal: (typeof SHORT_BALANCES)[number],
): xdr.DiagnosticEvent[] {
  return [
    errorEvent(tokenId, 10, xdr.ScVal.scvVec([xdr.ScVal.scvString(refusal.message), ...refusal.args])),
    errorEvent(
      contractId,
      10,
      xdr.ScVal.scvVec([
        xdr.ScVal.scvString('contract call failed'),
        xdr.ScVal.scvSymbol('transfer'),
        xdr.ScVal.scvVec([
          new Address(PASSKEY_PAYER).toScVal(),
          new Address(RECIPIENT).toScVal(),
          nativeToScVal(VOUCHER_UNITS, { type: 'i128' }),
        ]),
      ]),
    ),
    errorEvent(
      contractId,
      10,
      xdr.ScVal.scvString('escalating error to VM trap from failed host function call: call'),
    ),
  ];
}

/** The error message of a simulation that meets a short balance, in the form that the host writes. */
function shortBalanceText(tokenId: string, message: string): string {
  return (
    'HostError: Error(Contract, #10)\n\nEvent log (newest first):\n' +
    `   0: [Failed Diagnostic Event (not emitted)] contract:${tokenId}, ` +
    `topics:[error, Error(Contract, #10)], data:["${message}", ${VOUCHER_UNITS}]`
  );
}

for (const voucherConfig of TESTNET_CONFIGS) {
  const asset = voucherConfig.assetCode;
  for (const refusal of SHORT_BALANCES) {
    const text = shortBalanceText(voucherConfig.tokenId, refusal.message);

    test(`a short ${asset} balance of a passkey payer is PAYER_INSUFFICIENT_BALANCE (${refusal.message})`, () => {
      const events = shortBalanceEvents(voucherConfig.tokenId, voucherConfig.contractId, refusal);
      const got = classify(text, events, TO_RECIPIENT_OF_ANY);
      assert.equal(got.outcome, 'PAYER_INSUFFICIENT_BALANCE');
      assert.equal(got.contractErrorCode, 10);
      assert.equal(got.errorOrigin, voucherConfig.tokenId);
    });

    test(`the message names a short ${asset} balance when no event arrives (${refusal.message})`, () => {
      const got = classify(text, null, TO_RECIPIENT_OF_ANY);
      assert.equal(got.outcome, 'PAYER_INSUFFICIENT_BALANCE');
      assert.equal(got.contractErrorCode, 10);
    });
  }
}
