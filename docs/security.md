# Senet security note

Senet is a testnet application for XLM and testnet USDC. It has no external security audit and no mainnet deployment.
The [protocol note](protocol.md) specifies the voucher and its signed fields.

The payer trusts the application that requests a passkey signature.
The merchant trusts the service to submit the requested recipient and report the result correctly.
The signature does not bind the recipient. A dishonest service can redeem a valid voucher to another address.
The event feed reports the recipient that the contract records. It cannot reverse a redirected payment.

## Threats, controls and tests

The table names executable tests. A test demonstrates its stated case, not protection against every possible attack.
The Rust tests below reside in [the contract suite](../contracts/senet-voucher/src/test.rs).

| Threat | Control and remaining limit | Test |
|---|---|---|
| A person copies a voucher. | The amount cap limits one voucher to 100 XLM on the XLM contract, and to 100 USDC on the USDC contract. The deadline limits its life. A successful void consumes its nonce. A copier can still redeem first. | `real_signature_redeems_to_a_late_bound_recipient` demonstrates the bearer property. `amount_over_cap_is_rejected` checks the cap. `void_with_a_real_signature_consumes_the_nonce` checks the void. |
| A submitter uses the same signed entry twice. | The host refuses a consumed nonce. The contract stores no individual voucher state. A new signature with a fresh nonce can reuse an identifier. | `same_signed_entry_cannot_be_used_twice`; `the_same_voucher_id_pays_again_under_a_fresh_nonce`. |
| A fee payer alters the transaction. | The signature fixes the payer, amount, identifier, deadline and call tree. It deliberately leaves the recipient free. The merchant must trust the fee payer for the destination. | `signed_amount_cannot_be_changed_by_the_submitter`; `submitter_cannot_change_expire_at`; `submitter_cannot_change_the_voucher_id`; `submitter_cannot_change_the_payer`. `real_signature_redeems_to_a_late_bound_recipient` demonstrates the recipient limit. |
| A merchant names a muxed recipient (`M`, or the protocol 30 `W`). | The contract takes a plain `Address`, and the host refuses a muxed one. The library refuses it first with `RecipientAddressError`, on the redeem path and on the SEP-7 payment path, before any network request. | [Voucher tests](../packages/core/test/voucher.test.ts): `redeem refuses a recipient that cannot hold a balance, and names its kind`. [Route tests](../server/test/routes.test.ts): `the service names a muxed recipient RecipientAddressError`; `the service names a muxed payment destination RecipientAddressError`. |
| A person forges a payee-presented code. | The application checks the URI signature against the key from the named domain's HTTPS `stellar.toml`. A valid signature authenticates that domain, not the merchant's honesty. Unsigned or unreachable requests remain unverified. | [SEP-7 tests](../packages/core/test/sep7.test.ts): `a changed request no longer verifies`; `another key no longer verifies`; `verification names each failure separately`. These test the signature logic, not a hostile domain or browser. |
| A wallet reads a testnet request as a public network request. | Every request that the service signs carries `network_passphrase`, and the signature covers it. The library refuses to build a request without a network. The application refuses a request for another network. It reads a request without a network as public, as SEP-7 defines. Senet does not control how another wallet reads the field. A wallet that ignores the field can send real funds on the public network to an address that nobody can spend from. Observation: on 2026-10-04, LOBSTR scanned a request that named the test network. LOBSTR showed the native asset contract of the public network, and then it reported a failed transaction. | [SEP-7 tests](../packages/core/test/sep7.test.ts): `the builder refuses a request that names no network`; `a request with no network is for the public network`; `the signature covers the network`. [Payee route tests](../server/test/payee.test.ts): `the request names the network that the service runs on`. The `no-network` and `public-network` cases of [the scan check](../deploy/scan-check.mjs) feed both faults to the deployed payee screen. No test exercises another wallet. The LOBSTR observation is one manual scan by one person. It is not a test, and it says nothing about other wallets. |
| An offline phone signs a voucher from a stale ledger estimate, after an old reading or with a wrong clock. | The contract rejects past deadlines and remaining life above its cap. The merchant requires six remaining ledgers. An estimate can err in either direction. The library refuses a ledger reading older than `OFFLINE_STALENESS_LIMIT_SECONDS`, 7,200 s, or with a negative age, with `StaleLedgerError`. An offline deadline at the cap stays `OFFLINE_CAP_HEADROOM_LEDGERS`, two ledgers, below the cap, and a configuration with no room for that raises `ExpiryWindowError`. The payer screen shows the age of the reading, and it stops a stale mint before the passkey prompt. The limit rests on an assumed fast clock drift of 500 ppm and an observed RPC ingestion delay of up to 1,268 ms. The [staleness rule](protocol.md#the-staleness-rule) derives the limit from both. | [Contract tests](../contracts/senet-voucher/src/test.rs): `expire_at_in_the_past_is_rejected`; `expire_at_one_past_the_cap_is_rejected`; `expire_at_equal_to_current_ledger_is_still_valid`. [Ledger tests](../packages/core/test/ledger.test.ts): `an offline deadline is the estimate plus the lifetime`; `a voucher at the limit passes and a shorter one does not`; `a reading at the staleness limit passes`; `a reading one second past the limit raises StaleLedgerError`; `an offline deadline from a stale reading raises StaleLedgerError`; `a reading newer than the device clock raises StaleLedgerError`; `an age that is not a finite number raises StaleLedgerError`; `an offline deadline at the cap keeps the headroom below the cap`; `a configuration with a cap at or below the headroom raises ExpiryWindowError`; `up to the limit, the estimate runs at most the headroom ahead`. These check arithmetic and boundaries against a modelled worst case, not a real device clock. [The offline check](../server/tools/offline-check.ts) takes the network away in Chrome and mints from a reading 7,260 s old. Its [record](../scripts/out/app-check-runs/offline/offline-check-usdc.json) shows `StaleLedgerError`, no passkey prompt and no request. |
| An offline voucher asks for more than the payer holds. | A voucher reserves no funds, and an offline phone cannot read the current balance. The payer screen shows the last known balance with the time of its read. It does not refuse a larger amount. At redemption, the merchant's enforcing simulation fails in the asset contract with error 10. The service names that failure `PAYER_INSUFFICIENT_BALANCE` at the stage `simulate`. It submits nothing, so the attempt costs no network fee and has no transaction hash. The service does not try the request again. The merchant screen names the reason and the asset. The voucher stays unspent, so a copy can still redeem before its deadline after the payer adds funds. | [Outcome tests](../server/test/outcomes.test.ts): `a short payer balance names the contract that refused first`; `a refusal from any accepted token is a short balance, wherever that token sits in the list`; `the balance error of the token is a short payer balance`; `a short USDC balance of a passkey payer is PAYER_INSUFFICIENT_BALANCE (balance is not sufficient to spend)`; `a short USDC balance of a passkey payer is PAYER_INSUFFICIENT_BALANCE (zero balance is not sufficient to spend)`; `the message names a short USDC balance when no event arrives (balance is not sufficient to spend)`. The suite generates the last three tests for XLM too. These tests classify recorded and constructed failures. [Fee-payer tests](../server/test/feepayer.test.ts): `a spent voucher is never tried again` includes this outcome. [The application check](../server/tools/app-check.ts) with `--short-balance` offers a USDC voucher above the balance in Chrome. Its [record](../scripts/out/app-check-runs/usdc-app/app-check-short-balance-usdc.json) shows `PAYER_INSUFFICIENT_BALANCE` at `simulate`, with no hash. That check mints online. The merchant path does not depend on how the payer made the voucher. |
| A hostile symbol reaches the decoder and XDR reader. | `zxing-wasm` 3.1.3 uses WebAssembly, with its bytes inside the application bundle. The reader checks the prefix, XDR, credential arm, root call and equal deadlines. It does not verify the signature. The payee screen gives the decoded text to the SEP-7 parser only when the text starts with `web+stellar:`. | [Hostile-input tests](../packages/core/test/hostile.test.ts): `the reader refuses correct framing around something else`; `the reader refuses an entry with legacy credentials`; `the reader refuses or reads whole a voucher with mutated bytes`. These start with bytes, not malformed images. They permit structurally valid mutations to decode. |
| A caller sends hostile HTTP input. | The service checks JSON shape, required fields and entry XDR. It runs `readVoucher` before network work. HTTP is a separate input boundary from the camera. | [Route tests](../server/test/routes.test.ts): `the service refuses a body that is a JSON array`; `the service refuses an entry that is not base64 XDR`; `the service names deadlines that disagree DeadlineMismatchError`. |
| A person presents a code for a contract that is not on the list. Such a contract can move another asset, or nothing, under the name of Senet. | The contract address inside the signed entry selects the asset. The library accepts only the listed contracts, and it refuses any other with `UnknownContractError` before any network request. The service applies the same list on `POST /api/redeem` and answers 400 with that code, before it simulates. A listed contract still trusts the token contract that its initializer named. | [Payload tests](../packages/core/test/payload.test.ts): `a code for a contract that is not on the list raises UnknownContractError`. [Configuration tests](../packages/core/test/config.test.ts): `the list refuses a contract that it does not hold, and names the list`. [Route tests](../server/test/routes.test.ts): `the service names an entry for a contract that it does not accept UnknownContractError`. |
| A merchant names a classic recipient (`G`) that holds no authorized USDC trustline. The simulation then fails, and the refusal does not say why. | For a classic asset and a `G` recipient, the service reads the trustline from Horizon before it simulates. No trustline gives 400 `RECIPIENT_NO_TRUSTLINE`. A trustline that the issuer did not authorize gives 400 `RECIPIENT_TRUSTLINE_NOT_AUTHORIZED`. `POST /api/pay` applies the same rule. XLM and a contract recipient (`C`) need no trustline, so the rule does not apply to them. When Horizon does not answer, the check refuses nothing and the simulation judges the transfer. A missing trustline in the simulation gives the outcome `RECIPIENT_NO_TRUSTLINE` at the stage `simulate`. A trustline without authorization stays `UNKNOWN` there, because the token contract raises the same error for the payer and for the recipient and names neither. In both cases the service submits nothing, so it pays no fee for a failed transfer. The issuer can still revoke a trustline between the check and the submission. | [Trustline tests](../server/test/trustline.test.ts): `the check refuses a G recipient with no USDC trustline as RECIPIENT_NO_TRUSTLINE`; `the check refuses a trustline without the issuer authorization, with its own code`; `a contract recipient skips the check and the read`; `the native asset skips the check and the read`; `a reader that fails refuses nothing, and the simulation judges the transfer`. [Outcome tests](../server/test/outcomes.test.ts): `a missing trustline of the recipient is RECIPIENT_NO_TRUSTLINE`; `a missing trustline of the payer is not a refusal of the recipient`; `a deauthorized balance stays UNKNOWN, because its event names neither side`; `the reader takes the account out of the data of a trustline error event`. [Route tests](../server/test/routes.test.ts): `a signed USDC voucher passes every check before the network, up to the trustline`; `the payment route refuses USDC to an account with no trustline, before the network`. The USDC evidence run checks the same trustlines before its first submission. |
| A caller drains fee-payer funds through requests. | The service compares the whole assembled fee with a ceiling before it signs. Request budgets limit bursts per client address. The deploy route pays only for a deployment of the current wallet code. These controls do not impose a global spend budget. | [Fee-payer tests](../server/test/feepayer.test.ts): `every ceiling covers its measured request at the highest rent rate, below the channel floor`; `a key never spends what a passkey account or a deployment may spend`. These compare constants. `the deploy route pays only for a deployment of the wallet code`. [Route tests](../server/test/routes.test.ts): `the budget on a paying route refuses a burst`; `the deploy route refuses the wallet code that accounts ran before, before the network`. |
| A caller fabricates a payment confirmation. | The service reads the referenced event from RPC and uses the event's fields. It does not accept payment terms from the webhook caller. The RPC and service remain trusted. | [Redemption tests](../server/test/redemptions.test.ts): `the chain decides what a redemption says, and not the caller`; `a pointer to an event that the chain does not hold gives nothing`. |

## Decoder scope

The credential check also prevents access to the wrong XDR union arm.
Without that check, a legacy entry can cause an untyped exception at `addressV2()`.
The hostile-input suite checks typed refusals and 400 seeded byte mutations.
Some mutations still decode because the suite does not check signatures.

No test in that suite feeds malformed images into the WebAssembly decoder.
The [application build](../app/build.mjs) embeds the decoder bytes and checks that the bundle contains them.
The [decoder setup](../app/src/qr.ts) supplies those bytes directly.
This removes the decoder's need to fetch its WebAssembly at runtime.

The [WebAssembly security model](https://webassembly.org/docs/security/) describes module isolation.
That isolation is a platform property, not an audit of this decoder.
The project did not audit the imports that its JavaScript support code exposes.
Isolation does not prevent the decoder from returning wrong bytes or consuming excessive resources.
The format checks do not prove that an arbitrary wrong output lacks a valid structure.
Enforcing simulation and execution on chain check the payer's authorization after decode.

## Passkey accounts

The application uses `passkey-kit` 0.20.1.
A new account runs the wallet code `97ce047884106b1c6c3bb40b8973cc48db1c4dad95c9e20462bf2c701daa764e`.
The [passkey-kit deployment manifest](https://github.com/stellar/passkey-kit/blob/v0.20.1/docs/deployments-2026-09-01.md) names this code.

An account comes into existence in these steps:

1. The authenticator registers a passkey.
2. The passkey signs a GENESIS proof. The proof commits to the network, the account address, the purpose and the complete first signer.
3. The kit builds the deployment. The shared deployer key of the kit signs the authorization of the deployment. That key is public, and it controls no account.
4. The service submits the deployment through a channel account and pays the fee. It names the address that the deployment creates.
5. The wallet constructor verifies the proof. It refuses a passkey signer that has no proof.
6. The kit reads the deployment transaction from the network. It checks that the transaction succeeded and that it created the address from the accepted code.
7. The kit connects to the account, as it does on sign-in. This step asks the authenticator for one more assertion.

A person therefore confirms the passkey three times when they create an account.

A device with no stored account finds its account through sign-in.
The kit asks the authenticator for a passkey.
It then asks the [Mercury passkey index](https://docs.mercurydata.app/smart-wallet-indexers/introduction-1) for every account that holds that passkey.
On testnet the kit uses `https://testnet.mercurydata.app/rest/passkey-indexer`, which needs no key. Senet runs no index of its own.

The kit does not trust the index.
It refuses an answer that is not complete, and an answer that the index built before the latest ledger.
For each account in the answer, the kit checks these on the network:

- The account runs none of the pre-1.0 wallet codes that the kit lists.
- The transaction that created the account succeeded, and it created the account from the accepted code.
- The account runs the accepted code now.
- The passkey is a live signer of the account, and it has not expired.
- The account holds a proof that the passkey signed for that address on this network.
- The assertion that the authenticator just returned verifies against the public key of that signer.

The kit connects only when exactly one account passes every check.
It does not derive an account address from the passkey.
It reads a creation transaction from Stellar RPC. When RPC no longer holds that transaction, it reads it from `https://horizon-testnet.stellar.org`.
The kit requires the User Present flag. It does not require User Verification.

After a verified creation or sign-in, the application stores the account address and the passkey identifier on the device.
A later visit attaches that record to the kit with no network call, and it does not check the account again.

The payer signs a voucher with no network.
The application gives the kit the expiration ledger that the library computed.
In `passkey-kit` 0.20.1 the kit reads the latest ledger only when the caller gives no expiration and the entry carries none (`dist/kit/tx-ops.js`, `signAuthEntry`).
The other steps of that signature hash the entry, ask the local authenticator, and encode the result.

### Accounts from before `passkey-kit` 0.20.1

Senet created its earlier accounts with `passkey-kit` 0.16.5 and the wallet code `502ea4e7bdb3ea99880941f1d35ceb67fb598692c0bb40f842ef9c9f17d58b58`.
In that version, sign-in on a device with no stored account derived the account address from the passkey identifier.
It accepted any contract at that address that ran the accepted code and held a signer under that identifier.
It did not compare the public key of that signer.

Another party could therefore deploy a wallet with its own key at that address, when no wallet of the person existed there.
A failed deployment or a testnet reset gives that condition. Sign-in then connected to the wallet of the other party.

Version 0.17.0 of the kit replaced that discovery step with the checks above, and it introduced the current wallet code.
Senet moved to 0.20.1 for that reason.
The earlier accounts keep their code.
Senet offers no upgrade for them, and it no longer accepts them:

- The application does not read an account record that an earlier version stored.
- Sign-in refuses them, because the code that created them is not the accepted code.
- The service gives them the fee ceiling of a key, because they do not run the current wallet code.
- The deploy route refuses a deployment of their code.

The voucher contract does not check the code of a payer. An entry that such an account signed can therefore still redeem.
Their funds stay on chain, under the passkey that created them.

## Remaining limits

1. A code is a bearer instrument. A copier can redeem a copy taken inside its lifetime. The cap and void limit this risk but do not remove it.
2. Consistency between the two expiration values is the client's responsibility. The contract cannot see the signature expiration ledger.
3. A lifetime above the cap is caught in simulation and leaves no on-chain record through the normal service path.
4. A cap that the admin lowers can strand vouchers already in circulation for up to twelve hours.
5. The SDK preserves authorization entries that the caller supplies. The project verifies this behavior from source, not published documentation, so the project pins the SDK version.
6. The offline flow has one target platform: iOS on an iPhone, with a passkey that the phone created. The project tested it on an iPhone in airplane mode, with a USDC voucher that a second phone redeemed: [1a0b52fe…](../scripts/out/cited/video-usdc-redemption.json). Senet does not test Android devices.
7. The automated USDC passkey records come from Chrome with a virtual authenticator, on a local origin (`http://localhost`). A virtual authenticator signs a smaller assertion than a phone. The phone records of the current wallet code are the four transactions of the demonstration, in `scripts/out/cited/` under names that start with `video-`. One phone session does not show the behavior of every phone, camera or clock.
8. The project did not test passkeys synchronized from another device.
9. The staleness limit rests on an assumed fast clock drift of 500 ppm. It also rests on an ingestion delay of up to 1,268 ms, which one poll over 18 ledgers observed. The close times cover one week. A later week, a network halt or a clock change by the person can exceed these figures. A 12 hour voucher can then fail with `TtlTooLong`, and no funds move.
10. A voucher reserves no funds. An offline payer can sign a voucher above the real balance. The merchant learns of the shortfall only at the simulation.
11. A payment request names its network, and Senet cannot make another wallet obey that field. LOBSTR did not obey it in one scan on 2026-10-04.
12. Rent depends on the total state size of testnet, which Senet does not control.
13. The testnet USDC issuer `GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5` has `auth_revocable` set, as Horizon showed on 2026-12-02. The issuer can therefore freeze the trustline of any holder, payer or recipient. A frozen trustline of a `G` payer stops every redemption and every void of that payer's USDC vouchers. Senet cannot prevent that.
14. Sign-in on a new device needs the Mercury passkey index. When the index does not answer, or does not reach the latest ledger, sign-in fails. The account and its funds stay on chain.
15. The shared deployer key is public. Another party can deploy a wallet at the address of a new passkey first. The deployment of that passkey then fails. That party gets no control of an account that the kit accepts.
16. Senet no longer accepts the accounts that it created with `passkey-kit` 0.16.5. Their funds stay on chain under their passkeys, and Senet offers no upgrade.

The third limit describes the service path. A caller that bypasses simulation can submit a failing transaction and pay its fee.
The fourth limit uses the application's approximate twelve-hour maximum. Actual expiry depends on ledger progress.

A lower amount cap can prevent both redemption and void for the rest of a voucher's life.
A lower lifetime cap can prevent redemption until the remaining life fits that cap.
`a_lower_cap_strands_a_voucher_already_in_circulation` checks both refusals.

The SDK pin is exactly `@stellar/stellar-sdk` `16.4.1`.
In [the pinned assembly source](https://github.com/stellar/js-stellar-sdk/blob/v16.4.1/src/rpc/transaction.ts), a nonempty `existingAuth` replaces the authorization entries from simulation.
The service uses that path after simulation with authorization checks.
The pin is the source-based compatibility control. The version guard alone accepts a wider range within major version 16.

## Fee-payer spend bound

The service bids 10,000 stroops for inclusion and obtains the resource fee from simulation.
The assembled transaction fee is the whole declared fee: the inclusion bid plus that resource fee.
The service refuses a request above the ceiling of its kind before it signs or submits:

| Request | Ceiling in stroops | Ceiling in XLM |
|---|---:|---:|
| A redemption or a SEP-7 payment that a key authorizes | 1,400,000 | 0.14 |
| A redemption, a void or a SEP-7 payment that a passkey wallet authorizes | 37,000,000 | 3.7 |
| An account deployment | 42,000,000 | 4.2 |

These are per-transaction ceilings, not an aggregate guarantee.

The passkey ceiling applies only to a payer that runs the passkey wallet code, which the service reads from the network.
Any other contract runs code that its owner chose, so it gets the ceiling of a key.
The deploy route accepts only a deployment of the current passkey wallet code. It refuses any other host function, and a deployment of older wallet code, before it simulates.

Each ceiling starts from the most that a legitimate request of its kind cost on the day of a measurement.
It scales that cost to the highest rent rate below the target state size, and it adds 10 percent.
The rent rate grows with the live state size of testnet.
On 4 October 2026 it was 5,403 stroops per KB. On 1 December 2026 it was 2,068 at 20:09 UTC, and 2,069 at 21:11 UTC.
The network setting `rentFee1KbSorobanStateSizeHigh` is 10,000.

The channel floor is 60,000,000 stroops.
It holds the largest ceiling, 42,000,000, plus the minimum balance of a channel account, 10,000,000.
So a channel at the floor can pay a whole ceiling and keep its minimum balance.

The deployment ceiling comes from two deployments of the current wallet code on 1 December 2026, at 2,069 stroops per KB.
The larger one declared 7,848,121 stroops, and the other declared 7,204,493.
Scaled to 10,000 stroops per KB and with 10 percent added, the larger one gives about 41,725,148 stroops.
The service rounds that up to 42,000,000.
The three new wallet entries of a deployment hold 1,204 bytes.
`deploy/verify.mjs` simulates a deployment with a valid GENESIS proof, and it prints the fee and the rent rate.

The ceiling of a key request is the larger of two derivations:

- From XLM: the most expensive XLM request with a key on 4 October 2026 gives 1,287,970 stroops.
- From USDC: the first USDC redemption on the contract declared 254,650 stroops on 1 December 2026, at 2,068 stroops per KB. Scaled to 10,000 stroops per KB and with 10 percent added, that gives about 1,354,522 stroops. A simulated redemption to a contract recipient with no USDC balance declared 253,512 stroops, which gives about 1,348,468.

The service rounds the larger value up to 1,400,000 stroops.
The USDC cases cost more, because each one creates a new USDC balance entry and pays rent for it.
`deploy/verify.mjs` simulates an ed25519 redemption on each voucher contract against the same ceiling.

The passkey ceiling covers a wallet that sat idle for as long as the network keeps it.
Such a wallet extends its own instance, its signer and the proof record of that signer to the maximum TTL in its next request.
A lower ceiling would refuse that request. The extension would then stay undone, and every later request of that wallet would fail the same way.
The ceiling covers one account's own entries. It never covers the shared wallet code.

The passkey ceiling is the sum of three parts, at 10,000 stroops per KB:

- The three wallet entries hold 1,204 bytes. Their extension to the maximum TTL of 3,110,399 ledgers costs about 30,099,990 stroops. The rent formula divides by the network setting `persistentRentRateDenominator`, which is 1,215.
- Up to three asset balances extend to 30 days. Each one cost 587,890 stroops at 5,403 stroops per KB, which is 1,088,081 at 10,000.
- A passkey USDC redemption declared 31,415 stroops on 1 December 2026, at 2,069 stroops per KB. That is 151,837 at 10,000.

The sum is 33,516,070 stroops. With 10 percent added it is about 36,867,677, and the service rounds that up to 37,000,000.
The earlier wallet code stored no proof record, so its figures do not apply to the current code.

No ceiling covers an extension of shared contract code. Each such extension costs more than 100 million stroops.
A timer extends the instance of each voucher contract, the shared voucher code and the shared wallet code before a user request has to.
The XLM contract and the USDC contract run the same Wasm, so they share one voucher code entry.
`deploy/verify.mjs` fails when the timer falls behind.
It also fails when a simulated deployment, or an ed25519 redemption on either voucher contract, passes 75 percent of its ceiling.

The service allows 12 requests per client address in each 60-second window on routes that can spend fees.
The process holds these counters in memory. A restart clears them, and callers with multiple addresses can obtain separate budgets.
This service has no user authentication or global daily spend cap.

The operator supplies funded testnet channel keys through the service configuration.
The deployment keeps these testnet secrets in an environment file on the host.
This key custody model is not a mainnet secret management system.

An enforcing simulation failure costs no network fee and has no transaction hash.
A transaction that reaches the ledger can still fail and charge the submitter.
The service does not retry a timeout during the result poll because the transaction may still apply.
`a timeout at the poll stage is never tried again` checks that policy in the fee-payer suite.

The [fee-payer implementation](../server/src/feepayer.ts) enforces the fee comparison.
The [constants](../server/src/constants.ts) and [request budget](../server/src/http/budget.ts) define the limits.

## Measured redemption fees

The [fee analysis](../scripts/out/fee-check/redemption-fees.json) records three passkey redemptions and one ed25519 reference from the archive.
All values below are stroops. The declared fee includes both the inclusion bid and the resource fee.

| Transaction archive | UTC date | Declared fee | Charged fee | Rent within charged fee |
|---|---|---:|---:|---:|
| [Passkey 1](../scripts/out/evidence/passkey-redeem-1.json) | 2026-09-01 | 160,781 | 126,033 | 98,438 |
| [Passkey 2](../scripts/out/evidence/passkey-redeem-2.json) | 2026-09-01 | 50,543 | 30,176 | 2,563 |
| [Passkey 3](../scripts/out/evidence/passkey-redeem-3.json) | 2026-09-01 | 50,543 | 30,176 | 2,563 |
| [Ed25519 reference](../scripts/out/evidence/1a-success.json) | 2026-09-04 | 237,742 | 27,364 | 2,564 |

The first passkey charge exceeds the second by 95,857 stroops.
Its rent component is 95,875 stroops higher, and its nonrefundable resource component is 18 stroops lower.
The metadata identifies total rent. It does not identify which storage entry caused that rent.
These transactions use different state, and the ed25519 reference uses a different voucher deployment.
They do not establish a universal passkey fee or a cost ratio between signature schemes.

The ed25519 reference bids 200,000 stroops for inclusion. Each passkey sample bids 10,000 stroops.
Each transaction pays 100 stroops for inclusion.
With the service's 10,000-stroop inclusion bid, the archived resource fees yield these whole declared fees:

- Passkey 1: 160,781 stroops.
- Passkey 2 and passkey 3: 50,543 stroops each.
- Ed25519 reference: 47,742 stroops.

Each of the four fits the current ceiling of its payer kind.
All four leave 9,900 stroops between the service inclusion bid and the recorded inclusion charge.
The remaining space below the whole fee ceiling differs between samples.
The comparison uses archived resource fees. It does not predict a current simulation or require a fee constant change.

Run `node scripts/analyze-fees.mjs --check` on the remote host to verify the recorded analysis against the archived XDR.

The figures above come from September 2026, before the rent rate reached the level of October.
The requests below ran on 4 October 2026, at 5,403 stroops per KB:

| Request | Transaction | Declared fee | Charged fee |
|---|---|---:|---:|
| Ed25519 redemption, lifetime 12 hours | `eda0746a2d3d8d750a8102ab457fac0103f4a732d10c3499037cbf69765e6d1b` | 49,334 | 28,746 |
| Passkey redemption to a merchant | `6b0aa630867be399ab0c0593972f2480cc7b5abc7d4b4b7011d8363336f752e0` | 52,035 | 31,650 |
| Passkey void | `229d80dd475cd09d9e9d0ac5bcd18f3859b69518f1b48c7ffa1c31a548b7bf35` | 47,546 | 27,166 |
| SEP-7 payment from a passkey account | `296372a17f604d3d1d579632007cea0005db7be9a9ddff5006f68f2c97a4f3cf` | 45,411 | 25,363 |
| Passkey account deployment | `31cfc855d19c813f4f63650863aae2233eb3bfe83e6f6988248b492f13b6238f` | 6,640,610 | 5,759,935 |

The ed25519 row ran through the evidence script, which bids 200,000 stroops for inclusion. Its declared fee here is its resource fee plus the service bid of 10,000, as in the table above.
The other rows ran through a copy of the service with raised ceilings, against the live network.
The passkey requests ran in Chrome with a virtual authenticator, which signs a smaller assertion than a phone.

Every passkey row in this section ran on accounts with the earlier wallet code, before Senet moved to `passkey-kit` 0.20.1. The rows record those transactions. They do not measure the current wallet code.

The USDC requests below ran on 1 December 2026, on protocol 30, at 2,068 stroops per KB.
Both ran through the evidence script with an ed25519 payer and a `G` recipient that holds a USDC trustline.

| Request | Transaction archive | Declared fee | Charged fee | Rent within charged fee |
|---|---|---:|---:|---:|
| First USDC redemption on the contract | [usdc-1a-success](../scripts/out/usdc-evidence/usdc-1a-success.json) | 254,650 | 210,324 | 195,601 |
| USDC void | [usdc-8-void-success](../scripts/out/usdc-evidence/usdc-8-void-success.json) | 28,027 | 12,843 | 1,317 |

The declared fee is the resource fee plus the service bid of 10,000.
The first redemption pays rent for a new entry: the USDC balance of the voucher contract, which the funds pass through.
Later redemptions find that entry in place, as the void shows.
Both fit the ceiling of 1,400,000 for a key payer.
A `C` recipient with no USDC balance has a simulation only, and the ceiling derivation above covers it.
The passkey requests below ran on 1 December 2026, on the current wallet code, at 2,069 stroops per KB:

| Request | Transaction | Declared fee | Charged fee |
|---|---|---:|---:|
| Passkey XLM redemption | `998f3aa11f902a505ffa2441eaa2bb58a87c2c2dab14f09887c682b21f37857b` | 31,015 | 15,875 |
| Passkey USDC redemption | `a78d10653cf8619a07a7ec032d1b1712f805286287c26c258cbc23720ffbcec2` | 31,415 | 16,234 |
| Passkey account deployment | `b545f14277c362881cf47ad86503418386d7976d5ab527ce43870a264bbf01d2` | 7,848,121 | 6,813,571 |
| Passkey account deployment | `a3f10a0efc116fe3063780cb47ca9b27a55f4ca667465401ead01354308b9ed3` | 7,204,493 | 6,253,819 |

The passkey requests ran through the application with the current wallet code. Each declared fee includes the service bid of 10,000.

## Evidence limits

Contract tests exercise real ed25519 signatures for the signature and nonce cases named above.
They do not establish passkey behavior on every device or browser.
The signature tests for SEP-7 do not prove that a person recognizes a deceptive domain.

The ledger tests check the staleness rule against a modelled worst case, not against a real device clock.
The divisor `5.000031` does not imply that the estimate can only run ahead.
The bound on its error rests on an assumed fast clock drift of 500 ppm.
It also rests on an observed RPC ingestion delay of up to 1,268 ms.
The [staleness rule](protocol.md#the-staleness-rule) states both.

The [evidence guide](../README.md#the-evidence-archive) describes the archived transactions and their reproduction.
Testnet can reset, so a public transaction link is not a permanent record.
