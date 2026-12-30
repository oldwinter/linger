import Layers01Icon from "@hugeicons/core-free-icons/Layers01Icon";

import { Icon } from "@/components/ui/icon";
import { appNames } from "@/features/local-computer/runtime-app-names";
import { RuntimeLogo } from "@/features/local-computer/runtime-logo";
import { actorDisplayName } from "@/features/teamhub/starter-agent-text";
import type {
  TeamHubLocalRuntimeType,
  TeamHubMessage,
} from "@/features/teamhub/teamhub-types";
import { formatLocale, type Translate } from "@/i18n/language";
import { useTranslation } from "@/i18n/use-translation";
import {
  formatAdaptiveTimestamp,
  formatDateTime,
  parseValidTimestamp,
} from "@/lib/date-format";

import { runtimeModelLabel } from "../members/runtime-model-label";
import { reasoningEffortLabel } from "../members/reasoning-effort-label";
import { chatDividersMessages } from "./chat-dividers.messages";
import { compactionFallbackMessages } from "./compaction-fallback.messages";

type RoomNotice = NonNullable<TeamHubMessage["notice"]>;
export type ContextCompactedNotice = Extract<
  RoomNotice,
  { type: "context_compacted" }
>;
export type RuntimeSwitchedNotice = Extract<
  RoomNotice,
  { type: "runtime_switched" }
>;
export type ChatTimelineDividerNoticeData =
  | ContextCompactedNotice
  | RuntimeSwitchedNotice;

/**
 * Formats a token count compactly for inline compaction dividers
 * (for example 195100 -> "195.1k", 51300 -> "51.3k", 1200000 -> "1.2M").
 */
export function formatDividerTokens(tokens: number): string {
  if (!Number.isFinite(tokens) || tokens <= 0) return "0";
  if (tokens >= 1_000_000) {
    const millions = tokens / 1_000_000;
    return `${millions.toFixed(1).replace(/\.0$/u, "")}M`;
  }
  if (tokens >= 1_000) {
    const thousands = tokens / 1_000;
    return `${thousands.toFixed(1).replace(/\.0$/u, "")}k`;
  }
  return String(Math.round(tokens));
}

export interface FormattedRuntimeEndpoint {
  readonly runtimeType?: TeamHubLocalRuntimeType;
  readonly primary: string;
  readonly secondary?: string;
}

const KNOWN_RUNTIMES: ReadonlySet<string> = new Set(Object.keys(appNames));

function asKnownRuntime(
  value: string | undefined,
): TeamHubLocalRuntimeType | undefined {
  return value && KNOWN_RUNTIMES.has(value)
    ? (value as TeamHubLocalRuntimeType)
    : undefined;
}

function isHostDefaultModelId(modelId: string | undefined): boolean {
  if (!modelId) return false;
  const trimmed = modelId.trim().toLowerCase();
  return trimmed === "default" || trimmed.endsWith("-default");
}

function redundantRuntimeLabel(
  modelLabel: string,
  runtimeLabel: string,
  rawModelId: string | undefined,
): boolean {
  if (isHostDefaultModelId(rawModelId)) return true;
  const normModel = modelLabel.trim().toLowerCase();
  const normRuntime = runtimeLabel.trim().toLowerCase();
  if (!normModel || !normRuntime) return true;
  if (normModel === normRuntime) return true;
  if (
    normModel.startsWith(`${normRuntime} `) ||
    normModel.endsWith(` ${normRuntime}`)
  ) {
    return true;
  }
  return false;
}

/**
 * Builds clean, deduplicated user-facing primary + secondary labels for one
 * side of a Runtime/model switch divider without leaking raw internal slugs.
 */
