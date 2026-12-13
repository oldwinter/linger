import {
  Film01Icon,
  FlashIcon,
  Layers01Icon,
  Radar01Icon,
  ShuffleIcon,
  SparklesIcon,
  VolumeHighIcon,
  VolumeOffIcon,
} from "@hugeicons/core-free-icons";
import type { ReactNode } from "react";
import { Link } from "react-router";

import { Icon } from "@/components/ui/icon";
import { useT } from "@/i18n/use-translation";
import { cn } from "@/lib/cn";

import { surprisePath } from "../surprise-room";
import { whoIsAwakePath } from "../who-is-awake";
import { roomDeckMessages as dm } from "./room-deck.messages";
import type { RoomDeckStyle } from "./room-deck-preferences";

export type RoomDeckRouteKind = "catch-up" | "surprise" | "awake";

/** Sculpted Raycast-grade physical keycap matching Desktop Quick Panel & HUD Island. */
export function RoomDeckKbd({
  children,
  className,
  onAction = false,
}: {
  children: ReactNode;
  className?: string;
  onAction?: boolean;
}) {
  return (
    <kbd
      aria-hidden="true"
      className={cn(
        "inline-flex h-5 min-w-5 shrink-0 items-center justify-center rounded-sm border px-1.5 font-mono text-2xs font-medium leading-none tabular-nums select-none",
        onAction
          ? "border-border text-primary-foreground"
          : "border-border bg-card text-muted-foreground shadow-sm",
        className,
      )}
      style={
        onAction
          ? {
              backgroundColor:
                "color-mix(in srgb, currentColor 14%, transparent)",
            }
          : undefined
      }
    >
      {children}
    </kbd>
  );
}

/** Compact 3-way route switcher linking Catch up, Surprise me, and Who is awake. */
export function RoomDeckSwitcher({
  active,
  awakeCount,
  tenantId,
  unreadCount,
}: {
  active: RoomDeckRouteKind;
  awakeCount?: number;
  tenantId: string;
  unreadCount?: number;
}) {
  const t = useT();
  const encodedTenant = encodeURIComponent(tenantId);
  const items: Array<{
    id: RoomDeckRouteKind;
    to: string;
    label: string;
    icon: typeof SparklesIcon;
    count?: number;
  }> = [
    {
      count: unreadCount && unreadCount > 0 ? unreadCount : undefined,
      icon: SparklesIcon,
      id: "catch-up",
      label: t(dm.switcherCatchUp),
      to: `/t/${encodedTenant}/rooms/catch-up`,
    },
    {
      icon: ShuffleIcon,
      id: "surprise",
      label: t(dm.switcherSurprise),
      to: surprisePath(tenantId),
    },
    {
      count: awakeCount && awakeCount > 0 ? awakeCount : undefined,
      icon: FlashIcon,
      id: "awake",
      label: t(dm.switcherAwake),
      to: whoIsAwakePath(tenantId),
    },
  ];

  return (
    <nav
      aria-label={t(dm.switcherLabel)}
      className="inline-flex max-w-full items-center gap-0.5 overflow-x-auto rounded-lg border border-border bg-muted p-0.5"
    >
      {items.map((item) => {
        const selected = item.id === active;
        return (
          <Link
            aria-current={selected ? "page" : undefined}
            className={cn(
              "inline-flex h-7 shrink-0 items-center gap-1.5 whitespace-nowrap rounded-md px-2.5 text-xs font-medium transition-colors duration-150 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring motion-reduce:transition-none",
              selected
                ? "bg-card text-foreground shadow-sm"
                : "text-muted-foreground hover:text-foreground",
            )}
            key={item.id}
            to={item.to}
          >
            <Icon className="shrink-0 opacity-80" icon={item.icon} size={13} />
            <span>{item.label}</span>
            {item.count !== undefined ? (
              <span
                className={cn(
                  "rounded-full px-1.5 text-2xs font-medium tabular-nums",
                  selected
                    ? "bg-muted text-foreground"
                    : "bg-card text-muted-foreground",
                )}
              >
                {item.count}
              </span>
            ) : null}
          </Link>
        );
      })}
    </nav>
  );
}

