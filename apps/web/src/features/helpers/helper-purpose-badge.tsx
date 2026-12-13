import {
  Archive02Icon,
  ArrowDown01Icon,
  BookOpen01Icon,
  Clock01Icon,
  Target02Icon,
} from "@hugeicons/core-free-icons";

import { Icon, type IconSvgElement } from "@/components/ui/icon";
import type { Message } from "@/i18n/messages";
import { useT } from "@/i18n/use-translation";
import { cn } from "@/lib/cn";

import type { HelperPurpose } from "./helper-model";
import { helpersMessages as m } from "./helpers.messages";

export interface HelperPurposePresentation {
  readonly icon: IconSvgElement;
  readonly label: Message<string>;
  readonly description: Message<string>;
  readonly followUpLabel: Message<string>;
  readonly followUpPlaceholder: Message<string>;
  readonly tileClassName: string;
  readonly pillClassName: string;
}

export const HELPER_PURPOSE_META: Record<
  HelperPurpose,
  HelperPurposePresentation
> = {
  goal: {
    icon: Target02Icon,
    label: m.purposeGoal,
    description: m.purposeGoalDesc,
    followUpLabel: m.followUpGoalLabel,
    followUpPlaceholder: m.followUpGoalPlaceholder,
    tileClassName: "bg-sun-500/15 text-sun-700",
    pillClassName: "bg-sun-500/12 text-sun-700",
  },
  ongoing: {
    icon: Clock01Icon,
    label: m.purposeOngoing,
    description: m.purposeOngoingDesc,
    followUpLabel: m.followUpOngoingLabel,
    followUpPlaceholder: m.followUpOngoingPlaceholder,
    tileClassName: "bg-lake-500/15 text-lake-700",
    pillClassName: "bg-lake-500/12 text-lake-700",
  },
  reference: {
    icon: BookOpen01Icon,
    label: m.purposeReference,
    description: m.purposeReferenceDesc,
    followUpLabel: m.followUpReferenceLabel,
    followUpPlaceholder: m.followUpReferencePlaceholder,
    tileClassName: "bg-lavender-500/15 text-lavender-700",
    pillClassName: "bg-lavender-500/12 text-lavender-700",
  },
};

export function HelperPurposeIconTile({
  archived = false,
  className,
  purpose,
  size = "md",
}: {
  readonly archived?: boolean;
  readonly className?: string;
  readonly purpose?: HelperPurpose;
  readonly size?: "sm" | "md" | "lg";
}) {
  const icon = archived
    ? Archive02Icon
    : purpose
      ? HELPER_PURPOSE_META[purpose].icon
      : Target02Icon;
  const tone = archived
    ? "bg-muted text-muted-foreground"
    : purpose
      ? HELPER_PURPOSE_META[purpose].tileClassName
      : "bg-muted text-muted-foreground";
  const box =
    size === "sm"
      ? "size-6 rounded-md"
      : size === "lg"
        ? "size-9 rounded-xl"
        : "size-7 rounded-lg";
  const iconSize = size === "sm" ? 13 : size === "lg" ? 18 : 15;
  return (
    <span
      aria-hidden="true"
      className={cn(
        "inline-flex shrink-0 items-center justify-center",
        box,
        tone,
        className,
      )}
    >
      <Icon icon={icon} size={iconSize} />
    </span>
  );
}

/**
 * Quiet Raycast-style purpose pill rendered in helper headers, lists, and
 * search hits. Clickable when `onClick` is supplied to open Edit Helper.
 */
export function HelperPurposeBadge({
  archived = false,
  className,
  helperName,
  interactive = false,
  onClick,
  purpose,
}: {
  readonly archived?: boolean;
  readonly className?: string;
  readonly helperName?: string;
  readonly interactive?: boolean;
  readonly onClick?: () => void;
  readonly purpose?: HelperPurpose;
}) {
  const t = useT();
  if (!archived && !purpose) return null;

  const icon = archived ? Archive02Icon : HELPER_PURPOSE_META[purpose!].icon;
  const label = archived
    ? t(m.archivedReadOnlyBadge)
    : t(HELPER_PURPOSE_META[purpose!].label);
  const pillClass = archived
    ? "bg-muted text-muted-foreground"
    : HELPER_PURPOSE_META[purpose!].pillClassName;

  if (interactive && onClick && !archived) {
    return (
      <button
        aria-label={
          helperName ? t(m.editPurposeAria, { name: helperName }) : label
        }
        className={cn(
          "inline-flex h-6 shrink-0 items-center gap-1 rounded-full px-2 text-2xs font-medium transition-colors duration-150 hover:brightness-95 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
          pillClass,
          className,
        )}
        data-desktop-no-drag=""
        data-testid="helper-purpose-badge"
        onClick={onClick}
        title={helperName ? t(m.editPurposeAria, { name: helperName }) : label}
        type="button"
      >
        <Icon icon={icon} size={12} />
        <span className="truncate">{label}</span>
        <Icon className="opacity-70" icon={ArrowDown01Icon} size={11} />
      </button>
    );
  }

  return (
    <span
      className={cn(
        "inline-flex h-5 shrink-0 items-center gap-1 rounded-full px-2 text-2xs font-medium",
        pillClass,
        className,
      )}
      data-testid="helper-purpose-badge"
    >
      <Icon icon={icon} size={11} />
      <span className="truncate">{label}</span>
    </span>
  );
}
