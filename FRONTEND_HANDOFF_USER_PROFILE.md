# User profile API: handoff to the Flutter team

This document lists the backend endpoints for the Profile screens in `ciro-chat-app`. Those screens use `MockProfileData` or local `setState` today. This document says which endpoint each screen should call, the exact request and response bodies, the errors to handle, and what the app must do after a phone-number change.

Branch: `feat/027-ciro-fuel` (backend).

## Summary

| Method | Path | App screen | New / changed |
|---|---|---|---|
| GET | `/users/me` | profile_main_screen, profile_info_screen, qr_code_screen | New |
| PUT | `/users/me` | profile_info_screen, language_screen | New |
| PUT | `/users/me/ciro-id` | profile_info_screen | New |
| GET | `/users/ciro-id/:ciroId` | qr_code_screen (scan or open a Ciro ID) | New |
| POST | `/users/me/avatar` | camera icon on profile_main_screen and profile_info_screen | New |
| GET | `/users/me/privacy` | privacy_screen | New |
| PUT | `/users/me/privacy` | privacy_screen | New |
| GET | `/users/me/notification-settings` | notification_screen | New |
| PUT | `/users/me/notification-settings` | notification_screen | New |
| POST | `/auth/change-phone/send-otp` | change_phone_number_screen | New |
| POST | `/auth/change-phone/verify` | verify_new_phone_number_screen | New |

Every route above needs `Authorization: Bearer <accessToken>`.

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

When the backend runs with `SMS_PROVIDER=none` (local and dev), no SMS is sent and **every code is `123456`**. This applies to login and to phone-number change. Production always sends a real SMS.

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
  "completionPercentage": 80
}
```

**Fields that may be missing or empty:**
- `email` and `language` are absent until the user sets them.
- `ciroId` may be absent on a new account. When the server restarts, it gives such accounts one based on the name, for example `ahmed_mohamed_x7k2p`; the user can change it.
- `ciroIdChangedAt` is absent until the user changes their `ciroId` for the first time.
- `subscription.expiresAt` may be absent.
- `avatarUrl` and `bio` are `""` when empty.
- A new account created through OTP login has `name: "New User"`.

**Never returned:** password, tokens, push tokens, synced contacts, block list.

**`completionPercentage`** is 0 to 100, in steps of 20. Each of these is worth 20%:
- a real name (not `"New User"`)
- an avatar
- a bio
- a `ciroId`
- an email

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

- **"Reset QR code" and invite link** (`qr_code_screen`): postponed. The Ciro ID itself is available (sections 2.1 and 2.2).
- **Identity verification** (ID number, ID photos, selfie).
- **Bank account** (bank, holder name, IBAN).
- **Billing info** (business name, commercial registration number, VAT number, address, logo).
- **Help & feedback** (report a problem, send feedback).

The backend also still has to do this follow-up work, though the API above will not change because of it:
- Send pushes and SMS in the user's chosen language.
- Use the `calls` switch once call pushes exist.
