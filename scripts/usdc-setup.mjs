// Put testnet USDC in place for the evidence accounts.
//
//   node scripts/usdc-setup.mjs
//   node scripts/usdc-setup.mjs --buy AMOUNT
//
// The first form reads the accounts from `.env` and puts this in place:
//
// - The payer holds an authorized USDC trustline and at least `PAYER_TARGET`.
// - The merchant and the second merchant hold an authorized USDC trustline.
//   They only receive, so they get no USDC from this script.
// - The passkey wallet that `PASSKEY_WALLET_ADDRESS` names holds at least
//   `WALLET_TARGET`. A contract address holds USDC inside the USDC asset
//   contract and needs no trustline. The wallet therefore gets a `transfer`
//   call on that contract rather than a classic payment.
//
// The distributor sends every amount. It is a classic account that holds USDC,
// and its secret is `USDC_DISTRIBUTOR_SECRET`. The faucet and the order book
// both pay the distributor through its USDC trustline. The script therefore
// adds that trustline first when it is missing.
//
// The script then reads every other account before it sends anything. A
// problem that it cannot repair stops it there, and it names the account and
// what it lacks. The script adds only what is missing, so a second run finds
// everything in place and sends nothing.
//
// The submitter needs no USDC. It pays network fees in XLM, and no run moves
// USDC from it.
//
// The distributor gets USDC from Circle's testnet faucet, which a person uses,
// because it asks for a reCAPTCHA. It allows one request for each asset and
// network every two hours. The second form is the scripted way, for a run that
// the faucet limit stops. It buys AMOUNT USDC for the distributor on the testnet
// order book, with a path payment that pays XLM. On 2026-12-01, 10 USDC cost
// about 3.98 XLM through an empty path.

import { Address, Asset, Keypair, Operation, TransactionBuilder, nativeToScVal, rpc, StrKey } from '@stellar/stellar-sdk';
import { TX_TIMEOUT_SECONDS, USDC_CODE, formatAmount, parseAmount } from 'senet-voucher';
import { INCLUSION_FEE_STROOPS, accountTrustline, readBalance } from '@senet/server';
import { HORIZON_URL, RPC_URL, loadEnv, requireEnv, voucherConfigFor } from './evidence-set.mjs';
import {
  buyOperation, sendClassic, submit, trustOperation,
} from './classic-asset.mjs';

/**
 * The least USDC that the payer holds after a run of this script, in the
 * smallest unit. One USDC evidence run needs 1 USDC, so this covers ten runs.
 */
const PAYER_TARGET = 100_000_000n;

/**
 * The least USDC that the passkey wallet holds after a run of this script, in
 * the smallest unit. A test from a phone pays a few vouchers of under 1 USDC.
 */
const WALLET_TARGET = 50_000_000n;

/** Circle's testnet faucet, where a person asks for USDC for the distributor. */
const CIRCLE_FAUCET_URL = 'https://faucet.circle.com';

/** The flag that selects a purchase for the distributor. */
const BUY_FLAG = '--buy';

loadEnv();
const args = process.argv.slice(2);
if (args.length > 0 && (args[0] !== BUY_FLAG || args.length !== 2)) {
  throw new Error(`Use: node scripts/usdc-setup.mjs [${BUY_FLAG} AMOUNT]`);
}

const config = voucherConfigFor(USDC_CODE);
if (config.assetIssuer === null) throw new Error('the USDC contract names no issuer');
const asset = new Asset(config.assetCode, config.assetIssuer);
const chain = new rpc.Server(RPC_URL);
const distributor = Keypair.fromSecret(requireEnv('USDC_DISTRIBUTOR_SECRET'));

/** The USDC trustline of a classic account, or null when it holds none. */
function trustlineOf(address) {
  return accountTrustline(HORIZON_URL, address, config.assetCode, config.assetIssuer);
}

/** Add a trustline for one account, signed by that account. */
async function addTrustline(signer, role) {
  const hash = await sendClassic(chain, config.network, signer, [trustOperation(asset)], `the ${role} trustline`);
  console.log(`${role.padEnd(16)} trustline added    ${hash}`);
}

if (args[0] === BUY_FLAG) {
  const units = parseAmount(args[1]);
  // A purchase of nothing would spend a fee and change nothing.
  if (units === 0n) throw new Error(`${BUY_FLAG} needs an amount above zero`);
  const line = await trustlineOf(distributor.publicKey());
  if (line !== null && !line.authorized) {
    throw new Error(`the issuer froze the USDC trustline of the distributor ${distributor.publicKey()}, `
      + 'so no purchase can reach it');
  }
  if (line === null) await addTrustline(distributor, 'distributor');
  const hash = await sendClassic(chain, config.network, distributor,
    [buyOperation(asset, distributor.publicKey(), units)], 'the purchase');
  const after = await trustlineOf(distributor.publicKey());
  console.log(`distributor      bought ${formatAmount(units)} USDC   ${hash}`);
  console.log(`distributor      holds ${formatAmount(after?.balance ?? 0n)} USDC`);
  process.exit(0);
}

/**
 * The keypair for a merchant, when `.env` holds its secret.
 *
 * The address stays the source of truth, because every other command reads
 * it. A secret whose address differs is a copy that disagrees with its source,
 * so the script refuses it.
 */
function merchantSigner(addressVariable, secretVariable) {
  const secret = process.env[secretVariable];
  if (secret === undefined || secret === '') return null;
  const signer = Keypair.fromSecret(secret);
  if (signer.publicKey() !== requireEnv(addressVariable)) {
    throw new Error(`${secretVariable} belongs to ${signer.publicKey()}, and ${addressVariable} names `
      + `${requireEnv(addressVariable)}. Correct one of them.`);
  }
  return signer;
}

