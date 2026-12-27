import {
  Folder01Icon,
  Message01Icon,
  Note01Icon,
  Tick02Icon,
} from "@hugeicons/core-free-icons";
import { useState } from "react";

import { modeMessages } from "@/features/rooms/interface-mode/mode.messages";
import { Icon } from "@/components/ui/icon";
import { shellDeclutterMessages as sm } from "@/i18n/shell-declutter-lingerx.messages";
import { useT } from "@/i18n/use-translation";
import { cn } from "@/lib/cn";

import { useOptionalOnboardingLx } from "./bridge";
import { ensureOnboardingLxStyles } from "./onboarding-lx-styles";
import { onboardingLxMessages as m } from "./onboarding-lx.messages";

export type StarterCardId = "organize" | "folder" | "chat";

interface StarterCardsProps {
  readonly variant: "modal" | "inline";
  readonly selectedIndex?: number;
  readonly onSelectIndex?: (index: number) => void;
  readonly grantedFolderLabel?: string;
  readonly pickingFolder?: boolean;
  readonly onFillPrompt: (prompt?: string) => void;
}

export function StarterCards({
  variant,
  selectedIndex,
  onSelectIndex,
  grantedFolderLabel,
  pickingFolder = false,
  onFillPrompt,
}: StarterCardsProps) {
  ensureOnboardingLxStyles();
  const onboarding = useOptionalOnboardingLx();
  const t = useT();
  const [busyFolder, setBusyFolder] = useState(false);

  const handleFolderClick = () => {
    if (onboarding?.isDesktop) {
      setBusyFolder(true);
      void onboarding
        .pickReadOnlyFolder()
        .then((granted) => {
          if (granted) {
            onFillPrompt(t(m.starterFolderPrompt, { label: granted.label }));
          }
        })
        .finally(() => setBusyFolder(false));
      return;
    }
    onFillPrompt(t(m.starterFolderWebPrompt));
  };

  const cards: readonly {
    readonly id: StarterCardId;
    readonly index: number;
    readonly icon: typeof Note01Icon;
    readonly title: string;
    readonly description: string;
    readonly badge?: string;
    readonly badgeTone?: "emerald" | "neutral";
    readonly onClick: () => void;
    readonly busy?: boolean;
  }[] = [
    {
      id: "organize",
      index: 0,
      icon: Note01Icon,
      title: t(m.starterOrganizeTitle),
      description: t(m.starterOrganizeDesc),
      onClick: () => onFillPrompt(t(m.starterOrganizePrompt)),
    },
    {
      id: "folder",
      index: 1,
      icon: Folder01Icon,
      title: t(m.starterFolderTitle),
      description: t(m.starterFolderDesc),
      badge: grantedFolderLabel
        ? t(m.starterFolderPicked, { label: grantedFolderLabel })
        : t(m.starterFolderBadge),
      badgeTone: grantedFolderLabel ? "emerald" : "neutral",
      onClick: handleFolderClick,
      busy: pickingFolder || busyFolder,
    },
    {
      id: "chat",
      index: 2,
      icon: Message01Icon,
      title: t(m.starterChatTitle),
      description: t(sm.starterChatDesc),
      onClick: () => onFillPrompt(),
    },
  ];

  const choices = (
    <div
      className={cn(
        "olx-starters-scope grid gap-2.5",
        variant === "modal"
          ? "grid-cols-1 sm:grid-cols-3"
          : "mt-3 w-full grid-cols-1 sm:grid-cols-3",
      )}
      data-testid={
        variant === "modal"
          ? "onboarding-lx-modal-starters"
          : "onboarding-lx-inline-starters"
      }
    >
      {cards.map((card) => {
        const active = selectedIndex === card.index;
        return (
          <button
            className={cn(
              "olx-starter-card group relative flex min-w-0 flex-col items-start gap-2 text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
              variant === "modal" ? "p-3.5" : "px-3 py-2.5",
              active && "olx-starter-card--active",
            )}
            data-testid={`onboarding-lx-starter-${card.id}`}
            disabled={card.busy}
            key={card.id}
            onClick={card.onClick}
            onFocus={() => onSelectIndex?.(card.index)}
            onMouseEnter={() => onSelectIndex?.(card.index)}
            type="button"
            aria-pressed={
              variant === "modal" && selectedIndex !== undefined
                ? active
                : undefined
            }
          >
            <div className="flex w-full items-center justify-between gap-2">
              <span className="inline-flex size-7 shrink-0 items-center justify-center rounded-lg border border-border bg-muted text-foreground">
                <Icon icon={card.icon} size={15} />
              </span>
              {variant === "modal" ? (
                <kbd className="inline-flex size-5 items-center justify-center rounded border border-border bg-muted font-mono text-[11px] font-medium text-muted-foreground">
                  {card.index + 1}
                </kbd>
              ) : null}
            </div>
            <div className="min-w-0 space-y-1">
              <div className="text-[13px] leading-snug font-medium text-foreground">
                {card.title}
              </div>
              <p className="line-clamp-2 text-xs leading-relaxed text-muted-foreground">
                {card.description}
              </p>
            </div>
            {card.badge ? (
              <span
                className={cn(
                  "mt-auto inline-flex max-w-full items-center gap-1 truncate rounded-full px-2 py-0.5 text-[11px] font-medium",
                  card.badgeTone === "emerald"
                    ? "olx-emerald-pill"
                    : "border border-border bg-muted text-muted-foreground",
                )}
              >
                {card.badgeTone === "emerald" ? (
                  <Icon className="shrink-0" icon={Tick02Icon} size={11} />
                ) : null}
                <span className="truncate">{card.badge}</span>
              </span>
            ) : null}
          </button>
        );
      })}
    </div>
  );

  if (variant === "modal") return choices;
  return (
    <div className="mt-3 text-center text-sm">
      <button
        type="button"
        className="min-h-9 rounded-lg border border-border px-3 text-app-ink hover:bg-app-hover focus-visible:ring-2 focus-visible:ring-ring"
        onClick={() => onFillPrompt(t(modeMessages.exampleText))}
      >
        {t(modeMessages.example)}
      </button>
      <details className="mt-1 text-left">
        <summary className="mx-auto w-fit cursor-pointer rounded-md px-2 py-2 text-xs text-app-muted focus-visible:ring-2 focus-visible:ring-ring">
          {t(m.otherStarters)}
        </summary>
        {choices}
      </details>
    </div>
  );
}
