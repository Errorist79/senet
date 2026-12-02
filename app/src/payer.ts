import {
  LEDGER_MEAN_CLOSE_SECONDS,
  LIFETIMES,
  StaleLedgerError,
  TESTNET_CONFIGS,
  VoucherError,
  configForAsset,
  configForContract,
  decodeVoucher,
  encodeVoucher,
  estimateLedger,
  formatAmount,
  offlineExpireAt,
  parseAmount,
  randomNonce,
  randomVoucherId,
  remainingLedgers,
  signVoucher,
} from 'senet-voucher';
import type { DecodedVoucher, LifetimeName, Voucher } from 'senet-voucher';
import { balanceRows, readBalances, writeRow } from './account.js';
import { ageText, durationText, exactDurationText, staleReading } from './banner.js';
import { ServiceError, submitRedeem } from './api.js';
import { assetAmount, detail, element, fill, fillAssetChoice, lifeLeft, make, short } from './dom.js';
import type { ScreenHooks } from './dom.js';
import { encodeBytes, drawToCanvas } from './qr.js';
import { CODE_SIZE, CONTRACTS_DISAGREE } from './config.js';
import { passkeySigner } from './passkey.js';
import { redeemDetails } from './receipt.js';
import {
  getAccount,
  getChain,
  getLedger,
  getVouchers,
  ledgerAgeSeconds,
  setVouchers,
} from './store.js';
import type { StoredVoucher } from './store.js';

/**
 * The payer screen.
 *
 * A payer chooses an asset, names an amount, picks how long the voucher lives,
 * and shows the code. The mint makes no network call: the device counts
 * forward from the last ledger it saw, and the passkey signs.
 *
 * That is the whole point of this screen. A payer with no network can still
 * pay, so nothing on this path may reach for one.
 */

/** The lifetimes that the screen offers, in the order that it shows them. */
const LIFETIME_ORDER: readonly LifetimeName[] = ['5m', '15m', '1h', '12h'];

/** The lifetime that the screen offers first. */
const DEFAULT_LIFETIME: LifetimeName = '15m';

/** How a lifetime reads to a person. */
const LIFETIME_LABELS: Readonly<Record<LifetimeName, string>> = {
  '5m': '5 minutes',
  '15m': '15 minutes',
  '1h': '1 hour',
  '12h': '12 hours',
};

/** Whether a value names a lifetime that this screen offers. */
function isLifetimeName(value: string): value is LifetimeName {
  return LIFETIME_ORDER.some((name) => name === value);
}

/** How often the screen writes the age of the ledger reading again, in milliseconds. */
const AGE_TICK_MS = 1_000;

/** The browser events that report a change of the network link. */
const LINK_EVENTS = ['online', 'offline'] as const;

/**
 * Why a mint cannot use the ledger reading, and what the person does about it.
 *
 * The text names the age and the limit in units that a person reads, and the
 * one action that clears the refusal. A clock that moved back leaves no age to
 * name, so the text names the cause instead.
 *
 * The short form of an age names whole units only. An age just past the limit
 * then reads the same as the limit, so such an age names every unit instead.
 */
function staleAdvice(refusal: StaleLedgerError): string {
  const limit = durationText(refusal.limitSeconds);
  const age = ageText(refusal.elapsedSeconds);
  const shownAge = age === limit ? exactDurationText(refusal.elapsedSeconds) : age;
  return (
    (shownAge === null
      ? 'The device clock moved back after the last ledger reading, so the age of that reading is not known. '
      : `This device read the ledger ${shownAge} ago. `) +
    `A voucher needs a reading that is at most ${limit} old. ` +
    'Open the application once with a network. The device then reads the ledger again.'
  );
}

/** Read a code and a message out of a caught value of unknown type. */
function reason(caught: unknown): { code: string; message: string } {
  if (caught instanceof StaleLedgerError) {
    return { code: caught.name, message: staleAdvice(caught) };
  }
  if (caught instanceof VoucherError) return { code: caught.name, message: caught.message };
  if (caught instanceof ServiceError) return { code: caught.code, message: caught.message };
  if (caught instanceof Error && caught.name === 'NotAllowedError') {
    return { code: 'REFUSED', message: 'You did not confirm the passkey, so nothing happened.' };
  }
  return { code: 'APPLICATION_FAILED', message: 'The application could not finish that step.' };
}

