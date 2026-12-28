import "@/app/library-surface.css";
import {
  Activity01Icon,
  Add01Icon,
  Cancel01Icon,
  ClipboardCopyIcon,
  Delete02Icon,
  Key01Icon,
  LockIcon,
  PencilEdit01Icon,
  RefreshIcon,
  RotateClockwiseIcon,
  Tick02Icon,
  WebhookIcon,
} from "@hugeicons/core-free-icons";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useMemo, useRef, useState } from "react";
import { useParams } from "react-router";

import { Button } from "@/components/ui/button";
import { ConfirmDialog } from "@/components/ui/confirm-dialog";
import { Icon } from "@/components/ui/icon";
import { Skeleton } from "@/components/ui/skeleton";
import { StatusPill } from "@/components/ui/status-pill";
import { teamHubData, teamHubDone } from "@/features/teamhub/teamhub-api";
import { useTeamHubRuntime } from "@/features/teamhub/teamhub-runtime";
import { commonMessages } from "@/i18n/common.messages";
import { useTranslation } from "@/i18n/use-translation";
import { uxA11yW1Messages as a11y } from "@/i18n/ux-a11y-w1.messages";
import { compactAriaTarget } from "@/lib/aria-target";
import { writeClipboardText } from "@/lib/clipboard";
import { cn } from "@/lib/cn";
import { formatUpdatedAt } from "@/lib/date-format";

import { WebhookDeliveriesPanel } from "./webhook-deliveries-panel";
import {
  WebhookFormDialog,
  type WebhookAgentOption,
  type WebhookRoomOption,
} from "./webhook-form-dialog";
import {
  buildWebhookCallbackUrl,
  formatRedactedWhereRuleSummary,
  WEBHOOK_ADAPTER_LABELS,
  WEBHOOK_ADAPTER_SIGNATURE_HINTS,
  webhooksListQueryOptions,
  webhooksQueryKey,
  type WebhookCreateRequest,
  type WebhookEndpoint,
  type WebhookEndpointWithSecret,
  type WebhookUpdateRequest,
} from "./webhook-queries";
import { webhooksMessages as m } from "./webhooks.messages";

export interface WebhooksManagementSectionProps {
  readonly tenantId?: string;
  readonly searchQuery?: string;
  readonly enabledOnly?: boolean;
  readonly className?: string;
}

interface RevealedSecretState {
  readonly reason: "created" | "rotated";
  readonly endpoint: WebhookEndpoint;
  readonly secret: string;
}

interface SectionNotice {
  readonly tone: "success" | "danger";
  readonly text: string;
}

interface PendingRuleRemoval {
  readonly endpoint: WebhookEndpoint;
  readonly isLastRule: boolean;
  readonly ruleIndex: number;
  readonly ruleSummary: string;
}

const EMPTY_WEBHOOK_ENDPOINTS: readonly WebhookEndpoint[] = [];

function isPositiveInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value > 0;
}

function webhookDialogTargetName(endpoint: WebhookEndpoint): string {
  return typeof endpoint.name === "string" && endpoint.name.trim().length > 0
    ? endpoint.name
    : endpoint.id;
}

