import { z } from "zod";

import {
  LOCAL_MODEL_OMLX_BENCH_OUTPUT_TOKENS_MAX,
  LOCAL_MODEL_OMLX_BENCH_OUTPUT_TOKENS_MIN,
  LOCAL_MODEL_OMLX_BENCH_PROMPT_TOKENS_MAX,
  LOCAL_MODEL_OMLX_BENCH_PROMPT_TOKENS_MIN,
  LOCAL_MODEL_OMLX_BENCH_RUNS_MAX,
  LOCAL_MODEL_OMLX_BENCH_RUNS_MIN,
  LOCAL_MODEL_OMLX_CACHE_PROBE_MAX_PROMPT_BYTES,
  LOCAL_MODEL_OMLX_SELECTED_FILE_MAX_LEN,
  LOCAL_MODEL_OMLX_SELECTED_FILES_MAX_COUNT,
  LOCAL_MODEL_OMLX_USAGE_LIMIT_MAX,
  LOCAL_MODEL_OMLX_USAGE_LIMIT_MIN,
  LOCAL_MODEL_PRESET_ADDITIONAL_ALIASES_MAX_COUNT,
  LOCAL_MODEL_PRESET_ALIAS_MAX_LEN,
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

const omlxAliasPattern = /^[A-Za-z0-9][A-Za-z0-9._:@/-]{0,127}$/;

const RESERVED_OMLX_ALIASES = new Set([
  "default",
  "pi-default",
  "auto",
  "all",
  "none",
  "off",
  "null",
  "undefined",
  "admin",
  "health",
  "status",
  "models",
  "v1",
  "system",
  "bench",
  "usage",
  "cache",
]);

function isSafeOmlxAlias(value: string): boolean {
  if (value.length === 0 || value.length > LOCAL_MODEL_PRESET_ALIAS_MAX_LEN) {
    return false;
  }
  if (value !== value.trim()) return false;
  if (value.endsWith("/") || value.includes("..") || value.includes("//")) {
    return false;
  }
  if (!omlxAliasPattern.test(value)) return false;
  return !RESERVED_OMLX_ALIASES.has(value.toLowerCase());
}

const additionalAliasesSchema = z
  .array(
    z.string().refine(isSafeOmlxAlias, "Invalid oMLX semantic model alias"),
  )
  .max(LOCAL_MODEL_PRESET_ADDITIONAL_ALIASES_MAX_COUNT)
  .superRefine((aliases, ctx) => {
    const seen = new Set<string>();
    for (let i = 0; i < aliases.length; i += 1) {
      const key = aliases[i]!.toLowerCase();
      if (seen.has(key)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: [i],
          message: "Duplicate alias in additionalAliases",
        });
      }
      seen.add(key);
    }
  });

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
    additionalAliases: additionalAliasesSchema.optional(),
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

const benchIdPattern = /^[A-Za-z0-9_-]{1,64}$/;

const omlxBenchStartRequestSchema = z
  .object({
    modelId: omlxServedModelSegmentSchema,
    promptTokens: z
      .number()
      .finite()
      .int()
      .min(LOCAL_MODEL_OMLX_BENCH_PROMPT_TOKENS_MIN)
      .max(LOCAL_MODEL_OMLX_BENCH_PROMPT_TOKENS_MAX)
      .optional(),
    outputTokens: z
      .number()
      .finite()
      .int()
      .min(LOCAL_MODEL_OMLX_BENCH_OUTPUT_TOKENS_MIN)
      .max(LOCAL_MODEL_OMLX_BENCH_OUTPUT_TOKENS_MAX)
      .optional(),
    runs: z
      .number()
      .finite()
      .int()
      .min(LOCAL_MODEL_OMLX_BENCH_RUNS_MIN)
      .max(LOCAL_MODEL_OMLX_BENCH_RUNS_MAX)
      .optional(),
  })
  .strict();

const omlxBenchCancelRequestSchema = z
  .object({
    benchId: z
      .string()
      .trim()
      .regex(benchIdPattern, "Invalid benchId")
      .optional(),
  })
  .strict()
  .optional();

const omlxUsageRequestSchema = z
  .object({
    window: z.enum(["1h", "6h", "24h", "7d", "30d", "all"]).optional(),
    limit: z
      .number()
      .finite()
      .int()
      .min(LOCAL_MODEL_OMLX_USAGE_LIMIT_MIN)
      .max(LOCAL_MODEL_OMLX_USAGE_LIMIT_MAX)
      .optional(),
    modelId: omlxServedModelSegmentSchema.optional(),
  })
  .strict()
  .optional();

const omlxAliasOrModelTargetSchema = z
  .string()
  .refine(
    (v) => isSafeOmlxServedModelSegment(v) || isSafeOmlxAlias(v),
    "Invalid oMLX model identifier or semantic alias",
  );

const omlxAliasModelActionRequestSchema = z
  .object({
    modelId: omlxAliasOrModelTargetSchema.optional(),
    alias: omlxAliasOrModelTargetSchema.optional(),
  })
  .strict()
  .refine(
    (v) => Boolean(v.alias?.trim() || v.modelId?.trim()),
    "Either alias or modelId is required",
  );

const omlxEmbeddingCapabilitiesRequestSchema = z
  .object({
    modelId: omlxServedModelSegmentSchema.optional(),
  })
  .strict()
  .optional();

