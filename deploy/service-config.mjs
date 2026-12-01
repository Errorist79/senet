// The voucher contracts that a running service names, in the shape that the
// library takes.

/**
 * Turn the reply of `/api/config` into one library configuration for each
 * contract.
 *
 * The reply carries the largest amount as text, because JSON holds no integer
 * of that size without a loss.
 */
export function voucherConfigs(reply) {
  const contracts = reply?.contracts;
  if (!Array.isArray(contracts) || contracts.length === 0) {
    throw new Error('the service names no voucher contract');
  }
  return contracts.map((one) => {
    if (typeof one?.contractId !== 'string' || !one.contractId.startsWith('C')
        || typeof one.tokenId !== 'string' || typeof one.assetCode !== 'string'
        || (one.assetIssuer !== null && typeof one.assetIssuer !== 'string')
        || typeof one.maxAmount !== 'string' || !Number.isSafeInteger(one.maxTtlLedgers)) {
      throw new Error(`the service names a contract that this check cannot read: ${JSON.stringify(one)}`);
    }
    return {
      network: reply.network,
      contractId: one.contractId,
      tokenId: one.tokenId,
      assetCode: one.assetCode,
      assetIssuer: one.assetIssuer,
      maxAmount: BigInt(one.maxAmount),
      maxTtlLedgers: one.maxTtlLedgers,
    };
  });
}
