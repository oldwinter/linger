import type { LifeTicket } from "./queries";

export type ZineMotifKind =
  | "teacup"
  | "window"
  | "leaf"
  | "crane"
  | "lamp"
  | "bell"
  | "compass"
  | "book";

export type ZineDoodleQueueStatus = "queued_local" | "settled_preview";

export interface SundayZineMoment {
  readonly id: string;
  readonly text: string;
  readonly capturedAt: string;
  readonly source: "text" | "voice";
  readonly motif: ZineMotifKind;
  readonly queueStatus: ZineDoodleQueueStatus;
}

export interface SundayZinePanel {
  readonly page: number;
  readonly role: "front_cover" | "interior" | "back_cover";
  readonly title: string;
  readonly date: string;
  readonly caption: string;
  readonly motif: ZineMotifKind;
  readonly isQuietMargin: boolean;
  readonly isSample: boolean;
}

export interface ImpositionSlot {
  readonly page: number;
  readonly row: "top" | "bottom";
  readonly column: 0 | 1 | 2 | 3;
  readonly rotated180: boolean;
}

/**
 * Deterministic 4x2 single-sheet A4 landscape origami imposition:
 *   Top row (rotated 180 deg): [P5, P4, P3, P2]
 *   Bottom row (upright):      [P6, P7, P8, P1]
 */
export const SUNDAY_ZINE_IMPOSITION: readonly ImpositionSlot[] = [
  { column: 0, page: 5, rotated180: true, row: "top" },
  { column: 1, page: 4, rotated180: true, row: "top" },
  { column: 2, page: 3, rotated180: true, row: "top" },
  { column: 3, page: 2, rotated180: true, row: "top" },
  { column: 0, page: 6, rotated180: false, row: "bottom" },
  { column: 1, page: 7, rotated180: false, row: "bottom" },
  { column: 2, page: 8, rotated180: false, row: "bottom" },
  { column: 3, page: 1, rotated180: false, row: "bottom" },
] as const;

export const MAX_ZINE_MOMENT_LENGTH = 220;
export const MAX_STORED_MOMENTS = 12;

const MOTIF_CYCLE: readonly ZineMotifKind[] = [
  "teacup",
  "window",
  "leaf",
  "crane",
  "lamp",
  "bell",
  "compass",
  "book",
];

// Local credential/secret guard matching Life Alchemy's screenshot-safe posture.
const SENSITIVE_PATTERNS: readonly RegExp[] = [
  /\bsk-(?:ant-|proj-|live-|test-)?[A-Za-z0-9_-]{12,}/u,
  /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{16,}/u,
  /\bgithub_pat_[A-Za-z0-9_]{16,}/u,
  /\bth_(?:agent|run|sess|svc)_[A-Za-z0-9_-]{4,}/u,
  /\b(?:mcp|cli)_ctx_[A-Za-z0-9_-]{4,}/u,
  /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/u,
  /:\/\/[^/\s:@]+:[^/\s@]+@/u,
  /\bxox[baprs]-[A-Za-z0-9-]{10,}/u,
  /\bAKIA[0-9A-Z]{16}\b/u,
  /-----BEGIN [A-Z ]*PRIVATE KEY-----/u,
  /\bBearer\s+[A-Za-z0-9._-]{20,}/iu,
  /\b(?:api[_-]?key|password|passwd|secret[_-]?token)\s*[:=]\s*\S{6,}/iu,
];

export function containsSensitiveSecret(input: string): boolean {
  return SENSITIVE_PATTERNS.some((pattern) => pattern.test(input));
}

function stripControlChars(input: string): string {
  let out = "";
  for (let i = 0; i < input.length; i += 1) {
    const code = input.charCodeAt(i);
    const isForbidden =
      (code >= 0x00 && code <= 0x08) ||
      code === 0x0b ||
      code === 0x0c ||
      (code >= 0x0e && code <= 0x1f) ||
      code === 0x7f;
    if (!isForbidden) {
      out += input[i] ?? "";
    }
  }
  return out;
}

export function sanitizeMomentText(input: string): string {
  return stripControlChars(input)
    .replace(/\s+/gu, " ")
    .trim()
    .slice(0, MAX_ZINE_MOMENT_LENGTH);
}

