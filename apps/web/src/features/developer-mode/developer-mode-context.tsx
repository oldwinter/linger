import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useState,
  type ReactNode,
} from "react";

import { isImeComposition } from "@/lib/ime";
import { hasOpenModalDialog } from "@/lib/modal-presence";

import {
  useDeveloperModeStore,
  type DeveloperModeState,
} from "./developer-mode-store";

export type DeveloperDebugTab = "traces" | "runtime" | "events";

export interface DeveloperTraceTarget {
  readonly id: string;
  readonly roomId: string;
  readonly messageId?: string;
  readonly runId?: string;
  readonly agentName: string;
  readonly title?: string;
  readonly createdAt?: string;
}

const MAX_RECENT_TRACES = 50;

export interface DeveloperModeContextValue {
  readonly state: DeveloperModeState;
  readonly saving: boolean;
  readonly error: string | null;
  readonly setEnabled: (enabled: boolean) => Promise<boolean>;
  readonly setCdpEnabled: (cdpEnabled: boolean) => Promise<boolean>;
  readonly setCdpPort: (cdpPort: number) => Promise<boolean>;
  readonly retryLoad: () => void;
  readonly openDevTools: ReturnType<
    typeof useDeveloperModeStore
  >["openDevTools"];
  readonly debugPanelOpen: boolean;
  readonly activeTab: DeveloperDebugTab;
  readonly selectedTrace: DeveloperTraceTarget | null;
  readonly recentTraces: readonly DeveloperTraceTarget[];
  readonly openDebugPanel: (tab?: DeveloperDebugTab) => void;
  readonly closeDebugPanel: () => void;
  readonly setActiveTab: (tab: DeveloperDebugTab) => void;
  readonly openTraceTarget: (target: DeveloperTraceTarget) => void;
  readonly selectTraceTarget: (target: DeveloperTraceTarget | null) => void;
}

const DeveloperModeContext = createContext<DeveloperModeContextValue | null>(
  null,
);

function isEditableTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  if (target.isContentEditable) return true;
  const tag = target.tagName;
  return tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT";
}

export function DeveloperModeProvider({
  children,
}: {
  readonly children: ReactNode;
}) {
  const store = useDeveloperModeStore();
  const [rawDebugPanelOpen, setRawDebugPanelOpen] = useState(false);
  const [activeTab, setActiveTab] = useState<DeveloperDebugTab>("traces");
  const [selectedTrace, setSelectedTrace] =
    useState<DeveloperTraceTarget | null>(null);
  const [recentTraces, setRecentTraces] = useState<
    readonly DeveloperTraceTarget[]
  >([]);

  // Strictly gate drawer visibility on Developer Mode being enabled (P1-9).
  const debugPanelOpen = store.state.enabled && rawDebugPanelOpen;

  // When Developer Mode is turned off, immediately close drawer & clear selection
  // so in-flight trace/instruction queries abort cleanly on unmount.
  useEffect(() => {
    if (store.state.enabled) return;
    setRawDebugPanelOpen(false);
    setSelectedTrace(null);
  }, [store.state.enabled]);

  const recordTrace = useCallback((target: DeveloperTraceTarget) => {
    setRecentTraces((previous) => {
      const filtered = previous.filter((item) => item.id !== target.id);
      return [target, ...filtered].slice(0, MAX_RECENT_TRACES);
    });
  }, []);

  const openDebugPanel = useCallback(
    (tab?: DeveloperDebugTab) => {
      if (!store.state.enabled) return;
      if (tab) setActiveTab(tab);
      setRawDebugPanelOpen(true);
    },
    [store.state.enabled],
  );

  const closeDebugPanel = useCallback(() => {
    setRawDebugPanelOpen(false);
  }, []);

  const openTraceTarget = useCallback(
    (target: DeveloperTraceTarget) => {
      if (!store.state.enabled) return;
      recordTrace(target);
      setSelectedTrace(target);
      setActiveTab("traces");
      setRawDebugPanelOpen(true);
    },
    [recordTrace, store.state.enabled],
  );

  // Cmd/Ctrl + Shift + D toggles the Developer Debug Panel when Developer Mode is enabled.
  useEffect(() => {
    if (!store.state.enabled) return;
    function onKeyDown(event: KeyboardEvent) {
      if (
        event.defaultPrevented ||
        isImeComposition(event) ||
        !(event.metaKey || event.ctrlKey) ||
        !event.shiftKey ||
        event.altKey ||
        event.key.toLowerCase() !== "d"
      ) {
        return;
      }
      if (isEditableTarget(event.target)) return;
      if (!debugPanelOpen && hasOpenModalDialog()) return;
      event.preventDefault();
      setRawDebugPanelOpen((open) => !open);
    }
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [debugPanelOpen, store.state.enabled]);

  const value = useMemo<DeveloperModeContextValue>(
    () => ({
      state: store.state,
      saving: store.saving,
      error: store.error,
      setEnabled: store.setEnabled,
      setCdpEnabled: store.setCdpEnabled,
      setCdpPort: store.setCdpPort,
      retryLoad: store.retryLoad,
      openDevTools: store.openDevTools,
      debugPanelOpen,
      activeTab,
      selectedTrace,
      recentTraces,
      openDebugPanel,
      closeDebugPanel,
      setActiveTab,
      openTraceTarget,
      selectTraceTarget: setSelectedTrace,
    }),
    [
      activeTab,
      closeDebugPanel,
      debugPanelOpen,
      openDebugPanel,
      openTraceTarget,
      recentTraces,
      selectedTrace,
      store.error,
      store.openDevTools,
      store.retryLoad,
      store.saving,
      store.setCdpEnabled,
      store.setCdpPort,
      store.setEnabled,
      store.state,
    ],
  );

  return <DeveloperModeContext value={value}>{children}</DeveloperModeContext>;
}

export function useOptionalDeveloperMode(): DeveloperModeContextValue | null {
  return useContext(DeveloperModeContext);
}

export function useDeveloperMode(): DeveloperModeContextValue {
  const ctx = useContext(DeveloperModeContext);
  if (!ctx) {
    throw new Error(
      "useDeveloperMode must be used within DeveloperModeProvider",
    );
  }
  return ctx;
}
