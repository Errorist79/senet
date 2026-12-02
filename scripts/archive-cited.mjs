// Archive the transactions that a document cites and that no other producer makes.
//
//   node scripts/archive-cited.mjs [--input FILE] [--output DIR]
//
// Some cited transactions come from a person or from a check run: the
// deployment of a contract, a faucet payment, a browser check, the library
// example. A committed input file names each hash with one sentence, and this
// command archives each hash into one tree. The default input is
// `scripts/cited-transactions.json`, and the default tree is `scripts/out/cited/`.
//
// The RPC server keeps about seven days of history, and only RPC returns the
// envelope, the result and the meta. A run inside that window stores all
// three. A later run keeps a complete file that it cannot refresh, and it
// counts that row as complete.
//
// `--list` prints the row names of the input file. It reads nothing else, so
// a clone with no build and no `.env` still gets an answer.

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DEFAULT_INPUT = path.join('scripts', 'cited-transactions.json');
const DEFAULT_OUTPUT = path.join('scripts', 'out', 'cited');
const PRODUCED_BY = 'scripts/archive-cited.mjs';

let input = DEFAULT_INPUT;
let output = DEFAULT_OUTPUT;
let list = false;
const args = process.argv.slice(2);
for (let index = 0; index < args.length; index += 1) {
  const flag = args[index];
  if (flag === '--list') list = true;
  else if (flag === '--input' || flag === '--output') {
    const value = args[++index];
    if (!value || value.startsWith('--')) throw new Error(`${flag} needs a value`);
    if (flag === '--input') input = value;
    else output = value;
  } else throw new Error(`unknown argument: ${flag}`);
}

/** Read the input file, and refuse a file that does not name every field. */
function readInput(file) {
  const parsed = JSON.parse(fs.readFileSync(path.resolve(ROOT, file), 'utf8'));
  if (typeof parsed !== 'object' || parsed === null || !Array.isArray(parsed.rows)
      || typeof parsed.network !== 'string' || typeof parsed.contractId !== 'string') {
    throw new Error(`${file} needs a network, a contractId and rows`);
  }
  for (const row of parsed.rows) {
    if (typeof row?.name !== 'string' || typeof row.hash !== 'string' || typeof row.note !== 'string') {
      throw new Error(`${file} holds a row with no name, hash or note`);
    }
  }
  const names = parsed.rows.map((row) => row.name);
  if (new Set(names).size !== names.length) throw new Error(`${file} names one row twice`);
  return parsed;
}

const cited = readInput(input);
if (list) {
  for (const row of cited.rows) console.log(row.name);
  process.exit(0);
}

const { ENDPOINTS, archiveRow, hasCompleteEvidence, readArchivedRow, writeManifest } =
  await import('./evidence-set.mjs');
const directory = path.resolve(ROOT, output);
const manifest = {
  network: cited.network,
  contractId: cited.contractId,
  ...(typeof cited.assetCode === 'string' ? { assetCode: cited.assetCode } : {}),
  producedAt: new Date().toISOString(),
  producedBy: PRODUCED_BY,
  // The reproducibility check asks this command for its rows with these
  // arguments, so an input other than the default travels with the tree.
  producedArgs: input === DEFAULT_INPUT ? [] : ['--input', path.relative(ROOT, path.resolve(ROOT, input))],
  complete: false,
  rows: cited.rows,
};
writeManifest(directory, manifest);

const incomplete = [];
for (const row of cited.rows) {
  await archiveRow(directory, row, cited.contractId, ENDPOINTS);
  // The archive step keeps a complete earlier file when the network no longer
  // returns the envelope. The file on disk is therefore the evidence to judge.
  const kept = readArchivedRow(directory, row.name);
  const complete = kept.hash === row.hash && hasCompleteEvidence(kept);
  console.log(`${row.name.padEnd(34)} ${complete ? 'complete  ' : 'INCOMPLETE'} ${row.hash}`);
  if (!complete) incomplete.push(row.name);
}

manifest.complete = incomplete.length === 0;
if (incomplete.length > 0) manifest.incomplete = incomplete;
writeManifest(directory, manifest);
console.log(`\narchived ${cited.rows.length} cited rows in ${path.relative(ROOT, directory)}`);
if (incomplete.length > 0) {
  console.error(`${incomplete.length} row(s) lack the envelope, the result, the meta or the Horizon summary.`);
  process.exitCode = 1;
}
