/* TPWallet — TPAY Mobile one-time wallet checkout (Egypt).
 *
 * Mirrors TPAY's documented web one-time example (docs.tpay.me →
 * guide/integration/code/one-time): page 1 loads the SDK, calls
 * tpay.Onetime.start(); page 2 reloads the SDK and calls
 * tpay.Onetime.complete({ verificationCode }).
 *
 * The browser is NEVER trusted for money:
 *  - price/catalog come from the prepareTpayCheckout callable (server catalog);
 *  - onCompleted only hands the transactionId to confirmTpayPayment;
 *  - cards are issued only after TPAY's digest-signed server notification
 *    (tpayWebhook) confirms the same amount.
 */
(function (global) {
  'use strict';

  const STORE_KEY = 'tp_wallet_checkout';
  const REGION = 'us-central1';
  // Fallback when sessionStorage was lost (new tab) — same URL the server returns.
  const DEFAULT_AUTH_URL = 'https://us-central1-four-fruits-fun.cloudfunctions.net/tpayAuth';

  const T = {
    ar: {
      title: 'الدفع بالمحفظة',
      sub: 'ادفع مرة واحدة من رصيد محفظتك — بدون اشتراك وبدون تجديد تلقائي.',
      pkg: 'الباقة', sessions: 'الجلسات', discount: 'الخصم', total: 'المبلغ',
      wallet: 'المحفظة / شبكة المحمول', number: 'رقم المحفظة',
      pay: 'ادفع الآن', back: '🏠 الرجوع للرئيسية',
      vtitle: 'تأكيد الدفع',
      vsub: 'أدخل كود التأكيد (PIN) اللي وصلك في رسالة على موبايلك.',
      pin: 'كود التأكيد', confirm: 'تأكيد الدفع', restart: '↩ ابدأ من جديد',
      sessionsN: (n) => n + ' جلسات',
      egp: 'جنيه مصري',
      loading: 'جاري تجهيز الدفع...',
      sdkLoading: 'جاري تحميل بوابة الدفع الآمنة...',
      ready: '',
      noOrder: 'لا يوجد طلب — ارجع للرئيسية واختر الباقة.',
      login: 'سجّل دخولك أولاً من صفحة «حسابي» ثم أعد المحاولة.',
      disabled: 'الدفع بالمحفظة غير مفعّل حالياً — استخدم واتساب أو الفيزا.',
      badNumber: 'اكتب رقم مصري صحيح (11 رقم يبدأ بـ 010 أو 011 أو 012 أو 015).',
      starting: 'جاري إرسال كود التأكيد لموبايلك...',
      sdkFail: 'تعذّر تحميل بوابة الدفع — تأكد من الإنترنت وأعد المحاولة.',
      badPin: 'اكتب كود التأكيد المكوّن من 6 أرقام.',
      verifying: 'جاري تأكيد الدفع...',
      confirming: 'تم الدفع — جاري تفعيل بطاقاتك...',
      noTxn: 'تم الدفع لكن لم نستلم رقم العملية. تواصل معنا برقم الطلب: ',
      genericErr: 'تعذّر إتمام الدفع — حاول مرة أخرى.',
      disclaimer: (price, brand, phone, email) =>
        'ستدفع <b>' + price + ' جنيه مصري</b> مرة واحدة من رصيد محفظتك مقابل كود ' + brand +
        ' (5 جلسات). هذه ليست خدمة اشتراك ولا يوجد تجديد تلقائي. بالدفع أنت توافق على <a href="/terms" target="_blank">الشروط والأحكام</a> و<a href="/privacy" target="_blank">سياسة الخصوصية</a>.' +
        (phone || email ? ' للاستفسار: ' + [phone, email].filter(Boolean).join(' — ') : ''),
    },
    en: {
      title: 'Pay with mobile wallet',
      sub: 'One-time payment from your wallet balance — no subscription, no auto-renewal.',
      pkg: 'Package', sessions: 'Sessions', discount: 'Discount', total: 'Amount',
      wallet: 'Wallet / mobile operator', number: 'Wallet number',
      pay: 'Pay now', back: '🏠 Back to home',
      vtitle: 'Confirm payment',
      vsub: 'Enter the PIN code you received by SMS.',
      pin: 'PIN code', confirm: 'Confirm payment', restart: '↩ Start again',
      sessionsN: (n) => n + ' sessions',
      egp: 'Egyptian Pounds',
      loading: 'Preparing payment…',
      sdkLoading: 'Loading secure payment…',
      ready: '',
      noOrder: 'No order found — go back and choose the package.',
      login: 'Sign in from “My account” first, then try again.',
      disabled: 'Wallet payment is not available right now — use WhatsApp or card.',
      badNumber: 'Enter a valid Egyptian number (11 digits starting with 010, 011, 012 or 015).',
      starting: 'Sending the PIN to your phone…',
      sdkFail: 'Could not load the payment gateway — check your connection and retry.',
      badPin: 'Enter the 6-digit PIN.',
      verifying: 'Confirming payment…',
      confirming: 'Paid — activating your cards…',
      noTxn: 'Payment done but no transaction id was returned. Contact us with order: ',
      genericErr: 'Payment could not be completed — please try again.',
      disclaimer: (price, brand, phone, email) =>
        'You will pay <b>' + price + ' Egyptian Pounds</b> once from your wallet balance for a ' + brand +
        ' code (5 sessions). This is not a subscription and does not auto-renew. By paying you agree to the <a href="/terms?lang=en" target="_blank">Terms</a> and <a href="/privacy?lang=en" target="_blank">Privacy policy</a>.' +
        (phone || email ? ' Support: ' + [phone, email].filter(Boolean).join(' — ') : ''),
    },
  };

  const params = new URLSearchParams(location.search);
  const saved = readSaved();
  // Egypt operator policy: Arabic is the default language.
  const lang = (params.get('lang') || saved.lang) === 'en' ? 'en' : 'ar';
  const L = T[lang];

  function readSaved() {
    try { return JSON.parse(sessionStorage.getItem(STORE_KEY) || '{}') || {}; } catch (_) { return {}; }
  }
  function save(obj) {
    try { sessionStorage.setItem(STORE_KEY, JSON.stringify(obj)); } catch (_) {}
  }

  function $(id) { return document.getElementById(id); }
  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  }
  function msg(text, kind) {
    const el = $('msg');
    if (!el) return;
    el.textContent = text || '';
    el.className = 'msg' + (kind ? ' ' + kind : '');
  }
  function applyLang() {
    if (lang === 'en') {
      document.documentElement.lang = 'en';
      document.documentElement.dir = 'ltr';
    }
    document.querySelectorAll('[data-t]').forEach((el) => {
      const v = L[el.getAttribute('data-t')];
      if (typeof v === 'string') el.textContent = v;
    });
  }
  function priceText(p) { return esc(p) + ' ' + L.egp; }

  function callable(name) {
    return firebase.app().functions(REGION).httpsCallable(name);
  }
  function errText(e) {
    const m = e && e.message;
    return m && String(m).toLowerCase() !== 'internal' ? m : L.genericErr;
  }

  function waitForUser() {
    return new Promise((resolve) => {
      const off = firebase.auth().onAuthStateChanged((u) => { off(); resolve(u); });
    });
  }

  async function boot() {
    applyLang();
    if (!global.TPCodes || !TPCodes.init()) { msg(L.genericErr, 'err'); return null; }
    const user = await waitForUser();
    if (!user) {
      msg(L.login, 'err');
      return null;
    }
    const settings = await TPCodes.getSettings();
    if (!settings.tpayEnabled || !String(settings.tpaySdkUrl || '').trim()) {
      msg(L.disabled, 'err');
      return null;
    }
    return settings;
  }

  function renderDisclaimer(settings, price) {
    const el = $('disclaimer');
    if (!el) return;
    el.innerHTML = L.disclaimer(
      esc(price),
      esc(settings.brandName || 'Telepathy Challenge'),
      esc(settings.contactPhone || ''),
      esc(settings.contactEmail || '')
    );
    el.hidden = false;
  }

  /** Loads the TPAY SDK exactly as documented: <script src data-auth-endpoint>. */
  function loadSdk(sdkUrl, authUrl, elementId) {
    return new Promise((resolve, reject) => {
      const s = document.createElement('script');
      s.src = sdkUrl;
      const sep = authUrl.indexOf('?') >= 0 ? '&' : '?';
      s.setAttribute('data-auth-endpoint', authUrl + sep + 'lang=' + lang + '&elementId=' + encodeURIComponent(elementId));
      s.async = true;
      s.onload = () => (global.tpay ? resolve(global.tpay) : reject(new Error('tpay_missing')));
      s.onerror = () => reject(new Error('sdk_load_failed'));
      document.body.appendChild(s);
    });
  }

  function resultError(result) {
    const d = result && result.data;
    return (d && d.errorMessage) || (result && result.message) || L.genericErr;
  }

  async function confirmAndFinish(orderId, result) {
    const d = (result && result.data) || {};
    const txnId = String(d.transactionId || (result && result.transactionId) || '').trim();
    if (!txnId) {
      msg(L.noTxn + orderId, 'err');
      return;
    }
    msg(L.confirming, 'ok');
    try {
      await callable('confirmTpayPayment')({ orderId, transactionId: txnId });
    } catch (e) {
      // Webhook may still complete it; the success page polls the order.
      console.warn('confirmTpayPayment', e && e.message);
    }
    try { sessionStorage.removeItem(STORE_KEY); } catch (_) {}
    location.assign('/payment-success?order=' + encodeURIComponent(orderId) + '&provider=tpay');
  }

  // ---------------------------------------------------------------- page 1
  async function initStartPage() {
    const orderId = params.get('order') || saved.orderId || '';
    const promoCode = params.get('promo') || '';
    applyLang();
    if (!orderId) { msg(L.noOrder, 'err'); return; }
    msg(L.loading, 'wait');

    const settings = await boot();
    if (!settings) return;

    let info;
    try {
      const res = await callable('prepareTpayCheckout')({ orderId, promoCode });
      info = res && res.data;
    } catch (e) {
      msg(errText(e), 'err');
      return;
    }
    if (!info || !info.price || !info.catalog) { msg(L.genericErr, 'err'); return; }

    save({ orderId, price: info.price, authUrl: info.authUrl, lang });

    $('pkgName').textContent = info.packageName || '—';
    $('sessions').textContent = L.sessionsN(info.sessionsCount || 5);
    if (info.discountApplied > 0) {
      $('discount').textContent = '−' + info.discountApplied + ' ' + L.egp;
      $('discountRow').hidden = false;
    }
    $('price').innerHTML = priceText(info.price);
    $('summary').hidden = false;
    renderDisclaimer(settings, info.price);

    const sel = $('operator');
    sel.innerHTML = (info.operators || []).map((o) =>
      '<option value="' + esc(o.code) + '">' + esc(lang === 'en' ? o.name : o.nameAr) + '</option>'
    ).join('');
    $('payForm').hidden = false;

    msg(L.sdkLoading, 'wait');
    let tpay;
    try {
      tpay = await loadSdk(settings.tpaySdkUrl, info.authUrl, 'pay-btn');
    } catch (_) {
      msg(L.sdkFail, 'err');
      return;
    }

    tpay.Payment.onStarted((result) => {
      $('pay-btn').disabled = false;
      if (!result || result.status !== 'success') {
        msg(resultError(result), 'err');
        return;
      }
      const d = result.data || {};
      // operationStatusCode 0 = already completed (e.g. redirect/USSD flow) → no PIN step.
      if (String(d.operationStatusCode) === '0' && d.transactionId) {
        confirmAndFinish(orderId, result);
        return;
      }
      location.assign('/wallet-verify?order=' + encodeURIComponent(orderId) + (lang === 'en' ? '&lang=en' : ''));
    });

    tpay.Sdk.onReady(() => {
      msg(L.ready, '');
      const btn = $('pay-btn');
      btn.disabled = false;
      btn.addEventListener('click', () => {
        const msisdn = normalizeMsisdn($('msisdn').value);
        if (!msisdn) { msg(L.badNumber, 'err'); return; }
        btn.disabled = true;
        msg(L.starting, 'wait');
        tpay.Onetime.start({
          operatorCode: sel.value,
          msisdn,
          catalog: info.catalog,
          price: info.price,
          customerId: info.customerId,
        });
      });
    });
  }

  /** ^201[0125]\d{8}$ — Egyptian operators policy. */
  function normalizeMsisdn(raw) {
    let d = String(raw || '').replace(/\D/g, '');
    if (d.startsWith('0020')) d = d.slice(2);
    if (d.startsWith('01') && d.length === 11) d = '2' + d;
    return /^201[0125]\d{8}$/.test(d) ? d : '';
  }

  // ---------------------------------------------------------------- page 2
  async function initVerifyPage() {
    const orderId = params.get('order') || saved.orderId || '';
    applyLang();
    const restart = $('restartLink');
    if (restart && orderId) {
      restart.href = '/wallet-pay?order=' + encodeURIComponent(orderId) + (lang === 'en' ? '&lang=en' : '');
    }
    if (!orderId) { msg(L.noOrder, 'err'); return; }
    if (saved.price) $('price').innerHTML = priceText(saved.price);

    const settings = await boot();
    if (!settings) return;
    if (saved.price) renderDisclaimer(settings, saved.price);

    msg(L.sdkLoading, 'wait');
    let tpay;
    try {
      tpay = await loadSdk(settings.tpaySdkUrl, saved.authUrl || DEFAULT_AUTH_URL, 'verify-btn');
    } catch (_) {
      msg(L.sdkFail, 'err');
      return;
    }

    tpay.Payment.onCompleted((result) => {
      if (result && result.status === 'success') {
        confirmAndFinish(orderId, result);
      } else {
        $('verify-btn').disabled = false;
        msg(resultError(result), 'err');
      }
    });

    tpay.Sdk.onReady(() => {
      msg(L.ready, '');
      const btn = $('verify-btn');
      const input = $('pin-input');
      btn.disabled = false;
      input.focus();
      btn.addEventListener('click', () => {
        const pin = String(input.value || '').replace(/\D/g, '');
        if (pin.length !== 6) { msg(L.badPin, 'err'); return; }
        btn.disabled = true;
        msg(L.verifying, 'wait');
        tpay.Onetime.complete({ verificationCode: pin });
      });
    });
  }

  global.TPWallet = { initStartPage, initVerifyPage, normalizeMsisdn };
})(window);
