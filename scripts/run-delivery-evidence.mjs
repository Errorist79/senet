// Produce the whole evidence set of a delivery with one command, in one dated folder.
//
//   npm run delivery-evidence -- --commit SHA [--usdc-device-hash HASH] [--xlm-device-hash HASH]
//     [--browser] [--webhook-port PORT] [--output DIR] [--dry-run] [--list]
//
// The command runs the producers that already exist, one after another, and it
// adds one file of its own. `delivery.json` names each part with its scope, its
// folders, its commands and its result. A failed part does not stop the parts
// after it. A failed build stops every part, because each part needs the build.
// The command exits with status 1 when any part fails.
//
// A set without a device hash runs its narrower scope. The USDC set then
// produces the core rows, and the XLM set produces the voucher rows. A device
// hash adds the phone redemption, its replay and its webhook capture. The
// replay submits the signed entry again, so the voucher must still be valid
// when its set starts. The USDC set runs first, because the phone voucher of
// the delivery moves USDC.
//
// `--browser` adds the browser checks of the USDC application. Each check makes
// passkey rows in Chrome. The command archives each row whose screen the record
// keeps with `archive-app-row.mjs`, and each other transaction of the record
// with `archive-cited.mjs`.
//
// The last part refreshes `scripts/out/cited/`, which sits outside the dated
// folder. Only RPC returns the envelope, the result and the meta, and only for
// about seven days. A later run therefore keeps the complete files of an
// earlier run there, and a new dated folder could not hold them.
//
// `--list` prints each part and its folders. `--dry-run` prints each command
// as well. Neither reads `.env`, builds anything or submits a transaction.
//
// A run needs `--commit`, the full hash of the commit that it runs. A copy of
// the repository without `.git` cannot name its own commit, and `delivery.json`
// must name one. In a checkout, the command refuses a hash other than `HEAD`.

import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ASSET_FLAG, DEFAULT_ASSET } from './evidence-assets.mjs';
import { receiverUrl, startReceiver, stopReceiver } from './webhook-capture.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const OUT_DIR = path.join('scripts', 'out');
const PRODUCED_BY = 'scripts/run-delivery-evidence.mjs';

/**
 * The top-level file of a delivery folder. Its name is not `manifest.json`, so
 * the commands that read every tree directly under `scripts/out/` skip the
 * folder. Each tree inside the folder keeps its own manifest.
 */
const DELIVERY_FILE = 'delivery.json';

/** The asset of the browser checks. */
const BROWSER_ASSET = 'USDC';

/**
 * The port of the webhook receiver for the application check. It is one above
 * the default of the receiver, so a host that keeps a receiver on that default
 * needs no flag.
 */
const DEFAULT_WEBHOOK_PORT = 8793;

/** The shape of a full git commit hash. */
const COMMIT_SHAPE = /^[0-9a-f]{40}$/;
const TOOLS_DIR = 'server/dist/tools';
const CITED_DIR = path.join(OUT_DIR, 'cited');

/** The folders inside a delivery folder that the browser checks write. */
const BROWSER_DIRS = Object.freeze({
  runs: 'app-check-runs',
  rows: 'app-check',
  transactions: 'transactions',
});

/**
 * The record file of a browser check. A check puts the asset into the name
 * that it receives, as `assetFile` in `server/tools/check-run.ts` does.
 */
function recordFile(stem) {
  return `${stem}-${BROWSER_ASSET.toLowerCase()}.json`;
}

/** The account row of a check. Each browser check deploys one passkey account. */
const ACCOUNT_SCREEN = Object.freeze(['deployment.hash', 'account', 'accountScreen']);

/**
 * The browser checks, in the order of the run.
 *
 * `named` is the record path that the run gives the check, and `stem` names
 * the record that the check writes from it. `screens` names each passkey row
 * whose screen the record keeps: the field of the hash, the screen, and the
 * field of what the screen showed. `transactions` names each other transaction
 * of the record: its role and the field of its hash.
 */
