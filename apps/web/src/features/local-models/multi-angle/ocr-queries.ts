import type { components } from "@linger/wire-contracts/teamhub-public/types";

import { teamHubData } from "@/features/teamhub/teamhub-api";
import type { TeamHubClient } from "@/features/teamhub/teamhub-client";
import type { Translate } from "@/i18n/language";

import { localModelsMultiAngleMessages as m } from "./multi-angle.messages";

type Schemas = components["schemas"];
export type LocalOcrRequest = Schemas["LocalOcrRequest"];
export type LocalOcrResponse = Schemas["LocalOcrResponse"];
export type LocalOcrLine = Schemas["LocalOcrLine"];

export const localComputerOcrPath =
  "/v0/tenants/{tenantId}/local-computers/{computerId}/local-models/ocr";

/** Raw binary ceiling matching the control-plane 2.5 MiB live-test cap. */
export const MAX_LIVE_OCR_FILE_BYTES = (5 * 1024 * 1024) / 2;

export const ACCEPTED_OCR_MIME_TYPES = new Set([
  "image/png",
  "image/jpeg",
  "image/webp",
  "image/bmp",
  "image/tiff",
]);

export function runLocalComputerOcr(
  client: TeamHubClient,
  tenantId: string,
  computerId: string,
  body: LocalOcrRequest,
  signal?: AbortSignal,
) {
  return teamHubData(
    client.api.POST(localComputerOcrPath, {
      body,
      params: { path: { computerId, tenantId } },
      signal,
    }),
  );
}

export function formatOcrProviderLabel(
  provider: string | null | undefined,
  t: Translate,
): string {
  const normalized = (provider ?? "").trim().toLowerCase();
  if (normalized.includes("coreml")) return t(m.backendLabelCoreml);
  if (normalized.includes("cuda")) return t(m.backendLabelCuda);
  if (normalized.includes("dml") || normalized.includes("directml")) {
    return t(m.backendLabelDirectml);
  }
  if (normalized.includes("metal")) return t(m.backendLabelMetal);
  return t(m.backendLabelCpu);
}
