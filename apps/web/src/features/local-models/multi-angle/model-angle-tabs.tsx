import { useT } from "@/i18n/use-translation";
import { cn } from "@/lib/cn";

import { localModelsMultiAngleMessages as m } from "./multi-angle.messages";

export type LocalModelAngle =
  | "all"
  | "chat_vision"
  | "asr"
  | "tts"
  | "retrieval"
  | "ocr"
  | "media"
  | "custom";

export type LocalModelAngleCounts = Record<LocalModelAngle, number | null>;

const ANGLE_ORDER: readonly LocalModelAngle[] = [
  "all",
  "chat_vision",
  "asr",
  "tts",
  "retrieval",
  "ocr",
  "media",
  "custom",
];

function angleLabel(
  angle: LocalModelAngle,
  t: ReturnType<typeof useT>,
): string {
  switch (angle) {
    case "all":
      return t(m.angleAll);
    case "chat_vision":
      return t(m.angleChatVision);
    case "asr":
      return t(m.angleAsr);
    case "tts":
      return t(m.angleTts);
    case "retrieval":
      return t(m.angleRetrieval);
    case "ocr":
      return t(m.angleOcr);
    case "media":
      return t(m.angleMedia);
    case "custom":
      return t(m.angleCustom);
  }
}

export interface ModelAngleTabsProps {
  readonly activeAngle: LocalModelAngle;
  readonly counts: LocalModelAngleCounts;
  readonly onSelectAngle: (angle: LocalModelAngle) => void;
}

export function ModelAngleTabs({
  activeAngle,
  counts,
  onSelectAngle,
}: ModelAngleTabsProps) {
  const t = useT();

  return (
    <div
      aria-label={t(m.angleTabsAria)}
      className="flex flex-wrap items-center gap-1 rounded-xl border border-border bg-muted/40 p-1"
      data-model-angle-tabs=""
      role="group"
    >
      {ANGLE_ORDER.map((angle) => {
        const selected = activeAngle === angle;
        const count = counts[angle];
        return (
          <button
            aria-pressed={selected}
            className={cn(
              "inline-flex items-center gap-1 rounded-lg px-2 py-1 text-[11px] font-medium transition-colors duration-150 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring motion-reduce:transition-none",
              selected
                ? "border border-border/80 bg-card text-foreground shadow-xs"
                : "border border-transparent text-muted-foreground hover:bg-background/60 hover:text-foreground",
            )}
            data-angle-tab={angle}
            key={angle}
            onClick={() => onSelectAngle(angle)}
            type="button"
          >
            <span>{angleLabel(angle, t)}</span>
            {typeof count === "number" ? (
              <span
                className={cn(
                  "rounded px-1 py-0.5 text-[10px] tabular-nums leading-none",
                  selected
                    ? "bg-muted text-foreground"
                    : "bg-background/70 text-muted-foreground",
                )}
              >
                {count}
              </span>
            ) : null}
          </button>
        );
      })}
    </div>
  );
}
