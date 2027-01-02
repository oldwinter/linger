import { useMutation, useQueryClient } from "@tanstack/react-query";

import { needsYouInboxQueryKey } from "@/features/rooms/action-center/use-needs-you-inbox";
import { teamHubData } from "@/features/teamhub/teamhub-api";
import type { TeamHubClient } from "@/features/teamhub/teamhub-client";
import { useOptionalTeamHubRuntime } from "@/features/teamhub/teamhub-runtime";

import { opsCanvasSnapshotQueryKey } from "../ops-canvas-queries";
import type {
  OpsCanvasWorkflowDiffRequest,
  OpsCanvasWorkflowDiffResponse,
  OpsCanvasWorkflowExportResponse,
  OpsCanvasWorkflowImportRequest,
  OpsCanvasWorkflowImportResponse,
  OpsCanvasWorkflowValidateRequest,
  OpsCanvasWorkflowValidateResponse,
} from "../ops-canvas-types";
import { generateWorkflowImportOperationId } from "./ops-canvas-workflow-model";

/** Exports the caller's Ops Canvas workflow as a deterministic `.linger-workflow.yaml`. */
export async function exportOpsCanvasWorkflow(
  client: TeamHubClient,
  tenantId: string,
): Promise<OpsCanvasWorkflowExportResponse> {
  return await teamHubData(
    client.api.GET("/v0/tenants/{tenantId}/ops-canvas/workflow/export", {
      params: { path: { tenantId } },
    }),
  );
}

/** Validates a `.linger-workflow.yaml` document without mutating Ops Canvas state. */
export async function validateOpsCanvasWorkflow(
  client: TeamHubClient,
  tenantId: string,
  body: OpsCanvasWorkflowValidateRequest,
): Promise<OpsCanvasWorkflowValidateResponse> {
  return await teamHubData(
    client.api.POST("/v0/tenants/{tenantId}/ops-canvas/workflow/validate", {
      body,
      params: { path: { tenantId } },
    }),
  );
}

/** Computes a risk-tiered diff between the current canvas (or previousYaml) and nextYaml. */
export async function diffOpsCanvasWorkflow(
  client: TeamHubClient,
  tenantId: string,
  body: OpsCanvasWorkflowDiffRequest,
): Promise<OpsCanvasWorkflowDiffResponse> {
  return await teamHubData(
    client.api.POST("/v0/tenants/{tenantId}/ops-canvas/workflow/diff", {
      body,
      params: { path: { tenantId } },
    }),
  );
}

const DEFAULT_WORKFLOW_DOWNLOAD_FILENAME =
  "linger-ops-canvas.linger-workflow.yaml";

/**
 * Sanitizes a workflow export filename to a safe single-segment `.yaml` name:
 * - Strips path segments (`/` and `\`), `..` traversal sequences, and leading dots.
 * - Keeps only `[A-Za-z0-9._-]`.
 * - Ensures a single `.yaml` suffix (never `.yaml.yaml`).
 * - Falls back to `linger-ops-canvas.linger-workflow.yaml` when empty or degenerate.
 */
export function sanitizeWorkflowDownloadFilename(filename?: string): string {
  const raw = typeof filename === "string" ? filename.trim() : "";
  if (!raw) return DEFAULT_WORKFLOW_DOWNLOAD_FILENAME;
  const segments = raw.split(/[/\\]+/).filter(Boolean);
  let base = segments[segments.length - 1] ?? "";
  base = base
    .replace(/\.\.+/g, ".")
    .replace(/[^A-Za-z0-9._-]+/g, "-")
    .replace(/-+/g, "-")
    .replace(/[.-]+$/, "");
  if (!base) return DEFAULT_WORKFLOW_DOWNLOAD_FILENAME;

  const hasYamlSuffix = /\.ya?ml$/i.test(base);
  const hasLingerWorkflowSuffix = /\.linger-workflow(?:\.ya?ml)+$/i.test(base);
  const stem = base
    .replace(/(?:\.linger-workflow)?(?:\.ya?ml)+$/gi, "")
    .replace(/^[.-]+/, "")
    .replace(/[.-]+$/, "");
  if (!stem) return DEFAULT_WORKFLOW_DOWNLOAD_FILENAME;

  if (hasLingerWorkflowSuffix) {
    return `${stem}.linger-workflow.yaml`;
  }
  if (hasYamlSuffix) {
    return `${stem}.yaml`;
  }
  return `${stem}.linger-workflow.yaml`;
}

/** Downloads an exported `.linger-workflow.yaml` file and immediately revokes its object URL. */
export function downloadWorkflowYamlFile(
  yaml: string,
  filename = DEFAULT_WORKFLOW_DOWNLOAD_FILENAME,
): boolean {
  if (
    typeof yaml !== "string" ||
    !yaml.trim() ||
    typeof document === "undefined" ||
    typeof URL === "undefined" ||
    typeof URL.createObjectURL !== "function"
  ) {
    return false;
  }
  const safeName = sanitizeWorkflowDownloadFilename(filename);
  const blob = new Blob([yaml], { type: "application/yaml;charset=utf-8" });
  /* oxlint-disable react-doctor/no-create-object-url-without-revoke -- revoked synchronously in finally */
  const objectUrl = URL.createObjectURL(blob);
  /* oxlint-enable react-doctor/no-create-object-url-without-revoke */
  try {
    const anchor = document.createElement("a");
    anchor.href = objectUrl;
    anchor.download = safeName;
    anchor.rel = "noopener";
    document.body.appendChild(anchor);
    anchor.click();
    anchor.remove();
  } finally {
    URL.revokeObjectURL(objectUrl);
  }
  return true;
}

export interface ImportWorkflowVariables {
  readonly tenantId?: string;
  readonly body: OpsCanvasWorkflowImportRequest;
}

export function useImportOpsCanvasWorkflow(defaultTenantId: string) {
  const runtime = useOptionalTeamHubRuntime();
  const queryClient = useQueryClient();

  return useMutation<
    OpsCanvasWorkflowImportResponse,
    unknown,
    ImportWorkflowVariables
  >({
    mutationFn: async (variables) => {
      if (!runtime) {
        throw new Error("TeamHub runtime is unavailable.");
      }
      const targetTenantId = variables.tenantId || defaultTenantId;
      const operationId =
        variables.body.operationId?.trim() ||
        generateWorkflowImportOperationId();
      return await teamHubData(
        runtime.client.api.POST(
          "/v0/tenants/{tenantId}/ops-canvas/workflow/import",
          {
            body: {
              ...variables.body,
              operationId,
            },
            params: {
              header: {
                "Idempotency-Key": operationId,
              },
              path: { tenantId: targetTenantId },
            },
          },
        ),
      );
    },
    onSuccess: (res, variables) => {
      if (!res || res.dryRun) return;
      const targetTenantId = variables.tenantId || defaultTenantId;
      void Promise.all([
        queryClient.invalidateQueries({
          exact: true,
          queryKey: opsCanvasSnapshotQueryKey(targetTenantId),
        }),
        queryClient.invalidateQueries({
          queryKey: needsYouInboxQueryKey(targetTenantId),
        }),
      ]);
    },
  });
}
