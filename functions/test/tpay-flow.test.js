'use strict';

// End-to-end test of the real functions/index.js TPAY + catalog code paths
// against an in-memory RTDB. firebase-admin / firebase-functions / stripe are
// stubbed so this runs with plain `node --test` (no emulator, no network).

const test = require('node:test');
const assert = require('node:assert/strict');
const Module = require('module');

// ------------------------------------------------------------ in-memory RTDB
function makeDb() {
  let root = {};
  const parts = (p) => String(p || '').split('/').filter(Boolean);
  const clone = (v) => (v === undefined ? null : JSON.parse(JSON.stringify(v)));
  function get(p) {
    let cur = root;
    for (const k of parts(p)) {
      if (cur === null || typeof cur !== 'object' || !(k in cur)) return null;
      cur = cur[k];
    }
    return clone(cur);
  }
  function prune(obj) {
    if (obj === null || typeof obj !== 'object') return obj;
    for (const k of Object.keys(obj)) {
      obj[k] = prune(obj[k]);
      if (obj[k] === null || (typeof obj[k] === 'object' && !Object.keys(obj[k]).length)) delete obj[k];
    }
    return obj;
  }
  function set(p, val) {
    const ks = parts(p);
    if (!ks.length) { root = clone(val) || {}; return; }
    let cur = root;
    for (const k of ks.slice(0, -1)) {
      if (cur[k] === null || typeof cur[k] !== 'object') cur[k] = {};
      cur = cur[k];
    }
    cur[ks[ks.length - 1]] = clone(val);
    prune(root);
  }
  const snap = (v) => ({ val: () => v, exists: () => v !== null });
  function ref(p) {
    const base = parts(p).join('/');
    const join = (sub) => [base, ...parts(sub)].filter(Boolean).join('/');
    return {
      once: async () => snap(get(base)),
      set: async (v) => set(base, v),
      remove: async () => set(base, null),
      update: async (obj) => { for (const k of Object.keys(obj)) set(join(k), obj[k]); },
      transaction: async (fn) => {
        const next = fn(get(base));
        if (next === undefined) return { committed: false, snapshot: snap(get(base)) };
        set(base, next);
        return { committed: true, snapshot: snap(get(base)) };
      },
      child: (sub) => ref(join(sub)),
    };
  }
  return { ref, _get: get, _set: set };
}

const db = makeDb();

// ------------------------------------------------------------ module stubs
class HttpsError extends Error {
  constructor(code, message) { super(message); this.code = code; }
}
const stubs = {
  'firebase-functions/v2/https': {
    HttpsError,
    onCall: (_opts, handler) => handler,
    onRequest: (_opts, handler) => handler,
  },
  'firebase-admin': { initializeApp() {}, database: () => db },
  stripe: function Stripe() { return {}; },
};
const origLoad = Module._load;
Module._load = function (request, parent, isMain) {
  if (Object.prototype.hasOwnProperty.call(stubs, request)) return stubs[request];
  return origLoad.call(this, request, parent, isMain);
};

process.env.TPAY_PUBLIC_KEY = 'PUBK';
process.env.TPAY_PRIVATE_KEY = 'PRIVK';
const fns = require('../index');
const tpay = require('../tpay');

// ------------------------------------------------------------ helpers
const UID = 'user-1';
const PK = '201012345678';
const auth = { uid: UID, token: { phone_number: '+' + PK } };

function seed() {
  db._set('', {
    settings: { tpayEnabled: true, tpaySdkUrl: 'https://sdk.example/js', tpayCatalog: 'teleplay' },
    packages: { individual: { name: 'فردي', price: 150, currency: 'EGP', codesCount: 1, sessionsPerCode: 5, visible: true } },
    phoneIndex: { [PK]: { authUid: UID } },
  });
}

