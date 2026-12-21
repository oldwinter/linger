import { z } from "zod";

import {
  DEFAULT_DEVELOPER_CDP_PORT,
  DEVELOPER_MODE_IPC,
  MAX_DEVELOPER_CDP_PORT,
  MIN_DEVELOPER_CDP_PORT,
  type DesktopCdpRuntimeStatus,
  type DesktopDeveloperModeState,
  type DesktopOpenDevToolsResult,
} from "../shared/developer-mode-api.js";
import {
  DEFAULT_DEVELOPER_MODE_CONFIG,
  buildDeveloperModeState,
  probeLoopbackCdpEndpoint,
  type PersistedDeveloperModeConfig,
} from "./developer-mode.js";
import type { ModuleContext } from "./modules.js";

const developerModePatchInput = z
  .object({
    enabled: z.boolean().optional(),
    cdpEnabled: z.boolean().optional(),
    cdpPort: z
      .number()
      .int()
      .min(MIN_DEVELOPER_CDP_PORT)
      .max(MAX_DEVELOPER_CDP_PORT)
      .optional(),
  })
  .strict();

export interface DesktopDeveloperModeHost {
  readonly initialCdpRuntime: DesktopCdpRuntimeStatus;
  readonly openDevTools?: () => boolean;
  readonly probeCdpPort?: (
    port: number,
    options?: { readonly signal?: AbortSignal },
  ) => Promise<DesktopCdpRuntimeStatus["bindState"]>;
}

export function registerDeveloperModeIpc(
  ctx: ModuleContext,
  handleMainFrame: (
    channel: string,
    handler: (...args: unknown[]) => unknown,
  ) => void,
  sendToWindow: (channel: string, payload: unknown) => void,
  host: DesktopDeveloperModeHost,
): () => void {
  let cdpRuntime: DesktopCdpRuntimeStatus = host.initialCdpRuntime;
  let disposed = false;
  const probeAbortController = new AbortController();

  const readSaved = (): PersistedDeveloperModeConfig => {
    const stored = ctx.config.get().developerMode;
    return {
      enabled: stored?.enabled ?? DEFAULT_DEVELOPER_MODE_CONFIG.enabled,
      cdpEnabled:
        stored?.cdpEnabled ?? DEFAULT_DEVELOPER_MODE_CONFIG.cdpEnabled,
      cdpPort: stored?.cdpPort ?? DEFAULT_DEVELOPER_CDP_PORT,
    };
  };

  const readState = (): DesktopDeveloperModeState => {
    const clientId = ctx.config.get().installId ?? ctx.config.ensureInstallId();
    return buildDeveloperModeState({
      saved: readSaved(),
      clientId,
      cdpRuntime,
      devToolsAvailable: typeof host.openDevTools === "function",
    });
  };

  const emitState = (): void => {
    if (disposed) return;
    sendToWindow(DEVELOPER_MODE_IPC.developerModeStateEvent, readState());
  };

  handleMainFrame(DEVELOPER_MODE_IPC.developerModeGetState, () => readState());

  handleMainFrame(DEVELOPER_MODE_IPC.developerModeUpdate, (rawPatch) => {
    const parsed = developerModePatchInput.parse(rawPatch);
    const current = readSaved();
    const next: PersistedDeveloperModeConfig = {
      enabled: parsed.enabled ?? current.enabled,
      cdpEnabled: parsed.cdpEnabled ?? current.cdpEnabled,
      cdpPort: parsed.cdpPort ?? current.cdpPort,
    };
    ctx.config.update({ developerMode: next });
    const state = readState();
    emitState();
    return state;
  });

  handleMainFrame(
    DEVELOPER_MODE_IPC.developerModeOpenDevTools,
    (): DesktopOpenDevToolsResult => {
      if (typeof host.openDevTools !== "function") {
        return { ok: false, reason: "unsupported" };
      }
      const opened = host.openDevTools();
      return opened
        ? { ok: true }
        : { ok: false, reason: "window_unavailable" };
    },
  );

  // Non-blocking pure loopback self-check when CDP was activated at startup.
  if (cdpRuntime.active && cdpRuntime.port !== undefined) {
    const probe = host.probeCdpPort ?? probeLoopbackCdpEndpoint;
    const port = cdpRuntime.port;
    void probe(port, { signal: probeAbortController.signal })
      .then((bindState) => {
        if (disposed) return;
        cdpRuntime = { ...cdpRuntime, bindState };
        emitState();
      })
      .catch(() => {
        if (disposed) return;
        cdpRuntime = { ...cdpRuntime, bindState: "probe_failed" };
        emitState();
      });
  }

  return () => {
    disposed = true;
    probeAbortController.abort();
  };
}
