# Evidence

This page lists the evidence for each deliverable. Each row says what the
evidence shows and where a reviewer finds it. A row marked **Pending** waits
for a step that a person does, and the row names that step.

Every transaction ran on the Stellar testnet. A transaction link opens the
public explorer at stellar.expert. A file link opens a file in this
repository, at https://github.com/Errorist79/senet.

Testnet can reset, and a reset removes every transaction from the explorer.
The archive under `scripts/out/` keeps the envelope, result and meta XDR of
each transaction that this page cites. The whole set ran again on 2026-12-10,
so the archive holds a recent copy of each row. A reviewer who reads this page
after a reset finds the same transactions in the archive.

The application runs at https://senet.hoodrun.io.

## Deliverable 1. USDC vouchers on the same contract code

A refusal below shows on the explorer as a failed transaction. That failure is
the proof that the network refused the voucher.

| Evidence | What it shows | Where to find it |
|---|---|---|
| USDC contract | The USDC voucher contract runs the same Wasm as the XLM voucher contract. | USDC contract [CA4DG62Y…MLXE](https://stellar.expert/explorer/testnet/contract/CA4DG62YVXYBUMBVGX4D3VTDHLEIPXWA4TLWYKLOVWGTBGO53NPEMLXE). XLM contract [CADGZVNC…GWBY](https://stellar.expert/explorer/testnet/contract/CADGZVNCAFRHJ44P33RODTVXGXCX5EMVCYFHYFMGWNFYVILC556XGWBY). Each explorer page shows the Wasm hash `c93a39a97541555caf3136dfa13dc33e1592ce492a07ad2f00d050352f98bf55`. Deployment [519588a3…](https://stellar.expert/explorer/testnet/tx/519588a30877492549b61cc868d04dd4401bd220f50147b5a20b861075218434), archive [usdc-contract-deploy.json](../scripts/out/cited/usdc-contract-deploy.json). Initialization [77b71ae5…](https://stellar.expert/explorer/testnet/tx/77b71ae5202641f93a52890b3e3138ade6d53dcf180a4487863d0a4ff7506b2c), archive [usdc-contract-init.json](../scripts/out/cited/usdc-contract-init.json). The README section [The deployed contracts](../README.md#the-deployed-contracts) lists both contracts and their limits. |
| USDC redemption | The payer signs, a second account submits, and the submitter chooses the recipient after the signature. | Transaction [1b3bd820…](https://stellar.expert/explorer/testnet/tx/1b3bd8203d917e470481a5c3f126df7ca0e1b123e5459c8b661d812949bb11d3). Archive [usdc-1a-success.json](../scripts/out/usdc-evidence/usdc-1a-success.json). |
| Second submission refused | The network refuses the same signed voucher a second time. | Transaction [f9669f64…](https://stellar.expert/explorer/testnet/tx/f9669f64e3fc6494bc645b3a79f14b55ebd6496729f1584374bed39fed9533ac). Archive [usdc-1b-double-spend-failed.json](../scripts/out/usdc-evidence/usdc-1b-double-spend-failed.json). |
| Expired voucher refused | The network refuses a USDC voucher after its signature expires. | Transaction [06559120…](https://stellar.expert/explorer/testnet/tx/0655912063a36d00da6bf8a1b35dffb7485ba6cd1176371ed35d50a5b130992c). Archive [usdc-1c-expired-host-signature-failed.json](../scripts/out/usdc-evidence/usdc-1c-expired-host-signature-failed.json). |
| USDC void | The payer redeems the voucher to their own account, so nobody else can use it. | Transaction [09331744…](https://stellar.expert/explorer/testnet/tx/093317440d886ba3cbe2e3e8ef08064d23b6d06b591fc4c964748d89a7490672). Archive [usdc-8-void-success.json](../scripts/out/usdc-evidence/usdc-8-void-success.json). |
| Redemption after the void refused | The network refuses the voided voucher. | Transaction [ab33966a…](https://stellar.expert/explorer/testnet/tx/ab33966a2c10f7e8f8df38daf8fae1baa7f1a7fc907579d541e447911b3bd177). Archive [usdc-8-after-void-failed.json](../scripts/out/usdc-evidence/usdc-8-after-void-failed.json). |
| Passkey redemption | A passkey account that holds USDC and no XLM pays 0.1 USDC. The fee-payer service pays the network fee. A browser with a virtual authenticator signed the voucher. | Transaction [a78d1065…](https://stellar.expert/explorer/testnet/tx/a78d10653cf8619a07a7ec032d1b1712f805286287c26c258cbc23720ffbcec2). Archive [app-merchant-1631997244586551156.json](../scripts/out/app-check/app-merchant-1631997244586551156.json). |
| Unknown contract refused | The library refuses a code for a contract that is not on its list, before any network request. The service applies the same list. | Test `a code for a contract that is not on the list raises UnknownContractError` in [packages/core/test/payload.test.ts](../packages/core/test/payload.test.ts). Test `the service names an entry for a contract that it does not accept UnknownContractError` in [server/test/routes.test.ts](../server/test/routes.test.ts). |
| Measured USDC fees | The fee that the network charged for each USDC request. | Section "Measured redemption fees" in [docs/security.md](security.md#measured-redemption-fees). |
| Tests in CI | The workflow builds the contract, and it runs the contract tests and the workspace tests. | Workflow [.github/workflows/ci.yml](../.github/workflows/ci.yml). Each run shows on the [Actions page](https://github.com/Errorist79/senet/actions/workflows/ci.yml). **Pending**: the link to the run on the tagged delivery commit. |
| Tagged commit | The commit that this delivery names. | **Pending**: the tag on the delivery commit. It will show on the [tags page](https://github.com/Errorist79/senet/tags). |

## Deliverable 2. The application for USDC and for an offline payer

| Evidence | What it shows | Where to find it |
|---|---|---|
| Voucher from an iPhone in airplane mode | An iPhone with no network makes a USDC voucher, and a second phone redeems it. | **Pending**: the video link and the redemption hash. The archive keeps the redemption and the refusal of the same voucher on a second submission in `scripts/out/cited/`. |
| SEP-7 payment in USDC | A passkey account pays a signed SEP-7 request for 0.5 USDC. A browser check on the server made the payment. | Transaction [f8c27095…](https://stellar.expert/explorer/testnet/tx/f8c27095d3c3cf8a2cd022818a6262875082c038fc3c10a7fb1b4c524ecd8764). Archive [pay-check-usdc-payment.json](../scripts/out/cited/pay-check-usdc-payment.json). Record [pay-check-usdc.json](../scripts/out/app-check-runs/usdc-app/pay-check-usdc.json). |
| Merchant confirmation | The merchant screen names the asset and the amount before it submits. It then confirms the payment from the event feed, and the listener sends a webhook that names USDC. | Transaction [2075e632…](https://stellar.expert/explorer/testnet/tx/2075e632e98ef734fee1a471eaadce67d6912166b09f1de3a41724275c8ce4b7). Screens [app-1-offer-usdc.png](../scripts/out/app-check-runs/usdc-app/app-1-offer-usdc.png) and [app-2-confirmed-usdc.png](../scripts/out/app-check-runs/usdc-app/app-2-confirmed-usdc.png). Webhook [webhook-usdc-6024133532394813052.json](../scripts/out/app-check-runs/usdc-app/webhook/webhook-usdc-6024133532394813052.json). Archive [app-merchant-6024133532394813052.json](../scripts/out/app-check/app-merchant-6024133532394813052.json). A browser made this run. **Pending**: the same confirmation on two phones, in the video. |
| Offline payer screen | With no network, the payer screen shows the last known ledger. It shows each balance with the time that the device read it. | Screen [offline-1-last-known-usdc.png](../scripts/out/app-check-runs/offline/offline-1-last-known-usdc.png), from a desktop browser with no network. Record [offline-check-usdc.json](../scripts/out/app-check-runs/offline/offline-check-usdc.json). **Pending**: the iPhone screenshot of the same screen, from the recording of the video. |
| USDC void from the application | The payer voids a USDC voucher from the voucher list. | Transaction [2758d560…](https://stellar.expert/explorer/testnet/tx/2758d560f952ff1319469f2ebebf3a8598934f04dbe93b782a6058553148b926). Screen [payer-4-void-usdc.png](../scripts/out/app-check-runs/usdc-app/payer-4-void-usdc.png). Archive [app-payer-2898190381653375681.json](../scripts/out/app-check/app-payer-2898190381653375681.json). |

## Deliverable 3. The library, the documents and the demonstration

| Evidence | What it shows | Where to find it |
|---|---|---|
| npm package | The library `senet-voucher` 0.1.0 on the npm registry. npm refused the name `senet` because it is too similar to existing packages, so the library is published as `senet-voucher`. | https://www.npmjs.com/package/senet-voucher, version 0.1.0, published on 2026-12-02 from commit `ad005cb`, git tag `senet-voucher-v0.1.0`. The source is in [packages/core](../packages/core/README.md). |
| Example run | One command creates a test account, signs a USDC voucher and redeems it on testnet. | Example [examples/usdc-voucher](../examples/usdc-voucher/README.md). A run on a second, clean machine (Ubuntu 24.04 on WSL2, Node 22.22.2) from a fresh clone, with an empty npm cache: [output](../scripts/out/example-run/example-clean-machine-2026-12-10.txt), transaction [058ce3a6…](https://stellar.expert/explorer/testnet/tx/058ce3a69ac9eec5d367ddec9c4ad4171204960366ba56a61746fac28988f575), archive [example-usdc-redemption-clean-machine.json](../scripts/out/cited/example-usdc-redemption-clean-machine.json). An earlier run on the server: [output](../scripts/out/example-run/example-npm-2026-12-02.txt), transaction [f6bb4229…](https://stellar.expert/explorer/testnet/tx/f6bb42293022874088836f89c434cde8e96270bb00f6074d19d7d99d67811863). |
| Integration guide | How a wallet shows a voucher, and how a point of sale reads one and accepts the webhook. | [docs/integration.md](integration.md). |
| Protocol note | The asset rule, and the staleness rule with its derivation. | [docs/protocol.md](protocol.md), sections "Assets" and "The staleness rule". |
| Security note | Each threat with its control and its test, and the limits that remain. | [docs/security.md](security.md). |
| Demonstration video | Each step on two phones, with the hash of each transaction. | **Pending**: the video link and its list of hashes. |
| Evidence archive | The XDR of every cited transaction, and one command that runs the whole set again. | The run of 2026-12-10 is in [scripts/out/delivery-2026-12-10](../scripts/out/delivery-2026-12-10/delivery.json), from commit `3c4e9df`. Every part of the run completed. The command is `npm run delivery-evidence`, and the README section [The evidence archive](../README.md#the-evidence-archive) describes it. Transactions that no other command produces stay in [scripts/out/cited](../scripts/out/cited/manifest.json), and [scripts/cited-transactions.json](../scripts/cited-transactions.json) names each one. The `scope` in `delivery.json` is `partial`, because that run had no phone redemption. The iPhone redemption goes to `scripts/out/cited/` after the recording. |
