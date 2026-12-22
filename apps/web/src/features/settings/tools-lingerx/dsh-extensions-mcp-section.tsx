import {
  Alert02Icon,
  ArrowRight01Icon,
  PlugSocketIcon,
  RefreshIcon,
} from "@hugeicons/core-free-icons";
import type { components } from "@linger/wire-contracts/teamhub-public/types";
import { useQuery } from "@tanstack/react-query";
import { useMemo } from "react";
import { Link } from "react-router";

import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import {
  SettingRow,
  SettingsCard,
  SettingsSection,
  SettingsStatusBadge,
} from "@/features/settings/settings-ui";
import { useActiveComputer } from "@/features/settings/use-active-computer";
import { useTeamHubRuntime } from "@/features/teamhub/teamhub-runtime";
import { useTranslation } from "@/i18n/use-translation";

import { dshExtensionsMessages as dm } from "./dsh-extensions.messages";
import {
  isValidOnlineDshExtensionsView,
  localDshExtensionsQueryOptions,
  pickLocalizedExtensionText,
  type LocalDshExtensionMcpServer,
} from "./dsh-extensions-queries";
import { normalizeMcpEndpointForDeduplication } from "./mcp-safety";

type AgentMcpServer = components["schemas"]["AgentMcpServer"];

function normalizeEndpoint(raw?: string): string {
  return normalizeMcpEndpointForDeduplication(raw);
}

/**
 * Read-only DeepSeek extension MCP summary embedded inside
 * `Settings -> Extensions -> MCP`. Displays a `DeepSeek` source badge and
 * surfaces a gentle deduplication hint whenever an extension-provided MCP
 * shares a name or normalized endpoint with an existing LingerX MCP server.
 */
