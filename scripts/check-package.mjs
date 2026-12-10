// Pack the library, install the tarball into an empty folder, and run the
// tests that the tarball carries.
//
//   npm run check-package
//
// A test in the workspace reads the files of the checkout. A consumer gets the
// files of the tarball only. A file that the manifest leaves out therefore
// fails here and nowhere else. The tests import the compiled library through a
// relative path, so they test the packed code and not the workspace copy.

import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PACKAGE_DIR = path.join(ROOT, 'packages', 'core');
// npm puts every file of a tarball under this directory.
const TARBALL_ROOT = 'package/';

const manifest = JSON.parse(fs.readFileSync(path.join(PACKAGE_DIR, 'package.json'), 'utf8'));

/** Run one command and show its output, so a failure shows its own cause. */
function run(command, args, cwd) {
  execFileSync(command, args, { cwd, stdio: 'inherit' });
}

/** Collect every file path that the `exports` map names, at any depth. */
function exportTargets(value) {
  if (typeof value === 'string') return [value];
  if (value === null || typeof value !== 'object') return [];
  return Object.values(value).flatMap(exportTargets);
}

const work = fs.mkdtempSync(path.join(os.tmpdir(), 'senet-package-'));
const packDir = path.join(work, 'pack');
const consumerDir = path.join(work, 'consumer');
fs.mkdirSync(packDir);
fs.mkdirSync(consumerDir);

// The `prepack` script builds the library from a clean output directory.
run('npm', ['pack', '--pack-destination', packDir], PACKAGE_DIR);
const tarballs = fs.readdirSync(packDir).filter((name) => name.endsWith('.tgz'));
if (tarballs.length !== 1) {
  throw new Error(`npm pack wrote ${tarballs.length} tarballs, and the check needs one`);
}
const tarball = path.join(packDir, String(tarballs[0]));

const entries = execFileSync('tar', ['-tzf', tarball], { encoding: 'utf8' })
  .split('\n')
  .filter((line) => line !== '')
  .map((line) => line.slice(TARBALL_ROOT.length))
  .sort();
console.log(`${path.basename(tarball)} holds ${entries.length} files:`);
for (const entry of entries) console.log(`  ${entry}`);

const required = [
  'package.json',
  'README.md',
  'LICENSE',
  manifest.types,
  ...exportTargets(manifest.exports),
].map((file) => path.posix.normalize(file));
const missing = required.filter((file) => !entries.includes(file));
if (missing.length > 0) {
  throw new Error(`the tarball does not hold ${missing.join(', ')}`);
}

// The tests import the development dependencies, so the consumer installs them
// at the versions that the manifest pins.
const devDependencies = Object.entries(manifest.devDependencies).map(
  ([name, version]) => `${name}@${version}`,
);
fs.writeFileSync(
  path.join(consumerDir, 'package.json'),
  `${JSON.stringify({ name: 'senet-package-check', private: true }, null, 2)}\n`,
);
run('npm', ['install', '--no-audit', '--no-fund', tarball, ...devDependencies], consumerDir);
run('npm', ['run', 'test:compiled'], path.join(consumerDir, 'node_modules', manifest.name));

fs.rmSync(work, { recursive: true, force: true });
console.log(`the tarball of ${manifest.name}@${manifest.version} installs and passes its tests`);
