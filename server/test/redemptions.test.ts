import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { strict as assert } from 'node:assert';
import { after, test } from 'node:test';
import { Contract, nativeToScVal } from '@stellar/stellar-sdk';
import type { rpc } from '@stellar/stellar-sdk';
import { TESTNET_CONFIGS, TESTNET_USDC_CONFIG, TESTNET_XLM_CONFIG } from 'senet-voucher';
import type { VoucherConfig } from 'senet-voucher';
import { REDEEMED_TOPIC } from '../src/events.js';
import type { RedemptionMessage } from '../src/events.js';
import {
  addRedemption,
  findRedemption,
  readFromChain,
  readStore,
  redemptionStore,
} from '../src/redemptions.js';
import type { RedemptionStore } from '../src/redemptions.js';

/**
 * The store that a merchant screen confirms from.
 *
 * Every case begins from a store that already holds something, because a
 * merchant asking about one voucher is asking a store that holds others. A
 * lookup against an empty store cannot tell a right answer from a lucky one.
 */

const work = mkdtempSync(join(tmpdir(), 'senet-redemptions-'));
after(() => rmSync(work, { recursive: true, force: true }));

let files = 0;
/** A new store file under a service that runs the testnet contracts. */
function newStore(vouchers: readonly VoucherConfig[] = TESTNET_CONFIGS): RedemptionStore {
  files += 1;
  return redemptionStore({ redemptionStorePath: join(work, `store-${files}.json`), vouchers });
}

const PAYER = 'GAF5LEIT3GWHRMYX2UEOVOGCQMDSJVM3A7WSXO3TCC2GRND6EHCLGFXJ';
const MERCHANT = 'GC45NTB4OWWPE5FTJ5DI3IHLLGVNB3VCGFANCFAHKFVIVRK6C2PHLSSZ';

function message(eventId: string, voucherId: string): RedemptionMessage {
  return {
    voucher_id: voucherId,
    payer: PAYER,
    recipient: MERCHANT,
    amount: '5000000',
    contract_id: TESTNET_USDC_CONFIG.contractId,
    asset_code: TESTNET_USDC_CONFIG.assetCode,
    expire_at: 4494629,
    tx_hash: `hash-of-${eventId}`,
    ledger: 4494450,
    ledger_closed_at: '2026-09-04T04:23:57Z',
    event_id: eventId,
  };
}

/** One event, as the network returns it after the SDK parsed it. */
function event(
  id: string,
  voucherId: bigint,
  contractId: string = TESTNET_XLM_CONFIG.contractId,
): rpc.Api.EventResponse {
  return {
    id,
    type: 'contract',
    ledger: 4494450,
    ledgerClosedAt: '2026-09-04T04:23:57Z',
    contractId: new Contract(contractId),
    transactionIndex: 5,
    operationIndex: 0,
    inSuccessfulContractCall: true,
    txHash: `chain-hash-${id}`,
    topic: [
      nativeToScVal(REDEEMED_TOPIC, { type: 'symbol' }),
      nativeToScVal(voucherId, { type: 'u64' }),
    ],
    value: nativeToScVal({
      payer: nativeToScVal(PAYER, { type: 'address' }),
      recipient: nativeToScVal(MERCHANT, { type: 'address' }),
      amount: nativeToScVal(5_000_000n, { type: 'i128' }),
      expire_at: nativeToScVal(4_494_629, { type: 'u32' }),
    }),
  };
}

/** A chain that holds one event in one ledger. */
function chain(events: readonly rpc.Api.EventResponse[]): Pick<rpc.Server, 'getEvents'> {
  return {
    getEvents: () =>
      Promise.resolve({
        events: [...events],
        cursor: 'end',
        latestLedger: 4507159,
        oldestLedger: 4386200,
        latestLedgerCloseTime: '1784671886',
        oldestLedgerCloseTime: '1784066056',
      }),
  };
}

test('a lookup finds the right voucher among others', () => {
  const store = newStore();
  addRedemption(store, message('e1', '111'));
  addRedemption(store, message('e2', '222'));
  addRedemption(store, message('e3', '333'));
  assert.equal(findRedemption(store, '222', 'hash-of-e2')?.event_id, 'e2');
  assert.equal(findRedemption(store, '999', 'hash-of-e2'), null);
});

