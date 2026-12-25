# Backend and mobile plan: payments, subscriptions and voice translation in Ciro

Dec 24, 2026 · @Rawan Mostafa

## How to use this folder

Put the `ciro-plan/` folder in the root of both repos. Every path in this file starts from that root.

| Path | What it holds |
| --- | --- |
| `ciro-plan/PLAN.md` | This plan |
| `ciro-plan/screens/` | A PNG of each new screen, 390 wide at 3x |
| `ciro-plan/screens-html/` | The same screens as HTML, for exact sizes, colors and Arabic text |
| `ciro-plan/diagrams/` | The two design diagrams |

Which tasks belong to which repo:

- **`ciro-app-backend-local` (NestJS):** Payment tasks 1 to 7 and Tasks 1 to 13.
- **`ciro-chat-app` (Flutter):** Mobile tasks 1 to 8.

Rules for Claude Code:

1. Work on `feat/027-ciro-fuel`. Do one task at a time, in the order of the stage table, and stop after each one for review.
2. Check the code before changing it. The file names here are from the commits named below, and the code may have moved since.
3. Before changing a screen, open its PNG and its HTML from the Screens section.
4. Follow the contract section exactly. If a change is needed there, stop and ask.
5. Run the existing tests and add tests for the new behavior before calling a task done. Each task ends with a "Done when" line.
6. Never put a key, password or price in the code. If one is missing, name the variable and stop.
7. Do not merge, deploy or tag a release.

These steps need a person, so leave them unticked and list them at the end of the task: the Google Cloud console, App Store Connect, the EdfaPay dashboard, granting the super admin role, and tests on real phones.

Until the open decisions are closed, use these values:

- **Packages:** three test packages of 60, 180 and 600 minutes, on staging only, with made-up prices.
- **Default model:** `google-standard` for every translation service.
- **Android:** buying minutes stays hidden in production.

## What we are building

This plan is for the backend team and the mobile team. It has two parts:

- **Payments and subscriptions.** All payments go through one module, and any service that sells something calls it. Each service keeps its own subscription and balance, so a change in one never touches another.
- **Translation.** Two features share one translation layer that can run on either of two engines. A super admin chooses the model from the backend, without a deploy or an app update.

| Feature | What the user gets | What exists today |
| --- | --- | --- |
| Voice translation in video calls | You choose text or voice. With voice, the other person’s own voice is muted and the model’s voice replaces it. | Captions only, through Google Speech-to-Text and Translate |
| Talk and translate (new screen) | Two people share one phone. Each holds their own button and speaks, and the other reads and hears it in their language. Works outside calls, like Google Translate. | Nothing yet |

The two engines:

- **`google`**: Speech-to-Text, then Translate, then Text-to-Speech. The first two already run in calls; Text-to-Speech is new.
- **`gemini`**: Gemini 4 Live Translate (`gemini-4-live-translate`). One streaming session takes speech in and returns translated speech plus both transcripts.

The first release of translated voice covers 1:1 calls. Group calls keep captions only. Work continues on `feat/027-ciro-fuel` in both repos. File references are from mobile commit f6112a3 and backend commit `48d8b7e`.

Nothing is in production yet, so there are no real users, balances or payments to migrate. If the app launches before the payment tasks are finished, anything created by then will need a migration. Tag the first production release before merging anything else from this plan. Only Payment task 1 and Mobile task 1 belong in that release.

## Decisions made

Payments and subscriptions:

- **One payment module:** every service calls it. No service talks to a payment provider itself.
- **What is sold as a subscription:** translation only for now. The design must accept more services without changing the payment module.
- **Translation packages:** packs of minutes that do not expire. Monthly plans may come later.
- **How minutes are paid:** a separate payment, not from the Ciro wallet. On iPhone it goes through Apple in-app purchase. Staging uses a mock until that is built.
- **Fuel and kids allowance:** both keep spending from the wallet.
- **Free minutes:** every new user starts with 60 minutes, shared by both translation features.
- **Price:** the same rate per minute, whichever model runs.
- **Where packages and prices are set:** in the database, by a super admin. Postman comes first, and a dashboard can use the same routes later. A price change needs no deploy and no app update.
- **Group calls:** each translated speaker is charged separately. Three speakers for one minute use three minutes.

Translation:

- **Who can change a model:** only a super admin, from Postman. No admin page in this version.
- **Text or voice:** the listener chooses. With voice, the speaker is muted on the listener’s phone and the model’s voice plays instead.
- **Which voice:** one fixed model voice, not a copy of the speaker’s voice.
- **Length of a press:** no limit. The time comes off the user’s balance, and translation stops when it reaches zero.
- **Where talk and translate opens from:** a button in the top bar of Chats, next to Ciro Fuel.
- **Talk and translate works both ways:** the person in front of the user can reply on the same phone, and the reply is translated back to the user’s language.
- **The user’s default language:** the language the app is set to now, in talk and translate and in calls. The user can still pick another one.

## Who does what, and in what order

Each stage ends with a check that both teams run together on staging. Backend tasks are called Payment task and Task. Mobile tasks are called Mobile task.

| Stage | Backend | Mobile | Done when both teams see |
| --- | --- | --- | --- |
| 1. Before the first production release | Payment task 1 | Mobile task 1 | No unsafe payment route, and no screen that shows fake money |
| 2. Payments and balance | Payment tasks 2 to 5, Task 9 | Mobile tasks 2 and 3 | A real top-up reaches the wallet, and a new user sees 60 minutes |
| 3. Engines and buying minutes | Tasks 1 to 6, Payment task 6, Tasks 10 and 11 | Mobile tasks 4 and 5 | A test purchase adds minutes, and a price change shows in the app |
| 4. Translation features | Tasks 7 and 8 | Mobile tasks 6 and 7 | Voice in a 1:1 call, and talk and translate, on two real phones |
| 5. Selling minutes on iPhone | Payment task 7 | Mobile task 8 | An Apple sandbox purchase adds minutes once, and a refund takes them back |
| 6. Afterwards | Tasks 12 and 13 | None | Models can be compared for test users |

Mobile tasks 1, 3 and 5 need nothing new from the backend, so mobile can start them now. For the others, mobile builds against the contract section with fake responses, and connects to staging when the backend task is done.

Mobile task 5 must be in users’ hands before voice mode is turned on. Otherwise calls will not end correctly.

## Payments and subscriptions design

A service asks the payments module to start a payment. When the money arrives, the module tells that service, and the service updates its own balance.

![Every service pays through one module and keeps its own balance](diagrams/payments-module.png)

Image: `ciro-plan/diagrams/payments-module.png`

Three parts, each with one job:

| Part | Holds | Today |
| --- | --- | --- |
| Payments module | Every payment, its purpose and its status | Two separate EdfaPay integrations: `payment` and `ciro-fuel-payment` |
| Wallet ledger | Money in SAR | Works well. Keep it as it is, with one account per service. |
| Subscriptions module | Each user’s balance and plan, per service | Translation seconds inside the `User` record, with unused `tier`, `status` and `expiresAt` fields |

Adding a paid service later takes three things: a service key, its products, and a payment handler. The payments module does not change.

## Backend tasks: payments

These are in build order. Payment task 1 is small and must be done before the first production release. Payment task 6 also needs Task 6, which adds the super admin role.

### Payment task 1: Close the unsafe parts

