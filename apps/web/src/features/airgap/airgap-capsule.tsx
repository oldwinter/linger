import LockIcon from "@hugeicons/core-free-icons/LockIcon";
import Shield01Icon from "@hugeicons/core-free-icons/Shield01Icon";
import { useCallback, useEffect, useId, useRef, useState } from "react";

import { Icon } from "@/components/ui/icon";
import { useT } from "@/i18n/use-translation";
import { cn } from "@/lib/cn";

import { useAirgap } from "./airgap-context";
import { airgapCapsuleMessages as m } from "./airgap-capsule.messages";
import AirgapPopover from "./airgap-popover";

export function AirgapCapsule({
  className,
  compact = false,
  defaultOpen = false,
  tenantId,
}: {
  readonly className?: string;
  readonly compact?: boolean;
  /** Allows visual stories/tests to open the popover deterministically. */
  readonly defaultOpen?: boolean;
  readonly tenantId: string;
}) {
  const t = useT();
  const airgap = useAirgap();
  const [open, setOpen] = useState(defaultOpen);
  const rootRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const popoverRef = useRef<HTMLDivElement>(null);
  const popoverId = useId();

  const closePopover = useCallback(() => {
    setOpen(false);
  }, []);

  useEffect(() => {
    if (!open) return;
    const isInside = (target: EventTarget | null) => {
      if (!(target instanceof Node)) return false;
      return Boolean(
        rootRef.current?.contains(target) ||
        popoverRef.current?.contains(target),
      );
    };
    const onOutsidePointer = (event: Event) => {
      if (!isInside(event.target)) {
        setOpen(false);
      }
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        setOpen(false);
        triggerRef.current?.focus();
      }
    };
    document.addEventListener("pointerdown", onOutsidePointer, true);
    document.addEventListener("mousedown", onOutsidePointer, true);
    window.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("pointerdown", onOutsidePointer, true);
      document.removeEventListener("mousedown", onOutsidePointer, true);
      window.removeEventListener("keydown", onKeyDown);
    };
  }, [open]);

  // Calm zero-DOM-footprint contract (matching ResourceHealthCapsule):
  // when Air-Gapped Mode is off and no transition, error, popover, unreachable
  // warning, or organization lock is active, render nothing so the topbar and
  // mobile header stay uncluttered.
  if (
    !airgap.available ||
    (!airgap.enabled &&
      !open &&
      !airgap.busy &&
      !airgap.error &&
      !airgap.hasUnreachableProcess &&
      !airgap.orgPolicyLocked)
  ) {
    return null;
  }

  const capsuleText = airgap.enabled
    ? airgap.blockedCount > 0
      ? t(m.capsuleLockedBlocked, { count: airgap.blockedCount })
      : t(m.capsuleLocked)
    : t(m.capsuleUnlocked);

  return (
    <div
      className={cn("relative inline-flex shrink-0 items-center", className)}
      data-desktop-no-drag=""
      ref={rootRef}
    >
      <button
        aria-controls={popoverId}
        aria-expanded={open}
        aria-haspopup="dialog"
        aria-label={t(m.capsuleAriaLabel)}
        className={cn(
          "inline-flex h-7 cursor-pointer items-center gap-1.5 rounded-full border px-2.5 text-xs font-medium transition-colors duration-150 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring motion-reduce:transition-none",
          airgap.enabled
            ? airgap.hasUnreachableProcess
              ? "border-[var(--app-status-warning-border)] bg-[var(--app-status-warning-surface)] text-[var(--app-status-warning-text)] hover:opacity-95"
              : "border-[var(--app-status-success-border)] bg-[var(--app-status-success-surface)] text-[var(--app-status-success-text)] hover:opacity-95"
            : "border-border/80 bg-app-surface text-muted-foreground hover:bg-app-hover hover:text-foreground",
        )}
        data-airgap-active={airgap.enabled ? "true" : "false"}
        data-airgap-org-locked={airgap.orgPolicyLocked ? "true" : "false"}
        data-desktop-no-drag=""
        data-testid="airgap-capsule-trigger"
        onClick={() => setOpen((prev) => !prev)}
        ref={triggerRef}
        type="button"
      >
        <Icon icon={airgap.enabled ? LockIcon : Shield01Icon} size={13} />
        {compact && !airgap.enabled ? null : (
          <span className="max-w-44 truncate tabular-nums">{capsuleText}</span>
        )}
      </button>

      {open ? (
        <AirgapPopover
          anchorRef={triggerRef}
          onClose={closePopover}
          popoverId={popoverId}
          popoverRef={popoverRef}
          tenantId={tenantId}
        />
      ) : null}
    </div>
  );
}

export default AirgapCapsule;