export function formatRuntimeSwitchEndpoint(
  endpoint: {
    readonly runtimeType?: string;
    readonly model?: string;
    readonly modelLabel?: string;
    readonly reasoningEffort?: string;
  },
  options: { readonly includeEffort?: boolean },
  t: Translate,
): FormattedRuntimeEndpoint | null {
  const runtimeType = asKnownRuntime(endpoint.runtimeType);
  const runtimeName = runtimeType ? appNames[runtimeType] : undefined;
  const rawModel = endpoint.model?.trim() || undefined;
  const rawLabel = endpoint.modelLabel?.trim() || undefined;
  const modelName =
    rawLabel || rawModel
      ? runtimeModelLabel(
          { id: rawModel ?? rawLabel!, label: rawLabel ?? rawModel! },
          t,
        ).trim()
      : undefined;
  const effortLabel =
    options.includeEffort && endpoint.reasoningEffort?.trim()
      ? reasoningEffortLabel(endpoint.reasoningEffort.trim(), t)
      : undefined;

  if (!modelName && !runtimeName) {
    return effortLabel ? { primary: effortLabel } : null;
  }

  const secondaryParts: string[] = [];
  if (
    modelName &&
    runtimeName &&
    !redundantRuntimeLabel(modelName, runtimeName, rawModel)
  ) {
    secondaryParts.push(runtimeName);
  }
  if (effortLabel) {
    secondaryParts.push(effortLabel);
  }

  return {
    ...(runtimeType ? { runtimeType } : {}),
    primary: modelName ?? runtimeName!,
    ...(secondaryParts.length > 0
      ? { secondary: secondaryParts.join(" · ") }
      : {}),
  };
}

function runtimeScopeLabel(
  scope: RuntimeSwitchedNotice["scope"],
  t: Translate,
): string {
  switch (scope) {
    case "chat":
      return t(chatDividersMessages.noticeRuntimeScopeChat);
    case "computer":
      return t(chatDividersMessages.noticeRuntimeScopeComputer);
    case "deferred":
      return t(chatDividersMessages.noticeRuntimeScopeDeferred);
    case "agent":
    default:
      return t(chatDividersMessages.noticeRuntimeScopeAgent);
  }
}

function compactionTriggerLabel(
  trigger: ContextCompactedNotice["trigger"],
  t: Translate,
): string | undefined {
  switch (trigger) {
    case "auto":
      return t(chatDividersMessages.noticeCompactionTriggerAuto);
    case "periodic":
      return t(chatDividersMessages.noticeCompactionTriggerPeriodic);
    case "manual":
      return t(chatDividersMessages.noticeCompactionTriggerManual);
    default:
      return undefined;
  }
}

function formatDividerClock(
  createdAt: string,
  locale: string,
): string | undefined {
  const formatted = formatAdaptiveTimestamp(createdAt, { locale });
  return formatted || undefined;
}

function formatDividerFullTimestamp(
  createdAt: string,
  locale: string,
): string | undefined {
  const parsed = parseValidTimestamp(createdAt);
  if (!parsed) return undefined;
  return formatDateTime(parsed, undefined, locale) || undefined;
}

function positiveTokens(value: number | undefined): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value > 0
    ? Math.round(value)
    : undefined;
}

/**
 * Renders a quiet, centered hairline timeline divider for context compaction
 * and Runtime/model switch events inside chat timelines.
 */
export function ChatTimelineDividerNotice({
  entering = false,
  message,
  notice,
}: {
  entering?: boolean;
  message: TeamHubMessage;
  notice: ChatTimelineDividerNoticeData;
}) {
  if (notice.type === "context_compacted") {
    return (
      <ContextCompactedDivider
        createdAt={message.created_at}
        entering={entering}
        notice={notice}
      />
    );
  }
  return (
    <RuntimeSwitchedDivider
      createdAt={message.created_at}
      entering={entering}
      fallback={message.raw_message}
      notice={notice}
    />
  );
}

