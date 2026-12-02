/**
 * Pay a payee-presented request end to end, and record the hash.
 *
 * A person creates a passkey account, which the check funds in the asset of
 * the run. The service signs a request in that asset for a destination. The
 * screen judges that request against the live domain, and the passkey
 * authorizes the payment. The fee-payer submits it.
 *
 * **This proves the path for one shape of signature: the one that Chrome's
 * virtual authenticator produces.** A real phone's passkey signs a larger
 * assertion, which the camera work established. A payment entry is also not a
 * voucher entry. This check speaks for neither difference. The two-phone
 * session answers both.
 *
 *   ENV_FILE=/path/to/.env CHROME_PATH=/path/to/chrome \
 *     npm run pay-check --workspace @senet/server -- --asset USDC out.json
 */
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { rpc } from '@stellar/stellar-sdk';
import { configForAsset, parseAmount, readPayRequest } from 'senet-voucher';
import { launch } from 'puppeteer-core';
import {
  FeePayer,
  createApiHandler,
  loadEnvFile,
  payeeRoute,
  readConfig,
} from '../src/index.js';
import { addPasskeyAuthenticator, readPanel } from './browser.js';
import {
  STEP_TIMEOUT_MS,
  nextReply,
  readArguments,
  readSubmission,
  recordPath,
  required,
} from './check-run.js';
import { assertReady, distributorFor, fundAccount } from './fund.js';
import { serveApplication } from './serve-build.js';

const HERE = dirname(fileURLToPath(import.meta.url));
const DIST = resolve(HERE, '..', '..', '..', 'app', 'dist');

/** The record file of an XLM run. A run in another asset puts its code in the name. */
const DEFAULT_RECORD = 'pay-check.json';

/**
 * The amount that the request asks for, small enough to repeat cheaply.
 *
 * A USDC run funds the new account with exactly this amount. The fee-payer
 * pays the network fee, so the account needs nothing more.
 */
const REQUEST_AMOUNT = '0.5';

