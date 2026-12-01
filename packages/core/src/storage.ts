/**
 * Keys in the browser's local storage, under which the application keeps its
 * records.
 *
 * The application writes these records. The deployment check and the browser
 * checks read them, and they also write records for a test. These three run as
 * a browser bundle, as plain Node modules and as compiled server tools. This
 * library is the one module that all three already import. A second copy of a
 * key would let a check read a record that the application no longer writes.
 */
export const STORAGE_KEYS = {
  // A record under the old key `senet.account` names an account on the old
  // wallet code, and the service no longer accepts that code. The new key makes
  // such a record read as absent, so the device offers a new account.
  account: 'senet.account.v2',
  chain: 'senet.chain',
  ledger: 'senet.ledger',
  merchant: 'senet.merchant',
  // A record under the old key `senet.vouchers` names its amount with an older
  // field and can omit its contract. The new key makes such a record read as
  // absent.
  vouchers: 'senet.vouchers.v2',
} as const;