/** An order exactly as a tampering browser could write it (rules allow any price). */
function clientOrder(id, extra) {
  db._set(`orders/${id}`, {
    packageId: 'individual', packageName: 'x', packageType: 'business',
    codesCount: 100, sessionsPerCode: 50, price: 1, currency: 'EGP',
    buyerName: 'Test', buyerPhone: '+' + PK, phoneKey: PK,
    status: 'pending', paymentMethod: 'tpay', paymentStatus: 'pending', createdAt: 1,
    ...extra,
  });
}

function res() {
  const r = { code: 200, body: null };
  r.status = (c) => { r.code = c; return r; };
  r.send = (b) => { r.body = b; return r; };
  r.json = (b) => { r.body = b; return r; };
  return r;
}

async function notify(fields) {
  const p = {
    action: 'TransactionStatusUpdate',
    paymentTransactionStatusCode: 'PaymentCompletedSuccessfully',
    transactionId: 'T1', msisdn: 'ENC', amount: '150', currencyCode: 'EGP',
    paymentDate: '2026-12-28 10:00:00Z', productCatalogName: 'teleplay', productId: 'p',
    messagebody: '', orderInfo: '', paymentProviderCode: '60202',
    ...fields,
  };
  p.digest = tpay.expectedDigest({ publicKey: 'PUBK', privateKey: 'PRIVK' }, p);
  const r = res();
  await fns.tpayWebhook({ method: 'GET', query: p, body: {} }, r);
  return r;
}

const sessions = () => Object.keys(db._get(`userData/${PK}/sessions`) || {}).length;

// ------------------------------------------------------------ tests
test('prepare re-prices a tampered order to the catalog (150 EGP, 1 code, 5 sessions)', async () => {
  seed(); clientOrder('ORD-A');
  const out = await fns.prepareTpayCheckout({ auth, data: { orderId: 'ORD-A' } });
  assert.equal(out.price, '150');
  assert.equal(out.catalog, 'teleplay');
  assert.equal(out.sessionsCount, 5);
  const o = db._get('orders/ORD-A');
  assert.equal(o.price, 150);
  assert.equal(o.codesCount, 1);
  assert.equal(o.sessionsPerCode, 5);
  assert.equal(o.packageType, 'individual');
});

test('confirm alone never fulfills; verified webhook completes it with exactly 5 cards', async () => {
  seed(); clientOrder('ORD-B');
  await fns.prepareTpayCheckout({ auth, data: { orderId: 'ORD-B' } });

  const c = await fns.confirmTpayPayment({ auth, data: { orderId: 'ORD-B', transactionId: 'T1' } });
  assert.equal(c.status, 'waiting');
  assert.equal(db._get('orders/ORD-B').status, 'pending');
  assert.equal(sessions(), 0);

  const r = await notify({ transactionId: 'T1' });
  assert.equal(r.code, 200);
  assert.equal(r.body.status, 'fulfilled');
  assert.equal(db._get('orders/ORD-B').status, 'fulfilled');
  assert.equal(db._get('orders/ORD-B').paymentMethod, 'tpay');
  assert.equal(sessions(), 5);
});

test('same notification twice (and a late confirm) never issues a second code', async () => {
  seed(); clientOrder('ORD-C');
  await fns.prepareTpayCheckout({ auth, data: { orderId: 'ORD-C' } });
  await fns.confirmTpayPayment({ auth, data: { orderId: 'ORD-C', transactionId: 'T2' } });
  await notify({ transactionId: 'T2' });
  await notify({ transactionId: 'T2' });
  const again = await fns.confirmTpayPayment({ auth, data: { orderId: 'ORD-C', transactionId: 'T2' } });
  assert.equal(again.status, 'fulfilled');
  // Pre-existing behaviour (unchanged): claim on an already-fulfilled order
  // is refused; payment-success.html ignores that error.
  await assert.rejects(fns.claimOrderFulfillment({ auth, data: { orderId: 'ORD-C' } }),
    (e) => e.code === 'failed-precondition');
  assert.equal(sessions(), 5);
});

