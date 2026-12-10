// Measure the testnet ledger close interval over the retention window of RPC.
//
//   npm run measure-ledger-close
//
// A device that mints a voucher offline estimates the current ledger from the
// time since its last reading, divided by the mean close interval. This
// command measures that mean and the spread around it. It writes two files
// into `scripts/out/ledger-close/`, and each file name carries the UTC date of
// the run:
//
// - `ledger-close-<date>.txt` holds the raw series. Line 1 holds the first
//   ledger sequence and its close time in milliseconds since the Unix epoch.
//   Each later line holds the interval in milliseconds to the next ledger.
// - `ledger-close-<date>.json` holds the window, the checks and the summary.
//
// RESOLUTION
//
// From protocol 30, CAP-0088 puts a close time in milliseconds into each
// ledger header, as `closeTimeMs` in the `STELLAR_VALUE_SIGNED_MS` and
// `STELLAR_VALUE_EMPTY_TX_SET_MS` arms of `StellarValue.ext`. The older
// `closeTime` field holds whole seconds, so a single interval from it can be
// wrong by one second. This command reads `closeTimeMs` only, and it refuses a
// header that does not carry it. A series of mixed resolution would hide that
// error inside the spread.
//
// SOURCE
//
// The window is the one that RPC reports through `getHealth`. The headers come
// from the testnet history archive, and RPC confirms the first and the last
// header hash. The RPC method `getLedgers` returns at most 200 ledgers for
// each page, and each ledger carries its full `LedgerCloseMeta`. A page of
// 200 testnet ledgers measured 76 MB and took 10 seconds. The window of 120960
// ledgers then costs about 46 GB. The archive holds the same
// `LedgerHeaderHistoryEntry` for 64 ledgers in a file of about 15 KB, so the
// window costs about 28 MB.
//
// This command does not trust the archive alone. Each header must hash to the
// hash that its entry names, and each header must name the hash of the header
// before it. That chain ties every close time to the two hashes that RPC
// confirms.

import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { gunzipSync } from 'node:zlib';
import { Networks, rpc, xdr } from '@stellar/stellar-sdk';
import { OUT_DIR, RPC_URL } from './evidence-set.mjs';
import { intervals, summarize } from './ledger-close-stats.mjs';

const ARCHIVE_URL = 'https://history.stellar.org/prd/core-testnet/core_testnet_001/';
/** Ledgers in one archive file. The file that ends at ledger `c` holds ledgers `c - 63` to `c`. */
const CHECKPOINT_LEDGERS = 64;
const OUTPUT_DIR = path.join(OUT_DIR, 'ledger-close');
/** Archive files in flight at one time, which keeps the load on the archive low. */
const PARALLEL_FILES = 8;
const ATTEMPTS = 4;
const FIRST_BACKOFF_MS = 1000;
/**
 * Ledgers to skip at the old end of the RPC window.
 *
 * RPC drops its oldest ledger as each new ledger arrives. The run asks for the
 * first header right after `getHealth`, and the margin keeps that ledger inside
 * the window while the request travels.
 */
const PRUNE_MARGIN_LEDGERS = 12;
/** The `StellarValue.ext` arms that carry a close time in milliseconds. */
const MILLISECOND_ARMS = new Set(['stellarValueSignedMs', 'stellarValueEmptyTxSetMs']);
/** The high bit of an XDR record mark flags the last fragment of a record. */
const LAST_FRAGMENT = 0x80000000;

/** A header in the window that carries a close time in whole seconds only. */
class CloseTimeResolutionError extends Error {
  constructor(sequence, valueType) {
    super(
      `ledger ${sequence} carries the value type ${valueType} with no close time in ` +
        'milliseconds, and this measurement refuses to mix resolutions',
    );
    this.name = 'CloseTimeResolutionError';
    this.sequence = sequence;
    this.valueType = valueType;
  }
}

/** Run a network step again after a failure, with a doubled pause each time. */
async function withRetry(label, step) {
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await step();
    } catch (error) {
      if (attempt === ATTEMPTS) throw error;
      const pauseMs = FIRST_BACKOFF_MS * 2 ** (attempt - 1);
      const reason = error instanceof Error ? error.message : String(error);
      console.log(`${label}: attempt ${attempt} failed (${reason}), next attempt in ${pauseMs} ms`);
      await new Promise((resolve) => setTimeout(resolve, pauseMs));
    }
  }
}

