import {
  ArrowRight01Icon,
  ClipboardCopyIcon,
  File01Icon,
  Tick02Icon,
} from "@hugeicons/core-free-icons";
import { useState } from "react";

import { Icon } from "@/components/ui/icon";
import { useT } from "@/i18n/use-translation";
import { cn } from "@/lib/cn";

import type {
  HerdrCoreConversation,
  HerdrCoreConversationItem,
} from "../types";
import { parseUnifiedDiff, type UnifiedDiffLine } from "../unified-diff";
import { useHerdrClipboard } from "../use-herdr-clipboard";
import { herdrCoreUxMessages as ux } from "./herdr-core-ux.messages";

export type HerdrCoreConversationEntry =
  | HerdrCoreConversation["entries"][number]
  | HerdrCoreConversationItem;

const MAX_COLLAPSED_DIFF_LINES = 400;

const FILE_EDIT_TOOL_NAMES = new Set([
  "edit",
  "edit_file",
  "multiedit",
  "write",
  "write_file",
  "apply_patch",
  "str_replace_editor",
  "patch",
]);

export interface TurnFileChange {
  readonly filePath: string;
  readonly added: number;
  readonly removed: number;
  readonly lines: readonly UnifiedDiffLine[];
}

export interface AssistantTurnSummary {
  readonly turnKey: string;
  readonly endEntryIndex: number;
  readonly replyText: string;
  readonly timestampLabel: string | null;
  readonly files: readonly TurnFileChange[];
  readonly totalAdded: number;
  readonly totalRemoved: number;
}

function formatHHMM(value: unknown): string | null {
  if (typeof value === "number" && Number.isFinite(value) && value > 0) {
    const d = new Date(value);
    if (!Number.isNaN(d.getTime())) {
      return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
    }
  }
  if (typeof value === "string" && value.trim()) {
    const trimmed = value.trim();
    if (/^\d{1,2}:\d{2}$/u.test(trimmed)) return trimmed;
    const d = new Date(trimmed);
    if (!Number.isNaN(d.getTime())) {
      return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
    }
  }
  return null;
}

function readEntryTimestamp(entry: HerdrCoreConversationEntry): string | null {
  const record = entry as unknown as Record<string, unknown>;
  return (
    formatHHMM(record.timestamp_ms) ??
    formatHHMM(record.timestamp) ??
    formatHHMM(record.created_at) ??
    formatHHMM(record.time) ??
    null
  );
}

function parseRawDiffLines(
  filePath: string,
  text: string,
): TurnFileChange | null {
  const rawLines = text.replace(/\r\n/gu, "\n").split("\n");
  const lines: UnifiedDiffLine[] = [];
  let added = 0;
  let removed = 0;
  let oldLine = 1;
  let newLine = 1;

  rawLines.forEach((raw, idx) => {
    if (
      raw.startsWith("+++") ||
      raw.startsWith("---") ||
      raw.startsWith("diff --git")
    ) {
      lines.push({
        id: `${filePath}:meta:${idx}`,
        kind: "meta",
        oldLine: null,
        newLine: null,
        raw,
      });
    } else if (raw.startsWith("@@")) {
      lines.push({
        id: `${filePath}:hunk:${idx}`,
        kind: "hunk",
        oldLine: null,
        newLine: null,
        raw,
      });
    } else if (raw.startsWith("+")) {
      added += 1;
      lines.push({
        id: `${filePath}:add:${idx}`,
        kind: "add",
        oldLine: null,
        newLine: newLine++,
        raw,
      });
    } else if (raw.startsWith("-")) {
      removed += 1;
      lines.push({
        id: `${filePath}:del:${idx}`,
        kind: "remove",
        oldLine: oldLine++,
        newLine: null,
        raw,
      });
    } else if (raw.length > 0) {
      lines.push({
        id: `${filePath}:ctx:${idx}`,
        kind: "context",
        oldLine: oldLine++,
        newLine: newLine++,
        raw,
      });
    }
  });

  if (added === 0 && removed === 0) return null;
  return { filePath, added, removed, lines };
}

function readV2Tool(
  entry: HerdrCoreConversationEntry,
): HerdrCoreConversationItem["tool"] | undefined {
  if ("tool" in entry && entry.tool && typeof entry.tool === "object") {
    return entry.tool;
  }
  return undefined;
}

function readLegacyField(
  entry: HerdrCoreConversationEntry,
  key: "name" | "result",
): string {
  const val = (entry as Record<string, unknown>)[key];
  return typeof val === "string" ? val : "";
}