test('a repeated voucher identifier confirms only its own transaction', () => {
  const store = newStore();
  const first = message('e1', '111');
  const second = { ...message('e2', '111'), recipient: PAYER };
  addRedemption(store, first);
  assert.equal(findRedemption(store, '111', second.tx_hash), null);
  addRedemption(store, second);
  assert.deepEqual(findRedemption(store, '111', second.tx_hash), second);
  assert.deepEqual(findRedemption(store, '111', first.tx_hash), first);
  assert.equal(readStore(store).length, 2);
});

test('the same event twice stores one record and answers the same way', () => {
  const store = newStore();
  addRedemption(store, message('e1', '111'));
  const again = addRedemption(store, message('e1', '111'));
  assert.equal(again.added, false);
  assert.equal(readStore(store).length, 1);
  assert.equal(findRedemption(store, '111', 'hash-of-e1')?.event_id, 'e1');
});

test('a store survives a restart, because it is a file', () => {
  const store = newStore();
  addRedemption(store, message('e1', '111'));
  // No memory carries a value between these two calls, which is the point.
  assert.equal(findRedemption(store, '111', 'hash-of-e1')?.tx_hash, 'hash-of-e1');
});

test('a truncated store reads as empty rather than as a wrong answer', () => {
  const store = newStore();
  writeFileSync(store.path, '{"redemptions":[{"voucher_id":"1');
  assert.deepEqual(readStore(store), []);
});

test('the reader drops a record that no longer fits the shape', () => {
  const store = newStore();
  writeFileSync(store.path, '{"redemptions":[{"voucher_id":"111"},{"nothing":true}]}');
  assert.deepEqual(readStore(store), []);
});

test('a record from before the second asset reads as XLM on the XLM contract of the configuration', () => {
  // The record on disk carries neither the contract nor the asset, as every
  // record did before the service accepted USDC. The service then read the
  // XLM contract that its configuration named, which need not be the default.
  const configured = { ...TESTNET_XLM_CONFIG, contractId: TESTNET_XLM_CONFIG.tokenId };
  const store = newStore([configured, TESTNET_USDC_CONFIG]);
  const { contract_id: _contract, asset_code: _asset, ...old } = message('e1', '111');
  writeFileSync(store.path, `${JSON.stringify({ redemptions: [old] })}\n`);
  assert.deepEqual(readStore(store), [
    { ...old, contract_id: configured.contractId, asset_code: 'XLM' },
  ]);
  assert.equal(findRedemption(store, '111', 'hash-of-e1')?.asset_code, 'XLM');
});

test('a record that names only one of the two new fields does not fit', () => {
  const store = newStore();
  const { asset_code: _asset, ...half } = message('e1', '111');
  writeFileSync(store.path, `${JSON.stringify({ redemptions: [half] })}\n`);
  assert.deepEqual(readStore(store), []);
});

test('the chain decides what a redemption says, and not the caller', async () => {
  const server = chain([event('e1', 111n)]);
  const fromChain = await readFromChain(server, TESTNET_CONFIGS, { eventId: 'e1', ledger: 4494450 });
  // The caller's own account of the payment never reaches the store. These
  // values come from the event, and they differ from the ones a caller sent.
  assert.equal(fromChain?.tx_hash, 'chain-hash-e1');
  assert.equal(fromChain?.voucher_id, '111');
  assert.equal(fromChain?.asset_code, 'XLM');
});

test('the chain read finds a USDC redemption and names its asset', async () => {
  const server = chain([event('e1', 111n), event('e2', 222n, TESTNET_USDC_CONFIG.contractId)]);
  const fromChain = await readFromChain(server, TESTNET_CONFIGS, { eventId: 'e2', ledger: 4494450 });
  assert.equal(fromChain?.contract_id, TESTNET_USDC_CONFIG.contractId);
  assert.equal(fromChain?.asset_code, 'USDC');
});

test('a pointer to an event that the chain does not hold gives nothing', async () => {
  const server = chain([event('e1', 111n)]);
  assert.equal(await readFromChain(server, TESTNET_CONFIGS, { eventId: 'e2', ledger: 4494450 }), null);
});
