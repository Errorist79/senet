/**
 * Prove that the payer screen works with no network, and that it refuses a
 * ledger reading that is too old.
 *
 * The check creates a passkey account in Chrome and funds it in the asset of
 * the run. The payer screen then reads the ledger and both balances online.
 * The check takes the network away and reloads, so the service worker serves
 * the application. It then proves these facts:
 *
 * - The payer screen shows the last ledger with its age, and each balance as a
 *   last known value with the time of the read.
 * - A mint with the passkey works offline, and the mint sends no request.
 * - A mint with a reading older than the limit stops with `StaleLedgerError`,
 *   and the passkey gets no request.
 * - A mint with a reading a few seconds below the limit works.
 *
 *   ENV_FILE=/path/to/.env CHROME_PATH=/path/to/chrome \
 *     npm run offline-check --workspace @senet/server -- [--asset XLM|USDC] [out.json]
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { rpc } from '@stellar/stellar-sdk';
import { STORAGE_KEYS } from '@senet/storage';
import { OFFLINE_STALENESS_LIMIT_SECONDS, configForAsset, parseAmount } from 'senet-voucher';
import { launch } from 'puppeteer-core';
import type { HTTPRequest, Page } from 'puppeteer-core';
import { FeePayer, createApiHandler, loadEnvFile, readConfig } from '../src/index.js';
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
import { assertDistributorHolds, distributorFor, fundAccount } from './fund.js';
import { serveApplication } from './serve-build.js';

/** The record file of a run that names none, for the XLM run. */
const DEFAULT_RECORD = 'offline-check.json';

/** The pictures that the run takes, in the order that it takes them. */
const PICTURES = {
  lastKnown: 'offline-1-last-known.png',
  stale: 'offline-2-stale.png',
  margin: 'offline-3-margin.png',
  code: 'offline-4-code.png',
} as const;

/** How far past the limit the check puts the stale reading, in seconds. */
const STALE_EXCESS_SECONDS = 60;

/**
 * How far below the limit the check puts the stored ledger that must still
 * mint, in seconds. The check writes that ledger just before it presses the
 * button, so a few seconds cover the time until the mint reads it.
 */
const MARGIN_SECONDS = 5;

/**
 * The session storage key under which the page counts passkey requests.
 *
 * Session storage survives a reload of the same tab. The count therefore
 * covers every page that the check loads.
 */
const PROMPT_COUNT_KEY = 'offline-check.credential-requests';

/**
 * The one request that the shell may send while a mint runs.
 *
 * The shell reads the ledger on a timer, whatever the screen does. Offline,
 * that read fails. Any other request in the time of a mint came from the mint.
 */
const SHELL_LEDGER_PATH = '/api/ledger';

const HERE = dirname(fileURLToPath(import.meta.url));
const DIST = resolve(HERE, '..', '..', '..', 'app', 'dist');

/**
 * One request that the page made while the device was offline.
 *
 * The log takes every origin, so a request of the signer to the RPC server of
 * the network would show here too.
 */
interface OfflineRequest {
  readonly method: string;
  readonly origin: string;
  readonly path: string;
  /**
   * `worker` when the service worker answered, `failed` when nothing answered,
   * `network` when a server answered, and `open` while no answer arrived.
   */
  outcome: 'worker' | 'failed' | 'network' | 'open';
}

/** What the payer screen shows about the device's last readings. */
interface PayerView {
  readonly noticeShown: boolean;
  /** The text of the ledger row in the notice. */
  readonly ledger: string;
  /** The text of each balance row, by asset code. */
  readonly balances: Record<string, string>;
  readonly staleShown: boolean;
  readonly stale: string;
  readonly navigatorOnLine: boolean;
  readonly controlledByWorker: boolean;
}

