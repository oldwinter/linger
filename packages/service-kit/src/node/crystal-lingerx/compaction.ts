import type { Material } from "../../crystal-lingerx.js";

export const MAX_PROCESSED_ANCHORS = 50_000;
export const PROCESSED_ANCHORS_COMPACT_TRIGGER = 55_000;
export const MATERIALS_COMPACT_WATERMARK = 0.8;

const VALID_MATERIAL_SOURCES: Record<Material["source"], true> = {
  historical: true,
  "auto-lexical": true,
  "auto-semantic": true,
  manual: true,
};

function isSafePlainRecord(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const proto: unknown = Object.getPrototypeOf(value);
  if (proto !== Object.prototype && proto !== null) return false;
  for (const prop of Object.keys(value)) {
    if (prop === "__proto__" || prop === "constructor" || prop === "prototype")
      return false;
  }
  return true;
}

export function parseMaterial(value: unknown): Material | undefined {
  if (!isSafePlainRecord(value)) return undefined;
  if (
    typeof value.crystalId !== "string" ||
    !value.crystalId ||
    (value.kind !== "turn" && value.kind !== "note") ||
    typeof value.refHash !== "string" ||
    !value.refHash ||
    typeof value.at !== "number" ||
    !Number.isFinite(value.at) ||
    typeof value.excerpt !== "string" ||
    typeof value.source !== "string" ||
    !Object.hasOwn(VALID_MATERIAL_SOURCES, value.source)
  )
    return undefined;
  if (value.roomId !== undefined && typeof value.roomId !== "string")
    return undefined;
  if (value.messageId !== undefined && typeof value.messageId !== "string")
    return undefined;
  return {
    crystalId: value.crystalId,
    kind: value.kind,
    refHash: value.refHash,
    at: value.at,
    excerpt: value.excerpt,
    source: value.source as Material["source"],
    ...(typeof value.roomId === "string" ? { roomId: value.roomId } : {}),
    ...(typeof value.messageId === "string"
      ? { messageId: value.messageId }
      : {}),
  };
}

interface Tombstone {
  type: "tombstone";
  removed: string;
}

function parseTombstone(value: unknown): Tombstone | undefined {
  if (!isSafePlainRecord(value)) return undefined;
  if (
    typeof value.removed !== "string" ||
    !value.removed ||
    "crystalId" in value ||
    "kind" in value
  )
    return undefined;
  const keys = Object.keys(value);
  const isLegacy = keys.length === 1 && keys[0] === "removed";
  const isTyped =
    keys.length === 2 && value.type === "tombstone" && keys.includes("removed");
  return isLegacy || isTyped
    ? { type: "tombstone", removed: value.removed }
    : undefined;
}

export type MaterialLedgerRow =
  | { entry: "material"; material: Material }
  | { entry: "tombstone"; removed: string };

export function parseMaterialLedgerRow(
  value: unknown,
): MaterialLedgerRow | undefined {
  // Always validate as a Material before checking Tombstone so a material row
  // with an extraneous `removed` property is never misclassified as deleted.
  const material = parseMaterial(value);
  if (material) return { entry: "material", material };
  const tombstone = parseTombstone(value);
  if (tombstone) return { entry: "tombstone", removed: tombstone.removed };
  return undefined;
}

export interface FileStamp {
  dev: bigint;
  ino: bigint;
  size: bigint;
  mtimeNs: bigint;
  ctimeNs: bigint;
}

export interface AnchorCache {
  stamp: FileStamp | null;
  seen: Set<string>;
  lineCount: number;
}

export function sameFileStamp(
  a: FileStamp | null,
  b: FileStamp | null,
): boolean {
  if (a === null || b === null) return a === b;
  return (
    a.dev === b.dev &&
    a.ino === b.ino &&
    a.size === b.size &&
    a.mtimeNs === b.mtimeNs &&
    a.ctimeNs === b.ctimeNs
  );
}

export function parseAnchorHash(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 && value.length <= 128
    ? value
    : undefined;
}

export function shouldCompactAnchors(
  needsRepair: boolean,
  seenSize: number,
  nextLineCount: number,
): boolean {
  return (
    needsRepair ||
    seenSize > PROCESSED_ANCHORS_COMPACT_TRIGGER ||
    nextLineCount > PROCESSED_ANCHORS_COMPACT_TRIGGER
  );
}

export function retainAnchorsForCompaction(
  seen: ReadonlySet<string>,
): string[] {
  return seen.size > MAX_PROCESSED_ANCHORS
    ? [...seen].slice(-MAX_PROCESSED_ANCHORS)
    : [...seen];
}

export function fitNewestMaterials(
  rows: readonly Material[],
  maxBytes: number,
): { kept: Material[]; totalBytes: number; dropped: boolean } {
  const keptReversed: Material[] = [];
  let totalBytes = 0;
  let dropped = false;
  for (let i = rows.length - 1; i >= 0; i--) {
    const row = rows[i]!;
    const lineBytes = Buffer.byteLength(JSON.stringify(row) + "\n", "utf8");
    if (lineBytes > maxBytes) {
      dropped = true;
      continue;
    }
    if (totalBytes + lineBytes > maxBytes) {
      dropped = true;
      break;
    }
    keptReversed.push(row);
    totalBytes += lineBytes;
  }
  keptReversed.reverse();
  return { kept: keptReversed, totalBytes, dropped };
}

export function trimNewestMaterialsToWatermark(
  rows: readonly Material[],
  targetBytes: number,
): Material[] {
  const keptReversed: Material[] = [];
  let totalBytes = 0;
  for (let i = rows.length - 1; i >= 0; i--) {
    const row = rows[i]!;
    const lineBytes = Buffer.byteLength(JSON.stringify(row) + "\n", "utf8");
    if (totalBytes + lineBytes > targetBytes) break;
    keptReversed.push(row);
    totalBytes += lineBytes;
  }
  keptReversed.reverse();
  return keptReversed;
}

export function selectMaterialsForCompaction(
  allLive: readonly Material[],
  accepted: readonly Material[],
  maxMaterialsBytes: number,
  liveOverBudget: boolean,
): Material[] {
  let { kept } = fitNewestMaterials(allLive, maxMaterialsBytes);
  if (liveOverBudget && kept.length > 0) {
    const lowWatermark = Math.floor(
      maxMaterialsBytes * MATERIALS_COMPACT_WATERMARK,
    );
    const incomingBytes = fitNewestMaterials(
      accepted,
      maxMaterialsBytes,
    ).totalBytes;
    const compactBudget = Math.min(
      maxMaterialsBytes,
      Math.max(lowWatermark, incomingBytes),
    );
    if (compactBudget < maxMaterialsBytes) {
      const trimmed = trimNewestMaterialsToWatermark(kept, compactBudget);
      kept = trimmed.length > 0 ? trimmed : kept.slice(-1);
    }
  }
  return kept;
}
