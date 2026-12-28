/* Terms / privacy pages: Arabic by default, English with ?lang=en or the
   site's saved language (same localStorage key as the home page). */
(function (global) {
  'use strict';
  var titles = {
    ar: document.title,
    en: /privacy/.test(location.pathname) ? 'Privacy Policy — Telepathy Challenge' : 'Terms & Conditions — Telepathy Challenge',
  };
  function apply(lang) {
    var html = document.documentElement;
    html.lang = lang;
    html.dir = lang === 'en' ? 'ltr' : 'rtl';
    document.title = titles[lang];
    try { localStorage.setItem('tp_lang', lang); } catch (_) {}
  }
  var initial = 'ar';
  try {
    var q = (new URLSearchParams(location.search).get('lang') || '').toLowerCase();
    var stored = localStorage.getItem('tp_lang');
    if (q === 'en' || q === 'ar') initial = q;
    else if (stored === 'en' || stored === 'ar') initial = stored;
  } catch (_) {}
  apply(initial);
  global.TPLegal = {
    toggle: function () { apply(document.documentElement.lang === 'en' ? 'ar' : 'en'); window.scrollTo(0, 0); },
  };
})(window);