- [ ] Delete `src/modules/payment/`. `POST /payment/charge` works without a login and prints the full card number and CVV to the server log. `POST /payment/webhook` accepts any signature.
- [ ] Remove the controller of `/transactions`. It works without a login, lists every user’s payment references and lets anyone add one. Keep the service, because fuel uses it.
- [ ] Refuse Ciro Fuel payments in production while the only transfer provider is `MockCardTransferProvider`. Today the wallet is charged and the station receives nothing.
- [ ] Limit attempts on `POST /auth/verify-otp`. It has no limit today, so a login code can be guessed.

No screen in the app uses the two `payment` routes or `/transactions` today.

**Done when:** the three open routes answer 404, repeated wrong codes are refused, and production refuses a fuel payment before touching the wallet.

### Payment task 2: One payments module

- [ ] Create `src/modules/payments/` from the code in `ciro-fuel-payment`. It already verifies the signature, the amount and the currency, and handles repeated requests.
- [ ] Give every payment one record: user, purpose, reference, amount in halalas, provider, status, provider transaction ID and idempotency key.
- [ ] Put providers behind `PaymentProvider`: `edfapay` and `mock` now, `apple` and `google` later.
- [ ] Choose the provider per purpose and platform from configuration, such as `PAYMENT_PROVIDER_TRANSLATION_MINUTES=mock`. Refuse `mock` at startup in production.
- [ ] When a payment succeeds, mark it completed and run the service’s handler in one MongoDB transaction. A repeated webhook must change nothing.
- [ ] Use one webhook, `POST /payments/webhook/edfapay`. Keep the old fuel webhook path pointing to it until the EdfaPay dashboard is changed.
- [ ] Keep `POST /ciro-fuel-payment/checkout` and `GET /ciro-fuel-payment/:id` working on top of the new module, because the app uses them.
- [ ] Write no migration for old `CiroFuelPayment` records, because they are only test payments. Keep the ledger key format `edfapay-top-up:{paymentId}` for new top-ups, so none is credited twice.
- [ ] In `deploy.yml`, replace the three old EdfaPay variables with `EDFAPAY_API_KEY`, `EDFAPAY_WEBHOOK_SECRET`, `EDFAPAY_SUCCESS_URL` and `EDFAPAY_FAILURE_URL`. Without them, top-up answers 503.

```ts
// Any service that sells something calls this
interface PaymentsService {
  start(input: {
    userId: string;
    purpose: string;          // 'wallet_top_up', 'translation_minutes', ...
    referenceId?: string;     // product ID, empty for a wallet top-up
    amountHalalas: number;
    idempotencyKey: string;
  }): Promise<{
    paymentId: string;
    status: 'pending' | 'completed' | 'failed';
    next:
      | { kind: 'redirect'; url: string }            // EdfaPay page
      | { kind: 'store'; storeProductId: string; accountToken: string }  // Apple
      | { kind: 'none' };                            // mock
  }>;
}

// Each service registers one of these at startup
interface PaymentHandler {
  purpose: string;
  // Refuse before any money moves, for example when a wallet is frozen
  canStart(userId: string, referenceId?: string): Promise<void>;
  // Runs in the same transaction that marks the payment completed
  onPaid(payment: Payment, session: ClientSession): Promise<void>;
}
```

**Done when:** fuel top-up works through the new module with no app change, no other module imports an EdfaPay client, and the existing payment tests pass.

### Payment task 3: No lost payments

- [ ] Add a job that asks EdfaPay for the status of payments still pending after 10 minutes, and settles them like a webhook would. Today a missed webhook leaves the payment pending forever. EdfaPay documents a status request, so confirm its exact endpoint with them first.
- [ ] If a payment is approved after it was marked failed, mark it `needs_review` and alert through `OpsAlertService`. Today the webhook is refused and nobody is told.
- [ ] Refuse a wallet top-up before payment when the wallet is frozen. A linked child’s wallet is frozen, so today the child can pay and the money is never added.
- [ ] If a handler still fails after the money arrived, keep the payment as `needs_review` and alert. Never drop it.
- [ ] Handle refunds by hand in the EdfaPay dashboard for now, and record each one on the payment.

**Done when:** with the webhook switched off, a paid top-up still reaches the wallet, and every stuck payment raises an alert.

### Payment task 4: Separate accounts per service

- [ ] Add ledger system accounts: `gateway_clearing` for money arriving from EdfaPay, `fuel_settlement` for fuel and `translation_revenue` for minutes. Keep `card_settlement` for the kids’ cards only. All of them share `card_settlement` today.
- [ ] Post every minutes purchase from `gateway_clearing` to `translation_revenue`, so all sales are in one ledger.
- [ ] Post mock payments from `simulation_funding`, so test money never mixes with real money.
- [ ] Finish or cancel the open test fuel payments on staging before this change. The current checks compare old entries with the current account, so they would reject those payments afterwards.
- [ ] Do not edit old entries. The ledger is append-only.

**Done when:** the ledger alone shows what each service took in, and the nightly reconciliation stays clean.

### Payment task 5: A subscription per service

- [ ] Create `src/modules/subscriptions/` with the three collections below.
- [ ] Give services one way in: `getBalance`, `grant` and `consume`, each with the user and the service key. No service writes the collections directly.
- [ ] Replace `translationSecondsBalance` on `User` with the `translation` subscription, and remove `tier`, `status`, `expiresAt` and `paymentCustomerId` from `User`. Test balances do not need moving.
- [ ] Keep the response of `GET /translation/balance` and `GET /users/me` the same, filled from the new module.
- [ ] Support a `monthly` product type in the data, but build no renewal yet.

| Collection | One record per | Main fields |
| --- | --- | --- |
| `service_products` | Product | `service`, `name`, `type` (`pack` or `monthly`), `units`, `priceHalalas`, `appleProductId` (optional), `active`, `sortOrder`, `version` |
| `service_subscriptions` | User and service (unique) | `status`, `balanceUnits`, `unit`, `expiresAt` (empty for packs) |
| `service_balance_entries` | Change to a balance | `reason` (`welcome`, `purchase`, `usage`, `admin`), `units`, `paymentId`, `idempotencyKey` (unique) |

**Done when:** every change to a translation balance has an entry that explains it, and a second test service can be added without editing the payments module or the translation module.

### Payment task 6: Change packages and prices without a deploy

Fuel prices already work this way: one database record, changed through `PUT /fuel-prices`. Packages follow the same idea, but need a super admin instead of the shared admin key.

- [ ] Keep every package and price in `service_products`. Never write a price in the backend code, in `.env` or in the app.
- [ ] Add the four routes below behind `SuperAdminGuard`, and add them to the Postman collection.
- [ ] Apply a new price to new purchases only. Copy the price onto the payment when it starts, so a change never affects a payment in progress.
- [ ] Never change the minutes of an existing package. Add a new package and turn the old one off, so old payments always match what was sold.
- [ ] Never delete a package. Set `active` to `false` and the app stops showing it.
- [ ] Refuse a price or a number of minutes that is zero, negative or not a whole number.
- [ ] Require `version` in every change and return 409 if it is out of date. Save who changed what, and when, in `service_product_history`.

| Route | What it does |
| --- | --- |
| `GET /admin/products?service=translation` | Lists all packages, including the ones turned off |
| `POST /admin/products` | Adds a package: `service`, `name`, `type`, `units`, `priceHalalas` |
| `PATCH /admin/products/:id` | Changes `name`, `priceHalalas`, `active` or `sortOrder` |
| `GET /admin/products/:id/history` | Shows past changes |

This request changes a package to 19 SAR (an example price):

```json
PATCH /admin/products/PRODUCT_ID
Authorization: Bearer SUPER_ADMIN_ACCESS_TOKEN

{
  "priceHalalas": 1900,
  "version": 3
}
```

