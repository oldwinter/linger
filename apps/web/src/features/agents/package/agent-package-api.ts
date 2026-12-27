import type { components } from "@linger/wire-contracts/teamhub-public/types";

import {
  desktopAgentPackages,
  type DesktopAgentPackageRevealResult,
} from "@/app/desktop-shell";
import { TeamHubError } from "@/features/teamhub/teamhub-client";
import type { TeamHubClient } from "@/features/teamhub/teamhub-client";

import { trimmedString } from "./agent-package-guards";

export type AgentPackageExportOptions =
  components["schemas"]["AgentPackageExportRequest"];
export type AgentPackageBundleExportOptions =
  components["schemas"]["AgentPackageBundleExportRequest"];
export type AgentPackageBlockedResponse =
  components["schemas"]["AgentPackageBlockedResponse"];
export type AgentPackageImportResponse =
  components["schemas"]["AgentPackageImportResponse"];
export type AgentPackageImportAgentItem =
  components["schemas"]["AgentPackageImportAgentItem"];
export type AgentPackageImportedAgent =
  components["schemas"]["AgentPackageImportedAgent"];
export type AgentPackageManifestSummary =
  components["schemas"]["AgentPackageManifestSummary"];
export type AgentPackageSecretFinding =
  components["schemas"]["AgentPackageSecretFinding"];
export type AgentPackageTargetComputer =
  components["schemas"]["AgentPackageTargetComputer"];
export type AgentPackageTargetWorkspaceGrant =
  components["schemas"]["AgentPackageTargetWorkspaceGrant"];
export type AgentPackageTargetRuntime =
  components["schemas"]["AgentPackageTargetRuntime"];
export type AgentPackageRuntimeResolution =
  components["schemas"]["AgentPackageRuntimeResolution"];
export type AgentPackageRuntimeResolutionMatchKind =
  components["schemas"]["AgentPackageRuntimeResolutionMatchKind"];
export type AgentPackageConflictPolicy =
  components["schemas"]["AgentPackageConflictPolicy"];
export type AgentPackageWorkspaceMergePolicy =
  components["schemas"]["AgentPackageWorkspaceMergePolicy"];
export type AgentPackageWorkspacePreview =
  components["schemas"]["AgentPackageWorkspacePreview"];
export type AgentPackageWorkspaceImportResult =
  components["schemas"]["AgentPackageWorkspaceImportResult"];
export type AgentPackageChecklistItem =
  components["schemas"]["AgentPackageChecklistItem"];
export type AgentPackageChecklistCategory =
  components["schemas"]["AgentPackageChecklistCategory"];
export type AgentPackageChecklistSeverity =
  components["schemas"]["AgentPackageChecklistSeverity"];
export type AgentPackageRedactionItem =
  components["schemas"]["AgentPackageRedactionItem"];
export type AgentPackageVisibilityScope =
  components["schemas"]["AgentPackageVisibilityScope"];
export type AgentPackagePreviewMessage =
  components["schemas"]["AgentPackagePreviewMessage"];
export type AgentPackagePreviewChatResponse =
  components["schemas"]["AgentPackagePreviewChatResponse"];
export type AgentPackageSandboxGuarantee =
  AgentPackagePreviewChatResponse["sandbox_guarantees"][number];

export const MAX_AGENT_PACKAGE_PREVIEW_TURNS = 3;
export const MAX_AGENT_PACKAGE_TAGLINE_CHARS = 140;
export const MAX_AGENT_PACKAGE_DEMO_PROMPTS = 3;
export const MAX_AGENT_PACKAGE_DEMO_PROMPT_CHARS = 200;
export const MAX_AGENT_PACKAGE_PREVIEW_MESSAGE_CHARS = 2000;
export const MAX_AGENT_PACKAGE_ARCHIVE_BASE64_CHARS = 24_000_000;
export const MIN_AGENT_PACKAGE_PASSPHRASE_CHARS = 8;
export const MAX_AGENT_PACKAGE_PASSPHRASE_CHARS = 256;

export interface AgentPackageAgentOverride {
  slug: string;
  include?: boolean;
  name?: string;
  conflict_policy?: AgentPackageConflictPolicy;
  computer_id?: string;
  workspace_grant_id?: string;
  runtime_type?: string;
  model?: string;
  reasoning_effort?: string;
  visibility_scope?: AgentPackageVisibilityScope;
}

export type AgentPackageExportOutcome =
  | {
      blocked: false;
      blob: Blob;
      filename: string;
      sha256?: string;
      encrypted: boolean;
      redactionsCount: number;
      sizeBytes: number;
    }
  | {
      blocked: true;
      response: AgentPackageBlockedResponse;
    };

