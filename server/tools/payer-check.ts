/**
 * Mint a voucher in a browser, show its code, and void it.
 *
 * The check runs the whole payer path in one browser session, because a
 * passkey lives inside the authenticator that made it. It creates an account
 * and funds it in the asset of the run. It then mints a voucher of that asset
 * with the passkey and reads the code that the screen drew. Last, it voids the
 * voucher and records the transaction and its fees.
 *
 * It also stands as the smoke driver: it loads the built application in a
 * browser and mints.
 *
 *   ENV_FILE=/path/to/.env CHROME_PATH=/path/to/chrome \
 *     npm run payer-check --workspace @senet/server -- [--asset XLM|USDC] [out.json]
 *
 * A run for USDC puts the asset in the name of its record and of each
 * picture. One run therefore never overwrites the files of the other.
 */
import { createServer } from 'node:http';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { rpc } from '@stellar/stellar-sdk';
import { configForAsset, parseAmount } from 'senet';
import { launch } from 'puppeteer-core';
import { FeePayer, createApiHandler, loadEnvFile, readConfig } from '../src/index.js';
import { addPasskeyAuthenticator, readPanel } from './browser.js';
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
import { assertDistributorHolds, distributorFor, fundAccount } from './fund.js';
import { serveBuiltApplication } from './serve-build.js';

/** The record file of a run that names none, for the XLM run. */
const DEFAULT_RECORD = 'payer-check.json';

/** The pictures that the run takes, in the order that it takes them. */
const PICTURES = {
  account: 'payer-1-account.png',
  code: 'payer-2-code.png',
  codeLevelL: 'payer-2-code-level-l.png',
  void: 'payer-3-void.png',
} as const;

/**
 * A phone viewport, in CSS pixels.
 *
 * The session happens on phones. The check therefore measures a screen that a
 * person holds, and not a window that happens to be wide enough.
 */
const PHONE_WIDTH = 390;
const PHONE_HEIGHT = 844;

const HERE = dirname(fileURLToPath(import.meta.url));
const DIST = resolve(HERE, '..', '..', '..', 'app', 'dist');

