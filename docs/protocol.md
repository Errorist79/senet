# Senet voucher protocol

Senet transfers XLM or USDC on Stellar testnet. A payer signs one authorization entry before the recipient is known.
The recipient can be any account address (`G`) or contract address (`C`) that the submitter selects. The fee-payer service submits the transaction and pays its network fee.

The entry is a bearer instrument. Anyone with a copy can redeem it while it remains valid and unspent.
The payer needs the amount at redemption. Voucher creation does not reserve funds.

## Configuration

A reader needs these values before it accepts a voucher:

- The network passphrase.
- The list of accepted voucher contracts.
- For each contract, the token contract, the asset code, the asset issuer and the two caps.

The testnet passphrase is `Test SDF Network ; September 2015`.
The native token address comes from `Asset.native().contractId(network)` in the pinned SDK.
The USDC token address comes from `new Asset('USDC', issuer).contractId(network)`.
The [configuration module](../packages/core/src/config.ts) supplies the deployment defaults.
The service exposes its configuration at `GET /api/config`, with one entry in `contracts` for each accepted contract.

## Assets

Two instances of one voucher contract run on testnet. Both run the Wasm with hash `c93a39a97541555caf3136dfa13dc33e1592ce492a07ad2f00d050352f98bf55`.
Each instance moves one asset:

| Asset | Voucher contract | Token contract |
|---|---|---|
| XLM | `CADGZVNCAFRHJ44P33RODTVXGXCX5EMVCYFHYFMGWNFYVILC556XGWBY` | The native asset contract. |
| USDC | `CA4DG62YVXYBUMBVGX4D3VTDHLEIPXWA4TLWYKLOVWGTBGO53NPEMLXE` | `CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA` |

The testnet USDC issuer is `GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5`.
Each contract stores its token contract at initialization. `init` stores the native asset contract, and `init_with_token` stores the token contract that the caller names.

The contract address inside the signed entry selects the asset.
The payer signs that address in the root node, so a change of contract invalidates the signature.
A reader accepts only the contracts on its list. It refuses any other contract with `UnknownContractError` before simulation.
The QR payload format is the same for both assets. A USDC voucher and an XLM voucher differ only in the contract address and the token address inside the entry.

A classic account (`G`) receives a classic asset, such as USDC, only through a trustline that the issuer authorized.
Without it, the transfer to the recipient fails on chain.
For a classic asset and a `G` recipient, the service therefore reads the trustline before simulation:

- No trustline for the asset gives the refusal `RECIPIENT_NO_TRUSTLINE`.
- A trustline that the issuer did not authorize gives the refusal `RECIPIENT_TRUSTLINE_NOT_AUTHORIZED`.

The service applies the same rule to a payment through `POST /api/pay`.
The rule does not apply to XLM, which needs no trustline.
It does not apply to a contract recipient (`C`), which holds a classic asset inside the asset contract and needs no trustline.

## Authorization entry

The body is the XDR serialization of one `SorobanAuthorizationEntry`.
It contains `credentials` and `rootInvocation`.
The project pins `@stellar/stellar-sdk` to `16.4.1`.

The credential arm must be `SOROBAN_CREDENTIALS_ADDRESS_V2`, with discriminant `2`.
Its `SorobanAddressCredentials` contains these fields:

| Field | XDR type | Meaning |
|---|---|---|
| `address` | `SCAddress` | The payer address. |
| `nonce` | `int64` | A nonce for this payer and entry. |
| `signatureExpirationLedger` | `uint32` | The host deadline. It equals `expire_at`. |
| `signature` | `SCVal` | The signature representation that the payer account accepts. |

An unsigned entry uses `SCV_VOID` for `signature`.
An ed25519 signer and a passkey account use different signature representations.
A reader preserves this field. It does not convert the signature to text or require one fixed entry size.

Both nodes in the authorized tree use the contract-function arm of `SorobanAuthorizedFunction`.
Each node contains a contract address, a function name and an ordered vector of `SCVal` arguments.
The complete tree is:

