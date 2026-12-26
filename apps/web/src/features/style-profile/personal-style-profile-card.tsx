import {
  LockIcon,
  PencilEdit01Icon,
  SparklesIcon,
} from "@hugeicons/core-free-icons";
import { useQuery } from "@tanstack/react-query";
import { lazy, Suspense, useState } from "react";

import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { StatusPill } from "@/components/ui/status-pill";
import { useTeamHubRuntime } from "@/features/teamhub/teamhub-runtime";
import { useT } from "@/i18n/use-translation";
import { uxResilienceSecurityMessages as uxr } from "@/i18n/ux-resilience-security.messages";

import { personalStyleProfileQueryOptions } from "./style-profile-api";
import { styleProfileMessages as m } from "./style-profile.messages";

const StyleProfileStudioDialog = lazy(() =>
  import("./style-profile-studio-dialog").then((mod) => ({
    default: mod.StyleProfileStudioDialog,
  })),
);

/**
 * Clean Raycast entry card for Personal Profile and Account Settings so novices
 * can learn, edit, and reuse their local `style-profile.md` with zero uploads.
 */
export function PersonalStyleProfileCard({
  tenantId,
}: {
  readonly tenantId: string;
}) {
  const { client } = useTeamHubRuntime();
  const t = useT();
  const [studioOpen, setStudioOpen] = useState(false);

  const styleQuery = useQuery({
    ...personalStyleProfileQueryOptions(client, tenantId),
    enabled: Boolean(tenantId),
    retry: false,
  });

  const hasProfile = Boolean(
    styleQuery.data?.exists && (styleQuery.data.markdown ?? "").trim(),
  );

  return (
    <section
      aria-label={t(m.cardTitle)}
      className="rounded-2xl border border-border/70 bg-card p-5 shadow-outline"
      data-testid="personal-style-profile-card"
    >
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0 flex-1 space-y-1">
          <div className="flex flex-wrap items-center gap-2">
            <h2 className="text-sm font-medium text-foreground">
              {t(m.cardTitle)}
            </h2>
            <StatusPill tone={hasProfile ? "success" : "neutral"}>
              {t(hasProfile ? m.cardStatusReady : m.cardStatusEmpty)}
            </StatusPill>
          </div>
          <p className="text-xs leading-5 text-app-muted">
            {t(m.cardDescription)}
          </p>
          <p className="inline-flex items-center gap-1 text-2xs text-app-muted">
            <Icon icon={LockIcon} size={11} />
            <span>{t(m.localOnlyBadge)}</span>
          </p>
        </div>
        <Button
          data-testid="open-style-profile-studio-button"
          onClick={() => setStudioOpen(true)}
          size="compact"
          tone="secondary"
          type="button"
        >
          <Icon icon={hasProfile ? PencilEdit01Icon : SparklesIcon} size={14} />
          <span>{t(hasProfile ? m.editAction : m.learnAction)}</span>
        </Button>
      </div>

      {styleQuery.isError ? (
        <div
          className="mt-3 flex flex-wrap items-center justify-between gap-2 rounded-lg border border-(--app-status-danger-border) bg-(--app-status-danger-surface) px-3 py-2 text-xs text-(--app-status-danger-text)"
          data-testid="personal-style-profile-error"
          role="alert"
        >
          <span>{t(uxr.styleProfileLoadFailed)}</span>
          <Button
            loading={styleQuery.isFetching}
            onClick={() => void styleQuery.refetch()}
            size="compact"
            tone="secondary"
            type="button"
          >
            {t(uxr.retryAction)}
          </Button>
        </div>
      ) : null}

      {studioOpen ? (
        <Suspense fallback={null}>
          <StyleProfileStudioDialog
            onClose={() => setStudioOpen(false)}
            tenantId={tenantId}
          />
        </Suspense>
      ) : null}
    </section>
  );
}
