import { teamHubData } from "@/features/teamhub/teamhub-api";
import type { TeamHubClient } from "@/features/teamhub/teamhub-client";

import { resolveCalmStatusClassName } from "../calm-status-lingerx/calm-status-model";

export { useDesktopComputer } from "@/features/local-computer/desktop-computer";
export { createTeamHubIdempotencyKey } from "@/features/teamhub/teamhub-client";
export { collectTeamHubCursorPages } from "@/features/teamhub/teamhub-cursor-pages";
export { agentTaskSidebarMessages as sidebarMessages } from "../task-sidebar/agent-task-sidebar/agent-task-sidebar.messages";
export { AgentTaskStatusIcon } from "../task-sidebar/agent-task-sidebar/agent-task-status-icon";

export const LIVE_CENTER_MONO_META =
  "shrink-0 font-mono text-[11px] text-muted-foreground tabular-nums";

export const LIVE_CENTER_ACTION_HEIGHT =
  "min-h-8 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring [@media(pointer:coarse)]:min-h-10";

export const LIVE_CENTER_HOVER_ACTION_FADE =
  "bg-[linear-gradient(to_right,transparent,hsl(var(--town-accent))_18px)] pl-6";

export const LIVE_CENTER_TOUCH_ACTION_CLUSTER = [
  "[@media(hover:none),(pointer:coarse)]:pointer-events-auto",
  "[@media(hover:none),(pointer:coarse)]:static",
  "[@media(hover:none),(pointer:coarse)]:basis-full",
  "[@media(hover:none),(pointer:coarse)]:bg-none",
  "[@media(hover:none),(pointer:coarse)]:px-0",
  "[@media(hover:none),(pointer:coarse)]:opacity-100",
].join(" ");

export const LIVE_CENTER_HOVER_ACTION_TRAY = [
  "inline-flex max-w-full flex-wrap items-center gap-0.5 rounded-md bg-popover p-px",
  "[@media(hover:none),(pointer:coarse)]:gap-0 [@media(hover:none),(pointer:coarse)]:p-0",
  "shadow-sm ring-1 ring-border",
].join(" ");

export const LIVE_CENTER_HOVER_ICON_BTN = [
  "flex size-6 items-center justify-center rounded-[5px] text-muted-foreground",
  "[@media(hover:none),(pointer:coarse)]:size-11",
  "transition-colors hover:bg-secondary hover:text-foreground",
  "focus-visible:bg-secondary focus-visible:text-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring",
  "disabled:opacity-40",
].join(" ");

export const LIVE_CENTER_TOOLBAR_ICON_BTN = [
  "relative flex size-7 items-center justify-center rounded-md text-muted-foreground",
  "transition-colors hover:bg-accent hover:text-foreground",
  "focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring",
].join(" ");

export const LIVE_CENTER_LIVE_DOT = resolveCalmStatusClassName("running", "xs");

export const LIVE_CENTER_FILTER_ITEM_BTN = [
  "flex h-7 w-full items-center justify-between gap-2 rounded-md px-2 text-left text-xs",
  "transition-colors hover:bg-accent",
].join(" ");

export const LIVE_CENTER_SWITCH_BTN = [
  "flex w-full cursor-pointer items-center justify-between gap-2 rounded-md px-2 py-1",
  "text-left text-xs text-foreground transition-colors hover:bg-accent",
  "focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring",
].join(" ");

export const LIVE_CENTER_SWITCH_TRACK =
  "relative inline-flex h-4 w-7 shrink-0 items-center rounded-full transition-colors";

export const LIVE_CENTER_SWITCH_THUMB =
  "inline-block size-3 rounded-full bg-background shadow-xs transition-transform";

export const LIVE_CENTER_CHIP = [
  "inline-flex h-6 max-w-full items-center gap-1 rounded-md border border-border",
  "bg-card pr-0.5 pl-2 text-xs text-foreground",
].join(" ");

export const LIVE_CENTER_CHIP_CLOSE = [
  "flex size-5 items-center justify-center rounded text-muted-foreground",
  "hover:bg-accent hover:text-foreground",
].join(" ");

export const LIVE_CENTER_SUGGESTION_START_BTN = [
  "inline-flex h-6 items-center gap-1 rounded-md bg-primary px-2 text-[11px]",
  "font-medium text-primary-foreground transition-colors hover:bg-primary/90 disabled:opacity-50",
].join(" ");

export const LIVE_CENTER_SUGGESTION_MUTED_BTN = [
  "inline-flex h-6 items-center gap-1 rounded-md px-2 text-[11px] font-medium",
  "text-muted-foreground transition-colors hover:bg-background/80 hover:text-foreground disabled:opacity-50",
].join(" ");

export function liveCenterRoomChatPath(tenantId: string, roomId: string) {
  const t = encodeURIComponent(tenantId);
  const r = encodeURIComponent(roomId);
  return `/t/${t}/rooms/${r}/chat`;
}

const SUGGESTION_BASE =
  "/v0/tenants/{tenantId}/agents/{agentId}/look-around/suggestions/{suggestionId}";

export function promoteLookAroundSuggestion(
  client: Pick<TeamHubClient, "api">,
  params: { agentId: string; suggestionId: string; tenantId: string },
) {
  return teamHubData(
    client.api.POST(`${SUGGESTION_BASE}/promote` as const, {
      params: { path: params },
    }),
  );
}

export function dismissLookAroundSuggestion(
  client: Pick<TeamHubClient, "api">,
  params: { agentId: string; suggestionId: string; tenantId: string },
) {
  return teamHubData(
    client.api.POST(`${SUGGESTION_BASE}/dismiss` as const, {
      params: { path: params },
    }),
  );
}