function ContextCompactedDivider({
  createdAt,
  entering,
  notice,
}: {
  createdAt: string;
  entering: boolean;
  notice: ContextCompactedNotice;
}) {
  const { language, t } = useTranslation();
  const locale = formatLocale(language);
  const before = positiveTokens(notice.tokens_before);
  const after = positiveTokens(notice.tokens_after);
  const clock = formatDividerClock(createdAt, locale);
  const fullTime = formatDividerFullTimestamp(createdAt, locale);

  const tokenText =
    before !== undefined && after !== undefined
      ? t(chatDividersMessages.noticeContextCompactedRange, {
          after: formatDividerTokens(after),
          before: formatDividerTokens(before),
        })
      : before !== undefined
        ? t(chatDividersMessages.noticeContextCompactedBefore, {
            before: formatDividerTokens(before),
          })
        : after !== undefined
          ? t(chatDividersMessages.noticeContextCompactedAfter, {
              after: formatDividerTokens(after),
            })
          : undefined;

  const tooltipParts: string[] = [
    t(chatDividersMessages.noticeContextCompacted),
  ];
  if (before !== undefined && after !== undefined) {
    const exactRange = `${before.toLocaleString(locale)} → ${after.toLocaleString(locale)} tokens`;
    if (after < before) {
      const savedPct = (((before - after) / before) * 100)
        .toFixed(1)
        .replace(/\.0$/u, "");
      tooltipParts.push(`${exactRange} (-${savedPct}%)`);
    } else {
      tooltipParts.push(exactRange);
    }
  } else if (before !== undefined) {
    tooltipParts.push(
      t(chatDividersMessages.noticeContextCompactedBefore, {
        before: before.toLocaleString(locale),
      }),
    );
  } else if (after !== undefined) {
    tooltipParts.push(
      t(chatDividersMessages.noticeContextCompactedAfter, {
        after: after.toLocaleString(locale),
      }),
    );
  }
  const runtimeType = asKnownRuntime(notice.runtime_type);
  if (notice.model?.trim()) {
    tooltipParts.push(
      runtimeModelLabel({ id: notice.model, label: notice.model }, t),
    );
  }
  if (runtimeType) {
    tooltipParts.push(appNames[runtimeType]);
  }
  const triggerLabel = compactionTriggerLabel(notice.trigger, t);
  const fallbackModelLabel = notice.fallback_model?.trim()
    ? runtimeModelLabel(
        { id: notice.fallback_model, label: notice.fallback_model },
        t,
      )
    : undefined;
  if (fallbackModelLabel) {
    tooltipParts.push(
      t(compactionFallbackMessages.noticeContextCompactedModel, {
        model: fallbackModelLabel,
      }),
    );
  }
  if (triggerLabel) {
    tooltipParts.push(triggerLabel);
  }
  if (fullTime) {
    tooltipParts.push(fullTime);
  }

  return (
    <div
      className="room-notice-row flex w-full items-center gap-3 py-2 [text-autospace:normal]"
      data-entering={entering}
      data-message-kind="room_notice"
      data-notice-type="context_compacted"
      data-testid="chat-divider-context-compacted"
      role="note"
    >
      <span aria-hidden="true" className="h-px min-w-3 flex-1 bg-border/80" />
      <div
        className="flex min-w-0 max-w-full flex-wrap items-center justify-center gap-x-1.5 gap-y-0.5 text-center text-[11px] leading-4 text-muted-foreground"
        title={tooltipParts.join(" · ")}
      >
        <span className="inline-flex items-center gap-1.5">
          <Icon
            aria-hidden="true"
            className="shrink-0 text-muted-foreground/85"
            icon={Layers01Icon}
            size={12}
          />
          <span>{t(chatDividersMessages.noticeContextCompacted)}</span>
        </span>
        {tokenText ? (
          <span className="inline-flex items-center gap-1.5 whitespace-nowrap">
            <DividerDot />
            <span className="font-medium text-foreground/85 tabular-nums">
              {tokenText}
            </span>
          </span>
        ) : null}
        {fallbackModelLabel ? (
          <span className="inline-flex min-w-0 items-center gap-1.5">
            <DividerDot />
            <span className="min-w-0 break-words">
              {t(compactionFallbackMessages.noticeContextCompactedModel, {
                model: fallbackModelLabel,
              })}
            </span>
          </span>
        ) : null}
        {clock ? (
          <span className="inline-flex items-center gap-1.5 whitespace-nowrap">
            <DividerDot />
            <time
              className="text-muted-foreground/80 tabular-nums"
              dateTime={createdAt}
            >
              {clock}
            </time>
          </span>
        ) : null}
      </div>
      <span aria-hidden="true" className="h-px min-w-3 flex-1 bg-border/80" />
    </div>
  );
}

