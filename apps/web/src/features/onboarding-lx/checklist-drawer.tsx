import {
  ArrowRight01Icon,
  Cancel01Icon,
  CheckmarkCircle02Icon,
  Clock01Icon,
  Folder01Icon,
  KeyboardIcon,
  LayoutGridIcon,
  Message01Icon,
  SmartPhone01Icon,
  SparklesIcon,
  ViewOffIcon,
} from "@hugeicons/core-free-icons";
import { useQuery } from "@tanstack/react-query";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";

import type { DesktopOnboardingLxMilestoneId } from "@/app/desktop-shell";
import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { pairedPhonesQueryOptions } from "@/features/settings/phone-queries";
import { useTeamHubRuntime } from "@/features/teamhub/teamhub-runtime";
import { shellDeclutterMessages as sm } from "@/i18n/shell-declutter-lingerx.messages";
import { useT } from "@/i18n/use-translation";
import { uxA11yW2Messages as uxa } from "@/i18n/ux-a11y-w2.messages";
import { compactAriaTarget } from "@/lib/aria-target";
import { cn } from "@/lib/cn";
import { isImeComposition } from "@/lib/ime";

import { useOnboardingLx } from "./bridge";
import { useWorkspaceMode } from "./context";
import { ensureOnboardingLxStyles } from "./onboarding-lx-styles";
import { onboardingLxMessages as m } from "./onboarding-lx.messages";
import { formatAcceleratorInline } from "./shortcut-keys";

const FOCUSABLE_SELECTOR = [
  "button:not([disabled])",
  "[href]",
  'input:not([disabled]):not([type="hidden"])',
  "select:not([disabled])",
  "textarea:not([disabled])",
  '[tabindex]:not([tabindex="-1"])',
].join(", ");

