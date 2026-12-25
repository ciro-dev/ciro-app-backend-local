# User profile API: handoff to the Flutter team

This document lists the backend endpoints for the Profile screens in `ciro-chat-app`. Those screens use `MockProfileData` or local `setState` today. This document says which endpoint each screen should call, the exact request and response bodies, the errors to handle, and what the app must do after a phone-number change.

Branch: `feat/027-ciro-fuel` (backend).

## Summary

| Method | Path | App screen | New / changed |
|---|---|---|---|
| GET | `/users/me` | profile_main_screen, profile_info_screen, qr_code_screen | New |
| PUT | `/users/me` | profile_info_screen, language_screen | New |
| PUT | `/users/me/ciro-id` | profile_info_screen | New |
| GET | `/users/ciro-id/:ciroId` | search by a typed Ciro ID | New |
| GET | `/users/ciro-id/:ciroId/:code` | qr_code_screen (scan a QR code or open a profile link) | New |
| POST | `/users/me/avatar` | camera icon on profile_main_screen and profile_info_screen | New |
| GET | `/users/me/privacy` | privacy_screen | New |
| PUT | `/users/me/privacy` | privacy_screen | New |
| GET | `/users/me/notification-settings` | notification_screen | New |
| PUT | `/users/me/notification-settings` | notification_screen | New |
| POST | `/auth/change-phone/send-otp` | change_phone_number_screen | New |
| POST | `/auth/change-phone/verify` | verify_new_phone_number_screen | New |
| GET | `/users/me/deletion` | a new "Delete account" screen | New |
| POST | `/users/me/deletion/refund` | "Delete account" screen | New |
| DELETE | `/users/me/deletion/refund` | "Delete account" screen | New |
| POST | `/users/me/deletion/send-otp` | "Delete account" screen | New |
| POST | `/users/me/deletion/confirm` | "Delete account" screen, enter the code | New |

Every route above needs `Authorization: Bearer <accessToken>`.

**Profile QR code:** `GET /users/me` returns `profileLink`, the web link to put in the QR code. Section 2.3 lists the app changes it needs.

**Breaking change: `username` is now `ciroId`.** The field was renamed in every response: `/users/me`, Reels (creator, mentions, reposters, search, following list, profile) and Ciro Fuel (owner and driver). `PUT /users/me` no longer accepts `username`; use `PUT /users/me/ciro-id` (section 2.1).

**Profile completion:** `ProfileCompletionBar` no longer needs mock data. `GET /users/me` returns `completionPercentage`.

**Startup:** `AuthCubit.getCurrentUserName()` currently decodes the JWT. After login and on app start, the app can call `GET /users/me` instead.

**Privacy and notification settings are applied on the server.** Other users' photos, bios, online state and statuses can now arrive empty or be left out, depending on their settings. Pushes follow the user's switches. See sections 4.1 and 5.1.

## Conventions (all routes)

### Success envelope

Every success response looks like this:

```json
{ "success": true, "message": "Profile updated.", "data": { } }
```

Read the payload from `data`.

### Error envelope

```json
{ "success": false, "error": "Bad Request", "message": "Invalid or expired OTP", "statusCode": 400 }
```

For validation errors, `message` is an **array** of strings:

```json
{ "success": false, "error": "Bad Request", "statusCode": 400,
  "message": ["ciroId must be 3-30 characters: letters, digits or \"_\" only."] }
```

### Unknown fields are rejected

The server rejects any field it does not know with 400, for example `"property phoneNumber should not exist"`.

**Important:** do not send the object from `GET /users/me` back to `PUT /users/me`. It contains read-only fields (`_id`, `phoneNumber`, `followersCount`, `completionPercentage`, and so on), so the request fails. Send only the fields the user edited.

### Partial updates

Every `PUT` route here is a partial update. Send only the keys that changed; the others keep their value. An empty body `{}` changes nothing and returns the current values.

### Image paths are relative

An uploaded avatar is stored as a relative path such as `/uploads/avatars/<uuid>.jpg`. Display it with the existing `UrlUtils.resolveMediaUrl(user.avatarUrl)`, which already handles both relative paths and full URLs.

### OTP in development

When the backend runs with `SMS_PROVIDER=none` (local and dev), no SMS is sent and **every code is `123456`**. This applies to login, to phone-number change and to account deletion. Production always sends a real SMS.

---

## 1. `GET /users/me`

Returns the logged-in user's own profile.

**Response `data`:**

