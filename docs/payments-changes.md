# Payments and subscriptions: what changed (Payment tasks 1 to 7)

The backend changes for `ciro-plan/PLAN.md`, Payment tasks 1 to 7, on the branch `feat/027-ciro-fuel`. Each section names its commits. The translation tasks (Tasks 1 to 13) were done in their own session, on `feat/027-translation-engines`, and are listed at the end only for context.

## Summary

| Task | Commits | What it gives |
| --- | --- | --- |
| 1. Close the unsafe parts | `4419306` | No open card route, no open webhook, a limit on login codes |
| 2. One payments module | `d6db3d9`, `5036558` | One payment record and one flow for every purpose, on EdfaPay Checkout |
| 3. No lost payments | `86b993f` | Missed callbacks recovered, money held for review, admin routes |
| 4. Separate accounts per service | `0c4b4da` | The ledger shows what each service took in |
| 5. A subscription per service | `87b11ca` | Balances per user and service, with a history of every change |
| 6. Packages and prices without a deploy | `a2d823a`, `7b6d8bb` | `/admin/products`, with versions and history |
| 7. Apple in-app purchase | `48992bd`, and the review fixes after it | Translation minutes sold on iPhone through Apple |

## Payment task 1: Close the unsafe parts (`4419306`)

- **Deleted `src/modules/payment`.** `POST /payment/charge` took card data without a login and logged the full card number and CVV. `POST /payment/webhook` accepted any signature.
- **Removed the `/transactions` controller.** It listed every user's payment references, and accepted new ones, without a login. The service stays, because fuel uses it.
- **Ciro Fuel payments are refused in production** while the only transfer provider is the mock. The check runs before the owner's wallet is charged.
- **`POST /auth/verify-otp` is limited** to 5 tries per phone number per 15 minutes. A new code does not reset the count.
- `test/closed-routes.e2e-spec.ts` checks that no route answers the removed paths.

## Payment task 2: One payments module (`d6db3d9`, `5036558`)

- **New module, `src/modules/payments`.** A service registers a `PaymentHandler` for its purpose, such as `wallet_top_up` or `translation_minutes`, and calls `PaymentsService.start`.
- **Providers sit behind `PaymentProvider`:** `edfapay`, `mock` and, since Task 7, `apple`. The provider of a purpose comes from the first of these that is set:
  1. `PAYMENT_PROVIDER_<PURPOSE>_<PLATFORM>`;
  2. `PAYMENT_PROVIDER_<PURPOSE>`;
  3. the handler's default.
- **The server refuses to start** with an unknown provider, or with `mock` in production.
- **A completed payment and its handler share one MongoDB transaction,** so a repeated webhook changes nothing.
- **EdfaPay uses the Checkout API** (`api.edfapay.com`):
  - requests are form data, signed with the password, always in SAR;
  - card and Apple Pay callbacks are checked by hash;
  - a paid callback whose amount or currency differs is refused;
  - a signed status request supports recovery.
- **Callback route:** `POST /payments/webhook/edfapay`. The old fuel path, `/ciro-fuel-payment/webhook`, runs the same code.
- **Settings:** `EDFAPAY_CLIENT_KEY`, `EDFAPAY_PASSWORD`, `EDFAPAY_RETURN_URL` and `EDFAPAY_PAYMENT_URL`. The server refuses to start when the client key is set without a password or a return URL.

## Payment task 3: No lost payments (`86b993f`)

- **Paid but not credited:**
  - settling records credit failures, and the recovery job retries them;
  - refusals, repeated credit failures, a payment paid after it failed, and conflicting results go to `needs_review`, with one ops alert each.
- **The recovery job** runs on the `payments-maintenance` queue:
  - status checks, with backoff;
  - one grouped alert per payment stuck for 1 hour;
  - expiry after 24 hours.
- **A top-up to a frozen wallet** is refused before payment: 409 `ACCOUNT_FROZEN`.
- **New admin routes** (admin key):

