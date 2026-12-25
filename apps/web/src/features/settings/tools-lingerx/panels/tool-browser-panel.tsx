import "@/app/library-surface.css";
import {
  Globe02Icon,
  RefreshIcon,
  ShieldCheckIcon,
} from "@hugeicons/core-free-icons";
import type { components } from "@linger/wire-contracts/teamhub-public/types";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useMemo, useRef, useState } from "react";
import { Link, useParams, useSearchParams } from "react-router";

import { Button, buttonClassName } from "@/components/ui/button";
import { ConfirmDialog } from "@/components/ui/confirm-dialog";
import { Icon } from "@/components/ui/icon";
import { ComputerBrowserConnection } from "@/features/local-computer/browser-connection/computer-browser-connection";
import { ComputerPicker } from "@/features/local-models/computer-picker";
import { requireRoomRouteParam } from "@/features/rooms/room-route-params";
import {
  SettingRow,
  SettingsCard,
  SettingsSection,
  SettingsStatusBadge,
} from "@/features/settings/settings-ui";
import { useActiveComputer } from "@/features/settings/use-active-computer";
import { teamHubData, teamHubDone } from "@/features/teamhub/teamhub-api";
import { useTeamHubRuntime } from "@/features/teamhub/teamhub-runtime";
import { commonMessages } from "@/i18n/common.messages";
import { useT } from "@/i18n/use-translation";
import { uxA11yW1Messages as a11y } from "@/i18n/ux-a11y-w1.messages";

import { settingsToolsMessages as tm } from "../settings-tools.messages";
import { ToolPanelShell } from "./tool-panel-shell";

type WebSiteAuthorization = components["schemas"]["WebSiteAuthorization"];

export const webSiteAuthorizationsQueryKey = [
  "teamhub",
  "web-search",
  "site-authorizations",
] as const;

