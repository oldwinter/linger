import {
  BlockNoteEditor,
  BlockNoteSchema,
  blockToNode,
  defaultBlockSpecs,
  docToBlocks,
} from "@blocknote/core";
import type {
  Block,
  DefaultBlockSchema,
  DefaultInlineContentSchema,
  DefaultStyleSchema,
  PartialBlock,
} from "@blocknote/core";
import { blocksToYXmlFragment } from "@blocknote/core/yjs";
import type * as Y from "yjs";

export type DefaultBlock = Block<
  DefaultBlockSchema,
  DefaultInlineContentSchema,
  DefaultStyleSchema
>;

export type DefaultPartialBlock = PartialBlock<
  DefaultBlockSchema,
  DefaultInlineContentSchema,
  DefaultStyleSchema
>;

export type DefaultBlockNoteEditor = BlockNoteEditor<
  DefaultBlockSchema,
  DefaultInlineContentSchema,
  DefaultStyleSchema
>;

const activeRendererCleanups: (() => void)[][] = [];
let sharedEditor: DefaultBlockNoteEditor | undefined;

/**
 * Returns a single shared headless BlockNoteEditor for stateless schema reads,
 * parsing, and serialization. Default block renderers are wrapped once so any
 * detached DOM views created during HTML/Markdown export can release their
 * window and editor listeners deterministically via withDisposableBlockRenderers.
 */
export function getSharedBlockNoteEditor(): DefaultBlockNoteEditor {
  if (sharedEditor === undefined) {
    // Full HTML serialization renders detached block views, but BlockNote does
    // not call their destroy hooks. Wrap defaultBlockSpecs once on the shared
    // schema so views release window/editor listeners without rebuilding an
    // editor on every call or mutating the library's shared defaultBlockSpecs.
    const blockSpecs = Object.fromEntries(
      Object.entries(defaultBlockSpecs).map(([name, spec]) => [
        name,
        {
          ...spec,
          implementation: {
            ...spec.implementation,
            render(...args: Parameters<typeof spec.implementation.render>) {
              const rendered = Reflect.apply(
                spec.implementation.render,
                this,
                args,
              ) as ReturnType<typeof spec.implementation.render>;
              if (rendered.destroy) {
                const active = activeRendererCleanups.at(-1);
                if (active !== undefined) {
                  active.push(() => rendered.destroy!());
                } else {
                  rendered.destroy();
                }
              }
              return rendered;
            },
          },
        },
      ]),
    ) as typeof defaultBlockSpecs;
    sharedEditor = BlockNoteEditor.create({
      schema: BlockNoteSchema.create({ blockSpecs }),
    });
  }
  return sharedEditor;
}

export function withDisposableBlockRenderers<T>(
  run: (editor: DefaultBlockNoteEditor) => T,
): T {
  const destroyRenderers: (() => void)[] = [];
  activeRendererCleanups.push(destroyRenderers);
  let result!: T;
  let cleanupError: Error | undefined;
  try {
    result = run(getSharedBlockNoteEditor());
  } finally {
    activeRendererCleanups.pop();
    for (const destroy of destroyRenderers.reverse()) {
      try {
        destroy();
      } catch (error) {
        cleanupError ??=
          error instanceof Error ? error : new Error(String(error));
      }
    }
  }
  if (cleanupError !== undefined) {
    throw cleanupError;
  }
  return result;
}

export function normalizeBlocks(blocks: DefaultPartialBlock[]): DefaultBlock[] {
  if (!Array.isArray(blocks) || blocks.length === 0) {
    throw new Error("Blocks must be a non-empty array");
  }
  const editor = getSharedBlockNoteEditor();
  const blockGroup = editor.pmSchema.nodes.blockGroup;
  if (blockGroup === undefined) {
    throw new Error("BlockNote schema is missing blockGroup node");
  }
  const pmNodes = blocks.map((block) =>
    blockToNode(block, editor.pmSchema, editor.schema.styleSchema),
  );
  const pmDoc = editor.pmSchema.topNodeType.create(
    null,
    blockGroup.create(null, pmNodes),
  );
  pmDoc.check();
  return docToBlocks<
    DefaultBlockSchema,
    DefaultInlineContentSchema,
    DefaultStyleSchema
  >(pmDoc);
}

export function writeBlocksToYXmlFragment(
  blocks: DefaultPartialBlock[],
  fragment: Y.XmlFragment,
): DefaultBlock[] {
  const normalized = normalizeBlocks(blocks);
  blocksToYXmlFragment(getSharedBlockNoteEditor(), normalized, fragment);
  return normalized;
}
