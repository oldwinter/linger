import {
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
  extractUrlOrigin,
  formatSafeMcpEndpoint,
  isMcpServerNameAllowedByPolicy,
  type EffectiveMcpPolicy,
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
  const lastUrlOriginRef = useRef("");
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
  const [argsText, setArgsText] = useState("");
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

  const effectivePolicy: EffectiveMcpPolicy = enterpriseMcpPolicy ?? {
    mode: "unrestricted",
    allowedServers: [],
  };
  const externalMcpDisabled = effectivePolicy.mode === "disabled";

  const createServer = useMutation({
    mutationFn: (body: components["schemas"]["AgentMcpServerCreateRequest"]) =>
      teamHubData(
        client.api.POST("/v0/tenants/{tenantId}/agents/{agentId}/mcp-servers", {
          params: { path: { tenantId, agentId } },
          body,
        }),
      ),
    onSuccess: async () => {
      await invalidate();
      resetAddForm();
    },
    onSettled: () => {
      creatingRef.current = false;
    },
  });

  function resetAddForm() {
    setName("");
    setTransport("streamable_http");
    setUrl("");
    setBearerToken("");
    setHeaderName("");
    setHeaderValue("");
    setCommand("uvx");
    setArgsText("");
    setValidationError(null);
    lastUrlOriginRef.current = "";
    createServer.reset();
    setShowAdd(false);
  }

  function handleTransportChange(next: AgentMcpTransport) {
    if (next !== transport) {
      setBearerToken("");
      setHeaderName("");
      setHeaderValue("");
      lastUrlOriginRef.current = "";
      setValidationError(null);
    }
    setTransport(next);
  }

  function handleUrlChange(nextUrl: string) {
    const nextOrigin = extractUrlOrigin(nextUrl);
    if (
      lastUrlOriginRef.current &&
      nextOrigin !== lastUrlOriginRef.current &&
      (bearerToken || headerValue)
    ) {
      setBearerToken("");
      setHeaderName("");
      setHeaderValue("");
    }
    if (nextOrigin) {
      lastUrlOriginRef.current = nextOrigin;
    } else if (!nextUrl.trim()) {
      lastUrlOriginRef.current = "";
    }
    setUrl(nextUrl);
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
    const trimmedName = name.trim();
    if (!trimmedName) {
      setValidationError(t(m.nameRequired));
      return;
    }
    if (!isMcpServerNameAllowedByPolicy(effectivePolicy, trimmedName)) {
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
      const args = argsText
        .trim()
        .split(/\s+/u)
        .filter((part) => part.length > 0);
      creatingRef.current = true;
      createServer.mutate({
        name: trimmedName,
        transport: "stdio",
        command: trimmedCommand,
        args,
        enabled: true,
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
      name: trimmedName,
      transport,
      url: urlResult.value,
      ...(Object.keys(headers).length > 0 ? { headers } : {}),
      enabled: true,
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
              size="compact"
              tone={showAdd ? "ghost" : "secondary"}
              onClick={() => {
                if (showAdd) {
                  resetAddForm();
                } else {
                  setValidationError(null);
                  setShowAdd(true);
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
                onChange={(event) => setName(event.target.value)}
                placeholder={t(m.namePlaceholder)}
                className="h-8 rounded-md border border-border bg-background px-2.5 text-xs text-foreground focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-app-focus"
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
                    htmlFor={`${formId}-args`}
                    className="font-medium text-foreground"
                  >
                    {t(m.argsLabel)}
                  </label>
                  <input
                    id={`${formId}-args`}
                    type="text"
                    value={argsText}
                    onChange={(event) => setArgsText(event.target.value)}
                    placeholder={t(m.argsPlaceholder)}
                    className="h-8 rounded-md border border-border bg-background px-2.5 text-xs text-foreground focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-app-focus"
                  />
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
                    className="h-8 rounded-md border border-border bg-background px-2.5 text-xs text-foreground focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-app-focus"
                  />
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
                    onChange={(event) => setBearerToken(event.target.value)}
                    placeholder={t(m.bearerTokenPlaceholder)}
                    className="h-8 rounded-md border border-border bg-background px-2.5 text-xs text-foreground focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-app-focus"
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
                      onChange={(event) => setHeaderName(event.target.value)}
                      placeholder={t(m.headerNamePlaceholder)}
                      className="h-8 rounded-md border border-border bg-background px-2.5 text-xs text-foreground focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-app-focus"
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
                      onChange={(event) => setHeaderValue(event.target.value)}
                      className="h-8 rounded-md border border-border bg-background px-2.5 text-xs text-foreground focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-app-focus"
                    />
                  </div>
                </div>
              </>
            )}

            <p className="text-[11px] leading-relaxed text-muted-foreground">
              {t(m.secretNotice)}
            </p>

            <div className="flex justify-end gap-2">
              <Button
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
            {agentServers.map((server) => (
              <McpServerRow
                key={server.mcp_server_id}
                server={server}
                busy={toggleServer.isPending || deleteServer.isPending}
                onToggle={(enabled) => {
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
            ))}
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
  onToggle,
  onDelete,
}: {
  server: AgentMcpServer;
  shared?: boolean;
  busy: boolean;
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
            disabled={busy}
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