async function main(): Promise<void> {
  loadEnvFile();
  const config = readConfig();
  const { assetCode, outPath: named } = readArguments(process.argv.slice(2));
  const voucherConfig = configForAsset(config.vouchers, assetCode);
  const chromePath = required('CHROME_PATH');
  const outPath = recordPath(named, DEFAULT_RECORD, voucherConfig.assetCode);
  const shots = process.env['SCREENSHOT_DIR'] ?? dirname(outPath);
  /** The path of one picture, with the asset in its name for a run that is not XLM. */
  const shot = (name: string): string => assetFile(join(shots, name), voucherConfig.assetCode);
  const funding = parseAmount(VOUCHER_AMOUNT) * FUNDED_VOUCHERS;
  const distributor = distributorFor(voucherConfig);
  if (distributor !== null) {
    await assertDistributorHolds(config.horizonUrl, voucherConfig, distributor, funding);
  }
  if (!existsSync(join(DIST, 'index.html'))) {
    throw new Error(`${DIST} holds no build. Run the application build first.`);
  }

  const server = new rpc.Server(config.rpcUrl);
  const feePayer = await new FeePayer(config).start();
  const answer = createApiHandler({ config, feePayer, server });
  const service = createServer((request, response) => {
    if ((request.url ?? '/').startsWith('/api/')) answer(request, response);
    else serveBuiltApplication(DIST, request, response);
  });
  await new Promise<void>((listening) => {
    service.listen(0, '127.0.0.1', listening);
  });
  const address = service.address();
  if (address === null || typeof address === 'string') throw new Error('the service took no port');
  const origin = `http://localhost:${address.port}`;
  console.log(`origin     ${origin}`);
  console.log(`asset      ${voucherConfig.assetCode} on ${voucherConfig.contractId}`);

  mkdirSync(shots, { recursive: true });
  const browser = await launch({
    executablePath: chromePath,
    args: ['--no-sandbox', '--disable-dev-shm-usage'],
  });
  try {
    const page = await browser.newPage();
    await page.setViewport({ width: PHONE_WIDTH, height: PHONE_HEIGHT, deviceScaleFactor: 2 });
    page.on('pageerror', (failure: unknown) =>
      console.log(`  page error: ${failure instanceof Error ? failure.message : String(failure)}`),
    );
    await addPasskeyAuthenticator(page);

    // One account, funded in the asset of the run, so the payer holds something to spend.
    await page.goto(origin, { waitUntil: 'load' });
    await page.waitForSelector('#account-create', { timeout: STEP_TIMEOUT_MS });
    await page.click('#account-create');
    await page.waitForSelector('#account-panel .result-good', { timeout: STEP_TIMEOUT_MS });
    const created = await readPanel(page, 'account-panel');
    const wallet = created?.values['Address'] ?? '';
    if (wallet === '') throw new Error('the account screen showed no address');
    const funded = await fundAccount(page, server, voucherConfig, distributor, wallet, funding);
    if (funded.hash !== null) console.log(`funded     ${funded.hash}`);
    console.log(`balance    ${funded.shown}`);
    await page.click('#nav-account');
    const account = await readPanel(page, 'account-panel');
    if (account === null) throw new Error('the account screen showed nothing');
    console.log(`account    ${account.values['Address'] ?? 'none'}`);
    await page.screenshot({ path: shot(PICTURES.account) });

    // The mint itself, which makes no network call.
    await page.click('#nav-payer');
    await page.waitForSelector('#payer-mint', { timeout: STEP_TIMEOUT_MS });
    await page.select('#payer-asset', voucherConfig.assetCode);
    await page.type('#payer-amount', VOUCHER_AMOUNT);
    await page.click('#payer-mint');
    await page.waitForSelector('#payer-panel .result-good', { timeout: STEP_TIMEOUT_MS });
    const minted = await readPanel(page, 'payer-panel');
    if (minted === null) throw new Error('the payer screen showed no voucher');
    // The size line is what a person photographs. The check reads that same
    // text, rather than a detail row that only a machine would open.
    const codeSize = await page.evaluate(
      () => document.querySelector('#payer-panel .code-size')?.textContent ?? '',
    );
    console.log(`minted     ${minted.title}, ${codeSize === '' ? 'no size shown' : codeSize}`);
    await page.evaluate(() => {
      document.querySelector('#payer-panel .result')?.scrollIntoView({ block: 'start' });
    });
    await page.screenshot({ path: shot(PICTURES.code) });

    // The session photographs three things at once: the size line, the level
    // control and the code. A photograph carries them together only when they
    // span no more than one screen. A picture revealed the fault that put the
    // size line out of frame. Nothing else would catch it coming back, so this
    // states the rule as a measurement.
    const layout = await page.evaluate(() => {
      const boxes: DOMRect[] = [];
      for (const selector of ['.code-size', '.levels', 'canvas.code']) {
        const found = document.querySelector(`#payer-panel ${selector}`);
        if (found === null) return null;
        boxes.push(found.getBoundingClientRect());
      }
      return {
        spanPx: Math.round(Math.max(...boxes.map((b) => b.bottom)) - Math.min(...boxes.map((b) => b.top))),
        widestPx: Math.round(Math.max(...boxes.map((b) => b.right))),
        viewportHeightPx: window.innerHeight,
        viewportWidthPx: window.innerWidth,
        scrollsSideways: document.documentElement.scrollWidth > window.innerWidth,
      };
    });
    if (layout === null) throw new Error('the code, its size line or its control is missing');
    console.log(
      `layout     ${layout.spanPx} of ${layout.viewportHeightPx} tall, widest ${layout.widestPx} of ${layout.viewportWidthPx}`,
    );
    if (layout.spanPx > layout.viewportHeightPx) {
      throw new Error(
        `the size line, the control and the code span ${layout.spanPx} pixels on a ` +
          `${layout.viewportHeightPx} pixel screen, so one photograph cannot carry all three`,
      );
    }
    if (layout.scrollsSideways) throw new Error('the page scrolls sideways on a phone');

    // The session compares the two error correction levels, so the check draws
    // both and records what each one shows.
    const levels: Record<string, string> = { M: codeSize };
    const others = await page.$$('#payer-panel .levels-button');
    for (const button of others) {
      const label = await button.evaluate((one) => one.textContent ?? '');
      if (label !== 'Level L') continue;
      await button.click();
      const shown = await page.evaluate(
        () => document.querySelector('#payer-panel .code-size')?.textContent ?? '',
      );
      levels['L'] = shown;
      console.log(`level L    ${shown}`);
      await page.evaluate(() => {
        document.querySelector('#payer-panel .result')?.scrollIntoView({ block: 'start' });
      });
      await page.screenshot({ path: shot(PICTURES.codeLevelL) });
    }
    // The voucher goes back to the level that the product ships.
    for (const button of await page.$$('#payer-panel .levels-button')) {
      const label = await button.evaluate((one) => one.textContent ?? '');
      if (label === 'Level M') await button.click();
    }

    // The void, which pays the voucher back to the payer's own account. The
    // reply of the service carries the fees, which the screen shows in part.
    const voidReply = nextReply(page, '/api/redeem');
    await page.click('#payer-list .link-button:last-of-type');
    const submission = await readSubmission(await voidReply);
    await page.waitForSelector('#payer-panel .result-good, #payer-panel .result-bad', {
      timeout: STEP_TIMEOUT_MS,
    });
    const voided = await readPanel(page, 'payer-panel');
    if (voided === null) throw new Error('the payer screen showed no result');
    const outcome = voided.values['Outcome'] ?? '';
    const hash = voided.values['Transaction'] ?? null;
    console.log(`void       ${voided.title}, ${outcome}`);
    console.log(`hash       ${hash ?? 'none'}`);
    console.log(
      `fees       declared ${submission.declaredFeeStroops ?? '?'}, ` +
        `charged ${submission.feeChargedStroops ?? '?'}`,
    );
    await page.screenshot({ path: shot(PICTURES.void) });

    // A merchant on their own phone should type nothing. The screen shows the
    // device's account as the destination, and the field it used to present is
    // gone unless a person asks for it.
    await page.click('#nav-merchant');
    await page.waitForSelector('#merchant-scan', { timeout: STEP_TIMEOUT_MS });
    const destination = await page.evaluate(() => {
      const shown = document.querySelector('#merchant-destination');
      const value = document.querySelector('#merchant-destination-value');
      const field = document.querySelector('#merchant-other');
      return {
        showsDestination: shown instanceof HTMLElement && !shown.hidden,
        asksForOne: field instanceof HTMLElement && !field.hidden,
        address: value instanceof HTMLElement ? (value.dataset['full'] ?? '') : '',
      };
    });
    const address = account.values['Address'] ?? '';
    console.log(
      `merchant   ${destination.showsDestination ? 'shows the destination' : 'shows no destination'}` +
        `, ${destination.asksForOne ? 'asks for one' : 'asks for nothing'}`,
    );
    if (!destination.showsDestination || destination.asksForOne) {
      throw new Error('the merchant screen asks for an account that the device already holds');
    }
    if (destination.address !== address) {
      throw new Error(
        `the merchant screen sends to ${destination.address} and this device holds ${address}`,
      );
    }

    const record = {
      ranAt: new Date().toISOString(),
      origin,
      network: voucherConfig.network,
      asset: voucherConfig.assetCode,
      contractId: voucherConfig.contractId,
      amount: parseAmount(VOUCHER_AMOUNT).toString(),
      account: account.values['Address'] ?? null,
      funding:
        funded.hash === null ? null : { hash: funded.hash, amount: funding.toString() },
      minted,
      codeSize,
      levels,
      layout,
      voided,
      // Every network fee is in XLM, whatever the asset of the voucher.
      voidSubmission: submission,
      merchantDestination: destination,
      transactionHash: hash,
      screenshots: Object.values(PICTURES).map((name) => basename(shot(name))),
    };
    mkdirSync(dirname(outPath), { recursive: true });
    writeFileSync(outPath, `${JSON.stringify(record, null, 2)}\n`);
    console.log(`record written to ${outPath}`);
    if (outcome !== 'SUCCESS') process.exitCode = 1;
  } finally {
    await browser.close();
    service.close();
  }
}

await main();