```json
{
  "_id": "665f1c2e9b1e4a0012345678",
  "name": "Ahmed Mohamed",
  "phoneNumber": "+966500000001",
  "email": "ahmed@example.com",
  "avatarUrl": "/uploads/avatars/3f2b6c1e-....jpg",
  "ciroId": "ahmed_m",
  "ciroIdChangedAt": "2026-12-01T09:00:00.000Z",
  "bio": "Living the moment",
  "language": "ar",
  "followersCount": 12,
  "followingCount": 30,
  "totalLikes": 210,
  "isPhoneVerified": true,
  "isOnline": true,
  "isGhostMode": false,
  "isSharingLocation": false,
  "subscription": {
    "tier": "FREE",
    "status": "ACTIVE",
    "translationSecondsBalance": 0,
    "expiresAt": "2027-01-01T00:00:00.000Z"
  },
  "createdAt": "2026-10-01T09:00:00.000Z",
  "updatedAt": "2026-12-22T10:00:00.000Z",
  "completionPercentage": 100,
  "profileLink": "https://cirochat.com/u/ahmed_m/3f9a2b7c1d"
}
```

**Fields that may be missing or empty:**
- `email` and `language` are absent until the user sets them.
- `ciroId` is set when the account is created, based on the name, for example `ahmed_mohamed_x7k2p`. An account created through OTP login gets `ciro_user_x7k2p`, because its name is still `"Ciro User"`. The user can change it.
- `ciroIdChangedAt` is absent until the user changes their `ciroId` for the first time.
- `profileLink` is absent while `ciroId` is absent. It is the content of the user's QR code (section 2.3).
- `subscription.expiresAt` may be absent.
- `avatarUrl` and `bio` are `""` when empty.
- A new account created through OTP login has `name: "Ciro User"`.

**Never returned:** password, tokens, push tokens, synced contacts, block list.

**`completionPercentage`** is 0 to 100, in steps of 25. Each of these is worth 25%:
- a real name (not `"Ciro User"`)
- an avatar
- a bio
- an email

`ciroId` does not count, because every account has one from the start.

Identity verification and a bank account will be added to this count when those backends exist. The percentages will change then.

**Errors:**
- `401`: not logged in.
- `404 "User not found"`: the account was deleted.

## 2. `PUT /users/me`

Updates the user's editable profile fields. Returns the updated profile, in the same shape as `GET /users/me`. Message: `"Profile updated."`

**Body (DTO `UpdateMeDto`). All fields are optional:**

| Field | Type | Rules |
|---|---|---|
| `name` | string | 1 to 50 characters. Leading and trailing spaces are trimmed. Spaces only is rejected (400 `"name must not be empty."`). |
| `bio` | string | At most 150 characters, trimmed. `""` clears it. |
| `avatarUrl` | string | `""` removes the avatar. Also accepts a full URL or a `/uploads/...` path. A `/uploads/avatars/...` path must be the user's current avatar; any other is rejected with 400. To set a new photo, use `POST /users/me/avatar`. |
| `email` | string | Must be a valid email. Stored in lowercase. Cannot be cleared once set. |
| `language` | `"en"` or `"ar"` | Send it when the user picks a language on `language_screen`. The server will use it later to send pushes and SMS in that language. |

**Example:** profile_info_screen "Save":

```json
{ "name": "Ahmed Mohamed", "bio": "Living the moment" }
```

**Errors:**
- `400`: validation failed, or the body has an unknown field.
- `404 "User not found"`.

### 2.1 `PUT /users/me/ciro-id`

Changes the user's `ciroId`. Returns the updated profile, in the same shape as `GET /users/me`. Message: `"Ciro ID updated."`

**Body (DTO `ChangeCiroIdDto`):**

```json
{ "ciroId": "ahmed_m" }
```

- 3 to 30 characters: letters, digits and `_` only. Must be unique.
- Uppercase letters are converted: `Ahmed_M` is stored and returned as `ahmed_m`.
- **One change every 15 days.** The first change is allowed at any time. After that, the next one is allowed 15 days after `ciroIdChangedAt`.
- Sending the current `ciroId` returns the profile and does not start the 15 days.
- Reels that mention the user show the new `ciroId`, in `mentions` and in `description`.
- The user's QR code changes too: the response has the new `profileLink`, and the old QR code stops working (section 2.3). Redraw it from this response.

