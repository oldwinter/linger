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

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function normalizeOcrBox(rawBox: unknown): number[][] {
  if (!Array.isArray(rawBox)) return [];
  const points: number[][] = [];
  for (const pt of rawBox) {
    if (!Array.isArray(pt) || pt.length < 2) continue;
    const x = pt[0];
    const y = pt[1];
    if (
      typeof x === "number" &&
      Number.isFinite(x) &&
      typeof y === "number" &&
      Number.isFinite(y)
    ) {
      points.push([x, y]);
    }
  }
  return points;
}

export function normalizeLocalOcrLine(raw: unknown): LocalOcrLine | null {
  if (!isPlainObject(raw)) return null;
  const text = typeof raw.text === "string" ? raw.text : "";
  const confidence =
    typeof raw.confidence === "number" && Number.isFinite(raw.confidence)
      ? Math.max(0, Math.min(1, raw.confidence))
      : 0;
  return {
    box: normalizeOcrBox(raw.box),
    confidence,
    text,
  };
}

export function normalizeLocalOcrResponse(raw: unknown): LocalOcrResponse {
  if (!isPlainObject(raw)) {
    return {
      latency_ms: 0,
      lines: [],
      model: "",
      provider: "",
      text: "",
    };
  }
  const lines: LocalOcrLine[] = [];
  if (Array.isArray(raw.lines)) {
    for (const entry of raw.lines) {
      const normalized = normalizeLocalOcrLine(entry);
      if (normalized !== null) {
        lines.push(normalized);
      }
    }
  }
  const latencyMs =
    typeof raw.latency_ms === "number" &&
    Number.isFinite(raw.latency_ms) &&
    raw.latency_ms >= 0
      ? raw.latency_ms
      : 0;
  return {
    latency_ms: latencyMs,
    lines,
    model: typeof raw.model === "string" ? raw.model : "",
    provider: typeof raw.provider === "string" ? raw.provider : "",
    text: typeof raw.text === "string" ? raw.text : "",
  };
}

export function buildOcrLineKeys(
  lines: readonly Pick<LocalOcrLine, "text">[],
): string[] {
  const counts = new Map<string, number>();
  return lines.map((line) => {
    const base = line.text.slice(0, 24);
    const seen = counts.get(base) ?? 0;
    counts.set(base, seen + 1);
    return seen === 0 ? `line:${base}` : `line:${base}#${seen}`;
  });
}

export async function runLocalComputerOcr(
  client: TeamHubClient,
  tenantId: string,
  computerId: string,
  body: LocalOcrRequest,
  signal?: AbortSignal,
): Promise<LocalOcrResponse> {
  const data = await teamHubData(
    client.api.POST(localComputerOcrPath, {
      body,
      params: { path: { computerId, tenantId } },
      signal,
    }),
  );
  return normalizeLocalOcrResponse(data);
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

export function formatOcrFileSize(bytes: number): string {
  if (bytes >= 1024 * 1024) {
    return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
  }
  if (bytes >= 1024) {
    return `${Math.max(1, Math.round(bytes / 1024))} KB`;
  }
  return `${bytes} B`;
}

export function readFileAsDataUrl(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(new Error("Could not read image file."));
    reader.onload = () => {
      if (typeof reader.result === "string") {
        resolve(reader.result);
      } else {
        reject(new Error("Unexpected image read result."));
      }
    };
    reader.readAsDataURL(file);
  });
}

export function isAllowedOcrImageFile(file: File): boolean {
  if (file.type && ACCEPTED_OCR_MIME_TYPES.has(file.type.toLowerCase())) {
    return true;
  }
  return /\.(png|jpe?g|webp|bmp|tiff?)$/iu.test(file.name);
}

export function inferOcrMimeType(file: File): string {
  if (file.type && ACCEPTED_OCR_MIME_TYPES.has(file.type.toLowerCase())) {
    return file.type.toLowerCase();
  }
  const lower = file.name.toLowerCase();
  if (lower.endsWith(".jpg") || lower.endsWith(".jpeg")) return "image/jpeg";
  if (lower.endsWith(".webp")) return "image/webp";
  if (lower.endsWith(".bmp")) return "image/bmp";
  if (lower.endsWith(".tif") || lower.endsWith(".tiff")) return "image/tiff";
  return "image/png";
}

export function extractBase64Payload(dataUrl: string): string {
  const commaIndex = dataUrl.indexOf(",");
  return commaIndex >= 0 ? dataUrl.slice(commaIndex + 1) : dataUrl;
}

export async function copyTextHonest(text: string): Promise<boolean> {
  if (
    typeof navigator !== "undefined" &&
    navigator.clipboard &&
    typeof navigator.clipboard.writeText === "function"
  ) {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      // Fall through to execCommand fallback below.
    }
  }
  if (
    typeof document !== "undefined" &&
    document.body &&
    typeof document.execCommand === "function"
  ) {
    const textarea = document.createElement("textarea");
    textarea.value = text;
    textarea.setAttribute("readonly", "");
    textarea.style.position = "fixed";
    textarea.style.opacity = "0";
    textarea.style.pointerEvents = "none";
    document.body.appendChild(textarea);
    try {
      textarea.select();
      return Boolean(document.execCommand("copy"));
    } catch {
      return false;
    } finally {
      document.body.removeChild(textarea);
    }
  }
  return false;
}