/**
 * Read a stored voucher back out of its payload.
 *
 * The service takes the entry, and the payload carries the prefix in front of
 * it. The library wrote both, and it reads both back. The read accepts only
 * the contract that the device stored, so a payload for another contract stops
 * here and reaches no network.
 */
function decodeStored(voucher: StoredVoucher): DecodedVoucher {
  const bytes = Uint8Array.from(window.atob(voucher.payloadBase64), (c) => c.charCodeAt(0));
  return decodeVoucher([configForContract(TESTNET_CONFIGS, voucher.contractId)], bytes);
}

/** Whether one account signed a stored voucher. A payload that no longer reads is nobody's. */
function signedBy(voucher: StoredVoucher, contractId: string): boolean {
  try {
    return decodeStored(voucher).payer === contractId;
  } catch {
    return false;
  }
}

/** Wire the payer screen to the document. */
export function startPayerScreen(): ScreenHooks {
  const form = element('payer-form', HTMLFormElement);
  const asset = element('payer-asset', HTMLSelectElement);
  const amountLabel = element('payer-amount-label', HTMLSpanElement);
  const amount = element('payer-amount', HTMLInputElement);
  const lifetime = element('payer-lifetime', HTMLSelectElement);
  const mint = element('payer-mint', HTMLButtonElement);
  const panel = element('payer-panel', HTMLDivElement);
  const list = element('payer-list', HTMLDivElement);
  const balanceBox = element('payer-balances', HTMLDivElement);
  const offline = element('payer-offline', HTMLDivElement);
  const stale = element('payer-stale', HTMLParagraphElement);
  const ledgerRow = detail('Last ledger', 'no ledger seen');
  offline.append(ledgerRow);

  fillAssetChoice(asset);

  for (const name of LIFETIME_ORDER) {
    const option = make('option', '', LIFETIME_LABELS[name]);
    if (option instanceof HTMLOptionElement) {
      option.value = name;
      option.selected = name === DEFAULT_LIFETIME;
      lifetime.append(option);
    }
  }

  /** Name the chosen asset and its largest amount on the form. */
  function showAsset(): void {
    const config = configForAsset(TESTNET_CONFIGS, asset.value);
    amountLabel.textContent = `Amount in ${config.assetCode}`;
    amount.max = formatAmount(config.maxAmount);
  }

  /**
   * Read what the account holds of each asset.
   *
   * This read needs a network, and a mint does not. A row without an answer
   * shows the last known value, so a payer with no network still sees one.
   * The notice above the rows then says that the screen shows last known
   * values, with the last ledger and its age.
   *
   * Each read draws new rows. A read that started for an earlier account then
   * writes into rows that the screen no longer shows.
   */
  async function showBalances(): Promise<void> {
    const balances = balanceRows('payer');
    fill(balanceBox, ...balances.map(({ row }) => row));
    const account = getAccount();
    if (account === null) {
      for (const { row } of balances) writeRow(row, 'no account on this device');
      offline.hidden = navigator.onLine;
      return;
    }
    const answered = await readBalances(account.contractId, balances);
    if (balances.some(({ row }) => row.isConnected)) offline.hidden = answered;
  }

  /**
   * Say which ledger the device knows and how old that record is. Say also
   * why a mint refuses a ledger record that is too old.
   *
   * The age grows while the screen shows, so a timer calls this again.
   */
  function showLedger(): void {
    const seen = getLedger();
    const refusal = seen === null ? null : staleReading(seen);
    const age = seen === null ? null : ageText(ledgerAgeSeconds(seen));
    writeRow(
      ledgerRow,
      seen === null
        ? 'no ledger seen'
        : `${seen.sequence}, ${age === null ? 'age unknown' : `read ${age} ago`}`,
    );
    stale.textContent = refusal === null ? '' : staleAdvice(refusal);
    stale.hidden = refusal === null;
  }

  /** Show one failure, in the shape that every screen uses. */
  function showProblem(code: string, message: string): void {
    const box = make('div', 'result result-bad');
    box.append(make('h2', 'result-title', 'That did not work'), make('p', 'result-advice', message));
    box.append(detail('Reason', code));
    fill(panel, box);
  }

  /**
   * Draw one voucher's code, so a merchant can read it.
   *
   * The screen carries the amount, the code and the voucher name. A payer
   * hands the code over and reads the amount back, and nothing else on this
   * screen helps them do that.
   */
  function showCode(voucher: StoredVoucher): void {
    const bytes = Uint8Array.from(window.atob(voucher.payloadBase64), (c) => c.charCodeAt(0));
    const symbol = encodeBytes(bytes);
    const box = make('div', 'result result-good');
    box.append(
      make('h2', 'result-title', assetAmount(voucher.amount, voucher.assetCode)),
      make('p', 'result-advice', 'Show this to the merchant. It works with no network.'),
    );
    const canvas = document.createElement('canvas');
    canvas.className = 'code';
    box.append(canvas, detail('Voucher', voucher.voucherId));
    fill(panel, box);
    drawToCanvas(canvas, symbol, CODE_SIZE);
  }

  /**
   * Draw every voucher that the current account signed.
   *
   * The filter sits on the screen and not in the store. The store keeps every
   * voucher that this device minted, because a later sign in can bring another
   * account back. A void pays a voucher to the current account. For a voucher
   * of another account, that is a payment between two accounts and not a void.
   * The payer comes from the signed entry, because the contract checks that
   * entry and not the stored copy.
   */
  function showList(): void {
    const account = getAccount();
    const vouchers =
      account === null ? [] : getVouchers().filter((one) => signedBy(one, account.contractId));
    if (vouchers.length === 0) {
      fill(list, make('p', 'screen-note', 'No voucher yet. Mint one above.'));
      return;
    }
    const seen = getLedger();
    const now = seen === null ? null : estimateLedger(seen.sequence, ledgerAgeSeconds(seen));
    const rows = vouchers.map((voucher) => {
      const row = make('div', `voucher voucher-${voucher.state}`);
      const left = now === null ? null : remainingLedgers(voucher.expireAt, now);
      row.append(
        make('span', 'voucher-amount', assetAmount(voucher.amount, voucher.assetCode)),
        make(
          'span',
          'voucher-life',
          voucher.state === 'void'
            ? 'voided'
            : left === null
              ? 'life unknown'
              : lifeLeft(left, LEDGER_MEAN_CLOSE_SECONDS),
        ),
      );
      const show = make('button', 'link-button', 'Show');
      if (show instanceof HTMLButtonElement && voucher.state === 'active') {
        show.type = 'button';
        show.addEventListener('click', () => showCode(voucher));
        row.append(show);
      }
      const drop = make('button', 'link-button', 'Void');
      if (drop instanceof HTMLButtonElement && voucher.state === 'active') {
        drop.type = 'button';
        drop.addEventListener('click', () => {
          drop.disabled = true;
          void voidVoucher(voucher);
        });
        row.append(drop);
      }
      if (voucher.voidHash !== null) {
        row.append(make('span', 'voucher-hash', short(voucher.voidHash)));
      }
      return row;
    });
    fill(list, ...rows);
  }

  /**
   * Mint one voucher, with no network call.
   *
   * The device counts forward from the last ledger it saw. Both deadlines come
   * from one computed value, and the library refuses to let them drift apart.
   */
  async function mintVoucher(): Promise<void> {
    const chain = getChain();
    const account = getAccount();
    if (chain === null) {
      showProblem('NO_SETTINGS', 'This device has no settings yet. Open it once with a network.');
      return;
    }
    if (!chain.agrees) {
      showProblem(CONTRACTS_DISAGREE.code, CONTRACTS_DISAGREE.message);
      return;
    }
    if (account === null) {
      showProblem('NO_ACCOUNT', 'Create an account first, on the account screen.');
      return;
    }
    const seen = getLedger();
    if (seen === null) {
      showProblem(
        'NO_LEDGER',
        'This device knows no ledger, so it cannot say when a voucher expires. ' +
          'Open the application once with a network, then mint offline.',
      );
      return;
    }

    mint.disabled = true;
    try {
      const config = configForAsset(TESTNET_CONFIGS, asset.value);
      const units = parseAmount(amount.value.trim());
      const name = isLifetimeName(lifetime.value) ? lifetime.value : DEFAULT_LIFETIME;
      // The library refuses a ledger reading that is too old here. The refusal
      // comes before the screen asks for the passkey, and before the device does.
      const voucher: Voucher = {
        payer: account.contractId,
        amount: units,
        voucherId: randomVoucherId(),
        expireAt: offlineExpireAt(config, seen.sequence, ledgerAgeSeconds(seen), LIFETIMES[name]),
      };
      fill(
        panel,
        make(
          'p',
          'waiting',
          `Your device is asking you to confirm a voucher for ` +
            `${assetAmount(units.toString(), config.assetCode)}.`,
        ),
      );
      const entry = await signVoucher(config, voucher, randomNonce(), passkeySigner(chain));
      const payload = encodeVoucher(config, entry);
      let binary = '';
      for (const byte of payload) binary += String.fromCharCode(byte);
      const stored: StoredVoucher = {
        voucherId: voucher.voucherId.toString(),
        amount: voucher.amount.toString(),
        contractId: config.contractId,
        assetCode: config.assetCode,
        expireAt: voucher.expireAt,
        mintedAtMs: Date.now(),
        payloadBase64: window.btoa(binary),
        state: 'active',
        voidHash: null,
      };
      setVouchers([stored, ...getVouchers()]);
      showList();
      showCode(stored);
    } catch (caught) {
      const { code, message } = reason(caught);
      showProblem(code, message);
    } finally {
      mint.disabled = false;
    }
  }

  /**
   * Void one voucher, and pay it back to the payer's own account.
   *
   * Nothing on chain cancels a voucher. The host refuses a nonce that it
   * already saw, so a spent voucher is an unusable one. A payment to yourself
   * spends it and costs you nothing.
   */
  async function voidVoucher(voucher: StoredVoucher): Promise<void> {
    const account = getAccount();
    const chain = getChain();
    if (account === null || chain === null) {
      showProblem('NO_ACCOUNT', 'This device has no account, so it cannot void a voucher.');
      return;
    }
    fill(
      panel,
      make(
        'p',
        'waiting',
        `Paying ${assetAmount(voucher.amount, voucher.assetCode)} back to your own account.`,
      ),
    );
    try {
      const decoded = decodeStored(voucher);
      const reply = await submitRedeem(decoded.entry.toXDR('base64'), account.contractId);
      const box = make('div', `result result-${reply.outcome === 'SUCCESS' ? 'good' : 'bad'}`);
      box.append(
        make('h2', 'result-title', reply.outcome === 'SUCCESS' ? 'Voided' : 'Not voided'),
        make(
          'p',
          'result-advice',
          reply.outcome === 'SUCCESS'
            ? 'Nobody else can use this voucher now. The funds stayed with you.'
            : 'The voucher is still out there. Try again.',
        ),
        ...redeemDetails(reply),
      );
      fill(panel, box);
      if (reply.outcome === 'SUCCESS') {
        setVouchers(
          getVouchers().map((one) =>
            one.voucherId === voucher.voucherId
              ? { ...one, state: 'void' as const, voidHash: reply.hash }
              : one,
          ),
        );
      }
      showList();
    } catch (caught) {
      const { code, message } = reason(caught);
      showProblem(code, message);
      showList();
    }
  }

  form.addEventListener('submit', (event) => {
    event.preventDefault();
    void mintVoucher();
  });
  asset.addEventListener('change', showAsset);

  showAsset();
  showList();
  void showBalances();

  /** The timer that writes the age of the ledger reading while the screen shows. */
  let ticker: number | null = null;
  /**
   * Read the balances again when the network link changes. The rows and the
   * notice then follow at once, and not at the next visit. The screen listens
   * only while it shows, because a hidden screen needs no read.
   */
  const reread = (): void => void showBalances();
  return {
    refresh: () => {
      showList();
      void showBalances();
      showLedger();
      ticker ??= window.setInterval(showLedger, AGE_TICK_MS);
      for (const change of LINK_EVENTS) window.addEventListener(change, reread);
    },
    leave: () => {
      if (ticker !== null) window.clearInterval(ticker);
      ticker = null;
      for (const change of LINK_EVENTS) window.removeEventListener(change, reread);
    },
  };
}
