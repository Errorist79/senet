# Integration guide

This guide is for two readers:

- a wallet builder, whose application signs a voucher and shows it as a QR
  code;
- a point-of-sale builder, whose application reads the code, takes the payment
  and confirms it.

Senet runs on Stellar testnet only. Every name in this guide comes from the
`senet-voucher` library 0.1.0, from `@stellar/stellar-sdk` 16.4.1, or from the Senet
service. The [voucher protocol](protocol.md) defines the bytes and the rules.
The [USDC example](../examples/usdc-voucher/) runs the whole path in one
command: it signs a voucher, decodes it and redeems it on testnet.

## Install

```
npm install senet-voucher @stellar/stellar-sdk@16.4.1
```

Install exactly 16.4.1 of the SDK. The library and your code exchange XDR
objects, so npm must install one copy of the SDK. Call
`assertSdkVersion(version)` at start with the version that you installed. It
raises `SdkVersionError` for a release that the library cannot read.

## Part 1: the wallet

### Sign a voucher

A voucher is one signed `SorobanAuthorizationEntry`. The entry authorizes an
amount, a voucher identifier and a deadline. It names no recipient, so the
party that scans the code chooses the recipient.

To sign a voucher, do these steps:

1. Select the configuration of the asset: `TESTNET_XLM_CONFIG` or
   `TESTNET_USDC_CONFIG`.
2. Read the amount with `parseAmount(text)`. The result is in the smallest
   unit of the asset.
