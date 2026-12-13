import { Cancel01Icon, Search01Icon } from "@hugeicons/core-free-icons";
import type { KeyboardEventHandler, ReactNode, RefObject } from "react";

import { Icon } from "@/components/ui/icon";
import { cn } from "@/lib/cn";

export { DrawerRoomAvatar as RoutineRoomAvatar } from "@/features/rooms/action-center/action-center-room-avatar";
export { routinesMessages } from "@/features/rooms/task-sidebar/routines.messages";

export function RoutineMonoChip({
  as = "code",
  children,
}: {
  readonly as?: "code" | "span";
  readonly children: ReactNode;
}) {
  const Component = as;
  return (
    <Component className="max-w-full rounded border border-border bg-card px-1.5 py-0.5 font-mono text-[11px] text-foreground [overflow-wrap:anywhere]">
      {children}
    </Component>
  );
}

export function RoutineSearchField({
  ariaLabel,
  clearLabel,
  containerClassName,
  dataTestId,
  inputRef,
  onChange,
  onKeyDown,
  placeholder,
  role,
  shortcutHint,
  value,
}: {
  readonly ariaLabel: string;
  readonly clearLabel: string;
  readonly containerClassName?: string;
  readonly dataTestId?: string;
  readonly inputRef?: RefObject<HTMLInputElement | null>;
  readonly onChange: (value: string) => void;
  readonly onKeyDown?: KeyboardEventHandler<HTMLInputElement>;
  readonly placeholder: string;
  readonly role?: "searchbox";
  readonly shortcutHint?: string;
  readonly value: string;
}) {
  return (
    <label
      className={cn(
        "flex h-9 min-w-0 cursor-text items-center gap-2 rounded-lg border border-border px-3 text-muted-foreground transition-colors hover:border-border-hover focus-within:border-foreground focus-within:ring-2 focus-within:ring-ring/40",
        containerClassName,
      )}
    >
      <Icon icon={Search01Icon} size={14} />
      <input
        aria-label={ariaLabel}
        className="w-full min-w-0 flex-1 bg-transparent text-xs leading-5 text-foreground outline-none placeholder:text-app-placeholder"
        data-testid={dataTestId}
        onChange={(event) => onChange(event.target.value)}
        onKeyDown={onKeyDown}
        placeholder={placeholder}
        ref={inputRef}
        role={role}
        type="text"
        value={value}
      />
      {value ? (
        <button
          aria-label={clearLabel}
          className="inline-flex size-5 items-center justify-center rounded text-muted-foreground transition-colors hover:bg-accent hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          onClick={() => onChange("")}
          type="button"
        >
          <Icon icon={Cancel01Icon} size={12} />
        </button>
      ) : shortcutHint ? (
        <kbd
          aria-hidden="true"
          className="hidden rounded border border-border bg-card px-1.5 py-0.5 font-mono text-[10px] leading-none text-muted-foreground sm:inline-block"
        >
          {shortcutHint}
        </kbd>
      ) : null}
    </label>
  );
}
