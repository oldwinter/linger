import {
  Activity01Icon,
  Layers01Icon,
  RefreshIcon,
  Search01Icon,
} from "@hugeicons/core-free-icons";
import type { ActivityEvent } from "@/features/teamhub/network-observation";
import type { useT } from "@/i18n/use-translation";
import { backgroundJob } from "./network-activity";
import { networkMessages as m } from "./network-activity.messages";

const colors = {
  local: "var(--network-local)",
  lan: "var(--app-info)",
  internet: "var(--network-internet)",
  blocked: "var(--telemetry-bad)",
  unknown: "var(--app-muted)",
  proxy: "var(--app-muted)",
};
export function flowColor(boundary: string) {
  return Object.hasOwn(colors, boundary)
    ? colors[boundary as keyof typeof colors]
    : colors.unknown;
}

export function identity(
  e: ActivityEvent,
  current: boolean,
  t: ReturnType<typeof useT>,
) {
  if (current) return t(m.turn);
  if (e.turn) return t(m.run, { id: e.turn.slice(-8) });
  if (e.room) return t(m.room, { id: e.room.slice(-7) });
  return t(backgroundJob(e) ? m.background : m.other);
}

export function sourceIcon(e: ActivityEvent) {
  switch (e.source) {
    case "model":
      return Layers01Icon;
    case "update":
      return RefreshIcon;
    case "search":
      return Search01Icon;
    default:
      return Activity01Icon;
  }
}
