/** Ignore a reader parked at the top; new words there should come into view. */
const TOP_SLACK_PX = 24;

/** Prefer `CSS.escape`; fall back when the environment has no CSS global. */
function escapeCssIdent(value: string): string {
  const escape = globalThis.CSS?.escape;
  if (escape) return escape(value);
  return escapeCssIdentFallback(value);
}

// CSSOM "escape a CSS ident" so special block ids still match `CSS.escape`.
function escapeCssIdentFallback(value: string): string {
  let result = "";
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code === 0x0000) {
      result += "\uFFFD";
      continue;
    }
    const firstDigit = index === 0 && code >= 0x30 && code <= 0x39;
    const dashedDigit =
      index === 1 &&
      code >= 0x30 &&
      code <= 0x39 &&
      value.charCodeAt(0) === 0x2d;
    if (
      (code >= 0x0001 && code <= 0x001f) ||
      code === 0x007f ||
      firstDigit ||
      dashedDigit
    ) {
      result += `\\${code.toString(16)} `;
      continue;
    }
    if (index === 0 && value.length === 1 && code === 0x002d) {
      result += `\\${value[index]}`;
      continue;
    }
    if (
      code >= 0x0080 ||
      code === 0x002d ||
      code === 0x005f ||
      (code >= 0x0030 && code <= 0x0039) ||
      (code >= 0x0041 && code <= 0x005a) ||
      (code >= 0x0061 && code <= 0x007a)
    ) {
      result += value[index];
      continue;
    }
    result += `\\${value[index]}`;
  }
  return result;
}

export interface ReadingPlace {
  blockId: string;
  /** Block top relative to the scrollport top, before the remote edit. */
  offset: number;
}

/**
 * The block occupying the top of the scrollport, and how far its top sits
 * from that edge. Absent at the top of the file.
 */
export function readingPlace(
  scrollport: HTMLElement,
): ReadingPlace | undefined {
  if (scrollport.scrollTop < TOP_SLACK_PX) return;
  const portTop = scrollport.getBoundingClientRect().top;
  const blocks = scrollport.querySelectorAll<HTMLElement>(
    ".bn-block-outer[data-id]",
  );
  let block: HTMLElement | undefined;
  let blockTop = 0;
  for (const candidate of blocks) {
    const top = candidate.getBoundingClientRect().top;
    if (top <= portTop + 8) {
      block = candidate;
      blockTop = top;
    } else {
      // Padding can leave the first visible block a little below the edge.
      if (!block) {
        block = candidate;
        blockTop = top;
      }
      break;
    }
  }
  const blockId = block?.dataset.id;
  if (!block || !blockId) return;
  return {
    blockId,
    offset: blockTop - portTop,
  };
}

/**
 * How far to move the scrollport so `place` sits where it did before the
 * words above it changed. Undefined when that block is gone.
 */
export function readingPlaceDelta(
  scrollport: HTMLElement,
  place: ReadingPlace,
): number | undefined {
  const block = scrollport.querySelector<HTMLElement>(
    `.bn-block-outer[data-id="${escapeCssIdent(place.blockId)}"]`,
  );
  if (!block) return;
  const offset =
    block.getBoundingClientRect().top - scrollport.getBoundingClientRect().top;
  const delta = offset - place.offset;
  return delta === 0 ? undefined : delta;
}

/**
 * Keeps the block the reader was on in place when someone else's words land
 * above it. Their own typing is left to the editor.
 */
export function bindRemoteReadingPlace(
  editor: {
    onChange: (
      callback: (
        editor: unknown,
        context: {
          getChanges: () => Array<{ source: { type: string } }>;
        },
      ) => void,
    ) => () => void;
  },
  scrollport: HTMLElement,
) {
  let place = readingPlace(scrollport);
  let disposed = false;
  let scrollFrame: number | null = null;
  const remember = () => {
    if (typeof requestAnimationFrame !== "function") {
      place = readingPlace(scrollport);
      return;
    }
    if (scrollFrame !== null) return;
    scrollFrame = requestAnimationFrame(() => {
      scrollFrame = null;
      if (!disposed) {
        place = readingPlace(scrollport);
      }
    });
  };
  scrollport.addEventListener("scroll", remember, { passive: true });
  const unsubscribe = editor.onChange((_editor, context) => {
    const remote = context
      .getChanges()
      .some((change) => change.source.type === "yjs-remote");
    if (!remote) return;
    if (place) {
      const delta = readingPlaceDelta(scrollport, place);
      if (delta) scrollport.scrollTop += delta;
    }
    place = readingPlace(scrollport);
  });
  return () => {
    disposed = true;
    if (scrollFrame !== null && typeof cancelAnimationFrame === "function") {
      cancelAnimationFrame(scrollFrame);
      scrollFrame = null;
    }
    scrollport.removeEventListener("scroll", remember);
    unsubscribe();
  };
}
