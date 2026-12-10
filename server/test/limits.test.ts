import assert from 'node:assert/strict';
import test from 'node:test';
import {
  DEPLOYED_MAX_AMOUNT,
  DEPLOYED_MAX_TTL_LEDGERS,
  LIFETIMES,
  TESTNET_USDC_CONFIG,
  TESTNET_XLM_CONFIG,
} from 'senet-voucher';
import { ContractLimitsMismatchError, assertContractLimits } from '../src/index.js';
import type { ContractLimits } from '../src/index.js';

/** Limits with a chosen lifetime ceiling, and the amount cap that agrees. */
function limitsWith(maxTtlLedgers: number): ContractLimits {
  return { maxAmount: DEPLOYED_MAX_AMOUNT, maxTtlLedgers };
}

test('a contract that matches its configuration passes', () => {
  assert.doesNotThrow(() =>
    assertContractLimits(TESTNET_XLM_CONFIG, limitsWith(DEPLOYED_MAX_TTL_LEDGERS)),
  );
  assert.doesNotThrow(() =>
    assertContractLimits(TESTNET_USDC_CONFIG, limitsWith(DEPLOYED_MAX_TTL_LEDGERS)),
  );
});

test('a contract with a shorter ceiling stops the service', () => {
  // The payer would sign a 12 hour voucher that the contract then refuses.
  assert.throws(
    () => assertContractLimits(TESTNET_USDC_CONFIG, limitsWith(LIFETIMES['1h'])),
    (error: unknown) => {
      assert.ok(error instanceof ContractLimitsMismatchError);
      assert.equal(error.limit, 'max_ttl_ledgers');
      assert.equal(error.deployed, String(LIFETIMES['1h']));
      assert.equal(error.expected, String(DEPLOYED_MAX_TTL_LEDGERS));
      // The refusal names the contract that disagrees, and not the other one.
      assert.equal(error.contractId, TESTNET_USDC_CONFIG.contractId);
      return true;
    },
  );
});

test('a contract with a longer ceiling also stops the service', () => {
  // The two numbers must agree. A longer ceiling means this build offers less
  // than the contract allows, and the disagreement is still a defect.
  assert.throws(
    () => assertContractLimits(TESTNET_XLM_CONFIG, limitsWith(DEPLOYED_MAX_TTL_LEDGERS + 1)),
    ContractLimitsMismatchError,
  );
});

test('the longest lifetime on offer equals the ceiling that the check reads', () => {
  assert.equal(TESTNET_XLM_CONFIG.maxTtlLedgers, LIFETIMES['12h']);
  assert.equal(TESTNET_USDC_CONFIG.maxTtlLedgers, LIFETIMES['12h']);
});

test('a contract with another amount cap stops the service', () => {
  assert.throws(
    () =>
      assertContractLimits(TESTNET_XLM_CONFIG, {
        maxAmount: DEPLOYED_MAX_AMOUNT + 1n,
        maxTtlLedgers: DEPLOYED_MAX_TTL_LEDGERS,
      }),
    (error: unknown) => {
      assert.ok(error instanceof ContractLimitsMismatchError);
      assert.equal(error.limit, 'max_amount');
      assert.equal(error.deployed, (DEPLOYED_MAX_AMOUNT + 1n).toString());
      return true;
    },
  );
});

test('each contract meets its own configuration, and not the configuration of the other', () => {
  // The same limits pass against one configuration and fail against another.
  // The check therefore reads the cap of the configuration that it receives.
  const smallerUsdc = { ...TESTNET_USDC_CONFIG, maxAmount: DEPLOYED_MAX_AMOUNT / 10n };
  const deployed = limitsWith(DEPLOYED_MAX_TTL_LEDGERS);
  assert.doesNotThrow(() => assertContractLimits(TESTNET_XLM_CONFIG, deployed));
  assert.throws(() => assertContractLimits(smallerUsdc, deployed), ContractLimitsMismatchError);
});
