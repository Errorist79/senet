import {
  LEDGER_MEAN_CLOSE_SECONDS,
  TESTNET_CONFIGS,
  VoucherError,
  assertRemainingLife,
  configForContract,
  decodeVoucher,
  estimateLedger,
} from 'senet-voucher';
import type { DecodedVoucher } from 'senet-voucher';
import { ServiceError, fetchLedger, fetchRedemption, submitRedeem } from './api.js';
import type { RedeemReply, Redemption } from './api.js';
import { CameraError, wireScanButton } from './camera.js';
import { CONFIRM_POLL_MS, CONFIRM_TIMEOUT_MS, CONTRACTS_DISAGREE } from './config.js';
import { assetAmount, detail, element, fill, lifeLeft, make, short } from './dom.js';
import type { ScreenHooks } from './dom.js';
import { outcomeText, refusalAdvice } from './outcomes.js';
import { redeemDetails } from './receipt.js';
import {
  getAccount,
  getChain,
  getLedger,
  getMerchantAddress,
  ledgerAgeSeconds,
  setLedger,
  setMerchantAddress,
} from './store.js';

/**
 * The merchant screen.
 *
 * A merchant names the account that receives the funds. They then scan the
 * code that the payer shows, read what the voucher is worth, and take the
 * payment.
 *
 * The screen holds no protocol logic. The library reads the code and judges
 * it, and the service pays the fee and submits the transaction.
 */

/** The voucher that a merchant looks at, until they take it or drop it. */
interface Held {
  readonly voucher: DecodedVoucher;
  /** The asset that the voucher's contract moves. */
  readonly assetCode: string;
  /** Ledgers of life left. */
  readonly remaining: number;
}

/** Read a code and a message out of a caught value of unknown type. */
function reason(caught: unknown): { code: string; message: string } {
  if (caught instanceof VoucherError) return { code: caught.name, message: caught.message };
  if (caught instanceof CameraError) return { code: caught.problem, message: caught.message };
  if (caught instanceof ServiceError) return { code: caught.code, message: caught.message };
  return { code: 'APPLICATION_FAILED', message: 'The application could not finish that step.' };
}

/** Show one refusal that never reached the ledger. */
function showRefusal(panel: HTMLElement, code: string, message: string): void {
  const box = make('div', 'result result-bad');
  box.append(make('h2', 'result-title', 'Refused'), make('p', 'result-advice', message));
  box.append(detail('Reason', code));
  fill(panel, box);
}

/** Show what the service answered. */
function showResult(panel: HTMLElement, reply: RedeemReply): void {
  const text = outcomeText(reply.outcome, reply.assetCode);
  const box = make('div', `result result-${text.tone}`);
  box.append(
    make('h2', 'result-title', text.title),
    make('p', 'result-advice', text.advice),
    ...redeemDetails(reply),
  );
  fill(panel, box);
  if (reply.outcome === 'SUCCESS') void confirmFromFeed(box, reply);
}

/**
 * Wait for the chain to say that the contract paid.
 *
 * A submission that returns says the network accepted a transaction. Only the
 * contract's own event says that the payment happened, and the screen once
 * said `paid` on the strength of the first. This reads the second.
 *
 * The state is drawn from what the feed holds, and it is drawn again on every
 * answer. Three states exist rather than two, and the third is the one that a
 * screen usually forgets.
 */
async function confirmFromFeed(box: HTMLElement, reply: RedeemReply): Promise<void> {
  const line = make('p', 'confirming', 'The network took the payment. Waiting for the chain to confirm it.');
  box.append(line);

  const until = Date.now() + CONFIRM_TIMEOUT_MS;
  for (;;) {
    let found: Redemption | null = null;
    try {
      if (reply.hash !== null && reply.hash !== '') {
        found = await fetchRedemption(reply.voucherId, reply.hash);
      }
    } catch {
      // A service that does not answer is not a payment that failed. The wait
      // continues, and the bound below ends it.
    }
    if (
      found !== null &&
      found.tx_hash === reply.hash &&
      found.voucher_id === reply.voucherId &&
      found.payer === reply.payer &&
      found.recipient === reply.recipient &&
      found.contract_id === reply.contractId &&
      found.asset_code === reply.assetCode &&
      found.amount === reply.amount
    ) {
      line.className = 'confirmed';
      line.textContent = `The chain confirms this payment of ${assetAmount(found.amount, found.asset_code)}.`;
      box.append(detail('Confirmed in ledger', String(found.ledger)));
      box.append(detail('Confirmed hash', short(found.tx_hash), found.tx_hash));
      return;
    }
    if (Date.now() >= until) {
      // The submission succeeded, so this is not a failure and the screen must
      // not call it one. The funds may well have moved. The merchant gets the
      // transaction, which is what lets them settle it themselves.
      line.className = 'confirming confirming-late';
      line.textContent =
        'The network took this payment and the chain has not confirmed it yet. ' +
        'The payment may still be good. Check the transaction below, or ask ' +
        'the payer to show the code again.';
      return;
    }
    await new Promise((rest) => window.setTimeout(rest, CONFIRM_POLL_MS));
  }
}