**Errors (switch on `error`):**
- `409 CIRO_ID_CHANGE_TOO_SOON`: the last change was less than 15 days ago. `data.nextChangeAt` says when the next one is allowed:

```json
{ "success": false, "error": "CIRO_ID_CHANGE_TOO_SOON", "statusCode": 409,
  "message": "The Ciro ID can be changed once every 15 days",
  "data": { "nextChangeAt": "2026-12-16T09:00:00.000Z" } }
```

- `409 CIRO_ID_TAKEN`: another user has it. This does not start the 15 days.
- `400`: validation failed.
- `404`: the account was deleted.

### 2.2 `GET /users/ciro-id/:ciroId`

Finds a user by `ciroId`, in any letter case. Message: `"User retrieved."`

**Response `data`:**

```json
{
  "_id": "665f1c2e9b1e4a0012345678",
  "name": "Ahmed Mohamed",
  "ciroId": "ahmed_m",
  "avatarUrl": "/uploads/avatars/3f2b6c1e-....jpg",
  "bio": "Living the moment"
}
```

The user's privacy settings apply: a hidden photo or bio arrives as `""` (section 4.1). The phone number is never returned.

**Errors:**
- `404 "User not found"`: no such user, or one of the two users blocked the other.

### 2.3 Profile QR link: `https://cirochat.com/u/:ciroId/:code`

The user's QR code holds a normal web link, so any phone camera can read it. `GET /users/me` returns it as `profileLink`.

**The `code` part** is 10 characters that tie the link to one user and one `ciroId`. When a user changes their `ciroId`, they get a new link and the old QR code stops working. It does not open another person, even if someone else takes the old `ciroId`. If the user goes back to that `ciroId`, the old QR code works again.

**What happens on a scan:**
- **App installed:** the phone opens the app on `/u/<ciroId>/<code>`. The app calls `GET /users/ciro-id/:ciroId/:code` with both values. The response is the same as in section 2.2. `404 "User not found"` also covers a QR code that is no longer valid.
- **App not installed, or the phone could not verify the link:** the browser shows a page with an "Open in CiroChat" button, which opens `cirochat:///u/<ciroId>/<code>`. The page does not say whether the link is still valid.

**Always send the `code` for a scanned QR code or an opened link.** `GET /users/ciro-id/:ciroId` without it returns whoever has the `ciroId` now, which can be a different person. Use that route only for a `ciroId` that the user typed.

**What the app must change:**

1. **`qr_code_screen`:** encode `profileLink` instead of `ciro://contact/<ciroId>`. Do not build the link in the app. Hide the QR code while `profileLink` is absent.
2. **Router:** add the route `/u/:ciroId/:code`. It calls `GET /users/ciro-id/:ciroId/:code` and shows the profile. On 404, show that the QR code is not valid or the user was not found.
3. **Login redirect (`app_router.dart`):** a link opened while logged out must continue after login. Today only targets that start with `/reels/` are kept; allow `/u/` too, in both places. Compare `state.uri.path`, not `state.uri.toString()`, because an https link can include the host.
4. **Android (`AndroidManifest.xml`):** add this filter to `MainActivity`. Keep the final slash in `/u/`: `/u` would also match `/users` and `/uploads`.

```xml
<intent-filter android:autoVerify="true">
    <action android:name="android.intent.action.VIEW"/>
    <category android:name="android.intent.category.DEFAULT"/>
    <category android:name="android.intent.category.BROWSABLE"/>
    <data android:scheme="https" android:host="cirochat.com" android:pathPrefix="/u/"/>
</intent-filter>
```

5. **iOS (`Runner.entitlements`):** add `applinks:cirochat.com` to `com.apple.developer.associated-domains`. Keep the existing `applinks:ciro.chat`.
6. **Scan button:** accept only links of the form `https://cirochat.com/u/<ciroId>/<code>`, then open the same `/u/:ciroId/:code` route. Show an error for any other QR code.

Do not store `profileLink` or an image of the QR code: draw it from the latest profile response.

**What the backend team needs from the app team:**
- The SHA-256 fingerprint of the Android signing certificate. With Play App Signing, take it from the Play Console. Until the backend has it, Android opens the web page instead of the app.
- The final Android package name. The backend uses the current one, `com.example.ciro_chat_app`, which Google Play does not accept.

**Testing before the domain is verified:**

Use the path of a real `profileLink`, because the server checks the `code`:

```bash
adb shell am start -a android.intent.action.VIEW -d "cirochat:///u/<ciroId>/<code>"
xcrun simctl openurl booted "cirochat:///u/<ciroId>/<code>"
```