/** The body of an archive file, or an error that names the status. */
async function archiveBytes(relative) {
  const response = await fetch(new URL(relative, ARCHIVE_URL));
  if (!response.ok) throw new Error(`archive answered ${response.status} for ${relative}`);
  return Buffer.from(await response.arrayBuffer());
}

/** The path of the archive file that ends at ledger `checkpoint`, under the archive root. */
function checkpointPath(checkpoint) {
  const hex = checkpoint.toString(16).padStart(8, '0');
  return `ledger/${hex.slice(0, 2)}/${hex.slice(2, 4)}/${hex.slice(4, 6)}/ledger-${hex}.xdr.gz`;
}

/** The records of an XDR stream with record marks, as stellar-core writes them. */
function* records(stream) {
  let offset = 0;
  while (offset < stream.length) {
    const mark = stream.readUInt32BE(offset);
    // A record in more than one fragment would need the fragments joined.
    // stellar-core writes each entry as one fragment, so such a mark is damage.
    if ((mark & LAST_FRAGMENT) === 0) throw new Error(`record at byte ${offset} is not one fragment`);
    const length = mark - LAST_FRAGMENT;
    yield stream.subarray(offset + 4, offset + 4 + length);
    offset += 4 + length;
  }
}

/**
 * The sequence, the hashes and the close time in milliseconds of one entry.
 *
 * The close time is null for an entry with whole seconds only. An archive file
 * can hold ledgers before the window, so the refusal waits for the window.
 */
function readEntry(record) {
  const entry = xdr.LedgerHeaderHistoryEntry.fromXDR(record);
  const header = entry.header();
  const sequence = header.ledgerSeq();
  const hash = entry.hash();
  if (!hash.equals(createHash('sha256').update(header.toXDR()).digest())) {
    throw new Error(`ledger ${sequence} does not hash to the hash that its archive entry names`);
  }
  const ext = header.scpValue().ext();
  const valueType = ext.switch().name;
  return {
    sequence,
    hash,
    previousHash: header.previousLedgerHash(),
    valueType,
    closeTimeMs: MILLISECOND_ARMS.has(valueType) ? Number(ext.value().closeTimeMs().toBigInt()) : null,
  };
}

/** Call `task` on every item, with `width` calls in flight, and keep the order. */
async function inParallel(items, width, task) {
  const results = new Array(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const index = next;
      next += 1;
      results[index] = await task(items[index]);
    }
  };
  await Promise.all(Array.from({ length: width }, worker));
  return results;
}

/** The ledger hash that RPC reports for one sequence, as hex. */
async function rpcHash(server, sequence) {
  const page = await withRetry(`getLedgers ${sequence}`, () =>
    server.getLedgers({ startLedger: sequence, pagination: { limit: 1 } }),
  );
  const ledger = page.ledgers[0];
  if (ledger === undefined || ledger.sequence !== sequence) {
    throw new Error(`RPC returned no ledger ${sequence}`);
  }
  return ledger.hash;
}

const server = new rpc.Server(RPC_URL);
const health = await withRetry('getHealth', () => server.getHealth());
const wellKnown = await withRetry('archive state', async () =>
  JSON.parse((await archiveBytes('.well-known/stellar-history.json')).toString('utf8')),
);
if (wellKnown.networkPassphrase !== Networks.TESTNET || !Number.isSafeInteger(wellKnown.currentLedger)) {
  throw new Error(`archive state names no current testnet ledger: ${JSON.stringify(wellKnown).slice(0, 200)}`);
}
const first = health.oldestLedger + PRUNE_MARGIN_LEDGERS;
// The archive publishes a file each 64 ledgers, so its newest ledger trails
// RPC by up to a few minutes.
const last = Math.min(health.latestLedger, wellKnown.currentLedger);
const rpcFirstHash = await rpcHash(server, first);
const rpcLastHash = await rpcHash(server, last);
console.log(`window ${first} to ${last}, ${last - first + 1} ledgers`);

