import type { VaultMirrorDiffHunk } from "@/features/teamhub/teamhub-vault-mirror-client";
import { useT } from "@/i18n/use-translation";
import { cn } from "@/lib/cn";

import { vaultRecoveryMessages as m } from "./vault-recovery.messages";

export interface DiffViewerProps {
  readonly hunks: readonly VaultMirrorDiffHunk[];
  readonly addedLines: number;
  readonly removedLines: number;
  readonly truncated?: boolean;
  readonly beforeLabel?: string;
  readonly afterLabel?: string;
  readonly title?: string;
}

/**
 * Unified line-level diff viewer styled strictly with Town Light/Dark semantic
 * tokens (`--app-activity-diff-*`) so contrast remains crisp in both themes
 * with zero horizontal page overflow.
 */
export function DiffViewer({
  addedLines,
  afterLabel,
  beforeLabel,
  hunks,
  removedLines,
  title,
  truncated = false,
}: DiffViewerProps) {
  const t = useT();
  const safeHunks = Array.isArray(hunks)
    ? hunks.filter((hunk): hunk is VaultMirrorDiffHunk => Boolean(hunk))
    : [];

  if (safeHunks.length === 0) {
    return (
      <div className="rounded-lg border border-app-border bg-app-surface-soft px-3.5 py-3 text-xs text-app-muted">
        {t(m.diffNoChanges)}
      </div>
    );
  }

  return (
    <div className="overflow-hidden rounded-xl border border-app-border bg-app-surface">
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-app-border bg-app-surface-soft px-3.5 py-2 text-xs">
        <div className="flex min-w-0 items-center gap-2">
          {title ? (
            <span className="truncate font-mono font-medium text-app-ink">
              {title}
            </span>
          ) : null}
          {beforeLabel && afterLabel ? (
            <span className="truncate text-app-muted">
              {beforeLabel} → {afterLabel}
            </span>
          ) : null}
        </div>
        <div className="flex shrink-0 items-center gap-2 font-mono text-[11px]">
          <span className="text-app-activity-diff-add">+{addedLines}</span>
          <span className="text-app-activity-diff-del">-{removedLines}</span>
        </div>
      </div>

      {truncated ? (
        <div className="border-b border-app-border bg-app-surface-soft px-3.5 py-1.5 text-[11px] text-app-warning">
          {t(m.diffTruncatedNotice)}
        </div>
      ) : null}

      <div className="max-h-[360px] overflow-auto font-mono text-xs leading-5">
        <table className="w-full border-collapse">
          <tbody>
            {safeHunks.map((hunk, hunkIdx) => (
              <DiffHunkRows
                hunk={hunk}
                key={`${hunk.old_start}-${hunk.new_start}-${hunkIdx}`}
              />
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}

function DiffHunkRows({ hunk }: { readonly hunk: VaultMirrorDiffHunk }) {
  const lines = Array.isArray(hunk.lines) ? hunk.lines : [];
  return (
    <>
      <tr className="border-y border-app-border/70 bg-app-surface-soft text-[11px] text-app-muted">
        <td className="w-10 select-none px-2 py-0.5 text-right">…</td>
        <td className="w-10 select-none px-2 py-0.5 text-right">…</td>
        <td className="px-2.5 py-0.5">
          @@ -{hunk.old_start},{hunk.old_count} +{hunk.new_start},
          {hunk.new_count} @@
        </td>
      </tr>
      {lines.map((line, idx) => {
        const isAdded = line.kind === "added";
        const isRemoved = line.kind === "removed";
        const prefix = isAdded ? "+" : isRemoved ? "-" : " ";
        return (
          <tr
            className={cn(
              isAdded && "bg-app-activity-diff-add-surface",
              isRemoved && "bg-app-activity-diff-del-surface",
            )}
            key={`${hunk.old_start}-${hunk.new_start}-${idx}`}
          >
            <td className="w-10 select-none border-r border-app-border px-2 py-0.5 text-right text-[11px] text-app-muted">
              {line.old_line ?? ""}
            </td>
            <td className="w-10 select-none border-r border-app-border px-2 py-0.5 text-right text-[11px] text-app-muted">
              {line.new_line ?? ""}
            </td>
            <td
              className={cn(
                "whitespace-pre-wrap break-all px-2.5 py-0.5",
                isAdded && "text-app-activity-diff-add",
                isRemoved && "text-app-activity-diff-del",
                !isAdded && !isRemoved && "text-app-ink",
              )}
            >
              <span className="mr-1.5 inline-block w-3 select-none opacity-80">
                {prefix}
              </span>
              {line.text}
            </td>
          </tr>
        );
      })}
    </>
  );
}
