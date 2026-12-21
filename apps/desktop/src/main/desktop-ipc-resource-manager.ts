import { z } from "zod";

import {
  ALLOWED_RESTART_CORE_SERVICES,
  IPC,
  type DesktopResourceSnapshot,
} from "../shared/api.js";
import type { ResourceManagerBridge } from "./resource-manager.js";

const safeIdentifierSchema = z
  .string()
  .trim()
  .min(1)
  .max(200)
  .refine((v) => !v.includes("\0") && !/[\r\n]/.test(v), "Invalid identifier");

// Exact decimal nanosecond timestamp string (safe beyond JS Number.MAX_SAFE_INTEGER).
const startTimeNsSchema = z
  .string()
  .regex(
    /^[1-9]\d{0,19}$/,
    "startTimeNs must be a positive decimal integer string",
  );

const roundTenth = (value: number): number => Math.round(value * 10) / 10;

const actionRequestSchema = z.discriminatedUnion("action", [
  z
    .object({
      action: z.literal("stop_operation"),
      operationId: safeIdentifierSchema,
    })
    .strict(),
  z
    .object({
      action: z.literal("terminate_tree"),
      pid: z.number().int().min(2).max(2_147_483_647),
      startTimeNs: startTimeNsSchema,
    })
    .strict(),
  z
    .object({
      action: z.literal("kill_tree"),
      pid: z.number().int().min(2).max(2_147_483_647),
      startTimeNs: startTimeNsSchema,
    })
    .strict(),
  z.object({ action: z.literal("reap_orphans") }).strict(),
  z.object({ action: z.literal("evict_idle_residents") }).strict(),
  z
    .object({
      action: z.literal("unload_idle_models"),
      modelId: safeIdentifierSchema.optional(),
    })
    .strict(),
  z.object({ action: z.literal("one_click_relief") }).strict(),
  z
    .object({
      action: z.literal("restart_core_service"),
      serviceId: z.enum(ALLOWED_RESTART_CORE_SERVICES),
    })
    .strict(),
]);

const policySchema = z
  .object({
    childResourceGuard: z.enum(["balanced", "conservative", "off"]),
    pressureStaggerEnabled: z.boolean(),
    swapWarningGb: z
      .number()
      .finite()
      .transform(roundTenth)
      .refine((v) => v >= 0.5 && v <= 64, {
        message: "swapWarningGb must be between 0.5 and 64",
      }),
    swapCriticalGb: z
      .number()
      .finite()
      .transform(roundTenth)
      .refine((v) => v >= 1 && v <= 128, {
        message: "swapCriticalGb must be between 1 and 128",
      }),
    ramWarningAvailPct: z.number().int().min(5).max(60),
    ramCriticalAvailPct: z.number().int().min(2).max(59),
    residentIdleTtlMinutes: z.number().int().min(1).max(120),
    sharedResidentIdleCap: z.number().int().min(0).max(16),
    updatedAtMs: z.number().int().min(0).optional().default(0),
    policySource: z.enum(["default", "env", "file"]).optional(),
  })
  .strict()
  .refine((p) => p.swapCriticalGb > p.swapWarningGb, {
    message: "swapCriticalGb must exceed swapWarningGb",
  })
  .refine((p) => p.ramCriticalAvailPct < p.ramWarningAvailPct, {
    message: "ramCriticalAvailPct must be below ramWarningAvailPct",
  });

export function parseResourceActionRequest(request: unknown) {
  return actionRequestSchema.parse(request);
}

export function parseResourcePolicy(policy: unknown) {
  return policySchema.parse(policy);
}

export interface ResourceSnapshotObserver {
  readonly begin?: () => number;
  readonly apply: (snapshot: DesktopResourceSnapshot, seq: number) => void;
}

export function registerResourceManagerIpcHandlers(
  handleMainFrame: (
    channel: string,
    handler: (...args: unknown[]) => unknown,
  ) => void,
  rejectForbiddenKeys: (value: unknown) => unknown,
  bridge: ResourceManagerBridge | undefined,
  onSnapshot?: ResourceSnapshotObserver,
): () => void {
  if (!bridge) return () => {};

  let nextSnapshotSeq = 0;
  let latestAppliedSnapshotSeq = 0;

  handleMainFrame(IPC.resourcesGetHealth, () => bridge.getHealth());
  handleMainFrame(IPC.resourcesGetSnapshot, async () => {
    const seq = onSnapshot?.begin ? onSnapshot.begin() : ++nextSnapshotSeq;
    const snapshot = await bridge.getSnapshot();
    if (onSnapshot && seq > latestAppliedSnapshotSeq) {
      latestAppliedSnapshotSeq = seq;
      onSnapshot.apply(snapshot, seq);
    }
    return { ...snapshot, snapshotSeq: seq };
  });
  handleMainFrame(IPC.resourcesRunAction, (request) => {
    const parsed = actionRequestSchema.parse(rejectForbiddenKeys(request));
    return bridge.runAction(parsed);
  });
  handleMainFrame(IPC.resourcesGetPolicy, () => bridge.getPolicy());
  handleMainFrame(IPC.resourcesSetPolicy, (policy) => {
    const parsed = policySchema.parse(rejectForbiddenKeys(policy));
    return bridge.setPolicy(parsed);
  });
  handleMainFrame(IPC.resourcesExportSnapshot, () => bridge.exportSnapshot());

  return () => {};
}
