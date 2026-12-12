import {
  Brain01Icon,
  CodeIcon,
  EyeIcon,
  Globe02Icon,
  Wrench01Icon,
} from "@hugeicons/core-free-icons";

import { Icon, type IconSvgElement } from "@/components/ui/icon";
import { cn } from "@/lib/cn";

export const CAPABILITY_SLOTS = [
  "vision",
  "tool_use",
  "reasoning",
  "coding",
  "multilingual",
] as const;

export type CapabilitySlotId = (typeof CAPABILITY_SLOTS)[number];

export interface CapabilityLabels {
  readonly coding: string;
  readonly multilingual: string;
  readonly reasoning: string;
  readonly tool_use: string;
  readonly vision: string;
}

const DEFAULT_LABELS: CapabilityLabels = {
  coding: "Coding",
  multilingual: "Multilingual",
  reasoning: "Reasoning",
  tool_use: "Tools",
  vision: "Vision",
};

const SLOT_ICONS: Record<CapabilitySlotId, IconSvgElement> = {
  coding: CodeIcon,
  multilingual: Globe02Icon,
  reasoning: Brain01Icon,
  tool_use: Wrench01Icon,
  vision: EyeIcon,
};

export interface CapabilityMatrixProps {
  readonly ariaLabel?: string;
  readonly capabilities?: readonly string[];
  readonly className?: string;
  /** Icon-only compact mode for model rows; full icon+label mode for expanded anatomy. */
  readonly compact?: boolean;
  readonly labels?: Partial<CapabilityLabels>;
  /** Honors top-level `model.vision` boolean even when absent from `capabilities[]`. */
  readonly vision?: boolean;
}

/**
 * Fixed 5-slot monochrome capability strip (`Vision`, `Tools`, `Reasoning`,
 * `Coding`, `Multilingual`). Active slots render in crisp primary ink; absent
 * slots stay quietly muted so rows scan cleanly without rainbow pill-soup.
 */
export function CapabilityMatrix({
  ariaLabel,
  capabilities,
  className,
  compact = false,
  labels,
  vision = false,
}: CapabilityMatrixProps) {
  const activeSet = new Set<string>(capabilities ?? []);
  if (vision) activeSet.add("vision");

  const resolvedLabels: CapabilityLabels = {
    ...DEFAULT_LABELS,
    ...labels,
  };

  return (
    <div
      aria-label={ariaLabel}
      className={cn(
        "inline-flex flex-wrap items-center",
        compact ? "gap-1" : "gap-1.5",
        className,
      )}
      data-capability-matrix={compact ? "compact" : "full"}
      role={ariaLabel ? "group" : undefined}
    >
      {CAPABILITY_SLOTS.map((slot) => {
        const active = activeSet.has(slot);
        const label = resolvedLabels[slot];
        return (
          <span
            aria-label={compact ? label : undefined}
            className={cn(
              "inline-flex items-center border transition-colors",
              compact
                ? "size-5 justify-center rounded-sm"
                : "gap-1 rounded-md px-2 py-0.5 text-[11px]",
              active
                ? "border-border bg-muted/70 font-medium text-foreground"
                : "border-border/35 bg-transparent text-muted-foreground/35",
            )}
            data-capability-active={active ? "true" : "false"}
            data-capability-slot={slot}
            key={slot}
            title={label}
          >
            <Icon icon={SLOT_ICONS[slot]} size={compact ? 12 : 13} />
            {compact ? null : <span>{label}</span>}
          </span>
        );
      })}
    </div>
  );
}
