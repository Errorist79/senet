import { TESTNET_CONFIGS, formatAmount } from 'senet-voucher';

/**
 * The document helpers.
 *
 * Every reader checks the element that it found. A rename in the markup then
 * fails at start with a clear message, and not later with a blank screen.
 */

/**
 * What a screen does when a person reaches it, and when they leave it.
 *
 * A screen draws from what the device holds, and another screen can change
 * that, so a screen draws itself again when a person reaches it. A screen that
 * holds the camera releases it when a person leaves, because nobody aims a
 * camera behind a hidden screen.
 */
export interface ScreenHooks {
  readonly refresh: () => void;
  readonly leave: () => void;
}

/** The element with `id`, when it is of the kind that the caller needs. */
export function element<T extends Element>(
  id: string,
  kind: new () => T,
): T {
  const found = document.getElementById(id);
  if (found === null) throw new Error(`the page carries no element with id ${id}`);
  if (!(found instanceof kind)) {
    throw new Error(`the element ${id} is not a ${kind.name}`);
  }
  return found;
}

/** Build one element, with text and a class. */
export function make(
  tag: string,
  className: string,
  text = '',
): HTMLElement {
  const node = document.createElement(tag);
  node.className = className;
  if (text !== '') node.textContent = text;
  return node;
}

/**
 * One labelled value in a list of details.
 *
 * A long identifier reads better shortened, so the row shows the short form
 * and keeps the whole value in `data-full`. A person reads the first, and
 * anything that copies or checks the value reads the second.
 */
export function detail(label: string, value: string, full = value): HTMLElement {
  const row = make('div', 'detail');
  const shown = make('span', 'detail-value', value);
  if (full !== value) shown.dataset['full'] = full;
  row.append(make('span', 'detail-label', label), shown);
  return row;
}

/** Replace everything inside a node. */
export function fill(node: Element, ...children: readonly Node[]): void {
  node.replaceChildren(...children);
}

/**
 * Offer every listed asset in a select, in the order of the list.
 *
 * The first entry is XLM, so a new screen offers XLM until the person chooses.
 */
export function fillAssetChoice(select: HTMLSelectElement): void {
  for (const { assetCode } of TESTNET_CONFIGS) {
    const option = make('option', '', assetCode);
    if (option instanceof HTMLOptionElement) {
      option.value = assetCode;
      select.append(option);
    }
  }
}

/** Text that holds a whole number of smallest units, as the service and the store write it. */
const UNITS_TEXT = /^-?\d+$/;

/** Whether a text holds a whole number of smallest units. */
export function isUnits(text: string): boolean {
  return UNITS_TEXT.test(text);
}

/**
 * An amount in the smallest unit of an asset, as decimal text with the asset
 * code. Every reader checks the text with `isUnits`, so the conversion cannot
 * fail here.
 */
export function assetAmount(units: string, assetCode: string): string {
  return `${formatAmount(BigInt(units))} ${assetCode}`;
}

/** A long identifier, shortened for a screen but never for a copy. */
export function short(value: string): string {
  return value.length <= 16 ? value : `${value.slice(0, 8)}…${value.slice(-8)}`;
}

/**
 * A count of ledgers, as a person reads it.
 *
 * A ledger closes about every five seconds, so a count of ledgers is a
 * duration. The text stays vague on purpose, because the number is an estimate.
 */
export function lifeLeft(ledgers: number, secondsPerLedger: number): string {
  if (ledgers <= 0) return 'expired';
  const seconds = Math.round(ledgers * secondsPerLedger);
  if (seconds < 90) return `about ${seconds} seconds left`;
  const minutes = Math.round(seconds / 60);
  if (minutes < 90) return `about ${minutes} minutes left`;
  return `about ${Math.round(minutes / 60)} hours left`;
}
