# @senet/app

The application. It runs in payer mode and in merchant mode, and it installs
on a phone as a progressive web application.

The application holds no protocol logic. It reads the network and the account
code from the service, it sends a voucher to the service, and it shows what the
service answers. The voucher rules live in the library, and the fee payment
lives in the service.

## What this build holds

- The shell, which installs the service worker and shows the service, the
  accepted assets and the last ledger that the device saw.
- The payer screen, which mints an XLM or a USDC voucher with no network and
  draws its code.
- The merchant screen, which scans a code or takes a pasted voucher, names the
  account that receives the funds, and shows one typed outcome. The offer and
  the button that takes the payment name the amount and the asset that the
  voucher's contract moves. The confirmation names the asset of the event that
  the contract published.
- The payee screen, which makes a payment request. It also reads a request
  from the camera or from pasted text, judges it, and pays it in XLM or USDC.
  It refuses a request with `memo`, `memo_type` or `callback` before the
  passkey prompt, because a voucher payment cannot carry them.

## The accepted contracts

The library holds the list of voucher contracts that this build accepts, as
`TESTNET_CONFIGS`. The list holds one contract for XLM and one for USDC. Every
screen reads a voucher with this list, and the payer screen signs with the
entry for the asset that the payer chooses. No screen takes a contract address
from the service.

The contract inside a code selects the asset. A code for a contract that is not
on the list stops at the scan with `UnknownContractError`. The merchant screen
shows that name and the reason, and it sends no request to the service.

## The passkey account

The account is a smart account of `passkey-kit` 0.20.1. Its code is the wallet
Wasm that `GET /api/config` names as `walletWasmHash`. `src/passkey.ts` holds
every call into the kit.

- Create: the kit registers a passkey and builds the deployment. The service
  submits it and pays the fee. The kit then reads the deployment transaction
  from the network and connects to the account. The device asks for the
  passkey three times.
- Sign in: the kit asks the Mercury passkey index on testnet for the accounts
  that hold the passkey. It checks each one on the network and connects only
  when exactly one passes. This needs a network. `docs/security.md` lists the
  checks.
- Restore: a later visit reads the account from local storage, with no network
  call. The private package `@senet/storage` in `packages/storage` names every
  key of local storage. An account that an earlier version stored under an
  older key runs older wallet code, and the application does not read it.
- Sign: the payer screen gives the kit an explicit expiration ledger, so the
  kit reads no ledger and the signature needs no network.

## The payer screen

The payer chooses one asset with the asset control, `payer-asset`. XLM is the
first choice. The screen then mints with the entry of `TESTNET_CONFIGS` for
that asset:

- the amount field names the asset and takes the largest amount of that
  contract;
- the library refuses a lifetime that is longer than the limit of that
  contract;
- the code, the voucher list and the void name the asset.

The screen shows one balance row for each asset, with the id
`payer-balance-<code>`, for example `payer-balance-usdc`. The rows come from
`GET /api/balance`. A passkey account keeps its balance inside the asset
contract of each asset, so it needs no trustline. A row says `no USDC yet` when
that asset contract holds no balance for the account. The balance read needs a
network, and the mint does not.

Each stored voucher records its amount, the contract that it authorizes and
the code of its asset. A void reads the payload against that one contract, and
it submits the entry to that contract. The device keeps the vouchers under the
key that `@senet/storage` names. An earlier version of the application wrote a
voucher under an older key with another field for the amount, and could omit
the contract. The application does not read such a voucher.

The voucher list shows only the vouchers that the current account signed. The
screen reads the payer from the signed entry of each payload. The device keeps
the vouchers of another account, but the screen offers no void for them.

## The configuration check

At start, the application compares the contracts that `GET /api/config` names
with its own list. The check passes only when all of these hold:

- the service runs on the same network as the list;
- the service names as many contracts as the list holds;
- each contract on the list appears in the reply with the same asset code,
  contract address, token address, largest amount and longest lifetime.

The payer signs against the limits of the build, so a service with other
limits fails the check.

When the check fails, the service fact at the bottom of the screen names the
fault. The payer screen then mints nothing, and the merchant screen takes no
voucher. Both show the reason `CONTRACTS_DISAGREE`. The device keeps the
result, so a payer with no network still obeys the last check.

