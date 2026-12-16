import { Alert02Icon, Shield01Icon } from "@hugeicons/core-free-icons";
import { useQuery } from "@tanstack/react-query";
import { useEffect, useRef } from "react";

import { Icon } from "@/components/ui/icon";
import { Select, SelectItem } from "@/components/ui/select";
import { useAirgap } from "@/features/airgap/airgap-context";
import { teamHubData } from "@/features/teamhub/teamhub-api";
import type { TeamHubClient } from "@/features/teamhub/teamhub-client";
import { useT } from "@/i18n/use-translation";
import { cn } from "@/lib/cn";

import {
  KNOWN_RESULTS_TO_MODES,
  KNOWN_RUNS_IN_MODES,
  type ResultsToModeValue,
  type RunsInModeValue,
} from "./routine-cadence";
import {
  DIALOG_SMALL_FIELD_CLASS,
  formatExternalResultsToOptionLabel,
} from "./routine-dialog-editors";
import { normalizeExternalResultsTarget } from "./routine-event-rules";
import { routineP2Messages as pm } from "./routine-p2.messages";
import { routinesMessages as m } from "./routines.messages";

interface BoundChannelOption {
  readonly target: string;
  readonly label: string;
}

export interface RoutineExternalDeliveryFieldProps {
  readonly busy: boolean;
  readonly client: TeamHubClient;
  readonly effectiveHasMention: boolean;
  readonly mentionActorId: string;
  readonly onResultsToModeChange: (mode: ResultsToModeValue) => void;
  readonly onResultsToTargetChange: (target: string) => void;
  readonly onRunsInChange: (mode: RunsInModeValue) => void;
  readonly resultsToMode: ResultsToModeValue;
  readonly resultsToTarget: string;
  readonly runsInMode: RunsInModeValue;
  readonly tenantId?: string;
}

