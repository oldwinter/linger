import LockIcon from "@hugeicons/core-free-icons/LockIcon";
import Shield01Icon from "@hugeicons/core-free-icons/Shield01Icon";
import { lazy, Suspense, useEffect, useId, useRef, useState } from "react";

import { Icon } from "@/components/ui/icon";
import { useT } from "@/i18n/use-translation";
import { cn } from "@/lib/cn";

import { useAirgap } from "./airgap-context";
import { airgapCapsuleMessages as m } from "./airgap-capsule.messages";

const LazyAirgapPopover = lazy(() => import("./airgap-popover"));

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
  const popoverId = useId();

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (event: MouseEvent) => {
      if (rootRef.current && !rootRef.current.contains(event.target as Node)) {
        setOpen(false);
      }
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        setOpen(false);
      }
    };
    window.addEventListener("mousedown", onPointerDown);
    window.addEventListener("keydown", onKeyDown);
    return () => {
      window.removeEventListener("mousedown", onPointerDown);
      window.removeEventListener("keydown", onKeyDown);
    };
  }, [open]);

  if (!airgap.available) return null;

  const capsuleText = airgap.enabled
    ? airgap.blockedCount > 0
      ? t(m.capsuleLockedBlocked, { count: airgap.blockedCount })
      : t(m.capsuleLocked)
    : t(m.capsuleUnlocked);

  return (
    <div
      className={cn("relative inline-flex shrink-0 items-center", className)}
      ref={rootRef}
    >
      <button
        aria-controls={popoverId}
        aria-expanded={open}
        aria-label={t(m.capsuleAriaLabel)}
        className={cn(
          "inline-flex h-7 items-center gap-1.5 rounded-full border px-2.5 text-xs font-medium transition-colors duration-150 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring motion-reduce:transition-none",
          airgap.enabled
            ? airgap.hasUnreachableProcess
              ? "border-[var(--app-status-warning-border)] bg-[var(--app-status-warning-surface)] text-[var(--app-status-warning-text)] hover:opacity-95"
              : "border-[var(--app-status-success-border)] bg-[var(--app-status-success-surface)] text-[var(--app-status-success-text)] hover:opacity-95"
            : "border-border/80 bg-app-surface text-muted-foreground hover:bg-app-hover hover:text-foreground",
        )}
        data-airgap-active={airgap.enabled ? "true" : "false"}
        data-airgap-org-locked={airgap.orgPolicyLocked ? "true" : "false"}
        data-testid="airgap-capsule-trigger"
        onClick={() => setOpen((prev) => !prev)}
        type="button"
      >
        <Icon icon={airgap.enabled ? LockIcon : Shield01Icon} size={13} />
        {compact && !airgap.enabled ? null : (
          <span className="max-w-44 truncate tabular-nums">{capsuleText}</span>
        )}
      </button>

      {open ? (
        <Suspense fallback={null}>
          <LazyAirgapPopover
            onClose={() => setOpen(false)}
            popoverId={popoverId}
            tenantId={tenantId}
          />
        </Suspense>
      ) : null}
    </div>
  );
}

export default AirgapCapsule;
