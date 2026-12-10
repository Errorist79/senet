// Create three testnet accounts, sign one USDC voucher, and redeem it.
//
//   npm install && npm start
//
// The command runs on Stellar testnet only. It does these steps:
//
// 1. It creates a payer, a submitter and a merchant, and friendbot funds each
//    one with XLM.
// 2. It adds a USDC trustline to the payer and to the merchant.
// 3. It buys USDC for the payer on the testnet order book with XLM.
// 4. The payer signs a voucher with its ed25519 key and encodes it.
// 5. The merchant decodes the bytes and checks the remaining life.
// 6. The submitter redeems the voucher, and the merchant receives the USDC.
//
// Every step prints what it did. Any failure stops the command with exit
// status 1.

import { readFileSync } from 'node:fs';
import { Asset, Horizon, Keypair, Operation, TransactionBuilder, rpc } from '@stellar/stellar-sdk';
import {
  DEFAULT_LIFETIME_LEDGERS,
  TESTNET_CONFIGS,
  TESTNET_USDC_CONFIG,
  TX_TIMEOUT_SECONDS,
  assertRemainingLife,
  assertSdkVersion,
  configForContract,
  decodeVoucher,
  ed25519Signer,
  encodeVoucher,
  formatAmount,
  offlineExpireAt,
  parseAmount,
  randomNonce,
  randomVoucherId,
  redeemArgs,
  signVoucher,
} from 'senet-voucher';

const RPC_URL = 'https://soroban-testnet.stellar.org';
const HORIZON_URL = 'https://horizon-testnet.stellar.org';
const FRIENDBOT_URL = 'https://friendbot.stellar.org';
const EXPLORER_TX_URL = 'https://stellar.expert/explorer/testnet/tx/';

/** Circle's testnet faucet. It asks a person to solve a reCAPTCHA, so no script can use it. */
const CIRCLE_FAUCET_URL = 'https://faucet.circle.com';

/** The value of the voucher. The payer buys exactly this amount. */
const VOUCHER_AMOUNT = parseAmount('1');

/**
 * How far above the quoted price the purchase may go, in percent.
 *
 * The order book can move between the quote and the purchase. A small margin
 * still fills, and a large move stops the purchase instead.
 */
const PRICE_MARGIN_PERCENT = 5n;

/** The inclusion fee that each transaction bids, in stroops. Simulation adds the resource fee. */
const INCLUSION_FEE_STROOPS = '10000';

/** How many times the command asks for the result of one transaction. */
const POLL_ATTEMPTS = 30;

/** How long the command waits between two of those requests, in milliseconds. */
const POLL_INTERVAL_MS = 1000;

/** The function of the voucher contract that pays a voucher. */
const REDEEM_FUNCTION = 'redeem';

/** The testnet order book holds no path from XLM to the amount of USDC that the payer needs. */
class NoUsdcPathError extends Error {
  constructor(units) {
    super(
      `the testnet order book sells no path from XLM to ${formatAmount(units)} USDC. ` +
        `Circle's faucet at ${CIRCLE_FAUCET_URL} gives testnet USDC, but a person must ask it. ` +
        'Run this command again later, when the order book holds offers.',
    );
    this.name = 'NoUsdcPathError';
  }
}

const config = TESTNET_USDC_CONFIG;
const usdc = new Asset(config.assetCode, config.assetIssuer);
const chain = new rpc.Server(RPC_URL);
const horizon = new Horizon.Server(HORIZON_URL);

/**
 * The version of the SDK that this folder installed.
 *
 * The library reads XDR objects that this command also holds, so both must
 * use one release that decodes a protocol 30 ledger.
 */
function installedSdkVersion() {
  const manifest = JSON.parse(
    readFileSync(new URL('./node_modules/@stellar/stellar-sdk/package.json', import.meta.url), 'utf8'),
  );
  if (manifest === null || typeof manifest !== 'object' || typeof manifest.version !== 'string') {
    throw new Error('the installed @stellar/stellar-sdk carries no version');
  }
  return manifest.version;
}