export function pickMotifForText(text: string, indexOffset = 0): ZineMotifKind {
  let hash = indexOffset;
  for (let i = 0; i < text.length; i += 1) {
    hash = (hash * 31 + text.charCodeAt(i)) >>> 0;
  }
  return MOTIF_CYCLE[hash % MOTIF_CYCLE.length] ?? "teacup";
}

function momentsStorageKey(tenantId: string): string {
  return `lingerx:sunday-zine:moments:${tenantId}`;
}

export function readStoredZineMoments(tenantId: string): SundayZineMoment[] {
  if (typeof window === "undefined") return [];
  try {
    const raw = window.localStorage.getItem(momentsStorageKey(tenantId));
    if (!raw) return [];
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return [];
    const result: SundayZineMoment[] = [];
    for (const entry of parsed) {
      if (!entry || typeof entry !== "object") continue;
      const item = entry as Partial<SundayZineMoment>;
      const text =
        typeof item.text === "string" ? sanitizeMomentText(item.text) : "";
      if (!text || containsSensitiveSecret(text)) continue;
      const motif = MOTIF_CYCLE.includes(item.motif as ZineMotifKind)
        ? (item.motif as ZineMotifKind)
        : pickMotifForText(text, result.length);
      result.push({
        capturedAt:
          typeof item.capturedAt === "string" && item.capturedAt
            ? item.capturedAt
            : new Date().toISOString().slice(0, 10),
        id:
          typeof item.id === "string" && item.id
            ? item.id
            : `sz_${result.length + 1}`,
        motif,
        queueStatus:
          item.queueStatus === "settled_preview"
            ? "settled_preview"
            : "queued_local",
        source: item.source === "voice" ? "voice" : "text",
        text,
      });
    }
    return result.slice(0, MAX_STORED_MOMENTS);
  } catch {
    return [];
  }
}

export function writeStoredZineMoments(
  tenantId: string,
  moments: readonly SundayZineMoment[],
): void {
  if (typeof window === "undefined") return;
  try {
    const safe = moments
      .filter((item) => item.text && !containsSensitiveSecret(item.text))
      .slice(0, MAX_STORED_MOMENTS);
    window.localStorage.setItem(
      momentsStorageKey(tenantId),
      JSON.stringify(safe),
    );
  } catch {
    // Ignore storage quota or private-mode restrictions.
  }
}

export function computeIsoWeekLabel(referenceDay?: string): string {
  const date =
    referenceDay && /^\d{4}-\d{2}-\d{2}$/u.test(referenceDay)
      ? new Date(`${referenceDay}T00:00:00Z`)
      : new Date();
  const utc = new Date(
    Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate()),
  );
  const dayNum = utc.getUTCDay() || 7;
  utc.setUTCDate(utc.getUTCDate() + 4 - dayNum);
  const yearStart = new Date(Date.UTC(utc.getUTCFullYear(), 0, 1));
  const weekNo = Math.ceil(
    ((utc.getTime() - yearStart.getTime()) / 86_400_000 + 1) / 7,
  );
  return `${utc.getUTCFullYear()}-W${String(weekNo).padStart(2, "0")}`;
}

export interface ZinePanelLabels {
  readonly coverTitle: string;
  readonly coverSubtitle: string;
  readonly backTitle: string;
  readonly backColophon: string;
  readonly quietMarginTitle: string;
  readonly quietMarginCaption: string;
  readonly sampleMoments: readonly {
    readonly date: string;
    readonly title: string;
    readonly caption: string;
    readonly motif: ZineMotifKind;
  }[];
}

/**
 * Builds the 8 panels (P1..P8) from local micro-moments and optional scrubbed
 * Life Alchemy ticket highlights. Falls back cleanly to zero-privacy sample
 * panels when nothing has been captured yet.
 */
