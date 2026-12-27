import "@/app/room-chat-surface.css";

import { ArrowDown01Icon } from "@hugeicons/core-free-icons";

import { Icon } from "@/components/ui/icon";
import type { Translate } from "@/i18n/language";
import { useT } from "@/i18n/use-translation";
import { cn } from "@/lib/cn";

import {
  RUNTIME_DISPLAY_NAMES,
  type AgentComputerIdentity,
  type ComputerBadgeIdentity,
  type ComputerPaletteTone,
} from "./agent-computer-identity";
import { agentComputerMessages as m } from "./agent-computer.messages";

const DOT_TONE_CLASS = {
  local: "bg-app-success",
  rain: "bg-rain-500",
  lavender: "bg-lavender-500",
  acorn: "bg-acorn-500",
  bluebell: "bg-bluebell-500",
  lake: "bg-lake-500",
  sun: "bg-sun-500",
} satisfies Record<ComputerPaletteTone, string>;

export function formatComputerHostLabel(
  computer: ComputerBadgeIdentity,
  t: Translate,
): string {
  if (
    computer.isRemoteTeammate &&
    computer.ownerLabel &&
    computer.ownerLabel.toLowerCase() !== computer.shortLabel.toLowerCase()
  ) {
    return t(m.hostTagTeammate, {
      name: computer.shortLabel,
      owner: computer.ownerLabel,
    });
  }
  return computer.shortLabel;
}

export function formatAgentComputerTooltip(
  identity: AgentComputerIdentity,
  t: Translate,
): string {
  const { computer, runtimeType } = identity;
  const runtime =
    runtimeType && runtimeType in RUNTIME_DISPLAY_NAMES
      ? RUNTIME_DISPLAY_NAMES[runtimeType]
      : undefined;
  const name = computer.displayName;

  if (computer.isThisComputer) {
    if (computer.online) {
      return runtime
        ? t(m.tooltipLocalOnlineRuntime, { name, runtime })
        : t(m.tooltipLocalOnline, { name });
    }
    return runtime
      ? t(m.tooltipLocalOfflineRuntime, { name, runtime })
      : t(m.tooltipLocalOffline, { name });
  }

  if (
    computer.isRemoteTeammate &&
    (computer.ownerDisplayName || computer.ownerLabel)
  ) {
    const owner = computer.ownerDisplayName ?? computer.ownerLabel!;
    if (computer.online) {
      return runtime
        ? t(m.tooltipTeammateOnlineRuntime, { name, owner, runtime })
        : t(m.tooltipTeammateOnline, { name, owner });
    }
    return runtime
      ? t(m.tooltipTeammateOfflineRuntime, { name, owner, runtime })
      : t(m.tooltipTeammateOffline, { name, owner });
  }

  if (computer.online) {
    return runtime
      ? t(m.tooltipRemoteOnlineRuntime, { name, runtime })
      : t(m.tooltipRemoteOnline, { name });
  }
  return runtime
    ? t(m.tooltipRemoteOfflineRuntime, { name, runtime })
    : t(m.tooltipRemoteOffline, { name });
}

function formatTagText(
  computer: ComputerBadgeIdentity,
  showLocalName: boolean,
  t: Translate,
): string {
  if (computer.isThisComputer) {
    return showLocalName
      ? t(m.hostTagLocalNamed, { name: computer.shortLabel })
      : t(m.thisComputer);
  }
  return formatComputerHostLabel(computer, t);
}

/**
 * Unified, quiet Town-native host computer tag rendered beside an Agent's name
 * on non-grouped surfaces (chat headers, room header, members drawer, @ picker,
 * add-member / create-room pickers, global search, and Another Me card).
 * Never placed over an avatar.
 */
