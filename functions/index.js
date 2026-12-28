'use strict';

const { onCall, onRequest, HttpsError } = require('firebase-functions/v2/https');
const admin = require('firebase-admin');
const Stripe = require('stripe');
const { provisionFromOrder, phoneKey } = require('./provision');
const paymob = require('./paymob');
const promo = require('./promo');
const catalog = require('./catalog');
const tpay = require('./tpay');

const FN_REGION = 'us-central1';
const publicCall = (handler) => onCall({ region: FN_REGION, invoker: 'public' }, handler);
const publicHttp = (handler) => onRequest({ region: FN_REGION, invoker: 'public' }, handler);

admin.initializeApp();
const db = admin.database();

function stripeClient() {
  const key = process.env.STRIPE_SECRET_KEY;
  if (!key) throw new HttpsError('failed-precondition', 'Stripe secret key not configured');
  return new Stripe(key);
}

function siteOrigin() {
  return process.env.APP_ORIGIN || 'https://teleplay.online';
}

function paymobWebhookPublicUrl() {
  const custom = process.env.PAYMOB_WEBHOOK_URL;
  if (custom) return custom;
  const project = process.env.GCLOUD_PROJECT || 'four-fruits-fun';
  return `https://us-central1-${project}.cloudfunctions.net/paymobWebhook`;
}

function stripeMinorUnits(amount, currency) {
  const c = String(currency || 'USD').toUpperCase();
  const zeroDecimal = ['BIF', 'CLP', 'DJF', 'GNF', 'JPY', 'KMF', 'KRW', 'MGA', 'PYG', 'RWF', 'UGX', 'VND', 'VUV', 'XAF', 'XOF', 'XPF'];
  const n = Math.max(0, Number(amount) || 0);
  return zeroDecimal.includes(c) ? Math.round(n) : Math.round(n * 100);
}