| Route | What it does |
| --- | --- |
| `GET /admin/payments` | Lists payments |
| `POST /admin/payments/:id/refunds` | Records a refund |
| `POST /admin/payments/:id/complete` | Completes a payment by hand |

- **The app sees** `needs_review` as `pending`, and `refunded` as `failed`.
- **Limit:** EdfaPay's status request needs EdfaPay's payment ID, and only a callback carries it. A payment that got no callback at all is alerted as stuck, and a person completes it.
- **Setting:** `OPS_ALERT_WEBHOOK_URL`. Without it, alerts reach only the log.

## Payment task 4: Separate accounts per service (`0c4b4da`)

- **New system ledger accounts:** `gateway_clearing`, `fuel_settlement` and `translation_revenue`. Task 7 adds `apple_clearing`.
- **Each provider names the account its money arrives in:**
  - EdfaPay: `gateway_clearing`;
  - mock: `simulation_funding`;
  - Apple: `apple_clearing` for real money, `simulation_funding` for sandbox money.
- **Top-ups and refunds:** a top-up is credited from that account, and a refund goes back to it.
- **Accounts per service:** fuel holds sit in `fuel_settlement`, and `card_settlement` stays for the kids' cards only.
- **A payment whose provider is gone moves no money.** It goes to review, or the admin route answers 409.

## Payment task 5: A subscription per service (`87b11ca`)

- **New module, `src/modules/subscriptions`,** with three collections:

| Collection | What it holds |
| --- | --- |
| `service_products` | The packages each service sells |
| `service_subscriptions` | One record per user and service |
| `service_balance_entries` | Every change to a balance. Append-only, with a unique idempotency key. |

- **`getBalance`, `grant` and `consume` are the only way in.** Each change writes the balance and its entry in one transaction, or joins the caller's.
- **`consume` never takes more than the balance.** Asked for more, it takes what is there; when the balance is empty, it writes nothing.
- **Translation keeps its balance here.** `GET /translation/balance` and `GET /users/me` answer as before. `User.subscription` is removed.

## Payment task 6: Packages and prices without a deploy (`a2d823a`, `7b6d8bb`)

- **New admin routes,** behind `JwtAuthGuard` and `SuperAdminGuard`. The shared admin key opens none of them.

| Route | What it does |
| --- | --- |
| `GET /admin/products?service=translation` | Lists every package, also the ones turned off |
| `POST /admin/products` | Adds a package |
| `PATCH /admin/products/:id` | Changes `name`, `priceHalalas`, `active` or `sortOrder`. Since Task 7, it also sets `appleProductId`, once. |
| `GET /admin/products/:id/history` | Shows past changes, newest first |

- **Every change needs `version`.** An old version answers 409, so two admins never overwrite each other.
- **Every change is kept** in `service_product_history`, which is append-only.
- **`units`, `type` and `service` never change.** No route deletes a product: `active: false` stops selling it.
- **Payment IDs are UUID strings,** and are stored as strings on balance entries (`7b6d8bb`).
- **Postman:** `docs/service-products.postman_collection.json`.

## Payment task 7: Apple in-app purchase (`48992bd` and the review fixes)

Translation minutes are digital credits, so an iPhone must sell them through Apple (App Store guideline 3.1.1).

### The flow

1. The app calls `POST /translation/purchases` with `platform: 'ios'`.
2. The server answers `next: { kind: 'store', storeProductId, accountToken }`. The token is a UUID the server keeps per user, in `store_account_tokens`.
3. The app buys the product in Apple's sheet, with `accountToken` as `appAccountToken`.
4. The app sends Apple's signed transaction to `POST /payments/apple/transactions`.
5. The server checks the signature, adds the minutes, and answers `{ paymentId, status, remainingSeconds }`.

### New routes