let stepNumber = 0;

function step(title) {
  stepNumber += 1;
  console.log(`\n${stepNumber}. ${title}`);
}

/** Wait until one transaction reaches a ledger, and stop when it did not succeed. */
async function settle(hash, label) {
  const settled = await chain.pollTransaction(hash, {
    attempts: POLL_ATTEMPTS,
    sleepStrategy: () => POLL_INTERVAL_MS,
  });
  if (settled.status !== rpc.Api.GetTransactionStatus.SUCCESS) {
    throw new Error(`${label}: transaction ${hash} ended with ${settled.status}`);
  }
  return hash;
}

/** Sign one transaction, send it, and wait for its ledger. */
async function send(transaction, signer, label) {
  transaction.sign(signer);
  const sent = await chain.sendTransaction(transaction);
  if (sent.status !== 'PENDING') {
    throw new Error(`${label}: the network refused the transaction with ${sent.status}`);
  }
  return settle(sent.hash, label);
}

/** Build one classic transaction from the account of the signer, and send it. */
async function sendClassic(signer, operations, label) {
  const source = await chain.getAccount(signer.publicKey());
  const builder = new TransactionBuilder(source, {
    fee: INCLUSION_FEE_STROOPS,
    networkPassphrase: config.network,
  });
  for (const operation of operations) builder.addOperation(operation);
  return send(builder.setTimeout(TX_TIMEOUT_SECONDS).build(), signer, label);
}

/** Ask friendbot to create and fund one account, and wait for its transaction. */
async function fund(address, role) {
  const response = await fetch(`${FRIENDBOT_URL}?addr=${encodeURIComponent(address)}`);
  if (!response.ok) throw new Error(`friendbot answered ${response.status} for the ${role} ${address}`);
  const body = await response.json();
  if (body === null || typeof body !== 'object' || typeof body.hash !== 'string') {
    throw new Error(`friendbot named no transaction for the ${role} ${address}`);
  }
  return settle(body.hash, `friendbot for the ${role}`);
}

/** The USDC that one classic account holds, in the smallest unit. */
async function usdcBalance(address) {
  const balance = await chain.getAssetBalance(address, usdc);
  return BigInt(balance.balanceEntry?.amount ?? '0');
}

/** A Horizon path entry as an asset. */
function assetOf(hop) {
  return hop.asset_type === 'native' ? Asset.native() : new Asset(hop.asset_code, hop.asset_issuer);
}

/** The cheapest path on the order book from XLM to an exact amount of USDC. */
async function cheapestPath(units) {
  const { records } = await horizon.strictReceivePaths([Asset.native()], usdc, formatAmount(units)).call();
  let best = null;
  for (const record of records) {
    const cost = parseAmount(record.source_amount);
    if (best === null || cost < best.cost) best = { cost, path: record.path.map(assetOf) };
  }
  if (best === null) throw new NoUsdcPathError(units);
  return best;
}

