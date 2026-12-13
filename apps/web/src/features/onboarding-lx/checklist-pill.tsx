import { SparklesIcon } from "@hugeicons/core-free-icons";

import { Icon } from "@/components/ui/icon";
import { useT } from "@/i18n/use-translation";
import { cn } from "@/lib/cn";

import { useOptionalOnboardingLx } from "./bridge";
import { onboardingLxEntryMessages as m } from "./onboarding-lx-entry.messages";

/** Compact, anxiety-free topbar pill in Simple Mode (no red dots). */
export function OnboardingLxChecklistPill() {
  const onboarding = useOptionalOnboardingLx();
  const t = useT();
  if (!onboarding) return null;
  if (
    onboarding.state.checklistDismissed ||
    onboarding.completedCount >= onboarding.totalCount
  ) {
    return null;
  }
  return (
    <button
      aria-expanded={onboarding.checklistOpen}
      aria-haspopup="dialog"
      className={cn(
        "inline-flex h-7 shrink-0 items-center gap-1.5 rounded-full border border-border bg-card px-2.5 text-xs font-medium text-foreground transition-colors hover:bg-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
        onboarding.checklistOpen &&
          "bg-app-status-success-surface text-app-success",
      )}
      data-desktop-no-drag=""
      data-testid="onboarding-lx-checklist-pill"
      onClick={() => onboarding.setChecklistOpen(!onboarding.checklistOpen)}
      type="button"
    >
      <Icon
        className="shrink-0 text-app-success"
        icon={SparklesIcon}
        size={13}
      />
      <span className="whitespace-nowrap">
        {t(m.checklistPill, {
          done: onboarding.completedCount,
          total: onboarding.totalCount,
        })}
      </span>
    </button>
  );
}