## The payment request that a payee screen reads

A request reaches one judgement, whether the camera read it or a person pasted
it. The judgement checks the network first. SEP-7 reads a request with no
`network_passphrase` as a request for the public network. The screen refuses
that request, and any request for a network other than its own. It then checks
the signature against the key that the named domain publishes.

A code that is not a payment request gets a refusal in words. A voucher gets
its own sentence, which names the screen that takes vouchers.

A request whose destination is a muxed address, which starts with `M` or `W`,
gets no pay button. The screen states the refusal at the judgement, before a
passkey prompt, because a muxed address cannot receive the funds.

## The outcome that a merchant reads

The service answers one outcome from a fixed list. `src/outcomes.ts` maps each
one to a title, a sentence that says what a person does next, and a colour. An
outcome that this build does not know reads as an unknown outcome, and never as
a blank screen.

The two lists must hold the same names. A new outcome in the service needs a
new sentence here.

The service can also refuse a voucher before it submits, as a 400 code or as
an outcome. The refusal screen shows the typed code and the service's message.
For three codes the screen writes its own sentence, which names the asset:

- `PAYER_INSUFFICIENT_BALANCE`: the payer holds less of the asset than the
  voucher moves. The asset contract refuses the transfer in the simulation,
  and the service submits nothing.
- `RECIPIENT_NO_TRUSTLINE`: the account that receives the funds has no
  trustline for the asset, such as USDC.
- `RECIPIENT_TRUSTLINE_NOT_AUTHORIZED`: the trustline exists, and the issuer
  did not authorize it.

None of these refusals spends the voucher. The payer can add funds, or the
merchant can change the account, and the same code works again.

## Offline

A payer mints a voucher with no network, so the application itself must open
with no network. The service worker holds the shell files and serves them from
the cache. It never holds a service reply, because a stale balance or a stale
ledger is worse than no answer at all.

## Build

```
npm run build --workspace @senet/app
```

The build writes `dist`, and the web server publishes that directory. It names
four files, and the cache rules in the web server configuration depend on the
names: `index.html`, `app.js`, `app.css` and `sw.js`.

`npm test --workspace @senet/app` runs the type checker and then the build.

## The scanner, and what proves it

Two screens read a code with the camera. The merchant screen reads a voucher,
and the payee screen reads a payment request. One scan button serves each
screen, and both buttons share one implementation in `src/camera.ts`. It closes
the camera when a person stops it, when a code reads, and when a person leaves
the screen.

The decoder is the C++ ZXing library, through its WebAssembly build. The bundle
carries that build inside itself, because the library fetches it over the
network by default, and a merchant may have none. The scanner asks the camera
for a large frame, and it reads the middle square of that frame.

`deploy/scan-check.mjs` is what proves this. It gives Chrome a video file that
holds a symbol, and it drives the deployed page as a person does. A result
means the whole path works: the camera, the frame, the square and the decoder.
After every result, the check asks whether the camera closed. It runs these
cases:

- `merchant`: a symbol of the size that a real voucher takes, at a stated
  number of pixels for each module. The symbol carries bytes that no payer
  signed, so the merchant screen refuses it. The refusal is the proof that the
  bytes arrived.
- `release`: a camera that shows no symbol. Each screen must close its camera
  when a person leaves the screen or presses stop.
- `request`: a request that the deployed service signed. The payee screen must
  judge it signed and offer to pay it.
- `no-network` and `public-network`: the same request with its network removed
  or replaced. The payee screen must refuse both, before it checks the
  signature.
- `voucher`: a signed voucher. The payee screen must refuse it as a voucher.
- `pay`: two browsers with a passkey each. One makes a request on the payee
  screen, and the check copies the code that the page draws into the video
  file. The other scans that code, pays it, and must show `Paid` with a link to
  the transaction. The check then asks the network for that transaction, and
  it reads the balance of the account that made the request. This case spends
  testnet funds, and it runs only when a person names it.

That check runs against one browser on one machine. It says nothing about any
lens. What is known about phones is smaller: one person read one real voucher
from one phone to another, and it read quickly. Nobody measured how far apart
the two phones may be. Nobody measured which lens a phone opens, or what a
greater distance costs.