test('success page claim fulfills once the verified notification is in', async () => {
  seed(); clientOrder('ORD-P');
  await fns.prepareTpayCheckout({ auth, data: { orderId: 'ORD-P' } });
  // Bind the transaction, but simulate the webhook landing before tryFulfill could run.
  db._set('tpayTxnIndex/T11', { orderId: 'ORD-P', at: 1 });
  db._set('orders/ORD-P/tpayTransactionId', 'T11');
  const before = await fns.claimOrderFulfillment({ auth, data: { orderId: 'ORD-P' } });
  assert.equal(before.status, 'waiting');
  db._set('tpayNotifications/T11', { paymentTransactionStatusCode: 'PaymentCompletedSuccessfully', outcome: 'success', amount: '150', currencyCode: 'EGP', productCatalogName: 'teleplay' });
  const after = await fns.claimOrderFulfillment({ auth, data: { orderId: 'ORD-P' } });
  assert.equal(after.status, 'fulfilled');
  assert.equal(sessions(), 5);
});

test('Paymob checkout charges the catalog price, not the tampered order price', async () => {
  seed(); clientOrder('ORD-Q', { paymentMethod: 'paymob' });
  db._set('settings/paymobEnabled', true);
  db._set('settings/paymobIntegrationIds', '123456');
  process.env.PAYMOB_SECRET_KEY = 's'; process.env.PAYMOB_PUBLIC_KEY = 'p'; process.env.PAYMOB_HMAC_SECRET = 'h';
  const paymob = require('../paymob');
  const orig = paymob.createIntention;
  let charged = null;
  paymob.createIntention = async (opts) => { charged = opts.order; return { checkoutUrl: 'https://x', intentionId: 'I1' }; };
  try {
    await fns.createPaymobCheckout({ auth, data: { orderId: 'ORD-Q' } });
  } finally {
    paymob.createIntention = orig;
  }
  assert.equal(charged.price, 150);
  assert.equal(charged.codesCount, 1);
  assert.equal(charged.sessionsPerCode, 5);
  assert.equal(db._get('orders/ORD-Q').price, 150);
});

test('webhook first, confirm second also fulfills', async () => {
  seed(); clientOrder('ORD-D');
  await fns.prepareTpayCheckout({ auth, data: { orderId: 'ORD-D' } });
  const r = await notify({ transactionId: 'T3' });
  assert.equal(r.body.status, 'unmatched');
  const c = await fns.confirmTpayPayment({ auth, data: { orderId: 'ORD-D', transactionId: 'T3' } });
  assert.equal(c.status, 'fulfilled');
  assert.equal(sessions(), 5);
});

test('bad digest is rejected and stores nothing', async () => {
  seed(); clientOrder('ORD-E');
  const r = res();
  await fns.tpayWebhook({ method: 'GET', query: { action: 'TransactionStatusUpdate', transactionId: 'T4', amount: '150', digest: 'PUBK:deadbeef' }, body: {} }, r);
  assert.equal(r.code, 401);
  assert.equal(db._get('tpayNotifications/T4'), null);
});

test('paid amount different from the order is flagged for review, not fulfilled', async () => {
  seed(); clientOrder('ORD-F');
  await fns.prepareTpayCheckout({ auth, data: { orderId: 'ORD-F' } });
  await fns.confirmTpayPayment({ auth, data: { orderId: 'ORD-F', transactionId: 'T5' } });
  const r = await notify({ transactionId: 'T5', amount: '1' });
  assert.equal(r.body.status, 'review');
  assert.equal(db._get('orders/ORD-F').status, 'pending');
  assert.equal(db._get('orders/ORD-F').tpayReview, 'amount');
  assert.ok(db._get('tpayReviews/T5'));
  assert.equal(sessions(), 0);
});

test('wrong catalog is flagged for review', async () => {
  seed(); clientOrder('ORD-G');
  await fns.prepareTpayCheckout({ auth, data: { orderId: 'ORD-G' } });
  await fns.confirmTpayPayment({ auth, data: { orderId: 'ORD-G', transactionId: 'T6' } });
  const r = await notify({ transactionId: 'T6', productCatalogName: 'other' });
  assert.equal(r.body.status, 'review');
  assert.equal(sessions(), 0);
});