export function OnboardingLxChecklistDrawer() {
  ensureOnboardingLxStyles();
  const onboarding = useOnboardingLx();
  const mode = useWorkspaceMode();
  const { client } = useTeamHubRuntime();
  const t = useT();
  const rootRef = useRef<HTMLDivElement>(null);
  const drawerRef = useRef<HTMLElement>(null);
  const [opener] = useState<HTMLElement | null>(() =>
    typeof document !== "undefined" &&
    document.activeElement instanceof HTMLElement &&
    document.activeElement !== document.body
      ? document.activeElement
      : null,
  );
  const { isDesktop, desktopState, state } = onboarding;
  const phonesQuery = useQuery({
    ...pairedPhonesQueryOptions(client),
    enabled: !state.milestones.phone_paired,
    retry: false,
    staleTime: 60_000,
  });
  const pairedPhoneCount =
    (Array.isArray(phonesQuery.data?.items)
      ? phonesQuery.data.items.length
      : 0) + (desktopState?.quickPhonePairing?.pairedDeviceCount ?? 0);
  useEffect(() => {
    if (pairedPhoneCount > 0 && !state.milestones.phone_paired) {
      onboarding.recordMilestone("phone_paired");
    }
  }, [onboarding, pairedPhoneCount, state.milestones.phone_paired]);
  const platform = desktopState?.platform ?? "darwin";
  const accel =
    desktopState?.shortcuts.quickPanel.accelerator ??
    "CommandOrControl+Alt+Space";
  const keys = formatAcceleratorInline(accel, platform);

  useLayoutEffect(() => {
    // The body portal sits outside Settings. The return bar can wrap, and
    // its viewport position already includes the desktop window chrome.
    const bar = document.querySelector(".olx-settings-return-bar");
    const root = rootRef.current;
    if (!bar || !root) return;
    const measure = () => {
      root.style.setProperty(
        "--olx-settings-bar-bottom",
        `${bar.getBoundingClientRect().bottom}px`,
      );
    };
    measure();
    const observer =
      typeof ResizeObserver === "function"
        ? new ResizeObserver(measure)
        : undefined;
    observer?.observe(bar);
    window.addEventListener("resize", measure);
    return () => {
      observer?.disconnect();
      window.removeEventListener("resize", measure);
    };
  }, []);

  useLayoutEffect(() => {
    const rootEl = rootRef.current;
    const drawerEl = drawerRef.current;
    const isolatedNodes: Array<{
      readonly el: HTMLElement;
      readonly prevAriaHidden: string | null;
      readonly prevInertAttr: string | null;
      readonly prevInertProp: boolean;
    }> = [];
    if (rootEl) {
      for (const child of Array.from(document.body.children)) {
        if (
          !(child instanceof HTMLElement) ||
          child === rootEl ||
          child.contains(rootEl)
        ) {
          continue;
        }
        isolatedNodes.push({
          el: child,
          prevAriaHidden: child.getAttribute("aria-hidden"),
          prevInertAttr: child.getAttribute("inert"),
          prevInertProp: Boolean(child.inert),
        });
        child.setAttribute("aria-hidden", "true");
        child.setAttribute("inert", "");
        child.inert = true;
      }
    }
    if (drawerEl && !drawerEl.contains(document.activeElement)) {
      drawerEl.focus({ preventScroll: true });
    }
    return () => {
      for (const record of isolatedNodes) {
        if (record.prevAriaHidden === null) {
          record.el.removeAttribute("aria-hidden");
        } else {
          record.el.setAttribute("aria-hidden", record.prevAriaHidden);
        }
        if (record.prevInertAttr === null) {
          record.el.removeAttribute("inert");
        } else {
          record.el.setAttribute("inert", record.prevInertAttr);
        }
        record.el.inert = record.prevInertProp;
      }
      if (!opener) return;
      queueMicrotask(() => {
        const active = document.activeElement;
        if (
          active !== null &&
          active !== document.body &&
          active !== document.documentElement
        ) {
          return;
        }
        if (opener.isConnected && !opener.closest("[inert]")) {
          opener.focus();
        }
      });
    };
  }, [opener]);

  useEffect(() => {
    function onKeyDown(event: KeyboardEvent) {
      if (isImeComposition(event)) return;
      if (event.key === "Tab") {
        const drawerEl = drawerRef.current;
        if (!drawerEl) return;
        const focusables = Array.from(
          drawerEl.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR),
        ).filter(
          (el) =>
            !el.closest("[inert]") && el.getAttribute("aria-hidden") !== "true",
        );
        if (focusables.length === 0) {
          event.preventDefault();
          drawerEl.focus({ preventScroll: true });
          return;
        }
        const first = focusables[0]!;
        const last = focusables[focusables.length - 1]!;
        const active = document.activeElement as HTMLElement | null;
        if (!active || !drawerEl.contains(active) || active === drawerEl) {
          event.preventDefault();
          (event.shiftKey ? last : first).focus();
          return;
        }
        if (event.shiftKey && active === first) {
          event.preventDefault();
          last.focus();
          return;
        }
        if (!event.shiftKey && active === last) {
          event.preventDefault();
          first.focus();
          return;
        }
        return;
      }
      if (event.key === "Escape") {
        event.preventDefault();
        onboarding.setChecklistOpen(false);
      }
    }
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [onboarding]);

  const items: readonly {
    readonly id: DesktopOnboardingLxMilestoneId;
    readonly icon: typeof Message01Icon;
    readonly title: string;
    readonly desc: string;
    readonly desktopOnly?: boolean;
    readonly actionLabel: string;
    readonly onAction: () => void;
  }[] = [
    {
      id: "first_chat",
      icon: Message01Icon,
      title: t(sm.milestoneFirstChatTitle),
      desc: t(sm.milestoneFirstChatDesc),
      actionLabel: t(m.milestoneActionGo),
      onAction: () => {
        onboarding.setChecklistOpen(false);
        onboarding.fillComposerAndClose();
      },
    },
    {
      id: "quick_panel",
      icon: KeyboardIcon,
      title: t(m.milestoneQuickPanelTitle, { keys }),
      desc: t(m.milestoneQuickPanelDesc),
      desktopOnly: !isDesktop,
      actionLabel: t(m.milestoneActionGo),
      onAction: () => {
        onboarding.openGuide({ mode: "revisit", step: 1 });
      },
    },
    {
      id: "folder_grant",
      icon: Folder01Icon,
      title: t(m.milestoneFolderGrantTitle),
      desc: t(m.milestoneFolderGrantDesc),
      actionLabel: t(m.milestoneActionOpen),
      onAction: () => {
        if (isDesktop) {
          void onboarding.pickReadOnlyFolder();
        } else {
          onboarding.openSettingsSection("computers");
        }
      },
    },
    {
      id: "routine_or_helper",
      icon: Clock01Icon,
      title: t(m.milestoneRoutineTitle),
      desc: t(m.milestoneRoutineDesc),
      actionLabel: t(m.milestoneActionOpen),
      onAction: () => {
        onboarding.setChecklistOpen(false);
        onboarding.recordMilestone("routine_or_helper");
        mode?.setRequest({ tool: "routines" });
      },
    },
    {
      id: "phone_paired",
      icon: SmartPhone01Icon,
      title: t(m.milestonePhoneTitle),
      desc: t(m.milestonePhoneDesc),
      actionLabel: t(m.milestoneActionOpen),
      onAction: () => {
        onboarding.openPhonePairing();
      },
    },
    {
      id: "expert_preview",
      icon: LayoutGridIcon,
      title: t(sm.milestoneEngineeringTitle),
      desc: t(sm.milestoneEngineeringDesc),
      actionLabel: t(m.milestoneActionGo),
      onAction: () => {
        onboarding.setChecklistOpen(false);
        onboarding.recordMilestone("expert_preview");
        mode?.explore();
      },
    },
  ];

  const progressPct = Math.round(
    (onboarding.completedCount / onboarding.totalCount) * 100,
  );

  const content = (
    <div
      className="olx-drawer-root olx-drawer-backdrop"
      data-testid="onboarding-lx-checklist-backdrop"
      ref={rootRef}
    >
      <div
        aria-hidden="true"
        className="fixed inset-0 cursor-default bg-transparent"
        onClick={() => onboarding.setChecklistOpen(false)}
      />
      <aside
        aria-label={t(m.checklistTitle)}
        aria-modal="true"
        className="olx-drawer focus:outline-none"
        data-testid="onboarding-lx-checklist-drawer"
        ref={drawerRef}
        role="dialog"
        tabIndex={-1}
      >
        <div className="border-b border-border px-4 py-3.5">
          <div className="flex items-start justify-between gap-2">
            <div className="space-y-0.5">
              <div className="flex items-center gap-1.5 text-sm font-semibold text-foreground">
                <Icon
                  className="olx-accent-text"
                  icon={SparklesIcon}
                  size={15}
                />
                <span>{t(m.checklistTitle)}</span>
              </div>
              <p className="text-xs text-muted-foreground">
                {onboarding.completedCount >= onboarding.totalCount
                  ? t(m.checklistAllDone)
                  : t(m.checklistSubtitle)}
              </p>
            </div>
            <button
              aria-label={t(m.closeGuide)}
              className="inline-flex size-7 shrink-0 items-center justify-center rounded-lg text-muted-foreground hover:bg-accent hover:text-foreground"
              data-voice-close=""
              onClick={() => onboarding.setChecklistOpen(false)}
              type="button"
            >
              <Icon icon={Cancel01Icon} size={14} />
            </button>
          </div>
          <div className="mt-3 flex items-center gap-2">
            <div className="h-1.5 flex-1 overflow-hidden rounded-full bg-muted">
              <div
                className="olx-accent-fill h-full rounded-full transition-all duration-300"
                style={{ width: `${progressPct}%` }}
              />
            </div>
            <span className="text-[11px] font-medium tabular-nums text-muted-foreground">
              {onboarding.completedCount}/{onboarding.totalCount}
            </span>
          </div>
        </div>

        <ul className="workspace-scrollbar flex-1 divide-y divide-border overflow-y-auto px-2 py-1.5">
          {items.map((item) => {
            const done = Boolean(state.milestones[item.id]);
            return (
              <li
                className="flex items-start gap-2.5 rounded-xl px-2 py-2.5 transition-colors hover:bg-accent"
                data-milestone-done={done ? "true" : "false"}
                data-testid={`onboarding-lx-milestone-${item.id}`}
                key={item.id}
              >
                <span
                  className={cn(
                    "olx-milestone-badge mt-0.5",
                    done && "olx-milestone-badge--done",
                  )}
                >
                  <Icon
                    icon={done ? CheckmarkCircle02Icon : item.icon}
                    size={13}
                  />
                </span>
                <div className="min-w-0 flex-1">
                  <div
                    className={cn(
                      "text-xs font-medium leading-snug",
                      done
                        ? "text-muted-foreground line-through"
                        : "text-foreground",
                    )}
                  >
                    {item.title}
                  </div>
                  <p className="mt-0.5 text-[11px] leading-relaxed text-muted-foreground">
                    {item.desc}
                  </p>
                </div>
                {item.desktopOnly ? (
                  <span className="shrink-0 rounded-full border border-border bg-muted px-2 py-0.5 text-[10px] font-medium text-muted-foreground">
                    {t(m.checklistDesktopOnly)}
                  </span>
                ) : done ? (
                  <span className="olx-accent-text shrink-0 text-[11px] font-medium">
                    {t(m.milestoneActionDone)}
                  </span>
                ) : (
                  <Button
                    aria-label={
                      compactAriaTarget(item.title)
                        ? t(uxa.actionOnTarget, {
                            action: item.actionLabel,
                            target: compactAriaTarget(item.title),
                          })
                        : undefined
                    }
                    className="shrink-0"
                    onClick={item.onAction}
                    size="compact"
                    tone="ghost"
                  >
                    {item.actionLabel}
                    <Icon icon={ArrowRight01Icon} size={12} />
                  </Button>
                )}
              </li>
            );
          })}
        </ul>

        <div className="flex items-center justify-between gap-2 border-t border-border bg-muted/40 px-3.5 py-2.5">
          <button
            className="olx-accent-text inline-flex items-center gap-1 text-xs font-medium hover:underline"
            data-testid="onboarding-lx-drawer-reopen-guide"
            onClick={() => onboarding.openGuide({ mode: "revisit" })}
            type="button"
          >
            <Icon icon={SparklesIcon} size={13} />
            <span>{t(m.checklistReopenGuide)}</span>
          </button>
          <button
            className="inline-flex items-center gap-1 text-xs text-muted-foreground hover:text-foreground"
            data-testid="onboarding-lx-hide-pill"
            data-voice-close=""
            onClick={() => onboarding.setChecklistDismissed(true)}
            type="button"
          >
            <Icon icon={ViewOffIcon} size={13} />
            <span>{t(sm.checklistHide)}</span>
          </button>
        </div>
      </aside>
    </div>
  );

  return typeof document !== "undefined"
    ? createPortal(content, document.body)
    : content;
}
