import { Operation, xdr } from '@stellar/stellar-sdk';
import { VoucherError, transferInvocation } from 'senet-voucher';
import type { SubmitResult } from '../feepayer.js';
import { TrustlineError } from '../trustline.js';
import type { RouteContext } from './router.js';
import { badRequest, requireAsset, requireString } from './transport.js';

/**
 * Pay a payee-presented request from a smart account.
 *
 * The caller sends the payment it authorized and the entry that its passkey
 * signed. **The service builds the invocation itself** and compares it against
 * the one inside the entry. A caller therefore cannot have the fee-payer carry
 * a transaction that does something other than the payment it described.
 *
 * That is the redemption route's rule in another place. Take a description,
 * build from it, and refuse when the signed artefact differs from what the
 * description produces.
 */

/** What the service answers for one payment. */
export interface PayReply extends SubmitResult {
  readonly from: string;
  readonly to: string;
  readonly assetCode: string;
  /** The amount in the smallest unit of the asset, as decimal text. */
  readonly amount: string;
}

/** Read a whole number of the asset's smallest unit from a request. */
function wholeAmount(body: Record<string, unknown>): bigint {
  const raw = requireString(body, 'amount');
  if (!/^[1-9][0-9]*$/.test(raw)) {
    throw badRequest('BAD_AMOUNT', 'amount is a whole number of the smallest unit, above zero');
  }
  return BigInt(raw);
}

/** Submit one payment that a passkey authorized. */
export async function payRoute(
  context: RouteContext,
  body: Record<string, unknown>,
): Promise<PayReply> {
  const from = requireString(body, 'from');
  const to = requireString(body, 'to');
  const amount = wholeAmount(body);
  const voucher = requireAsset(context.config.vouchers, requireString(body, 'assetCode'));
  const entryXdr = requireString(body, 'entryXdr');

  let entry: xdr.SorobanAuthorizationEntry;
  try {
    entry = xdr.SorobanAuthorizationEntry.fromXDR(entryXdr, 'base64');
  } catch {
    throw badRequest('BAD_ENTRY', 'entryXdr is not an authorization entry');
  }

  // The service builds what the description means, and compares it against
  // what the caller signed. The caller's own invocation is never used. A
  // destination that cannot receive the funds is the caller's fault, and its
  // name is the code that the caller branches on.
  let wanted: xdr.SorobanAuthorizedInvocation;
  try {
    wanted = transferInvocation(voucher, { from, to, amount, expireAt: 0 });
  } catch (caught) {
    if (caught instanceof VoucherError) throw badRequest(caught.name, caught.message);
    throw caught;
  }
  if (!entry.rootInvocation().toXDR().equals(wanted.toXDR())) {
    throw badRequest(
      'ENTRY_MISMATCH',
      'the signed authorization does not match the payment that this request describes',
    );
  }
  try {
    await context.feePayer.assertTrustline(voucher, to);
  } catch (caught) {
    if (caught instanceof TrustlineError) throw badRequest(caught.code, caught.message);
    throw caught;
  }

  const hostFunction = xdr.HostFunction.hostFunctionTypeInvokeContract(
    entry.rootInvocation().function().contractFn(),
  );
  const result = await context.feePayer.invoke(
    hostFunction,
    [entry],
    await context.feePayer.payerCeiling(from),
    to,
  );
  return { ...result, from, to, assetCode: voucher.assetCode, amount: amount.toString() };
}

/** The operation that carries one payment, for a caller that builds its own. */
export function paymentOperation(entry: xdr.SorobanAuthorizationEntry): xdr.Operation {
  return Operation.invokeHostFunction({
    func: xdr.HostFunction.hostFunctionTypeInvokeContract(
      entry.rootInvocation().function().contractFn(),
    ),
    auth: [entry],
  });
}
