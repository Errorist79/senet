import { StaleLedgerError, TESTNET_CONFIGS, assertFreshLedger } from 'senet-voucher';
import { BUILD_ID_LENGTH } from './config.js';
import { element, short } from './dom.js';
import { getAccount, getLedger, ledgerAgeSeconds } from './store.js';
import type { StoredLedger } from './store.js';

/**
 * The four facts along the bottom of every screen.
 *
 * They stay apart on purpose. A device with an account and no network can
 * still mint. A device with a network and no account can do nothing. One
 * combined light would hide which of the two a person holds.
 *
 * The banner is its own module so that any screen can correct a fact the
 * moment it changes one. A fact drawn once at start goes stale, and a banner
 * that says `no account yet` beside an account is worse than no banner.
 */

/** How old a ledger reading may be, in seconds, before the banner calls it stale. */
const STALE_LEDGER_SECONDS = 60;

/** The units of a duration, largest first. A shorter duration counts seconds. */
const DURATION_UNITS = [
  { name: 'day', seconds: 86_400 },
  { name: 'hour', seconds: 3_600 },
  { name: 'minute', seconds: 60 },
] as const;

/**
 * The count of a unit from which a duration uses that unit.
 *
 * At one and a half, 80 seconds reads as 80 seconds and not as 1 minute.
 */
const UNIT_FROM_COUNT = 1.5;

/** A count of one unit, as a person reads it. */
function countText(count: number, name: string): string {
  return `${count} ${name}${count === 1 ? '' : 's'}`;
}

/**
 * A duration in seconds, as a person reads it.
 *
 * A large unit also names the whole count of the next unit. A limit of 2 hours
 * and an age of 2 hours and 1 minute must not read the same.
 */
export function durationText(seconds: number): string {
  const at = DURATION_UNITS.findIndex((one) => seconds >= one.seconds * UNIT_FROM_COUNT);
  const unit = DURATION_UNITS[at];
  if (unit === undefined) return countText(Math.round(seconds), 'second');
  const whole = Math.floor(seconds / unit.seconds);
  const next = DURATION_UNITS[at + 1] ?? { name: 'second', seconds: 1 };
  const rest = Math.floor((seconds - whole * unit.seconds) / next.seconds);
  const head = countText(whole, unit.name);
  return rest === 0 ? head : `${head} ${countText(rest, next.name)}`;
}

/**
 * A duration in whole seconds, rounded up, that names every unit that is not
 * zero.
 *
 * `durationText` drops the smaller units, so an age just past a limit can read
 * the same as the limit. Rounded up and with every unit, an age above a limit
 * in whole seconds always reads above it.
 */
export function exactDurationText(seconds: number): string {
  let rest = Math.ceil(seconds);
  const parts: string[] = [];
  for (const unit of [...DURATION_UNITS, { name: 'second', seconds: 1 }]) {
    const count = Math.floor(rest / unit.seconds);
    rest -= count * unit.seconds;
    if (count > 0) parts.push(countText(count, unit.name));
  }
  return parts.join(' ');
}

/**
 * The age of the stored ledger in words, or `null` when the age is not known.
 *
 * A device clock that moved back after the device stored the ledger gives a
 * negative age. The real age is then unknown, and the library refuses it.
 */
export function ageText(seconds: number): string | null {
  return Number.isFinite(seconds) && seconds >= 0 ? durationText(seconds) : null;
}

/**
 * The refusal that a mint meets with this stored ledger, or `null` when a
 * mint can use it.
 *
 * The library holds the limit, so a screen asks the library and never compares
 * the age itself.
 */
export function staleReading(seen: StoredLedger): StaleLedgerError | null {
  try {
    assertFreshLedger(ledgerAgeSeconds(seen));
    return null;
  } catch (caught) {
    if (caught instanceof StaleLedgerError) return caught;
    throw caught;
  }
}

/** How a fact reads: settled, going out of date, absent or unusable, or not known. */
type FactState = 'ready' | 'stale' | 'lost' | 'unknown';

/** Write one fact. */
function setFact(id: string, text: string, state: FactState): void {
  const view = element(id, HTMLParagraphElement);
  view.textContent = text;
  view.dataset['state'] = state;
}

/** Say whether this device holds an account. */
export function showDeviceFact(): void {
  const account = getAccount();
  if (account === null) {
    setFact('fact-device', 'no account yet', 'unknown');
    return;
  }
  setFact('fact-device', `account ${short(account.contractId)}`, 'ready');
}

/**
 * Say whether the service answered, and whether it names the voucher
 * contracts that this build accepts.
 *
 * `agrees` is `null` when the service did not answer this time. A service that
 * names other contracts is a configuration fault, and the fact says so in the
 * same colour as a service that never answered.
 */
export function showServiceFact(agrees: boolean | null, everAnswered: boolean): void {
  if (agrees === true) {
    const assets = TESTNET_CONFIGS.map((config) => config.assetCode).join(' and ');
    setFact('fact-service', `service on ${assets}`, 'ready');
    return;
  }
  if (agrees === false) {
    setFact('fact-service', 'the service names other contracts than this build', 'lost');
    return;
  }
  setFact(
    'fact-service',
    everAnswered ? 'the service did not answer' : 'the service has never answered',
    everAnswered ? 'stale' : 'lost',
  );
}

/**
 * Say which ledger this device knows, and how old that record is.
 *
 * The fact turns to `lost` when a mint can no longer use the stored ledger.
 */
export function showLedgerFact(): void {
  const seen = getLedger();
  if (seen === null) {
    setFact('fact-ledger', 'no ledger seen', 'lost');
    return;
  }
  const age = ledgerAgeSeconds(seen);
  const shown = ageText(age);
  setFact(
    'fact-ledger',
    `ledger ${seen.sequence}, ${shown === null ? 'age unknown' : `${shown} old`}`,
    staleReading(seen) !== null ? 'lost' : age > STALE_LEDGER_SECONDS ? 'stale' : 'ready',
  );
}

/**
 * Say which build this is.
 *
 * A person who presses a button that changes the application needs to see the
 * change with their own eyes. This is the string that changes. It carries the
 * same form as the identity that the origin publishes, so a person compares the
 * two without a translation.
 */
export function showBuildFact(commit: string | null): void {
  if (commit === null) {
    setFact('fact-build', 'build unknown', 'unknown');
    return;
  }
  setFact('fact-build', `build ${commit.slice(0, BUILD_ID_LENGTH)}`, 'ready');
}
