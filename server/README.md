# @senet/server

The fee-payer. It holds the channel keys, verifies and simulates a submitted
authorization entry, pays the network fee, and returns one typed outcome.

The payer signs an entry that names no recipient. This service chooses the
recipient, builds the transaction, simulates it in enforcing mode, signs as the
source account and submits it.

## Channel accounts

Stellar raises the sequence number of the source account by one for each
transaction, so one account serves one transaction per ledger. Each channel
account is one independent sequence pool, and the pool size sets the
throughput.

Two rules hold the pool together:

- One caller holds one channel. `ChannelPool` enforces this inside a process.
  Two processes must never share a channel key. Each process keeps its own copy
  of the sequence number, so the second transaction fails.
- A full pool refuses new work with the outcome `NO_CHANNEL_FREE`. The service
  does not queue. A caller that waits cannot tell a slow network from a full
  pool, and a refusal says which one it is.

Each channel locks 1 XLM of base reserve, plus the fee bid of one transaction
in flight. Concurrency therefore costs about 1.005 XLM per unit of parallel
throughput.

## Outcomes

Every redeem returns exactly one outcome. A caller branches on the value and
never on the text beside it.

| Outcome | What it means |
|---|---|
| `SUCCESS` | the transaction applied |
| `NONCE_CONSUMED` | the voucher was already spent, and nothing repairs it |
| `AUTH_EXPIRED` | the signature passed its deadline, and a new signature repairs it |
| `BAD_SIGNATURE` | the signature does not match the payer |
| `PAYER_INSUFFICIENT_BALANCE` | the token contract refused with its balance error, because the payer holds less than the voucher moves. The simulation finds it, so the service submits nothing |
| `RECIPIENT_NO_TRUSTLINE` | the token contract refused, because the recipient holds no trustline for the asset |
| `CONTRACT_REJECTED` | a contract other than a token refused, and the code comes with the outcome |
| `APPLY_FAILED` | the ledger refused the transaction |
| `BAD_SEQUENCE` | the sequence number was wrong, and the service tries again |
| `FEE_PAYER_UNDERFUNDED` | every channel fell under the floor |
| `NO_CHANNEL_FREE` | every channel is in use |
| `FEE_ABOVE_CEILING` | simulation asked for more than the service pays |
| `TIMEOUT` | the transaction reached no ledger inside the poll window |
| `UNKNOWN` | nothing above matched, which includes a token refusal that names no side |

The primary signal is the typed error value that the host puts in a diagnostic
event, and not the English message. Two ordering rules make that reading
correct:

- **The last error names the failure.** The host escalates an error outwards,
  so the outermost entry comes last. A signature from the wrong key raises a
  contract error inside the account contract first, and an authorization error
  outside it. A reader that takes the first entry calls that a contract
  rejection, which is wrong.
- **The first error names the contract that refused.** A contract error code
  means nothing on its own. The number belongs to whichever contract produced
  it, and the voucher contract re-raises the code that the token contract
  produced.

The message text is a fallback for the stages that carry no events, such as a
rejection at submission. A failure that nothing matches becomes `UNKNOWN`, and
never a guess. A protocol release can add a code that the classifier does not
know. A rise in `UNKNOWN` is therefore the signal to read the diagnostic
events.

## The check at start

The service accepts two voucher contracts, one for XLM and one for USDC. Both
run the same code, and each stores its own limits. The service reads the stored
limits of each contract once, before it serves any request. It compares the
amount cap and the lifetime ceiling of each contract with the configuration of
that contract. The numbers must agree.

The library refuses a lifetime above its own ceiling before the payer signs.
That check is worth nothing when the deployed contract holds a different
number, and contract code cannot tell the library which number it holds. One
read at start turns a mismatch that nobody would see into a refusal to start.

The service also refuses to start when the contract does not answer. A contract
that the service cannot read is a contract that it cannot serve.

