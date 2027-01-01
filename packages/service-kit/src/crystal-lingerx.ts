// Inspired by yetone/alma (MIT License, Copyright (c) 2025-2026 yetone), baseline b2511c5411ecae7a0f8262b4f86868805a6c8c7c.

export function crystalNameKey(raw: string) {
  return raw
    .trim()
    .replace(
      /^["'`\u2018\u2019\u201c\u201d\u300c\u300d\u300e\u300f\u300a\u300b]+|["'`\u2018\u2019\u201c\u201d\u300c\u300d\u300e\u300f\u300a\u300b]+$/gu,
      "",
    )
    .trim()
    .toLowerCase();
}

// Shared by the browser's live preview, the host's confirmation gate and the
// background clerk. No Node primitives or privileged actions in this entry.
export const CHECKLIST_SPECS = {
  entity: ["identity", "time", "participants", "source", "status"],
  concept: ["definition", "includes", "excludes", "examples", "source"],
  claim: ["statement", "scope", "supporting", "opposing", "status"],
  process: [
    "trigger",
    "inputs",
    "steps",
    "outputs",
    "failure_handling",
    "permissions",
  ],
  rule: [
    "subjects",
    "conditions",
    "forbidden_allowed",
    "exceptions",
    "stop_conditions",
  ],
  project: [
    "goal",
    "scope",
    "deliverables",
    "version",
    "source",
    "rights_status",
  ],
} as const;
export type CrystalType = keyof typeof CHECKLIST_SPECS;
export type FieldName = (typeof CHECKLIST_SPECS)[CrystalType][number];
export interface Field {
  value: string;
  sources: string[];
  conflict?: boolean;
}
export type Checklist = Partial<Record<FieldName, Field>>;
export interface Gate {
  count: number;
  turns: number;
  spread: number;
}
export interface Budget {
  passiveEnabled: boolean;
  semanticScanEnabled: boolean;
  seedSlots: 3;
  dormantDays: number;
  contour: Gate;
  nucleus: Gate;
}
export const THRESHOLDS: Budget = {
  passiveEnabled: true,
  semanticScanEnabled: false,
  seedSlots: 3,
  dormantDays: 14,
  contour: { count: 4, turns: 3, spread: 2 },
  nucleus: { count: 8, turns: 5, spread: 2 },
};
export function normalizeConfig(input: Partial<Budget> = {}): Budget {
  const clamp = (
    n: number | undefined,
    fallback: number,
    min: number,
    max: number,
  ) =>
    Math.max(
      min,
      Math.min(max, Number.isFinite(n) ? Math.trunc(n!) : fallback),
    );
  const gate = (key: "contour" | "nucleus", min: Gate): Gate => {
    const g = input[key],
      fallback = THRESHOLDS[key];
    return {
      count: clamp(g?.count, fallback.count, min.count, 500),
      turns: clamp(g?.turns, fallback.turns, min.turns, 500),
      spread: clamp(g?.spread, fallback.spread, min.spread, 500),
    };
  };
  const contour = gate("contour", { count: 2, turns: 2, spread: 2 });
  return {
    contour,
    nucleus: gate("nucleus", contour),
    seedSlots: 3,
    passiveEnabled:
      input.passiveEnabled === undefined || input.passiveEnabled === true,
    semanticScanEnabled: input.semanticScanEnabled === true,
    dormantDays: clamp(input.dormantDays, 14, 1, 365),
  };
}
export type Slot = 1 | 2 | 3;
export interface Crystal {
  id: string;
  name: string;
  origin: "nucleus" | "seed";
  stage: "candidate" | "formal";
  type: CrystalType;
  slot: Slot | null;
  dormant: boolean;
  updatedAt: number;
  fields: Checklist;
}
export interface Material {
  crystalId: string;
  kind: "turn" | "note";
  refHash: string;
  at: number;
  roomId?: string;
  messageId?: string;
  excerpt: string;
  source: "historical" | "auto-lexical" | "auto-semantic" | "manual";
}
export const materialTag = (m: Material) => m.kind + ":" + m.refHash;
export function validateChecklist(
  crystal: Pick<Crystal, "type" | "fields">,
  validTags?: ReadonlySet<string>,
) {
  const missing: FieldName[] = [],
    conflicting: FieldName[] = [];
  for (const name of CHECKLIST_SPECS[crystal.type]) {
    const field = crystal.fields[name];
    if (
      !field?.value.trim() ||
      !field.sources.some(
        (s) =>
          /^(turn|note):[a-zA-Z0-9_.:-]+$/.test(s) &&
          (!validTags || validTags.has(s)),
      )
    )
      missing.push(name);
    if (field?.conflict === true) conflicting.push(name);
  }
  return {
    ready: missing.length + conflicting.length === 0,
    missing,
    conflicting,
  };
}
export interface Bundle {
  id: string;
  roomId: string;
  messageIds: string[];
}
export type Summary = Pick<
  Crystal,
  "id" | "name" | "stage" | "origin" | "slot" | "dormant" | "type"
>;
export type Detail = Crystal & {
  materials: Material[];
  related: { id: string; name: string; shared: number }[];
};
export interface Overview {
  contourCount: number;
  crystals: (Summary & {
    turns: number;
    days: number;
    preview?: string;
    ready: boolean;
  })[];
  bundles: Bundle[];
}
export interface ById {
  id: string;
}
export interface CrystalApi {
  overview(): Promise<Overview>;
  get(arg: ById): Promise<Detail>;
  getConfig(): Promise<Budget>;
  putConfig(arg: Partial<Budget>): Promise<Budget>;
  createBundle(arg: Omit<Bundle, "id">): Promise<Bundle>;
  createSeed(arg: { name: string; slot?: Slot | null }): Promise<Crystal>;
  setSlot(arg: ById & { slot: Slot | null }): Promise<Crystal>;
  setDormant(arg: ById & { dormant: boolean }): Promise<Crystal>;
  setType(arg: ById & { type: CrystalType }): Promise<Crystal>;
  editChecklist(arg: ById & { fields: Checklist }): Promise<Crystal>;
  addMaterial(
    arg: ById & ({ note: string } | { bundleId: string }),
  ): Promise<void>;
  removeMaterial(arg: ById & { tag: string }): Promise<void>;
  prefill(arg: ById): Promise<{ fields: Checklist; offline: boolean }>;
  validate(arg: ById): Promise<ReturnType<typeof validateChecklist>>;
  confirm(arg: ById): Promise<Crystal>;
  cancel(arg: ById): Promise<void>;
  search(arg: { query: string }): Promise<Summary[]>;
}

export function metadataFields(c: Detail) {
  const fields: Checklist = {};
  const materials = c.materials.slice(-24);
  if (!materials.length) return fields;
  const sources = materials.map(materialTag);
  const dates = materials
    .map((m) => new Date(m.at).toISOString().slice(0, 10))
    .sort();
  const span = [...new Set([dates[0], dates.at(-1)])].join(" - ");
  for (const key of CHECKLIST_SPECS[c.type]) {
    if ((key === "source" || key === "time") && !c.fields[key]?.value.trim()) {
      fields[key] = {
        value:
          key === "source" ? String(sources.length) + " (" + span + ")" : span,
        sources,
        conflict: c.fields[key]?.conflict === true,
      };
    }
  }
  return fields;
}
