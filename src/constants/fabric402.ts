'use strict';

/** Must match `@fabric/http` middlewares (`functions/fabricDocumentPayment402.js`). */
export const FABRIC_PAYMENT_REQUEST_HEADER = 'x-fabric-payment-request';

/** Extension pages only: list or dismiss queued payment requests. */
export const FABRIC_PAYMENTS_LIST = 'FABRIC_PAYMENTS_LIST';
export const FABRIC_PAYMENT_DISMISS = 'FABRIC_PAYMENT_DISMISS';
/** chrome.storage.session: queued payment requests (one per site). */
export const FABRIC_PENDING_PAYMENTS_KEY = 'fabric.payments.pending';
/** Notification id prefix for a queued payment request. */
export const PAYMENT_NOTIFICATION_PREFIX = 'passport-payment:';
