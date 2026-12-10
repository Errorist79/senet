# Senet

Senet is a payer-presented QR payment system on Stellar, for testnet only.

The [evidence index](docs/evidence.md) lists the evidence for each deliverable,
with a link to each transaction, test and file.

Every QR payment on Stellar today runs one way: the payee presents the code and
the payer scans it. Senet runs the other way. The payer signs one Soroban
authorization entry, and that entry authorizes an amount, a voucher identifier
and an expiry. The entry does not name a recipient. The party that scans the
code sets the recipient and submits the transaction.

## How the mechanism works

The contract exposes one payment entry point:

```
redeem(payer, amount, voucher_id, expire_at, recipient)
```

The contract calls `require_auth_for_args` on the payer with `amount`,
`voucher_id` and `expire_at`. The `recipient` argument stays outside the signed
set, so the party that scans the code selects it after the payer signs.

The contract moves the amount two times in one call:

1. from the payer to the contract, through the token contract that the
   contract holds;
2. from the contract to the recipient.

The second transfer needs no signature, because the contract is the caller.

Senet moves XLM or USDC. Two instances of the same contract Wasm run on
testnet. One holds the native asset contract, and the other holds the USDC
asset contract. The contract address inside a signed entry therefore selects
the asset, and the QR payload format is the same for both.

The contract keeps no state for a voucher. The network consumes the nonce of
the authorization entry, so one signed entry pays one time. A payer voids a
voucher when the payer redeems it to their own address. That call consumes the
nonce, and the contract needs no separate function for it.

Two values bound the life of a voucher, and the client derives both from one
calculation:

- `expire_at`, which the contract checks against the current ledger and against
  a cap that the admin of the contract sets;
- the field `signature_expiration_ledger` of the entry, which the network
  enforces and the contract cannot read.

## Layout

| Path | Contents |
|---|---|
| `contracts/senet-voucher/` | The voucher contract, in Rust. |
| `packages/core/` | The library that builds, signs, encodes and decodes a voucher. |
| `scripts/` | The evidence commands. |
| `scripts/out/evidence/` | The proof rows of the XLM contract. "The evidence archive" below lists every archive tree. |
| `scripts/out/load-check/` | The archived record of the cost and throughput run. |
| `scripts/out/device-check/` | The archived record of a run that a person made on a phone. |
| `.github/workflows/ci.yml` | The build and the test suites. |
| `deploy/` | The web server configuration, the service unit and the deployment. |
| [`docs/protocol.md`](docs/protocol.md) | The voucher format, signature, lifetime and void rules. |
| [`docs/security.md`](docs/security.md) | The threats, controls, tests and remaining limits. |
| [`docs/integration.md`](docs/integration.md) | How a wallet shows a voucher, and how a point of sale reads it, redeems it and accepts the webhook. |

## Versions