function RuntimeSwitchedDivider({
  createdAt,
  entering,
  fallback,
  notice,
}: {
  createdAt: string;
  entering: boolean;
  fallback: string;
  notice: RuntimeSwitchedNotice;
}) {
  const { language, t } = useTranslation();
  const locale = formatLocale(language);

  const sameRuntimeAndModel =
    (notice.from_runtime_type ?? "") === (notice.to_runtime_type ?? "") &&
    (notice.from_model ?? "") === (notice.to_model ?? "");
  const effortOnlyChange =
    sameRuntimeAndModel &&
    (notice.from_reasoning_effort ?? "") !== (notice.to_reasoning_effort ?? "");

  const fromEndpoint = formatRuntimeSwitchEndpoint(
    {
      model: notice.from_model,
      modelLabel: notice.from_model_label,
      reasoningEffort: notice.from_reasoning_effort,
      runtimeType: notice.from_runtime_type,
    },
    { includeEffort: effortOnlyChange },
    t,
  );
  const toEndpoint = formatRuntimeSwitchEndpoint(
    {
      model: notice.to_model,
      modelLabel: notice.to_model_label,
      reasoningEffort: notice.to_reasoning_effort,
      runtimeType: notice.to_runtime_type,
    },
    { includeEffort: effortOnlyChange },
    t,
  );

  const scope = runtimeScopeLabel(notice.scope, t);
  const clock = formatDividerClock(createdAt, locale);
  const fullTime = formatDividerFullTimestamp(createdAt, locale);

  const tooltipParts: string[] = [];
  if (notice.agent) {
    tooltipParts.push(actorDisplayName(notice.agent, t));
  }
  const fromFull = [
    fromEndpoint?.primary,
    fromEndpoint?.secondary,
    !effortOnlyChange && notice.from_reasoning_effort
      ? reasoningEffortLabel(notice.from_reasoning_effort, t)
      : undefined,
  ]
    .filter(Boolean)
    .join(" · ");
  const toFull = [
    toEndpoint?.primary,
    toEndpoint?.secondary,
    !effortOnlyChange && notice.to_reasoning_effort
      ? reasoningEffortLabel(notice.to_reasoning_effort, t)
      : undefined,
  ]
    .filter(Boolean)
    .join(" · ");
  if (fromFull && toFull) {
    tooltipParts.push(`${fromFull} → ${toFull}`);
  } else if (toFull) {
    tooltipParts.push(toFull);
  }
  tooltipParts.push(scope);
  if (fullTime) {
    tooltipParts.push(fullTime);
  }

  return (
    <div
      className="room-notice-row flex w-full items-center gap-3 py-2 [text-autospace:normal]"
      data-entering={entering}
      data-message-kind="room_notice"
      data-notice-type="runtime_switched"
      data-testid="chat-divider-runtime-switched"
      role="note"
    >
      <span aria-hidden="true" className="h-px min-w-3 flex-1 bg-border/80" />
      <div
        className="flex min-w-0 max-w-full flex-wrap items-center justify-center gap-x-1.5 gap-y-0.5 text-center text-[11px] leading-4 text-muted-foreground"
        title={tooltipParts.join(" · ") || fallback}
      >
        {fromEndpoint && toEndpoint ? (
          <span className="inline-flex min-w-0 max-w-full flex-wrap items-center justify-center gap-x-1.5 gap-y-0.5">
            <RuntimeEndpointBadge endpoint={fromEndpoint} tone="previous" />
            <span aria-hidden="true" className="text-muted-foreground/65">
              →
            </span>
            <RuntimeEndpointBadge endpoint={toEndpoint} tone="current" />
          </span>
        ) : toEndpoint ? (
          <RuntimeEndpointBadge endpoint={toEndpoint} tone="current" />
        ) : (
          <span>{fallback}</span>
        )}
        <span className="inline-flex items-center gap-1.5 whitespace-nowrap">
          <DividerDot />
          <span className="text-muted-foreground/85">{scope}</span>
          {clock ? (
            <>
              <DividerDot />
              <time
                className="text-muted-foreground/80 tabular-nums"
                dateTime={createdAt}
              >
                {clock}
              </time>
            </>
          ) : null}
        </span>
      </div>
      <span aria-hidden="true" className="h-px min-w-3 flex-1 bg-border/80" />
    </div>
  );
}

function RuntimeEndpointBadge({
  endpoint,
  tone,
}: {
  endpoint: FormattedRuntimeEndpoint;
  tone: "current" | "previous";
}) {
  const isCurrent = tone === "current";
  return (
    <span className="inline-flex min-w-0 max-w-full items-center gap-1">
      {endpoint.runtimeType ? (
        <RuntimeLogo
          active={isCurrent}
          className="rounded-[3px]"
          size={13}
          type={endpoint.runtimeType}
        />
      ) : null}
      <span
        className={
          isCurrent
            ? "truncate font-medium text-foreground/85"
            : "truncate text-muted-foreground/85"
        }
      >
        {endpoint.primary}
      </span>
      {endpoint.secondary ? (
        <>
          <DividerDot />
          <span className="truncate text-muted-foreground/75">
            {endpoint.secondary}
          </span>
        </>
      ) : null}
    </span>
  );
}

function DividerDot() {
  return (
    <span
      aria-hidden="true"
      className="text-muted-foreground/50 max-sm:hidden"
      data-divider-dot="true"
    >
      ·
    </span>
  );
}
