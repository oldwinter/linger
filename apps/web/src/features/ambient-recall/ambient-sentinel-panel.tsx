import {
  ClipboardIcon,
  ComputerTerminal01Icon,
  Delete02Icon,
  Download01Icon,
  FlashIcon,
  Globe02Icon,
  Notification01Icon,
  PauseIcon,
  PlayIcon,
  PlusSignIcon,
  Shield01Icon,
  SparklesIcon,
} from "@hugeicons/core-free-icons";
import { errorMessage } from "@linger/service-kit";
import { useState, type FormEvent } from "react";

import { Button } from "@/components/ui/button";
import { Field } from "@/components/ui/field";
import { FormFeedback } from "@/components/ui/form-feedback";
import { Icon, type IconSvgElement } from "@/components/ui/icon";
import { ModalDialog } from "@/components/ui/modal-dialog";
import { Select, SelectItem } from "@/components/ui/select";
import {
  SettingsGroup,
  SettingsRow,
  SettingsRowText,
} from "@/components/ui/settings-group";
import { StatusPill } from "@/components/ui/status-pill";
import { commonMessages } from "@/i18n/common.messages";
import { formatLocale, type Language } from "@/i18n/language";
import { useTranslation } from "@/i18n/use-translation";
import { cn } from "@/lib/cn";

import { ambientRecallStrings as m } from "./ambient-recall.messages";
import { AmbientToggleSwitch } from "./ambient-toggle-switch";
import type { AmbientRecallApi } from "./api";
import {
  useAddSentinelRule,
  usePauseSentinel,
  useRemoveSentinelRule,
  useResumeSentinel,
  useToggleSentinelRule,
  useUpdateSentinelConfig,
  useUpdateTriggerStatus,
} from "./queries";
import type {
  CompiledRule,
  SentinelDecisionAction,
  SentinelSnapshot,
  SentinelSourceKind,
  SentinelTriggerRecord,
} from "./types";

export interface AmbientSentinelPanelProps {
  readonly api: AmbientRecallApi;
  readonly snapshot: SentinelSnapshot;
  readonly onQuickAction?: (
    trigger: SentinelTriggerRecord,
    action: SentinelDecisionAction,
  ) => void | Promise<void>;
}

const DEFAULT_SUPPORTED_SENTINEL_SOURCES: readonly SentinelSourceKind[] = [
  "clipboard",
  "downloads",
];

function safeArray<T>(value: readonly T[] | undefined | null): readonly T[] {
  return Array.isArray(value) ? value : [];
}

function safeNonNegativeCount(value: number | null | undefined): number {
  return Number.isFinite(value) && (value as number) >= 0
    ? Math.round(value as number)
    : 0;
}

function sourceIcon(source: SentinelSourceKind): IconSvgElement {
  switch (source) {
    case "clipboard":
      return ClipboardIcon;
    case "downloads":
      return Download01Icon;
    case "terminal":
      return ComputerTerminal01Icon;
    case "browser":
      return Globe02Icon;
    default:
      return Notification01Icon;
  }
}

function formatShortTime(iso: string, language: Language): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  return date.toLocaleTimeString(formatLocale(language), {
    hour: "2-digit",
    minute: "2-digit",
  });
}

function summarizeRuleTokens(rule: CompiledRule): readonly string[] {
  const predicates = rule?.predicates;
  const chips: string[] = [];
  for (const ext of safeArray(predicates?.fileExtensions)) {
    chips.push(`ext:${ext}`);
  }
  for (const domain of safeArray(predicates?.urlDomains)) {
    chips.push(`domain:${domain}`);
  }
  for (const kw of safeArray(predicates?.keywords).slice(0, 4)) {
    chips.push(`kw:${kw}`);
  }
  for (const pattern of safeArray(predicates?.regexSources).slice(0, 2)) {
    chips.push(`/${pattern}/`);
  }
  if (predicates?.requireTerminalError) {
    chips.push("terminal:error");
  }
  return chips;
}