| Route | Login | What it does |
| --- | --- | --- |
| `POST /payments/apple/transactions` | JWT | Takes `signedTransaction` (a StoreKit 2 JWS) and an optional `paymentId` |
| `POST /payments/webhook/apple` | None, the payload is signed by Apple | Takes App Store Server Notifications V2 (`signedPayload`) |
| `GET /payments/:id` | JWT | Answers `{ paymentId, purpose, status }` to the payer, and 404 to anyone else |

### How a transaction is checked, in order

1. **Signature.** Apple's library checks the chain to Apple Root CA - G3 (embedded, fingerprint tested), revocation online, the bundle ID and the environment. A refused signature answers 400; a check that may pass later answers 503.
2. **Account token.** An unknown or missing token answers 422, with an alert in production and a warning elsewhere. Another user's token answers 403.
3. **Environment:**
   - a production server takes Production money, and Sandbox money only from users in `APPLE_SANDBOX_USER_IDS` and from the account of `REVIEW_PHONE_NUMBER`;
   - other servers take Sandbox only.
4. **Kind of purchase.** Only one `Consumable` (`quantity` 1) is accepted. Anything else answers 422, with an alert.
5. **Repeats.** A transaction already saved is credited again only when its payment is still open, and gets the same answer as before. A partial unique index on `providerTransactionId` (Apple only) lets one payment carry it.
6. **Refund already done.** A transaction Apple already refunded answers 409, and adds nothing.
7. **The payment to use,** the first that matches:
   1. the `paymentId` the app sent, when it is the user's open Apple payment for this product;
   2. otherwise, the user's oldest open one;
   3. otherwise, a new payment, with the key `apple:{transactionId}`. Its package and price come from the handler's `productForStore`.
8. **Settle.** The handler adds the minutes, the ledger posts the sale, and the payment completes, all in one transaction.

### Notifications

| Type | What happens |
| --- | --- |
| `ONE_TIME_CHARGE` | Checked and credited as above, for the user of the token |
| `REFUND` | The whole payment is refunded, with key `apple-refund:{transactionId}:{revocationDate}`. The minutes are taken back, down to zero, and the ledger sale is reversed. A partial refund raises `APPLE_PARTIAL_REFUND` for a person. |
| `REFUND_REVERSED` | The latest refund is reversed: what it took comes back, and so does the sale |
| `TEST`, `CONSUMPTION_REQUEST` and the rest | Logged only |

A problem that a retry cannot fix answers 200, so Apple stops sending it. Any other error answers 5xx, so Apple sends the notification again.

### Changes in other modules

- **Payments:**
  - Providers can declare `platforms`, `store`, `expiresQuietly`, `ledgerAccountFor` and `assertReady`. Startup refuses `apple` for Android or for every platform, and for a purpose whose handler has no `productForStore`.
  - An Apple payment with no transaction fails after 24 hours with no alert, because the user usually cancelled in Apple's sheet. A paid one whose credit fails still alerts.
  - The refund rules move to the new `PaymentRefundsService`, shared by the admin route and Apple. A reversed refund keeps `reversedAt` and no longer counts as refunded.
  - A new review reason, `refund_reversed`: Apple reversed the refund of a payment that was never credited.
- **Subscriptions:** a new reason, `refund`.
  - `takeBack` takes a grant's units back, down to zero.
  - `giveBack` returns exactly what a take-back took.
  - A key cannot be reused across grant, usage, take-back and give-back.
- **Products:** `appleProductId` can be set once with PATCH. A different value later answers 400. A value another product sells answers 409.
- **Translation:**
  - The minutes handler refunds full packages only, and reverses refunds.
  - A repeated `Idempotency-Key` answers with the first payment, before the price check. A key used for another package answers 409.

### Fixes from the code review