## 3. `POST /users/me/avatar`

Uploads a new profile photo and makes it the avatar. The server also deletes the previous uploaded photo. Returns the updated profile, in the same shape as `GET /users/me`. Message: `"Avatar updated."`

**Request:** `multipart/form-data` with one file in the field **`file`**.
- Allowed types: JPEG, PNG, WebP, HEIC or HEIF.
- Maximum size: 5 MB.

**Dio example:**

```dart
final form = FormData.fromMap({
  'file': await MultipartFile.fromFile(path, contentType: MediaType('image', 'jpeg')),
});
final res = await dio.post('/users/me/avatar', data: form);
final user = res.data['data'];
```

The file must be sent with an image content type. Files sent as `application/octet-stream` are rejected.

**To remove the avatar:** send `PUT /users/me` with `{ "avatarUrl": "" }`.

**Errors:**
- `400 "No file provided"`: no file in the field `file`.
- `400 "Unsupported image type: <mimetype>. Use JPEG, PNG, WebP or HEIC."`
- `400 "Unexpected field"`: the file was sent in a field other than `file`.
- `413`: the file is larger than 5 MB.
- `404 "User not found"`.

## 4. Privacy: `GET /users/me/privacy` and `PUT /users/me/privacy`

Returns or updates who may see four parts of the profile. Each value is `"everyone"`, `"contacts"` or `"nobody"`.

**Response `data` (both routes always return all four keys):**

```json
{ "lastSeen": "contacts", "profilePhoto": "everyone", "about": "contacts", "status": "contacts" }
```

The example shows the defaults for a user who has never saved privacy settings. They match the current mock screen.

**PUT body (DTO `UpdatePrivacyDto`).** All fields are optional; send only the one that changed:

```json
{ "lastSeen": "nobody" }
```

**Mapping between the app's translation keys and API values:**

| App key | API value |
|---|---|
| `privacy_everyone` | `everyone` |
| `privacy_my_contacts` | `contacts` |
| `privacy_no_one` | `nobody` |

**Mapping between app rows and API fields:**

| App row | API field |
|---|---|
| Last seen | `lastSeen` |
| Profile photo | `profilePhoto` |
| About | `about` |
| Status | `status` |

Messages: `"Privacy settings retrieved."` and `"Privacy settings updated."`

**Errors:**
- `400`: a value other than the three allowed, or an unknown key.
- `404`.

### 4.1 How the server applies these settings

The server now applies these settings in every response and socket event that carries another user's data. The app does not need to filter anything itself. It only needs to handle the empty values described below.

**Who counts as "My contacts".** The viewer counts as a contact when the profile owner has the viewer's phone number in their own synced address book (`POST /users/sync-contacts`). It works in one direction only: the viewer having the owner's number does not count. A user always sees all of their own data.

**What hidden data looks like.** Hidden fields stay in the response; the server replaces their values:

| Setting hides | The app receives |
|---|---|
| Profile photo | `avatarUrl: ""` (status JSON: `authorAvatar: ""`; Reels comments: `authorAvatarUrl: ""`). Show the initials placeholder, as for a user with no photo. |
| About | `bio: ""` |
| Last seen | `isOnline: false`. In the `POST /users/sync-contacts` response, `updatedAt` is also removed. |
| Status | The statuses are left out, and the map shows no status ring (`hasActiveStatus` is absent). |

So the app cannot tell "hidden" from "not set", which is intended.

**Where each setting applies:**

- **Last seen**
  - Socket event `userStatus { userId, isOnline }`:
    - `everyone`: sent to everyone in the user's chat rooms, as before.
    - `contacts`: sent only to chat partners who are contacts. Other room members get no `userStatus` events for this user.
    - `nobody`: never sent.
  - The app should treat "no `userStatus` received" as "unknown", not as "online". Do not show a stale online dot.
  - `isOnline` in `POST /users/sync-contacts` and in the map lists (`/map/...` users, nearby, explore).
  - Live map updates (`locationUpdate` socket event, including the one after ghost mode is turned off): these go to whole chat rooms, so `isOnline` is `true` there only for users whose last seen is `everyone`.
  - A change of this setting is not pushed to other users. They see the new rule at their next event or reload.
