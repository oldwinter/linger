import { useSyncExternalStore } from "react";

import type { TeamHubMessageReplyTelemetry } from "@/features/teamhub/teamhub-types";
import {
  notifyPreferenceChange,
  subscribePreferenceChange,
} from "@/lib/local-preference-keys";

export type ReplyTelemetryVisibility =
  | "always"
  | "local_only"
  | "hover"
  | "hidden";

export const DEFAULT_REPLY_TELEMETRY_VISIBILITY: ReplyTelemetryVisibility =
  "always";

export const REPLY_TELEMETRY_VISIBILITIES: readonly ReplyTelemetryVisibility[] =
  ["always", "local_only", "hover", "hidden"];

export const REPLY_TELEMETRY_VISIBILITY_STORAGE_KEY =
  "linger.reply-telemetry.visibility.v1";

const REPLY_TELEMETRY_VISIBILITY_CHANGE_EVENT =
  "linger:reply-telemetry-visibility-changed";

let fallbackVisibility: ReplyTelemetryVisibility =
  DEFAULT_REPLY_TELEMETRY_VISIBILITY;

export function isReplyTelemetryVisibility(
  value: unknown,
): value is ReplyTelemetryVisibility {
  return (
    value === "always" ||
    value === "local_only" ||
    value === "hover" ||
    value === "hidden"
  );
}

export function readReplyTelemetryVisibility(): ReplyTelemetryVisibility {
  try {
    const raw = window.localStorage.getItem(
      REPLY_TELEMETRY_VISIBILITY_STORAGE_KEY,
    );
    return isReplyTelemetryVisibility(raw)
      ? raw
      : DEFAULT_REPLY_TELEMETRY_VISIBILITY;
  } catch {
    return fallbackVisibility;
  }
}

export function writeReplyTelemetryVisibility(
  next: ReplyTelemetryVisibility,
): void {
  if (!isReplyTelemetryVisibility(next)) return;
  fallbackVisibility = next;
  try {
    if (next === DEFAULT_REPLY_TELEMETRY_VISIBILITY) {
      window.localStorage.removeItem(REPLY_TELEMETRY_VISIBILITY_STORAGE_KEY);
    } else {
      window.localStorage.setItem(REPLY_TELEMETRY_VISIBILITY_STORAGE_KEY, next);
    }
  } catch {
    // Keep operating in restricted or private browser storage contexts.
  }
  notifyPreferenceChange(REPLY_TELEMETRY_VISIBILITY_CHANGE_EVENT);
}

export function hasReplyTelemetryVisibility(): boolean {
  try {
    return (
      window.localStorage.getItem(REPLY_TELEMETRY_VISIBILITY_STORAGE_KEY) !==
      null
    );
  } catch {
    return fallbackVisibility !== DEFAULT_REPLY_TELEMETRY_VISIBILITY;
  }
}

export function clearReplyTelemetryVisibility(): void {
  fallbackVisibility = DEFAULT_REPLY_TELEMETRY_VISIBILITY;
  try {
    window.localStorage.removeItem(REPLY_TELEMETRY_VISIBILITY_STORAGE_KEY);
  } catch {
    // Ignore storage removal errors in restricted contexts.
  }
  notifyPreferenceChange(REPLY_TELEMETRY_VISIBILITY_CHANGE_EVENT);
}

export function subscribeReplyTelemetryVisibility(
  listener: () => void,
): () => void {
  return subscribePreferenceChange(
    REPLY_TELEMETRY_VISIBILITY_CHANGE_EVENT,
    listener,
  );
}

export function useReplyTelemetryVisibility(): ReplyTelemetryVisibility {
  return useSyncExternalStore(
    subscribeReplyTelemetryVisibility,
    readReplyTelemetryVisibility,
    () => DEFAULT_REPLY_TELEMETRY_VISIBILITY,
  );
}

export function shouldShowReplyTelemetry(
  telemetry: Pick<TeamHubMessageReplyTelemetry, "is_local">,
  visibility: ReplyTelemetryVisibility,
): boolean {
  switch (visibility) {
    case "always":
    case "hover":
      return true;
    case "local_only":
      return telemetry.is_local === true;
    case "hidden":
      return false;
    default: {
      const _exhaustive: never = visibility;
      return _exhaustive;
    }
  }
}
