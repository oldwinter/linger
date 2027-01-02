import { useEffect } from "react";

import {
  desktopInterfaceMode,
  invokeBridge,
  subscribeBridge,
  type DesktopInterfaceMode,
} from "@/app/desktop-shell";

function isDesktopInterfaceMode(value: unknown): value is DesktopInterfaceMode {
  return value === "simple" || value === "expert";
}

/**
 * Synchronizes the active workspace interface mode with the Desktop tray menu
 * bridge (`window.lingerDesktop.interfaceMode`), guarding every preload call
 * and unsubscribe against synchronous throws, malformed payloads, and races.
 */
export function useDesktopInterfaceModeSync(
  desktopMode: DesktopInterfaceMode,
  chooseInterfaceMode: (mode: DesktopInterfaceMode) => void,
): void {
  useEffect(() => {
    const api = desktopInterfaceMode();
    if (!api) return;
    void invokeBridge(() => api.report(desktopMode)).catch(() => undefined);
  }, [desktopMode]);

  useEffect(() => {
    const api = desktopInterfaceMode();
    if (!api) return;
    let cancelled = false;
    const unsubscribe = subscribeBridge(() =>
      api.onSet((mode) => {
        if (cancelled || !isDesktopInterfaceMode(mode)) return;
        chooseInterfaceMode(mode);
        if (typeof api.ackPending === "function") {
          void invokeBridge(() => api.ackPending!(mode)).catch(() => undefined);
        }
      }),
    );
    if (
      typeof api.peekPending === "function" &&
      typeof api.ackPending === "function"
    ) {
      void invokeBridge(() => api.peekPending!())
        .then((pending) => {
          if (!cancelled && isDesktopInterfaceMode(pending)) {
            chooseInterfaceMode(pending);
            void invokeBridge(() => api.ackPending!(pending)).catch(
              () => undefined,
            );
          }
        })
        .catch(() => undefined);
    } else if (typeof api.consumePending === "function") {
      void invokeBridge(() => api.consumePending!())
        .then((pending) => {
          if (!cancelled && isDesktopInterfaceMode(pending)) {
            chooseInterfaceMode(pending);
          }
        })
        .catch(() => undefined);
    }
    return () => {
      cancelled = true;
      unsubscribe();
      void invokeBridge(() => api.report(null)).catch(() => undefined);
    };
  }, [chooseInterfaceMode]);
}