function cleanOrderId(raw) {
  const id = String(raw || '').trim();
  // RTDB keys cannot contain . # $ [ ] / — reject anything path-like.
  if (!id || id.length > 64 || /[.#$\[\]\/]/.test(id)) {
    throw new HttpsError('invalid-argument', 'orderId required');
  }
  return id;
}

/** Loads an order and checks it belongs to `uid` — no status checks. */
async function loadOwnedOrder(orderId, uid) {
  const snap = await db.ref(`orders/${orderId}`).once('value');
  if (!snap.exists()) {
    throw new HttpsError('not-found', 'Order not found');
  }
  const order = { id: orderId, ...snap.val() };
  const pk = order.phoneKey || phoneKey(order.buyerPhone);
  if (!pk) throw new HttpsError('failed-precondition', 'Invalid order phone');

  const idxSnap = await db.ref(`phoneIndex/${pk}/authUid`).once('value');
  if (idxSnap.val() !== uid) {
    throw new HttpsError('permission-denied', 'Order does not belong to this account');
  }
  return order;
}

async function assertOrderOwner(orderId, uid) {
  const order = await loadOwnedOrder(orderId, uid);
  if (order.status === 'fulfilled') {
    throw new HttpsError('failed-precondition', 'Order already fulfilled');
  }
  if (order.status === 'cancelled') {
    throw new HttpsError('failed-precondition', 'Order cancelled');
  }
  return order;
}

/**
 * Re-prices `order` from the server catalog (single package). Client-written
 * price / codesCount / sessionsPerCode are discarded here — this MUST run
 * before any promo is applied or any gateway is called.
 */
async function applyCatalogForCheckout(order) {
  try {
    const { patch } = await catalog.applyCatalogToOrder(db, order);
    return patch;
  } catch (err) {
    if (err && err.code === 'package_not_available') {
      throw new HttpsError('failed-precondition', 'الباقة غير متاحة — حدّث الصفحة واختر الباقة من جديد');
    }
    throw err;
  }
}

async function readSettings() {
  const snap = await db.ref('settings').once('value');
  return snap.val() || {};
}

function isOn(v) {
  return v === true || v === 'true';
}

function shouldProvisionSessionCards(order) {
  const codesCount = Number(order.codesCount) || 1;
  const pkgType = String(order.packageType || '').toLowerCase();
  return codesCount === 1 || pkgType === 'individual' || pkgType === 'session';
}

const FULFILL_LOCK_TTL_MS = 2 * 60 * 1000;

/**
 * Per-order mutex so a webhook and claimOrderFulfillment (or two webhook
 * retries) racing on the same order can never provision cards twice.
 * A stale lock (crashed worker) is taken over after FULFILL_LOCK_TTL_MS.
 */
async function acquireFulfillmentLock(orderId) {
  const ref = db.ref(`fulfillmentLocks/${orderId}`);
  const now = Date.now();
  const tx = await ref.transaction((cur) => {
    if (cur && now - Number(cur.at || 0) < FULFILL_LOCK_TTL_MS) return undefined; // abort
    return { at: now };
  });
  return tx.committed ? ref : null;
}

async function fulfillPaidOrder(orderId, paymentMeta, provider) {
  provider = provider || 'stripe';
  paymentMeta = paymentMeta || {};
  const lock = await acquireFulfillmentLock(orderId);
  if (!lock) return { skipped: true, reason: 'in_progress' };
  try {
    return await fulfillPaidOrderLocked(orderId, paymentMeta, provider);
  } finally {
    await lock.remove().catch(() => {});
  }
}

async function fulfillPaidOrderLocked(orderId, paymentMeta, provider) {
  // Read AFTER taking the lock so a second caller sees status=fulfilled.
  const snap = await db.ref(`orders/${orderId}`).once('value');
  if (!snap.exists()) return { skipped: true, reason: 'not_found' };
  const order = { id: orderId, ...snap.val() };
  if (order.status === 'fulfilled') return { skipped: true, reason: 'already_fulfilled' };

  // Quantities always come from the catalog, never from the client-written order.
  const pkg = await catalog.loadCanonicalPackage(db);
  order.codesCount = pkg.codesCount;
  order.sessionsPerCode = pkg.sessionsPerCode;
  order.packageType = 'individual';

  const now = Date.now();
  let sessionCodes = Array.isArray(order.sessionCodes) ? order.sessionCodes.slice() : [];

  if (shouldProvisionSessionCards(order) && !sessionCodes.length) {
    const prov = await provisionFromOrder(db, order, provider);
    sessionCodes = prov.sessions.map((s) => s.sessionCode);
  }

  const patch = {
    status: 'fulfilled',
    paymentMethod: provider,
    paymentStatus: 'paid',
    paidAt: now,
    fulfilledAt: now,
    fulfilledBy: provider,
    phoneKey: order.phoneKey || phoneKey(order.buyerPhone),
    ...(sessionCodes.length ? {
      sessionCodes,
      codes: sessionCodes,
      code: sessionCodes[0] || '',
    } : {}),
  };

  if (provider === 'stripe') {
    patch.stripeSessionId = paymentMeta.sessionId || order.stripeSessionId || '';
    patch.stripePaymentIntentId = paymentMeta.paymentIntentId || '';
  }
  if (provider === 'paymob') {
    patch.paymobIntentionId = paymentMeta.intentionId || order.paymobIntentionId || '';
    patch.paymobTransactionId = String(paymentMeta.transactionId || '');
    patch.paymobOrderId = String(paymentMeta.paymobOrderId || '');
  }
  if (provider === 'tpay') {
    patch.tpayTransactionId = String(paymentMeta.transactionId || order.tpayTransactionId || '');
  }
  patch.codesCount = order.codesCount;
  patch.sessionsPerCode = order.sessionsPerCode;

  await db.ref(`orders/${orderId}`).update(patch);

  // Marketing: record promo usage + accrue affiliate commission (idempotent).
  try {
    await settleAffiliateForOrder(orderId, order, provider, paymentMeta);
  } catch (err) {
    // Do not fail the fulfillment on marketing bookkeeping errors — session
    // cards are already provisioned; we just log for admin review.
    console.error('settleAffiliateForOrder failed', orderId, err && err.message);
  }

  return { fulfilled: true, orderId, sessionCodes };
}

/**
 * Idempotently record a promo use + credit the affiliate's pending commission.
 * Guarded by `orderPromoIndex/{orderId}` — safe to re-invoke from retries.
 *
 * Idempotency contract: the transaction ABORTS (returns undefined) when the
 * index entry already exists, so `committed === false` on any repeat call.
 * Returning the existing value instead would commit and double-settle.
 */
async function settleAffiliateForOrder(orderId, order, provider, paymentMeta) {
  const code = String(order.promoCode || '').trim();
  const affiliateId = String(order.affiliateId || '').trim();
  if (!code || !affiliateId) return { skipped: 'no_promo' };

  const indexRef = db.ref(`orderPromoIndex/${orderId}`);
  const tx = await indexRef.transaction((cur) => (cur === null ? code : undefined));
  if (!tx.committed) return { skipped: 'already_settled' };

  const originalPrice = Math.max(0, Number(order.originalPrice) || Number(order.price) || 0);
  const discountAmount = Math.max(0, Number(order.discountAmount) || 0);
  const finalPrice = Math.max(0, Number(order.price) || (originalPrice - discountAmount));
  const commission = Math.max(0, Number(order.affiliateCommission) || 0);

  // Increment aggregates on the affiliate record — best-effort transaction.
  await db.ref(`affiliates/${affiliateId}`).transaction((cur) => {
    if (!cur) return cur; // affiliate might have been deleted; skip silently
    cur.totalOrders = Number(cur.totalOrders || 0) + 1;
    cur.totalRevenue = Math.round((Number(cur.totalRevenue || 0) + originalPrice) * 100) / 100;
    cur.totalDiscountGiven = Math.round((Number(cur.totalDiscountGiven || 0) + discountAmount) * 100) / 100;
    cur.totalCommission = Math.round((Number(cur.totalCommission || 0) + commission) * 100) / 100;
    cur.pendingCommission = Math.round((Number(cur.pendingCommission || 0) + commission) * 100) / 100;
    return cur;
  });

  // Increment usedCount on the promo code.
  await db.ref(`promoCodes/${code}/usedCount`).transaction((v) => (Number(v) || 0) + 1);

  // Audit log entry.
  const opId = randomOpId('USE');
  await db.ref(`promoUses/${opId}`).set({
    code,
    affiliateId,
    orderId,
    buyerPhoneKey: String(order.phoneKey || phoneKey(order.buyerPhone) || ''),
    originalPrice,
    discountAmount,
    finalPrice,
    commissionEarned: commission,
    at: Date.now(),
    status: 'confirmed',
    provider,
    paymobTxnId: String((paymentMeta && paymentMeta.transactionId) || ''),
  });

  return { ok: true, opId, commission };
}

function randomOpId(prefix) {
  const alpha = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  let s = '';
  for (let i = 0; i < 10; i += 1) s += alpha[Math.floor(Math.random() * alpha.length)];
  return `${prefix}-${s}`;
}

/** Callable: after payment redirect — ensure session cards exist in /my (webhook backup). */
exports.claimOrderFulfillment = publicCall(async (request) => {
  const data = request.data || {};
  const auth = request.auth;
  if (!auth) {
    throw new HttpsError('unauthenticated', 'Sign in required');
  }
  const orderId = String(data.orderId || '').trim();
  if (!orderId) throw new HttpsError('invalid-argument', 'orderId required');

  const order = await assertOrderOwner(orderId, auth.uid);
  const hasCards = Array.isArray(order.sessionCodes) && order.sessionCodes.length > 0;

  if (order.status === 'fulfilled') {
    if (hasCards || !shouldProvisionSessionCards(order)) {
      return { ok: true, status: 'fulfilled', sessionCodes: order.sessionCodes || [] };
    }
    const prov = await provisionFromOrder(db, order, order.paymentMethod || 'paymob');
    const sessionCodes = prov.sessions.map((s) => s.sessionCode);
    await db.ref(`orders/${orderId}`).update({
      sessionCodes,
      codes: sessionCodes,
      code: sessionCodes[0] || '',
      phoneKey: order.phoneKey || phoneKey(order.buyerPhone),
    });
    return { ok: true, status: 'fulfilled', sessionCodes, repaired: true };
  }

  if (order.status !== 'pending') {
    throw new HttpsError('failed-precondition', 'Order cannot be fulfilled');
  }

  // TPAY: only a digest-verified server notification can mark it paid.
  if (order.paymentMethod === 'tpay') {
    if (!order.tpayTransactionId) return { ok: false, status: 'pending', waiting: true };
    const r = await tryFulfillTpay(order.tpayTransactionId);
    const fresh = (await db.ref(`orders/${orderId}`).once('value')).val() || {};
    return {
      ok: fresh.status === 'fulfilled',
      status: fresh.status === 'fulfilled' ? 'fulfilled' : r.status,
      waiting: fresh.status !== 'fulfilled',
      sessionCodes: fresh.sessionCodes || [],
    };
  }

  const paid = order.paymentStatus === 'paid' || !!order.paymobTransactionId;
  if (!paid) {
    return { ok: false, status: 'pending', waiting: true };
  }

  const result = await fulfillPaidOrder(orderId, {
    transactionId: order.paymobTransactionId || '',
    sessionId: order.stripeSessionId || '',
  }, order.paymentMethod || 'paymob');

  const fresh = await db.ref(`orders/${orderId}`).once('value');
  const val = fresh.val() || {};
  return {
    ok: true,
    status: val.status || 'fulfilled',
    sessionCodes: val.sessionCodes || [],
    result,
  };
});

/**
 * Callable: Client-side promo code preview.
 * Given a code + package/order price, returns the discounted amount and (public)
 * affiliate name. Does not touch RTDB — pure read + compute.
 */
exports.applyPromoCode = publicCall(async (request) => {
  const data = request.data || {};
  if (!request.auth) {
    throw new HttpsError('unauthenticated', 'Sign in required');
  }
  const code = promo.normalizeCode(data.code || '');
  const price = Math.max(0, Number(data.price) || 0);
  if (!code) throw new HttpsError('invalid-argument', 'code required');
  if (!price) throw new HttpsError('invalid-argument', 'price required');

  // buyerPhoneKey — try to derive from auth token phone (best-effort);
  // real anti-self-referral is enforced again at checkout.
  const rawPhone = (request.auth.token && request.auth.token.phone_number) || '';
  const pk = rawPhone ? phoneKey(rawPhone) : '';

  const result = await promo.evaluateFromDb(db, code, { price, buyerPhoneKey: pk });
  if (!result.ok) {
    return {
      ok: false,
      reason: result.reason,
      minOrderAmount: result.minOrderAmount || 0,
    };
  }
  return {
    ok: true,
    code,
    discountAmount: result.discountAmount,
    finalPrice: result.finalPrice,
    affiliateName: result.affiliateName || '',
    // commission NOT returned to client — server-only.
  };
});

/**
 * Apply promo code server-side to an order (before hitting payment gateway).
 * Mutates the in-memory order object with promoCode / originalPrice / discountAmount /
 * affiliateId / affiliateCommission and returns the discounted price to charge.
 * Idempotent by design — safe to call multiple times per order attempt.
 */
async function applyPromoToOrder(order, rawCode) {
  const originalPrice = Math.max(0, Number(order.price) || 0);
  if (!rawCode) return { chargePrice: originalPrice, appliedPromo: null };

  const code = promo.normalizeCode(rawCode);
  if (!code) return { chargePrice: originalPrice, appliedPromo: null };

  const evalResult = await promo.evaluateFromDb(db, code, {
    price: originalPrice,
    buyerPhoneKey: order.phoneKey || '',
  });

  if (!evalResult.ok) {
    // Invalid promo at checkout — reject with a clear error so the client
    // clears the field and retries. Never silently drop; user paid attention.
    const map = {
      not_found: 'كود الخصم غير موجود',
      disabled:  'كود الخصم موقوف',
      expired:   'كود الخصم منتهي الصلاحية',
      used_up:   'تم استهلاك عدد استخدامات الكود',
      below_min: 'قيمة الطلب أقل من الحد الأدنى المطلوب لهذا الكود',
      self_use:  'لا يمكنك استخدام كودك الخاص',
    };
    const msg = map[evalResult.reason] || 'كود الخصم غير صالح';
    throw new HttpsError('failed-precondition', msg);
  }

  order.promoCode = code;
  order.originalPrice = originalPrice;
  order.discountAmount = evalResult.discountAmount;
  order.affiliateId = evalResult.affiliateId;
  order.affiliateCommission = evalResult.commission;
  order.price = evalResult.finalPrice;
  return { chargePrice: evalResult.finalPrice, appliedPromo: evalResult };
}

/** Callable: Paymob Unified Checkout — create intention + redirect URL. */
exports.createPaymobCheckout = publicCall(async (request) => {
  const data = request.data || {};
  try {
    if (!request.auth) {
      throw new HttpsError('unauthenticated', 'Sign in required');
    }

    const orderId = String(data.orderId || '').trim();
    if (!orderId) throw new HttpsError('invalid-argument', 'orderId required');

    const settingsSnap = await db.ref('settings').once('value');
    const settings = settingsSnap.val() || {};
    if (settings.paymobEnabled !== true && settings.paymobEnabled !== 'true') {
      throw new HttpsError('failed-precondition', 'Paymob payments are disabled');
    }

    const cfg = paymob.paymobConfig(settings);
    if (!paymob.isConfigured(cfg)) {
      throw new HttpsError('failed-precondition', 'Paymob keys not configured on server');
    }

    const order = await assertOrderOwner(orderId, request.auth.uid);
    const origin = siteOrigin();

    // Server-side price (single package) BEFORE promo — never trust order.price.
    const catalogPatch = await applyCatalogForCheckout(order);

    // Apply promo code (optional). May throw HttpsError with human-readable message.
    const rawPromoCode = String(data.promoCode || order.promoCode || '').trim();
    const { appliedPromo } = await applyPromoToOrder(order, rawPromoCode);

    const result = await paymob.createIntention({
      order,
      orderId,
      origin,
      settings,
      notificationUrl: paymobWebhookPublicUrl(),
    });

    try {
      const orderPatch = {
        ...catalogPatch,
        paymentMethod: 'paymob',
        paymentStatus: 'pending',
        paymobIntentionId: result.intentionId || '',
        paymobOrderId: String(result.intentionOrderId || ''),
        updatedAt: Date.now(),
      };
      if (appliedPromo) {
        orderPatch.promoCode = order.promoCode;
        orderPatch.originalPrice = order.originalPrice;
        orderPatch.discountAmount = order.discountAmount;
        orderPatch.affiliateId = order.affiliateId;
        orderPatch.affiliateCommission = order.affiliateCommission;
        orderPatch.price = order.price;
      }
      await db.ref(`orders/${orderId}`).update(orderPatch);
    } catch (dbErr) {
      console.error('createPaymobCheckout order update failed', orderId, dbErr.message);
    }

    return {
      url: result.checkoutUrl,
      intentionId: result.intentionId,
      finalPrice: order.price,
      discountApplied: appliedPromo ? (appliedPromo.discountAmount || 0) : 0,
    };
  } catch (err) {
    if (err instanceof HttpsError) throw err;
    console.error('createPaymobCheckout', data.orderId, err.message, err.details || err.stack || '');
    const mapped = paymob.paymobHttpsError(err);
    throw new HttpsError(mapped.code, mapped.message);
  }
});

/**
 * Paymob Transaction Processed webhook (authoritative).
 * Docs: https://developers.paymob.com/paymob-docs/developers/webhooks/hmac-transaction-callback
 */
exports.paymobWebhook = publicHttp(async (req, res) => {
  if (req.method !== 'POST') {
    res.status(405).send('Method Not Allowed');
    return;
  }

  const cfg = paymob.paymobConfig();
  if (!cfg.hmacSecret) {
    res.status(500).send('HMAC secret not configured');
    return;
  }

  const receivedHmac = req.query.hmac || req.query.HMAC || '';
  const body = req.body || {};
  const obj = body.obj || body;

  if (!paymob.verifyTransactionHmac(obj, receivedHmac, cfg.hmacSecret, true)) {
    console.error('Paymob HMAC verification failed');
    res.status(401).send('Invalid HMAC');
    return;
  }

  try {
    const txnId = String(obj.id || '');
    const orderId = paymob.orderIdFromTransaction(obj) ||
      (obj.order && obj.order.merchant_order_id && String(obj.order.merchant_order_id)) ||
      String(obj.special_reference || '');

    if (!orderId) {
      console.warn('Paymob webhook: no orderId', txnId);
      res.json({ received: true, skipped: 'no_order' });
      return;
    }

    if (paymob.isTxnSuccess(obj)) {
      // Transactional dedupe — atomic claim BEFORE fulfillment so two
      // concurrent deliveries of the same transaction can never both proceed.
      if (txnId) {
        const dedupeRef = db.ref(`paymobProcessed/${txnId}`);
        const tx = await dedupeRef.transaction((cur) => (cur === null ? { orderId, at: Date.now() } : undefined));
        if (!tx.committed) {
          res.json({ received: true, duplicate: true });
          return;
        }
      }

      await fulfillPaidOrder(orderId, {
        transactionId: txnId,
        intentionId: obj.payment_key_claims?.next_payment_intention || '',
        paymobOrderId: obj.order?.id || '',
      }, 'paymob');
    } else {
      await db.ref(`orders/${orderId}`).update({
        paymentStatus: 'failed',
        updatedAt: Date.now(),
      }).catch(() => {});
    }

    res.json({ received: true });
  } catch (err) {
    console.error('Paymob webhook handler error', err);
    res.status(500).send('Handler error');
  }
});

/** After phone OTP — grant admin if phone is in functions config admin.phones */
exports.ensureAdminAccess = publicCall(async (request) => {
  if (!request.auth) {
    throw new HttpsError('unauthenticated', 'Sign in required');
  }
  const phone = request.auth.token.phone_number;
  if (!phone) {
    throw new HttpsError('failed-precondition', 'Phone sign-in required');
  }
  const pk = phoneKey(phone);
  const raw = process.env.ADMIN_PHONES || '';
  const allowed = String(raw).split(/[,;\s]+/).map((p) => phoneKey(p)).filter(Boolean);
  if (!allowed.length || !allowed.includes(pk)) {
    throw new HttpsError('permission-denied', 'Not an admin phone');
  }
  await db.ref(`admins/${request.auth.uid}`).set(true);
  return { ok: true, uid: request.auth.uid, phoneKey: pk };
});

/** Admin: Paymob setup checklist (no secrets exposed). */
exports.getPaymobSetupStatus = publicCall(async (request) => {
  if (!request.auth) {
    throw new HttpsError('unauthenticated', 'Sign in required');
  }
  const adminSnap = await db.ref(`admins/${request.auth.uid}`).once('value');
  if (!adminSnap.val()) {
    throw new HttpsError('permission-denied', 'Admin only');
  }
  const settings = (await db.ref('settings').once('value')).val() || {};
  const status = paymob.setupStatus(settings);
  return {
    ...status,
    enabled: settings.paymobEnabled === true || settings.paymobEnabled === 'true',
    webhookUrl: paymobWebhookPublicUrl(),
    origin: siteOrigin(),
    integrationIds: paymob.paymobConfig(settings).integrationIds,
  };
});

/** Callable: create Stripe Checkout Session for pending order. */
exports.createStripeCheckout = publicCall(async (request) => {
  const data = request.data || {};
  if (!request.auth) {
    throw new HttpsError('unauthenticated', 'Sign in required');
  }

  const orderId = String(data.orderId || '').trim();
  if (!orderId) throw new HttpsError('invalid-argument', 'orderId required');

  const settingsSnap = await db.ref('settings').once('value');
  const settings = settingsSnap.val() || {};
  if (settings.stripeEnabled !== true && settings.stripeEnabled !== 'true') {
    throw new HttpsError('failed-precondition', 'Card payments are disabled');
  }

  const order = await assertOrderOwner(orderId, request.auth.uid);
  const stripe = stripeClient();
  const origin = siteOrigin();

  // Server-side price (single package) BEFORE promo — never trust order.price.
  const catalogPatch = await applyCatalogForCheckout(order);

  // Apply promo code (optional) — mutates `order.price` if valid.
  const rawPromoCode = String(data.promoCode || order.promoCode || '').trim();
  const { appliedPromo } = await applyPromoToOrder(order, rawPromoCode);

  const currency = String(order.currency || settings.currency || 'USD').toLowerCase();
  const amount = stripeMinorUnits(order.price, currency);

  if (amount < 50 && currency === 'usd') {
    throw new HttpsError('failed-precondition', 'Amount too small for card payment');
  }

  const session = await stripe.checkout.sessions.create({
    mode: 'payment',
    payment_method_types: ['card'],
    line_items: [{
      quantity: 1,
      price_data: {
        currency,
        unit_amount: amount,
        product_data: {
          name: order.packageName || 'Telepathy Challenge',
          description: `Order ${orderId}${appliedPromo ? ` (promo ${appliedPromo.promo && appliedPromo.promo.code || order.promoCode})` : ''}`,
        },
      },
    }],
    client_reference_id: orderId,
    metadata: {
      orderId,
      phoneKey: order.phoneKey || phoneKey(order.buyerPhone),
      project: 'four-fruits-fun',
      ...(order.promoCode ? { promoCode: order.promoCode, affiliateId: order.affiliateId || '' } : {}),
    },
    success_url: `${origin}/payment-success?order=${encodeURIComponent(orderId)}&provider=stripe&session_id={CHECKOUT_SESSION_ID}`,
    cancel_url: `${origin}/payment-cancel?order=${encodeURIComponent(orderId)}`,
    customer_email: order.buyerEmail || undefined,
  });

  const orderPatch = {
    ...catalogPatch,
    paymentMethod: 'stripe',
    paymentStatus: 'pending',
    stripeSessionId: session.id,
    updatedAt: Date.now(),
  };
  if (appliedPromo) {
    orderPatch.promoCode = order.promoCode;
    orderPatch.originalPrice = order.originalPrice;
    orderPatch.discountAmount = order.discountAmount;
    orderPatch.affiliateId = order.affiliateId;
    orderPatch.affiliateCommission = order.affiliateCommission;
    orderPatch.price = order.price;
  }
  await db.ref(`orders/${orderId}`).update(orderPatch);

  return {
    url: session.url,
    sessionId: session.id,
    finalPrice: order.price,
    discountApplied: appliedPromo ? (appliedPromo.discountAmount || 0) : 0,
  };
});

/** Stripe webhook — auto-fulfill on successful payment. */
exports.stripeWebhook = publicHttp(async (req, res) => {
  if (req.method !== 'POST') {
    res.status(405).send('Method Not Allowed');
    return;
  }

  const webhookSecret = process.env.STRIPE_WEBHOOK_SECRET;
  if (!webhookSecret) {
    res.status(500).send('Webhook secret not configured');
    return;
  }

  let event;
  try {
    const stripe = stripeClient();
    const sig = req.headers['stripe-signature'];
    event = stripe.webhooks.constructEvent(req.rawBody, sig, webhookSecret);
  } catch (err) {
    console.error('Webhook signature failed', err.message);
    res.status(400).send(`Webhook Error: ${err.message}`);
    return;
  }

  try {
    if (event.type === 'checkout.session.completed') {
      const session = event.data.object;
      const orderId = session.metadata?.orderId || session.client_reference_id;
      if (orderId) {
        // Dedupe by Stripe event id (mirrors paymobProcessed pattern) —
        // Stripe retries webhooks on any non-2xx / timeout, and concurrent
        // duplicate deliveries are possible.
        const eventId = String(event.id || '');
        if (eventId) {
          const dedupeRef = db.ref(`stripeProcessed/${eventId}`);
          const tx = await dedupeRef.transaction((cur) => (cur === null ? { orderId, at: Date.now() } : undefined));
          if (!tx.committed) {
            res.json({ received: true, duplicate: true });
            return;
          }
        }
        await fulfillPaidOrder(orderId, {
          sessionId: session.id,
          paymentIntentId: session.payment_intent,
        }, 'stripe');
      }
    }
    res.json({ received: true });
  } catch (err) {
    console.error('Webhook handler error', err);
    res.status(500).send('Handler error');
  }
});

// ===========================================================================
// TPAY Mobile — one-time wallet payments (Egypt)
//
// Flow:
//   1. Browser creates orders/{id} (status=pending) exactly like the other
//      gateways, then opens /wallet-pay?order={id}.
//   2. prepareTpayCheckout   → server re-prices from the catalog (+promo),
//                              stamps paymentMethod=tpay, returns price/catalog.
//   3. TPAY SDK loads and calls tpayAuth for its AES signature, then the
//      customer picks wallet + number → PIN → tpay.Onetime.complete().
//   4. confirmTpayPayment    → binds the SDK's transactionId to the order
//                              (one transaction ↔ one order, first bind wins).
//   5. tpayWebhook           → TransactionStatusUpdate, digest verified.
//   Fulfillment needs BOTH (4) and a verified, successful (5) whose amount,
//   currency and catalog match the order. Either can arrive first; whichever
//   completes the pair calls tryFulfillTpay(). fulfillPaidOrder's lock +
//   status check make repeats (TPAY resends, page reloads) harmless.
// ===========================================================================

const TPAY_CORS = [
  'https://teleplay.online',
  'https://www.teleplay.online',
  /^https:\/\/four-fruits-fun(--[a-z0-9-]+)?\.(web\.app|firebaseapp\.com)$/,
  /^http:\/\/localhost(:\d+)?$/,
];
const TPAY_ELEMENT_IDS = new Set(['pay-btn', 'verify-btn']);

/**
 * Gen2 functions only see a Secret Manager secret in process.env when they
 * declare it — but declaring a secret that does not exist yet FAILS THE WHOLE
 * DEPLOY. So this stays empty until the TPAY keys are actually stored:
 *   firebase functions:secrets:set TPAY_PUBLIC_KEY
 *   firebase functions:secrets:set TPAY_PRIVATE_KEY
 * then change it to ['TPAY_PUBLIC_KEY', 'TPAY_PRIVATE_KEY'] and deploy.
 * (Keys supplied through functions/.env.<project> work without this.)
 */
const TPAY_SECRETS = [];
const tpayCall = (handler) => onCall({ region: FN_REGION, invoker: 'public', secrets: TPAY_SECRETS }, handler);
const tpayHttp = (handler) => onRequest({ region: FN_REGION, invoker: 'public', secrets: TPAY_SECRETS }, handler);

function functionsBaseUrl() {
  const project = process.env.GCLOUD_PROJECT || 'four-fruits-fun';
  return `https://${FN_REGION}-${project}.cloudfunctions.net`;
}

function tpayWebhookPublicUrl() {
  return process.env.TPAY_WEBHOOK_URL || `${functionsBaseUrl()}/tpayWebhook`;
}

function tpayAuthPublicUrl() {
  return process.env.TPAY_AUTH_URL || `${functionsBaseUrl()}/tpayAuth`;
}

function cleanTxnId(raw) {
  const id = String(raw || '').trim();
  return /^[A-Za-z0-9_-]{1,64}$/.test(id) ? id : '';
}

/** Outcome TPAY reported for a transaction: success | pending | failed | '' (no notification yet). */
async function tpayOutcome(txnId) {
  txnId = cleanTxnId(txnId);
  if (!txnId) return '';
  const snap = await db.ref(`tpayNotifications/${txnId}/outcome`).once('value');
  return String(snap.val() || '');
}

/**
 * Fulfills the order bound to `txnId` once a verified success notification
 * exists for it. Returns { status } — fulfilled | waiting | unmatched |
 * pending | failed | review.
 */
async function tryFulfillTpay(txnId) {
  txnId = cleanTxnId(txnId);
  if (!txnId) return { status: 'unmatched' };

  const [idxSnap, notifSnap] = await Promise.all([
    db.ref(`tpayTxnIndex/${txnId}`).once('value'),
    db.ref(`tpayNotifications/${txnId}`).once('value'),
  ]);
  const orderId = idxSnap.val() && idxSnap.val().orderId;
  const notif = notifSnap.val();
  if (!orderId) return { status: 'unmatched' };
  if (!notif) return { status: 'waiting' }; // SDK said OK; server proof not here yet

  const orderSnap = await db.ref(`orders/${orderId}`).once('value');
  if (!orderSnap.exists()) return { status: 'unmatched' };
  const order = { id: orderId, ...orderSnap.val() };
  if (order.status === 'fulfilled') return { status: 'fulfilled' };

  const outcome = tpay.classifyStatus(notif.paymentTransactionStatusCode);
  if (outcome === 'pending') return { status: 'pending' };
  if (outcome === 'failed') {
    if (order.status === 'pending') {
      await db.ref(`orders/${orderId}`).update({
        paymentStatus: 'failed',
        tpayStatusCode: String(notif.paymentTransactionStatusCode || '').slice(0, 64),
        updatedAt: Date.now(),
      });
    }
    return { status: 'failed', reason: String(notif.paymentTransactionStatusCode || '') };
  }

  // Success — the money matches what THIS order is supposed to cost?
  const settings = await readSettings();
  const problems = [];
  if (order.paymentMethod !== 'tpay') problems.push('method');
  if (!catalog.amountsMatch(notif.amount, order.price)) problems.push('amount');
  if (String(notif.currencyCode || '').toUpperCase() !== String(order.currency || '').toUpperCase()) {
    problems.push('currency');
  }
  const expectedCatalog = String(settings.tpayCatalog || '').trim();
  if (expectedCatalog && String(notif.productCatalogName || '') !== expectedCatalog) problems.push('catalog');

  if (problems.length) {
    // Paid, but not what we expected — never auto-issue; flag for the admin.
    console.error('tpay mismatch', txnId, orderId, problems.join(','));
    await db.ref().update({
      [`tpayReviews/${txnId}`]: {
        orderId,
        problems: problems.join(','),
        paidAmount: String(notif.amount || ''),
        paidCurrency: String(notif.currencyCode || ''),
        expectedAmount: Number(order.price) || 0,
        expectedCurrency: String(order.currency || ''),
        at: Date.now(),
      },
      [`orders/${orderId}/tpayReview`]: problems.join(','),
      [`orders/${orderId}/updatedAt`]: Date.now(),
    });
    return { status: 'review' };
  }

  const r = await fulfillPaidOrder(orderId, { transactionId: txnId }, 'tpay');
  if (r && r.fulfilled) return { status: 'fulfilled' };
  if (r && r.reason === 'already_fulfilled') return { status: 'fulfilled' };
  return { status: 'pending' };
}

/**
 * SDK auth endpoint — the TPAY script calls this (data-auth-endpoint) and
 * gets back "PublicKey:AES(params)". Holds no customer data; the private key
 * never leaves the server.
 */
exports.tpayAuth = onRequest({ region: FN_REGION, invoker: 'public', cors: TPAY_CORS, secrets: TPAY_SECRETS }, async (req, res) => {
  if (req.method !== 'POST') {
    res.status(405).send('Method Not Allowed');
    return;
  }
  try {
    const settings = await readSettings();
    if (!isOn(settings.tpayEnabled)) {
      res.status(403).json({ error: 'tpay_disabled' });
      return;
    }
    const cfg = tpay.tpayConfig();
    if (!tpay.isConfigured(cfg)) {
      res.status(503).json({ error: 'tpay_not_configured' });
      return;
    }
    const body = (req.body && typeof req.body === 'object') ? req.body : {};
    const reqElement = String(body.elementId || req.query.elementId || '');
    const elementId = TPAY_ELEMENT_IDS.has(reqElement) ? reqElement : 'pay-btn';
    const reqLang = String(body.language || req.query.lang || '').toLowerCase();
    // Egypt operator policy: Arabic is mandatory and the default.
    const language = reqLang === 'en' ? 'en' : 'ar';
    res.json({ signature: tpay.buildSdkSignature(cfg, elementId, language) });
  } catch (err) {
    console.error('tpayAuth', err && err.message);
    res.status(500).json({ error: 'Encryption failed' });
  }
});

/** Callable: re-price the order on the server and hand the SDK its parameters. */
exports.prepareTpayCheckout = tpayCall(async (request) => {
  const data = request.data || {};
  if (!request.auth) throw new HttpsError('unauthenticated', 'Sign in required');
  const orderId = cleanOrderId(data.orderId);

  const settings = await readSettings();
  if (!isOn(settings.tpayEnabled)) {
    throw new HttpsError('failed-precondition', 'الدفع بالمحفظة غير مفعّل حالياً');
  }
  if (!tpay.isConfigured()) {
    throw new HttpsError('failed-precondition', 'TPAY keys not configured on server');
  }
  const tpayCatalog = String(settings.tpayCatalog || '').trim();
  if (!tpayCatalog) {
    throw new HttpsError('failed-precondition', 'TPAY catalog not configured');
  }

  const order = await assertOrderOwner(orderId, request.auth.uid);
  if (order.paymentStatus === 'paid') {
    throw new HttpsError('failed-precondition', 'Order already paid');
  }
  // A previous wallet attempt that is not known to have FAILED may still be
  // charging — never let the customer start a second charge for one order.
  if (order.tpayTransactionId && (await tpayOutcome(order.tpayTransactionId)) !== 'failed') {
    throw new HttpsError('failed-precondition', 'يوجد دفع جارٍ لهذا الطلب — انتظر التأكيد أو تواصل مع الدعم');
  }

  const catalogPatch = await applyCatalogForCheckout(order);
  const rawPromoCode = String(data.promoCode || order.promoCode || '').trim();
  const { appliedPromo } = await applyPromoToOrder(order, rawPromoCode);

  if (String(order.currency).toUpperCase() !== 'EGP') {
    throw new HttpsError('failed-precondition', 'Wallet payments are EGP only');
  }
  if (!(Number(order.price) > 0)) {
    throw new HttpsError('failed-precondition', 'Order amount must be greater than zero');
  }

  const orderPatch = {
    ...catalogPatch,
    paymentMethod: 'tpay',
    paymentStatus: 'pending',
    updatedAt: Date.now(),
  };
  if (appliedPromo) {
    orderPatch.promoCode = order.promoCode;
    orderPatch.originalPrice = order.originalPrice;
    orderPatch.discountAmount = order.discountAmount;
    orderPatch.affiliateId = order.affiliateId;
    orderPatch.affiliateCommission = order.affiliateCommission;
    orderPatch.price = order.price;
  }
  await db.ref(`orders/${orderId}`).update(orderPatch);

  return {
    orderId,
    price: tpay.formatPrice(order.price),
    amount: Number(order.price),
    originalPrice: Number(order.originalPrice || order.price),
    discountApplied: appliedPromo ? (appliedPromo.discountAmount || 0) : 0,
    currency: 'EGP',
    catalog: tpayCatalog,
    customerId: orderId,
    packageName: order.packageName,
    sessionsCount: Number(order.codesCount) * Number(order.sessionsPerCode),
    operators: tpay.EGYPT_OPERATORS,
    authUrl: tpayAuthPublicUrl(),
  };
});

/**
 * Callable: the SDK reported onCompleted → bind its transactionId to the order.
 * This alone NEVER fulfills; the verified webhook must agree.
 */
exports.confirmTpayPayment = publicCall(async (request) => {
  const data = request.data || {};
  if (!request.auth) throw new HttpsError('unauthenticated', 'Sign in required');
  const orderId = cleanOrderId(data.orderId);
  const txnId = cleanTxnId(data.transactionId);
  if (!txnId) throw new HttpsError('invalid-argument', 'transactionId required');

  const order = await loadOwnedOrder(orderId, request.auth.uid);
  if (order.status === 'fulfilled') return { ok: true, status: 'fulfilled' };
  if (order.status !== 'pending') throw new HttpsError('failed-precondition', 'Order cannot be paid');
  if (order.paymentMethod !== 'tpay') throw new HttpsError('failed-precondition', 'Order is not a wallet order');
  if (order.tpayTransactionId && order.tpayTransactionId !== txnId &&
      (await tpayOutcome(order.tpayTransactionId)) !== 'failed') {
    // Re-linking is only allowed when the earlier attempt definitively failed.
    throw new HttpsError('failed-precondition', 'Order already linked to another transaction');
  }

  const bind = await db.ref(`tpayTxnIndex/${txnId}`).transaction((cur) => {
    if (cur === null) return { orderId, at: Date.now() };
    return cur.orderId === orderId ? cur : undefined; // abort: used by another order
  });
  if (!bind.committed) {
    throw new HttpsError('permission-denied', 'Transaction already used');
  }
  await db.ref(`orders/${orderId}`).update({ tpayTransactionId: txnId, updatedAt: Date.now() });

  const r = await tryFulfillTpay(txnId);
  return { ok: r.status === 'fulfilled', status: r.status };
});

/**
 * TPAY TransactionStatusUpdate notification. Must answer 200 once processed,
 * anything else makes TPAY resend. Accepts GET (documented sample is a query
 * string) and POST (form or JSON) — CONFIRM WITH TPAY which one they use.
 */
exports.tpayWebhook = tpayHttp(async (req, res) => {
  if (req.method !== 'GET' && req.method !== 'POST') {
    res.status(405).send('Method Not Allowed');
    return;
  }
  const p = tpay.collectParams(req);

  if (p.action !== 'TransactionStatusUpdate') {
    // We sell one-time only; subscription notifications are not expected.
    console.warn('tpayWebhook: ignored action', p.action || '(none)');
    res.status(200).send('ignored');
    return;
  }
  if (!tpay.isConfigured()) {
    res.status(503).send('TPAY not configured');
    return;
  }
  if (!tpay.verifyNotificationDigest(p)) {
    console.error('tpayWebhook: digest verification failed', p.transactionId || '');
    res.status(401).send('Invalid digest');
    return;
  }
  const txnId = cleanTxnId(p.transactionId);
  if (!txnId) {
    res.status(400).send('Missing transactionId');
    return;
  }

  try {
    const outcome = tpay.classifyStatus(p.paymentTransactionStatusCode);
    const record = {
      paymentTransactionStatusCode: String(p.paymentTransactionStatusCode || '').slice(0, 64),
      outcome,
      amount: String(p.amount || '').slice(0, 32),
      currencyCode: String(p.currencyCode || '').slice(0, 8),
      paymentDate: String(p.paymentDate || '').slice(0, 40),
      productCatalogName: String(p.productCatalogName || '').slice(0, 80),
      productId: String(p.productId || '').slice(0, 80),
      orderInfo: String(p.orderInfo || '').slice(0, 120),
      paymentProviderCode: String(p.paymentProviderCode || '').slice(0, 32),
      receivedAt: Date.now(),
    };
    // A success is final — a late/duplicate non-success must not overwrite it.
    await db.ref(`tpayNotifications/${txnId}`).transaction((cur) => {
      if (cur && cur.outcome === 'success' && outcome !== 'success') return undefined;
      return record;
    });

    const r = await tryFulfillTpay(txnId);
    res.status(200).json({ received: true, status: r.status });
  } catch (err) {
    console.error('tpayWebhook handler error', txnId, err && err.message);
    res.status(500).send('Handler error'); // TPAY retries
  }
});

async function assertAdmin(request) {
  if (!request.auth) throw new HttpsError('unauthenticated', 'Sign in required');
  const snap = await db.ref(`admins/${request.auth.uid}`).once('value');
  if (snap.val() !== true) throw new HttpsError('permission-denied', 'Admin only');
}

/** Admin: TPAY setup checklist (no secrets exposed). */
exports.getTpaySetupStatus = tpayCall(async (request) => {
  await assertAdmin(request);
  const settings = await readSettings();
  const cfg = tpay.tpayConfig();
  const pkg = await catalog.loadCanonicalPackage(db);
  return {
    enabled: isOn(settings.tpayEnabled),
    publicKey: !!cfg.publicKey,
    privateKey: !!cfg.privateKey,
    catalog: !!String(settings.tpayCatalog || '').trim(),
    sdkUrl: !!String(settings.tpaySdkUrl || '').trim(),
    ready: tpay.isConfigured(cfg) && !!String(settings.tpayCatalog || '').trim() &&
      !!String(settings.tpaySdkUrl || '').trim(),
    webhookUrl: tpayWebhookPublicUrl(),
    authUrl: tpayAuthPublicUrl(),
    package: pkg,
  };
});

/**
 * Admin: manually link a TPAY transaction to an order (customer paid but closed
 * the page before confirmTpayPayment ran). Still requires the verified
 * notification and the same amount/currency checks.
 */
exports.reconcileTpayTransaction = publicCall(async (request) => {
  await assertAdmin(request);
  const data = request.data || {};
  const orderId = cleanOrderId(data.orderId);
  const txnId = cleanTxnId(data.transactionId);
  if (!txnId) throw new HttpsError('invalid-argument', 'transactionId required');

  const orderSnap = await db.ref(`orders/${orderId}`).once('value');
  if (!orderSnap.exists()) throw new HttpsError('not-found', 'Order not found');
  const order = orderSnap.val();
  if (order.paymentMethod !== 'tpay') throw new HttpsError('failed-precondition', 'Order is not a wallet order');

  const bind = await db.ref(`tpayTxnIndex/${txnId}`).transaction((cur) => {
    if (cur === null) return { orderId, at: Date.now(), by: request.auth.uid };
    return cur.orderId === orderId ? cur : undefined;
  });
  if (!bind.committed) throw new HttpsError('failed-precondition', 'Transaction already linked to another order');
  await db.ref(`orders/${orderId}`).update({ tpayTransactionId: txnId, updatedAt: Date.now() });

  const r = await tryFulfillTpay(txnId);
  return { ok: r.status === 'fulfilled', status: r.status };
});
