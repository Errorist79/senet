import { TESTNET_CONFIGS, XLM_CODE } from 'senet-voucher';
import { ServiceError, fetchBalance, fundAddress } from './api.js';
import { showDeviceFact } from './banner.js';
import { assetAmount, detail, element, fill, make, short } from './dom.js';
import type { ScreenHooks } from './dom.js';
import { PasskeyKitError, PasskeyKitErrorCode } from 'passkey-kit';
import { createAccount, restoreAccount, signInAccount } from './passkey.js';
import { clearAccount, getAccount, getBalance, getChain, setBalance } from './store.js';
import type { StoredAccount } from './store.js';

/**
 * The account screen.
 *
 * A person creates a passkey account, funds it, and sees what it holds. No
 * seed phrase exists: the passkey stays inside the device's authenticator, and
 * the account is a contract that accepts it as a signer.
 */

/** Read a message out of a caught value of unknown type. */
function reason(caught: unknown): string {
  if (caught instanceof ServiceError) return caught.message;
  if (caught instanceof Error) return caught.message;
  return 'the application could not finish that step';
}

/**
 * Why a sign in did not find an account, in words a person can act on.
 *
 * The kit's own messages describe a credential, an index and a contract code.
 * A person who reinstalled the application needs to know whether to try
 * another passkey, create an account, or try again later.
 */
function signInReason(caught: unknown): string {
  if (!(caught instanceof PasskeyKitError)) return reason(caught);
  switch (caught.code) {
    case PasskeyKitErrorCode.WALLET_NOT_FOUND:
      return (
        'That passkey holds no account on this name. Create an account, or ' +
        'try the passkey that you made here.'
      );
    case PasskeyKitErrorCode.WALLET_OWNERSHIP_MISMATCH:
      // The kit also raises this code for a stale or incomplete index answer.
      // It raises it for an account on wallet code that this build does not
      // accept, too. An earlier version of this application made such accounts.
      return (
        'The network could not prove that this passkey controls the account. ' +
        'The account index can be behind, so try again in a minute. An account ' +
        'that an earlier version of this application made cannot sign in here. ' +
        'Create a new account.'
      );
    case PasskeyKitErrorCode.WALLET_AMBIGUOUS:
      return (
        'That passkey controls more than one account, so the application cannot ' +
        'choose one. Create a new account with a new passkey.'
      );
    case PasskeyKitErrorCode.WALLET_LEGACY_CODE:
      return (
        'That account runs old wallet code, and this application cannot use it. ' +
        'Create a new account.'
      );
    case PasskeyKitErrorCode.INDEXER_REQUEST_FAILED:
      return 'The account index did not answer. Try again when you have a network.';
    case PasskeyKitErrorCode.WEBAUTHN_CANCELLED:
      return 'Your device did not confirm the passkey.';
    default:
      return reason(caught);
  }
}

/** One balance row on a screen, and the asset that it shows. */
export interface BalanceRow {
  readonly assetCode: string;
  readonly row: HTMLElement;
}

/**
 * One balance row for each accepted asset, in the order of the list.
 *
 * The id names the screen and the asset, so a check can find the row of one
 * asset on one screen.
 */
export function balanceRows(screen: string): BalanceRow[] {
  return TESTNET_CONFIGS.map(({ assetCode }) => {
    const row = detail(`${assetCode} balance`, 'reading');
    row.id = `${screen}-balance-${assetCode.toLowerCase()}`;
    return { assetCode, row };
  });
}

/** Write one text into the value of a balance row. */
export function writeRow(row: HTMLElement, value: string): void {
  const shown = row.querySelector('.detail-value');
  if (shown !== null) shown.textContent = value;
}

/**
 * What an address holds of one asset, in words.
 *
 * `null` means that no balance entry exists. A passkey account keeps its
 * balance inside the asset contract, so it needs no trustline to receive one.
 */
function holding(amount: string | null, assetCode: string): string {
  return amount === null ? `no ${assetCode} yet` : assetAmount(amount, assetCode);
}

/** How a row names the moment of a read. A phone can stay offline for days, so it names the date. */
const READ_TIME = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' });

/**
 * The last balance that this device kept for one address and asset, in words.
 *
 * The text names the time of the read, so a person never takes it for a
 * balance that the service reported now.
 */