- **A paid transaction always finds its package.** The package lookup asks every handler, so a transaction still adds minutes after `PAYMENT_PROVIDER_TRANSLATION_MINUTES_IOS` is emptied, for example in a rollback.
- **A `REFUND` that arrives before its purchase is saved answers 503,** so Apple sends it again. Before this fix it answered 200 and was lost, and a later retry of the purchase would have added minutes that were already paid back.
- **A reversal that cannot be recorded** raises the alert `APPLE_REFUND_REVERSAL_NOT_RECORDED`.

### New settings

| Setting | Meaning |
| --- | --- |
| `PAYMENT_PROVIDER_TRANSLATION_MINUTES_IOS` | `apple` sells minutes on iPhone |
| `APPLE_BUNDLE_ID` | The app's bundle ID. Required when Apple is selected. |
| `APPLE_APP_APPLE_ID` | The app's numeric Apple ID. Required in production. |
| `APPLE_SANDBOX_USER_IDS` | User IDs, separated by commas, that may buy with sandbox money on production, such as a tester's |

They are in `.env.example`, in the Joi validation in `app.module.ts` and in `deploy.yml`. The App Store Server API and its In-App Purchase key are not used.

### Tests

- **Unit:** the Apple verifier (environments and the root fingerprint), the Apple config, the Apple provider, the Apple transactions service, the payments controller, the refunds service, the provider selector, `takeBack` and `giveBack`, `appleProductId`, and the translation handler and packages.
- **Real database, no Redis:**
  - `test/apple-purchases.e2e-spec.ts`, 13 cases:
    - one token per user;
    - minutes added once, from the app or from Apple;
    - the app closing halfway;
    - Ask to Buy after the payment expired;
    - another user's transaction;
    - a refund and its reversal;
    - sandbox money on production;
    - expiry with no alert;
    - `GET /payments/:id`;
    - a repeated key after a price change;
    - both review fixes;
    - a clean reconciliation.
  - `test/service-products.e2e-spec.ts` covers `appleProductId` on PATCH.
- **Not run on this machine:** the suites that need Redis, `test/translation-purchases.e2e-spec.ts` among them.

## Deploy notes

- **Secrets to add on GitHub:**
  - the EdfaPay settings of Task 2;
  - `OPS_ALERT_WEBHOOK_URL`;
  - the four Apple settings.
- **Apple setting in production:** leave `PAYMENT_PROVIDER_TRANSLATION_MINUTES_IOS` empty until Rollout step 10.
- **Super admin role:** grant it on the server with `node dist/scripts/user-role.js grant <phone>`. The script refuses while `SMS_PROVIDER` is `none`.
- **Staging:** finish open fuel payments before Task 4 is deployed.

## Steps that need a person

- [ ] **EdfaPay dashboard:** set the callback URL to `POST /payments/webhook/edfapay`.
- [ ] **App Store Connect:**
  - accept the Paid Apps Agreement;
  - create one consumable per package;
  - set the notification URL (version 2), production and sandbox;
  - note the app's Apple ID.
- [ ] **Packages:** set `appleProductId` on each one with Postman.
- [ ] **App Review:** set `REVIEW_PHONE_NUMBER` and `REVIEW_LOGIN_CODE` (`DEPLOYMENT.md`, Store review). That account may buy with sandbox money. Its user ID is not needed in `APPLE_SANDBOX_USER_IDS`.
- [ ] **Super admin role:** grant it on staging and on production.
- [ ] **Sandbox tests on a real iPhone:**
  - a purchase adds the minutes once;
  - closing the app halfway still adds them;
  - a refund takes them back.

## Translation tasks, for context

Done in the translation session and merged into this branch:

- **Engines and model choice:** one engine interface with the `google` and `gemini` engines, and model choice without a deploy (`/admin/ai-services`).
- **Calls and talk and translate:** translated voice in 1:1 calls, and talk and translate over the socket.
- **Credits:** one shared balance, and 60 free minutes for each new user.
- **Buying minutes:** with a payment (Task 10).
- **Later tasks:** the comparison logs, reels moderation through the router, and the `google-plus` option.
