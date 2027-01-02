import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type Dispatch,
  type RefObject,
  type SetStateAction,
} from "react";

import {
  invokeBridge,
  subscribeBridge,
  type DesktopPointChatApi,
  type DesktopPointChatSettingsPatch,
} from "@/app/desktop-shell";
import { useT } from "@/i18n/use-translation";

import { pointChatSettingsMessages as m } from "./point-chat-settings.messages";
import {
  BARE_MODIFIER_KEYS,
  captureAcceleratorFromEvent,
  normalizePointChatSettingsState,
  type NormalizedPointChatSettingsState,
} from "./point-chat-settings-model";

export interface UsePointChatSettingsBridgeResult {
  readonly settingsState: NormalizedPointChatSettingsState | null;
  readonly loadError: boolean;
  readonly saving: boolean;
  readonly error: string | null;
  readonly setError: Dispatch<SetStateAction<string | null>>;
  readonly recording: boolean;
  readonly setRecording: Dispatch<SetStateAction<boolean>>;
  readonly loadSettings: () => void;
  readonly applyPatch: (
    patch: DesktopPointChatSettingsPatch,
  ) => Promise<boolean>;
  readonly mountedRef: RefObject<boolean>;
}

function usePointChatShortcutRecorder({
  applyPatch,
  bridge,
  recording,
  setError,
  setRecording,
}: {
  readonly applyPatch: (
    patch: DesktopPointChatSettingsPatch,
  ) => Promise<boolean>;
  readonly bridge: DesktopPointChatApi | undefined;
  readonly recording: boolean;
  readonly setError: Dispatch<SetStateAction<string | null>>;
  readonly setRecording: Dispatch<SetStateAction<boolean>>;
}): void {
  const t = useT();
  useEffect(() => {
    if (!recording || !bridge) return;
    function onKeyDown(event: KeyboardEvent) {
      if (event.repeat || event.isComposing || event.keyCode === 229) return;
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        setError(null);
        setRecording(false);
        return;
      }
      if (BARE_MODIFIER_KEYS.has(event.key)) return;
      event.preventDefault();
      event.stopPropagation();
      const accelerator = captureAcceleratorFromEvent(event);
      if (!accelerator) {
        setError(t(m.shortcutRequiresModifier));
        return;
      }
      setRecording(false);
      void applyPatch({ shortcut: accelerator, enabled: true });
    }
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [applyPatch, bridge, recording, setError, setRecording, t]);
}

/**
 * Shared Desktop `window.lingerDesktop.pointChat` state, subscription, write
 * lock, and shortcut-capture hook used by both PointChatSettingsPage and
 * PointChatSettingsCard.
 */
export function usePointChatSettingsBridge(
  inDesktop: boolean,
  bridge: DesktopPointChatApi | undefined,
): UsePointChatSettingsBridgeResult {
  const t = useT();
  const [settingsState, setSettingsState] =
    useState<NormalizedPointChatSettingsState | null>(null);
  const [loadError, setLoadError] = useState(false);
  const [recording, setRecording] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const mountedRef = useRef(true);
  const loadSeqRef = useRef(0);
  const savingRef = useRef(false);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      loadSeqRef.current += 1;
    };
  }, []);

  const applyLoadedState = useCallback((raw: unknown): boolean => {
    const normalized = normalizePointChatSettingsState(raw);
    if (!normalized) return false;
    setSettingsState(normalized);
    setLoadError(false);
    return true;
  }, []);

  const loadSettings = useCallback(() => {
    if (!inDesktop || !bridge) return;
    const reqSeq = ++loadSeqRef.current;
    setLoadError(false);
    void invokeBridge(() => bridge.getSettings())
      .then((raw) => {
        if (mountedRef.current && reqSeq === loadSeqRef.current) {
          if (!applyLoadedState(raw)) setLoadError(true);
        }
      })
      .catch(() => {
        if (mountedRef.current && reqSeq === loadSeqRef.current) {
          setLoadError(true);
        }
      });
  }, [applyLoadedState, bridge, inDesktop]);

  useEffect(() => {
    if (!inDesktop || !bridge) return;
    let active = true;
    const unsubscribe = subscribeBridge(() =>
      bridge.onSettingsChanged?.((raw) => {
        if (active && applyLoadedState(raw)) loadSeqRef.current += 1;
      }),
    );
    loadSettings();
    return () => {
      active = false;
      loadSeqRef.current += 1;
      unsubscribe();
    };
  }, [applyLoadedState, bridge, inDesktop, loadSettings]);

  const applyPatch = useCallback(
    async (patch: DesktopPointChatSettingsPatch): Promise<boolean> => {
      if (!bridge || savingRef.current) return false;
      savingRef.current = true;
      setSaving(true);
      setError(null);
      try {
        const normalized = normalizePointChatSettingsState(
          await invokeBridge(() => bridge.updateSettings(patch)),
        );
        if (!normalized) {
          if (mountedRef.current) setError(t(m.saveFailed));
          return false;
        }
        if (mountedRef.current) {
          loadSeqRef.current += 1;
          setSettingsState(normalized);
        }
        return true;
      } catch {
        if (mountedRef.current) setError(t(m.saveFailed));
        return false;
      } finally {
        savingRef.current = false;
        if (mountedRef.current) setSaving(false);
      }
    },
    [bridge, t],
  );

  usePointChatShortcutRecorder({
    applyPatch,
    bridge,
    recording,
    setError,
    setRecording,
  });

  return {
    settingsState,
    loadError,
    saving,
    error,
    setError,
    recording,
    setRecording,
    loadSettings,
    applyPatch,
    mountedRef,
  };
}
