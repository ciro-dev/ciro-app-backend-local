# Account deletion: what changed

Users can now delete their account from the app. A user with money in the wallet gets it back first. The work is on the branch `feat/027-ciro-fuel`. The app side is in `FRONTEND_HANDOFF_USER_PROFILE.md`, section 7.

## Summary

| Part | What it gives |
| --- | --- |
| Wallet refund | A user asks for their whole balance back. The money is held, staff pay it back, and every step is in the ledger. |
| Deletion | An SMS code closes the account at once. The user document stays, without personal data. |
| Cleanup | A background job removes cars, reels, statuses, group memberships and files. It retries until all of it is done. |
| Money that arrives later | A payment that completes after the deletion goes to review. It is never credited to the closed account. |

**Before this goes to production, two settings must be on the server:** `ADMIN_API_KEY` and `OPS_ALERT_WEBHOOK_URL`. Without the first, nobody can process a refund. Without the second, nobody is told about one. See [Deploy notes](#deploy-notes).

## Known limits

### Decide on these

| Limit | What happens | What would fix it |
| --- | --- | --- |
| **Every refund is made by hand** | A user with even 1 halala waits for staff before they can delete the account. | EdfaPay's refund API, or a rule that lets a user give up a very small balance |
| **Free minutes can be taken again** | A new account with the same number gets the 60 free translation minutes again, so deleting and signing up repeats the gift. | Keep a hash of each number that already got the gift. This keeps data about a deleted user, so it is a privacy decision. |
| **A late kids' card refund cannot be credited** | When a kids' card purchase is refunded after the former parent deleted their account, the credit fails, because that wallet is frozen. The card issuer is still a stub, so this cannot happen yet. | Decide where this money goes when the real issuer is connected |
| **The number stays in other people's contacts** | Users who synced a contact list with this number keep it there. If the number signs up again, they see the new account as a contact. | Remove the number from every synced list in the cleanup job, if it should be forgotten there too |

### Smaller ones

- **The SMS does not say what the code is for.** It is the same text as for login, because Taqnyat only sends approved templates. A second approved template could say that the code deletes the account.
- **Reel captions:** the deleted user's `@ciroId` stays as plain text in other people's captions. The link to the profile is removed.
- **Reel shares in chats:** a shared reel keeps the creator's name and thumbnail link that were saved in the message.
- **GPS devices:** a removed car keeps its `gpsId`, so the same device cannot be paired with another car. This was already so for any removed car.
- **Expired statuses:** the database removes a status after its time is over, but not its media file. This was already so. The cleanup deletes the files of the statuses that still exist.
- **Counters:** if the server stops between deleting a like and lowering its counter, that counter stays one too high.
- **System messages in groups:** the cleanup reads the whole messages collection to find the old number, because there is no index on `messageType`. It runs in the background, but it gets slower as the collection grows.
- **A fast new sign-up:** if the same number signs up again before the cleanup runs, system messages that name the new account's number are changed to "Deleted account" too.

## The user's flow

All routes need a login, and answer 400 to a watch.

| Route | What it does |
| --- | --- |
| `GET /users/me/deletion` | Shows the balance, the refund, what blocks the deletion, and the translation time that would be lost |
| `POST /users/me/deletion/refund` | Asks for the whole balance back. The money is held at once. A repeat answers with the open request. |
| `DELETE /users/me/deletion/refund` | Cancels the request and returns the money, until staff start it |
| `POST /users/me/deletion/send-otp` | Sends a code to the account's own number |
| `POST /users/me/deletion/confirm` | Takes `{ code }` and deletes the account. It cannot be undone. |

### What blocks a deletion

`send-otp` and `confirm` answer 409 `ACCOUNT_DELETION_BLOCKED`, with every reason in `data.blockers`:

| Blocker | Meaning |
| --- | --- |
| `WALLET_NOT_EMPTY` | There is money in the wallet. Ask for a refund first. |
| `REFUND_IN_PROGRESS` | Staff have not paid all of it back yet |
| `ACCOUNT_IS_PARENT` | A child is linked. Unlink them first. |
| `PAYMENT_OPEN` | A payment is paid but not credited, or staff are checking it. An abandoned checkout does not block. |
| `FUEL_SESSION_ACTIVE` | A fuel session is open, as the owner or the driver |
| `FUEL_PAYMENT_OPEN` | A fuel payment is not settled, as the owner or the driver |

The refund route checks all of them except the first two. Otherwise a parent could be refunded, unlink a child, get the child's allowance back and need a second refund.

### Other errors

| Answer | When |
| --- | --- |
| 409 `WALLET_EMPTY` | A refund is asked for, but there is no money |
| 404 `REFUND_NOT_FOUND` | A refund is cancelled, but none is open |
| 409 `REFUND_ALREADY_STARTED` | A refund is cancelled after staff started it |
| 400 | The code is wrong or expired. It is not 401, so the app does not sign the user out. |
| 429 | More than 5 tries in 15 minutes, or more than 10 requests a minute. A new code does not reset the 5 tries. |

## Paying a refund back: steps for staff

All routes use the admin key (`x-admin-key`). A new request raises the alert `WALLET_REFUND_REQUESTED`.

1. **Find the request:** `GET /admin/wallet-refunds?status=pending`. It shows the user, their number, and one line per payment to refund.
2. **Start it:** `POST /admin/wallet-refunds/:id/start`. Do this before you pay anything back, because the user can cancel until then.
3. **Pay each line back:**
   - **`card`:** refund it in EdfaPay's dashboard, using the line's `providerTransactionId`. Then record it with `POST /admin/payments/:paymentId/refunds` and `{ amountHalalas, providerReference, reason }`.
   - **`bank_transfer`:** ask the user for their bank details and make the transfer. Then record it with `POST /admin/wallet-refunds/:id/bank-transfer` and `{ lineId, amountHalalas, reference, note? }`.
4. **When EdfaPay refuses a card refund,** pay that line by bank transfer and record it on the same line.

Good to know:

- **Nothing stores an IBAN.** Do not write bank account numbers in `note` either.
- **A smaller amount is accepted,** and the line stays open for the rest. More than the line still owes answers 409 `REFUND_EXCEEDS_REQUEST`, with `data.remainingHalalas`.
- **Recording works without `start`.** The money already left, so the request then counts as started.
- **The same bank reference on the same line is recorded once.**
- **After the last line,** the user gets a push. They come back and enter the code themselves: the account is not deleted automatically.
- **Other errors:** 404 `REFUND_NOT_FOUND`, 404 `REFUND_LINE_NOT_FOUND`, and 409 `REFUND_CLOSED` for a completed or cancelled request.

The balance is split over the user's completed top-ups, newest first, each up to what is not refunded yet. What no top-up covers, such as a balance moved from the old fuel wallet, becomes one bank transfer line.

## What happens to the data

| Data | Result |
| --- | --- |
| **User document** | Kept, without personal data. The name is "Deleted account" and the number is `deleted:<id>`. Email, bio, photo, Ciro ID, location, contacts, block list and settings are cleared. The old number is free for a new account. |
| **Logins** | Every phone and watch is signed out, sockets are closed, and push tokens are deleted |
| **Family** | A linked child is unlinked, the allowance goes back to the parent, and the parent gets a push |
| **Own cars** | Removed, with their drivers, co-owners, invitations and transfers. A car on which another driver has an open session is removed after the session ends. |
| **Other people's cars** | The user stops driving and co-owning them. Invitations and transfers that are still open are cancelled. |
| **Reels** | Own reels, comments, likes, saves, reposts and follows are deleted, and the counters are corrected |
| **Statuses** | Own statuses and their files are deleted, and so are the user's views and reactions on others' |
| **Chat** | Messages and private rooms stay, and show "Deleted account". The user leaves every group. When they were the only admin, the next member becomes admin. |
| **Payments** | Kept. The payer's email is removed. |
| **Ledger, fuel and card transactions, minute history, reports** | Kept, linked only to the user document without personal data |

`confirm` closes the account, signs every device out and returns the allowance before it answers. The rest follows in the cleanup job, usually within seconds.

### If something stops halfway

- **The account is closed in one transaction.** It checks again that the wallet is empty, freezes the wallet, saves a record in `account_deletions` and clears the user document.
- **A sweep runs every 5 minutes** and queues every unfinished record again. Steps that are done are not repeated.
- **After 1 hour** without a finish, the alert `ACCOUNT_CLEANUP_UNFINISHED` tells staff, once a day, with the last error.
- **The old number and photo path** stay in the record only until the cleanup is finished.

## Money that arrives after the deletion

A checkout can be paid after the account is gone. The payment then goes to `needs_review` with the existing alert, and its note starts with `ACCOUNT_DELETED`.

- **EdfaPay:** refund it in full in the dashboard and record it with `POST /admin/payments/:id/refunds`.
- **Apple,** for example a purchase a parent approved late: only Apple can refund it. Apple's `REFUND` notification closes the payment.

`POST /admin/payments/:id/complete` refuses these payments too.

## Changes in other modules

- **New module, `src/modules/account-deletion`:** the routes, the cleanup job, its queue (`account-deletion`) and its collection (`account_deletions`).
- **Fuel payments:** the refund request (`wallet_refund_requests`), its admin routes, and a wallet top-up refund that takes the money from the held amount when there is one.
- **Ledger:**
  - new entry types: `WALLET_REFUND_HOLD`, `WALLET_REFUND_RELEASE` and `WALLET_BANK_REFUND`;
  - new system accounts: `wallet_refund_holding` and `bank_payouts`.
- **Users:** `deletedAt` marks a deleted user, and lookups by ID or number skip them.
- **Login:** a new reason, `account_deleted`, for a revoked session. Old tokens that name no session are refused for a deleted user.
- **Family:** a new push to the parent, `allowance.childAccountDeleted`. A parent can no longer confirm a link with a child who has just deleted their account.
- **Fuel, reels, statuses and chat:** each has a method that removes one user's data.

### New alerts

| Alert | When |
| --- | --- |
| `WALLET_REFUND_REQUESTED` | A user asked for their balance back |
| `ACCOUNT_CLEANUP_UNFINISHED` | The data of a deleted account is still not removed after 1 hour |

## Tests

**These passed on the developer's machine:** the type check, ESLint on the changed modules, the unit tests of the changed modules, and four end-to-end suites (`account-deletion`, `phone-change`, `fuel-payment-ledger` and `service-accounts`). The other end-to-end suites were not run.

- **Unit:** the split over top-ups, the refund request from start to end, each blocker, the order of `confirm`, the cleanup (repeated, failing and waiting for a car), the sweep and its alert, and the removal methods of the other modules.
- **End to end:** `test/account-deletion.e2e-spec.ts`, 11 cases. It needs Redis.
  - deletion only after the refund;
  - held money that cannot be spent, and a cancelled refund;
  - every device signed out, and the number used again;
  - cars, reels, statuses and chats;
  - a parent refused, and a linked child deleted;
  - no refund for a parent with a linked child;
  - a partial refund, a bank transfer, and a refund recorded without `start`;
  - money that arrives after the deletion, from EdfaPay and from Apple;
  - a deletion that stopped halfway;
  - no access without a login;
  - a clean reconciliation.
- **One existing test changed.** `test/service-accounts.e2e-spec.ts` lists every system account, so it now has `wallet_refund_holding` and `bank_payouts` too.

## Deploy notes

- **`ADMIN_API_KEY` must be set.** Without it, every admin route answers 401, so nobody can start or record a refund, and a user with money can never delete their account.
- **`OPS_ALERT_WEBHOOK_URL` must be set.** Without it, a refund request appears only in the server log.
- **`deploy.yml` writes neither of them.** It creates the server's `.env` from a fixed list, and both are missing from the list. Its first line says to move it to `.github/workflows/`, so check whether it is what deploys today. If it is, add both to its `env`, its `envs` and its `.env` block, and add the two secrets on GitHub.
- **No migration is needed.** The new collections, indexes and system accounts are created by the server.

## Steps that need a person

- [ ] **Settings:** set `ADMIN_API_KEY` and `OPS_ALERT_WEBHOOK_URL` on staging and on production.
- [ ] **Refund staff:** choose who watches for `WALLET_REFUND_REQUESTED`, and how fast they answer. The user waits for them.
- [ ] **Bank transfers:** agree how support asks for bank details, and where they are kept.
- [ ] **EdfaPay:** ask how long after a payment a refund in the dashboard is possible. Older top-ups need a bank transfer.
- [ ] **Known limits:** decide on the four in the table above.
- [ ] **Test on staging:** top up, ask for the refund, pay it back in EdfaPay's test dashboard, record it, and delete the account.
