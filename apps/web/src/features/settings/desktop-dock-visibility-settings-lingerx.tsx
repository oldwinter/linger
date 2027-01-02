import "@/app/library-surface.css";
import { useCallback, useEffect, useRef, useState } from "react";

import {
  desktopDockVisibility,
  invokeBridge,
  subscribeBridge,
  type DesktopDockVisibilityBridge,
  type DesktopDockVisibilityStateSnapshot,
} from "@/app/desktop-shell";
import { useT } from "@/i18n/use-translation";

import { dockVisibilityLingerxMessages as m } from "./desktop-dock-visibility-lingerx.messages";
import { SettingRow } from "./settings-ui";

/**
 * macOS-only General Settings row controlling whether closing the main window
 * hides the Dock icon so LingerX stays in the menu bar only.
 * Hidden on Windows, Linux, and pure Web browsers with zero console errors.
 */
export function DesktopDockVisibilitySettingsLingerx({
  className,
}: {
  readonly className?: string;
}) {
  const t = useT();
  const [bridge] = useState<DesktopDockVisibilityBridge | undefined>(
    desktopDockVisibility,
  );
  const [state, setState] = useState<
    DesktopDockVisibilityStateSnapshot | undefined
  >(undefined);
  const [saving, setSaving] = useState(false);
  const [failed, setFailed] = useState(false);
  const revision = useRef(0);
  const savingRef = useRef(false);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      savingRef.current = false;
    };
  }, []);

  useEffect(() => {
    if (!bridge) return;
    let active = true;
    const reqRev = revision.current;

    const off = subscribeBridge(() =>
      bridge.onState?.((next) => {
        if (!active || !next || typeof next !== "object") return;
        revision.current += 1;
        setState(next);
        setFailed(false);
      }),
    );

    void invokeBridge(() => bridge.getState())
      .then((initial) => {
        if (
          !active ||
          revision.current !== reqRev ||
          !initial ||
          typeof initial !== "object"
        ) {
          return;
        }
        revision.current += 1;
        setState(initial);
      })
      .catch(() => undefined);

    return () => {
      active = false;
      off();
    };
  }, [bridge]);

  const toggle = useCallback(
    async (hideDockOnClose: boolean) => {
      if (!bridge || savingRef.current) return;
      savingRef.current = true;
      setFailed(false);
      setSaving(true);
      const before = revision.current;
      try {
        const next = await invokeBridge(() =>
          bridge.update({ hideDockOnClose }),
        );
        if (
          mountedRef.current &&
          revision.current === before &&
          next &&
          typeof next === "object"
        ) {
          revision.current += 1;
          setState(next);
        }
      } catch {
        if (mountedRef.current) setFailed(true);
      } finally {
        savingRef.current = false;
        if (mountedRef.current) setSaving(false);
      }
    },
    [bridge],
  );

  if (!bridge || !state || !state.supported) return null;

  const title = t(m.title);

  return (
    <SettingRow
      className={className}
      data-testid="dock-visibility-settings"
      description={t(m.description)}
      footer={
        failed ? (
          <p className="mt-2 text-xs text-app-danger" role="alert">
            {t(m.saveFailed)}
          </p>
        ) : undefined
      }
      label={title}
    >
      <input
        aria-label={title}
        checked={state.hideDockOnClose}
        className="agent-connector-switch"
        data-testid="dock-visibility-switch"
        data-voice-risk="never"
        disabled={saving}
        onChange={(event) => void toggle(event.target.checked)}
        role="switch"
        type="checkbox"
      />
    </SettingRow>
  );
}
