import { useMemo, useState } from "react";

import { Button } from "@/components/ui/button";
import { useT } from "@/i18n/use-translation";

import {
  buildSplitDiffRows,
  collapseUnchangedContext,
  computeLineDiff,
  type DiffLine,
  type InlineDiffSpan,
  type LineDiffResult,
} from "./wiki-diff";
import { wikiLivingMessages as m } from "./wiki-living.messages";

export type WikiDiffViewMode = "inline" | "split";

function InlineDiffText({
  line,
}: {
  line: Pick<DiffLine, "kind" | "text" | "inlineSpans">;
}) {
  if (!line.inlineSpans || line.inlineSpans.length === 0) {
    return <span>{line.text || "\u00a0"}</span>;
  }
  return (
    <>
      {line.inlineSpans.map((span, index) => (
        <DiffSpan key={`${span.kind}-${index}`} span={span} />
      ))}
    </>
  );
}

function DiffSpan({ span }: { span: InlineDiffSpan }) {
  if (span.kind === "added") {
    return (
      <ins className="rounded-xs bg-[var(--app-status-success-border)] px-0.5 no-underline">
        {span.text}
      </ins>
    );
  }
  if (span.kind === "removed") {
    return (
      <del className="rounded-xs bg-[var(--app-status-danger-border)] px-0.5 line-through decoration-current/60">
        {span.text}
      </del>
    );
  }
  return <span>{span.text}</span>;
}

function lineSurfaceClass(kind: DiffLine["kind"]): string {
  if (kind === "added") {
    return "bg-[var(--app-status-success-surface)] text-[var(--app-status-success-text)]";
  }
  if (kind === "removed") {
    return "bg-[var(--app-status-danger-surface)] text-[var(--app-status-danger-text)]";
  }
  return "text-app-ink";
}

function linePrefix(kind: DiffLine["kind"]): string {
  if (kind === "added") return "+";
  if (kind === "removed") return "-";
  return " ";
}

/**
 * Renders an inline (unified) or side-by-side (split) Markdown diff with word
 * highlights and collapsible unchanged context blocks.
 */