| Component | Version |
|---|---|
| Stellar network | Testnet, protocol 30 |
| Rust | 1.96.0, target `wasm32v1-none` |
| `soroban-sdk` | 27.0.6 |
| `stellar-cli` | 28.0.0 |
| `passkey-kit` | 0.20.1 |
| Passkey wallet Wasm | `97ce047884106b1c6c3bb40b8973cc48db1c4dad95c9e20462bf2c701daa764e` ([manifest](https://github.com/stellar/passkey-kit/blob/v0.20.1/docs/deployments-2026-09-01.md)) |
| Node | 22 |

## Reproduce the whole path

This section takes a reader from an empty machine to a redeemed voucher and to
a refusal that the network recorded. It assumes knowledge of Stellar. It
assumes no account, no key and nothing from this project.

Run these commands on a remote Linux host. Testnet holds no value.

### 1. Install the tools

| Tool | Version | How to obtain it |
|---|---|---|
| Rust | 1.96.0 | `rustup`, which reads `rust-toolchain.toml` and installs the version and the `wasm32v1-none` target on the first build. |
| Stellar CLI | 28.0.0 | The prebuilt release binary. |
| Node | 22 | Any 22 release. |

Install the Stellar CLI from the release binary:

```bash
version=28.0.0
curl --fail --location --silent --show-error \
  "https://github.com/stellar/stellar-cli/releases/download/v${version}/stellar-cli-${version}-x86_64-unknown-linux-gnu.tar.gz" \
  --output /tmp/stellar-cli.tar.gz
tar -xzf /tmp/stellar-cli.tar.gz -C /tmp stellar
sudo install -m 0755 /tmp/stellar /usr/local/bin/stellar
stellar --version
```

Do not run `cargo install stellar-cli`. It fails on a bare Ubuntu machine,
because the keyring dependency `libdbus-sys` finds no dbus development headers.

A fresh `rustup` install puts `cargo` on the path of a new shell only. Open a
new shell after that install, or run `. "$HOME/.cargo/env"` in the current
one.

Point the CLI at testnet:

```bash
stellar network use testnet
```

### 2. Install the dependencies

```bash
npm ci
npm run build
```

The build compiles the library and the service. The account tool in the next
step is part of the service, so this step comes before it.

### 3. Create the accounts and write the `.env` file

One tool funds the transaction accounts through friendbot and waits until Horizon
reports their balances. It also creates an unfunded SEP-7 key and prints the required configuration:

```bash
umask 077
npm run --silent new-keys --workspace @senet/server > .env.new && mv .env.new .env
```

Git ignores `.env`, and it never enters the repository.

The tool funds ten accounts. Four carry a role of the evidence set, and six
are the channel accounts of the fee-payer service. `CHANNEL_COUNT` sets the
number of channels, and the default is six.

| Variable | Role |
|---|---|
| `PAYER_SECRET` | Signs every voucher. |
| `SUBMITTER_SECRET` | Submits the evidence transactions and pays their fee. |
| `MERCHANT_ADDRESS` | Receives a redemption. |
| `MERCHANT_SECRET` | Signs the USDC trustline of the merchant, and nothing else. |
| `SECOND_MERCHANT_ADDRESS` | Receives a refused attempt. |
| `SECOND_MERCHANT_SECRET` | Signs the USDC trustline of the second merchant, and nothing else. |
| `FEEPAYER_CHANNELS` | The channel accounts, as secret keys separated by commas. |
| `SEP7_SIGNING_SECRET` | A fresh key for signed payment requests. Its public key needs publication before use. |
| `XLM_CONTRACT_ID` | The XLM voucher contract. Step 4 prints it. Empty takes the deployed testnet contract. |
| `USDC_CONTRACT_ID` | The USDC voucher contract. Step 4 prints it. Empty takes the deployed testnet contract. |
| `RPC_URL`, `HORIZON_URL` | The servers. Keep the values that the tool writes. |

A merchant signs no payment. It signs only its own USDC trustline, because a
classic account receives USDC only through a trustline that the account itself
adds. Every command reads the merchant address. Only `scripts/usdc-setup.mjs`
reads a merchant secret, and it refuses a secret whose address differs from the
address in the file. The address of the payer derives from its secret, so the
file carries the secret alone.

A USDC run needs more values, which the tool does not write. Step 7 names
them.

One channel account serves one transaction per ledger, so the number of
channels sets the throughput. Six channels carry the load check.

### 4. Build the contract and deploy it

```bash
stellar contract build
```

That writes `target/wasm32v1-none/release/senet_voucher.wasm`. Use
`stellar contract build`, and not `cargo build --release`: the two produce
different artifacts, and only the first reproduces a deployed contract byte for
byte.

Upload the file one time. Deploy two instances of it: one for XLM and one for
USDC. The commands below make the payer the admin of both contracts as well,
which keeps the account count down. An admin sets the two caps and nothing
else.

```bash
set -eu
admin=$(grep '^PAYER_SECRET=' .env | cut -d= -f2)
wasm=target/wasm32v1-none/release/senet_voucher.wasm

hash=$(stellar contract upload --wasm "$wasm" --optimize=false \
  --source-account "$admin" --network testnet)

xlm=$(stellar contract deploy --wasm-hash "$hash" \
  --source-account "$admin" --network testnet)
stellar contract invoke --id "$xlm" --source-account "$admin" \
  --network testnet -- init \
  --admin "$(stellar keys public-key "$admin")" \
  --max_amount 1000000000 --max_ttl_ledgers 8640

usdc_token=$(stellar contract id asset --network testnet \
  --asset USDC:GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5)
usdc=$(stellar contract deploy --wasm-hash "$hash" \
  --source-account "$admin" --network testnet)
stellar contract invoke --id "$usdc" --source-account "$admin" \
  --network testnet -- init_with_token \
  --admin "$(stellar keys public-key "$admin")" --token "$usdc_token" \
  --max_amount 1000000000 --max_ttl_ledgers 8640

sed -i "s|^XLM_CONTRACT_ID=.*|XLM_CONTRACT_ID=$xlm|" .env
sed -i "s|^USDC_CONTRACT_ID=.*|USDC_CONTRACT_ID=$usdc|" .env
echo "XLM_CONTRACT_ID=$xlm"
echo "USDC_CONTRACT_ID=$usdc"
```

Each `init` call prints `null`, which is the return value of a call that
succeeded. `init` takes the native asset contract of the network.
`init_with_token` takes the token contract that the caller names. The command
`stellar contract id asset` prints the asset contract of testnet USDC,
`CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA`.

`--optimize=false` keeps the uploaded bytes identical to the file that the
build produced, so `$hash` equals the sha256 of that file. Both instances run
that one hash.

`max_amount` is 1,000,000,000 in the smallest unit of the asset. That is 100
XLM, or 100 USDC, because both assets carry seven decimal places.
`max_ttl_ledgers` is 8,640 ledgers, which is about 12 hours. The library
carries the same caps for each contract, and the fee-payer service refuses to
start when a contract disagrees.

Read the values back:

```bash
stellar contract invoke --id "$xlm" --source-account "$admin" \
  --network testnet -- limits
stellar contract invoke --id "$usdc" --source-account "$admin" \
  --network testnet -- limits
```

### 5. Run the tests

```bash
cargo test --workspace     # 30 contract tests
npm test                   # the library and service tests
```

### 6. Redeem a voucher, and record a refusal

```bash
node scripts/run-sow-evidence.mjs --vouchers-only
```

The command mints, submits and archives ten transactions. Seven succeed and three
fail on purpose. It prints the reason that the network recorded for each
refusal, and it stops when a refusal happened for the wrong reason:

```
1b-double-spend-failed             FAILED   4b8605f6...
  the network recorded ["nonce already exists for address","GAF5..."]
```

A refused transaction lands on the ledger. Its hash therefore opens in any
explorer, and the refusal is a public record rather than a console line.

The command prints the new archive directory under `/tmp/`. Each file holds
the envelope, the result, the meta, the diagnostic events and the Horizon
summary. Existing archives stay intact. Use `--output /path/to/new-directory`
to choose another directory. The command refuses an existing directory.

### 7. Redeem USDC

A classic account receives USDC only through an authorized trustline. The
payer also needs USDC. Test accounts take their USDC from one distributor
account. Set these values in `.env`:

| Variable | Role |
|---|---|
| `USDC_DISTRIBUTOR_SECRET` | A funded classic account that holds USDC and sends it to the others. |
| `PASSKEY_WALLET_ADDRESS` | A passkey wallet on the current wallet code, as its contract address. Optional. |

The merchant secrets come from step 3. The setup uses them only to add each
merchant trustline.

The distributor gets its USDC in one of two ways:

1. Circle's testnet faucet at https://faucet.circle.com. Select USDC and Stellar
   testnet, and give the distributor address. The faucet allows one request for
   each asset and network every two hours. It asks for a reCAPTCHA, so a person
   makes the request.
2. A purchase on the testnet order book with XLM:
   `node scripts/usdc-setup.mjs --buy 20`. This is the scripted way. Use it when
   the faucet limit stops a run.

The faucet pays the distributor only through a USDC trustline. The setup
command below adds that trustline on its first run, and it then names the
amount that the distributor lacks. `--buy` also adds the trustline when it is
missing.

Then run these commands in this order:

```bash
node scripts/usdc-setup.mjs
node scripts/run-sow-evidence.mjs --asset USDC
```

The first command adds each missing trustline, and it brings the payer to
10 USDC and the wallet to 5 USDC. A second run of it finds everything in place
and sends nothing. The second command produces five rows, each with the prefix
`usdc-`:

| Row | What it shows |
|---|---|
| `usdc-1a-success` | The payer signs, a second account submits, and the submitter sets the recipient. |
| `usdc-1b-double-spend-failed` | The network refuses the same signed entry again, because the nonce exists. |
| `usdc-1c-expired-host-signature-failed` | The network refuses an expired entry. |
| `usdc-8-void-success` | The payer voids the voucher and redeems it to their own address. |
| `usdc-8-after-void-failed` | The network refuses a redemption of the voided entry. |

Before it submits anything, the run checks two things. The payer holds an
authorized USDC trustline and 1 USDC. Each merchant holds an authorized USDC
trustline. A problem stops the run with the account and what it lacks, and the
run spends no fee.

### 8. Measure the cost and the throughput

```bash
node scripts/run-load-check.mjs
node scripts/run-load-check.mjs --asset USDC
```

The USDC run writes `scripts/out/load-check-usdc/`, and its rows carry the
prefix `usdc-`.

### What this path does not cover

This path covers contract transactions with ed25519 keys. A complete evidence run
also needs a real passkey redemption and a published SEP-7 key, as described below.

## The deployed contracts

Two instances of one Wasm run on testnet. Each one moves one asset.

| | XLM | USDC |
|---|---|---|
| Contract | `CADGZVNCAFRHJ44P33RODTVXGXCX5EMVCYFHYFMGWNFYVILC556XGWBY` | `CA4DG62YVXYBUMBVGX4D3VTDHLEIPXWA4TLWYKLOVWGTBGO53NPEMLXE` |
| Wasm hash | `c93a39a97541555caf3136dfa13dc33e1592ce492a07ad2f00d050352f98bf55` | `c93a39a97541555caf3136dfa13dc33e1592ce492a07ad2f00d050352f98bf55` |
| Token contract | The native asset contract | `CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA` |
| Amount cap | 1,000,000,000 stroops, which is 100 XLM | 1,000,000,000 units, which is 100 USDC |
| Lifetime cap | 8,640 ledgers, which is about 12 hours | 8,640 ledgers, which is about 12 hours |

The USDC contract runs against testnet USDC. Its issuer is
`GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5`. The issuer does
not require authorization for a trustline, and it can revoke one. The admin of
the USDC contract is
`GCYKQS2EIZPI5T23LQZFZJKMXNQ4PXMM5WGFDVQQIDCF4MPW2WEQ3GFS`. Transaction
`519588a30877492549b61cc868d04dd4401bd220f50147b5a20b861075218434` deployed it,
and transaction
`77b71ae5202641f93a52890b3e3138ade6d53dcf180a4487863d0a4ff7506b2c` initialized
it with `init_with_token`.

`stellar contract build` reproduces that wasm hash from a clean checkout. A
`cargo build --release` produces a different artifact, so it does not reproduce
the deployed contracts.

### Keep the shared entries live

A contract instance and its code stay live only for their TTL. Two contracts
extend shared entries during a user request:

- Each voucher contract extends its instance and its code to 30 days during a
  redemption, and only when less than one day remains. A contract that nobody
  uses for longer than its remaining TTL therefore archives. The two voucher
  contracts run the same Wasm, so they share one code entry.
- Every passkey wallet extends the shared wallet code to the maximum TTL during
  an authentication and during each change of a signer. It does so once that
  code sits more than 120,960 ledgers below the maximum. Source: passkey-kit
  0.20.1, `contracts/smart-wallet/src/storage.rs`, `extend_instance`.

Each of these extensions costs more than the service pays for one request. The
service refuses that fee with `FEE_ABOVE_CEILING`, so the request fails. On 4
October 2026 the voucher contract had archived, and a redemption asked for
26,498,773 stroops to restore it.

The timer `senet-extend-ttl.timer` therefore runs `deploy/extend-ttl.mjs` every
hour. It extends three kinds of entry to the maximum TTL, two days before a
user request would pay: the instance of each voucher contract, the voucher
code and the wallet code. `deploy/ttl-policy.mjs` holds the rule for each
entry. It reads the code hash from each voucher instance, and it stops when the
two hashes differ, because the timer extends one voucher code entry.

An operator account pays for the extensions. It is a testnet account that
friendbot funds, and it holds no product funds. Its key lives only in
`/opt/senet/operator.env` on the host. The deployment creates that file once,
and nothing prints the key. When the balance falls below 2,000 XLM, the script
merges a new friendbot account into the operator account.

`deploy/verify.mjs` is the alarm for the timer. It fails one day before a user
request would pay.

If the timer stops:

1. Read the reason: `journalctl -u senet-extend-ttl -n 50`.
2. Start one run: `systemctl start senet-extend-ttl.service`.
3. If the run still fails, extend the entries with any funded testnet account:

```bash
xlm=CADGZVNCAFRHJ44P33RODTVXGXCX5EMVCYFHYFMGWNFYVILC556XGWBY
usdc=CA4DG62YVXYBUMBVGX4D3VTDHLEIPXWA4TLWYKLOVWGTBGO53NPEMLXE
voucher=c93a39a97541555caf3136dfa13dc33e1592ce492a07ad2f00d050352f98bf55
wallet=97ce047884106b1c6c3bb40b8973cc48db1c4dad95c9e20462bf2c701daa764e
stellar contract extend --id "$xlm" --ledgers-to-extend 3110399 --source-account ACCOUNT --network testnet
stellar contract extend --id "$usdc" --ledgers-to-extend 3110399 --source-account ACCOUNT --network testnet
stellar contract extend --wasm-hash "$voucher" --ledgers-to-extend 3110399 --source-account ACCOUNT --network testnet
stellar contract extend --wasm-hash "$wallet" --ledgers-to-extend 3110399 --source-account ACCOUNT --network testnet
```

An entry that already archived needs `stellar contract restore` with the same
`--id` or `--wasm-hash` first. 3,110,399 ledgers is the longest TTL that testnet
allows, about 180 days. The network setting `maxEntryTtl` sets that limit.

## The public deployment

`https://senet.hoodrun.io` serves the application and the service. A passkey
binds to the origin that created it. An account made on a phone therefore stays
valid only while that same name serves the application.

### What runs

| Piece | Where |
|---|---|
| A release | `/opt/senet/releases/<stamp>`, one complete build |
| The service | `senet-api.service`, from `/opt/senet/service`, on `127.0.0.1:8791` |
| The application | `/opt/senet/live`, which nginx serves |
| The web server | nginx, from `/etc/nginx/sites-available/senet` |
| The common headers | `/etc/nginx/snippets/senet-common-headers.conf` |
| The keys | `/opt/senet/.env`, which git never carries |
| The certificate | Certbot, for `senet.hoodrun.io` |

`service` and `live` are links. A deployment renames each one in a single step,
so no request sees a directory that sits halfway between two releases.

The service listens on the loopback interface only. nginx terminates TLS and
proxies `/api/` to it, so the service never faces the public network itself.

### Redeploy

```bash
git archive --format=tar HEAD | ssh root@HOST \
  'rm -rf /opt/senet-src && mkdir -p /opt/senet-src && tar -x -C /opt/senet-src'
ssh root@HOST 'bash /opt/senet-src/deploy/deploy.sh /opt/senet-src'
```

`git archive HEAD` carries what the repository holds and nothing else. A copy of
an uncommitted tree would carry a file that nobody committed. The deployment
would then serve code that no reader of the repository can see.

The script builds the release before it changes anything that a reader can
reach. It then moves the service link, waits for the service to answer, and only
then moves the application link.

**That order matters.** The application reads its chain settings from
`/api/config` when it starts. An application that arrives before its service
meets a service that answers without some of those settings. The page then loads
and looks healthy, while account creation refuses. A person meets that as a
broken feature rather than as a site that is down, which is harder to diagnose.

The script never writes `/opt/senet/.env`, so a redeploy cannot lose the channel
keys. It keeps the three newest releases.

### Check the deployment

```bash
CHROME_PATH=/path/to/chrome node deploy/verify.mjs
```

Every check reaches the name over the public network, so it proves what a phone
sees rather than what the host believes. The command checks that:

- each path answers, and every response carries the three common headers;
- the web server never caches the worker, and the worker may control the whole
  origin;
- `stellar.toml` answers as text and allows another origin;
- the service names a contract for XLM and a contract for USDC, and holds its
  channel accounts;
- the limits of each contract, read from the chain, equal the limits that the
  service serves and the limits that its status route reports;
- the event listener wrote its cursor in the last ten minutes, and no event
  blocks it, so a stopped listener fails the check;
- each shared entry stays at least one day above the TTL at which a user
  request pays to extend it. The shared entries are the instance of each
  voucher contract, the voucher code and the wallet code;
- both voucher contracts run the same code;
- an ed25519 redemption on each voucher contract and a wallet deployment
  simulate below 75 percent of their fee ceilings;
- the application names no relying party other than the host.

With a browser it also loads the page, registers the worker, and reads the
manifest.

Without `CHROME_PATH` the command runs every other check and says that it
skipped one.

## The evidence archive

Testnet resets, and the RPC server keeps about seven days of history. A
transaction hash is therefore not a durable citation. This repository archives
every cited transaction. Each file holds the envelope, the result, the meta and
the diagnostic events, plus the summary that Horizon holds.

### What the archive holds

Each tree below holds a `manifest.json` and one file for each row, unless the
table says otherwise.

| Path | Contents |
|---|---|
| `scripts/out/evidence/` | The proof rows of the XLM contract. |
| `scripts/out/confirm-check/` | The webhook captures of the XLM proof rows. |
| `scripts/out/device-check/` | A passkey redemption that a person made on a phone. |
| `scripts/out/senet-phone-full-20260922-4f78/` | A full XLM set from 2026-09-22, with the phone passkey row `passkey-fresh`. Its `-confirmations` and `-device-replay` siblings hold the webhook captures and the refused replay of that row. |
| `scripts/out/sow-run-1791813590042/` | A full XLM set from 2026-10-12, with the phone passkey row `passkey-fresh` and the same two siblings. |
| `scripts/out/load-check/` | The cost and throughput run on the XLM contract, with 25 redemptions. |
| `scripts/out/fee-check/` | The fee analysis, which `analyze-fees.mjs` derives from archived rows. |
| `scripts/out/usdc-evidence/` | The five core rows of the USDC contract, each with the prefix `usdc-`. |
| `scripts/out/usdc-evidence-confirmations/` | The webhook captures of `usdc-1a-success` and `usdc-8-void-success`. |
| `scripts/out/load-check-usdc/` | The cost and throughput run on the USDC contract, with 25 redemptions. |
| `scripts/out/app-check/` | The passkey rows from browser checks, each with what the screen showed. They include redemptions on both contracts, a void of a USDC voucher and an account deployment. |
| `scripts/out/app-check-runs/` | The records and pictures of the browser checks. This folder holds no manifest. `usdc-app/` holds the USDC application check with its webhook captures, the short balance check, the payer check and the payment request check. `offline/` holds the offline check. |
| `scripts/out/ledger-close/ledger-close-2026-12-01.json` | The ledger close time measurement, with its sources and checks. `npm run measure-ledger-close` writes it, and the `.txt` file beside it holds the raw values. |
| `scripts/out/cited/` | The cited transactions that no other producer makes. The section below names them. |
| `scripts/out/delivery-YYYY-MM-DD/` | One run of the whole set, as the next section describes. |

### Run the whole set with one command

One command runs every producer of the set again. It writes the result into
one dated folder, and it submits nothing in a dry run. A run needs `--commit`
with the full hash of the commit that it runs:

```bash
npm run delivery-evidence -- --dry-run
npm run delivery-evidence -- --list
npm run delivery-evidence -- --commit "$(git rev-parse HEAD)"
```

The command runs these parts, in this order:

1. `npm run build`. Every later part needs the built library, service and application.
2. The USDC set, with `run-sow-evidence.mjs --asset USDC`.
3. The XLM set, with `run-sow-evidence.mjs`.
4. With `--browser`, the five browser checks of the USDC application, and the archive of their transactions.
5. `archive-cited.mjs`, which refreshes `scripts/out/cited/`.

It takes these options:

- `--commit SHA` names the commit, as 40 hexadecimal characters. A copy of the
  repository without `.git` cannot name its own commit, so the run takes it
  from the person. In a checkout, the run refuses a hash other than `HEAD`.
- `--usdc-device-hash HASH` gives the USDC set a passkey redemption from a phone
  on the USDC contract. The set then adds that row, its replay and its webhook capture.
- `--xlm-device-hash HASH` does the same for the XLM set, and it adds the SEP-7
  row. Without it, the XLM set runs its `--vouchers-only` scope.
- `--browser` adds `app-check`, `payer-check`, `pay-check`, `app-check --short-balance`
  and `offline-check`, each with `--asset USDC`.
- `--webhook-port PORT` sets the port of the webhook receiver for `app-check`.
  The default is 8793.
- `--output DIR` sets the folder. The default is `scripts/out/delivery-YYYY-MM-DD/`,
  with the UTC date of the start.
- `--list` prints each part and its folders.
- `--dry-run` prints each command, the commit and the scope. It writes nothing,
  and it needs no `--commit`.

A device hash makes its set submit the signed entry of that voucher again. The
signature must still be valid when the set starts, and the build runs first.
On the phone, select a voucher lifetime of one hour. The USDC set runs before
the XLM set.

Every part reads `.env` at the root of the repository. The browser checks also
read `CHROME_PATH`, `MERCHANT_ADDRESS` and `USDC_DISTRIBUTOR_SECRET`.
[server/README.md](server/README.md) describes each of these values.

The folder holds these paths:

| Path in the folder | Contents |
|---|---|
| `delivery.json` | Each part with its scope, folders, commands and result, plus the commit. `commitCheck` says `matches-head` in a checkout, and `no-checkout` in a copy without `.git`. |
| `usdc/`, `usdc-confirmations/` | The USDC set. `usdc-device-replay/` holds the replay when the run has a USDC device hash. |
| `xlm/`, `xlm-confirmations/` | The XLM set. `xlm-device-replay/` holds the replay when the run has an XLM device hash. |
| `app-check-runs/` | The record and the pictures of each browser check. `webhook/` holds the webhook captures of `app-check`. |
| `app-check/` | Each passkey row whose screen a record keeps, with what the screen showed. Each check adds the deployment of its account, and some add a redemption or a void. `archive-app-row.mjs` writes it. |
| `transactions/` | The other transactions of the browser checks. These are the USDC transfer to each new account, the SEP-7 payment and the first payment of the short balance check. |

In `delivery.json`, `scope` is `full` only with both device hashes and
`--browser`. Otherwise it is `partial`, and `omitted` names each part that the
run left out. `complete` is `true` only when every part completes. A failed
part does not stop the parts after it, but a failed build stops every part. The
command exits with a nonzero status when one part fails.

The top-level file is not a `manifest.json`. `archive-evidence.mjs` and the
reproducibility check therefore skip the folder, and each tree in it keeps its
own manifest.

### The transaction sets

Prepare these inputs for a full transaction evidence run:

1. Set `XLM_CONTRACT_ID` to the XLM contract that the application uses, or leave it empty for the deployed testnet contract.
2. Create a voucher with a 15-minute lifetime on one phone and redeem it with a second phone.
3. Save the successful redemption hash and record the two phones on video.
4. Use the SEP-7 secret whose public key the application's HTTPS origin publishes.

The fresh key from the account tool does not match the public deployment.
For a separate deployment, change `RP_ID` in `server/src/config.ts` and serve
the application under that HTTPS origin. Rebuild after this change.
Publish the key in that domain's `stellar.toml` before the full evidence run.
Do not copy another deployment's secret keys.

The [SEP-7 signature rules](https://github.com/stellar/stellar-protocol/blob/master/ecosystem/sep-0007.md#request-signing)
require the domain's `URI_REQUEST_SIGNING_KEY` to verify the request.

Start this command while the supplied voucher signature remains valid:

```bash
node scripts/run-sow-evidence.mjs --device-hash <phone-redemption-hash>
```

The command checks the device transaction and the hosted key before it submits anything.
It refuses a missing device hash, an unavailable transaction, another contract or an unpublished key.
The device transaction must succeed and carry a passkey signature.
Its hash alone cannot prove which phones created or scanned the code.

The command performs these steps:

1. Archive the supplied passkey redemption.
2. Submit its exact signed entry again and require a refusal for the consumed nonce.
3. Produce the eleven transaction rows below.
4. Capture webhooks for six generated redemptions and the supplied passkey redemption.

The replay uses `replay-voucher.mjs` before the generated transaction batch.
An expired signature stops the run before that batch starts.
The webhook archive compares each message with its transaction. It does not prove the sender's identity or the merchant screen state.

The command writes a new transaction directory under `scripts/out/` and prints its path.
Its sibling directories end in `-device-replay` and `-confirmations`.
Use `--output NEW-DIRECTORY` to set the transaction directory.
Keep all three directories together. Keep the prior archives until you review the replacement.

The transaction directory holds `run.json`, which states the scope and completion of the combined run.
It sets `complete: true` only after all three commands succeed and their manifests report completion.
A failure returns a nonzero exit status and keeps the partial output.

The separate `--vouchers-only` mode omits SEP-7, device redemption, and device replay evidence.
It produces ten transaction rows and six webhook rows. It writes under `/tmp/` by default.

Each confirmed transaction enters the archive before the next submission.
The manifest states the scope and keeps `complete: false` until all rows finish.
A failed run keeps its partial manifest and archived rows. Do not submit a partial archive as the full set.

The transaction batch produces eleven script rows, with eight successes and three refusals:

- the redemption whose recipient the submitter selects after the signature;
- the refused replay of that same entry;
- the refused entry whose signature expired;
- the void;
- the refused redemption after the void;
- a voucher that a client built with no network call;
- the four lifetimes;
- a payment in response to a signed SEP-7 request.

It also archives the supplied device redemption and its refused replay.
`node scripts/run-evidence.mjs --list` names the eleven generated transaction rows.
Add `--vouchers-only` to that list command to see its ten rows.
The command does not produce the two-phone video, the phone void, the screenshots or the merchant screen confirmation.
A person captures that evidence on two phones.

The USDC contract has its own run. Without a phone, it produces the five core
rows alone: the offline build, the lifetimes and SEP-7 do not depend on the
token, and the XLM rows prove them.

```bash
node scripts/run-sow-evidence.mjs --asset USDC
node scripts/run-sow-evidence.mjs --asset USDC --device-hash <phone-redemption-hash>
node scripts/run-evidence.mjs --asset USDC --list
```

The first command writes a new transaction directory under `scripts/out/` and
its `-confirmations` sibling. Each USDC row name starts with `usdc-`, so a USDC
row never takes the name of an XLM row. The manifest names the asset in
`assetCode`, and it records `--asset USDC` in `producedArgs`, so the
reproducibility check asks the producer for the USDC rows. Step 7 of the
reproduce path names the accounts that a USDC run needs, and the setup that
puts them in place.

The second command also takes a passkey redemption from a phone on the USDC
contract. It archives that row as `usdc-passkey-fresh`, replays its signed
entry into a `-device-replay` sibling, and confirms its webhook as
`confirm-usdc-passkey-fresh`. Start it while the signature of that voucher is
still valid.

To capture webhooks again for an existing complete transaction archive, choose a new output directory:

```bash
node scripts/run-confirmation.mjs --evidence TRANSACTION-DIRECTORY --output NEW-CONFIRMATION-DIRECTORY
```

The command includes the supplied passkey row when the transaction archive contains it.
It reads the asset from the transaction archive. For a USDC archive it confirms
`usdc-1a-success` and `usdc-8-void-success`, as `confirm-usdc-1a-success` and
`confirm-usdc-8-void-success`.

The listener reads every voucher contract that the service accepts. So
`captures/` also holds messages of the other contract and of other
redemptions in the same ledgers. The folder keeps the raw output of the
receiver. Only the rows of the manifest confirm a transaction.

The command refuses an existing output directory. Missing deliveries keep `complete: false` and return a nonzero exit status.
The lower-level `run-evidence.mjs` command produces transaction evidence without webhook captures.
Its optional `--replay-output NEW-DIRECTORY` also submits the supplied voucher replay before the generated batch.

A refused row lands on chain as a failed transaction, so each refusal is a
public hash. The command reads the diagnostic events of every refused row. It
then checks that the network refused the row for the stated reason.

### A row that a person produces on a phone

A script cannot produce a redemption that a passkey signed. A person makes one
on a phone, and carries back the hash and the words on the screen. One command
turns that into a row:

```bash
node scripts/archive-device-row.mjs <hash> --screen merchant \
  --title "Paid" --advice "the sentence under the title"
```

It reads the rest from the network: the contract, the payer, the recipient, the
amount, the voucher identifier, the ledger and the fee. It names the row after
the voucher identifier that it read, so nobody types one.

The command writes nothing until a caller adds `--write`. It first prints the
row that it would write, so a person checks the signature scheme and the
recipient before anything reaches the archive. It refuses a hash that the
network does not hold, and it refuses a figure that disagrees with the chain.

### What a script produces, and what a person produces

A script produces every row above. The payer there holds a key, so the script
signs on its own.

A script cannot produce a row whose payer is a passkey. A WebAuthn signature
needs a person, a device and a gesture, so no command creates one. A person
captures such a row, and the only value that the person supplies is the
transaction hash. The command reads the rest from the chain: the contract that
the transaction called, the payer, and the signature scheme. It refuses a row
that carries no passkey signature.

Historical passkey rows remain historical evidence. A full run requires a live
redemption on the configured contract and never carries an old device row forward.
Record the screen with `archive-device-row.mjs` as well as the transaction evidence.
The merchant feed confirms the redemption hash; it does not create another transaction.
The feed requires both `voucherId` and `txHash` query parameters on `GET /api/redemption`.
The screen confirms only an event with the submitted hash and these matching payment fields:

- voucher identifier;
- payer;
- recipient;
- amount.

The same voucher identifier can occur in separate transactions.
An app replay normally stops in simulation and produces no new on-chain hash.
The runner's failed replay has its own hash and proves a separate on-chain refusal.

To record an on-chain refusal for the same signed voucher from a phone,
first archive its successful redemption with `archive-device-row.mjs --write`.
Before the signature expires, run:

```bash
node scripts/replay-voucher.mjs /path/to/successful-row.json /path/to/new-replay-archive
```

The command reads `SUBMITTER_SECRET` from `.env` and pays the replay fee on testnet.
It preserves the signed entry and resource footprint, then submits a new transaction without simulation.
It checks the consumed-nonce refusal and archives the failed transaction with the original hash as `sourceHash`.
This transaction proves that the same voucher cannot pay again. The app attempt itself still stops in simulation.

`archive-evidence.mjs` reads transaction manifests directly under `scripts/out/`
and refreshes their row files from RPC and Horizon. It creates no transaction.
An incomplete refresh preserves a complete historical file and reports its original hash and date.
The command still exits with a failure status because the current network response is incomplete.
A complete refresh replaces the row file.

The command skips manifests with `kind: "derived-analysis"`.
Use `node scripts/analyze-fees.mjs --write` to update the fee analysis from its archived inputs.
Use the evidence runner's new output directory to produce fresh transaction evidence.

### Cited transactions that no producer makes

Some cited transactions come from a person or from a browser check. Examples
are the deployment and the initialization of the USDC contract, a faucet
payment, the earlier browser checks and the library example.
`scripts/cited-transactions.json` names each hash with one sentence. This
command archives them into `scripts/out/cited/`:

```bash
node scripts/archive-cited.mjs
node scripts/archive-cited.mjs --list
```

Only RPC returns the envelope, the result and the meta, and RPC keeps about
seven days. Run the command within seven days after a new hash enters the file.
A later run keeps each complete file that RPC can no longer refresh, and it
counts that row as complete. It exits with a nonzero status when a row holds
no complete file.

## The load check

The proof rows show that each rule holds. They do not show what a redemption
costs in steady state, and they do not show how many redemptions fit in one
ledger. A separate command answers those two questions:

```bash
node scripts/run-load-check.mjs
node scripts/run-load-check.mjs --asset USDC
```

It drives the fee-payer service. One channel account serves one transaction per
ledger, so the size of the channel pool sets the throughput. The run shows both
sides of that rule:

- twenty redemptions run one after another and reuse one channel, so they
  occupy one ledger each;
- five redemptions run at the same time through five channels, so one ledger
  carries all five.

The command archives all twenty-five transactions into
`scripts/out/load-check/`, in the same format as the proof rows. A USDC run
writes `scripts/out/load-check-usdc/`, and each of its row names starts with
`usdc-`.

A row of the load check holds only what the chain cannot say: the batch, the
attempt number, and how long the client waited. The ledger, the channel and the
fee stay out of the row, because the archived Horizon summary already carries
all three. The channel of a row is the account that submitted it.

The command then derives the figures of its own summary from the archived rows,
and it fails when the two disagree. A figure that a summary states is a label.
The same figure, derived from the archive, is a fact. The check reads the
archive alone, so it still works after a testnet reset.