- **Profile photo**
  - Applies to:
    - `POST /users/sync-contacts`.
    - Map users.
    - Status feed and `statusReceived` (`authorAvatar`).
    - Status viewers list, `statusViewerAdded` and `statusReacted` (the viewer's or reactor's photo, as the author may see it).
    - Default status audience.
    - Reels: creator, reposters, comment authors, creator profile, user search, following list and reposters sheet.
    - `GET /users/ciro-id/:ciroId`.
  - `exploreStatusAdded` is a broadcast to every user, so it includes the photo only when the author's setting is `everyone`.
- **About:** the `bio` on the Reels creator profile (`GET /api/users/:id/profile`) and in `GET /users/ciro-id/:ciroId`.
- **Status**
  - Applies on top of each status's own audience (mutual contacts, or the chosen people for a private status).
  - `nobody`: nobody else sees the user's statuses. They are left out of the feed and of `statusReceived`. Reacting and replying return `403`, and loading the media returns `404`.
  - `contacts`: no change for normal statuses, because they already go only to mutual contacts.
  - **Show on Map statuses:**
    - Choosing "Show on Map" makes the pin visible to everyone on the Explore tab.
    - Only `status: nobody` removes the user from Explore and stops the live `exploreStatusAdded` broadcast.
    - `contacts` does not remove the pin, otherwise Explore would be empty for most users.
    - The photo and online state on the pin still follow their own settings.
    - **Open decision:** this looser rule for Explore is a product choice and may change. The alternative is the strict rule: `status: contacts` would then also hide the pin from people who are not the user's contacts. That would leave Explore empty for most users, because `contacts` is the default. If the rule changes, the API shape stays the same; only who appears on Explore changes. Ask the backend team before building any app behavior that depends on either rule.
  - On the map's Following tab, the status ring (`hasActiveStatus`) shows only to people allowed to see the user's statuses.

**Not affected (exempt):** family links (parent and child) and Ciro Fuel links (owner and driver). Those screens show the linked user's name and photo as before.

**Already-delivered data** (cached chats, old socket events) is not recalled. The rules apply to what the server sends from now on.

## 5. Notifications: `GET /users/me/notification-settings` and `PUT /users/me/notification-settings`

Returns or updates the server-side push switches. `true` means on.

**Response `data` (both routes always return all four keys; defaults are all `true`):**

```json
{ "messages": true, "calls": true, "status": true, "app": true }
```

**PUT body (DTO `UpdateNotificationSettingsDto`).** All fields are optional booleans:

```json
{ "calls": false }
```

**Mapping between app switches and API fields:**

| App switch | API field |
|---|---|
| Message Notification | `messages` |
| Call Notification | `calls` |
| Status Notification | `status` |
| App Notification | `app` |
| Vibrate | Not sent to the server. Keep it on the device (for example in shared preferences). |

Messages: `"Notification settings retrieved."` and `"Notification settings updated."`

**Errors:**
- `400`: a value that is not a boolean, or an unknown key.
- `404`.

### 5.1 How the server applies these switches

The server checks the switch before it sends a visible push to the user's phones. When the switch is off, no push is sent.

| Switch | Pushes it controls |
|---|---|
| `messages` | Chat message pushes (to a user with no app in the foreground) |
| `status` | "loved your status" (status reactions) |
| `app` | Everything else: Reels (new follower, reel liked, mentioned, reel removed by moderation), kids allowance, family and Ciro Fuel notices |
| `calls` | Nothing yet. Calls ring over the socket (`incomingCall`) and there is no call push today. The value is stored and will be used when call pushes are added. |

Things the app should know:
- **Only pushes are affected.** Socket events still arrive while the app is open. In-app notification lists (for example the Reels activity list) still record every event.
- **`messages` off delays delivery ticks.** The chat push is also what lets a backgrounded app acknowledge delivery (`POST /chat/messages/delivered`). With `messages` off, the sender sees "delivered" only after the receiver opens the app and it syncs.
- **The Apple Watch is not affected.** Its background refresh pushes are not visible alerts and are always sent.
- If the server cannot read the settings (database error), it sends the push anyway.

## 6. Phone-number change

Changing the number takes two calls, both under `/auth`.

### 6.1 `POST /auth/change-phone/send-otp` (change_phone_number_screen, "Send code")

**Body (DTO `SendPhoneChangeOtpDto`):**

```json
{ "newPhoneNumber": "+966500000002" }
```

Use the same phone format the app already sends to `/auth/send-otp`.

**Response:**

```json
{ "success": true, "message": "OTP sent successfully", "data": { "message": "OTP sent successfully" } }
```

