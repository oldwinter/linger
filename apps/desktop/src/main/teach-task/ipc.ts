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

const MIN_SCREEN_COORD = -100_000;
const MAX_SCREEN_COORD = 100_000;

const noNullChars = (value: string): boolean => !value.includes("\u0000");

function isSafeHttpUrl(raw: string): boolean {
  if (!noNullChars(raw)) return false;
  try {
    const parsed = new URL(raw);
    return parsed.protocol === "http:" || parsed.protocol === "https:";
  } catch {
    return false;
  }
}

const safeText = (max: number) =>
  z.string().trim().max(max).refine(noNullChars, "Must not contain NUL bytes");

const safeNonEmptyText = (max: number) =>
  z
    .string()
    .trim()
    .min(1)
    .max(max)
    .refine(noNullChars, "Must not contain NUL bytes");

const safeHttpUrl = z
  .string()
  .trim()
  .min(1)
  .max(2_048)
  .refine(isSafeHttpUrl, "URL must be a valid http or https URL");

const startOptionsSchema = z
  .object({
    mode: z.enum(["isolated_browser", "native_ax", "hybrid"]).optional(),
    previewId: safeNonEmptyText(128).optional(),
    initialUrl: safeHttpUrl.optional(),
  })
  .strict()
  .optional();

const previewIdSchema = z.union([safeNonEmptyText(128), z.null()]);

const screenCoordSchema = z
  .number()
  .finite()
  .min(MIN_SCREEN_COORD)
  .max(MAX_SCREEN_COORD);

const nativePointSchema = z
  .object({
    x: screenCoordSchema,
    y: screenCoordSchema,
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
    appName: safeNonEmptyText(80).optional(),
    windowTitle: safeText(240).optional(),
    url: safeHttpUrl.optional(),
    targetLabel: safeNonEmptyText(200),
    targetRole: safeText(64).optional(),
    targetSelectorHint: safeText(200).optional(),
    inputType: safeText(40).optional(),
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
    value: z
      .string()
      .max(400)
      .refine(noNullChars, "Must not contain NUL bytes")
      .optional(),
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