Neither the backend nor the app has an admin dashboard today. When one is built, it calls these routes and nothing changes in the backend.

**Done when:** a new price shows in the app without a deploy, a payment already started keeps its old price, and a normal user is refused.

### Payment task 7: Apple in-app purchase

Needs Payment tasks 2, 5 and 6. The user pays inside Apple’s own payment sheet, and Apple gives the app a signed transaction. The server checks that signature before it adds any minutes.

Setup in App Store Connect, by the account holder:

- [ ] Accept the Paid Apps Agreement and complete the bank and tax details. Purchases do not work in App Review without them.
- [ ] Create one consumable product per package under `com.cirochat.zooz.chinaparts`, with its price.
- [ ] Create an In-App Purchase key. Put it in the server’s secrets, never in the repo or in chat.
- [ ] Set the server notifications URL (version 2) for production and for sandbox.
- [ ] Apply to the App Store Small Business Program, which lowers Apple’s commission from 30% to 15% for businesses that qualify.

Backend:

- [ ] Add an `apple` provider behind `PaymentProvider`, and use it for `translation_minutes` when the app says it runs on iPhone.
- [ ] Give each user one random UUID, made by the server. Return it as `accountToken` in `next`, so every Apple purchase can be traced to its user.
- [ ] Let a super admin set the Apple product ID when adding or changing a package. For iPhone, return only packages that have an `appleProductId`.
- [ ] Add `POST /payments/apple/transactions`. Verify the signature with `@apple/app-store-server-library`, then check the bundle ID, the product, the environment and that `accountToken` belongs to the user.
- [ ] Use Apple’s `transactionId` as the unique key. The same transaction never adds minutes twice, whether it comes from the app, a retry or a notification.
- [ ] Accept a valid transaction even without a payment record, for example when the app closed during payment. Find the user from `accountToken` and the package from the product.
- [ ] Add `POST /payments/webhook/apple`. On `ONE_TIME_CHARGE`, add the minutes if the app never reported the purchase.
- [ ] On `REFUND`, take back the refunded minutes, down to zero and never below. On `REFUND_REVERSED`, add back what was taken. Record both as balance entries with the reason “refund”.
- [ ] Close Apple payments that never got a transaction after 24 hours, without an alert. The user usually just cancelled.
- [ ] In production, accept sandbox transactions only from accounts in a test list. App Review buys in the sandbox, so the demo account we give Apple must be on that list.
- [ ] Save the price and currency from the transaction on the payment. Skip the `price_changed` check here, because Apple shows and charges its own price.
- [ ] Post the sale to the ledger from a new `apple_clearing` account at the package price. Apple pays out later and keeps its commission, so compare with its monthly report by hand.

**Done when:** a sandbox purchase adds the minutes once, a purchase survives closing the app halfway, and a refund takes the minutes back.

## Translation design

Each feature brings its own audio in and sends its own result out. Everything between is one interface, so changing the engine changes nothing in the app or the rest of the backend.

![Both features use one engine layer, and the backend picks the model](diagrams/translation-engine-layer.png)

Image: `ciro-plan/diagrams/translation-engine-layer.png`

### Services and model options

Each service has its own setting, so calls can run on Gemini while talk and translate stays on Google.

| Service key | What it covers | Options | Default |
| --- | --- | --- | --- |
| `call_captions` | Captions in calls | `google-standard`, `google-plus`, `gemini-live` | `google-standard` |
| `call_voice` | Translated voice in 1:1 calls, with its captions | `google-standard`, `google-plus`, `gemini-live` | `google-standard` |
| `talk_translate` | Talk and translate | `google-standard`, `google-plus`, `gemini-live` | `google-standard` |
| `reels_moderation` | Reels content check | `sightengine`, `stub` | Current `MODERATION_PROVIDER` value |

An option is a fixed, named combination of models:

| Option | Engine | Speech to text | Translation | Voice |
| --- | --- | --- | --- | --- |
| `google-standard` | `google` | Current Speech-to-Text | Current Google Translate | WaveNet |
| `google-plus` | `google` | Current Speech-to-Text | Translation LLM | Chirp 3 HD |
| `gemini-live` | `gemini` | Gemini 4 Live Translate | Same model | Same model |

## Backend tasks: translation

The tasks are in build order. Tasks 1 to 8 do not wait for the payment tasks. Task 9 needs Payment task 5. Task 10 needs Payment tasks 2, 5 and 6. Tasks 7 and 8 can run in parallel once 1 to 6 are done.

### Task 1: Google Cloud setup

- [ ] Enable `texttospeech.googleapis.com` and `aiplatform.googleapis.com` on the backend’s Google project.
- [ ] Give the backend service account `roles/aiplatform.user` (shown in the console as Agent Platform User).
- [ ] Add the packages `@google/genai` and `@google-cloud/text-to-speech`.
- [ ] Reuse the existing `GOOGLE_*` variables. Connect Gemini through Google Cloud with location `global`, so no extra API key is needed.

**Done when:** a small script opens a Gemini session and gets a Text-to-Speech reply using the backend’s own credentials.

### Task 2: One engine interface

- [ ] Define the interface below in `src/modules/translation/engines/`. Engines know nothing about LiveKit, sockets or billing.
- [ ] Move the LiveKit part of `speech-pipeline.service.ts` (join the room, subscribe to the speaker, read audio) into its own audio source class.

```ts
interface TranslationEngine {
  readonly name: 'google' | 'gemini';
  open(options: {
    model: ModelOption;         // the option chosen in Task 5, including its voice
    sourceLanguage?: string;    // set in talk and translate, empty in calls
    wantAudio: boolean;         // false = captions only
  }, on: EngineCallbacks): Promise<EngineSession>;
}

interface EngineSession {
  addTarget(language: string): Promise<void>;
  removeTarget(language: string): Promise<void>;
  sendAudio(pcm16k: Buffer): void;  // 16-bit mono, 16 kHz
  endInput(): Promise<void>;        // resolves when all output has arrived
  close(): Promise<void>;
}

interface EngineCallbacks {
  onSourceText(text: string, isFinal: boolean, language?: string): void;
  onTranslatedText(target: string, text: string, isFinal: boolean): void;
  onAudio(target: string, pcm24k: Buffer): void;  // 16-bit mono, 24 kHz
  onError(reason: string): void;
}
```

**Done when:** both engines compile against the interface and a fake engine can drive the tests.

### Task 3: The `google` engine

- [ ] Move the current Speech-to-Text code behind the interface, including stream rotation and the silence gate. Keep one Speech-to-Text stream per speaker, however many target languages there are.
- [ ] When `wantAudio` is true, send each final translated sentence to Text-to-Speech (`LINEAR16`, 24 kHz). Never voice interim text.
- [ ] When `sourceLanguage` is set, pass it directly instead of auto-detecting. Support `ar-EG` as well as `ar-SA`.

**Done when:** today’s call captions behave exactly as before, the existing translation tests pass, and final sentences also produce audio.

### Task 4: The `gemini` engine

- [ ] Open one Live session per target language, because the config takes a single `targetLanguageCode`.
- [ ] Use this setup: audio output, `echoTargetLanguage: false`, input and output transcription on, and one fixed prebuilt voice. Set the voice every time, because the default copies the speaker’s voice.
- [ ] Send audio continuously in 100 ms chunks, silence included. Do not put the current silence gate in front of Gemini.
- [ ] On `endInput`, keep sending silence until there has been no audible speech and no new text for about 2.5 seconds, then resolve. Gemini sends audio non-stop, silence included, so check loudness: waiting for audio to stop arriving never ends.
- [ ] Handle the server’s `goAway` message by opening a new session before the old one closes. The general Live API limit is about 10 minutes per connection.

