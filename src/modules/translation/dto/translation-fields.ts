/** A ChatRoom ObjectId, or a 1-to-1 LiveKit call room `call_<callerId>_<receiverId>`. */
export const TRANSLATION_ROOM_ID_PATTERN =
  /^(call_[a-f0-9]{24}_[a-f0-9]{24}|[a-f0-9]{24})$/i;

/** BCP-47-ish language tag, e.g. `en`, `en-US`, `zh-Hans-CN`. */
export const BCP47_PATTERN = /^[a-zA-Z]{2,3}(-[a-zA-Z0-9]{2,8})*$/;

/** `captions` is text only. `voice` adds the translation's voice, in 1:1 calls. */
export const TRANSLATION_MODES = ['captions', 'voice'] as const;
export type TranslationMode = (typeof TRANSLATION_MODES)[number];