function inferToolFilePath(entry: HerdrCoreConversationEntry): string {
  const v2Tool = readV2Tool(entry);
  if (v2Tool?.input && typeof v2Tool.input === "object") {
    for (const key of [
      "file_path",
      "path",
      "Path",
      "filePath",
      "target_file",
    ]) {
      const candidate = v2Tool.input[key];
      if (typeof candidate === "string" && candidate.trim().length > 0) {
        return candidate.trim();
      }
    }
  }
  const summaryText =
    typeof v2Tool?.summary === "string" ? v2Tool.summary.trim() : "";
  const text =
    summaryText || (typeof entry.text === "string" ? entry.text.trim() : "");
  const firstLine = text.split(/\r?\n/u)[0]?.trim() ?? "";
  const updateMatch = /^\*\*\*\s+(?:Update|Add|Delete)\s+File:\s+(.+)$/iu.exec(
    firstLine,
  );
  if (updateMatch?.[1]) return updateMatch[1].trim();
  const pathMatch =
    /(?:^|\s)([\w@.-]+(?:\/[\w@.-]+)+(?:\.[A-Za-z0-9]+)?)/u.exec(firstLine);
  if (pathMatch?.[1]) return pathMatch[1];
  if (
    firstLine &&
    !firstLine.includes(" ") &&
    firstLine.length <= 160 &&
    /[./\\]/u.test(firstLine)
  ) {
    return firstLine;
  }
  const fallbackName =
    v2Tool?.name?.trim() || readLegacyField(entry, "name").trim();
  return fallbackName || "file";
}

function synthesizeEditInputDiff(
  filePath: string,
  input: Record<string, unknown> | undefined,
): TurnFileChange | null {
  if (!input) return null;
  const oldStr =
    typeof input.old_string === "string"
      ? input.old_string
      : typeof input.old_str === "string"
        ? input.old_str
        : typeof input.oldText === "string"
          ? input.oldText
          : typeof input.Target === "string"
            ? input.Target
            : null;
  const newStr =
    typeof input.new_string === "string"
      ? input.new_string
      : typeof input.new_str === "string"
        ? input.new_str
        : typeof input.newText === "string"
          ? input.newText
          : typeof input.Replacement === "string"
            ? input.Replacement
            : null;
  if (oldStr === null && newStr === null) return null;
  const lines: UnifiedDiffLine[] = [];
  let removed = 0;
  let added = 0;
  if (oldStr) {
    oldStr
      .replace(/\r\n/gu, "\n")
      .split("\n")
      .forEach((line, idx) => {
        removed += 1;
        lines.push({
          id: `${filePath}:in-del:${idx}`,
          kind: "remove",
          oldLine: idx + 1,
          newLine: null,
          raw: `-${line}`,
        });
      });
  }
  if (newStr) {
    newStr
      .replace(/\r\n/gu, "\n")
      .split("\n")
      .forEach((line, idx) => {
        added += 1;
        lines.push({
          id: `${filePath}:in-add:${idx}`,
          kind: "add",
          oldLine: null,
          newLine: idx + 1,
          raw: `+${line}`,
        });
      });
  }
  if (added === 0 && removed === 0) return null;
  return { filePath, added, removed, lines };
}

