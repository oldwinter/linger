import "@/app/library-surface.css";
import {
  Delete02Icon,
  InformationCircleIcon,
  PlugSocketIcon,
  PlusSignIcon,
  RefreshIcon,
  ShieldAlertIcon,
} from "@hugeicons/core-free-icons";
import type { components } from "@linger/wire-contracts/teamhub-public/types";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { type FormEvent, useId, useMemo, useRef, useState } from "react";
import { useParams, useSearchParams } from "react-router";

import { Button } from "@/components/ui/button";
import { ConfirmDialog } from "@/components/ui/confirm-dialog";
import { Icon } from "@/components/ui/icon";
import { Select, SelectItem } from "@/components/ui/select";
import { UnderlineTabs } from "@/components/ui/underline-tabs";
import { AgentMcpServersSection } from "@/features/apps/agent-mcp-servers-section";
import { enterpriseSecurityPolicyQueryOptions } from "@/features/enterprise/enterprise-discovery";
import { tenantAgentsQueryOptions } from "@/features/rooms/room-queries";
import { requireRoomRouteParam } from "@/features/rooms/room-route-params";
import {
  SettingRow,
  SettingsCard,
  SettingsPage,
  SettingsSection,
  SettingsStatusBadge,
} from "@/features/settings/settings-ui";
import { teamHubData, teamHubDone } from "@/features/teamhub/teamhub-api";
import { useTeamHubRuntime } from "@/features/teamhub/teamhub-runtime";
import type { TeamHubTenantAgent } from "@/features/teamhub/teamhub-types";
import { commonMessages } from "@/i18n/common.messages";
import { useT } from "@/i18n/use-translation";

import { settingsToolsMessages as tm } from "./settings-tools.messages";

type AgentMcpServer = components["schemas"]["AgentMcpServer"];
type AgentMcpTransport = components["schemas"]["AgentMcpTransport"];
type McpHubTab = "shared" | "agents";

const ALLOWED_STDIO_COMMANDS = [
  "npx",
  "uvx",
  "node",
  "python3",
  "python",
  "deno",
  "bun",
  "docker",
  "mcp-proxy",
] as const;

export function tenantSharedMcpServersQueryKey(tenantId: string) {
  return ["teamhub", tenantId, "shared-mcp-servers"] as const;
}

function parseMcpTab(raw: string | null): McpHubTab {
  return raw === "agents" ? "agents" : "shared";
}

function formatTransportLabel(
  transport: AgentMcpTransport,
  t: ReturnType<typeof useT>,
): string {
  switch (transport) {
    case "stdio":
      return t(tm.mcpTransportStdio);
    case "sse":
      return t(tm.mcpTransportSse);
    default:
      return t(tm.mcpTransportStreamableHttp);
  }
}

function formatServerTarget(server: AgentMcpServer): string {
  if (server.transport === "stdio") {
    const args = Array.isArray(server.args) ? server.args.join(" ") : "";
    return [server.command, args].filter(Boolean).join(" ").trim();
  }
  return server.url ?? "";
}

/**
 * Settings -> Extensions -> MCP (`/t/:tenantId/settings/mcp`).
 *
 * Unifies Workspace-shared MCP servers (`/v0/tenants/:tenantId/mcp-servers`)
 * and Per-Agent MCP servers (`<AgentMcpServersSection />`) under one clean
 * two-tab hub while surfacing Enterprise external-MCP policies.
 */