export function WebhooksManagementSection({
  tenantId: explicitTenantId,
  searchQuery = "",
  enabledOnly = false,
  className,
}: WebhooksManagementSectionProps) {
  const { client } = useTeamHubRuntime();
  const queryClient = useQueryClient();
  const translation = useTranslation();
  const { t } = translation;
  const params = useParams<{ tenantId?: string }>();
  const routeTenantId = explicitTenantId ?? params.tenantId;

  const tenantsQuery = useQuery({
    enabled: !routeTenantId,
    queryFn: () => teamHubData(client.api.GET("/v0/tenants")),
    queryKey: ["teamhub", "tenants", "webhooks-fallback"],
    retry: false,
    staleTime: 60_000,
  });
  const fallbackTenants = Array.isArray(tenantsQuery.data?.items)
    ? tenantsQuery.data.items.filter(
        (tenant): tenant is NonNullable<typeof tenant> =>
          Boolean(tenant) && typeof tenant === "object",
      )
    : [];
  const tenantId = routeTenantId ?? fallbackTenants[0]?.id ?? "";

  const webhooksQuery = useQuery(
    webhooksListQueryOptions(client.api, tenantId),
  );

  const roomsQuery = useQuery({
    enabled: tenantId.length > 0,
    queryFn: () =>
      teamHubData(
        client.api.GET("/v0/tenants/{tenantId}/rooms", {
          params: { path: { tenantId }, query: { limit: 100 } },
        }),
      ),
    queryKey: ["teamhub", tenantId, "webhooks", "rooms"],
    retry: false,
    staleTime: 60_000,
  });

  const agentsQuery = useQuery({
    enabled: tenantId.length > 0,
    queryFn: () =>
      teamHubData(
        client.api.GET("/v0/tenants/{tenantId}/agents", {
          params: { path: { tenantId }, query: { limit: 100 } },
        }),
      ),
    queryKey: ["teamhub", tenantId, "webhooks", "agents"],
    retry: false,
    staleTime: 60_000,
  });

  const rooms = useMemo<readonly WebhookRoomOption[]>(
    () =>
      (Array.isArray(roomsQuery.data?.items) ? roomsQuery.data.items : [])
        .filter(
          (room): room is NonNullable<typeof room> =>
            Boolean(room) &&
            typeof room === "object" &&
            typeof room.id === "string",
        )
        .map((room) => ({
          id: room.id,
          name: typeof room.name === "string" ? room.name : room.id,
        })),
    [roomsQuery.data?.items],
  );

  const agents = useMemo<readonly WebhookAgentOption[]>(
    () =>
      (Array.isArray(agentsQuery.data?.items) ? agentsQuery.data.items : [])
        .filter(
          (agent): agent is NonNullable<typeof agent> =>
            Boolean(agent) &&
            typeof agent === "object" &&
            Boolean(agent.actor) &&
            typeof agent.actor === "object" &&
            typeof agent.actor.id === "string",
        )
        .map((agent) => ({
          displayName:
            typeof agent.actor.display_name === "string"
              ? agent.actor.display_name
              : agent.actor.id,
          id: agent.actor.id,
        })),
    [agentsQuery.data?.items],
  );

  const roomNameById = useMemo(
    () => new Map(rooms.map((room) => [room.id, room.name])),
    [rooms],
  );
  const agentNameById = useMemo(
    () => new Map(agents.map((agent) => [agent.id, agent.displayName])),
    [agents],
  );

  const [createOpen, setCreateOpen] = useState(false);
  const [editingEndpoint, setEditingEndpoint] =
    useState<WebhookEndpoint | null>(null);
  const [formError, setFormError] = useState<string | null>(null);
  const [revealedSecret, setRevealedSecret] =
    useState<RevealedSecretState | null>(null);
  const [rotatingEndpoint, setRotatingEndpoint] =
    useState<WebhookEndpoint | null>(null);
  const [rotateError, setRotateError] = useState<string | null>(null);
  const [deletingEndpoint, setDeletingEndpoint] =
    useState<WebhookEndpoint | null>(null);
  const [deleteError, setDeleteError] = useState<string | null>(null);
  const [removingRule, setRemovingRule] = useState<PendingRuleRemoval | null>(
    null,
  );
  const [removeRuleError, setRemoveRuleError] = useState<string | null>(null);
  const [expandedDeliveriesId, setExpandedDeliveriesId] = useState<
    string | null
  >(null);
  const [copiedTarget, setCopiedTarget] = useState<string | null>(null);
  const [notice, setNotice] = useState<SectionNotice | null>(null);
  const copyTimerRef = useRef<number | null>(null);
  const mountedRef = useRef(true);
  const copyRequestIdRef = useRef(0);
  const createSubmittingRef = useRef(false);
  const updateSubmittingRef = useRef(false);
  const rotateSubmittingRef = useRef(false);
  const deleteSubmittingRef = useRef(false);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current);
        copyTimerRef.current = null;
      }
    };
  }, []);

  async function copyWithFeedback(key: string, value: string) {
    const requestId = ++copyRequestIdRef.current;
    try {
      await writeClipboardText(value);
      if (!mountedRef.current || copyRequestIdRef.current !== requestId) return;
      setCopiedTarget(key);
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current);
        copyTimerRef.current = null;
      }
      copyTimerRef.current = window.setTimeout(() => {
        copyTimerRef.current = null;
        if (!mountedRef.current || copyRequestIdRef.current !== requestId) {
          return;
        }
        setCopiedTarget((current) => (current === key ? null : current));
      }, 2000);
    } catch {
      if (!mountedRef.current || copyRequestIdRef.current !== requestId) return;
      setNotice({ text: t(commonMessages.copyFailed), tone: "danger" });
    }
  }

  function replaceCachedEndpoint(updated: WebhookEndpoint) {
    queryClient.setQueryData<{ items: WebhookEndpoint[] }>(
      webhooksQueryKey(tenantId),
      (current) => {
        const existingItems = Array.isArray(current?.items)
          ? current.items.filter(
              (item): item is WebhookEndpoint =>
                Boolean(item) && typeof item === "object",
            )
          : [];
        const exists = existingItems.some((item) => item.id === updated.id);
        return {
          items: exists
            ? existingItems.map((item) =>
                item.id === updated.id ? updated : item,
              )
            : [updated, ...existingItems],
        };
      },
    );
  }

  const createMutation = useMutation({
    mutationFn: (body: WebhookCreateRequest) =>
      teamHubData<WebhookEndpointWithSecret>(
        client.api.POST("/v0/tenants/{tenantId}/webhooks", {
          body,
          params: { path: { tenantId } },
        }),
      ),
    onError: (error) => {
      setFormError(error instanceof Error ? error.message : t(m.actionFailed));
    },
    onSuccess: (created) => {
      // Reveal the one-time signing secret and close the dialog before mutating
      // the list cache so the secret can never be lost to an unexpected cache shape.
      setCreateOpen(false);
      setFormError(null);
      setNotice(null);
      setRevealedSecret({
        endpoint: created.endpoint,
        reason: "created",
        secret: created.secret,
      });
      replaceCachedEndpoint(created.endpoint);
    },
  });

  const updateMutation = useMutation({
    mutationFn: (input: {
      hookId: string;
      body: WebhookUpdateRequest;
      noticeText: string;
    }) =>
      teamHubData<WebhookEndpoint>(
        client.api.PATCH("/v0/tenants/{tenantId}/webhooks/{hookId}", {
          body: input.body,
          params: { path: { hookId: input.hookId, tenantId } },
        }),
      ).then((endpoint) => ({ endpoint, noticeText: input.noticeText })),
    onError: (error) => {
      const message =
        error instanceof Error ? error.message : t(m.actionFailed);
      if (editingEndpoint) {
        setFormError(message);
      } else if (removingRule) {
        setRemoveRuleError(message);
      } else {
        setNotice({ text: message, tone: "danger" });
      }
    },
    onSuccess: ({ endpoint, noticeText }) => {
      replaceCachedEndpoint(endpoint);
      setEditingEndpoint(null);
      setFormError(null);
      setRemovingRule(null);
      setRemoveRuleError(null);
      setNotice({ text: noticeText, tone: "success" });
    },
  });

  const rotateMutation = useMutation({
    mutationFn: (hookId: string) =>
      teamHubData<WebhookEndpointWithSecret>(
        client.api.POST(
          "/v0/tenants/{tenantId}/webhooks/{hookId}/rotate-secret",
          {
            params: { path: { hookId, tenantId } },
          },
        ),
      ),
    onError: (error) => {
      setRotateError(
        error instanceof Error ? error.message : t(m.actionFailed),
      );
    },
    onSuccess: (rotated) => {
      setRotatingEndpoint(null);
      setRotateError(null);
      setNotice(null);
      setRevealedSecret({
        endpoint: rotated.endpoint,
        reason: "rotated",
        secret: rotated.secret,
      });
      replaceCachedEndpoint(rotated.endpoint);
    },
  });

  const deleteMutation = useMutation({
    mutationFn: (hookId: string) =>
      teamHubDone(
        client.api.DELETE("/v0/tenants/{tenantId}/webhooks/{hookId}", {
          params: { path: { hookId, tenantId } },
        }),
      ).then(() => hookId),
    onError: (error) => {
      setDeleteError(
        error instanceof Error ? error.message : t(m.actionFailed),
      );
    },
    onSuccess: (deletedId) => {
      queryClient.setQueryData<{ items: WebhookEndpoint[] }>(
        webhooksQueryKey(tenantId),
        (current) => {
          const existingItems = Array.isArray(current?.items)
            ? current.items.filter(
                (item): item is WebhookEndpoint =>
                  Boolean(item) && typeof item === "object",
              )
            : [];
          return {
            items: existingItems.filter((item) => item.id !== deletedId),
          };
        },
      );
      setDeletingEndpoint(null);
      setDeleteError(null);
      setExpandedDeliveriesId((current) =>
        current === deletedId ? null : current,
      );
      setRevealedSecret((current) =>
        current?.endpoint.id === deletedId ? null : current,
      );
      setNotice({ text: t(m.webhookDeletedNotice), tone: "success" });
    },
  });

  async function handleCreateWebhook(body: WebhookCreateRequest) {
    if (createSubmittingRef.current || createMutation.isPending) return;
    createSubmittingRef.current = true;
    try {
      await createMutation.mutateAsync(body);
    } catch {
      // Error feedback is handled by createMutation.onError.
    } finally {
      createSubmittingRef.current = false;
    }
  }

  async function handleUpdateWebhook(input: {
    hookId: string;
    body: WebhookUpdateRequest;
    noticeText: string;
  }) {
    if (updateSubmittingRef.current || updateMutation.isPending) return;
    updateSubmittingRef.current = true;
    try {
      await updateMutation.mutateAsync(input);
    } catch {
      // Error feedback is handled by updateMutation.onError.
    } finally {
      updateSubmittingRef.current = false;
    }
  }

  async function handleRotateSecret(hookId: string) {
    if (rotateSubmittingRef.current || rotateMutation.isPending) return;
    rotateSubmittingRef.current = true;
    try {
      await rotateMutation.mutateAsync(hookId);
    } catch {
      // Error feedback is handled by rotateMutation.onError.
    } finally {
      rotateSubmittingRef.current = false;
    }
  }

  async function handleDeleteWebhook(hookId: string) {
    if (deleteSubmittingRef.current || deleteMutation.isPending) return;
    deleteSubmittingRef.current = true;
    try {
      await deleteMutation.mutateAsync(hookId);
    } catch {
      // Error feedback is handled by deleteMutation.onError.
    } finally {
      deleteSubmittingRef.current = false;
    }
  }

  const allEndpoints = useMemo(
    () =>
      Array.isArray(webhooksQuery.data?.items)
        ? webhooksQuery.data.items.filter(
            (endpoint): endpoint is WebhookEndpoint =>
              Boolean(endpoint) &&
              typeof endpoint === "object" &&
              typeof endpoint.id === "string",
          )
        : EMPTY_WEBHOOK_ENDPOINTS,
    [webhooksQuery.data?.items],
  );
  const normalizedSearch = searchQuery.trim().toLowerCase();
  const visibleEndpoints = useMemo(
    () =>
      allEndpoints.filter((endpoint) => {
        if (enabledOnly && !endpoint.enabled) return false;
        if (!normalizedSearch) return true;
        const roomName = endpoint.target_room_id
          ? (roomNameById.get(endpoint.target_room_id) ?? "")
          : "";
        const agentName = endpoint.target_agent_id
          ? (agentNameById.get(endpoint.target_agent_id) ?? "")
          : "";
        return (
          (typeof endpoint.name === "string"
            ? endpoint.name.toLowerCase().includes(normalizedSearch)
            : false) ||
          (typeof endpoint.adapter === "string"
            ? endpoint.adapter.toLowerCase().includes(normalizedSearch)
            : false) ||
          (typeof endpoint.ingest_path === "string"
            ? endpoint.ingest_path.toLowerCase().includes(normalizedSearch)
            : false) ||
          roomName.toLowerCase().includes(normalizedSearch) ||
          agentName.toLowerCase().includes(normalizedSearch)
        );
      }),
    [agentNameById, allEndpoints, enabledOnly, normalizedSearch, roomNameById],
  );

  function renderRoutingTarget(endpoint: WebhookEndpoint): string {
    const roomLabel = endpoint.target_room_id
      ? (roomNameById.get(endpoint.target_room_id) ?? endpoint.target_room_id)
      : "";
    const agentLabel = endpoint.target_agent_id
      ? (agentNameById.get(endpoint.target_agent_id) ??
        endpoint.target_agent_id)
      : "";
    if (roomLabel && agentLabel) {
      return t(m.routingTargetRoomAndAgent, {
        agent: agentLabel,
        room: roomLabel,
      });
    }
    if (roomLabel) {
      return t(m.routingTargetRoom, { room: roomLabel });
    }
    if (agentLabel) {
      return t(m.routingTargetAgent, { agent: agentLabel });
    }
    return t(m.routingPipelineDefault);
  }

  return (
    <section
      aria-label={t(m.sectionTitle)}
      className={cn("flex flex-col gap-4", className)}
      data-testid="webhooks-management-section"
    >
      <div className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
        <div className="min-w-0 flex-1">
          <h2 className="text-base font-semibold text-foreground">
            {t(m.sectionTitle)}
          </h2>
          <p className="mt-0.5 text-xs text-muted-foreground">
            {t(m.sectionSubtitle)}
          </p>
        </div>
        <div className="flex shrink-0 flex-wrap items-center gap-2">
          <Button
            aria-label={t(m.refresh)}
            loading={webhooksQuery.isFetching}
            onClick={() => void webhooksQuery.refetch()}
            size="compact"
            tone="secondary"
            type="button"
          >
            <Icon icon={RefreshIcon} size={13} />
            <span>{t(m.refresh)}</span>
          </Button>
          <Button
            data-testid="webhooks-create-btn"
            disabled={!tenantId}
            onClick={() => {
              setFormError(null);
              setCreateOpen(true);
            }}
            size="compact"
            tone="primary"
            type="button"
          >
            <Icon icon={Add01Icon} size={13} />
            <span>{t(m.newWebhook)}</span>
          </Button>
        </div>
      </div>

      {/* One-time signing secret banner shown after creation or secret rotation */}
      {revealedSecret ? (
        <div
          className="flex flex-col gap-2.5 rounded-xl border border-[var(--app-status-warning-border)] bg-[var(--app-status-warning-surface)] p-4 text-xs text-[var(--app-status-warning-text)]"
          data-testid="webhook-secret-reveal-banner"
          role="status"
        >
          <div className="flex items-start justify-between gap-3">
            <div className="flex items-start gap-2">
              <Icon className="mt-0.5 shrink-0" icon={Key01Icon} size={15} />
              <div>
                <h3 className="text-sm font-semibold">
                  {revealedSecret.reason === "created"
                    ? t(m.secretBannerTitleCreated)
                    : t(m.secretBannerTitleRotated)}
                </h3>
                <p className="mt-0.5 text-xs opacity-90">
                  {t(m.secretBannerWarning)}
                </p>
              </div>
            </div>
            <Button
              data-voice-risk="never"
              onClick={() => setRevealedSecret(null)}
              size="compact"
              tone="secondary"
              type="button"
            >
              {t(m.dismissSecret)}
            </Button>
          </div>

          <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
            <div className="flex flex-col gap-1">
              <span className="text-[11px] font-medium">
                {t(m.callbackUrlLabel)}
              </span>
              <div className="flex items-center gap-1.5 rounded-lg border border-border bg-card px-2.5 py-1.5 text-foreground">
                <code className="min-w-0 flex-1 truncate font-mono text-xs select-all">
                  {buildWebhookCallbackUrl(revealedSecret.endpoint.ingest_path)}
                </code>
                <Button
                  onClick={() =>
                    void copyWithFeedback(
                      `banner-url:${revealedSecret.endpoint.id}`,
                      buildWebhookCallbackUrl(
                        revealedSecret.endpoint.ingest_path,
                      ),
                    )
                  }
                  size="compact"
                  tone="secondary"
                  type="button"
                >
                  <Icon
                    icon={
                      copiedTarget ===
                      `banner-url:${revealedSecret.endpoint.id}`
                        ? Tick02Icon
                        : ClipboardCopyIcon
                    }
                    size={12}
                  />
                  <span>
                    {copiedTarget === `banner-url:${revealedSecret.endpoint.id}`
                      ? t(m.copiedUrl)
                      : t(m.copyUrl)}
                  </span>
                </Button>
              </div>
            </div>

            <div className="flex flex-col gap-1">
              <span className="text-[11px] font-medium">
                {t(m.secretLabel)}
              </span>
              <div className="flex items-center gap-1.5 rounded-lg border border-border bg-card px-2.5 py-1.5 text-foreground">
                <code
                  className="min-w-0 flex-1 truncate font-mono text-xs select-all"
                  data-testid="webhook-revealed-secret-value"
                >
                  {revealedSecret.secret}
                </code>
                <Button
                  data-testid="webhook-copy-secret-btn"
                  onClick={() =>
                    void copyWithFeedback(
                      `banner-secret:${revealedSecret.endpoint.id}`,
                      revealedSecret.secret,
                    )
                  }
                  size="compact"
                  tone="primary"
                  type="button"
                >
                  <Icon
                    icon={
                      copiedTarget ===
                      `banner-secret:${revealedSecret.endpoint.id}`
                        ? Tick02Icon
                        : ClipboardCopyIcon
                    }
                    size={12}
                  />
                  <span>
                    {copiedTarget ===
                    `banner-secret:${revealedSecret.endpoint.id}`
                      ? t(m.copiedSecret)
                      : t(m.copySecret)}
                  </span>
                </Button>
              </div>
            </div>
          </div>

          {Object.hasOwn(
            WEBHOOK_ADAPTER_SIGNATURE_HINTS,
            revealedSecret.endpoint.adapter,
          ) ? (
            <p className="text-[11px] opacity-90">
              {t(
                WEBHOOK_ADAPTER_SIGNATURE_HINTS[
                  revealedSecret.endpoint.adapter
                ],
              )}
            </p>
          ) : null}
        </div>
      ) : null}

      {notice ? (
        <div
          className={cn(
            "flex items-center justify-between gap-2 rounded-lg border px-3 py-2 text-xs",
            notice.tone === "success"
              ? "border-[var(--app-status-success-border)] bg-[var(--app-status-success-surface)] text-[var(--app-status-success-text)]"
              : "border-[var(--app-status-danger-border)] bg-[var(--app-status-danger-surface)] text-[var(--app-status-danger-text)]",
          )}
          role={notice.tone === "danger" ? "alert" : "status"}
        >
          <span className="min-w-0 flex-1 break-words">{notice.text}</span>
          <button
            aria-label={t(commonMessages.close)}
            className="shrink-0 rounded p-0.5 opacity-80 hover:opacity-100 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            data-voice-close
            onClick={() => setNotice(null)}
            type="button"
          >
            <Icon icon={Cancel01Icon} size={12} />
          </button>
        </div>
      ) : null}

      {(!tenantId && tenantsQuery.isPending) || webhooksQuery.isPending ? (
        <div
          aria-busy="true"
          aria-label={t(m.loadingWebhooks)}
          className="flex flex-col gap-3"
          role="status"
        >
          <Skeleton className="h-28 w-full rounded-xl" />
          <Skeleton className="h-28 w-full rounded-xl" />
        </div>
      ) : webhooksQuery.error ? (
        <div
          className="flex flex-col items-center gap-3 rounded-xl border border-[var(--app-status-danger-border)] bg-[var(--app-status-danger-surface)] px-4 py-8 text-center"
          role="alert"
        >
          <p className="text-sm text-[var(--app-status-danger-text)]">
            {webhooksQuery.error instanceof Error
              ? webhooksQuery.error.message
              : t(m.webhooksUnavailable)}
          </p>
          <Button
            onClick={() => void webhooksQuery.refetch()}
            size="compact"
            tone="secondary"
            type="button"
          >
            {t(commonMessages.retry)}
          </Button>
        </div>
      ) : allEndpoints.length === 0 ? (
        <div className="flex flex-col items-center gap-2.5 rounded-xl border border-dashed border-border bg-muted/15 px-6 py-12 text-center">
          <span className="grid size-10 place-items-center rounded-xl bg-muted text-muted-foreground">
            <Icon icon={WebhookIcon} size={20} />
          </span>
          <h3 className="text-sm font-semibold text-foreground">
            {t(m.emptyTitle)}
          </h3>
          <p className="max-w-md text-xs text-muted-foreground">
            {t(m.emptyBody)}
          </p>
          <Button
            className="mt-1"
            onClick={() => {
              setFormError(null);
              setCreateOpen(true);
            }}
            size="compact"
            tone="primary"
            type="button"
          >
            <Icon icon={Add01Icon} size={13} />
            <span>{t(m.createFirstWebhook)}</span>
          </Button>
        </div>
      ) : visibleEndpoints.length === 0 ? (
        <p
          className="py-10 text-center text-sm text-muted-foreground"
          role="status"
        >
          {enabledOnly && !normalizedSearch
            ? t(m.noEnabledWebhooks)
            : t(m.noMatchingWebhooks)}
        </p>
      ) : (
        <div className="flex flex-col gap-3">
          {visibleEndpoints.map((endpoint) => {
            const callbackUrl = buildWebhookCallbackUrl(endpoint.ingest_path);
            const urlCopyKey = `url:${endpoint.id}`;
            const endpointName = compactAriaTarget(endpoint.name);
            const whereRules = Array.isArray(endpoint.filters?.where)
              ? endpoint.filters.where.filter(
                  (rule): rule is NonNullable<typeof rule> =>
                    Boolean(rule) && typeof rule === "object",
                )
              : [];
            const pickFields = Array.isArray(endpoint.filters?.pick)
              ? endpoint.filters.pick.filter(
                  (field): field is string => typeof field === "string",
                )
              : [];
            const subjectFrom = endpoint.filters?.subject_from;
            const containsFilter = endpoint.filters?.contains;
            const hasSecretEpoch = isPositiveInteger(endpoint.secret_epoch);
            const hasRateLimit = isPositiveInteger(
              endpoint.rate_limit_per_hour,
            );
            const deliveriesOpen = expandedDeliveriesId === endpoint.id;
            const togglingThis =
              updateMutation.isPending &&
              updateMutation.variables?.hookId === endpoint.id;

            return (
              <article
                className="rounded-xl border border-border bg-card p-4 transition-colors"
                data-testid={`webhook-card-${endpoint.id}`}
                key={endpoint.id}
              >
                <div className="flex flex-wrap items-start justify-between gap-3">
                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-center gap-2">
                      <h3 className="truncate text-sm font-semibold text-foreground">
                        {endpoint.name}
                      </h3>
                      <StatusPill
                        tone={endpoint.enabled ? "success" : "neutral"}
                      >
                        {endpoint.enabled
                          ? t(m.statusEnabled)
                          : t(m.statusDisabled)}
                      </StatusPill>
                      <span className="rounded-md border border-border bg-muted/50 px-1.5 py-0.5 text-[11px] font-medium text-foreground">
                        {Object.hasOwn(WEBHOOK_ADAPTER_LABELS, endpoint.adapter)
                          ? t(WEBHOOK_ADAPTER_LABELS[endpoint.adapter])
                          : endpoint.adapter}
                      </span>
                      {hasSecretEpoch ? (
                        <span className="font-mono text-[11px] text-muted-foreground tabular-nums">
                          {t(m.secretEpochBadge, {
                            epoch: endpoint.secret_epoch,
                          })}
                        </span>
                      ) : null}
                      {hasRateLimit ? (
                        <span className="text-[11px] text-muted-foreground tabular-nums">
                          {t(m.rateLimitSummary, {
                            count: endpoint.rate_limit_per_hour,
                          })}
                        </span>
                      ) : null}
                    </div>

                    <div className="mt-1 flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted-foreground">
                      <span>{renderRoutingTarget(endpoint)}</span>
                      <span>
                        {whereRules.length > 0
                          ? t(m.filterRulesCount, { count: whereRules.length })
                          : t(m.filterRulesEmpty)}
                      </span>
                      {pickFields.length > 0 ? (
                        <span>
                          {t(m.pickFieldsCount, { count: pickFields.length })}
                        </span>
                      ) : null}
                      {subjectFrom ? (
                        <span className="font-mono text-[11px]">
                          {t(m.subjectFromLabel, {
                            path: subjectFrom,
                          })}
                        </span>
                      ) : null}
                      {containsFilter ? (
                        <span
                          className="text-[11px]"
                          data-testid={`webhook-contains-badge-${endpoint.id}`}
                        >
                          {t(m.containsConfiguredBadge)}
                        </span>
                      ) : null}
                      <span className="text-[11px]">
                        {t(m.updatedLabel, {
                          when: formatUpdatedAt(
                            endpoint.updated_at,
                            undefined,
                            translation,
                          ),
                        })}
                      </span>
                    </div>
                  </div>

                  <label className="inline-flex shrink-0 cursor-pointer items-center gap-2 text-xs text-muted-foreground">
                    <span className="sr-only">
                      {endpointName
                        ? t(m.toggleEnabledLabel, { name: endpointName })
                        : endpoint.enabled
                          ? t(m.statusEnabled)
                          : t(m.statusDisabled)}
                    </span>
                    <input
                      aria-label={
                        endpointName
                          ? t(m.toggleEnabledLabel, { name: endpointName })
                          : endpoint.enabled
                            ? t(m.statusEnabled)
                            : t(m.statusDisabled)
                      }
                      checked={endpoint.enabled}
                      className="agent-connector-switch"
                      data-voice-risk="never"
                      disabled={togglingThis}
                      onChange={(event) => {
                        const nextEnabled = event.target.checked;
                        void handleUpdateWebhook({
                          body: { enabled: nextEnabled },
                          hookId: endpoint.id,
                          noticeText: nextEnabled
                            ? t(m.webhookEnabledNotice)
                            : t(m.webhookDisabledNotice),
                        });
                      }}
                      role="switch"
                      type="checkbox"
                    />
                  </label>
                </div>

                {/* Callback URL bar (owner-only copy surface; never printed to Agent CLI) */}
                <div className="mt-3 flex flex-wrap items-center gap-2 rounded-lg border border-border bg-muted/30 px-2.5 py-1.5">
                  <span className="shrink-0 text-[11px] font-medium text-muted-foreground">
                    {t(m.callbackUrlLabel)}
                  </span>
                  <span
                    className="inline-flex shrink-0 items-center gap-1 rounded border border-border/80 bg-card px-1.5 py-0.5 text-[10px] font-medium text-muted-foreground"
                    data-testid={`webhook-ui-only-badge-${endpoint.id}`}
                  >
                    <Icon icon={LockIcon} size={10} />
                    <span>{t(m.callbackUrlUiOnlyBadge)}</span>
                  </span>
                  <code className="min-w-0 flex-1 truncate font-mono text-xs text-foreground select-all">
                    {callbackUrl}
                  </code>
                  <Button
                    aria-label={
                      endpointName
                        ? copiedTarget === urlCopyKey
                          ? t(m.copiedUrlFor, { name: endpointName })
                          : t(m.copyUrlFor, { name: endpointName })
                        : copiedTarget === urlCopyKey
                          ? t(m.copiedUrl)
                          : t(m.copyUrl)
                    }
                    className={
                      copiedTarget === urlCopyKey
                        ? "border-[var(--app-status-success-border)] bg-[var(--app-status-success-surface)] text-[var(--app-status-success-text)]"
                        : undefined
                    }
                    data-copied={copiedTarget === urlCopyKey ? "true" : "false"}
                    data-testid={`webhook-copy-url-${endpoint.id}`}
                    onClick={() =>
                      void copyWithFeedback(urlCopyKey, callbackUrl)
                    }
                    size="compact"
                    tone="secondary"
                    type="button"
                  >
                    <Icon
                      icon={
                        copiedTarget === urlCopyKey
                          ? Tick02Icon
                          : ClipboardCopyIcon
                      }
                      size={12}
                    />
                    <span>
                      {copiedTarget === urlCopyKey
                        ? t(m.copiedUrl)
                        : t(m.copyUrl)}
                    </span>
                  </Button>
                  <span className="sr-only" role="status">
                    {copiedTarget === urlCopyKey
                      ? endpointName
                        ? t(m.copiedUrlFor, { name: endpointName })
                        : t(m.copiedUrl)
                      : ""}
                  </span>
                </div>

                {/* Active declarative routing rules preview with quick-remove */}
                {whereRules.length > 0 ? (
                  <div className="mt-2.5 flex flex-wrap items-center gap-1.5">
                    {whereRules.map((rule, ruleIdx) => {
                      const rulePath = compactAriaTarget(rule.path);
                      return (
                        <span
                          className="inline-flex min-h-9 items-center gap-0.5 rounded-md border border-border bg-muted/40 pl-2 pr-0.5 font-mono text-[11px] text-foreground sm:min-h-7"
                          key={`${rule.path}-${rule.op}-${ruleIdx}`}
                        >
                          <span>{formatRedactedWhereRuleSummary(rule)}</span>
                          <button
                            aria-label={
                              rulePath
                                ? t(m.removeRule, { path: rulePath })
                                : t(m.removeRuleConfirmAction)
                            }
                            className="inline-flex size-9 shrink-0 items-center justify-center rounded text-muted-foreground transition-colors hover:bg-muted hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring sm:size-7"
                            data-voice-risk="never"
                            disabled={togglingThis}
                            onClick={() => {
                              setRemoveRuleError(null);
                              setRemovingRule({
                                endpoint,
                                isLastRule: whereRules.length === 1,
                                ruleIndex: ruleIdx,
                                ruleSummary:
                                  formatRedactedWhereRuleSummary(rule),
                              });
                            }}
                            type="button"
                          >
                            <Icon icon={Cancel01Icon} size={12} />
                          </button>
                        </span>
                      );
                    })}
                  </div>
                ) : null}

                {/* Endpoint management actions */}
                <div className="mt-3 flex flex-wrap items-center justify-between gap-2 border-t border-border pt-2.5">
                  <div className="flex flex-wrap items-center gap-1.5">
                    <Button
                      aria-label={
                        endpointName
                          ? t(a11y.editWebhookTarget, { name: endpointName })
                          : t(m.editWebhook)
                      }
                      onClick={() => {
                        setFormError(null);
                        setEditingEndpoint(endpoint);
                      }}
                      size="compact"
                      tone="secondary"
                      type="button"
                    >
                      <Icon icon={PencilEdit01Icon} size={12} />
                      <span>{t(m.editWebhook)}</span>
                    </Button>
                    <Button
                      aria-expanded={deliveriesOpen}
                      aria-label={
                        endpointName
                          ? t(
                              deliveriesOpen
                                ? a11y.hideDeliveriesTarget
                                : a11y.viewDeliveriesTarget,
                              { name: endpointName },
                            )
                          : t(
                              deliveriesOpen
                                ? m.hideDeliveries
                                : m.viewDeliveries,
                            )
                      }
                      data-testid={`webhook-deliveries-toggle-${endpoint.id}`}
                      onClick={() =>
                        setExpandedDeliveriesId((current) =>
                          current === endpoint.id ? null : endpoint.id,
                        )
                      }
                      size="compact"
                      tone="secondary"
                      type="button"
                    >
                      <Icon icon={Activity01Icon} size={12} />
                      <span>
                        {deliveriesOpen
                          ? t(m.hideDeliveries)
                          : t(m.viewDeliveries)}
                      </span>
                    </Button>
                    <Button
                      aria-label={
                        endpointName
                          ? t(a11y.rotateSecretTarget, { name: endpointName })
                          : t(m.rotateSecret)
                      }
                      data-testid={`webhook-rotate-${endpoint.id}`}
                      data-voice-risk="never"
                      onClick={() => {
                        setRotateError(null);
                        setRotatingEndpoint(endpoint);
                      }}
                      size="compact"
                      tone="secondary"
                      type="button"
                    >
                      <Icon icon={RotateClockwiseIcon} size={12} />
                      <span>{t(m.rotateSecret)}</span>
                    </Button>
                  </div>

                  <Button
                    aria-label={
                      endpointName
                        ? t(a11y.deleteWebhookTarget, { name: endpointName })
                        : t(m.deleteWebhook)
                    }
                    data-testid={`webhook-delete-${endpoint.id}`}
                    data-voice-risk="never"
                    onClick={() => {
                      setDeleteError(null);
                      setDeletingEndpoint(endpoint);
                    }}
                    size="compact"
                    tone="danger"
                    type="button"
                  >
                    <Icon icon={Delete02Icon} size={12} />
                    <span>{t(m.deleteWebhook)}</span>
                  </Button>
                </div>

                {deliveriesOpen ? (
                  <WebhookDeliveriesPanel
                    api={client.api}
                    hookId={endpoint.id}
                    tenantId={tenantId}
                  />
                ) : null}
              </article>
            );
          })}
        </div>
      )}

      {createOpen ? (
        <WebhookFormDialog
          agents={agents}
          api={client.api}
          error={formError}
          key="create-webhook"
          onClose={() => {
            if (createMutation.isPending || createSubmittingRef.current) return;
            setCreateOpen(false);
            setFormError(null);
          }}
          onCreate={handleCreateWebhook}
          pending={createMutation.isPending}
          rooms={rooms}
          tenantId={tenantId}
        />
      ) : null}

      {editingEndpoint ? (
        <WebhookFormDialog
          agents={agents}
          api={client.api}
          editing={editingEndpoint}
          error={formError}
          key={editingEndpoint.id}
          onClose={() => {
            if (updateMutation.isPending || updateSubmittingRef.current) return;
            setEditingEndpoint(null);
            setFormError(null);
          }}
          onUpdate={(hookId, body) =>
            handleUpdateWebhook({
              body,
              hookId,
              noticeText: t(m.webhookUpdatedNotice),
            })
          }
          pending={updateMutation.isPending}
          rooms={rooms}
          tenantId={tenantId}
        />
      ) : null}

      {rotatingEndpoint ? (
        <ConfirmDialog
          confirmLabel={t(m.rotateConfirmAction)}
          confirmTone="danger"
          description={t(m.rotateConfirmDescription, {
            name: webhookDialogTargetName(rotatingEndpoint),
          })}
          error={rotateError}
          onCancel={() => {
            if (rotateMutation.isPending || rotateSubmittingRef.current) return;
            setRotatingEndpoint(null);
            setRotateError(null);
          }}
          onConfirm={() => void handleRotateSecret(rotatingEndpoint.id)}
          pending={rotateMutation.isPending}
          title={t(m.rotateConfirmTitle)}
        />
      ) : null}

      {deletingEndpoint ? (
        <ConfirmDialog
          confirmLabel={t(m.deleteConfirmAction)}
          confirmTone="danger"
          description={t(m.deleteConfirmDescription, {
            name: webhookDialogTargetName(deletingEndpoint),
          })}
          error={deleteError}
          onCancel={() => {
            if (deleteMutation.isPending || deleteSubmittingRef.current) return;
            setDeletingEndpoint(null);
            setDeleteError(null);
          }}
          onConfirm={() => void handleDeleteWebhook(deletingEndpoint.id)}
          pending={deleteMutation.isPending}
          title={t(m.deleteConfirmTitle)}
        />
      ) : null}

      {removingRule ? (
        <ConfirmDialog
          confirmLabel={t(m.removeRuleConfirmAction)}
          confirmTone="danger"
          description={
            removingRule.isLastRule
              ? t(m.removeLastRuleConfirmDescription, {
                  name: webhookDialogTargetName(removingRule.endpoint),
                  rule: removingRule.ruleSummary,
                })
              : t(m.removeRuleConfirmDescription, {
                  name: webhookDialogTargetName(removingRule.endpoint),
                  rule: removingRule.ruleSummary,
                })
          }
          error={removeRuleError}
          onCancel={() => {
            if (updateMutation.isPending || updateSubmittingRef.current) return;
            setRemovingRule(null);
            setRemoveRuleError(null);
          }}
          onConfirm={() => {
            const currentRules = Array.isArray(
              removingRule.endpoint.filters?.where,
            )
              ? removingRule.endpoint.filters.where
              : [];
            const nextRules = currentRules.filter(
              (_, idx) => idx !== removingRule.ruleIndex,
            );
            void handleUpdateWebhook({
              body: {
                filter_patch: {
                  where: nextRules.length > 0 ? nextRules : null,
                },
              },
              hookId: removingRule.endpoint.id,
              noticeText: t(m.ruleRemovedNotice),
            });
          }}
          pending={updateMutation.isPending}
          title={t(m.removeRuleConfirmTitle)}
        />
      ) : null}
    </section>
  );
}
