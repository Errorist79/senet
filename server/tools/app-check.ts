/**
 * Drive the application in a real browser, and record what it produced.
 *
 * The check serves the built application and the service from one origin. In
 * one browser session it does what a payer and a merchant do:
 *
 * 1. It creates a passkey account. A virtual authenticator answers each
 *    passkey prompt.
 * 2. It funds the account with the asset of the run.
 * 3. It mints one voucher of that asset on the payer screen.
 * 4. It pastes the code into the merchant screen and takes the payment.
 * 5. It reads the event of the payment, as the listener does, and waits for
 *    the merchant screen to confirm the payment from that event.
 *
 * The record keeps what the screens showed, and what the service answered for
 * the deployment and for the redemption. The record is what a person sees,
 * and not what a script calls.
 *
 *   ENV_FILE=/path/to/.env CHROME_PATH=/path/to/chrome \
 *     npm run app-check --workspace @senet/server -- [--asset XLM|USDC] [out.json]
 *
 * A run for USDC puts the asset in the name of its record. One run therefore
 * never overwrites the record of the other.
 */
import { dirname, join, resolve } from 'node:path';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { setTimeout as pause } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { StrKey, rpc } from '@stellar/stellar-sdk';
import { STORAGE_KEYS, configForAsset, parseAmount } from 'senet';
import type { VoucherConfig } from 'senet';
import { launch } from 'puppeteer-core';
import type { Page } from 'puppeteer-core';
import {
  FeePayer,
  POLL_ATTEMPTS,
  POLL_INTERVAL_MS,
  createApiHandler,
  loadEnvFile,
  postToWebhook,
  readConfig,
  readListenerConfig,
  runListener,
} from '../src/index.js';
import type { Deliver, ListenerParts } from '../src/index.js';
import { addPasskeyAuthenticator, readPanel } from './browser.js';
import {
  FUNDED_VOUCHERS,
  STEP_TIMEOUT_MS,
  VOUCHER_AMOUNT,
  nextReply,
  readArguments,
  readSubmission,
  recordPath,
  required,
} from './check-run.js';
import { assertReady, distributorFor, fundAccount } from './fund.js';
import { serveApplication } from './serve-build.js';

/** The record file of a run that names none, for the XLM run. */
const DEFAULT_RECORD = 'app-check.json';

/** The service route that stores a redemption which the listener read. */
const REDEMPTION_ROUTE = '/api/redemption';

/** The line of the merchant screen that states the confirmation, in either final state. */
const CONFIRMATION_DONE = '#merchant-result .confirmed, #merchant-result .confirming-late';

const HERE = dirname(fileURLToPath(import.meta.url));
const DIST = resolve(HERE, '..', '..', '..', 'app', 'dist');

/**
 * The names of the rows that this tool writes, when they can be known.
 *
 * They cannot. The run mints a voucher and deploys an account, and each row
 * takes its name from one of those. Both names arrive with the run itself.
 * This answer therefore names nothing and succeeds, and the reproducibility
 * check exempts the rows on that basis.
 *
 * The answer comes before the tool reads anything. A question about what a
 * command produces needs no keys, no network and no environment file. The
 * reader who asks it is a person with a fresh clone, and that person holds no
 * build either. **A listing must answer from the export alone.**
 */
function answerListing(): void {
  if (!process.argv.includes('--list')) return;
  process.exit(0);
}

answerListing();

/** The code of the newest voucher of one asset that the application stored. */
async function storedPayload(page: Page, storageKey: string, assetCode: string): Promise<string> {
  const payload = await page.evaluate(
    (key: string, code: string) => {
      const parsed: unknown = JSON.parse(window.localStorage.getItem(key) ?? '[]');
      if (!Array.isArray(parsed)) return null;
      for (const one of parsed) {
        if (one === null || typeof one !== 'object') continue;
        const fields: Record<string, unknown> = { ...one };
        const value = fields['payloadBase64'];
        if (fields['assetCode'] === code && typeof value === 'string') return value;
      }
      return null;
    },
    storageKey,
    assetCode,
  );
  if (payload === null) throw new Error(`the application stored no ${assetCode} voucher`);
  return payload;
}

/** What the listener pass of the run delivered. */
interface Delivery {
  readonly webhookUrl: string;
  readonly delivered: number;
  /** The event that no receiver took, when a pass ended on one. */
  readonly stuckOn: string | null;
}

/**
 * Deliver the new redemptions as the listener does, until the merchant screen stops waiting.
 *
 * Each message goes to two receivers. The store of this service is the first,
 * because the merchant screen confirms from that store. `webhookUrl` is the
 * second, and a capture of the webhook record goes there. The listener counts
 * a message as delivered only when both took it. It keeps its position in a
 * file of its own, so the run moves no position of a deployed listener.
 */