export function SettingsMcpPage() {
  const t = useT();
  const { client } = useTeamHubRuntime();
  const queryClient = useQueryClient();
  const tenantId = requireRoomRouteParam(useParams().tenantId, "Tenant");
  const [searchParams, setSearchParams] = useSearchParams();
  const formId = useId();

  const activeTab = parseMcpTab(searchParams.get("tab"));
  const requestedAgentId = searchParams.get("agent")?.trim() ?? "";

  const [showAddForm, setShowAddForm] = useState(false);
  const [name, setName] = useState("");
  const [transport, setTransport] =
    useState<AgentMcpTransport>("streamable_http");
  const [url, setUrl] = useState("");
  const [bearerToken, setBearerToken] = useState("");
  const [command, setCommand] = useState<string>("uvx");
  const [argsText, setArgsText] = useState("");
  const [validationError, setValidationError] = useState<string | null>(null);
  const [pendingDelete, setPendingDelete] = useState<AgentMcpServer | null>(
    null,
  );
  const creatingRef = useRef(false);
  const deletingRef = useRef(false);

  const sharedQueryKey = tenantSharedMcpServersQueryKey(tenantId);
  const sharedQuery = useQuery({
    queryKey: sharedQueryKey,
    queryFn: () =>
      teamHubData(
        client.api.GET("/v0/tenants/{tenantId}/mcp-servers", {
          params: { path: { tenantId } },
        }),
      ),
    retry: false,
  });

  const agentsQuery = useQuery(tenantAgentsQueryOptions(client, tenantId));

  const enterprisePolicyQuery = useQuery({
    ...enterpriseSecurityPolicyQueryOptions(client, tenantId),
    retry: false,
  });

  const sharedServers = useMemo<readonly AgentMcpServer[]>(() => {
    const list = sharedQuery.data?.servers;
    return Array.isArray(list)
      ? list.filter((item): item is AgentMcpServer =>
          Boolean(item && typeof item === "object" && item.mcp_server_id),
        )
      : [];
  }, [sharedQuery.data?.servers]);

  const activeAgents = useMemo<readonly TeamHubTenantAgent[]>(() => {
    const items = agentsQuery.data?.items;
    if (!Array.isArray(items)) return [];
    return items
      .filter((agent): agent is TeamHubTenantAgent =>
        Boolean(agent && typeof agent === "object" && agent.actor?.id),
      )
      .sort((a, b) => {
        if (a.agent_type === "anotherme" && b.agent_type !== "anotherme") {
          return -1;
        }
        if (a.agent_type !== "anotherme" && b.agent_type === "anotherme") {
          return 1;
        }
        return a.actor.display_name.localeCompare(b.actor.display_name);
      });
  }, [agentsQuery.data?.items]);

  const selectedAgentId =
    requestedAgentId &&
    activeAgents.some((agent) => agent.actor.id === requestedAgentId)
      ? requestedAgentId
      : (activeAgents[0]?.actor.id ?? "");

  const enterprisePolicy = enterprisePolicyQuery.data ?? null;
  const rawCustomRules =
    enterprisePolicy?.custom_rules &&
    typeof enterprisePolicy.custom_rules === "object"
      ? (enterprisePolicy.custom_rules as Record<string, unknown>)
      : null;
  const externalMcpDisabledByOrg =
    enterprisePolicy?.allow_external_mcp === false ||
    rawCustomRules?.mcp_policy_mode === "disabled";
  const orgAllowedMcpPatterns = useMemo(() => {
    const list = enterprisePolicy?.allowed_mcp_servers;
    return Array.isArray(list)
      ? list.filter(
          (item): item is string =>
            typeof item === "string" && item.trim().length > 0,
        )
      : [];
  }, [enterprisePolicy?.allowed_mcp_servers]);

  function updateSearch(patch: {
    readonly tab?: McpHubTab;
    readonly agent?: string;
  }) {
    const next = new URLSearchParams(searchParams);
    if (patch.tab !== undefined) {
      next.set("tab", patch.tab);
    }
    if (patch.agent !== undefined) {
      if (patch.agent) next.set("agent", patch.agent);
      else next.delete("agent");
    }
    setSearchParams(next, { replace: true });
  }

  const invalidateShared = async () => {
    await Promise.all([
      queryClient.invalidateQueries({ queryKey: sharedQueryKey }),
      queryClient.invalidateQueries({
        queryKey: ["agent-mcp-servers", tenantId],
      }),
    ]);
  };

  const createSharedMutation = useMutation({
    mutationFn: (body: components["schemas"]["AgentMcpServerCreateRequest"]) =>
      teamHubData(
        client.api.POST("/v0/tenants/{tenantId}/mcp-servers", {
          params: { path: { tenantId } },
          body,
        }),
      ),
    onSuccess: async () => {
      await invalidateShared();
      setName("");
      setUrl("");
      setBearerToken("");
      setArgsText("");
      setValidationError(null);
      setShowAddForm(false);
    },
    onSettled: () => {
      creatingRef.current = false;
    },
  });

  const deleteSharedMutation = useMutation({
    mutationFn: (mcpServerId: string) =>
      teamHubDone(
        client.api.DELETE("/v0/tenants/{tenantId}/mcp-servers/{mcpServerId}", {
          params: { path: { tenantId, mcpServerId } },
        }),
      ),
    onSuccess: async () => {
      setPendingDelete(null);
      await invalidateShared();
    },
    onSettled: () => {
      deletingRef.current = false;
    },
  });

  function handleCreateSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (creatingRef.current || createSharedMutation.isPending) return;
    const trimmedName = name.trim();
    if (!trimmedName) {
      setValidationError(t(tm.mcpNameRequired));
      return;
    }

    if (transport === "stdio") {
      const trimmedCmd = command.trim();
      if (!trimmedCmd) {
        setValidationError(t(tm.mcpCommandRequired));
        return;
      }
      const args = argsText
        .trim()
        .split(/\s+/u)
        .filter((part) => part.length > 0);
      setValidationError(null);
      creatingRef.current = true;
      createSharedMutation.mutate({
        name: trimmedName,
        transport: "stdio",
        command: trimmedCmd,
        args,
        enabled: true,
      });
      return;
    }

    const trimmedUrl = url.trim();
    if (!trimmedUrl) {
      setValidationError(t(tm.mcpUrlRequired));
      return;
    }
    const headers: Record<string, string> = {};
    if (bearerToken.trim()) {
      headers.Authorization = bearerToken.trim().startsWith("Bearer ")
        ? bearerToken.trim()
        : `Bearer ${bearerToken.trim()}`;
    }
    setValidationError(null);
    creatingRef.current = true;
    createSharedMutation.mutate({
      name: trimmedName,
      transport,
      url: trimmedUrl,
      ...(Object.keys(headers).length > 0 ? { headers } : {}),
      enabled: true,
    });
  }

  const tabs = useMemo(
    () =>
      [
        { id: "shared", label: t(tm.mcpTabShared) },
        { id: "agents", label: t(tm.mcpTabByAgent) },
      ] as const,
    [t],
  );

  const mutationError =
    validationError ??
    createSharedMutation.error?.message ??
    (pendingDelete ? null : deleteSharedMutation.error?.message) ??
    null;

  return (
    <SettingsPage
      actions={
        activeTab === "shared" && !externalMcpDisabledByOrg ? (
          <Button
            data-testid="mcp-add-shared-btn"
            onClick={() => {
              setValidationError(null);
              setShowAddForm((open) => !open);
            }}
            size="compact"
            tone={showAddForm ? "secondary" : "primary"}
            type="button"
          >
            {showAddForm ? (
              t(tm.mcpCancelAdd)
            ) : (
              <>
                <Icon icon={PlusSignIcon} size={14} />
                {t(tm.mcpAddServer)}
              </>
            )}
          </Button>
        ) : null
      }
      data-testid="settings-mcp-page"
      tabs={
        <div className="space-y-4">
          <p className="text-sm text-muted-foreground">
            {t(tm.mcpPageDescription)}
          </p>
          <UnderlineTabs
            className="border-b border-border"
            items={tabs}
            label={t(tm.mcpTabsLabel)}
            onChange={(nextTab) => updateSearch({ tab: nextTab })}
            value={activeTab}
          />
        </div>
      }
      title={t(tm.mcpPageTitle)}
    >
      {externalMcpDisabledByOrg ? (
        <div
          className="flex items-start gap-2.5 rounded-xl border border-(--app-status-warning-border) bg-(--app-status-warning-surface) px-4 py-3 text-xs leading-5 text-(--app-status-warning-text)"
          data-testid="mcp-enterprise-disabled-banner"
          role="status"
        >
          <Icon className="mt-0.5 shrink-0" icon={ShieldAlertIcon} size={15} />
          <span>{t(tm.mcpEnterpriseDisabledBanner)}</span>
        </div>
      ) : orgAllowedMcpPatterns.length > 0 ? (
        <div
          className="flex items-start gap-2.5 rounded-xl border border-border bg-muted/45 px-4 py-3 text-xs leading-5 text-muted-foreground"
          data-testid="mcp-enterprise-allowlist-banner"
          role="status"
        >
          <Icon
            className="mt-0.5 shrink-0 text-foreground/75"
            icon={InformationCircleIcon}
            size={15}
          />
          <span>
            {t(tm.mcpEnterpriseAllowlistBanner, {
              patterns: orgAllowedMcpPatterns.join(", "),
            })}
          </span>
        </div>
      ) : null}

      {activeTab === "shared" ? (
        <SettingsSection
          description={t(tm.mcpSharedSectionDescription)}
          meta={
            sharedServers.length > 0 ? (
              <SettingsStatusBadge>
                {t(tm.mcpServerCount, { count: sharedServers.length })}
              </SettingsStatusBadge>
            ) : null
          }
          title={t(tm.mcpSharedSectionTitle)}
        >
          {mutationError ? (
            <p
              className="rounded-xl border border-(--app-status-danger-border) bg-(--app-status-danger-surface) px-3.5 py-2.5 text-xs text-(--app-status-danger-text)"
              role="alert"
            >
              {mutationError}
            </p>
          ) : null}

          {showAddForm && !externalMcpDisabledByOrg ? (
            <SettingsCard divided={false}>
              <form
                className="flex flex-col gap-3.5 p-4 text-sm"
                data-testid="mcp-shared-create-form"
                onSubmit={handleCreateSubmit}
              >
                <div className="grid gap-3 sm:grid-cols-2">
                  <div className="flex flex-col gap-1">
                    <label
                      className="text-xs font-medium text-foreground"
                      htmlFor={`${formId}-name`}
                    >
                      {t(tm.mcpNameLabel)}
                    </label>
                    <input
                      className="h-9 rounded-lg border border-border bg-background px-3 text-xs text-foreground placeholder:text-app-placeholder focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                      id={`${formId}-name`}
                      onChange={(event) => setName(event.target.value)}
                      placeholder={t(tm.mcpNamePlaceholder)}
                      type="text"
                      value={name}
                    />
                  </div>
                  <div className="flex flex-col gap-1">
                    <label
                      className="text-xs font-medium text-foreground"
                      htmlFor={`${formId}-transport`}
                    >
                      {t(tm.mcpTransportLabel)}
                    </label>
                    <Select
                      aria-label={t(tm.mcpTransportLabel)}
                      className="h-9 w-full rounded-lg border border-input bg-background px-3 text-xs"
                      id={`${formId}-transport`}
                      onValueChange={(next) =>
                        setTransport(next as AgentMcpTransport)
                      }
                      value={transport}
                      variant="field"
                    >
                      <SelectItem value="streamable_http">
                        {t(tm.mcpTransportStreamableHttp)}
                      </SelectItem>
                      <SelectItem value="sse">
                        {t(tm.mcpTransportSse)}
                      </SelectItem>
                      <SelectItem value="stdio">
                        {t(tm.mcpTransportStdio)}
                      </SelectItem>
                    </Select>
                  </div>
                </div>

                {transport === "stdio" ? (
                  <div className="grid gap-3 sm:grid-cols-2">
                    <div className="flex flex-col gap-1">
                      <label
                        className="text-xs font-medium text-foreground"
                        htmlFor={`${formId}-command`}
                      >
                        {t(tm.mcpCommandLabel)}
                      </label>
                      <Select
                        aria-label={t(tm.mcpCommandLabel)}
                        className="h-9 w-full rounded-lg border border-input bg-background px-3 text-xs"
                        id={`${formId}-command`}
                        onValueChange={setCommand}
                        value={command}
                        variant="field"
                      >
                        {ALLOWED_STDIO_COMMANDS.map((cmd) => (
                          <SelectItem key={cmd} value={cmd}>
                            {cmd}
                          </SelectItem>
                        ))}
                      </Select>
                    </div>
                    <div className="flex flex-col gap-1">
                      <label
                        className="text-xs font-medium text-foreground"
                        htmlFor={`${formId}-args`}
                      >
                        {t(tm.mcpArgsLabel)}
                      </label>
                      <input
                        className="h-9 rounded-lg border border-border bg-background px-3 font-mono text-xs text-foreground placeholder:text-app-placeholder focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                        id={`${formId}-args`}
                        onChange={(event) => setArgsText(event.target.value)}
                        placeholder={t(tm.mcpArgsPlaceholder)}
                        type="text"
                        value={argsText}
                      />
                    </div>
                  </div>
                ) : (
                  <div className="grid gap-3 sm:grid-cols-2">
                    <div className="flex flex-col gap-1">
                      <label
                        className="text-xs font-medium text-foreground"
                        htmlFor={`${formId}-url`}
                      >
                        {t(tm.mcpUrlLabel)}
                      </label>
                      <input
                        className="h-9 rounded-lg border border-border bg-background px-3 font-mono text-xs text-foreground placeholder:text-app-placeholder focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                        id={`${formId}-url`}
                        onChange={(event) => setUrl(event.target.value)}
                        placeholder={t(tm.mcpUrlPlaceholder)}
                        type="url"
                        value={url}
                      />
                    </div>
                    <div className="flex flex-col gap-1">
                      <label
                        className="text-xs font-medium text-foreground"
                        htmlFor={`${formId}-token`}
                      >
                        {t(tm.mcpBearerTokenLabel)}
                      </label>
                      <input
                        className="h-9 rounded-lg border border-border bg-background px-3 text-xs text-foreground placeholder:text-app-placeholder focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                        id={`${formId}-token`}
                        onChange={(event) => setBearerToken(event.target.value)}
                        placeholder={t(tm.mcpBearerTokenPlaceholder)}
                        type="password"
                        value={bearerToken}
                      />
                    </div>
                  </div>
                )}

                <div className="flex items-center justify-end gap-2 pt-1">
                  <Button
                    disabled={createSharedMutation.isPending}
                    onClick={() => {
                      setValidationError(null);
                      setShowAddForm(false);
                    }}
                    size="compact"
                    tone="ghost"
                    type="button"
                  >
                    {t(tm.mcpCancelAdd)}
                  </Button>
                  <Button
                    data-testid="mcp-shared-submit-btn"
                    loading={createSharedMutation.isPending}
                    size="compact"
                    tone="primary"
                    type="submit"
                  >
                    {createSharedMutation.isPending
                      ? t(tm.mcpCreatingServer)
                      : t(tm.mcpCreateServer)}
                  </Button>
                </div>
              </form>
            </SettingsCard>
          ) : null}

          {sharedQuery.isPending ? (
            <SettingsCard divided={false}>
              <div
                className="px-4 py-6 text-sm text-muted-foreground"
                role="status"
              >
                {t(tm.mcpLoading)}
              </div>
            </SettingsCard>
          ) : sharedQuery.isError ? (
            <SettingsCard divided={false}>
              <div
                className="flex flex-wrap items-center justify-between gap-3 px-4 py-4"
                role="alert"
              >
                <p className="text-sm text-app-danger">
                  {sharedQuery.error instanceof Error
                    ? sharedQuery.error.message
                    : t(tm.mcpLoadFailed)}
                </p>
                <Button
                  onClick={() => void sharedQuery.refetch()}
                  size="compact"
                  tone="secondary"
                  type="button"
                >
                  <Icon icon={RefreshIcon} size={14} />
                  {t(commonMessages.retry)}
                </Button>
              </div>
            </SettingsCard>
          ) : sharedServers.length === 0 ? (
            <SettingsCard divided={false}>
              <div className="flex flex-col items-start gap-1.5 px-4 py-6">
                <p className="text-sm font-medium text-foreground">
                  {t(tm.mcpSharedEmpty)}
                </p>
                <p className="text-xs text-muted-foreground">
                  {t(tm.mcpSharedEmptyHint)}
                </p>
              </div>
            </SettingsCard>
          ) : (
            <SettingsCard>
              {sharedServers.map((server) => {
                const target = formatServerTarget(server);
                const hasAuth =
                  Boolean(server.auth_configured) ||
                  (Array.isArray(server.secret_previews) &&
                    server.secret_previews.length > 0);
                return (
                  <SettingRow
                    data-testid={`mcp-shared-row-${server.mcp_server_id}`}
                    description={
                      <span className="flex flex-wrap items-center gap-2">
                        <span className="font-mono text-[11px] break-all">
                          {target}
                        </span>
                      </span>
                    }
                    key={server.mcp_server_id}
                    label={
                      <span className="flex flex-wrap items-center gap-2">
                        <span>{server.name}</span>
                        <SettingsStatusBadge>
                          {formatTransportLabel(server.transport, t)}
                        </SettingsStatusBadge>
                        {hasAuth ? (
                          <SettingsStatusBadge>
                            {t(tm.mcpHeaderAuthConfigured)}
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
                    <Button
                      aria-label={`${t(tm.mcpDeleteAction)}: ${server.name}`}
                      data-testid={`mcp-shared-delete-${server.mcp_server_id}`}
                      data-voice-risk="never"
                      disabled={deleteSharedMutation.isPending}
                      onClick={() => {
                        deleteSharedMutation.reset();
                        setPendingDelete(server);
                      }}
                      size="compact"
                      tone="ghost"
                      type="button"
                    >
                      <Icon icon={Delete02Icon} size={14} />
                      {t(commonMessages.delete)}
                    </Button>
                  </SettingRow>
                );
              })}
            </SettingsCard>
          )}
        </SettingsSection>
      ) : (
        <SettingsSection
          description={t(tm.mcpAgentSectionDescription)}
          title={t(tm.mcpTabByAgent)}
        >
          {activeAgents.length === 0 ? (
            <SettingsCard divided={false}>
              <p className="px-4 py-6 text-sm text-muted-foreground">
                {t(tm.mcpNoAgents)}
              </p>
            </SettingsCard>
          ) : (
            <div className="flex flex-col gap-5">
              <SettingsCard divided={false}>
                <SettingRow label={t(tm.mcpAgentSelectorLabel)}>
                  <Select
                    align="right"
                    aria-label={t(tm.mcpAgentSelectorLabel)}
                    onValueChange={(nextAgentId) =>
                      updateSearch({ tab: "agents", agent: nextAgentId })
                    }
                    value={selectedAgentId}
                    variant="pill"
                  >
                    {activeAgents.map((agent) => (
                      <SelectItem key={agent.actor.id} value={agent.actor.id}>
                        {agent.actor.display_name}
                      </SelectItem>
                    ))}
                  </Select>
                </SettingRow>
              </SettingsCard>

              {selectedAgentId ? (
                <div className="rounded-2xl bg-card p-4 shadow-outline">
                  <AgentMcpServersSection
                    agentId={selectedAgentId}
                    key={selectedAgentId}
                    tenantId={tenantId}
                  />
                </div>
              ) : null}
            </div>
          )}
        </SettingsSection>
      )}

      {pendingDelete ? (
        <ConfirmDialog
          confirmLabel={
            deleteSharedMutation.isPending
              ? t(tm.mcpDeletingAction)
              : t(tm.mcpDeleteAction)
          }
          confirmTone="danger"
          description={t(tm.mcpDeleteConfirmDescription, {
            name: pendingDelete.name,
          })}
          error={
            deleteSharedMutation.error instanceof Error
              ? deleteSharedMutation.error.message
              : null
          }
          onCancel={() => {
            if (!deleteSharedMutation.isPending) {
              deleteSharedMutation.reset();
              setPendingDelete(null);
            }
          }}
          onConfirm={() => {
            if (deletingRef.current || deleteSharedMutation.isPending) return;
            deletingRef.current = true;
            deleteSharedMutation.mutate(pendingDelete.mcp_server_id);
          }}
          pending={deleteSharedMutation.isPending}
          title={t(tm.mcpDeleteConfirmTitle)}
        />
      ) : null}
    </SettingsPage>
  );
}
