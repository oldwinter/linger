import { IPC } from "../../shared/api.js";
import {
  parseWorldRadioDesktopState,
  parseWorldRadioRecallPayload,
} from "../../shared/world-radio.js";
import { rejectForbiddenKeys } from "../desktop-ipc-sanitizers.js";
import type { ModuleContext } from "../modules.js";
import type { WorldRadioHost, WorldRadioModule } from "./index.js";

export interface RegisterWorldRadioIpcOptions {
  readonly handle: (
    channel: string,
    handler: (...args: unknown[]) => unknown,
  ) => void;
  readonly sendToWindow: (channel: string, payload: unknown) => void;
  readonly ctx: ModuleContext;
  readonly host?: WorldRadioHost;
}

function optionalWorldRadio(ctx: ModuleContext): WorldRadioHost | undefined {
  try {
    return ctx.get<WorldRadioModule>("WorldRadio");
  } catch {
    return undefined;
  }
}

export function registerWorldRadioIpc(
  options: RegisterWorldRadioIpcOptions,
): () => void {
  const { handle, sendToWindow, ctx } = options;
  const resolveHost = (): WorldRadioHost | undefined =>
    options.host ?? optionalWorldRadio(ctx);

  handle(IPC.worldRadioGetBridge, () => {
    return resolveHost()?.getBridge() ?? null;
  });

  handle(IPC.worldRadioSyncState, (rawState) => {
    const parsed = parseWorldRadioDesktopState(rejectForbiddenKeys(rawState));
    resolveHost()?.syncState(parsed);
  });

  handle(IPC.worldRadioNotifyRecall, (rawPayload) => {
    const parsed = parseWorldRadioRecallPayload(
      rejectForbiddenKeys(rawPayload),
    );
    resolveHost()?.notifyBreakRecall(parsed);
  });

  const offCommand = ctx.bus.on("world-radio.command", (command) => {
    sendToWindow(IPC.worldRadioCommandEvent, command);
  });
  const offPower = ctx.bus.on("world-radio.power", (event) => {
    sendToWindow(IPC.worldRadioPowerEvent, event);
  });

  return () => {
    offCommand();
    offPower();
  };
}