const saveModelPresetRequestSchema = z
  .object({
    modelId: modelIdFieldSchema,
    engine: engineFieldSchema.optional(),
    managed: z.boolean().optional(),
    applyNow: z.boolean().optional(),
    preset: runtimePresetFieldsSchema,
  })
  .strict()
  .superRefine((val, ctx) => {
    const aliases = val.preset.additionalAliases;
    if (!aliases || aliases.length === 0) return;
    const canon = val.modelId.trim().toLowerCase();
    for (let i = 0; i < aliases.length; i += 1) {
      if (aliases[i]!.toLowerCase() === canon) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["preset", "additionalAliases", i],
          message: "Alias conflicts with canonical modelId",
        });
      }
    }
  });

const deleteModelPresetRequestSchema = z
  .object({
    modelId: modelIdFieldSchema.optional(),
    engine: engineFieldSchema.optional(),
    managed: z.boolean().optional(),
    applyNow: z.boolean().optional(),
  })
  .strict()
  .optional();

interface ObservableWebContentsLike {
  on?: (event: string, listener: (...args: unknown[]) => void) => unknown;
  removeListener?: (
    event: string,
    listener: (...args: unknown[]) => void,
  ) => unknown;
}

export function registerLocalModelsUxIpcHandlers(
  handleMainFrame: (
    channel: string,
    handler: (...args: unknown[]) => unknown,
  ) => void,
  rejectForbiddenKeys: (value: unknown) => unknown,
  bridge: LocalModelsUxBridge | undefined,
  sendToWindow?: (channel: string, payload: unknown) => boolean,
  getWebContents?: () => unknown,
): () => void {
  if (!bridge) return () => {};

  let observedContents: ObservableWebContentsLike | undefined;
  let detachListeners: (() => void) | undefined;

  if (sendToWindow && typeof bridge.setBenchEventDeliverer === "function") {
    bridge.setBenchEventDeliverer((event) =>
      sendToWindow(LOCAL_MODELS_UX_IPC.localModelsUxOmlxBenchEvent, event),
    );
  }

  const observeReset = () => {
    const contents = getWebContents?.() as
      | ObservableWebContentsLike
      | undefined;
    if (
      !contents ||
      typeof contents !== "object" ||
      typeof contents.on !== "function" ||
      observedContents === contents
    ) {
      return;
    }
    detachListeners?.();
    observedContents = contents;
    const stopActiveBench = () => {
      if (observedContents === contents) {
        bridge.stopBenchStream?.();
      }
    };
    const onNavigate = (
      _event: unknown,
      _url: unknown,
      isInPlace: unknown,
      isMainFrame: unknown,
    ) => {
      if (isMainFrame !== false && isInPlace !== true) {
        stopActiveBench();
      }
    };
    contents.on("did-start-navigation", onNavigate);
    contents.on("destroyed", stopActiveBench);
    contents.on("render-process-gone", stopActiveBench);
    detachListeners = () => {
      contents.removeListener?.("did-start-navigation", onNavigate);
      contents.removeListener?.("destroyed", stopActiveBench);
      contents.removeListener?.("render-process-gone", stopActiveBench);
    };
  };
  observeReset();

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

  handleMainFrame(LOCAL_MODELS_UX_IPC.localModelsUxStartOmlxBench, (req) => {
    observeReset();
    const parsed = omlxBenchStartRequestSchema.parse(rejectForbiddenKeys(req));
    return bridge.startOmlxBench(parsed);
  });

  handleMainFrame(LOCAL_MODELS_UX_IPC.localModelsUxCancelOmlxBench, (req) => {
    const parsed = omlxBenchCancelRequestSchema.parse(
      req === undefined ? undefined : rejectForbiddenKeys(req),
    );
    return bridge.cancelOmlxBench(parsed);
  });

  handleMainFrame(LOCAL_MODELS_UX_IPC.localModelsUxGetOmlxUsage, (req) => {
    const parsed = omlxUsageRequestSchema.parse(
      req === undefined ? undefined : rejectForbiddenKeys(req),
    );
    return bridge.getOmlxUsage(parsed);
  });

  handleMainFrame(
    LOCAL_MODELS_UX_IPC.localModelsUxLoadOmlxModelByAlias,
    (req) => {
      const parsed = omlxAliasModelActionRequestSchema.parse(
        rejectForbiddenKeys(req),
      );
      return bridge.loadOmlxModelByAlias(parsed);
    },
  );

  handleMainFrame(
    LOCAL_MODELS_UX_IPC.localModelsUxUnloadOmlxModelByAlias,
    (req) => {
      const parsed = omlxAliasModelActionRequestSchema.parse(
        rejectForbiddenKeys(req),
      );
      return bridge.unloadOmlxModelByAlias(parsed);
    },
  );

  handleMainFrame(
    LOCAL_MODELS_UX_IPC.localModelsUxGetOmlxEmbeddingCapabilities,
    (req) => {
      const parsed = omlxEmbeddingCapabilitiesRequestSchema.parse(
        req === undefined ? undefined : rejectForbiddenKeys(req),
      );
      return bridge.getOmlxEmbeddingCapabilities(parsed);
    },
  );

  return () => {
    observedContents = undefined;
    detachListeners?.();
    detachListeners = undefined;
    bridge.setBenchEventDeliverer?.(undefined);
    bridge.stopBenchStream?.();
  };
}
