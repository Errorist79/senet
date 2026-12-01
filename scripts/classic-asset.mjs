// Classic Stellar operations for a classic asset, and one way to send them.
//
// The USDC setup and the deployment check both add trustlines and buy a small
// amount on the order book. They share this file, so the two send the same
// operations and wait for them the same way.

import { Asset, Operation, TransactionBuilder } from '@stellar/stellar-sdk';
import { TX_TIMEOUT_SECONDS } from '@senet/core';
import { INCLUSION_FEE_STROOPS, POLL_ATTEMPTS, POLL_INTERVAL_MS } from '@senet/server';

/** A classic amount carries seven decimal places, for every asset. */
export const UNITS_PER_WHOLE = 10_000_000n;

/**
 * The most XLM that a purchase pays for one whole USDC.
 *
 * On 2026-12-01 the testnet order book sold 10 USDC for about 3.98 XLM. This
 * bound is about 2.5 times that price. A small move of the book still fills,
 * and a fill at a price far from the book fails instead.
 */
export const MAX_XLM_PER_USDC = 1n;

/** An amount in the smallest unit, as the decimal text that an operation takes. */
export function amountText(units) {
  const whole = units / UNITS_PER_WHOLE;
  const fraction = (units % UNITS_PER_WHOLE).toString().padStart(7, '0');
  return `${whole}.${fraction}`;
}

/** Decimal text with up to seven places, as an amount in the smallest unit. */
export function parseAmount(text) {
  const match = /^(\d+)(?:\.(\d{1,7}))?$/.exec(text);
  if (match === null) throw new Error(`${text} is not an amount with at most seven decimal places`);
  const units = BigInt(match[1]) * UNITS_PER_WHOLE + BigInt((match[2] ?? '').padEnd(7, '0'));
  if (units === 0n) throw new Error('the amount is zero');
  return units;
}

/** The operation that adds a trustline for an asset, with the largest limit. */
export function trustOperation(asset) {
  return Operation.changeTrust({ asset });
}

/**
 * The operation that buys an exact amount of an asset with XLM, for the account
 * that sends it.
 *
 * The path is empty, because the order book trades USDC against XLM directly.
 */
export function buyOperation(asset, destination, units) {
  return Operation.pathPaymentStrictReceive({
    sendAsset: Asset.native(),
    sendMax: amountText(units * MAX_XLM_PER_USDC),
    destination,
    destAsset: asset,
    destAmount: amountText(units),
    path: [],
  });
}

/**
 * Sign one transaction, send it, and wait for its ledger.
 *
 * A transaction that does not succeed stops the caller, because each step
 * after it depends on the trustline or the balance that it creates.
 */
export async function submit(chain, transaction, signer, label) {
  transaction.sign(signer);
  const sent = await chain.sendTransaction(transaction);
  if (sent.status !== 'PENDING') {
    throw new Error(`${label}: the network refused the transaction with ${sent.status}`);
  }
  const settled = await chain.pollTransaction(sent.hash, {
    attempts: POLL_ATTEMPTS,
    sleepStrategy: () => POLL_INTERVAL_MS,
  });
  if (settled.status !== 'SUCCESS') {
    throw new Error(`${label}: transaction ${sent.hash} ended with ${settled.status}`);
  }
  return sent.hash;
}

/** Build one classic transaction from the signer's account, and submit it. */
export async function sendClassic(chain, network, signer, operations, label) {
  const source = await chain.getAccount(signer.publicKey());
  const builder = new TransactionBuilder(source, {
    fee: INCLUSION_FEE_STROOPS.toString(),
    networkPassphrase: network,
  });
  for (const operation of operations) builder.addOperation(operation);
  return submit(chain, builder.setTimeout(TX_TIMEOUT_SECONDS).build(), signer, label);
}
