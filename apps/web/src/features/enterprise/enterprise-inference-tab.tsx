import {
  AiChipIcon,
  Copy01Icon,
  Delete02Icon,
  Key01Icon,
  PlusSignIcon,
  ServerStack01Icon,
  Tick02Icon,
} from "@hugeicons/core-free-icons";
import { errorMessage } from "@linger/service-kit";
import { useQuery } from "@tanstack/react-query";
import { useEffect, useRef, useState } from "react";

import { Button } from "@/components/ui/button";
import { ConfirmDialog } from "@/components/ui/confirm-dialog";
import { Field } from "@/components/ui/field";
import { FormFeedback } from "@/components/ui/form-feedback";
import { Icon } from "@/components/ui/icon";
import { ModalDialog } from "@/components/ui/modal-dialog";
import { Select, SelectItem } from "@/components/ui/select";
import { SettingsGroup, SettingsRow } from "@/components/ui/settings-group";
import { Skeleton } from "@/components/ui/skeleton";
import { StatusPill } from "@/components/ui/status-pill";
import type { TeamHubClient } from "@/features/teamhub/teamhub-client";
import { commonMessages } from "@/i18n/common.messages";
import { useT } from "@/i18n/use-translation";
import { uxA11yW1Messages as a11y } from "@/i18n/ux-a11y-w1.messages";
import { uxResilienceSecurityMessages as uxr } from "@/i18n/ux-resilience-security.messages";
import { uxStateIsolationMessages as uxm } from "@/i18n/ux-state-isolation.messages";
import { writeClipboardText } from "@/lib/clipboard";

import { enterpriseMessages as m } from "./enterprise.messages";
import {
  EnterpriseCompactItemRow,
  EnterpriseEmptyStateNote,
  EnterpriseSecretCode,
} from "./enterprise-ui-primitives";
import {
  enterpriseInferenceNodesQueryOptions,
  enterpriseInferenceQuotasQueryOptions,
  enterpriseInferenceTokensQueryOptions,
  useCreateEnterpriseInferenceNodeMutation,
  useCreateEnterpriseInferenceTokenMutation,
  useDeleteEnterpriseInferenceNodeMutation,
  useDeleteEnterpriseInferenceQuotaMutation,
  useRevokeEnterpriseInferenceTokenMutation,
  useUpdateEnterpriseInferenceNodeMutation,
  useUpsertEnterpriseInferenceQuotaMutation,
  type EnterpriseInferenceNode,
  type EnterpriseInferenceProviderKind,
  type EnterpriseInferenceQuota,
  type EnterpriseInferenceQuotaScope,
  type EnterpriseInferenceToken,
} from "./enterprise-queries";

export interface EnterpriseInferenceTabProps {
  readonly client: TeamHubClient;
  readonly tenantId: string;
  readonly canWrite: boolean;
}

const PROVIDER_KINDS: readonly EnterpriseInferenceProviderKind[] = [
  "omlx",
  "sglang",
  "ollama",
  "vllm",
  "openai_compatible",
  "custom",
];

function providerKindMessage(kind: string) {
  switch (kind) {
    case "omlx":
      return m.inferenceProviderOmlx;
    case "sglang":
      return m.inferenceProviderSglang;
    case "ollama":
      return m.inferenceProviderOllama;
    case "vllm":
      return m.inferenceProviderVllm;
    case "openai_compatible":
      return m.inferenceProviderOpenaiCompat;
    case "custom":
      return m.inferenceProviderCustom;
    default:
      return m.inferenceProviderCustom;
  }
}

function healthStatusMessage(status: string) {
  switch (status) {
    case "healthy":
      return m.inferenceHealthHealthy;
    case "degraded":
      return m.inferenceHealthDegraded;
    case "unhealthy":
      return m.inferenceHealthUnhealthy;
    case "unknown":
    default:
      return m.inferenceHealthUnknown;
  }
}

function healthStatusTone(
  status: string,
): "success" | "warning" | "danger" | "neutral" {
  switch (status) {
    case "healthy":
      return "success";
    case "degraded":
      return "warning";
    case "unhealthy":
      return "danger";
    case "unknown":
    default:
      return "neutral";
  }
}

function nodeStatusMessage(status: string) {
  switch (status) {
    case "active":
      return m.inferenceStatusActive;
    case "draining":
      return m.inferenceStatusDraining;
    case "disabled":
      return m.inferenceStatusDisabled;
    case "unhealthy":
      return m.inferenceStatusUnhealthy;
    default:
      return m.inferenceStatusUnknown;
  }
}

function quotaScopeMessage(scope: string) {
  switch (scope) {
    case "org":
      return m.inferenceQuotaScopeOrg;
    case "role":
      return m.inferenceQuotaScopeRole;
    case "account":
      return m.inferenceQuotaScopeAccount;
    default:
      return m.inferenceQuotaScopeUnknown;
  }
}