export function AgentHostTag({
  className,
  hideBelowSm = false,
  identity,
  onAccentSurface = false,
  showLocalName = false,
  variant = "pill",
}: {
  className?: string;
  /** Hides the host tag on narrow viewports (`< sm`) without conflicting `inline-flex` display utilities. */
  hideBelowSm?: boolean;
  identity: AgentComputerIdentity;
  /** Adopts `.another-me-card-sub` ink tokens over tinted hero card fills. */
  onAccentSurface?: boolean;
  /** Includes the local hostname (`Mac-Mini · This computer`) for multiplayer surfaces. */
  showLocalName?: boolean;
  variant?: "pill" | "quiet";
}) {
  const t = useT();
  const { computer } = identity;
  const label = formatTagText(computer, showLocalName, t);
  const tooltip = formatAgentComputerTooltip(identity, t);
  // `cn()` concatenates classes without tailwind-merge, so omit the base
  // `inline-flex` whenever responsive hiding (`hidden`) is active.
  const hasExplicitHidden = Boolean(
    className && /(?:^|\s)hidden(?:\s|$)/.test(className),
  );
  const displayClass = hideBelowSm
    ? hasExplicitHidden
      ? undefined
      : "hidden sm:inline-flex"
    : hasExplicitHidden
      ? undefined
      : "inline-flex";

  if (variant === "quiet") {
    const compactLocal = computer.isThisComputer && !showLocalName;
    return (
      <span
        className={cn(
          displayClass,
          "min-w-0 items-center gap-0.5 text-[11px] leading-4 font-normal text-app-muted select-none",
          compactLocal ? "shrink-0" : "max-w-[132px] shrink",
          onAccentSurface && "another-me-card-sub",
          className,
        )}
        data-agent-host-tag={computer.computerId}
        data-computer-local={computer.isThisComputer ? "true" : "false"}
        data-computer-online={computer.online ? "true" : "false"}
        data-computer-teammate={computer.isRemoteTeammate ? "true" : "false"}
        data-host-tag-variant="quiet"
        title={tooltip}
      >
        <span aria-hidden="true" className="shrink-0">
          ·
        </span>
        <span
          className={compactLocal ? "whitespace-nowrap" : "min-w-0 truncate"}
        >
          {label}
        </span>
      </span>
    );
  }

  return (
    <span
      className={cn(
        displayClass,
        "h-[18px] shrink-0 items-center gap-1 rounded-[5px] border px-1.5 text-[10.5px] leading-none font-medium text-app-muted select-none",
        showLocalName ? "max-w-[176px]" : "max-w-[132px]",
        !computer.online
          ? "border-dashed border-border-hover bg-transparent"
          : computer.isThisComputer
            ? "border-border bg-transparent"
            : "border-border bg-muted",
        className,
      )}
      data-agent-host-tag={computer.computerId}
      data-computer-local={computer.isThisComputer ? "true" : "false"}
      data-computer-online={computer.online ? "true" : "false"}
      data-computer-teammate={computer.isRemoteTeammate ? "true" : "false"}
      data-host-tag-variant="pill"
      title={tooltip}
    >
      <span
        aria-hidden="true"
        className={cn(
          "size-[5px] shrink-0 rounded-full",
          computer.online
            ? DOT_TONE_CLASS[computer.tone]
            : "border-[1.5px] border-app-muted bg-transparent",
        )}
      />
      <span className="min-w-0 truncate">{label}</span>
    </span>
  );
}

/**
 * Lightweight collapsible Computer Space sub-header inside the sidebar's
 * Specialist Agents section when multiple Computers are active.
 */
export function SidebarComputerGroupHeader({
  collapsed,
  computer,
  count,
  onToggle,
}: {
  collapsed: boolean;
  computer?: ComputerBadgeIdentity;
  count: number;
  onToggle: () => void;
}) {
  const t = useT();
  const label = computer
    ? formatComputerHostLabel(computer, t)
    : t(m.groupOther);
  const tooltip = computer
    ? formatAgentComputerTooltip({ computer }, t)
    : label;
  const ariaLabel = collapsed
    ? t(m.groupExpandAria, { count, name: label })
    : t(m.groupCollapseAria, { count, name: label });

  return (
    <button
      aria-expanded={!collapsed}
      aria-label={ariaLabel}
      className="flex w-full items-center justify-between gap-1.5 rounded-md px-2 pt-2 pb-1 text-left text-[11px] leading-4 font-medium text-app-muted transition-colors duration-150 hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
      data-computer-group-header={computer ? computer.computerId : "other"}
      data-computer-online={
        computer ? (computer.online ? "true" : "false") : undefined
      }
      onClick={onToggle}
      title={tooltip}
      type="button"
    >
      <span className="flex min-w-0 flex-1 items-center gap-1.5">
        <span
          aria-hidden="true"
          className={cn(
            "size-1.5 shrink-0 rounded-full",
            !computer
              ? "bg-border-hover"
              : computer.online
                ? DOT_TONE_CLASS[computer.tone]
                : "border-[1.5px] border-app-muted bg-transparent",
          )}
        />
        <span
          className={cn(
            "min-w-0 truncate",
            computer?.online ? "text-foreground/80" : "text-app-muted",
          )}
        >
          {label}
        </span>
        {computer?.isThisComputer ? (
          <span className="shrink-0 rounded-[4px] bg-muted px-1 py-px text-[10px] leading-3.5 font-normal text-app-muted">
            {t(m.thisComputer)}
          </span>
        ) : null}
        {computer && !computer.online ? (
          <span className="shrink-0 text-[10.5px] font-normal text-app-muted">
            · {t(m.offline)}
          </span>
        ) : null}
      </span>
      <span className="flex shrink-0 items-center gap-1 text-app-muted">
        <span className="text-[10.5px] leading-none tabular-nums">{count}</span>
        <Icon
          className={cn(
            "size-3 shrink-0 transition-transform duration-150",
            collapsed && "-rotate-90",
          )}
          icon={ArrowDown01Icon}
          size={12}
        />
      </span>
    </button>
  );
}
