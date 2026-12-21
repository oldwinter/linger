import {
  Cancel01Icon,
  Delete02Icon,
  PlugSocketIcon,
  PlusSignIcon,
  RefreshIcon,
} from "@hugeicons/core-free-icons";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useId, useRef, useState, type FormEvent } from "react";
import { Link } from "react-router";
import type { components } from "@linger/wire-contracts/teamhub-public/types";

import { Button } from "@/components/ui/button";
import { ConfirmDialog } from "@/components/ui/confirm-dialog";
import { Icon } from "@/components/ui/icon";
import { Select, SelectItem } from "@/components/ui/select";
import { SettingsGroup, SettingsRow } from "@/components/ui/settings-group";
import { enterpriseSecurityPolicyQueryOptions } from "@/features/enterprise/enterprise-discovery";
import { teamHubData } from "@/features/teamhub/teamhub-api";
import { useTeamHubRuntime } from "@/features/teamhub/teamhub-runtime";
import { commonMessages } from "@/i18n/common.messages";
import type { Translate } from "@/i18n/language";
import { useT } from "@/i18n/use-translation";

import {
  AGENT_INFO_CARD_SURFACE_CLASS,
  AGENT_INFO_SECTION_INSET_CLASS,
} from "@/features/rooms/task-sidebar/right-sidebar-layout";

import { agentMcpServerMessages as m } from "./agent-mcp-servers.messages";
import {
  extractNormalizedMcpEndpoint,
  formatSafeMcpEndpoint,
  hasSuspiciousSecretArgs,
  isMcpServerNameAllowedByPolicy,
  MCP_MAX_ARGS_COUNT,
  resolveEffectiveEnterpriseMcpPolicy,
  type EffectiveMcpPolicy,
  urlHasQueryParams,
  validateMcpServerName,
  validateMcpServerUrl,
} from "@/features/settings/tools-lingerx/mcp-safety";
import { settingsToolsMessages } from "@/features/settings/tools-lingerx/settings-tools.messages";

type AgentMcpServer = components["schemas"]["AgentMcpServer"];
type AgentMcpTransport = components["schemas"]["AgentMcpTransport"];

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

export function agentMcpServersQueryKey(tenantId: string, agentId: string) {
  return ["agent-mcp-servers", tenantId, agentId] as const;
}