export function AmbientSentinelPanel({
  api,
  snapshot,
  onQuickAction,
}: AmbientSentinelPanelProps) {
  const { language, t } = useTranslation();
  const locale = formatLocale(language);
  const updateConfig = useUpdateSentinelConfig(api);
  const addRule = useAddSentinelRule(api);
  const toggleRule = useToggleSentinelRule(api);
  const removeRule = useRemoveSentinelRule(api);
  const pauseSentinel = usePauseSentinel(api);
  const resumeSentinel = useResumeSentinel(api);
  const updateTriggerStatus = useUpdateTriggerStatus(api);

  const [ruleName, setRuleName] = useState("");
  const [ruleCondition, setRuleCondition] = useState("");
  const [preferredAction, setPreferredAction] =
    useState<SentinelDecisionAction>("quick_note_prompt");
  const [formError, setFormError] = useState<string | null>(null);
  const [mutationError, setMutationError] = useState<string | null>(null);
  const [pendingRemoveRule, setPendingRemoveRule] =
    useState<CompiledRule | null>(null);
  const [confirmRemoveError, setConfirmRemoveError] = useState<string | null>(
    null,
  );
  const [triggerActionError, setTriggerActionError] = useState<string | null>(
    null,
  );
  const [pendingTriggerAction, setPendingTriggerAction] = useState<{
    readonly id: string;
    readonly action: SentinelDecisionAction | "dismiss";
  } | null>(null);

  function reportMutationError(error: unknown) {
    setMutationError(errorMessage(error) || t(m.actionFailed));
  }

  const { config, paused, running } = snapshot;
  const rules = safeArray(snapshot.rules);
  const recentTriggers = safeArray(snapshot.recentTriggers);
  const eventsSeen = safeNonNegativeCount(snapshot.stats?.eventsSeen);
  const silentlyDropped = safeNonNegativeCount(snapshot.stats?.silentlyDropped);
  const triggeredCount = safeNonNegativeCount(snapshot.stats?.triggered);
  const cloudCallsAvoided = safeNonNegativeCount(
    snapshot.stats?.cloudCallsAvoided,
  );

  const supportedSources = new Set<SentinelSourceKind>(
    Array.isArray(snapshot.supportedSources)
      ? snapshot.supportedSources
      : DEFAULT_SUPPORTED_SENTINEL_SOURCES,
  );
  const supportedSourceKeys = (
    ["clipboard", "downloads", "terminal", "browser"] as const
  ).filter((source) => supportedSources.has(source));
  const activeSourceCount = supportedSourceKeys.filter((source) =>
    Boolean(config?.sources?.[source]),
  ).length;

  const dropPct =
    eventsSeen > 0 ? Math.round((silentlyDropped / eventsSeen) * 100) : 100;

  const sourceRows: readonly {
    readonly key: SentinelSourceKind;
    readonly title: string;
    readonly description: string;
  }[] = [
    {
      key: "clipboard",
      title: t(m.sourceClipboardTitle),
      description: t(m.sourceClipboardDescription),
    },
    {
      key: "downloads",
      title: t(m.sourceDownloadsTitle),
      description: t(m.sourceDownloadsDescription),
    },
    {
      key: "terminal",
      title: t(m.sourceTerminalTitle),
      description: t(m.sourceTerminalDescription),
    },
    {
      key: "browser",
      title: t(m.sourceBrowserTitle),
      description: t(m.sourceBrowserDescription),
    },
  ];

  function handleAddRule(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const trimmedName = ruleName.trim();
    const trimmedCondition = ruleCondition.trim();
    if (!trimmedName || trimmedCondition.length < 3) {
      setFormError(t(m.ruleFormError));
      return;
    }
    setFormError(null);
    setMutationError(null);
    const id = `rule-${Date.now().toString(36)}`;
    addRule.mutate(
      {
        id,
        name: trimmedName,
        naturalCondition: trimmedCondition,
        preferredAction,
        enabled: true,
      },
      {
        onError: reportMutationError,
        onSuccess: () => {
          setRuleName("");
          setRuleCondition("");
        },
      },
    );
  }

  async function handleTriggerAction(
    trigger: SentinelTriggerRecord,
    action: SentinelDecisionAction,
  ) {
    setTriggerActionError(null);
    if (!onQuickAction) {
      setTriggerActionError(t(m.triggerActionUnavailable));
      return;
    }
    setPendingTriggerAction({ id: trigger.id, action });
    try {
      await onQuickAction(trigger, action);
      await updateTriggerStatus.mutateAsync({
        triggerId: trigger.id,
        status: "accepted",
      });
    } catch (error) {
      setTriggerActionError(errorMessage(error) || t(m.triggerActionFailed));
    } finally {
      setPendingTriggerAction((current) =>
        current?.id === trigger.id ? null : current,
      );
    }
  }

  return (
    <div className="space-y-5" data-ambient-sentinel-panel>
      {mutationError ? (
        <FormFeedback tone="danger">{mutationError}</FormFeedback>
      ) : null}

      {/* Header & Master Opt-In Card */}
      <section className="rounded-xl border border-border bg-card p-4 shadow-outline">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="min-w-0 flex-1 space-y-1">
            <div className="flex flex-wrap items-center gap-2">
              <h2 className="text-base font-semibold text-foreground">
                {t(m.sentinelTitle)}
              </h2>
              <StatusPill
                tone={running ? "success" : paused ? "warning" : "neutral"}
              >
                {running
                  ? t(m.statusActive)
                  : paused
                    ? t(m.statusPaused)
                    : t(m.statusOff)}
              </StatusPill>
              <span className="inline-flex items-center gap-1 rounded-full bg-muted px-2 py-0.5 text-xs font-medium text-muted-foreground">
                <Icon icon={Shield01Icon} size={12} />
                {t(m.badgeZeroCost)}
              </span>
            </div>
            <p className="text-xs leading-relaxed text-muted-foreground">
              {t(m.sentinelSubtitle)}
            </p>
          </div>

          <div className="flex shrink-0 items-center gap-2.5">
            {config.enabled ? (
              <Button
                aria-pressed={paused}
                loading={pauseSentinel.isPending || resumeSentinel.isPending}
                onClick={() => {
                  setMutationError(null);
                  if (paused) {
                    resumeSentinel.mutate(undefined, {
                      onError: reportMutationError,
                    });
                  } else {
                    pauseSentinel.mutate(undefined, {
                      onError: reportMutationError,
                    });
                  }
                }}
                size="compact"
                tone="secondary"
              >
                {pauseSentinel.isPending || resumeSentinel.isPending ? null : (
                  <Icon icon={paused ? PlayIcon : PauseIcon} size={13} />
                )}
                {paused ? t(m.sentinelResume) : t(m.sentinelPause)}
              </Button>
            ) : null}
            <AmbientToggleSwitch
              checked={config.enabled}
              disabled={updateConfig.isPending}
              label={t(m.sentinelMasterLabel)}
              onCheckedChange={(enabled) => {
                setMutationError(null);
                updateConfig.mutate(
                  { enabled },
                  { onError: reportMutationError },
                );
              }}
            />
          </div>
        </div>
        <p className="mt-2 text-xs text-muted-foreground">
          {t(m.sentinelMasterDescription)}
        </p>
      </section>

      {/* Efficiency Metrics Card */}
      <section
        aria-label={t(m.efficiencyHeading)}
        className="rounded-xl border border-border bg-card p-4 shadow-outline"
        data-sentinel-efficiency-card
      >
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <Icon className="text-app-muted" icon={FlashIcon} size={16} />
            <h3 className="text-sm font-medium text-foreground">
              {t(m.efficiencyHeading)}
            </h3>
          </div>
          <StatusPill tone="success">
            {t(m.efficiencyDropRate, { pct: String(dropPct) })}
          </StatusPill>
        </div>

        <div className="mt-3 grid grid-cols-2 gap-3 sm:grid-cols-4">
          <MetricTile
            label={t(m.metricEventsSeen)}
            value={eventsSeen.toLocaleString(locale)}
          />
          <MetricTile
            label={t(m.metricSilentlyDropped)}
            value={silentlyDropped.toLocaleString(locale)}
          />
          <MetricTile
            label={t(m.metricTriggered)}
            value={triggeredCount.toLocaleString(locale)}
          />
          <MetricTile
            emphasis
            label={t(m.metricCloudAvoided)}
            value={cloudCallsAvoided.toLocaleString(locale)}
          />
        </div>

        <div
          aria-label={t(m.efficiencyHeading)}
          aria-valuemax={100}
          aria-valuemin={0}
          aria-valuenow={Math.min(100, Math.max(0, dropPct))}
          className="mt-3 flex h-2 w-full overflow-hidden rounded-full bg-muted"
          role="progressbar"
        >
          <div
            className="h-full bg-app-success transition-all duration-300 motion-reduce:transition-none"
            style={{ width: `${Math.min(100, Math.max(0, dropPct))}%` }}
          />
        </div>
        <p className="mt-2 text-xs text-muted-foreground">
          {t(m.efficiencyFootnote)}
        </p>
      </section>

      {/* Per-Source Opt-In Toggles */}
      <SettingsGroup
        label={t(m.sentinelSourcesHeading)}
        meta={t(m.sentinelSourcesMeta, {
          active: String(activeSourceCount),
          total: String(supportedSourceKeys.length),
        })}
      >
        {sourceRows.map((row) => {
          const supported = supportedSources.has(row.key);
          return (
            <SettingsRow
              className="border-t border-border/60"
              icon={<Icon icon={sourceIcon(row.key)} size={16} />}
              key={row.key}
            >
              <SettingsRowText
                description={row.description}
                title={row.title}
              />
              <div className="flex shrink-0 items-center gap-2">
                {!supported ? (
                  <StatusPill tone="neutral">
                    {t(m.sourceUnavailableBadge)}
                  </StatusPill>
                ) : null}
                <AmbientToggleSwitch
                  checked={supported && Boolean(config?.sources?.[row.key])}
                  disabled={
                    !supported || !config.enabled || updateConfig.isPending
                  }
                  label={row.title}
                  onCheckedChange={(checked) => {
                    if (!supported) return;
                    setMutationError(null);
                    updateConfig.mutate(
                      { sources: { [row.key]: checked } },
                      { onError: reportMutationError },
                    );
                  }}
                />
              </div>
            </SettingsRow>
          );
        })}
      </SettingsGroup>

      {/* Compiled Rules List + Add Rule Form */}
      <section className="space-y-3 rounded-xl border border-border bg-card p-4 shadow-outline">
        <div className="flex items-center justify-between gap-2">
          <h3 className="text-sm font-medium text-foreground">
            {t(m.rulesHeading)}
          </h3>
          <span className="text-xs tabular-nums text-muted-foreground">
            {rules.length}
          </span>
        </div>

        {rules.length === 0 ? (
          <p className="rounded-lg bg-muted/50 px-3 py-4 text-center text-xs text-muted-foreground">
            {t(m.rulesEmpty)}
          </p>
        ) : (
          <ul className="space-y-2">
            {rules.map((rule) => {
              const chips = summarizeRuleTokens(rule);
              const cooldownMinutes = Math.max(
                1,
                Math.round(
                  (Number.isFinite(rule.cooldownMs)
                    ? rule.cooldownMs
                    : 60_000) / 60_000,
                ),
              );
              return (
                <li
                  className="rounded-lg border border-border/70 bg-app-surface p-3"
                  key={rule.id}
                >
                  <div className="flex flex-wrap items-start justify-between gap-2">
                    <div className="min-w-0 flex-1 space-y-1">
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="text-sm font-medium text-foreground">
                          {rule.name}
                        </span>
                        <StatusPill
                          tone={
                            rule.preferredAction === "wake_another_me"
                              ? "info"
                              : "neutral"
                          }
                        >
                          {rule.preferredAction === "wake_another_me"
                            ? t(m.actionWakeAnotherMe)
                            : t(m.actionQuickNote)}
                        </StatusPill>
                        <span className="text-xs text-muted-foreground">
                          {t(m.ruleCooldownLabel, {
                            minutes: String(cooldownMinutes),
                          })}
                        </span>
                        {rule.predicates?.frequency ? (
                          <span className="rounded bg-muted px-1.5 py-0.5 font-mono text-[11px] text-foreground">
                            {t(m.ruleFrequencyBadge, {
                              count: String(
                                rule.predicates.frequency.minOccurrences,
                              ),
                              minutes: String(
                                Math.max(
                                  1,
                                  Math.round(
                                    rule.predicates.frequency.windowMs / 60_000,
                                  ),
                                ),
                              ),
                            })}
                          </span>
                        ) : null}
                      </div>
                      <p className="break-words text-xs text-muted-foreground">
                        {rule.naturalCondition}
                      </p>
                      {chips.length > 0 ? (
                        <div className="flex flex-wrap gap-1 pt-1">
                          {chips.map((chip) => (
                            <span
                              className="max-w-full break-all rounded bg-muted px-1.5 py-0.5 font-mono text-[11px] text-muted-foreground"
                              key={chip}
                            >
                              {chip}
                            </span>
                          ))}
                        </div>
                      ) : null}
                    </div>

                    <div className="flex shrink-0 items-center gap-2.5">
                      <AmbientToggleSwitch
                        checked={rule.enabled}
                        disabled={toggleRule.isPending}
                        label={t(m.ruleToggleLabel, { name: rule.name })}
                        onCheckedChange={(enabled) => {
                          setMutationError(null);
                          toggleRule.mutate(
                            { ruleId: rule.id, enabled },
                            { onError: reportMutationError },
                          );
                        }}
                      />
                      <Button
                        aria-label={`${t(m.ruleRemove)} ${rule.name}`}
                        data-voice-risk="never"
                        disabled={removeRule.isPending}
                        onClick={() => {
                          setConfirmRemoveError(null);
                          setPendingRemoveRule(rule);
                        }}
                        size="compactIcon"
                        tone="ghost"
                      >
                        <Icon icon={Delete02Icon} size={14} />
                      </Button>
                    </div>
                  </div>
                </li>
              );
            })}
          </ul>
        )}

        <form
          className="space-y-3 border-t border-border/60 pt-3"
          onSubmit={handleAddRule}
        >
          <p className="text-xs font-medium text-app-muted">
            {t(m.addRuleHeading)}
          </p>
          {formError ? (
            <FormFeedback tone="danger">{formError}</FormFeedback>
          ) : null}
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <Field
              label={t(m.ruleNameLabel)}
              onChange={(event) => setRuleName(event.target.value)}
              placeholder={t(m.ruleNamePlaceholder)}
              value={ruleName}
            />
            <div className="ui-field">
              <span className="mb-1.5 block text-sm font-medium text-foreground">
                {t(m.ruleActionLabel)}
              </span>
              <Select
                aria-label={t(m.ruleActionLabel)}
                onValueChange={(value) => {
                  if (
                    value === "quick_note_prompt" ||
                    value === "wake_another_me"
                  ) {
                    setPreferredAction(value);
                  }
                }}
                value={preferredAction}
              >
                <SelectItem value="quick_note_prompt">
                  {t(m.actionQuickNote)}
                </SelectItem>
                <SelectItem value="wake_another_me">
                  {t(m.actionWakeAnotherMe)}
                </SelectItem>
              </Select>
            </div>
          </div>
          <Field
            label={t(m.ruleConditionLabel)}
            onChange={(event) => setRuleCondition(event.target.value)}
            placeholder={t(m.ruleConditionPlaceholder)}
            value={ruleCondition}
          />
          <div className="flex justify-end">
            <Button
              loading={addRule.isPending}
              size="compact"
              tone="primary"
              type="submit"
            >
              {addRule.isPending ? null : (
                <Icon icon={PlusSignIcon} size={14} />
              )}
              {t(m.ruleAddButton)}
            </Button>
          </div>
        </form>
      </section>

      {/* Recent Trigger Feed */}
      <section className="space-y-3 rounded-xl border border-border bg-card p-4 shadow-outline">
        <div className="flex items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <Icon
              className="text-app-muted"
              icon={Notification01Icon}
              size={16}
            />
            <h3 className="text-sm font-medium text-foreground">
              {t(m.triggersHeading)}
            </h3>
          </div>
          <span className="text-xs tabular-nums text-muted-foreground">
            {recentTriggers.length}
          </span>
        </div>

        {triggerActionError ? (
          <FormFeedback tone="danger">{triggerActionError}</FormFeedback>
        ) : null}

        {recentTriggers.length === 0 ? (
          <p className="rounded-lg bg-muted/50 px-3 py-5 text-center text-xs text-muted-foreground">
            {t(m.triggersEmpty)}
          </p>
        ) : (
          <ul className="space-y-2.5" data-sentinel-trigger-feed>
            {recentTriggers.map((trigger) => (
              <li
                className="rounded-lg border border-border/70 bg-app-surface p-3"
                key={trigger.id}
              >
                <div className="flex flex-wrap items-start justify-between gap-2">
                  <div className="flex min-w-0 items-center gap-2">
                    <span className="flex size-7 shrink-0 items-center justify-center rounded-md bg-muted text-foreground">
                      <Icon icon={sourceIcon(trigger.source)} size={14} />
                    </span>
                    <div className="min-w-0">
                      <p className="truncate text-sm font-medium text-foreground">
                        {trigger.ruleName}
                      </p>
                      <p className="text-xs tabular-nums text-muted-foreground">
                        {formatShortTime(trigger.createdAt, language)} ·{" "}
                        {t(m.triggerConfidence, {
                          pct: String(
                            Math.round(
                              (Number.isFinite(trigger.confidence)
                                ? trigger.confidence
                                : 0) * 100,
                            ),
                          ),
                        })}
                      </p>
                    </div>
                  </div>
                  <StatusPill
                    tone={
                      trigger.status === "accepted"
                        ? "success"
                        : trigger.status === "dismissed"
                          ? "neutral"
                          : "info"
                    }
                  >
                    {trigger.status === "accepted"
                      ? t(m.triggerAccepted)
                      : trigger.status === "dismissed"
                        ? t(m.triggerDismissed)
                        : t(m.triggerPending)}
                  </StatusPill>
                </div>

                <p className="mt-2 break-words text-sm text-foreground">
                  {trigger.summary}
                </p>
                <p className="mt-1 break-words text-xs text-muted-foreground">
                  {trigger.suggestedAction}
                </p>

                {trigger.status === "pending" ? (
                  <div className="mt-3 flex flex-wrap items-center gap-2">
                    <Button
                      disabled={
                        pendingTriggerAction?.id === trigger.id ||
                        updateTriggerStatus.isPending
                      }
                      loading={
                        pendingTriggerAction?.id === trigger.id &&
                        pendingTriggerAction.action === "quick_note_prompt"
                      }
                      onClick={() => {
                        void handleTriggerAction(trigger, "quick_note_prompt");
                      }}
                      size="compact"
                      tone="subtle"
                    >
                      {pendingTriggerAction?.id === trigger.id &&
                      pendingTriggerAction.action ===
                        "quick_note_prompt" ? null : (
                        <Icon icon={SparklesIcon} size={13} />
                      )}
                      {t(m.triggerSaveQuickNote)}
                    </Button>
                    <Button
                      disabled={
                        pendingTriggerAction?.id === trigger.id ||
                        updateTriggerStatus.isPending
                      }
                      loading={
                        pendingTriggerAction?.id === trigger.id &&
                        pendingTriggerAction.action === "wake_another_me"
                      }
                      onClick={() => {
                        void handleTriggerAction(trigger, "wake_another_me");
                      }}
                      size="compact"
                      tone="secondary"
                    >
                      {pendingTriggerAction?.id === trigger.id &&
                      pendingTriggerAction.action ===
                        "wake_another_me" ? null : (
                        <Icon icon={FlashIcon} size={13} />
                      )}
                      {t(m.triggerWakeAnotherMe)}
                    </Button>
                    <Button
                      data-voice-close
                      disabled={
                        pendingTriggerAction?.id === trigger.id ||
                        updateTriggerStatus.isPending
                      }
                      loading={
                        pendingTriggerAction?.id === trigger.id &&
                        pendingTriggerAction.action === "dismiss"
                      }
                      onClick={() => {
                        setTriggerActionError(null);
                        setPendingTriggerAction({
                          id: trigger.id,
                          action: "dismiss",
                        });
                        updateTriggerStatus.mutate(
                          {
                            triggerId: trigger.id,
                            status: "dismissed",
                          },
                          {
                            onError: (error) => {
                              setTriggerActionError(
                                errorMessage(error) || t(m.triggerActionFailed),
                              );
                            },
                            onSettled: () => {
                              setPendingTriggerAction((current) =>
                                current?.id === trigger.id ? null : current,
                              );
                            },
                          },
                        );
                      }}
                      size="compact"
                      tone="ghost"
                    >
                      {t(m.triggerDismiss)}
                    </Button>
                  </div>
                ) : null}
              </li>
            ))}
          </ul>
        )}
      </section>

      {pendingRemoveRule ? (
        <ModalDialog
          closeOnBackdrop={!removeRule.isPending}
          description={t(m.ruleRemoveConfirmDescription, {
            name: pendingRemoveRule.name,
          })}
          footer={
            <>
              <Button
                disabled={removeRule.isPending}
                onClick={() => {
                  setPendingRemoveRule(null);
                  setConfirmRemoveError(null);
                }}
                tone="secondary"
              >
                {t(commonMessages.cancel)}
              </Button>
              <Button
                data-voice-risk="never"
                loading={removeRule.isPending}
                onClick={() => {
                  const ruleId = pendingRemoveRule.id;
                  setConfirmRemoveError(null);
                  setMutationError(null);
                  removeRule.mutate(ruleId, {
                    onError: (error) => {
                      setConfirmRemoveError(
                        errorMessage(error) || t(m.actionFailed),
                      );
                    },
                    onSuccess: () => {
                      setPendingRemoveRule((current) =>
                        current?.id === ruleId ? null : current,
                      );
                    },
                  });
                }}
                tone="danger"
              >
                {t(m.ruleRemoveConfirmAction)}
              </Button>
            </>
          }
          onClose={() => {
            if (!removeRule.isPending) {
              setPendingRemoveRule(null);
              setConfirmRemoveError(null);
            }
          }}
          size="sm"
          title={t(m.ruleRemoveConfirmTitle)}
        >
          {confirmRemoveError ? (
            <div className="px-5 py-3">
              <FormFeedback tone="danger">{confirmRemoveError}</FormFeedback>
            </div>
          ) : null}
        </ModalDialog>
      ) : null}
    </div>
  );
}

function MetricTile({
  emphasis = false,
  label,
  value,
}: {
  readonly emphasis?: boolean;
  readonly label: string;
  readonly value: string;
}) {
  return (
    <div className="rounded-lg border border-border/60 bg-muted/40 px-3 py-2.5">
      <p className="text-xs text-muted-foreground">{label}</p>
      <p
        className={cn(
          "mt-1 text-lg font-semibold tabular-nums",
          emphasis ? "text-app-success" : "text-foreground",
        )}
      >
        {value}
      </p>
    </div>
  );
}
