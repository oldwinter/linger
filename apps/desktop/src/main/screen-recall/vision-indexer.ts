import { rmSync, statSync } from "node:fs";
import path from "node:path";

import { z } from "zod";

import {
  assertLoopbackOnlyUrl,
  LocalOnlySecurityError,
  type CapturedFrame,
  type ExtractedVisionMetadata,
  type RecallRecord,
  type ScreenRecallConfig,
} from "./types.js";

const extractedSchema = z.object({
  app_name: z.string().trim().max(120).optional(),
  window_title: z.string().trim().max(240).optional(),
  summary: z.string().trim().max(500).default(""),
  extracted_text: z.string().trim().max(8_000).default(""),
  visual_tags: z.array(z.string().trim().min(1).max(40)).max(24).default([]),
  dominant_colors: z.array(z.string().trim().min(1).max(32)).max(8).default([]),
  urls: z.array(z.string().trim().min(1).max(512)).max(20).default([]),
});

const SENSITIVE_QUERY_KEYS = [
  "token",
  "key",
  "secret",
  "password",
  "auth",
  "session",
  "code",
];

const URL_IN_TEXT_RE = /https?:\/\/[^\s<>"')\]}]+/gi;

function sanitizeExtractedUrl(raw: string): string | null {
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    return null;
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
  parsed.username = "";
  parsed.password = "";
  for (const key of [...parsed.searchParams.keys()]) {
    const lower = key.toLowerCase();
    if (SENSITIVE_QUERY_KEYS.some((word) => lower.includes(word))) {
      parsed.searchParams.delete(key);
    }
  }
  return parsed.toString();
}

function normalizeTagList(
  values: readonly string[],
  maxCount: number,
): string[] {
  const seen = new Set<string>();
  const output: string[] = [];
  for (const raw of values) {
    const normalized = raw.trim().toLowerCase();
    if (!normalized || seen.has(normalized)) continue;
    seen.add(normalized);
    output.push(normalized);
    if (output.length >= maxCount) break;
  }
  return output;
}

function parseVisionJson(
  rawText: string,
  frame: CapturedFrame,
): ExtractedVisionMetadata {
  const trimmed = rawText.trim();
  const fenced = /^```(?:json)?\s*([\s\S]*?)\s*```$/i.exec(trimmed);
  const body = fenced ? fenced[1]! : trimmed;
  const firstBrace = body.indexOf("{");
  const lastBrace = body.lastIndexOf("}");
  if (firstBrace < 0 || lastBrace <= firstBrace) {
    return fallbackMetadata(frame, trimmed);
  }
  try {
    const parsed: unknown = JSON.parse(body.slice(firstBrace, lastBrace + 1));
    const validated = extractedSchema.safeParse(parsed);
    if (!validated.success) {
      return fallbackMetadata(frame, "");
    }
    const data = validated.data;
    const extractedText = data.extracted_text;
    const inlineUrls = extractedText.match(URL_IN_TEXT_RE) ?? [];
    const cleanUrls = new Set<string>();
    for (const candidate of [...data.urls, ...inlineUrls]) {
      const clean = sanitizeExtractedUrl(candidate);
      if (clean) cleanUrls.add(clean);
    }
    return {
      app_name: data.app_name || frame.window.appName,
      window_title: data.window_title || frame.window.windowTitle,
      summary:
        data.summary ||
        `${frame.window.appName}: ${frame.window.windowTitle}`.slice(0, 240),
      extracted_text: extractedText,
      visual_tags: normalizeTagList(data.visual_tags, 16),
      dominant_colors: normalizeTagList(data.dominant_colors, 6),
      urls: [...cleanUrls].slice(0, 20),
    };
  } catch {
    return fallbackMetadata(frame, "");
  }
}

function fallbackMetadata(
  frame: CapturedFrame,
  ocrText: string,
): ExtractedVisionMetadata {
  const cleanUrls = new Set<string>();
  for (const match of ocrText.match(URL_IN_TEXT_RE) ?? []) {
    const clean = sanitizeExtractedUrl(match);
    if (clean) cleanUrls.add(clean);
  }
  return {
    app_name: frame.window.appName,
    window_title: frame.window.windowTitle,
    summary: `${frame.window.appName} — ${frame.window.windowTitle}`.slice(
      0,
      240,
    ),
    extracted_text: ocrText.slice(0, 8_000),
    visual_tags: [],
    dominant_colors: [],
    urls: [...cleanUrls],
  };
}

interface VlmChatResponse {
  readonly choices?: readonly {
    readonly message?: { readonly content?: unknown };
  }[];
}

interface OcrEndpointResponse {
  readonly text?: unknown;
}

export interface VisionIndexer {
  indexFrame(
    frame: CapturedFrame,
    config: Pick<
      ScreenRecallConfig,
      "localVlmUrl" | "localVlmModelId" | "localOcrUrl" | "inferenceTimeoutMs"
    >,
  ): Promise<ExtractedVisionMetadata>;
}

export interface LocalVisionIndexerOptions {
  readonly fetchFn?: typeof fetch;
}

const VLM_SYSTEM_PROMPT = [
  "You are a 100% local screen memory indexer.",
  "Inspect the provided desktop window screenshot and output ONLY valid JSON with these exact keys:",
  '{"app_name":"...","window_title":"...","summary":"1-2 concise sentences","extracted_text":"visible readable text","visual_tags":["short-tag"],"dominant_colors":["color-name"],"urls":["https://..."]}',
  "Never invent content not visible in the frame. Keep extracted_text concise and omit sensitive tokens.",
].join("\n");

/**
 * Strictly 100% local OCR + VLM semantic extractor.
 * Every configured endpoint is validated via `assertLoopbackOnlyUrl` before any
 * request is sent; remote hosts throw `LocalOnlySecurityError` immediately.
 */
export class LocalVisionIndexer implements VisionIndexer {
  readonly #fetchFn: typeof fetch;

  constructor(options: LocalVisionIndexerOptions = {}) {
    this.#fetchFn = options.fetchFn ?? fetch;
  }

  async indexFrame(
    frame: CapturedFrame,
    config: Pick<
      ScreenRecallConfig,
      "localVlmUrl" | "localVlmModelId" | "localOcrUrl" | "inferenceTimeoutMs"
    >,
  ): Promise<ExtractedVisionMetadata> {
    const vlmUrl = assertLoopbackOnlyUrl(config.localVlmUrl);
    const ocrUrl = config.localOcrUrl
      ? assertLoopbackOnlyUrl(config.localOcrUrl)
      : null;

    const base64Image = frame.imageBytes.toString("base64");
    const dataUri = `data:${frame.mimeType};base64,${base64Image}`;

    let ocrText = "";
    if (ocrUrl) {
      ocrText = await this.#runLoopbackOcr(
        ocrUrl,
        base64Image,
        frame.mimeType,
        config.inferenceTimeoutMs,
      );
    }

    const userContent: unknown[] = [
      {
        type: "text",
        text: [
          `Active app: ${frame.window.appName}`,
          `Window title: ${frame.window.windowTitle}`,
          ...(ocrText
            ? [`Local OCR text hint:\n${ocrText.slice(0, 2_000)}`]
            : []),
        ].join("\n"),
      },
      {
        type: "image_url",
        image_url: { url: dataUri },
      },
    ];

    const response = await this.#fetchFn(vlmUrl.toString(), {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json",
      },
      redirect: "error",
      signal: AbortSignal.timeout(config.inferenceTimeoutMs),
      body: JSON.stringify({
        model: config.localVlmModelId,
        temperature: 0,
        max_tokens: 512,
        response_format: { type: "json_object" },
        messages: [
          { role: "system", content: VLM_SYSTEM_PROMPT },
          { role: "user", content: userContent },
        ],
      }),
    });

    if (!response.ok) {
      if (ocrText) {
        return fallbackMetadata(frame, ocrText);
      }
      throw new Error(`Local VLM endpoint returned HTTP ${response.status}`);
    }

    const payload = (await response.json()) as VlmChatResponse;
    const content = payload.choices?.[0]?.message?.content;
    if (typeof content !== "string") {
      return fallbackMetadata(frame, ocrText);
    }

    const extracted = parseVisionJson(content, frame);
    if (!extracted.extracted_text && ocrText) {
      return {
        ...extracted,
        extracted_text: ocrText.slice(0, 8_000),
      };
    }
    return extracted;
  }

  async #runLoopbackOcr(
    ocrUrl: URL,
    base64Image: string,
    mimeType: string,
    timeoutMs: number,
  ): Promise<string> {
    try {
      const response = await this.#fetchFn(ocrUrl.toString(), {
        method: "POST",
        headers: {
          "content-type": "application/json",
          accept: "application/json",
        },
        redirect: "error",
        signal: AbortSignal.timeout(timeoutMs),
        body: JSON.stringify({
          image_base64: base64Image,
          mime_type: mimeType,
        }),
      });
      if (!response.ok) return "";
      const payload = (await response.json()) as OcrEndpointResponse;
      return typeof payload.text === "string" ? payload.text.trim() : "";
    } catch {
      return "";
    }
  }
}