async function main(): Promise<void> {
  loadEnvFile();
  const config = readConfig();
  const { assetCode, outPath: named } = readArguments(process.argv.slice(2));
  const voucherConfig = configForAsset(config.vouchers, assetCode);
  const chromePath = required('CHROME_PATH');
  const merchant = required('MERCHANT_ADDRESS');
  const outPath = recordPath(named, DEFAULT_RECORD, voucherConfig.assetCode);
  const units = parseAmount(REQUEST_AMOUNT);
  const distributor = distributorFor(voucherConfig);
  if (!existsSync(join(DIST, 'index.html'))) {
    throw new Error(`${DIST} holds no build. Run the application build first.`);
  }
  await assertReady(config.horizonUrl, voucherConfig, merchant, distributor, units);

  // A real signed request, from the service that holds the published key. The
  // library reads it back first, so a request in the wrong asset stops here.
  const request = payeeRoute(config, {
    destination: merchant,
    assetCode: voucherConfig.assetCode,
    amount: REQUEST_AMOUNT,
  });
  const asked = readPayRequest(config.vouchers, request.uri);
  if (asked.asset !== voucherConfig || asked.amount !== units) {
    throw new Error(`the service signed ${request.uri}, which is not ${REQUEST_AMOUNT} ${assetCode}`);
  }
  console.log(`request    ${REQUEST_AMOUNT} ${voucherConfig.assetCode}, signed by ${request.originDomain}`);

  const server = new rpc.Server(config.rpcUrl);
  const feePayer = await new FeePayer(config).start();
  const served = await serveApplication(DIST, createApiHandler({ config, feePayer, server }));
  console.log(`origin     ${served.origin}`);

  const browser = await launch({
    executablePath: chromePath,
    args: ['--no-sandbox', '--disable-dev-shm-usage'],
  });
  try {
    const page = await browser.newPage();
    // deploy/scan-check.mjs holds a copy of this setup on purpose: that check is
    // a plain module in deploy, and this tool is TypeScript in the server tree.
    await addPasskeyAuthenticator(page);
    page.on('pageerror', (failure: unknown) =>
      console.log(`  page error: ${failure instanceof Error ? failure.message : String(failure)}`),
    );

    // The payer needs an account and a balance in the asset before it can pay.
    await page.goto(served.origin, { waitUntil: 'load' });
    await page.waitForSelector('#account-create', { timeout: STEP_TIMEOUT_MS });
    await page.type('#account-name', 'Senet pay check');
    // The service reply to the deployment carries its hash and fees, which the screen does not show.
    const deployReply = nextReply(page, '/api/deploy');
    await page.click('#account-create');
    const deployment = await readSubmission(await deployReply);
    await page.waitForSelector('#account-panel .result-good, #account-panel .result-bad', {
      timeout: STEP_TIMEOUT_MS,
    });
    const account = await readPanel(page, 'account-panel');
    const payer = account?.values['Address'] ?? '';
    if (account === null || payer === '') {
      throw new Error(`the account screen said: ${account?.title ?? 'nothing'}. ${account?.advice ?? ''}`);
    }
    console.log(`payer      ${payer}`);
    const funded = await fundAccount(page, server, voucherConfig, distributor, payer, units);
    if (funded.hash !== null) console.log(`funded     ${funded.hash}`);
    console.log(`balance    ${funded.shown}`);

    // The payee screen judges the request, then pays it.
    await page.click('#nav-payee');
    await page.evaluate((uri: string) => {
      const details = document.querySelector('#screen-payee details');
      if (details instanceof HTMLDetailsElement) details.open = true;
      const field = document.getElementById('payee-uri');
      if (!(field instanceof HTMLTextAreaElement)) throw new Error('no request field');
      field.value = uri;
      field.dispatchEvent(new Event('input', { bubbles: true }));
    }, request.uri);
    // The form holds the scan button as well, so this names the paste button.
    await page.click('#payee-read-form details .submit');
    await page.waitForSelector('#payee-read-panel .result', { timeout: STEP_TIMEOUT_MS });
    const judged = await page.evaluate(() => ({
      title: document.querySelector('#payee-read-panel .result-title')?.textContent ?? '',
      button: document.querySelector('#payee-read-panel .submit')?.textContent ?? '',
    }));
    console.log(`judged     ${judged.title}`);
    if (!judged.title.includes(request.originDomain)) {
      throw new Error(`the screen said ${judged.title} about a request this domain signed`);
    }
    if (!judged.button.endsWith(` ${voucherConfig.assetCode}`)) {
      throw new Error(`the screen offered "${judged.button}" for a ${voucherConfig.assetCode} request`);
    }
    console.log(`offered    ${judged.button}`);

    // The reply of the service carries the fees, which the screen does not show.
    const payReply = nextReply(page, '/api/pay');
    await page.click('#payee-read-panel .submit');
    const submission = await readSubmission(await payReply);
    console.log(`outcome    ${submission.outcome ?? submission.refusal ?? 'none'}`);
    console.log(`hash       ${submission.hash ?? 'none'}`);
    console.log(
      `fees       declared ${submission.declaredFeeStroops ?? '?'}, ` +
        `charged ${submission.feeChargedStroops ?? '?'}`,
    );
    if (submission.outcome !== 'SUCCESS' || submission.hash === null) {
      throw new Error(`the payment answered ${submission.outcome ?? submission.refusal ?? 'nothing'}`);
    }

    const record = {
      ranAt: new Date().toISOString(),
      origin: served.origin,
      originDomain: request.originDomain,
      network: voucherConfig.network,
      assetCode: voucherConfig.assetCode,
      assetIssuer: voucherConfig.assetIssuer,
      tokenId: voucherConfig.tokenId,
      requestUri: request.uri,
      payer,
      deployment,
      accountScreen: account,
      fundingHash: funded.hash,
      recipient: merchant,
      amount: REQUEST_AMOUNT,
      transactionHash: submission.hash,
      declaredFeeStroops: submission.declaredFeeStroops,
      feeChargedStroops: submission.feeChargedStroops,
      signedBy: 'a virtual authenticator, which signs a smaller assertion than a phone',
    };
    mkdirSync(dirname(outPath), { recursive: true });
    writeFileSync(outPath, `${JSON.stringify(record, null, 2)}\n`);
    console.log(`record written to ${outPath}`);
    console.log(`the smart account paid a ${voucherConfig.assetCode} request that this screen judged`);
  } finally {
    await browser.close();
    served.close();
  }
}

await main();