/**
 * The ledger that the network reached.
 *
 * A merchant needs the network to take a payment at all, so the screen reads
 * the ledger rather than counting forward from an old one. It falls back to
 * counting only when the read fails, the way a payer's device counts when it
 * mints with no network.
 *
 * A merchant who cannot reach either cannot judge how long a voucher lives,
 * and this reports nothing rather than a guess.
 */
async function currentLedger(): Promise<number | null> {
  try {
    const read = await fetchLedger();
    setLedger({ sequence: read.sequence, seenAtMs: Date.now() });
    return read.sequence;
  } catch {
    const seen = getLedger();
    if (seen === null) return null;
    return estimateLedger(seen.sequence, ledgerAgeSeconds(seen));
  }
}

/**
 * Judge a decoded voucher against the ledger that the network reached.
 *
 * The library already refused a code with any of these faults:
 *
 * - an unknown format, or another network;
 * - a contract that is not on the accepted list;
 * - a credential that is not address bound;
 * - two deadlines that disagree.
 *
 * This adds the rule that belongs to the merchant: a voucher must live long
 * enough to survive the payment.
 */
function hold(voucher: DecodedVoucher, now: number): Held {
  return {
    voucher,
    assetCode: configForContract(TESTNET_CONFIGS, voucher.contractId).assetCode,
    remaining: assertRemainingLife(voucher.expireAt, now),
  };
}

/**
 * Wire the merchant screen to the document.
 *
 * It gives back the way to refresh itself and the way to leave. The account
 * arrives on another screen. A destination drawn once at start would then say
 * that this device holds nothing long after it holds an account.
 */