The code is valid for **3 minutes**. Requesting a new code replaces the previous one. The resend link on verify_new_phone_number_screen should call this route again.

**Errors:**
- `400 "This is already your phone number"`.
- `400 "The phone number can only be changed from the phone"`: the request came with a watch token.
- `409 "Phone number is already in use"`: another account has this number.
- `503 "Failed to send OTP"`: the SMS provider failed. Let the user try again.
- `429`: more than 10 requests in a minute. Wait a minute before trying again.

### 6.2 `POST /auth/change-phone/verify` (verify_new_phone_number_screen, "Verify")

**Body (DTO `VerifyPhoneChangeDto`):**

```json
{ "newPhoneNumber": "+966500000002", "code": "123456", "deviceToken": "<this phone's FCM token>" }
```

| Field | Rules |
|---|---|
| `newPhoneNumber` | Required. Must be the same number sent to `send-otp`. |
| `code` | Required. Exactly 6 characters. |
| `deviceToken` | Optional, but send it. This is the same FCM token the app registers with `POST /auth/device-token`. See below. |

**Response `data`** has the same shape as `/auth/verify-otp`:

```json
{
  "accessToken": "<new access token>",
  "refreshToken": "<new refresh token>",
  "user": { "_id": "...", "name": "...", "phoneNumber": "+966500000002", ... }
}
```

The response `message` is `"Request successful"`.

**Errors:**
- `400 "Invalid or expired OTP"`.
  - This is a **400, not a 401**, on purpose. The token-refresh logic does not need to handle it.
  - The code is also used up when it is accepted but the change then fails (for example the `409` below). In that case the user must request a new code.
- `409 "Phone number is already in use"`: someone else took the number after the code was sent.
- `400`: watch token, or a validation error.
- `429`: more than 10 attempts in a minute. Wait a minute before trying again.

### 6.3 What the app must do after a successful verify

Follow these steps in this order:

1. **Save the new tokens.** Call `AuthLocalDataSource.saveTokens(accessToken:, refreshToken:)`. The previous refresh token no longer works. If you keep using it, the next refresh fails with `401 "Refresh token revoked"` and the app logs out.
2. **Save the new number.** Call `AuthLocalDataSource.saveUserPhone(newPhoneNumber)`.
3. **Reconnect the socket with the new access token.** Call `getIt<SocketService>().disconnect()`, then `connect(newAccessToken)`. The socket that is already open still identifies the user by the old number, which affects calls, group admin actions and presence.
4. **Re-register push if you did not send `deviceToken`.** Without it, this phone's push token was deleted. Call `POST /auth/device-token` again (for example with `PushNotificationService.init()`).
5. **Refresh the profile.** Call `GET /users/me`, or use `user` from the verify response.

Requests that are already in flight with the old access token still succeed. This phone stays logged in throughout.

### 6.4 What happens on the server

- The account moves to the new number, and the number is marked verified.
- **Group admin rights move to the new number.** Group admins are stored by phone number, so the server replaces the old number in every group's admin list.
- **The user's other phones are logged out:**
  - Their open sockets receive `sessionRevoked` with `{ "reason": "phone_changed" }` and are disconnected.
  - Their access tokens and refresh tokens stop working immediately. Their next request gets 401, the refresh then fails with `"Refresh token revoked"`, and the existing revocation handling logs them out.
  - Optionally, the app can listen for `sessionRevoked` with reason `phone_changed` and show "Your number was changed on another device" before logging out. Today the app does not listen for this event on the phone.
- **Push tokens of the other phones are deleted**, so logged-out phones stop receiving this account's notifications. The token sent as `deviceToken` is kept. A linked Apple Watch is not affected.
- **Contacts:** other people's saved contacts still hold the old number until they sync again, so mutual-contact features (such as status visibility) will not find this user until then.

## 7. Account deletion

The user deletes their own account, with an SMS code. It happens at once and cannot be undone. A user with money in the wallet gets it back first, and staff pay it back by hand, so that part can take days.

**The flow:**

1. Open the screen and call `GET /users/me/deletion`.
2. If `blockers` is not empty, show what the user must do for each one (table in 7.1).
3. For `WALLET_NOT_EMPTY`, offer "Refund my balance", which calls `POST /users/me/deletion/refund`. The user can leave the app: a push tells them when the refund is done.
4. When `canDelete` is `true`, show what will be lost and ask the user to confirm.
5. Call `send-otp`, let the user type the code, then call `confirm`.
6. After `confirm` succeeds, sign out on the device (section 7.5).

