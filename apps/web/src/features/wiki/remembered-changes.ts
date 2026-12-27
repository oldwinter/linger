import type {
  TeamHubPersonalProfileDocument,
  TeamHubPersonalProfileModule,
  TeamHubPersonalProfileRevision,
  TeamHubPersonalProfileTimelineEntry,
} from "@/features/teamhub/teamhub-types";
import { type Translate, translate } from "@/i18n/language";

import { wikiSubpagesMessages as sub } from "./wiki-subpages.messages";
import { wikiMessages as m } from "./wiki.messages";

type ProfilePoint = TeamHubPersonalProfileModule["points"][number];

export interface MemoryChange {
  section: string;
  kind: "added" | "removed" | "changed";
  label: string;
  before?: string;
  after?: string;
}

const modules = [
  ["background", m.background],
  ["communication_style", m.communicationStyle],
  ["working_style", m.workingStyle],
  ["preferences", m.preferences],
  ["writing_style", m.writingStyle],
] as const;

/**
 * History is newest first and includes the current revision. The previous
 * profile is the next revision with a different id.
 */
export function previousRememberedRevision(profile: {
  current?: TeamHubPersonalProfileRevision;
  history?: readonly TeamHubPersonalProfileRevision[] | null;
}) {
  const currentId = profile.current?.id;
  const history = Array.isArray(profile.history) ? profile.history : [];
  return history.find((revision) => revision?.id !== currentId);
}

export function rememberedPath(tenantId: string) {
  return `/t/${encodeURIComponent(tenantId)}/library/remembered`;
}

/** What changed in the profile Another Me keeps, from an older revision to the current one. */
export function memoryChanges(
  current: TeamHubPersonalProfileDocument,
  previous?: TeamHubPersonalProfileDocument,
  t: Translate = translate,
): MemoryChange[] {
  const changes: MemoryChange[] = [];
  const nameLabel = t(sub.profileFieldName);
  const overviewLabel = t(sub.profileFieldOverview);
  const currentName = typeof current?.name === "string" ? current.name : "";
  const previousName =
    typeof previous?.name === "string" ? previous.name : undefined;
  if (!previous || previousName !== currentName) {
    changes.push(textChange(nameLabel, nameLabel, previousName, currentName));
  }
  for (const [key, sectionMessage] of modules) {
    const section = t(sectionMessage);
    const next = current?.[key];
    const prior = previous?.[key];
    const nextOverview =
      typeof next?.overview === "string" ? next.overview : "";
    const priorOverview =
      typeof prior?.overview === "string" ? prior.overview : "";
    if (priorOverview !== nextOverview) {
      changes.push(
        textChange(section, overviewLabel, prior?.overview, nextOverview),
      );
    }
    changes.push(
      ...pointChanges(
        section,
        Array.isArray(prior?.points) ? prior.points : [],
        Array.isArray(next?.points) ? next.points : [],
      ),
    );
    if (key === "background") {
      changes.push(
        ...timelineChanges(
          section,
          Array.isArray(previous?.background?.timeline)
            ? previous.background.timeline
            : [],
          Array.isArray(current?.background?.timeline)
            ? current.background.timeline
            : [],
        ),
      );
    }
  }
  return changes.filter((change) => change.before || change.after);
}

function textChange(
  section: string,
  label: string,
  before: string | undefined,
  after: string,
): MemoryChange {
  const prior = typeof before === "string" ? before.trim() : "";
  const next = typeof after === "string" ? after.trim() : "";
  if (!prior) return { section, kind: "added", label, after: next };
  if (!next) return { section, kind: "removed", label, before: prior };
  return { section, kind: "changed", label, before: prior, after: next };
}

function pointChanges(
  section: string,
  before: readonly ProfilePoint[],
  after: readonly ProfilePoint[],
) {
  return keyedChanges(
    section,
    before
      .filter((point): point is ProfilePoint => Boolean(point))
      .map((point) => [point.title ?? "", pointText(point)] as const),
    after
      .filter((point): point is ProfilePoint => Boolean(point))
      .map((point) => [point.title ?? "", pointText(point)] as const),
  );
}

function timelineChanges(
  section: string,
  before: readonly TeamHubPersonalProfileTimelineEntry[],
  after: readonly TeamHubPersonalProfileTimelineEntry[],
) {
  return keyedChanges(
    section,
    before
      .filter((entry): entry is TeamHubPersonalProfileTimelineEntry =>
        Boolean(entry),
      )
      .map((entry) => [timelineKey(entry), timelineText(entry)] as const),
    after
      .filter((entry): entry is TeamHubPersonalProfileTimelineEntry =>
        Boolean(entry),
      )
      .map((entry) => [timelineKey(entry), timelineText(entry)] as const),
  );
}

function keyedChanges(
  section: string,
  before: readonly (readonly [string, string])[],
  after: readonly (readonly [string, string])[],
): MemoryChange[] {
  const prior = new Map(before);
  const next = new Map(after);
  const changes: MemoryChange[] = [];
  for (const [label, text] of after) {
    if (!prior.has(label)) {
      changes.push({ section, kind: "added", label, after: text });
    } else if (prior.get(label) !== text) {
      changes.push({
        section,
        kind: "changed",
        label,
        before: prior.get(label),
        after: text,
      });
    }
  }
  for (const [label, text] of before) {
    if (!next.has(label)) {
      changes.push({ section, kind: "removed", label, before: text });
    }
  }
  return changes;
}

function pointText(point: ProfilePoint) {
  const lead = typeof point?.text === "string" ? point.text.trim() : "";
  const items = Array.isArray(point?.items)
    ? point.items
        .filter((item): item is string => typeof item === "string")
        .map((item) => item.trim())
    : [];
  return [lead, ...items].filter(Boolean).join("\n");
}

function timelineKey(entry: TeamHubPersonalProfileTimelineEntry) {
  return `${entry.period ?? ""} · ${entry.organization ?? ""}`;
}

function timelineText(entry: TeamHubPersonalProfileTimelineEntry) {
  const details = Array.isArray(entry?.details) ? entry.details : [];
  return [entry.role, entry.description, ...details]
    .filter((part): part is string => typeof part === "string")
    .map((part) => part.trim())
    .filter(Boolean)
    .join("\n");
}