export function startMerchantScreen(): ScreenHooks {
  const form = element('merchant-form', HTMLFormElement);
  const payload = element('merchant-payload', HTMLTextAreaElement);
  const recipient = element('merchant-recipient', HTMLInputElement);
  const scanButton = element('merchant-scan', HTMLButtonElement);
  const destination = element('merchant-destination', HTMLDivElement);
  const destinationValue = element('merchant-destination-value', HTMLSpanElement);
  const elsewhere = element('merchant-elsewhere', HTMLButtonElement);
  const other = element('merchant-other', HTMLLabelElement);
  const otherLabel = element('merchant-other-label', HTMLSpanElement);
  const video = element('merchant-video', HTMLVideoElement);
  const panel = element('merchant-result', HTMLDivElement);

  /**
   * Show where the payment goes.
   *
   * A merchant taking a payment on their own phone should not type a fifty six
   * character address that the same screen is already displaying. A mistyped
   * address that happens to be valid sends the money where nobody can recover
   * it. The device's own account is therefore the default, and typing is the
   * deliberate path.
   */
  function showDestination(): void {
    const account = getAccount();
    const typed = getMerchantAddress();
    if (account === null) {
      // With no account the screen has nothing to offer, so it asks, and it
      // says why it is asking rather than presenting an empty box.
      destination.hidden = true;
      other.hidden = false;
      otherLabel.textContent =
        'This device holds no account, so name the account that receives the funds';
      recipient.value = typed;
      return;
    }
    if (typed !== '' && typed !== account.contractId) {
      // Somebody chose another destination, and that choice stands until they
      // clear it. The screen shows what it will really do.
      destination.hidden = true;
      other.hidden = false;
      otherLabel.textContent = 'Account that receives the funds';
      recipient.value = typed;
      return;
    }
    destination.hidden = false;
    other.hidden = true;
    destinationValue.textContent = short(account.contractId);
    destinationValue.dataset['full'] = account.contractId;
    recipient.value = account.contractId;
  }

  elsewhere.addEventListener('click', () => {
    destination.hidden = true;
    other.hidden = false;
    otherLabel.textContent = 'Account that receives the funds';
    recipient.value = '';
    recipient.focus();
  });

  showDestination();

  /** Show the voucher, and offer to take it. */
  function offer(held: Held): void {
    // The button names the asset and the amount too, so the press that
    // submits says what it takes.
    const worth = assetAmount(held.voucher.amount.toString(), held.assetCode);
    const box = make('div', 'result result-wait');
    box.append(
      make('h2', 'result-title', worth),
      make('p', 'result-advice', lifeLeft(held.remaining, LEDGER_MEAN_CLOSE_SECONDS)),
      detail('Payer', short(held.voucher.payer), held.voucher.payer),
      detail('Voucher', held.voucher.voucherId.toString()),
    );
    const take = make('button', 'submit', `Take ${worth}`);
    if (take instanceof HTMLButtonElement) {
      take.type = 'button';
      take.addEventListener('click', () => {
        take.disabled = true;
        void send(held);
      });
      box.append(take);
    }
    fill(panel, box);
  }

  /**
   * Read one code, whether the camera or the paste field carried it.
   *
   * The screen refuses a voucher that it cannot judge. The life check exists
   * to stop a merchant taking a voucher that expires during the payment. An
   * unknown ledger is therefore a refusal, and not a warning.
   */
  async function present(bytes: Uint8Array): Promise<void> {
    // The library reads the code with no network. A code for a contract that
    // is not on the accepted list stops here. No request reaches the service
    // before this check.
    let voucher: DecodedVoucher;
    try {
      voucher = decodeVoucher(TESTNET_CONFIGS, bytes);
    } catch (caught) {
      const { code, message } = reason(caught);
      showRefusal(panel, code, message);
      return;
    }
    const chain = getChain();
    if (chain === null) {
      showRefusal(
        panel,
        'NO_SETTINGS',
        'The service did not answer, so this device cannot take a voucher yet.',
      );
      return;
    }
    if (!chain.agrees) {
      showRefusal(panel, CONTRACTS_DISAGREE.code, CONTRACTS_DISAGREE.message);
      return;
    }
    const now = await currentLedger();
    if (now === null) {
      showRefusal(
        panel,
        'NO_LEDGER',
        'This device does not know which ledger the network reached, so it cannot ' +
          'say whether this voucher still lives. Check the network, then scan again.',
      );
      return;
    }
    try {
      offer(hold(voucher, now));
    } catch (caught) {
      const { code, message } = reason(caught);
      showRefusal(panel, code, message);
    }
  }

  const stopScan = wireScanButton(scanButton, video, {
    onStart: () => {
      fill(panel, make('p', 'waiting', 'Point the camera at the code that the payer shows.'));
    },
    onFound: (found) => {
      void present(found.bytes);
    },
    onFailure: (caught) => {
      const { code, message } = reason(caught);
      showRefusal(panel, code, message);
    },
  });

  form.addEventListener('submit', (event) => {
    event.preventDefault();
    const text = payload.value.trim();
    if (text === '') {
      showRefusal(panel, 'MISSING_FIELD', 'Scan a code, or paste one into the box.');
      return;
    }
    try {
      void present(Uint8Array.from(window.atob(text), (character) => character.charCodeAt(0)));
    } catch {
      showRefusal(panel, 'MALFORMED_CODE', 'That is not a voucher code.');
    }
  });

  /** Send one voucher to the service, and show what it answers. */
  async function send(held: Held): Promise<void> {
    const account = getAccount();
    const address = recipient.value.trim() === '' ? (account?.contractId ?? '') : recipient.value.trim();
    if (address === '') {
      showRefusal(panel, 'MISSING_FIELD', 'Name the account that receives the funds.');
      return;
    }
    // A destination that is this device's own account needs no remembering,
    // because the account is where it comes from.
    if (account === null || address !== account.contractId) setMerchantAddress(address);
    fill(panel, make('p', 'waiting', 'The service is paying the fee and waiting for a ledger.'));
    try {
      showResult(panel, await submitRedeem(held.voucher.entry.toXDR('base64'), address));
    } catch (caught) {
      const { code, message } = reason(caught);
      showRefusal(panel, code, refusalAdvice(code, held.assetCode) ?? message);
    }
  }

  return { refresh: showDestination, leave: stopScan };
}
