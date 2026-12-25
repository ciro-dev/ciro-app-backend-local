export const CHAT_CONFIG = {
  DELETE_WINDOW_MINUTES: 60,
  /**
   * How long a 1-to-1 call survives its party's socket dropping (app
   * minimized, network blip) before the other side is told it ended.
   */
  CALL_RECONNECT_GRACE_MS: 30_000,
  /** How long a 1-to-1 call rings before it ends without an answer. */
  CALL_RING_MS: 45_000,
  /**
   * How many calls one user may place in a minute. Every call wakes the phones
   * of the other person, also when the app is closed there.
   */
  CALLS_PER_MINUTE: 10,
  /**
   * How long a user's last socket may be gone before they are shown offline,
   * so a quick reconnect (token refresh, network switch) does not flicker.
   */
  PRESENCE_OFFLINE_GRACE_MS: 5_000,
  /**
   * How long a LiveKit token may be used to enter a call. It only has to last
   * until the app has joined: LiveKit renews it for as long as the person is
   * connected. A long life would let someone who was removed from a group come
   * back into its calls with an old token.
   */
  CALL_TOKEN_TTL: '10m',
} as const;