const checkpoints = [];
for (
  let checkpoint = Math.floor(first / CHECKPOINT_LEDGERS) * CHECKPOINT_LEDGERS + CHECKPOINT_LEDGERS - 1;
  checkpoint < last + CHECKPOINT_LEDGERS;
  checkpoint += CHECKPOINT_LEDGERS
) {
  checkpoints.push(checkpoint);
}
let fetched = 0;
const files = await inParallel(checkpoints, PARALLEL_FILES, async (checkpoint) => {
  const relative = checkpointPath(checkpoint);
  const compressed = await withRetry(relative, () => archiveBytes(relative));
  const entries = [...records(gunzipSync(compressed))].map(readEntry);
  fetched += 1;
  if (fetched % 100 === 0) console.log(`read ${fetched} of ${checkpoints.length} archive files`);
  return entries;
});

const ledgers = files.flat().filter((one) => one.sequence >= first && one.sequence <= last);
ledgers.forEach((one, index) => {
  if (one.sequence !== first + index) throw new Error(`ledger ${first + index} is missing from the archive`);
  if (index > 0 && !one.previousHash.equals(ledgers[index - 1].hash)) {
    throw new Error(`ledger ${one.sequence} does not name the hash of ledger ${one.sequence - 1}`);
  }
  if (one.closeTimeMs === null) throw new CloseTimeResolutionError(one.sequence, one.valueType);
});
if (ledgers.length !== last - first + 1) throw new Error(`the archive ends before ledger ${last}`);
const archiveFirstHash = ledgers[0].hash.toString('hex');
const archiveLastHash = ledgers[ledgers.length - 1].hash.toString('hex');
if (archiveFirstHash !== rpcFirstHash || archiveLastHash !== rpcLastHash) {
  throw new Error('the archive and RPC disagree on the hash of the first or the last ledger');
}

const closeTimesMs = ledgers.map((one) => one.closeTimeMs);
const deltasMs = intervals(closeTimesMs);
const measuredAt = new Date().toISOString();
const date = measuredAt.slice(0, 10);
const rawFile = `ledger-close-${date}.txt`;
const summaryFile = `ledger-close-${date}.json`;
const summary = {
  measuredAt,
  rpcUrl: RPC_URL,
  archiveUrl: ARCHIVE_URL,
  rpcWindow: {
    oldestLedger: health.oldestLedger,
    latestLedger: health.latestLedger,
    ledgerRetentionWindow: health.ledgerRetentionWindow,
  },
  archiveCurrentLedger: wellKnown.currentLedger,
  window: {
    firstLedger: first,
    lastLedger: last,
    firstCloseTimeMs: closeTimesMs[0],
    lastCloseTimeMs: closeTimesMs[closeTimesMs.length - 1],
    firstCloseTime: new Date(closeTimesMs[0]).toISOString(),
    lastCloseTime: new Date(closeTimesMs[closeTimesMs.length - 1]).toISOString(),
    ledgers: ledgers.length,
  },
  resolution: 'milliseconds, from closeTimeMs in StellarValue.ext (CAP-0088, protocol 30)',
  checks: {
    headerHash: 'each header hashes to the hash that its archive entry names',
    hashChain: 'each header names the hash of the header before it',
    rpcFirstHash,
    rpcLastHash,
  },
  methods: {
    percentile: 'nearest rank',
    stdDev: 'population, over every interval in the window',
    drift: 'slowest and fastest sum over each run of the given number of intervals',
  },
  raw: rawFile,
  intervals: summarize(deltasMs),
};

fs.mkdirSync(OUTPUT_DIR, { recursive: true });
fs.writeFileSync(
  path.join(OUTPUT_DIR, rawFile),
  [`${first} ${closeTimesMs[0]}`, ...deltasMs].join('\n') + '\n',
);
fs.writeFileSync(path.join(OUTPUT_DIR, summaryFile), JSON.stringify(summary, null, 2) + '\n');
const { meanMs, medianMs, stdDevMs, minMs, maxMs } = summary.intervals;
console.log(`mean ${meanMs} ms, median ${medianMs} ms, sd ${stdDevMs} ms, min ${minMs} ms, max ${maxMs} ms`);
console.log(`wrote ${path.join(OUTPUT_DIR, summaryFile)} and ${rawFile}`);
