import { type Translate, translate } from "@/i18n/language";

import { memorySubpagesMessages as m } from "./memory-subpages.messages";
import { parseMeetingSummary } from "./meeting-overview";

export interface StoryBeat {
  kind: "decision" | "finished" | "open" | "scene";
  text: string;
}

export function meetingStoryPath(tenantId: string, meetingId: string) {
  return `/t/${encodeURIComponent(tenantId)}/library/meeting-story?entry=${encodeURIComponent(meetingId)}`;
}

/** The meeting as lines you could say out loud, in page order. */
export function meetingStoryBeats(markdown: string): StoryBeat[] {
  const beats: StoryBeat[] = [];
  for (const block of parseMeetingSummary(markdown)) {
    if (block.kind === "topics") {
      for (const topic of block.topics) {
        const text = topic.title.trim();
        if (text) beats.push({ kind: "scene", text });
      }
      continue;
    }
    if (block.kind !== "outcomes") continue;
    const open = block.title === "To-do list";
    for (const item of block.outcomes) {
      const text = item.text.trim();
      if (!text) continue;
      beats.push({
        kind: open
          ? "open"
          : item.label === "Completed"
            ? "finished"
            : "decision",
        text,
      });
    }
  }
  return beats;
}

export function formatStorySentence(beat: StoryBeat, t: Translate) {
  if (beat.kind === "scene") return t(m.storyBeatScene, { text: beat.text });
  if (beat.kind === "finished") {
    return t(m.storyBeatFinished, { text: beat.text });
  }
  if (beat.kind === "open") return t(m.storyBeatOpen, { text: beat.text });
  return t(m.storyBeatDecision, { text: beat.text });
}

export function storySentence(beat: StoryBeat) {
  return formatStorySentence(beat, translate);
}
