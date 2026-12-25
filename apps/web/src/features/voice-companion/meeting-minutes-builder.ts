import type { MeetingAudioSourceMode } from "@/features/rooms/voice-control/local-meeting-audio-source";
import { type Translate, translate } from "@/i18n/language";

import { meetingCompanionMessages as m } from "./meeting-companion.messages";
import type { CoachCard } from "./types";
import { voiceCompanionUxMessages as ux } from "./voice-companion-ux.messages";

export interface MeetingTranscriptLine {
  readonly id: string;
  readonly speaker: string;
  readonly text: string;
  readonly timestampMs: number;
}

export interface MeetingActionItem {
  readonly id: string;
  readonly text: string;
  readonly speaker?: string;
  readonly checked: boolean;
  readonly sourceCardId?: string;
}

export interface MeetingKeyPoint {
  readonly id: string;
  readonly category: CoachCard["category"] | "highlight";
  readonly title: string;
  readonly detail: string;
  readonly speaker?: string;
}

export interface MeetingCompanionRecapRecord {
  readonly recapId: string;
  readonly captureId: string;
  readonly tenantId: string;
  readonly title: string;
  readonly startedAt: string;
  readonly endedAt: string;
  readonly durationMs: number;
  readonly audioSourceMode: MeetingAudioSourceMode;
  readonly participants: readonly string[];
  readonly keyPoints: readonly MeetingKeyPoint[];
  readonly risksAndQuestions: readonly {
    readonly id: string;
    readonly title: string;
    readonly summary: string;
    readonly followUpQuestion?: string;
  }[];
  readonly actionItems: readonly MeetingActionItem[];
  readonly transcript: readonly MeetingTranscriptLine[];
  readonly markdown: string;
  readonly livePageDocumentId?: string;
}

const TASK_LINE_RE = /^[ \t]{0,3}[-*+]\s+\[[ \t]\]\s+(.+)$/;
const MAX_ACTION_ITEMS = 8;

import {
  escapeRecapHtml,
  formatRecapDurationMs,
  renderRecapLivePageShell,
} from "../rooms/chat/recap-live-page";

export function formatMeetingDuration(durationMs: number): string {
  return formatRecapDurationMs(durationMs);
}

