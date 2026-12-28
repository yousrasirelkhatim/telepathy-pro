'use strict';

/**
 * TPAY Mobile — one-time WALLET payments (Egypt).
 *
 * Everything here follows docs.tpay.me as read on 2026-12-28:
 *  - SDK auth signature  → guide/integration/code/one-time (example server.js)
 *  - One-time callback   → guide/integration/resources/notifications
 *                           (TransactionStatusUpdate + digest construction)
 *  - Status codes        → guide/integration/resources/error-codes
 *
 * Secrets come from the environment only (never RTDB, never the frontend):
 *   TPAY_PUBLIC_KEY, TPAY_PRIVATE_KEY
 *
 * Things the docs do NOT specify and that must be confirmed with TPAY during
 * onboarding are marked "CONFIRM WITH TPAY".
 */

const crypto = require('crypto');

function tpayConfig() {
  return {
    publicKey: String(process.env.TPAY_PUBLIC_KEY || '').trim(),
    privateKey: String(process.env.TPAY_PRIVATE_KEY || '').trim(),
  };
}

function isConfigured(cfg) {
  cfg = cfg || tpayConfig();
  return !!(cfg.publicKey && cfg.privateKey);
}

// ---------------------------------------------------------------------------
// 1) SDK auth signature (the SDK script calls our auth endpoint on load)
// ---------------------------------------------------------------------------

/**
 * Exact port of the documented encryptParams():
 *   plaintext = UUID=…&Timestamp=…&Language=…&PaymentElementId=…
 *   PBKDF2-SHA256(privateKey utf8, random 16-byte salt, 100000 iters, 48 bytes)
 *   key = bytes 0–31, iv = bytes 32–47, AES-256-CBC over UTF-16LE plaintext
 *   output = Base64(salt + ciphertext)
 */
function encryptParams(privateKey, elementId, language) {
  const uniqueId = crypto.randomUUID();
  const timestamp = new Date().toISOString();
  const plaintext = `UUID=${uniqueId}&Timestamp=${timestamp}&Language=${language}&PaymentElementId=${elementId}`;
  const salt = crypto.randomBytes(16);
  const derived = crypto.pbkdf2Sync(Buffer.from(privateKey, 'utf8'), salt, 100000, 48, 'sha256');
  const key = derived.subarray(0, 32);
  const iv = derived.subarray(32, 48);
  const cipher = crypto.createCipheriv('aes-256-cbc', key, iv);
  const encrypted = Buffer.concat([cipher.update(Buffer.from(plaintext, 'utf16le')), cipher.final()]);
  return Buffer.concat([salt, encrypted]).toString('base64');
}

/** Returns "PublicKey:EncryptedParams" — the value the SDK expects as `signature`. */
function buildSdkSignature(cfg, elementId, language) {
  return `${cfg.publicKey}:${encryptParams(cfg.privateKey, elementId, language)}`;
}

// ---------------------------------------------------------------------------
// 2) TransactionStatusUpdate notification (server-to-server, authoritative)
// ---------------------------------------------------------------------------

/**
 * Documented digest:
 *   digest  = PublicKey + ":" + HexString(HMACSHA256(PrivateKey, message))
 *   message = action + paymentTransactionStatusCode + transactionId + msisdn
 *           + amount + currencyCode + paymentDate + productCatalogName
 *           + productId + moMessageBody + orderInfo + paymentProviderCode
 * The payload names the body field `messagebody`; the formula calls it
 * `moMessageBody` — we accept either. Missing optional fields count as "".
 */
function notificationMessage(p) {
  const v = (k) => (p[k] === undefined || p[k] === null ? '' : String(p[k]));
  const body = p.moMessageBody !== undefined ? v('moMessageBody') : v('messagebody');
  return v('action') + v('paymentTransactionStatusCode') + v('transactionId') + v('msisdn') +
    v('amount') + v('currencyCode') + v('paymentDate') + v('productCatalogName') +
    v('productId') + body + v('orderInfo') + v('paymentProviderCode');
}

function expectedDigest(cfg, params) {
  const hex = crypto.createHmac('sha256', cfg.privateKey).update(notificationMessage(params), 'utf8').digest('hex');
  return `${cfg.publicKey}:${hex}`;
}

function verifyNotificationDigest(params, cfg) {
  cfg = cfg || tpayConfig();
  const received = String((params && params.digest) || '');
  if (!received || !isConfigured(cfg)) return false;
  const sep = received.indexOf(':');
  if (sep < 0) return false;
  // Public-key part must match exactly; the HMAC hex part is compared
  // case-insensitively and in constant time.
  if (received.slice(0, sep) !== cfg.publicKey) return false;
  const expectedHex = expectedDigest(cfg, params).slice(cfg.publicKey.length + 1);
  const a = Buffer.from(received.slice(sep + 1).toLowerCase(), 'utf8');
  const b = Buffer.from(expectedHex, 'utf8');
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

// Payment Transaction Status Codes (error-codes page). Callbacks may carry the
// name or the numeric code, so both are listed.
const SUCCESS_STATUSES = new Set([
  'PaymentCompletedSuccessfully', '0',
  // "Payment succeeded but notification failed (treat as success)"
  'SucceededAndFailedToContactMerchant', '100',
]);
const PENDING_STATUSES = new Set([
  'VerificationCodeSent', '10',
  'PendingTransaction', '21',
]);

/** 'success' | 'pending' | 'failed' */
function classifyStatus(code) {
  const c = String(code || '').trim();
  if (SUCCESS_STATUSES.has(c)) return 'success';
  if (PENDING_STATUSES.has(c)) return 'pending';
  return 'failed';
}

/** Merges query string + body (TPAY's sample is a query string; method not documented). */
function collectParams(req) {
  const out = {};
  const add = (src) => {
    if (!src || typeof src !== 'object') return;
    Object.keys(src).forEach((k) => {
      const val = src[k];
      if (val === undefined || val === null || typeof val === 'object') return;
      out[k] = String(val);
    });
  };
  add(req.query);
  add(req.body);
  return out;
}

/** Egypt wallet operators (Egyptian operators policy page). */
const EGYPT_OPERATORS = Object.freeze([
  { code: '60202', name: 'Vodafone', nameAr: 'فودافون' },
  { code: '60201', name: 'Orange', nameAr: 'أورانج' },
  { code: '60203', name: 'Etisalat', nameAr: 'اتصالات' },
  { code: '60204', name: 'WE', nameAr: 'المصرية للاتصالات (WE)' },
]);

/** Egypt MSISDN pattern from the operators policy: ^201[0-2,5]\d{8}$ */
function normalizeEgyptMsisdn(raw) {
  let d = String(raw || '').replace(/\D/g, '');
  if (d.startsWith('0020')) d = d.slice(2);
  if (d.startsWith('01') && d.length === 11) d = '2' + d;
  return /^201[0125]\d{8}$/.test(d) ? d : '';
}

/** TPAY wants the price as a decimal string (docs sample: price: '9.99'). */
function formatPrice(n) {
  const v = Math.round(Number(n) * 100) / 100;
  return Number.isInteger(v) ? String(v) : v.toFixed(2);
}

module.exports = {
  tpayConfig,
  isConfigured,
  encryptParams,
  buildSdkSignature,
  notificationMessage,
  expectedDigest,
  verifyNotificationDigest,
  classifyStatus,
  collectParams,
  EGYPT_OPERATORS,
  normalizeEgyptMsisdn,
  formatPrice,
};
