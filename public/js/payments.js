/* Telepathy — Paymob (Egypt) + Stripe + TPAY wallets payments client */
(function (global) {
  'use strict';

  let paymobEnabled = false;  let stripeEnabled = false;  let tpayEnabled = false;

  async function loadPaymentSettings() {
    if (!global.TPCodes || !TPCodes.getSettings) {
      return { paymobEnabled: false, stripeEnabled: false, cardEnabled: false, tpayEnabled: false };
    }
    try {
      const s = await TPCodes.getSettings();
      paymobEnabled = s.paymobEnabled === true || s.paymobEnabled === 'true';
      stripeEnabled = s.stripeEnabled === true || s.stripeEnabled === 'true';
      // Wallet button needs both the toggle and the SDK URL from TPAY onboarding.
      tpayEnabled = (s.tpayEnabled === true || s.tpayEnabled === 'true') && !!String(s.tpaySdkUrl || '').trim();
      return {
        paymobEnabled,
        stripeEnabled,
        tpayEnabled,
        cardEnabled: paymobEnabled || stripeEnabled,
        currency: s.currency || 'EGP',
        paymobPublicKey: s.paymobPublicKey || '',
      };
    } catch (_) {
      return { paymobEnabled: false, stripeEnabled: false, cardEnabled: false, tpayEnabled: false };
    }
  }

  function activeCardProvider(settings) {
    settings = settings || {};
    if (settings.paymobEnabled) return 'paymob';
    if (settings.stripeEnabled) return 'stripe';
    return '';
  }

  function configurePayMethods(opts) {
    opts = opts || {};
    const paySettings = {
      paymobEnabled: opts.paymobEnabled !== undefined ? opts.paymobEnabled : paymobEnabled,
      stripeEnabled: opts.stripeEnabled !== undefined ? opts.stripeEnabled : stripeEnabled,
    };
    const isIndividual = (Number(opts.codesCount) || 1) === 1;
    const provider = activeCardProvider(paySettings);
    const enabled = !!provider;
    const stripeBtn = document.getElementById(opts.stripeBtnId || 'payStripeBtn');
    const stripeHint = document.getElementById(opts.stripeHintId || 'payStripeHint');
    const divider = document.getElementById(opts.dividerId) ||
      document.querySelector((opts.dividerSelector || '#payMethods .pay-divider'));
    const waBtn = document.getElementById(opts.waBtnId || 'payWhatsAppBtn');
    if (waBtn) waBtn.style.display = '';
    const walletOn = opts.tpayEnabled !== undefined ? !!opts.tpayEnabled : tpayEnabled;
    const walletBtn = document.getElementById(opts.tpayBtnId || 'payTpayBtn');
    if (walletBtn) {
      walletBtn.style.display = (isIndividual && walletOn) ? '' : 'none';
      walletBtn.disabled = !walletOn;
    }
    // Card button exists ONLY while a card provider is switched on in the admin
    // panel (Paymob / Stripe toggles). No "coming soon" placeholder.
    const cardShown = isIndividual && enabled;
    const en = !!(opts && opts.lang === 'en');
    const walletShown = isIndividual && walletOn;
    if (stripeBtn) {
      stripeBtn.style.display = cardShown ? '' : 'none';
      stripeBtn.disabled = !enabled;
      stripeBtn.textContent = en
        ? '💳 Pay by card — instant activation'
        : (provider === 'paymob' ? '💳 الدفع الإلكتروني — فيزا / محفظة' : '💳 الدفع بالفيزا — تفعيل فوري');
    }
    if (stripeHint) {
      if (cardShown || walletShown) {
        stripeHint.style.display = 'block';
        stripeHint.textContent = en
          ? '✨ After payment your cards are activated in your account automatically'
          : '✨ بعد الدفع — البطاقات تُفعَّل تلقائياً في حسابك';
      } else {
        stripeHint.style.display = 'none';
        stripeHint.textContent = '';
      }
    }
    // "أو" only separates an online method from WhatsApp.
    if (divider) divider.style.display = (cardShown || walletShown) ? 'flex' : 'none';
    return { isIndividual, cardEnabled: enabled, provider };
  }

  function buildWhatsAppOrderText(order, lang) {
    if (global.TPCodes && TPCodes.buildOrderWhatsAppMessage) {
      return TPCodes.buildOrderWhatsAppMessage(order, lang);
    }
    return 'طلب ' + (order && order.id) + ' — ' + (order && order.packageName);
  }

  async function startPaymobCheckout(orderId, opts) {
    if (typeof firebase === 'undefined' || typeof firebase.functions !== 'function') {
      const err = new Error('functions_not_loaded');
      err.code = 'functions_not_loaded';
      throw err;
    }
    const functions = firebase.app().functions('us-central1');
    const fn = functions.httpsCallable('createPaymobCheckout');
    const payload = { orderId: String(orderId || '') };
    if (opts && opts.promoCode) payload.promoCode = String(opts.promoCode).trim();
    const res = await fn(payload);
    const url = res && res.data && res.data.url;
    if (!url) {
      const err = new Error('checkout_failed');
      err.code = 'checkout_failed';
      throw err;
    }
    window.location.assign(url);
    return url;
  }

  async function startStripeCheckout(orderId, opts) {
    if (typeof firebase === 'undefined' || typeof firebase.functions !== 'function') {
      const err = new Error('functions_not_loaded');
      err.code = 'functions_not_loaded';
      throw err;
    }
    const fn = firebase.app().functions('us-central1').httpsCallable('createStripeCheckout');
    const payload = { orderId: String(orderId || '') };
    if (opts && opts.promoCode) payload.promoCode = String(opts.promoCode).trim();
    const res = await fn(payload);
    const url = res && res.data && res.data.url;
    if (!url) {
      const err = new Error('checkout_failed');
      err.code = 'checkout_failed';
      throw err;
    }
    window.location.href = url;
  }

  /** Wallet (TPAY) checkout runs on our own page — the SDK needs our DOM. */
  function startWalletCheckout(orderId, opts) {
    const q = new URLSearchParams({ order: String(orderId || '') });
    if (opts && opts.promoCode) q.set('promo', String(opts.promoCode).trim());
    if (opts && opts.lang === 'en') q.set('lang', 'en');
    window.location.assign('/wallet-pay?' + q.toString());
  }

  async function startCardCheckout(orderId, settings, opts) {
    settings = settings || await loadPaymentSettings();
    const provider = activeCardProvider(settings);
    if (provider === 'paymob') return startPaymobCheckout(orderId, opts);
    if (provider === 'stripe') return startStripeCheckout(orderId, opts);
    const err = new Error('card_disabled');
    err.code = 'card_disabled';
    throw err;
  }

  function friendlyError(e) {
    const code = e && (e.code || e.message);
    const rawMsg = (e && e.message) || '';
    const map = {
      'functions/not-found': 'خدمة الدفع غير منشورة — تواصل مع الدعم',
      'functions/unauthenticated': 'سجّل دخولك أولاً',
      'functions/permission-denied': 'الطلب لا يخص حسابك',
      'functions/failed-precondition': rawMsg || 'الدفع الإلكتروني غير متاح حالياً',
      'functions/internal': rawMsg && rawMsg.toLowerCase() !== 'internal'
        ? rawMsg
        : 'تعذّر بدء الدفع — حاول مجدداً أو تواصل مع الدعم',      functions_not_loaded: 'جاري تحميل نظام الدفع — أعد المحاولة',
      checkout_failed: 'تعذّر فتح صفحة الدفع',
      card_disabled: 'الدفع الإلكتروني غير مفعّل — استخدم واتساب',
      wallet_disabled: 'الدفع بالمحفظة غير مفعّل — استخدم واتساب',
    };
    if (map[code]) return map[code];
    if (rawMsg && rawMsg.toLowerCase() !== 'internal') return rawMsg;
    return 'تعذّر بدء الدفع';
  }

  function orderErrorMessage(e, lang) {
    if (e && e.message === 'rate_limited') {
      return (lang === 'en' ? 'Too many orders — wait ' : 'طلبات كثيرة — انتظر ')
        + (e.waitSec || 60) + (lang === 'en' ? 's' : ' ث');
    }
    if (e && (e.code === 'login_required' || e.message === 'login_required')) {
      return lang === 'en' ? 'Sign in first' : 'سجّل دخولك أولاً';
    }
    if (e && e.code === 'name_required') {
      return lang === 'en' ? 'Complete your profile name' : 'أكمل اسمك في الملف الشخصي أولاً';
    }
    return lang === 'en' ? 'Could not place order — try again' : 'تعذّر تسجيل الطلب — حاول مجدداً';
  }

  global.TPPayments = {
    loadPaymentSettings,
    activeCardProvider,
    configurePayMethods,
    buildWhatsAppOrderText,
    startPaymobCheckout,
    startStripeCheckout,
    startCardCheckout,
    startWalletCheckout,
    friendlyError,
    orderErrorMessage,
  };
})(window);