export type AgentPackageImportOutcome =
  | {
      blocked: false;
      passphraseError?: undefined;
      response: AgentPackageImportResponse;
    }
  | {
      blocked: true;
      passphraseError?: undefined;
      response: AgentPackageBlockedResponse;
    }
  | {
      blocked: false;
      passphraseError: "required" | "invalid";
      message: string;
    };

export type AgentPackagePreviewChatOutcome =
  | {
      blocked: false;
      response: AgentPackagePreviewChatResponse;
    }
  | {
      blocked: true;
      response: AgentPackageBlockedResponse;
    };

export interface AgentPackageImportInput {
  file: File;
  dryRun: boolean;
  passphrase?: string;
  name?: string;
  computerId?: string;
  workspaceGrantId?: string;
  runtimeType?: string;
  model?: string;
  reasoningEffort?: string;
  visibilityScope?: AgentPackageVisibilityScope;
  conflictPolicy?: AgentPackageConflictPolicy;
  workspaceMergePolicy?: AgentPackageWorkspaceMergePolicy;
  importMemory?: boolean;
  importSkills?: boolean;
  importSchedules?: boolean;
  importLookAround?: boolean;
  importMcpServers?: boolean;
  importPersonalProfile?: boolean;
  importMyRules?: boolean;
  importAccountSettings?: boolean;
  agentOverrides?: readonly AgentPackageAgentOverride[];
}

export type SavedExportPackageOutcome =
  | {
      saved: true;
      method: "desktop";
      filename: string;
      path: string;
      sizeBytes: number;
    }
  | {
      saved: true;
      method: "browser";
      filename: string;
      sizeBytes: number;
    }
  | {
      saved: false;
      cancelled: boolean;
      message?: string;
    };

function extractBlockedResponse(
  error: unknown,
): AgentPackageBlockedResponse | null {
  if (!(error instanceof TeamHubError) || error.status !== 422) {
    return null;
  }
  const details = error.details as unknown as
    | Partial<AgentPackageBlockedResponse>
    | undefined;
  if (details && details.blocked === true) {
    return {
      blocked: true,
      code:
        typeof details.code === "string" ? details.code : "SECRET_SCAN_BLOCKED",
      message:
        typeof details.message === "string" ? details.message : error.message,
      findings: Array.isArray(details.findings) ? details.findings : [],
      stripped: Array.isArray(details.stripped) ? details.stripped : [],
    };
  }
  return null;
}

function extractPassphraseError(
  error: unknown,
): { kind: "required" | "invalid"; message: string } | null {
  if (!(error instanceof TeamHubError)) {
    return null;
  }
  const code = error.code?.toUpperCase() ?? "";
  if (code === "PASSPHRASE_REQUIRED") {
    return { kind: "required", message: error.message };
  }
  if (code === "INVALID_PASSPHRASE") {
    return { kind: "invalid", message: error.message };
  }
  return null;
}

function parseFilename(disposition: string | null, fallback: string): string {
  if (!disposition) return fallback;
  const match = /filename="([^"]+)"/u.exec(disposition);
  return match?.[1] || fallback;
}