const payer = Keypair.fromSecret(requireEnv('PAYER_SECRET'));
/** The classic accounts, each with the key that can add its trustline and its target. */
const accounts = [
  { role: 'payer', address: payer.publicKey(), signer: payer, secretVariable: 'PAYER_SECRET', target: PAYER_TARGET },
  {
    role: 'merchant', address: requireEnv('MERCHANT_ADDRESS'),
    signer: merchantSigner('MERCHANT_ADDRESS', 'MERCHANT_SECRET'), secretVariable: 'MERCHANT_SECRET', target: 0n,
  },
  {
    role: 'second merchant', address: requireEnv('SECOND_MERCHANT_ADDRESS'),
    signer: merchantSigner('SECOND_MERCHANT_ADDRESS', 'SECOND_MERCHANT_SECRET'),
    secretVariable: 'SECOND_MERCHANT_SECRET', target: 0n,
  },
];
const wallet = process.env['PASSKEY_WALLET_ADDRESS'] ?? '';
if (wallet !== '' && !StrKey.isValidContract(wallet)) {
  throw new Error(`PASSKEY_WALLET_ADDRESS is ${wallet}, which is not a contract address`);
}

const distributorLine = await trustlineOf(distributor.publicKey());
if (distributorLine === null) await addTrustline(distributor, 'distributor');

// Read everything else first. A problem found after the first transaction would
// leave the accounts half in place, and the report would then describe a state
// that nobody chose.
const problems = [];
const trustlines = [];
const payments = [];
for (const account of accounts) {
  const line = await trustlineOf(account.address);
  if (line !== null && !line.authorized) {
    problems.push(`the issuer froze the USDC trustline of the ${account.role} ${account.address}. `
      + 'This script cannot authorize a trustline, because only the issuer can.');
    continue;
  }
  if (line === null) {
    if (account.signer === null) {
      problems.push(`the ${account.role} ${account.address} holds no USDC trustline, and `
        + `${account.secretVariable} is empty. Set it for this run, so that the account can add the trustline.`);
      continue;
    }
    trustlines.push(account);
  }
  const held = line?.balance ?? 0n;
  if (held < account.target) payments.push({ ...account, units: account.target - held });
}
let walletUnits = 0n;
if (wallet !== '') {
  const held = (await readBalance(HORIZON_URL, chain, config, wallet)).amount ?? 0n;
  if (held < WALLET_TARGET) walletUnits = WALLET_TARGET - held;
}
const needed = payments.reduce((sum, one) => sum + one.units, walletUnits);
if (needed > 0n) {
  const line = await trustlineOf(distributor.publicKey());
  const held = line?.balance ?? 0n;
  if (line !== null && !line.authorized) {
    problems.push(`the issuer froze the USDC trustline of the distributor ${distributor.publicKey()}`);
  } else if (held < needed) {
    problems.push(`the distributor ${distributor.publicKey()} holds ${formatAmount(held)} USDC, and this `
      + `run sends ${formatAmount(needed)} USDC. Ask ${CIRCLE_FAUCET_URL} for USDC to that address, `
      + `or run node scripts/usdc-setup.mjs ${BUY_FLAG} ${formatAmount(needed - held)}.`);
  }
}
if (problems.length > 0) {
  const sentNothing = distributorLine === null ? 'This run added the distributor trustline and sent nothing else.'
    : 'This run sent nothing.';
  throw new Error(`${problems.join('\n')}\n${sentNothing}`);
}

for (const account of trustlines) await addTrustline(account.signer, account.role);
for (const payment of payments) {
  const hash = await sendClassic(chain, config.network, distributor, [Operation.payment({
    destination: payment.address, asset, amount: formatAmount(payment.units),
  })], `the payment to the ${payment.role}`);
  console.log(`${payment.role.padEnd(16)} received ${formatAmount(payment.units)} USDC   ${hash}`);
}
if (walletUnits > 0n) {
  const transfer = Operation.invokeContractFunction({
    contract: config.tokenId,
    function: 'transfer',
    args: [
      new Address(distributor.publicKey()).toScVal(),
      new Address(wallet).toScVal(),
      nativeToScVal(walletUnits, { type: 'i128' }),
    ],
  });
  const source = await chain.getAccount(distributor.publicKey());
  const raw = new TransactionBuilder(source, {
    fee: INCLUSION_FEE_STROOPS.toString(),
    networkPassphrase: config.network,
  }).addOperation(transfer).setTimeout(TX_TIMEOUT_SECONDS).build();
  // The distributor is the source account and the `from` address, so the
  // simulation records its authorization as the source account itself.
  const hash = await submit(chain, await chain.prepareTransaction(raw), distributor, 'the wallet transfer');
  console.log(`${'wallet'.padEnd(16)} received ${formatAmount(walletUnits)} USDC   ${hash}`);
}

for (const account of accounts) {
  const line = await trustlineOf(account.address);
  console.log(`${account.role.padEnd(16)} ${account.address} holds ${formatAmount(line?.balance ?? 0n)} USDC`);
}
if (wallet === '') {
  console.log('wallet           PASSKEY_WALLET_ADDRESS is empty, so this run sent no USDC to a passkey wallet');
} else {
  const held = (await readBalance(HORIZON_URL, chain, config, wallet)).amount ?? 0n;
  console.log(`${'wallet'.padEnd(16)} ${wallet} holds ${formatAmount(held)} USDC`);
}
const sent = (distributorLine === null ? 1 : 0) + trustlines.length + payments.length + (walletUnits > 0n ? 1 : 0);
console.log(sent === 0 ? 'everything was in place, and this run sent nothing' : `this run sent ${sent} transactions`);
