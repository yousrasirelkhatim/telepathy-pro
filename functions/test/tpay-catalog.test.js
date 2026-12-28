'use strict';

// Run: cd functions && npm test   (node --test, no extra dependencies)

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');

const tpay = require('../tpay');
const catalog = require('../catalog');

const CFG = { publicKey: 'PUBKEY123', privateKey: 'private-secret-key' };

/** Reverse of the documented encryptParams(), to prove the format round-trips. */
function decryptParams(privateKey, b64) {
  const buf = Buffer.from(b64, 'base64');
  const salt = buf.subarray(0, 16);
  const derived = crypto.pbkdf2Sync(Buffer.from(privateKey, 'utf8'), salt, 100000, 48, 'sha256');
  const decipher = crypto.createDecipheriv('aes-256-cbc', derived.subarray(0, 32), derived.subarray(32, 48));
  return Buffer.concat([decipher.update(buf.subarray(16)), decipher.final()]).toString('utf16le');
}

test('SDK signature = PublicKey:Base64(salt+AES-256-CBC(UTF-16LE params))', () => {
  const sig = tpay.buildSdkSignature(CFG, 'pay-btn', 'ar');
  assert.ok(sig.startsWith('PUBKEY123:'));
  const plain = decryptParams(CFG.privateKey, sig.slice('PUBKEY123:'.length));
  assert.match(plain, /^UUID=[0-9a-f-]{36}&Timestamp=\d{4}-\d\d-\d\dT[\d:.]+Z&Language=ar&PaymentElementId=pay-btn$/);
});

function signedNotification(overrides) {
  const p = {
    action: 'TransactionStatusUpdate',
    paymentTransactionStatusCode: 'PaymentCompletedSuccessfully',
    transactionId: '12345678901',
    msisdn: 'ENCRYPTED',
    amount: '150',
    currencyCode: 'EGP',
    paymentDate: '2026-01-26 13:49:17Z',
    productCatalogName: 'teleplay',
    productId: 'single',
    smsID: '0',
    messagebody: '',
    orderInfo: 'X-1',
    paymentProviderCode: '60202',
    ...overrides,
  };
  p.digest = tpay.expectedDigest(CFG, p);
  return p;
}

test('notification message follows the documented field order', () => {
  const p = signedNotification();
  assert.equal(
    tpay.notificationMessage(p),
    'TransactionStatusUpdatePaymentCompletedSuccessfully12345678901ENCRYPTED150EGP2026-01-26 13:49:17Zteleplaysingle' +
      'X-160202'
  );
});

test('valid digest verifies; tampering is rejected', () => {
  const p = signedNotification();
  assert.equal(tpay.verifyNotificationDigest(p, CFG), true);
  assert.equal(tpay.verifyNotificationDigest({ ...p, amount: '1' }, CFG), false);
  assert.equal(tpay.verifyNotificationDigest({ ...p, digest: 'OTHERKEY:' + p.digest.split(':')[1] }, CFG), false);
  assert.equal(tpay.verifyNotificationDigest({ ...p, digest: '' }, CFG), false);
  assert.equal(tpay.verifyNotificationDigest(p, { publicKey: 'PUBKEY123', privateKey: '' }), false);
});

test('hex part of the digest is case-insensitive', () => {
  const p = signedNotification();
  const [pk, hex] = p.digest.split(':');
  assert.equal(tpay.verifyNotificationDigest({ ...p, digest: `${pk}:${hex.toUpperCase()}` }, CFG), true);
});

test('status classification uses the documented codes', () => {
  assert.equal(tpay.classifyStatus('PaymentCompletedSuccessfully'), 'success');
  assert.equal(tpay.classifyStatus('SucceededAndFailedToContactMerchant'), 'success');
  assert.equal(tpay.classifyStatus('0'), 'success');
  assert.equal(tpay.classifyStatus('VerificationCodeSent'), 'pending');
  assert.equal(tpay.classifyStatus('PendingTransaction'), 'pending');
  assert.equal(tpay.classifyStatus('NotEnoughCredit'), 'failed');
  assert.equal(tpay.classifyStatus('TransactionCancelledByUser'), 'failed');
  assert.equal(tpay.classifyStatus(''), 'failed');
});

test('Egypt MSISDN normalization matches the operator regex', () => {
  assert.equal(tpay.normalizeEgyptMsisdn('01012345678'), '201012345678');
  assert.equal(tpay.normalizeEgyptMsisdn('+20 115 123 4567'), '201151234567');
  assert.equal(tpay.normalizeEgyptMsisdn('00201221234567'), '201221234567');
  assert.equal(tpay.normalizeEgyptMsisdn('01312345678'), '');
  assert.equal(tpay.normalizeEgyptMsisdn('12345'), '');
});

test('price formatting', () => {
  assert.equal(tpay.formatPrice(150), '150');
  assert.equal(tpay.formatPrice(127.5), '127.50');
});

function fakeDb(packages) {
  return {
    ref(path) {
      return {
        once: async () => {
          const id = path.split('/')[1];
          const v = packages ? packages[id] : null;
          return { val: () => (v === undefined ? null : v) };
        },
      };
    },
  };
}

test('catalog: client price/quantities are overwritten by the admin package', async () => {
  const db = fakeDb({ individual: { name: 'فردي', price: 150, currency: 'EGP', codesCount: 99, sessionsPerCode: 5 } });
  const order = { packageId: 'individual', price: 1, codesCount: 100, sessionsPerCode: 50, currency: 'USD' };
  const { patch } = await catalog.applyCatalogToOrder(db, order);
  assert.equal(order.price, 150);
  assert.equal(order.currency, 'EGP');
  assert.equal(order.codesCount, 1);
  assert.equal(order.sessionsPerCode, 5);
  assert.deepEqual(Object.keys(patch).sort(),
    ['codesCount', 'currency', 'packageId', 'packageName', 'packageType', 'price', 'sessionsPerCode']);
});

test('catalog: admin price change is picked up without deploy', async () => {
  const db = fakeDb({ individual: { price: 175, currency: 'EGP', sessionsPerCode: 5 } });
  const order = { packageId: 'individual', price: 150 };
  await catalog.applyCatalogToOrder(db, order);
  assert.equal(order.price, 175);
});

test('catalog: falls back to 150 EGP / 5 sessions when the node is missing or bad', async () => {
  const order = { packageId: 'individual' };
  await catalog.applyCatalogToOrder(fakeDb({}), order);
  assert.equal(order.price, 150);
  assert.equal(order.sessionsPerCode, 5);

  const bad = { packageId: 'individual' };
  await catalog.applyCatalogToOrder(fakeDb({ individual: { price: -3, currency: 'egp pounds', sessionsPerCode: 0 } }), bad);
  assert.equal(bad.price, 150);
  assert.equal(bad.currency, 'EGP');
  assert.equal(bad.sessionsPerCode, 5);
});

test('catalog: other package ids are rejected', async () => {
  await assert.rejects(
    catalog.applyCatalogToOrder(fakeDb({}), { packageId: 'business-100' }),
    (e) => e.code === 'package_not_available'
  );
});

test('amountsMatch', () => {
  assert.equal(catalog.amountsMatch('150', 150), true);
  assert.equal(catalog.amountsMatch('150.00', 150), true);
  assert.equal(catalog.amountsMatch('149.99', 150), false);
  assert.equal(catalog.amountsMatch('', 150), false);
});
