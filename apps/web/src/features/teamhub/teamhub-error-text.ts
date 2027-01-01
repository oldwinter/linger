import type { Translate } from "@/i18n/language";
import type { Message } from "@/i18n/messages";
import {
  formatSafeUiError,
  hasUnsafeErrorDetail,
} from "@/lib/safe-error-detail";

import { teamHubErrorMessages as m } from "./teamhub-error.messages";

// Codes whose message says nothing safe or actionable beyond the code are
// masked to localized copy. Other codes pass through `formatSafeUiError` so
// clean domain guidance stays intact while raw errno, host paths, sockets,
// SQL internals, stack frames, and JS runtime errors are always redacted.
const worded: Readonly<Record<string, Message<string>>> = {
  UNAUTHENTICATED: m.unauthenticated,
  RATE_LIMITED: m.rateLimited,
  INTERNAL_ERROR: m.internal,
  // TeamHub always sends the same sentence for this code.
  LOCAL_COMPUTER_OFFLINE: m.computerOffline,
  SEARCH_BACKEND_UNAVAILABLE: m.unavailable,
  DAEMON_UNAVAILABLE: m.unavailable,
  UPSTREAM_UNAVAILABLE: m.unavailable,
  BAD_GATEWAY: m.unavailable,
  GATEWAY_TIMEOUT: m.unavailable,
  UPSTREAM_TIMEOUT: m.unavailable,
};

/**
 * The text a failed TeamHub request shows, in the interface language.
 * Generic and infrastructure 5xx codes are worded from the code; every other
 * code keeps clean domain guidance after redacting unsafe host/runtime details.
 * `HTTP_<status>` is the client's own code for a response without a TeamHub
 * error body, from a layer in front of TeamHub.
 */
export function teamHubErrorText(
  error: {
    readonly code: string;
    readonly message?: string;
    readonly status: number;
  },
  t: Translate,
): string {
  const wordedMessage = Object.hasOwn(worded, error.code)
    ? worded[error.code]
    : undefined;
  if (wordedMessage) return t(wordedMessage);
  const fallback = statusText(error.status, t);
  if (error.code === `HTTP_${error.status}`) return fallback;
  return formatSafeUiError(
    error instanceof Error ? error : { message: error.message },
    fallback,
  );
}

/**
 * Text stored on `TeamHubError.message` by `readTeamHubError`.
 * Unsafe bodies stay raw so a caller with its own domain fallback can replace
 * them. UI callers pass the Error to `formatSafeUiError`, which also reads
 * `serverMessage` and redacts.
 */
export function teamHubStoredErrorMessage(
  error: {
    readonly code: string;
    readonly message?: string;
    readonly status: number;
  },
  t: Translate,
): string {
  const raw = error.message?.trim() ?? "";
  if (raw && hasUnsafeErrorDetail(raw)) return raw;
  return teamHubErrorText(error, t);
}

// Only the status class is meaningful without a TeamHub error body.
function statusText(status: number, t: Translate) {
  if (status === 401 || status === 403) return t(m.refused);
  if (status === 429) return t(m.rateLimited);
  if (status >= 500) return t(m.unavailable);
  return t(m.notCompleted, { status: String(status) });
}
