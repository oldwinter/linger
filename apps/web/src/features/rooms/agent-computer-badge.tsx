import { appNames } from "@/features/local-computer/computer-readiness";
import type { Translate } from "@/i18n/language";
import { useT } from "@/i18n/use-translation";
import { cn } from "@/lib/cn";

import type {
  AgentComputerIdentity,
  ComputerBadgeIdentity,
  ComputerPaletteTone,
} from "./agent-computer-identity";
import { roomListMessages as m } from "./room-list.messages";

const SIGNET_TONE_CLASS = {
  local: "bg-app-hover text-app-muted",
  rain: "bg-rain-500 text-white",
  lavender: "bg-lavender-500 text-white",
  acorn: "bg-acorn-500 text-white",
  bluebell: "bg-bluebell-500 text-white",
  lake: "bg-lake-500 text-white",
  sun: "bg-sun-500 text-white",
} satisfies Record<ComputerPaletteTone, string>;

const DOT_TONE_CLASS = {
  local: "bg-app-success",
  rain: "bg-rain-500",
  lavender: "bg-lavender-500",
  acorn: "bg-acorn-500",
  bluebell: "bg-bluebell-500",
  lake: "bg-lake-500",
  sun: "bg-sun-500",
} satisfies Record<ComputerPaletteTone, string>;

const TAG_TONE_CLASS = {
  local: "border-border bg-muted/70 text-app-muted",
  rain: "border-rain-500/30 bg-rain-500/12 text-rain-700",
  lavender: "border-lavender-500/30 bg-lavender-500/12 text-lavender-700",
  acorn: "border-acorn-500/30 bg-acorn-500/12 text-acorn-700",
  bluebell: "border-bluebell-500/30 bg-bluebell-500/12 text-bluebell-700",
  lake: "border-lake-500/30 bg-lake-500/12 text-lake-700",
  sun: "border-sun-500/30 bg-sun-500/12 text-sun-700",
} satisfies Record<ComputerPaletteTone, string>;

/** Small status-and-tone dot matching the sidebar Computer identity palette. */
export function ComputerToneDot({
  computer,
}: {
  computer: Pick<ComputerBadgeIdentity, "online" | "tone">;
}) {
  return (
    <span
      aria-hidden="true"
      className={cn(
        "size-1.5 shrink-0 rounded-full",
        computer.online
          ? DOT_TONE_CLASS[computer.tone]
          : "border-[1.25px] border-app-muted bg-transparent",
      )}
    />
  );
}

export function formatAgentComputerTooltip(
  identity: AgentComputerIdentity,
  t: Translate,
): string {
  const { computer, runtimeType } = identity;
  const runtime =
    runtimeType && runtimeType in appNames ? appNames[runtimeType] : undefined;
  const name = computer.displayName;

  if (computer.isThisComputer) {
    if (computer.online) {
      return runtime
        ? t(m.computerTooltipLocalOnlineRuntime, { name, runtime })
        : t(m.computerTooltipLocalOnline, { name });
    }
    return runtime
      ? t(m.computerTooltipLocalOfflineRuntime, { name, runtime })
      : t(m.computerTooltipLocalOffline, { name });
  }
  if (computer.online) {
    return runtime
      ? t(m.computerTooltipRemoteOnlineRuntime, { name, runtime })
      : t(m.computerTooltipRemoteOnline, { name });
  }
  return runtime
    ? t(m.computerTooltipRemoteOfflineRuntime, { name, runtime })
    : t(m.computerTooltipRemoteOffline, { name });
}

export function shouldShowInlineComputerTag({
  hasLocalComputer,
  hasPreview,
  identity,
}: {
  hasLocalComputer: boolean;
  hasPreview: boolean;
  identity: AgentComputerIdentity;
}): boolean {
  const { computer } = identity;
  if (!computer.online) return true;
  if (!hasLocalComputer) return true;
  if (!computer.isThisComputer) return true;
  return !hasPreview;
}

/**
 * Compact 14x14 corner signet layered over an Agent avatar so users can tell
 * which Computer owns each Agent without sacrificing title width or row height.
 */
export function AvatarComputerSignet({
  active = false,
  cutoutClassName,
  identity,
}: {
  active?: boolean;
  cutoutClassName?: string;
  identity: AgentComputerIdentity;
}) {
  const t = useT();
  const { computer } = identity;
  const tooltip = formatAgentComputerTooltip(identity, t);

  return (
    <span
      aria-hidden="true"
      className={cn(
        "absolute -right-0.5 -bottom-0.5 flex size-3.5 items-center justify-center rounded-[4.5px] border-[1.5px] text-[8.5px] leading-none font-bold tracking-[-0.02em] select-none transition-colors duration-150",
        cutoutClassName ?? (active ? "border-muted" : "border-card"),
        computer.online
          ? SIGNET_TONE_CLASS[computer.tone]
          : "bg-app-surface text-app-muted ring-1 ring-inset ring-border-hover",
      )}
      data-computer-online={computer.online ? "true" : "false"}
      data-computer-signet={computer.computerId}
      title={tooltip}
    >
      {computer.monogram}
    </span>
  );
}

