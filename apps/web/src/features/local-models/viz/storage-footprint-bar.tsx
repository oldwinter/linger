import {
  Copy01Icon,
  HardDriveIcon,
  Tick02Icon,
} from "@hugeicons/core-free-icons";
import { useEffect, useRef, useState } from "react";

import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { writeClipboardText } from "@/lib/clipboard";
import { cn } from "@/lib/cn";

import { SegmentedBar, type SegmentedBarSegment } from "./segmented-bar";

export interface StorageFootprintSegmentInput {
  readonly id: "free" | "llm_weights" | "mmproj" | "multimodal" | "other";
  readonly label: string;
  readonly bytes: number;
}

export interface StorageFootprintBarProps {
  readonly ariaLabel: string;
  readonly className?: string;
  readonly formatBytes: (bytes: number) => string;
  readonly segments: readonly StorageFootprintSegmentInput[];
  readonly totalBytes?: number;
}

const STORAGE_COLOR_MAP: Record<
  StorageFootprintSegmentInput["id"],
  { readonly colorVar: string; readonly hatch?: "free" }
> = {
  free: { colorVar: "var(--telemetry-free)", hatch: "free" },
  llm_weights: { colorVar: "var(--telemetry-weights)" },
  mmproj: { colorVar: "var(--telemetry-kv)" },
  multimodal: { colorVar: "var(--telemetry-compute)" },
  other: { colorVar: "var(--telemetry-wired)" },
};

/**
 * Proportional disk usage breakdown bar (`LLM Weights`, `Vision mmproj`,
 * `Shared/Other`, `Multimodal`, `Free Disk`).
 */
export function StorageFootprintBar({
  ariaLabel,
  className,
  formatBytes,
  segments,
  totalBytes,
}: StorageFootprintBarProps) {
  const positiveSegments = segments.filter(
    (segment) => Number.isFinite(segment.bytes) && segment.bytes > 0,
  );
  if (positiveSegments.length === 0) return null;

  const computedTotal =
    totalBytes && totalBytes > 0
      ? totalBytes
      : positiveSegments.reduce((sum, seg) => sum + seg.bytes, 0);

  const barSegments: SegmentedBarSegment[] = positiveSegments.map((segment) => {
    const style = STORAGE_COLOR_MAP[segment.id];
    return {
      colorVar: style.colorVar,
      hatch: style.hatch,
      id: segment.id,
      interactive: false,
      label: segment.label,
      value: segment.bytes,
    };
  });

  return (
    <div className={cn("w-full", className)} data-storage-footprint-bar="">
      <SegmentedBar
        ariaLabel={ariaLabel}
        formatValue={formatBytes}
        segments={barSegments}
        showLegend
        size="sm"
        total={computedTotal}
      />
    </div>
  );
}

export interface ModelStorageFileEntry {
  readonly path: string;
  readonly present: boolean;
  readonly role: "mmproj" | "other" | "weights";
  readonly shared: boolean;
  readonly size_bytes: number;
}

export interface ModelStorageBreakdownProps {
  readonly ariaLabel: string;
  readonly className?: string;
  readonly copiedLabel: string;
  readonly copyFailedLabel: string;
  readonly copyPathLabel: string;
  readonly dir?: string;
  readonly diskBytes: number;
  readonly files: readonly ModelStorageFileEntry[];
  readonly formatBytes: (bytes: number) => string;
  readonly headingLabel: string;
  readonly missingLabel: string;
  readonly primaryPath?: string;
  readonly roleLabels: {
    readonly mmproj: string;
    readonly other: string;
    readonly weights: string;
  };
  readonly sharedLabel: string;
  /** Strictly gate owner-only storage details; returns null when false. */
  readonly viewerIsOwner: boolean;
}

function fileBasename(filePath: string): string {
  const parts = filePath.split(/[/\\]/u);
  return parts[parts.length - 1] || filePath;
}

function selectElementText(element: HTMLElement | null) {
  if (!element) return;
  const selection = window.getSelection();
  if (!selection) return;
  const range = document.createRange();
  range.selectNodeContents(element);
  selection.removeAllRanges();
  selection.addRange(range);
}

/**
 * Per-model `storage.files[]` breakdown bar (`weights` / `mmproj` / `other` /
 * `shared`) with owner-only copyable storage path. Gracefully returns `null`
 * when `viewerIsOwner === false` or no storage files/path are available.
 */
