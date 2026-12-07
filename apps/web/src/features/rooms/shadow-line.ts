import type { TeamHubProactiveAction } from "@/features/teamhub/teamhub-types";
import { translate, type Translate } from "@/i18n/language";
import type { Message } from "@/i18n/messages";

import { roomListMessages } from "./room-list.messages";

const WINDOW_MS = 14 * 24 * 60 * 60 * 1000;

const actionMessages: Record<TeamHubProactiveAction, Message<string>> = {
  notify: roomListMessages.shadowActionNotify,
  silent: roomListMessages.shadowActionSilent,
  track: roomListMessages.shadowActionTrack,
};

function formatShadowAction(action: string, t: Translate): string {
  if (Object.hasOwn(actionMessages, action)) {
    return t(actionMessages[action as TeamHubProactiveAction]);
  }
  return typeof action === "string" && action.trim() ? action.trim() : "—";
}

/**
 * The newest shadow difference from the last two weeks, as one line.
 * Divergences arrive newest first. An older one stays on My Rules.
 */
export function latestShadowLine(
  divergences:
    | readonly {
        created_at: string;
        matter: string;
        shadow_action: TeamHubProactiveAction;
        taken_action: TeamHubProactiveAction;
      }[]
    | null
    | undefined,
  now: number,
  t: Translate = translate,
): string | undefined {
  if (!Array.isArray(divergences) || divergences.length === 0) return;
  const latest = divergences[0];
  if (!latest) return;
  const at = Date.parse(latest.created_at);
  if (!Number.isFinite(at) || at > now || now - at > WINDOW_MS) return;
  return t(roomListMessages.shadowLineSummary, {
    matter: latest.matter,
    shadowAction: formatShadowAction(latest.shadow_action, t),
    takenAction: formatShadowAction(latest.taken_action, t),
  });
}
