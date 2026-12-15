/**
 * Deterministic structured summary and Live Page builder for completed
 * hands-free voice calls. Extracts action items purely from Markdown
 * checklist/numbered/bullet structures (zero natural-language prose keyword
 * heuristics).
 */

import { type Translate, translate } from "@/i18n/language";

import {
  escapeRecapHtml,
  formatRecapDurationMs,
  renderRecapLivePageShell,
} from "../recap-live-page";
import { voiceCallMessages as m } from "./voice-call-experience.messages";

export interface VoiceCallTranscriptEntry {
  readonly id: string;
  readonly speaker: "user" | "assistant";
  readonly speakerName: string;
  readonly text: string;
  readonly timestampMs: number;
}

export interface VoiceCallActionItem {
  readonly id: string;
  readonly text: string;
  readonly checked: boolean;
}

export interface VoiceCallSummaryRecord {
  readonly callId: string;
  readonly tenantId: string;
  readonly roomId: string;
  readonly roomName: string;
  readonly assistantName: string;
  readonly assistantActorId?: string;
  readonly mode: "live" | "dictation";
  readonly startedAt: string;
  readonly endedAt: string;
  readonly durationMs: number;
  readonly transcript: readonly VoiceCallTranscriptEntry[];
  readonly actionItems: readonly VoiceCallActionItem[];
  readonly livePageDocumentId?: string;
}

const TASK_ITEM_RE = /^[ \t]{0,3}[-*+]\s+\[[ \t]\]\s+(.+)$/;
const NUMBERED_ITEM_RE = /^[ \t]{0,3}\d+[.)]\s+(.+)$/;
const BULLET_ITEM_RE = /^[ \t]{0,3}[-*+]\s+(.+)$/;
const MAX_ACTION_ITEMS = 5;

function cleanLine(text: string): string {
  return text
    .replace(/\[([^\]]+)\]\([^)]+\)/g, "$1")
    .replace(/[*_`~]/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

export function formatVoiceCallDuration(durationMs: number): string {
  return formatRecapDurationMs(durationMs);
}

export function extractVoiceCallActionItems(
  transcript: readonly VoiceCallTranscriptEntry[],
): VoiceCallActionItem[] {
  const items: VoiceCallActionItem[] = [];
  const seen = new Set<string>();
  const assistantEntries = transcript.filter(
    (entry) => entry.speaker === "assistant" && entry.text.trim().length > 0,
  );

  const pushItem = (raw: string) => {
    const cleaned = cleanLine(raw);
    if (!cleaned || cleaned.length < 4 || seen.has(cleaned)) return;
    seen.add(cleaned);
    items.push({
      id: `act-${items.length + 1}`,
      text:
        cleaned.length > 160 ? `${cleaned.slice(0, 159).trimEnd()}…` : cleaned,
      checked: false,
    });
  };

  // Pass 1: Explicit Markdown task list checkboxes (`- [ ] ...`).
  for (const entry of assistantEntries) {
    for (const line of entry.text.split("\n")) {
      const match = TASK_ITEM_RE.exec(line);
      if (match?.[1]) pushItem(match[1]);
      if (items.length >= MAX_ACTION_ITEMS) return items;
    }
  }

  // Pass 2: Ordered steps (`1. ...`) or concise bullets (`- ...`) in assistant turns.
  if (items.length === 0) {
    for (const entry of [...assistantEntries].reverse()) {
      for (const line of entry.text.split("\n")) {
        const match = NUMBERED_ITEM_RE.exec(line) ?? BULLET_ITEM_RE.exec(line);
        if (match?.[1]) pushItem(match[1]);
        if (items.length >= MAX_ACTION_ITEMS) return items;
      }
      if (items.length > 0) break;
    }
  }

  // Pass 3: If no list syntax was used, surface up to 2 concise assistant reply takeaways.
  if (items.length === 0) {
    for (const entry of assistantEntries.slice(-2)) {
      const firstLine = entry.text
        .split("\n")
        .map((line) => line.trim())
        .find((line) => line.length > 0);
      if (firstLine) pushItem(firstLine);
      if (items.length >= 2) break;
    }
  }

  return items;
}

export function buildVoiceCallSummaryRecord(input: {
  readonly callId: string;
  readonly tenantId: string;
  readonly roomId: string;
  readonly roomName: string;
  readonly assistantName: string;
  readonly assistantActorId?: string;
  readonly mode: "live" | "dictation";
  readonly startedAt: string;
  readonly endedAt?: string;
  readonly transcript: readonly VoiceCallTranscriptEntry[];
}): VoiceCallSummaryRecord | null {
  const nonEmpty = input.transcript.filter(
    (entry) => entry.text.trim().length > 0,
  );
  if (nonEmpty.length === 0) return null;

  const endedAt = input.endedAt ?? new Date().toISOString();
  const startedMs = Date.parse(input.startedAt);
  const endedMs = Date.parse(endedAt);
  const durationMs =
    Number.isFinite(startedMs) && Number.isFinite(endedMs)
      ? Math.max(1_000, endedMs - startedMs)
      : 1_000;

  return {
    callId: input.callId,
    tenantId: input.tenantId,
    roomId: input.roomId,
    roomName: input.roomName,
    assistantName: input.assistantName,
    assistantActorId: input.assistantActorId,
    mode: input.mode,
    startedAt: input.startedAt,
    endedAt,
    durationMs,
    transcript: nonEmpty,
    actionItems: extractVoiceCallActionItems(nonEmpty),
  };
}

/**
 * Generates a self-contained, theme-aware interactive Live Page HTML document
 * for a completed voice call recap.
 */
export function buildVoiceCallLivePageHtml(
  summary: VoiceCallSummaryRecord,
  t: Translate = translate,
): string {
  const duration = formatVoiceCallDuration(summary.durationMs);
  const title = t(m.livePageTitleWithAssistant, {
    assistant: summary.assistantName,
  });
  const stamp = summary.endedAt.slice(0, 16).replace("T", " ");
  const actionItemsHtml =
    summary.actionItems.length > 0
      ? summary.actionItems
          .map(
            (item) =>
              `<li class="action-item"><label><input type="checkbox"${item.checked ? " checked" : ""} /><span>${escapeRecapHtml(item.text)}</span></label></li>`,
          )
          .join("")
      : `<li class="muted">${escapeRecapHtml(t(m.livePageNoActionItems))}</li>`;

  const transcriptHtml = summary.transcript
    .map(
      (entry) =>
        `<div class="turn ${entry.speaker === "user" ? "turn-user" : "turn-assistant"}"><div class="turn-meta">${escapeRecapHtml(entry.speakerName)}</div><div class="turn-body">${escapeRecapHtml(entry.text)}</div></div>`,
    )
    .join("");

  return renderRecapLivePageShell({
    title,
    headerHtml: `<h1>${escapeRecapHtml(title)}</h1><span class="meta">${escapeRecapHtml(t(m.livePageMetaSummary, { duration, stamp, turns: String(summary.transcript.length) }))}</span>`,
    bodyHtml: `<section><h2>${escapeRecapHtml(t(m.livePageActionItemsHeading))}</h2><ul class="actions">${actionItemsHtml}</ul></section><section><h2>${escapeRecapHtml(t(m.livePageFullTranscriptHeading))}</h2><div>${transcriptHtml}</div></section>`,
  });
}
