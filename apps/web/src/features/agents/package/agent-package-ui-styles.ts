import type { QueryClient } from "@tanstack/react-query";

import { privacyRouterTenantQueryKey as privacyRouterQueryKey } from "@/features/privacy-router/queries";
import {
  teamHubIdentityQueryKey,
  tenantActorsQueryKey,
  tenantAgentAvailabilityQueryKey,
  tenantAgentsQueryKey,
  tenantRoomsQueryKey,
  tenantRoutinesQueryKey,
} from "@/features/rooms/room-queries";
import { accountProfileQueryKey } from "@/features/settings/account-profile-queries";
import { myRulesQueryKey } from "@/features/settings/my-rules-queries";
import {
  personalProfileGenerationsQueryKey,
  personalProfileQueryKey,
} from "@/features/settings/personal-profile-queries";
import { systemModelRoutesQueryKey } from "@/features/settings/system-model-routes-queries";
import { voiceSettingsQueryKey } from "@/features/voice-settings/voice-settings-query-keys";

const PACKAGE_INPUT_BASE = [
  "w-full rounded-lg border border-border bg-background px-2.5 text-xs",
  "text-foreground placeholder:text-app-placeholder",
  "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
].join(" ");

export const PACKAGE_FIELD_INPUT_CLASS = `h-9 ${PACKAGE_INPUT_BASE}`;
export const PACKAGE_COMPACT_INPUT_CLASS = `h-8 ${PACKAGE_INPUT_BASE}`;
export const PACKAGE_SELECT_FIELD_CLASS = [
  "h-9 w-full rounded-lg border border-input",
  "bg-background px-2.5 text-xs",
].join(" ");

export const PACKAGE_DANGER_CALLOUT_CLASS = [
  "rounded-xl border border-(--app-status-danger-border)",
  "bg-(--app-status-danger-surface) px-3 py-2 text-xs",
  "text-(--app-status-danger-text) [overflow-wrap:anywhere]",
].join(" ");

export const PACKAGE_TAG_PILL_CLASS = [
  "rounded bg-muted px-1.5 py-0.5 text-[10px]",
  "font-medium text-muted-foreground",
].join(" ");

export const PACKAGE_ANOTHER_ME_BADGE_CLASS = [
  "rounded-md border border-primary/25 bg-primary/10",
  "px-1.5 py-0.5 text-[10px] font-medium text-primary",
].join(" ");

/**
 * Refreshes every TanStack Query slice affected by an Agent or full-machine
 * migration import so newly created/merged Agents and workspace preferences
 * surface immediately across the sidebar and settings without a manual reload.
 */
export async function invalidatePostImportCaches(
  queryClient: QueryClient,
  tenantId: string,
): Promise<void> {
  await Promise.all([
    queryClient.invalidateQueries({ queryKey: tenantRoomsQueryKey(tenantId) }),
    queryClient.invalidateQueries({ queryKey: tenantAgentsQueryKey(tenantId) }),
    queryClient.invalidateQueries({ queryKey: tenantActorsQueryKey(tenantId) }),
    queryClient.invalidateQueries({
      queryKey: tenantAgentAvailabilityQueryKey(tenantId),
    }),
    queryClient.invalidateQueries({
      queryKey: tenantRoutinesQueryKey(tenantId),
    }),
    queryClient.invalidateQueries({ queryKey: teamHubIdentityQueryKey }),
    queryClient.invalidateQueries({
      queryKey: accountProfileQueryKey(tenantId),
    }),
    queryClient.invalidateQueries({
      queryKey: personalProfileQueryKey(tenantId),
    }),
    queryClient.invalidateQueries({
      queryKey: personalProfileGenerationsQueryKey(tenantId),
    }),
    queryClient.invalidateQueries({ queryKey: myRulesQueryKey(tenantId) }),
    queryClient.invalidateQueries({
      queryKey: voiceSettingsQueryKey(tenantId),
    }),
    queryClient.invalidateQueries({
      queryKey: systemModelRoutesQueryKey(tenantId),
    }),
    queryClient.invalidateQueries({
      queryKey: privacyRouterQueryKey(tenantId),
    }),
  ]);
}
