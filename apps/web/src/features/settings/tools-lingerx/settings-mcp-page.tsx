import "@/app/library-surface.css";
import {
  Cancel01Icon,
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
import {
  canMutateEnterpriseConsole,
  enterpriseSecurityPolicyQueryOptions,
  enterpriseStatusQueryOptions,
} from "@/features/enterprise/enterprise-discovery";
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
import { teamHubErrorMessages } from "@/features/teamhub/teamhub-error.messages";
import { useTeamHubRuntime } from "@/features/teamhub/teamhub-runtime";
import type { TeamHubTenantAgent } from "@/features/teamhub/teamhub-types";
import { commonMessages } from "@/i18n/common.messages";
import { useT } from "@/i18n/use-translation";
import { formatSafeUiError } from "@/lib/safe-error-detail";

import {
  extractNormalizedMcpEndpoint,
  formatSafeMcpEndpoint,
  hasSuspiciousSecretArgs,
  isMcpServerNameAllowedByPolicy,
  MCP_MAX_ARGS_COUNT,
  resolveEffectiveEnterpriseMcpPolicy,
  urlHasQueryParams,
  validateMcpServerName,
  validateMcpServerUrl,
} from "./mcp-safety";
import { DshExtensionsMcpSection } from "./dsh-extensions-mcp-section";
import { McpToolsBaselineReviewSection } from "./mcp-tools-baseline-review-section";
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

/**
 * Settings -> Extensions -> MCP (`/t/:tenantId/settings/mcp`).
 *
 * Unifies Workspace-shared MCP servers (`/v0/tenants/:tenantId/mcp-servers`)
 * and Per-Agent MCP servers (`<AgentMcpServersSection />`) under one clean
 * two-tab hub while surfacing Enterprise external-MCP policies and RBAC.
 */
export function SettingsMcpPage({
  embedded = false,
}: { embedded?: boolean } = {}) {
  const tenantId = requireRoomRouteParam(useParams().tenantId, "Tenant");
  return (
    <SettingsMcpPageBody
      embedded={embedded}
      key={tenantId}
      tenantId={tenantId}
    />
  );
}

function SettingsMcpPageBody({
  embedded,
  tenantId,
}: {
  embedded: boolean;
  tenantId: string;
}) {
  const t = useT();
  const { client } = useTeamHubRuntime();
  const queryClient = useQueryClient();
  const [searchParams, setSearchParams] = useSearchParams();
  const formId = useId();

  const activeTab = parseMcpTab(searchParams.get("tab"));
  const requestedAgentId = searchParams.get("agent")?.trim() ?? "";
  const requestedComputerId =
    searchParams.get("computerId")?.trim() || undefined;

  const [showAddForm, setShowAddForm] = useState(false);
  const [name, setName] = useState("");
  const [transport, setTransport] =
    useState<AgentMcpTransport>("streamable_http");
  const [url, setUrl] = useState("");
  const [bearerToken, setBearerToken] = useState("");
  const [command, setCommand] = useState<string>("uvx");
  const [argsList, setArgsList] = useState<readonly string[]>([]);
  const [validationError, setValidationError] = useState<string | null>(null);
  const [pendingDelete, setPendingDelete] = useState<AgentMcpServer | null>(
    null,
  );
  const creatingRef = useRef(false);
  const deletingRef = useRef(false);
  const credentialEndpointRef = useRef("");
  const draftGenerationRef = useRef(0);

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

  const enterpriseStatusQuery = useQuery({
    ...enterpriseStatusQueryOptions(client, tenantId),
    retry: false,
  });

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

  const effectiveMcpPolicy = useMemo(
    () => resolveEffectiveEnterpriseMcpPolicy(enterprisePolicyQuery.data),
    [enterprisePolicyQuery.data],
  );
  const permissionsSettled =
    enterpriseStatusQuery.isSuccess && enterprisePolicyQuery.isSuccess;
  const permissionsError =
    enterpriseStatusQuery.isError || enterprisePolicyQuery.isError;
  const externalMcpDisabledByOrg =
    enterprisePolicyQuery.isSuccess && effectiveMcpPolicy.mode === "disabled";
  const orgAllowedMcpPatterns =
    enterprisePolicyQuery.isSuccess &&
    effectiveMcpPolicy.mode === "allowlist_only"
      ? effectiveMcpPolicy.allowedServers
      : [];

  const enterpriseModeActive = Boolean(
    enterpriseStatusQuery.data?.enterprise_mode,
  );
  // Fail-closed: keep shared MCP writes disabled until both Enterprise status
  // and security policy settle cleanly (and remain disabled on errors like 503).
  const canManageSharedMcp =
    permissionsSettled &&
    (!enterpriseModeActive ||
      canMutateEnterpriseConsole(enterpriseStatusQuery.data));
  const canAddSharedServer = !externalMcpDisabledByOrg && canManageSharedMcp;
  const agentEffectiveMcpPolicy = enterprisePolicyQuery.isSuccess
    ? effectiveMcpPolicy
    : ({ mode: "disabled", allowedServers: [] } as const);

  const invalidateShared = async () => {
    await Promise.all([
      queryClient.invalidateQueries({ queryKey: sharedQueryKey }),
      queryClient.invalidateQueries({
        queryKey: ["agent-mcp-servers", tenantId],
      }),
    ]);
  };

  const createSharedMutation = useMutation({
    mutationFn: ({
      body,
    }: {
      readonly body: components["schemas"]["AgentMcpServerCreateRequest"];
      readonly generation: number;
    }) =>
      teamHubData(
        client.api.POST("/v0/tenants/{tenantId}/mcp-servers", {
          params: { path: { tenantId } },
          body,
        }),
      ),
    onSuccess: async (_created, variables) => {
      await invalidateShared();
      if (variables.generation === draftGenerationRef.current) {
        resetAddForm();
      }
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

  function clearHttpCredentials() {
    setBearerToken("");
    credentialEndpointRef.current = "";
  }

  function touchDraft() {
    draftGenerationRef.current += 1;
  }

  function openAddForm() {
    touchDraft();
    setValidationError(null);
    createSharedMutation.reset();
    setShowAddForm(true);
  }

  function resetAddForm() {
    touchDraft();
    setName("");
    setTransport("streamable_http");
    setUrl("");
    clearHttpCredentials();
    setCommand("uvx");
    setArgsList([]);
    setValidationError(null);
    createSharedMutation.reset();
    setShowAddForm(false);
  }

  function updateSearch(patch: {
    readonly tab?: McpHubTab;
    readonly agent?: string;
    readonly computerId?: string;
  }) {
    if (patch.tab && patch.tab !== activeTab && showAddForm) {
      resetAddForm();
    }
    const next = new URLSearchParams(searchParams);
    if (patch.tab !== undefined) {
      next.set("tab", patch.tab);
    }
    if (patch.agent !== undefined) {
      if (patch.agent) next.set("agent", patch.agent);
      else next.delete("agent");
    }
    if (patch.computerId !== undefined) {
      if (patch.computerId) next.set("computerId", patch.computerId);
      else next.delete("computerId");
    }
    setSearchParams(next, { replace: true });
  }

  function handleTransportChange(nextTransport: AgentMcpTransport) {
    touchDraft();
    if (nextTransport !== transport) {
      // Clear entered credentials (and Stdio args when switching to/from Stdio)
      // so secrets never leak across server configurations.
      clearHttpCredentials();
      if (transport === "stdio" || nextTransport === "stdio") {
        setArgsList([]);
      }
      setValidationError(null);
    }
    setTransport(nextTransport);
  }

  function handleBearerTokenChange(nextToken: string) {
    touchDraft();
    setBearerToken(nextToken);
    credentialEndpointRef.current = nextToken
      ? extractNormalizedMcpEndpoint(url)
      : "";
  }

  function handleUrlChange(nextUrl: string) {
    touchDraft();
    const prevEndpoint = extractNormalizedMcpEndpoint(url);
    const boundEndpoint = credentialEndpointRef.current || prevEndpoint;
    const nextEndpoint = extractNormalizedMcpEndpoint(nextUrl);
    if (bearerToken && boundEndpoint && nextEndpoint !== boundEndpoint) {
      clearHttpCredentials();
    }
    setUrl(nextUrl);
  }

  function handleCommandChange(nextCommand: string) {
    touchDraft();
    if (nextCommand !== command) {
      setArgsList([]);
      clearHttpCredentials();
      setValidationError(null);
    }
    setCommand(nextCommand);
  }

  function handleCreateSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (creatingRef.current || createSharedMutation.isPending) return;
    if (!canAddSharedServer) return;

    const nameResult = validateMcpServerName(name);
    if (!nameResult.ok) {
      if (nameResult.reason === "required") {
        setValidationError(t(tm.mcpNameRequired));
      } else if (nameResult.reason === "reserved") {
        setValidationError(t(tm.mcpNameReserved));
      } else {
        setValidationError(t(tm.mcpNameInvalidFormat));
      }
      return;
    }

    if (!isMcpServerNameAllowedByPolicy(effectiveMcpPolicy, nameResult.value)) {
      setValidationError(
        effectiveMcpPolicy.mode === "allowlist_only"
          ? t(tm.mcpNameNotAllowlisted, {
              patterns: effectiveMcpPolicy.allowedServers.join(", "),
            })
          : t(tm.mcpEnterpriseDisabledBanner),
      );
      return;
    }

    if (transport === "stdio") {
      const trimmedCmd = command.trim();
      if (!trimmedCmd) {
        setValidationError(t(tm.mcpCommandRequired));
        return;
      }
      const args = argsList.filter((part) => part.length > 0);
      setValidationError(null);
      creatingRef.current = true;
      createSharedMutation.mutate({
        body: {
          name: nameResult.value,
          transport: "stdio",
          command: trimmedCmd,
          args,
          enabled: true,
        },
        generation: draftGenerationRef.current,
      });
      return;
    }

    const urlResult = validateMcpServerUrl(url);
    if (!urlResult.ok) {
      switch (urlResult.reason) {
        case "required":
          setValidationError(t(tm.mcpUrlRequired));
          break;
        case "https_required":
          setValidationError(t(tm.mcpUrlHttpsRequired));
          break;
        case "userinfo_or_fragment":
          setValidationError(t(tm.mcpUrlUserinfoOrFragment));
          break;
        case "secret_in_query":
          setValidationError(t(tm.mcpUrlSecretInQuery));
          break;
        default:
          setValidationError(t(tm.mcpUrlInvalidSyntax));
      }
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
      body: {
        name: nameResult.value,
        transport,
        url: urlResult.value,
        ...(Object.keys(headers).length > 0 ? { headers } : {}),
        enabled: true,
      },
      generation: draftGenerationRef.current,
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
    (createSharedMutation.error
      ? formatSafeUiError(
          createSharedMutation.error,
          t(teamHubErrorMessages.internal),
        )
      : !pendingDelete && deleteSharedMutation.error
        ? formatSafeUiError(
            deleteSharedMutation.error,
            t(teamHubErrorMessages.internal),
          )
        : null);

  const showUrlQueryTip = transport !== "stdio" && urlHasQueryParams(url);
  const showArgsSecretWarning =
    transport === "stdio" && hasSuspiciousSecretArgs(argsList);

  const addServerAction =
    activeTab === "shared" && canAddSharedServer ? (
      <Button
        data-testid="mcp-add-shared-btn"
        disabled={showAddForm && createSharedMutation.isPending}
        onClick={() => {
          if (showAddForm) {
            if (!createSharedMutation.isPending) resetAddForm();
          } else {
            openAddForm();
          }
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
    ) : null;

  return (
    <SettingsPage
      embedded={embedded}
      width="wide"
      actions={embedded ? undefined : addServerAction}
      data-testid="settings-mcp-page"
      tabs={
        <div className="space-y-4">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <p className="min-w-0 flex-1 text-sm text-muted-foreground">
              {t(tm.mcpPageDescription)}
            </p>
            {embedded ? addServerAction : null}
          </div>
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

      {permissionsError ? (
        <div
          className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-(--app-status-warning-border) bg-(--app-status-warning-surface) px-4 py-3 text-xs leading-5 text-(--app-status-warning-text)"
          data-testid="mcp-permissions-error-notice"
          role="alert"
        >
          <div className="flex min-w-0 flex-1 items-start gap-2.5">
            <Icon
              className="mt-0.5 shrink-0"
              icon={ShieldAlertIcon}
              size={15}
            />
            <span>{t(tm.mcpPermissionsErrorNotice)}</span>
          </div>
          <Button
            onClick={() => {
              void enterpriseStatusQuery.refetch();
              void enterprisePolicyQuery.refetch();
            }}
            size="compact"
            tone="secondary"
            type="button"
          >
            <Icon icon={RefreshIcon} size={13} />
            {t(commonMessages.retry)}
          </Button>
        </div>
      ) : activeTab === "shared" &&
        permissionsSettled &&
        !canManageSharedMcp ? (
        <div
          className="flex items-start gap-2.5 rounded-xl border border-border bg-muted/45 px-4 py-3 text-xs leading-5 text-muted-foreground"
          data-testid="mcp-shared-readonly-notice"
          role="status"
        >
          <Icon
            className="mt-0.5 shrink-0 text-foreground/75"
            icon={InformationCircleIcon}
            size={15}
          />
          <span>{t(tm.mcpReadOnlyAdminNotice)}</span>
        </div>
      ) : null}

      <McpToolsBaselineReviewSection
        onSelectQueryComputer={(nextComputerId) =>
          updateSearch({ computerId: nextComputerId })
        }
        queryComputerId={requestedComputerId}
        tenantId={tenantId}
      />

      {activeTab === "shared" ? (
        <>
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

            {showAddForm && canAddSharedServer ? (
              <SettingsCard divided={false}>
                <form
                  className="flex flex-col gap-3.5 p-4 text-sm"
                  data-testid="mcp-shared-create-form"
                  onSubmit={handleCreateSubmit}
                >
                  <fieldset
                    className="m-0 flex min-w-0 flex-col gap-3.5 border-0 p-0"
                    disabled={createSharedMutation.isPending}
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
                          className="h-9 rounded-lg border border-border bg-background px-3 text-xs text-foreground placeholder:text-app-placeholder focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-60"
                          id={`${formId}-name`}
                          onChange={(event) => {
                            touchDraft();
                            setName(event.target.value);
                          }}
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
                          disabled={createSharedMutation.isPending}
                          id={`${formId}-transport`}
                          onValueChange={(next) =>
                            handleTransportChange(next as AgentMcpTransport)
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
                      <div className="flex flex-col gap-3">
                        <div className="flex flex-col gap-1 sm:max-w-xs">
                          <label
                            className="text-xs font-medium text-foreground"
                            htmlFor={`${formId}-command`}
                          >
                            {t(tm.mcpCommandLabel)}
                          </label>
                          <Select
                            aria-label={t(tm.mcpCommandLabel)}
                            className="h-9 w-full rounded-lg border border-input bg-background px-3 text-xs"
                            disabled={createSharedMutation.isPending}
                            id={`${formId}-command`}
                            onValueChange={handleCommandChange}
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
                        <div className="flex flex-col gap-2">
                          <div className="flex items-center justify-between gap-2">
                            <span className="text-xs font-medium text-foreground">
                              {t(tm.mcpArgsLabel)}
                            </span>
                            <Button
                              data-testid="mcp-args-add-btn"
                              disabled={
                                createSharedMutation.isPending ||
                                argsList.length >= MCP_MAX_ARGS_COUNT
                              }
                              onClick={() => {
                                touchDraft();
                                setArgsList((prev) => [...prev, ""]);
                              }}
                              size="compact"
                              tone="secondary"
                              type="button"
                            >
                              <Icon icon={PlusSignIcon} size={13} />
                              {t(tm.mcpArgsAddButton)}
                            </Button>
                          </div>
                          {argsList.length === 0 ? (
                            <p className="text-xs text-muted-foreground">
                              {t(tm.mcpArgsEmptyHint)}
                            </p>
                          ) : (
                            <div className="flex flex-col gap-2">
                              {argsList.map((arg, index) => (
                                <div
                                  className="flex items-center gap-2"
                                  key={index}
                                >
                                  <input
                                    aria-label={`${t(tm.mcpArgsLabel)} ${index + 1}`}
                                    className="h-9 min-w-0 flex-1 rounded-lg border border-border bg-background px-3 font-mono text-xs text-foreground placeholder:text-app-placeholder focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-60"
                                    data-testid={`mcp-arg-input-${index}`}
                                    onChange={(event) => {
                                      const nextVal = event.target.value;
                                      touchDraft();
                                      setArgsList((prev) =>
                                        prev.map((item, i) =>
                                          i === index ? nextVal : item,
                                        ),
                                      );
                                    }}
                                    placeholder={t(tm.mcpArgsPlaceholder)}
                                    type="text"
                                    value={arg}
                                  />
                                  <Button
                                    aria-label={t(tm.mcpArgsRemoveButton, {
                                      index: index + 1,
                                    })}
                                    data-testid={`mcp-arg-remove-${index}`}
                                    data-voice-risk="never"
                                    disabled={createSharedMutation.isPending}
                                    onClick={() => {
                                      touchDraft();
                                      setArgsList((prev) =>
                                        prev.filter((_, i) => i !== index),
                                      );
                                    }}
                                    size="compact"
                                    tone="ghost"
                                    type="button"
                                  >
                                    <Icon icon={Cancel01Icon} size={14} />
                                  </Button>
                                </div>
                              ))}
                            </div>
                          )}
                          {showArgsSecretWarning ? (
                            <p
                              className="text-xs text-(--app-status-warning-text)"
                              data-testid="mcp-args-secret-warning"
                              role="status"
                            >
                              {t(tm.mcpArgsSecretWarning)}
                            </p>
                          ) : null}
                        </div>
                      </div>
                    ) : (
                      <div className="flex flex-col gap-2">
                        <div className="grid gap-3 sm:grid-cols-2">
                          <div className="flex flex-col gap-1">
                            <label
                              className="text-xs font-medium text-foreground"
                              htmlFor={`${formId}-url`}
                            >
                              {t(tm.mcpUrlLabel)}
                            </label>
                            <input
                              className="h-9 rounded-lg border border-border bg-background px-3 font-mono text-xs text-foreground placeholder:text-app-placeholder focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-60"
                              id={`${formId}-url`}
                              onChange={(event) =>
                                handleUrlChange(event.target.value)
                              }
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
                              autoComplete="new-password"
                              className="h-9 rounded-lg border border-border bg-background px-3 text-xs text-foreground placeholder:text-app-placeholder focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-60"
                              id={`${formId}-token`}
                              onChange={(event) =>
                                handleBearerTokenChange(event.target.value)
                              }
                              placeholder={t(tm.mcpBearerTokenPlaceholder)}
                              type="password"
                              value={bearerToken}
                            />
                          </div>
                        </div>
                        {showUrlQueryTip ? (
                          <p
                            className="text-xs text-(--app-status-warning-text)"
                            data-testid="mcp-url-query-notice"
                            role="status"
                          >
                            {t(tm.mcpUrlQueryNotice)}
                          </p>
                        ) : null}
                      </div>
                    )}

                    <p className="text-xs leading-relaxed text-muted-foreground">
                      {t(tm.mcpSecretPlacementNotice)}
                    </p>
                  </fieldset>

                  <div className="flex items-center justify-end gap-2 pt-1">
                    <Button
                      data-testid="mcp-shared-cancel-btn"
                      disabled={createSharedMutation.isPending}
                      onClick={resetAddForm}
                      size="compact"
                      tone="ghost"
                      type="button"
                    >
                      {t(tm.mcpCancelAdd)}
                    </Button>
                    <Button
                      data-testid="mcp-shared-submit-btn"
                      data-voice-risk="never"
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
                    {formatSafeUiError(sharedQuery.error, t(tm.mcpLoadFailed))}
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
                  <p className="text-xs leading-5 text-muted-foreground">
                    {t(tm.mcpSharedEmptyHint)}
                  </p>
                </div>
              </SettingsCard>
            ) : (
              <SettingsCard>
                {sharedServers.map((server) => {
                  const safeEndpoint = formatSafeMcpEndpoint(server);
                  const hasAuth =
                    Boolean(server.auth_configured) ||
                    (Array.isArray(server.secret_previews) &&
                      server.secret_previews.length > 0);
                  return (
                    <SettingRow
                      description={
                        safeEndpoint.primary ? (
                          <span className="font-mono text-xs text-muted-foreground">
                            {safeEndpoint.primary}
                          </span>
                        ) : undefined
                      }
                      key={server.mcp_server_id}
                      label={
                        <span className="flex flex-wrap items-center gap-2">
                          <span>{server.name}</span>
                          <SettingsStatusBadge>
                            {formatTransportLabel(server.transport, t)}
                          </SettingsStatusBadge>
                          {safeEndpoint.argCount > 0 ? (
                            <SettingsStatusBadge>
                              {t(tm.mcpArgsRedactedCount, {
                                count: safeEndpoint.argCount,
                              })}
                            </SettingsStatusBadge>
                          ) : null}
                          {safeEndpoint.redactedQuery ? (
                            <SettingsStatusBadge>
                              {t(tm.mcpUrlQueryRedactedBadge)}
                            </SettingsStatusBadge>
                          ) : null}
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
                        disabled={
                          !canManageSharedMcp || deleteSharedMutation.isPending
                        }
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
          <DshExtensionsMcpSection
            sharedServers={sharedServers}
            tenantId={tenantId}
          />
        </>
      ) : (
        <SettingsSection
          description={t(tm.mcpAgentSectionDescription)}
          title={t(tm.mcpTabByAgent)}
        >
          {agentsQuery.isPending ? (
            <SettingsCard divided={false}>
              <div
                className="px-4 py-6 text-sm text-muted-foreground"
                role="status"
              >
                {t(tm.mcpAgentsLoading)}
              </div>
            </SettingsCard>
          ) : agentsQuery.isError ? (
            <SettingsCard divided={false}>
              <div
                className="flex flex-wrap items-center justify-between gap-3 px-4 py-4"
                role="alert"
              >
                <p className="text-sm text-app-danger">
                  {formatSafeUiError(
                    agentsQuery.error,
                    t(tm.mcpAgentsLoadFailed),
                  )}
                </p>
                <Button
                  onClick={() => void agentsQuery.refetch()}
                  size="compact"
                  tone="secondary"
                  type="button"
                >
                  <Icon icon={RefreshIcon} size={14} />
                  {t(commonMessages.retry)}
                </Button>
              </div>
            </SettingsCard>
          ) : activeAgents.length === 0 ? (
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
                    enterpriseMcpPolicy={agentEffectiveMcpPolicy}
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
          confirmDisabled={!canManageSharedMcp}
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
            !canManageSharedMcp
              ? permissionsError
                ? t(tm.mcpPermissionsErrorNotice)
                : t(tm.mcpReadOnlyAdminNotice)
              : deleteSharedMutation.error
                ? formatSafeUiError(
                    deleteSharedMutation.error,
                    t(teamHubErrorMessages.internal),
                  )
                : null
          }
          onCancel={() => {
            if (!deleteSharedMutation.isPending) {
              deleteSharedMutation.reset();
              setPendingDelete(null);
            }
          }}
          onConfirm={() => {
            if (
              !canManageSharedMcp ||
              deletingRef.current ||
              deleteSharedMutation.isPending
            ) {
              return;
            }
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
