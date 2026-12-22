import { z } from "zod";

import { LOCAL_MODELS_UX_IPC } from "../shared/local-models-ux-api.js";
import type { LocalModelsUxBridge } from "./local-models-ux-bridge.js";

const engineLogsRequestSchema = z
  .object({
    source: z
      .enum(["llama-server", "omlx", "polystrata", "local-daemon"])
      .optional(),
    lines: z.number().int().min(20).max(1000).optional(),
  })
  .strict()
  .optional();

const resetDefaultsRequestSchema = z
  .object({
    modelId: z
      .string()
      .trim()
      .min(1)
      .max(160)
      .refine((v) => !v.includes("\0") && !/[\r\n]/.test(v), "Invalid model ID")
      .optional(),
  })
  .strict()
  .optional();

export function registerLocalModelsUxIpcHandlers(
  handleMainFrame: (
    channel: string,
    handler: (...args: unknown[]) => unknown,
  ) => void,
  rejectForbiddenKeys: (value: unknown) => unknown,
  bridge: LocalModelsUxBridge | undefined,
): () => void {
  if (!bridge) return () => {};

  handleMainFrame(LOCAL_MODELS_UX_IPC.localModelsUxGetEngineLogs, (req) => {
    const parsed = engineLogsRequestSchema.parse(
      req === undefined ? undefined : rejectForbiddenKeys(req),
    );
    return bridge.getEngineLogs(parsed);
  });

  handleMainFrame(LOCAL_MODELS_UX_IPC.localModelsUxResetDefaults, (req) => {
    const parsed = resetDefaultsRequestSchema.parse(
      req === undefined ? undefined : rejectForbiddenKeys(req),
    );
    return bridge.resetDefaults(parsed);
  });

  return () => {};
}