**Done when:** a test script sends the same recording through both engines and gets text and audio back from each.

### Task 5: Model selection in the backend

- [ ] Add a module at `src/modules/ai-services/` with the list of services and options in code. Refuse any option that is not on the list for that service.
- [ ] Store the choices in a MongoDB collection, `ai_service_configs`, with one record per service. Create missing records with the defaults at startup. Staging and production have separate databases, so their choices stay separate.
- [ ] Store every change in `ai_service_config_history`: who, when, old value and new value.
- [ ] Add `AiServiceRouter.resolve(service, userId)`. It returns `testOption` when the user is in `testUsers`, and `option` for everyone else.
- [ ] Cache the records for 30 seconds in each server. If MongoDB is unreachable, keep using the last known choice.
- [ ] Resolve once, when a session starts. A running call keeps its model until it ends.
- [ ] In calls, the listener’s user ID decides the option. Do not share one pipeline between listeners on different options, so a test user never changes what others hear.
- [ ] If the chosen option fails to start or breaks mid-session, use `fallback` for that session only and alert through the existing `OpsAlertService`. Never change the saved choice automatically.
- [ ] Give test users no fallback. They must see the real error.

A record looks like this. Everyone is on Google, and two test accounts are on Gemini:

```json
{
  "service": "call_voice",
  "option": "google-standard",
  "fallback": null,
  "testOption": "gemini-live",
  "testUsers": ["USER_ID_1", "USER_ID_2"],
  "version": 7,
  "updatedBy": "SUPER_ADMIN_USER_ID",
  "updatedAt": "2026-12-23T20:00:00Z"
}
```

**Done when:** changing a record moves new sessions to the new model within 30 seconds, and no running call is interrupted.

### Task 6: Super admin access

The backend has no super admin role today. It has one shared `ADMIN_API_KEY`, which also opens the money ledger and the fuel admin routes, so do not use it for these routes.

- [ ] Add `role` to `User`: `user` or `super_admin`, default `user`.
- [ ] Add `SuperAdminGuard` and use it after `JwtAuthGuard`. Read the role from the database on every request, not from the token, so removing the role works at once.
- [ ] Grant and remove the role only with a script run on the server. No API route may accept `role`.
- [ ] Limit attempts on `POST /auth/verify-otp`. It has no limit today, so a login code can be guessed.
- [ ] Never grant the role on an environment with `SMS_PROVIDER=none`. Every login code there is `123456`.
- [ ] Add the four routes below. Take `updatedBy` from the token, never from the request body.
- [ ] Before saving, run a short live check of the new option or test option. If it fails, refuse the change and return the reason, such as a missing Google permission.
- [ ] Require `version` in every change and return 409 if it is out of date, so two admins cannot overwrite each other.
- [ ] Add a Postman collection with the four requests.

| Route | What it does |
| --- | --- |
| `GET /admin/ai-services` | Lists every service, its current choice and its allowed options |
| `PATCH /admin/ai-services/:service` | Changes `option`, `fallback`, `testOption` or `testUsers` |
| `POST /admin/ai-services/:service/check` | Tests an option without saving it |
| `GET /admin/ai-services/:service/history` | Shows past changes |

This request puts two test accounts on Gemini in calls:

```json
PATCH /admin/ai-services/call_voice
Authorization: Bearer SUPER_ADMIN_ACCESS_TOKEN

{
  "testOption": "gemini-live",
  "testUsers": ["USER_ID_1", "USER_ID_2"],
  "version": 6
}
```

**Done when:** a super admin can change a model from Postman, and a normal user or someone holding only the shared admin key is refused.

### Task 7: Translated voice in 1:1 calls

- [ ] Add `mode: 'captions' | 'voice'` to the subscribe and change-language DTOs. The listener chooses, and can switch during the call. Default to `captions`, so current app versions see no change.
- [ ] In voice mode, join the room as a second participant with identity `translation-voice:{speakerId}:{language}` and `canPublish: true`. Leave the existing hidden caption agent as it is.
- [ ] Publish the engine’s audio through `AudioSource` and `LocalAudioTrack` from `@livekit/rtc-node`. Playing it as a call track also lets the phone’s echo cancellation work on it.
- [ ] Only the listener who asked should receive the track. Remove the other participant with `RoomServiceClient.updateSubscriptions`.
- [ ] Send both engines’ text through the existing `CaptionDispatchService`, with the same payload.
- [ ] Leave the room as soon as the listener unsubscribes, the speaker leaves, or credits run out.
- [ ] Refuse voice mode in group calls with reason `voice_not_supported`. A 1:1 room ID matches `call_{id}_{id}`.

**Done when:** in a 1:1 call, A chooses voice and hears the model’s voice instead of B’s, B hears nothing extra, and hanging up ends the call on both phones.

### Task 8: Talk and translate

- [ ] Add a new gateway that takes mic audio over the existing Socket.IO connection, using the events in the contract below.
- [ ] Open a new engine session for every press. Start it on `start`, not on `stop`, and hold early audio until the session is ready.
- [ ] Send text and audio to the phone as they arrive. Drop the silence before the first word and after the last one. The app plays the audio after the user releases the button.
- [ ] Put no time limit on a press. A long press must survive the provider limits: rotate the Speech-to-Text stream as calls do today, and reopen the Gemini session on `goAway`.
- [ ] When the balance reaches zero during a press, stop taking audio, finish translating what was already said, then send `insufficient_credits`.
- [ ] Allow one active request per socket. Cancel the request if the socket disconnects.
- [ ] Serve both directions with the same events. When the other person speaks, the app sends the two languages swapped.
- [ ] Accept as `sourceLanguage` every language the app offers (13 today), and map each short code to a speech code, such as `en` to `en-US`. Calls only listen for English, Arabic, French and Spanish today, so that list is not enough here.
- [ ] Charge both people’s speech to the user who is signed in. The other person needs no account.
- [ ] Do not store the conversation on the server.

**Done when:** a press-and-speak request returns the source text, the translation and playable audio on both engines, from Arabic to English and from English to Arabic.

### Task 9: Credits and billing

- [ ] When an account is created, call `grant` on the `translation` subscription with 3600 seconds (60 minutes) and the key `welcome:{userId}`, so it is never given twice. The balance starts at 0 today, so everyone is refused.
- [ ] Use one live counter per user, shared by all their sessions. Today `BillingTickerService` gives each speaker’s session the full balance, so a user with 1 minute left can translate 3 people for 1 minute each.
- [ ] When minutes are bought during a call, add them to the live counter too. Today a running session never sees them.
- [ ] For calls, charge the listener per second for each speaker being translated. Three speakers use three seconds of balance every second. For talk and translate, charge the seconds of audio received.
- [ ] Use the same rate for every model, for text and voice, and when the fallback runs.
- [ ] Write one `usage` entry per session when it ends.
- [ ] Add `POST /admin/translation/credits` with `userId` and `seconds`, behind `SuperAdminGuard`. It calls `grant` with the reason `admin`.
- [ ] Save `service`, `option`, `mode` and `usedFallback` on `TranslationUsage`.

**Done when:** a new user starts with 60 minutes, both features reduce the same balance correctly, and a zero balance is refused.

### Task 10: Buying minutes, with a mock payment

Translation is the first service to sell through the payments module. Payment is a mock until the real provider is chosen, and switching it is a configuration change.

