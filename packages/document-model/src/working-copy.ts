import { yDocToBlocks } from "@blocknote/core/yjs";
import * as Y from "yjs";
import {
  getSharedBlockNoteEditor,
  writeBlocksToYXmlFragment,
} from "./blocknote-runtime.js";
import { readExportBlocks } from "./export.js";
import {
  preservesRoomDocumentSemanticFields,
  validateRoomDocumentSemanticBlocks,
  type RoomDocumentSemanticBlock,
} from "./semantic-blocks.js";
import { RoomDocumentModelError } from "./state-invariants.js";

// Reconcile by stable identity, retaining untouched Yjs nodes and relative anchors.
export function replaceWorkingCopyBlocks(
  current: Y.Doc,
  supplied: RoomDocumentSemanticBlock[],
): void {
  if (!Array.isArray(supplied) || supplied.length === 0)
    fail("Replacement blocks cannot be empty");
  const currentBytes = Y.encodeStateAsUpdate(current);
  const original = readExportBlocks(currentBytes);
  const originals = new Map<string, RoomDocumentSemanticBlock>();
  const collect = (blocks: RoomDocumentSemanticBlock[]) => {
    for (const block of blocks) {
      originals.set(block.id!, block);
      collect(block.children ?? []);
    }
  };
  collect(original);
  const merge = (
    blocks: RoomDocumentSemanticBlock[],
  ): RoomDocumentSemanticBlock[] =>
    blocks.map((block) => {
      const old = originals.get(block.id!);
      const base = old?.type === block.type ? old : undefined;
      return {
        ...base,
        ...block,
        props: { ...base?.props, ...block.props },
        children: merge(block.children ?? base?.children ?? []),
      } as RoomDocumentSemanticBlock;
    });
  // Validate identities before merging, so malformed or duplicated input cannot disappear.
  validateRoomDocumentSemanticBlocks({ schemaVersion: 1, blocks: supplied });
  const merged = merge(supplied);
  let target: Y.Doc | undefined;
  let baseline: Y.Doc | undefined;
  let snapshot: Y.Doc | undefined;
  try {
    target = build(merged);
    const normalized = yDocToBlocks(
      getSharedBlockNoteEditor(),
      target,
      "prosemirror",
    );
    if (!preservesRoomDocumentSemanticFields(merged, normalized))
      fail(
        "Replacement contains unsupported fields or formatting that cannot be preserved",
      );
    const normalizedById = new Map<string, RoomDocumentSemanticBlock>();
    const indexBlocks = (blocks: RoomDocumentSemanticBlock[]) => {
      for (const b of blocks) {
        normalizedById.set(b.id!, b);
        indexBlocks(b.children ?? []);
      }
    };
    indexBlocks(normalized);
    const unchangedOwn = (id: string) =>
      equalOwnBlock(originals.get(id), normalizedById.get(id));
    const modifiedOriginals: RoomDocumentSemanticBlock[] = [];
    for (const [id, orig] of originals) {
      if (normalizedById.has(id) && !unchangedOwn(id)) {
        modifiedOriginals.push({ ...orig, children: [] });
      }
    }
    baseline =
      modifiedOriginals.length > 0 ? build(modifiedOriginals) : undefined;
    snapshot = new Y.Doc();
    Y.applyUpdate(snapshot, currentBytes);
    const rawNodes = indexNodes(snapshot);
    const baseNodes = baseline ? indexNodes(baseline) : undefined;
    const targetNodes = indexNodes(target);
    const reconcile = (group: Y.XmlElement, desired: Y.XmlElement) => {
      const wanted = desired.toArray() as Y.XmlElement[];
      const ids = new Set(wanted.map(idOf));
      // Removing preceding siblings need not move a surviving commented node.
      const initial = group.toArray() as Y.XmlElement[];
      for (let i = initial.length - 1; i >= 0; i--) {
        const node = initial[i]!;
        if (!ids.has(idOf(node))) {
          assertNoComments(node);
          group.delete(i, 1);
        }
      }
      // Track surviving sibling indices with a Fenwick tree so moves and
      // insertions avoid O(N^2) group.toArray().findIndex scans.
      const surviving: Y.XmlElement[] = [];
      const survivingIds: string[] = [];
      const posInSurviving = new Map<string, number>();
      for (const node of initial) {
        const id = idOf(node);
        if (ids.has(id)) {
          posInSurviving.set(id, surviving.length);
          surviving.push(node);
          survivingIds.push(id);
        }
      }
      const survivingCount = surviving.length;
      const present = new Uint8Array(survivingCount);
      present.fill(1);
      const bit = new Int32Array(survivingCount + 1);
      for (let idx = 1; idx <= survivingCount; idx++) {
        bit[idx] = bit[idx]! + 1;
        const parent = idx + (idx & -idx);
        if (parent <= survivingCount) {
          bit[parent] = bit[parent]! + bit[idx]!;
        }
      }
      const bitAdd = (zeroBasedIndex: number, delta: number) => {
        for (
          let idx = zeroBasedIndex + 1;
          idx <= survivingCount;
          idx += idx & -idx
        ) {
          bit[idx] = bit[idx]! + delta;
        }
      };
      const bitPrefixSum = (zeroBasedEnd: number): number => {
        let sum = 0;
        for (let idx = zeroBasedEnd + 1; idx > 0; idx -= idx & -idx) {
          sum += bit[idx]!;
        }
        return sum;
      };
      let head = 0;

      for (let i = 0; i < wanted.length; i++) {
        const replacement = wanted[i]!;
        const id = idOf(replacement);
        while (head < survivingCount && present[head] === 0) {
          head += 1;
        }
        let node: Y.XmlElement;
        if (head < survivingCount && survivingIds[head] === id) {
          node = surviving[head]!;
          present[head] = 0;
          bitAdd(head, -1);
          head += 1;
        } else {
          const existingPos = posInSurviving.get(id);
          const inGroup =
            existingPos !== undefined && present[existingPos] === 1;
          const at = inGroup ? i + bitPrefixSum(existingPos - 1) : -1;
          const source = inGroup ? surviving[existingPos]! : rawNodes.get(id);
          if (source) assertNoComments(source);
          const cloned = source?.clone() ?? replacement.clone();
          if (inGroup) {
            present[existingPos] = 0;
            bitAdd(existingPos, -1);
            group.delete(at, 1);
          }
          group.insert(i, [cloned]);
          node = cloned;
          if (!source) {
            const children = childGroup(node);
            if (children) node.delete(node.toArray().indexOf(children), 1);
          }
        }
        if (originals.has(id) && !unchangedOwn(id)) {
          const ownNodes = node
            .toArray()
            .filter(
              (n) =>
                !(n instanceof Y.XmlElement && n.nodeName === "blockGroup"),
            );
          ownNodes.forEach(assertNoComments);
          const raw = rawNodes.get(id)!;
          if (!equal(ownShape(raw), ownShape(baseNodes!.get(id)!)))
            fail("Existing block contains formatting that cannot be preserved");
          // Keep the child group itself integrated; children may carry comment anchors.
          for (let n = node.length - 1; n >= 0; n--) {
            const child = node.get(n);
            if (
              !(
                child instanceof Y.XmlElement && child.nodeName === "blockGroup"
              )
            )
              node.delete(n, 1);
          }
          const contents = replacement
            .toArray()
            .filter(
              (n) =>
                !(n instanceof Y.XmlElement && n.nodeName === "blockGroup"),
            );
          node.insert(
            0,
            contents.map((n) => {
              if (!(n instanceof Y.XmlElement || n instanceof Y.XmlText))
                fail("Unsupported native node");
              return n.clone();
            }),
          );
          for (const key of Object.keys(node.getAttributes()))
            node.removeAttribute(key);
          for (const [key, value] of Object.entries(
            replacement.getAttributes(),
          ))
            if (value !== undefined) node.setAttribute(key, value);
        }
        let children = childGroup(node);
        const targetChildren = childGroup(targetNodes.get(id)!);
        if (targetChildren) {
          if (!children) {
            children = new Y.XmlElement("blockGroup");
            node.insert(node.length, [children]);
          }
          reconcile(children, targetChildren);
        } else if (children) {
          assertNoComments(children);
          node.delete(node.toArray().indexOf(children), 1);
        }
      }
    };
    current.transact(() => reconcile(rootGroup(current), rootGroup(target!)));
  } finally {
    target?.destroy();
    baseline?.destroy();
    snapshot?.destroy();
  }
}
function build(blocks: RoomDocumentSemanticBlock[]): Y.Doc {
  const doc = new Y.Doc();
  try {
    writeBlocksToYXmlFragment(blocks, doc.getXmlFragment("prosemirror"));
  } catch (error) {
    doc.destroy();
    throw error;
  }
  return doc;
}
function rootGroup(doc: Y.Doc): Y.XmlElement {
  const result = childGroup(doc.getXmlFragment("prosemirror"));
  if (!result) fail("Document has no BlockNote group");
  return result;
}
function childGroup(
  node: Y.XmlElement | Y.XmlFragment,
): Y.XmlElement | undefined {
  return node
    .toArray()
    .find(
      (n): n is Y.XmlElement =>
        n instanceof Y.XmlElement && n.nodeName === "blockGroup",
    );
}
function idOf(node: Y.XmlElement): string {
  return node.getAttribute("id")!;
}
function indexNodes(doc: Y.Doc): Map<string, Y.XmlElement> {
  const result = new Map<string, Y.XmlElement>();
  const visit = (node: Y.XmlFragment | Y.XmlElement) => {
    if (node instanceof Y.XmlElement && node.nodeName === "blockContainer")
      result.set(idOf(node), node);
    for (const child of node.toArray())
      if (child instanceof Y.XmlElement) visit(child);
  };
  visit(doc.getXmlFragment("prosemirror"));
  return result;
}
function assertNoComments(node: Y.XmlElement | Y.XmlText | Y.XmlHook): void {
  if (!(node instanceof Y.XmlElement || node instanceof Y.XmlText))
    fail("Unsupported native node");
  if (node instanceof Y.XmlText) {
    if (
      node
        .toDelta()
        .some((d: { attributes?: Record<string, unknown> }) =>
          Object.keys(d.attributes ?? {}).some((k) =>
            /^comment(?:--[A-Za-z0-9+/=]{8})?$/.test(k),
          ),
        )
    )
      fail("Cannot edit, remove or move a block containing anchored comments");
  } else for (const child of node.toArray()) assertNoComments(child);
}
function ownShape(node: Y.XmlElement): unknown {
  const shape = (n: Y.XmlElement | Y.XmlText | Y.XmlHook): unknown => {
    if (!(n instanceof Y.XmlElement || n instanceof Y.XmlText))
      fail("Unsupported native node");
    return n instanceof Y.XmlText
      ? n.toDelta()
      : [n.nodeName, n.getAttributes(), n.toArray().map(shape)];
  };
  return [
    node.getAttributes(),
    node
      .toArray()
      .filter(
        (n) => !(n instanceof Y.XmlElement && n.nodeName === "blockGroup"),
      )
      .map(shape),
  ];
}
function equalOwnBlock(
  left: RoomDocumentSemanticBlock | undefined,
  right: RoomDocumentSemanticBlock | undefined,
): boolean {
  if (left === right) return true;
  if (!left || !right) return false;
  return (
    left.id === right.id &&
    left.type === right.type &&
    equal(left.props, right.props) &&
    equal(left.content, right.content)
  );
}
function equal(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (
    a === null ||
    b === null ||
    typeof a !== "object" ||
    typeof b !== "object"
  ) {
    return false;
  }
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) {
      return false;
    }
    for (let i = 0; i < a.length; i++) {
      // Match JSON.stringify canonicalization where undefined array slots become null.
      const left = a[i] === undefined ? null : a[i];
      const right = b[i] === undefined ? null : b[i];
      if (!equal(left, right)) return false;
    }
    return true;
  }
  const leftObj = a as Record<string, unknown>;
  const rightObj = b as Record<string, unknown>;
  let leftDefined = 0;
  for (const key of Object.keys(leftObj)) {
    const leftValue = leftObj[key];
    if (leftValue === undefined) continue;
    leftDefined += 1;
    if (
      !Object.hasOwn(rightObj, key) ||
      rightObj[key] === undefined ||
      !equal(leftValue, rightObj[key])
    ) {
      return false;
    }
  }
  let rightDefined = 0;
  for (const key of Object.keys(rightObj)) {
    if (rightObj[key] !== undefined) rightDefined += 1;
  }
  return leftDefined === rightDefined;
}
function fail(message: string): never {
  throw new RoomDocumentModelError("validation_failed", message);
}
