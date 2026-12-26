import { PencilEdit01Icon, SparklesIcon } from "@hugeicons/core-free-icons";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { lazy, Suspense, useRef, useState } from "react";

import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { StatusPill } from "@/components/ui/status-pill";
import { listHelperKnowledgeSources } from "@/features/local-vaults/api";
import {
  AGENT_INFO_CARD_SURFACE_CLASS,
  AGENT_INFO_SECTION_INSET_CLASS,
} from "@/features/rooms/task-sidebar/right-sidebar-layout";
import { useTeamHubRuntime } from "@/features/teamhub/teamhub-runtime";
import { useT } from "@/i18n/use-translation";
import { uxResilienceSecurityMessages as uxr } from "@/i18n/ux-resilience-security.messages";

import {
  findMountedStyleProfileSource,
  helperStyleSourcesQueryKey,
  mountStyleProfileToHelper,
  personalStyleProfileQueryOptions,
  unmountStyleProfileFromHelper,
} from "./style-profile-api";
import { styleProfileMessages as m } from "./style-profile.messages";

const StyleProfileStudioDialog = lazy(() =>
  import("./style-profile-studio-dialog").then((mod) => ({
    default: mod.StyleProfileStudioDialog,
  })),
);

/**
 * Helper Settings section allowing users to mount/unmount their local
 * `style-profile.md` onto any writing/reply Helper or open the style studio.
 */
export function HelperStyleProfileSection({
  agentActorId,
  canEdit,
  tenantId,
}: {
  readonly tenantId: string;
  readonly agentActorId: string;
  readonly canEdit: boolean;
}) {
  const { client } = useTeamHubRuntime();
  const queryClient = useQueryClient();
  const t = useT();
  const [studioOpen, setStudioOpen] = useState(false);
  const mountInFlightRef = useRef(false);

  const styleQuery = useQuery({
    ...personalStyleProfileQueryOptions(client, tenantId),
    enabled: Boolean(tenantId),
    retry: false,
  });

  const sourcesQuery = useQuery({
    queryFn: ({ signal }) =>
      listHelperKnowledgeSources({
        agentId: agentActorId,
        client: client.api,
        signal,
        tenantId,
      }),
    queryKey: helperStyleSourcesQueryKey(tenantId, agentActorId),
    enabled: Boolean(tenantId && agentActorId),
    retry: false,
    staleTime: 15_000,
  });

  const profileMarkdown =
    typeof styleQuery.data?.markdown === "string"
      ? styleQuery.data.markdown
      : "";
  const hasProfile = Boolean(styleQuery.data?.exists && profileMarkdown.trim());
  const mountedSource = findMountedStyleProfileSource(sourcesQuery.data ?? []);

  const mountMutation = useMutation({
    mutationFn: async (action: "mount" | "unmount") => {
      if (action === "unmount" && mountedSource) {
        await unmountStyleProfileFromHelper(client, queryClient, {
          agentId: agentActorId,
          sourceId: mountedSource.id,
          tenantId,
        });
        return;
      }
      if (profileMarkdown.trim()) {
        await mountStyleProfileToHelper(client, queryClient, {
          agentId: agentActorId,
          markdown: profileMarkdown,
          tenantId,
        });
      }
    },
    onSettled: () => {
      mountInFlightRef.current = false;
    },
  });

  function handleToggleMount() {
    if (mountInFlightRef.current || mountMutation.isPending) return;
    mountInFlightRef.current = true;
    mountMutation.mutate(mountedSource ? "unmount" : "mount");
  }

  return (
    <section
      aria-label={t(m.helperSectionTitle)}
      className={AGENT_INFO_SECTION_INSET_CLASS}
      data-testid="helper-style-profile-section"
    >
      <div className={`space-y-2.5 px-4 py-3 ${AGENT_INFO_CARD_SURFACE_CLASS}`}>
        <div className="flex items-start justify-between gap-2">
          <div className="min-w-0 flex-1">
            <div className="flex flex-wrap items-center gap-1.5">
              <span className="text-xs font-medium text-app-ink">
                {t(m.helperSectionTitle)}
              </span>
              <StatusPill tone={mountedSource ? "success" : "neutral"}>
                {t(
                  mountedSource
                    ? m.helperMountedBadge
                    : m.helperNotMountedBadge,
                )}
              </StatusPill>
            </div>
            <p className="mt-0.5 text-xs leading-5 text-app-muted">
              {hasProfile ? t(m.helperSectionHint) : t(m.helperNoProfileHint)}
            </p>
          </div>
        </div>

        {canEdit ? (
          <div className="flex flex-wrap items-center gap-2">
            {hasProfile ? (
              <Button
                data-testid="helper-style-toggle-button"
                loading={mountMutation.isPending}
                onClick={handleToggleMount}
                size="compact"
                tone={mountedSource ? "ghost" : "secondary"}
                type="button"
              >
                {t(mountedSource ? m.helperUnmountAction : m.helperMountAction)}
              </Button>
            ) : null}
            <Button
              data-testid="helper-open-style-studio-button"
              onClick={() => setStudioOpen(true)}
              size="compact"
              tone="ghost"
              type="button"
            >
              <Icon
                icon={hasProfile ? PencilEdit01Icon : SparklesIcon}
                size={13}
              />
              <span>
                {t(hasProfile ? m.editAction : m.helperLearnFirstAction)}
              </span>
            </Button>
          </div>
        ) : null}

        {styleQuery.isError || sourcesQuery.isError ? (
          <div
            className="flex flex-wrap items-center justify-between gap-2 text-2xs text-app-danger"
            data-testid="helper-style-profile-load-error"
            role="alert"
          >
            <span>{t(uxr.styleProfileLoadFailed)}</span>
            <Button
              onClick={() => {
                if (styleQuery.isError) void styleQuery.refetch();
                if (sourcesQuery.isError) void sourcesQuery.refetch();
              }}
              size="compact"
              tone="ghost"
              type="button"
            >
              {t(uxr.retryAction)}
            </Button>
          </div>
        ) : null}

        {mountMutation.error ? (
          <p className="text-2xs text-app-danger" role="alert">
            {t(m.helperActionFailed)}
          </p>
        ) : null}
      </div>

      {studioOpen ? (
        <Suspense fallback={null}>
          <StyleProfileStudioDialog
            focusAgentId={agentActorId}
            onClose={() => setStudioOpen(false)}
            tenantId={tenantId}
          />
        </Suspense>
      ) : null}
    </section>
  );
}
