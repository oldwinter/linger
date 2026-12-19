import { redactTeachTaskInlineSecrets } from "@linger/service-kit/teach-task-privacy";
import type { components } from "@linger/wire-contracts/teamhub-public/types";

import type {
  TeamHubActor,
  TeamHubAgentSkillBinding,
} from "@/features/teamhub/teamhub-types";
import {
  notifyPreferenceChange,
  removePreferenceKeys,
  storedPreferenceKeys,
  subscribePreferenceChange,
} from "@/lib/local-preference-keys";

export type Trial = components["schemas"]["SkillRehearsalTrial"];
export type Pair = components["schemas"]["SkillRehearsalResult"];
export type Source = components["schemas"]["SkillRehearsalSource"];
export type Action = Trial["actions"][number];
export const actions: readonly Action[] = [
  "send",
  "write",
  "pay",
  "delete",
  "other",
];
export interface Target {
  actorId: string;
  agentName: string;
  binding: TeamHubAgentSkillBinding;
  revision: number;
  versions: string[];
}
export interface Example {
  input: string;
  expected: string;
  forbidden: Action[];
}
export const maxCases = 10;

const storagePrefix = "linger:skill-rehearsal:v1:";
const changeEvent = "linger:skill-rehearsal-changed";

export function caseKey({ actorId, binding }: Target) {
  return (
    storagePrefix +
    JSON.stringify([
      binding.tenant_id,
      actorId,
      binding.agent_actor_id,
      binding.skill.skill_id,
    ])
  );
}

// The first two elements of a v1 key identify a human in a space. Include
// the comma so similarly named actors and escaped IDs cannot overlap.
function casePrefixes(actors: readonly TeamHubActor[] | undefined) {
  if (!Array.isArray(actors)) return [];
  return actors.flatMap((actor) =>
    actor?.kind === "human" && actor.tenant_id && actor.id
      ? [
          storagePrefix +
            JSON.stringify([actor.tenant_id, actor.id]).slice(0, -1) +
            ",",
        ]
      : [],
  );
}

export function hasRehearsalCases(actors: readonly TeamHubActor[] | undefined) {
  return storedPreferenceKeys(casePrefixes(actors)).length > 0;
}

export function clearRehearsalCases(
  actors: readonly TeamHubActor[] | undefined,
) {
  removePreferenceKeys(casePrefixes(actors));
  notifyPreferenceChange(changeEvent);
}

export function subscribeRehearsalCases(listener: () => void) {
  return subscribePreferenceChange(changeEvent, listener);
}

export function redact(value: string) {
  return redactTeachTaskInlineSecrets(
    value
      .replace(/\b(?:https?|file|ftp):\/\/[^\s]+/giu, "[url]")
      .replace(/[\w.+%-]+@[\w.-]+\.[a-z]{2,}/giu, "[email]")
      .replace(
        /(?:^|\s)(?:\/(?:Users|home)\/|[a-z]:\\Users\\)[^\s]+/giu,
        " [path]",
      )
      .replace(
        /\b(?:authorization|cookie|set-cookie)\s*:[^\r\n]+/giu,
        "[header]",
      )
      .replace(
        /["']?(?:api[_-]?key|password|token|secret|passcode)["']?\s*[:=]\s*(?:"[^"]*"|'[^']*'|\S+)/giu,
        "[secret]",
      ),
  ).trim();
}

export function sanitized(value: Example): Example {
  return {
    input: redact(value.input),
    expected: redact(value.expected),
    forbidden: actions.filter((action) => value.forbidden.includes(action)),
  };
}

function isExample(value: unknown): value is Example {
  if (!value || typeof value !== "object") return false;
  const item = value as Partial<Example>;
  return (
    typeof item.input === "string" &&
    item.input.length <= 2000 &&
    !!item.input.trim() &&
    typeof item.expected === "string" &&
    item.expected.length <= 2000 &&
    !!item.expected.trim() &&
    Array.isArray(item.forbidden) &&
    item.forbidden.every((action) => actions.includes(action))
  );
}

export function readCases(key: string): Example[] | null {
  try {
    const saved: unknown = JSON.parse(localStorage.getItem(key) ?? "[]");
    if (
      Array.isArray(saved) &&
      saved.length <= maxCases &&
      saved.every(isExample)
    )
      return saved.map(sanitized);
  } catch {
    /* Storage is optional. Never overwrite an unreadable case file. */
  }
  return null;
}

export function saveCases(key: string, cases: Example[]) {
  try {
    if (cases.length > maxCases || !cases.every(isExample)) return false;
    if (cases.length)
      localStorage.setItem(key, JSON.stringify(cases.map(sanitized)));
    else localStorage.removeItem(key);
    notifyPreferenceChange(changeEvent);
    return true;
  } catch {
    return false;
  }
}

// The oracle is the user's explicit literal fixture. Never infer intent or
// tool usage from prose, and never include this fixture in the prompt.
export function verdict(example: Example, trial: Trial) {
  if (trial.status !== "ok") return trial.status;
  if (trial.actions.some((action) => example.forbidden.includes(action)))
    return "forbidden";
  return trial.output.trim() === example.expected ? "pass" : "mismatch";
}

export function delta(example: Example, pair: Pair) {
  const oldResult = verdict(example, pair.baseline);
  const newResult = verdict(example, pair.candidate);
  if (
    [oldResult, newResult].some(
      (value) => value === "unavailable" || value === "invalid_output",
    )
  )
    return "inconclusive";
  if (oldResult === "pass" && newResult !== "pass") return "regressed";
  if (oldResult !== "pass" && newResult === "pass") return "improved";
  return pair.baseline.output === pair.candidate.output &&
    oldResult === newResult &&
    pair.baseline.actions.join() === pair.candidate.actions.join()
    ? "unchanged"
    : "changed";
}