function extractEntryChanges(
  entry: HerdrCoreConversationEntry,
): TurnFileChange[] {
  if (entry.kind === "diff") {
    const safeText = typeof entry.text === "string" ? entry.text : "";
    const fallbackName = readLegacyField(entry, "name").trim() || "changes";
    const parsed = parseUnifiedDiff(safeText, fallbackName);
    if (
      parsed.length > 0 &&
      parsed.some((f) => f.additions > 0 || f.deletions > 0)
    ) {
      return parsed.map((file) => ({
        filePath: file.filePath || fallbackName,
        added: file.additions,
        removed: file.deletions,
        lines: file.lines,
      }));
    }
    const rawFallback = parseRawDiffLines(fallbackName, safeText);
    return rawFallback ? [rawFallback] : [];
  }

  if (entry.kind === "tool") {
    const v2Tool = readV2Tool(entry);
    const rawName = v2Tool?.name ?? readLegacyField(entry, "name");
    const toolName = rawName.trim().toLowerCase();
    const explicitDiff = typeof v2Tool?.diff === "string" ? v2Tool.diff : "";
    if (!explicitDiff && !FILE_EDIT_TOOL_NAMES.has(toolName)) return [];

    const text = typeof entry.text === "string" ? entry.text : "";
    const result =
      typeof v2Tool?.result === "string"
        ? v2Tool.result
        : readLegacyField(entry, "result");
    const candidateDiff = explicitDiff
      ? explicitDiff
      : result.includes("@@") ||
          result.includes("\n+") ||
          result.includes("\n-") ||
          result.startsWith("+") ||
          result.startsWith("-")
        ? result
        : text;
    const fallbackPath = inferToolFilePath(entry);

    const parsed = parseUnifiedDiff(candidateDiff, fallbackPath);
    if (
      parsed.length > 0 &&
      parsed.some((f) => f.additions > 0 || f.deletions > 0)
    ) {
      return parsed.map((file) => ({
        filePath: file.filePath || fallbackPath,
        added: file.additions,
        removed: file.deletions,
        lines: file.lines,
      }));
    }

    const rawFallback = parseRawDiffLines(fallbackPath, candidateDiff);
    if (rawFallback) return [rawFallback];

    if (v2Tool?.input) {
      const fromInput = synthesizeEditInputDiff(fallbackPath, v2Tool.input);
      if (fromInput) return [fromInput];
    }

    if (
      (toolName === "write" || toolName === "write_file") &&
      (text || v2Tool?.input)
    ) {
      const inputContent =
        typeof v2Tool?.input?.content === "string"
          ? v2Tool.input.content
          : typeof v2Tool?.input?.Content === "string"
            ? v2Tool.input.Content
            : "";
      const body = inputContent || result;
      const contentLines = body ? body.split(/\r?\n/u) : [];
      if (contentLines.length > 0 && contentLines.some((l) => l.length > 0)) {
        return [
          {
            filePath: fallbackPath,
            added: contentLines.length,
            removed: 0,
            lines: contentLines.map((line, idx) => ({
              id: `${fallbackPath}:write:${idx}`,
              kind: "add" as const,
              oldLine: null,
              newLine: idx + 1,
              raw: `+${line}`,
            })),
          },
        ];
      }
    }
  }

  return [];
}

function mergeTurnFileChanges(
  changes: readonly TurnFileChange[],
): TurnFileChange[] {
  const byPath = new Map<
    string,
    {
      added: number;
      removed: number;
      segmentCount: number;
      lines: UnifiedDiffLine[];
    }
  >();
  for (const item of changes) {
    const existing = byPath.get(item.filePath);
    if (existing) {
      const seg = existing.segmentCount;
      existing.segmentCount += 1;
      existing.added += item.added;
      existing.removed += item.removed;
      existing.lines.push(
        ...item.lines.map((line) => ({ ...line, id: `${seg}:${line.id}` })),
      );
    } else {
      byPath.set(item.filePath, {
        added: item.added,
        removed: item.removed,
        segmentCount: 1,
        lines: item.lines.map((line) => ({ ...line, id: `0:${line.id}` })),
      });
    }
  }
  return Array.from(byPath.entries()).map(([filePath, agg]) => ({
    filePath,
    added: agg.added,
    removed: agg.removed,
    lines: agg.lines,
  }));
}

/**
 * Pure pass over conversation entries that computes a per-assistant-turn
 * summary indexed by the last entry index of each assistant turn.
 */
export function computeTurnSummaries(
  entries: readonly HerdrCoreConversationEntry[],
  fallbackTimestampMs?: number | null,
): Map<number, AssistantTurnSummary> {
  const result = new Map<number, AssistantTurnSummary>();
  let turnIndex = 0;
  let turnStart = -1;
  let replyParts: string[] = [];
  let rawChanges: TurnFileChange[] = [];
  let turnTimestamp: string | null = null;
  let lastNonUserIdx = -1;

  const flushTurn = (isLastTurn: boolean) => {
    if (lastNonUserIdx < 0) return;
    const files = mergeTurnFileChanges(rawChanges);
    const replyText = replyParts.join("\n\n").trim();
    const totalAdded = files.reduce((sum, f) => sum + f.added, 0);
    const totalRemoved = files.reduce((sum, f) => sum + f.removed, 0);
    if (replyText || files.length > 0) {
      const resolvedTimestamp =
        turnTimestamp ?? (isLastTurn ? formatHHMM(fallbackTimestampMs) : null);
      result.set(lastNonUserIdx, {
        turnKey: `turn-${turnIndex}-${turnStart}-${lastNonUserIdx}`,
        endEntryIndex: lastNonUserIdx,
        replyText,
        timestampLabel: resolvedTimestamp,
        files,
        totalAdded,
        totalRemoved,
      });
      turnIndex += 1;
    }
    turnStart = -1;
    replyParts = [];
    rawChanges = [];
    turnTimestamp = null;
    lastNonUserIdx = -1;
  };

  entries.forEach((entry, idx) => {
    if (entry.kind === "user") {
      flushTurn(false);
      return;
    }
    if (turnStart < 0) turnStart = idx;
    lastNonUserIdx = idx;
    const ts = readEntryTimestamp(entry);
    if (ts) turnTimestamp = ts;
    if (entry.kind === "assistant" && typeof entry.text === "string") {
      if (entry.text.trim()) replyParts.push(entry.text.trim());
    }
    const extracted = extractEntryChanges(entry);
    if (extracted.length > 0) {
      rawChanges.push(...extracted);
    }
  });

  flushTurn(true);
  return result;
}

