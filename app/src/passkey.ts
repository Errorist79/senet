import { xdr } from '@stellar/stellar-sdk';
import { MercuryIndexer, PasskeyClient, PasskeyKit, SignerKey } from 'passkey-kit';
import { MemoryStorage } from 'passkey-kit/storage';
import type { SignEntry } from 'senet-voucher';
import { APP_NAME } from './config.js';
import { submitDeploy } from './api.js';
import { getAccount, setAccount } from './store.js';
import type { StoredAccount, StoredChain } from './store.js';

/**
 * The passkey smart account.
 *
 * A passkey never leaves the authenticator, so no seed phrase exists anywhere
 * in this application. The account is a contract, and the passkey is the
 * signer that the contract accepts.
 */

let kit: PasskeyKit | null = null;

/**
 * The verified birth records that the kit writes in this session.
 *
 * The kit stores the creation transaction of an account here after it
 * verifies that transaction. `connectWallet` reads the record back, and the
 * application reads the creation transaction from it. The application keeps
 * its own record of the account in local storage, so this one needs to last
 * only as long as the page.
 */
const births = new MemoryStorage();

/**
 * Build the kit, once.
 *
 * The application names no relying party, so the browser takes the one that
 * served the page. A name that the application carried could differ from the
 * name in the address bar. A browser refuses a registration outright when the
 * two disagree, and a derived name cannot disagree with itself.
 *
 * A passkey still binds to the name that created it, so a deployment that
 * moves to another name leaves those accounts behind. The deployment is what
 * holds the name steady, and the application is not.
 *
 * The kit accepts only the account code that the service names. It accepts
 * that code as the code that created an account and as the code that the
 * account runs now.
 */
export function getKit(chain: StoredChain): PasskeyKit {
  if (kit === null) {
    kit = new PasskeyKit({
      rpcUrl: chain.rpcUrl,
      networkPassphrase: chain.network,
      walletWasmHash: chain.walletWasmHash,
      storage: births,
    });
  }
  return kit;
}

/**
 * Attach the stored account to the kit, with no network call.
 *
 * `connectWallet` needs the network, so it cannot run here. The stored record
 * holds only an account that the kit verified when this device wrote the
 * record. `createAccount` and `signInAccount` write it, and each one writes it
 * only after `connectWallet` accepted the account.
 *
 * A signature needs only the account's contract interface, and the client
 * carries that interface already. This function therefore rebuilds the client
 * from the stored address. The network refuses an entry that another account's
 * passkey signed, so a changed record moves nobody's funds.
 */
export function restoreAccount(chain: StoredChain): StoredAccount | null {
  const account = getAccount();
  if (account === null) return null;
  const built = getKit(chain);
  built.keyId = account.keyId;
  built.wallet = new PasskeyClient({
    contractId: account.contractId,
    networkPassphrase: chain.network,
    rpcUrl: chain.rpcUrl,
  });
  return account;
}

/**
 * Register a passkey, deploy its smart account, and remember the pair.
 *
 * The registration produces a carrier transaction with no usable source
 * account. The service therefore takes the host function and the authorization
 * out of it, and it supplies a channel account of its own. The service pays the
 * fee, and it signs no authorization.
 *
 * The service submits the deployment, so the application does not trust its
 * answer. The kit reads the deployment transaction from the network and
 * checks that it created this address from the accepted code. `connectWallet`
 * then checks that the passkey is a live signer of that account, and it asks
 * the authenticator for a fresh assertion.
 */
export async function createAccount(
  chain: StoredChain,
  userName: string,
): Promise<StoredAccount> {
  const built = getKit(chain);
  const created = await built.createWallet(APP_NAME, userName);
  const carrier = xdr.TransactionEnvelope.fromXDR(created.signedTx, 'base64');
  const operation = carrier.v1().tx().operations()[0]?.body().invokeHostFunctionOp();
  if (operation === undefined) {
    throw new Error('the registration produced no deployment to submit');
  }
  const submitted = await submitDeploy({
    hostFunction: operation.hostFunction().toXDR('base64'),
    auth: operation.auth().map((entry) => entry.toXDR('base64')),
  });
  if (submitted.outcome !== 'SUCCESS') {
    throw new Error(`the account deployment answered ${submitted.outcome}`);
  }
  if (submitted.hash === null) {
    throw new Error('the account deployment succeeded, and the service named no transaction');
  }
  if (submitted.contractId !== created.contractId) {
    throw new Error(`the service deployed ${submitted.contractId}, and the passkey expects ${created.contractId}`);
  }
  await built.confirmWalletCreation(created, submitted.hash);
  const connected = await built.connectWallet({ keyId: created.keyIdBase64 });
  const account: StoredAccount = {
    keyId: connected.keyIdBase64,
    contractId: connected.contractId,
    deployHash: submitted.hash,
    origin: window.location.origin,
  };
  setAccount(account);
  return account;
}

/**
 * Sign in with a passkey that already holds an account.
 *
 * A person who removes the application from a home screen loses everything
 * that this device stored. The passkey stays in the authenticator, and the
 * account keeps its funds on chain. The device loses only the record of the
 * link between them, and this function rebuilds that record.
 *
 * The kit asks the authenticator which passkey to use. It then asks the hosted
 * Mercury passkey index for every account that holds that passkey. The kit
 * does not trust the index. It refuses an answer that is incomplete, or that
 * the index built before the latest ledger. For each account that the index
 * names, the kit then checks these on the network:
 *
 * - the account runs none of the pre-1.0 wallet codes that the kit lists;
 * - the transaction that created the account succeeded, and it created the
 *   account from the accepted code;
 * - the account runs the accepted code now;
 * - the passkey is a live signer of the account, and it has not expired;
 * - the account holds the proof that the passkey signed for that address;
 * - the assertion that the authenticator just returned verifies against the
 *   public key of that signer.
 *
 * The kit connects only when exactly one account passes every check. Nothing
 * here needs a stored value, and the person types nothing.
 *
 * The origin is a fact rather than a guess. A passkey binds to the name that
 * created it, so a ceremony that succeeds under this name proves that the
 * passkey belongs to it.
 */
export async function signInAccount(chain: StoredChain): Promise<StoredAccount> {
  const built = getKit(chain);
  const index = MercuryIndexer.forNetwork({ rpc: built.rpc }, chain.network);
  if (index === null) {
    throw new Error('no hosted passkey index serves this network, so a passkey cannot find its account');
  }
  const connected = await built.connectWallet({
    getWalletCandidates: (keyId) => index.findWallets(SignerKey.Secp256r1(keyId)),
  });
  const birth = await births.get(connected.keyIdBase64);
  const account: StoredAccount = {
    keyId: connected.keyIdBase64,
    contractId: connected.contractId,
    deployHash: birth?.creationTransactionHash ?? null,
    origin: window.location.origin,
  };
  setAccount(account);
  return account;
}

/**
 * The signer that the library asks for.
 *
 * The library never assumes how a payer signs. This is the passkey side of
 * that seam, and the deadline reaches the authenticator from the one value
 * that the library computed.
 *
 * The payer signs with no network. The kit reads the ledger only when the
 * caller gives no expiration and the entry carries none. The explicit
 * expiration here keeps the signature free of any network call.
 */
export function passkeySigner(chain: StoredChain): SignEntry {
  return async (entry, validUntilLedgerSeq) => {
    const built = getKit(chain);
    if (built.wallet === undefined) restoreAccount(chain);
    return built.signAuthEntry(entry, undefined, { expiration: validUntilLedgerSeq });
  };
}
