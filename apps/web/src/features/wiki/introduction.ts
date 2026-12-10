import type { TeamHubPersonalProfileDocument } from "@/features/teamhub/teamhub-types";
import { type Translate, translate } from "@/i18n/language";

import { wikiSubpagesMessages as m } from "./wiki-subpages.messages";

export type IntroductionLead = "person" | "talk" | "work";

export interface IntroductionLines {
  background: string;
  name: string;
  talk: string;
  work: string;
}

export function introductionPath(tenantId: string) {
  return `/t/${encodeURIComponent(tenantId)}/library/introduction`;
}

function safeTrim(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

/** The lines a friend could actually hear, taken from the profile Another Me keeps. */
export function introductionLines(
  profile: TeamHubPersonalProfileDocument,
): IntroductionLines {
  const points = Array.isArray(profile?.working_style?.points)
    ? profile.working_style.points
    : [];
  const point = points[0];
  const pointItems = Array.isArray(point?.items) ? point.items : [];
  return {
    background: safeTrim(profile?.background?.overview),
    name: safeTrim(profile?.name),
    talk: safeTrim(profile?.communication_style?.overview),
    work:
      safeTrim(profile?.working_style?.overview) ||
      safeTrim(point?.text) ||
      safeTrim(pointItems[0]) ||
      "",
  };
}

export function introductionParagraphs(
  lines: IntroductionLines,
  lead: IntroductionLead,
  t: Translate = translate,
): string[] {
  const person = lines.name ? t(m.introLinePerson, { name: lines.name }) : "";
  const talk = lines.talk
    ? lines.name
      ? t(m.introLineTalkNamed, { name: lines.name, talk: lines.talk })
      : t(m.introLineTalkAnon, { talk: lines.talk })
    : "";
  const work = lines.work
    ? lines.name
      ? t(m.introLineWorkNamed, { name: lines.name, work: lines.work })
      : t(m.introLineWorkAnon, { work: lines.work })
    : "";
  const ordered =
    lead === "talk"
      ? [talk, person, work]
      : lead === "work"
        ? [work, person, talk]
        : [person, talk, work];
  const paragraphs = ordered.filter(Boolean);
  if (lines.background) paragraphs.push(lines.background);
  return paragraphs;
}

export function introductionNote(
  paragraphs: readonly string[],
  t: Translate = translate,
) {
  return [t(m.introNoteHeading), "", ...paragraphs].join("\n");
}

/** Today's note with the introduction added once. Empty when it does not fit. */
export function noteWithIntroduction(existing: string, introduction: string) {
  const current = existing.trim();
  if (current.includes(introduction.trim())) return current;
  const next = current ? `${current}\n\n${introduction}` : introduction;
  return next.length <= 20000 ? next : "";
}