export function AgentMcpServersSection({
  tenantId,
  agentId,
  manageAllHref,
  enterpriseMcpPolicy,
}: {
  tenantId: string;
  agentId: string;
  manageAllHref?: string;
  enterpriseMcpPolicy?: EffectiveMcpPolicy;
}) {
  const { client } = useTeamHubRuntime();
  const queryClient = useQueryClient();
  const t = useT();
  const formId = useId();
  const sectionRef = useRef<HTMLElement | null>(null);
  const updatingInheritRef = useRef(false);
  const creatingRef = useRef(false);
  const togglingRef = useRef(false);
  const deletingRef = useRef(false);
  const credentialEndpointRef = useRef("");
  const draftGenerationRef = useRef(0);
  const [showAdd, setShowAdd] = useState(false);
  const [pendingDeleteServer, setPendingDeleteServer] =
    useState<AgentMcpServer | null>(null);
  const [name, setName] = useState("");
  const [transport, setTransport] =
    useState<AgentMcpTransport>("streamable_http");
  const [url, setUrl] = useState("");
  const [bearerToken, setBearerToken] = useState("");
  const [headerName, setHeaderName] = useState("");
  const [headerValue, setHeaderValue] = useState("");
  const [command, setCommand] = useState<string>("uvx");
  const [argsList, setArgsList] = useState<readonly string[]>([]);
  const [validationError, setValidationError] = useState<string | null>(null);

  const queryKey = agentMcpServersQueryKey(tenantId, agentId);
  const query = useQuery({
    queryKey,
    queryFn: () =>
      teamHubData(
        client.api.GET("/v0/tenants/{tenantId}/agents/{agentId}/mcp-servers", {
          params: { path: { tenantId, agentId } },
        }),
      ),
  });

  const invalidate = () => queryClient.invalidateQueries({ queryKey });

  const updateInherit = useMutation({
    mutationFn: (inheritShared: boolean) =>
      teamHubData(
        client.api.PATCH(
          "/v0/tenants/{tenantId}/agents/{agentId}/mcp-settings",
          {
            params: { path: { tenantId, agentId } },
            body: { inherit_shared_mcps: inheritShared },
          },
        ),
      ),
    onSuccess: invalidate,
    onSettled: () => {
      updatingInheritRef.current = false;
    },
  });

  const fallbackPolicyQuery = useQuery({
    ...enterpriseSecurityPolicyQueryOptions(client, tenantId),
    enabled: enterpriseMcpPolicy === undefined && Boolean(tenantId),
    retry: false,
  });

  const effectivePolicy: EffectiveMcpPolicy =
    enterpriseMcpPolicy ??
    (fallbackPolicyQuery.isSuccess
      ? resolveEffectiveEnterpriseMcpPolicy(fallbackPolicyQuery.data)
      : { mode: "disabled", allowedServers: [] });
  const externalMcpDisabled = effectivePolicy.mode === "disabled";

  const createServer = useMutation({
    mutationFn: ({
      body,
    }: {
      readonly body: components["schemas"]["AgentMcpServerCreateRequest"];
      readonly generation: number;
    }) =>
      teamHubData(
        client.api.POST("/v0/tenants/{tenantId}/agents/{agentId}/mcp-servers", {
          params: { path: { tenantId, agentId } },
          body,
        }),
      ),
    onSuccess: async (_created, variables) => {
      await invalidate();
      if (variables.generation === draftGenerationRef.current) {
        resetAddForm();
      }
    },
    onSettled: () => {
      creatingRef.current = false;
    },
  });

  function clearHttpCredentials() {
    setBearerToken("");
    setHeaderName("");
    setHeaderValue("");
    credentialEndpointRef.current = "";
  }

  function touchDraft() {
    draftGenerationRef.current += 1;
  }

  function openAddForm() {
    touchDraft();
    setValidationError(null);
    createServer.reset();
    setShowAdd(true);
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
    createServer.reset();
    setShowAdd(false);
  }

  function handleTransportChange(next: AgentMcpTransport) {
    touchDraft();
    if (next !== transport) {
      clearHttpCredentials();
      if (transport === "stdio" || next === "stdio") {
        setArgsList([]);
      }
      setValidationError(null);
    }
    setTransport(next);
  }

  function syncCredentialEndpoint(
    nextBearer: string,
    nextHeaderName: string,
    nextHeaderValue: string,
  ) {
    touchDraft();
    credentialEndpointRef.current =
      nextBearer || nextHeaderName || nextHeaderValue
        ? extractNormalizedMcpEndpoint(url)
        : "";
  }

  function handleUrlChange(nextUrl: string) {
    touchDraft();
    const prevEndpoint = extractNormalizedMcpEndpoint(url);
    const boundEndpoint = credentialEndpointRef.current || prevEndpoint;
    const nextEndpoint = extractNormalizedMcpEndpoint(nextUrl);
    if (
      (bearerToken || headerName || headerValue) &&
      boundEndpoint &&
      nextEndpoint !== boundEndpoint
    ) {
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

  const toggleServer = useMutation({
    mutationFn: ({
      serverId,
      enabled,
    }: {
      serverId: string;
      enabled: boolean;
    }) =>
      teamHubData(
        client.api.PATCH(
          "/v0/tenants/{tenantId}/agents/{agentId}/mcp-servers/{mcpServerId}",
          {
            params: { path: { tenantId, agentId, mcpServerId: serverId } },
            body: { enabled },
          },
        ),
      ),
    onSuccess: invalidate,
    onSettled: () => {
      togglingRef.current = false;
    },
  });

  const deleteServer = useMutation({
    mutationFn: (serverId: string) =>
      teamHubData(
        client.api.DELETE(
          "/v0/tenants/{tenantId}/agents/{agentId}/mcp-servers/{mcpServerId}",
          {
            params: { path: { tenantId, agentId, mcpServerId: serverId } },
          },
        ),
      ),
    onSuccess: async () => {
      setPendingDeleteServer(null);
      await invalidate();
    },
    onSettled: () => {
      deletingRef.current = false;
    },
  });

  function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (creatingRef.current || createServer.isPending || externalMcpDisabled) {
      return;
    }
    const nameResult = validateMcpServerName(name);
    if (!nameResult.ok) {
      if (nameResult.reason === "required") {
        setValidationError(t(m.nameRequired));
      } else if (nameResult.reason === "reserved") {
        setValidationError(t(settingsToolsMessages.mcpNameReserved));
      } else {
        setValidationError(t(settingsToolsMessages.mcpNameInvalidFormat));
      }
      return;
    }
    if (!isMcpServerNameAllowedByPolicy(effectivePolicy, nameResult.value)) {
      setValidationError(
        effectivePolicy.mode === "allowlist_only"
          ? t(settingsToolsMessages.mcpNameNotAllowlisted, {
              patterns: effectivePolicy.allowedServers.join(", "),
            })
          : t(settingsToolsMessages.mcpEnterpriseDisabledBanner),
      );
      return;
    }
    if (transport === "stdio") {
      const trimmedCommand = command.trim();
      if (!trimmedCommand) {
        setValidationError(t(m.commandRequired));
        return;
      }
      setValidationError(null);
      const args = argsList.filter((part) => part.length > 0);
      creatingRef.current = true;
      createServer.mutate({
        body: {
          name: nameResult.value,
          transport: "stdio",
          command: trimmedCommand,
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
          setValidationError(t(m.urlRequired));
          break;
        case "https_required":
          setValidationError(t(settingsToolsMessages.mcpUrlHttpsRequired));
          break;
        case "userinfo_or_fragment":
          setValidationError(t(settingsToolsMessages.mcpUrlUserinfoOrFragment));
          break;
        case "secret_in_query":
          setValidationError(t(settingsToolsMessages.mcpUrlSecretInQuery));
          break;
        default:
          setValidationError(t(settingsToolsMessages.mcpUrlInvalidSyntax));
      }
      return;
    }
    setValidationError(null);
    const headers: Record<string, string> = {};
    if (bearerToken.trim()) {
      headers.Authorization = bearerToken.trim().startsWith("Bearer ")
        ? bearerToken.trim()
        : `Bearer ${bearerToken.trim()}`;
    }
    if (headerName.trim() && headerValue.trim()) {
      headers[headerName.trim()] = headerValue.trim();
    }
    creatingRef.current = true;
    createServer.mutate({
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

  const sectionTitle = t(m.sectionTitle);

  if (query.isPending) {
    return (
      <section aria-label={sectionTitle} className="flex flex-col gap-2">
        <h3 className="px-3 text-xs font-medium text-app-muted">
          {sectionTitle}
        </h3>
        <SettingsGroup>
          <SettingsRow icon={<Icon icon={PlugSocketIcon} size={16} />}>
            <p
              className="flex-1 text-[13px] text-muted-foreground"
              role="status"
            >
              {t(m.loading)}
            </p>
          </SettingsRow>
        </SettingsGroup>
      </section>
    );
  }

  if (query.error) {
    return (
      <section aria-label={sectionTitle} className="flex flex-col gap-2">
        <h3 className="px-3 text-xs font-medium text-app-muted">
          {sectionTitle}
        </h3>
        <SettingsGroup>
          <SettingsRow icon={<Icon icon={PlugSocketIcon} size={16} />}>
            <p
              className="min-w-0 flex-1 text-[13px] text-app-danger"
              role="alert"
            >
              {query.error.message}
            </p>
            <Button size="compact" onClick={() => void query.refetch()}>
              <Icon icon={RefreshIcon} size={14} />
              {t(commonMessages.retry)}
            </Button>
          </SettingsRow>
        </SettingsGroup>
      </section>
    );
  }

  const data = query.data;
  const agentServers = Array.isArray(data?.servers)
    ? data.servers.filter((server): server is NonNullable<typeof server> =>
        Boolean(server && typeof server === "object" && server.mcp_server_id),
      )
    : [];
  const inheritedServers = data?.inherit_shared_mcps
    ? Array.isArray(data.shared_servers)
      ? data.shared_servers.filter(
          (server): server is NonNullable<typeof server> =>
            Boolean(
              server && typeof server === "object" && server.mcp_server_id,
            ),
        )
      : []
    : [];
  const mutationError =
    validationError ??
    createServer.error?.message ??
    updateInherit.error?.message ??
    toggleServer.error?.message ??
    (pendingDeleteServer ? null : deleteServer.error?.message) ??
    null;

  return (
    <section
      aria-label={sectionTitle}
      className="flex flex-col gap-2.5"
      ref={sectionRef}
    >
      <div className="flex items-center justify-between gap-2 px-3">
        <h3 className="text-xs font-medium text-app-muted">{sectionTitle}</h3>
        <div className="flex items-center gap-1.5">
          {manageAllHref ? (
            <Link
              className="inline-flex h-7 items-center rounded-md px-2 text-xs font-medium text-app-muted transition-colors hover:bg-app-hover hover:text-app-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              data-testid="agent-mcp-manage-all-link"
              to={manageAllHref}
            >
              {t(settingsToolsMessages.mcpManageAllLink)}
            </Link>
          ) : null}
          {!externalMcpDisabled ? (
            <Button
              disabled={showAdd && createServer.isPending}
              size="compact"
              tone={showAdd ? "ghost" : "secondary"}
              onClick={() => {
                if (showAdd) {
                  if (!createServer.isPending) resetAddForm();
                } else {
                  openAddForm();
                }
              }}
            >
              {showAdd ? (
                t(m.cancelAdd)
              ) : (
                <>
                  <Icon icon={PlusSignIcon} size={13} />
                  {t(m.addServer)}
                </>
              )}
            </Button>
          ) : null}
        </div>
      </div>

      {mutationError ? (
        <p className="px-3 text-xs text-app-danger" role="alert">
          {mutationError}
        </p>
      ) : null}

      {showAdd && !externalMcpDisabled ? (
        <div className={AGENT_INFO_SECTION_INSET_CLASS}>
          <form
            onSubmit={handleSubmit}
            className={`@container/mcp flex flex-col gap-3 p-3.5 text-xs ${AGENT_INFO_CARD_SURFACE_CLASS}`}
          >
            <fieldset
              className="m-0 flex min-w-0 flex-col gap-3 border-0 p-0"
              disabled={createServer.isPending}
            >
              <div className="flex flex-col gap-1">
                <label
                  htmlFor={`${formId}-name`}
                  className="font-medium text-foreground"
                >
                  {t(m.nameLabel)}
                </label>
                <input
                  id={`${formId}-name`}
                  type="text"
                  value={name}
                  onChange={(event) => {
                    touchDraft();
                    setName(event.target.value);
                  }}
                  placeholder={t(m.namePlaceholder)}
                  className="h-8 rounded-md border border-border bg-background px-2.5 text-xs text-foreground focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-app-focus disabled:opacity-60"
                />
              </div>

              <div className="flex flex-col gap-1">
                <label
                  htmlFor={`${formId}-transport`}
                  className="font-medium text-foreground"
                >
                  {t(m.transportLabel)}
                </label>
                <Select
                  aria-label={t(m.transportLabel)}
                  className="min-h-0 h-8 w-full rounded-md border border-input bg-background px-2.5 py-0 text-xs hover:border-border-hover hover:bg-accent focus-visible:border-foreground/70 aria-expanded:border-foreground/70 aria-expanded:bg-accent"
                  disabled={createServer.isPending}
                  id={`${formId}-transport`}
                  onValueChange={(next) =>
                    handleTransportChange(next as AgentMcpTransport)
                  }
                  value={transport}
                  variant="field"
                >
                  <SelectItem value="streamable_http">
                    {t(m.transportStreamableHttp)}
                  </SelectItem>
                  <SelectItem value="sse">{t(m.transportSse)}</SelectItem>
                  <SelectItem value="stdio">{t(m.transportStdio)}</SelectItem>
                </Select>
              </div>

              {transport === "stdio" ? (
                <>
                  <div className="flex flex-col gap-1">
                    <label
                      htmlFor={`${formId}-command`}
                      className="font-medium text-foreground"
                    >
                      {t(m.commandLabel)}
                    </label>
                    <Select
                      aria-label={t(m.commandLabel)}
                      className="min-h-0 h-8 w-full rounded-md border border-input bg-background px-2.5 py-0 text-xs hover:border-border-hover hover:bg-accent focus-visible:border-foreground/70 aria-expanded:border-foreground/70 aria-expanded:bg-accent"
                      disabled={createServer.isPending}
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
                      <span className="font-medium text-foreground">
                        {t(settingsToolsMessages.mcpArgsLabel)}
                      </span>
                      <Button
                        data-testid="agent-mcp-args-add-btn"
                        disabled={
                          createServer.isPending ||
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
                        <Icon icon={PlusSignIcon} size={12} />
                        {t(settingsToolsMessages.mcpArgsAddButton)}
                      </Button>
                    </div>
                    {argsList.length === 0 ? (
                      <p className="text-[11px] text-muted-foreground">
                        {t(settingsToolsMessages.mcpArgsEmptyHint)}
                      </p>
                    ) : (
                      <div className="flex flex-col gap-1.5">
                        {argsList.map((arg, index) => (
                          <div
                            className="flex items-center gap-1.5"
                            key={index}
                          >
                            <input
                              aria-label={`${t(settingsToolsMessages.mcpArgsLabel)} ${index + 1}`}
                              className="h-8 min-w-0 flex-1 rounded-md border border-border bg-background px-2.5 font-mono text-xs text-foreground focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-app-focus disabled:opacity-60"
                              data-testid={`agent-mcp-arg-input-${index}`}
                              onChange={(event) => {
                                const nextVal = event.target.value;
                                touchDraft();
                                setArgsList((prev) =>
                                  prev.map((item, i) =>
                                    i === index ? nextVal : item,
                                  ),
                                );
                              }}
                              placeholder={t(
                                settingsToolsMessages.mcpArgsPlaceholder,
                              )}
                              type="text"
                              value={arg}
                            />
                            <Button
                              aria-label={t(
                                settingsToolsMessages.mcpArgsRemoveButton,
                                { index: index + 1 },
                              )}
                              data-testid={`agent-mcp-arg-remove-${index}`}
                              data-voice-risk="never"
                              disabled={createServer.isPending}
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
                              <Icon icon={Cancel01Icon} size={13} />
                            </Button>
                          </div>
                        ))}
                      </div>
                    )}
                    {hasSuspiciousSecretArgs(argsList) ? (
                      <p
                        className="text-[11px] text-(--app-status-warning-text)"
                        data-testid="agent-mcp-args-secret-warning"
                        role="status"
                      >
                        {t(settingsToolsMessages.mcpArgsSecretWarning)}
                      </p>
                    ) : null}
                  </div>
                </>
              ) : (
                <>
                  <div className="flex flex-col gap-1">
                    <label
                      htmlFor={`${formId}-url`}
                      className="font-medium text-foreground"
                    >
                      {t(m.urlLabel)}
                    </label>
                    <input
                      id={`${formId}-url`}
                      type="url"
                      value={url}
                      onChange={(event) => handleUrlChange(event.target.value)}
                      placeholder={t(m.urlPlaceholder)}
                      className="h-8 rounded-md border border-border bg-background px-2.5 text-xs text-foreground focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-app-focus disabled:opacity-60"
                    />
                    {urlHasQueryParams(url) ? (
                      <p
                        className="text-[11px] text-(--app-status-warning-text)"
                        data-testid="agent-mcp-url-query-notice"
                        role="status"
                      >
                        {t(settingsToolsMessages.mcpUrlQueryNotice)}
                      </p>
                    ) : null}
                  </div>
                  <div className="flex flex-col gap-1">
                    <label
                      htmlFor={`${formId}-bearer`}
                      className="font-medium text-foreground"
                    >
                      {t(m.bearerTokenLabel)}
                    </label>
                    <input
                      id={`${formId}-bearer`}
                      type="password"
                      autoComplete="new-password"
                      value={bearerToken}
                      onChange={(event) => {
                        const next = event.target.value;
                        setBearerToken(next);
                        syncCredentialEndpoint(next, headerName, headerValue);
                      }}
                      placeholder={t(m.bearerTokenPlaceholder)}
                      className="h-8 rounded-md border border-border bg-background px-2.5 text-xs text-foreground focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-app-focus disabled:opacity-60"
                    />
                  </div>
                  <div className="grid grid-cols-1 items-end gap-2 @min-[340px]/mcp:grid-cols-2">
                    <div className="flex flex-col gap-1">
                      <label
                        htmlFor={`${formId}-header-name`}
                        className="font-medium text-foreground"
                      >
                        {t(m.headerNameLabel)}
                      </label>
                      <input
                        id={`${formId}-header-name`}
                        type="text"
                        value={headerName}
                        onChange={(event) => {
                          const next = event.target.value;
                          setHeaderName(next);
                          syncCredentialEndpoint(
                            bearerToken,
                            next,
                            headerValue,
                          );
                        }}
                        placeholder={t(m.headerNamePlaceholder)}
                        className="h-8 rounded-md border border-border bg-background px-2.5 text-xs text-foreground focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-app-focus disabled:opacity-60"
                      />
                    </div>
                    <div className="flex flex-col gap-1">
                      <label
                        htmlFor={`${formId}-header-value`}
                        className="font-medium text-foreground"
                      >
                        {t(m.headerValueLabel)}
                      </label>
                      <input
                        id={`${formId}-header-value`}
                        type="password"
                        autoComplete="new-password"
                        value={headerValue}
                        onChange={(event) => {
                          const next = event.target.value;
                          setHeaderValue(next);
                          syncCredentialEndpoint(bearerToken, headerName, next);
                        }}
                        className="h-8 rounded-md border border-border bg-background px-2.5 text-xs text-foreground focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-app-focus disabled:opacity-60"
                      />
                    </div>
                  </div>
                </>
              )}

              <p className="text-[11px] leading-relaxed text-muted-foreground">
                {t(m.secretNotice)}
              </p>
            </fieldset>

            <div className="flex justify-end gap-2">
              <Button
                disabled={createServer.isPending}
                size="compact"
                tone="ghost"
                type="button"
                onClick={resetAddForm}
              >
                {t(m.cancelAdd)}
              </Button>
              <Button
                size="compact"
                type="submit"
                disabled={createServer.isPending}
              >
                {createServer.isPending ? t(m.savingServer) : t(m.saveServer)}
              </Button>
            </div>
          </form>
        </div>
      ) : null}

      <SettingsGroup>
        <SettingsRow>
          <div className="min-w-0 flex-1">
            <p className="text-sm font-medium leading-5 text-app-ink">
              {t(m.inheritSharedLabel)}
            </p>
            <p className="mt-px text-xs leading-4 text-app-muted">
              {t(m.inheritSharedHint)}
            </p>
          </div>
          <input
            type="checkbox"
            aria-label={t(m.inheritSharedLabel)}
            checked={Boolean(data?.inherit_shared_mcps)}
            disabled={updateInherit.isPending}
            onChange={(event) => {
              if (updatingInheritRef.current || updateInherit.isPending) return;
              updatingInheritRef.current = true;
              updateInherit.mutate(event.target.checked);
            }}
            className="agent-connector-switch"
          />
        </SettingsRow>

        {agentServers.length === 0 && inheritedServers.length === 0 ? (
          <SettingsRow icon={<Icon icon={PlugSocketIcon} size={16} />}>
            <p className="min-w-0 flex-1 text-sm font-medium leading-5 text-app-muted">
              {t(m.empty)}
            </p>
          </SettingsRow>
        ) : (
          <>
            {agentServers.map((server) => {
              const allowedByPolicy = isMcpServerNameAllowedByPolicy(
                effectivePolicy,
                server.name,
              );
              const enableBlockedByPolicy = !server.enabled && !allowedByPolicy;
              return (
                <McpServerRow
                  key={server.mcp_server_id}
                  server={server}
                  busy={toggleServer.isPending || deleteServer.isPending}
                  enableBlockedByPolicy={enableBlockedByPolicy}
                  onToggle={(enabled) => {
                    if (enabled && !allowedByPolicy) {
                      return;
                    }
                    if (
                      togglingRef.current ||
                      deletingRef.current ||
                      toggleServer.isPending ||
                      deleteServer.isPending
                    ) {
                      return;
                    }
                    togglingRef.current = true;
                    toggleServer.mutate({
                      serverId: server.mcp_server_id,
                      enabled,
                    });
                  }}
                  onDelete={() => {
                    deleteServer.reset();
                    setPendingDeleteServer(server);
                  }}
                />
              );
            })}
            {inheritedServers.map((server) => (
              <McpServerRow
                key={`shared-${server.mcp_server_id}`}
                server={server}
                shared
                busy={false}
              />
            ))}
          </>
        )}
      </SettingsGroup>

      {pendingDeleteServer ? (
        <ConfirmDialog
          confirmLabel={t(m.removeConfirmAction)}
          confirmTone="danger"
          description={t(m.removeConfirmDescription, {
            name: pendingDeleteServer.name,
          })}
          error={
            deleteServer.isError
              ? deleteServer.error instanceof Error
                ? deleteServer.error.message
                : t(m.removeFailed)
              : null
          }
          onCancel={() => {
            if (deletingRef.current || deleteServer.isPending) return;
            deleteServer.reset();
            setPendingDeleteServer(null);
          }}
          onConfirm={() => {
            if (deletingRef.current || deleteServer.isPending) return;
            deletingRef.current = true;
            deleteServer.mutate(pendingDeleteServer.mcp_server_id);
          }}
          pending={deleteServer.isPending}
          returnFocusTo={() =>
            sectionRef.current?.querySelector<HTMLElement>(
              "button:not([disabled])",
            ) ?? null
          }
          title={t(m.removeConfirmTitle, { name: pendingDeleteServer.name })}
        />
      ) : null}
    </section>
  );
}

function formatMcpTransportLabel(
  transport: string | undefined,
  t: Translate,
): string {
  switch (transport) {
    case "streamable_http":
      return "HTTP";
    case "sse":
      return "SSE";
    case "stdio":
      return "Stdio";
    default: {
      const normalized = typeof transport === "string" ? transport.trim() : "";
      return normalized
        ? t(m.transportCustom, { transport: normalized })
        : t(m.transportUnknown);
    }
  }
}

function McpServerRow({
  server,
  shared = false,
  busy,
  enableBlockedByPolicy = false,
  onToggle,
  onDelete,
}: {
  server: AgentMcpServer;
  shared?: boolean;
  busy: boolean;
  enableBlockedByPolicy?: boolean;
  onToggle?: (enabled: boolean) => void;
  onDelete?: () => void;
}) {
  const t = useT();
  const safeEndpoint = formatSafeMcpEndpoint(server);
  const target = safeEndpoint.primary;
  const secretPreviews = Array.isArray(server.secret_previews)
    ? server.secret_previews
    : [];
  const transportLabel = formatMcpTransportLabel(server.transport, t);

  return (
    <SettingsRow icon={<Icon icon={PlugSocketIcon} size={16} />}>
      <div className="min-w-0 flex-1">
        <div className="flex flex-wrap items-center gap-1.5">
          <span className="truncate text-[13px] font-medium text-foreground">
            {server.name}
          </span>
          <span className="rounded bg-muted px-1.5 py-0.5 text-[10px] font-medium text-muted-foreground">
            {transportLabel}
          </span>
          {safeEndpoint.argCount > 0 ? (
            <span className="rounded bg-muted px-1.5 py-0.5 text-[10px] font-medium text-muted-foreground">
              {t(settingsToolsMessages.mcpArgsRedactedCount, {
                count: safeEndpoint.argCount,
              })}
            </span>
          ) : null}
          {safeEndpoint.redactedQuery ? (
            <span className="rounded bg-muted px-1.5 py-0.5 text-[10px] font-medium text-muted-foreground">
              {t(settingsToolsMessages.mcpUrlQueryRedactedBadge)}
            </span>
          ) : null}
          {shared ? (
            <span className="rounded bg-muted px-1.5 py-0.5 text-[10px] font-medium text-muted-foreground">
              {t(m.sharedBadge)}
            </span>
          ) : null}
          {server.auth_configured ? (
            <span className="rounded bg-[var(--app-status-success-surface)] px-1.5 py-0.5 text-[10px] font-medium text-app-success">
              {t(m.authConfigured)}
            </span>
          ) : null}
          {enableBlockedByPolicy ? (
            <span
              className="rounded bg-(--app-status-warning-surface) px-1.5 py-0.5 text-[10px] font-medium text-(--app-status-warning-text)"
              data-testid={`agent-mcp-policy-blocked-${server.mcp_server_id}`}
            >
              {t(settingsToolsMessages.mcpRowBlockedByPolicy)}
            </span>
          ) : null}
        </div>
        {target ? (
          <p className="truncate font-mono text-[11px] text-muted-foreground">
            {target}
          </p>
        ) : null}
        {secretPreviews.length > 0 ? (
          <div className="mt-1 flex flex-wrap gap-1">
            {secretPreviews.map((preview) => (
              <span
                key={`${preview.kind}-${preview.key}`}
                className="rounded border border-border/70 bg-muted/40 px-1.5 py-0.5 font-mono text-[10px] text-muted-foreground"
              >
                {preview.key}: {preview.masked_preview}
              </span>
            ))}
          </div>
        ) : null}
      </div>

      {!shared && onToggle && onDelete ? (
        <div className="flex shrink-0 items-center gap-1.5">
          <Button
            size="compact"
            tone="ghost"
            data-voice-risk="confirm"
            disabled={busy || enableBlockedByPolicy}
            title={
              enableBlockedByPolicy
                ? t(settingsToolsMessages.mcpRowBlockedByPolicy)
                : undefined
            }
            aria-label={t(server.enabled ? m.disableServer : m.enableServer, {
              name: server.name,
            })}
            onClick={() => onToggle(!server.enabled)}
          >
            {server.enabled ? t(m.enabled) : t(m.disabled)}
          </Button>
          <Button
            size="compact"
            tone="ghost"
            disabled={busy}
            data-voice-risk="never"
            aria-label={t(m.removeServer, { name: server.name })}
            onClick={onDelete}
          >
            <Icon icon={Delete02Icon} size={14} />
          </Button>
        </div>
      ) : null}
    </SettingsRow>
  );
}