- [ ] Add `GET /translation/packages`. It returns the active packages from `service_products`, in `sortOrder`.
- [ ] Add `POST /translation/purchases` with `packageId`, behind `JwtAuthGuard`. It calls `PaymentsService.start` with the purpose `translation_minutes`.
- [ ] Take the user from the token, and the minutes and price from the package. The app also sends the price it showed, only to compare: if the price has changed since, return 409 `price_changed` and charge nothing.
- [ ] Require the existing `Idempotency-Key` header, so a double tap creates one payment.
- [ ] Register a `translation_minutes` handler. Its `onPaid` adds the seconds to the subscription and posts the ledger entry, in the payment’s transaction.
- [ ] Return an empty package list in production until a real provider is set. A mock there would give anyone unlimited free minutes.

**Done when:** on staging, buying a package adds the right minutes once, and production refuses the mock.

### Task 11: Logs for the comparison

- [ ] Log one line per session: service, option, whether the fallback ran, languages, input seconds, time to first text, time to first audio, and any error.
- [ ] Measure talk and translate from the moment `stop` arrives. Measure calls from the start of each spoken sentence. Count the first audible word, not the first audio packet, because Gemini’s early packets are silence.
- [ ] Do not log transcripts in production. The current code writes the caption text to debug logs.

**Done when:** we can compare the response times and failure rates of the options from the logs alone.

### Task 12: Move reels moderation to the same system

- [ ] Choose the moderation provider through `AiServiceRouter` for each reel, instead of once at startup in `reels.module.ts`.
- [ ] Seed `reels_moderation` from the current `MODERATION_PROVIDER` value, then remove that variable.
- [ ] Refuse switching to `stub` in production, because it approves almost everything. Set no automatic fallback to `stub` either.

**Done when:** a super admin can change the moderation provider without a restart, and production refuses `stub`.

### Task 13: Add the `google-plus` option

- [ ] Pass the Translation LLM as the `model` in `translateText`, and use a Chirp 3 HD voice for Text-to-Speech.
- [ ] Keep it for test users only until an Arabic speaker has reviewed the translation and the voice. Chirp 3 HD lists generic Arabic (`ar-XA`), not Egyptian or Saudi.

**Done when:** test users can run `google-plus` in all three translation services.

## Screens

Twelve new screens for Mobile tasks 4, 7 and 8. For each PNG there is an HTML file with the same name in `ciro-plan/screens-html/`.

| Screen | Image | Mobile task | Shown when | Leads to |
| --- | --- | --- | --- | --- |
| 01 Button in Chats | `ciro-plan/screens/01-chats-top-bar-button.png` | 7 | Always, in the top bar of Chats | 02 |
| 02 Start | `ciro-plan/screens/02-talk-translate-start.png` | 7 | The user opens Talk and translate | 03 or 11 while a button is held |
| 03 The user speaks | `ciro-plan/screens/03-talk-translate-recording.png` | 7 | The user holds the green button | 04 on release |
| 04 The user's words translated | `ciro-plan/screens/04-talk-translate-result.png` | 7 | `voiceTranslate:done` arrives | 11 when the other person replies, or 03 |
| 11 The other person replies | `ciro-plan/screens/11-talk-translate-other-person-recording.png` | 7 | The other person holds the blue button | 12 on release |
| 12 The reply in the user's language | `ciro-plan/screens/12-talk-translate-other-person-result.png` | 7 | `voiceTranslate:done` arrives | 03 or 11 |
| 05 Out of minutes | `ciro-plan/screens/05-talk-translate-out-of-minutes.png` | 7 | `insufficient_credits` arrives, or the balance is zero | 06, or closes |
| 06 Choose a package | `ciro-plan/screens/06-buy-minutes-packages.png` | 4 | From the profile, the translation sheet, the minutes chip or 05 | 07, or Apple's payment sheet on iPhone |
| 07 Confirming | `ciro-plan/screens/07-buy-minutes-confirming.png` | 4 and 8 | The payment is still `pending` | 08 or 10 |
| 08 Success | `ciro-plan/screens/08-buy-minutes-success.png` | 4 and 8 | The payment is `completed` | 02, or back to the call |
| 09 Price changed | `ciro-plan/screens/09-buy-minutes-price-changed.png` | 4 | 409 `price_changed` arrives. Never on iPhone. | 07 or 06 |
| 10 Failed | `ciro-plan/screens/10-buy-minutes-failed.png` | 4 and 8 | The payment is `failed`. Not when the user cancels at Apple. | 06, or closes |

Where the code goes. The first file exists today, and the other two names are suggestions:

| Screens | File in `ciro-chat-app` |
| --- | --- |
| 01 | `lib/features/chat/presentation/pages/chat_list_screen.dart`, in the app bar `actions` |
| 02 to 05, 11 and 12 | `lib/features/talk_translate/presentation/pages/talk_translate_page.dart` |
| 06 to 10 | `lib/features/payment/presentation/pages/buy_minutes_page.dart` |

What to follow, and what is only an example:

- **Sample content:** the sentences, the 60, 180 and 600 minutes, the balances and the timers. `[السعر]` marks where the price goes. All of these come from the server, or from Apple on iPhone.
- **Text:** copy the Arabic from the HTML files into `ar.json`, and write the English in `en.json`.
- **Direction:** the images show Arabic. In English, mirror the layout.
- **Button in Chats:** add only the new button, in the same size and style as the Ciro Fuel button. Leave the logo and the other buttons as they are. The light ring around it in the image only points it out.
- **Default language:** the images show the app in Arabic, so the user's side is Arabic. It always starts as the app's current language.
- **Two sides:** green is the user, blue is the other person. The blue button's text is in the other person's language.
- **Font:** Cairo for Arabic, already in `assets/fonts/cairo/`. Montserrat for Latin text, as in `AppTypography`.
- **Size:** the design is 390 × 844. The conversation takes the free height and scrolls, with the newest bubble at the bottom.
- **Apple's payment sheet:** it is not drawn, because iOS shows it.

Colors, matched to `AppColors` where one exists:

| Use | Color | In `AppColors` |
| --- | --- | --- |
| Main buttons, the user's button, selected package | `#397820` | `primaryDark` |
| The user's bubble, balance, success | `#E8F5E3` | `primaryLight` |
| The other person's bubble, confirming | `#E3EFF9` | `secondaryLight` |
| Screen background | `#F8F9FA` | `background` |
| Main text | `#1A1A1A` | `textPrimary` |
| The user's button while held | `#2C5F18`, with a `#CFE8C4` ring | New |
| The other person's button | `#24597F` | New |
| The other person's button while held | `#1B4766`, with a `#C3DCF1` ring | New |
| The button that is off | `#E4E8EB`, with a `#A3ABB0` icon | New |
| Failed | `#B3261E` on `#FDECEC` | New |

Use `primaryDark` for buttons with white text, not `primary`, because white on `primary` is hard to read.

No new design exists for the other mobile tasks. Tasks 3 and 6 add to the current `TranslationToggleSheet` and keep its look.

### 01 Button in Chats

![Button in Chats](screens/01-chats-top-bar-button.png)

### 02 Start

![Talk and translate, start](screens/02-talk-translate-start.png)

### 03 The user speaks

![Talk and translate, the user speaks](screens/03-talk-translate-recording.png)

### 04 The user's words translated

