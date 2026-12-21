import { z } from "zod";

import {
  ALLOWED_STORAGE_FOLDER_TARGETS,
  IPC,
  STORAGE_CLEANUP_CATEGORIES,
} from "../shared/api.js";
import type { StorageManagerBridge } from "./storage-manager.js";

const getSummaryRequestSchema = z
  .object({
    forceRefresh: z.boolean().optional(),
  })
  .strict()
  .optional();

const cleanupRequestSchema = z
  .object({
    categories: z.array(z.enum(STORAGE_CLEANUP_CATEGORIES)).min(1).max(10),
  })
  .strict();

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