Two contracts on testnet prove that the check refuses rather than passes.
`CBI2QQYQAFE6UVTTPG47JAQYZ2QTYFMFGXQLXSKCRS5E3NSI5GZMLOZU` carries the same
code as the live contract, and it holds a ceiling of 720 ledgers instead of
8640. It exists only to fail this check, and no part of Senet uses it. The
native token contract has no `limits` function at all, and it proves the other
branch.

## The retry rule

The nonce and the sequence number are two separate single-use resources, so a
careless retry could send one voucher twice.

- A bad sequence number means the network took nothing. The service reads the
  sequence number again and tries once more.
- A timeout before the poll stage means the transaction never reached the
  network. The service tries again.
- A timeout at the poll stage is different. The transaction carries a hash and
  it may still apply. The service reports the timeout with that hash and leaves
  the resolution to the caller.
- Every other outcome is final.

## What bounds the fee

- The service bids 10,000 stroops of inclusion fee. Simulation adds the
  resource fee, and the sum is the whole bid.
- The service refuses to submit above the ceiling of the request's kind. The
  whole fee may reach 1,400,000 stroops for a request that a key authorizes,
  37,000,000 for a passkey wallet, and 42,000,000 for a deployment. Any other
  contract gets the ceiling of a key. A hostile entry with a large footprint
  would otherwise turn one request into a large charge against a channel.
- The deploy route accepts only a deployment of the current passkey wallet
  code, the code of `passkey-kit` 0.20.1, and it refuses older wallet code.
- `src/constants.ts` derives the ceilings of key requests, passkey requests
  and deployments from measurements. A USDC request gets the same ceiling as
  an XLM request of its kind, and `src/constants.ts` says why.
- A channel that falls under 60,000,000 stroops counts as spent. That floor
  holds the deployment ceiling plus the minimum balance of the account. The
  service answers `FEE_PAYER_UNDERFUNDED` when every channel falls under that
  floor. The network would otherwise refuse the transaction for a reason that
  the caller cannot read.
- `lowChannels()` names the channels under the floor, so an operator sees the
  problem before the service cannot pay.

## Configuration

The keys live in a `.env` file on the host, and never in the repository.
`.env.example` at the repository root lists every variable. Set `ENV_FILE` when
the working directory is not the one that holds the file.

Two variables name the voucher contracts:

| Variable | Default | What it names |
|---|---|---|
| `XLM_CONTRACT_ID` | `CADGZVNCAFRHJ44P33RODTVXGXCX5EMVCYFHYFMGWNFYVILC556XGWBY` | the voucher contract that moves XLM |
| `USDC_CONTRACT_ID` | `CA4DG62YVXYBUMBVGX4D3VTDHLEIPXWA4TLWYKLOVWGTBGO53NPEMLXE` | the voucher contract that moves testnet USDC |

An empty value selects the default. No variable names a token. The service
derives each token address from its asset and from `NETWORK_PASSPHRASE`, so a
token cannot disagree with the asset that a screen shows. The service refuses
to start when the two variables name one contract.

## Fresh keys

The service inherits no key from anywhere. One command creates every account
that it needs and funds each one:

```
npm run --silent new-keys --workspace @senet/server > .env
chmod 600 .env
```

The tool creates every account role that the repository names:

| Variable | Role |
|---|---|
| `FEEPAYER_CHANNELS` | The fee-payer's channel secrets. |
| `PAYER_SECRET` | Signs every voucher. |
| `SUBMITTER_SECRET` | Submits the evidence transactions and pays their fee. |
| `MERCHANT_SECRET` | Adds the USDC trustline of the merchant. It signs no payment. |
| `MERCHANT_ADDRESS` | Receives a redemption. |
| `SECOND_MERCHANT_SECRET` | Adds the USDC trustline of the second merchant. |
| `SECOND_MERCHANT_ADDRESS` | Receives a refused attempt. |

Two of these names carry a rule. A merchant signs no payment, and it signs
one thing: the trustline that lets its account receive USDC. Only the account
holder can add a trustline, so the file keeps each merchant secret. The checks
that only receive funds name a merchant by its address, so the file keeps the
address as well. The tool prints both from one key. The payer's address is
absent, because every tool derives it from the secret.

