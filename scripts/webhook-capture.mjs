// Start and stop `webhook-receiver.mjs` as a child process of an evidence run.
//
// Two commands capture webhook messages during a run: the confirmation run and
// the delivery run. Both need the receiver to hold its port before the first
// message leaves, and both must stop it when the run ends.

import { spawn } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

/** The loopback address of the receiver. It never faces the public network. */
const RECEIVER_HOST = '127.0.0.1';

/** The path that a run gives the listener for each message. */
const RECEIVER_PATH = '/redemption';

/** How long a run waits for the receiver to take its port. */
const RECEIVER_TIMEOUT_MS = 5000;

/** The address that a listener posts to, for a receiver on one port. */
export function receiverUrl(port) {
  return `http://${RECEIVER_HOST}:${port}${RECEIVER_PATH}`;
}

/**
 * Start the receiver, and resolve when it holds its port.
 *
 * A port that another process holds stops the receiver at once. The promise
 * then rejects, so a run spends no fee on a message that nothing captures.
 */
export function startReceiver(port, dir) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [
      'scripts/webhook-receiver.mjs', '--port', String(port), '--dir', dir,
    ], { cwd: ROOT });
    const timeout = setTimeout(() => {
      child.kill('SIGTERM');
      reject(new Error('The receiver did not start.'));
    }, RECEIVER_TIMEOUT_MS);
    let output = '';
    child.stderr.resume();
    child.once('error', (error) => { clearTimeout(timeout); reject(error); });
    child.once('close', () => { clearTimeout(timeout); reject(new Error('The receiver stopped.')); });
    child.stdout.on('data', (chunk) => {
      output += chunk;
      if (output.includes(`the receiver holds ${RECEIVER_HOST}:${port}`)) {
        clearTimeout(timeout);
        resolve(child);
      }
    });
  });
}

/** Stop a receiver that `startReceiver` started, and resolve when it exits. */
export function stopReceiver(child) {
  return new Promise((resolve) => {
    if (child.exitCode !== null || child.signalCode !== null) resolve();
    else { child.once('close', resolve); child.kill('SIGTERM'); }
  });
}
