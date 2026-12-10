// Receive the listener's webhook messages and write down what arrived.
//
//   node scripts/webhook-receiver.mjs [--port 8792] [--dir scripts/out/webhook]
//
// The listener posts one message per redemption. This command is the other end
// of that post during an evidence run. It answers every request, and it stores
// the request rather than a note that a request happened.
//
// It stores the body byte for byte. A receiver that parsed the message and
// stored the fields would record only what it understood. The evidence claims
// that a particular message arrived. It does not claim that a reader of that
// message reached particular conclusions.
//
// `--accept N` accepts the first N messages and refuses the rest with a 503.
// A proof of the cursor needs a receiver that stops. The property under test
// is what the listener does when a delivery does not land.
//
// It is a capture tool for a measured run. It is not the merchant's endpoint
// and it authenticates nobody.

import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';

/** Where a capture goes when the caller names no directory. */
const DEFAULT_DIR = path.join('scripts', 'out', 'webhook');

/** The port that the receiver listens on when the caller names none. */
const DEFAULT_PORT = 8792;

/** The loopback address. The receiver never faces the public network. */
const HOST = '127.0.0.1';

/** This receiver refuses a body larger than this, and never holds it. */
const BODY_LIMIT_BYTES = 64 * 1024;

function readArguments(argv) {
  const options = { port: DEFAULT_PORT, dir: DEFAULT_DIR, acceptLimit: Infinity };
  for (let index = 0; index < argv.length; index += 1) {
    const flag = argv[index];
    const value = argv[index + 1];
    if (value === undefined) {
      console.error(`${flag} carries no value`);
      process.exit(1);
    }
    index += 1;
    if (flag === '--port') options.port = Number(value);
    else if (flag === '--dir') options.dir = value;
    else if (flag === '--accept') options.acceptLimit = Number(value);
    else {
      console.error(`${flag} is not an option of this command`);
      process.exit(1);
    }
  }
  if (!Number.isInteger(options.port) || options.port < 1 || options.port > 65_535) {
    console.error(`${options.port} is not a port`);
    process.exit(1);
  }
  return options;
}

/** Read the body, refusing one that is too large to be a redemption message. */
function readBody(request) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    request.on('data', (chunk) => {
      size += chunk.length;
      if (size > BODY_LIMIT_BYTES) {
        reject(new Error(`the body passed ${BODY_LIMIT_BYTES} bytes`));
        request.destroy();
        return;
      }
      chunks.push(chunk);
    });
    request.on('end', () => resolve(Buffer.concat(chunks)));
    request.on('error', reject);
  });
}

/**
 * The form of a Stellar asset code: one to twelve letters and digits. A value
 * of another form stays out of a file name, because it could name another
 * directory.
 */
const ASSET_CODE = /^[A-Za-z0-9]{1,12}$/;

/**
 * Name a capture after the asset and the voucher that it reports.
 *
 * Each contract keeps its own voucher identifiers, so an XLM voucher and a
 * USDC voucher can carry one identifier. The asset in the name keeps the two
 * captures apart.
 *
 * A message that names no voucher still gets a file, named after its digest.
 * A run that captures nothing because it could not name something is worse
 * than a run that captures a message it did not understand.
 */
function nameFor(body, digest, receivedAt) {
  try {
    const parsed = JSON.parse(body.toString('utf8'));
    if (parsed !== null && typeof parsed === 'object' && typeof parsed.voucher_id === 'string') {
      const code = parsed.asset_code;
      const asset = typeof code === 'string' && ASSET_CODE.test(code) ? `${code.toLowerCase()}-` : '';
      return `webhook-${asset}${parsed.voucher_id}`;
    }
  } catch {
    // The body is not JSON. The digest still names it, and the file still holds
    // every byte, so a person can see what the listener actually sent.
  }
  return `webhook-${receivedAt.replaceAll(':', '').replace(/\..*/, '')}-${digest.slice(0, 8)}`;
}

const options = readArguments(process.argv.slice(2));
mkdirSync(options.dir, { recursive: true });

let count = 0;

const server = createServer(async (request, response) => {
  const receivedAt = new Date().toISOString();
  // Only a POST carries a message. A caller that waits for this receiver to
  // come up asks with a GET. This receiver must never count a readiness probe
  // as a delivery. A capture tool that records its own caller measures
  // itself.
  if (request.method !== 'POST') {
    response.writeHead(204).end();
    return;
  }
  let body;
  try {
    body = await readBody(request);
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    console.log(`${receivedAt}  REFUSED  ${detail}`);
    response.writeHead(413).end();
    return;
  }

  const digest = createHash('sha256').update(body).digest('hex');
  const headers = {};
  for (const [key, value] of Object.entries(request.headers)) {
    if (typeof value === 'string') headers[key] = value;
    else if (Array.isArray(value)) headers[key] = value.join(', ');
  }

  const delivery = {
    receivedAt,
    method: request.method ?? '',
    path: request.url ?? '',
    headers,
    bodySha256: digest,
    body: body.toString('utf8'),
  };

  // A receiver that refuses holds the listener in place, and a proof of the
  // cursor needs that state on purpose. This still writes the capture, so the
  // record shows that somebody offered the message and this refused it.
  if (count >= options.acceptLimit) {
    const refusedFile = path.join(options.dir, `refused-${digest.slice(0, 8)}.json`);
    writeFileSync(refusedFile, `${JSON.stringify(delivery, null, 2)}\n`);
    console.log(`${receivedAt}  REFUSED after ${options.acceptLimit} accepted  -> ${refusedFile}`);
    response.writeHead(503).end();
    return;
  }

  const name = nameFor(body, digest, receivedAt);
  const file = path.join(options.dir, `${name}.json`);
  writeFileSync(file, `${JSON.stringify(delivery, null, 2)}\n`);
  count += 1;

  console.log(`${receivedAt}  ${delivery.method} ${delivery.path}  ${body.length} bytes  -> ${file}`);

  // The listener treats a failed post as undelivered and retries, so this
  // answer decides whether the cursor moves. It answers only after the capture
  // reaches the disk. Nothing sends a message again once this command accepts
  // it, so an accepted message that this command loses leaves no trace.
  response.writeHead(204).end();
});

server.listen(options.port, HOST, () => {
  console.log(`the receiver holds ${HOST}:${options.port}`);
  console.log(`captures go to ${options.dir}`);
  console.log('stop it with Ctrl-C\n');
});

for (const signal of ['SIGINT', 'SIGTERM']) {
  process.on(signal, () => {
    console.log(`\nthe receiver captured ${count} messages`);
    server.close(() => process.exit(0));
  });
}