The tool asks friendbot to fund each account. It then waits until Horizon
reports a balance, so an account that it prints is an account that works. It
writes no file, and it can therefore never lose a key that a `.env` already
holds. `CHANNEL_COUNT` sets the number of channel accounts, and the default is
six.

The tool and `POST /api/fund` wait in the same way. A Horizon reply of 404
means that the account does not exist yet, and the wait continues. A reply of
429 or 5xx, or a request that does not reach Horizon, gives no answer. The
wait then asks again, and it reports the failure only when the last attempt
also fails. Any other failure stops the wait at once.

## Routes

The service answers under `/api/`. It listens on the loopback interface, and
the web server in front of it terminates TLS and proxies that prefix.

| Route | What it does |
|---|---|
| `GET /api/config` | the network, and one entry for each accepted contract |
| `GET /api/ledger` | the latest ledger, and when the service read it |
| `GET /api/balance?address=&asset=` | one address's balance of `XLM` or `USDC` |
| `GET /api/status` | the channel balances, the ones under the floor, and the limits of each contract |
| `POST /api/redeem` | one redeem, with `entryXdr` and `recipient` |
| `POST /api/payee-request` | one signed SEP-7 `pay` request, with `destination`, `assetCode`, `amount` and an optional `msg` |
| `POST /api/pay` | one payment that a passkey authorized |
| `POST /api/deploy` | one passkey account deployment, with `hostFunction` and `auth` from the carrier transaction of the kit. It answers the address that the deployment creates. |
| `GET /api/redemption?voucherId=&txHash=` | the stored redemption of one voucher in one transaction |
| `POST /api/redemption` | a pointer to one event, which the service reads from the chain and stores |

Every amount is decimal text in the smallest unit of its asset. XLM and USDC
both have seven decimals.

`GET /api/config` answers this shape:

```
{ network, networkTag, rpcUrl, walletWasmHash, rpId,
  contracts: [{ assetCode, assetIssuer, contractId, tokenId, maxAmount, maxTtlLedgers }] }
```

The list holds XLM first and USDC second. `assetIssuer` is `null` for XLM.

`GET /api/balance` answers `{ address, assetCode, amount, source }`. A missing
`asset` gets the code `MISSING_PARAMETER`, and an asset that no contract moves
gets `UNKNOWN_ASSET`. The `source` names where the value came from:

- `account` is the native balance of a classic account.
- `trustline` is the USDC trustline of a classic account.
- `no trustline` means that the account cannot hold USDC. The `amount` is then
  `null`.
- `token contract` is the balance of a contract address inside the token.

`GET /api/status` reports `contracts: [{ contractId, assetCode, maxAmount,
maxTtlLedgers }]`. These are the limits that the service read at start.

`POST /api/redeem` takes the terms out of the signed entry and never out of the
request. A request that also carried an amount could disagree with the entry,
and the payer signed the entry. The caller supplies only the recipient, which
the entry deliberately omits. The contract that the entry names selects the
asset, so the request names no asset either. The reply adds `contractId`,
`assetCode` and `amount` to the outcome.

`POST /api/pay` takes `from`, `to`, `amount`, `assetCode` and `entryXdr`. The
service builds the transfer of that asset from the description, and refuses an
entry that authorizes anything else. The reply adds `from`, `to`, `assetCode`
and `amount` to the outcome.

`POST /api/payee-request` takes `destination`, `assetCode` (`XLM` or `USDC`),
`amount` as decimal text, and an optional `msg`. It answers `{ uri,
originDomain }`. A USDC request carries `asset_code=USDC` and the
`asset_issuer` of the accepted USDC contract. An XLM request carries neither,
because SEP-7 reads a request without them as XLM. An unknown asset gets
`UNKNOWN_ASSET`. A bad amount gets `AmountFormatError`, and a zero amount gets
`UriFormatError`.

