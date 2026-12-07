import type { components } from "@linger/wire-contracts/teamhub-public/types";

import { TeamHubError } from "@/features/teamhub/teamhub-client";
import type { TeamHubClient } from "@/features/teamhub/teamhub-client";

export type AgentPackageExportOptions =
  components["schemas"]["AgentPackageExportRequest"];
export type AgentPackageBlockedResponse =
  components["schemas"]["AgentPackageBlockedResponse"];
export type AgentPackageImportResponse =
  components["schemas"]["AgentPackageImportResponse"];
export type AgentPackageManifestSummary =
  components["schemas"]["AgentPackageManifestSummary"];
export type AgentPackageSecretFinding =
  components["schemas"]["AgentPackageSecretFinding"];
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

export type AgentPackageExportOutcome =
  | {
      blocked: false;
      blob: Blob;
      filename: string;
      sha256?: string;
    }
  | {
      blocked: true;
      response: AgentPackageBlockedResponse;
    };

export type AgentPackageImportOutcome =
  | {
      blocked: false;
      response: AgentPackageImportResponse;
    }
  | {
      blocked: true;
      response: AgentPackageBlockedResponse;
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
  name?: string;
  computerId?: string;
  workspaceGrantId?: string;
  runtimeType?: string;
  model?: string;
  reasoningEffort?: string;
  importMemory?: boolean;
  importMcpServers?: boolean;
}

function extractBlockedResponse(
  error: unknown,
): AgentPackageBlockedResponse | null {
  if (!(error instanceof TeamHubError) || error.status !== 422) {
    return null;
  }
  const details = error.details as unknown as
    | Partial<AgentPackageBlockedResponse>
    | undefined;
  if (details && details.blocked === true && Array.isArray(details.findings)) {
    return {
      blocked: true,
      code:
        typeof details.code === "string" ? details.code : "SECRET_SCAN_BLOCKED",
      message:
        typeof details.message === "string" ? details.message : error.message,
      findings: details.findings,
      stripped: Array.isArray(details.stripped) ? details.stripped : [],
    };
  }
  return null;
}

function parseFilename(disposition: string | null): string {
  if (!disposition) return "agent.linger-agent.zip";
  const match = /filename="([^"]+)"/u.exec(disposition);
  return match?.[1] || "agent.linger-agent.zip";
}

/**
 * Exports one Sponsor-owned Agent as a secret-scanned .linger-agent.zip archive.
 * Returns `{ blocked: true, response }` cleanly when TeamHub returns HTTP 422.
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
    const blob =
      result.data instanceof Blob
        ? result.data
        : new Blob([result.data ?? ""], { type: "application/zip" });
    return {
      blocked: false,
      blob,
      filename: parseFilename(
        result.response.headers.get("content-disposition"),
      ),
      sha256:
        result.response.headers.get("x-linger-package-sha256") ?? undefined,
    };
  } catch (error) {
    const blocked = extractBlockedResponse(error);
    if (blocked) {
      return { blocked: true, response: blocked };
    }
    throw error;
  }
}

/**
 * Validates/previews (`dryRun=true`) or imports (`dryRun=false`) a
 * .linger-agent.zip archive via TeamHub's multipart upload endpoint.
 */
export async function importAgentPackage(
  client: Pick<TeamHubClient, "api">,
  tenantId: string,
  input: AgentPackageImportInput,
): Promise<AgentPackageImportOutcome> {
  const form = new FormData();
  form.set("package", input.file, input.file.name || "agent.linger-agent.zip");
  if (input.name?.trim()) form.set("name", input.name.trim());
  if (input.computerId?.trim())
    form.set("computer_id", input.computerId.trim());
  if (input.workspaceGrantId?.trim())
    form.set("workspace_grant_id", input.workspaceGrantId.trim());
  if (input.runtimeType?.trim())
    form.set("runtime_type", input.runtimeType.trim());
  if (input.model?.trim()) form.set("model", input.model.trim());
  if (input.reasoningEffort?.trim())
    form.set("reasoning_effort", input.reasoningEffort.trim());
  if (input.importMemory !== undefined)
    form.set("import_memory", input.importMemory ? "true" : "false");
  if (input.importMcpServers !== undefined)
    form.set("import_mcp_servers", input.importMcpServers ? "true" : "false");

  try {
    const result = await client.api.POST(
      "/v0/tenants/{tenantId}/agents/import-package",
      {
        params: {
          path: { tenantId },
          query: { dry_run: input.dryRun },
        },
        // FormData is sent natively by fetch without forcing a JSON content-type.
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
 * Runs one stateless, zero-permission sandbox trial turn against a v1.0 or v1.1
 * .linger-agent.zip archive. Server enforces at most 3 user turns.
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

/** Triggers a safe browser file download for an exported .linger-agent.zip Blob. */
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
