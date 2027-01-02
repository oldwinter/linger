import type { Translate } from "@/i18n/language";
import { defineMessages } from "@/i18n/messages";

export const tearOffMessages = defineMessages("tearOff", {
  title: "Commute briefing",
  name: "Card name",
  sources: "Source Rooms",
  days: "Past {days} days",
  duration: "Target length",
  seconds: "{seconds} sec",
  minutes: "{minutes} min",
  minutesSeconds: "{minutes} min {seconds} sec",
  latest: "Recent updates",
  limit: "Select 1–8 Rooms. Short updates take less time.",
  limitReached:
    "You already have 20 pinned live cards. Remove an existing card before creating another.",
  unsupported:
    "This template needs a range of 1–31 days and a length of 15–300 seconds. Try “7 days, 3 minutes”.",
  unavailable: "This card was removed or access changed.",
  disconnected: "Could not verify access. Check your connection and retry.",
  conflict: "Another device changed this card. Reload to use its settings.",
  reload: "Reload",
  loading: "Checking your Rooms…",
  empty: "No other messages in this range. Try more days or a different Room.",
  generate: "Generate audio",
  generating: "Generating {current} of {total}…",
  noVoice: "Local speech is unavailable. Check Voice settings and retry.",
  save: "Save changes",
  saved: "Synced",
  remove: "Remove card",
  confirm: "Confirm removal",
  play: "Play",
  pause: "Pause",
  open: "Open briefing",
});

/** Formats a briefing target duration consistently in minutes/seconds across Tear-Off and Library. */
export function formatBriefingDuration(seconds: number, t: Translate): string {
  const safeSeconds =
    typeof seconds === "number" && Number.isFinite(seconds)
      ? Math.max(0, Math.round(seconds))
      : 0;
  if (safeSeconds >= 60 && safeSeconds % 60 === 0) {
    return t(tearOffMessages.minutes, { minutes: safeSeconds / 60 });
  }
  if (safeSeconds > 60) {
    return t(tearOffMessages.minutesSeconds, {
      minutes: Math.floor(safeSeconds / 60),
      seconds: safeSeconds % 60,
    });
  }
  return t(tearOffMessages.seconds, { seconds: safeSeconds });
}
