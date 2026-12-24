import { containsTeachTaskSecretPattern } from "@linger/service-kit/teach-task-privacy";

import { sanitizeWebhookDisplayName } from "@/features/rooms/task-sidebar/routine-event-rules";
import type { TeamHubRoutine } from "@/features/teamhub/teamhub-types";
import type { Translate } from "@/i18n/language";

import { automationTargetMessages as m } from "./automation-targets.messages";
import { quotaWaitMessages } from "./quota-wait.messages";
import type { quotaWaitTask } from "./routines-model";
import { routinesHubMessages } from "./routines-page.messages";

export function safeTargetName(
  value: string | undefined,
  ...ids: (string | undefined)[]
) {
  const name = sanitizeWebhookDisplayName(value);
  if (
    !name ||
    ids.includes(name) ||
    /\b(?:actor|agent|room|routine|task|workitem)_[a-f0-9]{32}\b/iu.test(
      name,
    ) ||
    containsTeachTaskSecretPattern(name)
  )
    return "";
  return name.replace(/\s+/gu, " ");
}

// The visual title can fall back to an instruction. Never copy it into actions.
export function routineTargetName(
  routine: TeamHubRoutine,
  quota: ReturnType<typeof quotaWaitTask>,
  t: Translate,
) {
  return (
    safeTargetName(
      quota?.title ?? routine.name,
      routine.id,
      routine.room_id,
      routine.mention_actor_id,
      quota?.key,
    ) ||
    t(
      quota
        ? quotaWaitMessages.untitledTask
        : routinesHubMessages.untitledAutomation,
    )
  );
}

// Resolve ties on the complete list, before filtering or changing presentation.
// IDs only order exact ties and never become part of an accessible name.
export function actionTargets(
  items: readonly { id: string; name: string; context: string }[],
  t: Translate,
) {
  const counts = new Map<string, number>();
  for (const { name } of items) counts.set(name, (counts.get(name) ?? 0) + 1);
  const groups = new Map<string, string[]>();
  for (const { id, name, context } of items) {
    const label =
      context && counts.get(name)! > 1
        ? t(m.contextual, { name, context })
        : name;
    const group = groups.get(label) ?? [];
    group.push(id);
    groups.set(label, group);
  }

  const targets = new Map<string, string>();
  for (const [name, ids] of groups) {
    if (ids.length === 1) {
      targets.set(ids[0]!, name);
      continue;
    }
    let number = 0;
    for (const id of ids.sort()) {
      let label: string;
      do {
        label = t(m.numbered, { name, number: ++number });
      } while (groups.has(label));
      targets.set(id, label);
    }
  }
  return targets;
}
