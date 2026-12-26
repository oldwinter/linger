import { Tick02Icon } from "@hugeicons/core-free-icons";
import { useMemo, useState } from "react";

import { Icon } from "@/components/ui/icon";
import {
  diffDocumentLines,
  type DocumentHistoryDiffLine,
} from "@/features/rooms/documents/document-history-diff";
import { useT } from "@/i18n/use-translation";

import { wikiRollbackMessages as m } from "./wiki-rollback.messages";
import {
  buildCollapsedDiffBlocks,
  countDiffChanges,
} from "./wiki-rollback-model";

export interface WikiMarkdownDiffViewProps {
  before: string;
  after: string;
  beforeLabel?: string;
  afterLabel?: string;
  collapseContext?: boolean;
}

/**
 * Renders a readable line diff between the current Wiki Markdown (`before`)
 * and the historical snapshot being restored (`after`), optionally collapsing
 * unchanged context runs.
 */
export function WikiMarkdownDiffView({
  before,
  after,
  beforeLabel,
  afterLabel,
  collapseContext = true,
}: WikiMarkdownDiffViewProps) {
  const t = useT();
  const [expandedBlockIds, setExpandedBlockIds] = useState<
    Readonly<Record<string, boolean>>
  >({});

  const lines = useMemo(
    () => diffDocumentLines(before, after),
    [before, after],
  );
  const counts = useMemo(() => countDiffChanges(lines), [lines]);
  const hasChanges = counts.added > 0 || counts.removed > 0;
  const blocks = useMemo(
    () =>
      collapseContext
        ? buildCollapsedDiffBlocks(lines)
        : [{ kind: "lines" as const, id: "all", lines }],
    [collapseContext, lines],
  );

  function toggleBlock(id: string) {
    setExpandedBlockIds((previous) => ({
      ...previous,
      [id]: !previous[id],
    }));
  }

  return (
    <div className="flex flex-col overflow-hidden rounded-lg border border-app-border bg-app-surface">
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-app-border bg-app-sidebar/60 px-3 py-2 text-xs">
        <div className="flex min-w-0 flex-wrap items-center gap-1.5 text-app-muted">
          {beforeLabel ? (
            <span className="truncate font-medium text-app-ink">
              {beforeLabel}
            </span>
          ) : null}
          {beforeLabel && afterLabel ? <span aria-hidden="true">→</span> : null}
          {afterLabel ? (
            <span className="truncate font-medium text-app-ink">
              {afterLabel}
            </span>
          ) : null}
        </div>
        <span className="shrink-0 rounded-full bg-app-surface px-2 py-0.5 font-mono text-[11px] font-medium text-app-muted ring-1 ring-app-border/70">
          {t(m.diffChangesSummary, {
            added: String(counts.added),
            removed: String(counts.removed),
          })}
        </span>
      </div>

      {!hasChanges ? (
        <div className="flex items-center justify-center gap-2 px-4 py-8 text-sm text-app-muted">
          <Icon icon={Tick02Icon} size={15} />
          <span>{t(m.diffNoChanges)}</span>
        </div>
      ) : (
        <div className="max-h-72 overflow-y-auto py-2 font-mono text-xs leading-5">
          {blocks.map((block) => {
            if (block.kind === "lines") {
              return <DiffLineGroup key={block.id} lines={block.lines} />;
            }
            const expanded = expandedBlockIds[block.id] === true;
            return (
              <div key={block.id}>
                <div className="my-1 flex justify-center border-y border-dashed border-app-border/70 bg-app-sidebar/40 py-1">
                  <button
                    className="rounded px-2 py-0.5 font-sans text-[11px] font-medium text-app-muted transition-colors hover:bg-accent hover:text-app-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                    onClick={() => toggleBlock(block.id)}
                    type="button"
                  >
                    {expanded
                      ? t(m.diffCollapseContext)
                      : t(m.diffExpandContext, {
                          count: String(block.lines.length),
                        })}
                  </button>
                </div>
                {expanded ? <DiffLineGroup lines={block.lines} /> : null}
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}

function DiffLineGroup({
  lines,
}: {
  lines: readonly DocumentHistoryDiffLine[];
}) {
  return (
    <>
      {lines.map((line) => {
        const prefix =
          line.kind === "add" ? "+" : line.kind === "remove" ? "-" : " ";
        const className =
          line.kind === "add"
            ? "bg-[var(--app-status-success-surface)] text-[var(--app-status-success-text)]"
            : line.kind === "remove"
              ? "bg-[var(--app-status-danger-surface)] text-[var(--app-status-danger-text)] line-through"
              : "text-app-body";
        return (
          <div className={`flex gap-2 px-3 py-0.5 ${className}`} key={line.id}>
            <span
              aria-hidden="true"
              className="w-3 shrink-0 select-none opacity-65"
            >
              {prefix}
            </span>
            <span className="min-w-0 break-words whitespace-pre-wrap">
              {line.text || " "}
            </span>
          </div>
        );
      })}
    </>
  );
}