function parseRedactionsCount(header: string | null): number {
  if (!header) return 0;
  const parsed = Number.parseInt(header, 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 0;
}

function buildExportSuccessOutcome(
  data: unknown,
  headers: Headers,
  fallbackFilename: string,
): Extract<AgentPackageExportOutcome, { blocked: false }> {
  const encrypted = headers.get("x-linger-package-encrypted") === "true";
  const blob =
    data instanceof Blob
      ? data
      : new Blob([data as BlobPart], {
          type: encrypted ? "application/octet-stream" : "application/zip",
        });
  const defaultName = encrypted ? "backup.linger-backup.enc" : fallbackFilename;
  return {
    blocked: false,
    blob,
    filename: parseFilename(headers.get("content-disposition"), defaultName),
    sha256: headers.get("x-linger-package-sha256") ?? undefined,
    encrypted,
    redactionsCount: parseRedactionsCount(
      headers.get("x-linger-package-redactions-count"),
    ),
    sizeBytes: blob.size,
  };
}

/**
 * Exports one Sponsor-owned Agent as a Schema v2.0 `.linger-agent.zip` or
 * Argon2id + AES-256-GCM encrypted `.linger-backup.enc` archive.
 */
export async function exportAgentPackage(
  client: Pick<TeamHubClient, "api">,
  tenantId: string,
  agentId: string,
  options: AgentPackageExportOptions,
): Promise<AgentPackageExportOutcome> {
  try {
    const result = await client.api.POST(
      "/v0/tenants/{tenantId}/agents/{agentId}/export-package",
      {
        params: { path: { tenantId, agentId } },
        body: options,
        parseAs: "blob",
      },
    );
    return buildExportSuccessOutcome(
      result.data,
      result.response.headers,
      "agent.linger-agent.zip",
    );
  } catch (error) {
    const blocked = extractBlockedResponse(error);
    if (blocked) {
      return { blocked: true, response: blocked };
    }
    throw error;
  }
}

/**
 * Exports multiple Sponsor-owned Agents and optional workspace settings
 * (L1 Personal Profile, My Rules, Account global settings & client preferences)
 * as a Schema v2.0 migration bundle or encrypted personal backup.
 */
export async function exportAgentBundle(
  client: Pick<TeamHubClient, "api">,
  tenantId: string,
  options: AgentPackageBundleExportOptions,
): Promise<AgentPackageExportOutcome> {
  try {
    const result = await client.api.POST(
      "/v0/tenants/{tenantId}/agent-packages/export-bundle",
      {
        params: { path: { tenantId } },
        body: options,
        parseAs: "blob",
      },
    );
    return buildExportSuccessOutcome(
      result.data,
      result.response.headers,
      "linger-migration.linger-agent.zip",
    );
  } catch (error) {
    const blocked = extractBlockedResponse(error);
    if (blocked) {
      return { blocked: true, response: blocked };
    }
    throw error;
  }
}

/**
 * Validates/previews (`dryRun=true`) or imports (`dryRun=false`) a single-Agent
 * archive, full-machine migration bundle, or encrypted backup.
 */
export async function importAgentPackage(
  client: Pick<TeamHubClient, "api">,
  tenantId: string,
  input: AgentPackageImportInput,
): Promise<AgentPackageImportOutcome> {
  const form = new FormData();
  form.set("package", input.file, input.file.name || "agent.linger-agent.zip");
  if (input.passphrase) form.set("passphrase", input.passphrase);
  const name = trimmedString(input.name);
  if (name) form.set("name", name);
  const computerId = trimmedString(input.computerId);
  if (computerId) form.set("computer_id", computerId);
  const workspaceGrantId = trimmedString(input.workspaceGrantId);
  if (workspaceGrantId) form.set("workspace_grant_id", workspaceGrantId);
  const runtimeType = trimmedString(input.runtimeType);
  if (runtimeType) form.set("runtime_type", runtimeType);
  const model = trimmedString(input.model);
  if (model) form.set("model", model);
  const reasoningEffort = trimmedString(input.reasoningEffort);
  if (reasoningEffort) form.set("reasoning_effort", reasoningEffort);
  if (input.visibilityScope)
    form.set("visibility_scope", input.visibilityScope);
  if (input.conflictPolicy) form.set("conflict_policy", input.conflictPolicy);
  if (input.workspaceMergePolicy)
    form.set("workspace_merge_policy", input.workspaceMergePolicy);
  if (input.importMemory !== undefined)
    form.set("import_memory", input.importMemory ? "true" : "false");
  if (input.importSkills !== undefined)
    form.set("import_skills", input.importSkills ? "true" : "false");
  if (input.importSchedules !== undefined)
    form.set("import_schedules", input.importSchedules ? "true" : "false");
  if (input.importLookAround !== undefined)
    form.set("import_look_around", input.importLookAround ? "true" : "false");
  if (input.importMcpServers !== undefined)
    form.set("import_mcp_servers", input.importMcpServers ? "true" : "false");
  if (input.importPersonalProfile !== undefined)
    form.set(
      "import_personal_profile",
      input.importPersonalProfile ? "true" : "false",
    );
  if (input.importMyRules !== undefined)
    form.set("import_my_rules", input.importMyRules ? "true" : "false");
  if (input.importAccountSettings !== undefined)
    form.set(
      "import_account_settings",
      input.importAccountSettings ? "true" : "false",
    );
  if (input.agentOverrides && input.agentOverrides.length > 0) {
    form.set("agent_overrides_json", JSON.stringify(input.agentOverrides));
  }

  try {
    const result = await client.api.POST(
      "/v0/tenants/{tenantId}/agents/import-package",
      {
        params: {
          path: { tenantId },
          query: { dry_run: input.dryRun },
        },
        body: form as unknown as components["schemas"]["AgentPackagePublicImportMultipart"],
        bodySerializer: (value) => value as unknown as BodyInit,
      },
    );
    return {
      blocked: false,
      response: result.data as AgentPackageImportResponse,
    };
  } catch (error) {
    const blocked = extractBlockedResponse(error);
    if (blocked) {
      return { blocked: true, response: blocked };
    }
    const passphraseError = extractPassphraseError(error);
    if (passphraseError) {
      return {
        blocked: false,
        passphraseError: passphraseError.kind,
        message: passphraseError.message,
      };
    }
    throw error;
  }
}

/**
 * Encodes a binary .linger-agent.zip File to standard base64 using fixed-size
 * chunks so large archives never trigger call-stack overflow.
 */
export async function encodeArchiveFileToBase64(file: File): Promise<string> {
  const buffer =
    typeof file.arrayBuffer === "function"
      ? await file.arrayBuffer()
      : await new Response(file).arrayBuffer();
  const bytes = new Uint8Array(buffer);
  const chunkSize = 0x8000;
  const parts: string[] = [];
  for (let offset = 0; offset < bytes.length; offset += chunkSize) {
    const slice = bytes.subarray(offset, offset + chunkSize);
    let chunk = "";
    for (let i = 0; i < slice.length; i += 1) {
      chunk += String.fromCharCode(slice[i]!);
    }
    parts.push(chunk);
  }
  return btoa(parts.join(""));
}

/**
 * Runs one stateless, zero-permission sandbox trial turn against a plaintext
 * single-Agent archive. Server enforces at most 3 user turns.
 */
export async function previewChatAgentPackage(
  client: Pick<TeamHubClient, "api">,
  tenantId: string,
  input: {
    archiveBase64: string;
    messages: readonly AgentPackagePreviewMessage[];
  },
  signal?: AbortSignal,
): Promise<AgentPackagePreviewChatOutcome> {
  try {
    const result = await client.api.POST(
      "/v0/tenants/{tenantId}/agents/package-preview-chat",
      {
        params: { path: { tenantId } },
        body: {
          archive_base64: input.archiveBase64,
          messages: [...input.messages],
        },
        signal,
      },
    );
    return {
      blocked: false,
      response: result.data as AgentPackagePreviewChatResponse,
    };
  } catch (error) {
    const blocked = extractBlockedResponse(error);
    if (blocked) {
      return { blocked: true, response: blocked };
    }
    throw error;
  }
}

/** Triggers a safe browser file download for an exported package Blob. */
export function triggerPackageDownload(blob: Blob, filename: string): void {
  if (typeof URL.createObjectURL !== "function") return;
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = filename;
  anchor.style.display = "none";
  document.body.append(anchor);
  anchor.click();
  anchor.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 1_000);
}