3. Get the deadline from `offlineExpireAt`. The section
   [Lifetime and the offline ledger](#lifetime-and-the-offline-ledger) gives
   the inputs.
4. Call `signVoucher(config, voucher, randomNonce(), signer)`.
5. Encode the signed entry with `encodeVoucher(config, entry)`.

`offlineExpireAt` refuses a lifetime above `config.maxTtlLedgers` with
`ExpiryWindowError`, before the payer signs. `signVoucher` refuses an amount
outside the limits of the contract with `AmountWindowError`. After the signer
returns, `signVoucher` refuses credentials that are not `ADDRESS_V2` with
`CredentialTypeError`. It refuses two deadlines that differ with
`DeadlineMismatchError`.

```ts
import { Keypair } from '@stellar/stellar-sdk';
import {
  DEFAULT_LIFETIME_LEDGERS,
  TESTNET_USDC_CONFIG,
  ed25519Signer,
  encodeVoucher,
  offlineExpireAt,
  parseAmount,
  randomNonce,
  randomVoucherId,
  signVoucher,
} from 'senet-voucher';

const config = TESTNET_USDC_CONFIG;
const payer = Keypair.fromSecret(payerSecret);

// The stored ledger: its sequence, and the device time of the read.
const elapsedSeconds = (Date.now() - stored.seenAtMs) / 1000;

const entry = await signVoucher(
  config,
  {
    payer: payer.publicKey(),
    amount: parseAmount('2.5'),
    voucherId: randomVoucherId(),
    expireAt: offlineExpireAt(config, stored.sequence, elapsedSeconds, DEFAULT_LIFETIME_LEDGERS),
  },
  randomNonce(),
  ed25519Signer(config, payer.secret()),
);
const payload = encodeVoucher(config, entry);
```

### The signer of an ed25519 account

`ed25519Signer(config, secret)` returns the signer. The payer is the `G`
address of the key. The signature needs no network.

### The signer of a passkey smart account

The payer is the `C` address of the smart account. The library ships no
passkey signer. A signer of the type `SignEntry` receives the unsigned entry
and the deadline, and it returns the signed entry.

The Senet application uses this signer with `passkey-kit` 0.20.1:

```ts
import type { PasskeyKit } from 'passkey-kit';
import type { SignEntry } from 'senet-voucher';

function passkeySigner(kit: PasskeyKit): SignEntry {
  return (entry, validUntilLedgerSeq) =>
    kit.signAuthEntry(entry, undefined, { expiration: validUntilLedgerSeq });
}
```

The kit must hold the wallet of the payer before the call. Give the deadline
as `expiration`. The kit then reads no ledger, so the signature needs no
network. The host deadline then also equals `expire_at`. `signVoucher` refuses
a signed entry whose two deadlines differ, with `DeadlineMismatchError`.

### Show the voucher as a QR code

The QR code carries the bytes of `encodeVoucher` in byte mode. It carries no
URI and no base64 text. The payload is a five byte prefix, then the signed
entry as XDR. The section "QR payload" of the [protocol](protocol.md#qr-payload)
gives the prefix.

The Senet application draws the code with these rules:

- Error correction level M.
- The smallest QR version that holds the payload. A passkey entry of 792
  bytes gives a payload of 797 bytes and a version 23 symbol. An entry of 900
  bytes gives 905 bytes and version 24.
- A quiet zone of four modules on each side.
- A whole number of device pixels for each module. A fractional scale blurs
  the edges of the modules, and a camera then reads the code less often.

The application uses `qrcode-generator` 1.5.2. That library encodes a string
as UTF-8 by default. Its documented way to carry other data is a replacement
for `stringToBytes`, which here maps one character to one byte:

```ts
import qrcode from 'qrcode-generator';

qrcode.stringToBytes = (text) => Array.from(text, (character) => character.charCodeAt(0) & 0xff);
let latin1 = '';
for (const byte of payload) latin1 += String.fromCharCode(byte);

// Type 0 selects the smallest version that holds the payload.
const symbol = qrcode(0, 'M');
symbol.addData(latin1, 'Byte');
symbol.make();
```

### Lifetime and the offline ledger

A phone with no network cannot read the current ledger. The wallet therefore
counts forward from the last ledger that it read.

To record the last ledger, do these steps:

1. While the phone is online, read the latest ledger. RPC `getLatestLedger()`
   and `GET /api/ledger` both give its `sequence`.
2. Store the sequence and the device time of that read. The Senet application
   stores `{ sequence, seenAtMs }`.
3. When the payer mints a voucher, compute `elapsedSeconds` from the device
   clock.
4. Give the stored sequence and `elapsedSeconds` to `offlineExpireAt`.

`offlineExpireAt(config, lastSeenLedger, elapsedSeconds, lifetimeLedgers)`
adds the lifetime to `estimateLedger(lastSeenLedger, elapsedSeconds)`. The
estimate divides the elapsed time by `LEDGER_MEAN_CLOSE_SECONDS`, the measured
mean close time on testnet. It adds `LEDGER_ESTIMATE_MARGIN_LEDGERS`, which is
zero. `assertLifetime` refuses a lifetime above `config.maxTtlLedgers`.

`LIFETIMES` holds the lifetimes that an application offers:

| Name | Ledgers |
|---|---:|
| `5m` | 60 |
| `15m`, which is `DEFAULT_LIFETIME_LEDGERS` | 180 |
| `1h` | 720 |
| `12h` | 8,640 |

At redemption, the contract compares `expire_at` with the current ledger:

- It refuses `expire_at` below the current ledger with `Expired`, code 6.
- It refuses `expire_at` more than `max_ttl_ledgers` above the current ledger
  with `TtlTooLong`, code 7. Both testnet contracts store 8,640.

An estimate can run ahead of the current ledger or behind it. With the
12 hour lifetime, an estimate more than two ledgers ahead of the current ledger
gives `TtlTooLong`. A shorter lifetime leaves room for that error.

### The staleness rule

An old ledger value gives a poor estimate, so the library refuses it.
`offlineExpireAt` calls `assertFreshLedger(elapsedSeconds)` before it computes
the deadline. `assertFreshLedger` raises `StaleLedgerError` when
`elapsedSeconds` is above `OFFLINE_STALENESS_LIMIT_SECONDS`, which is 7,200
seconds. It also raises the error for a negative age, because a device clock
that moved back hides the real age. The error carries `elapsedSeconds` and
`limitSeconds`.

At the 12 hour lifetime, `offlineExpireAt` gives a deadline 8,638 ledgers
after the estimate. This is two ledgers below the cap of the contract.

When the wallet catches `StaleLedgerError`, it tells the payer to connect to a
network. When the wallet reads the ledger again, the elapsed time starts from
zero. The limit rests on three inputs:

- the measured close times of testnet ledgers;
- an observed RPC ingestion delay of up to 1,268 ms;
- an assumed drift of 500 ppm for a phone clock with no network.

The [protocol](protocol.md#the-staleness-rule) gives the derivation.

### What the wallet shows offline

The wallet keeps two values, each with the device time of its read:

- the last ledger sequence;
- the last balance of the payer, for each asset.

When the phone is offline, the wallet shows both values and both times to the
payer. The balance can fall after the read. The library does not check the
balance. The simulation at the point of sale finds a short balance.

### Void a voucher

To void a voucher, the payer redeems it to their own address. The network
consumes the nonce, and the amount returns to the payer. A void needs a
network, and a party with a copy of the code can redeem it first.

## Part 2: the point of sale

To take a voucher, do these steps:

1. Read the bytes of the code.
2. Decode the bytes with the list of accepted contracts.
3. Choose the recipient.
4. Check the remaining life against the current ledger.
5. Simulate the redemption.
6. Submit it, through your own account or the Senet service.
7. Confirm the payment from the event.

### Read the code

The code holds binary bytes, so the reader must give back the raw bytes of
the symbol.

The browser `BarcodeDetector` gives back a string only. The conversion to a
string destroys every byte above 127, so `BarcodeDetector` cannot read a
voucher. Do not use it for a voucher.

The Senet application reads the code with `zxing-wasm` 3.1.3. It uses the
`bytes` field of the result:

```ts
import { prepareZXingModule, readBarcodes } from 'zxing-wasm/reader';

// The library fetches its WebAssembly from a public address by default. A
// reader that must work offline gives the bytes itself.
await prepareZXingModule({ overrides: { wasmBinary }, fireImmediately: true });

const found = await readBarcodes(frame, {
  formats: ['QRCode'],
  maxNumberOfSymbols: 1,
  tryHarder: true,
  tryInvert: true,
});
const payload = found[0]?.bytes;
```

`frame` is the `ImageData` of one camera frame. A native application can use
any decoder that gives back the raw bytes of a byte mode segment.

### Decode with the list of accepted contracts

`decodeVoucher(configs, payload)` reads the bytes. The list names the
contracts that you accept. `TESTNET_CONFIGS` accepts the XLM contract and the
USDC contract. `[TESTNET_USDC_CONFIG]` accepts USDC only.

The reader refuses at the first fault that it finds:

| Error | The cause |
|---|---|
| `VoucherFormatError` | the bytes do not hold a voucher of the expected shape |
| `PayloadVersionError` | the first byte is not a known payload version |
| `NetworkMismatchError` | the prefix names another network |
| `UnknownContractError` | the entry names a contract that is not on the list |
| `CredentialTypeError` | the credentials are not CAP-71 `ADDRESS_V2` |
| `DeadlineMismatchError` | `expire_at` and `signature_expiration_ledger` differ |

A refusal extends `VoucherError`. Branch on the class, and not on the message.

The result is a `DecodedVoucher`: `payer`, `amount`, `voucherId`, `expireAt`,
`contractId`, `nonce`, `signatureExpirationLedger` and `entry`.
`configForContract(configs, voucher.contractId).assetCode` names the asset.
`formatAmount(voucher.amount)` gives the amount as decimal text.

The decode does not check the signature, the balance of the payer, the nonce
or the current limits of the contract. The simulation checks those.

```ts
import {
  TESTNET_CONFIGS,
  assertRemainingLife,
  configForContract,
  decodeVoucher,
  formatAmount,
} from 'senet-voucher';

const voucher = decodeVoucher(TESTNET_CONFIGS, payload);
const asset = configForContract(TESTNET_CONFIGS, voucher.contractId).assetCode;
const remaining = assertRemainingLife(voucher.expireAt, currentLedger);
console.log(`${formatAmount(voucher.amount)} ${asset}, ${remaining} ledgers left`);
```

### Choose the recipient

The recipient is an account address (`G`) or a contract address (`C`).
`assertRecipient(address)` refuses a muxed address (`M` or `W`) and a
malformed address with `RecipientAddressError`. `redeemArgs` calls it.

A `G` recipient of USDC needs a USDC trustline that the issuer authorized.
Without it, the transfer to the recipient fails. A recipient equal to the
payer voids the voucher.

### Check the remaining life

Read the current ledger with RPC `getLatestLedger()` or `GET /api/ledger`.
Then call `assertRemainingLife(voucher.expireAt, currentLedger)`. It raises
`RemainingLifeError` when fewer than `MIN_REMAINING_LEDGERS` remain, which is
six. A voucher with less life can expire between the simulation and the
submission. `remainingLedgers(expireAt, currentLedger)` gives the number to
show.

### Submit with your own account

Your account is the source of the transaction and pays the network fee. The
payer signs nothing more. To submit, do these steps:

1. Build the call: `Operation.invokeContractFunction` with `contract:
   voucher.contractId`, `function: 'redeem'`, `args: redeemArgs(voucher,
   recipient)` and `auth: [voucher.entry]`.
2. Simulate the transaction with `simulateTransaction`.
3. Stop when `rpc.Api.isSimulationError(simulation)` is true.
4. Assemble the transaction with `rpc.assembleTransaction(raw, simulation).build()`.
5. Sign the transaction with your account.
6. Send it with `sendTransaction`.
7. Wait for the result with `pollTransaction`.

The simulation finds a short balance of the payer, a consumed nonce and a bad
signature. Then nothing reaches the network, and you pay no fee. The
[example](../examples/usdc-voucher/index.mjs) holds this code.

### Submit through the Senet service

The Senet service pays the network fee from its own channel accounts. It
answers at `https://senet.hoodrun.io/api/`. The
[service document](../server/README.md#routes) lists every route.

`POST /api/redeem` takes a JSON body with two fields:

- `entryXdr`, the entry as base64 XDR: `voucher.entry.toXDR('base64')`. It
  holds no payload prefix.
- `recipient`, the address that receives the funds.

The service takes the terms out of the signed entry, and never out of the
request. For USDC and a `G` recipient, it checks the trustline of the
recipient. It then simulates the transaction and submits it. The reply holds
`outcome`, `stage`, `hash`,
`ledger`, the fees, and the terms: `voucherId`, `contractId`, `assetCode`,
`amount`, `payer` and `recipient`.

Branch on `outcome`. The [outcome table](../server/README.md#outcomes) gives
each value. Two values need care:

- `TIMEOUT` with a hash means that the transaction can still apply. Look up
  the hash before you ask the payer for a new voucher.
- `NONCE_CONSUMED` means that a party redeemed the voucher already. Nothing
  repairs it.

A refusal has the shape `{"error":{"code","message"}}`. A refusal from the
library carries the name of its class as the code, such as
`RemainingLifeError`. A missing trustline gives `RECIPIENT_NO_TRUSTLINE`, and
a trustline without authorization gives `RECIPIENT_TRUSTLINE_NOT_AUTHORIZED`.

Each client gets 12 requests per minute on the routes that pay a fee, and 120
on the other routes. `POST /api/redemption` pays no fee, but it reads the
chain for each request, so it shares the budget of 12. Above that, the
service answers 429 with the code `TOO_MANY_REQUESTS` and a `Retry-After`
header. The routes send no CORS header, so a page on another origin cannot
read the reply. Call them from your own server.

### Confirm the payment from the event

A Soroban transaction carries no memo. The contract therefore publishes one
`Redeemed` event for each successful redemption, and that event names the
recipient that received the funds. The event topics are the symbol `redeemed`
and `voucher_id`. The event data holds `payer`, `recipient`, `amount` and
`expire_at`.

### Accept the webhook

The listener in `@senet/server` reads the events of every accepted contract.
It posts one JSON message for each redemption to `WEBHOOK_URL`. One listener
posts to one URL. To receive messages at your own endpoint, run your own
listener.

To run a listener, do these steps at the root of a checkout of the repository:

1. Install the dependencies: `npm ci`.
2. Write the keys: `npm run --silent new-keys --workspace @senet/server > .env`.
3. Make the file readable only by you: `chmod 600 .env`.
4. Set `WEBHOOK_URL` in `.env` to your endpoint.
5. Start the listener: `ENV_FILE="$PWD/.env" npm run listen --workspace @senet/server -- forever`.

npm runs a workspace script in the folder of the workspace, which is
`server/`. The listener reads `.env` from that folder, so `ENV_FILE` names
the file at the root instead.

`.env.example` describes `LISTENER_START_LEDGER` and `LISTENER_STATE_FILE`.
The listener stores its position in the state file, and it continues from
there after a restart. The default state file is `listener.json` in `server/`.

The listener sends `POST` with `Content-Type: application/json`. The body
holds these fields:

| Field | Type | Value |
|---|---|---|
| `voucher_id` | string | the voucher identifier, a 64 bit number as decimal text |
| `payer` | string | the address that signed the voucher |
| `recipient` | string | the address that received the funds |
| `amount` | string | the amount in the smallest unit, as decimal text |
| `contract_id` | string | the voucher contract that published the event |
| `asset_code` | string | `XLM` or `USDC` |
| `expire_at` | number | the deadline of the voucher, as a ledger sequence |
| `tx_hash` | string | the transaction that carried the redemption |
| `ledger` | number | the ledger that holds the transaction |
| `ledger_closed_at` | string | the close time of that ledger |
| `event_id` | string | the identifier of the event |

Your endpoint must keep these rules:

- Answer with a 2xx status only after you store the message. The answer moves
  the position of the listener.
- Any other status, or no answer, keeps the position. The listener then sends
  the message again.
- The listener delivers each message at least once. Remove duplicates by
  `event_id`.
- A message with `recipient` equal to `payer` reports a void.

### Verify a webhook message against the chain

The message carries no signature and no shared secret. Any party that can
reach your endpoint can post a message of this shape. Before you act on a
message, read the event from the chain.

To verify one message with your own RPC request, do these steps:

1. Call `getEvents` with `startLedger: message.ledger` and `endLedger:
   message.ledger + 1`. The end ledger is exclusive.
2. Filter on the contracts that you accept.
3. Find the event whose `id` equals `event_id`.
4. Compare the transaction hash, the contract, the voucher identifier and
   every data field with the message.
5. Check that the recipient is your address, and that the amount and the
   asset are the ones that you expect.

```ts
import { rpc, scValToNative } from '@stellar/stellar-sdk';
import { TESTNET_CONFIGS } from 'senet-voucher';

const server = new rpc.Server('https://soroban-testnet.stellar.org');
const page = await server.getEvents({
  startLedger: message.ledger,
  endLedger: message.ledger + 1,
  filters: [{ type: 'contract', contractIds: TESTNET_CONFIGS.map((config) => config.contractId) }],
});
const event = page.events.find((one) => one.id === message.event_id);
if (event === undefined || event.txHash !== message.tx_hash) throw new Error('no such redemption');
if (event.contractId?.contractId() !== message.contract_id) throw new Error('another contract');

const [topic, voucherId] = event.topic.map((value) => scValToNative(value));
const data = scValToNative(event.value);
// Compare topic with 'redeemed', String(voucherId) with voucher_id, and
// data.payer, data.recipient, String(data.amount) and data.expire_at with the message.
```

The Senet service can do the same read. `POST /api/redemption` takes
`{ event_id, ledger }`. The service reads that event from the chain and
answers `{ stored, repeat, redemption }`. It answers the code `NO_SUCH_EVENT`
when the chain holds no such redemption. `GET /api/redemption?voucherId=&txHash=`
answers `{ voucherId, redemption }` from the records of the service, and
`redemption` is `null` until the service stores one.

The RPC keeps about seven days of events. Verify a message when it arrives.
