import { SparklesIcon } from "@hugeicons/core-free-icons";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { lazy, Suspense, useRef, useState } from "react";

import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { useT } from "@/i18n/use-translation";

import { CrewDataScopeNotice } from "./crew-data-scope-notice";
import { crewProactiveMessages as em } from "./crew-proactive.messages";
import { CREW_JADE_TEXT_STYLE } from "./crew-styles";
import type { CrewOverview } from "./crew-model";
import {
  crewOverviewQueryKey,
  crewOverviewQueryOptions,
  useCrewAdapter,
} from "./crew-queries";
import type { CrewApiAdapter } from "./crew-transport";

const LazyCrewDialog = lazy(async () => ({
  default: (await import("./crew-organizer-dialog")).CrewOrganizerDialog,
}));

/**
 * Compact crew suggestion preference section embedded inside Settings › My Rules
 * so users who clicked "Don't suggest again" can turn proactive crew suggestions
 * back on without creating a second settings or feature-flag system.
 */
export function CrewMyRulesSection({
  accountId,
  adapter: providedAdapter,
  onOpenOrganizer,
  tenantId,
}: {
  readonly accountId: string | undefined;
  readonly adapter?: CrewApiAdapter;
  readonly onOpenOrganizer?: () => void;
  readonly tenantId: string;
}) {
  const t = useT();
  const queryClient = useQueryClient();
  const adapter = useCrewAdapter(providedAdapter);
  const [dialogOpen, setDialogOpen] = useState(false);
  const handleOpenOrganizer = () => {
    if (onOpenOrganizer) {
      onOpenOrganizer();
      return;
    }
    setDialogOpen(true);
  };
  const overviewQuery = useQuery(
    crewOverviewQueryOptions(adapter, tenantId, accountId),
  );
  const [savedNotice, setSavedNotice] = useState<"on" | "off" | null>(null);
  const submittingRef = useRef(false);

  const toggleMutation = useMutation({
    mutationFn: (proactiveEnabled: boolean) =>
      adapter.updatePreferences(tenantId, {
        ...(proactiveEnabled ? { clear_snooze: true } : {}),
        proactive_enabled: proactiveEnabled,
      }),
    onMutate: () => {
      setSavedNotice(null);
    },
    onSuccess: (preferences) => {
      queryClient.setQueryData<CrewOverview | undefined>(
        crewOverviewQueryKey(tenantId, accountId),
        (current) => (current ? { ...current, preferences } : current),
      );
      setSavedNotice(preferences?.proactive_enabled ? "on" : "off");
    },
  });

  const enabled = overviewQuery.data?.preferences?.proactive_enabled ?? true;

  async function handleToggleProactive() {
    if (
      overviewQuery.isPending ||
      toggleMutation.isPending ||
      submittingRef.current
    ) {
      return;
    }
    submittingRef.current = true;
    try {
      await toggleMutation.mutateAsync(!enabled);
    } catch {
      // Failure feedback is surfaced via toggleMutation.isError.
    } finally {
      submittingRef.current = false;
    }
  }

  return (
    <section
      aria-labelledby="my-rules-crew-suggestions"
      className="flex flex-col gap-3 rounded-2xl border border-border bg-card p-5"
      data-testid="my-rules-crew-section"
    >
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="space-y-1">
          <h2
            className="flex items-center gap-1.5 text-sm font-medium text-foreground"
            id="my-rules-crew-suggestions"
          >
            <span style={CREW_JADE_TEXT_STYLE}>
              <Icon icon={SparklesIcon} size={15} />
            </span>
            <span>{t(em.myRulesCrewHeading)}</span>
          </h2>
          <p className="text-sm text-muted-foreground">
            {t(em.myRulesCrewDescription)}
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <Button
            data-testid="my-rules-crew-toggle"
            disabled={overviewQuery.isPending || toggleMutation.isPending}
            loading={toggleMutation.isPending}
            onClick={() => void handleToggleProactive()}
            size="compact"
            tone="secondary"
          >
            {enabled ? t(em.myRulesCrewTurnOff) : t(em.myRulesCrewTurnOn)}
          </Button>
          <Button onClick={handleOpenOrganizer} size="compact" tone="ghost">
            {t(em.myRulesCrewOpenNow)}
          </Button>
        </div>
      </div>

      <p className="text-xs text-muted-foreground">
        {enabled ? t(em.myRulesCrewEnabled) : t(em.myRulesCrewDisabled)}
      </p>

      <CrewDataScopeNotice variant="proactive" />

      {savedNotice ? (
        <p
          className="text-xs font-medium"
          role="status"
          style={CREW_JADE_TEXT_STYLE}
        >
          {savedNotice === "on"
            ? t(em.myRulesCrewSavedOn)
            : t(em.myRulesCrewSavedOff)}
        </p>
      ) : null}

      {toggleMutation.isError ? (
        <p className="text-xs text-(--app-status-danger-text)" role="alert">
          {t(em.myRulesCrewSaveFailed)}
        </p>
      ) : null}

      {dialogOpen ? (
        <Suspense fallback={null}>
          <LazyCrewDialog
            accountId={accountId}
            adapter={providedAdapter}
            intent={{ entry: "manual" }}
            onClose={() => setDialogOpen(false)}
            tenantId={tenantId}
          />
        </Suspense>
      ) : null}
    </section>
  );
}
