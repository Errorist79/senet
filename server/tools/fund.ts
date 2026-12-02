import { setTimeout as pause } from 'node:timers/promises';
import {
  Address,
  Contract,
  Keypair,
  TransactionBuilder,
  nativeToScVal,
  rpc,
} from '@stellar/stellar-sdk';
import { TRANSFER_FUNCTION, TX_TIMEOUT_SECONDS } from 'senet-voucher';
import type { VoucherConfig } from 'senet-voucher';
import type { Page } from 'puppeteer-core';
import {
  FUND_CONFIRM_ATTEMPTS,
  FUND_CONFIRM_INTERVAL_MS,
  INCLUSION_FEE_STROOPS,
  POLL_ATTEMPTS,
  POLL_INTERVAL_MS,
  accountTrustline,
  trustlineRefusal,
} from '../src/index.js';
import { STEP_TIMEOUT_MS, required } from './check-run.js';

/**
 * How a check funds a new passkey account in the asset of its run.
 *
 * The funding service of the test network sends XLM only. So a run in a
 * classic asset needs a distributor. That is a classic account that holds the
 * asset and sends it to the new account.
 */

/** The variable that holds the secret of the distributor. */
const DISTRIBUTOR_VARIABLE = 'USDC_DISTRIBUTOR_SECRET';

/** The distributor of a classic asset, or nothing for the native asset. */
export function distributorFor(voucherConfig: VoucherConfig): Keypair | null {
  if (voucherConfig.assetIssuer === null) return null;
  return Keypair.fromSecret(required(DISTRIBUTOR_VARIABLE));
}

/**
 * Refuse a run whose distributor holds less than the run sends.
 *
 * This reads the trustline before the run creates an account, so a refusal
 * here costs no fee.
 */
export async function assertDistributorHolds(
  horizonUrl: string,
  voucherConfig: VoucherConfig,
  distributor: Keypair,
  amount: bigint,
): Promise<void> {
  if (voucherConfig.assetIssuer === null) return;
  const held = await accountTrustline(
    horizonUrl,
    distributor.publicKey(),
    voucherConfig.assetCode,
    voucherConfig.assetIssuer,
  );
  if (held === null || held.balance < amount) {
    throw new Error(
      `${DISTRIBUTOR_VARIABLE} names ${distributor.publicKey()}, which holds ` +
        `${held === null ? `no ${voucherConfig.assetCode} trustline` : `${held.balance} units`}. ` +
        `The run needs ${amount} units of ${voucherConfig.assetCode}.`,
    );
  }
}

/**
 * Refuse a run that would spend a fee and then fail for want of a trustline.
 *
 * Both checks run before the account exists, so a refusal here costs nothing:
 *
 * - The merchant must be able to receive the asset. The service applies the
 *   same rule, and this reads the trustline through the same reader.
 * - For a classic asset, the distributor must hold enough to fund the account.
 */
export async function assertReady(
  horizonUrl: string,
  voucherConfig: VoucherConfig,
  merchant: string,
  distributor: Keypair | null,
  funding: bigint,
): Promise<void> {
  const refusal = await trustlineRefusal(voucherConfig, merchant, (address, code, issuer) =>
    accountTrustline(horizonUrl, address, code, issuer),
  );
  if (refusal !== null) {
    throw new Error(
      `MERCHANT_ADDRESS ${merchant} cannot receive ${voucherConfig.assetCode}: ${refusal}. ` +
        `Add an authorized ${voucherConfig.assetCode} trustline to that account, ` +
        `or name another merchant.`,
    );
  }
  if (distributor !== null) {
    await assertDistributorHolds(horizonUrl, voucherConfig, distributor, funding);
  }
}

/**
 * Send the asset of a classic issuer from the distributor to a contract.
 *
 * A contract keeps its balance inside the asset contract and holds no
 * trustline, so the transfer is a call of that contract. The distributor is
 * the source of the transaction, and the source authorizes its own transfer.
 * The call therefore needs no authorization entry of its own.
 *
 * @returns the hash of the transaction that moved the funds
 */
