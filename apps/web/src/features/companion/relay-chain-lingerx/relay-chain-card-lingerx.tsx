import {
  ArrowDown01Icon,
  Delete02Icon,
  Key01Icon,
  PencilEdit02Icon,
  RefreshIcon,
  Shield01Icon,
} from "@hugeicons/core-free-icons";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Fragment, useId, useState } from "react";

import { Button } from "@/components/ui/button";
import { FormFeedback } from "@/components/ui/form-feedback";
import { Icon } from "@/components/ui/icon";
import { StatusPill } from "@/components/ui/status-pill";
import { useT } from "@/i18n/use-translation";
import { cn } from "@/lib/cn";

import { invalidateCompanionQueries } from "../companion-queries";
import {
  CompanionCard,
  CompanionSegmentedTabs,
  CompanionWarningCallout,
} from "../companion-ui";
import {
  deviceAuditQueryKey,
  getDeviceAuditDesktopBridge,
  type PairedDeviceLite,
} from "../device-audit-lingerx/device-audit-bridge";
import {
  RelayImpactWarningBanner,
  useRelayImpactConfirm,
} from "../device-audit-lingerx/relay-impact-warning-lingerx";
import {
  formatColonFingerprint,
  getRelayChainDesktopBridge,
  isBareIpRelayInput,
  isValidRelayCertPinInput,
  validateRelayUrlInput,
  type RelayChainAddInput,
  type RelayChainEntryView,
  type RelayChainFailureCode,
  type RelayChainResult,
  type RelayChainSelectionPolicy,
  type RelayChainUpdateEndpointInput,
} from "./relay-chain-bridge";
import { relayChainLingerxMessages as m } from "./relay-chain.messages";
import { RelayChainUpdateDialog } from "./relay-chain-update-dialog";

function renderColonFingerprint(canonicalHex: string) {
  const formatted = formatColonFingerprint(canonicalHex);
  const segments = formatted.split(":");
  if (segments.length <= 1) return formatted;
  return segments.map((segment, idx) => (
    <Fragment key={`${idx}-${segment}`}>
      {segment}
      {idx < segments.length - 1 ? (
        <>
          :<wbr />
        </>
      ) : null}
    </Fragment>
  ));
}