export function WikiMarkdownDiffView({
  before,
  after,
  baseLabel,
  targetLabel,
  defaultMode = "inline",
  mode: controlledMode,
  onModeChange,
  diffOverride,
}: {
  before: string;
  after: string;
  baseLabel: string;
  targetLabel: string;
  defaultMode?: WikiDiffViewMode;
  mode?: WikiDiffViewMode;
  onModeChange?: (mode: WikiDiffViewMode) => void;
  diffOverride?: LineDiffResult;
}) {
  const t = useT();
  const [uncontrolledMode, setUncontrolledMode] =
    useState<WikiDiffViewMode>(defaultMode);
  const mode = controlledMode ?? uncontrolledMode;
  const setMode = (next: WikiDiffViewMode) => {
    setUncontrolledMode(next);
    onModeChange?.(next);
  };
  const [collapseContext, setCollapseContext] = useState(true);

  const diff = useMemo(
    () => diffOverride ?? computeLineDiff(before, after),
    [before, after, diffOverride],
  );
  const hasChanges = diff.stats.added > 0 || diff.stats.removed > 0;
  const segments = useMemo(
    () =>
      collapseContext
        ? collapseUnchangedContext(diff.lines, 3)
        : diff.lines.map((line) => ({ kind: "line" as const, line })),
    [collapseContext, diff.lines],
  );
  const splitRows = useMemo(
    () => (mode === "split" ? buildSplitDiffRows(diff.lines) : []),
    [diff.lines, mode],
  );

  return (
    <div
      aria-label={t(m.diffRegionLabel)}
      className="flex min-h-0 flex-1 flex-col gap-2"
      role="region"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2 text-xs font-medium">
          <span className="rounded-md border border-[var(--app-status-success-border)] bg-[var(--app-status-success-surface)] px-2 py-0.5 text-[var(--app-status-success-text)] tabular-nums">
            {t(m.diffStatsAdded, { count: diff.stats.added })}
          </span>
          <span className="rounded-md border border-[var(--app-status-danger-border)] bg-[var(--app-status-danger-surface)] px-2 py-0.5 text-[var(--app-status-danger-text)] tabular-nums">
            {t(m.diffStatsRemoved, { count: diff.stats.removed })}
          </span>
        </div>
        <div className="flex flex-wrap items-center gap-1.5">
          {hasChanges && mode === "inline" ? (
            <Button
              aria-pressed={!collapseContext}
              onClick={() => setCollapseContext((value) => !value)}
              size="compact"
              tone="ghost"
            >
              {collapseContext ? t(m.showAllLines) : t(m.collapseUnchanged)}
            </Button>
          ) : null}
          <div className="inline-flex rounded-lg border border-border bg-app-surface p-0.5">
            <button
              aria-pressed={mode === "inline"}
              className={`inline-flex min-h-9 items-center rounded-md px-3 py-1 text-xs font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring sm:min-h-8 ${
                mode === "inline"
                  ? "bg-secondary text-secondary-foreground"
                  : "text-muted-foreground hover:text-foreground"
              }`}
              onClick={() => setMode("inline")}
              type="button"
            >
              {t(m.viewModeInline)}
            </button>
            <button
              aria-pressed={mode === "split"}
              className={`inline-flex min-h-9 items-center rounded-md px-3 py-1 text-xs font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring sm:min-h-8 ${
                mode === "split"
                  ? "bg-secondary text-secondary-foreground"
                  : "text-muted-foreground hover:text-foreground"
              }`}
              onClick={() => setMode("split")}
              type="button"
            >
              {t(m.viewModeSplit)}
            </button>
          </div>
        </div>
      </div>

      {diff.simplified ? (
        <p className="rounded-lg border border-[var(--app-status-warning-border)] bg-[var(--app-status-warning-surface)] px-3 py-1.5 text-xs text-[var(--app-status-warning-text)]">
          {t(m.diffTruncatedNotice, { lines: diff.lines.length })}
        </p>
      ) : null}

      {!hasChanges ? (
        <div className="rounded-lg border border-border bg-app-surface px-4 py-6 text-center text-sm text-app-muted">
          {t(m.noTextChanges)}
        </div>
      ) : mode === "inline" ? (
        <div className="min-h-0 flex-1 overflow-auto rounded-lg border border-border bg-app-surface font-mono text-xs leading-5">
          <table className="w-full border-collapse">
            <tbody>
              {segments.map((segment, segmentIndex) => {
                if (segment.kind === "collapsed") {
                  return (
                    <tr
                      className="border-y border-border/60 bg-[var(--app-status-neutral-surface)] text-app-muted"
                      key={`collapsed-${segmentIndex}`}
                    >
                      <td className="px-3 py-1 text-center" colSpan={4}>
                        <button
                          className="text-xs font-medium underline decoration-dotted underline-offset-2 hover:text-foreground"
                          onClick={() => setCollapseContext(false)}
                          type="button"
                        >
                          {t(m.hiddenUnchangedLines, { count: segment.count })}
                        </button>
                      </td>
                    </tr>
                  );
                }
                const { line } = segment;
                return (
                  <tr
                    className={lineSurfaceClass(line.kind)}
                    data-diff-kind={line.kind}
                    key={`line-${line.oldLine ?? "n"}-${line.newLine ?? "n"}-${segmentIndex}`}
                  >
                    <td className="w-10 select-none border-r border-border/50 px-2 py-0.5 text-right text-[11px] text-app-muted tabular-nums">
                      {line.oldLine ?? ""}
                    </td>
                    <td className="w-10 select-none border-r border-border/50 px-2 py-0.5 text-right text-[11px] text-app-muted tabular-nums">
                      {line.newLine ?? ""}
                    </td>
                    <td className="w-5 select-none px-1.5 py-0.5 text-center font-semibold">
                      {linePrefix(line.kind)}
                    </td>
                    <td className="whitespace-pre-wrap break-words px-2 py-0.5">
                      <InlineDiffText line={line} />
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      ) : (
        <div className="min-h-0 flex-1 overflow-auto rounded-lg border border-border bg-app-surface font-mono text-xs leading-5">
          <table className="w-full table-fixed border-collapse">
            <thead>
              <tr className="border-b border-border bg-[var(--app-status-neutral-surface)] text-left font-sans text-[11px] font-medium text-app-muted">
                <th className="w-10 border-r border-border/50 px-2 py-1.5 text-right">
                  #
                </th>
                <th className="border-r border-border px-2.5 py-1.5">
                  {t(m.baseColumnHeading, { version: baseLabel })}
                </th>
                <th className="w-10 border-r border-border/50 px-2 py-1.5 text-right">
                  #
                </th>
                <th className="px-2.5 py-1.5">
                  {t(m.targetColumnHeading, { version: targetLabel })}
                </th>
              </tr>
            </thead>
            <tbody>
              {splitRows.map((row, rowIndex) => (
                <tr
                  className="border-b border-border/30 last:border-b-0"
                  key={`split-${rowIndex}`}
                >
                  <td
                    className={`w-10 select-none border-r border-border/50 px-2 py-0.5 text-right text-[11px] text-app-muted tabular-nums ${
                      row.left ? lineSurfaceClass(row.left.kind) : ""
                    }`}
                  >
                    {row.left?.oldLine ?? ""}
                  </td>
                  <td
                    className={`border-r border-border whitespace-pre-wrap break-words px-2 py-0.5 ${
                      row.left
                        ? lineSurfaceClass(row.left.kind)
                        : "bg-[var(--app-status-neutral-surface)]/40"
                    }`}
                    data-diff-kind={row.left?.kind ?? "empty"}
                  >
                    {row.left ? (
                      <>
                        <span className="mr-1.5 select-none font-semibold">
                          {linePrefix(row.left.kind)}
                        </span>
                        <InlineDiffText line={row.left} />
                      </>
                    ) : null}
                  </td>
                  <td
                    className={`w-10 select-none border-r border-border/50 px-2 py-0.5 text-right text-[11px] text-app-muted tabular-nums ${
                      row.right ? lineSurfaceClass(row.right.kind) : ""
                    }`}
                  >
                    {row.right?.newLine ?? ""}
                  </td>
                  <td
                    className={`whitespace-pre-wrap break-words px-2 py-0.5 ${
                      row.right
                        ? lineSurfaceClass(row.right.kind)
                        : "bg-[var(--app-status-neutral-surface)]/40"
                    }`}
                    data-diff-kind={row.right?.kind ?? "empty"}
                  >
                    {row.right ? (
                      <>
                        <span className="mr-1.5 select-none font-semibold">
                          {linePrefix(row.right.kind)}
                        </span>
                        <InlineDiffText line={row.right} />
                      </>
                    ) : null}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}