export function buildSundayZinePanels(input: {
  readonly moments: readonly SundayZineMoment[];
  readonly tickets: readonly LifeTicket[];
  readonly referenceDay?: string;
  readonly labels: ZinePanelLabels;
}): {
  readonly panels: readonly SundayZinePanel[];
  readonly isSample: boolean;
  readonly realCount: number;
} {
  const realSeeds: {
    readonly date: string;
    readonly title: string;
    readonly caption: string;
    readonly motif: ZineMotifKind;
  }[] = [];

  for (const moment of input.moments) {
    if (realSeeds.length >= 6) break;
    realSeeds.push({
      caption: moment.text,
      date: moment.capturedAt.slice(0, 10),
      motif: moment.motif,
      title: deriveShortTitle(moment.text),
    });
  }

  for (const ticket of input.tickets) {
    if (ticket.is_sample) continue;
    for (const hl of ticket.highlights ?? []) {
      if (realSeeds.length >= 6) break;
      const text = sanitizeMomentText(hl.text ?? "");
      if (!text || containsSensitiveSecret(text)) continue;
      if (realSeeds.some((existing) => existing.caption === text)) continue;
      realSeeds.push({
        caption: text,
        date: (hl.source_date ?? "").slice(0, 10),
        motif: pickMotifForText(text, realSeeds.length),
        title: deriveShortTitle(text),
      });
    }
    if (realSeeds.length >= 6) break;
  }

  const isSample = realSeeds.length === 0;
  const activeSeeds = isSample ? input.labels.sampleMoments : realSeeds;
  const weekLabel = computeIsoWeekLabel(input.referenceDay);

  const panels: SundayZinePanel[] = [
    {
      caption: input.labels.coverSubtitle,
      date: weekLabel,
      isQuietMargin: false,
      isSample,
      motif: activeSeeds[0]?.motif ?? "teacup",
      page: 1,
      role: "front_cover",
      title: input.labels.coverTitle,
    },
  ];

  for (let page = 2; page <= 7; page += 1) {
    const seed = activeSeeds[page - 2];
    if (seed) {
      panels.push({
        caption: seed.caption,
        date: seed.date || weekLabel,
        isQuietMargin: false,
        isSample,
        motif: seed.motif,
        page,
        role: "interior",
        title: seed.title,
      });
    } else {
      panels.push({
        caption: input.labels.quietMarginCaption,
        date: "",
        isQuietMargin: true,
        isSample,
        motif: MOTIF_CYCLE[(page - 1) % MOTIF_CYCLE.length] ?? "leaf",
        page,
        role: "interior",
        title: input.labels.quietMarginTitle,
      });
    }
  }

  panels.push({
    caption: input.labels.backColophon,
    date: weekLabel,
    isQuietMargin: false,
    isSample,
    motif: "book",
    page: 8,
    role: "back_cover",
    title: input.labels.backTitle,
  });

  return { isSample, panels, realCount: realSeeds.length };
}

function deriveShortTitle(text: string): string {
  const clean = text.trim();
  if (clean.length <= 28) return clean;
  const cut = clean.slice(0, 27).trimEnd();
  return `${cut}\u2026`;
}

const MAX_PROMPT_MOMENTS = 6;
const MAX_PROMPT_MOMENT_CHARS = 96;

export function buildLocalSkillPrompt(
  weekLabel: string,
  moments: readonly SundayZineMoment[] = [],
): string {
  const base = `/sunday-folding-zine Compile ${weekLabel} locally with z-image-turbo ink doodles and render a single-sheet A4 origami PDF.`;
  const safeMoments = moments
    .map((item) => sanitizeMomentText(item.text))
    .filter((text) => text.length > 0 && !containsSensitiveSecret(text))
    .map((text) => {
      const calm = text
        .replace(/[!\uFF01]+/gu, "")
        .replace(/\s+/gu, " ")
        .trim();
      if (calm.length <= MAX_PROMPT_MOMENT_CHARS) {
        return calm;
      }
      return `${calm.slice(0, MAX_PROMPT_MOMENT_CHARS - 1).trimEnd()}\u2026`;
    })
    .filter((text) => text.length > 0)
    .slice(0, MAX_PROMPT_MOMENTS);

  if (safeMoments.length === 0) {
    return base;
  }
  const summary = safeMoments
    .map((text, index) => `(${index + 1}) ${text}`)
    .join("; ");
  const suffix = /[.\u3002\u2026]$/u.test(summary) ? "" : ".";
  return `${base} Moments: ${summary}${suffix}`;
}
