import { formatCompactTokens } from "@/components/ui/telemetry-viz";
import { CalmStatusDot } from "@/features/rooms/calm-status-lingerx/calm-status-dot";
import type { CalmStatusTone } from "@/features/rooms/calm-status-lingerx/calm-status-model";
import { useT } from "@/i18n/use-translation";

import type { Slot, State } from "./plan";
import { m } from "./tower.messages";

export interface TowerAgentScreenPreviewProps {
  readonly actor: Slot;
  readonly activityLabel?: string;
  readonly contextOccupancyPct?: number;
  readonly contextWindow?: number;
  readonly decisionTitle?: string;
  readonly roomTitle?: string;
  readonly simple: boolean;
  readonly onCanvasRef: (canvas: HTMLCanvasElement | null) => void;
}

function stateToCalmTone(state: State): CalmStatusTone {
  switch (state) {
    case "working":
    case "look_around":
    case "conference":
      return "running";
    case "needs_you":
      return "attention";
    case "error":
      return "error";
    case "done":
      return "success";
    case "waiting_quota":
      return "queued";
    case "idle":
    default:
      return "idle";
  }
}

/**
 * Live 256x144 workstation monitor window for the 3D Agent Card, paired with
 * a single restrained real-telemetry metadata footer (structured state dot +
 * live activity / approval summary + compact token readout). Respects Everyday
 * mode by omitting raw activity prose and token metrics when `simple` is true.
 */
export function TowerAgentScreenPreview({
  actor,
  activityLabel,
  contextOccupancyPct,
  contextWindow,
  decisionTitle,
  onCanvasRef,
  roomTitle,
  simple,
}: TowerAgentScreenPreviewProps) {
  const t = useT();
  const fallbackLabel = roomTitle?.trim() || t(m.peek);
  const primaryText = simple
    ? fallbackLabel
    : decisionTitle?.trim() || activityLabel?.trim() || fallbackLabel;
  const metricText = simple
    ? null
    : typeof contextOccupancyPct === "number" &&
        Number.isFinite(contextOccupancyPct) &&
        contextOccupancyPct >= 0
      ? `${Math.round(contextOccupancyPct)}% ctx`
      : typeof contextWindow === "number" &&
          Number.isFinite(contextWindow) &&
          contextWindow > 0
        ? `${formatCompactTokens(contextWindow)} tok`
        : null;
  const rightLabel =
    metricText ??
    (!simple && roomTitle && primaryText !== roomTitle ? roomTitle : null);

  return (
    <div
      className="hidden overflow-hidden rounded-xl border border-border bg-app-surface-soft shadow-xs sm:block"
      data-state={actor.state}
      data-testid="tower-agent-screen-preview"
    >
      <canvas
        aria-label={t(m.peek)}
        className="block w-full"
        height={144}
        ref={onCanvasRef}
        width={256}
      />
      <div
        className="flex items-center justify-between gap-2 border-t border-border bg-app-surface/90 px-2.5 py-1.5 text-2xs"
        data-testid="tower-agent-screen-meta"
      >
        <span className="flex min-w-0 flex-1 items-center gap-1.5 text-app-ink">
          <CalmStatusDot size="xs" tone={stateToCalmTone(actor.state)} />
          <span className="truncate font-medium" title={primaryText}>
            {primaryText}
          </span>
        </span>
        {rightLabel ? (
          <span className="shrink-0 truncate font-mono text-app-muted tabular-nums">
            {rightLabel}
          </span>
        ) : null}
      </div>
    </div>
  );
}