const BROWSER_CHECKS = Object.freeze([
  {
    name: 'app-check', tool: 'app-check.js', flags: [], named: 'app-check.json', stem: 'app-check',
    webhook: true,
    screens: [ACCOUNT_SCREEN, ['redemption.hash', 'merchant', 'screens.merchant']],
    transactions: [['funding', 'funding.hash']],
  },
  {
    name: 'payer-check', tool: 'payer-check.js', flags: [], named: 'payer-check.json', stem: 'payer-check',
    webhook: false,
    screens: [ACCOUNT_SCREEN, ['voidSubmission.hash', 'payer', 'voided']],
    transactions: [['funding', 'funding.hash']],
  },
  {
    name: 'pay-check', tool: 'pay-check.js', flags: [], named: 'pay-check.json', stem: 'pay-check',
    webhook: false,
    screens: [ACCOUNT_SCREEN],
    transactions: [['funding', 'fundingHash'], ['payment', 'transactionHash']],
  },
  {
    name: 'short-balance', tool: 'app-check.js', flags: ['--short-balance'], named: 'app-check.json',
    stem: 'app-check-short-balance',
    webhook: false,
    screens: [ACCOUNT_SCREEN],
    transactions: [['funding', 'funding.hash'], ['first-payment', 'paid.hash']],
  },
  {
    name: 'offline-check', tool: 'offline-check.js', flags: [], named: 'offline-check.json', stem: 'offline-check',
    webhook: false,
    screens: [ACCOUNT_SCREEN],
    transactions: [['funding', 'funding.hash']],
  },
]);

/** What each role of a transaction without a screen row shows, and which contract it calls. */
const TRANSACTION_ROLES = Object.freeze({
  funding: {
    producer: 'script', callsToken: true,
    note: 'The distributor sent USDC through the USDC asset contract to the passkey account of the check.',
  },
  payment: {
    producer: 'browser', callsToken: true,
    note: 'A passkey account paid a signed SEP-7 request in a browser, through the USDC asset contract.',
  },
  'first-payment': {
    producer: 'browser', callsToken: false,
    note: 'The merchant screen took the first voucher. The service then refused the second voucher in simulation, so that voucher has no hash.',
  },
});

function readOptions(args) {
  const options = {
    usdcDeviceHash: undefined, xlmDeviceHash: undefined, browser: false, webhookPort: undefined,
    output: undefined, commit: undefined, dryRun: false, list: false,
  };
  for (let index = 0; index < args.length; index += 1) {
    const flag = args[index];
    if (flag === '--browser') options.browser = true;
    else if (flag === '--dry-run') options.dryRun = true;
    else if (flag === '--list') options.list = true;
    else if (['--usdc-device-hash', '--xlm-device-hash', '--webhook-port', '--output', '--commit'].includes(flag)) {
      const value = args[++index];
      if (!value || value.startsWith('--')) throw new Error(`${flag} needs a value`);
      if (flag === '--usdc-device-hash') options.usdcDeviceHash = value;
      else if (flag === '--xlm-device-hash') options.xlmDeviceHash = value;
      else if (flag === '--webhook-port') options.webhookPort = Number(value);
      else if (flag === '--commit') options.commit = value;
      else options.output = value;
    } else throw new Error(`unknown argument: ${flag}`);
  }
  // `run-evidence.mjs` checks the shape of each device hash before it submits anything.
  if (options.commit !== undefined && !COMMIT_SHAPE.test(options.commit)) {
    throw new Error(`--commit takes the full 40-character hash of a commit, and ${options.commit} is not one`);
  }
  if (options.commit === undefined && !options.dryRun && !options.list) {
    throw new Error('--commit SHA names the commit that this run executes. Run git rev-parse HEAD where the commit exists.');
  }
  if (options.webhookPort !== undefined && !options.browser) {
    throw new Error('--webhook-port applies to --browser only');
  }
  const port = options.webhookPort ?? DEFAULT_WEBHOOK_PORT;
  if (!Number.isInteger(port) || port < 1 || port > 65_535) throw new Error(`${port} is not a port`);
  return { ...options, webhookPort: port };
}

