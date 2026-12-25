import {
  AlertCircleIcon,
  ArrowDown01Icon,
  ArrowRight01Icon,
  Copy01Icon,
  Download04Icon,
  Search01Icon,
  Shield01Icon,
  Tick02Icon,
} from "@hugeicons/core-free-icons";
import { useMemo, useState } from "react";

import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import {
  focusRovingElement,
  resolveNextRovingIndex,
  resolveRovingTabStopIndex,
} from "@/components/ui/roving-focus";
import { StatusPill } from "@/components/ui/status-pill";
import {
  SegmentedBar,
  formatCompactTokens,
  formatDurationMs,
  type SegmentedBarSegment,
} from "@/components/ui/telemetry-viz";
import { showToast } from "@/components/ui/toast-store";
import { triggerArtifactDownload } from "@/features/rooms/files/artifact-preview-loader";
import { useT } from "@/i18n/use-translation";
import { writeClipboardText } from "@/lib/clipboard";
import { cn } from "@/lib/cn";

import { developerModeMessages as m } from "../developer-mode.messages";
import { buildExportableTraceJson, flattenTraceSpans } from "./trace-builder";
import type { RunTraceView, TraceSpan, TraceSpanKind } from "./trace-types";

type SpanFilterKind = "all" | "prompt" | "model" | "tools" | "errors";
type SpanDetailTab = "overview" | "input" | "output" | "redacted" | "raw";

function spanKindTone(
  kind: TraceSpanKind,
): "info" | "neutral" | "success" | "warning" {
  switch (kind) {
    case "prompt_assembly":
      return "info";
    case "model_request":
      return "success";
    case "mcp_call":
    case "tool_call":
    case "retrieval":
      return "warning";
    case "error":
      return "warning";
    default:
      return "neutral";
  }
}

function spanBarColor(
  kind: TraceSpanKind,
  status: TraceSpan["status"],
): string {
  if (status === "error") return "var(--app-danger, #dc2626)";
  switch (kind) {
    case "prompt_assembly":
      return "var(--telemetry-apps)";
    case "model_request":
      return "var(--telemetry-compute)";
    case "mcp_call":
    case "tool_call":
    case "retrieval":
      return "var(--telemetry-kv)";
    case "delivery":
      return "var(--telemetry-weights)";
    default:
      return "var(--muted-foreground)";
  }
}

function formatJsonBlock(value: unknown): string {
  if (typeof value === "string") return value;
  try {
    return JSON.stringify(value, null, 2);
  } catch {
    return String(value);
  }
}

function matchesSpanFilter(
  span: TraceSpan,
  filter: SpanFilterKind,
  query: string,
  displayName: string,
): boolean {
  if (span.kind === "turn") return true;
  if (filter === "prompt" && span.kind !== "prompt_assembly") return false;
  if (
    filter === "model" &&
    span.kind !== "model_request" &&
    span.kind !== "reasoning"
  ) {
    return false;
  }
  if (
    filter === "tools" &&
    span.kind !== "tool_call" &&
    span.kind !== "mcp_call" &&
    span.kind !== "retrieval"
  ) {
    return false;
  }
  if (filter === "errors" && span.status !== "error" && span.kind !== "error") {
    return false;
  }
  if (!query) return true;
  const lower = query.toLowerCase();
  return (
    displayName.toLowerCase().includes(lower) ||
    span.name.toLowerCase().includes(lower) ||
    span.kind.toLowerCase().includes(lower) ||
    (span.model?.toLowerCase().includes(lower) ?? false)
  );
}

