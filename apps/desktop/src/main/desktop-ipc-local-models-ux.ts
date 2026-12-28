import { z } from "zod";

import {
  LOCAL_MODEL_OMLX_CACHE_PROBE_MAX_PROMPT_BYTES,
  LOCAL_MODEL_OMLX_SELECTED_FILE_MAX_LEN,
  LOCAL_MODEL_OMLX_SELECTED_FILES_MAX_COUNT,
  LOCAL_MODEL_PRESET_GPU_POWER_LIMIT_W_MAX,
  LOCAL_MODEL_PRESET_GPU_POWER_LIMIT_W_MIN,
  LOCAL_MODEL_PRESET_LORA_ADAPTER_MAX_LEN,
  LOCAL_MODEL_PRESET_SPECULATIVE_DRAFTER_MAX_LEN,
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

const speculativeDecodingSchema = z.enum(["", "off", "dflash", "mtp"]);

const safeIdentifierPattern = /^[A-Za-z0-9._:/-]+$/;

function isSafeOmlxIdentifier(value: string, maxLen: number): boolean {
  if (value === "") return true;
  if (value.length > maxLen) return false;
  if (value !== value.trim()) return false;
  if (
    value.startsWith("/") ||
    value.endsWith("/") ||
    value.startsWith("-") ||
    value.includes("..") ||
    value.includes("//")
  ) {
    return false;
  }
  return safeIdentifierPattern.test(value);
}

function isSafeOmlxServedModelSegment(value: string): boolean {
  if (value.length === 0 || value.length > 256) return false;
  if (value === "." || value === ".." || value.includes("..")) return false;
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x20 || code >= 0x7f) return false;
    const ch = value[i];
    if (ch === "/" || ch === "\\" || ch === "%" || ch === "?" || ch === "#") {
      return false;
    }
  }
  return true;
}

const speculativeDrafterSchema = z
  .string()
  .refine(
    (v) =>
      isSafeOmlxIdentifier(v, LOCAL_MODEL_PRESET_SPECULATIVE_DRAFTER_MAX_LEN),
    "Invalid speculative drafter identifier",
  );

const loraAdapterSchema = z
  .string()
  .refine(
    (v) => isSafeOmlxIdentifier(v, LOCAL_MODEL_PRESET_LORA_ADAPTER_MAX_LEN),
    "Invalid LoRA adapter identifier",
  );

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
    speculativeDecoding: speculativeDecodingSchema.optional(),
    speculativeDrafter: speculativeDrafterSchema.optional(),
    loraAdapter: loraAdapterSchema.optional(),
    moeOffloadEnabled: z.boolean().optional(),
  })
  .strict()
  .superRefine((val, ctx) => {
    const spec = val.speculativeDecoding;
    const specEnabled = spec === "dflash" || spec === "mtp";
    if (
      val.speculativeDrafter &&
      val.speculativeDrafter.length > 0 &&
      (spec === "" || spec === "off")
    ) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["speculativeDrafter"],
        message:
          'speculativeDrafter requires speculativeDecoding to be "dflash" or "mtp"',
      });
    }
    if (specEnabled && val.loraAdapter && val.loraAdapter.length > 0) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["speculativeDecoding"],
        message:
          "speculative_lora_conflict: speculative decoding cannot be enabled with an active LoRA adapter",
      });
    }
    if (specEnabled && val.moeOffloadEnabled === true) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["speculativeDecoding"],
        message:
          "speculative_moe_offload_conflict: speculative decoding cannot be enabled with MoE SSD offload",
      });
    }
  });

const omlxServedModelSegmentSchema = z
  .string()
  .refine(isSafeOmlxServedModelSegment, "Invalid oMLX model path segment");

const omlxMoeOffloadFitRequestSchema = z
  .object({
    modelId: omlxServedModelSegmentSchema,
  })
  .strict();

const omlxCacheProbeRequestSchema = z
  .object({
    prompt: z
      .string()
      .refine(
        (v) => v.trim().length > 0,
        "Cache probe prompt must not be empty",
      )
      .refine(
        (v) =>
          Buffer.byteLength(v, "utf8") <=
          LOCAL_MODEL_OMLX_CACHE_PROBE_MAX_PROMPT_BYTES,
        "Cache probe prompt exceeds maximum allowed byte length",
      ),
    modelId: omlxServedModelSegmentSchema.optional(),
  })
  .strict();

