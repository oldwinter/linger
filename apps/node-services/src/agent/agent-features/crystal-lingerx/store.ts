// Inspired by yetone/alma (MIT License, Copyright (c) 2025-2026 yetone), baseline b2511c5411ecae7a0f8262b4f86868805a6c8c7c.

import {
  CrystalStore,
  turnMaterial,
  type Occurrence,
  type Scope,
} from "@linger/service-kit/crystal-store";
import type { Material } from "@linger/service-kit/crystal-lingerx";

// No confirmation surface is handed to the Agent.
export function agentStore(root: string, scope: Scope) {
  return new CrystalStore(root, scope);
}
export function attachSeedMatches(
  store: CrystalStore,
  ids: string[],
  turn: Occurrence,
  source: Material["source"],
) {
  if (!ids.length) return;
  const all = store.crystals();
  const rows: Material[] = [];
  for (const c of all) {
    if (
      !c.slot ||
      c.dormant ||
      c.stage !== "candidate" ||
      c.origin !== "seed" ||
      !ids.includes(c.id)
    )
      continue;
    rows.push(turnMaterial(c.id, turn, source));
    c.updatedAt = turn.at;
  }
  if (rows.length) {
    store.addMaterials(rows);
    store.save("crystals", all);
  }
}
