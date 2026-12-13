import {
  AiChipIcon,
  ArrowDown01Icon,
  ArrowLeft02Icon,
  ArrowUp01Icon,
  KeyboardIcon,
  SmartPhone01Icon,
  SparklesIcon,
  UserIcon,
} from "@hugeicons/core-free-icons";
import { NavLink, useNavigate } from "react-router";

import { Icon } from "@/components/ui/icon";
import { roomChatPath } from "@/features/rooms/room-routes";
import { useT } from "@/i18n/use-translation";
import { cn } from "@/lib/cn";

import { useOptionalOnboardingLx } from "./bridge";
import { useWorkspaceMode } from "./context";
import { onboardingLxMessages as m } from "./onboarding-lx.messages";

export const SIMPLE_ESSENTIAL_SETTINGS_SEGMENTS = new Set([
  "models",
  "shortcuts",
  "phones",
  "general",
]);

/** Sticky return bar shown at the top of Settings when entered from Simple Mode. */
export function SimpleSettingsReturnBar({
  tenantId,
}: {
  readonly tenantId: string | undefined;
}) {
  const mode = useWorkspaceMode();
  const onboarding = useOptionalOnboardingLx();
  const navigate = useNavigate();
  const t = useT();
  if (!mode?.simple || !tenantId) return null;

  const returnToChat = () => {
    const firstRoom = mode.rooms.find(
      (room) => !room.archived_at && room.kind !== "thread",
    );
    if (firstRoom) {
      void navigate(roomChatPath(tenantId, firstRoom.id));
    } else {
      void navigate(`/t/${encodeURIComponent(tenantId)}/rooms`);
    }
  };

  return (
    <div
      className="sticky top-0 z-20 flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-border bg-app-surface px-4 py-2"
      data-testid="simple-settings-return-bar"
    >
      <button
        className="inline-flex items-center gap-1.5 rounded-lg px-2 py-1 text-xs font-medium text-foreground transition-colors hover:bg-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
        data-testid="simple-settings-back-btn"
        onClick={returnToChat}
        type="button"
      >
        <Icon icon={ArrowLeft02Icon} size={14} />
        <span>{t(m.settingsBackToSimple)}</span>
      </button>
      {onboarding ? (
        <div className="flex items-center gap-1.5">
          <button
            className="inline-flex items-center gap-1.5 rounded-full border border-border bg-card px-2.5 py-1 text-xs font-medium text-foreground transition-colors hover:bg-accent"
            data-testid="simple-settings-quick-pair-phone"
            onClick={() => onboarding.openPhonePairing()}
            type="button"
          >
            <Icon
              className="text-app-success"
              icon={SmartPhone01Icon}
              size={13}
            />
            <span>{t(m.settingsQuickPairPhone)}</span>
          </button>
          <button
            className="inline-flex items-center gap-1.5 rounded-full border border-border bg-card px-2.5 py-1 text-xs font-medium text-foreground transition-colors hover:bg-accent"
            data-testid="simple-settings-open-guide"
            onClick={() => onboarding.openGuide({ mode: "revisit" })}
            type="button"
          >
            <Icon className="text-app-success" icon={SparklesIcon} size={13} />
            <span>{t(m.settingsEssentialGuide)}</span>
          </button>
        </div>
      ) : null}
    </div>
  );
}

/** 5-item simplified Settings navigation for Simple Mode with collapsible Expert toggle. */
export function SimpleSettingsEssentialsNav({
  phoneCount,
  expanded,
  onToggleExpanded,
}: {
  readonly phoneCount?: number;
  readonly expanded: boolean;
  readonly onToggleExpanded: () => void;
}) {
  const onboarding = useOptionalOnboardingLx();
  const t = useT();

  const linkClass = ({ isActive }: { isActive: boolean }) =>
    cn(
      "group flex shrink-0 items-center gap-2 whitespace-nowrap rounded-lg px-2.5 py-1.5 text-sm transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
      isActive
        ? "bg-accent font-medium text-accent-foreground"
        : "text-muted-foreground hover:bg-accent hover:text-foreground",
    );

  return (
    <div
      className="contents md:flex md:flex-col md:items-stretch md:gap-2"
      data-testid="simple-settings-essentials-nav"
    >
      <p className="hidden px-2 pb-1 text-[11px] font-medium text-muted-foreground md:block">
        {t(m.settingsEssentialsHeading)}
      </p>
      <NavLink className={linkClass} to="models">
        <Icon icon={AiChipIcon} size={14} />
        <span>{t(m.settingsEssentialModels)}</span>
      </NavLink>
      <NavLink className={linkClass} to="shortcuts">
        <Icon icon={KeyboardIcon} size={14} />
        <span>{t(m.settingsEssentialShortcuts)}</span>
      </NavLink>
      <NavLink className={linkClass} to="phones">
        <Icon icon={SmartPhone01Icon} size={14} />
        <span className="flex-1">{t(m.settingsEssentialPhones)}</span>
        {phoneCount !== undefined && phoneCount > 0 ? (
          <span className="rounded-full bg-muted px-1.5 py-0.5 text-[10px] font-medium tabular-nums text-muted-foreground">
            {phoneCount}
          </span>
        ) : null}
      </NavLink>
      <NavLink className={linkClass} to="general">
        <Icon icon={UserIcon} size={14} />
        <span>{t(m.settingsEssentialInterface)}</span>
      </NavLink>
      {onboarding ? (
        <button
          className="flex shrink-0 items-center gap-2 whitespace-nowrap rounded-lg px-2.5 py-1.5 text-left text-sm text-muted-foreground transition-colors hover:bg-accent hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          data-testid="simple-settings-nav-guide"
          onClick={() => onboarding.openGuide({ mode: "revisit" })}
          type="button"
        >
          <Icon className="text-app-success" icon={SparklesIcon} size={14} />
          <span className="flex-1">{t(m.settingsEssentialGuide)}</span>
          <span className="rounded-full bg-app-status-success-surface px-1.5 py-0.5 text-[10px] font-medium tabular-nums text-app-success">
            {onboarding.completedCount}/{onboarding.totalCount}
          </span>
        </button>
      ) : null}

      <div className="ml-1 border-l border-border pl-1.5 md:ml-0 md:flex md:flex-col md:border-t md:border-l-0 md:pt-2.5 md:pl-0">
        <button
          aria-expanded={expanded}
          className="flex shrink-0 items-center gap-1.5 whitespace-nowrap rounded-lg px-2.5 py-1.5 text-xs font-medium text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
          data-testid="simple-settings-toggle-expert"
          onClick={onToggleExpanded}
          type="button"
        >
          <Icon icon={expanded ? ArrowUp01Icon : ArrowDown01Icon} size={13} />
          <span>
            {expanded ? t(m.settingsHideAllExpert) : t(m.settingsShowAllExpert)}
          </span>
        </button>
      </div>
    </div>
  );
}