const options = readOptions(process.argv.slice(2));
const startedAt = new Date();
// The printed commands run from the root of the repository, so the folder is relative to that root.
const deliveryDir = options.output === undefined
  ? path.join(OUT_DIR, `delivery-${startedAt.toISOString().slice(0, 10)}`)
  : path.relative(ROOT, path.resolve(options.output));

/** Quote one argument so that a person can paste the printed command into a shell. */
function quote(argument) {
  return /^[\w@%+=:,./-]+$/.test(argument) ? argument : `'${argument.replaceAll("'", "'\\''")}'`;
}

function show(argv) {
  return argv.map(quote).join(' ');
}

/** Run one command from the root of the repository, and reject when it fails. */
function execute(argv, env = {}) {
  const [command, ...rest] = argv;
  return new Promise((resolve, reject) => {
    const child = spawn(command === 'node' ? process.execPath : command, rest, {
      cwd: ROOT, stdio: 'inherit', env: { ...process.env, ...env },
    });
    child.once('error', reject);
    child.once('close', (code, signal) => {
      if (code === 0) resolve();
      else reject(new Error(`${argv.slice(0, 2).join(' ')} ended with ${signal ?? code}`));
    });
  });
}

/** Read a JSON file, or return null when it does not exist. */
function readJson(file) {
  const absolute = path.resolve(ROOT, file);
  return fs.existsSync(absolute) ? JSON.parse(fs.readFileSync(absolute, 'utf8')) : null;
}

/** Read one field of a check record by its dotted path, and refuse a missing one. */
function field(record, dotted, file) {
  let value = record;
  for (const key of dotted.split('.')) {
    if (typeof value !== 'object' || value === null || !(key in value)) {
      throw new Error(`${file} holds no ${dotted}`);
    }
    value = value[key];
  }
  return value;
}

/** Read the hash of one transaction from a check record. The archive commands check its shape. */
function hashField(record, dotted, file) {
  const hash = field(record, dotted, file);
  if (typeof hash !== 'string') throw new Error(`${file} holds no hash at ${dotted}`);
  return hash;
}

/** The arguments of `archive-app-row.mjs` for one screen that a record keeps. */
function screenArguments(hash, screen, shown, file) {
  if (typeof shown?.title !== 'string' || typeof shown.advice !== 'string'
      || typeof shown.values !== 'object' || shown.values === null) {
    throw new Error(`${file} holds no title, advice and values for the ${screen} screen`);
  }
  return [
    hash, '--screen', screen, '--title', shown.title, '--advice', shown.advice,
    ...Object.entries(shown.values).flatMap(([label, value]) => ['--value', `${label}=${value}`]),
    '--dir', path.join(deliveryDir, BROWSER_DIRS.rows), '--write',
  ];
}

/** One set of `run-sow-evidence.mjs`. The set writes `run.json`, which names its scope. */
function setPart(name, assetCode, deviceHash) {
  const directory = path.join(deliveryDir, name);
  const argv = [
    'node', 'scripts/run-sow-evidence.mjs',
    ...(assetCode === DEFAULT_ASSET ? [] : [ASSET_FLAG, assetCode]),
    ...(deviceHash !== undefined ? ['--device-hash', deviceHash]
      : assetCode === DEFAULT_ASSET ? ['--vouchers-only'] : []),
    '--output', directory,
  ];
  return {
    name,
    directories: [directory, `${directory}-confirmations`, ...(deviceHash === undefined ? [] : [`${directory}-device-replay`])],
    commands: [show(argv)],
    async run(entry) {
      let failure = null;
      try {
        await execute(argv);
      } catch (error) {
        failure = error;
      }
      const report = readJson(path.join(directory, 'run.json'));
      if (typeof report?.scope === 'string') entry.scope = report.scope;
      if (failure !== null) throw failure;
      if (report?.complete !== true) throw new Error(`${directory}/run.json does not report completion`);
    },
  };
}

/** The transactions without a screen row that the browser checks of this run made. */
const browserTransactions = [];