/** Compact 3-style appearance picker (Index Deck / Orbital Dial / Split-Flap) + audio toggle. */
export function RoomDeckStyleControls({
  onChangeStyle,
  onToggleSound,
  showSound = true,
  soundEnabled,
  style,
}: {
  onChangeStyle: (style: RoomDeckStyle) => void;
  onToggleSound?: () => void;
  showSound?: boolean;
  soundEnabled: boolean;
  style: RoomDeckStyle;
}) {
  const t = useT();
  const options: Array<{
    id: RoomDeckStyle;
    label: string;
    icon: typeof Layers01Icon;
  }> = [
    {
      icon: Layers01Icon,
      id: "index-deck",
      label: t(dm.styleIndexDeck),
    },
    {
      icon: Radar01Icon,
      id: "orbital-dial",
      label: t(dm.styleOrbitalDial),
    },
    {
      icon: Film01Icon,
      id: "split-flap",
      label: t(dm.styleSplitFlap),
    },
  ];

  return (
    <div className="flex max-w-full flex-wrap items-center gap-1.5">
      <div
        aria-label={t(dm.styleGroupLabel)}
        className="inline-flex max-w-full items-center gap-0.5 overflow-x-auto rounded-lg border border-border bg-muted p-0.5"
        role="radiogroup"
      >
        {options.map((option) => {
          const checked = option.id === style;
          return (
            <button
              aria-checked={checked}
              className={cn(
                "inline-flex h-7 shrink-0 items-center gap-1.5 whitespace-nowrap rounded-md px-2 text-xs font-medium transition-colors duration-150 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring motion-reduce:transition-none",
                checked
                  ? "bg-card text-foreground shadow-sm"
                  : "text-muted-foreground hover:text-foreground",
              )}
              data-deck-style-option={option.id}
              key={option.id}
              onClick={() => onChangeStyle(option.id)}
              role="radio"
              type="button"
            >
              <Icon
                className="shrink-0 opacity-80"
                icon={option.icon}
                size={13}
              />
              <span>{option.label}</span>
            </button>
          );
        })}
      </div>

      {showSound && onToggleSound ? (
        <button
          aria-label={t(dm.soundToggleLabel)}
          aria-pressed={soundEnabled}
          className={cn(
            "inline-flex h-8 items-center gap-1.5 rounded-lg border px-2.5 text-xs font-medium transition-colors duration-150 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring motion-reduce:transition-none",
            soundEnabled
              ? "border-border-hover bg-card text-foreground shadow-sm"
              : "border-border bg-muted text-muted-foreground hover:text-foreground",
          )}
          data-testid="room-deck-sound-toggle"
          onClick={onToggleSound}
          title={soundEnabled ? t(dm.soundOn) : t(dm.soundOff)}
          type="button"
        >
          <Icon
            className="shrink-0"
            icon={soundEnabled ? VolumeHighIcon : VolumeOffIcon}
            size={14}
          />
          <span className="hidden sm:inline">
            {soundEnabled ? t(dm.soundOn) : t(dm.soundOff)}
          </span>
        </button>
      ) : null}
    </div>
  );
}

export interface ShortcutLegendItem {
  readonly keys: readonly string[];
  readonly label: string;
}

/** Quiet Raycast-style keyboard legend footer bar. */
export function RoomDeckShortcutBar({
  className,
  items,
}: {
  className?: string;
  items: readonly ShortcutLegendItem[];
}) {
  if (items.length === 0) return null;
  return (
    <div
      aria-hidden="true"
      className={cn(
        "hidden flex-wrap items-center justify-center gap-x-4 gap-y-1.5 rounded-xl border border-border bg-muted px-3.5 py-2 text-xs text-muted-foreground sm:flex",
        className,
      )}
    >
      {items.map((item) => (
        <span
          className="inline-flex items-center gap-1.5"
          key={`${item.keys.join("+")}-${item.label}`}
        >
          <span className="inline-flex items-center gap-0.5">
            {item.keys.map((key) => (
              <RoomDeckKbd key={key}>{key}</RoomDeckKbd>
            ))}
          </span>
          <span>{item.label}</span>
        </span>
      ))}
    </div>
  );
}
