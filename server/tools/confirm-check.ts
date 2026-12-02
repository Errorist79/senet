/**
 * Drive the merchant screen through all three states of a confirmation.
 *
 * A submission that returns says the network accepted a transaction. Only the
 * contract's event says that the payment happened. The screen once said `paid`
 * on the strength of the first. It now waits for the second, and this check
 * exists for that reason.
 *
 * Each run begins from a submitted payment with no confirmation yet. That is
 * the state a merchant is in when they look at the screen.
 *
 * The third state is the one that matters here. A bound long enough that it
 * never fires is a state that no check can reach, and a person would meet it
 * first. This check reaches it on purpose, and it holds the feed silent to do
 * so.
 *
 * The check signs an XLM voucher by default. `--asset USDC` signs a USDC
 * voucher instead. Either way, the screen must name the asset of the event
 * in its confirmation, and it must refuse an event of the other contract.
 *
 *   CHROME_PATH=/path/to/chrome npm run confirm-check --workspace @senet/server -- [--asset XLM|USDC]
 */
import { createServer } from 'node:http';
import { existsSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Keypair, Networks } from '@stellar/stellar-sdk';
import { launch } from 'puppeteer-core';
import {
  LIFETIMES,
  TESTNET_CONFIGS,
  configForAsset,
  ed25519Signer,
  encodeVoucher,
  randomNonce,
  randomVoucherId,
  signVoucher,
} from 'senet-voucher';
import { contractReply } from '../src/index.js';
import { readArguments, required } from './check-run.js';
import { serveBuiltApplication } from './serve-build.js';

const HERE = dirname(fileURLToPath(import.meta.url));
const DIST = resolve(HERE, '..', '..', '..', 'app', 'dist');

/** How long the check waits for a state that should arrive in seconds. */
const STEP_TIMEOUT_MS = 60_000;

/** What the feed reports that the chain published, when it reports at all. */
const OLD_HASH = '44b7f187cb84a113401795268092570c86b7743828464e561ffca759b3ef3514';
const SUBMITTED_HASH = '0000000000000000000000000000000000000000000000000000000000000001';
const RECIPIENT = 'GC45NTB4OWWPE5FTJ5DI3IHLLGVNB3VCGFANCFAHKFVIVRK6C2PHLSSZ';

/** The ledger that the stub service reports, so the voucher outlives it. */
const LEDGER = 4507468;

/** The text of the confirmation line, whatever state it is in. */
async function confirmationLine(
  page: Awaited<ReturnType<Awaited<ReturnType<typeof launch>>['newPage']>>,
): Promise<string> {
  return page.evaluate(
    () => document.querySelector('.confirming, .confirmed')?.textContent ?? '',
  );
}