/** Read what the payer screen shows about the last readings. */
async function readPayerView(page: Page, assetCodes: readonly string[]): Promise<PayerView> {
  return page.evaluate((codes: readonly string[]) => {
    const text = (selector: string): string => document.querySelector(selector)?.textContent ?? '';
    const shown = (id: string): boolean => {
      const found = document.getElementById(id);
      return found instanceof HTMLElement && !found.hidden;
    };
    const balances: Record<string, string> = {};
    for (const code of codes) {
      balances[code] = text(`#payer-balance-${code.toLowerCase()} .detail-value`);
    }
    return {
      noticeShown: shown('payer-offline'),
      ledger: text('#payer-offline .detail-value'),
      balances,
      staleShown: shown('payer-stale'),
      stale: text('#payer-stale'),
      navigatorOnLine: navigator.onLine,
      controlledByWorker: navigator.serviceWorker.controller !== null,
    };
  }, assetCodes);
}

/** Read one stored record as the page holds it, or `null` when it is absent. */
async function readStored(page: Page, key: string): Promise<unknown> {
  return page.evaluate((name: string) => {
    const stored = window.localStorage.getItem(name);
    if (stored === null) return null;
    const parsed: unknown = JSON.parse(stored);
    return parsed;
  }, key);
}

/** The fields of a stored value, or `null` when it is not an object. */
function fieldsOf(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? { ...value } : null;
}

/** The ledger reading that the device stored. */
async function storedLedger(page: Page): Promise<{ sequence: number; seenAtMs: number }> {
  const fields = fieldsOf(await readStored(page, STORAGE_KEYS.ledger));
  const sequence = fields?.['sequence'];
  const seenAtMs = fields?.['seenAtMs'];
  if (typeof sequence !== 'number' || typeof seenAtMs !== 'number') {
    throw new Error('the device stored no ledger reading');
  }
  return { sequence, seenAtMs };
}

/** One balance that the device stored, as the record keeps it. */
interface KeptBalance {
  readonly assetCode: string;
  readonly amount: string | null;
  readonly readAtMs: number;
}

/** The balances that the device stored for one account. */
async function storedBalances(page: Page, account: string): Promise<KeptBalance[]> {
  const value = await readStored(page, STORAGE_KEYS.balances);
  if (!Array.isArray(value)) return [];
  const kept: KeptBalance[] = [];
  for (const one of value) {
    const fields = fieldsOf(one);
    const assetCode = fields?.['assetCode'];
    const amount = fields?.['amount'];
    const readAtMs = fields?.['readAtMs'];
    if (
      fields?.['address'] === account &&
      typeof assetCode === 'string' &&
      (typeof amount === 'string' || amount === null) &&
      typeof readAtMs === 'number'
    ) {
      kept.push({ assetCode, amount, readAtMs });
    }
  }
  return kept;
}

/**
 * Write the stored ledger, as the device would hold it after a read at
 * `seenAtMs`. The check runs on the same machine as the browser, so both read
 * one clock.
 */
async function writeLedger(page: Page, sequence: number, seenAtMs: number): Promise<void> {
  await page.evaluate(
    (key: string, ledger: number, at: number) => {
      window.localStorage.setItem(key, JSON.stringify({ sequence: ledger, seenAtMs: at }));
    },
    STORAGE_KEYS.ledger,
    sequence,
    seenAtMs,
  );
}

/** How many times the page asked for a passkey, since the first page of the run. */
async function promptCount(page: Page): Promise<number> {
  return page.evaluate(
    (key: string) => Number(window.sessionStorage.getItem(key) ?? '0'),
    PROMPT_COUNT_KEY,
  );
}

/** How many vouchers the device stored. */
async function voucherCount(page: Page): Promise<number> {
  return page.evaluate((key: string) => {
    const parsed: unknown = JSON.parse(window.localStorage.getItem(key) ?? '[]');
    return Array.isArray(parsed) ? parsed.length : 0;
  }, STORAGE_KEYS.vouchers);
}

/** What one press of the mint button did. */
interface MintAttempt {
  readonly clickedAtMs: number;
  readonly panel: PanelText | null;
  readonly codeDrawn: boolean;
  /** The passkey requests during the attempt. */
  readonly prompts: number;
  readonly vouchersAdded: number;
  /** Every request that the page made during the attempt. */
  readonly requests: readonly OfflineRequest[];
  /** The requests during the attempt that the shell timer does not explain. */
  readonly mintRequests: number;
}

