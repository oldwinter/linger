export const NATIVE_HOST_NAME = "com.heylinger.computer";

// Deterministic ID derived from the public key pinned in static/manifest.json.
export const LINGER_DEV_EXTENSION_ID = "dlcekmdooeiimphejbclfcgfcgdamaee";

// Protocol versions accepted from Playwright MCP's CDPRelayServer.
export const MIN_RELAY_PROTOCOL_VERSION = 2;
export const MAX_RELAY_PROTOCOL_VERSION = 2;

export const KEEPALIVE_INTERVAL_MS = 20_000;
export const NATIVE_RECONNECT_ALARM = "linger-native-reconnect";
export const NATIVE_RECONNECT_MINUTES = 0.5;
export const NATIVE_REQUEST_TIMEOUT_MS = 10_000;

// Bounded human takeover windows (#08 light: temporary manual login / 2FA handoff).
export const DEFAULT_TAKEOVER_DURATION_SEC = 10;
export const MIN_TAKEOVER_DURATION_SEC = 5;
export const MAX_TAKEOVER_DURATION_SEC = 120;
export const TAKEOVER_EXTEND_STEP_SEC = 10;
export const MAX_TAKEOVER_EXTEND_STEP_SEC = 60;
export const TAKEOVER_TICK_INTERVAL_MS = 1_000;
export const TAKEOVER_ACTIVE_BADGE_COLOR = "#D97706";
export const TAKEOVER_READY_BADGE_COLOR = "#1F7A4C";
export const TAKEOVER_BLOCKED_ERROR =
  "Session is paused for human takeover; CDP access is suspended until the user hands control back";
