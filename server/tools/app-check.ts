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
import { basename, dirname, extname, join, resolve } from 'node:path';
import { mkdirSync, writeFileSync } from 'node:fs';
import { setTimeout as pause } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import {
  Address,
  Contract,
  Keypair,
  StrKey,
  TransactionBuilder,
  nativeToScVal,
  rpc,
} from '@stellar/stellar-sdk';
import { TX_TIMEOUT_SECONDS, XLM_CODE, configForAsset, parseAmount } from '@senet/core';
import type { VoucherConfig } from '@senet/core';
import { launch } from 'puppeteer-core';
import type { HTTPResponse, Page } from 'puppeteer-core';
import {
  FUND_CONFIRM_ATTEMPTS,
  FUND_CONFIRM_INTERVAL_MS,
  FeePayer,
  INCLUSION_FEE_STROOPS,
  POLL_ATTEMPTS,
  POLL_INTERVAL_MS,
  accountTrustline,
  createApiHandler,
  loadEnvFile,
  readConfig,
  trustlineRefusal,
} from '../src/index.js';
import { addPasskeyAuthenticator, readPanel } from './browser.js';
import { serveApplication } from './serve-build.js';

/** The amount of the voucher, as a person types it. The same figure serves both assets. */
const VOUCHER_AMOUNT = '0.1';

/**
 * How many vouchers of that amount the USDC funding covers.
 *
 * One voucher needs one amount. The rest is a margin, so a second run on the
 * same account still holds enough.
 */
const FUNDED_VOUCHERS = 10n;

/** The flag that selects the asset of the run. */
const ASSET_FLAG = '--asset';

/** The record file of a run that names none, for the XLM run. */
const DEFAULT_RECORD = 'app-check.json';

/** How long the check waits for a step that reaches the network. */
const STEP_TIMEOUT_MS = 150_000;

/**
 * The key under which the application keeps the vouchers that it minted.
 *
 * `STORAGE.vouchers` in `app/src/config.ts` names it. The check reads the code
 * of the new voucher from there, because the screen shows that code only as a
 * picture.
 */
const APP_VOUCHER_STORAGE_KEY = 'senet.vouchers';

/** The token function that moves an amount between two addresses. */
const TRANSFER_FUNCTION = 'transfer';

const HERE = dirname(fileURLToPath(import.meta.url));
const DIST = resolve(HERE, '..', '..', '..', 'app', 'dist');

/** Read a variable that the check cannot run without. */
function required(name: string): string {
  const value = process.env[name];
  if (value === undefined || value === '') {
    throw new Error(`${name} is not set, and the check needs it`);
  }
  return value;
}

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

/** What the command line asks for. */
interface Arguments {
  readonly assetCode: string;
  /** The record file that the caller named, or nothing for the default. */
  readonly outPath: string | null;
}

/** Read the asset flag and the record path from the command line. */
function readArguments(argv: readonly string[]): Arguments {
  let assetCode: string = XLM_CODE;
  let outPath: string | null = null;
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index];
    if (argument === ASSET_FLAG) {
      const value = argv[index + 1];
      if (value === undefined) throw new Error(`${ASSET_FLAG} needs an asset code, such as USDC`);
      assetCode = value;
      index += 1;
    } else if (argument !== undefined && outPath === null) {
      outPath = argument;
    }
  }
  return { assetCode, outPath };
}

/**
 * The record file of one run.
 *
 * The XLM run keeps the name that the caller gave. Every other asset puts its
 * code in front of the extension, so two runs with one path write two files.
 */
function recordPath(named: string | null, assetCode: string): string {
  const path = resolve(process.cwd(), named ?? DEFAULT_RECORD);
  if (assetCode === XLM_CODE) return path;
  const extension = extname(path);
  const stem = basename(path, extension);
  return join(dirname(path), `${stem}-${assetCode.toLowerCase()}${extension}`);
}

/** One transaction that the service submitted, as its reply described it. */
interface Submission {
  readonly outcome: string | null;
  readonly hash: string | null;
  /** The whole fee that the service bid, in stroops. */
  readonly declaredFeeStroops: string | null;
  /** The fee that the network took, in stroops. */
  readonly feeChargedStroops: string | null;
  /** The code of a refusal before the network, when the service refused. */
  readonly refusal: string | null;
}

/** A field that holds text, or nothing when it holds anything else. */
function textField(fields: Record<string, unknown>, key: string): string | null {
  const value = fields[key];
  return typeof value === 'string' ? value : null;
}

/**
 * Read one reply of the service.
 *
 * The reply is JSON of unknown shape, so the reader inspects each field that
 * it keeps. A refusal carries `{ error: { code } }` and no outcome.
 */
