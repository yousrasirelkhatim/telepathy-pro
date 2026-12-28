'use strict';

/**
 * Single-package catalog — the ONLY source of truth for what an order costs
 * and how many session cards it provisions.
 *
 * The browser writes orders/{id} itself (price, codesCount, sessionsPerCode…),
 * so none of those client-supplied numbers may be trusted. Every checkout
 * callable runs the order through applyCatalogToOrder() before talking to a
 * payment gateway, and fulfillment provisions from the catalog numbers only.
 *
 * Price is read from packages/{SINGLE_PACKAGE_ID} (admin-write-only in the RTDB
 * rules), so the owner changes the price from the admin panel and the server
 * picks it up — no deploy needed. DEFAULT_PACKAGE is only the fallback when the
 * node is missing or malformed.
 */

const DEFAULT_PACKAGE = Object.freeze({
  id: 'individual',
  name: 'فردي',
  price: 150,
  currency: 'EGP',
  codesCount: 1,
  sessionsPerCode: 5,
});

function singlePackageId() {
  return String(process.env.SINGLE_PACKAGE_ID || DEFAULT_PACKAGE.id).trim() || DEFAULT_PACKAGE.id;
}

function round2(n) {
  return Math.round(Number(n) * 100) / 100;
}

/** Reads the canonical package from RTDB, falling back to DEFAULT_PACKAGE field by field. */
async function loadCanonicalPackage(db) {
  const id = singlePackageId();
  let raw = null;
  try {
    const snap = await db.ref(`packages/${id}`).once('value');
    raw = snap.val();
  } catch (err) {
    console.error('catalog: packages read failed, using default', err && err.message);
  }
  raw = raw && typeof raw === 'object' ? raw : {};

  const price = Number(raw.price);
  const sessions = Number(raw.sessionsPerCode);
  const currency = String(raw.currency || '').trim().toUpperCase();

  return {
    id,
    name: String(raw.name || DEFAULT_PACKAGE.name).slice(0, 80),
    price: Number.isFinite(price) && price > 0 ? round2(price) : DEFAULT_PACKAGE.price,
    currency: /^[A-Z]{3}$/.test(currency) ? currency : DEFAULT_PACKAGE.currency,
    // One code per purchase — the single package is always "individual".
    codesCount: 1,
    sessionsPerCode: Number.isInteger(sessions) && sessions >= 1 && sessions <= 100
      ? sessions
      : DEFAULT_PACKAGE.sessionsPerCode,
  };
}

/**
 * Overwrites every money/quantity field on `order` (in memory) with catalog
 * values and returns { pkg, patch } where `patch` is what to persist.
 *
 * opts.strict (default true): reject orders whose packageId is not the single
 * package, instead of silently re-pricing them.
 */
async function applyCatalogToOrder(db, order, opts) {
  opts = opts || {};
  const strict = opts.strict !== false;
  const pkg = await loadCanonicalPackage(db);

  const requested = String(order.packageId || '').trim();
  if (strict && requested && requested !== pkg.id) {
    const err = new Error('package_not_available');
    err.code = 'package_not_available';
    throw err;
  }

  const patch = {
    packageId: pkg.id,
    packageName: pkg.name,
    packageType: 'individual',
    codesCount: pkg.codesCount,
    sessionsPerCode: pkg.sessionsPerCode,
    price: pkg.price,
    currency: pkg.currency,
  };
  Object.assign(order, patch);
  return { pkg, patch };
}

/** True when a gateway-reported amount matches the expected amount (to the piaster/cent). */
function amountsMatch(paid, expected) {
  const a = Number(paid);
  const b = Number(expected);
  if (!Number.isFinite(a) || !Number.isFinite(b)) return false;
  return Math.abs(a - b) < 0.005;
}

module.exports = {
  DEFAULT_PACKAGE,
  singlePackageId,
  loadCanonicalPackage,
  applyCatalogToOrder,
  amountsMatch,
};
