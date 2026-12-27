import { z } from "zod";

import {
  LOCAL_MODEL_PRESET_GPU_POWER_LIMIT_W_MAX,
  LOCAL_MODEL_PRESET_GPU_POWER_LIMIT_W_MIN,
  LOCAL_MODEL_PRESET_THINKING_BUDGET_TOKENS_MAX,
  LOCAL_MODEL_PRESET_THINKING_BUDGET_TOKENS_MIN,
  LOCAL_MODELS_UX_IPC,
} from "../shared/local-models-ux-api.js";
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

const modelIdFieldSchema = z
  .string()
  .trim()
  .min(1)
  .max(160)
  .refine((v) => !v.includes("\0") && !/[\r\n]/.test(v), "Invalid model ID");

const engineFieldSchema = z
  .string()
  .trim()
  .min(1)
  .max(64)
  .refine((v) => !v.includes("\0") && !/[\r\n]/.test(v), "Invalid engine");

const cacheSizeFieldSchema = z
  .string()
  .trim()
  .min(1)
  .max(32)
  .refine((v) => !v.includes("\0") && !/[\r\n]/.test(v), "Invalid cache size");

const resetDefaultsRequestSchema = z
  .object({
    modelId: modelIdFieldSchema.optional(),
  })
  .strict()
  .optional();

const getModelPresetRequestSchema = z
  .object({
    modelId: modelIdFieldSchema,
    engine: engineFieldSchema.optional(),
    managed: z.boolean().optional(),
  })
  .strict();

const kvCacheCompressionSchema = z.enum(["", "off", "affine8", "affine4"]);

const runtimePresetFieldsSchema = z
  .object({
    contextLength: z.number().finite().int().min(1).max(1_048_576).optional(),
    temperature: z.number().finite().min(-10).max(10).optional(),
    maxTokens: z.number().finite().int().min(1).max(1_048_576).optional(),
    memoryGuardGb: z.number().finite().int().min(1).max(1024).optional(),
    hotCacheMaxSize: cacheSizeFieldSchema.optional(),
    pagedSsdCacheMaxSize: cacheSizeFieldSchema.optional(),
    kvCacheCompression: kvCacheCompressionSchema.optional(),
    skipVisionEncoder: z.boolean().optional(),
    gpuPowerLimitW: z
      .number()
      .finite()
      .int()
      .min(LOCAL_MODEL_PRESET_GPU_POWER_LIMIT_W_MIN)
      .max(LOCAL_MODEL_PRESET_GPU_POWER_LIMIT_W_MAX)
      .nullable()
      .optional(),
    thinkingBudgetTokens: z
      .number()
      .finite()
      .int()
      .min(LOCAL_MODEL_PRESET_THINKING_BUDGET_TOKENS_MIN)
      .max(LOCAL_MODEL_PRESET_THINKING_BUDGET_TOKENS_MAX)
      .nullable()
      .optional(),
  })
  .strict();

const saveModelPresetRequestSchema = z
  .object({
    modelId: modelIdFieldSchema,
    engine: engineFieldSchema.optional(),
    managed: z.boolean().optional(),
    applyNow: z.boolean().optional(),
    preset: runtimePresetFieldsSchema,
  })
  .strict();

const deleteModelPresetRequestSchema = z
  .object({
    modelId: modelIdFieldSchema.optional(),
    engine: engineFieldSchema.optional(),
    managed: z.boolean().optional(),
    applyNow: z.boolean().optional(),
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

  handleMainFrame(LOCAL_MODELS_UX_IPC.localModelsUxGetModelPreset, (req) => {
    const parsed = getModelPresetRequestSchema.parse(rejectForbiddenKeys(req));
    return bridge.getModelPreset(parsed);
  });

  handleMainFrame(LOCAL_MODELS_UX_IPC.localModelsUxSaveModelPreset, (req) => {
    const parsed = saveModelPresetRequestSchema.parse(rejectForbiddenKeys(req));
    return bridge.saveModelPreset(parsed);
  });

  handleMainFrame(LOCAL_MODELS_UX_IPC.localModelsUxDeleteModelPreset, (req) => {
    const parsed = deleteModelPresetRequestSchema.parse(
      req === undefined ? undefined : rejectForbiddenKeys(req),
    );
    return bridge.deleteModelPreset(parsed);
  });

  return () => {};
}