/**
 * Press the mint button once, and wait for the result that replaces the last one.
 *
 * The form must already hold the asset and the amount.
 */
async function mintOnce(
  page: Page,
  log: readonly OfflineRequest[],
  shellOrigin: string,
): Promise<MintAttempt> {
  const previous = await page.$('#payer-panel .result');
  const promptsBefore = await promptCount(page);
  const vouchersBefore = await voucherCount(page);
  const from = log.length;
  const clickedAtMs = Date.now();
  await page.click('#payer-mint');
  await page.waitForFunction(
    (old: Element | null) => {
      const now = document.querySelector('#payer-panel .result');
      return now !== null && now !== old;
    },
    { timeout: STEP_TIMEOUT_MS },
    previous,
  );
  const requests = log.slice(from);
  return {
    clickedAtMs,
    panel: await readPanel(page, 'payer-panel'),
    codeDrawn: (await page.$('#payer-panel canvas.code')) !== null,
    prompts: (await promptCount(page)) - promptsBefore,
    vouchersAdded: (await voucherCount(page)) - vouchersBefore,
    requests,
    mintRequests: requests.filter(
      (one) =>
        !(one.method === 'GET' && one.origin === shellOrigin && one.path === SHELL_LEDGER_PATH),
    ).length,
  };
}

/** What one reload with no network showed. */
interface OfflineReload {
  readonly servedByWorker: boolean;
  /** `navigator.onLine` right after the reload. */
  readonly onLineAfterReload: boolean;
  /** `navigator.onLine` after the check set offline mode again. */
  readonly onLine: boolean;
}

/**
 * Reload the page with no network, and set offline mode again.
 *
 * A Chrome before release 149 drops the `navigator.onLine` half of the offline
 * emulation on a navigation, and it keeps the half that fails each request.
 * The check sets offline mode again, so the page also hears the `offline`
 * event. The record keeps both values of `navigator.onLine`.
 */
async function reloadOffline(page: Page): Promise<OfflineReload> {
  const response = await page.reload({ waitUntil: 'load' });
  const onLineAfterReload = await page.evaluate(() => navigator.onLine);
  await page.setOfflineMode(true);
  return {
    servedByWorker: response?.fromServiceWorker() ?? false,
    onLineAfterReload,
    onLine: await page.evaluate(() => navigator.onLine),
  };
}

