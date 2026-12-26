import { z } from "zod";

import { UNIFIED_GATEWAY_IPC } from "../shared/unified-gateway-api.js";
import type { UnifiedGatewayBridge } from "./unified-gateway.js";

const MAX_MODEL_ID_BYTES = 160;

const safeModelIdSchema = z
  .string()
  .trim()
  .min(1)
  .refine(
    (v) => Buffer.byteLength(v, "utf8") <= MAX_MODEL_ID_BYTES,
    "Model ID exceeds 160 bytes",
  )
  .refine((v) => !v.includes("\0") && !/[\r\n]/.test(v), "Invalid model ID");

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
    bridge.downloadModel(safeModelIdSchema.parse(modelId)),
  );
  handleMainFrame(UNIFIED_GATEWAY_IPC.unifiedGatewayCancelDownload, (modelId) =>
    bridge.cancelModelDownload(safeModelIdSchema.parse(modelId)),
  );
  handleMainFrame(UNIFIED_GATEWAY_IPC.unifiedGatewayRemoveModel, (modelId) =>
    bridge.removeModel(safeModelIdSchema.parse(modelId)),
  );
  handleMainFrame(UNIFIED_GATEWAY_IPC.unifiedGatewayMetrics, () =>
    bridge.getMetrics(),
  );

  return () => {};
}