export function TraceInspectorView({
  trace,
  unlinkedRunNotice = false,
}: {
  readonly trace: RunTraceView;
  readonly unlinkedRunNotice?: boolean;
}) {
  const t = useT();
  const allSpans = useMemo(
    () => flattenTraceSpans(trace.rootSpan),
    [trace.rootSpan],
  );
  const [selectedSpanId, setSelectedSpanId] = useState<string>(
    () => trace.rootSpan.children[0]?.id ?? trace.rootSpan.id,
  );
  const [rootExpanded, setRootExpanded] = useState(true);
  const [filterKind, setFilterKind] = useState<SpanFilterKind>("all");
  const [searchTerm, setSearchTerm] = useState("");
  const [detailTab, setDetailTab] = useState<SpanDetailTab>("overview");
  const [includeIdentifiers, setIncludeIdentifiers] = useState(false);
  const [copiedKey, setCopiedKey] = useState<string | null>(null);

  const selectedSpan =
    allSpans.find((span) => span.id === selectedSpanId) ?? trace.rootSpan;
  const firstErrorSpan = useMemo(
    () =>
      allSpans.find(
        (span) =>
          span.kind !== "turn" &&
          (span.status === "error" || span.kind === "error"),
      ),
    [allSpans],
  );

  const spanKindLabel = (kind: TraceSpanKind): string => {
    switch (kind) {
      case "turn":
        return t(m.spanKindTurn);
      case "prompt_assembly":
        return t(m.spanKindPrompt);
      case "model_request":
        return t(m.spanKindModel);
      case "reasoning":
        return t(m.spanKindReasoning);
      case "tool_call":
        return t(m.spanKindTool);
      case "mcp_call":
        return t(m.spanKindMcp);
      case "retrieval":
        return t(m.spanKindRetrieval);
      case "compaction":
        return t(m.spanKindCompaction);
      case "delivery":
        return t(m.spanKindDelivery);
      case "error":
        return t(m.spanKindError);
    }
  };

  const formatSpanTitle = (span: TraceSpan): string => {
    switch (span.kind) {
      case "turn":
        return `${span.name} · ${t(m.spanKindTurn)}`;
      case "prompt_assembly":
        return span.name && /^[0-9]+$/.test(span.name)
          ? `${t(m.spanKindPrompt)} (${span.name})`
          : `${t(m.spanKindPrompt)}`;
      case "model_request":
        return `${t(m.spanKindModel)} ${span.name}`;
      case "reasoning":
        return `${t(m.spanKindReasoning)} ${span.name}`;
      case "compaction":
        return `${t(m.spanKindCompaction)} ${span.name}`;
      case "delivery":
        return `${t(m.spanKindDelivery)} (${span.name})`;
      case "error":
        return `${t(m.spanKindError)} (${span.name})`;
      default:
        return span.name;
    }
  };

  const filteredChildren = useMemo(() => {
    const trimmed = searchTerm.trim();
    return trace.rootSpan.children.filter((span) =>
      matchesSpanFilter(span, filterKind, trimmed, formatSpanTitle(span)),
    );
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [filterKind, searchTerm, trace.rootSpan.children, t]);

  // Memoize expensive JSON formatting lazily only for the active span and tab (P2-2).
  const activeFormattedPayload = useMemo(() => {
    if (detailTab === "overview") {
      if (
        selectedSpan.metadata &&
        Object.keys(selectedSpan.metadata).length > 0
      ) {
        return formatJsonBlock(selectedSpan.metadata);
      }
      return undefined;
    }
    if (detailTab === "input") {
      return selectedSpan.inputPreview !== undefined
        ? formatJsonBlock(selectedSpan.inputPreview)
        : undefined;
    }
    if (detailTab === "output") {
      return selectedSpan.outputPreview !== undefined
        ? formatJsonBlock(selectedSpan.outputPreview)
        : undefined;
    }
    if (detailTab === "raw") {
      return formatJsonBlock(selectedSpan.rawPayload ?? selectedSpan);
    }
    return undefined;
  }, [detailTab, selectedSpan]);

  const totalTokens =
    trace.totals.input +
    trace.totals.cacheRead +
    trace.totals.cacheWrite +
    trace.totals.output;
  const tokenSegments: SegmentedBarSegment[] =
    totalTokens > 0
      ? [
          {
            id: "cache-read",
            label: t(m.traceTokenCacheRead),
            value: trace.totals.cacheRead,
            color: "var(--telemetry-weights)",
          },
          {
            id: "input",
            label: t(m.traceTokenInput),
            value: trace.totals.input,
            color: "var(--telemetry-compute)",
          },
          {
            id: "cache-write",
            label: t(m.traceTokenCacheWrite),
            value: trace.totals.cacheWrite,
            color: "var(--telemetry-apps)",
          },
          {
            id: "output",
            label: t(m.traceTokenOutput),
            value: trace.totals.output,
            color: "var(--telemetry-kv)",
          },
        ]
      : [];

  const traceOriginMs = trace.startedAtMs ?? 0;
  const traceSpanMs = Math.max(1, trace.totalDurationMs ?? 1);

  async function handleCopyText(key: string, text: string, toastMsg: string) {
    try {
      await writeClipboardText(text);
    } catch {
      return;
    }
    setCopiedKey(key);
    showToast({ message: toastMsg, tone: "neutral" });
    window.setTimeout(() => {
      setCopiedKey((current) => (current === key ? null : current));
    }, 1_600);
  }

  function handleExportJson() {
    const payload = buildExportableTraceJson(trace, { includeIdentifiers });
    const blob = new Blob([`${JSON.stringify(payload, null, 2)}\n`], {
      type: "application/json",
    });
    // Anonymous default filename when includeIdentifiers is false (P1-3).
    const filename = includeIdentifiers
      ? `lingerx-trace-${trace.traceId.replace(/[^A-Za-z0-9._-]/g, "_").slice(0, 48)}.json`
      : "lingerx-trace.json";
    triggerArtifactDownload(blob, filename);
    showToast({ message: t(m.traceExported), tone: "neutral" });
  }

  const summaryText = [
    `${trace.agentName}`,
    trace.model ? `${t(m.traceFieldModel)}: ${trace.model}` : null,
    trace.runtimeType ? `Runtime: ${trace.runtimeType}` : null,
    `${t(m.traceFieldStatus)}: ${trace.status}`,
    trace.totalDurationMs !== undefined
      ? `${t(m.traceMetricDuration)}: ${formatDurationMs(trace.totalDurationMs)}`
      : null,
    trace.ttftMs !== undefined
      ? `${t(m.traceMetricTtft)}: ${formatDurationMs(trace.ttftMs)}`
      : null,
    totalTokens > 0
      ? `${t(m.traceMetricTokens)}: ${totalTokens} (in=${trace.totals.input}, cache_read=${trace.totals.cacheRead}, out=${trace.totals.output})`
      : null,
    `Requests: ${trace.totals.requestCount}, ${t(m.traceMetricTools)}: ${trace.totals.toolCount} (errors=${trace.totals.toolErrorCount})`,
  ]
    .filter(Boolean)
    .join(" | ");

  const detailTabs: ReadonlyArray<{
    readonly id: SpanDetailTab;
    readonly label: string;
  }> = [
    { id: "overview", label: t(m.traceDetailOverview) },
    { id: "input", label: t(m.traceDetailInput) },
    { id: "output", label: t(m.traceDetailOutput) },
    {
      id: "redacted",
      label: selectedSpan.redactedFields?.length
        ? `${t(m.traceDetailRedacted)} (${selectedSpan.redactedFields.length})`
        : t(m.traceDetailRedacted),
    },
    { id: "raw", label: t(m.traceDetailRaw) },
  ];

  const filterPills: ReadonlyArray<{
    readonly id: SpanFilterKind;
    readonly label: string;
  }> = [
    { id: "all", label: t(m.traceFilterAll) },
    { id: "prompt", label: t(m.traceFilterPrompt) },
    { id: "model", label: t(m.traceFilterModel) },
    { id: "tools", label: t(m.traceFilterTools) },
    { id: "errors", label: t(m.traceFilterErrors) },
  ];

  const kvPct =
    trace.rootSpan.kvHitRatio !== undefined
      ? `${Math.round(trace.rootSpan.kvHitRatio * 100)}%`
      : undefined;

  return (
    <div
      className="flex min-h-0 flex-col gap-3 lg:h-full"
      data-testid="developer-trace-inspector"
    >
      {/* Top trace summary bar */}
      <div className="rounded-xl border border-border bg-card p-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex min-w-0 flex-wrap items-center gap-2">
            <h3 className="truncate text-sm font-semibold text-foreground">
              {trace.agentName}
            </h3>
            <StatusPill
              tone={
                trace.status === "failed" || trace.status === "unavailable"
                  ? "warning"
                  : trace.status === "completed"
                    ? "success"
                    : "info"
              }
            >
              {trace.status}
            </StatusPill>
            {trace.model ? (
              <span className="rounded-md bg-muted px-2 py-0.5 font-mono text-[11px] text-foreground">
                {trace.model}
              </span>
            ) : null}
            {trace.runtimeType ? (
              <span className="rounded-md border border-border px-1.5 py-0.5 text-[11px] text-muted-foreground">
                {trace.runtimeType}
              </span>
            ) : null}
          </div>

          <div className="flex flex-wrap items-center gap-1.5">
            {firstErrorSpan ? (
              <Button
                onClick={() => setSelectedSpanId(firstErrorSpan.id)}
                size="compact"
                tone="secondary"
              >
                <Icon icon={AlertCircleIcon} size={13} />
                {t(m.traceJumpToFirstError)}
              </Button>
            ) : null}
            <Button
              onClick={() =>
                void handleCopyText(
                  "summary",
                  summaryText,
                  t(m.traceSummaryCopied),
                )
              }
              size="compact"
              tone="ghost"
            >
              <Icon
                icon={copiedKey === "summary" ? Tick02Icon : Copy01Icon}
                size={13}
              />
              {t(m.traceCopySummary)}
            </Button>
            <label className="inline-flex cursor-pointer items-center gap-1.5 rounded-lg px-2 py-1 text-xs text-muted-foreground hover:bg-accent">
              <input
                checked={includeIdentifiers}
                className="size-3.5 rounded border-border"
                onChange={(event) =>
                  setIncludeIdentifiers(event.target.checked)
                }
                type="checkbox"
              />
              <span>{t(m.traceExportIncludeIds)}</span>
            </label>
            <Button
              data-testid="developer-trace-export-json"
              onClick={handleExportJson}
              size="compact"
              tone="secondary"
            >
              <Icon icon={Download04Icon} size={13} />
              {t(m.traceExportJson)}
            </Button>
          </div>
        </div>

        {unlinkedRunNotice ? (
          <p className="mt-2 rounded-lg border border-(--app-status-warning-border) bg-(--app-status-warning-surface) px-2.5 py-1.5 text-[11px] text-(--app-status-warning-text)">
            {t(m.tracesUnlinkedRunNotice)}
          </p>
        ) : null}

        {trace.truncated ? (
          <p className="mt-2 rounded-lg border border-border bg-muted/40 px-2.5 py-1.5 text-[11px] text-muted-foreground">
            {t(m.tracesTruncatedNotice)}
          </p>
        ) : null}

        {/* Metrics row */}
        <div className="mt-2.5 flex flex-wrap items-center gap-x-4 gap-y-1.5 text-xs text-muted-foreground">
          {trace.totalDurationMs !== undefined ? (
            <span>
              {t(m.traceMetricDuration)}:{" "}
              <strong className="font-mono tabular-nums text-foreground">
                {formatDurationMs(trace.totalDurationMs)}
              </strong>
            </span>
          ) : null}
          {trace.ttftMs !== undefined ? (
            <span>
              {t(m.traceMetricTtft)}:{" "}
              <strong className="font-mono tabular-nums text-foreground">
                {formatDurationMs(trace.ttftMs)}
              </strong>
            </span>
          ) : null}
          {totalTokens > 0 ? (
            <span>
              {t(m.traceMetricTokens)}:{" "}
              <strong className="font-mono tabular-nums text-foreground">
                {formatCompactTokens(totalTokens)}
              </strong>
            </span>
          ) : null}
          {kvPct ? (
            <span>
              {t(m.traceMetricKvHit)}:{" "}
              <strong className="font-mono tabular-nums text-foreground">
                {kvPct}
              </strong>
            </span>
          ) : null}
          <span>
            {t(m.traceMetricTools)}:{" "}
            <strong className="font-mono tabular-nums text-foreground">
              {trace.totals.toolCount}
              {trace.totals.toolErrorCount > 0
                ? ` (${trace.totals.toolErrorCount} err)`
                : ""}
            </strong>
          </span>
          {trace.totals.estimatedCostUsd === "local_free" ? (
            <span>
              {t(m.traceMetricCost)}:{" "}
              <strong className="text-foreground">
                {t(m.traceCostLocalFree)}
              </strong>
            </span>
          ) : null}
        </div>

        {tokenSegments.length > 0 ? (
          <div className="mt-2">
            <SegmentedBar
              ariaLabel={t(m.traceMetricTokens)}
              segments={tokenSegments}
              total={totalTokens}
            />
          </div>
        ) : null}
      </div>

      {/* Filter & search bar */}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-1">
          {filterPills.map((pill) => {
            const active = filterKind === pill.id;
            return (
              <button
                aria-pressed={active}
                className={cn(
                  "rounded-lg px-2.5 py-1 text-xs font-medium transition-colors",
                  active
                    ? "bg-accent text-foreground"
                    : "text-muted-foreground hover:bg-muted hover:text-foreground",
                )}
                key={pill.id}
                onClick={() => setFilterKind(pill.id)}
                type="button"
              >
                {pill.label}
              </button>
            );
          })}
        </div>
        <div className="relative min-w-44 flex-1 sm:max-w-60">
          <Icon
            className="pointer-events-none absolute top-1/2 left-2.5 -translate-y-1/2 text-muted-foreground"
            icon={Search01Icon}
            size={13}
          />
          <input
            aria-label={t(m.traceSpanSearchPlaceholder)}
            className="h-7 w-full rounded-lg border border-border bg-background pr-2.5 pl-7 text-xs text-foreground placeholder:text-app-placeholder focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            onChange={(event) => setSearchTerm(event.target.value)}
            placeholder={t(m.traceSpanSearchPlaceholder)}
            type="search"
            value={searchTerm}
          />
        </div>
      </div>

      {/* Split waterfall & detail inspector */}
      <div className="grid min-h-0 flex-1 grid-cols-1 gap-3 lg:grid-cols-12">
        {/* Left: Waterfall tree */}
        <div className="flex min-h-0 flex-col overflow-hidden rounded-xl border border-border bg-card lg:col-span-5">
          <div className="flex items-center justify-between border-b border-border px-3 py-2 text-[11px] font-medium text-muted-foreground">
            <span>{t(m.traceWaterfallHeading)}</span>
            <span className="font-mono tabular-nums">
              {filteredChildren.length}
            </span>
          </div>
          <div className="workspace-scrollbar max-h-72 min-h-0 flex-1 overflow-y-auto p-1.5 lg:max-h-none">
            {/* Root Turn row */}
            <div
              className={cn(
                "flex items-center gap-1.5 rounded-lg px-2 py-1.5 text-xs transition-colors",
                selectedSpan.id === trace.rootSpan.id
                  ? "bg-accent font-medium text-foreground"
                  : "text-foreground hover:bg-muted/60",
              )}
              data-trace-span-kind="turn"
            >
              <button
                aria-expanded={rootExpanded}
                aria-label={t(m.traceToggleTurnSpans)}
                className="inline-flex size-4 shrink-0 items-center justify-center text-muted-foreground"
                onClick={() => setRootExpanded((open) => !open)}
                type="button"
              >
                <Icon
                  icon={rootExpanded ? ArrowDown01Icon : ArrowRight01Icon}
                  size={12}
                />
              </button>
              <button
                className="flex min-w-0 flex-1 items-center gap-1.5 text-left"
                onClick={() => setSelectedSpanId(trace.rootSpan.id)}
                type="button"
              >
                <span className="min-w-0 flex-1 truncate">
                  {formatSpanTitle(trace.rootSpan)}
                </span>
                {trace.totalDurationMs !== undefined ? (
                  <span className="shrink-0 font-mono text-[11px] tabular-nums text-muted-foreground">
                    {formatDurationMs(trace.totalDurationMs)}
                  </span>
                ) : null}
              </button>
            </div>

            {rootExpanded ? (
              filteredChildren.length === 0 ? (
                <p className="px-3 py-6 text-center text-xs text-muted-foreground">
                  {t(m.traceNoMatchingSpans)}
                </p>
              ) : (
                <ul className="mt-1 space-y-0.5 pl-4">
                  {filteredChildren.map((span) => {
                    const selected = selectedSpan.id === span.id;
                    const offsetPct =
                      span.startedAtMs !== undefined &&
                      trace.startedAtMs !== undefined
                        ? Math.min(
                            94,
                            Math.max(
                              0,
                              ((span.startedAtMs - traceOriginMs) /
                                traceSpanMs) *
                                100,
                            ),
                          )
                        : 0;
                    const widthPct =
                      span.durationMs !== undefined
                        ? Math.max(
                            4,
                            Math.min(
                              100 - offsetPct,
                              (span.durationMs / traceSpanMs) * 100,
                            ),
                          )
                        : 6;

                    return (
                      <li key={span.id}>
                        <button
                          className={cn(
                            "flex w-full flex-col gap-1 rounded-lg px-2 py-1.5 text-left text-xs transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
                            selected
                              ? "bg-accent text-foreground"
                              : "text-foreground/90 hover:bg-muted/60",
                          )}
                          data-trace-span-id={span.id}
                          data-trace-span-kind={span.kind}
                          onClick={() => setSelectedSpanId(span.id)}
                          type="button"
                        >
                          <div className="flex w-full items-center gap-1.5">
                            <span
                              className={cn(
                                "shrink-0 rounded px-1.5 py-0.5 text-[10px] font-medium",
                                span.status === "error"
                                  ? "bg-(--app-status-danger-surface) text-(--app-status-danger-text)"
                                  : spanKindTone(span.kind) === "info"
                                    ? "bg-muted text-foreground"
                                    : spanKindTone(span.kind) === "success"
                                      ? "bg-(--app-status-success-surface) text-app-success"
                                      : "bg-muted/80 text-muted-foreground",
                              )}
                            >
                              {spanKindLabel(span.kind)}
                            </span>
                            <span className="min-w-0 flex-1 truncate font-medium">
                              {formatSpanTitle(span)}
                            </span>
                            {span.redactedFields?.length ? (
                              <span
                                className="inline-flex shrink-0 items-center gap-0.5 rounded bg-(--app-status-warning-surface) px-1 py-0.5 text-[10px] text-(--app-status-warning-text)"
                                title={t(m.traceRedactedHint)}
                              >
                                <Icon icon={Shield01Icon} size={10} />
                                {span.redactedFields.length}
                              </span>
                            ) : null}
                            {span.durationMs !== undefined ? (
                              <span className="shrink-0 font-mono text-[11px] tabular-nums text-muted-foreground">
                                {formatDurationMs(span.durationMs)}
                              </span>
                            ) : null}
                          </div>
                          {/* Timeline bar */}
                          <div className="relative h-1.5 w-full overflow-hidden rounded-full bg-muted/60">
                            <div
                              className="absolute top-0 h-full rounded-full"
                              style={{
                                left: `${offsetPct}%`,
                                width: `${widthPct}%`,
                                backgroundColor: spanBarColor(
                                  span.kind,
                                  span.status,
                                ),
                              }}
                            />
                          </div>
                        </button>
                      </li>
                    );
                  })}
                </ul>
              )
            ) : null}
          </div>
        </div>

        {/* Right: Span Detail Inspector */}
        <div className="flex min-h-0 flex-col overflow-hidden rounded-xl border border-border bg-card lg:col-span-7">
          <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border px-3 py-2">
            <div className="min-w-0">
              <p className="truncate text-xs font-semibold text-foreground">
                {formatSpanTitle(selectedSpan)}
              </p>
              <p className="text-[11px] text-muted-foreground tabular-nums">
                {spanKindLabel(selectedSpan.kind)} · {selectedSpan.status}
                {selectedSpan.durationMs !== undefined
                  ? ` · ${formatDurationMs(selectedSpan.durationMs)}`
                  : ""}
              </p>
            </div>
            <div
              aria-label={t(m.traceDetailTabsLabel)}
              className="flex flex-wrap items-center gap-0.5 rounded-lg bg-muted/60 p-0.5"
              role="tablist"
            >
              {detailTabs.map((tab, index) => {
                const active = detailTab === tab.id;
                const activeIndex = detailTabs.findIndex(
                  (entry) => entry.id === detailTab,
                );
                const tabStopIndex = resolveRovingTabStopIndex(
                  detailTabs,
                  activeIndex,
                );
                return (
                  <button
                    aria-selected={active}
                    className={cn(
                      "rounded-md px-2 py-1 text-[11px] font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
                      active
                        ? "bg-background text-foreground shadow-xs"
                        : "text-muted-foreground hover:text-foreground",
                    )}
                    key={tab.id}
                    onClick={() => setDetailTab(tab.id)}
                    onKeyDown={(event) => {
                      const nextIndex = resolveNextRovingIndex(
                        detailTabs,
                        index,
                        event.key,
                      );
                      if (nextIndex === null) return;
                      event.preventDefault();
                      const nextTab = detailTabs[nextIndex];
                      if (!nextTab) return;
                      setDetailTab(nextTab.id);
                      focusRovingElement(
                        event,
                        '[role="tablist"]',
                        '[role="tab"]',
                        nextIndex,
                      );
                    }}
                    role="tab"
                    tabIndex={index === tabStopIndex ? 0 : -1}
                    type="button"
                  >
                    {tab.label}
                  </button>
                );
              })}
            </div>
          </div>

          <div className="workspace-scrollbar min-h-0 flex-1 overflow-y-auto p-3 text-xs">
            {selectedSpan.truncated ? (
              <p className="mb-2.5 rounded-lg border border-border bg-muted/40 px-2.5 py-1.5 text-[11px] text-muted-foreground">
                {t(m.tracePayloadTruncated)}
              </p>
            ) : null}

            {detailTab === "overview" ? (
              <div className="space-y-3">
                <dl className="grid grid-cols-2 gap-2 sm:grid-cols-3">
                  <MetricCell
                    label={t(m.traceFieldSpanKind)}
                    value={spanKindLabel(selectedSpan.kind)}
                  />
                  <MetricCell
                    label={t(m.traceFieldStatus)}
                    value={selectedSpan.status}
                  />
                  {selectedSpan.durationMs !== undefined ? (
                    <MetricCell
                      label={t(m.traceMetricDuration)}
                      mono
                      value={formatDurationMs(selectedSpan.durationMs)}
                    />
                  ) : null}
                  {selectedSpan.ttftMs !== undefined ? (
                    <MetricCell
                      label={t(m.traceMetricTtft)}
                      mono
                      value={formatDurationMs(selectedSpan.ttftMs)}
                    />
                  ) : null}
                  {selectedSpan.model ? (
                    <MetricCell
                      label={t(m.traceFieldModel)}
                      mono
                      value={selectedSpan.model}
                    />
                  ) : null}
                  {selectedSpan.kvHitRatio !== undefined ? (
                    <MetricCell
                      label={t(m.traceMetricKvHit)}
                      mono
                      value={`${Math.round(selectedSpan.kvHitRatio * 100)}%`}
                    />
                  ) : null}
                </dl>

                {selectedSpan.tokens ? (
                  <div className="rounded-lg border border-border bg-muted/30 p-2.5">
                    <p className="mb-1.5 text-[11px] font-medium text-muted-foreground">
                      {t(m.traceMetricTokens)}
                    </p>
                    <div className="flex flex-wrap gap-3 font-mono text-xs tabular-nums text-foreground">
                      <span>
                        {t(m.traceTokenInput)}: {selectedSpan.tokens.input}
                      </span>
                      <span>
                        {t(m.traceTokenCacheRead)}:{" "}
                        {selectedSpan.tokens.cacheRead}
                      </span>
                      <span>
                        {t(m.traceTokenCacheWrite)}:{" "}
                        {selectedSpan.tokens.cacheWrite}
                      </span>
                      <span>
                        {t(m.traceTokenOutput)}: {selectedSpan.tokens.output}
                      </span>
                      {selectedSpan.tokens.reasoning !== undefined ? (
                        <span>
                          {t(m.traceTokenReasoning)}:{" "}
                          {selectedSpan.tokens.reasoning}
                        </span>
                      ) : null}
                    </div>
                  </div>
                ) : null}

                {activeFormattedPayload ? (
                  <PayloadBlock
                    copied={copiedKey === "meta"}
                    onCopy={() =>
                      void handleCopyText(
                        "meta",
                        activeFormattedPayload,
                        t(m.tracePayloadCopied),
                      )
                    }
                    text={activeFormattedPayload}
                    title={t(m.traceFieldMetadata)}
                  />
                ) : null}

                {trace.instructionsStatus !== "available" &&
                selectedSpan.kind === "turn" ? (
                  <p className="rounded-lg border border-border bg-muted/30 px-3 py-2 text-xs text-muted-foreground">
                    {t(m.traceInstructionsUnavailable)}
                  </p>
                ) : null}
              </div>
            ) : detailTab === "input" ? (
              activeFormattedPayload !== undefined ? (
                <PayloadBlock
                  copied={copiedKey === "input"}
                  onCopy={() =>
                    void handleCopyText(
                      "input",
                      activeFormattedPayload,
                      t(m.tracePayloadCopied),
                    )
                  }
                  text={activeFormattedPayload}
                  title={t(m.traceDetailInput)}
                />
              ) : (
                <p className="py-8 text-center text-muted-foreground">
                  {t(m.traceEmptySection)}
                </p>
              )
            ) : detailTab === "output" ? (
              activeFormattedPayload !== undefined ? (
                <PayloadBlock
                  copied={copiedKey === "output"}
                  onCopy={() =>
                    void handleCopyText(
                      "output",
                      activeFormattedPayload,
                      t(m.tracePayloadCopied),
                    )
                  }
                  text={activeFormattedPayload}
                  title={t(m.traceDetailOutput)}
                />
              ) : (
                <p className="py-8 text-center text-muted-foreground">
                  {t(m.traceEmptySection)}
                </p>
              )
            ) : detailTab === "redacted" ? (
              <div className="space-y-2">
                <p className="text-muted-foreground">
                  {t(m.traceRedactedHint)}
                </p>
                {selectedSpan.redactedFields &&
                selectedSpan.redactedFields.length > 0 ? (
                  <ul className="divide-y divide-border overflow-hidden rounded-lg border border-border">
                    {selectedSpan.redactedFields.map((item, index) => (
                      <li
                        className="flex flex-wrap items-center justify-between gap-2 px-3 py-2"
                        key={`${item.path}-${index}`}
                      >
                        <code className="font-mono text-xs text-foreground">
                          {item.path || "(root)"}
                        </code>
                        <span className="rounded bg-(--app-status-warning-surface) px-1.5 py-0.5 text-[11px] text-(--app-status-warning-text)">
                          {item.reason}
                          {item.byteCount !== undefined
                            ? ` · ${item.byteCount} B`
                            : ""}
                        </span>
                      </li>
                    ))}
                  </ul>
                ) : (
                  <p className="py-6 text-center text-muted-foreground">
                    {t(m.traceRedactedNone)}
                  </p>
                )}
              </div>
            ) : (
              <PayloadBlock
                copied={copiedKey === "raw"}
                onCopy={() =>
                  void handleCopyText(
                    "raw",
                    activeFormattedPayload ?? "",
                    t(m.tracePayloadCopied),
                  )
                }
                text={activeFormattedPayload ?? ""}
                title={t(m.traceDetailRaw)}
              />
            )}
          </div>
        </div>
      </div>
    </div>
  );
}

function MetricCell({
  label,
  mono,
  value,
}: {
  readonly label: string;
  readonly mono?: boolean;
  readonly value: string;
}) {
  return (
    <div className="rounded-lg border border-border bg-muted/30 px-2.5 py-2">
      <dt className="text-[11px] text-muted-foreground">{label}</dt>
      <dd
        className={cn(
          "mt-0.5 truncate text-xs font-medium text-foreground",
          mono && "font-mono tabular-nums",
        )}
        title={value}
      >
        {value}
      </dd>
    </div>
  );
}

function PayloadBlock({
  copied,
  onCopy,
  text,
  title,
}: {
  readonly copied: boolean;
  readonly onCopy: () => void;
  readonly text: string;
  readonly title: string;
}) {
  const t = useT();
  return (
    <div className="overflow-hidden rounded-lg border border-border bg-muted/25">
      <div className="flex items-center justify-between border-b border-border px-2.5 py-1.5">
        <span className="text-[11px] font-medium text-muted-foreground">
          {title}
        </span>
        <button
          className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-[11px] text-muted-foreground hover:bg-accent hover:text-foreground"
          onClick={onCopy}
          type="button"
        >
          <Icon icon={copied ? Tick02Icon : Copy01Icon} size={12} />
          <span>{t(m.traceCopyPayload)}</span>
        </button>
      </div>
      <pre className="max-h-80 overflow-auto p-3 font-mono text-[11.5px] leading-5 whitespace-pre-wrap break-words text-foreground">
        {text}
      </pre>
    </div>
  );
}
