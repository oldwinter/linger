import {
  Clock01Icon,
  Globe02Icon,
  Moon02Icon,
  RefreshIcon,
  Shield01Icon,
  Sun03Icon,
} from "@hugeicons/core-free-icons";
import { useQuery } from "@tanstack/react-query";
import { useState } from "react";
import { useParams } from "react-router";

import { setThemePreference, useTheme } from "@/app/theme";
import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { Spinner } from "@/components/ui/spinner";
import { useTeamHubRuntime } from "@/features/teamhub/teamhub-runtime";
import { commonMessages } from "@/i18n/common.messages";
import { formatLocale } from "@/i18n/language";
import { useTranslation } from "@/i18n/use-translation";
import { cn } from "@/lib/cn";
import { formatDateTime } from "@/lib/date-format";

import { LivePanelSpecView, templateIconForKind } from "./live-panel-card";
import {
  readSharedLivePanel,
  type ReadSharedLivePanelResponse,
} from "./live-panels-api";
import { livePanelsMessages as m } from "./live-panels.messages";

const PANEL_SHARE_TOKEN_PATTERN = /^panel_share_[A-Za-z0-9_-]{24,}$/u;

/**
 * Unauthenticated & team-aware Public Garden Live Panel page (`/s/panel/:token`).
 * Renders strictly declarative read-only snapshots by default with zero exposed
 * private credentials; signed-in members of the owning Space may switch between
 * "Keep snapshot" and "Allow live refresh" when permitted by the owner.
 */
export function SharedLivePanelPage() {
  const params = useParams();
  const token = (params.token ?? "").trim();
  return <SharedLivePanelSurface key={token} token={token} />;
}

