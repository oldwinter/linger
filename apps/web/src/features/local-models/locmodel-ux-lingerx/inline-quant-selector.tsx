import { ArrowDown01Icon } from "@hugeicons/core-free-icons";
import type { MouseEvent } from "react";

import { Icon } from "@/components/ui/icon";
import { useT } from "@/i18n/use-translation";
import { cn } from "@/lib/cn";

import { formatGigabytes, type ModelEntry } from "../local-models-rules";
import { localModelsUxMessages as ux } from "./local-models-ux.messages";

function stopPropagation(event: MouseEvent) {
  event.stopPropagation();
}

/**
 * Compact inline quantization picker rendered in the model row action bar ONLY
 * when a model group offers multiple quantization variants. Single-variant
 * models render nothing to stay clean and uncluttered.
 */
export function InlineQuantSelector({
  disabled = false,
  modelName,
  onSelectVariant,
  selectedId,
  variants,
}: {
  readonly disabled?: boolean;
  readonly modelName: string;
  readonly onSelectVariant?: (modelId: string) => void;
  readonly selectedId: string;
  readonly variants?: readonly ModelEntry[];
}) {
  const t = useT();
  if (!variants || variants.length <= 1 || !onSelectVariant) return null;

  return (
    <div className="relative inline-flex shrink-0 items-center">
      <select
        aria-label={t(ux.inlineQuantAria, { name: modelName })}
        className={cn(
          "h-7 max-w-[min(16rem,calc(100vw-10rem))] appearance-none truncate rounded-lg border border-border/80 bg-muted/40 pl-2 pr-6 font-mono text-[11px] font-medium tabular-nums text-foreground transition-colors duration-150",
          "hover:border-border-hover hover:bg-muted/70 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:cursor-not-allowed disabled:opacity-55 motion-reduce:transition-none",
        )}
        data-inline-quant-select=""
        disabled={disabled}
        onChange={(event) => onSelectVariant(event.target.value)}
        onClick={stopPropagation}
        onMouseDown={stopPropagation}
        value={selectedId}
      >
        {variants.map((variant) => {
          const vm = variant.model;
          const size = formatGigabytes(vm.download_bytes, t);
          const isRec =
            variant.recommendation === "recommended" ||
            Boolean(vm.best_for_tier) ||
            Boolean(vm.best_for_host) ||
            vm.recommended;
          const stateSuffix =
            variant.status === "loaded"
              ? ` · ${t(ux.inlineQuantLoadedTag)}`
              : variant.status === "idle"
                ? ` · ${t(ux.inlineQuantInstalledTag)}`
                : "";
          const recSuffix = isRec
            ? ` · ★ ${t(ux.inlineQuantRecommendedTag)}`
            : "";
          return (
            <option key={vm.id} value={vm.id}>
              {`${vm.quant} · ${size}${recSuffix}${stateSuffix}`}
            </option>
          );
        })}
      </select>
      <Icon
        aria-hidden
        className="pointer-events-none absolute right-1.5 text-muted-foreground"
        icon={ArrowDown01Icon}
        size={12}
      />
    </div>
  );
}