export function ModelStorageBreakdown({
  ariaLabel,
  className,
  copiedLabel,
  copyFailedLabel,
  copyPathLabel,
  dir,
  diskBytes,
  files,
  formatBytes,
  headingLabel,
  missingLabel,
  primaryPath,
  roleLabels,
  sharedLabel,
  viewerIsOwner,
}: ModelStorageBreakdownProps) {
  const [copyState, setCopyState] = useState<"copied" | "failed" | "idle">(
    "idle",
  );
  const timerRef = useRef<number | undefined>(undefined);
  const pathRef = useRef<HTMLSpanElement>(null);

  useEffect(
    () => () => {
      window.clearTimeout(timerRef.current);
    },
    [],
  );

  if (!viewerIsOwner) return null;

  const displayPath = primaryPath?.trim() || dir?.trim();
  const safeFiles = Array.isArray(files) ? files : [];
  if (safeFiles.length === 0 && !displayPath) return null;

  const roleTotals = { mmproj: 0, other: 0, weights: 0 };
  for (const file of safeFiles) {
    const size =
      Number.isFinite(file.size_bytes) && file.size_bytes > 0
        ? file.size_bytes
        : 0;
    if (file.role === "weights") roleTotals.weights += size;
    else if (file.role === "mmproj") roleTotals.mmproj += size;
    else roleTotals.other += size;
  }

  const barSegments: StorageFootprintSegmentInput[] = [];
  if (roleTotals.weights > 0) {
    barSegments.push({
      bytes: roleTotals.weights,
      id: "llm_weights",
      label: roleLabels.weights,
    });
  }
  if (roleTotals.mmproj > 0) {
    barSegments.push({
      bytes: roleTotals.mmproj,
      id: "mmproj",
      label: roleLabels.mmproj,
    });
  }
  if (roleTotals.other > 0) {
    barSegments.push({
      bytes: roleTotals.other,
      id: "other",
      label: roleLabels.other,
    });
  }

  const totalSize =
    diskBytes > 0
      ? diskBytes
      : roleTotals.weights + roleTotals.mmproj + roleTotals.other;

  function handleCopyPath() {
    if (!displayPath) return;
    window.clearTimeout(timerRef.current);
    void writeClipboardText(displayPath)
      .then(() => {
        setCopyState("copied");
      })
      .catch(() => {
        selectElementText(pathRef.current);
        setCopyState("failed");
      })
      .finally(() => {
        timerRef.current = window.setTimeout(() => setCopyState("idle"), 1_500);
      });
  }

  return (
    <div
      className={cn(
        "rounded-xl border border-border/70 bg-card/70 px-3.5 py-3",
        className,
      )}
      data-model-storage-breakdown=""
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className="inline-flex items-center gap-1.5 text-xs font-medium text-foreground">
          <Icon
            className="text-muted-foreground"
            icon={HardDriveIcon}
            size={13}
          />
          {headingLabel}
        </span>
        {totalSize > 0 ? (
          <span className="font-mono text-xs tabular-nums text-muted-foreground">
            {formatBytes(totalSize)}
          </span>
        ) : null}
      </div>

      {barSegments.length > 0 ? (
        <StorageFootprintBar
          ariaLabel={ariaLabel}
          className="mt-2.5"
          formatBytes={formatBytes}
          segments={barSegments}
          totalBytes={totalSize}
        />
      ) : null}

      {safeFiles.length > 0 ? (
        <ul className="mt-2.5 divide-y divide-border/50 text-xs">
          {safeFiles.map((file) => (
            <li
              className="flex flex-wrap items-center justify-between gap-2 py-1.5 first:pt-0 last:pb-0"
              key={file.path}
            >
              <span className="flex min-w-0 flex-1 items-center gap-1.5">
                <span className="shrink-0 rounded-sm bg-muted px-1.5 py-0.5 text-[10px] font-medium text-muted-foreground">
                  {file.role === "weights"
                    ? roleLabels.weights
                    : file.role === "mmproj"
                      ? roleLabels.mmproj
                      : roleLabels.other}
                </span>
                <span
                  className="min-w-0 truncate font-mono text-[11px] text-foreground/90"
                  title={file.path}
                >
                  {fileBasename(file.path)}
                </span>
                {file.shared ? (
                  <span className="town-badge town-badge-neutral shrink-0">
                    {sharedLabel}
                  </span>
                ) : null}
                {!file.present ? (
                  <span className="town-badge town-badge-warning shrink-0">
                    {missingLabel}
                  </span>
                ) : null}
              </span>
              <span className="shrink-0 font-mono text-[11px] tabular-nums text-muted-foreground">
                {formatBytes(file.size_bytes)}
              </span>
            </li>
          ))}
        </ul>
      ) : null}

      {displayPath ? (
        <div className="mt-2.5 flex min-w-0 items-center justify-between gap-2 border-t border-border/50 pt-2 text-[11px]">
          <span
            className="min-w-0 flex-1 truncate font-mono text-muted-foreground"
            ref={pathRef}
            title={displayPath}
          >
            {displayPath}
          </span>
          <div className="flex shrink-0 items-center gap-1.5">
            <Button
              aria-label={copyState === "copied" ? copiedLabel : copyPathLabel}
              className={
                copyState === "copied" ? "text-app-success" : undefined
              }
              onClick={handleCopyPath}
              size="compactIcon"
              title={copyState === "copied" ? copiedLabel : copyPathLabel}
              tone="ghost"
            >
              <Icon
                icon={copyState === "copied" ? Tick02Icon : Copy01Icon}
                size={13}
              />
            </Button>
            {copyState === "copied" ? (
              <span className="text-muted-foreground" role="status">
                {copiedLabel}
              </span>
            ) : copyState === "failed" ? (
              <span className="text-app-danger" role="alert">
                {copyFailedLabel}
              </span>
            ) : null}
          </div>
        </div>
      ) : null}
    </div>
  );
}