function diffRowToneClass(kind: UnifiedDiffLine["kind"]): string {
  switch (kind) {
    case "hunk":
      return "bg-muted/70 text-muted-foreground";
    case "add":
      return "bg-[var(--app-status-success-surface)] text-[var(--app-status-success-text)]";
    case "remove":
      return "bg-[var(--app-status-danger-surface)] text-[var(--app-status-danger-text)]";
    case "meta":
      return "text-muted-foreground";
    default:
      return "text-foreground";
  }
}

export interface TurnChangesSummaryFooterProps {
  readonly summary: AssistantTurnSummary;
}

/**
 * Compact per-turn footer (`HH:MM · [Copy] · +N −M ›`) with an inline
 * collapsible sticky diff drawer. Every control here is read-only, so
 * `data-voice-risk` is intentionally omitted.
 */
export function TurnChangesSummaryFooter({
  summary,
}: TurnChangesSummaryFooterProps) {
  const t = useT();
  const clipboard = useHerdrClipboard();
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [expandedFiles, setExpandedFiles] = useState<ReadonlySet<string>>(
    () => new Set(),
  );
  const [untruncatedFiles, setUntruncatedFiles] = useState<ReadonlySet<string>>(
    () => new Set(),
  );

  const hasChanges = summary.files.length > 0;
  const copied =
    clipboard.state.status === "copied" &&
    clipboard.state.target === summary.replyText;

  function toggleFile(filePath: string) {
    setExpandedFiles((prev) => {
      const next = new Set(prev);
      if (next.has(filePath)) next.delete(filePath);
      else next.add(filePath);
      return next;
    });
  }

  function showFullDiff(filePath: string) {
    setUntruncatedFiles((prev) => {
      const next = new Set(prev);
      next.add(filePath);
      return next;
    });
  }

  return (
    <div
      className="mt-1 flex flex-col gap-1.5"
      data-testid="herdr-turn-summary"
    >
      <div className="flex flex-wrap items-center gap-2 text-[11px] text-muted-foreground">
        {summary.timestampLabel ? (
          <span className="font-mono tabular-nums">
            {summary.timestampLabel}
          </span>
        ) : null}

        {summary.replyText ? (
          <button
            aria-label={copied ? t(ux.turnCopied) : t(ux.turnCopyReply)}
            className="inline-flex items-center gap-1 rounded-md px-1.5 py-0.5 text-[11px] text-muted-foreground transition-colors hover:bg-muted/60 hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            data-testid="herdr-turn-copy-btn"
            onClick={() => clipboard.copy(summary.replyText)}
            type="button"
          >
            <Icon icon={copied ? Tick02Icon : ClipboardCopyIcon} size={11} />
            <span>{copied ? t(ux.turnCopied) : t(ux.turnCopyReply)}</span>
          </button>
        ) : null}

        {hasChanges ? (
          <button
            aria-expanded={drawerOpen}
            aria-label={t(ux.turnChangesToggle, {
              files: summary.files.length,
              plus: summary.totalAdded,
              minus: summary.totalRemoved,
            })}
            className={cn(
              "inline-flex items-center gap-1 rounded-md border px-1.5 py-0.5 font-mono text-[11px] font-medium tabular-nums transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
              drawerOpen
                ? "border-foreground/40 bg-muted text-foreground"
                : "border-border bg-card text-muted-foreground hover:bg-muted/50 hover:text-foreground",
            )}
            data-testid="herdr-turn-diff-toggle"
            onClick={() => setDrawerOpen((v) => !v)}
            type="button"
          >
            <span className="text-[var(--app-status-success-text)]">
              +{summary.totalAdded}
            </span>
            <span className="text-[var(--app-status-danger-text)]">
              −{summary.totalRemoved}
            </span>
            <Icon
              className={cn(
                "shrink-0 text-muted-foreground transition-transform",
                drawerOpen && "rotate-90",
              )}
              icon={ArrowRight01Icon}
              size={11}
            />
          </button>
        ) : null}
      </div>

      {drawerOpen && hasChanges ? (
        <div
          className="workspace-scrollbar max-h-80 overflow-auto rounded-xl border border-border bg-card text-xs"
          data-testid="herdr-turn-diff-drawer"
        >
          <div className="border-b border-border bg-muted/30 px-3 py-1.5 text-[11px] font-medium text-muted-foreground tabular-nums">
            {t(ux.turnChangesFileCount, { count: summary.files.length })}
          </div>
          {summary.files.map((file) => {
            const isExpanded = expandedFiles.has(file.filePath);
            const isOversized = file.lines.length > MAX_COLLAPSED_DIFF_LINES;
            const showAll = untruncatedFiles.has(file.filePath);
            const visibleLines =
              isOversized && !showAll
                ? file.lines.slice(0, MAX_COLLAPSED_DIFF_LINES)
                : file.lines;
            const hiddenCount = file.lines.length - visibleLines.length;

            return (
              <div
                className="border-b border-border last:border-b-0"
                data-testid={`herdr-turn-diff-file-${file.filePath}`}
                key={file.filePath}
              >
                <button
                  aria-expanded={isExpanded}
                  className={cn(
                    "flex w-full items-center justify-between gap-2 px-3 py-1.5 text-left transition-colors hover:bg-muted/50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
                    isExpanded
                      ? "sticky top-0 z-10 border-b border-border bg-muted/90 backdrop-blur-xs"
                      : "bg-card",
                  )}
                  data-sticky-header={isExpanded ? "true" : undefined}
                  onClick={() => toggleFile(file.filePath)}
                  type="button"
                >
                  <span className="flex min-w-0 items-center gap-1.5">
                    <Icon
                      className={cn(
                        "shrink-0 text-muted-foreground transition-transform",
                        isExpanded && "rotate-90",
                      )}
                      icon={ArrowRight01Icon}
                      size={11}
                    />
                    <Icon
                      className="shrink-0 text-muted-foreground"
                      icon={File01Icon}
                      size={12}
                    />
                    <span className="truncate font-mono text-[11px] font-medium text-foreground">
                      {file.filePath}
                    </span>
                  </span>
                  <span className="flex shrink-0 items-center gap-1.5 font-mono text-[10px] font-medium tabular-nums">
                    <span className="text-[var(--app-status-success-text)]">
                      +{file.added}
                    </span>
                    <span className="text-[var(--app-status-danger-text)]">
                      −{file.removed}
                    </span>
                  </span>
                </button>

                {isExpanded ? (
                  <div className="overflow-x-auto py-1 font-mono text-[11px] leading-5">
                    {visibleLines.length === 0 ? (
                      <p className="px-3 py-2 text-muted-foreground">
                        {t(ux.turnDiffNoLines)}
                      </p>
                    ) : (
                      visibleLines.map((line, lineIdx) => (
                        <div
                          className={cn(
                            "min-w-max px-3 whitespace-pre",
                            diffRowToneClass(line.kind),
                          )}
                          key={`${line.id}:${lineIdx}`}
                        >
                          {line.raw || " "}
                        </div>
                      ))
                    )}
                    {hiddenCount > 0 ? (
                      <div className="flex flex-wrap items-center justify-between gap-2 border-t border-border bg-muted/30 px-3 py-1.5 font-sans text-[11px] text-muted-foreground">
                        <span className="tabular-nums">
                          {t(ux.turnDiffTruncatedNotice, {
                            shown: visibleLines.length,
                            total: file.lines.length,
                          })}
                        </span>
                        <button
                          className="rounded-md border border-border bg-card px-2 py-0.5 text-[11px] font-medium text-foreground transition-colors hover:bg-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                          data-testid="herdr-turn-diff-show-full"
                          onClick={() => showFullDiff(file.filePath)}
                          type="button"
                        >
                          {t(ux.turnDiffShowFull, { lines: hiddenCount })}
                        </button>
                      </div>
                    ) : null}
                  </div>
                ) : null}
              </div>
            );
          })}
        </div>
      ) : null}
    </div>
  );
}