function lastKnown(address: string, assetCode: string): string {
  const kept = getBalance(address, assetCode);
  if (kept === null) return 'unknown, the service did not answer';
  return `${holding(kept.amount, assetCode)}, last known, read on ${READ_TIME.format(kept.readAtMs)}`;
}

/**
 * Read every balance of one address, and write each into its row.
 *
 * The device keeps each answer with the time that it arrived. A row without an
 * answer shows the last known value for the same address and asset. A row has
 * no answer in two cases:
 *
 * - `navigator.onLine` is false. The device then has no network link, so the
 *   row sends no request. A request would wait for the timeout and then fail.
 * - The read failed. `navigator.onLine` is also true on a link that carries no
 *   traffic, and when the service is down. Only a failed read shows those.
 *
 * The result is `true` when every row shows an answer that arrived now.
 */
export async function readBalances(address: string, rows: readonly BalanceRow[]): Promise<boolean> {
  const answered = await Promise.all(
    rows.map(async ({ assetCode, row }) => {
      let fresh: string | null = null;
      if (navigator.onLine) {
        try {
          const { amount } = await fetchBalance(address, assetCode);
          setBalance({ address, assetCode, amount, readAtMs: Date.now() });
          fresh = holding(amount, assetCode);
        } catch {
          // The row shows the last known value instead.
        }
      }
      writeRow(row, fresh ?? lastKnown(address, assetCode));
      return fresh !== null;
    }),
  );
  return answered.every((one) => one);
}

/** Show one failure, in the same shape that every screen uses. */
function showProblem(panel: HTMLElement, message: string): void {
  const box = make('div', 'result result-bad');
  box.append(make('h2', 'result-title', 'That did not work'), make('p', 'result-advice', message));
  fill(panel, box);
}

