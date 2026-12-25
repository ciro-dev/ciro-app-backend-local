# 1-to-1 calls: events and pushes

For the people who work on the app. The server side is `src/modules/chat/chat.gateway.ts` and `src/modules/notifications/call-push.service.ts`.

## One call, step by step

1. The caller's app sends `requestCall { targetUserId, isVideo }`. `targetUserId` is a phone number.
2. The server rings every device of the other person in two ways at the same time: the socket event `incomingCall`, and a push that also starts a closed app. It does both for every call, because an app in the background can look online while it sleeps.
3. A device answers with `acceptCall { callerId }` or declines with `rejectCall { callerId }`. `callerId` is the caller's phone number. A phone that declines while its app is closed has no socket and sends `POST /chat/calls/decline { callId }` instead.
4. After an answer, both sides get `callAccepted` with a LiveKit token. All other devices stop ringing.
5. Without an answer the call ends after 45 seconds (`CALL_RING_MS` in `chat.config.ts`).

## What the phone gets

`incomingCall` and the push carry the same fields. In a Firebase push all of them are text.

| Field | Meaning |
|---|---|
| `callId` | A UUID, the same on every device and in both ways. **A phone hears of one call more than once and must show it once.** |
| `callerId` | The caller's phone number. |
| `callerName` | The caller's name, or the number when there is no name. |
| `callerAvatarUrl` | Empty when the caller's privacy settings hide the photo. |
| `isVideo` | |
| `ringMs` | How long the phone still rings. |

| Phone | Push |
|---|---|
| Android (`fcm`) | Firebase, only data, `type: "call"`. |
| iPhone with a call token (`apns-voip`) | Straight to Apple as a VoIP push, `type: "call"`. The app **must** show a call for each one (CallKit), or iOS closes it and later stops these pushes. |
| iPhone without a call token, or a server without the Apple key | A normal notification, "Incoming call". |

The app registers its tokens with `POST /auth/device-token { token, platform, locale }`. An iPhone does so twice: `apns` with the Firebase token and `apns-voip` with the PushKit token. At logout it sends both, as `deviceToken` and `voipToken`.

With the setting `calls` off in the notification settings, a call rings only while the app is open.

## How a phone stops ringing

| Why | Socket: `callEnded { callId, reason }` |
|---|---|
| The caller hung up | `caller_canceled` |
| The caller's connection was lost | `caller_disconnected` |
| Nobody answered in time | `no_answer` |
| Another device answered or declined | `answered_elsewhere`, `declined_elsewhere` |

- **Android** also gets a push with `type: "callCancelled"`, `callId` and `reason`. The phone that answered gets it too and must ignore it.
- **An iPhone gets no second push**, because iOS takes each one for a new call. The app must open its socket as soon as the call push starts it. The server then sends `incomingCall` again if the call still rings, and always **before** `connected`. A call that the phone shows and that did not come before `connected` is over.

## What the caller can hear instead

`callError { reason }`:

| `reason` | Meaning |
|---|---|
| `user_not_found` | The number has no account. |
| `target_offline` | No app is open and no phone can be reached. |
| `target_busy` | The person is in a call, places one or is being called. |
| `too_many_calls` | More than 10 calls in a minute. |
| `call_failed` | Something went wrong on the server. |

After a block, in either direction, the caller hears it ring until `no_answer`, and nothing reaches the other person. That is on purpose: the caller must not learn of the block.

## Group calls

`incomingGroupCall` goes to open apps only. A member without an open app gets one normal notification for each call (`type: "groupCall"`), which opens the chat with the "Join call" button.
