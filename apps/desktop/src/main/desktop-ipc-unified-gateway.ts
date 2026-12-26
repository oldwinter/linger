import { z } from "zod";

import { UNIFIED_GATEWAY_IPC } from "../shared/unified-gateway-api.js";
import type { UnifiedGatewayBridge } from "./unified-gateway.js";

const MAX_MODEL_ID_BYTES = 160;
const LIBRARY_MODEL_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,159}$/;

// General gateway model IDs (exposure, load/unload) permit oMLX slash IDs such
// as "mlx-community/Qwen3-8B-4bit" while still rejecting leading dashes,
// traversal segments, backslashes, and control characters.
const safeModelIdSchema = z
  .string()
  .trim()
  .min(1)
  .refine(
    (v) => Buffer.byteLength(v, "utf8") <= MAX_MODEL_ID_BYTES,
    "Model ID exceeds 160 bytes",
  )
  .refine(
    (v) =>
      !v.startsWith("-") &&
      !v.includes("..") &&
      !v.includes("\\") &&
      !v.includes("\0") &&
      !/[\r\n]/.test(v),
    "Invalid model ID",
  );

// Local library mutation IDs (download, cancel-download, remove) match Go's
// localmodels.ValidModelID strictly so flags and path segments can never enter
// Python localmodels CLI argv.
const libraryModelIdSchema = z
  .string()
  .trim()
  .regex(LIBRARY_MODEL_ID_PATTERN, "Invalid local model ID");

export function parseUnifiedGatewayLibraryModelId(input: unknown): string {
  return libraryModelIdSchema.parse(input);
}

const configPatchSchema = z
  .object({
    port: z.number().int().min(1024).max(65535).optional(),
    lanEnabled: z.boolean().optional(),
    allowUnauthenticatedLocalhost: z.boolean().optional(),
    autoLoadIdle: z.boolean().optional(),
    idleUnloadTtlSec: z.number().int().min(0).max(86400).optional(),
    modelExposure: z
      .record(safeModelIdSchema, z.boolean())
      .refine((rec) => Object.keys(rec).length <= 512, "Too many model entries")
      .optional(),
  })
  .strict();

export function parseUnifiedGatewayConfigPatch(input: unknown) {
  return configPatchSchema.parse(input);
}

export function registerUnifiedGatewayIpcHandlers(
  handleMainFrame: (
    channel: string,
    handler: (...args: unknown[]) => unknown,
  ) => void,
  rejectForbiddenKeys: (value: unknown) => unknown,
  bridge: UnifiedGatewayBridge | undefined,
): () => void {
  if (!bridge) return () => {};

  handleMainFrame(UNIFIED_GATEWAY_IPC.unifiedGatewayStatus, () =>
    bridge.getStatus(),
  );
  handleMainFrame(UNIFIED_GATEWAY_IPC.unifiedGatewaySecret, () =>
    bridge.getSecret(),
  );
  handleMainFrame(UNIFIED_GATEWAY_IPC.unifiedGatewayStart, () =>
    bridge.start(),
  );
  handleMainFrame(UNIFIED_GATEWAY_IPC.unifiedGatewayStop, () => bridge.stop());
  handleMainFrame(UNIFIED_GATEWAY_IPC.unifiedGatewayUpdateConfig, (patch) => {
    const parsed = parseUnifiedGatewayConfigPatch(rejectForbiddenKeys(patch));
    return bridge.updateConfig(parsed);
  });
  handleMainFrame(UNIFIED_GATEWAY_IPC.unifiedGatewayRotateKey, () =>
    bridge.rotateKey(),
  );
  handleMainFrame(UNIFIED_GATEWAY_IPC.unifiedGatewayModels, () =>
    bridge.listModels(),
  );
  handleMainFrame(UNIFIED_GATEWAY_IPC.unifiedGatewayLoadModel, (modelId) =>
    bridge.loadModel(safeModelIdSchema.parse(modelId)),
  );
  handleMainFrame(UNIFIED_GATEWAY_IPC.unifiedGatewayUnloadModel, (modelId) =>
    bridge.unloadModel(safeModelIdSchema.parse(modelId)),
  );
  handleMainFrame(UNIFIED_GATEWAY_IPC.unifiedGatewayCatalog, (refresh) =>
    bridge.getCatalog(z.boolean().optional().parse(refresh) ?? false),
  );
  handleMainFrame(UNIFIED_GATEWAY_IPC.unifiedGatewayDownloadModel, (modelId) =>
    bridge.downloadModel(libraryModelIdSchema.parse(modelId)),
  );
  handleMainFrame(UNIFIED_GATEWAY_IPC.unifiedGatewayCancelDownload, (modelId) =>
    bridge.cancelModelDownload(libraryModelIdSchema.parse(modelId)),
  );
  handleMainFrame(UNIFIED_GATEWAY_IPC.unifiedGatewayRemoveModel, (modelId) =>
    bridge.removeModel(libraryModelIdSchema.parse(modelId)),
  );
  handleMainFrame(UNIFIED_GATEWAY_IPC.unifiedGatewayMetrics, () =>
    bridge.getMetrics(),
  );

  return () => {};
}
