export const CHAT_CONFIG = {
  DELETE_WINDOW_MINUTES: 60,
  /**
   * How long a 1-to-1 call survives its party's socket dropping (app
   * minimized, network blip) before the other side is told it ended.
   */
  CALL_RECONNECT_GRACE_MS: 30_000,
  /**
   * How long a user's last socket may be gone before they are shown offline,
   * so a quick reconnect (token refresh, network switch) does not flicker.
   */
  PRESENCE_OFFLINE_GRACE_MS: 5_000,
} as const;