function isSafeSelectedDownloadFile(value: string): boolean {
  if (
    value.length === 0 ||
    value.length > LOCAL_MODEL_OMLX_SELECTED_FILE_MAX_LEN
  ) {
    return false;
  }
  if (value !== value.trim()) return false;
  if (
    value.startsWith("/") ||
    value.endsWith("/") ||
    value.startsWith("-") ||
    value.includes("\\") ||
    value.includes("//") ||
    value.includes(":")
  ) {
    return false;
  }
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code < 0x20 || code >= 0x7f) return false;
    const ch = value[i];
    if (
      ch === "?" ||
      ch === "#" ||
      ch === "*" ||
      ch === "[" ||
      ch === "]" ||
      ch === "~" ||
      ch === "$" ||
      ch === "`" ||
      ch === '"' ||
      ch === "'" ||
      ch === ";" ||
      ch === "|" ||
      ch === "&" ||
      ch === "<" ||
      ch === ">"
    ) {
      return false;
    }
  }
  const segments = value.split("/");
  for (const seg of segments) {
    if (seg === "" || seg === "." || seg === ".." || seg.includes("..")) {
      return false;
    }
  }
  return true;
}

const localCatalogModelIdPattern = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,159}$/;

const omlxDownloadModelIdSchema = z
  .string()
  .trim()
  .min(1)
  .max(160)
  .refine(
    (v) => localCatalogModelIdPattern.test(v),
    "Invalid local catalog model ID",
  );

const omlxDownloadModelRequestSchema = z
  .object({
    modelId: omlxDownloadModelIdSchema,
    selectedFiles: z
      .array(
        z
          .string()
          .refine(
            isSafeSelectedDownloadFile,
            "Invalid selected_files relative path",
          ),
      )
      .max(LOCAL_MODEL_OMLX_SELECTED_FILES_MAX_COUNT)
      .optional(),
  })
  .strict();

const emptyOmlxRequestSchema = z.object({}).strict().optional();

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

  handleMainFrame(
    LOCAL_MODELS_UX_IPC.localModelsUxGetOmlxHfRecommendations,
    (req) => {
      emptyOmlxRequestSchema.parse(
        req === undefined ? undefined : rejectForbiddenKeys(req),
      );
      return bridge.getOmlxHfRecommendations();
    },
  );

  handleMainFrame(
    LOCAL_MODELS_UX_IPC.localModelsUxGetOmlxMoeOffloadFit,
    (req) => {
      const parsed = omlxMoeOffloadFitRequestSchema.parse(
        rejectForbiddenKeys(req),
      );
      return bridge.getOmlxMoeOffloadFit(parsed);
    },
  );

  handleMainFrame(LOCAL_MODELS_UX_IPC.localModelsUxClearOmlxHotCache, (req) => {
    emptyOmlxRequestSchema.parse(
      req === undefined ? undefined : rejectForbiddenKeys(req),
    );
    return bridge.clearOmlxHotCache();
  });

  handleMainFrame(LOCAL_MODELS_UX_IPC.localModelsUxClearOmlxSsdCache, (req) => {
    emptyOmlxRequestSchema.parse(
      req === undefined ? undefined : rejectForbiddenKeys(req),
    );
    return bridge.clearOmlxSsdCache();
  });

  handleMainFrame(LOCAL_MODELS_UX_IPC.localModelsUxProbeOmlxCache, (req) => {
    const parsed = omlxCacheProbeRequestSchema.parse(rejectForbiddenKeys(req));
    return bridge.probeOmlxCache(parsed);
  });

  handleMainFrame(LOCAL_MODELS_UX_IPC.localModelsUxDownloadOmlxModel, (req) => {
    const parsed = omlxDownloadModelRequestSchema.parse(
      rejectForbiddenKeys(req),
    );
    return bridge.downloadOmlxModel(parsed);
  });

  return () => {};
}
