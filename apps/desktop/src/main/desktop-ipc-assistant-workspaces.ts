import { z } from "zod";

import {
  ALLOWED_ASSISTANT_WORKSPACE_OPEN_TARGETS,
  IPC,
} from "../shared/api.js";
import {
  isValidOpaqueAgentId,
  type AssistantWorkspacesBridge,
} from "./assistant-workspaces.js";

const opaqueAgentIdSchema = z
  .string()
  .min(1)
  .max(128)
  .refine((val) => isValidOpaqueAgentId(val), {
    message: "Invalid assistant identifier",
  });

const optionalDisplayNameSchema = z.string().max(160).optional();

const getSummaryRequestSchema = z
  .object({
    forceRefresh: z.boolean().optional(),
  })
  .strict()
  .optional();

const pickOverrideRequestSchema = z
  .object({
    agentId: opaqueAgentIdSchema,
    displayName: optionalDisplayNameSchema,
  })
  .strict();

const clearOverrideRequestSchema = z
  .object({
    agentId: opaqueAgentIdSchema,
  })
  .strict();

const openFolderRequestSchema = z
  .object({
    target: z.enum(ALLOWED_ASSISTANT_WORKSPACE_OPEN_TARGETS),
    agentId: opaqueAgentIdSchema.optional(),
    displayName: optionalDisplayNameSchema,
    migrationId: z
      .string()
      .min(1)
      .max(64)
      .regex(/^[a-zA-Z0-9_-]+$/u, "Invalid migration identifier")
      .optional(),
  })
  .strict()
  .superRefine((val, ctx) => {
    if (val.target !== "default_root" && !val.agentId) {
      ctx.addIssue({
        code: "custom",
        path: ["agentId"],
        message: "agentId is required for assistant folder targets",
      });
    }
  });

const migrateRequestSchema = z
  .object({
    agentId: opaqueAgentIdSchema,
    displayName: optionalDisplayNameSchema,
    expectedConfigRevision: z.number().int().min(0).optional(),
    expectedTargetPath: z.string().min(1).max(4096).optional(),
  })
  .strict();

export function parseAssistantWorkspacePickOverrideRequest(request: unknown) {
  return pickOverrideRequestSchema.parse(request);
}

export function parseAssistantWorkspaceOpenFolderRequest(request: unknown) {
  return openFolderRequestSchema.parse(request);
}

export function parseAssistantWorkspaceMigrateRequest(request: unknown) {
  return migrateRequestSchema.parse(request);
}

export function registerAssistantWorkspacesIpcHandlers(
  handleMainFrame: (
    channel: string,
    handler: (...args: unknown[]) => unknown,
  ) => void,
  rejectForbiddenKeys: (value: unknown) => unknown,
  bridge: AssistantWorkspacesBridge | undefined,
): () => void {
  if (!bridge) return () => {};

  handleMainFrame(IPC.assistantWorkspacesGetSummary, (request) => {
    const parsed =
      request === undefined
        ? undefined
        : getSummaryRequestSchema.parse(rejectForbiddenKeys(request));
    return bridge.getSummary(parsed);
  });

  handleMainFrame(IPC.assistantWorkspacesPickAndSetDefaultRoot, (request) => {
    if (request !== undefined) {
      throw new Error("Unexpected arguments for pickAndSetDefaultRoot");
    }
    return bridge.pickAndSetDefaultRoot();
  });

  handleMainFrame(IPC.assistantWorkspacesResetDefaultRoot, (request) => {
    if (request !== undefined) {
      throw new Error("Unexpected arguments for resetDefaultRoot");
    }
    return bridge.resetDefaultRoot();
  });

  handleMainFrame(IPC.assistantWorkspacesPickAndSetOverride, (request) => {
    const parsed = pickOverrideRequestSchema.parse(
      rejectForbiddenKeys(request),
    );
    return bridge.pickAndSetAssistantOverride(parsed);
  });

  handleMainFrame(IPC.assistantWorkspacesClearOverride, (request) => {
    const parsed = clearOverrideRequestSchema.parse(
      rejectForbiddenKeys(request),
    );
    return bridge.clearAssistantOverride(parsed);
  });

  handleMainFrame(IPC.assistantWorkspacesOpenFolder, (request) => {
    const parsed = openFolderRequestSchema.parse(rejectForbiddenKeys(request));
    return bridge.openFolder(parsed);
  });

  handleMainFrame(IPC.assistantWorkspacesMigrateLegacy, (request) => {
    const parsed = migrateRequestSchema.parse(rejectForbiddenKeys(request));
    return bridge.migrateLegacyOutputs(parsed);
  });

  return () => {};
}
