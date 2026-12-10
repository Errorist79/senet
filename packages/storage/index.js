/**
 * Keys in the browser's local storage, under which the application keeps its
 * records.
 *
 * The application writes these records. The deployment check and the browser
 * checks read them, and they also write records for a test. A second copy of a
 * key would let a check read a record that the application no longer writes.
 *
 * The three readers run as a browser bundle, as plain Node modules and as
 * compiled server tools. This private workspace package is plain JavaScript
 * with a declaration file beside it. Each reader loads it through the
 * workspace link in `node_modules`, and nothing builds it first. The keys
 * belong to the application, so the public library does not carry them.
 */
export const STORAGE_KEYS = Object.freeze({
  // The last balance that the service reported, for each account and asset,
  // with the time that it arrived.
  balances: 'senet.balances',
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
});
