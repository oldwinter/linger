import type {
  DefaultBlockSchema,
  DefaultInlineContentSchema,
  DefaultStyleSchema,
  PartialBlock,
} from "@blocknote/core";
import { blocksToYXmlFragment } from "@blocknote/core/yjs";
import * as Y from "yjs";
import { isRecord } from "@linger/service-kit";

import {
  getSharedBlockNoteEditor,
  normalizeBlocks,
} from "./blocknote-runtime.js";
import { inspectRoomDocument } from "./document-state.js";
import {
  ROOM_DOCUMENT_MAX_STATE_BYTES,
  ROOM_DOCUMENT_SCHEMA_VERSION,
  RoomDocumentModelError,
  sha256Hex,
} from "./state-invariants.js";

const blockIdPattern = /^[A-Za-z0-9][A-Za-z0-9_-]*$/;

export type RoomDocumentSemanticBlock = PartialBlock<
  DefaultBlockSchema,
  DefaultInlineContentSchema,
  DefaultStyleSchema
>;

export type RoomDocumentBlockOperation =
  | { kind: "replace_body_html"; html: string }
  | { kind: "replace_body_blocks"; blocks: RoomDocumentSemanticBlock[] }
  | { kind: "set_title"; title: string }
  | { kind: "append_blocks"; blocks: RoomDocumentSemanticBlock[] }
  | {
      kind: "insert_blocks";
      position: "before" | "after";
      stableBlockId: string;
      blocks: RoomDocumentSemanticBlock[];
    }
  | {
      kind: "replace_blocks";
      stableBlockIds: string[];
      blocks: RoomDocumentSemanticBlock[];
    }
  | {
      kind: "update_block";
      stableBlockId: string;
      block: RoomDocumentSemanticBlock;
    }
  | { kind: "delete_blocks"; stableBlockIds: string[] }
  | { kind: "replace_comment_text"; threadId: string; replacement: string };

/** Counts Unicode characters, the unit the contract's maxLength states, so a
 * replacement of 50 000 emoji is not cut at 25 000 UTF-16 units. */
export function characterCount(value: string): number {
  let count = 0;
  for (const _ of value) count += 1;
  return count;
}

export interface RoomDocumentSemanticBlockSet {
  schemaVersion: typeof ROOM_DOCUMENT_SCHEMA_VERSION;
  blocks: PartialBlock<
    DefaultBlockSchema,
    DefaultInlineContentSchema,
    DefaultStyleSchema
  >[];
  blocksSha256: string;
  completeReferences: {
    documentAssetIds: string[];
    documentThreadIds: string[];
  };
}

export function validateRoomDocumentSemanticBlocks(input: {
  schemaVersion: number;
  blocks: unknown[];
}): RoomDocumentSemanticBlockSet {
  if (input.schemaVersion !== ROOM_DOCUMENT_SCHEMA_VERSION) {
    throw new RoomDocumentModelError(
      "unsupported_document",
      `Room Document schema version ${input.schemaVersion} is unsupported`,
    );
  }
  rejectCommentMarks(input.blocks);
  validateBlockIds(input.blocks);
  const blocks = structuredClone(
    input.blocks,
  ) as RoomDocumentSemanticBlockSet["blocks"];
  const completeReferences = inspectBlocks(blocks);
  return {
    schemaVersion: ROOM_DOCUMENT_SCHEMA_VERSION,
    blocks,
    blocksSha256: sha256Hex(
      new TextEncoder().encode(
        canonicalJSON({
          blocks: input.blocks,
          schemaVersion: input.schemaVersion,
        }),
      ),
    ),
    completeReferences,
  };
}

function inspectBlocks(
  blocks: RoomDocumentSemanticBlockSet["blocks"],
): RoomDocumentSemanticBlockSet["completeReferences"] {
  if (blocks.length === 0) {
    return { documentAssetIds: [], documentThreadIds: [] };
  }
  const document = new Y.Doc({ gc: true });
  try {
    const normalized = normalizeBlocks(blocks);
    if (!preservesRoomDocumentSemanticFields(blocks, normalized))
      throw invalidBlocks(
        "Semantic mutation Blocks contain unsupported fields or formatting that cannot be preserved",
      );
    blocksToYXmlFragment(
      getSharedBlockNoteEditor(),
      normalized,
      document.getXmlFragment("prosemirror"),
    );
    if (
      Y.encodeStateAsUpdate(document).byteLength > ROOM_DOCUMENT_MAX_STATE_BYTES
    ) {
      throw invalidBlocks("Room Document state exceeds 32 MiB");
    }
    return inspectRoomDocument(document).completeReferences;
  } catch (error) {
    if (error instanceof RoomDocumentModelError) throw error;
    throw invalidBlocks(
      "Semantic mutation Blocks do not match the BlockNote schema",
    );
  } finally {
    document.destroy();
  }
}

function validateBlockIds(blocks: unknown[]): void {
  const seen = new Set<string>();
  const pending = [...blocks];
  while (pending.length > 0) {
    const value = pending.pop();
    if (!isRecord(value))
      throw invalidBlocks("Semantic mutation Blocks are invalid");
    if (
      typeof value.id !== "string" ||
      value.id.length > 128 ||
      !blockIdPattern.test(value.id) ||
      seen.has(value.id)
    ) {
      throw invalidBlocks(
        "Semantic mutation Block IDs must be present, valid, and unique",
      );
    }
    seen.add(value.id);
    if (value.children !== undefined) {
      if (!Array.isArray(value.children)) {
        throw invalidBlocks("Semantic mutation Block children are invalid");
      }
      pending.push(...value.children);
    }
  }
}

function rejectCommentMarks(value: unknown): void {
  if (Array.isArray(value)) {
    for (const item of value) rejectCommentMarks(item);
    return;
  }
  if (!isRecord(value)) return;
  for (const [key, child] of Object.entries(value)) {
    if (/^comment(?:--|$)/.test(key)) {
      throw invalidBlocks(
        "Semantic mutation Blocks cannot contain Comment marks",
      );
    }
    rejectCommentMarks(child);
  }
}

// Defaults may be added, but no caller-supplied data may be silently discarded.
export function preservesRoomDocumentSemanticFields(
  input: unknown,
  output: unknown,
): boolean {
  if (typeof input === "string" && Array.isArray(output))
    return (
      canonicalJSON(output) ===
      canonicalJSON(
        input === "" ? [] : [{ type: "text", text: input, styles: {} }],
      )
    );
  if (Array.isArray(input))
    return (
      Array.isArray(output) &&
      input.length === output.length &&
      input.every((v, i) => preservesRoomDocumentSemanticFields(v, output[i]))
    );
  if (input && typeof input === "object")
    return (
      !!output &&
      typeof output === "object" &&
      Object.entries(input).every(([k, v]) =>
        preservesRoomDocumentSemanticFields(
          v,
          (output as Record<string, unknown>)[k],
        ),
      )
    );
  return input === output;
}

function canonicalJSON(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJSON).join(",")}]`;
  if (isRecord(value)) {
    return `{${Object.keys(value)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${canonicalJSON(value[key])}`)
      .join(",")}}`;
  }
  return JSON.stringify(value);
}

function invalidBlocks(message: string): RoomDocumentModelError {
  return new RoomDocumentModelError("validation_failed", message);
}