/**
 * Saves an exported package via LingerX Desktop's native Save As dialog when
 * available, falling back seamlessly to a standard browser download on Web.
 */
export async function saveExportedPackage(
  blob: Blob,
  filename: string,
): Promise<SavedExportPackageOutcome> {
  const bridge = desktopAgentPackages();
  if (bridge) {
    const buffer =
      typeof blob.arrayBuffer === "function"
        ? await blob.arrayBuffer()
        : await new Response(blob).arrayBuffer();
    const result = await bridge.savePackage({
      filename,
      bytes: new Uint8Array(buffer),
    });
    if (result.ok) {
      return {
        saved: true,
        method: "desktop",
        filename: result.filename,
        path: result.path,
        sizeBytes: result.sizeBytes,
      };
    }
    return {
      saved: false,
      cancelled: result.code === "CANCELLED",
      message: result.message,
    };
  }
  triggerPackageDownload(blob, filename);
  return {
    saved: true,
    method: "browser",
    filename,
    sizeBytes: blob.size,
  };
}

/** Reveals a Desktop-saved export file inside Finder / File Explorer. */
export async function revealExportedPackage(
  savedPath: string,
): Promise<DesktopAgentPackageRevealResult> {
  const bridge = desktopAgentPackages();
  if (!bridge) {
    return { ok: false, code: "NOT_ALLOWED" };
  }
  return bridge.revealSavedPackage(savedPath);
}

/** Formats byte counts into compact human-readable file sizes. */
export function formatPackageBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
  if (bytes < 1024) return `${bytes} B`;
  const kib = bytes / 1024;
  if (kib < 1024) return `${kib.toFixed(kib >= 100 ? 0 : 1)} KB`;
  const mib = kib / 1024;
  return `${mib.toFixed(mib >= 100 ? 0 : 1)} MB`;
}