A failure always takes one shape, `{"error":{"code","message"}}`, and a client
branches on the code. A refusal from the library carries the name of its own
error class, such as `CredentialTypeError` or `DeadlineMismatchError`. The
client therefore learns which rule the entry broke. An entry for a contract
that the service does not accept gets `UnknownContractError`.

A classic account receives USDC only through a trustline that the issuer
authorizes. Without one, the token contract refuses the transfer on chain. The
redeem route and the pay route therefore read the trustline of a `G` recipient
before the simulation:

- `RECIPIENT_NO_TRUSTLINE` means that the account holds no USDC trustline, or
  that the network holds no such account.
- `RECIPIENT_TRUSTLINE_NOT_AUTHORIZED` means that the issuer does not
  authorize the trustline.

XLM, a contract recipient and the issuer of the asset need no trustline, so
none of them gets this check. A failed Horizon read refuses nothing, and the
simulation then judges the transfer. A missing trustline of the recipient then
comes back as the outcome `RECIPIENT_NO_TRUSTLINE` at the stage `simulate`. The
service submits nothing, so it pays no fee. A trustline without authorization
comes back as `UNKNOWN`. The token contract raises one error for that case,
for the payer and for the recipient alike, and the error names neither.

Every request counts against a budget per client, per minute: 12 on the routes
that pay a network fee, and 120 on the routes that cost nothing on chain. The
service pays a fee for every submission that it accepts. A route with no budget
is therefore a way to spend the channel accounts down.

## Redemption records

The listener reads the events of both contracts through one filter and one
cursor. Each message, each stored record and each feed reply carries these
fields:

```
{ voucher_id, payer, recipient, amount, contract_id, asset_code,
  expire_at, tx_hash, ledger, ledger_closed_at, event_id }
```

`contract_id` and `asset_code` are new. The two contracts publish the same
event, so only the contract tells an amount of XLM from an amount of USDC. A
record that the service stored before this change carries neither field. The
store reads such a record as an XLM redemption on the XLM contract. At that
time the service read no other contract.

## Build and test

```
npm run build --workspace @senet/server
npm test --workspace @senet/server
```

## The application check

`app-check` drives the built application in Chrome, with a virtual
authenticator that answers each passkey prompt. One run does these steps:

1. It creates a passkey account, which the service deploys.
2. It funds the account with the asset of the run.
3. It mints one voucher of 0.1 on the payer screen.
4. It pastes the code into the merchant screen and takes the payment.
5. It reads the event of the payment, as the listener does. It sends the
   message to the store of the service and to `WEBHOOK_URL`.
6. It waits until the merchant screen confirms the payment from that event.

To capture the webhook record of a run, do these steps:

1. In a second terminal, start the receiver: `node scripts/webhook-receiver.mjs --dir out/webhook`.
2. Run the check with `WEBHOOK_URL=http://127.0.0.1:8792/redemption`.

```
node scripts/webhook-receiver.mjs --dir out/webhook
WEBHOOK_URL=http://127.0.0.1:8792/redemption ENV_FILE=/path/to/.env CHROME_PATH=/path/to/chrome \
  npm run app-check --workspace @senet/server -- --asset USDC out/app-check.json
```

`--asset` takes `XLM` or `USDC`, and the default is `XLM`. A USDC run writes
its record under a name with the asset in it, such as `out/app-check-usdc.json`.
One path therefore holds both records, and neither run overwrites the other.
The receiver names each capture after the asset and the voucher, such as
`webhook-usdc-<voucher_id>.json`.

The run reads these variables:

- `CHROME_PATH` names the browser.
- `MERCHANT_ADDRESS` receives the payment. For USDC, a `G` merchant must hold
  an authorized USDC trustline. The run stops before any fee when it holds
  none.
- `USDC_DISTRIBUTOR_SECRET` names a classic account that holds USDC, and only
  a USDC run reads it. The run sends 1 USDC from it to the new account through
  the USDC asset contract. It stops before any fee when the account holds less.
