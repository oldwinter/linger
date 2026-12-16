import {
  Add01Icon,
  ArrowDown01Icon,
  ArrowRight01Icon,
  Delete02Icon,
  InformationCircleIcon,
} from "@hugeicons/core-free-icons";
import { useQuery } from "@tanstack/react-query";
import { useState } from "react";

import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { Select, SelectItem } from "@/components/ui/select";
import { StatusPill } from "@/components/ui/status-pill";
import { useAirgap } from "@/features/airgap/airgap-context";
import { teamHubData } from "@/features/teamhub/teamhub-api";
import type { TeamHubClient } from "@/features/teamhub/teamhub-client";
import type {
  TeamHubExternalConnection,
  TeamHubRoutineEventRule,
  TeamHubRoutineWebhookProvisioningSummary,
} from "@/features/teamhub/teamhub-types";
import { useT } from "@/i18n/use-translation";
import { cn } from "@/lib/cn";

import { formatEventRuleChip } from "./routine-cadence";
import { DIALOG_SMALL_FIELD_CLASS } from "./routine-dialog-editors";
import {
  formatProvisioningStatus,
  sanitizeProvisioningHint,
} from "./routine-dialog-helpers";
import {
  defaultEventRuleForSource,
  EVENT_LISTENER_SOURCE_CATALOG,
  type EventRuleSourceKey,
  getEventSourceSpec,
  hasGitHubAutoProvisionScope,
  hasRedactedEventRules,
  isSourceConnected,
  MAX_EVENT_LISTENER_RULES,
  parseEventRuleFilterList,
  sanitizeWebhookDisplayName,
  transitionEventRule,
} from "./routine-event-rules";
import { routineP2Messages as pm } from "./routine-p2.messages";
import { routinesMessages as m } from "./routines.messages";

const ANY_WEBHOOK_OPTION = "__any_webhook__";
const KEPT_WEBHOOK_OPTION = "__kept_webhook__";
const WEBHOOK_INDEX_PREFIX = "wh_idx:";

interface WebhookOption {
  readonly id: string;
  readonly safeName: string | null;
  readonly adapter: string;
}

export interface RoutineEventListenerEditorProps {
  readonly client: TeamHubClient;
  readonly disabled: boolean;
  readonly initialRedactedLocked?: boolean;
  readonly isEditing: boolean;
  readonly onChange: (rules: TeamHubRoutineEventRule[]) => void;
  readonly provisioning?: readonly TeamHubRoutineWebhookProvisioningSummary[];
  readonly rules: readonly TeamHubRoutineEventRule[];
  readonly rulesChanged?: boolean;
  readonly tenantId?: string;
}

function countRuleFilters(rule: TeamHubRoutineEventRule): number {
  let count = 0;
  if (Array.isArray(rule.in) && rule.in.length > 0) count += 1;
  if (rule.contains?.trim()) count += 1;
  if (Array.isArray(rule.from) && rule.from.length > 0) count += 1;
  if (Array.isArray(rule.except) && rule.except.length > 0) count += 1;
  if (rule.subject?.trim()) count += 1;
  if (rule.label?.trim()) count += 1;
  if (rule.project?.trim()) count += 1;
  return count;
}

function provisioningTone(
  status: string,
): "success" | "warning" | "neutral" | "danger" {
  const norm = status.trim().toLowerCase();
  if (norm === "active" || norm === "reused") return "success";
  if (norm === "air_gapped_blocked") return "neutral";
  if (norm === "forbidden" || norm === "failed") return "danger";
  return "warning";
}

function provisioningStatusLabel(
  status: string,
  t: ReturnType<typeof useT>,
): string {
  return formatProvisioningStatus(status, t);
}