export function DshExtensionsMcpSection({
  sharedServers,
  tenantId,
}: {
  readonly sharedServers: readonly AgentMcpServer[];
  readonly tenantId: string;
}) {
  const { language, t } = useTranslation();
  const { client } = useTeamHubRuntime();
  const activeComputer = useActiveComputer();
  const computer = activeComputer.selectedComputer;
  const computerId = activeComputer.computerId;
  const isOnline = computer?.status === "online";
  const hasDsh = Boolean(
    computer?.runtimes.some(
      (rt) => rt.type === "dsh" && rt.status !== "not_installed",
    ),
  );

  const query = useQuery({
    ...localDshExtensionsQueryOptions(client.api, tenantId, computerId ?? ""),
    enabled: Boolean(tenantId && computerId && isOnline && hasDsh),
  });

  const existingNames = useMemo(() => {
    const set = new Set<string>();
    for (const srv of sharedServers) {
      const normalized = srv.name.trim().toLowerCase();
      if (normalized) set.add(normalized);
    }
    return set;
  }, [sharedServers]);

  const existingEndpoints = useMemo(() => {
    const set = new Set<string>();
    for (const srv of sharedServers) {
      const normalized = normalizeEndpoint(srv.url);
      if (normalized) set.add(normalized);
    }
    return set;
  }, [sharedServers]);

  const isInvalidOnlineSnapshot =
    !query.isPending &&
    !query.isError &&
    query.data !== undefined &&
    query.data.online !== false &&
    !isValidOnlineDshExtensionsView(query.data);

  const dshMcpServers = useMemo<readonly LocalDshExtensionMcpServer[]>(() => {
    const list = query.data?.mcp_servers;
    return Array.isArray(list) ? list : [];
  }, [query.data?.mcp_servers]);

  if (!computer || !hasDsh || !isOnline) {
    return null;
  }
  if (query.data?.unsupported || query.data?.dsh_installed === false) {
    return null;
  }
  if (
    !query.isError &&
    !isInvalidOnlineSnapshot &&
    !query.isPending &&
    dshMcpServers.length === 0
  ) {
    return null;
  }

  const manageHref = `/t/${encodeURIComponent(tenantId)}/settings/tools/deepseek-extensions?computer=${encodeURIComponent(computer.computer_id)}`;

  return (
    <div data-testid="dsh-extensions-mcp-section">
      <SettingsSection
        actions={
          <Link
            className="inline-flex items-center gap-1 rounded-lg px-2.5 py-1 text-xs font-medium text-muted-foreground transition-colors hover:bg-muted/70 hover:text-foreground"
            to={manageHref}
          >
            <span>{t(dm.mcpManageLink)}</span>
            <Icon icon={ArrowRight01Icon} size={13} />
          </Link>
        }
        description={t(dm.mcpSectionDescription, {
          computer: computer.display_name,
        })}
        title={t(dm.mcpSectionTitle)}
      >
        {query.isPending ? (
          <SettingsCard divided={false}>
            <div
              className="px-4 py-4 text-sm text-muted-foreground"
              role="status"
            >
              {t(dm.loadingText)}
            </div>
          </SettingsCard>
        ) : query.isError || isInvalidOnlineSnapshot ? (
          <SettingsCard divided={false}>
            <div
              className="flex flex-wrap items-center justify-between gap-3 px-4 py-3.5"
              role="alert"
            >
              <p className="text-sm text-app-danger">{t(dm.mcpLoadError)}</p>
              <Button
                onClick={() => void query.refetch()}
                size="compact"
                tone="secondary"
                type="button"
              >
                <Icon icon={RefreshIcon} size={14} />
                {t(dm.retryAction)}
              </Button>
            </div>
          </SettingsCard>
        ) : (
          <SettingsCard>
            {dshMcpServers.map((srv) => {
              const nameMatch = existingNames.has(
                srv.name.trim().toLowerCase(),
              );
              const endpointNorm = normalizeEndpoint(srv.endpoint);
              const endpointMatch =
                Boolean(endpointNorm) && existingEndpoints.has(endpointNorm);
              const isDuplicate = nameMatch || endpointMatch;
              const extTitle = pickLocalizedExtensionText(
                language,
                srv.source_extension_title || srv.source_extension,
                srv.source_extension_title_zh,
              );

              return (
                <SettingRow
                  description={
                    srv.endpoint ? (
                      <span className="block truncate font-mono text-xs text-muted-foreground">
                        {srv.endpoint}
                      </span>
                    ) : undefined
                  }
                  footer={
                    isDuplicate ? (
                      <div
                        className="mt-2 flex items-start gap-1.5 rounded-lg bg-(--app-status-warning-surface) px-2.5 py-1.5 text-xs text-app-warning"
                        data-testid={`dsh-mcp-duplicate-${srv.name}`}
                      >
                        <Icon
                          className="mt-0.5 shrink-0"
                          icon={Alert02Icon}
                          size={13}
                        />
                        <span className="min-w-0 break-words">
                          {t(dm.mcpDuplicateHint)}
                        </span>
                      </div>
                    ) : undefined
                  }
                  key={`${srv.source_extension}:${srv.name}`}
                  label={
                    <span className="inline-flex flex-wrap items-center gap-1.5">
                      <span className="font-medium text-foreground">
                        {srv.name}
                      </span>
                      <span className="inline-flex h-5 shrink-0 items-center rounded-full bg-(--app-status-info-surface,var(--muted)) px-2 text-[11px] font-medium text-app-info">
                        {t(dm.mcpBadgeDeepSeek)}
                      </span>
                      <SettingsStatusBadge tone="neutral">
                        {t(dm.mcpBadgeFromExtension, { extension: extTitle })}
                      </SettingsStatusBadge>
                      {isDuplicate ? (
                        <SettingsStatusBadge tone="warning">
                          {t(dm.mcpDuplicateBadge)}
                        </SettingsStatusBadge>
                      ) : null}
                    </span>
                  }
                  leading={
                    <span className="flex size-8 items-center justify-center rounded-lg bg-muted/65 text-foreground/80">
                      <Icon icon={PlugSocketIcon} size={15} />
                    </span>
                  }
                >
                  <span
                    className={
                      srv.enabled
                        ? "inline-flex h-6 shrink-0 items-center rounded-full bg-(--app-status-success-surface) px-2.5 text-xs font-medium text-app-success"
                        : "inline-flex h-6 shrink-0 items-center rounded-full bg-muted px-2.5 text-xs font-medium text-muted-foreground"
                    }
                  >
                    {srv.enabled ? t(dm.statusEnabled) : t(dm.statusDisabled)}
                  </span>
                </SettingRow>
              );
            })}
          </SettingsCard>
        )}
      </SettingsSection>
    </div>
  );
}