async function readSubmission(response: HTTPResponse): Promise<Submission> {
  const body: unknown = await response.json();
  const fields: Record<string, unknown> =
    body !== null && typeof body === 'object' ? { ...body } : {};
  const error = fields['error'];
  const refusal =
    error !== null && typeof error === 'object' ? textField({ ...error }, 'code') : null;
  return {
    outcome: textField(fields, 'outcome'),
    hash: textField(fields, 'hash'),
    declaredFeeStroops: textField(fields, 'declaredFeeStroops'),
    feeChargedStroops: textField(fields, 'feeChargedStroops'),
    refusal,
  };
}

/** The next reply of one service route, from the moment of the call. */
function nextReply(page: Page, path: string): Promise<HTTPResponse> {
  return page.waitForResponse(
    (response) =>
      new URL(response.url()).pathname === path && response.request().method() === 'POST',
    { timeout: STEP_TIMEOUT_MS },
  );
}

/** Whether a balance row shows an amount above zero. */
function holdsSome(shown: string): boolean {
  const figure = /^[0-9.]+/.exec(shown);
  return figure !== null && /[1-9]/.test(figure[0]);
}

/**
 * Refuse a run that would spend a fee and then fail for want of a trustline.
 *
 * Both checks run before the account exists, so a refusal here costs nothing:
 *
 * - The merchant must be able to receive the asset. The service applies the
 *   same rule, and this reads the trustline through the same reader.
 * - For USDC, the distributor must hold enough to fund the account.
 */
async function assertReady(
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
  if (distributor === null || voucherConfig.assetIssuer === null) return;
  const held = await accountTrustline(
    horizonUrl,
    distributor.publicKey(),
    voucherConfig.assetCode,
    voucherConfig.assetIssuer,
  );
  if (held === null || held.balance < funding) {
    throw new Error(
      `USDC_DISTRIBUTOR_SECRET names ${distributor.publicKey()}, which holds ` +
        `${held === null ? 'no USDC trustline' : `${held.balance} units`}. The run needs ` +
        `${funding} units of ${voucherConfig.assetCode}.`,
    );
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
async function fundContract(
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

/**
 * Wait until the payer screen shows an amount above zero in one balance row.
 *
 * The payer screen reads its balances when it opens, and not after. The
 * check therefore opens it again between two looks, and it gives up in the end.
 *
 * @returns the text that the row showed
 */
async function waitForPayerBalance(page: Page, rowId: string): Promise<string> {
  let shown = '';
  for (let attempt = 1; attempt <= FUND_CONFIRM_ATTEMPTS; attempt += 1) {
    await page.click('#nav-payer');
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

async function main(): Promise<void> {
  loadEnvFile();
  const config = readConfig();
  const { assetCode, outPath: named } = readArguments(process.argv.slice(2));
  const voucherConfig = configForAsset(config.vouchers, assetCode);
  const merchant = required('MERCHANT_ADDRESS');
  const chromePath = required('CHROME_PATH');
  const outPath = recordPath(named, voucherConfig.assetCode);
  const funding = parseAmount(VOUCHER_AMOUNT) * FUNDED_VOUCHERS;
  // The native asset arrives from the test network's funding service, so only
  // a classic asset needs a distributor.
  const distributor =
    voucherConfig.assetIssuer === null
      ? null
      : Keypair.fromSecret(required('USDC_DISTRIBUTOR_SECRET'));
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
    let fundingHash: string | null = null;
    if (distributor === null) {
      await page.click('#account-panel .submit-quiet');
      await page.waitForFunction(
        () => /^[1-9]/.test(document.querySelector('#account-balance-xlm .detail-value')?.textContent ?? ''),
        { timeout: STEP_TIMEOUT_MS },
      );
    } else {
      fundingHash = await fundContract(server, voucherConfig, distributor, wallet, funding);
      console.log(`funded     ${fundingHash}`);
    }
    const balance = await waitForPayerBalance(
      page,
      `payer-balance-${voucherConfig.assetCode.toLowerCase()}`,
    );
    console.log(`balance    ${balance}`);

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
    const payload = await storedPayload(page, APP_VOUCHER_STORAGE_KEY, voucherConfig.assetCode);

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
    console.log(`offered    ${offered.title}`);
    const redeemReply = nextReply(page, '/api/redeem');
    await take.click();
    const redemption = await readSubmission(await redeemReply);
    await page.waitForSelector('#merchant-result .result-good, #merchant-result .result-bad', {
      timeout: STEP_TIMEOUT_MS,
    });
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
        fundingHash === null ? null : { hash: fundingHash, amount: funding.toString() },
      redemption: { ...redemption, asset: voucherConfig.assetCode },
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
    console.log(`record written to ${outPath}`);
    if (redemption.outcome !== 'SUCCESS') process.exitCode = 1;
  } finally {
    await browser.close();
    served.close();
  }
}

await main();