Every route answers `400 "The account can only be deleted from the phone"` to a watch token.

### 7.1 `GET /users/me/deletion`

**Response `data`:**

```json
{
  "canDelete": false,
  "blockers": ["REFUND_IN_PROGRESS"],
  "balanceHalalas": 0,
  "currency": "SAR",
  "refund": {
    "id": "665f1c2e9b1e4a0012345678",
    "status": "processing",
    "amountHalalas": 5000,
    "refundedHalalas": 2000,
    "canCancel": false,
    "requestedAt": "2026-12-20T09:00:00.000Z",
    "startedAt": "2026-12-21T08:30:00.000Z",
    "completedAt": null,
    "cancelledAt": null
  },
  "willLose": { "translationSeconds": 1800 }
}
```

- Amounts are in halalas: 100 halalas are 1 SAR.
- `refund` is the newest refund request, or `null` if the user never made one. It stays in the answer after it is completed or cancelled, so check `status`.
- `refund.status` is `pending`, `processing`, `completed` or `cancelled`.
- `willLose.translationSeconds` is the translation time that is lost. It is not refunded, so show it before the user confirms.

**`blockers`** can hold more than one value. Show a text for each:

| Blocker | What to tell the user |
|---|---|
| `WALLET_NOT_EMPTY` | There is money in your wallet. Offer the refund button. |
| `REFUND_IN_PROGRESS` | Your refund is on its way. Show `refundedHalalas` of `amountHalalas`, and a cancel button while `canCancel` is `true`. |
| `ACCOUNT_IS_PARENT` | Unlink your children first. Open the family screen. |
| `PAYMENT_OPEN` | A payment is still being checked. Try again later. |
| `FUEL_SESSION_ACTIVE` | Finish or cancel the open fuel session first. |
| `FUEL_PAYMENT_OPEN` | A fuel payment is still being processed. Try again later. |

Show a general text for a value the app does not know: more may be added.

### 7.2 `POST` and `DELETE /users/me/deletion/refund`

Neither route has a body. Both return the refund, in the same shape as `refund` above.

- **`POST`** asks for the whole balance back. Message: `"Refund requested."` The money leaves the wallet at once and is held, so the wallet shows 0. Calling it again returns the open request.
- **`DELETE`** cancels the request and returns the money to the wallet. Message: `"Refund cancelled."`

The money goes back to the card used for the top-up. When that is not possible, support contacts the user for a bank transfer.

**Errors (switch on `error`):**
- `409 ACCOUNT_DELETION_BLOCKED` (`POST`): something other than the wallet blocks the deletion. `data.blockers` says what. The user must solve it before the refund.
- `409 WALLET_EMPTY` (`POST`): there is no money to refund.
- `404 REFUND_NOT_FOUND` (`DELETE`): there is no open request.
- `409 REFUND_ALREADY_STARTED` (`DELETE`): staff already started to pay it back. Reload the state and hide the cancel button.

### 7.3 `POST /users/me/deletion/send-otp`

No body. Sends a code to the account's own number. The code is valid for **3 minutes**, and a new one replaces the previous one.

**The SMS does not say that the code deletes the account.** It has the same text as the login SMS, so the screen must say it clearly.

**Errors:**
- `409 ACCOUNT_DELETION_BLOCKED`: see `data.blockers`:

```json
{ "success": false, "error": "ACCOUNT_DELETION_BLOCKED", "statusCode": 409,
  "message": "The account cannot be deleted yet",
  "data": { "blockers": ["WALLET_NOT_EMPTY", "ACCOUNT_IS_PARENT"] } }
```

- `503 "Failed to send OTP"`: the SMS provider failed. Let the user try again.
- `429`: more than 10 requests in a minute.

### 7.4 `POST /users/me/deletion/confirm`

**Body (DTO `ConfirmAccountDeletionDto`):**

```json
{ "code": "123456" }
```

**Response:**

```json
{ "success": true, "message": "Your account has been deleted.", "data": null }
```

**Errors:**
- `400 "Invalid or expired OTP"`. This is a **400, not a 401**, as in the phone-number change.
- `409 ACCOUNT_DELETION_BLOCKED`: something changed since the code was sent, for example money arrived. Solve it, then request a new code.
- `429`: more than 5 tries in 15 minutes. **A new code does not reset this count**, so tell the user to wait. It is also the answer to more than 10 requests in a minute.