```text
voucher contract: redeem
  arguments:
    amount       SCV_I128
    voucher_id   SCV_U64
    expire_at    SCV_U32
  subInvocations: exactly one
    token contract: transfer
      arguments:
        payer             SCV_ADDRESS
        voucher contract  SCV_ADDRESS
        amount            SCV_I128
      subInvocations: empty
```

The amount in both nodes is the same integer, in the smallest unit of the asset.
One XLM is 10,000,000 stroops. One USDC is also 10,000,000 units, because every classic asset carries seven decimal places.
The voucher identifier is an unsigned 64-bit value, so a reader must preserve integers above JavaScript's safe integer range.
The nonce is a signed 64-bit value. The identifier and nonce have different purposes.

The actual contract call has five arguments:

```text
redeem(
  payer: Address,
  amount: i128,
  voucher_id: u64,
  expire_at: u32,
  recipient: Address
)
```

The contract calls `payer.require_auth_for_args` with only `(amount, voucher_id, expire_at)`.
The recipient appears in neither node of the payer's authorized tree.
The contract transfers the amount from the payer to itself, then from itself to the recipient in the same call.
The second transfer needs no payer authorization because the voucher contract directly calls the token contract with its own funds.

The [contract](../contracts/senet-voucher/src/lib.rs) and [entry builder](../packages/core/src/voucher.ts) define this tree.
The standard Stellar XDR representation applies, including its integer widths, union tags and four-byte alignment.
The [pinned SDK XDR definitions](https://github.com/stellar/js-stellar-sdk/blob/v16.4.1/src/base/generated/curr_generated.js) define the wire types.

## What the signature binds

`ADDRESS_V2` uses `ENVELOPE_TYPE_SOROBAN_AUTHORIZATION_WITH_ADDRESS`, with discriminant `10`.
The XDR preimage contains these fields in order:

1. The envelope discriminant.
2. The full 32-byte network ID, which is SHA-256 of the UTF-8 network passphrase.
3. The nonce.
4. The signature expiration ledger.
5. The payer address.
6. The complete authorized invocation tree.

The SDK hashes that XDR preimage with SHA-256 for authorization.
The account's signature scheme authenticates that value.
Neither the transaction source nor the fee payer is part of this authorization preimage.
The recipient is absent because it is outside the authorized tree.

[CAP-71](https://github.com/stellar/stellar-protocol/blob/master/core/cap-0071.md) defines the address-bound preimage.
The [SDK authorization code](https://github.com/stellar/js-stellar-sdk/blob/v16.4.1/src/base/auth.ts) constructs it.
Legacy `ADDRESS` credentials omit the payer address from that preimage. Senet rejects them.

## QR payload

The QR symbol carries raw bytes in Byte mode. It carries neither a URI nor a base64 string.

| Byte offset | Length | Value |
|---|---|---|
| `0` | 1 byte | Payload version `0x01`. |
| `1` | 4 bytes | The first four bytes of SHA-256 of the UTF-8 network passphrase. |
| `5` | All remaining bytes | The signed authorization entry as XDR. |

The complete testnet prefix is `01 ce e0 30 2d`.
The four network bytes are raw digest bytes in their original order. They are not hexadecimal text.
The payload must contain more than five bytes.

The prefix is a property of the payload only. It changes no byte of the signed entry.
The prefix is not a separate signed field.
Its short network tag provides an early mismatch check. The full network ID in the authorization preimage provides the signature binding.

The application uses error correction level M and selects the smallest QR version that fits.
A 792-byte entry produces a 797-byte payload and a version-23 symbol.
A 900-byte entry produces a 905-byte payload and a version-24 symbol.
The [QR tests](../packages/core/test/qr.test.ts) cover both sizes. A reader must not require version 23.

## Reader procedure

1. Obtain the raw bytes from the symbol.
2. Reject a payload that contains five bytes or fewer.
3. Reject any version byte other than `0x01`.
4. Compare bytes 1 through 4 with the configured network tag.
5. Decode all remaining bytes as one `SorobanAuthorizationEntry`.
6. Require `ADDRESS_V2` credentials and the address-bound authorization preimage.
7. Require a root contract call to `redeem` on one of the accepted voucher contracts. Refuse any other contract with `UnknownContractError`. The contract selects the asset.
8. Read the three root arguments in their declared order.
9. Require the contract deadline and host deadline to be equal.
10. Obtain the current ledger before an offer to the merchant.
11. Require at least six ledgers before the deadline.
12. Preserve the entry for submission.

The [payload reader](../packages/core/src/payload.ts) converts malformed XDR into `VoucherFormatError`.
Other early refusals include `PayloadVersionError`, `NetworkMismatchError`, `UnknownContractError`, `CredentialTypeError` and `DeadlineMismatchError`.

The current reader checks the root argument count and converts the numeric values to whole numbers.
It does not fully validate the signed subtree or require every numeric `SCVal` tag shown above.
It does not check the signature, balance, nonce availability or current contract caps.
Those checks require enforcing simulation and execution on chain.
A successful decode alone is not a payment authorization verdict.

## Lifetime

The payer application caches a ledger sequence and the local time when it observes that sequence.
It computes the deadline as follows:

```text
elapsed_seconds = (current_local_time_ms - cached_local_time_ms) / 1000
refuse unless 0 <= elapsed_seconds <= 7200                StaleLedgerError
refuse unless 1 <= lifetime_ledgers <= max_ttl_ledgers    ExpiryWindowError
refuse when max_ttl_ledgers - 2 < 1                       ExpiryWindowError
estimated_ledger = cached_ledger + floor(elapsed_seconds / 5.000031) + 0
lifetime = min(lifetime_ledgers, max_ttl_ledgers - 2)
expire_at = estimated_ledger + lifetime
signatureExpirationLedger = expire_at
```

The divisor 5.000031 is the measured mean close time on testnet, in seconds. It is not a guarantee of the next ledger's close time.
A wrong clock or an old observation can put the estimate ahead of or behind the current ledger.
The formula has no positive margin and no clock correction.
The [staleness rule](#the-staleness-rule) gives the reason for the limit of 7,200 seconds and for the two ledgers of headroom below the cap.

The application offers these approximate wall-clock lifetimes:

| Choice | Ledgers |
|---|---:|
| 5 minutes | 60 |
| 15 minutes, default | 180 |
| 1 hour | 720 |
| 12 hours | 8,640 |

The 12 hour choice equals the cap of both contracts. The payer application therefore signs a deadline 8,638 ledgers after the estimate.

The contract uses the current ledger at redemption, not the estimated ledger at creation.
It rejects `expire_at < current_ledger` with `Expired`, code `6`.
It rejects `expire_at - current_ledger > max_ttl_ledgers` with `TtlTooLong`, code `7`.
The contract accepts equality at either boundary.
The merchant's six-ledger requirement is stricter than the contract's expiry boundary.

The application cap is 8,640 ledgers. The amount cap is 1,000,000,000 in the smallest unit, which is 100 XLM on the XLM contract and 100 USDC on the USDC contract.
The admin of each contract can change that contract's stored caps through `set_limits`.
The service reads both caps of every accepted contract at startup and compares them with the configuration of that contract. It does not continuously track later admin changes.

The client computes one deadline and uses it in both fields.
`signVoucher` checks their equality after the signer returns. `readVoucher` checks it again.
Contract code cannot read `signatureExpirationLedger`, so the contract cannot enforce this equality.
The host enforces its own expiration rules independently.

On 2026-09-22, testnet reports `maxEntryTTL` of 3,110,400 ledgers, approximately 180 days at five seconds per ledger.
The host's maximum signature deadline is the current ledger plus that TTL minus one.
It rejects a later deadline. It does not reduce the deadline to that ceiling.
This network ceiling is separate from the contract's much shorter cap.
The [host authorization source](https://docs.rs/crate/soroban-env-host/27.0.1/source/src/auth.rs) contains the expiration checks.

### The staleness rule

`offlineExpireAt` calls `assertFreshLedger(elapsedSeconds)` before it computes the deadline.
That function raises `StaleLedgerError` for an age above `OFFLINE_STALENESS_LIMIT_SECONDS`, which is 7,200 seconds.
It also raises the error for a negative age, and for an age that is not a finite number.
A negative age means that the device clock moved back after the device read the ledger, so the real age is not known.
The error carries `elapsedSeconds` and `limitSeconds`.
At the cap lifetime, `offlineExpireAt` keeps `OFFLINE_CAP_HEADROOM_LEDGERS`, two ledgers, free below the cap.

The [measurement file](../scripts/out/ledger-close/ledger-close-2026-12-01.json) and the published sources below give every number in this section.

#### The room that the voucher rules leave

Let `E` be the estimated ledger, `T` the lifetime and `C` the latest ledger of the RPC node that runs the merchant's simulation.
The deadline is `E + T`, and three rules judge it:

```text
Expired:      E + T < C            the contract refuses, code 6
TtlTooLong:   E + T - C > 8640     the contract refuses, code 7
merchant:     E + T - C < 6        the scanner refuses, RemainingLifeError
```

An estimate ahead of the network (`E > C`) has the room `8640 - T`.
An estimate behind the network (`E < C`) has the room `T - 6`.

| Lifetime | `T` | Room ahead | Room behind |
|---|---:|---:|---:|
| 5 minutes | 60 | 8,580 | 54 |
| 15 minutes | 180 | 8,460 | 174 |
| 1 hour | 720 | 7,920 | 714 |
| 12 hours | 8,640 | 0 | 8,634 |

The 12 hour lifetime equals the cap of both contracts, so it has no room ahead.
Stellar RPC simulates at its latest ledger and not at the next one, as its [simulation source](https://github.com/stellar/stellar-rpc/blob/main/cmd/stellar-rpc/internal/methods/simulate_transaction.go) shows.
The transaction applies in a later ledger, which only adds room ahead.
The derivation therefore uses the ledger of the simulation for `C`.

#### The sources of error

The device stores the local time after the response arrives, and the ledger closed before that time.
That delay moves the estimate behind and never ahead, so the derivation sets it to zero.
Let `r` be the real time since the close of the cached ledger, and `e` the age that the device clock gives.

**Network close times, measured.**
The file holds 120,936 intervals from ledger 5908183 to ledger 6029119, from 2026-11-24 to 2026-12-01.
The close times come from the millisecond field of CAP-88, and the script checked the hash chain.
The minimum interval is 5,000 ms and the maximum is 5,103 ms.
The mean is 5,000.030181 ms, the median is 5,000 ms and p99.9 is 5,001 ms.
The JSON key `drift` holds the slowest run of `k` consecutive ledgers. This document calls the time of that run above `k` x 5,000 ms the run excess.

| `k` | Slowest run (ms) | Run excess (ms) |
|---:|---:|---:|
| 1 | 5,103 | 103 |
| 64 | 320,108 | 108 |
| 1,024 | 5,120,135 | 135 |
| 2,048 | 10,240,177 | 177 |
| 4,096 | 20,480,229 | 229 |
| 8,192 | 40,960,347 | 347 |
| 16,384 | 81,920,576 | 576 |

No interval is below 5,000 ms, so the run excess cannot fall when the run grows.
A run of up to 2,048 ledgers therefore has a run excess `X` of at most 177 ms.
The file covers one week. It cannot show that a later week stays inside these figures.

**Ingestion delay, observed.**
A ledger reaches `getLatestLedger` of an RPC node after consensus, apply and ingestion, and not at its close time.
One poll of the public testnet RPC over 90 s saw 394 to 1,268 ms from `closeTimeMs` to `getLatestLedger`, over 18 ledgers.
This is an observation over a short window, not a measurement over a long one.
The derivation takes the largest value, 1,268 ms, as `Y` at the node that simulates, and zero at the node that gave the ledger reading.
Zero at that node is the worst case, because a later reading moves the estimate behind.

**Device clock, assumed from published figures.**
A phone with no network has no time synchronization, so its clock runs on its own oscillator.
[Guggenberger et al., MMM 2015](https://protyposis.net/files/mmm2015-timedrift-cameraready.pdf) give ±10 to ±100 ppm as the usual specification of a crystal oscillator in hand-held devices.
In their Table 1, most devices run fast, and a fast clock moves the estimate ahead.
The largest fast figure is 416.76 ppm, on an Apple iPod touch 4G, and a Samsung Galaxy SII phone shows 273.93 ppm.
The table also lists -554.19 ppm in the video column of an Acer Iconia A200 tablet, whose audio column shows 13.39 ppm.
The authors confirm only for selected devices that the clock with no network drifts as much as the audio signal.

A slow clock moves the estimate behind, where the shortest lifetime has 54 ledgers of room.
At 7,200 s, a drift of 554.19 ppm slow costs 0.80 ledger, so the slow side needs no bound.
The rule assumes a fast drift `ε` of at most 500 ppm, above every fast figure in that source.
This value is an assumption. No published figure bounds every phone, and this input is the weakest of the rule.

**Rounding, derived.**
The estimate uses `floor`, so it counts ledger `k` when `e` reaches `k` x 5.000031 s.
Ledger `k` itself can close later, up to `k` x 5 s + `X`.
Between those two times the estimate is one ledger ahead, also with a perfect clock.
After a reading at a close and the slowest interval of 5,103 ms, the lead occurs at an age from 5.000031 s to 5.103 s.
The divisor rounds up from 5.000030181 to 5.000031, which moves the estimate behind by 0.16 ppm.

**Clock change by the person, not bounded.**
A change forward adds to `e` at once. A change back lowers `e`, and a large change makes it negative.
The library refuses a negative age, because it cannot know the real age.
The library cannot see a change that leaves the age between 0 and the limit.

**Network halt and testnet reset, not in the measurement.**
The week of the file holds no halt, because no interval exceeds 5,103 ms.
One week cannot show how often a halt occurs.
SDF does not guarantee the availability of testnet, as its [networks page](https://developers.stellar.org/docs/networks) states.
A halt stops `C` while `e` grows, so the estimate runs ahead by the length of the halt.
The same page says that testnet resets 2 to 4 times each year, with at least two weeks of notice.
A reset starts the sequence again and deletes both contracts, so no voucher from before the reset can redeem.

#### The derivation

```text
P = 5 s          no measured interval is shorter
m = 5.000031 s   the divisor
X = 0.177 s      the run excess of up to 2,048 ledgers
Y = 1.268 s      the largest observed ingestion delay at the node that simulates
ε = 0.0005       the assumed clock drift, fast
H                the ledgers of headroom at the cap

r = the real time since the close of the cached ledger
N = the number of ledgers that the node that simulates shows at the time r
k = N + 1, the first ledger that the node does not show yet
r < k x P + X + Y     ledger k appears at most k x P + X + Y after the cached close
e <= r x (1 + ε)      the device stores its time at or after that close

lead = E - C = floor(e / m) - N
lead <= H   holds if   e / m <= (r - X - Y) / P + H
because m >= P, that holds if   r x ε / m <= H - (X + Y) / P
```

With `H = 0`, the lead reaches one ledger from an age of 5.000031 s in the worst case above.
No staleness limit above one ledger interval keeps the 12 hour lifetime valid at the cap.
With `H = 1`, the three terms at 7,200 s add up to 1.0090 ledgers, which is more than the headroom.
The library therefore keeps two ledgers free at the cap, and `H = 2`:

```text
X / P                     = 0.177 / 5 = 0.0354 ledger
Y / P                     = 1.268 / 5 = 0.2536 ledger
bound, runs up to 4,096   : X = 0.229 s, X / P = 0.0458 ledger
limit <= (2 - 0.0458 - 0.2536) x 5.000031 / 0.0005 = 17,006 s
runs inside that limit   <= 17,006 / 5 + 1 = 3,402 ledgers, inside 4,096
chosen limit              = 7,200 s, runs up to 1,441 ledgers, X = 0.177 s
clock share at 7,200 s    = 7,200 x 0.0005 / 5.000031 = 0.7200 ledger
remainder                 = 2 - 0.0354 - 0.2536 - 0.7200 = 0.9910 ledger, 4.95 s
```

The limit is 7,200 s and not 17,006 s, for two reasons:

- The remainder of 4.95 s covers the lag between two RPC nodes. It also covers an ingestion delay above the observed 1,268 ms. The service reads the ledger and simulates through one configured RPC URL. That URL can send the two requests to different nodes. Nobody measured the lag between them. The remainder is 3.9 times the largest observed ingestion delay.
- Two hours is a whole unit that a person reads on the screen.

The same limit also holds the error behind.
At the limit, a clock 500 ppm slow and the `floor` put the estimate at most one ledger behind.
The delay between the close and the stored local time adds one ledger for each 5 s.
The 5 minute lifetime has 54 ledgers of room behind, so a delay of up to 260 s keeps that voucher acceptable to the merchant.

Within the limit, the estimate is at most 1,439 ledgers above the cached ledger.
A lifetime of 1 hour or shorter has 7,920 ledgers of room ahead or more.
No clock change or halt inside the limit then gives `TtlTooLong` to such a voucher.

#### What the rule does about each source

| Source | Bound | Kind | Effect of the rule |
|---|---|---|---|
| Network close times | `X` = 177 ms for runs up to 2,048 ledgers | measured for one week | inside the limit |
| Ingestion delay | `Y` = 1,268 ms | observed over 18 ledgers in 90 s | inside the limit |
| Device clock, fast | 500 ppm | assumption above 416.76 ppm, the largest fast figure found | inside the limit |
| Device clock, slow | -554.19 ppm in one video column | published | the estimate runs behind, inside 54 ledgers of room |
| `floor` at a slow ledger | one ledger ahead | derived | part of the headroom of two ledgers at the cap |
| Divisor rounding | 0.16 ppm, behind | derived | none needed |
| Delay of the stored local time | 0 or more, behind only | read in the application code | taken as zero |
| Lag between RPC nodes | not measured | assumption | the remainder of 4.95 s |
| Clock moved back | age below zero | detected | `StaleLedgerError` |
| Clock moved forward inside the limit | not bounded | not detected | the contract refuses a 12 hour voucher with `TtlTooLong`, and no funds move |
| Network halt | not in the file | cannot be measured in advance | as for a clock moved forward |
| Testnet reset | 2 to 4 each year | published | the contracts no longer exist, and the redemption fails |

#### Facts and assumptions

These inputs are facts, each with its source:

- The contract refuses `seq > expire_at` with `Expired` and `expire_at - seq > max_ttl` with `TtlTooLong`, in [the contract source](../contracts/senet-voucher/src/lib.rs).
- Both testnet contracts store a cap of 8,640 ledgers, and the service compares the cap at startup.
- The merchant requires `MIN_REMAINING_LEDGERS`, which is 6.
- The interval figures and the run excesses come from the measurement file.
- Stellar RPC simulates at its latest ledger. This comes from the main branch of `stellar-rpc` on 2026-12-02, and nothing pins the version that serves testnet.
- The application stores the local time after the ledger response arrives.
- The service reads the ledger through the same RPC URL that it simulates through.

These inputs are observations or assumptions:

- The ingestion delay of 394 to 1,268 ms is an observation over 18 ledgers.
- A phone clock with no network drifts at most 500 ppm fast.
- Later weeks keep intervals of at least 5,000 ms and run excesses inside the measured ones.
- The lag between the two RPC nodes and any ingestion delay above 1,268 ms add up to at most 4.95 s.
- No halt, no reset and no clock change occurs while the device is offline. When one occurs, the contract refuses the voucher.

#### Rejected alternatives

- **Zero headroom, the earlier rule.** The 12 hour voucher at the cap can fail at any age from 5.000031 s, as the derivation shows.
- **One ledger of headroom.** At 7,200 s the error terms exceed one ledger once the ingestion delay counts. Nothing then remains for the node lag.
- **A margin of -2 in `LEDGER_ESTIMATE_MARGIN_LEDGERS`.** It protects the cap equally. Every voucher then loses two ledgers, and the offline estimate of the merchant runs behind. That overstates the remaining life that the merchant checks.
- **A lifetime of 8,638 in `LIFETIMES`.** It gives the same deadline. But `DEPLOYED_MAX_TTL_LEDGERS` comes from that entry, and a configuration with another cap gets no headroom.
- **A divisor of 5.103 s, the slowest interval.** Every estimate then runs about 2% behind. That is 14 ledgers after one hour, and the rule still needs a clock bound.
- **`ceil` in place of `floor`.** It adds up to one ledger ahead.
- **No limit, with the contract as the only check.** The payer then learns of the fault at the merchant, after the signature.
- **A limit for each lifetime.** The API takes the age only. One limit is also a number that a person can read on the screen.
- **A larger headroom for a longer limit.** The table below gives the bound for each headroom. It includes `Y` and leaves nothing for the node lag. Each extra ledger shortens the 12 hour voucher by 5 s. A longer limit also gives a halt or a clock change more time, and the rule cannot see either.

| `H` | Runs inside the limit | `X` | Bound on the limit |
|---:|---:|---:|---:|
| 0 | any | 103 ms or more | none above 5.000031 s |
| 1 | up to 2,048 | 177 ms | 7,110 s |
| 2 | up to 4,096 | 229 ms | 17,006 s |
| 4 | up to 8,192 | 347 ms | 36,770 s |
| 8 | up to 16,384 | 576 ms | 76,312 s |

The file holds runs of up to 16,384 ledgers, about 22.8 hours. It cannot support a limit above that length at any headroom.

## Redemption, void and confirmation

The merchant sends the entry as base64 XDR with a recipient to `POST /api/redeem`.
This HTTP representation omits the QR prefix. The service obtains the payment terms from the entry.
The contract address in the entry selects the contract and the asset.
The service refuses a contract that is not on its list with `UnknownContractError`.

For a classic asset and a `G` recipient, the service applies the trustline rule in [Assets](#assets).
It constructs the five-argument call, attaches the entry, simulates with authorization, then submits through a channel account.
The reply names the contract and the asset code.

The library refuses a muxed recipient (`M` or `W`) with `RecipientAddressError` before the simulation.
The contract declares the recipient as a plain `Address`, and the host refuses a muxed address there.
Protocol 30 ([CAP-84](https://github.com/stellar/stellar-protocol/blob/master/core/cap-0084.md)) added the `W` muxed contract address.

The network consumes the authorization nonce on a successful redemption.
The contract stores no state for an individual voucher.
`voucher_id` is an event reference, not a replay key. A fresh valid nonce can authorize another payment with the same identifier.

To void a voucher, submit the same entry with the payer as recipient.
The two transfers return the amount to the payer and consume the nonce.
The fee-payer service still pays a network fee.
A void needs sufficient funds, a valid entry and network access. A copier can win the race before the void succeeds.

A `C` payer needs no trustline, so the trustline rule never stops its void.
A `G` payer receives the amount back through its own USDC trustline.
The issuer can freeze that trustline, because the testnet USDC issuer has `auth_revocable` set.
The service then refuses the void before simulation with `RECIPIENT_TRUSTLINE_NOT_AUTHORIZED`, and the payer cannot void the voucher.
A frozen payer trustline also stops the first transfer of every redemption of that payer, so nobody else can redeem the voucher either.

A successful call emits one `Redeemed` event.
Its topic includes `voucher_id`. Its fields include the payer, recipient, amount and `expire_at`.
The event feed confirms the recipient that actually received the funds.

The listener reads the events of every accepted contract with one filter. Each message names the contract (`contract_id`) and its asset (`asset_code`).
The [security note](security.md) describes the trust limits and tests.

## Payee-presented request

The payee screen asks the service for a signed SEP-7 `pay` request in XLM or USDC.
The request is text. The application draws its UTF-8 bytes as a QR symbol in Byte mode.
The service writes these parameters in this order:

| Parameter | Value |
|---|---|
| `destination` | The account of the payee. |
| `amount` | The amount, with all seven decimal places. |
| `asset_code` | `USDC` for a USDC request. An XLM request leaves it out. |
| `asset_issuer` | The issuer of USDC, `GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5` on testnet. An XLM request leaves it out. |
| `msg` | An optional note for the payer. |
| `network_passphrase` | The passphrase of the network that the service runs on. |
| `origin_domain` | The domain that serves the application. |
| `signature` | The signature of the domain's request signing key. It is always the last parameter. |

SEP-7 reads a request without `asset_code` and `asset_issuer` as a request for XLM.
A classic asset needs both parameters, because any account can issue an asset under the code `USDC`.
The pair of code and issuer selects the voucher configuration, and with it the asset contract that moves the funds.

The service writes no `memo`, `memo_type` or `callback`.
SEP-7 asks a wallet to put the memo on the transaction, and to send the signed transaction to the callback.
The voucher contract moves funds with no memo, and the service submits the transaction itself.
The reader therefore refuses a request with one of these parameters, and the payee screen shows that refusal before the passkey prompt.

[SEP-7](https://github.com/stellar/stellar-protocol/blob/master/ecosystem/sep-0007.md) makes `network_passphrase` optional.
A request without it is for the public network.
The [library builder](../packages/core/src/sep7.ts) therefore refuses to build a request without a network.
The signature covers every parameter before `signature`. A changed or removed network fails verification.

The values use form encoding, which writes a space as `+`.
The testnet passphrase becomes `Test+SDF+Network+%3B+September+2015`.
The [Stellar wallet SDK tests](https://github.com/stellar/typescript-wallet-sdk/blob/main/@stellar/typescript-wallet-sdk/test/sep7.test.ts) expect the same text from that SDK's builder.

The application reads a request in this order:

1. Require the `web+stellar:` scheme. Any other code gets a refusal. A voucher gets its own sentence.
2. Read `network_passphrase`. A request without it is for the public network.
3. Refuse a request for a network other than the network of the application.
4. Fetch the request signing key that the `origin_domain` publishes in its `stellar.toml`.
5. Verify the signature against that key. A signature that fails verification ends the procedure with a refusal.
6. Refuse a request with `memo`, `memo_type` or `callback`. Read the asset. Refuse a code and an issuer that no accepted configuration has. A refusal of a known code names both issuers.
7. Offer a payment when the request names a destination and an amount.
8. Read the balance of the payer in the asset of the request. Refuse a payment above that balance before the passkey prompt.

A request without a domain, or a domain that does not answer, still gets the offer, with a warning.
The asset check and the destination check run before the offer, so a refusal never follows a passkey prompt.
The camera and a pasted request use the same procedure.

Senet controls the text that its service signs and the requests that its own reader accepts.
Senet does not control another wallet. A wallet that ignores `network_passphrase` can build a public network payment from a testnet request.
