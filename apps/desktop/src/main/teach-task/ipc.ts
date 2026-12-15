// Origin-checked IPC registration for Local Teach-a-Task.
// Zero runtime "electron" imports.
import { z } from "zod";

import { TEACH_TASK_IPC } from "../../shared/teach-task.js";
import { rejectForbiddenKeys } from "../desktop-ipc-sanitizers.js";
import type { ModuleContext } from "../modules.js";
import type {
  TeachTaskController,
  TeachTaskDesktopHost,
} from "./controller.js";

const startOptionsSchema = z
  .object({
    mode: z.enum(["isolated_browser", "native_ax", "hybrid"]).optional(),
    previewId: z.string().trim().min(1).max(128).optional(),
    initialUrl: z.string().trim().min(1).max(2_048).optional(),
  })
  .strict()
  .optional();

const previewIdSchema = z.union([z.string().trim().min(1).max(128), z.null()]);

const nativePointSchema = z
  .object({
    x: z.number().finite(),
    y: z.number().finite(),
    kind: z.enum(["click", "checkpoint"]).optional(),
  })
  .strict();

const manualStepSchema = z
  .object({
    kind: z.enum([
      "navigate",
      "click",
      "input",
      "select",
      "submit",
      "shortcut",
      "checkpoint",
    ]),
    appName: z.string().trim().min(1).max(80).optional(),
    windowTitle: z.string().trim().max(240).optional(),
    url: z.string().trim().max(2_048).optional(),
    targetLabel: z.string().trim().min(1).max(200),
    targetRole: z.string().trim().max(64).optional(),
    targetSelectorHint: z.string().trim().max(200).optional(),
    inputType: z.string().trim().max(40).optional(),
    inputKind: z
      .enum([
        "text",
        "secret_masked",
        "otp_masked",
        "search",
        "select",
        "checkbox",
        "date",
        "file",
      ])
      .optional(),
    value: z.string().max(400).optional(),
    isSecure: z.boolean().optional(),
  })
  .strict();

export interface RegisterTeachTaskDesktopIpcOptions {
  readonly handle: (
    channel: string,
    handler: (...args: unknown[]) => unknown,
  ) => void;
  readonly sendToWindow: (channel: string, payload: unknown) => void;
  readonly ctx: ModuleContext;
  readonly host?: TeachTaskDesktopHost;
}

function optionalTeachTaskHost(
  ctx: ModuleContext,
): TeachTaskDesktopHost | undefined {
  try {
    return ctx.get<TeachTaskController>("TeachTask");
  } catch {
    return undefined;
  }
}

export function registerTeachTaskDesktopIpc(
  options: RegisterTeachTaskDesktopIpcOptions,
): () => void {
  const { handle, sendToWindow, ctx } = options;
  const resolveHost = (): TeachTaskDesktopHost => {
    const host = options.host ?? optionalTeachTaskHost(ctx);
    if (!host) throw new Error("Teach-a-Task recorder is unavailable");
    return host;
  };

  handle(TEACH_TASK_IPC.getState, () => resolveHost().getState());

  handle(TEACH_TASK_IPC.startSession, (rawOptions) => {
    const parsed = startOptionsSchema.parse(
      rawOptions === undefined ? undefined : rejectForbiddenKeys(rawOptions),
    );
    return resolveHost().startSession(parsed);
  });

  handle(TEACH_TASK_IPC.pauseSession, () => resolveHost().pauseSession());

  handle(TEACH_TASK_IPC.resumeSession, () => resolveHost().resumeSession());

  handle(TEACH_TASK_IPC.stopSession, () => resolveHost().stopSession());

  handle(TEACH_TASK_IPC.discardSession, () => resolveHost().discardSession());

  handle(TEACH_TASK_IPC.attachPreviewView, (rawPreviewId) => {
    const parsed = previewIdSchema.parse(rawPreviewId);
    return resolveHost().attachPreviewView(parsed);
  });

  handle(TEACH_TASK_IPC.captureNativePoint, (rawPoint) => {
    const parsed = nativePointSchema.parse(rejectForbiddenKeys(rawPoint));
    return resolveHost().captureNativePoint(parsed);
  });

  handle(TEACH_TASK_IPC.recordManualStep, (rawStep) => {
    const parsed = manualStepSchema.parse(rejectForbiddenKeys(rawStep));
    return resolveHost().recordManualStep(parsed);
  });

  return ctx.bus.on("teach-task.changed", (snapshot) => {
    sendToWindow(TEACH_TASK_IPC.stateEvent, snapshot);
  });
}

export function registerTeachTaskIpc(
  handle: RegisterTeachTaskDesktopIpcOptions["handle"],
  sendToWindow: RegisterTeachTaskDesktopIpcOptions["sendToWindow"],
  ctx: ModuleContext,
): () => void {
  return registerTeachTaskDesktopIpc({ handle, sendToWindow, ctx });
}