### 7.5 What the app must do after a successful confirm

1. **Sign out on the device.** Clear the tokens, the saved number and all cached data, disconnect the socket, and go to the login screen. Do not call `POST /auth/logout`: the tokens no longer work.
2. **Ignore `sessionRevoked` on this phone.** The server closes every socket of the account, also this one, with `{ "reason": "account_deleted" }`. The event can arrive before the response of `confirm`.
3. **On the user's other phones,** the same event arrives, and their next request gets 401. The existing revocation handling logs them out. A linked Apple Watch is signed out too.

The number is free at once. Logging in with it creates a new, empty account.

**If the response of `confirm` is lost** (for example the network fails), the next request answers 401. The account is deleted then, so treat it as a normal sign-out.

### 7.6 What other users see

- **Chats:** messages and private chats stay. The user's `name` is `"Deleted account"`, and their `avatarUrl` is `""` where the response has one.
- **`phoneNumber` is not a number.** It is `"deleted:<userId>"`. Check for the prefix `deleted:`: then show the name instead of the number, translate it if you want, and hide the call, message and profile buttons.
- **Groups:** the user leaves them, with a system message such as `"Deleted account left the group"`. Older system messages show "Deleted account" instead of the number.
- **Reels, comments and statuses** of the user disappear. Opening the profile answers `404 "User not found"`.
- **Fuel history** keeps its entries, with the name "Deleted account".

**Already-delivered data** on other phones is not recalled. The changes above show after the next reload, and some follow a few seconds after the deletion.

### 7.7 New pushes

| `type` | Sent to | Data | What to open |
|---|---|---|---|
| `wallet.refund_completed` | The user, when all of the refund is paid back | `requestId` | The "Delete account" screen |
| `allowance.childAccountDeleted` | A parent, when a linked child deleted their account | `childId` | The family screen. The child is unlinked and the allowance is back in the parent's wallet. |

Both follow the `app` switch (section 5.1). The user may have turned it off, so also show the refund state on the screen itself.

---

## New and changed request bodies (DTOs)

| DTO | Route | Fields |
|---|---|---|
| `UpdateMeDto` | `PUT /users/me` | `name?`, `bio?`, `avatarUrl?`, `email?`, `language?` (`en` or `ar`) |
| `ChangeCiroIdDto` | `PUT /users/me/ciro-id` | `ciroId` |
| `UpdatePrivacyDto` | `PUT /users/me/privacy` | `lastSeen?`, `profilePhoto?`, `about?`, `status?`: each `everyone`, `contacts` or `nobody` |
| `UpdateNotificationSettingsDto` | `PUT /users/me/notification-settings` | `messages?`, `calls?`, `status?`, `app?`: booleans |
| `SendPhoneChangeOtpDto` | `POST /auth/change-phone/send-otp` | `newPhoneNumber` |
| `VerifyPhoneChangeDto` | `POST /auth/change-phone/verify` | `newPhoneNumber`, `code` (6 characters), `deviceToken?` |
| `ConfirmAccountDeletionDto` | `POST /users/me/deletion/confirm` | `code` (6 characters) |

`POST /users/me/avatar` takes multipart field `file` and has no DTO.

## Existing endpoints the Profile area can use

These existed before this work and have not changed:

| Need | Endpoint |
|---|---|
| Logout | `POST /auth/logout` with `{ refreshToken, deviceToken? }` (already used by `AuthCubit.logOut`) |
| Wallet card balance | `GET /wallet/me` |
| Block or unblock a user, block list | `POST /chat/block/:targetId`, `DELETE /chat/block/:targetId`, `GET /chat/block-list` |
| Ghost mode | `GET /map/ghost-mode`, `PATCH /map/ghost-mode` |
| Another user's public profile, user search | `GET /api/users/:id/profile`, `GET /api/users/search` |

## Not available yet

These Profile screens have no backend yet. Keep them on mock data for now:

- **"Reset QR code"** (`qr_code_screen`) and the **invite link** (`invite_link_screen`): postponed. The QR code itself is available (section 2.3).
- **Identity verification** (ID number, ID photos, selfie).
- **Bank account** (bank, holder name, IBAN).
- **Billing info** (business name, commercial registration number, VAT number, address, logo).
- **Help & feedback** (report a problem, send feedback).

The backend also still has to do this follow-up work, though the API above will not change because of it:
- Send pushes and SMS in the user's chosen language.
- Use the `calls` switch once call pushes exist.
