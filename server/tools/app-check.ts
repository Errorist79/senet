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
 * `--short-balance` runs another path, for a voucher above the real balance
 * of the payer:
 *
 * 1. It funds the account with 1 unit of a classic asset.
 * 2. It mints two vouchers of 0.6. Each one fits the balance, and the two
 *    together do not.
 * 3. It takes the first payment, and it then offers the second voucher. The
 *    merchant screen must refuse it with `PAYER_INSUFFICIENT_BALANCE`, and the
 *    service must send nothing to the network.
 *
 * The record keeps what the screens showed, and what the service answered.
 * The record is what a person sees, and not what a script calls. The pictures
 * go next to the record.
 *
 *   ENV_FILE=/path/to/.env CHROME_PATH=/path/to/chrome \
 *     npm run app-check --workspace @senet/server -- [--asset XLM|USDC] [--short-balance] [out.json]
 *
 * A run for USDC puts the asset in the name of its record and of each
 * picture. A run with `--short-balance` has a record and pictures of its own.
 * One run therefore never overwrites the files of another.
 */
import { basename, dirname, extname, join, resolve } from 'node:path';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { setTimeout as pause } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { StrKey, rpc } from '@stellar/stellar-sdk';
import { STORAGE_KEYS } from '@senet/storage';
import { configForAsset, parseAmount } from 'senet-voucher';
import type { VoucherConfig } from 'senet-voucher';
import { launch } from 'puppeteer-core';
import type { ElementHandle, Page } from 'puppeteer-core';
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
import type { Deliver, ListenerParts, ServerConfig } from '../src/index.js';
import { addPasskeyAuthenticator, readPanel } from './browser.js';
import type { PanelText } from './browser.js';
import {
  FUNDED_VOUCHERS,
  STEP_TIMEOUT_MS,
  VOUCHER_AMOUNT,
  assetFile,
  nextReply,
  readArguments,
  readSubmission,
  recordPath,
  required,
} from './check-run.js';
import type { Submission } from './check-run.js';
import { assertReady, distributorFor, fundAccount } from './fund.js';
import { serveApplication } from './serve-build.js';

/** The record file of a run that names none, for the XLM run. */
const DEFAULT_RECORD = 'app-check.json';

/** The flag that selects the run for a voucher above the balance of the payer. */
const SHORT_BALANCE_FLAG = '--short-balance';

/** What a short balance run adds to the name of its record, in front of the extension. */
const SHORT_BALANCE_MARK = '-short-balance';

/** The balance that a short balance run gives the payer, as a person types it. */
const SHORT_BALANCE_FUNDING = '1';

/**
 * The amount of each of the two vouchers of a short balance run.
 *
 * Each voucher fits the balance, so the payer screen mints both. The two
 * together pass the balance, so the second payment finds the payer short.
 */
const SHORT_BALANCE_VOUCHER = '0.6';

/** The pictures of a payment run, in the order that the run takes them. */
const PAYMENT_PICTURES = {
  offer: 'app-1-offer.png',
  confirmed: 'app-2-confirmed.png',
} as const;

/** The pictures of a short balance run, in the order that the run takes them. */
const SHORT_BALANCE_PICTURES = {
  offer: 'app-short-balance-1-offer.png',
  refusal: 'app-short-balance-2-refusal.png',
} as const;

/** The service route that stores a redemption which the listener read. */
const REDEMPTION_ROUTE = '/api/redemption';

/** The service route that takes a voucher. */
const REDEEM_ROUTE = '/api/redeem';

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

/** The codes of the vouchers of one asset that the application stored, newest first. */
async function storedPayloads(page: Page, assetCode: string): Promise<string[]> {
  return page.evaluate(
    (key: string, code: string) => {
      const parsed: unknown = JSON.parse(window.localStorage.getItem(key) ?? '[]');
      if (!Array.isArray(parsed)) return [];
      const payloads: string[] = [];
      for (const one of parsed) {
        if (one === null || typeof one !== 'object') continue;
        const fields: Record<string, unknown> = { ...one };
        const value = fields['payloadBase64'];
        if (fields['assetCode'] === code && typeof value === 'string') payloads.push(value);
      }
      return payloads;
    },
    STORAGE_KEYS.vouchers,
    assetCode,
  );
}

/** One voucher that the payer screen minted. */
interface Minted {
  readonly panel: PanelText;
  /** The code of the voucher, which the screen shows only as a picture. */
  readonly payload: string;
}

/**
 * Mint one voucher on the payer screen, which makes no network call.
 *
 * The panel of an earlier voucher carries the same selectors as the new one.
 * The check therefore waits until the stored list grows, and it reads the new
 * code from there.
 */