export function RoutineEventListenerEditor({
  client,
  disabled,
  initialRedactedLocked = false,
  isEditing,
  onChange,
  provisioning,
  rules,
  rulesChanged = true,
  tenantId,
}: RoutineEventListenerEditorProps) {
  const t = useT();
  const airgap = useAirgap();
  const redactedLocked =
    initialRedactedLocked || (isEditing && hasRedactedEventRules(rules));
  const [expandedRules, setExpandedRules] = useState<ReadonlySet<number>>(
    () => new Set(),
  );
  // Mask previously-saved `contains` strings so secret-shaped keywords are
  // never echoed back into DOM text when opening an existing listener.
  const [editingContainsIdx, setEditingContainsIdx] = useState<
    ReadonlySet<number>
  >(() => new Set());
  const [listTextOverrides, setListTextOverrides] = useState<
    Readonly<Record<string, string>>
  >({});

  const hasWebhookRule = rules.some((rule) => rule.source === "webhook");

  const connectionsQuery = useQuery({
    enabled:
      !redactedLocked && typeof client.listExternalConnections === "function",
    queryFn: async () => {
      try {
        const res = await client.listExternalConnections();
        return Array.isArray(res?.connections) ? res.connections : [];
      } catch {
        return [] as TeamHubExternalConnection[];
      }
    },
    queryKey: ["teamhub", "external-connections", "routine-trigger-options"],
    retry: false,
    staleTime: 30_000,
  });

  const webhooksQuery = useQuery({
    enabled:
      !redactedLocked &&
      Boolean(tenantId) &&
      hasWebhookRule &&
      typeof client.api?.GET === "function",
    queryFn: async () => {
      try {
        const res = await teamHubData(
          client.api.GET("/v0/tenants/{tenantId}/webhooks", {
            params: {
              path: { tenantId: tenantId! },
              query: { limit: 100 },
            },
          }),
        );
        return (Array.isArray(res?.items) ? res.items : []).map(
          (item): WebhookOption => ({
            id: item.id,
            safeName: sanitizeWebhookDisplayName(item.name),
            adapter: item.adapter,
          }),
        );
      } catch {
        return [] as WebhookOption[];
      }
    },
    queryKey: [
      "teamhub",
      tenantId ?? "",
      "webhooks",
      "routine-trigger-options",
    ],
    retry: false,
    staleTime: 30_000,
  });

  const connections = connectionsQuery.data ?? [];
  const webhooks = webhooksQuery.data ?? [];

  if (redactedLocked) {
    return (
      <div
        className="flex flex-col gap-2 rounded-lg border border-border bg-app-surface-soft/60 p-3"
        data-testid="routine-event-listener-rules-readonly"
      >
        <div className="flex flex-wrap gap-1.5">
          {rules.map((rule, index) => (
            <code
              className="inline-flex max-w-full items-center break-all rounded-md border border-border bg-card px-2 py-0.5 font-mono text-[11px] text-foreground"
              key={`${rule.source}.${rule.event}-${index}`}
            >
              {formatEventRuleChip(rule)}
            </code>
          ))}
        </div>
        <p className="text-[11px] leading-4 text-muted-foreground">
          {t(pm.eventListenerRedactedLockedHint)}
        </p>
      </div>
    );
  }

  function updateRule(index: number, nextRule: TeamHubRoutineEventRule) {
    if (disabled) return;
    onChange(rules.map((rule, i) => (i === index ? nextRule : rule)));
  }

  function addRule() {
    if (disabled || rules.length >= MAX_EVENT_LISTENER_RULES) return;
    const preferredSource =
      EVENT_LISTENER_SOURCE_CATALOG.find((spec) =>
        isSourceConnected(spec.source, connections, webhooks.length),
      )?.source ?? "slack";
    onChange([...rules, defaultEventRuleForSource(preferredSource)]);
  }

  function removeRule(index: number) {
    if (disabled || rules.length <= 1) return;
    onChange(rules.filter((_, i) => i !== index));
    setListTextOverrides({});
    setEditingContainsIdx(new Set());
  }

  function toggleFilters(index: number) {
    setExpandedRules((prev) => {
      const next = new Set(prev);
      if (next.has(index)) next.delete(index);
      else next.add(index);
      return next;
    });
  }

  function applyRuleTransition(
    index: number,
    prevRule: TeamHubRoutineEventRule,
    nextRule: TeamHubRoutineEventRule,
  ) {
    const scopeKey = `${index}:in`;
    const fromKey = `${index}:from`;
    const exceptKey = `${index}:except`;
    const listChanged = (
      prev: readonly string[] | undefined,
      next: readonly string[] | undefined,
    ) => JSON.stringify(prev ?? []) !== JSON.stringify(next ?? []);
    if (
      prevRule.source !== nextRule.source ||
      listChanged(prevRule.in, nextRule.in) ||
      listChanged(prevRule.from, nextRule.from) ||
      listChanged(prevRule.except, nextRule.except)
    ) {
      setListTextOverrides((prev) => {
        const copy = { ...prev };
        if (
          prevRule.source !== nextRule.source ||
          listChanged(prevRule.in, nextRule.in)
        ) {
          delete copy[scopeKey];
        }
        if (
          prevRule.source !== nextRule.source ||
          listChanged(prevRule.from, nextRule.from)
        ) {
          delete copy[fromKey];
        }
        if (
          prevRule.source !== nextRule.source ||
          listChanged(prevRule.except, nextRule.except)
        ) {
          delete copy[exceptKey];
        }
        return copy;
      });
    }
    updateRule(index, nextRule);
  }

  // Compute OAuth auto-webhook eligibility for GitHub / Linear rules.
  // GitHub auto-provisioning in TeamHub requires a concrete `owner/repo` scope
  // (`in` or `subject=owner/repo#...`); unscoped GitHub rules skip auto-setup.
  const oauthProvidersUsed = (["github", "linear"] as const).filter((src) =>
    rules.some((rule) => rule.source === src),
  );
  const githubRules = rules.filter((rule) => rule.source === "github");
  const githubConnected = isSourceConnected(
    "github",
    connections,
    webhooks.length,
  );
  const githubHasScopedRule = githubRules.some(hasGitHubAutoProvisionScope);
  const githubHasUnscopedRule =
    githubConnected &&
    githubRules.some((rule) => !hasGitHubAutoProvisionScope(rule));
  const connectedOauthProviders = oauthProvidersUsed.filter((src) => {
    if (!isSourceConnected(src, connections, webhooks.length)) return false;
    if (src === "github") return githubHasScopedRule;
    return true;
  });
  const missingOauthProviders = oauthProvidersUsed.filter(
    (src) => !isSourceConnected(src, connections, webhooks.length),
  );
  const providerDisplay = (src: "github" | "linear") =>
    t(
      src === "github"
        ? pm.eventListenerSourceGithub
        : pm.eventListenerSourceLinear,
    );

  return (
    <div
      className="flex flex-col gap-2.5"
      data-testid="routine-event-listener-editor"
    >
      {/* Redacted summary chips when editing existing listener */}
      {isEditing && rules.length > 0 ? (
        <div
          className="flex flex-wrap gap-1.5 rounded-lg border border-border/70 bg-app-surface-soft/50 px-2.5 py-2"
          data-testid="routine-event-listener-summary-chips"
        >
          {rules.map((rule, index) => (
            <code
              className="inline-flex max-w-full items-center break-all rounded-md border border-border bg-card px-2 py-0.5 font-mono text-[11px] text-foreground"
              key={`summary-${rule.source}.${rule.event}-${index}`}
            >
              {formatEventRuleChip(rule)}
            </code>
          ))}
        </div>
      ) : null}

      <div className="flex items-center justify-between gap-2">
        <div className="min-w-0">
          <span className="block text-xs font-medium text-foreground">
            {t(pm.eventListenerRulesHeading)}
          </span>
          <p className="text-[11px] leading-4 text-muted-foreground">
            {t(pm.eventListenerRulesHint)}
          </p>
        </div>
        {rules.length < MAX_EVENT_LISTENER_RULES ? (
          <Button
            data-testid="event-listener-add-rule"
            disabled={disabled}
            onClick={addRule}
            size="compact"
            tone="secondary"
            type="button"
          >
            <Icon icon={Add01Icon} size={12} />
            <span>{t(pm.eventListenerAddRule)}</span>
          </Button>
        ) : null}
      </div>

      {/* Rule cards */}
      <div className="flex flex-col gap-2">
        {rules.map((rule, index) => {
          const spec = getEventSourceSpec(rule.source);
          const connected = isSourceConnected(
            rule.source,
            connections,
            webhooks.length,
          );
          const filtersOpen = expandedRules.has(index);
          const filterCount = countRuleFilters(rule);
          const hasSavedContains =
            isEditing &&
            Boolean(rule.contains?.trim()) &&
            !editingContainsIdx.has(index);
          const fromList = Array.isArray(rule.from) ? rule.from : [];
          const hasFromMe = fromList.some(
            (entry) => entry.toLowerCase() === "me",
          );
          const scopeKey = `${index}:in`;
          const fromKey = `${index}:from`;
          const exceptKey = `${index}:except`;
          const scopeLabel =
            rule.source === "github"
              ? t(pm.filterScopeGithub)
              : rule.source === "slack"
                ? t(pm.filterScopeSlack)
                : t(pm.filterScopeLinear);
          const scopePlaceholder =
            rule.source === "github"
              ? t(pm.filterScopeGithubPlaceholder)
              : rule.source === "slack"
                ? t(pm.filterScopeSlackPlaceholder)
                : t(pm.filterScopeLinearPlaceholder);

          const matchedWebhook = rule.webhook_id
            ? webhooks.find((wh) => wh.id === rule.webhook_id)
            : undefined;

          return (
            <div
              className="flex flex-col gap-2 rounded-lg border border-border bg-card p-2.5"
              data-testid={`event-listener-rule-card-${index}`}
              key={`rule-card-${index}`}
            >
              <div className="flex items-center justify-between gap-2">
                <div className="flex items-center gap-1.5">
                  <span className="text-[11px] font-medium text-muted-foreground">
                    {t(pm.eventListenerRuleLabel, { index: index + 1 })}
                  </span>
                  <span
                    className={cn(
                      "inline-flex items-center gap-1 rounded-full px-1.5 py-0.5 text-[10px] font-medium",
                      airgap.enabled && rule.source !== "webhook"
                        ? "bg-muted text-muted-foreground"
                        : connected
                          ? "bg-(--app-status-success-surface) text-(--app-status-success-text)"
                          : "bg-app-surface-soft text-muted-foreground",
                    )}
                  >
                    <span
                      aria-hidden="true"
                      className={cn(
                        "size-1.5 rounded-full",
                        airgap.enabled && rule.source !== "webhook"
                          ? "bg-muted-foreground"
                          : connected
                            ? "bg-(--app-status-success-text)"
                            : "bg-(--app-status-warning-text)",
                      )}
                    />
                    {airgap.enabled && rule.source !== "webhook"
                      ? t(pm.eventListenerStatusAirgapped)
                      : connected
                        ? t(pm.eventListenerStatusConnected)
                        : rule.source === "webhook"
                          ? t(pm.eventListenerStatusReady)
                          : t(pm.eventListenerStatusNotConnected)}
                  </span>
                </div>
                {rules.length > 1 ? (
                  <button
                    aria-label={t(pm.eventListenerRemoveRule)}
                    className="flex size-6 items-center justify-center rounded text-muted-foreground transition-colors hover:bg-accent hover:text-destructive focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                    data-testid={`event-listener-remove-rule-${index}`}
                    data-voice-risk="never"
                    disabled={disabled}
                    onClick={() => removeRule(index)}
                    title={t(pm.eventListenerRemoveRule)}
                    type="button"
                  >
                    <Icon icon={Delete02Icon} size={13} />
                  </button>
                ) : null}
              </div>

              {/* Primary row: Source + Event */}
              <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                <div className="flex flex-col gap-1 text-xs">
                  <span className="text-[11px] font-medium text-foreground">
                    {t(pm.eventListenerSourceLabel)}
                  </span>
                  <Select
                    aria-label={`${t(pm.eventListenerSourceLabel)} ${index + 1}`}
                    className="h-8 w-full text-xs font-normal"
                    disabled={disabled}
                    onValueChange={(value) => {
                      const nextSource = value as EventRuleSourceKey;
                      applyRuleTransition(
                        index,
                        rule,
                        transitionEventRule(rule, nextSource),
                      );
                    }}
                    value={rule.source}
                  >
                    {EVENT_LISTENER_SOURCE_CATALOG.map((item) => (
                      <SelectItem key={item.source} value={item.source}>
                        {t(item.label)}
                      </SelectItem>
                    ))}
                  </Select>
                </div>

                <div className="flex flex-col gap-1 text-xs">
                  <span className="text-[11px] font-medium text-foreground">
                    {t(pm.eventListenerEventLabel)}
                  </span>
                  <Select
                    aria-label={`${t(pm.eventListenerEventLabel)} ${index + 1}`}
                    className="h-8 w-full text-xs font-normal"
                    disabled={disabled}
                    onValueChange={(value) =>
                      applyRuleTransition(
                        index,
                        rule,
                        transitionEventRule(rule, rule.source, value),
                      )
                    }
                    value={rule.event}
                  >
                    {(spec?.events ?? []).map((opt) => (
                      <SelectItem key={opt.event} value={opt.event}>
                        {t(opt.label)}
                      </SelectItem>
                    ))}
                    {rule.event &&
                    !(spec?.events ?? []).some(
                      (opt) => opt.event === rule.event,
                    ) ? (
                      <SelectItem value={rule.event}>{rule.event}</SelectItem>
                    ) : null}
                  </Select>
                </div>
              </div>

              {/* Contextual quick controls (Slack on=mine, GitHub from=me, Webhook endpoint picker) */}
              {rule.source === "slack" && rule.event === "reaction" ? (
                <label className="flex cursor-pointer select-none items-center gap-2 text-xs text-foreground">
                  <input
                    checked={rule.on === "mine"}
                    className="size-3.5 rounded border-input accent-foreground"
                    data-testid={`event-rule-slack-on-mine-${index}`}
                    disabled={disabled}
                    onChange={(event) => {
                      const next = { ...rule };
                      if (event.target.checked) next.on = "mine";
                      else delete next.on;
                      updateRule(index, next);
                    }}
                    type="checkbox"
                  />
                  <span>{t(pm.filterSlackReactionMine)}</span>
                </label>
              ) : null}

              {rule.source === "github" && rule.event === "pr_opened" ? (
                <label className="flex cursor-pointer select-none items-center gap-2 text-xs text-foreground">
                  <input
                    checked={hasFromMe}
                    className="size-3.5 rounded border-input accent-foreground"
                    data-testid={`event-rule-github-from-me-${index}`}
                    disabled={disabled}
                    onChange={(event) => {
                      const withoutMe = fromList.filter(
                        (entry) => entry.toLowerCase() !== "me",
                      );
                      const nextFrom = event.target.checked
                        ? [...withoutMe, "me"]
                        : withoutMe;
                      const next = { ...rule };
                      if (nextFrom.length > 0) next.from = nextFrom;
                      else delete next.from;
                      setListTextOverrides((prev) => {
                        const copy = { ...prev };
                        delete copy[fromKey];
                        return copy;
                      });
                      updateRule(index, next);
                    }}
                    type="checkbox"
                  />
                  <span>{t(pm.filterGithubOwnPrs)}</span>
                </label>
              ) : null}

              {rule.source === "webhook" ? (
                <div className="flex flex-col gap-1 text-xs">
                  <span className="text-[11px] font-medium text-foreground">
                    {t(pm.filterWebhookLabel)}
                  </span>
                  <Select
                    aria-label={`${t(pm.filterWebhookLabel)} ${index + 1}`}
                    className="h-8 w-full text-xs font-normal"
                    disabled={disabled}
                    onValueChange={(value) => {
                      const next = { ...rule };
                      if (value === ANY_WEBHOOK_OPTION) {
                        delete next.webhook_id;
                      } else if (value === KEPT_WEBHOOK_OPTION) {
                        return;
                      } else if (value.startsWith(WEBHOOK_INDEX_PREFIX)) {
                        const idx = Number.parseInt(
                          value.slice(WEBHOOK_INDEX_PREFIX.length),
                          10,
                        );
                        const chosen = webhooks[idx];
                        if (chosen?.id) next.webhook_id = chosen.id;
                      }
                      updateRule(index, next);
                    }}
                    value={
                      !rule.webhook_id
                        ? ANY_WEBHOOK_OPTION
                        : matchedWebhook
                          ? `${WEBHOOK_INDEX_PREFIX}${webhooks.indexOf(matchedWebhook)}`
                          : KEPT_WEBHOOK_OPTION
                    }
                  >
                    <SelectItem value={ANY_WEBHOOK_OPTION}>
                      {t(pm.filterWebhookAny)}
                    </SelectItem>
                    {webhooks.map((wh, whIdx) => (
                      <SelectItem
                        key={`${WEBHOOK_INDEX_PREFIX}${whIdx}`}
                        value={`${WEBHOOK_INDEX_PREFIX}${whIdx}`}
                      >
                        {sanitizeWebhookDisplayName(wh.safeName) ??
                          t(pm.filterWebhookHiddenName, { index: whIdx + 1 })}
                      </SelectItem>
                    ))}
                    {rule.webhook_id && !matchedWebhook ? (
                      <SelectItem value={KEPT_WEBHOOK_OPTION}>
                        {t(pm.filterWebhookConfigured)}
                      </SelectItem>
                    ) : null}
                  </Select>
                  <span className="text-[11px] text-muted-foreground">
                    {t(pm.filterWebhookManageHint)}
                  </span>
                </div>
              ) : null}

              {/* Progressive disclosure: More filters */}
              <div className="border-t border-border/60 pt-1.5">
                <button
                  aria-expanded={filtersOpen}
                  className="inline-flex items-center gap-1.5 text-[11px] font-medium text-muted-foreground transition-colors hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                  data-testid={`event-rule-more-filters-${index}`}
                  onClick={() => toggleFilters(index)}
                  type="button"
                >
                  <Icon
                    icon={filtersOpen ? ArrowDown01Icon : ArrowRight01Icon}
                    size={12}
                  />
                  <span>{t(pm.eventListenerMoreFilters)}</span>
                  {filterCount > 0 ? (
                    <span className="rounded-full bg-app-surface-soft px-1.5 py-0.5 text-[10px] tabular-nums text-muted-foreground ring-1 ring-border">
                      {t(pm.eventListenerFiltersCount, { count: filterCount })}
                    </span>
                  ) : null}
                </button>

                {filtersOpen ? (
                  <div className="mt-2 grid grid-cols-1 gap-2 sm:grid-cols-2">
                    {spec?.supportsIn ? (
                      <label className="flex flex-col gap-1 text-xs">
                        <span className="text-[11px] font-medium text-foreground">
                          {scopeLabel}
                        </span>
                        <input
                          className={`${DIALOG_SMALL_FIELD_CLASS} h-8 w-full`}
                          disabled={disabled}
                          onChange={(event) => {
                            const raw = event.target.value;
                            setListTextOverrides((prev) => ({
                              ...prev,
                              [scopeKey]: raw,
                            }));
                            const parsed = parseEventRuleFilterList(raw, {
                              stripHash: rule.source === "slack",
                            });
                            const next = { ...rule };
                            if (parsed.length > 0) next.in = parsed;
                            else delete next.in;
                            updateRule(index, next);
                          }}
                          placeholder={scopePlaceholder}
                          type="text"
                          value={
                            listTextOverrides[scopeKey] ??
                            (rule.in ?? []).join(", ")
                          }
                        />
                      </label>
                    ) : null}

                    <label className="flex flex-col gap-1 text-xs">
                      <span className="text-[11px] font-medium text-foreground">
                        {t(pm.filterContainsLabel)}
                      </span>
                      <input
                        className={`${DIALOG_SMALL_FIELD_CLASS} h-8 w-full`}
                        disabled={disabled}
                        maxLength={512}
                        onChange={(event) => {
                          const raw = event.target.value;
                          setEditingContainsIdx((prev) =>
                            new Set(prev).add(index),
                          );
                          const next = { ...rule };
                          if (raw.trim()) next.contains = raw;
                          else delete next.contains;
                          updateRule(index, next);
                        }}
                        placeholder={
                          hasSavedContains
                            ? t(pm.filterContainsMaskedPlaceholder)
                            : t(pm.filterContainsPlaceholder)
                        }
                        type="text"
                        value={hasSavedContains ? "" : (rule.contains ?? "")}
                      />
                      {hasSavedContains ? (
                        <button
                          className="self-start text-[11px] text-muted-foreground underline-offset-2 hover:text-foreground hover:underline"
                          disabled={disabled}
                          onClick={() => {
                            setEditingContainsIdx((prev) =>
                              new Set(prev).add(index),
                            );
                            const next = { ...rule };
                            delete next.contains;
                            updateRule(index, next);
                          }}
                          type="button"
                        >
                          {t(pm.filterContainsClear)}
                        </button>
                      ) : null}
                    </label>

                    {spec?.supportsFromExcept ? (
                      <>
                        <label className="flex flex-col gap-1 text-xs">
                          <span className="text-[11px] font-medium text-foreground">
                            {t(pm.filterFromLabel)}
                          </span>
                          <input
                            className={`${DIALOG_SMALL_FIELD_CLASS} h-8 w-full`}
                            disabled={disabled}
                            onChange={(event) => {
                              const raw = event.target.value;
                              setListTextOverrides((prev) => ({
                                ...prev,
                                [fromKey]: raw,
                              }));
                              const parsed = parseEventRuleFilterList(raw);
                              const next = { ...rule };
                              if (parsed.length > 0) next.from = parsed;
                              else delete next.from;
                              updateRule(index, next);
                            }}
                            placeholder={t(pm.filterFromPlaceholder)}
                            type="text"
                            value={
                              listTextOverrides[fromKey] ??
                              (rule.from ?? []).join(", ")
                            }
                          />
                        </label>

                        <label className="flex flex-col gap-1 text-xs">
                          <span className="text-[11px] font-medium text-foreground">
                            {t(pm.filterExceptLabel)}
                          </span>
                          <input
                            className={`${DIALOG_SMALL_FIELD_CLASS} h-8 w-full`}
                            disabled={disabled}
                            onChange={(event) => {
                              const raw = event.target.value;
                              setListTextOverrides((prev) => ({
                                ...prev,
                                [exceptKey]: raw,
                              }));
                              const parsed = parseEventRuleFilterList(raw);
                              const next = { ...rule };
                              if (parsed.length > 0) next.except = parsed;
                              else delete next.except;
                              updateRule(index, next);
                            }}
                            placeholder={t(pm.filterExceptPlaceholder)}
                            type="text"
                            value={
                              listTextOverrides[exceptKey] ??
                              (rule.except ?? []).join(", ")
                            }
                          />
                        </label>
                      </>
                    ) : null}

                    <label className="flex flex-col gap-1 text-xs">
                      <span className="text-[11px] font-medium text-foreground">
                        {t(pm.filterSubjectLabel)}
                      </span>
                      <input
                        className={`${DIALOG_SMALL_FIELD_CLASS} h-8 w-full`}
                        disabled={disabled}
                        maxLength={512}
                        onChange={(event) => {
                          const next = { ...rule };
                          if (event.target.value.trim()) {
                            next.subject = event.target.value;
                          } else {
                            delete next.subject;
                          }
                          updateRule(index, next);
                        }}
                        placeholder={t(pm.filterSubjectPlaceholder)}
                        type="text"
                        value={rule.subject ?? ""}
                      />
                    </label>

                    {(rule.source === "github" && rule.event === "labeled") ||
                    rule.source === "linear" ? (
                      <label className="flex flex-col gap-1 text-xs">
                        <span className="text-[11px] font-medium text-foreground">
                          {t(pm.filterLabelLabel)}
                        </span>
                        <input
                          className={`${DIALOG_SMALL_FIELD_CLASS} h-8 w-full`}
                          disabled={disabled}
                          maxLength={128}
                          onChange={(event) => {
                            const next = { ...rule };
                            if (event.target.value.trim()) {
                              next.label = event.target.value;
                            } else {
                              delete next.label;
                            }
                            updateRule(index, next);
                          }}
                          placeholder={t(pm.filterLabelPlaceholder)}
                          type="text"
                          value={rule.label ?? ""}
                        />
                      </label>
                    ) : null}

                    {rule.source === "linear" ? (
                      <label className="flex flex-col gap-1 text-xs">
                        <span className="text-[11px] font-medium text-foreground">
                          {t(pm.filterLinearInitiativeLabel)}
                        </span>
                        <input
                          className={`${DIALOG_SMALL_FIELD_CLASS} h-8 w-full`}
                          disabled={disabled}
                          maxLength={200}
                          onChange={(event) => {
                            const next = { ...rule };
                            if (event.target.value.trim()) {
                              next.project = event.target.value;
                            } else {
                              delete next.project;
                            }
                            updateRule(index, next);
                          }}
                          placeholder={t(pm.filterLinearInitiativePlaceholder)}
                          type="text"
                          value={rule.project ?? ""}
                        />
                      </label>
                    ) : null}
                  </div>
                ) : null}
              </div>
            </div>
          );
        })}
      </div>

      {/* OAuth Auto-Webhook Provisioning status banner (redacted, zero secrets) */}
      {provisioning && provisioning.length > 0 ? (
        <div
          className="flex flex-col gap-1.5 rounded-lg border border-border bg-app-surface-soft px-3 py-2 text-xs"
          data-testid="event-listener-provisioning-summary"
        >
          {provisioning.map((entry, idx) => (
            <div
              className="flex flex-wrap items-center gap-1.5"
              key={`${entry.provider}-${entry.target}-${idx}`}
            >
              <StatusPill tone={provisioningTone(entry.status)}>
                {provisioningStatusLabel(entry.status, t)}
              </StatusPill>
              <span className="font-medium text-foreground">
                {providerDisplay(entry.provider)} ·{" "}
                {sanitizeProvisioningHint(entry.target)}
              </span>
              {entry.hint ? (
                <span className="text-[11px] text-muted-foreground">
                  {sanitizeProvisioningHint(entry.hint)}
                </span>
              ) : null}
            </div>
          ))}
        </div>
      ) : oauthProvidersUsed.length > 0 ? (
        <div
          className="flex items-start gap-2 rounded-lg border border-border bg-app-surface-soft px-3 py-2 text-xs text-muted-foreground"
          data-testid="event-listener-oauth-status"
        >
          <Icon
            className="mt-0.5 shrink-0 text-(--app-info)"
            icon={InformationCircleIcon}
            size={14}
          />
          <div className="flex min-w-0 flex-1 flex-col gap-1 leading-4">
            {isEditing && !rulesChanged ? (
              <span data-testid="event-listener-rename-noop-hint">
                {t(pm.webhookProvisionRenameNoOpHint)}
              </span>
            ) : airgap.enabled ? (
              <span data-testid="event-listener-airgap-provision-hint">
                {t(pm.webhookProvisionAirgapHint, {
                  providers: oauthProvidersUsed.map(providerDisplay).join(", "),
                })}
              </span>
            ) : (
              <>
                {connectedOauthProviders.length > 0 ? (
                  <span
                    className="text-foreground/85"
                    data-testid="event-listener-auto-attempt-hint"
                  >
                    {t(pm.webhookProvisionAutoReady, {
                      providers: connectedOauthProviders
                        .map(providerDisplay)
                        .join(", "),
                    })}
                  </span>
                ) : null}
                {githubHasUnscopedRule ? (
                  <span data-testid="event-listener-github-scope-required">
                    {t(pm.webhookProvisionGithubScopeRequired)}
                  </span>
                ) : null}
                {missingOauthProviders.length > 0 ? (
                  <span>
                    {t(pm.webhookProvisionManualHint, {
                      providers: missingOauthProviders
                        .map(providerDisplay)
                        .join(", "),
                    })}
                  </span>
                ) : null}
              </>
            )}
          </div>
        </div>
      ) : null}

      {isEditing ? (
        <p className="text-[11px] leading-4 text-muted-foreground">
          {t(m.eventListenerEditHint)}
        </p>
      ) : null}
    </div>
  );
}