/** Confines raw frame deletion strictly inside `framesDir` to prevent path traversal. */
export function assertFramePathWithinRoot(
  framesDir: string,
  candidatePath: string,
): string {
  const resolvedRoot = path.resolve(framesDir);
  const resolvedTarget = path.resolve(candidatePath);
  const relative = path.relative(resolvedRoot, resolvedTarget);
  if (!relative || relative.startsWith("..") || path.isAbsolute(relative)) {
    throw new LocalOnlySecurityError(
      "PATH_OUTSIDE_ROOT",
      candidatePath,
      "frame path escapes frames directory",
    );
  }
  return resolvedTarget;
}

export interface PurgeExpiredResult {
  readonly purgedRecordIds: readonly string[];
  readonly purgedFiles: number;
}

/**
 * Deletes raw image files whose age exceeds `retentionHours` (or immediately
 * when `retentionHours <= 0`), leaving compact structured recall records intact.
 */
export function purgeExpiredRawFrames(
  framesDir: string,
  records: readonly RecallRecord[],
  retentionHours: number,
  nowMs: number = Date.now(),
): PurgeExpiredResult {
  const ttlMs = Math.max(0, retentionHours) * 60 * 60 * 1000;
  const purgedRecordIds: string[] = [];
  let purgedFiles = 0;

  for (const record of records) {
    if (!record.raw_frame_path) continue;
    const capturedMs = Date.parse(record.captured_at);
    const expired =
      ttlMs === 0 || Number.isNaN(capturedMs) || nowMs - capturedMs >= ttlMs;
    if (!expired) continue;

    const safePath = assertFramePathWithinRoot(
      framesDir,
      record.raw_frame_path,
    );
    try {
      const info = statSync(safePath);
      if (info.isFile()) {
        rmSync(safePath, { force: true });
        purgedFiles += 1;
      }
    } catch {
      // File may already have been removed; still mark record as purged.
    }
    purgedRecordIds.push(record.id);
  }

  return { purgedRecordIds, purgedFiles };
}