async function mintVoucher(page: Page, assetCode: string, amount: string): Promise<Minted> {
  const before = (await storedPayloads(page, assetCode)).length;
  await page.click('#nav-payer');
  await page.waitForSelector('#payer-mint', { timeout: STEP_TIMEOUT_MS });
  await page.select('#payer-asset', assetCode);
  // Three clicks select the amount of an earlier voucher, so the new amount replaces it.
  await page.click('#payer-amount', { count: 3 });
  await page.type('#payer-amount', amount);
  await page.click('#payer-mint');
  await page.waitForFunction(
    (key: string, code: string, count: number) => {
      if (document.querySelector('#payer-panel .result-bad') !== null) return true;
      const parsed: unknown = JSON.parse(window.localStorage.getItem(key) ?? '[]');
      if (!Array.isArray(parsed)) return false;
      const ofAsset = parsed.filter(
        (one: unknown) =>
          one !== null && typeof one === 'object' && 'assetCode' in one && one.assetCode === code,
      );
      return ofAsset.length > count;
    },
    { timeout: STEP_TIMEOUT_MS },
    STORAGE_KEYS.vouchers,
    assetCode,
    before,
  );
  const panel = await readPanel(page, 'payer-panel');
  if (panel === null || panel.values['Reason'] !== undefined) {
    throw new Error(`the payer screen refused the mint: ${panel?.values['Reason'] ?? 'nothing shown'}`);
  }
  const payload = (await storedPayloads(page, assetCode))[0];
  if (payload === undefined) throw new Error(`the application stored no ${assetCode} voucher`);
  console.log(`minted     ${panel.title}`);
  return { panel, payload };
}

/** What the merchant screen offers for one code, before the merchant takes it. */
interface Offer {
  readonly panel: PanelText;
  readonly take: ElementHandle<Element>;
  /** The text of the button that takes the payment. */
  readonly takeLabel: string;
}

/**
 * Paste one code into the merchant screen, and wait for the offer.
 *
 * The merchant names the merchant account, rather than the account that this
 * device holds. A screen that already shows the field for another account
 * keeps it open, so the check presses the button that opens it only once.
 */
async function offerCode(page: Page, merchant: string, payload: string): Promise<Offer> {
  await page.click('#nav-merchant');
  await page.waitForSelector('#merchant-payload', { timeout: STEP_TIMEOUT_MS });
  const asksForAccount = await page.$eval(
    '#merchant-other',
    (field) => field instanceof HTMLElement && !field.hidden,
  );
  if (!asksForAccount) {
    await page.waitForSelector('#merchant-elsewhere', { visible: true, timeout: STEP_TIMEOUT_MS });
    await page.click('#merchant-elsewhere');
  }
  await page.click('#merchant-recipient', { count: 3 });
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
  // The result of an earlier payment carries no button, so only a new offer or a refusal matches.
  await page.waitForSelector('#merchant-result .result .submit, #merchant-result .result-bad', {
    timeout: STEP_TIMEOUT_MS,
  });
  const panel = await readPanel(page, 'merchant-result');
  const take = await page.$('#merchant-result .result .submit');
  if (panel === null || take === null) {
    throw new Error(
      `the merchant screen refused the voucher: ${panel?.title ?? 'nothing shown'}, ` +
        `${panel?.values['Reason'] ?? 'no reason'}`,
    );
  }
  const takeLabel = await take.evaluate((button) => button.textContent ?? '');
  console.log(`offered    ${panel.title}, ${takeLabel}`);
  return { panel, take, takeLabel };
}

