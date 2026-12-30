import { z } from "zod";

import { LOCAL_MODELS_UX_IPC } from "../shared/local-models-ux-api.js";
import type { LocalModelsUxBridge } from "./local-models-ux-bridge.js";
import { registerModelReuse } from "./model-reuse.js";

const targetDirSchema = z
  .object({
    targetDir: z
      .string()
      .trim()
      .min(1)
      .max(4096)
      .refine(
        (v) => !v.includes("\0") && !/[\r\n]/.test(v),
        "Invalid target folder",
      ),
  })
  .strict();

const trashDeleteSchema = z
  .object({
    modelId: z
      .string()
      .trim()
      .min(1)
      .max(160)
      .refine(
        (v) => !v.includes("\0") && !/[\r\n]/.test(v),
        "Invalid model ID",
      ),
    permanent: z.boolean(),
  })
  .strict();

const emptySchema = z.object({}).strict().optional();

/**
 * IPC handlers for local-model safe delete (OS Trash by default) and
 * one-click models-folder relocation, proxied to the daemon's owner-only
 * control-socket storage endpoints. A native directory picker is served by
 * the bridge's injected Electron dialog helper.
 */
export function registerModelStorageIpcHandlers(
  handleMainFrame: (
    channel: string,
    handler: (...args: unknown[]) => unknown,
  ) => void,
  rejectForbiddenKeys: (value: unknown) => unknown,
  bridge: LocalModelsUxBridge | undefined,
): () => void {
  if (!bridge) return () => {};
  registerModelReuse(handleMainFrame, rejectForbiddenKeys, bridge);

  handleMainFrame(LOCAL_MODELS_UX_IPC.localModelsUxGetModelStorage, (req) => {
    emptySchema.parse(req === undefined ? undefined : rejectForbiddenKeys(req));
    return bridge.getModelStorage();
  });

  handleMainFrame(LOCAL_MODELS_UX_IPC.localModelsUxPreflightRelocate, (req) => {
    const parsed = targetDirSchema.parse(rejectForbiddenKeys(req));
    return bridge.preflightRelocate(parsed);
  });

  handleMainFrame(LOCAL_MODELS_UX_IPC.localModelsUxRelocateModels, (req) => {
    const parsed = targetDirSchema.parse(rejectForbiddenKeys(req));
    return bridge.relocateModels(parsed);
  });

  handleMainFrame(LOCAL_MODELS_UX_IPC.localModelsUxCancelRelocate, (req) => {
    emptySchema.parse(req === undefined ? undefined : rejectForbiddenKeys(req));
    return bridge.cancelRelocateModels();
  });

  handleMainFrame(LOCAL_MODELS_UX_IPC.localModelsUxTrashDeleteModel, (req) => {
    const parsed = trashDeleteSchema.parse(rejectForbiddenKeys(req));
    return bridge.trashDeleteModel(parsed);
  });

  handleMainFrame(LOCAL_MODELS_UX_IPC.localModelsUxPickModelsDir, (req) => {
    emptySchema.parse(req === undefined ? undefined : rejectForbiddenKeys(req));
    return bridge.pickModelsDir();
  });

  return () => {};
}
