import type {
  CompiledRule,
  DeleteLastHourResult,
  RecallSearchQuery,
  RecallSearchResult,
  ScreenRecallConfig,
  ScreenRecallConfigPatch,
  ScreenRecallSnapshot,
  SentinelConfig,
  SentinelConfigPatch,
  SentinelRuleDraft,
  SentinelSnapshot,
  SentinelTriggerRecord,
  SentinelTriggerStatus,
} from "./types";

/**
 * Typed Desktop bridge interface for Ambient Sentinel & 100% Local Screen Recall.
 * Wave-2 wiring mounts `window.lingerDesktop.ambientSentinel` and
 * `window.lingerDesktop.screenRecall` backed by Desktop IPC handlers.
 */
export interface AmbientSentinelBridge {
  getSnapshot(): Promise<SentinelSnapshot>;
  updateConfig(patch: SentinelConfigPatch): Promise<SentinelConfig>;
  addRule(rule: SentinelRuleDraft): Promise<CompiledRule>;
  toggleRule(ruleId: string, enabled: boolean): Promise<CompiledRule | null>;
  removeRule(ruleId: string): Promise<boolean>;
  pause(durationMs?: number): Promise<void>;
  resume(): Promise<void>;
  updateTriggerStatus(
    triggerId: string,
    status: SentinelTriggerStatus,
  ): Promise<SentinelTriggerRecord | null>;
}

export interface ScreenRecallBridge {
  getSnapshot(): Promise<ScreenRecallSnapshot>;
  updateConfig(patch: ScreenRecallConfigPatch): Promise<ScreenRecallConfig>;
  search(query: RecallSearchQuery): Promise<RecallSearchResult>;
  addBlockedApp(appName: string): Promise<ScreenRecallConfig>;
  removeBlockedApp(appName: string): Promise<ScreenRecallConfig>;
  addBlockedTitlePattern(pattern: string): Promise<ScreenRecallConfig>;
  removeBlockedTitlePattern(pattern: string): Promise<ScreenRecallConfig>;
  pause(durationMs?: number): Promise<void>;
  resume(): Promise<void>;
  deleteLastHour(): Promise<DeleteLastHourResult>;
  deleteRecord(recordId: string): Promise<boolean>;
}

export interface AmbientRecallApi {
  readonly isAvailable: () => boolean;
  readonly sentinel: AmbientSentinelBridge;
  readonly screenRecall: ScreenRecallBridge;
}

interface DesktopAmbientWindow {
  readonly lingerDesktop?: {
    readonly ambientSentinel?: AmbientSentinelBridge;
    readonly screenRecall?: ScreenRecallBridge;
  };
}

function readDesktopBridges(): {
  readonly sentinel?: AmbientSentinelBridge;
  readonly screenRecall?: ScreenRecallBridge;
} {
  if (typeof window === "undefined") return {};
  const desktop = (window as DesktopAmbientWindow).lingerDesktop;
  return {
    sentinel: desktop?.ambientSentinel,
    screenRecall: desktop?.screenRecall,
  };
}

function unavailableError(surface: string): Error {
  return new Error(
    `${surface} is only available inside the LingerX Desktop app.`,
  );
}

/**
 * Default runtime adapter reading the Electron preload bridge (`window.lingerDesktop`).
 * Never persists state in browser storage and never uploads screen or sentinel state to remote APIs.
 */
export function createDesktopAmbientRecallApi(): AmbientRecallApi {
  return {
    isAvailable: () => {
      const bridges = readDesktopBridges();
      return Boolean(bridges.sentinel && bridges.screenRecall);
    },
    sentinel: {
      getSnapshot: async () => {
        const bridge = readDesktopBridges().sentinel;
        if (!bridge) throw unavailableError("Ambient Sentinel");
        return bridge.getSnapshot();
      },
      updateConfig: async (patch) => {
        const bridge = readDesktopBridges().sentinel;
        if (!bridge) throw unavailableError("Ambient Sentinel");
        return bridge.updateConfig(patch);
      },
      addRule: async (rule) => {
        const bridge = readDesktopBridges().sentinel;
        if (!bridge) throw unavailableError("Ambient Sentinel");
        return bridge.addRule(rule);
      },
      toggleRule: async (ruleId, enabled) => {
        const bridge = readDesktopBridges().sentinel;
        if (!bridge) throw unavailableError("Ambient Sentinel");
        return bridge.toggleRule(ruleId, enabled);
      },
      removeRule: async (ruleId) => {
        const bridge = readDesktopBridges().sentinel;
        if (!bridge) throw unavailableError("Ambient Sentinel");
        return bridge.removeRule(ruleId);
      },
      pause: async (durationMs) => {
        const bridge = readDesktopBridges().sentinel;
        if (!bridge) throw unavailableError("Ambient Sentinel");
        return bridge.pause(durationMs);
      },
      resume: async () => {
        const bridge = readDesktopBridges().sentinel;
        if (!bridge) throw unavailableError("Ambient Sentinel");
        return bridge.resume();
      },
      updateTriggerStatus: async (triggerId, status) => {
        const bridge = readDesktopBridges().sentinel;
        if (!bridge) throw unavailableError("Ambient Sentinel");
        return bridge.updateTriggerStatus(triggerId, status);
      },
    },
    screenRecall: {
      getSnapshot: async () => {
        const bridge = readDesktopBridges().screenRecall;
        if (!bridge) throw unavailableError("Screen Recall");
        return bridge.getSnapshot();
      },
      updateConfig: async (patch) => {
        const bridge = readDesktopBridges().screenRecall;
        if (!bridge) throw unavailableError("Screen Recall");
        return bridge.updateConfig(patch);
      },
      search: async (query) => {
        const bridge = readDesktopBridges().screenRecall;
        if (!bridge) throw unavailableError("Screen Recall");
        return bridge.search(query);
      },
      addBlockedApp: async (appName) => {
        const bridge = readDesktopBridges().screenRecall;
        if (!bridge) throw unavailableError("Screen Recall");
        return bridge.addBlockedApp(appName);
      },
      removeBlockedApp: async (appName) => {
        const bridge = readDesktopBridges().screenRecall;
        if (!bridge) throw unavailableError("Screen Recall");
        return bridge.removeBlockedApp(appName);
      },
      addBlockedTitlePattern: async (pattern) => {
        const bridge = readDesktopBridges().screenRecall;
        if (!bridge) throw unavailableError("Screen Recall");
        return bridge.addBlockedTitlePattern(pattern);
      },
      removeBlockedTitlePattern: async (pattern) => {
        const bridge = readDesktopBridges().screenRecall;
        if (!bridge) throw unavailableError("Screen Recall");
        return bridge.removeBlockedTitlePattern(pattern);
      },
      pause: async (durationMs) => {
        const bridge = readDesktopBridges().screenRecall;
        if (!bridge) throw unavailableError("Screen Recall");
        return bridge.pause(durationMs);
      },
      resume: async () => {
        const bridge = readDesktopBridges().screenRecall;
        if (!bridge) throw unavailableError("Screen Recall");
        return bridge.resume();
      },
      deleteLastHour: async () => {
        const bridge = readDesktopBridges().screenRecall;
        if (!bridge) throw unavailableError("Screen Recall");
        return bridge.deleteLastHour();
      },
      deleteRecord: async (recordId) => {
        const bridge = readDesktopBridges().screenRecall;
        if (!bridge) throw unavailableError("Screen Recall");
        return bridge.deleteRecord(recordId);
      },
    },
  };
}
