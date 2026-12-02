# senet-voucher

A TypeScript library for payment vouchers that a payer signs offline and shows
as a QR code, on Stellar. The payer signs one Soroban authorization entry with
no network connection. The party that scans the code chooses the recipient and
submits the entry to a voucher contract.

The library builds, signs, encodes and reads that entry. It also signs a direct
payment from an account, and it builds and verifies SEP-7 `pay` requests. It
makes no network request, and it knows nothing about the application that uses
it. Its one dependency is `@stellar/stellar-sdk`.

The [integration guide](https://github.com/Errorist79/senet/blob/main/docs/integration.md) shows a wallet and a point of sale from the signature to the webhook.

## Install

```
npm install senet-voucher @stellar/stellar-sdk@16.4.1
```

The package is an ES module with TypeScript declarations. It needs Node 22.14
or later.

## The pinned SDK

The library depends on `@stellar/stellar-sdk` at exactly 16.4.1, for three
reasons:

- Release 16.4 is the first 16.x release that decodes a ledger header of
  protocol 30. Testnet and mainnet run protocol 30.
- Release 17 uses `js-xdr` 5.0.0, which changes XDR struct attributes from
  methods to properties. This library and `passkey-kit` call them as methods.
- The library reads and writes XDR objects that the application also holds.
  The application must therefore use the same release, so that npm installs
  one copy.

`assertSdkVersion(version)` raises `SdkVersionError` for a release that this
code cannot read. Call it at start with the version that the application
installed.

## The model

A payer signs one `SorobanAuthorizationEntry`. The entry authorizes an amount,
a voucher identifier and a deadline. The entry does not name a recipient. The
party that scans the code chooses the recipient and submits the transaction.

A voucher is bytes first. The QR code is one presentation of those bytes. This
library gives the bytes, and the application draws them.

## Example: one voucher

The payer side signs a voucher and encodes it. The merchant side decodes the
bytes and gets the terms, after every check of the library.

```ts
import { Keypair } from '@stellar/stellar-sdk';
import {
  DEFAULT_LIFETIME_LEDGERS,
  TESTNET_CONFIGS,
  TESTNET_XLM_CONFIG,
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

// The payer side. The ledger and the seconds come from the last time that the
// device was online.
const payer = Keypair.random();
const config = TESTNET_XLM_CONFIG;
const lastSeenLedger = 1200000;
const elapsedSeconds = 600;

const entry = await signVoucher(
  config,
  {
    payer: payer.publicKey(),
    amount: parseAmount('2.5'),
    voucherId: randomVoucherId(),
    expireAt: offlineExpireAt(config, lastSeenLedger, elapsedSeconds, DEFAULT_LIFETIME_LEDGERS),
  },
  randomNonce(),
  ed25519Signer(config, payer.secret()),
);
const payload = encodeVoucher(config, entry);

// The merchant side. The payload is the bytes that the scanner read.
const voucher = decodeVoucher(TESTNET_CONFIGS, payload);
console.log(voucher.contractId, formatAmount(voucher.amount), voucher.expireAt);
const args = redeemArgs(voucher, Keypair.random().publicKey());
```

A passkey smart account does not hold an ed25519 secret. Its application gives
`signVoucher` a signer of the type `SignEntry` instead.

## Configuration

A `VoucherConfig` describes one voucher contract and the asset that it moves:

- `network`, the network passphrase;
- `contractId`, the voucher contract;
- `tokenId`, the token contract that moves the funds;
- `assetCode` and `assetIssuer`, the asset that a screen names, with a `null`
  issuer for the native asset;
- `maxAmount` and `maxTtlLedgers`, the limits that the contract stores.

### The accepted-contract rule

A function that builds or signs one voucher takes one configuration. A function
that reads a code takes the list of accepted configurations. The contract
address inside the signed entry selects the configuration. A contract that is
not on the list raises `UnknownContractError`, before any check of the terms.

`TESTNET_CONFIGS` holds the two testnet contracts, `TESTNET_XLM_CONFIG` and
`TESTNET_USDC_CONFIG`. `TESTNET_XLM_CONTRACT_ID` and `TESTNET_USDC_CONTRACT_ID`
are the one place that names each deployed contract. `nativeTokenId(network)`
gives the contract address of the native asset for any network.

`XLM_CODE` and `USDC_CODE` are the asset codes that a screen shows.
`TESTNET_USDC_ISSUER` is the issuer of testnet USDC. `DEPLOYED_MAX_AMOUNT` and
`DEPLOYED_MAX_TTL_LEDGERS` are the limits that both testnet contracts store,
and both testnet configurations carry them.

- `configForContract(configs, contractId)` returns one accepted configuration,
  or raises `UnknownContractError`.
- `configForAsset(configs, assetCode)` returns the configuration for one asset.
- `networkOf(configs)` returns the one network of the list.

## SEP-7 pay requests

A payee can also present a code. The code holds a SEP-7 `pay` request, which
the payee signs with the request signing key of its domain.

```ts
import { Keypair } from '@stellar/stellar-sdk';
import {
  TESTNET_CONFIGS,
  TESTNET_USDC_CONFIG,
  UnknownAssetError,
  buildPayRequest,
  parseAmount,
  readPayRequest,
  readUriSigningKey,
  signUri,
  verifyUri,
} from 'senet-voucher';

// The payee side. The request names the code and the issuer of USDC.
const domainKey = Keypair.random();
const uri = signUri(
  buildPayRequest({
    destination: Keypair.random().publicKey(),
    asset: TESTNET_USDC_CONFIG,
    amount: parseAmount('10'),
    originDomain: 'shop.example',
  }),
  domainKey.secret(),
);

// The wallet side. The text comes from the Stellar information file of the
// origin domain, at the path STELLAR_TOML_PATH.
const tomlText = `URI_REQUEST_SIGNING_KEY = "${domainKey.publicKey()}"`;
const result = verifyUri(uri, readUriSigningKey(tomlText));
if (result.verified) {
  try {
    const request = readPayRequest(TESTNET_CONFIGS, result.signedText);
    console.log(request.asset.tokenId, request.amount);
  } catch (caught) {
    // Another issuer under the code USDC lands here.
    if (caught instanceof UnknownAssetError) console.log(caught.asked);
  }
}
```

- `buildPayRequest(fields)` returns an unsigned request for one accepted
  asset. The fields are `destination`, `asset` (a `VoucherConfig`), `amount`
  in smallest units, and an optional `msg` and `originDomain`. XLM gets no
  asset parameters, because SEP-7 reads a request without them as XLM. A
  classic asset gets `asset_code` and `asset_issuer`. The request names the
  network of the asset.
- `readPayRequest(configs, uri)` returns a `PayRequest`: the `destination`,
  the accepted `asset`, and the `amount` in smallest units, or `null` when the
  payer chooses it. It raises `UnknownAssetError` when no configuration on the
  network of the request has the same code and issuer. It raises
  `AmountFormatError` for an amount that is not decimal text, and
  `UriFormatError` for another operation, a missing destination or a zero
  amount. It does not verify the signature.
- `readPayRequest` also raises `UriFormatError`, with the name of the
  parameter, for a request with `memo`, `memo_type` or `callback`. A voucher
  payment carries no memo, and the service submits it. A reader that ignored
  those parameters would pay in a way that the payee did not ask for.
- `buildPayUri(fields)` returns an unsigned request from text fields. It needs
  the destination and the network passphrase.
- `signUri(uri, signerSecret)` appends the signature as the last parameter.
- `verifyUri(uri, signingKeyPublic)` returns the signed text, or the reason
  for the refusal.
- `parseUri(uri)` returns the operation and the parameters.
- `requestNetwork(request)` returns the network that a request names.
- `readUriSigningKey(tomlText)` reads `URI_REQUEST_SIGNING_KEY` from a Stellar
  information file.
- `splitSignature(uri)` returns a `SignedParts`: the signed text and the
  signature. It returns `null` for a request without a signature.
- `SEP7_SCHEME` is the scheme of a request, `web+stellar:`.
- `STELLAR_TOML_PATH` is the path of the Stellar information file on a domain.

## Types

| Name | What it holds |
|---|---|
| `Voucher` | `payer`, `amount`, `voucherId`, `expireAt` |
| `DecodedVoucher` | a `Voucher`, plus `contractId`, `nonce`, `signatureExpirationLedger` and the entry |
| `VoucherConfig` | `network`, `contractId`, `tokenId`, `assetCode`, `assetIssuer`, `maxAmount`, `maxTtlLedgers` |
| `SignEntry` | `(entry, validUntilLedgerSeq) => Promise<entry>` |
| `LifetimeName` | one key of `LIFETIMES` |
| `PayUriFields` | the fields of a SEP-7 `pay` request |
| `ParsedUri` | the operation and the parameters of a request |
| `UriVerification` | the signed text, or the reason for a refusal |
| `PayRequestFields` | `destination`, `asset` (a `VoucherConfig`), `amount`, and an optional `msg` and `originDomain` |
| `PayRequest` | `destination`, `asset` (a `VoucherConfig`), and `amount`, or `null` when the payer chooses it |
| `SignedParts` | the text that a signature covers, and the signature |
| `Payment` | `from`, `to`, `amount`, `expireAt` |
| `AssetName` | `assetCode`, and `assetIssuer`, which is `null` for the native asset |

## Functions

**Construction and signature**

- `buildVoucherEntry(config, voucher, nonce)` returns an unsigned entry.
- `signVoucher(config, voucher, nonce, signEntry)` builds one entry, signs it,
  and checks both invariants. This is the path that an application takes.
- `ed25519Signer(config, secret)` returns a `SignEntry` for an account that
  holds an ed25519 secret key. It is the one signer that the library ships. An
  application that uses a passkey account supplies its own signer of the same
  type.
- `redeemArgs(voucher, recipient)` returns the five arguments of a `redeem`
  call, and the recipient is the last one. It refuses a recipient that
  `assertRecipient` refuses.
- `assertRecipient(address)` accepts an account address (`G`) or a contract
  address (`C`). It refuses a muxed address (`M` or `W`) and a malformed one,
  because the host refuses them as a recipient.
- `redeemInvocation(config, voucher)` returns the invocation tree that the
  signature covers.
- `contractFn(contractId, name, args)` returns one authorized contract call.
- `randomNonce()` and `randomVoucherId()` draw from the platform random number
  generator.

**Encoding and reading**

- `encodeVoucher(config, entry)` returns the bytes of a code.
- `decodeVoucher(configs, payload)` reads the bytes of a code. It checks the
  version, the network and the contract before the terms.
- `readVoucher(config, entry)` returns a `DecodedVoucher`. It checks the shape
  of the entry, and it runs both invariants. No caller can read an entry and
  skip them.
- `readAcceptedVoucher(configs, entry)` selects the configuration by the
  contract in the entry, and then calls `readVoucher`.
- `entryContractId(entry)` returns the contract that an entry authorizes a
  call on. It judges nothing else, so `readVoucher` still runs every check.

**Direct payments**

A payee presents a request, and the account of the payer pays it directly.
The transfer is a call on the asset contract of the configuration.

- `transferInvocation(config, payment)` returns the invocation that one
  `Payment` authorizes.
- `buildPaymentEntry(config, payment, nonce)` returns an unsigned entry with
  `ADDRESS_V2` credentials. It refuses an amount of zero or less.
- `signPayment(config, payment, nonce, signEntry)` builds one entry and signs
  it to the ledger `payment.expireAt`.
- `TRANSFER_FUNCTION` is the function of an asset contract that moves a
  balance, `transfer`.

**Ledger estimation**

- `estimateLedger(lastSeenLedger, elapsedSeconds)` counts forward from the last
  ledger that the device saw.
- `offlineExpireAt(config, lastSeenLedger, elapsedSeconds, lifetimeLedgers)`
  returns the `expire_at` of a voucher that a device mints offline. It calls
  `assertFreshLedger` first. At the cap lifetime, it keeps
  `OFFLINE_CAP_HEADROOM_LEDGERS`, two ledgers, free below the cap. It raises
  `ExpiryWindowError` for a configuration whose cap leaves no room for that.
- `assertFreshLedger(elapsedSeconds)` returns the age, or raises
  `StaleLedgerError` for an age above `OFFLINE_STALENESS_LIMIT_SECONDS`,
  which is 7,200 seconds. It also refuses a negative age, because the device
  clock then moved back, and an age that is not a finite number.
- `assertLifetime(config, lifetimeLedgers)` refuses a lifetime that the
  contract will not accept.
- `assertAmount(config, amount)` refuses an amount that the contract will not
  accept.
- `assertRemainingLife(expireAt, currentLedger)` refuses a voucher with fewer
  than `MIN_REMAINING_LEDGERS` of life left, which is too little to survive
  the payment.
- `remainingLedgers(expireAt, currentLedger)` returns the ledgers of life that
  remain. The result is negative after the deadline.
- `LIFETIMES` holds the lifetimes that an application offers, in ledgers.
  `DEFAULT_LIFETIME_LEDGERS` is the lifetime of 15 minutes.
- `LEDGER_MEAN_CLOSE_SECONDS` is 5.000031, the measured mean close time on
  testnet, and the estimate divides by it. `LEDGER_ESTIMATE_MARGIN_LEDGERS` is
  the margin that the estimate adds, and it is zero. `LEDGER_TARGET_CLOSE_MS`
  is the target close time of the protocol.
- `TX_TIMEOUT_SECONDS` bounds a submitted transaction, and not the voucher.

**Amounts**

- `parseAmount(text)` reads decimal text with at most `ASSET_DECIMALS` places
  as whole smallest units. It raises `AmountFormatError` for any other text.
- `formatAmount(units)` writes smallest units as decimal text with every place.
- `ASSET_DECIMALS` is 7 and `UNITS_PER_WHOLE` is 10,000,000, for XLM and USDC.

**Invariants**

- `assertSdkVersion(version)` refuses an SDK release that this code cannot
  read.
- `assertAddressV2(config, entry)` refuses an entry that is not address bound.
- `assertDeadlinesAligned(entry, expireAt)` refuses an entry whose two
  deadlines disagree.
- `credentialDiscriminant(entry)`, `addressCredentials(entry)` and
  `authEnvelopeType(entry, network)` read the fields that the two assertions
  judge.
- `CREDENTIAL_TYPE_ADDRESS_V2` and `AUTH_ENVELOPE_TYPE_WITH_ADDRESS` are the
  credential arm and the envelope type that `assertAddressV2` demands.
- `EXPECTED_SDK_MAJOR` and `EXPECTED_SDK_MINOR_MIN` are the major release and
  the lowest minor release that `assertSdkVersion` accepts.

## Errors

A consumer branches on a class, never on a message. Every class extends
`VoucherError`, and every class carries the values that produced the failure.
`VOUCHER_ERROR_NAMES` holds the name of every class in the table below. A build
reads it to check that a bundler kept each name. `assetLabel(asset)` gives the
text with which an error names an `AssetName`.

| Class | When the library raises it |
|---|---|
| `VoucherFormatError` | the entry does not hold a voucher of the expected shape |
| `PayloadVersionError` | the payload starts with a version byte that this reader does not know |
| `NetworkMismatchError` | the payload names another network |
| `UnknownContractError` | the entry is for a contract that is not on the accepted list |
| `CredentialTypeError` | the credentials are not CAP-71 address bound |
| `DeadlineMismatchError` | `expire_at` and `signature_expiration_ledger` differ |
| `ExpiryWindowError` | the lifetime falls outside the window that the contract accepts, or a configuration leaves no window for an offline mint |
| `AmountWindowError` | the amount falls outside the window that the contract accepts |
| `RemainingLifeError` | the voucher has too little life left to survive the payment |
| `StaleLedgerError` | the ledger reading is older than the staleness limit, or the device clock moved back after it |
| `RecipientAddressError` | the recipient is not an account or a contract address |
| `UriFormatError` | a SEP-7 request does not hold the shape that the standard names |
| `UnknownAssetError` | a SEP-7 request asks for a code and an issuer that no accepted configuration on its network has |
| `SdkVersionError` | the installed `@stellar/stellar-sdk` is the wrong release |
| `AmountFormatError` | a text is not a decimal amount with at most seven places |

## The two invariants

**The credentials must be CAP-71 `ADDRESS_V2`.** A legacy `ADDRESS` credential
signs a preimage that omits the address which authorizes the call. One
signature then serves every address. `assertAddressV2` checks the credential
arm and the envelope type, because a future SDK release could keep one and
change the other.

**The two deadlines must hold one value.** `expire_at` is a contract argument
and `signature_expiration_ledger` is a host field. Both bound the voucher, and
the effective lifetime is the smaller of the two. Contract code cannot read the
host field, so the contract cannot refuse a voucher that the host field
truncates. `signVoucher` gives one computed value to both fields, and
`assertDeadlinesAligned` catches a signer that moves one of them.

## The payload format

A voucher payload carries a prefix, then the entry:

| Offset | Width | Field |
|---|---|---|
| 0 | 1 byte | the payload version, `PAYLOAD_VERSION` |
| 1 | 4 bytes | the network identifier |
| 5 | rest | the signed entry, as XDR |

The network identifier is the first `NETWORK_ID_BYTES` bytes of the network id.
The network id is the SHA-256 hash of the network passphrase. A transaction
signature preimage carries the same value. `networkId(network)` returns the
whole hash and `networkTag(network)` returns the identifier as hex. On testnet
the identifier is `cee0302d`. `PAYLOAD_PREFIX_BYTES` is the width of the whole
prefix.

The prefix exists for two reasons:

- A reader that meets an unknown version stops at the first byte. The reader
  then names the version that it found. A later format therefore ships without
  a break for every reader in the field.
- A reader that meets another network's identifier refuses the voucher at scan
  time. The payer sees a clear message instead of a failure on chain.

Four bytes is the width, for three reasons:

- The set of named Stellar networks is small. A person can therefore enumerate
  the identifiers and check that no two collide.
- The identifier is a check at scan time, not a security boundary. The signed
  preimage already carries the whole network passphrase. A voucher that reaches
  the wrong network fails on chain, even after a collision.
- The width costs almost nothing. A signed entry from a passkey account
  measures 792 bytes. At error correction level M, a QR symbol of version 23
  holds 857 bytes. The five byte prefix brings the payload to 797 bytes, and
  the symbol stays at version 23.

The prefix wraps the entry and never changes it. The bytes of the signed entry
stay identical to the bytes that simulation produces, because that identity is
recorded evidence.

## Tests

The package carries its own test suite. The tarball holds the compiled tests
in `dist/test` and their recorded inputs in `test/fixtures`. The tests import
the compiled library through a relative path, so they test the installed code.

In a checkout of the repository, these commands build and test the library:

```
npm run build --workspace senet-voucher
npm test --workspace senet-voucher
```

This command packs the library, installs the tarball into an empty folder, and
runs the tests of the tarball there:

```
npm run check-package
```

In a project that installed the package, these commands run the same tests.
The tests also need the development dependencies of the package:

```
npm install --no-save qrcode-generator@1.5.2 zxing-wasm@3.1.3
cd node_modules/senet-voucher && npm run test:compiled
```

The suite includes a reference test. It reads
`test/fixtures/reference-entry.json`, which records the entry that an earlier
voucher module built for one fixed input. The test builds the same entry with
this library and compares the XDR bytes. The two must be equal.

## License

Apache License 2.0. The `LICENSE` file holds the text.