async function deliverUntilConfirmed(
  page: Page,
  server: rpc.Server,
  contracts: readonly VoucherConfig[],
  origin: string,
  webhookUrl: string,
  firstLedger: number,
): Promise<Delivery> {
  const toStore = postToWebhook(new URL(REDEMPTION_ROUTE, origin).toString());
  const toWebhook = postToWebhook(webhookUrl);
  const deliver: Deliver = async (message) => (await toStore(message)) && (await toWebhook(message));
  const stateDirectory = mkdtempSync(join(tmpdir(), 'senet-app-check-'));
  const parts: ListenerParts = {
    server,
    contracts,
    statePath: join(stateDirectory, 'listener.json'),
    deliver,
  };
  let delivered = 0;
  let stuckOn: string | null = null;
  try {
    for (let attempt = 1; attempt <= POLL_ATTEMPTS; attempt += 1) {
      const pass = await runListener(parts, 'quiet', firstLedger);
      delivered += pass.delivered;
      stuckOn = pass.stuckOn;
      if ((await page.$(CONFIRMATION_DONE)) !== null) break;
      await pause(POLL_INTERVAL_MS);
    }
  } finally {
    rmSync(stateDirectory, { recursive: true, force: true });
  }
  return { webhookUrl, delivered, stuckOn };
}