function browserPart(check) {
  const runs = path.join(deliveryDir, BROWSER_DIRS.runs);
  const argv = ['node', `${TOOLS_DIR}/${check.tool}`, ASSET_FLAG, BROWSER_ASSET, ...check.flags, path.join(runs, check.named)];
  const file = path.join(runs, recordFile(check.stem));
  const rows = path.join(deliveryDir, BROWSER_DIRS.rows);
  return {
    name: check.name,
    directories: [runs, ...(check.screens.length > 0 ? [rows] : [])],
    commands: [
      check.webhook
        ? `WEBHOOK_URL=${receiverUrl(options.webhookPort)} ${show(argv)}`
        : show(argv),
      ...check.screens.map(([hash, screen, shown]) =>
        `node scripts/archive-app-row.mjs <${hash}> --screen ${screen} --title <${shown}.title> `
        + `--advice <${shown}.advice> --value <each of ${shown}.values> --dir ${rows} --write`),
    ],
    async run(entry) {
      entry.scope = `browser-${BROWSER_ASSET.toLowerCase()}`;
      if (check.webhook) {
        const receiver = await startReceiver(options.webhookPort, path.join(runs, 'webhook'));
        try {
          await execute(argv, { WEBHOOK_URL: receiverUrl(options.webhookPort) });
        } finally {
          await stopReceiver(receiver);
        }
      } else {
        await execute(argv);
      }
      const record = readJson(file);
      if (record === null) throw new Error(`${check.name} wrote no ${file}`);
      entry.record = file;
      for (const [hash, screen, shown] of check.screens) {
        await execute(['node', 'scripts/archive-app-row.mjs',
          ...screenArguments(hashField(record, hash, file), screen, field(record, shown, file), file)]);
      }
      for (const [role, hash] of check.transactions) {
        browserTransactions.push({
          name: `${check.name}-${BROWSER_ASSET.toLowerCase()}-${role}`, hash: hashField(record, hash, file), role,
        });
      }
    },
  };
}

function browserTransactionsPart() {
  const input = path.join(deliveryDir, BROWSER_DIRS.runs, 'transactions.json');
  const output = path.join(deliveryDir, BROWSER_DIRS.transactions);
  const argv = ['node', 'scripts/archive-cited.mjs', '--input', input, '--output', output];
  return {
    name: 'browser-transactions',
    directories: [output],
    commands: [`write ${input} from the check records`, show(argv)],
    async run(entry) {
      entry.scope = `browser-${BROWSER_ASSET.toLowerCase()}`;
      if (browserTransactions.length === 0) throw new Error('no browser check produced a transaction');
      // The configuration comes from the build, so this import waits until the build part ends.
      const { loadEnv, voucherConfigFor } = await import('./evidence-set.mjs');
      loadEnv();
      const config = voucherConfigFor(BROWSER_ASSET);
      const rows = browserTransactions.map(({ name, hash, role }) => {
        const { producer, callsToken, note } = TRANSACTION_ROLES[role];
        return { name, hash, producer, note, ...(callsToken ? { contractId: config.tokenId } : {}) };
      });
      const cited = { network: config.network, contractId: config.contractId, assetCode: BROWSER_ASSET, rows };
      fs.writeFileSync(path.resolve(ROOT, input), `${JSON.stringify(cited, null, 2)}\n`);
      await execute(argv);
    },
  };
}

const BUILD_ARGV = ['npm', 'run', 'build'];
const CITED_ARGV = ['node', 'scripts/archive-cited.mjs'];

const parts = [
  {
    name: 'build', directories: [], commands: [show(BUILD_ARGV)],
    async run(entry) {
      entry.scope = 'workspace';
      await execute(BUILD_ARGV);
    },
  },
  setPart('usdc', BROWSER_ASSET, options.usdcDeviceHash),
  setPart('xlm', DEFAULT_ASSET, options.xlmDeviceHash),
  ...(options.browser ? [...BROWSER_CHECKS.map(browserPart), browserTransactionsPart()] : []),
  {
    name: 'cited', directories: [CITED_DIR], commands: [show(CITED_ARGV)],
    async run(entry) {
      entry.scope = 'cited-transactions';
      await execute(CITED_ARGV);
    },
  },
];