/** Take the payment that the merchant screen offers, and give back the reply of the service. */
async function takeOffer(page: Page, offer: Offer): Promise<Submission> {
  const reply = nextReply(page, REDEEM_ROUTE);
  await offer.take.click();
  const submission = await readSubmission(await reply);
  await page.waitForSelector('#merchant-result .result-good, #merchant-result .result-bad', {
    timeout: STEP_TIMEOUT_MS,
  });
  console.log(`outcome    ${submission.outcome ?? submission.refusal ?? 'none'} at ${submission.stage ?? '?'}`);
  console.log(`hash       ${submission.hash ?? 'none'}`);
  return submission;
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

/** What every path of the run needs once the account holds its funds. */
interface Run {
  readonly page: Page;
  readonly server: rpc.Server;
  readonly config: ServerConfig;
  readonly voucherConfig: VoucherConfig;
  readonly merchant: string;
  readonly origin: string;
  /** The path of one picture, next to the record, with the asset in its name for a run that is not XLM. */
  readonly picture: (name: string) => string;
}

/** What one path of the run produced, and whether it showed what it must show. */
interface PathResult {
  readonly passed: boolean;
  readonly record: Record<string, unknown>;
}

/** Take one payment, and wait for the merchant screen to confirm it from the event. */
async function takePayment(run: Run, webhookUrl: string): Promise<PathResult> {
  const { page, server, voucherConfig } = run;
  const minted = await mintVoucher(page, voucherConfig.assetCode, VOUCHER_AMOUNT);
  const offer = await offerCode(page, run.merchant, minted.payload);
  await page.screenshot({ path: run.picture(PAYMENT_PICTURES.offer), fullPage: true });
  // The listener of the run reads from this ledger, so it reads the event of
  // this payment and little else.
  const firstLedger = (await server.getLatestLedger()).sequence;
  const redemption = await takeOffer(page, offer);
  console.log(
    `fees       redeem declared ${redemption.declaredFeeStroops ?? '?'}, ` +
      `charged ${redemption.feeChargedStroops ?? '?'}`,
  );

  // The confirmation, which only the contract's event can give.
  let delivery: Delivery | null = null;
  let confirmation: string | null = null;
  if (redemption.outcome === 'SUCCESS') {
    delivery = await deliverUntilConfirmed(
      page,
      server,
      run.config.vouchers,
      run.origin,
      webhookUrl,
      firstLedger,
    );
    await page.waitForSelector(CONFIRMATION_DONE, { timeout: STEP_TIMEOUT_MS });
    confirmation = await page.evaluate(
      () => document.querySelector('#merchant-result .confirmed')?.textContent ?? null,
    );
    await page.screenshot({ path: run.picture(PAYMENT_PICTURES.confirmed), fullPage: true });
  }
  const shown = await readPanel(page, 'merchant-result');
  if (shown === null) throw new Error('the merchant screen showed no result');
  console.log(`screen     ${shown.title}: ${shown.advice}`);
  console.log(`confirmed  ${confirmation ?? 'no'}`);
  if (delivery !== null) {
    console.log(
      `webhook    ${delivery.delivered} delivered to ${delivery.webhookUrl}` +
        (delivery.stuckOn === null ? '' : `, refused ${delivery.stuckOn}`),
    );
  }
  const refused = delivery !== null && delivery.stuckOn !== null;
  return {
    passed: redemption.outcome === 'SUCCESS' && confirmation !== null && !refused,
    record: {
      voucherId: offer.panel.values['Voucher'] ?? null,
      amount: parseAmount(VOUCHER_AMOUNT).toString(),
      redemption: { ...redemption, asset: voucherConfig.assetCode },
      takeLabel: offer.takeLabel,
      // The line that the screen wrote from the event, or nothing when the
      // screen stopped waiting first.
      confirmation,
      delivery,
      screens: { minted: minted.panel, offered: offer.panel, merchant: shown },
      pictures: Object.values(PAYMENT_PICTURES).map(run.picture),
    },
  };
}

/**
 * Offer a voucher above the real balance of the payer, as a person meets it.
 *
 * The payer screen mints a voucher with no network, so it cannot know what
 * the account holds when the merchant takes it. The run spends part of the
 * balance with a first voucher. The second voucher then asks for more than
 * the account still holds.
 */
async function refuseShortBalance(run: Run): Promise<PathResult> {
  const { page, voucherConfig } = run;
  const asset = voucherConfig.assetCode;
  const first = await mintVoucher(page, asset, SHORT_BALANCE_VOUCHER);
  const second = await mintVoucher(page, asset, SHORT_BALANCE_VOUCHER);

  const firstOffer = await offerCode(page, run.merchant, first.payload);
  const paid = await takeOffer(page, firstOffer);
  if (paid.outcome !== 'SUCCESS') {
    throw new Error(
      `the first payment ended ${paid.outcome ?? paid.refusal ?? 'with no outcome'}, ` +
        'so the second voucher does not meet a short balance',
    );
  }

  const secondOffer = await offerCode(page, run.merchant, second.payload);
  await page.screenshot({ path: run.picture(SHORT_BALANCE_PICTURES.offer), fullPage: true });
  const refusal = await takeOffer(page, secondOffer);
  const refused = await readPanel(page, 'merchant-result');
  if (refused === null) throw new Error('the merchant screen showed no result');
  await page.screenshot({ path: run.picture(SHORT_BALANCE_PICTURES.refusal), fullPage: true });
  console.log(`screen     ${refused.title}: ${refused.advice}`);

  // The service sent nothing when it stopped at the simulation and carries no hash.
  const sentNothing = refusal.stage === 'simulate' && refusal.hash === null;
  return {
    passed:
      refusal.outcome === 'PAYER_INSUFFICIENT_BALANCE' &&
      sentNothing &&
      refused.advice.includes(asset),
    record: {
      voucherAmount: parseAmount(SHORT_BALANCE_VOUCHER).toString(),
      paid: { ...paid, voucherId: firstOffer.panel.values['Voucher'] ?? null },
      refusal: { ...refusal, voucherId: secondOffer.panel.values['Voucher'] ?? null },
      sentNothing,
      screens: {
        minted: [first.panel, second.panel],
        offered: secondOffer.panel,
        takeLabel: secondOffer.takeLabel,
        merchant: refused,
      },
      pictures: Object.values(SHORT_BALANCE_PICTURES).map(run.picture),
    },
  };
}

/** A record path with the mark of a short balance run in front of its extension. */
function shortBalanceName(path: string): string {
  const extension = extname(path);
  return join(dirname(path), `${basename(path, extension)}${SHORT_BALANCE_MARK}${extension}`);
}

async function main(): Promise<void> {
  loadEnvFile();
  const config = readConfig();
  const argv = process.argv.slice(2);
  const shortBalance = argv.includes(SHORT_BALANCE_FLAG);
  const { assetCode, outPath: namedPath } = readArguments(
    argv.filter((argument) => argument !== SHORT_BALANCE_FLAG),
  );
  const voucherConfig = configForAsset(config.vouchers, assetCode);
  const merchant = required('MERCHANT_ADDRESS');
  const chromePath = required('CHROME_PATH');
  const distributor = distributorFor(voucherConfig);
  if (shortBalance && distributor === null) {
    // The funding service sends a fixed amount of XLM, far above the largest
    // voucher, so only a distributor can give the payer an exact balance.
    throw new Error(`${SHORT_BALANCE_FLAG} needs a classic asset, such as USDC`);
  }
  // The run reads the webhook address now, so a missing one costs no fee. A
  // short balance run confirms nothing, so it needs no address.
  const webhookUrl = shortBalance ? null : readListenerConfig().webhookUrl;
  // A short balance run marks the record path, so it never overwrites the
  // record of a payment run that names the same path.
  const named = shortBalance ? shortBalanceName(namedPath ?? DEFAULT_RECORD) : namedPath;
  const outPath = recordPath(named, DEFAULT_RECORD, voucherConfig.assetCode);
  const funding = shortBalance
    ? parseAmount(SHORT_BALANCE_FUNDING)
    : parseAmount(VOUCHER_AMOUNT) * FUNDED_VOUCHERS;
  if (!StrKey.isValidEd25519PublicKey(merchant) && !StrKey.isValidContract(merchant)) {
    throw new Error(`MERCHANT_ADDRESS ${merchant} is not a G or a C address`);
  }
  await assertReady(config.horizonUrl, voucherConfig, merchant, distributor, funding);

  const server = new rpc.Server(config.rpcUrl);
  const feePayer = await new FeePayer(config).start();
  const served = await serveApplication(DIST, createApiHandler({ config, feePayer, server }));
  console.log(`origin     ${served.origin}`);
  console.log(`asset      ${voucherConfig.assetCode} on ${voucherConfig.contractId}`);
  mkdirSync(dirname(outPath), { recursive: true });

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

    const run: Run = {
      page,
      server,
      config,
      voucherConfig,
      merchant,
      origin: served.origin,
      picture: (name) => assetFile(join(dirname(outPath), name), voucherConfig.assetCode),
    };
    const result =
      webhookUrl === null ? await refuseShortBalance(run) : await takePayment(run, webhookUrl);

    const record = {
      ranAt: new Date().toISOString(),
      mode: shortBalance ? 'short-balance' : 'payment',
      origin: served.origin,
      network: voucherConfig.network,
      asset: voucherConfig.assetCode,
      contractId: voucherConfig.contractId,
      serviceWorkerActive: workerReady,
      account: wallet,
      // The merchant is the role, and the recipient is the contract argument
      // that names it. The row keeps the chain's word for the value.
      recipient: merchant,
      // Every network fee is in XLM, whatever the asset of the voucher.
      deployment,
      funding:
        funded.hash === null ? null : { hash: funded.hash, amount: funding.toString() },
      accountScreen: account,
      ...result.record,
      passed: result.passed,
      signedBy: 'a virtual authenticator, which signs a smaller assertion than a phone',
    };
    writeFileSync(outPath, `${JSON.stringify(record, null, 2)}\n`);

    console.log(`worker     ${workerReady ? 'active' : 'not active'}`);
    console.log(`record written to ${outPath}`);
    if (!result.passed) process.exitCode = 1;
  } finally {
    await browser.close();
    served.close();
  }
}

await main();