async function main(): Promise<void> {
  loadEnvFile();
  const config = readConfig();
  const { assetCode, outPath: named } = readArguments(process.argv.slice(2));
  const voucherConfig = configForAsset(config.vouchers, assetCode);
  const merchant = required('MERCHANT_ADDRESS');
  const chromePath = required('CHROME_PATH');
  // The run reads the webhook address now, so a missing one costs no fee.
  const { webhookUrl } = readListenerConfig();
  const outPath = recordPath(named, DEFAULT_RECORD, voucherConfig.assetCode);
  const funding = parseAmount(VOUCHER_AMOUNT) * FUNDED_VOUCHERS;
  const distributor = distributorFor(voucherConfig);
  if (!StrKey.isValidEd25519PublicKey(merchant) && !StrKey.isValidContract(merchant)) {
    throw new Error(`MERCHANT_ADDRESS ${merchant} is not a G or a C address`);
  }
  await assertReady(config.horizonUrl, voucherConfig, merchant, distributor, funding);

  const server = new rpc.Server(config.rpcUrl);
  const feePayer = await new FeePayer(config).start();
  const served = await serveApplication(DIST, createApiHandler({ config, feePayer, server }));
  console.log(`origin     ${served.origin}`);
  console.log(`asset      ${voucherConfig.assetCode} on ${voucherConfig.contractId}`);

  const browser = await launch({
    executablePath: chromePath,
    args: ['--no-sandbox', '--disable-dev-shm-usage'],
  });
  try {
    const page = await browser.newPage();
    page.on('pageerror', (failure: unknown) =>
      console.log(`  page error: ${failure instanceof Error ? failure.message : String(failure)}`),
    );
    await addPasskeyAuthenticator(page);
    await page.goto(served.origin, { waitUntil: 'load' });
    const workerReady = await page.evaluate(async () => {
      const registration = await navigator.serviceWorker.ready;
      return registration.active !== null;
    });

    // The account. Creation asks for the passkey more than once, and the
    // authenticator answers each prompt. The service reply to the deployment
    // carries the fees, which the screen does not show.
    await page.waitForSelector('#account-create', { timeout: STEP_TIMEOUT_MS });
    const deployReply = nextReply(page, '/api/deploy');
    await page.click('#account-create');
    const deployment = await readSubmission(await deployReply);
    await page.waitForSelector('#account-panel .result-good, #account-panel .result-bad', {
      timeout: STEP_TIMEOUT_MS,
    });
    const account = await readPanel(page, 'account-panel');
    const wallet = account?.values['Address'] ?? '';
    if (account === null || account.title !== 'Your account' || wallet === '') {
      throw new Error(`the account screen said: ${account?.title ?? 'nothing'}. ${account?.advice ?? ''}`);
    }
    console.log(`account    ${wallet}`);
    console.log(`deployed   ${deployment.hash ?? 'none'}, declared ${deployment.declaredFeeStroops ?? '?'}`);

    // The funds, in the asset of the run.
    const funded = await fundAccount(page, server, voucherConfig, distributor, wallet, funding);
    if (funded.hash !== null) console.log(`funded     ${funded.hash}`);
    console.log(`balance    ${funded.shown}`);

    // The mint, which makes no network call.
    await page.select('#payer-asset', voucherConfig.assetCode);
    await page.type('#payer-amount', VOUCHER_AMOUNT);
    await page.click('#payer-mint');
    await page.waitForSelector('#payer-panel .result-good, #payer-panel .result-bad', {
      timeout: STEP_TIMEOUT_MS,
    });
    const minted = await readPanel(page, 'payer-panel');
    if (minted === null || minted.values['Reason'] !== undefined) {
      throw new Error(`the payer screen refused the mint: ${minted?.values['Reason'] ?? 'nothing shown'}`);
    }
    console.log(`minted     ${minted.title}`);
    const payload = await storedPayload(page, STORAGE_KEYS.vouchers, voucherConfig.assetCode);

    // The merchant takes the code by the paste field, and names the merchant
    // account rather than the account that this device holds.
    await page.click('#nav-merchant');
    await page.waitForSelector('#merchant-elsewhere', { visible: true, timeout: STEP_TIMEOUT_MS });
    await page.click('#merchant-elsewhere');
    await page.type('#merchant-recipient', merchant);
    await page.evaluate((code: string) => {
      const details = document.querySelector('#screen-merchant details');
      if (details instanceof HTMLDetailsElement) details.open = true;
      const field = document.getElementById('merchant-payload');
      if (!(field instanceof HTMLTextAreaElement)) throw new Error('the screen holds no paste field');
      field.value = code;
      field.dispatchEvent(new Event('input', { bubbles: true }));
    }, payload);
    await page.click('#screen-merchant details .submit');
    await page.waitForSelector('#merchant-result .result', { timeout: STEP_TIMEOUT_MS });
    const offered = await readPanel(page, 'merchant-result');
    const take = await page.$('#merchant-result .result .submit');
    if (offered === null || take === null) {
      throw new Error(
        `the merchant screen refused the voucher: ${offered?.title ?? 'nothing shown'}, ` +
          `${offered?.values['Reason'] ?? 'no reason'}`,
      );
    }
    const takeLabel = await take.evaluate((button) => button.textContent ?? '');
    console.log(`offered    ${offered.title}, ${takeLabel}`);
    // The listener of the run reads from this ledger, so it reads the event of
    // this payment and little else.
    const firstLedger = (await server.getLatestLedger()).sequence;
    const redeemReply = nextReply(page, '/api/redeem');
    await take.click();
    const redemption = await readSubmission(await redeemReply);
    await page.waitForSelector('#merchant-result .result-good, #merchant-result .result-bad', {
      timeout: STEP_TIMEOUT_MS,
    });

    // The confirmation, which only the contract's event can give.
    let delivery: Delivery | null = null;
    let confirmation: string | null = null;
    if (redemption.outcome === 'SUCCESS') {
      delivery = await deliverUntilConfirmed(
        page,
        server,
        config.vouchers,
        served.origin,
        webhookUrl,
        firstLedger,
      );
      await page.waitForSelector(CONFIRMATION_DONE, { timeout: STEP_TIMEOUT_MS });
      confirmation = await page.evaluate(
        () => document.querySelector('#merchant-result .confirmed')?.textContent ?? null,
      );
    }
    const shown = await readPanel(page, 'merchant-result');
    if (shown === null) throw new Error('the merchant screen showed no result');

    const record = {
      ranAt: new Date().toISOString(),
      origin: served.origin,
      network: voucherConfig.network,
      asset: voucherConfig.assetCode,
      contractId: voucherConfig.contractId,
      serviceWorkerActive: workerReady,
      account: wallet,
      // The merchant is the role, and the recipient is the contract argument
      // that names it. The row keeps the chain's word for the value.
      recipient: merchant,
      voucherId: offered.values['Voucher'] ?? null,
      amount: parseAmount(VOUCHER_AMOUNT).toString(),
      // Every network fee is in XLM, whatever the asset of the voucher.
      deployment,
      funding:
        funded.hash === null ? null : { hash: funded.hash, amount: funding.toString() },
      redemption: { ...redemption, asset: voucherConfig.assetCode },
      takeLabel,
      // The line that the screen wrote from the event, or nothing when the
      // screen stopped waiting first.
      confirmation,
      delivery,
      screens: { account, minted, offered, merchant: shown },
      signedBy: 'a virtual authenticator, which signs a smaller assertion than a phone',
    };
    mkdirSync(dirname(outPath), { recursive: true });
    writeFileSync(outPath, `${JSON.stringify(record, null, 2)}\n`);

    console.log(`worker     ${workerReady ? 'active' : 'not active'}`);
    console.log(`screen     ${shown.title}: ${shown.advice}`);
    console.log(`outcome    ${redemption.outcome ?? redemption.refusal ?? 'none'}`);
    console.log(`hash       ${redemption.hash ?? 'none'}`);
    console.log(
      `fees       redeem declared ${redemption.declaredFeeStroops ?? '?'}, ` +
        `charged ${redemption.feeChargedStroops ?? '?'}`,
    );
    console.log(`confirmed  ${confirmation ?? 'no'}`);
    if (delivery !== null) {
      console.log(
        `webhook    ${delivery.delivered} delivered to ${delivery.webhookUrl}` +
          (delivery.stuckOn === null ? '' : `, refused ${delivery.stuckOn}`),
      );
    }
    console.log(`record written to ${outPath}`);
    const refused = delivery !== null && delivery.stuckOn !== null;
    if (redemption.outcome !== 'SUCCESS' || confirmation === null || refused) {
      process.exitCode = 1;
    }
  } finally {
    await browser.close();
    served.close();
  }
}

await main();
