import {
  type RefObject,
  useCallback,
  useEffect,
  useRef,
  useState,
} from "react";

import type { ResolvedTheme } from "@/app/theme";
import type { Translate } from "@/i18n/language";

import { FactoryChoreographyController } from "./factory-choreography";
import {
  readFactoryPrefs,
  resolveEffectiveReducedMotion,
  writeFactoryPrefs,
  type WorkItemsFactoryPrefs,
} from "./factory-prefs";
import {
  createFactorySoundController,
  type FactorySoundController,
} from "./factory-sound";

export interface UseFactoryRuntimeOptions {
  readonly documentVisible: boolean;
  readonly flightLayerRef: RefObject<HTMLDivElement | null>;
  readonly particleCanvasRef: RefObject<HTMLCanvasElement | null>;
  readonly resolvedTheme: ResolvedTheme;
  readonly rootRef: RefObject<HTMLElement | null>;
  readonly systemReducedMotion: boolean;
  readonly t: Translate;
}

export function useFactoryRuntime({
  documentVisible,
  flightLayerRef,
  particleCanvasRef,
  resolvedTheme,
  rootRef,
  systemReducedMotion,
  t,
}: UseFactoryRuntimeOptions) {
  const [prefs, setPrefs] = useState<WorkItemsFactoryPrefs>(() =>
    readFactoryPrefs(),
  );
  const effectiveReducedMotion = resolveEffectiveReducedMotion(
    prefs,
    systemReducedMotion,
  );
  const isDemoMode = prefs.runMode === "demo";

  const [shippedPopped, setShippedPopped] = useState(false);
  const [liveClockNow, setLiveClockNow] = useState<Date>(() => new Date());

  const soundRef = useRef<FactorySoundController | null>(null);
  const choreographyRef = useRef<FactoryChoreographyController | null>(null);
  const prefsRef = useRef(prefs);
  const reducedMotionRef = useRef(effectiveReducedMotion);
  const themeRef = useRef(resolvedTheme);
  const tRef = useRef(t);
  const unmountedRef = useRef(false);

  useEffect(() => {
    prefsRef.current = prefs;
    reducedMotionRef.current = effectiveReducedMotion;
    themeRef.current = resolvedTheme;
    tRef.current = t;
  }, [effectiveReducedMotion, prefs, resolvedTheme, t]);

  useEffect(() => {
    const controller = createFactorySoundController(() => {
      setPrefs((current) => {
        if (!current.soundEnabled) return current;
        const next = { ...current, soundEnabled: false };
        writeFactoryPrefs(next);
        return next;
      });
    });
    soundRef.current = controller;
    controller.setEnabled(prefsRef.current.soundEnabled);
    return () => {
      controller.dispose();
      soundRef.current = null;
    };
  }, []);

  useEffect(() => {
    soundRef.current?.setEnabled(prefs.soundEnabled);
  }, [prefs.soundEnabled]);

  useEffect(() => {
    unmountedRef.current = false;
    const ctrl = new FactoryChoreographyController();
    choreographyRef.current = ctrl;
    ctrl.attach(
      rootRef.current,
      flightLayerRef.current,
      particleCanvasRef.current,
    );
    ctrl.configure({
      pauseWhenHidden: prefsRef.current.pauseWhenHidden,
      reducedMotion: reducedMotionRef.current,
      speed: prefsRef.current.speed,
    });
    const handleResize = () => ctrl.resizeCanvas();
    window.addEventListener("resize", handleResize);
    return () => {
      unmountedRef.current = true;
      window.removeEventListener("resize", handleResize);
      ctrl.dispose();
      choreographyRef.current = null;
    };
  }, [flightLayerRef, particleCanvasRef, rootRef]);

  useEffect(() => {
    choreographyRef.current?.configure({
      pauseWhenHidden: prefs.pauseWhenHidden,
      reducedMotion: effectiveReducedMotion,
      speed: prefs.speed,
    });
  }, [effectiveReducedMotion, prefs.pauseWhenHidden, prefs.speed]);

  useEffect(() => {
    if (isDemoMode) return undefined;
    if (prefs.pauseWhenHidden && !documentVisible) return undefined;
    setLiveClockNow(new Date());
    const id = window.setInterval(() => setLiveClockNow(new Date()), 15_000);
    return () => window.clearInterval(id);
  }, [documentVisible, isDemoMode, prefs.pauseWhenHidden]);

  const updatePrefs = useCallback((patch: Partial<WorkItemsFactoryPrefs>) => {
    setPrefs((current) => {
      const next: WorkItemsFactoryPrefs = { ...current, ...patch };
      writeFactoryPrefs(next);
      return next;
    });
    if (patch.soundEnabled === true) {
      soundRef.current?.setEnabled(true);
      soundRef.current?.playApprove(2);
    }
  }, []);

  const popShippedKpi = useCallback(() => {
    if (reducedMotionRef.current) return;
    setShippedPopped(false);
    requestAnimationFrame(() => {
      if (unmountedRef.current) return;
      setShippedPopped(true);
      window.setTimeout(() => {
        if (!unmountedRef.current) setShippedPopped(false);
      }, 240);
    });
  }, []);

  return {
    choreographyRef,
    effectiveReducedMotion,
    isDemoMode,
    liveClockNow,
    popShippedKpi,
    prefs,
    prefsRef,
    reducedMotionRef,
    shippedPopped,
    soundRef,
    tRef,
    themeRef,
    unmountedRef,
    updatePrefs,
  };
}
