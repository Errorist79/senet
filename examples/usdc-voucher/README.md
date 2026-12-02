# Example: one USDC voucher on testnet

This example uses the published `senet-voucher` package. One command creates the
accounts, signs a USDC voucher, and redeems it on Stellar testnet. It runs on
testnet only. It uses no key that you supply, and it moves no real funds.

## Requirements

- Node 22.14.0 or later.
- A network connection to the public testnet services: friendbot, Stellar RPC
  and Horizon.

## Run it

In this folder, run this command:

```
npm install && npm start
```

The command installs the dependencies, and then it runs the example. `npm
start` alone cannot install them. A start script that called npm again would
hide the install step, and a reader could not see where the packages came
from.

The folder is not a part of the repository workspaces. `npm install` therefore
installs `senet-voucher` 0.1.0 and `@stellar/stellar-sdk` 16.4.1 from the npm
registry, as an application would. A second run can use `npm start` alone.

## What the command does

1. It creates three accounts: a payer, a submitter and a merchant. Friendbot
   funds each one with XLM.
2. It adds a USDC trustline to the payer and to the merchant. The submitter
   holds no USDC, so it needs no trustline.
3. It buys 1 USDC for the payer on the testnet order book. The payer pays XLM
   through a path payment of the type `pathPaymentStrictReceive`.
4. The payer signs a voucher for 1 USDC with its ed25519 key. The command uses
   `signVoucher` and `ed25519Signer`, and `encodeVoucher` gives the bytes of
   the QR code.
5. The merchant reads the bytes with `decodeVoucher` and the list
   `TESTNET_CONFIGS`. It reads the current ledger and checks the remaining
   life with `assertRemainingLife`.
6. The submitter builds the `redeem` call with `redeemArgs`, and it names the
   merchant as the recipient. It simulates the transaction, signs it as the
   source account and submits it.

The command prints each step, the hash of each transaction and a link to the
redemption on the explorer. It ends with the USDC balance of the merchant.

The payer signs no transaction in step 6. The submitter pays the network fee,
and the merchant signs nothing.

## When the command stops

Any failure stops the command with exit status 1, and the last line names the
error. A refusal from the library names its error class, for example
`RemainingLifeError`.

The USDC faucet of Circle, `https://faucet.circle.com`, asks a person to solve
a reCAPTCHA, so a script cannot use it. This command therefore buys USDC on the
order book. When the order book holds no path from XLM to USDC, the command
stops with `NoUsdcPathError`. Run the command again later.

## License

Apache License 2.0.