test('failed payment marks the order failed and allows a clean retry', async () => {
  seed(); clientOrder('ORD-H');
  await fns.prepareTpayCheckout({ auth, data: { orderId: 'ORD-H' } });
  await fns.confirmTpayPayment({ auth, data: { orderId: 'ORD-H', transactionId: 'T7' } });
  const r = await notify({ transactionId: 'T7', paymentTransactionStatusCode: 'NotEnoughCredit' });
  assert.equal(r.body.status, 'failed');
  assert.equal(db._get('orders/ORD-H').paymentStatus, 'failed');

  // retry with a new transaction
  await fns.prepareTpayCheckout({ auth, data: { orderId: 'ORD-H' } });
  await fns.confirmTpayPayment({ auth, data: { orderId: 'ORD-H', transactionId: 'T8' } });
  const ok = await notify({ transactionId: 'T8' });
  assert.equal(ok.body.status, 'fulfilled');
  assert.equal(sessions(), 5);
});

test('cannot start a second charge while the first one is not known to have failed', async () => {
  seed(); clientOrder('ORD-I');
  await fns.prepareTpayCheckout({ auth, data: { orderId: 'ORD-I' } });
  await fns.confirmTpayPayment({ auth, data: { orderId: 'ORD-I', transactionId: 'T9' } });
  await assert.rejects(fns.prepareTpayCheckout({ auth, data: { orderId: 'ORD-I' } }),
    (e) => e.code === 'failed-precondition');
});

test('a transaction bound to one order cannot be claimed by another', async () => {
  seed(); clientOrder('ORD-J'); clientOrder('ORD-K');
  await fns.prepareTpayCheckout({ auth, data: { orderId: 'ORD-J' } });
  await fns.prepareTpayCheckout({ auth, data: { orderId: 'ORD-K' } });
  await fns.confirmTpayPayment({ auth, data: { orderId: 'ORD-J', transactionId: 'T10' } });
  await assert.rejects(fns.confirmTpayPayment({ auth, data: { orderId: 'ORD-K', transactionId: 'T10' } }),
    (e) => e.code === 'permission-denied');
});

test("another user's order is refused", async () => {
  seed(); clientOrder('ORD-L');
  await assert.rejects(fns.prepareTpayCheckout({ auth: { uid: 'intruder', token: {} }, data: { orderId: 'ORD-L' } }),
    (e) => e.code === 'permission-denied');
});

test('admin price change is charged without a deploy', async () => {
  seed(); clientOrder('ORD-M');
  db._set('packages/individual/price', 175);
  const out = await fns.prepareTpayCheckout({ auth, data: { orderId: 'ORD-M' } });
  assert.equal(out.price, '175');
});

test('non-single package ids are rejected at checkout', async () => {
  seed(); clientOrder('ORD-N', { packageId: 'business-100' });
  await assert.rejects(fns.prepareTpayCheckout({ auth, data: { orderId: 'ORD-N' } }),
    (e) => e.code === 'failed-precondition');
});

test('tpay disabled → prepare and auth refuse', async () => {
  seed(); clientOrder('ORD-O');
  db._set('settings/tpayEnabled', false);
  await assert.rejects(fns.prepareTpayCheckout({ auth, data: { orderId: 'ORD-O' } }),
    (e) => e.code === 'failed-precondition');
  const r = res();
  await fns.tpayAuth({ method: 'POST', body: {}, query: {} }, r);
  assert.equal(r.code, 403);
});

test('tpayAuth returns PublicKey:signature when enabled', async () => {
  seed();
  const r = res();
  await fns.tpayAuth({ method: 'POST', body: { elementId: 'verify-btn' }, query: {} }, r);
  assert.equal(r.code, 200);
  assert.match(r.body.signature, /^PUBK:[A-Za-z0-9+/=]+$/);
});