export function RelayChainCard({
  airGapped,
  localClient,
  pairedDevices = [],
  tenantId,
}: {
  readonly airGapped: boolean;
  readonly localClient: boolean;
  readonly pairedDevices?: readonly PairedDeviceLite[];
  readonly tenantId: string;
}) {
  const t = useT();
  const queryClient = useQueryClient();
  const bridge = localClient ? getRelayChainDesktopBridge() : undefined;
  const auditBridge = localClient ? getDeviceAuditDesktopBridge() : undefined;
  const queryKey = ["teamhub", tenantId, "relay-chain-lingerx"] as const;
  const auditKey = deviceAuditQueryKey(tenantId);

  const urlInputId = useId();
  const labelInputId = useId();
  const pinInputId = useId();
  const tokenInputId = useId();

  const [draftUrl, setDraftUrl] = useState("");
  const [draftLabel, setDraftLabel] = useState("");
  const [draftPin, setDraftPin] = useState("");
  const [draftToken, setDraftToken] = useState("");
  const [problem, setProblem] = useState<RelayChainFailureCode>();
  const [notice, setNotice] = useState<string>();
  const [editing, setEditing] = useState<{
    readonly entry: RelayChainEntryView;
    readonly prefillPin?: string;
  } | null>(null);
  const [dialogError, setDialogError] = useState<RelayChainFailureCode>();

  const chainQuery = useQuery({
    queryKey,
    queryFn: async (): Promise<RelayChainResult> =>
      bridge ? bridge.get() : { ok: false, reason: "hostOnly" },
    enabled: Boolean(bridge),
    gcTime: 0,
    retry: false,
  });

  const snapshot =
    bridge && chainQuery.data?.ok ? chainQuery.data.snapshot : undefined;
  const loading = Boolean(bridge && chainQuery.isPending);

  const { clearPendingConfirm, pendingConfirm, requestImpactConfirm } =
    useRelayImpactConfirm({
      auditBridge,
      auditKey,
      onDisableImmediate: (relayId) =>
        toggleMutation.mutate({ id: relayId, enabled: false }),
      pairedDevices,
      queryClient,
      relays: snapshot?.relays ?? [],
    });

  const [prevAirGapped, setPrevAirGapped] = useState(airGapped);
  if (prevAirGapped !== airGapped) {
    setPrevAirGapped(airGapped);
    if (airGapped) {
      clearPendingConfirm();
    }
  }

  const relayIdsKey = snapshot?.relays.map((item) => item.id).join("\0") ?? "";
  const [prevRelayIdsKey, setPrevRelayIdsKey] = useState(relayIdsKey);
  if (prevRelayIdsKey !== relayIdsKey) {
    setPrevRelayIdsKey(relayIdsKey);
    clearPendingConfirm();
  }

  function applyResult(
    result: RelayChainResult,
    options?: {
      readonly clearForm?: boolean;
      readonly successNotice?: string;
      readonly closeDialog?: boolean;
    },
  ) {
    if (!result.ok) {
      if (options?.closeDialog) {
        setDialogError(result.reason);
      } else {
        setNotice(undefined);
        setProblem(result.reason);
      }
      clearPendingConfirm();
      void chainQuery.refetch();
      return;
    }
    queryClient.setQueryData(queryKey, result);
    void invalidateCompanionQueries(queryClient, tenantId);
    void queryClient.invalidateQueries({ queryKey: auditKey });
    setProblem(undefined);
    setDialogError(undefined);
    clearPendingConfirm();
    if (options?.clearForm) {
      setDraftUrl("");
      setDraftLabel("");
      setDraftPin("");
      setDraftToken("");
    }
    if (options?.closeDialog) {
      setEditing(null);
    }
    setNotice(options?.successNotice);
  }

  const addMutation = useMutation({
    mutationFn: async (input: RelayChainAddInput) => {
      if (!bridge) throw new Error("Host unavailable");
      return bridge.add(input);
    },
    onSuccess: (res) => applyResult(res, { clearForm: true }),
    onError: () => {
      setNotice(undefined);
      setProblem("unavailable");
    },
  });

  const removeMutation = useMutation({
    mutationFn: async (id: string) => {
      if (!bridge) throw new Error("Host unavailable");
      return bridge.remove({ id });
    },
    onSuccess: (res) => applyResult(res),
    onError: () => {
      setNotice(undefined);
      setProblem("unavailable");
    },
    onSettled: () => clearPendingConfirm(),
  });

  const toggleMutation = useMutation({
    mutationFn: async (input: {
      readonly id: string;
      readonly enabled: boolean;
    }) => {
      if (!bridge) throw new Error("Host unavailable");
      return bridge.setEnabled(input);
    },
    onSuccess: (res) => applyResult(res),
    onError: () => {
      setNotice(undefined);
      setProblem("unavailable");
    },
  });

  const reorderMutation = useMutation({
    mutationFn: async (ids: readonly string[]) => {
      if (!bridge) throw new Error("Host unavailable");
      return bridge.reorder({ ids });
    },
    onSuccess: (res) => applyResult(res),
    onError: () => {
      setNotice(undefined);
      setProblem("unavailable");
    },
  });

  const policyMutation = useMutation({
    mutationFn: async (policy: RelayChainSelectionPolicy) => {
      if (!bridge) throw new Error("Host unavailable");
      return bridge.setPolicy({ policy });
    },
    onSuccess: (res) => applyResult(res),
    onError: () => {
      setNotice(undefined);
      setProblem("unavailable");
    },
  });

  const updateEndpointMutation = useMutation({
    mutationFn: async (input: RelayChainUpdateEndpointInput) => {
      if (!bridge) throw new Error("Host unavailable");
      return bridge.updateEndpoint(input);
    },
    onSuccess: (res) =>
      applyResult(res, {
        closeDialog: true,
        successNotice: t(m.updateSuccessNotice),
      }),
    onError: () => setDialogError("unavailable"),
  });

  const probeMutation = useMutation({
    mutationFn: async () => {
      if (!bridge) throw new Error("Host unavailable");
      return bridge.probe();
    },
    onSuccess: (res) => applyResult(res),
    onError: () => setProblem("unavailable"),
  });

  const busy =
    !snapshot ||
    addMutation.isPending ||
    removeMutation.isPending ||
    toggleMutation.isPending ||
    reorderMutation.isPending ||
    policyMutation.isPending ||
    updateEndpointMutation.isPending;

  const failure =
    problem ??
    (chainQuery.isError
      ? "unavailable"
      : bridge && chainQuery.data && !chainQuery.data.ok
        ? chainQuery.data.reason
        : undefined);

  const draftBareIp = isBareIpRelayInput(draftUrl);
  const atStoredCap = Boolean(
    snapshot && snapshot.storedCount >= snapshot.maxStoredRelays,
  );
  const atEnabledCap = Boolean(
    snapshot && snapshot.enabledCount >= snapshot.maxEnabledRelays,
  );

  function failureMessage(code: RelayChainFailureCode): string {
    switch (code) {
      case "relay_limit_exceeded":
        return t(m.relayLimitExceeded);
      case "enabled_relay_limit_exceeded":
        return t(m.enabledRelayLimitExceeded);
      case "relay_duplicate":
        return t(m.relayDuplicate);
      case "relay_not_found":
        return t(m.relayNotFound);
      case "relay_pin_invalid":
        return t(m.relayPinInvalid);
      case "relay_pin_required":
        return t(m.relayPinRequired);
      case "keychain_unavailable":
        return t(m.keychainUnavailable);
      case "hostOnly":
        return t(m.hostOnly);
      case "unavailable":
        return t(m.unavailable);
      default:
        return t(m.invalid);
    }
  }

  function healthBadge(entry: RelayChainEntryView): {
    readonly label: string;
    readonly tone: "neutral" | "success" | "warning" | "danger";
  } {
    switch (entry.health) {
      case "healthy":
        return {
          label: t(m.healthHealthy, { rtt: entry.rttMs }),
          tone: "success",
        };
      case "degraded":
        return {
          label: t(m.healthDegraded, { rtt: entry.rttMs }),
          tone: "warning",
        };
      case "timeout":
        return { label: t(m.healthTimeout), tone: "warning" };
      case "pin_required":
        return { label: t(m.healthPinRequired), tone: "warning" };
      case "pin_mismatch":
        return { label: t(m.healthPinMismatch), tone: "danger" };
      case "unreachable":
        return { label: t(m.healthUnreachable), tone: "danger" };
      default:
        return { label: t(m.healthUnknown), tone: "neutral" };
    }
  }

  function handleMove(index: number, delta: -1 | 1) {
    if (!snapshot || busy || airGapped) return;
    const nextIndex = index + delta;
    if (nextIndex < 0 || nextIndex >= snapshot.relays.length) return;
    const ids = snapshot.relays.map((item) => item.id);
    const current = ids[index];
    const swapped = ids[nextIndex];
    if (!current || !swapped) return;
    ids[index] = swapped;
    ids[nextIndex] = current;
    clearPendingConfirm();
    setNotice(undefined);
    reorderMutation.mutate(ids);
  }

  function handleAdd(event: React.FormEvent) {
    event.preventDefault();
    if (!snapshot || busy || airGapped) return;
    if (atStoredCap) {
      setProblem("relay_limit_exceeded");
      return;
    }
    if (!validateRelayUrlInput(draftUrl)) {
      setProblem("invalid");
      return;
    }
    if (!isValidRelayCertPinInput(draftPin)) {
      setProblem("relay_pin_invalid");
      return;
    }
    clearPendingConfirm();
    setProblem(undefined);
    setNotice(undefined);
    addMutation.mutate({
      url: draftUrl.trim(),
      ...(draftLabel.trim() ? { label: draftLabel.trim() } : {}),
      enabled: !atEnabledCap,
      ...(draftPin.trim() ? { certPinSha256: draftPin.trim() } : {}),
      ...(draftToken.trim() ? { authToken: draftToken.trim() } : {}),
    });
  }

  return (
    <CompanionCard
      className="min-w-0 space-y-3 px-4 py-4"
      data-testid="relay-chain-card"
      divided={false}
    >
      <div className="space-y-1.5">
        <div className="flex items-center justify-between gap-2">
          <h3 className="flex min-w-0 items-center gap-2 text-sm font-medium text-foreground">
            <Icon className="shrink-0" icon={Shield01Icon} size={17} />
            <span className="truncate">{t(m.title)}</span>
          </h3>
          {snapshot ? (
            <Button
              disabled={
                airGapped ||
                probeMutation.isPending ||
                snapshot.enabledCount === 0
              }
              loading={probeMutation.isPending}
              onClick={() => {
                clearPendingConfirm();
                setNotice(undefined);
                probeMutation.mutate();
              }}
              size="compact"
              tone="secondary"
            >
              <Icon icon={RefreshIcon} size={14} />
              <span>
                {probeMutation.isPending
                  ? t(m.probingAction)
                  : t(m.probeAction)}
              </span>
            </Button>
          ) : null}
        </div>
        {snapshot ? (
          <div className="flex flex-wrap items-center gap-2">
            <span className="tabular-nums" data-testid="relay-chain-counter">
              <StatusPill
                tone={snapshot.enabledCount > 0 ? "success" : "neutral"}
              >
                {t(m.counterBadge, {
                  enabled: snapshot.enabledCount,
                  maxEnabled: snapshot.maxEnabledRelays,
                  maxStored: snapshot.maxStoredRelays,
                  stored: snapshot.storedCount,
                })}
              </StatusPill>
            </span>
          </div>
        ) : loading ? (
          <div className="flex flex-wrap items-center gap-2">
            <StatusPill tone="neutral">{t(m.loading)}</StatusPill>
          </div>
        ) : null}
      </div>

      <p className="text-xs leading-5 text-muted-foreground">
        {t(m.description)}
      </p>

      {airGapped ? (
        <CompanionWarningCallout>{t(m.airgap)}</CompanionWarningCallout>
      ) : null}

      {notice ? <FormFeedback tone="success">{notice}</FormFeedback> : null}

      {snapshot ? (
        <>
          <div className="flex flex-wrap items-center justify-between gap-2 border-t border-border pt-3">
            <span className="text-xs font-medium text-muted-foreground">
              {t(m.policyLabel)}
            </span>
            <CompanionSegmentedTabs
              ariaLabel={t(m.policyLabel)}
              disabled={busy || airGapped}
              items={[
                { id: "priority", label: t(m.policyPriority) },
                { id: "auto_best_latency", label: t(m.policyAutoLatency) },
              ]}
              onChange={(nextPolicy) => {
                clearPendingConfirm();
                setNotice(undefined);
                policyMutation.mutate(nextPolicy);
              }}
              value={snapshot.selectionPolicy}
            />
          </div>

          {snapshot.relays.length === 0 ? (
            <p className="rounded-xl border border-dashed border-border bg-muted/20 px-3 py-4 text-xs text-muted-foreground">
              {t(m.emptyState)}
            </p>
          ) : (
            <ol
              aria-label={t(m.title)}
              className="space-y-2"
              data-testid="relay-chain-list"
            >
              {snapshot.relays.map((entry, index) => {
                const badge = healthBadge(entry);
                const disableEnable =
                  busy || airGapped || (!entry.enabled && atEnabledCap);
                const confirmingRemove =
                  !airGapped &&
                  pendingConfirm?.id === entry.id &&
                  pendingConfirm.action === "remove";
                const rowPendingConfirm =
                  !airGapped && pendingConfirm?.id === entry.id
                    ? pendingConfirm
                    : null;
                return (
                  <li
                    className={cn(
                      "min-w-0 rounded-xl border bg-muted/30 p-3",
                      entry.active
                        ? "border-[var(--app-status-success-border)]"
                        : "border-border",
                    )}
                    data-relay-id={entry.id}
                    key={entry.id}
                  >
                    <div className="flex flex-col gap-2 sm:flex-row sm:items-start sm:justify-between">
                      <div className="min-w-0 flex-1 space-y-1">
                        <div className="flex flex-wrap items-center gap-1.5">
                          <span className="font-mono text-[11px] font-semibold tabular-nums text-muted-foreground">
                            #{index + 1}
                          </span>
                          <span className="truncate text-xs font-medium text-foreground">
                            {entry.label}
                          </span>
                          <StatusPill
                            tone={entry.active ? "success" : "neutral"}
                          >
                            {entry.active
                              ? t(m.activeBadge)
                              : entry.enabled
                                ? t(m.standbyBadge)
                                : t(m.disabledBadge)}
                          </StatusPill>
                          <StatusPill tone={badge.tone}>
                            <span className="tabular-nums">{badge.label}</span>
                          </StatusPill>
                        </div>

                        <p className="truncate font-mono text-[11px] text-muted-foreground">
                          {entry.url}
                        </p>

                        <div className="flex flex-wrap items-center gap-1.5 text-[11px] text-muted-foreground">
                          {entry.bareIp ? (
                            <span className="inline-flex items-center gap-1 rounded-md border border-border bg-card px-2 py-0.5">
                              <Icon icon={Shield01Icon} size={11} />
                              <span>
                                {entry.pinned
                                  ? t(m.bareIpPinnedBadge)
                                  : t(m.bareIpUnpinnedBadge)}
                              </span>
                            </span>
                          ) : null}
                          {entry.hasAuthToken ? (
                            <span className="inline-flex items-center gap-1 rounded-md border border-border bg-card px-2 py-0.5">
                              <Icon icon={Key01Icon} size={11} />
                              <span>{t(m.authTokenStoredBadge)}</span>
                            </span>
                          ) : null}
                        </div>

                        {entry.pinned && entry.certPinSha256 ? (
                          <details className="pt-1 text-[11px] text-muted-foreground">
                            <summary className="cursor-pointer select-none hover:text-foreground">
                              {t(m.advancedPinDetails)}
                            </summary>
                            <p className="mt-1 break-words rounded-md border border-border bg-card px-2 py-1 font-mono text-[10px] text-foreground">
                              {renderColonFingerprint(entry.certPinSha256)}
                            </p>
                          </details>
                        ) : null}

                        {(entry.health === "pin_required" ||
                          entry.health === "pin_mismatch") &&
                        entry.observedCertSha256 ? (
                          <div className="mt-2 space-y-1.5 rounded-lg border border-[var(--app-status-warning-border)] bg-[var(--app-status-warning-surface)] p-2.5 text-[11px] text-[var(--app-status-warning-text)]">
                            <p>{t(m.observedPinHint)}</p>
                            <p className="break-words font-mono text-[10px]">
                              {renderColonFingerprint(entry.observedCertSha256)}
                            </p>
                            <Button
                              disabled={busy || airGapped}
                              onClick={() => {
                                clearPendingConfirm();
                                setDialogError(undefined);
                                setEditing({
                                  entry,
                                  prefillPin: entry.observedCertSha256,
                                });
                              }}
                              size="compact"
                              tone="secondary"
                            >
                              {t(m.observedPinUseAction)}
                            </Button>
                          </div>
                        ) : null}
                      </div>

                      <div className="flex shrink-0 flex-wrap items-center gap-1">
                        <Button
                          aria-label={`${t(m.moveUp)} ${entry.label}`}
                          disabled={busy || airGapped || index === 0}
                          onClick={() => handleMove(index, -1)}
                          size="compact"
                          tone="ghost"
                        >
                          <Icon
                            className="rotate-180"
                            icon={ArrowDown01Icon}
                            size={13}
                          />
                        </Button>
                        <Button
                          aria-label={`${t(m.moveDown)} ${entry.label}`}
                          disabled={
                            busy ||
                            airGapped ||
                            index === snapshot.relays.length - 1
                          }
                          onClick={() => handleMove(index, 1)}
                          size="compact"
                          tone="ghost"
                        >
                          <Icon icon={ArrowDown01Icon} size={13} />
                        </Button>
                        <input
                          aria-checked={entry.enabled}
                          aria-label={t(m.enableToggleLabel, {
                            name: entry.label,
                          })}
                          checked={entry.enabled}
                          className="agent-connector-switch mx-1 shrink-0"
                          data-voice-risk="never"
                          disabled={disableEnable}
                          onChange={(e) => {
                            setNotice(undefined);
                            if (e.target.checked) {
                              clearPendingConfirm();
                              toggleMutation.mutate({
                                id: entry.id,
                                enabled: true,
                              });
                            } else {
                              requestImpactConfirm(entry, "disable");
                            }
                          }}
                          role="switch"
                          type="checkbox"
                        />
                        <Button
                          aria-label={`${t(m.updateAction)} ${entry.label}`}
                          disabled={busy || airGapped}
                          onClick={() => {
                            clearPendingConfirm();
                            setDialogError(undefined);
                            setEditing({ entry });
                          }}
                          size="compact"
                          tone="ghost"
                        >
                          <Icon icon={PencilEdit02Icon} size={13} />
                          <span>{t(m.updateAction)}</span>
                        </Button>
                        <Button
                          aria-label={
                            confirmingRemove
                              ? `${t(m.cancel)} ${entry.label}`
                              : `${t(m.removeAction)} ${entry.label}`
                          }
                          data-voice-risk={
                            confirmingRemove ? undefined : "never"
                          }
                          disabled={busy || airGapped}
                          onClick={() => {
                            if (confirmingRemove) {
                              clearPendingConfirm();
                            } else {
                              requestImpactConfirm(entry, "remove");
                            }
                          }}
                          size="compact"
                          tone="ghost"
                        >
                          {confirmingRemove ? (
                            t(m.cancel)
                          ) : (
                            <Icon icon={Delete02Icon} size={13} />
                          )}
                        </Button>
                        {confirmingRemove ? (
                          <Button
                            aria-label={`${t(m.confirmRemoveAction)} ${entry.label}`}
                            data-voice-risk="never"
                            disabled={busy || airGapped}
                            loading={removeMutation.isPending}
                            onClick={() => {
                              setNotice(undefined);
                              removeMutation.mutate(entry.id);
                            }}
                            size="compact"
                            tone="danger"
                          >
                            {t(m.confirmRemoveAction)}
                          </Button>
                        ) : null}
                      </div>
                    </div>
                    {rowPendingConfirm ? (
                      <RelayImpactWarningBanner
                        action={rowPendingConfirm.action}
                        airGapped={airGapped}
                        busy={busy}
                        impact={rowPendingConfirm.impact}
                        loadingImpact={rowPendingConfirm.loadingImpact}
                        onCancel={clearPendingConfirm}
                        onConfirmDisable={() => {
                          setNotice(undefined);
                          toggleMutation.mutate({
                            id: entry.id,
                            enabled: false,
                          });
                        }}
                        previewUnavailable={
                          rowPendingConfirm.previewUnavailable
                        }
                        relayLabel={entry.label}
                        submittingDisable={toggleMutation.isPending}
                      />
                    ) : null}
                  </li>
                );
              })}
            </ol>
          )}

          {atEnabledCap ? (
            <p className="text-[11px] tabular-nums text-muted-foreground">
              {t(m.enableCapHint, {
                enabled: snapshot.enabledCount,
                maxEnabled: snapshot.maxEnabledRelays,
              })}
            </p>
          ) : null}

          <p className="text-[11px] text-muted-foreground">
            {t(m.perHostTimeoutNote)}
          </p>

          <form
            className="space-y-2.5 border-t border-border pt-3"
            data-testid="relay-chain-add-form"
            onSubmit={handleAdd}
          >
            <p className="text-xs font-medium text-foreground">
              {t(m.addHeading)}
            </p>
            {atStoredCap ? (
              <p className="text-xs text-muted-foreground">
                {t(m.addLimitHint)}
              </p>
            ) : (
              <>
                <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                  <div className="space-y-1">
                    <label
                      className="block text-[11px] font-medium text-muted-foreground"
                      htmlFor={urlInputId}
                    >
                      {t(m.urlInputLabel)}
                    </label>
                    <input
                      autoCapitalize="none"
                      autoComplete="off"
                      className="h-9 w-full rounded-lg border border-border bg-app-surface px-3 font-mono text-xs text-foreground focus-visible:ring-2 focus-visible:ring-ring"
                      disabled={busy || airGapped}
                      id={urlInputId}
                      maxLength={512}
                      onChange={(e) => {
                        setDraftUrl(e.target.value);
                        setProblem(undefined);
                      }}
                      placeholder={t(m.urlInputPlaceholder)}
                      spellCheck={false}
                      value={draftUrl}
                    />
                  </div>
                  <div className="space-y-1">
                    <label
                      className="block text-[11px] font-medium text-muted-foreground"
                      htmlFor={labelInputId}
                    >
                      {t(m.labelInputLabel)}
                    </label>
                    <input
                      autoComplete="off"
                      className="h-9 w-full rounded-lg border border-border bg-app-surface px-3 text-xs text-foreground focus-visible:ring-2 focus-visible:ring-ring"
                      disabled={busy || airGapped}
                      id={labelInputId}
                      maxLength={64}
                      onChange={(e) => setDraftLabel(e.target.value)}
                      placeholder={t(m.labelInputPlaceholder)}
                      value={draftLabel}
                    />
                  </div>
                </div>

                {draftBareIp ? (
                  <div
                    className="space-y-1.5 rounded-lg border border-border bg-muted/40 p-2.5"
                    data-testid="relay-chain-bare-ip-pin-box"
                  >
                    <p className="text-xs text-foreground">{t(m.bareIpHint)}</p>
                    <label
                      className="block text-[11px] font-medium text-muted-foreground"
                      htmlFor={pinInputId}
                    >
                      {t(m.pinInputLabel)}
                    </label>
                    <input
                      autoCapitalize="none"
                      autoComplete="off"
                      className="h-9 w-full rounded-lg border border-border bg-app-surface px-3 font-mono text-xs text-foreground focus-visible:ring-2 focus-visible:ring-ring"
                      disabled={busy || airGapped}
                      id={pinInputId}
                      maxLength={128}
                      onChange={(e) => {
                        setDraftPin(e.target.value);
                        setProblem(undefined);
                      }}
                      placeholder={t(m.pinInputPlaceholder)}
                      spellCheck={false}
                      value={draftPin}
                    />
                  </div>
                ) : null}

                <div className="flex flex-col gap-2 sm:flex-row sm:items-end">
                  <div className="min-w-0 flex-1 space-y-1">
                    <label
                      className="block text-[11px] font-medium text-muted-foreground"
                      htmlFor={tokenInputId}
                    >
                      {t(m.authTokenLabel)}
                    </label>
                    <input
                      autoComplete="new-password"
                      className="h-9 w-full rounded-lg border border-border bg-app-surface px-3 text-xs text-foreground focus-visible:ring-2 focus-visible:ring-ring"
                      disabled={busy || airGapped}
                      id={tokenInputId}
                      maxLength={2048}
                      onChange={(e) => setDraftToken(e.target.value)}
                      placeholder={t(m.authTokenPlaceholder)}
                      type="password"
                      value={draftToken}
                    />
                  </div>
                  <Button
                    data-voice-risk="never"
                    disabled={busy || airGapped || !draftUrl.trim()}
                    loading={addMutation.isPending}
                    tone="primary"
                    type="submit"
                  >
                    {t(m.addAction)}
                  </Button>
                </div>
              </>
            )}
          </form>
        </>
      ) : !loading && failure !== "unavailable" ? (
        <CompanionWarningCallout>{t(m.hostOnly)}</CompanionWarningCallout>
      ) : null}

      {failure && failure !== "hostOnly" ? (
        <p className="text-xs text-app-danger" role="alert">
          {failureMessage(failure)}
        </p>
      ) : null}

      {editing ? (
        <RelayChainUpdateDialog
          entry={editing.entry}
          initialPin={editing.prefillPin}
          onClose={() => {
            setDialogError(undefined);
            setEditing(null);
          }}
          onSubmit={(input) => updateEndpointMutation.mutate(input)}
          pending={updateEndpointMutation.isPending}
          serverError={dialogError}
        />
      ) : null}
    </CompanionCard>
  );
}
