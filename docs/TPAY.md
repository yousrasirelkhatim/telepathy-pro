# TPAY Mobile — الدفع بالمحفظة (مصر، مرة واحدة)

The integration follows docs.tpay.me as it read on 2026-12-28:

- SDK and auth: `guide/integration/code/one-time`, including the example `server.js`.
- One-time callback: `guide/integration/resources/notifications`, the `TransactionStatusUpdate` section.
- Status codes: `guide/integration/resources/error-codes`.
- Egypt rules: `guide/operator-policies/egypt/egyptian-operators-policy`.

## How it works

```
index.html / my.html  ──“الدفع بالمحفظة”──►  orders/{id} (pending, paymentMethod=tpay)
        │
        ▼
/wallet-pay?order=ID
  prepareTpayCheckout   → السيرفر يحسب السعر من packages/individual (+كود خصم)
  <script src=SDK data-auth-endpoint=…/tpayAuth>   → توقيع AES-256-CBC من السيرفر
  tpay.Onetime.start({operatorCode, msisdn, catalog, price, customerId})
        │  onStarted(success)
        ▼
/wallet-verify?order=ID
  tpay.Onetime.complete({verificationCode})
        │  onCompleted(success) → transactionId
        ▼
  confirmTpayPayment(orderId, transactionId)   ← ربط العملية بالطلب فقط
        +
  tpayWebhook (TransactionStatusUpdate, digest HMAC-SHA256 verified)
        │  both present, amount/currency/catalog match
        ▼
  fulfillPaidOrder → 5 session cards in /my   (lock + status check = no double issue)
```

- If the amount, currency or catalog in TPAY's notification doesn't match the order, nothing is issued. The case is saved in `tpayReviews/{txnId}` and in `orders/{id}/tpayReview`.
- If a customer paid and closed the page before `confirmTpayPayment` ran, use the admin page → TPAY → «ربط دفعة يدوياً». That runs `reconcileTpayTransaction`.

## Setup checklist (بالترتيب)

1. **Server keys.** Put them in Secret Manager. Never put them in RTDB or the frontend.
   ```bash
   firebase functions:secrets:set TPAY_PUBLIC_KEY  --project four-fruits-fun
   firebase functions:secrets:set TPAY_PRIVATE_KEY --project four-fruits-fun
   ```
   Then, in `functions/index.js`, change `const TPAY_SECRETS = [];` to
   `['TPAY_PUBLIC_KEY', 'TPAY_PRIVATE_KEY']`. Gen2 functions only see a secret they declare, and declaring one that doesn't exist yet makes the whole deploy fail. That is why the list starts out empty.
   ⚠️ The Paymob functions don't declare their secrets either. Check how the Paymob keys reach production; if it's through `functions/.env.four-fruits-fun`, put the TPAY keys in the same place and leave the list empty.
2. **Deploy.** Merge to `main`. CI then deploys Hosting, Functions and the rules.
3. **Send TPAY the Notification URL:**
   `https://us-central1-four-fruits-fun.cloudfunctions.net/tpayWebhook`
4. **Admin page → TPAY:**
   - Paste the SDK link TPAY gives you. Sandbox first; the link must start with `https://`.
   - Paste the catalog name (`productCatalogName`).
   - Turn the toggle on and save. «تحقق الجاهزية» should show every item green.
5. **Test with TPAY's devices** (booking: tpayintegration.setmore.com). Check all three outcomes:
   - success → 5 cards appear in /my;
   - failure (`NotEnoughCredit`) → the order shows failed, and the customer can try again;
   - a repeated notification → no second set of cards.

## Demo account for the TPAY review

From the admin page → Codes, create a code with a clear label (for example `TPAY REVIEW`) and 10–20 sessions. Send TPAY:

- Site: https://teleplay.online
- Play link: https://teleplay.online/play, using that code.
- The steps for buying with a wallet in Sandbox.

## Questions to confirm with TPAY (the docs don't answer them)

1. **The SDK link.** The docs page shows `[SDK_URL]` and nothing else. What are the Sandbox and Live links for the Egypt wallets?
2. **The notification method.** The sample is a query string. Is it GET or POST? Is it form data or JSON? The code accepts all of these.
3. **`customerId` / `orderInfo`.** Does the `customerId` we send in `Onetime.start` (our order number) come back in the notification? If it does, we can link a payment to its order directly, with no browser step.
4. **`moMessageBody` vs `messagebody`.** The digest formula says `moMessageBody` and the payload says `messagebody`. The code reads both. Confirm which one is in the digest.
5. **The `price` format.** We send `"150"`. Do you want `"150.00"`?
6. **The PaymentElementId on the PIN page.** We use `verify-btn`, and it is included in the signature. Is that right for the web SDK?
7. **Allowed IPs.** Do the notifications come from fixed IPs we should allowlist?

## Egypt rules the review will check

- **Arabic is the default.** ✔️ Both wallet pages are Arabic by default; English is `?lang=en`.
- **The price in bold red, as "جنيه مصري".** ✔️ On `wallet-pay` and `wallet-verify`, with a clear line saying there is no subscription or auto-renewal.
- **"Mobile number cannot be used as a login username."** ⚠️ The site logs users in with a phone OTP. Ask TPAY whether this rule covers wallet one-time payments or only DCB subscriptions.
- **Encrypted mobile numbers.** The policy says Egypt numbers come back encrypted, so we never match a payment to its order by phone number. We link by `transactionId`.