- `WEBHOOK_URL` receives each message. The variable from the `.env` file
  applies when the command line sets none. A short balance run does not read it.

The record keeps the screens and the service replies. It keeps the hash, the
declared fee and the charged fee of the deployment and of the redemption. Each
fee is in stroops of XLM. The record also names the asset of the run, the
label of the button that took the payment, and the line that confirmed it.
`delivery` counts the messages that both receivers took. A run that ends with
no confirmation, or with a message that a receiver refused, exits with status 1.

The listener of the run keeps its position in a temporary file. A deployed
listener therefore keeps its own position.

The run takes two pictures of the whole merchant screen, and it puts them
next to the record:

- `app-1-offer.png` shows the offer, with the amount, the asset and the button
  that takes the payment.
- `app-2-confirmed.png` shows the line that confirms the payment from the
  event, with the asset that the event names.

A USDC run puts the asset in the name of each picture, such as
`app-1-offer-usdc.png`.

### A voucher above the balance of the payer

`--short-balance` shows how the merchant screen refuses a voucher that the
payer cannot cover. The payer screen mints with no network, so it cannot know
the balance when the merchant takes the voucher. The run produces that state
as a person would:

1. It funds the new account with 1 USDC.
2. It mints two vouchers of 0.6 USDC. Each one fits the balance.
3. It takes the first payment, which leaves 0.4 USDC.
4. It offers the second voucher, and it takes the payment.

```
ENV_FILE=/path/to/.env CHROME_PATH=/path/to/chrome \
  npm run app-check --workspace @senet/server -- --asset USDC --short-balance out/app-check.json
```

The run needs a classic asset, because only a distributor can give the payer
an exact balance. The funding service sends far more XLM than the largest
voucher.

The second payment must end with `PAYER_INSUFFICIENT_BALANCE` at the stage
`simulate`, with no hash. The merchant screen must show the sentence that
names the asset. Otherwise the run exits with status 1.

The record goes to `app-check-short-balance-usdc.json`, next to the named
path. It keeps the hash of the transfer that funded the account, and the hash
of the first payment. It also keeps the whole reply of the service to the
second payment. The run takes two pictures:

- `app-short-balance-1-offer-usdc.png` shows the offer of the second voucher.
- `app-short-balance-2-refusal-usdc.png` shows the refusal.

## The payer check

`payer-check` creates and funds a passkey account in the asset of the run. It
then mints one voucher of 0.1, draws its code and voids it.

```
ENV_FILE=/path/to/.env CHROME_PATH=/path/to/chrome \
  npm run payer-check --workspace @senet/server -- --asset USDC out/payer-check.json
```

`--asset` and `USDC_DISTRIBUTOR_SECRET` work as they do for `app-check`. A
USDC run puts the asset in the name of its record and of each picture, such as
`payer-check-usdc.json` and `payer-4-void-usdc.png`. The first picture shows
the payer screen with a balance row for each asset. The record keeps the hash
of the void and the service reply, with the declared fee and the charged fee.

## The offline check

`offline-check` proves that the payer screen works with no network. It also
proves that the screen refuses a ledger reading that is too old.

```
ENV_FILE=/path/to/.env CHROME_PATH=/path/to/chrome \
  npm run offline-check --workspace @senet/server -- --asset USDC out/offline-check.json
```

`--asset` and `USDC_DISTRIBUTOR_SECRET` work as they do for `app-check`. The
check runs these steps in one Chrome page:

1. It creates and funds a passkey account in the asset of the run.
2. It reloads the payer screen online, so the service worker controls the page.
   The screen then stores the ledger and a balance of each asset.
3. It closes the origin and sets the page to offline mode. Offline mode reaches
   the page and not the worker, so the closed origin stops the worker too.
4. It reloads, and the worker serves the page. It checks the notice, the last
   ledger with its age, and each balance as a last known value.
5. It moves the stored ledger back to 60 seconds past the limit, reloads, and
   presses the mint button.
