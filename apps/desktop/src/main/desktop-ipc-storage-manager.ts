import { z } from "zod";

import {
  ALLOWED_STORAGE_FOLDER_TARGETS,
  IPC,
  STORAGE_CLEANUP_CATEGORIES,
} from "../shared/api.js";
import { HISTORY_RECLAIM_CATEGORIES } from "../shared/storage-manager-api.js";
import type { StorageManagerBridge } from "./storage-manager.js";

const idleDaysSchema = z.union([z.literal(7), z.literal(14), z.literal(30)]);

const getSummaryRequestSchema = z
  .object({
    forceRefresh: z.boolean().optional(),
    historyReclaimIdleDays: idleDaysSchema.optional(),
    historyReclaimOnly: z.boolean().optional(),
  })
  .strict()
  .optional();

const historyReclaimExecuteSchema = z
  .object({
    categories: z.array(z.enum(HISTORY_RECLAIM_CATEGORIES)).min(1).max(3),
    idleDays: idleDaysSchema.optional(),
    mode: z.enum(["trash", "permanent"]).optional(),
    confirmPermanent: z.boolean().optional(),
    selectedItemIds: z.array(z.string().min(1).max(512)).max(250).optional(),
    explicitItemIds: z.array(z.string().min(1).max(512)).max(250).optional(),
  })
  .strict();

const historyReclaimPolicyUpdateSchema = z
  .object({
    enabled: z.boolean().optional(),
    idleDays: idleDaysSchema.optional(),
  })
  .strict()
  .refine(
    (value) => value.enabled !== undefined || value.idleDays !== undefined,
    { message: "At least one policy field is required" },
  );

const cleanupRequestSchema = z.union([
  z
    .object({
      categories: z.array(z.enum(STORAGE_CLEANUP_CATEGORIES)).min(1).max(10),
    })
    .strict(),
  z
    .object({
      historyReclaimExecute: historyReclaimExecuteSchema,
    })
    .strict(),
  z
    .object({
      historyReclaimPolicyUpdate: historyReclaimPolicyUpdateSchema,
    })
    .strict(),
]);

const openFolderRequestSchema = z
  .object({
    target: z.enum(ALLOWED_STORAGE_FOLDER_TARGETS),
  })
  .strict();

export function parseStorageCleanupRequest(request: unknown) {
  return cleanupRequestSchema.parse(request);
}

export function parseStorageOpenFolderRequest(request: unknown) {
  return openFolderRequestSchema.parse(request);
}

export function registerStorageManagerIpcHandlers(
  handleMainFrame: (
    channel: string,
    handler: (...args: unknown[]) => unknown,
  ) => void,
  rejectForbiddenKeys: (value: unknown) => unknown,
  bridge: StorageManagerBridge | undefined,
): () => void {
  if (!bridge) return () => {};

  handleMainFrame(IPC.storageManagerGetSummary, (request) => {
    const parsed =
      request === undefined
        ? undefined
        : getSummaryRequestSchema.parse(rejectForbiddenKeys(request));
    return bridge.getSummary(parsed);
  });

  handleMainFrame(IPC.storageManagerCleanup, (request) => {
    const parsed = cleanupRequestSchema.parse(rejectForbiddenKeys(request));
    return bridge.cleanup(parsed);
  });

  handleMainFrame(IPC.storageManagerOpenFolder, (request) => {
    const parsed = openFolderRequestSchema.parse(rejectForbiddenKeys(request));
    return bridge.openFolder(parsed);
  });

  return () => {};
}
