import { StrKey } from '@stellar/stellar-sdk';
import type { VoucherConfig } from 'senet-voucher';
import type { Trustline, TrustlineReader } from './horizon.js';

/**
 * The refusal before a transfer of a classic asset to an account that cannot
 * receive it.
 *
 * A classic `G` account receives a classic asset only through a trustline that
 * its issuer authorizes. Without one, the token contract refuses the transfer
 * on chain. The simulation would then report a token error. The service would
 * read that error as a payer without funds, which sends the person to the
 * wrong fix.
 */

/** Why the recipient cannot receive the asset. */
export type TrustlineRefusalCode = 'RECIPIENT_NO_TRUSTLINE' | 'RECIPIENT_TRUSTLINE_NOT_AUTHORIZED';

/** The recipient cannot receive the asset, and the service refuses before the network. */
export class TrustlineError extends Error {
  constructor(
    readonly code: TrustlineRefusalCode,
    readonly recipient: string,
    readonly assetCode: string,
  ) {
    super(
      code === 'RECIPIENT_NO_TRUSTLINE'
        ? `${recipient} holds no trustline for ${assetCode}, so it cannot receive it. ` +
            `Add the trustline, or choose a contract address as the recipient.`
        : `the issuer of ${assetCode} does not authorize the trustline of ${recipient}, ` +
            `so it cannot receive it.`,
    );
    this.name = 'TrustlineError';
  }
}

/**
 * Find why a recipient cannot receive the asset of one contract, or give nothing.
 *
 * The check applies only to a classic asset and a `G` recipient that is not
 * the issuer:
 *
 * - The native asset needs no trustline.
 * - A contract address keeps its balance inside the token contract, with no
 *   trustline.
 * - The issuer holds no trustline for its own asset, and the asset contract
 *   accepts a transfer to it. Release v30.0.1 of `rs-soroban-env` does this in
 *   `soroban-env-host/src/builtin_contracts/stellar_asset_contract/balance.rs`,
 *   lines 382 to 386 and 787 to 793.
 *
 * A reader that fails proves nothing, so the check then gives nothing. The
 * simulation still judges the transfer. A refusal on a Horizon outage would
 * stop every transfer of the asset.
 */
export async function trustlineRefusal(
  voucher: VoucherConfig,
  recipient: string,
  read: TrustlineReader,
): Promise<TrustlineRefusalCode | null> {
  const issuer = voucher.assetIssuer;
  if (issuer === null || recipient === issuer) return null;
  if (!StrKey.isValidEd25519PublicKey(recipient)) return null;
  let trustline: Trustline | null;
  try {
    trustline = await read(recipient, voucher.assetCode, issuer);
  } catch {
    return null;
  }
  if (trustline === null) return 'RECIPIENT_NO_TRUSTLINE';
  return trustline.authorized ? null : 'RECIPIENT_TRUSTLINE_NOT_AUTHORIZED';
}

/** Refuse a recipient that cannot receive the asset of one contract. */
export async function assertTrustline(
  voucher: VoucherConfig,
  recipient: string,
  read: TrustlineReader,
): Promise<void> {
  const code = await trustlineRefusal(voucher, recipient, read);
  if (code !== null) throw new TrustlineError(code, recipient, voucher.assetCode);
}
