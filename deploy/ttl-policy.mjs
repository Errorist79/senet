// When a user request would pay to extend a shared ledger entry.
//
// Two kinds of contract extend shared entries during a user request:
//
// - Each voucher contract extends its instance and its code to 30 days during
//   a redemption, when less than one day remains. Source:
//   `contracts/senet-voucher/src/lib.rs`, `INSTANCE_TTL_THRESHOLD_LEDGERS` and
//   `INSTANCE_TTL_EXTEND_TO_LEDGERS`, applied in `redeem`. The XLM contract and
//   the USDC contract run the same Wasm, so they share one code entry.
// - The passkey-kit wallet extends its instance and its code to the maximum TTL
//   during an authentication and during each change of a signer. It does so
//   when the entry sits more than 120,960 ledgers below that maximum. Source:
//   passkey-kit 0.20.1, `contracts/smart-wallet/src/storage.rs`: the constant
//   `WEEK_OF_LEDGERS` (60 * 60 * 24 / 5 * 7), `extend_threshold`, and
//   `extend_instance`. `__check_auth` and every signer change in
//   `contracts/smart-wallet/src/lib.rs` call `extend_instance`. Passkey-kit
//   built the canonical wallet Wasm from tag v0.17.0, and these two files are
//   the same at v0.20.1. Every wallet runs the same code entry.
//
// `instance().extend_ttl` extends the instance and the code of a contract.
// Source: soroban-sdk 27.0.6, `src/storage.rs`, `Instance::extend_ttl`.
//
// An extension of code costs more than any fee ceiling allows, so the request
// that meets it fails. The timer that runs `deploy/extend-ttl.mjs` therefore
// extends these entries before a request has to. `deploy/verify.mjs` fails when
// the timer falls behind. Both read the entries through `readSharedEntries`.

import { Contract, xdr } from '@stellar/stellar-sdk';

/** Ledgers in one day, at the target close time of five seconds. */
export const LEDGERS_PER_DAY = 17_280;

/** The voucher contract extends itself when fewer ledgers than this remain. */
const VOUCHER_EXTEND_THRESHOLD_LEDGERS = LEDGERS_PER_DAY;

/**
 * The wallet extends itself when it sits this far below the maximum TTL: one
 * week of ledgers at five seconds each.
 */
const WALLET_EXTEND_LAG_LEDGERS = 120_960;

/**
 * How early the timer extends an entry, in ledgers before a request would pay.
 *
 * The timer runs every hour, so two days give it 48 attempts.
 */
export const TIMER_LEAD_LEDGERS = 2 * LEDGERS_PER_DAY;

/**
 * How early `deploy/verify.mjs` fails, in ledgers before a request would pay.
 *
 * This is one day later than the timer acts. A failure here therefore means
 * that the timer missed 24 runs, and a person still has one day to act.
 */
export const ALARM_LEAD_LEDGERS = LEDGERS_PER_DAY;

/**
 * The longest TTL that the network allows an entry, counted from the current
 * ledger. An extension to this value is the most that one extension can add.
 *
 * The host sets the last live ledger at the current one plus `maxEntryTtl`
 * less one (soroban-env-host `src/ledger_info.rs`). Soroban-sdk `max_ttl`
 * subtracts the current ledger from that (`src/storage.rs`).
 *
 * @param {number} maxEntryTtl the network setting `maxEntryTtl`
 */
export function maxTtl(maxEntryTtl) {
  return maxEntryTtl - 1;
}

/** The ledger key of one code entry, from its hash as hex. */
function codeKey(hashHex) {
  return xdr.LedgerKey.contractCode(new xdr.LedgerKeyContractCode({ hash: Buffer.from(hashHex, 'hex') }));
}

/**
 * The one code hash that every voucher instance runs.
 *
 * The policy extends one voucher code entry for all the contracts. A contract
 * that ran other code would leave that code entry to archive in silence. A
 * difference therefore stops the caller with the hash of each contract.
 */
function sharedCodeHash(vouchers, hashes) {
  const [first] = hashes;
  if (first === undefined) throw new Error('the service names no voucher contract');
  if (hashes.some((hash) => hash !== first)) {
    const named = vouchers.map((voucher, index) => `${voucher.assetCode} ${voucher.contractId} runs ${hashes[index]}`);
    throw new Error(
      `the voucher contracts run different code: ${named.join('; ')}. This policy extends one voucher `
        + 'code entry, so it stops here. Deploy every voucher contract from the same Wasm.',
    );
  }
  return first;
}

/**
 * Read every shared entry, each with its remaining TTL and the remaining TTL
 * below which a user request pays to extend it.
 *
 * The shared entries are the instance of each voucher contract, the one
 * voucher code entry, and the wallet code entry.
 *
 * @param {import('@stellar/stellar-sdk').rpc.Server} chain the RPC to read
 * @param {readonly { contractId: string, assetCode: string }[]} vouchers the voucher contracts
 * @param {string} walletWasmHash the code hash of the passkey wallet, as hex
 */
export async function readSharedEntries(chain, vouchers, walletWasmHash) {
  const archival = (await chain.getLedgerEntries(xdr.LedgerKey.configSetting(new xdr.LedgerKeyConfigSetting({
    configSettingId: xdr.ConfigSettingId.configSettingStateArchival(),
  })))).entries[0]?.val.configSetting().stateArchivalSettings();
  if (archival === undefined) throw new Error('the RPC holds no state archival settings');
  const maxEntryTtl = archival.maxEntryTtl();

  const instanceKeys = vouchers.map((voucher) => new Contract(voucher.contractId).getFootprint());
  const instances = (await chain.getLedgerEntries(...instanceKeys)).entries;
  const hashes = vouchers.map((voucher, index) => {
    const wanted = instanceKeys[index].toXDR('base64');
    const instance = instances.find((one) => one.key.toXDR('base64') === wanted);
    if (instance === undefined) throw new Error(`the RPC holds no instance of ${voucher.contractId}`);
    return instance.val.contractData().val().instance().executable().wasmHash().toString('hex');
  });
  const voucherCodeHash = sharedCodeHash(vouchers, hashes);

  const walletWindow = maxTtl(maxEntryTtl) - WALLET_EXTEND_LAG_LEDGERS;
  const wanted = [
    ...vouchers.map((voucher, index) => ({
      name: `the ${voucher.assetCode} voucher instance`,
      key: instanceKeys[index],
      window: VOUCHER_EXTEND_THRESHOLD_LEDGERS,
    })),
    { name: 'the voucher code', key: codeKey(voucherCodeHash), window: VOUCHER_EXTEND_THRESHOLD_LEDGERS },
    { name: 'the wallet code', key: codeKey(walletWasmHash), window: walletWindow },
  ];
  const head = (await chain.getLatestLedger()).sequence;
  const found = (await chain.getLedgerEntries(...wanted.map((entry) => entry.key))).entries;
  const liveUntil = new Map(found.map((one) => [one.key.toXDR('base64'), one.liveUntilLedgerSeq]));
  const entries = wanted.map((entry) => {
    const until = liveUntil.get(entry.key.toXDR('base64'));
    return { ...entry, until, left: until === undefined ? null : until - head };
  });
  return { maxEntryTtl, voucherCodeHash, entries };
}