export function buildMeetingCompanionMinutes(input: {
  readonly captureId: string;
  readonly tenantId: string;
  readonly title?: string;
  readonly startedAt: string;
  readonly endedAt?: string;
  readonly audioSourceMode: MeetingAudioSourceMode;
  readonly transcript: readonly MeetingTranscriptLine[];
  readonly coachCards: readonly CoachCard[];
}): MeetingCompanionRecapRecord {
  const endedAt = input.endedAt ?? new Date().toISOString();
  const startedMs = Date.parse(input.startedAt);
  const endedMs = Date.parse(endedAt);
  const durationMs =
    Number.isFinite(startedMs) && Number.isFinite(endedMs)
      ? Math.max(1_000, endedMs - startedMs)
      : 1_000;

  const cleanTranscript = input.transcript.filter(
    (line) => line.text.trim().length > 0,
  );
  const participantsSet = new Set<string>();
  for (const line of cleanTranscript) {
    const speaker = line.speaker.trim();
    if (speaker) participantsSet.add(speaker);
  }
  for (const card of input.coachCards) {
    const speaker = card.speaker.trim();
    if (speaker) participantsSet.add(speaker);
  }
  const participants = [...participantsSet];

  // Prioritize pinned coach cards first, then chronological.
  const orderedCards = [...input.coachCards].sort((left, right) => {
    if (left.pinned !== right.pinned) return left.pinned ? -1 : 1;
    return left.createdAtMs - right.createdAtMs;
  });

  const keyPoints: MeetingKeyPoint[] = [];
  const risksAndQuestions: {
    readonly id: string;
    readonly title: string;
    readonly summary: string;
    readonly followUpQuestion?: string;
  }[] = [];
  const actionItems: MeetingActionItem[] = [];
  const seenActionTexts = new Set<string>();

  const pushAction = (
    text: string,
    speaker?: string,
    sourceCardId?: string,
  ) => {
    const cleaned = text.replace(/\s+/g, " ").trim();
    if (!cleaned || seenActionTexts.has(cleaned)) return;
    if (actionItems.length >= MAX_ACTION_ITEMS) return;
    seenActionTexts.add(cleaned);
    actionItems.push({
      id: `mact-${actionItems.length + 1}`,
      text: cleaned,
      speaker,
      checked: false,
      sourceCardId,
    });
  };

  for (const card of orderedCards) {
    if (card.category === "commitment_or_risk") {
      risksAndQuestions.push({
        id: card.id,
        title: card.title,
        summary: card.summary,
        followUpQuestion: card.followUpQuestion,
      });
      pushAction(
        card.followUpQuestion
          ? `${card.title}: ${card.followUpQuestion}`
          : `${card.title} — ${card.summary}`,
        card.speaker,
        card.id,
      );
    } else {
      keyPoints.push({
        id: card.id,
        category: card.category,
        title: card.title,
        detail: card.summary,
        speaker: card.speaker,
      });
      if (card.pinned) {
        pushAction(`${card.title} — ${card.summary}`, card.speaker, card.id);
      }
    }
  }

  // Fallback highlights from transcript when no coach cards were emitted yet.
  const t: Translate = translate;
  const fallbackSpeaker = t(m.livePageSpeakerFallback);
  if (keyPoints.length === 0 && cleanTranscript.length > 0) {
    for (const line of cleanTranscript.slice(0, 4)) {
      keyPoints.push({
        id: `hl-${line.id}`,
        category: "highlight",
        title: line.speaker || fallbackSpeaker,
        detail: line.text.trim(),
        speaker: line.speaker,
      });
    }
  }

  // Extract explicit Markdown task lines if present in transcript notes.
  for (const line of cleanTranscript) {
    const match = TASK_LINE_RE.exec(line.text);
    if (match?.[1]) {
      pushAction(match[1], line.speaker);
    }
  }

  const stamp = endedAt.slice(0, 16).replace("T", " ");
  const title = input.title?.trim() || t(m.livePageTitleWithStamp, { stamp });
  const durationLabel = formatMeetingDuration(durationMs);

  const localizedCaptureMode =
    input.audioSourceMode === "mic-and-system"
      ? t(ux.captureModeMicAndSystem)
      : input.audioSourceMode === "system-only"
        ? t(ux.captureModeSystemOnly)
        : t(ux.captureModeMicOnly);

  const mdLines: string[] = [
    `# ${title}`,
    "",
    `- **${t(m.livePageDateLabel)}**: ${stamp}`,
    `- **${t(m.livePageDurationLabel)}**: ${durationLabel}`,
    `- **${t(m.livePageCaptureLabel)}**: ${t(m.livePageCaptureDetail, { mode: localizedCaptureMode })}`,
    ...(participants.length > 0
      ? [`- **${t(m.livePageParticipantsLabel)}**: ${participants.join(", ")}`]
      : []),
    "",
    `## ${t(m.livePageKeyPointsHeading)}`,
    ...(keyPoints.length > 0
      ? keyPoints.map(
          (point) =>
            `- **${point.title}**: ${point.detail}${point.speaker ? ` _(${point.speaker})_` : ""}`,
        )
      : [`- ${t(m.livePageNoKeyPoints)}`]),
    "",
    `## ${t(m.livePageDecisionsRisksHeading)}`,
    ...(risksAndQuestions.length > 0
      ? risksAndQuestions.map(
          (risk) =>
            `- **${risk.title}**: ${risk.summary}${risk.followUpQuestion ? ` — _${t(m.livePageFollowUpLabel, { question: risk.followUpQuestion })}_` : ""}`,
        )
      : [`- ${t(m.livePageNoRisks)}`]),
    "",
    `## ${t(m.livePageActionItemsHeading)}`,
    ...(actionItems.length > 0
      ? actionItems.map(
          (item) =>
            `- [ ] ${item.text}${item.speaker ? ` (${item.speaker})` : ""}`,
        )
      : [`- [ ] ${t(m.livePageReviewTranscriptAction)}`]),
  ];

  if (cleanTranscript.length > 0) {
    mdLines.push(
      "",
      `## ${t(m.livePageTranscriptHeading)}`,
      ...cleanTranscript.map(
        (line) =>
          `- **${line.speaker || fallbackSpeaker}**: ${line.text.trim()}`,
      ),
    );
  }

  return {
    recapId: `recap:${input.captureId}:${Date.now()}`,
    captureId: input.captureId,
    tenantId: input.tenantId,
    title,
    startedAt: input.startedAt,
    endedAt,
    durationMs,
    audioSourceMode: input.audioSourceMode,
    participants,
    keyPoints,
    risksAndQuestions,
    actionItems,
    transcript: cleanTranscript,
    markdown: mdLines.join("\n"),
  };
}

