import { basename, dirname, extname, join, resolve } from 'node:path';
import { XLM_CODE } from 'senet-voucher';
import type { HTTPResponse, Page } from 'puppeteer-core';

/**
 * What the checks that drive the application share.
 *
 * Each check runs for one asset, writes its files, and reads the replies of
 * the service. A run for USDC must never overwrite the files of an XLM run, so
 * every check names its files by one rule.
 */

/** How long a check waits for a step that reaches the network. */
export const STEP_TIMEOUT_MS = 150_000;

/** The amount of the voucher that a check mints, as a person types it. The same figure serves both assets. */
export const VOUCHER_AMOUNT = '0.1';

/**
 * How many vouchers of that amount a run sends to a new account in a classic asset.
 *
 * One voucher needs one amount. The rest is a margin, so a second run on the
 * same account still holds enough.
 */
export const FUNDED_VOUCHERS = 10n;

/** The flag that selects the asset of the run. */
const ASSET_FLAG = '--asset';

/** Read a variable that the check cannot run without. */
export function required(name: string): string {
  const value = process.env[name];
  if (value === undefined || value === '') {
    throw new Error(`${name} is not set, and the check needs it`);
  }
  return value;
}

/** What the command line asks for. */
export interface Arguments {
  readonly assetCode: string;
  /** The record file that the caller named, or nothing for the default. */
  readonly outPath: string | null;
}

/** Read the asset flag and the record path from the command line. */
export function readArguments(argv: readonly string[]): Arguments {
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
 * The name of one file of a run.
 *
 * An XLM run keeps the name. Every other asset puts its code in front of the
 * extension, so two runs with one name write two files.
 */
export function assetFile(path: string, assetCode: string): string {
  if (assetCode === XLM_CODE) return path;
  const extension = extname(path);
  const stem = basename(path, extension);
  return join(dirname(path), `${stem}-${assetCode.toLowerCase()}${extension}`);
}

/** The record file of one run, from the name that the caller gave or the default. */
export function recordPath(named: string | null, fallback: string, assetCode: string): string {
  return assetFile(resolve(process.cwd(), named ?? fallback), assetCode);
}

/** One reply of the service to a submission, as a check reads it. */
export interface Submission {
  readonly outcome: string | null;
  /** Where the service stopped. `precheck` and `simulate` mean that it sent nothing to the network. */
  readonly stage: string | null;
  readonly hash: string | null;
  /** The whole fee that the service bid, in stroops. */
  readonly declaredFeeStroops: string | null;
  /** The fee that the network took, in stroops. */
  readonly feeChargedStroops: string | null;
  /** The code of a refusal before the network, when the service refused. */
  readonly refusal: string | null;
  /** Every field of the reply, so a record keeps what the service said. */
  readonly reply: Record<string, unknown>;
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
export async function readSubmission(response: HTTPResponse): Promise<Submission> {
  const body: unknown = await response.json();
  const fields: Record<string, unknown> =
    body !== null && typeof body === 'object' ? { ...body } : {};
  const error = fields['error'];
  const refusal =
    error !== null && typeof error === 'object' ? textField({ ...error }, 'code') : null;
  return {
    outcome: textField(fields, 'outcome'),
    stage: textField(fields, 'stage'),
    hash: textField(fields, 'hash'),
    declaredFeeStroops: textField(fields, 'declaredFeeStroops'),
    feeChargedStroops: textField(fields, 'feeChargedStroops'),
    refusal,
    reply: fields,
  };
}

/** The next reply of one service route, from the moment of the call. */
export function nextReply(page: Page, path: string): Promise<HTTPResponse> {
  return page.waitForResponse(
    (response) =>
      new URL(response.url()).pathname === path && response.request().method() === 'POST',
    { timeout: STEP_TIMEOUT_MS },
  );
}