export async function fundContract(
  server: rpc.Server,
  voucherConfig: VoucherConfig,
  distributor: Keypair,
  to: string,
  amount: bigint,
): Promise<string> {
  const source = await server.getAccount(distributor.publicKey());
  const transaction = new TransactionBuilder(source, {
    fee: INCLUSION_FEE_STROOPS.toString(),
    networkPassphrase: voucherConfig.network,
  })
    .addOperation(
      new Contract(voucherConfig.tokenId).call(
        TRANSFER_FUNCTION,
        new Address(distributor.publicKey()).toScVal(),
        new Address(to).toScVal(),
        nativeToScVal(amount, { type: 'i128' }),
      ),
    )
    .setTimeout(TX_TIMEOUT_SECONDS)
    .build();
  const simulation = await server.simulateTransaction(transaction);
  if (rpc.Api.isSimulationError(simulation)) {
    throw new Error(
      `the ${voucherConfig.assetCode} transfer to ${to} failed in simulation: ` +
        `${simulation.error.split('\n', 1)[0] ?? simulation.error}`,
    );
  }
  const prepared = rpc.assembleTransaction(transaction, simulation).build();
  prepared.sign(distributor);
  const sent = await server.sendTransaction(prepared);
  if (sent.status === 'ERROR') {
    throw new Error(`the network refused the ${voucherConfig.assetCode} transfer ${sent.hash}`);
  }
  const applied = await server.pollTransaction(sent.hash, {
    attempts: POLL_ATTEMPTS,
    sleepStrategy: () => POLL_INTERVAL_MS,
  });
  if (applied.status !== rpc.Api.GetTransactionStatus.SUCCESS) {
    throw new Error(`the ${voucherConfig.assetCode} transfer ${sent.hash} ended ${applied.status}`);
  }
  return sent.hash;
}

/** Whether a balance row shows an amount above zero. */
function holdsSome(shown: string): boolean {
  const figure = /^[0-9.]+/.exec(shown);
  return figure !== null && /[1-9]/.test(figure[0]);
}

/**
 * Wait until a screen shows an amount above zero in the balance row of an asset.
 *
 * A screen reads its balances when it opens, and not after. The check
 * therefore opens it again between two looks, and it gives up in the end.
 *
 * @returns the text that the row showed
 */
export async function waitForBalance(
  page: Page,
  screen: 'account' | 'payer',
  assetCode: string,
): Promise<string> {
  const rowId = `${screen}-balance-${assetCode.toLowerCase()}`;
  let shown = '';
  for (let attempt = 1; attempt <= FUND_CONFIRM_ATTEMPTS; attempt += 1) {
    await page.click(`#nav-${screen}`);
    // The read of the screen runs after the click, so the look waits for it.
    await pause(FUND_CONFIRM_INTERVAL_MS);
    shown = await page.evaluate(
      (id: string) => document.querySelector(`#${id} .detail-value`)?.textContent ?? '',
      rowId,
    );
    if (holdsSome(shown)) return shown;
  }
  throw new Error(`#${rowId} still shows "${shown}" after the funds reached a ledger`);
}

/** What one funding did. */
export interface Funding {
  /** The transfer from the distributor, or nothing when the funding service paid. */
  readonly hash: string | null;
  /** What the payer screen showed in the balance row of the asset. */
  readonly shown: string;
}

/**
 * Fund the account that the account screen shows, and wait for the payer screen to show it.
 *
 * The account screen must show the new account when this starts. For XLM,
 * the check presses the button of that screen that asks for test XLM, as a person does. For
 * a classic asset, the distributor sends `amount` to the account. The call
 * leaves the payer screen open.
 */
export async function fundAccount(
  page: Page,
  server: rpc.Server,
  voucherConfig: VoucherConfig,
  distributor: Keypair | null,
  account: string,
  amount: bigint,
): Promise<Funding> {
  let hash: string | null = null;
  if (distributor === null) {
    await page.click('#account-panel .submit-quiet');
    await page.waitForFunction(
      () => /^[1-9]/.test(document.querySelector('#account-balance-xlm .detail-value')?.textContent ?? ''),
      { timeout: STEP_TIMEOUT_MS },
    );
  } else {
    hash = await fundContract(server, voucherConfig, distributor, account, amount);
  }
  const shown = await waitForBalance(page, 'payer', voucherConfig.assetCode);
  return { hash, shown };
}