/**
 * Generates an interactive, self-contained, theme-adaptive Live Page HTML
 * document for structured meeting minutes, compatible with LingerX Library
 * Live Pages and sandboxed HTML fragments.
 */
export function buildMeetingMinutesLivePageHtml(
  recap: MeetingCompanionRecapRecord,
  t: Translate = translate,
): string {
  const duration = formatMeetingDuration(recap.durationMs);
  const stamp = recap.endedAt.slice(0, 16).replace("T", " ");
  const fallbackSpeaker = t(m.livePageSpeakerFallback);
  const sourceBadge =
    recap.audioSourceMode === "mic-and-system"
      ? t(m.livePageSourceMicAndSystem)
      : recap.audioSourceMode === "system-only"
        ? t(m.livePageSourceSystemOnly)
        : t(m.livePageSourceMicOnly);

  const keyPointsHtml =
    recap.keyPoints.length > 0
      ? recap.keyPoints
          .map(
            (point) =>
              `<li><strong>${escapeRecapHtml(point.title)}</strong>: ${escapeRecapHtml(point.detail)}${point.speaker ? ` <span class="muted">(${escapeRecapHtml(point.speaker)})</span>` : ""}</li>`,
          )
          .join("")
      : `<li class="muted">${escapeRecapHtml(t(m.livePageNoKeyPoints))}</li>`;

  const risksHtml =
    recap.risksAndQuestions.length > 0
      ? recap.risksAndQuestions
          .map(
            (risk) =>
              `<li class="risk-item"><strong>${escapeRecapHtml(risk.title)}</strong>: ${escapeRecapHtml(risk.summary)}${risk.followUpQuestion ? `<div class="followup">${escapeRecapHtml(t(m.livePageFollowUpLabel, { question: risk.followUpQuestion }))}</div>` : ""}</li>`,
          )
          .join("")
      : `<li class="muted">${escapeRecapHtml(t(m.livePageNoRisks))}</li>`;

  const actionsHtml =
    recap.actionItems.length > 0
      ? recap.actionItems
          .map(
            (item) =>
              `<li class="action-item"><label><input type="checkbox"${item.checked ? " checked" : ""} /><span>${escapeRecapHtml(item.text)}${item.speaker ? ` <span class="muted">(${escapeRecapHtml(item.speaker)})</span>` : ""}</span></label></li>`,
          )
          .join("")
      : `<li class="muted">${escapeRecapHtml(t(m.livePageNoActions))}</li>`;

  const transcriptHtml = recap.transcript
    .map(
      (line) =>
        `<div class="turn"><div class="speaker">${escapeRecapHtml(line.speaker || fallbackSpeaker)}</div><div class="text">${escapeRecapHtml(line.text)}</div></div>`,
    )
    .join("");

  const headerHtml = `<h1>${escapeRecapHtml(recap.title)}</h1><div class="chips"><span class="chip">${escapeRecapHtml(stamp)}</span><span class="chip">${escapeRecapHtml(duration)}</span><span class="chip">${escapeRecapHtml(sourceBadge)}</span>${recap.participants.length > 0 ? `<span class="chip">${escapeRecapHtml(recap.participants.join(", "))}</span>` : ""}</div>`;
  const transcriptSection =
    recap.transcript.length > 0
      ? `<details><summary>${escapeRecapHtml(t(m.livePageFullTranscriptSummary, { count: String(recap.transcript.length) }))}</summary><div>${transcriptHtml}</div></details>`
      : "";
  const bodyHtml = `<section><h2>${escapeRecapHtml(t(m.livePageActionItemsHeading))}</h2><ul class="actions">${actionsHtml}</ul></section><section><h2>${escapeRecapHtml(t(m.livePageKeyPointsHeading))}</h2><ul>${keyPointsHtml}</ul></section><section><h2>${escapeRecapHtml(t(m.livePageDecisionsFollowUpsHeading))}</h2><ul>${risksHtml}</ul></section>${transcriptSection}`;

  return renderRecapLivePageShell({
    title: recap.title,
    headerHtml,
    bodyHtml,
  });
}