async function main(): Promise<void> {
  loadEnvFile();
  const config = readConfig();
  const { assetCode, outPath: named } = readArguments(process.argv.slice(2));
  const voucherConfig = configForAsset(config.vouchers, assetCode);
  const assetCodes = config.vouchers.map((one) => one.assetCode);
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

  const server = new rpc.Server(config.rpcUrl);
  const feePayer = await new FeePayer(config).start();
  const served = await serveApplication(DIST, createApiHandler({ config, feePayer, server }));
  console.log(`origin     ${served.origin}`);
  console.log(`asset      ${voucherConfig.assetCode} on ${voucherConfig.contractId}`);
  console.log(`limit      ${OFFLINE_STALENESS_LIMIT_SECONDS} seconds`);
  mkdirSync(shots, { recursive: true });

  const failures: string[] = [];
  /** Note one expectation, and keep it when it fails. */
  const expect = (holds: boolean, what: string): void => {
    console.log(`${holds ? 'pass' : 'FAIL'}       ${what}`);
    if (!holds) failures.push(what);
  };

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
    // Every passkey prompt goes through `navigator.credentials.get`, which the
    // signer of the passkey kit calls. The count shows whether a mint reached
    // the passkey, whatever the authenticator then does.
    await page.evaluateOnNewDocument((key: string) => {
      const ask = CredentialsContainer.prototype.get;
      CredentialsContainer.prototype.get = function (
        this: CredentialsContainer,
        options?: CredentialRequestOptions,
      ) {
        window.sessionStorage.setItem(key, String(Number(window.sessionStorage.getItem(key) ?? '0') + 1));
        return ask.call(this, options);
      };
    }, PROMPT_COUNT_KEY);

    // Each request while offline, and what answered it.
    let offline = false;
    const log: OfflineRequest[] = [];
    const entries = new Map<HTTPRequest, OfflineRequest>();
    page.on('request', (request) => {
      if (!offline || !/^https?:/.test(request.url())) return;
      const url = new URL(request.url());
      const entry: OfflineRequest = {
        method: request.method(),
        origin: url.origin,
        path: url.pathname,
        outcome: 'open',
      };
      entries.set(request, entry);
      log.push(entry);
    });
    page.on('requestfinished', (request) => {
      const entry = entries.get(request);
      if (entry !== undefined) {
        entry.outcome = request.response()?.fromServiceWorker() === true ? 'worker' : 'network';
      }
    });
    page.on('requestfailed', (request) => {
      const entry = entries.get(request);
      if (entry !== undefined) entry.outcome = 'failed';
    });

    // Online: an account, its funds, and the readings that the payer screen keeps.
    await page.goto(served.origin, { waitUntil: 'load' });
    await page.waitForSelector('#account-create', { timeout: STEP_TIMEOUT_MS });
    // The service reply to the deployment carries its hash and fees, which the screen does not show.
    const deployReply = nextReply(page, '/api/deploy');
    await page.click('#account-create');
    const deployment = await readSubmission(await deployReply);
    await page.waitForSelector('#account-panel .result-good', { timeout: STEP_TIMEOUT_MS });
    const created = await readPanel(page, 'account-panel');
    const wallet = created?.values['Address'] ?? '';
    if (wallet === '') throw new Error('the account screen showed no address');
    console.log(`account    ${wallet}`);
    const funded = await fundAccount(page, server, voucherConfig, distributor, wallet, funding);
    if (funded.hash !== null) console.log(`funded     ${funded.hash}`);
    console.log(`balance    ${funded.shown}`);

    // The worker takes no page that is already open, so a reload puts this
    // page under the worker. The payer screen reads everything again online.
    await page.waitForFunction(
      async () => (await navigator.serviceWorker.getRegistration())?.active?.state === 'activated',
      { timeout: STEP_TIMEOUT_MS },
    );
    await page.reload({ waitUntil: 'load' });
    await page.waitForFunction(
      (codes: readonly string[]) =>
        codes.every((code) => {
          const shown =
            document.querySelector(`#payer-balance-${code.toLowerCase()} .detail-value`)
              ?.textContent ?? '';
          return shown !== '' && shown !== 'reading';
        }),
      { timeout: STEP_TIMEOUT_MS },
      assetCodes,
    );
    const online = await readPayerView(page, assetCodes);
    const balancesOnline = await storedBalances(page, wallet);
    console.log(`online     ${JSON.stringify(online.balances)}`);
    expect(online.controlledByWorker, 'the service worker controls the page before it goes offline');
    expect(!online.noticeShown, 'online, the payer screen shows no offline notice');
    expect(
      Object.values(online.balances).every((shown) => !shown.includes('last known')),
      'online, every balance row shows a fresh value',
    );
    expect(
      assetCodes.every((code) => balancesOnline.some((kept) => kept.assetCode === code)),
      'the device stored a balance of each asset for this account',
    );

    // Offline. The origin stops answering, and the page loses its network.
    // Offline mode reaches the page and not the worker, so the closed origin is
    // what keeps a worker request from reaching a server.
    served.close();
    await page.setOfflineMode(true);
    offline = true;
    const firstReload = await reloadOffline(page);
    await page.waitForFunction(
      (codes: readonly string[]) => {
        const notice = document.getElementById('payer-offline');
        return (
          notice instanceof HTMLElement &&
          !notice.hidden &&
          codes.every((code) =>
            (
              document.querySelector(`#payer-balance-${code.toLowerCase()} .detail-value`)
                ?.textContent ?? ''
            ).includes('last known'),
          )
        );
      },
      { timeout: STEP_TIMEOUT_MS },
      assetCodes,
    );
    const offlineView = await readPayerView(page, assetCodes);
    // The device reads no ledger offline, so the stored reading stays fixed from here on.
    const ledgerOnline = await storedLedger(page);
    console.log(`offline    ${offlineView.ledger}, ${JSON.stringify(offlineView.balances)}`);
    expect(firstReload.servedByWorker, 'offline, the service worker serves the page');
    expect(offlineView.controlledByWorker, 'offline, the service worker controls the page');
    expect(offlineView.noticeShown, 'offline, the payer screen shows the notice');
    expect(
      offlineView.ledger.startsWith(`${ledgerOnline.sequence}, read `) &&
        offlineView.ledger.endsWith(' ago'),
      'offline, the notice names the last ledger and its age',
    );
    expect(
      assetCodes.every((code) =>
        (offlineView.balances[code] ?? '').startsWith(
          `${online.balances[code] ?? ''}, last known, read on `,
        ),
      ),
      'offline, each balance row shows the online value as a last known value with its read time',
    );
    await page.screenshot({ path: shot(PICTURES.lastKnown), fullPage: true });

    // The stale case and the margin case come before the mint with the ledger
    // that the device stored online. A voucher in the list counts its life from
    // the stored ledger. The check then moves that ledger back, so a voucher of
    // the online ledger would read as expired in the pictures of both cases.

    // A reading older than the limit, through the path that a person takes.
    const staleAgeSeconds = OFFLINE_STALENESS_LIMIT_SECONDS + STALE_EXCESS_SECONDS;
    const staleSeenAtMs = Date.now() - staleAgeSeconds * 1000;
    await writeLedger(page, ledgerOnline.sequence, staleSeenAtMs);
    const staleReload = await reloadOffline(page);
    await page.waitForSelector('#payer-stale:not([hidden])', { timeout: STEP_TIMEOUT_MS });
    const staleView = await readPayerView(page, assetCodes);
    await page.select('#payer-asset', voucherConfig.assetCode);
    // Three clicks select any amount that the browser kept, so the new one replaces it.
    await page.click('#payer-amount', { count: 3 });
    await page.type('#payer-amount', VOUCHER_AMOUNT);
    const refused = await mintOnce(page, log, served.origin);
    console.log(
      `stale      ${refused.panel?.values['Reason'] ?? 'no reason'}: ${refused.panel?.advice ?? ''}`,
    );
    expect(staleView.staleShown, 'a stale reading shows the refusal sentence above the form');
    expect(
      refused.panel?.values['Reason'] === 'StaleLedgerError',
      'a mint with a stale reading stops with StaleLedgerError',
    );
    expect(
      (refused.panel?.advice ?? '').includes('Open the application once with a network'),
      'the refusal tells the person to open the application with a network',
    );
    expect(refused.prompts === 0, 'a mint with a stale reading asks for no passkey');
    expect(
      !refused.codeDrawn && refused.vouchersAdded === 0,
      'a mint with a stale reading draws no code and stores no voucher',
    );
    expect(refused.mintRequests === 0, 'a mint with a stale reading sends no request');
    await page.screenshot({ path: shot(PICTURES.stale), fullPage: true });

    // A reading just below the limit still mints. The form keeps the amount.
    const marginAgeSeconds = OFFLINE_STALENESS_LIMIT_SECONDS - MARGIN_SECONDS;
    const marginSeenAtMs = Date.now() - marginAgeSeconds * 1000;
    await writeLedger(page, ledgerOnline.sequence, marginSeenAtMs);
    const belowLimit = await mintOnce(page, log, served.origin);
    const marginElapsedSeconds = (belowLimit.clickedAtMs - marginSeenAtMs) / 1000;
    console.log(`margin     ${belowLimit.panel?.title ?? 'nothing'} at ${marginElapsedSeconds} seconds`);
    expect(
      marginElapsedSeconds < OFFLINE_STALENESS_LIMIT_SECONDS,
      'the stored ledger was still below the limit when the check pressed the button',
    );
    expect(
      belowLimit.codeDrawn && belowLimit.vouchersAdded === 1,
      'a stored ledger below the limit still mints a voucher',
    );
    expect(belowLimit.prompts === 1, 'a mint below the limit asks for the passkey once');
    expect(belowLimit.mintRequests === 0, 'a mint below the limit sends no request');
    await page.screenshot({ path: shot(PICTURES.margin), fullPage: true });

    // A mint with the ledger that the device stored online. The check writes
    // that ledger back, which no person does. The voucher of the margin case
    // then lists about two hours more life than a voucher of this mint. Its
    // expiry counts from a stored ledger that the check moved back.
    await writeLedger(page, ledgerOnline.sequence, ledgerOnline.seenAtMs);
    const minted = await mintOnce(page, log, served.origin);
    console.log(`minted     ${minted.panel?.title ?? 'nothing'}`);
    expect(
      minted.codeDrawn && minted.vouchersAdded === 1,
      'offline, the mint draws a code and stores the voucher',
    );
    expect(minted.prompts === 1, 'offline, the mint asks for the passkey once');
    expect(minted.mintRequests === 0, 'offline, the mint sends no request');
    await page.screenshot({ path: shot(PICTURES.code), fullPage: true });

    const answeredByNetwork = log.filter((one) => one.outcome === 'network').length;
    expect(answeredByNetwork === 0, 'offline, no server answered a request of the page');

    const record = {
      ranAt: new Date().toISOString(),
      origin: served.origin,
      network: voucherConfig.network,
      asset: voucherConfig.assetCode,
      contractId: voucherConfig.contractId,
      account: wallet,
      deployment,
      accountScreen: created,
      funding: funded.hash === null ? null : { hash: funded.hash, amount: funding.toString() },
      limitSeconds: OFFLINE_STALENESS_LIMIT_SECONDS,
      online: { view: online, ledger: ledgerOnline, balances: balancesOnline },
      offline: { reload: firstReload, view: offlineView },
      mint: {
        ...minted,
        elapsedAtClickSeconds: (minted.clickedAtMs - ledgerOnline.seenAtMs) / 1000,
      },
      ledgerWrites:
        'The check wrote the stored ledger three times, which no person does: ' +
        'back past the limit, back to just below the limit, and then back to the ' +
        'reading that the device stored online. The voucher of the margin case ' +
        'therefore lists about two hours more life in the last picture.',
      stale: {
        ageSeconds: staleAgeSeconds,
        seenAtMs: staleSeenAtMs,
        elapsedAtClickSeconds: (refused.clickedAtMs - staleSeenAtMs) / 1000,
        reload: staleReload,
        view: staleView,
        attempt: refused,
      },
      margin: {
        ageSeconds: marginAgeSeconds,
        seenAtMs: marginSeenAtMs,
        elapsedAtClickSeconds: marginElapsedSeconds,
        attempt: belowLimit,
      },
      requests: {
        total: log.length,
        byServiceWorker: log.filter((one) => one.outcome === 'worker').length,
        failed: log.filter((one) => one.outcome === 'failed').length,
        answeredByNetwork,
        unanswered: log.filter((one) => one.outcome === 'open').length,
      },
      passkeyPrompts: 'counted at navigator.credentials.get, in a virtual authenticator',
      failures,
      passed: failures.length === 0,
      screenshots: Object.values(PICTURES).map((name) => basename(shot(name))),
    };
    mkdirSync(dirname(outPath), { recursive: true });
    writeFileSync(outPath, `${JSON.stringify(record, null, 2)}\n`);
    console.log(`record written to ${outPath}`);
    if (failures.length > 0) process.exitCode = 1;
  } finally {
    await browser.close();
    served.close();
  }
}

await main();