async function main() {
  assertSdkVersion(installedSdkVersion());

  step('Create three testnet accounts with friendbot');
  const payer = Keypair.random();
  const submitter = Keypair.random();
  const merchant = Keypair.random();
  for (const [role, keypair] of [['payer', payer], ['submitter', submitter], ['merchant', merchant]]) {
    const hash = await fund(keypair.publicKey(), role);
    console.log(`   ${role.padEnd(10)} ${keypair.publicKey()}  funded in ${hash}`);
  }

  step('Add a USDC trustline to the payer and to the merchant');
  for (const [role, keypair] of [['payer', payer], ['merchant', merchant]]) {
    const hash = await sendClassic(keypair, [Operation.changeTrust({ asset: usdc })], `the ${role} trustline`);
    console.log(`   ${role.padEnd(10)} trustline in ${hash}`);
  }

  step(`Buy ${formatAmount(VOUCHER_AMOUNT)} USDC for the payer on the testnet order book`);
  const quote = await cheapestPath(VOUCHER_AMOUNT);
  const sendMax = quote.cost + (quote.cost * PRICE_MARGIN_PERCENT) / 100n;
  console.log(`   the book quotes ${formatAmount(quote.cost)} XLM, and the payer pays at most ${formatAmount(sendMax)} XLM`);
  const purchase = await sendClassic(payer, [Operation.pathPaymentStrictReceive({
    sendAsset: Asset.native(),
    sendMax: formatAmount(sendMax),
    destination: payer.publicKey(),
    destAsset: usdc,
    destAmount: formatAmount(VOUCHER_AMOUNT),
    path: quote.path,
  })], 'the purchase');
  console.log(`   purchase in ${purchase}`);
  console.log(`   the payer holds ${formatAmount(await usdcBalance(payer.publicKey()))} USDC`);

  step('The payer signs a voucher with its ed25519 key');
  // A phone reads the ledger while it is online, and it keeps the time when it
  // read it. Later, with no network, it counts forward from that time. Here the
  // two moments are almost the same, so the estimate equals the ledger.
  const lastSeen = await chain.getLatestLedger();
  const seenAtMs = Date.now();
  const elapsedSeconds = (Date.now() - seenAtMs) / 1000;
  const entry = await signVoucher(
    config,
    {
      payer: payer.publicKey(),
      amount: VOUCHER_AMOUNT,
      voucherId: randomVoucherId(),
      expireAt: offlineExpireAt(config, lastSeen.sequence, elapsedSeconds, DEFAULT_LIFETIME_LEDGERS),
    },
    randomNonce(),
    ed25519Signer(config, payer.secret()),
  );
  const payload = encodeVoucher(config, entry);
  console.log(`   the QR code carries ${payload.length} bytes`);

  step('The merchant decodes the bytes and checks the voucher');
  const voucher = decodeVoucher(TESTNET_CONFIGS, payload);
  const accepted = configForContract(TESTNET_CONFIGS, voucher.contractId);
  const current = await chain.getLatestLedger();
  const remaining = assertRemainingLife(voucher.expireAt, current.sequence);
  console.log(`   voucher ${voucher.voucherId} for ${formatAmount(voucher.amount)} ${accepted.assetCode} from ${voucher.payer}`);
  console.log(`   it expires at ledger ${voucher.expireAt}, ${remaining} ledgers after ledger ${current.sequence}`);

  step('The submitter redeems the voucher to the merchant');
  const source = await chain.getAccount(submitter.publicKey());
  const raw = new TransactionBuilder(source, {
    fee: INCLUSION_FEE_STROOPS,
    networkPassphrase: accepted.network,
  })
    .addOperation(Operation.invokeContractFunction({
      contract: voucher.contractId,
      function: REDEEM_FUNCTION,
      args: redeemArgs(voucher, merchant.publicKey()),
      auth: [voucher.entry],
    }))
    .setTimeout(TX_TIMEOUT_SECONDS)
    .build();
  const simulation = await chain.simulateTransaction(raw);
  if (rpc.Api.isSimulationError(simulation)) {
    throw new Error(`the simulation refused the voucher: ${simulation.error}`);
  }
  const hash = await send(rpc.assembleTransaction(raw, simulation).build(), submitter, 'the redemption');
  console.log(`   redemption in ${hash}`);
  console.log(`   ${EXPLORER_TX_URL}${hash}`);
  console.log(`   the merchant holds ${formatAmount(await usdcBalance(merchant.publicKey()))} USDC`);
}

main().catch((caught) => {
  const name = caught instanceof Error ? caught.name : 'Error';
  const message = caught instanceof Error ? caught.message : String(caught);
  console.error(`\nstopped: ${name}: ${message}`);
  process.exitCode = 1;
});