export function ToolBrowserPanel() {
  const t = useT();
  const { client } = useTeamHubRuntime();
  const queryClient = useQueryClient();
  const tenantId = requireRoomRouteParam(useParams().tenantId, "Tenant");
  const [searchParams, setSearchParams] = useSearchParams();
  const [pendingRevoke, setPendingRevoke] =
    useState<WebSiteAuthorization | null>(null);
  const revokeInFlightRef = useRef(false);

  const queryComputerId = searchParams.get("computer")?.trim() || undefined;
  const activeComputer = useActiveComputer({
    queryComputerId,
    onSelectQueryComputer: (nextId) => {
      setSearchParams(
        (prev) => {
          const next = new URLSearchParams(prev);
          next.set("computer", nextId);
          return next;
        },
        { replace: true },
      );
    },
  });

  const computer = activeComputer.selectedComputer;
  const computerId = activeComputer.computerId;
  const computersHref = `/t/${encodeURIComponent(tenantId)}/settings/computers`;

  const siteAuthsQuery = useQuery({
    queryKey: webSiteAuthorizationsQueryKey,
    queryFn: () =>
      teamHubData(client.api.GET("/v0/web-search/site-authorizations")),
    retry: false,
  });

  const revokeMutation = useMutation({
    mutationFn: (grantId: string) =>
      teamHubDone(
        client.api.DELETE("/v0/web-search/site-authorizations/{grantId}", {
          params: { path: { grantId } },
        }),
      ),
    onSuccess: async () => {
      setPendingRevoke(null);
      await queryClient.invalidateQueries({
        queryKey: webSiteAuthorizationsQueryKey,
      });
    },
    onSettled: () => {
      revokeInFlightRef.current = false;
    },
  });

  const grants = useMemo<readonly WebSiteAuthorization[]>(() => {
    const raw = siteAuthsQuery.data?.items;
    return Array.isArray(raw)
      ? raw.filter((item): item is WebSiteAuthorization =>
          Boolean(item && typeof item === "object" && item.id),
        )
      : [];
  }, [siteAuthsQuery.data?.items]);

  return (
    <ToolPanelShell
      actions={
        activeComputer.pickerOptions.length > 0 && computerId ? (
          <ComputerPicker
            onSelect={activeComputer.selectComputer}
            options={activeComputer.pickerOptions}
            value={computerId}
          />
        ) : null
      }
      description={t(tm.toolBrowserDescription)}
      testId="tool-panel-browser"
      title={t(tm.toolBrowser)}
    >
      <SettingsSection
        description={t(tm.browserConnectionSectionDescription)}
        title={t(tm.browserConnectionSectionTitle)}
      >
        {activeComputer.isLoading ? (
          <SettingsCard divided={false}>
            <p
              className="px-4 py-5 text-sm text-muted-foreground"
              role="status"
            >
              {t(tm.computerUseComputersLoading)}
            </p>
          </SettingsCard>
        ) : activeComputer.isError ? (
          <SettingsCard divided={false}>
            <div
              className="flex flex-wrap items-center justify-between gap-3 px-4 py-4"
              role="alert"
            >
              <p className="text-sm text-app-danger">
                {t(tm.computerUseComputersLoadFailed)}
              </p>
              <Button
                onClick={() => activeComputer.refetch()}
                size="compact"
                tone="secondary"
                type="button"
              >
                <Icon icon={RefreshIcon} size={14} />
                {t(commonMessages.retry)}
              </Button>
            </div>
          </SettingsCard>
        ) : computer ? (
          <SettingsCard divided={false}>
            <ComputerBrowserConnection
              computerId={computer.computer_id}
              online={computer.status === "online"}
              tenantId={tenantId}
            />
          </SettingsCard>
        ) : (
          <SettingsCard divided={false}>
            <div className="flex flex-wrap items-center justify-between gap-3 px-4 py-5">
              <p className="text-sm text-muted-foreground">
                {t(tm.noComputersConnected)}
              </p>
              <Link
                className={buttonClassName({
                  size: "compact",
                  tone: "secondary",
                })}
                to={computersHref}
              >
                {t(tm.goToComputers)}
              </Link>
            </div>
          </SettingsCard>
        )}
      </SettingsSection>

      <SettingsSection
        description={t(tm.browserSiteAuthSectionDescription)}
        title={t(tm.browserSiteAuthSectionTitle)}
      >
        {siteAuthsQuery.isPending ? (
          <SettingsCard divided={false}>
            <p
              className="px-4 py-5 text-sm text-muted-foreground"
              role="status"
            >
              {t(tm.browserSiteAuthLoading)}
            </p>
          </SettingsCard>
        ) : siteAuthsQuery.isError ? (
          <SettingsCard divided={false}>
            <div
              className="flex flex-wrap items-center justify-between gap-3 px-4 py-4"
              role="alert"
            >
              <p className="text-sm text-app-danger">
                {t(tm.browserSiteAuthLoadFailed)}
              </p>
              <Button
                onClick={() => void siteAuthsQuery.refetch()}
                size="compact"
                tone="secondary"
                type="button"
              >
                <Icon icon={RefreshIcon} size={14} />
                {t(commonMessages.retry)}
              </Button>
            </div>
          </SettingsCard>
        ) : grants.length === 0 ? (
          <SettingsCard divided={false}>
            <div className="flex flex-col gap-1 px-4 py-5">
              <p className="text-sm font-medium text-foreground">
                {t(tm.browserSiteAuthEmpty)}
              </p>
              <p className="text-xs text-muted-foreground">
                {t(tm.browserSiteAuthEmptyHint)}
              </p>
            </div>
          </SettingsCard>
        ) : (
          <SettingsCard>
            {grants.map((grant) => (
              <SettingRow
                data-testid={`browser-site-auth-row-${grant.id}`}
                description={t(tm.browserSiteAuthForAgent, {
                  agent: grant.agent_display_name,
                })}
                key={grant.id}
                label={
                  <span className="flex flex-wrap items-center gap-2">
                    <span className="font-mono text-[13px]">
                      {grant.site_domain}
                    </span>
                    <SettingsStatusBadge>
                      <Icon icon={ShieldCheckIcon} size={12} />
                      {grant.scope === "always"
                        ? t(tm.browserSiteAuthScopeAlways)
                        : t(tm.browserSiteAuthScopeOnce)}
                    </SettingsStatusBadge>
                  </span>
                }
                leading={
                  <span className="flex size-8 items-center justify-center rounded-lg bg-muted/65 text-foreground/80">
                    <Icon icon={Globe02Icon} size={15} />
                  </span>
                }
              >
                <Button
                  aria-label={t(a11y.revokeSiteAuthorization, {
                    agent: grant.agent_display_name,
                    domain: grant.site_domain,
                  })}
                  data-testid={`browser-site-auth-revoke-${grant.id}`}
                  data-voice-risk="confirm"
                  disabled={revokeMutation.isPending}
                  onClick={() => {
                    revokeMutation.reset();
                    setPendingRevoke(grant);
                  }}
                  size="compact"
                  tone="ghost"
                  type="button"
                >
                  {t(tm.browserSiteAuthRevoke)}
                </Button>
              </SettingRow>
            ))}
          </SettingsCard>
        )}
      </SettingsSection>

      {pendingRevoke ? (
        <ConfirmDialog
          confirmLabel={
            revokeMutation.isPending
              ? t(tm.browserSiteAuthRevoking)
              : t(tm.browserSiteAuthRevoke)
          }
          confirmTone="danger"
          description={t(tm.browserSiteAuthRevokeDescription, {
            agent: pendingRevoke.agent_display_name,
            domain: pendingRevoke.site_domain,
          })}
          error={
            revokeMutation.isError ? t(tm.browserSiteAuthRevokeFailed) : null
          }
          onCancel={() => {
            if (!revokeMutation.isPending) {
              revokeMutation.reset();
              setPendingRevoke(null);
            }
          }}
          onConfirm={() => {
            if (revokeInFlightRef.current || revokeMutation.isPending) return;
            revokeInFlightRef.current = true;
            revokeMutation.mutate(pendingRevoke.id);
          }}
          pending={revokeMutation.isPending}
          title={t(tm.browserSiteAuthRevokeTitle, {
            domain: pendingRevoke.site_domain,
          })}
        />
      ) : null}
    </ToolPanelShell>
  );
}