export function RoutineExternalDeliveryField({
  busy,
  client,
  effectiveHasMention,
  mentionActorId,
  onResultsToModeChange,
  onResultsToTargetChange,
  onRunsInChange,
  resultsToMode,
  resultsToTarget,
  runsInMode,
  tenantId,
}: RoutineExternalDeliveryFieldProps) {
  const t = useT();
  const airgap = useAirgap();

  const isExternalChannel = resultsToMode === "external_channel";
  const isLinearIssue = resultsToMode === "linear_issue";
  const isExternalMode = isExternalChannel || isLinearIssue;
  const externalDisabled = runsInMode === "new_thread" || !effectiveHasMention;

  const requestEpochRef = useRef(0);
  const activeAbortRef = useRef<AbortController | null>(null);

  useEffect(() => {
    return () => {
      requestEpochRef.current += 1;
      activeAbortRef.current?.abort();
      activeAbortRef.current = null;
    };
  }, [airgap.enabled, isExternalChannel, mentionActorId, tenantId]);

  const boundChannelsQuery = useQuery({
    enabled: isExternalChannel && typeof client.api?.GET === "function",
    queryFn: async ({ signal }): Promise<BoundChannelOption[]> => {
      const epoch = ++requestEpochRef.current;
      activeAbortRef.current?.abort();
      const controller = new AbortController();
      activeAbortRef.current = controller;
      const forwardAbort = () => controller.abort();
      if (signal.aborted) {
        controller.abort();
      } else {
        signal.addEventListener("abort", forwardAbort, { once: true });
      }
      const isStale = () =>
        controller.signal.aborted ||
        signal.aborted ||
        epoch !== requestEpochRef.current;

      const options: BoundChannelOption[] = [];
      const seen = new Set<string>();
      const pushOption = (target: string, label: string) => {
        if (!target || seen.has(target)) return;
        seen.add(target);
        options.push({ target, label });
      };

      try {
        try {
          const imResp = await teamHubData(
            client.api.GET("/v0/channels", { signal: controller.signal }),
          );
          if (isStale()) return [];
          for (const binding of imResp?.bindings ?? []) {
            if (!binding?.id || !binding.enabled) continue;
            const providerLabel =
              binding.provider === "telegram" ? "Telegram" : "WeChat";
            const friendly =
              binding.display_label ||
              binding.remote_display_name ||
              binding.bot_username ||
              binding.id;
            pushOption(
              `channel:${binding.id}`,
              `${providerLabel} · ${friendly}`,
            );
          }
        } catch {
          if (isStale()) return [];
          // Optional channel list unavailable in current environment.
        }

        if (tenantId && mentionActorId.trim() && !isStale()) {
          try {
            const threads = await teamHubData(
              client.api.GET(
                "/v0/tenants/{tenantId}/agents/{agentId}/external-threads",
                {
                  params: {
                    path: {
                      tenantId,
                      agentId: mentionActorId.trim(),
                    },
                    query: { limit: 50 },
                  },
                  signal: controller.signal,
                },
              ),
            );
            if (isStale()) return [];
            for (const link of threads?.items ?? []) {
              if (
                !link ||
                link.provider !== "slack" ||
                !link.binding_id ||
                !link.channel_id
              ) {
                continue;
              }
              const target = `channel:${link.binding_id}:${link.channel_id}`;
              const label = `Slack · ${link.channel_id}`;
              pushOption(target, label);
            }
          } catch {
            if (isStale()) return [];
            // Agent external threads optional.
          }
        }

        // Pure-local flight mode MUST skip live Slack conversations requests.
        if (
          !airgap.enabled &&
          !isStale() &&
          typeof client.listExternalConnections === "function"
        ) {
          try {
            const connList = await client.listExternalConnections({
              signal: controller.signal,
            });
            if (isStale()) return [];
            const activeSlack = (connList?.connections ?? []).filter(
              (conn) => conn.provider === "slack" && conn.status === "active",
            );
            if (
              activeSlack.length === 1 &&
              typeof client.listSlackConversations === "function"
            ) {
              const conn = activeSlack[0]!;
              const convs = await client.listSlackConversations(
                conn.id,
                { limit: 30 },
                { signal: controller.signal },
              );
              if (isStale()) return [];
              for (const conv of convs?.conversations ?? []) {
                if (!conv?.id) continue;
                const name = conv.name
                  ? `#${conv.name.replace(/^#/u, "")}`
                  : conv.id;
                pushOption(`channel:${conn.id}:${conv.id}`, `Slack · ${name}`);
              }
            }
          } catch {
            if (isStale()) return [];
            // Slack conversations optional.
          }
        }

        return isStale() ? [] : options;
      } finally {
        signal.removeEventListener("abort", forwardAbort);
        if (activeAbortRef.current === controller) {
          activeAbortRef.current = null;
        }
      }
    },
    queryKey: [
      "teamhub",
      tenantId ?? "",
      mentionActorId,
      airgap.enabled ? "airgap" : "online",
      "routine-bound-external-channels",
    ],
    retry: false,
    staleTime: 30_000,
  });

  const boundChannels = boundChannelsQuery.data ?? [];
  const normalizedTarget = isExternalMode
    ? normalizeExternalResultsTarget(resultsToMode, resultsToTarget)
    : null;
  const showTargetError =
    isExternalMode && Boolean(resultsToTarget.trim()) && !normalizedTarget;

  return (
    <div className="flex flex-col gap-2.5">
      {/* Orchestration modes: runs_in_mode + results_to_mode */}
      <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
        <div className="flex flex-col gap-1 text-xs">
          <span className="font-medium text-foreground">
            {t(m.runsInModeLabel)}
          </span>
          <Select
            aria-label={t(m.runsInModeLabel)}
            className="h-8 w-full text-xs font-normal"
            disabled={busy}
            onValueChange={(value) => onRunsInChange(value)}
            value={runsInMode}
          >
            <SelectItem value="room">{t(m.runsInRoom)}</SelectItem>
            <SelectItem value="new_thread">{t(m.runsInNewThread)}</SelectItem>
            <SelectItem disabled={!effectiveHasMention} value="fresh_session">
              {t(m.runsInFreshSession)}
            </SelectItem>
            {runsInMode && !KNOWN_RUNS_IN_MODES.has(runsInMode) ? (
              <SelectItem value={runsInMode}>{runsInMode}</SelectItem>
            ) : null}
          </Select>
        </div>

        <div className="flex flex-col gap-1 text-xs">
          <span className="font-medium text-foreground">
            {t(m.resultsToModeLabel)}
          </span>
          <Select
            aria-label={t(m.resultsToModeLabel)}
            className="h-8 w-full text-xs font-normal"
            disabled={busy || runsInMode === "new_thread"}
            onValueChange={(value) => onResultsToModeChange(value)}
            value={resultsToMode}
          >
            <SelectItem disabled={runsInMode === "new_thread"} value="room">
              {t(m.resultsToRoom)}
            </SelectItem>
            <SelectItem
              disabled={runsInMode === "fresh_session"}
              value="thread"
            >
              {t(m.resultsToThread)}
            </SelectItem>
            <SelectItem
              disabled={runsInMode === "new_thread" || !effectiveHasMention}
              value="none"
            >
              {t(m.resultsToNone)}
            </SelectItem>
            <SelectItem disabled={externalDisabled} value="external_channel">
              {t(m.resultsToExternalChannel)}
            </SelectItem>
            <SelectItem disabled={externalDisabled} value="linear_issue">
              {t(m.resultsToLinearIssue)}
            </SelectItem>
            {resultsToMode &&
            !KNOWN_RESULTS_TO_MODES.has(resultsToMode) &&
            resultsToMode !== "external_channel" &&
            resultsToMode !== "linear_issue" ? (
              <SelectItem value={resultsToMode}>
                {formatExternalResultsToOptionLabel(
                  resultsToMode,
                  resultsToTarget,
                  t,
                )}
              </SelectItem>
            ) : null}
          </Select>
        </div>
      </div>

      {/* External channel selector & manual input */}
      {isExternalChannel ? (
        <div
          className="flex flex-col gap-2 rounded-lg border border-border bg-card p-2.5 text-xs"
          data-testid="routine-external-channel-config"
        >
          {boundChannels.length > 0 ? (
            <div className="flex flex-col gap-1">
              <span className="text-[11px] font-medium text-foreground">
                {t(pm.externalTargetBoundQuickPick)}
              </span>
              <div className="flex flex-wrap gap-1.5">
                {boundChannels.map((opt) => (
                  <button
                    aria-pressed={resultsToTarget.trim() === opt.target}
                    className="select-pill text-[11px]"
                    disabled={busy}
                    key={opt.target}
                    onClick={() => onResultsToTargetChange(opt.target)}
                    type="button"
                  >
                    {opt.label}
                  </button>
                ))}
              </div>
            </div>
          ) : null}

          <label className="flex flex-col gap-1">
            <span className="text-[11px] font-medium text-foreground">
              {t(pm.externalTargetChannelLabel)}
            </span>
            <input
              aria-invalid={showTargetError ? true : undefined}
              className={cn(
                DIALOG_SMALL_FIELD_CLASS,
                "h-8 w-full font-mono",
                showTargetError && "border-destructive",
              )}
              data-testid="routine-external-channel-input"
              disabled={busy}
              maxLength={256}
              onChange={(event) => onResultsToTargetChange(event.target.value)}
              placeholder={t(pm.externalTargetChannelPlaceholder)}
              type="text"
              value={resultsToTarget}
            />
          </label>

          {showTargetError ? (
            <p className="text-[11px] text-destructive" role="alert">
              {t(pm.externalTargetChannelInvalid)}
            </p>
          ) : normalizedTarget ? (
            <span className="font-mono text-[11px] text-muted-foreground">
              {t(pm.externalTargetNormalizedHint, {
                target: normalizedTarget.canonical,
              })}
            </span>
          ) : null}
        </div>
      ) : null}

      {/* Linear Issue target input */}
      {isLinearIssue ? (
        <div
          className="flex flex-col gap-1.5 rounded-lg border border-border bg-card p-2.5 text-xs"
          data-testid="routine-linear-issue-config"
        >
          <label className="flex flex-col gap-1">
            <span className="text-[11px] font-medium text-foreground">
              {t(pm.externalTargetLinearLabel)}
            </span>
            <input
              aria-invalid={showTargetError ? true : undefined}
              className={cn(
                DIALOG_SMALL_FIELD_CLASS,
                "h-8 w-full font-mono",
                showTargetError && "border-destructive",
              )}
              data-testid="routine-linear-issue-input"
              disabled={busy}
              maxLength={256}
              onChange={(event) => onResultsToTargetChange(event.target.value)}
              placeholder={t(pm.externalTargetLinearPlaceholder)}
              type="text"
              value={resultsToTarget}
            />
          </label>
          {showTargetError ? (
            <p className="text-[11px] text-destructive" role="alert">
              {t(pm.externalTargetLinearInvalid)}
            </p>
          ) : normalizedTarget ? (
            <span className="font-mono text-[11px] text-muted-foreground">
              {t(pm.externalTargetNormalizedHint, {
                target: normalizedTarget.canonical,
              })}
            </span>
          ) : null}
        </div>
      ) : null}

      {/* Privacy + Airgap flight-mode notice for external results_to */}
      {isExternalMode ? (
        <div
          className="flex flex-col gap-1.5 rounded-lg border border-(--app-status-warning-text)/30 bg-(--app-status-warning-surface) px-3 py-2 text-[11px] leading-4 text-foreground"
          data-testid="routine-external-delivery-notice"
        >
          <div className="flex items-start gap-2">
            <Icon
              className="mt-0.5 shrink-0 text-(--app-status-warning-text)"
              icon={Shield01Icon}
              size={13}
            />
            <span>{t(pm.externalDeliveryPrivacyNotice)}</span>
          </div>
          {airgap.enabled ? (
            <div
              className="flex items-start gap-2 text-(--app-status-warning-text)"
              data-testid="routine-external-delivery-airgap-notice"
            >
              <Icon className="mt-0.5 shrink-0" icon={Alert02Icon} size={13} />
              <span>{t(pm.externalDeliveryAirgapNotice)}</span>
            </div>
          ) : null}
        </div>
      ) : null}

      {runsInMode === "new_thread" ? (
        <p className="text-[11px] leading-4 text-muted-foreground">
          {t(m.resultsToNewThreadLockedHint)}
        </p>
      ) : !effectiveHasMention ? (
        <p className="text-[11px] leading-4 text-muted-foreground">
          {t(m.orchestrationRequiresAgentHint)}
        </p>
      ) : null}
    </div>
  );
}
