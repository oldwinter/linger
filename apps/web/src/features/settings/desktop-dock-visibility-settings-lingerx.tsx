import "@/app/library-surface.css";
import { useCallback, useEffect, useRef, useState } from "react";

import {
  desktopDockVisibility,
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

  useEffect(() => {
    if (!bridge) return;
    let mounted = true;
    let receivedPush = false;

    void bridge
      .getState()
      .then((initial) => {
        if (!mounted || receivedPush || !initial) return;
        setState(initial);
      })
      .catch(() => undefined);

    const off =
      typeof bridge.onState === "function"
        ? bridge.onState((next) => {
            if (!mounted || !next) return;
            receivedPush = true;
            revision.current += 1;
            setState(next);
            setFailed(false);
          })
        : undefined;

    return () => {
      mounted = false;
      off?.();
    };
  }, [bridge]);

  const toggle = useCallback(
    (hideDockOnClose: boolean) => {
      if (!bridge) return;
      setFailed(false);
      setSaving(true);
      const before = revision.current;
      bridge
        .update({ hideDockOnClose })
        .then((next) => {
          if (revision.current !== before) return;
          if (next) setState(next);
        })
        .catch(() => setFailed(true))
        .finally(() => setSaving(false));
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
        onChange={(event) => toggle(event.target.checked)}
        role="switch"
        type="checkbox"
      />
    </SettingRow>
  );
}