const omitted = [
  ...(options.usdcDeviceHash === undefined ? ['the USDC phone redemption, its replay and its webhook capture'] : []),
  ...(options.xlmDeviceHash === undefined
    ? ['the XLM phone redemption, its replay, its webhook capture and the SEP-7 row of the XLM set'] : []),
  ...(options.browser ? [] : ['the browser checks of the USDC application']),
];

if (options.list) {
  for (const part of parts) console.log(`${part.name.padEnd(22)} ${part.directories.join(' ')}`);
  process.exit(0);
}

/** Read `HEAD` from git, or return null in a copy that holds no `.git`. */
function headCommit() {
  const result = spawnSync('git', ['rev-parse', 'HEAD'], { cwd: ROOT, encoding: 'utf8' });
  return result.status === 0 ? result.stdout.trim() : null;
}

const head = headCommit();
const commitCheck = head === null ? 'no-checkout' : head === options.commit ? 'matches-head' : 'differs-from-head';
const exists = fs.existsSync(path.resolve(ROOT, deliveryDir));

if (options.dryRun) {
  console.log(`delivery folder  ${deliveryDir}${exists ? '   EXISTS, a run refuses it' : ''}`);
  console.log(`commit           ${options.commit ?? 'none, and a run needs --commit'} (${commitCheck})`);
  console.log(`scope            ${omitted.length === 0 ? 'full' : 'partial'}`);
  for (const one of omitted) console.log(`  omitted        ${one}`);
  parts.forEach((part, index) => {
    console.log(`\n${index + 1}. ${part.name}`);
    for (const command of part.commands) console.log(`   ${command}`);
  });
  console.log('\nThe dry run submits nothing and writes nothing.');
  process.exit(0);
}

if (commitCheck === 'differs-from-head') {
  throw new Error(`--commit names ${options.commit}, and this checkout runs ${head}.`);
}
if (exists) throw new Error(`${deliveryDir} already exists. Choose a new folder with --output.`);
fs.mkdirSync(path.resolve(ROOT, deliveryDir), { recursive: true });

const delivery = {
  producedBy: PRODUCED_BY,
  producedArgs: process.argv.slice(2),
  startedAt: startedAt.toISOString(),
  finishedAt: null,
  commit: options.commit,
  // A copy without `.git` cannot confirm the commit, and this field says so.
  commitCheck,
  scope: omitted.length === 0 ? 'full' : 'partial',
  omitted,
  complete: false,
  parts: [],
  humanEvidence: 'The video, the phone screens, the npm package and a run of the example by a second person stay outside this command.',
};

function writeDelivery() {
  fs.writeFileSync(path.resolve(ROOT, deliveryDir, DELIVERY_FILE), `${JSON.stringify(delivery, null, 2)}\n`);
}

let buildFailed = false;
for (const part of parts) {
  const entry = {
    name: part.name, scope: null,
    directories: part.directories.map((directory) => path.relative(deliveryDir, directory)),
    commands: part.commands, complete: false,
  };
  delivery.parts.push(entry);
  if (buildFailed) {
    entry.error = 'The part did not run, because the build failed.';
    continue;
  }
  console.log(`\n== ${part.name}`);
  try {
    await part.run(entry);
    entry.complete = true;
  } catch (error) {
    entry.error = error instanceof Error ? error.message : String(error);
    console.error(`${part.name}: ${entry.error}`);
    if (part.name === 'build') buildFailed = true;
  }
  writeDelivery();
}

delivery.finishedAt = new Date().toISOString();
delivery.complete = delivery.parts.every((entry) => entry.complete);
writeDelivery();
console.log(`\n${path.join(deliveryDir, DELIVERY_FILE)}`);
for (const entry of delivery.parts) {
  console.log(`  ${entry.complete ? 'complete  ' : 'INCOMPLETE'} ${entry.name.padEnd(22)} ${entry.scope ?? ''}`);
}
console.log(`scope ${delivery.scope}, ${delivery.complete ? 'every part complete' : 'one or more parts failed'}`);
if (!delivery.complete) process.exitCode = 1;