async function main(): Promise<void> {
  const chromePath = required('CHROME_PATH');
  if (!existsSync(join(DIST, 'index.html'))) {
    throw new Error(`${DIST} holds no build. Run the application build first.`);
  }

  // A real voucher, signed here, so that the screen runs its own decode and
  // its own submission. A check that reached into the screen and drew a result
  // would prove that a drawing works. It would prove nothing about the path
  // that a merchant takes.
  const payer = Keypair.random();
  const { assetCode } = readArguments(process.argv.slice(2));
  const voucherConfig = configForAsset(TESTNET_CONFIGS, assetCode);
  // The event of the other contract, which the screen must not take for this payment.
  const other = TESTNET_CONFIGS.find((one) => one.contractId !== voucherConfig.contractId);
  if (other === undefined) throw new Error('the library accepts one contract, and the check needs two');
  const voucher = {
    payer: payer.publicKey(),
    amount: 5_000_000n,
    voucherId: randomVoucherId(),
    expireAt: LEDGER + LIFETIMES['15m'],
  };
  const entry = await signVoucher(
    voucherConfig,
    voucher,
    randomNonce(),
    ed25519Signer(voucherConfig, payer.secret()),
  );
  const payload = Buffer.from(encodeVoucher(voucherConfig, entry)).toString('base64');
  const voucherId = voucher.voucherId.toString();

  const correct = {
    voucher_id: voucherId,
    payer: payer.publicKey(),
    recipient: RECIPIENT,
    amount: voucher.amount.toString(),
    contract_id: voucherConfig.contractId,
    asset_code: voucherConfig.assetCode,
    expire_at: voucher.expireAt,
    tx_hash: SUBMITTED_HASH,
    ledger: LEDGER + 1,
    ledger_closed_at: '2026-09-05T00:00:05Z',
    event_id: 'e1',
  };
  let confirmation: typeof correct | null = null;
  let submissionHash: string | null = SUBMITTED_HASH;
  let requestedHash: string | null = null;
  const service = createServer((request, response) => {
    const url = new URL(request.url ?? '/', 'http://localhost');
    const send = (value: unknown): void => {
      response.writeHead(200, { 'Content-Type': 'application/json' });
      response.end(JSON.stringify(value));
    };
    if (url.pathname === '/api/config') {
      send({
        network: Networks.TESTNET,
        networkTag: 'testnet',
        rpcUrl: 'https://soroban-testnet.stellar.org',
        walletWasmHash: '00',
        contracts: TESTNET_CONFIGS.map(contractReply),
      });
      return;
    }
    if (url.pathname === '/api/ledger') {
      send({ sequence: LEDGER, readAtIso: '2026-09-05T00:00:00Z' });
      return;
    }
    if (url.pathname === '/api/redeem') {
      send({
        outcome: 'SUCCESS',
        stage: 'poll',
        hash: submissionHash,
        ledger: LEDGER + 1,
        feeChargedStroops: '47743',
        voucherId,
        contractId: voucherConfig.contractId,
        assetCode: voucherConfig.assetCode,
        amount: voucher.amount.toString(),
        payer: payer.publicKey(),
        recipient: RECIPIENT,
      });
      return;
    }
    if (url.pathname === '/api/redemption') {
      requestedHash = url.searchParams.get('txHash');
      send({
        voucherId: voucherId,
        redemption: confirmation,
      });
      return;
    }
    if (url.pathname.startsWith('/api/')) {
      send({});
      return;
    }
    serveBuiltApplication(DIST, request, response);
  });
  await new Promise<void>((up) => service.listen(0, '127.0.0.1', up));
  const address = service.address();
  if (address === null || typeof address === 'string') throw new Error('the service took no port');
  const origin = `http://localhost:${address.port}`;
  console.log(`origin     ${origin}`);

  const browser = await launch({
    executablePath: chromePath,
    args: ['--no-sandbox', '--disable-dev-shm-usage'],
  });
  try {
    const page = await browser.newPage();
    // A check that hides why the screen did nothing turns one failure into a
    // second investigation.
    page.on('console', (message) => console.log(`  page: ${message.text()}`));
    page.on('pageerror', (failure: unknown) =>
      console.log(`  page error: ${failure instanceof Error ? failure.message : String(failure)}`),
    );
    await page.goto(`${origin}#merchant`, { waitUntil: 'load' });

    /** Take the payment the way a merchant takes it, by the pasted code. */
    async function submit(): Promise<void> {
      await page.waitForSelector('#merchant-payload', { timeout: STEP_TIMEOUT_MS });
      await page.evaluate(
        (values: { recipient: string; payload: string }) => {
          const details = document.querySelector('#screen-merchant details');
          if (details instanceof HTMLDetailsElement) details.open = true;
          const set = (id: string, value: string): void => {
            const field = document.getElementById(id);
            if (!(field instanceof HTMLInputElement) && !(field instanceof HTMLTextAreaElement)) {
              throw new Error(`the screen holds no field ${id}`);
            }
            field.value = value;
            field.dispatchEvent(new Event('input', { bubbles: true }));
          };
          set('merchant-recipient', values.recipient);
          set('merchant-payload', values.payload);
        },
        { recipient: RECIPIENT, payload },
      );
      await page.click('#screen-merchant details .submit');
      await page.waitForSelector('#merchant-result .result', { timeout: STEP_TIMEOUT_MS });
      const said = await page.evaluate(() => {
        const box = document.querySelector('#merchant-result .result');
        return {
          title: box?.querySelector('.result-title')?.textContent ?? '',
          advice: box?.querySelector('.result-advice')?.textContent ?? '',
          take: box?.querySelector('.submit')?.textContent ?? '',
        };
      });
      console.log(`offered    ${said.title}: ${said.advice}, ${said.take}`);
      // A merchant reads the asset and the amount before the press that pays.
      if (!said.title.includes(voucherConfig.assetCode) || !said.take.includes(voucherConfig.assetCode)) {
        throw new Error(`the screen offers "${said.title}" and "${said.take}" without the asset`);
      }
      // The paste shows what the voucher is worth. Taking it is a second
      // press, which is the one a merchant makes.
      await page.click('#merchant-result .submit');
      await page.waitForSelector('#merchant-result .result-good, #merchant-result .result-bad', {
        timeout: STEP_TIMEOUT_MS,
      });
      const outcome = await page.evaluate(
        () => document.querySelector('#merchant-result .result-title')?.textContent ?? '',
      );
      console.log(`took       ${outcome}`);
    }

    // The first state: submitted, and the chain has not spoken.
    await submit();
    await page.waitForSelector('.confirming', { timeout: STEP_TIMEOUT_MS });
    const waiting = await confirmationLine(page);
    console.log(`waiting    ${waiting}`);
    if (!waiting.includes('Waiting for the chain')) {
      throw new Error(`the screen says ${waiting} while it waits`);
    }

    const mismatches = [
      { ...correct, tx_hash: OLD_HASH },
      { ...correct, voucher_id: `${voucherId}0` },
      { ...correct, payer: RECIPIENT },
      { ...correct, recipient: payer.publicKey() },
      { ...correct, amount: '1' },
      { ...correct, contract_id: other.contractId },
      { ...correct, asset_code: other.assetCode },
    ];
    for (const mismatch of mismatches) {
      confirmation = mismatch;
      // The next request proves that the screen processed the previous reply.
      await page.waitForResponse((response) => response.url().includes('/api/redemption?'));
      await Promise.race([
        page.waitForRequest((request) => request.url().includes('/api/redemption?')),
        page.waitForSelector('.confirmed'),
      ]);
      if (await page.$('.confirmed') !== null) {
        throw new Error(`the screen confirmed a different payment: ${JSON.stringify(mismatch)}`);
      }
    }
    console.log('mismatches rejected for hash, voucher, payer, recipient, amount, contract and asset');
    if (requestedHash !== SUBMITTED_HASH) throw new Error('the feed request omits the payment hash');

    confirmation = correct;
    await page.waitForSelector('.confirmed', { timeout: STEP_TIMEOUT_MS });
    const confirmed = await confirmationLine(page);
    console.log(`confirmed  ${confirmed}`);
    if (!confirmed.includes(voucherConfig.assetCode)) {
      throw new Error(`the screen confirms "${confirmed}" without the asset of the event`);
    }
    const shown = await page.evaluate(() => {
      const rows = Array.from(document.querySelectorAll('#merchant-result .detail'));
      const row = rows.find(
        (one) => one.querySelector('.detail-label')?.textContent === 'Confirmed hash',
      );
      const value = row?.querySelector('.detail-value');
      return value instanceof HTMLElement ? (value.dataset['full'] ?? '') : '';
    });
    console.log(`hash       ${shown}`);
    if (shown !== SUBMITTED_HASH) {
      throw new Error(`the screen shows ${shown}, but this payment has hash ${SUBMITTED_HASH}`);
    }

    // The third state: the feed never speaks. This is why the bound is short
    // enough to reach.
    confirmation = null;
    await page.reload({ waitUntil: 'load' });
    await submit();
    await page.waitForFunction(
      () => (document.querySelector('.confirming')?.className ?? '').includes('confirming-late'),
      { timeout: STEP_TIMEOUT_MS },
    );
    const late = await confirmationLine(page);
    console.log(`late       ${late}`);
    if (late.toLowerCase().includes('failed')) {
      throw new Error('the screen calls a successful submission a failure');
    }
    if (!late.includes('has not confirmed it yet')) {
      throw new Error(`the screen says ${late} when the feed never speaks`);
    }

    submissionHash = null;
    confirmation = correct;
    requestedHash = null;
    await page.reload({ waitUntil: 'load' });
    await submit();
    await page.waitForSelector('.confirming-late', { timeout: STEP_TIMEOUT_MS });
    if (await page.$('.confirmed') !== null || requestedHash !== null) {
      throw new Error('the screen confirms without a submission hash');
    }
    console.log('a missing submission hash remains unconfirmed');
    console.log('the screen confirms from the chain, and it stops waiting with words');
  } finally {
    await browser.close();
    service.close();
  }
}

await main();