function isProviderKind(
  value: string,
): value is EnterpriseInferenceProviderKind {
  return (PROVIDER_KINDS as readonly string[]).includes(value);
}

function isQuotaScope(value: string): value is EnterpriseInferenceQuotaScope {
  return value === "org" || value === "role" || value === "account";
}

export function EnterpriseInferenceTab({
  canWrite,
  client,
  tenantId,
}: EnterpriseInferenceTabProps) {
  const t = useT();
  const [notice, setNotice] = useState<string | null>(null);
  const [errorBanner, setErrorBanner] = useState<string | null>(null);
  const [nodeModalError, setNodeModalError] = useState<string | null>(null);
  const [quotaModalError, setQuotaModalError] = useState<string | null>(null);
  const [tokenModalError, setTokenModalError] = useState<string | null>(null);

  const [nodeDialogOpen, setNodeDialogOpen] = useState(false);
  const [nodeName, setNodeName] = useState("");
  const [nodeUrl, setNodeUrl] = useState("");
  const [nodeProvider, setNodeProvider] =
    useState<EnterpriseInferenceProviderKind>("omlx");
  const [nodeApiKey, setNodeApiKey] = useState("");
  const [nodeModels, setNodeModels] = useState("");
  const [nodeWeight, setNodeWeight] = useState("100");
  const [nodeConcurrency, setNodeConcurrency] = useState("16");
  const [deletingNode, setDeletingNode] =
    useState<EnterpriseInferenceNode | null>(null);

  const [quotaDialogOpen, setQuotaDialogOpen] = useState(false);
  const [quotaScope, setQuotaScope] =
    useState<EnterpriseInferenceQuotaScope>("org");
  const [quotaScopeId, setQuotaScopeId] = useState("org");
  const [quotaDailyTokens, setQuotaDailyTokens] = useState("0");
  const [quotaMonthlyTokens, setQuotaMonthlyTokens] = useState("0");
  const [quotaDailyRequests, setQuotaDailyRequests] = useState("0");
  const [quotaConcurrency, setQuotaConcurrency] = useState("8");
  const [deletingQuota, setDeletingQuota] =
    useState<EnterpriseInferenceQuota | null>(null);
  const [deleteQuotaError, setDeleteQuotaError] = useState<string | null>(null);

  const [tokenDialogOpen, setTokenDialogOpen] = useState(false);
  const [tokenLabel, setTokenLabel] = useState("");
  const [tokenModels, setTokenModels] = useState("");
  const [tokenExpiryDays, setTokenExpiryDays] = useState("90");
  const [issuedRawToken, setIssuedRawToken] = useState<string | null>(null);
  const [tokenCopied, setTokenCopied] = useState(false);
  const [urlCopied, setUrlCopied] = useState(false);
  const [revokingToken, setRevokingToken] =
    useState<EnterpriseInferenceToken | null>(null);

  const nodesQuery = useQuery(
    enterpriseInferenceNodesQueryOptions(client, tenantId),
  );
  const quotasQuery = useQuery(
    enterpriseInferenceQuotasQueryOptions(client, tenantId),
  );
  const tokensQuery = useQuery(
    enterpriseInferenceTokensQueryOptions(client, tenantId),
  );

  const createNode = useCreateEnterpriseInferenceNodeMutation(client, tenantId);
  const updateNode = useUpdateEnterpriseInferenceNodeMutation(client, tenantId);
  const deleteNode = useDeleteEnterpriseInferenceNodeMutation(client, tenantId);
  const upsertQuota = useUpsertEnterpriseInferenceQuotaMutation(
    client,
    tenantId,
  );
  const deleteQuota = useDeleteEnterpriseInferenceQuotaMutation(
    client,
    tenantId,
  );
  const createToken = useCreateEnterpriseInferenceTokenMutation(
    client,
    tenantId,
  );
  const revokeToken = useRevokeEnterpriseInferenceTokenMutation(
    client,
    tenantId,
  );

  const createNodePendingRef = useRef(false);
  const toggleNodePendingRef = useRef(new Set<string>());
  const deleteNodePendingRef = useRef(false);
  const saveQuotaPendingRef = useRef(false);
  const deleteQuotaPendingRef = useRef(new Set<string>());
  const createTokenPendingRef = useRef(false);
  const revokeTokenPendingRef = useRef(false);

  useEffect(() => {
    setNotice(null);
    setErrorBanner(null);
    setNodeModalError(null);
    setQuotaModalError(null);
    setTokenModalError(null);
    setNodeDialogOpen(false);
    setNodeApiKey("");
    setDeletingNode(null);
    setQuotaDialogOpen(false);
    setDeletingQuota(null);
    setDeleteQuotaError(null);
    setTokenDialogOpen(false);
    setIssuedRawToken(null);
    setTokenCopied(false);
    setUrlCopied(false);
    setRevokingToken(null);
  }, [tenantId]);

  useEffect(() => {
    if (!issuedRawToken) return;
    const timer = window.setTimeout(() => {
      setIssuedRawToken(null);
      setTokenCopied(false);
    }, 60_000);
    return () => window.clearTimeout(timer);
  }, [issuedRawToken]);

  function closeNodeDialog() {
    setNodeDialogOpen(false);
    setNodeApiKey("");
    setNodeModalError(null);
  }

  function closeQuotaDialog() {
    setQuotaDialogOpen(false);
    setQuotaModalError(null);
  }

  function closeTokenDialog() {
    setTokenDialogOpen(false);
    setTokenModalError(null);
  }

  const nodes = Array.isArray(nodesQuery.data?.nodes)
    ? nodesQuery.data.nodes
    : [];
  const maxNodes = nodesQuery.data?.max_inference_nodes ?? 0;
  const quotas = Array.isArray(quotasQuery.data?.quotas)
    ? quotasQuery.data.quotas
    : [];
  const tokens = Array.isArray(tokensQuery.data?.tokens)
    ? tokensQuery.data.tokens
    : [];
  const poolBaseUrl =
    typeof window !== "undefined"
      ? `${window.location.origin}/v0/enterprise/inference-pool/v1`
      : "/v0/enterprise/inference-pool/v1";

  function handleCreateNode() {
    if (createNodePendingRef.current || createNode.isPending) return;
    setErrorBanner(null);
    setNodeModalError(null);
    setNotice(null);
    if (!nodeName.trim() || !nodeUrl.trim()) return;
    createNodePendingRef.current = true;
    createNode.mutate(
      {
        name: nodeName.trim(),
        endpoint_url: nodeUrl.trim(),
        provider_kind: nodeProvider,
        ...(nodeApiKey.trim() ? { api_key: nodeApiKey.trim() } : {}),
        models: nodeModels
          .split(",")
          .map((item) => item.trim())
          .filter(Boolean),
        weight: Math.max(1, Math.min(1000, Number(nodeWeight) || 100)),
        max_concurrency: Math.max(
          1,
          Math.min(4096, Number(nodeConcurrency) || 16),
        ),
        status: "active",
      },
      {
        onSuccess: () => {
          setNodeDialogOpen(false);
          setNodeName("");
          setNodeUrl("");
          setNodeApiKey("");
          setNodeModels("");
          setNodeModalError(null);
          setNotice(t(m.inferenceNodeSavedNotice));
        },
        onError: (err) => setNodeModalError(errorMessage(err)),
        onSettled: () => {
          createNodePendingRef.current = false;
        },
      },
    );
  }

  function handleSaveQuota() {
    if (saveQuotaPendingRef.current || upsertQuota.isPending) return;
    setErrorBanner(null);
    setQuotaModalError(null);
    setNotice(null);
    if (!quotaScopeId.trim()) return;
    saveQuotaPendingRef.current = true;
    upsertQuota.mutate(
      {
        scope_type: quotaScope,
        scope_id: quotaScopeId.trim(),
        daily_token_limit: Math.max(0, Number(quotaDailyTokens) || 0),
        monthly_token_limit: Math.max(0, Number(quotaMonthlyTokens) || 0),
        daily_request_limit: Math.max(0, Number(quotaDailyRequests) || 0),
        max_concurrent_requests: Math.max(
          1,
          Math.min(1024, Number(quotaConcurrency) || 4),
        ),
        enabled: true,
      },
      {
        onSuccess: () => {
          setQuotaDialogOpen(false);
          setQuotaModalError(null);
          setNotice(t(m.inferenceQuotaSavedNotice));
        },
        onError: (err) => setQuotaModalError(errorMessage(err)),
        onSettled: () => {
          saveQuotaPendingRef.current = false;
        },
      },
    );
  }

  function handleIssueToken() {
    if (createTokenPendingRef.current || createToken.isPending) return;
    setErrorBanner(null);
    setTokenModalError(null);
    setNotice(null);
    if (!tokenLabel.trim()) return;
    createTokenPendingRef.current = true;
    const models = tokenModels
      .split(",")
      .map((item) => item.trim())
      .filter(Boolean);
    const expiresInDays = Math.max(
      1,
      Math.min(365, Number(tokenExpiryDays) || 90),
    );
    createToken.mutate(
      {
        label: tokenLabel.trim(),
        ...(models.length > 0 ? { allowed_models: models } : {}),
        expires_in_days: expiresInDays,
      },
      {
        onSuccess: (result) => {
          setTokenDialogOpen(false);
          setTokenLabel("");
          setTokenModels("");
          setTokenModalError(null);
          setIssuedRawToken(result.raw_token);
          setTokenCopied(false);
          setUrlCopied(false);
        },
        onError: (err) => setTokenModalError(errorMessage(err)),
        onSettled: () => {
          createTokenPendingRef.current = false;
        },
      },
    );
  }

  return (
    <div className="flex flex-col gap-5" data-enterprise-tab-panel="inference">
      <p className="text-xs text-muted-foreground">
        {t(m.inferenceDescription)}
      </p>

      {errorBanner ? (
        <FormFeedback tone="danger">{errorBanner}</FormFeedback>
      ) : null}
      {notice ? <FormFeedback tone="info">{notice}</FormFeedback> : null}

      <SettingsGroup
        action={
          canWrite ? (
            <Button
              data-enterprise-add-node="true"
              onClick={() => {
                setNodeModalError(null);
                setNodeDialogOpen(true);
              }}
              size="compact"
              tone="primary"
            >
              <Icon icon={PlusSignIcon} size={14} />
              {t(m.inferenceAddNodeAction)}
            </Button>
          ) : null
        }
        label={t(m.inferenceNodesHeading)}
        meta={t(m.inferenceNodesCapMeta, {
          count: nodes.length,
          max: maxNodes,
        })}
      >
        <SettingsRow>
          <div className="flex w-full flex-col gap-2.5 py-1">
            {nodesQuery.isLoading ? (
              <Skeleton className="h-20 w-full rounded-lg" />
            ) : nodesQuery.isError ? (
              <div className="flex flex-col gap-2">
                <FormFeedback tone="danger">
                  {errorMessage(nodesQuery.error) || t(m.inferenceLoadError)}
                </FormFeedback>
                <div>
                  <Button
                    loading={nodesQuery.isFetching}
                    onClick={() => void nodesQuery.refetch()}
                    size="compact"
                    tone="secondary"
                  >
                    {t(m.retryAction)}
                  </Button>
                </div>
              </div>
            ) : nodes.length === 0 ? (
              <EnterpriseEmptyStateNote>
                {t(m.inferenceNodesEmpty)}
              </EnterpriseEmptyStateNote>
            ) : (
              nodes.map((node) => {
                const nodeModelsList = Array.isArray(node.models)
                  ? node.models
                  : [];
                return (
                  <div
                    className="flex flex-col gap-2 rounded-xl border border-border/80 bg-card p-3"
                    data-enterprise-inference-node={node.name}
                    key={node.id}
                  >
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div className="min-w-0 flex-1">
                        <div className="flex flex-wrap items-center gap-1.5">
                          <Icon icon={ServerStack01Icon} size={14} />
                          <span className="text-sm font-medium text-foreground">
                            {node.name}
                          </span>
                          <StatusPill tone="info">
                            {t(providerKindMessage(node.provider_kind))}
                          </StatusPill>
                          <StatusPill
                            tone={healthStatusTone(node.health_status)}
                          >
                            {t(healthStatusMessage(node.health_status))}
                          </StatusPill>
                          <StatusPill
                            tone={
                              node.status === "active" ? "success" : "neutral"
                            }
                          >
                            {t(nodeStatusMessage(node.status))}
                          </StatusPill>
                        </div>
                        <p className="mt-1 truncate font-mono text-xs text-muted-foreground">
                          {node.endpoint_url}
                        </p>
                      </div>

                      <div className="flex flex-wrap items-center gap-1.5">
                        {node.last_latency_ms !== undefined ? (
                          <StatusPill tone="neutral">
                            <span className="font-mono tabular-nums">
                              {t(m.inferenceLatencyValue, {
                                ms: node.last_latency_ms,
                              })}
                            </span>
                          </StatusPill>
                        ) : null}
                        <StatusPill tone="neutral">
                          <span className="font-mono tabular-nums">
                            {t(m.inferenceSlotsValue, {
                              max: node.max_concurrency,
                            })}
                          </span>
                        </StatusPill>
                        <StatusPill tone="neutral">
                          {t(m.inferenceWeightValue, { weight: node.weight })}
                        </StatusPill>
                        {canWrite ? (
                          <>
                            <Button
                              aria-label={t(
                                node.status === "active"
                                  ? a11y.disableNodeTarget
                                  : a11y.enableNodeTarget,
                                { name: node.name },
                              )}
                              disabled={updateNode.isPending}
                              onClick={() => {
                                if (toggleNodePendingRef.current.has(node.id))
                                  return;
                                toggleNodePendingRef.current.add(node.id);
                                updateNode.mutate(
                                  {
                                    nodeId: node.id,
                                    body: {
                                      status:
                                        node.status === "active"
                                          ? "disabled"
                                          : "active",
                                    },
                                  },
                                  {
                                    onSuccess: () =>
                                      setNotice(t(m.inferenceNodeSavedNotice)),
                                    onError: (err) =>
                                      setErrorBanner(errorMessage(err)),
                                    onSettled: () => {
                                      toggleNodePendingRef.current.delete(
                                        node.id,
                                      );
                                    },
                                  },
                                );
                              }}
                              size="compact"
                              tone="secondary"
                            >
                              {t(
                                node.status === "active"
                                  ? m.inferenceToggleDisableAction
                                  : m.inferenceToggleEnableAction,
                              )}
                            </Button>
                            <Button
                              aria-label={t(a11y.deleteNodeTarget, {
                                name: node.name,
                              })}
                              data-voice-risk="never"
                              onClick={() => setDeletingNode(node)}
                              size="compact"
                              tone="danger"
                            >
                              <Icon icon={Delete02Icon} size={14} />
                              {t(m.inferenceDeleteNodeAction)}
                            </Button>
                          </>
                        ) : null}
                      </div>
                    </div>
                    {nodeModelsList.length > 0 ? (
                      <div className="flex flex-wrap items-center gap-1.5">
                        <Icon icon={AiChipIcon} size={13} />
                        {nodeModelsList.map((modelName) => (
                          <span
                            className="rounded-md bg-muted px-2 py-0.5 font-mono text-xs text-app-ink"
                            key={modelName}
                          >
                            {modelName}
                          </span>
                        ))}
                      </div>
                    ) : null}
                  </div>
                );
              })
            )}
          </div>
        </SettingsRow>
      </SettingsGroup>

      <SettingsGroup
        action={
          canWrite ? (
            <Button
              data-enterprise-add-quota="true"
              onClick={() => {
                setQuotaModalError(null);
                setQuotaDialogOpen(true);
              }}
              size="compact"
              tone="secondary"
            >
              <Icon icon={PlusSignIcon} size={14} />
              {t(m.inferenceAddQuotaAction)}
            </Button>
          ) : null
        }
        label={t(m.inferenceQuotasHeading)}
      >
        <SettingsRow>
          <div className="flex w-full flex-col gap-2 py-1">
            {quotasQuery.isLoading ? (
              <Skeleton className="h-14 w-full rounded-lg" />
            ) : quotas.length === 0 ? (
              <EnterpriseEmptyStateNote>
                {t(m.inferenceQuotasEmpty)}
              </EnterpriseEmptyStateNote>
            ) : (
              quotas.map((quota) => (
                <EnterpriseCompactItemRow key={quota.id}>
                  <div className="flex flex-wrap items-center gap-2">
                    <StatusPill tone="info">
                      {t(quotaScopeMessage(quota.scope_type))}
                    </StatusPill>
                    <span className="font-mono font-medium text-foreground">
                      {quota.scope_id}
                    </span>
                    <span className="text-muted-foreground tabular-nums">
                      {t(m.inferenceQuotaSummary, {
                        dailyTokens:
                          quota.daily_token_limit > 0
                            ? quota.daily_token_limit.toLocaleString()
                            : t(m.inferenceQuotaUnlimited),
                        monthlyTokens:
                          quota.monthly_token_limit > 0
                            ? quota.monthly_token_limit.toLocaleString()
                            : t(m.inferenceQuotaUnlimited),
                        concurrency: quota.max_concurrent_requests,
                      })}
                    </span>
                  </div>
                  {canWrite ? (
                    <Button
                      aria-label={t(a11y.deleteQuotaTarget, {
                        scope: quota.scope_id,
                      })}
                      data-voice-risk="never"
                      disabled={deleteQuota.isPending}
                      onClick={() => {
                        setDeleteQuotaError(null);
                        setDeletingQuota(quota);
                      }}
                      size="compact"
                      tone="danger"
                    >
                      {t(m.inferenceQuotaDeleteAction)}
                    </Button>
                  ) : null}
                </EnterpriseCompactItemRow>
              ))
            )}
          </div>
        </SettingsRow>
      </SettingsGroup>

      {issuedRawToken ? (
        <div
          className="flex flex-col gap-2.5 rounded-xl border border-border bg-card p-4 shadow-xs"
          data-enterprise-pool-token-secret="true"
        >
          <p className="text-sm font-semibold text-foreground">
            {t(m.inferenceTokenSecretTitle)}
          </p>
          <p className="text-xs text-muted-foreground">
            {t(m.inferenceTokenSecretHint)}
          </p>
          <div className="flex flex-wrap items-center gap-2">
            <EnterpriseSecretCode>{issuedRawToken}</EnterpriseSecretCode>
            <Button
              onClick={() => {
                void writeClipboardText(issuedRawToken)
                  .then(() => setTokenCopied(true))
                  .catch(() => undefined);
              }}
              size="compact"
              tone="primary"
            >
              <Icon icon={tokenCopied ? Tick02Icon : Copy01Icon} size={14} />
              {t(
                tokenCopied
                  ? m.inferenceCopiedAction
                  : m.inferenceCopyTokenAction,
              )}
            </Button>
            <Button
              data-voice-close=""
              onClick={() => {
                setIssuedRawToken(null);
                setTokenCopied(false);
              }}
              size="compact"
              tone="secondary"
            >
              {t(uxm.dismissSecretAction)}
            </Button>
          </div>
          <div className="flex flex-col gap-1.5 sm:flex-row sm:items-center sm:gap-2">
            <span className="shrink-0 text-xs font-medium text-muted-foreground">
              {t(m.inferenceTokenPoolUrlLabel)}:
            </span>
            <code className="min-w-0 w-full break-all rounded-md bg-muted/60 px-2.5 py-1 font-mono text-xs text-foreground select-all sm:flex-1">
              {poolBaseUrl}
            </code>
            <Button
              className="self-start sm:self-auto"
              onClick={() => {
                void writeClipboardText(poolBaseUrl).then(() =>
                  setUrlCopied(true),
                );
              }}
              size="compact"
              tone="secondary"
            >
              <Icon icon={urlCopied ? Tick02Icon : Copy01Icon} size={14} />
              {t(
                urlCopied ? m.inferenceCopiedAction : m.inferenceCopyUrlAction,
              )}
            </Button>
          </div>
        </div>
      ) : null}

      <SettingsGroup
        action={
          canWrite ? (
            <Button
              data-enterprise-issue-token="true"
              onClick={() => {
                setTokenModalError(null);
                setTokenDialogOpen(true);
              }}
              size="compact"
              tone="primary"
            >
              <Icon icon={Key01Icon} size={14} />
              {t(m.inferenceIssueTokenAction)}
            </Button>
          ) : null
        }
        label={t(m.inferenceTokensHeading)}
      >
        <SettingsRow>
          <div className="flex w-full flex-col gap-2 py-1">
            {tokensQuery.isLoading ? (
              <Skeleton className="h-16 w-full rounded-lg" />
            ) : tokens.length === 0 ? (
              <EnterpriseEmptyStateNote>
                {t(m.inferenceTokensEmpty)}
              </EnterpriseEmptyStateNote>
            ) : (
              tokens.map((tok) => {
                const isRevoked = Boolean(tok.revoked_at);
                return (
                  <EnterpriseCompactItemRow
                    data-enterprise-inference-token={tok.token_prefix}
                    key={tok.id}
                  >
                    <div className="min-w-0 flex-1">
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="font-medium text-foreground">
                          {tok.label}
                        </span>
                        <code className="rounded-md bg-muted px-1.5 py-0.5 font-mono text-xs text-muted-foreground">
                          {tok.token_prefix}
                        </code>
                        <StatusPill tone={isRevoked ? "neutral" : "success"}>
                          {t(
                            isRevoked
                              ? m.inferenceTokenRevokedBadge
                              : m.inferenceTokenActiveBadge,
                          )}
                        </StatusPill>
                      </div>
                    </div>
                    {canWrite && !isRevoked ? (
                      <Button
                        aria-label={t(a11y.revokeTokenTarget, {
                          label: tok.label,
                        })}
                        data-voice-risk="confirm"
                        onClick={() => setRevokingToken(tok)}
                        size="compact"
                        tone="danger"
                      >
                        {t(m.inferenceRevokeTokenAction)}
                      </Button>
                    ) : null}
                  </EnterpriseCompactItemRow>
                );
              })
            )}
          </div>
        </SettingsRow>
      </SettingsGroup>

      {nodeDialogOpen ? (
        <ModalDialog
          footer={
            <>
              <Button
                data-voice-close=""
                disabled={createNode.isPending}
                onClick={closeNodeDialog}
                size="compact"
                tone="secondary"
              >
                {t(commonMessages.cancel)}
              </Button>
              <Button
                disabled={
                  !nodeName.trim() || !nodeUrl.trim() || createNode.isPending
                }
                loading={createNode.isPending}
                onClick={handleCreateNode}
                size="compact"
                tone="primary"
              >
                {t(m.inferenceNodeCreateSubmit)}
              </Button>
            </>
          }
          onClose={closeNodeDialog}
          size="md"
          title={t(m.inferenceAddNodeAction)}
        >
          <div className="flex flex-col gap-3 px-5 py-4">
            {nodeModalError ? (
              <FormFeedback tone="danger">{nodeModalError}</FormFeedback>
            ) : null}
            <Field
              label={t(m.inferenceNodeNameLabel)}
              onChange={(event) => setNodeName(event.target.value)}
              placeholder={t(m.inferenceNodeNamePlaceholder)}
              value={nodeName}
            />
            <Field
              label={t(m.inferenceNodeUrlLabel)}
              onChange={(event) => setNodeUrl(event.target.value)}
              placeholder={t(m.inferenceNodeUrlPlaceholder)}
              value={nodeUrl}
            />
            <div className="flex flex-col gap-1.5">
              <span className="text-sm font-medium text-foreground">
                {t(m.inferenceNodeProviderLabel)}
              </span>
              <Select
                aria-label={t(m.inferenceNodeProviderLabel)}
                onValueChange={(value) => {
                  if (isProviderKind(value)) setNodeProvider(value);
                }}
                value={nodeProvider}
                variant="field"
              >
                {PROVIDER_KINDS.map((kind) => (
                  <SelectItem key={kind} value={kind}>
                    {t(providerKindMessage(kind))}
                  </SelectItem>
                ))}
              </Select>
            </div>
            <Field
              label={t(m.inferenceNodeApiKeyLabel)}
              onChange={(event) => setNodeApiKey(event.target.value)}
              placeholder={t(m.inferenceNodeApiKeyPlaceholder)}
              type="password"
              value={nodeApiKey}
            />
            <Field
              label={t(m.inferenceNodeModelsLabel)}
              onChange={(event) => setNodeModels(event.target.value)}
              placeholder={t(m.inferenceNodeModelsPlaceholder)}
              value={nodeModels}
            />
            <div className="grid grid-cols-2 gap-3">
              <Field
                label={t(m.inferenceNodeWeightLabel)}
                onChange={(event) => setNodeWeight(event.target.value)}
                type="number"
                value={nodeWeight}
              />
              <Field
                label={t(m.inferenceNodeConcurrencyLabel)}
                onChange={(event) => setNodeConcurrency(event.target.value)}
                type="number"
                value={nodeConcurrency}
              />
            </div>
          </div>
        </ModalDialog>
      ) : null}

      {deletingNode ? (
        <ConfirmDialog
          confirmLabel={t(m.inferenceDeleteNodeAction)}
          confirmTone="danger"
          description={t(m.inferenceDeleteNodeConfirmDescription, {
            name: deletingNode.name,
          })}
          onCancel={() => setDeletingNode(null)}
          onConfirm={() => {
            if (deleteNodePendingRef.current || deleteNode.isPending) return;
            deleteNodePendingRef.current = true;
            const targetId = deletingNode.id;
            deleteNode.mutate(targetId, {
              onSuccess: () => {
                setDeletingNode(null);
                setNotice(t(m.inferenceNodeRemovedNotice));
              },
              onError: (err) => setErrorBanner(errorMessage(err)),
              onSettled: () => {
                deleteNodePendingRef.current = false;
              },
            });
          }}
          pending={deleteNode.isPending}
          title={t(m.inferenceDeleteNodeConfirmTitle)}
          voiceRisk="never"
        />
      ) : null}

      {quotaDialogOpen ? (
        <ModalDialog
          footer={
            <>
              <Button
                data-voice-close=""
                disabled={upsertQuota.isPending}
                onClick={closeQuotaDialog}
                size="compact"
                tone="secondary"
              >
                {t(commonMessages.cancel)}
              </Button>
              <Button
                disabled={!quotaScopeId.trim() || upsertQuota.isPending}
                loading={upsertQuota.isPending}
                onClick={handleSaveQuota}
                size="compact"
                tone="primary"
              >
                {t(m.inferenceQuotaSaveSubmit)}
              </Button>
            </>
          }
          onClose={closeQuotaDialog}
          size="md"
          title={t(m.inferenceAddQuotaAction)}
        >
          <div className="flex flex-col gap-3 px-5 py-4">
            {quotaModalError ? (
              <FormFeedback tone="danger">{quotaModalError}</FormFeedback>
            ) : null}
            <div className="flex flex-col gap-1.5">
              <span className="text-sm font-medium text-foreground">
                {t(m.inferenceQuotaScopeLabel)}
              </span>
              <Select
                aria-label={t(m.inferenceQuotaScopeLabel)}
                onValueChange={(value) => {
                  if (isQuotaScope(value)) setQuotaScope(value);
                }}
                value={quotaScope}
                variant="field"
              >
                <SelectItem value="org">
                  {t(m.inferenceQuotaScopeOrg)}
                </SelectItem>
                <SelectItem value="role">
                  {t(m.inferenceQuotaScopeRole)}
                </SelectItem>
                <SelectItem value="account">
                  {t(m.inferenceQuotaScopeAccount)}
                </SelectItem>
              </Select>
            </div>
            <Field
              label={t(m.inferenceQuotaScopeIdLabel)}
              onChange={(event) => setQuotaScopeId(event.target.value)}
              placeholder={t(m.inferenceQuotaScopeIdPlaceholder)}
              value={quotaScopeId}
            />
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <Field
                label={t(m.inferenceQuotaDailyTokensLabel)}
                onChange={(event) => setQuotaDailyTokens(event.target.value)}
                type="number"
                value={quotaDailyTokens}
              />
              <Field
                label={t(m.inferenceQuotaMonthlyTokensLabel)}
                onChange={(event) => setQuotaMonthlyTokens(event.target.value)}
                type="number"
                value={quotaMonthlyTokens}
              />
              <Field
                label={t(m.inferenceQuotaDailyRequestsLabel)}
                onChange={(event) => setQuotaDailyRequests(event.target.value)}
                type="number"
                value={quotaDailyRequests}
              />
              <Field
                label={t(m.inferenceQuotaConcurrencyLabel)}
                onChange={(event) => setQuotaConcurrency(event.target.value)}
                type="number"
                value={quotaConcurrency}
              />
            </div>
          </div>
        </ModalDialog>
      ) : null}

      {tokenDialogOpen ? (
        <ModalDialog
          footer={
            <>
              <Button
                data-voice-close=""
                disabled={createToken.isPending}
                onClick={closeTokenDialog}
                size="compact"
                tone="secondary"
              >
                {t(commonMessages.cancel)}
              </Button>
              <Button
                disabled={!tokenLabel.trim() || createToken.isPending}
                loading={createToken.isPending}
                onClick={handleIssueToken}
                size="compact"
                tone="primary"
              >
                {t(m.inferenceTokenCreateSubmit)}
              </Button>
            </>
          }
          onClose={closeTokenDialog}
          size="sm"
          title={t(m.inferenceIssueTokenAction)}
        >
          <div className="flex flex-col gap-3 px-5 py-4">
            {tokenModalError ? (
              <FormFeedback tone="danger">{tokenModalError}</FormFeedback>
            ) : null}
            <Field
              label={t(m.inferenceTokenLabelField)}
              onChange={(event) => setTokenLabel(event.target.value)}
              placeholder={t(m.inferenceTokenLabelPlaceholder)}
              value={tokenLabel}
            />
            <Field
              label={t(m.inferenceTokenModelsField)}
              onChange={(event) => setTokenModels(event.target.value)}
              placeholder={t(m.inferenceTokenModelsPlaceholder)}
              value={tokenModels}
            />
            <Field
              label={t(m.inferenceTokenExpiryDaysField)}
              onChange={(event) => setTokenExpiryDays(event.target.value)}
              type="number"
              value={tokenExpiryDays}
            />
          </div>
        </ModalDialog>
      ) : null}

      {deletingQuota ? (
        <ConfirmDialog
          confirmLabel={t(uxr.enterpriseDeleteQuotaConfirm)}
          confirmTone="danger"
          description={t(uxr.enterpriseDeleteQuotaDescription, {
            scope: deletingQuota.scope_id,
          })}
          error={deleteQuotaError}
          onCancel={() => {
            setDeleteQuotaError(null);
            setDeletingQuota(null);
          }}
          onConfirm={() => {
            if (
              deleteQuotaPendingRef.current.has(deletingQuota.id) ||
              deleteQuota.isPending
            ) {
              return;
            }
            deleteQuotaPendingRef.current.add(deletingQuota.id);
            setDeleteQuotaError(null);
            const targetId = deletingQuota.id;
            deleteQuota.mutate(targetId, {
              onSuccess: () => {
                setDeletingQuota(null);
                setDeleteQuotaError(null);
                setNotice(t(m.inferenceQuotaDeletedNotice));
              },
              onError: (err) => {
                const msg = errorMessage(err);
                setDeleteQuotaError(msg);
                setErrorBanner(msg);
              },
              onSettled: () => {
                deleteQuotaPendingRef.current.delete(targetId);
              },
            });
          }}
          pending={deleteQuota.isPending}
          title={t(uxr.enterpriseDeleteQuotaTitle, {
            scope: deletingQuota.scope_id,
          })}
          voiceRisk="never"
        />
      ) : null}

      {revokingToken ? (
        <ConfirmDialog
          confirmLabel={t(m.inferenceRevokeTokenAction)}
          confirmTone="danger"
          description={t(m.inferenceRevokeTokenConfirmDescription, {
            label: revokingToken.label,
            prefix: revokingToken.token_prefix,
          })}
          onCancel={() => setRevokingToken(null)}
          onConfirm={() => {
            if (revokeTokenPendingRef.current || revokeToken.isPending) return;
            revokeTokenPendingRef.current = true;
            const targetId = revokingToken.id;
            revokeToken.mutate(targetId, {
              onSuccess: () => {
                setRevokingToken(null);
                setNotice(t(m.inferenceTokenRevokedNotice));
              },
              onError: (err) => setErrorBanner(errorMessage(err)),
              onSettled: () => {
                revokeTokenPendingRef.current = false;
              },
            });
          }}
          pending={revokeToken.isPending}
          title={t(m.inferenceRevokeTokenConfirmTitle)}
          voiceRisk="never"
        />
      ) : null}
    </div>
  );
}