/** Wire the account screen to the document. */
export function startAccountScreen(): ScreenHooks {
  const panel = element('account-panel', HTMLDivElement);
  const create = element('account-create', HTMLButtonElement);
  const name = element('account-name', HTMLInputElement);
  const form = element('account-form', HTMLFormElement);
  const signIn = element('account-signin', HTMLButtonElement);
  const signInBox = element('account-signin-box', HTMLDivElement);

  /**
   * The account on the screen and its balance rows.
   *
   * Funds arrive while another screen is open, so a return to this screen reads
   * the balances again.
   */
  let shown: { readonly account: StoredAccount; readonly balances: readonly BalanceRow[] } | null =
    null;

  /**
   * Whether this account belongs to the name that serves the page.
   *
   * A passkey binds to the domain that created it. An account created under
   * one name keeps its funds under another, and its passkey signs nothing
   * there. Nothing on chain reports that, so the screen does.
   */
  function belongsHere(account: StoredAccount): boolean {
    return account.origin === null || account.origin === window.location.origin;
  }

  /**
   * What a sign in gives back, and what it does not.
   *
   * A sign in returns the account and the funds. It returns no voucher,
   * because a voucher exists only on the device that made it.
   *
   * That costs the person no money. A voucher reserves nothing, and the chain
   * never hears of it until somebody redeems it. A voucher that nobody holds
   * is never redeemed, and the funds stay where they are.
   *
   * One case needs care, and it is the reason this text exists. A person who
   * kept a copy of a code can still redeem it. The payer voids a voucher by
   * redeeming it to their own address, and that needs the entry that the
   * device lost. So the wipe removes the remedy rather than the money, and it
   * lasts until the voucher expires.
   */
  function recoveryNotice(): HTMLElement {
    const box = make('div', 'notice');
    box.append(
      make('p', 'notice-line', 'This device has your account and your funds again.'),
      make(
        'p',
        'notice-line',
        'It does not have the vouchers that you made before. That costs you ' +
          'nothing, because a voucher holds no funds until somebody redeems it.',
      ),
      make(
        'p',
        'notice-line',
        'One case needs care. Did you show a code to somebody who kept a copy? ' +
          'That person can still use it, and this device can no longer void it. ' +
          'It stops when the voucher expires.',
      ),
    );
    return box;
  }

  /** Draw the account, and read what it holds when the network answers. */
  async function show(account: StoredAccount, recovered = false): Promise<void> {
    form.hidden = true;
    signInBox.hidden = true;
    const wrongName = !belongsHere(account);
    const box = make('div', `result result-${wrongName ? 'wait' : 'good'}`);
    box.append(
      make('h2', 'result-title', wrongName ? 'Another name holds this account' : 'Your account'),
      make(
        'p',
        'result-advice',
        wrongName
          ? `${account.origin ?? ''} created this account. A passkey works only ` +
            `under the name that created it, so this page cannot sign for it. Open ` +
            `that name, or create a new account here.`
          : 'The passkey stays in this device. There is no seed phrase.',
      ),
      detail('Address', short(account.contractId), account.contractId),
    );
    if (account.deployHash !== null) {
      box.append(detail('Created by', short(account.deployHash), account.deployHash));
    }
    const balances = balanceRows('account');
    box.append(...balances.map(({ row }) => row));

    const fund = make('button', 'submit submit-quiet', 'Add test funds');
    if (!wrongName && fund instanceof HTMLButtonElement) {
      fund.type = 'button';
      fund.addEventListener('click', () => {
        void addFunds(account, fund, balances);
      });
      box.append(fund);
    }

    const forget = make('button', 'link-button', 'Forget this device');
    if (forget instanceof HTMLButtonElement) {
      forget.type = 'button';
      forget.addEventListener('click', () => {
        clearAccount();
        shown = null;
        showDeviceFact();
        form.hidden = false;
        signInBox.hidden = false;
        fill(panel);
      });
      box.append(forget);
    }

    if (recovered) box.append(recoveryNotice());

    fill(panel, box);
    shown = { account, balances };
    await readBalances(account.contractId, balances);
  }

  /** Write one text into the XLM row, which is the asset that the test network funds. */
  function writeXlm(balances: readonly BalanceRow[], value: string): void {
    for (const { assetCode, row } of balances) {
      if (assetCode === XLM_CODE) writeRow(row, value);
    }
  }

  /**
   * Ask the network for test funds.
   *
   * The row says what happens while the funds reach a ledger. The old number
   * stays true for a few seconds and then stops being true. The service waits
   * for the funds and reports what the address holds, so the screen writes that
   * answer instead of a second read.
   */
  async function addFunds(
    account: StoredAccount,
    button: HTMLButtonElement,
    balances: readonly BalanceRow[],
  ): Promise<void> {
    button.disabled = true;
    writeXlm(balances, 'adding funds');
    try {
      const amount = await fundAddress(account.contractId);
      setBalance({ address: account.contractId, assetCode: XLM_CODE, amount, readAtMs: Date.now() });
      writeXlm(balances, holding(amount, XLM_CODE));
    } catch (caught) {
      showProblem(panel, reason(caught));
    } finally {
      button.disabled = false;
    }
  }

  form.addEventListener('submit', (event) => {
    event.preventDefault();
    void register();
  });

  /** Register a passkey and deploy the account behind it. */
  async function register(): Promise<void> {
    const chain = getChain();
    if (chain === null) {
      showProblem(panel, 'The service did not answer, so this device cannot create an account yet.');
      return;
    }
    create.disabled = true;
    fill(panel, make('p', 'waiting', 'Your device is asking you to confirm the passkey.'));
    try {
      await show(await createAccount(chain, name.value.trim() || 'Senet account'));
      showDeviceFact();
    } catch (caught) {
      showProblem(panel, reason(caught));
    } finally {
      create.disabled = false;
    }
  }

  signIn.addEventListener('click', () => void recover());

  /**
   * Find the account that a passkey already holds.
   *
   * A device that lost its storage still has the passkey, and the account
   * still holds its funds on chain. This asks the authenticator, and the
   * network confirms the answer.
   */
  async function recover(): Promise<void> {
    const chain = getChain();
    if (chain === null) {
      showProblem(panel, 'The service did not answer, so this device cannot sign in yet.');
      return;
    }
    signIn.disabled = true;
    fill(panel, make('p', 'waiting', 'Your device is asking you to choose a passkey.'));
    try {
      await show(await signInAccount(chain), true);
      showDeviceFact();
    } catch (caught) {
      showProblem(panel, signInReason(caught));
    } finally {
      signIn.disabled = false;
    }
  }

  const chain = getChain();
  const account = chain === null ? getAccount() : restoreAccount(chain);
  if (account !== null) void show(account);

  return {
    refresh: () => {
      if (shown !== null) void readBalances(shown.account.contractId, shown.balances);
    },
    leave: () => undefined,
  };
}
