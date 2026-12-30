// Inspired by yetone/alma (MIT License, Copyright (c) 2025-2026 yetone), baseline b2511c5411ecae7a0f8262b4f86868805a6c8c7c.

import {
  CHECKLIST_SPECS,
  type CrystalType,
} from "@linger/service-kit/crystal-lingerx";
export {
  CHECKLIST_SPECS,
  validateChecklist,
} from "@linger/service-kit/crystal-lingerx";
export const FIELD_HINTS: Record<CrystalType, string> = {
  entity: "Identify the subject and people, dates and current state.",
  concept: "Define boundaries, counterexamples and concrete examples.",
  claim: "Separate the proposition and scope from evidence on either side.",
  process: "Describe inputs, outputs, failure cases and permissions as facts.",
  rule: "Describe applicability, exceptions and stopping conditions as facts.",
  project: "Document purpose, scope, version, deliverables and rights.",
};
export function checklistPrompt(type: CrystalType) {
  return [
    FIELD_HINTS[type],
    "Allowed fields: " + CHECKLIST_SPECS[type].join(", "),
  ].join("\n");
}
