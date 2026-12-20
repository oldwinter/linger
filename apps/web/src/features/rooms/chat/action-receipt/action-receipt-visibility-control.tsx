import { type KeyboardEvent, useId, useRef } from "react";

import type { Translate } from "@/i18n/language";
import { useT } from "@/i18n/use-translation";
import { cn } from "@/lib/cn";

import { actionReceiptMessages as m } from "./action-receipt.messages";
import { formatActionReceiptVisibilityLabel } from "./action-receipt-model";
import {
  ACTION_RECEIPT_VISIBILITIES,
  useActionReceiptVisibility,
  writeActionReceiptVisibility,
  type ActionReceiptVisibility,
} from "./action-receipt-preference";

function formatActionReceiptVisibilityHint(
  visibility: ActionReceiptVisibility,
  t: Translate,
): string {
  switch (visibility) {
    case "always":
      return t(m.visibilityAlwaysHint);
    case "egress_only":
      return t(m.visibilityEgressOnlyHint);
    case "hidden":
      return t(m.visibilityHiddenHint);
    default: {
      const _exhaustive: never = visibility;
      return _exhaustive;
    }
  }
}

function VisibilityRadioGroup({
  ariaLabel,
  ariaLabelledBy,
  compact,
  onChange,
  value,
}: {
  readonly ariaLabel?: string;
  readonly ariaLabelledBy?: string;
  readonly compact: boolean;
  readonly onChange: (next: ActionReceiptVisibility) => void;
  readonly value: ActionReceiptVisibility;
}) {
  const t = useT();
  const buttonRefs = useRef<Array<HTMLButtonElement | null>>([]);

  function handleKeyDown(
    event: KeyboardEvent<HTMLButtonElement>,
    index: number,
  ) {
    let nextIndex: number | null = null;
    if (event.key === "ArrowRight" || event.key === "ArrowDown") {
      nextIndex = (index + 1) % ACTION_RECEIPT_VISIBILITIES.length;
    } else if (event.key === "ArrowLeft" || event.key === "ArrowUp") {
      nextIndex =
        (index - 1 + ACTION_RECEIPT_VISIBILITIES.length) %
        ACTION_RECEIPT_VISIBILITIES.length;
    } else if (event.key === "Home") {
      nextIndex = 0;
    } else if (event.key === "End") {
      nextIndex = ACTION_RECEIPT_VISIBILITIES.length - 1;
    }
    if (nextIndex === null) return;
    event.preventDefault();
    const nextMode = ACTION_RECEIPT_VISIBILITIES[nextIndex];
    if (!nextMode) return;
    onChange(nextMode);
    buttonRefs.current[nextIndex]?.focus();
  }

  return (
    <div
      aria-label={ariaLabelledBy ? undefined : ariaLabel}
      aria-labelledby={ariaLabelledBy}
      className={cn(
        "rounded-lg bg-muted p-[3px]",
        compact
          ? "grid w-full grid-cols-3 gap-0.5"
          : "flex w-full items-center gap-0.5 sm:inline-flex sm:w-auto sm:shrink-0",
      )}
      role="radiogroup"
    >
      {ACTION_RECEIPT_VISIBILITIES.map((mode, index) => {
        const selected = value === mode;
        return (
          <button
            aria-checked={selected}
            className={cn(
              "inline-flex min-w-0 items-center justify-center whitespace-nowrap rounded-md font-medium transition-colors duration-150 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring motion-reduce:transition-none",
              compact
                ? "h-7 px-1.5 text-[11px]"
                : "h-7 flex-auto px-2.5 text-[11px] sm:flex-none sm:px-3 sm:text-xs",
              selected
                ? "bg-card text-foreground shadow-sm"
                : "text-muted-foreground hover:text-foreground",
            )}
            data-visibility-option={mode}
            key={mode}
            onClick={() => onChange(mode)}
            onKeyDown={(event) => handleKeyDown(event, index)}
            ref={(node) => {
              buttonRefs.current[index] = node;
            }}
            role="radio"
            tabIndex={selected ? 0 : -1}
            type="button"
          >
            <span className="truncate">
              {formatActionReceiptVisibilityLabel(mode, t, compact)}
            </span>
          </button>
        );
      })}
    </div>
  );
}

/**
 * Compact 3-way preference control for tail-of-message Action Receipts
 * rendered inside the Composer Network Activity popover.
 */
export function ComposerActionReceiptVisibility() {
  const t = useT();
  const headingId = useId();
  const visibility = useActionReceiptVisibility();

  const handleSelect = (next: ActionReceiptVisibility) => {
    if (next !== visibility) {
      writeActionReceiptVisibility(next);
    }
  };

  return (
    <div
      className="space-y-2 border-t border-border/70 pt-3"
      data-testid="composer-action-receipt-visibility"
    >
      <div className="flex items-center justify-between gap-2">
        <span className="font-medium text-foreground" id={headingId}>
          {t(m.visibilityTitle)}
        </span>
      </div>
      <VisibilityRadioGroup
        ariaLabelledBy={headingId}
        compact={true}
        onChange={handleSelect}
        value={visibility}
      />
      <p className="text-[11px] leading-4 text-muted-foreground">
        {formatActionReceiptVisibilityHint(visibility, t)}
      </p>
    </div>
  );
}

/**
 * Settings section for tail-of-message Action Receipts rendered inside
 * Settings -> System -> Network activity.
 */
export function NetworkActionReceiptSettings() {
  const t = useT();
  const headingId = useId();
  const visibility = useActionReceiptVisibility();

  const handleSelect = (next: ActionReceiptVisibility) => {
    if (next !== visibility) {
      writeActionReceiptVisibility(next);
    }
  };

  return (
    <section
      aria-labelledby={headingId}
      className="rounded-xl border border-border bg-card p-4"
      data-testid="network-action-receipt-settings"
      id="action-receipts"
    >
      <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between sm:gap-4">
        <div className="min-w-0">
          <h2 className="text-sm font-medium text-foreground" id={headingId}>
            {t(m.visibilityTitle)}
          </h2>
          <p className="mt-0.5 text-xs leading-5 text-muted-foreground">
            {t(m.visibilityDescription)}
          </p>
        </div>
        <VisibilityRadioGroup
          ariaLabel={t(m.visibilityTitle)}
          compact={false}
          onChange={handleSelect}
          value={visibility}
        />
      </div>
    </section>
  );
}