![Talk and translate, the user's words translated](screens/04-talk-translate-result.png)

### 11 The other person replies

![Talk and translate, the other person replies](screens/11-talk-translate-other-person-recording.png)

### 12 The reply in the user's language

![Talk and translate, the reply in the user's language](screens/12-talk-translate-other-person-result.png)

### 05 Out of minutes

![Talk and translate, out of minutes](screens/05-talk-translate-out-of-minutes.png)

### 06 Choose a package

![Buy minutes, choose a package](screens/06-buy-minutes-packages.png)

### 07 Confirming

![Buy minutes, confirming](screens/07-buy-minutes-confirming.png)

### 08 Success

![Buy minutes, success](screens/08-buy-minutes-success.png)

### 09 Price changed

![Buy minutes, price changed](screens/09-buy-minutes-price-changed.png)

### 10 Failed

![Buy minutes, failed](screens/10-buy-minutes-failed.png)

## Mobile tasks

These are in build order. The app already has captions in calls, a working EdfaPay top-up inside Ciro Fuel, and tests for both. Most of the work reuses that code.

### Mobile task 1: Remove unsafe and fake payment screens

- [ ] Delete `PaymentCubit`, `PaymentRepository`, `PaymentRemoteDataSource` and `NativeCardForm`. They send the full card number and CVV to `/payment/charge`, which the backend is deleting. No screen uses them.
- [ ] Remove the packages `pay` and `flutter_credit_card`, then run the code generator again.
- [ ] Make Add money open the existing top-up page (`AppRouterName.fuelTopUp`). Today `wallet_add_amount_screen.dart` shows success without charging anything.
- [ ] Remove the tap on the wallet balance card. It opens a fake “150 SAR to Ahmed” success screen.
- [ ] Hide wallet Send, Receive, QR and scanner until they have a backend. Send and the scanner both end on the same fake success screen.
- [ ] Replace the sample user and sample transactions from `wallet_mock_data.dart` with real data, or hide them.
- [ ] Hide Add new card, Add Apple Pay, Add Google Pay and Payments history in the profile. The card form asks for a CVV and its button does nothing, and the history is sample data.

**Done when:** no screen shows invented money or people, and the app never asks for a card number itself.

### Mobile task 2: One payment flow in the app

- [ ] Move the top-up flow from `ciro_fuel` to `lib/features/payment/`, so wallet top-up and minutes share it. That covers `FuelTopUpCubit`, `TopUpRepository` and `FuelCheckoutWebViewPage`.
- [ ] Split it in two. A shared part opens the pay page, waits for the result and handles “still pending”. A small part per product starts the payment and refreshes the right balance.
- [ ] Handle the three values of `next`: `redirect` opens the pay page, `none` goes straight to the result, and `store` is refused until Mobile task 8 adds it.
- [ ] Keep the current safety rules: open only `https` pages on `edfapay.com`, use one `Idempotency-Key` per purchase, and trust only the server’s status.
- [ ] Keep wallet top-up on `POST /ciro-fuel-payment/checkout`. Its response does not change.

**Done when:** fuel top-up works as before, its tests pass, and a fake second product can use the same flow.

### Mobile task 3: Show the balance, and fix translation in calls

These problems exist today, and they matter more once users pay for minutes.

- [ ] Listen to `credits_low` and `credits_exhausted`. The server already sends both and the app ignores them, so captions stop with no message and the button still looks on.
- [ ] Show a message when translation is refused in a 1:1 call. Group calls already do, but in `video_call_screen.dart` nothing happens.
- [ ] Treat a refused translation as off, so the user can try again. Today the switch opens as on, and applying the same language does nothing.
- [ ] Keep translation running when a call is minimized. Today the screen closes `TranslationCubit`, which stops translation.
- [ ] Pass `roomName` through `MinimizedCallController` for 1:1 calls. It is missing, so after returning to the call, Translate does nothing.
- [ ] Read `GET /translation/balance`, and use the `remainingSeconds` that arrives in `translation:subscribed`. Show the minutes left in the translation sheet.
- [ ] In group calls, say in the sheet that each translated person uses minutes separately.
- [ ] Keep the app’s current language as the default target language in calls. `resolveTargetLanguage` already gets it from `context.locale`, so only add a test.

**Done when:** a user always knows the minutes left and why translation stopped, and a minimized call keeps its translation.

### Mobile task 4: Buy minutes

Needs Mobile task 2, and Task 10 from the backend.

Screens:

- `ciro-plan/screens/06-buy-minutes-packages.png`
- `ciro-plan/screens/07-buy-minutes-confirming.png`
- `ciro-plan/screens/08-buy-minutes-success.png`
- `ciro-plan/screens/09-buy-minutes-price-changed.png`
- `ciro-plan/screens/10-buy-minutes-failed.png`

Steps:

- [ ] Add a screen with the minutes left and the packages from `GET /translation/packages`. Never write a price or a package in the app.
- [ ] Open it from the profile, from the translation sheet, and from the “out of minutes” message.
- [ ] Buy through the shared payment flow, and send the price shown as `shownPriceHalalas`.
- [ ] On `price_changed`, reload the packages and ask the user again. Do not retry by itself.
- [ ] If the package list is empty, hide every way into the screen. Production returns an empty list until a real payment provider is set.
- [ ] After a purchase during a call, return to the call. The server adds the minutes to the running translation.

**Done when:** on staging, a purchase adds the minutes once, even after a double tap, and a new price shows without an app update.

### Mobile task 5: Prepare the call screens for the voice participant

The translated voice joins the call as an extra participant. The call screens treat every remote participant as a person, so this must ship before voice mode is turned on.

- [ ] Add one helper that returns the real people in a room, without identities that start with `translation-voice:`.
- [ ] Use it everywhere the app reads `remoteParticipants`: `video_call_screen.dart`, `voice_call_screen.dart`, `group_call_screen.dart` and `minimized_call.dart`.
- [ ] Check the call-ended rule first. A 1:1 call closes only when `remoteParticipants` is empty, so the voice participant would keep it open after the other person leaves.
- [ ] Check Translate too. It uses the first remote participant, which could become the voice participant.
- [ ] Do not hide the voice participant’s audio track. The phone must still play it.

**Done when:** with a test participant named `translation-voice:test:ar` in the room, counts and tiles are unchanged, and hanging up ends the call.

### Mobile task 6: Text or voice in 1:1 calls

Needs Mobile tasks 3 and 5, and Task 7 from the backend.

- [ ] Add a text or voice choice to `TranslationToggleSheet`. Show it in 1:1 calls only.
- [ ] Save `mode` in `TranslationSubscription`, and send it on subscribe and on language change. Send it also in `_onReconnect` and `_scheduleRetry`, or a reconnect would quietly go back to text.
- [ ] With voice chosen, turn off the speaker’s microphone track with `disable()` on this phone only. The app already does this for screen-share audio. Keep the video.
- [ ] Turn it off only after the voice track from `voiceIdentity` has arrived, so the listener never sits in silence.
- [ ] Turn it off again if the speaker’s track is published again, for example after a reconnect.
- [ ] Turn the original voice back on whenever translation ends: switched off, refused, unavailable, out of minutes, or the voice participant left.
- [ ] Keep the captions on screen in voice mode.
- [ ] When the server sends `model`, show it as a small label. Only test accounts receive it.

**Done when:** the listener hears only the model’s voice, and the original voice returns at once in every case above.

### Mobile task 7: Talk and translate screen

Needs Task 8 from the backend. Open the screen from a new button in the top bar of Chats, next to Ciro Fuel.

Screens:

- `ciro-plan/screens/01-chats-top-bar-button.png`
- `ciro-plan/screens/02-talk-translate-start.png`
- `ciro-plan/screens/03-talk-translate-recording.png`
- `ciro-plan/screens/04-talk-translate-result.png`
- `ciro-plan/screens/11-talk-translate-other-person-recording.png`
- `ciro-plan/screens/12-talk-translate-other-person-result.png`
- `ciro-plan/screens/05-talk-translate-out-of-minutes.png`

Steps:

- [ ] Add `lib/features/talk_translate/` with two sides, one for the user and one for the other person. Each side has its own language and its own hold-to-speak button.
- [ ] Set the user’s language to the app’s current language (`context.locale`) every time the screen opens. A different choice lasts until the screen closes.
- [ ] Remember the last language of the other person. The first time, use English, or Arabic when the app is in English. If both sides end up with the same language, swap them.
- [ ] When the other person speaks, send their language as `sourceLanguage` and the user’s language as `targetLanguage`.
- [ ] For Arabic speech, send `ar-EG` when the phone’s region is Egypt, and `ar-SA` otherwise.
- [ ] Show the conversation as bubbles, newest at the bottom. Each bubble has the original text, the translation and a replay button. Clear it when the screen closes.
- [ ] Allow one button at a time. While one person holds theirs, the other button is off.
- [ ] Write the other person’s button text in their language, because they are the one reading it. The app’s texts cover only Arabic and English, so add these two short texts for all 13 languages.
- [ ] Send `voiceTranslate:start` on press, `voiceTranslate:audio` while holding and `voiceTranslate:stop` on release.
- [ ] Record with `startStream` from the `record` package: 16-bit PCM, 16 kHz, mono. Cut the stream into chunks of 3200 bytes, whatever size the phone delivers.
- [ ] Show the text as it arrives. Keep the audio until the user releases the button, then play it at 24 kHz, so the microphone never records it.
- [ ] Play audio while it is still arriving. `flutter_sound` can do this. Both packages are already in `pubspec.yaml`, but no code uses them yet.
- [ ] Put no time limit on a press. Show the minutes left, and handle `insufficient_credits` with a link to buy minutes.
- [ ] Cancel the request if the socket drops, the app goes to the background or a phone call comes in. Tell the user to try again.
- [ ] Block the screen during a Ciro call, because the call is using the microphone.
- [ ] Update the iOS microphone text in `Info.plist`. It mentions only calls and reels.
- [ ] Add every new text in Arabic and English.

**Done when:** an Arabic speaker and an English speaker can hold a conversation on one phone and replay each part, on one iPhone and one Android phone.

### Mobile task 8: Buy minutes with Apple

Needs Mobile tasks 2 and 4, and Payment task 7 from the backend. It uses the same screens as Mobile task 4, without `ciro-plan/screens/09-buy-minutes-price-changed.png`.

- [ ] Add the `in_app_purchase` package and turn on the In-App Purchase capability in Xcode.
- [ ] Ask for packages with `platform=ios`, then load the same products from Apple. Show Apple’s price and currency, never `priceHalalas`. Hide a package that Apple does not return.
- [ ] When `next` is `store`, buy the product with `buyConsumable`, and pass `accountToken` as `applicationUserName`. Confirm in the sandbox that it reaches the server as `appAccountToken`.
- [ ] Listen to `purchaseStream` from app start, not only on the buy screen. Purchases that were interrupted arrive there on the next launch.
- [ ] Send the signed transaction to `POST /payments/apple/transactions`. Call `completePurchase` only after the server confirms, or a paid purchase could be lost.
- [ ] If the server cannot be reached, keep the purchase open and retry. Tell the user the minutes are on the way.
- [ ] Treat cancel as normal: close quietly, with no error screen.
- [ ] Handle a purchase waiting for a parent’s approval. Show “waiting for approval” and add nothing until it is approved.
- [ ] On iPhone, show no card form, no EdfaPay page and no link to another way of paying for minutes.

**Done when:** in the sandbox, a purchase adds the minutes, a cancel does nothing, and closing the app during payment still adds the minutes on the next launch.

## Contract between backend and mobile

Both teams build against this section. Change it here first, with both teams agreeing, and then in the code.

The call events only gain optional fields. Talk and translate gets its own set of events. The app never sends a model name, and the server returns `model` only to test users.

### Calls

| Event | Direction | New fields |
| --- | --- | --- |
| `translation:subscribe` | App to server | `mode` |
| `translation:changeLanguage` | App to server | `mode` |
| `translation:subscribed` | Server to app | `mode`, `voiceIdentity`, `model` (test users) |
| `translation:denied` | Server to app | New reason: `voice_not_supported` |
| `translation:translatedRooms` | Server to app | New event for the speaker: `roomIds`, every call in which their voice is translated now. Sent on each change and on each connection. |
| `credits_low` (exists) | Server to app | None. Sends `speakerId` and `remainingSeconds` |
| `credits_exhausted` (exists) | Server to app | None. Sends `speakerId`. Translation has stopped. |

### Talk and translate

| Event | Direction | Payload |
| --- | --- | --- |
| `voiceTranslate:start` | App to server | `requestId`, `sourceLanguage`, `targetLanguage` |
| `voiceTranslate:audio` | App to server | `requestId`, `seq`, `pcm` (binary, 16-bit mono 16 kHz, 100 ms = 3200 bytes) |
| `voiceTranslate:stop` | App to server | `requestId` |
| `voiceTranslate:cancel` | App to server | `requestId` |
| `voiceTranslate:ready` | Server to app | `requestId`, `remainingSeconds`, `model` (test users) |
| `voiceTranslate:text` | Server to app | `requestId`, `kind` (`source` or `translation`), `text`, `isFinal` |
| `voiceTranslate:audio` | Server to app | `requestId`, `seq`, `pcm` (binary, 16-bit mono 24 kHz) |
| `voiceTranslate:done` | Server to app | `requestId`, `remainingSeconds` |
| `voiceTranslate:error` | Server to app | `requestId`, `reason`: `insufficient_credits`, `unsupported_language`, `service_outage` or `busy` |

Both people use the same events. For the other person’s turn, the app swaps `sourceLanguage` and `targetLanguage`. Languages are short codes such as `en`. Only Arabic speech is more exact: `ar-EG` or `ar-SA`.

### Buying minutes

| Route | Sends | Returns |
| --- | --- | --- |
| `GET /translation/balance` (exists) | Nothing | `remainingSeconds`, `remainingMinutes`, `tier`, `status` |
| `GET /translation/packages` | Nothing | List of `packageId`, `name`, `minutes`, `priceHalalas`, `appleProductId`. Send `platform=ios` on iPhone. |
| `POST /translation/purchases` | `packageId`, `shownPriceHalalas`, `platform` (`ios` on iPhone, left out on Android), `Idempotency-Key` header | `paymentId`, `status`, `next`, `remainingSeconds`, or 409 `price_changed`: reload the packages and ask the user again |
| `GET /payments/:id` | Nothing | `paymentId`, `purpose`, `status`, only for the user who paid |
| `POST /ciro-fuel-payment/checkout` (exists) | No change | No change |
| `POST /payments/apple/transactions` | `signedTransaction`, and `paymentId` if known | `paymentId`, `status`, `remainingSeconds`. The same answer for a repeat. |

## Testing from the phone

Run every translation test on staging with two real phones, once per option. Use Egyptian and Saudi speakers, and change `testOption` from Postman between runs.

| Test | Passes when |
| --- | --- |
| Change `testOption`, wait 30 seconds, translate again | The test phone uses the new model and shows its name. A phone outside `testUsers` stays on the old one. |
| Change the model during a call | The call finishes on the model it started with |
| Make the chosen model fail on purpose | Normal users move to the fallback and an alert arrives. Test users see the error. |
| Call the admin routes as a normal user, then with only the shared admin key | Both are refused |
| Create a new account | The balance is 60 minutes |
| Buy a package and tap twice | The minutes are added once |
| Choose text in a call | Captions show and the speaker’s own voice stays on |
| Choose voice in a call | The speaker’s own voice is muted and only the model’s voice plays |
| Turn voice off mid-call | The original voice returns at once |
| Talk and translate, Arabic to English and back | Meaning, names and numbers are right in the text and the audio |
| Hold the button for more than 10 minutes | Nothing is lost and the right time comes off the balance |
| Speak, pause 2 to 8 seconds, speak again | The first word after the pause is not lost |
| Say a long sentence, then a short one that starts the same way | The audio says the short sentence, not the earlier one |
| 1:1 call with voice on for both people, on speakerphone | No echo, and neither translation gets translated back |
| 1:1 call longer than 15 minutes | Translation continues without a restart |
| Hang up while voice is on | The call ends on both phones |
| Run out of credits mid-call | Translation stops, the original voice returns and the call continues |
| Old app version in a call | Captions and hang-up work as they do today |
| Start translation in a 1:1 call with a zero balance | A message says why, with a link to buy minutes |
| Minimize a call with translation on, then return to it | Translation continues, and the listener is never left in silence |
| Turn off the internet for 10 seconds in voice mode | Voice mode comes back, or the original voice does |
| Receive a phone call while holding the talk button | The request is cancelled and the app asks to try again |
| The user speaks Arabic, then the other person replies in English | The reply shows and plays in Arabic, and both turns come off the same balance |
| Change the app language, then open talk and translate and a call | The user’s language is the new app language in both |
| Hold both buttons at once | Only the first one records |

### Payment tests

| Test | Passes when |
| --- | --- |
| Top up the wallet with the current app version | The money reaches the wallet, with no app change |
| Send the same webhook twice | The balance changes once |
| Send a webhook with a wrong signature or a different amount | It is refused and nothing changes |
| Pay with the webhook switched off | The status job adds the money |
| Start a top-up from a linked child’s account | It is refused before payment |
| Buy minutes on staging | Only the translation balance changes. The wallet stays the same. |
| Translate two speakers with 1 minute left | Translation stops for both after about 30 seconds |
| Buy minutes during a call | The running call uses them |
| Start production with `mock` configured | The server refuses to start |
| Change a price from Postman, then reopen the packages screen | The new price shows, with no deploy and no app update |
| Change a price while the packages screen is open, then buy | Nothing is charged and the app shows the new price |
| Buy on iPhone in the sandbox, and send the same transaction twice | The minutes are added once |
| Close the app right after paying Apple, then open it | The minutes arrive without paying again |
| Send a transaction that belongs to another user | It is refused and nothing changes |
| Refund a purchase after some minutes were used | The balance drops, and never goes below zero |

## Rollout

1. Finish Payment task 1 and Mobile task 1 before the first production release, then tag that release in both repos.
2. Release the payments module with fuel top-up on it. Users see no change.
3. Release the subscriptions module with the 60 free minutes for every new user. Add the first packages through the admin routes.
4. Release the translation backend with every service on its default model.
5. Release the app version with Mobile task 5 before anyone turns voice mode on.
6. Grant the super admin role on production.
7. Put our own accounts in `testUsers` and run the phone tests on each option.
8. Change `option` for one service at a time, and watch the logs and alerts.
9. If something goes wrong, set the old option again. New sessions return to it within 30 seconds.
10. Keep buying minutes hidden in production until a real payment provider is set. On iPhone, that is after Payment task 7 and Mobile task 8. Submit the first Apple product together with a new app version, as Apple requires.

## Known issues

Gemini 4 Live Translate has two open bugs reported by developers. Calls are the most exposed, because a call keeps one session open through many pauses. Keep `google-standard` as the production default until the phone tests pass.

- **Lost first word after a pause.** One developer lost the first word in 19 of 78 Turkish-to-English sentences after pauses of 8 seconds or more. A fresh connection did not help, and the thread shows no fix ([report](https://discuss.ai.google.dev/t/bug-gemini-4-live-translate-drops-or-misrecognizes-first-words-after-pauses-regression-from-3-5/215384)). Arabic is untested.
- **Audio repeats an earlier sentence.** This happened in 36 of 60 turns that began like an earlier one, while the text stayed correct. A new session per turn stops it, but then the voice must be a preset one. Google said on 14 December that it is looking into it ([report](https://discuss.ai.google.dev/t/bug-gemini-4-live-translate-audio-replays-previous-turn-mumbles-on-repeated-sentence-prefixes-outputtranscription-is-right/212159)).

If the second bug shows up in calls, open a new session at each pause. The listener will not notice, because the voice is fixed.

One small fix to make while in this module: `translation-usage.schema.ts` adds its `listenerId` and `roomId` indexes to `TransactionSchema` by mistake. Remove those two lines.

### Selling minutes in the app stores

Translation minutes are digital credits used inside the app, and App Store guideline 3.1.1 requires in-app purchase for those. The same guideline says bought credits may not expire, which matches our packages. Wallet top-up for fuel is different, because fuel is a real-world purchase.

With in-app purchase, the price the user pays on iPhone is set in App Store Connect, not in our database. The package record then only stores the matching store product ID, and a price change must be made in both places.

Android is not covered yet. Google Play also requires its own billing for digital goods, so minutes stay hidden on Android until a `google` provider is added. The app’s Android ID is still the template value `com.example.ciro_chat_app`. Change it before the first Play release, because it cannot be changed afterwards.

## Open decisions

- [ ] What are the first packages and their prices in SAR? This blocks nothing, because they can be added or changed at any time.
- [ ] Which option becomes the default for each service, once the phone tests are done?
- [ ] Do we sell minutes on Android at launch? If yes, add a Google Play Billing task for each team.

## Sources

- [Gemini 4 Live Translate on Google Cloud](https://docs.cloud.google.com/gemini/platform/models/gemini/4-live-translate): audio formats, voices, one target language
- [Live API session management](https://ai.google.dev/gemini-api/docs/live-api/session-management): connection limits and `goAway`. It does not name the translate model, so confirm the limits in the long-call test.
- [Google Cloud roles for Agent Platform](https://docs.cloud.google.com/iam/docs/roles-permissions/aiplatform): the role in Task 1
- [Cloud Translation models](https://docs.cloud.google.com/translate/docs/advanced/translate-text-advance): how to select the Translation LLM
- [Chirp 3 HD voices](https://docs.cloud.google.com/text-to-speech/docs/chirp3-hd): supported languages
- [App Store Review Guidelines](https://developer.apple.com/app-store/review/guidelines/): section 3.1.1 on in-app purchase
- [EdfaPay checkout integration](https://docs.edfapay.com/docs/checkout-integration): checkout page, webhook and the transaction status request
- [Submit an in-app purchase](https://developer.apple.com/help/app-store-connect/manage-submissions-to-app-review/submit-an-in-app-purchase): the first consumable goes with a new app version
- [Handling refund notifications](https://developer.apple.com/documentation/storekit/handling-refund-notifications): what the server does after an Apple refund
- [Flutter in_app_purchase](https://pub.dev/documentation/in_app_purchase/latest/): buying consumables, listening at app start and completing purchases
- [Google Play payments policy](https://support.google.com/googleplay/android-developer/answer/9858738): billing for digital goods on Android
