import { IPC } from "../shared/api.js";
import type { DeferredBackgroundUpgradeState } from "../shared/api.js";
import type { ComputerDaemonModule } from "./computer-daemon.js";
import type * as DeferredUpgrade from "./deferred-background-upgrade.js";
import type { Module, ModuleContext } from "./modules.js";
import type { UpdaterModule } from "./updater.js";
import { redactDiagnostics } from "./diagnostics-redaction.js";

export function readDeferredUpgradeState(
  deferredUpgrade:
    | DeferredUpgrade.DeferredBackgroundUpgradeCoordinator
    | undefined,
  daemon: ComputerDaemonModule,
): DeferredBackgroundUpgradeState {
  return (
    deferredUpgrade?.state() ?? {
      phase: "idle",
      mode: "natural_idle",
      activeOperations: daemon.running(),
      activeModelInvokes:
        typeof daemon.modelInvokes === "function" ? daemon.modelInvokes() : 0,
      pendingComponents: [],
    }
  );
}

export async function runRollbackToPreviousVersion(
  ctx: ModuleContext,
  updater: UpdaterModule,
  sanitizeErrorForRenderer: (error: unknown) => string,
) {
  if (typeof updater.rollbackToPreviousVersion !== "function") {
    return {
      ok: false,
      code: "not_available",
      message: "Version rollback is not available in this installation.",
    } as const;
  }
  try {
    return await updater.rollbackToPreviousVersion();
  } catch (error) {
    ctx.log.warn("ipc.rollback_failed", {
      error: redactDiagnostics(String(error)),
    });
    return {
      ok: false,
      code: "rollback_failed",
      message: sanitizeErrorForRenderer(error),
    } as const;
  }
}

export function registerDeferredUpgradeIpc(options: {
  readonly ctx: ModuleContext;
  readonly daemon: ComputerDaemonModule;
  readonly optionalModule: <T extends Module>(name: string) => T | undefined;
  readonly handle: (
    channel: string,
    handler: (...args: unknown[]) => unknown,
  ) => void;
  readonly sendToWindow: (channel: string, payload: unknown) => void;
}): () => void {
  const { ctx, daemon, optionalModule, handle, sendToWindow } = options;
  const deferredUpgrade =
    optionalModule<DeferredUpgrade.DeferredBackgroundUpgradeCoordinator>(
      "DeferredBackgroundUpgrade",
    );
  const state = () => readDeferredUpgradeState(deferredUpgrade, daemon);
  handle(IPC.updateDeferredState, () => state());
  handle(IPC.updateDeferredDrain, () => {
    deferredUpgrade?.requestDrainAndSwitch();
  });
  handle(IPC.updateDeferredCancelDrain, () => {
    deferredUpgrade?.cancelDrain();
  });
  handle(IPC.updateDeferredForceSwitch, async () => {
    await deferredUpgrade?.forceSwitchNow();
  });
  return ctx.bus.on("deferred-upgrade.changed", () => {
    sendToWindow(IPC.updateDeferredStateEvent, state());
  });
}