6. It moves the stored ledger to 5 seconds below the limit and mints.
7. It writes back the stored ledger that the device read online, and mints
   again.

The two cases with a moved ledger come before the last mint. The voucher list
counts the life of each voucher from the stored ledger. A voucher of the last
mint would read as expired if the check moved the stored ledger back after it.
In the last picture, the voucher of step 6 lists about two hours more life than the
voucher of step 7. The check minted it against a stored ledger that it moved
back. No person writes the stored ledger, and the record says so.

The limit is `OFFLINE_STALENESS_LIMIT_SECONDS` from `senet-voucher`. The check passes
only when all of these hold:

- Each balance row shows the online value with `last known, read on`.
- The mint below the limit and the last mint each draw a code, store one
  voucher and ask for the passkey once.
- The mint past the limit shows the reason `StaleLedgerError` and the sentence
  that tells the person to open the application with a network. It asks for no
  passkey and stores no voucher.
- No mint sends a request. The only request that may fall in that time is the
  timed ledger read of the shell, `GET /api/ledger`, and it fails.
- No server answers a request of the page while it is offline.

The page counts each call of `navigator.credentials.get`, which is the passkey
prompt. The page events log each request while offline, with its origin and
what answered it. A Chrome before release 149 loses the `navigator.onLine` part
of offline mode on a reload. The check therefore sets offline mode again after
each reload. The record keeps both values of `navigator.onLine`.

The record holds the values that the screen showed and the stored readings
with their times. It also holds the age of each reading when the check pressed
the button, the request counts and the picture names:
`offline-1-last-known.png`, `offline-2-stale.png`, `offline-3-margin.png` and
`offline-4-code.png`. A USDC run puts the asset in each name. The check exits
with 1 when an expectation fails, and the record lists that expectation.

## The confirmation check

`confirm-check` drives the merchant screen against a service that answers from
a script. It proves three states: waiting, confirmed and late. It also proves
these rules:

- The offer and the button that takes the payment name the asset and the amount.
- The confirmation names the asset of the event.
- The screen confirms no event that differs in hash, voucher, payer, recipient,
  amount, contract or asset.

```
CHROME_PATH=/path/to/chrome npm run confirm-check --workspace @senet/server -- --asset USDC
```

The check touches no network, so it writes no record. `app-check` captures a
real confirmation and its webhook record.

## The payment request check

`pay-check` pays a payee-presented SEP-7 request in Chrome, with the same
virtual authenticator. One run does these steps:

1. It creates a passkey account, and funds it with the asset of the run.
2. It signs a `pay` request for `MERCHANT_ADDRESS` in that asset.
3. It pastes the request into the payee screen, which judges it.
4. It pays the request, and the passkey authorizes the transfer.

```
ENV_FILE=/path/to/.env CHROME_PATH=/path/to/chrome \
  npm run pay-check --workspace @senet/server -- --asset USDC out/pay-check.json
```

`--asset` and the record name follow the rules of `app-check`. A USDC run
writes `out/pay-check-usdc.json`, and it reads the same variables. The record
keeps the request, the asset, the hash, and the declared and charged fee of
the payment in stroops of XLM.

## Measured behaviour

A run on 2026-09-04 against contract
`CADGZVNCAFRHJ44P33RODTVXGXCX5EMVCYFHYFMGWNFYVILC556XGWBY`, with six channel
accounts, redeemed 20 vouchers in sequence and 5 at the same time. All 25
succeeded, and no attempt needed a second try. Every redemption declared 47,742
stroops and the network charged 27,364.

| Batch | Channels used | Median wait |
|---|---|---|
| sequential, 20 | 1 | 5,052 ms |
| concurrent, 5 | 5 | 4,186 ms |

Two rules show in these numbers. The five concurrent redemptions took five
different channels, and one ledger carried all five. The 20 sequential
redemptions reused one channel, one per ledger, at the measured mean ledger
close time.

The evidence archive holds the producer that drives these batches, and it keeps
one row per redemption.