function SharedLivePanelSurface({ token }: { readonly token: string }) {
  const { language, t } = useTranslation();
  const locale = formatLocale(language);
  const { client } = useTeamHubRuntime();
  const theme = useTheme();
  const validToken = PANEL_SHARE_TOKEN_PATTERN.test(token);

  const [mode, setMode] = useState<"snapshot" | "live">("snapshot");

  const shareQuery = useQuery<ReadSharedLivePanelResponse>({
    enabled: validToken,
    gcTime: 0,
    queryKey: ["shared-live-panel", token, mode],
    queryFn: ({ signal }) => readSharedLivePanel(client, token, mode, signal),
    retry: false,
    staleTime: 0,
    refetchInterval: mode === "live" ? 15_000 : false,
  });

  const data = shareQuery.data;
  const isLiveMode = data?.mode === "live";
  const isDark = theme.resolved === "dark";

  return (
    <div className="min-h-dvh bg-app-surface text-app-body">
      <div
        aria-label={t(isLiveMode ? m.sharedBadgeLive : m.sharedBadgeSnapshot)}
        className="border-b border-app-border bg-app-surface-soft px-4 py-2.5 sm:px-6"
        role="region"
      >
        <div className="mx-auto flex max-w-4xl flex-wrap items-center justify-between gap-2 text-xs">
          <div className="flex flex-wrap items-center gap-2">
            <span
              className="inline-flex items-center gap-1.5 rounded-full border border-app-border bg-app-surface px-2.5 py-0.5 font-medium text-app-ink"
              data-testid="shared-live-panel-mode-badge"
            >
              <Icon icon={isLiveMode ? Globe02Icon : Shield01Icon} size={13} />
              <span>
                {t(isLiveMode ? m.sharedBadgeLive : m.sharedBadgeSnapshot)}
              </span>
            </span>
            <span className="text-app-muted">
              {t(isLiveMode ? m.sharedHintLive : m.sharedHintSnapshot)}
            </span>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            {data?.can_live_refresh ? (
              <div
                className="inline-flex items-center rounded-lg border border-app-border bg-app-surface p-0.5"
                data-testid="shared-live-panel-mode-switch"
                role="group"
              >
                <button
                  aria-pressed={mode === "snapshot"}
                  className={cn(
                    "rounded-md px-2.5 py-1 text-xs font-medium transition-colors",
                    mode === "snapshot"
                      ? "bg-primary/15 text-primary"
                      : "text-app-muted hover:text-app-ink",
                  )}
                  onClick={() => setMode("snapshot")}
                  type="button"
                >
                  {t(m.sharedModeSnapshot)}
                </button>
                <button
                  aria-pressed={mode === "live"}
                  className={cn(
                    "rounded-md px-2.5 py-1 text-xs font-medium transition-colors",
                    mode === "live"
                      ? "bg-primary/15 text-primary"
                      : "text-app-muted hover:text-app-ink",
                  )}
                  onClick={() => setMode("live")}
                  type="button"
                >
                  {t(m.sharedModeLive)}
                </button>
              </div>
            ) : null}

            {data?.can_live_refresh && mode === "live" ? (
              <Button
                disabled={shareQuery.isFetching}
                onClick={() => void shareQuery.refetch()}
                size="compact"
                tone="secondary"
                type="button"
              >
                <Icon icon={RefreshIcon} size={13} />
                <span>{t(m.sharedRefreshLive)}</span>
              </Button>
            ) : null}

            <Button
              aria-label={isDark ? t(m.sharedThemeLight) : t(m.sharedThemeDark)}
              onClick={() => setThemePreference(isDark ? "light" : "dark")}
              size="compact"
              tone="ghost"
              type="button"
            >
              <Icon icon={isDark ? Sun03Icon : Moon02Icon} size={14} />
              <span className="hidden sm:inline">
                {isDark ? t(m.sharedThemeLight) : t(m.sharedThemeDark)}
              </span>
            </Button>
          </div>
        </div>
      </div>

      {!validToken || (shareQuery.isError && !data) ? (
        <main className="mx-auto max-w-xl px-6 py-16 text-center">
          <h1 className="text-lg font-semibold text-app-ink">
            {t(m.sharedUnavailableTitle)}
          </h1>
          <p className="mt-2 text-sm text-app-muted" role="alert">
            {t(m.sharedUnavailableBody)}
          </p>
          {validToken && shareQuery.isError ? (
            <div className="mt-5 flex justify-center">
              <Button
                loading={shareQuery.isFetching}
                onClick={() => void shareQuery.refetch()}
                size="compact"
                tone="secondary"
                type="button"
              >
                {t(commonMessages.retry)}
              </Button>
            </div>
          ) : null}
        </main>
      ) : shareQuery.isPending && !data ? (
        <main className="mx-auto flex max-w-lg items-center justify-center gap-2.5 px-6 py-16 text-sm text-app-muted">
          <Spinner size={16} />
          <span role="status">{t(m.sharedLoading)}</span>
        </main>
      ) : data ? (
        <main className="mx-auto max-w-4xl px-4 py-6 sm:px-6">
          <header className="mb-6 border-b border-app-border pb-4">
            <div className="flex items-start gap-3">
              <span className="mt-0.5 grid size-10 shrink-0 place-items-center rounded-xl bg-primary/10 text-primary">
                <Icon
                  icon={templateIconForKind(data.template_kind)}
                  size={20}
                />
              </span>
              <div className="min-w-0 flex-1">
                <h1 className="text-2xl font-semibold tracking-tight text-app-ink">
                  {data.title}
                </h1>
                {data.description ? (
                  <p className="mt-1 text-sm text-app-muted">
                    {data.description}
                  </p>
                ) : null}
                <div className="mt-2 flex flex-wrap items-center gap-3 text-xs text-app-muted">
                  <span className="inline-flex items-center gap-1 tabular-nums">
                    <Icon icon={Clock01Icon} size={12} />
                    {t(m.sharedPublishedAt, {
                      time: formatDateTime(
                        data.published_at,
                        undefined,
                        locale,
                      ),
                    })}
                  </span>
                  {data.last_refreshed_at ? (
                    <span className="inline-flex items-center gap-1 tabular-nums">
                      {t(m.sharedLastRefreshed, {
                        time: formatDateTime(
                          data.last_refreshed_at,
                          undefined,
                          locale,
                        ),
                      })}
                    </span>
                  ) : null}
                </div>
              </div>
            </div>
          </header>

          <div className="rounded-2xl border border-app-border bg-card p-5 shadow-xs">
            <LivePanelSpecView spec={data.spec} />
          </div>
        </main>
      ) : null}
    </div>
  );
}
