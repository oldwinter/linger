import { type RefObject, useCallback, useRef, useState } from "react";

import type { ThemePreference } from "@/app/theme";

import {
  type FactoryChoreographyController,
  toViewportRect,
} from "./factory-choreography";
import type { FactoryMascotPersona } from "./factory-model";
import type { WorkItemsFactoryPrefs } from "./factory-prefs";
import type { FactorySoundController } from "./factory-sound";

export interface UseFactoryThemeSwitchOptions {
  readonly choreographyRef: RefObject<FactoryChoreographyController | null>;
  readonly clockBtnRef: RefObject<HTMLButtonElement | null>;
  readonly leadRef: RefObject<FactoryMascotPersona>;
  readonly leadSlotRef: RefObject<HTMLSpanElement | null>;
  readonly prefsRef: RefObject<WorkItemsFactoryPrefs>;
  readonly reducedMotionRef: RefObject<boolean>;
  readonly setThemePreference: (preference: ThemePreference) => void;
  readonly soundRef: RefObject<FactorySoundController | null>;
  readonly themeRef: RefObject<"dark" | "light">;
  readonly unmountedRef: RefObject<boolean>;
}

export function useFactoryThemeSwitch({
  choreographyRef,
  clockBtnRef,
  leadRef,
  leadSlotRef,
  prefsRef,
  reducedMotionRef,
  setThemePreference,
  soundRef,
  themeRef,
  unmountedRef,
}: UseFactoryThemeSwitchOptions) {
  const [leadBusy, setLeadBusy] = useState(false);
  const [clockTapped, setClockTapped] = useState(false);
  const leadBusyRef = useRef(false);

  const triggerThemeSwitch = useCallback(async () => {
    if (leadBusyRef.current) return;
    const nextTheme = themeRef.current === "dark" ? "light" : "dark";
    const useLeadWipe =
      prefsRef.current.leadThemeSwitch && !reducedMotionRef.current;

    if (!useLeadWipe) {
      soundRef.current?.playSwitch();
      setThemePreference(nextTheme);
      return;
    }

    leadBusyRef.current = true;
    setLeadBusy(true);
    try {
      const ctrl = choreographyRef.current;
      const leadEl = leadSlotRef.current;
      const btnEl = clockBtnRef.current;
      const fromRect = leadEl
        ? toViewportRect(leadEl.getBoundingClientRect())
        : null;
      const btnRect = btnEl
        ? toViewportRect(btnEl.getBoundingClientRect())
        : null;

      if (ctrl && fromRect && btnRect) {
        await ctrl.animateParabolicMascot(
          leadRef.current,
          fromRect,
          btnRect,
          Math.max(240, 440 / prefsRef.current.speed),
          82,
        );
      }

      if (unmountedRef.current) return;
      setClockTapped(true);
      soundRef.current?.playSwitch();
      if (ctrl && btnRect) ctrl.spawnTapRing(btnRect.cx, btnRect.cy);
      window.setTimeout(() => {
        if (!unmountedRef.current) setClockTapped(false);
      }, 180);

      const applyTheme = () => setThemePreference(nextTheme);
      const docWithTransition = document as Document & {
        startViewTransition?: (cb: () => void) => {
          finished: Promise<void>;
          ready: Promise<void>;
        };
      };

      if (
        btnRect &&
        typeof docWithTransition.startViewTransition === "function" &&
        typeof document.documentElement.animate === "function"
      ) {
        try {
          document.documentElement.dataset.factoryThemeWipe = "active";
          const x = btnRect.cx;
          const y = btnRect.cy;
          const maxR = Math.hypot(
            Math.max(x, window.innerWidth - x),
            Math.max(y, window.innerHeight - y),
          );
          const transition = docWithTransition.startViewTransition(applyTheme);
          void transition.finished.finally(() => {
            delete document.documentElement.dataset.factoryThemeWipe;
          });
          await transition.ready;
          document.documentElement.animate(
            {
              clipPath: [
                `circle(0px at ${x}px ${y}px)`,
                `circle(${maxR}px at ${x}px ${y}px)`,
              ],
            },
            {
              duration: 640,
              easing: "cubic-bezier(0.22, 1, 0.36, 1)",
              pseudoElement: "::view-transition-new(root)",
            },
          );
        } catch {
          delete document.documentElement.dataset.factoryThemeWipe;
          applyTheme();
        }
      } else {
        applyTheme();
      }

      if (ctrl && fromRect && btnRect && !unmountedRef.current) {
        await ctrl.animateParabolicMascot(
          leadRef.current,
          btnRect,
          fromRect,
          Math.max(240, 420 / prefsRef.current.speed),
          60,
        );
      }
    } finally {
      leadBusyRef.current = false;
      setLeadBusy(false);
    }
  }, [
    choreographyRef,
    clockBtnRef,
    leadRef,
    leadSlotRef,
    prefsRef,
    reducedMotionRef,
    setThemePreference,
    soundRef,
    themeRef,
    unmountedRef,
  ]);

  return {
    clockTapped,
    leadBusy,
    leadBusyRef,
    triggerThemeSwitch,
  };
}
