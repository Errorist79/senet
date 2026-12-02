import assert from 'node:assert/strict';
import test from 'node:test';
import type { TestContext } from 'node:test';
import { Keypair } from '@stellar/stellar-sdk';
import { parseAmount } from 'senet-voucher';
import { HorizonUnavailableError, accountBalanceStroops, waitForFunds } from '../src/index.js';

/**
 * The wait for funds against a Horizon that the test scripts.
 *
 * Each case replaces the global `fetch` with one that gives a list of replies
 * in order, so no case reads the network.
 */

const HORIZON_URL = 'https://horizon.invalid';
const ADDRESS = Keypair.random().publicKey();
const BALANCE = '10000.0000000';
const ATTEMPTS = 3;

/** A reply that the scripted Horizon gives: an HTTP status, or no connection. */
type Reply = number | 'offline';

/** Give each request the next reply, and repeat the last one. Count the requests. */
function horizon(t: TestContext, replies: readonly Reply[]): () => number {
  let calls = 0;
  t.mock.method(globalThis, 'fetch', async () => {
    const reply = replies[Math.min(calls, replies.length - 1)];
    calls += 1;
    if (reply === undefined) throw new Error('the test scripted no reply');
    if (reply === 'offline') throw new TypeError('fetch failed');
    const account = { balances: [{ asset_type: 'native', balance: BALANCE }] };
    return new Response(reply === 200 ? JSON.stringify(account) : null, { status: reply });
  });
  return () => calls;
}

function waitForBalance(): Promise<bigint | null> {
  return waitForFunds(() => accountBalanceStroops(HORIZON_URL, ADDRESS), ATTEMPTS, 0);
}

test('a Horizon 503 during the wait leads to another read, and the wait returns the funds', async (t) => {
  const calls = horizon(t, [503, 200]);
  assert.equal(await waitForBalance(), parseAmount(BALANCE));
  assert.equal(calls(), 2);
});

test('a request that never reaches Horizon leads to another read', async (t) => {
  const calls = horizon(t, ['offline', 200]);
  assert.equal(await waitForBalance(), parseAmount(BALANCE));
  assert.equal(calls(), 2);
});

test('a 404 is a definite answer, and the read returns no account after one request', async (t) => {
  const calls = horizon(t, [404]);
  assert.equal(await accountBalanceStroops(HORIZON_URL, ADDRESS), null);
  assert.equal(calls(), 1);
});

test('a failure that is not transient stops the wait after one request', async (t) => {
  const calls = horizon(t, [400]);
  await assert.rejects(waitForBalance(), (error: unknown) => {
    assert.ok(error instanceof Error);
    assert.ok(!(error instanceof HorizonUnavailableError));
    return true;
  });
  assert.equal(calls(), 1);
});

test('a Horizon that fails on every attempt ends the wait with HorizonUnavailableError', async (t) => {
  const calls = horizon(t, [503]);
  await assert.rejects(waitForBalance(), HorizonUnavailableError);
  assert.equal(calls(), ATTEMPTS);
});