/**
 * Compact Row-2 leading Computer tag. Uses local-first asymmetry on Desktop:
 * remote and offline Computers surface as soft tinted pills, while online
 * local-machine rows stay quiet when a message preview is present.
 */
export function InlineComputerTag({
  hasLocalComputer,
  hasPreview,
  identity,
}: {
  hasLocalComputer: boolean;
  hasPreview: boolean;
  identity: AgentComputerIdentity;
}) {
  const t = useT();
  if (
    !shouldShowInlineComputerTag({ hasLocalComputer, hasPreview, identity })
  ) {
    return null;
  }

  const { computer } = identity;
  const tooltip = formatAgentComputerTooltip(identity, t);
  const isQuietLocal =
    hasLocalComputer && computer.isThisComputer && computer.online;

  if (isQuietLocal) {
    return (
      <span
        aria-hidden="true"
        className="inline-flex max-w-24 shrink-0 items-center gap-1 truncate text-2xs leading-4 font-normal text-app-muted"
        data-computer-online="true"
        data-computer-tag={computer.computerId}
        title={tooltip}
      >
        <span className="size-1.5 shrink-0 rounded-full bg-app-success" />
        <span className="truncate">{computer.shortLabel}</span>
      </span>
    );
  }

  const label = computer.online
    ? computer.shortLabel
    : t(m.computerOfflineTag, { name: computer.shortLabel });

  return (
    <span
      aria-hidden="true"
      className={cn(
        "inline-flex h-[15px] max-w-24 shrink-0 items-center gap-1 rounded-[4px] border px-1 text-2xs leading-none font-medium",
        computer.online
          ? TAG_TONE_CLASS[computer.tone]
          : "border-border-hover bg-muted/75 text-app-muted",
      )}
      data-computer-online={computer.online ? "true" : "false"}
      data-computer-tag={computer.computerId}
      title={tooltip}
    >
      <span
        className={cn(
          "size-1.5 shrink-0 rounded-full",
          computer.online
            ? DOT_TONE_CLASS[computer.tone]
            : "border-[1.25px] border-app-muted bg-transparent",
        )}
      />
      <span className="truncate">{label}</span>
    </span>
  );
}

/**
 * Compact device-lens pills tucked into the Specialist Agents section header.
 * Hovering a Computer gently dims rows on other Computers (spotlight); clicking
 * filters Specialist Agents down to that Computer.
 */
export function SectionComputerLens({
  computers,
  onSelectComputer,
  onSpotlightComputer,
  selectedComputerId,
}: {
  computers: readonly ComputerBadgeIdentity[];
  onSelectComputer: (computerId: string | null) => void;
  onSpotlightComputer: (computerId: string | null) => void;
  selectedComputerId: string | null;
}) {
  const t = useT();
  if (computers.length < 2) return null;

  const compactMode = computers.length >= 4;

  return (
    <div
      aria-label={t(m.computerLensLabel)}
      className="flex min-w-0 shrink-0 items-center gap-0.5"
      data-testid="sidebar-computer-lens"
      role="group"
    >
      {computers.map((computer) => {
        const selected = selectedComputerId === computer.computerId;
        const actionLabel = selected
          ? t(m.computerLensFilterClear, { name: computer.displayName })
          : t(m.computerLensFilterShow, { name: computer.displayName });

        return (
          <button
            aria-label={actionLabel}
            aria-pressed={selected}
            className={cn(
              "inline-flex h-[19px] max-w-16 shrink-0 items-center gap-1 rounded-full border px-1.5 text-2xs leading-none font-medium transition-colors duration-150 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
              selected
                ? "border-border bg-app-surface text-app-ink shadow-sm"
                : "border-transparent text-app-muted hover:bg-app-hover hover:text-app-ink",
            )}
            data-computer-lens-pill={computer.computerId}
            key={computer.computerId}
            onBlur={() => onSpotlightComputer(null)}
            onClick={(event) => {
              event.stopPropagation();
              onSelectComputer(selected ? null : computer.computerId);
              onSpotlightComputer(null);
            }}
            onFocus={() => onSpotlightComputer(computer.computerId)}
            onPointerEnter={(event) => {
              if (event.pointerType === "mouse") {
                onSpotlightComputer(computer.computerId);
              }
            }}
            onPointerLeave={() => onSpotlightComputer(null)}
            title={actionLabel}
            type="button"
          >
            <span
              aria-hidden="true"
              className={cn(
                "size-1.5 shrink-0 rounded-full",
                computer.online
                  ? DOT_TONE_CLASS[computer.tone]
                  : "border-[1.25px] border-app-muted bg-transparent",
              )}
            />
            <span className="truncate">
              {compactMode ? computer.monogram : computer.shortLabel}
            </span>
          </button>
        );
      })}
    </div>
  );
}
