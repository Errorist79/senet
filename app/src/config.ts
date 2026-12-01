/**
 * What the application knows before it asks the service.
 *
 * The voucher contracts are not here. The library carries the list of accepted
 * contracts, and the build reads and signs every voucher with that list. The
 * service names the network, the RPC address and the account code, and the
 * application reads them once at start.
 */

/** Where the service answers. The same origin serves it, behind any host. */
export const API_BASE = '/api';

/** The name that the application shows, and that a device installs it under. */
export const APP_NAME = 'Senet';

/**
 * The refusal when the service names other voucher contracts than this build.
 *
 * The build reads a code with its own list, and the service redeems with its
 * list. Two lists can give one code two meanings, so neither screen acts.
 */
export const CONTRACTS_DISAGREE = {
  code: 'CONTRACTS_DISAGREE',
  message:
    'The service names other voucher contracts than this application. ' +
    'Do not mint or take a voucher. Tell the operator.',
} as const;

/** Keys in the browser's local storage. One place, so a rename orphans nothing. */
export const STORAGE = {
  // A record under the old key `senet.account` names an account on the old
  // wallet code, and the service no longer accepts that code. The new key makes
  // such a record read as absent, so the device offers a new account.
  account: 'senet.account.v2',
  chain: 'senet.chain',
  ledger: 'senet.ledger',
  merchant: 'senet.merchant',
  vouchers: 'senet.vouchers',
} as const;

/**
 * How often the application reads the ledger while it has a network.
 *
 * A device that mints a voucher offline counts forward from this reading, so a
 * stale reading costs accuracy. Twelve seconds is short next to the shortest
 * lifetime on offer, and long enough to keep the application a quiet client.
 */
export const LEDGER_REFRESH_MS = 12_000;

/** How long the application waits for one service reply, in milliseconds. */
export const REQUEST_TIMEOUT_MS = 130_000;

/**
 * The camera frame that the scanner asks for, in pixels.
 *
 * A page that names no size gets 640 by 480 at 30 frames a second, because
 * the browser puts that request in for the page. The number is not a limit of
 * the camera: the same cameras report a width up to 4032.
 *
 * The size decides whether a camera can read a code at all. A voucher is a
 * version 23 symbol. That symbol is 109 modules, and 117 modules with its
 * quiet zone.
 *
 * A person holds the two phones about a quarter of a metre apart. The code
 * then covers about a quarter of the width of the picture. In a frame 480
 * pixels wide, that is about one pixel for each module. A decoder needs about
 * three. In a frame 1920 pixels wide, it is about four.
 *
 * The request is an `ideal` one. A camera that cannot give this size gives the
 * nearest size that it has, and the scanner still opens.
 */
export const SCAN_FRAME_WIDTH = 1920;
export const SCAN_FRAME_HEIGHT = 2560;

/**
 * Camera frames that the scanner decodes each second.
 *
 * A decode costs real work on a phone. A camera at a screen also holds still
 * for far longer than a tenth of a second. Ten reads per second finds a code
 * as fast as a person aims, and it leaves the device cool.
 */
export const SCAN_FPS = 10;

/**
 * Where the deployment states which build it serves.
 *
 * The application shows this on the screen, so a person compares the phone
 * against the origin without a translation between two forms. The worker holds
 * the answer in the same cache as the rest of the build. The identity therefore
 * names the build that a person runs, and not the build that the origin now
 * serves.
 */
export const RELEASE_PATH = '/release.json';

/** How much of a commit a person reads, which is the usual short form. */
export const BUILD_ID_LENGTH = 7;

/**
 * How often the merchant screen asks the feed whether the chain confirmed.
 *
 * A ledger closes about every five seconds, and the listener polls the chain
 * every two. A confirmation therefore arrives within a few seconds of a
 * submission. One second keeps the screen close behind that. A shorter
 * interval asks the service a question that it cannot answer any faster.
 */
export const CONFIRM_POLL_MS = 1_000;

/**
 * How long the merchant screen waits for that confirmation.
 *
 * The redeem route already waits for the transaction result, so the payment
 * sits in a ledger before the screen starts waiting at all. What remains is
 * the listener noticing it, which takes up to one poll of two seconds plus
 * the network. Two to five seconds is the ordinary case.
 *
 * Twenty seconds is four to ten times that. An ordinary payment therefore
 * never reaches the end of the wait. Twenty seconds is also short enough that
 * a check reaches the end on purpose. A state that no check can reach is a
 * state that a person meets first.
 *
 * A merchant at a counter also learns nothing from a screen that says
 * `waiting` for two minutes. A longer bound is worse for that person, as well
 * as untestable.
 */
export const CONFIRM_TIMEOUT_MS = 20_000;

/** The width that a code is drawn at, in CSS pixels. One value, two screens. */
export const CODE_SIZE = 320;
