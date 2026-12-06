import { cn } from "@/lib/cn";

export interface AmbientToggleSwitchProps {
  readonly checked: boolean;
  readonly disabled?: boolean;
  readonly label: string;
  readonly onCheckedChange: (checked: boolean) => void;
}

/**
 * Accessible toggle switch that keeps a crisp 36x20px pill track inside a
 * generous touch target (44x40px on mobile, 44x36px on desktop).
 */
export function AmbientToggleSwitch({
  checked,
  disabled = false,
  label,
  onCheckedChange,
}: AmbientToggleSwitchProps) {
  return (
    <button
      aria-checked={checked}
      aria-label={label}
      className="group relative inline-flex h-10 min-w-11 shrink-0 cursor-pointer items-center justify-center rounded-full focus-visible:outline-none disabled:cursor-not-allowed disabled:opacity-50 md:h-9 md:min-w-11"
      disabled={disabled}
      onClick={() => onCheckedChange(!checked)}
      role="switch"
      type="button"
    >
      <span
        aria-hidden="true"
        className={cn(
          "relative inline-flex h-5 w-9 items-center rounded-full border transition-colors duration-150 group-focus-visible:ring-2 group-focus-visible:ring-ring group-focus-visible:ring-offset-2 group-focus-visible:ring-offset-card motion-reduce:transition-none",
          checked
            ? "border-transparent bg-primary"
            : "border-border-hover bg-muted group-hover:border-foreground/25",
        )}
      >
        <span
          className={cn(
            "inline-block size-3.5 rounded-full shadow-sm transition-transform duration-150 motion-reduce:transition-none",
            checked
              ? "translate-x-4 bg-primary-foreground"
              : "translate-x-0.5 bg-foreground/75",
          )}
        />
      </span>
    </button>
  );
}
