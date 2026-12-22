import {
  Alert02Icon,
  Image01Icon,
  InformationCircleIcon,
  Tick02Icon,
} from "@hugeicons/core-free-icons";
import {
  Fragment,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
  type MutableRefObject,
  type ReactNode,
} from "react";

import { Icon } from "@/components/ui/icon";
import { useT } from "@/i18n/use-translation";

import {
  applyInlineMarkdownFormat,
  isExternalImageUrl,
  parseInlineTokens,
  parseMarkdownBlocks,
  replaceBodyLineRange,
  replaceTableRowCells,
  resolveSafeMarkdownImageUrl,
  resolveSafeMarkdownLinkHref,
  splitMarkdownTableRowRaw,
  toggleTaskCheckboxAtLine,
  updateFencedCodeBlock,
  updateHeadingBlockText,
  updateListItemTextAtLine,
  type InlineFormatKind,
  type InlineToken,
  type MarkdownBlock,
  type MarkdownBlockquoteBlock,
  type MarkdownCalloutBlock,
  type MarkdownFencedCodeBlock,
  type MarkdownHeadingBlock,
  type MarkdownListBlock,
  type MarkdownParagraphBlock,
  type MarkdownTableBlock,
} from "./markdown-block-codec";
import { MarkdownInlineFormatToolbar } from "./markdown-inline-format-toolbar";
import { markdownPreviewEditorMessages as m } from "./markdown-preview-editor-lingerx.messages";

type ActiveEditSession =
  | {
      readonly kind: "empty-root";
      readonly sessionId: number;
      readonly draftValue: string;
      readonly modified: boolean;
    }
  | {
      readonly kind: "heading";
      readonly sessionId: number;
      readonly block: MarkdownHeadingBlock;
      readonly draftValue: string;
      readonly modified: boolean;
    }
  | {
      readonly kind: "paragraph";
      readonly sessionId: number;
      readonly startLine: number;
      readonly endLine: number;
      readonly draftValue: string;
      readonly modified: boolean;
    }
  | {
      readonly kind: "blockquote";
      readonly sessionId: number;
      readonly startLine: number;
      readonly endLine: number;
      readonly draftValue: string;
      readonly modified: boolean;
    }
  | {
      readonly kind: "callout";
      readonly sessionId: number;
      readonly startLine: number;
      readonly endLine: number;
      readonly draftValue: string;
      readonly modified: boolean;
    }
  | {
      readonly kind: "fenced-code";
      readonly sessionId: number;
      readonly block: MarkdownFencedCodeBlock;
      readonly startLine: number;
      readonly endLine: number;
      readonly draftValue: string;
      readonly modified: boolean;
    }
  | {
      readonly kind: "list-item";
      readonly sessionId: number;
      readonly blockId: string;
      readonly lineIndex: number;
      readonly draftValue: string;
      readonly modified: boolean;
    }
  | {
      readonly kind: "table-cell";
      readonly sessionId: number;
      readonly block: MarkdownTableBlock;
      readonly rowIndex: number;
      readonly colIndex: number;
      readonly targetLineIndex: number;
      readonly initialRowCells: readonly string[];
      readonly hasLeadingPipe: boolean;
      readonly hasTrailingPipe: boolean;
      readonly draftValue: string;
      readonly modified: boolean;
    };

interface MarkdownPreviewBodyProps {
  readonly assetBaseUrl?: string;
  readonly body: string;
  readonly flushPendingRef?: MutableRefObject<
    ((currentBody: string) => string) | null
  >;
  readonly lineEnding?: "\n" | "\r\n";
  readonly onChangeBody: (nextBody: string, coalesceKey?: string) => void;
}

/**
 * Direct-editing Markdown preview body. Renders rich Town typography and
 * surgically edits only the clicked block, list item, task checkbox, or table
 * cell using a pinned active-edit session so typing into an empty document,
 * pressing Enter at paragraph end, or typing trailing spaces in headings and
 * table cells never unmounts focus or swallows input.
 */
export function MarkdownPreviewBody({
  assetBaseUrl,
  body,
  flushPendingRef,
  lineEnding = "\n",
  onChangeBody,
}: MarkdownPreviewBodyProps) {
  const t = useT();
  const blocks = useMemo(() => parseMarkdownBlocks(body), [body]);
  const [activeSession, setActiveSession] = useState<ActiveEditSession | null>(
    null,
  );
  const [hasSelection, setHasSelection] = useState(false);
  const [linkPromptOpen, setLinkPromptOpen] = useState(false);
  const activeEditorRef = useRef<HTMLTextAreaElement | null>(null);
  const activeContainerRef = useRef<HTMLDivElement | null>(null);
  const nextSessionIdRef = useRef(1);
  const [lastCommittedBody, setLastCommittedBody] = useState(body);
  const activeSessionRef = useRef<ActiveEditSession | null>(activeSession);
  const bodyRef = useRef(body);

  useLayoutEffect(() => {
    activeSessionRef.current = activeSession;
    bodyRef.current = body;
  }, [activeSession, body]);

  // Detect external body updates (Undo, Redo, Discard, Adopt latest, doc switch)
  // and release any stale inline session so restored text renders immediately.
  // Normalize CRLF vs LF before comparing so pressing Enter on a single-line
  // body after CRLF frontmatter never triggers a spurious session unmount.
  if (
    body.replace(/\r\n/gu, "\n") !== lastCommittedBody.replace(/\r\n/gu, "\n")
  ) {
    setLastCommittedBody(body);
    if (activeSession !== null) {
      setActiveSession(null);
      setHasSelection(false);
      setLinkPromptOpen(false);
    }
  }

  const commitBody = useCallback(
    (nextBody: string, coalesceKey?: string) => {
      setLastCommittedBody(nextBody);
      bodyRef.current = nextBody;
      onChangeBody(nextBody, coalesceKey);
    },
    [onChangeBody],
  );

  // Normalize any trailing spaces in an edited heading or table cell right
  // before save or blur without interrupting live typing or mutating untouched
  // blocks on focus-then-blur no-ops.
  const normalizeActiveSessionBody = useCallback(
    (currentBody: string, session: ActiveEditSession | null): string => {
      if (!session || !session.modified) return currentBody;
      if (session.kind === "heading") {
        return updateHeadingBlockText(
          currentBody,
          session.block,
          session.draftValue,
          { lineEnding, trim: true },
        );
      }
      if (session.kind === "table-cell") {
        return replaceTableRowCells(
          currentBody,
          session.targetLineIndex,
          session.initialRowCells,
          session.colIndex,
          session.draftValue,
          session.hasLeadingPipe,
          session.hasTrailingPipe,
          { lineEnding, trim: true },
        );
      }
      return currentBody;
    },
    [lineEnding],
  );

  useEffect(() => {
    if (!flushPendingRef) return;
    flushPendingRef.current = (currentBody: string) =>
      normalizeActiveSessionBody(currentBody, activeSessionRef.current);
    return () => {
      flushPendingRef.current = null;
    };
  }, [flushPendingRef, normalizeActiveSessionBody]);

  function openSession(session: ActiveEditSession) {
    setLinkPromptOpen(false);
    setHasSelection(false);
    setActiveSession(session);
  }

  function startEmptyEdit() {
    openSession({
      kind: "empty-root",
      sessionId: nextSessionIdRef.current++,
      draftValue: bodyRef.current,
      modified: false,
    });
  }

  function startBlockEdit(block: MarkdownBlock) {
    const sessionId = nextSessionIdRef.current++;
    switch (block.kind) {
      case "heading":
        openSession({
          kind: "heading",
          sessionId,
          block,
          draftValue: block.text,
          modified: false,
        });
        return;
      case "paragraph":
        openSession({
          kind: "paragraph",
          sessionId,
          startLine: block.startLine,
          endLine: block.endLine,
          draftValue: block.text,
          modified: false,
        });
        return;
      case "blockquote":
        openSession({
          kind: "blockquote",
          sessionId,
          startLine: block.startLine,
          endLine: block.endLine,
          draftValue: block.text,
          modified: false,
        });
        return;
      case "callout":
        openSession({
          kind: "callout",
          sessionId,
          startLine: block.startLine,
          endLine: block.endLine,
          draftValue: block.rawLines.join("\n"),
          modified: false,
        });
        return;
      case "fenced-code":
        openSession({
          kind: "fenced-code",
          sessionId,
          block,
          startLine: block.startLine,
          endLine: block.endLine,
          draftValue: block.code,
          modified: false,
        });
        return;
      default:
        return;
    }
  }

  function startListItemEdit(
    blockId: string,
    lineIndex: number,
    initialText: string,
  ) {
    openSession({
      kind: "list-item",
      sessionId: nextSessionIdRef.current++,
      blockId,
      lineIndex,
      draftValue: initialText,
      modified: false,
    });
  }

  function startTableCellEdit(
    block: MarkdownTableBlock,
    rowIndex: number,
    colIndex: number,
    initialText: string,
  ) {
    const targetLineIndex =
      rowIndex < 0 ? block.startLine : block.startLine + 2 + rowIndex;
    const rawLines = bodyRef.current.split(/\r?\n/u);
    const existingLine = rawLines[targetLineIndex] ?? "";
    const expectedColumns = block.alignments.length || block.headers.length;
    const parsedCells = splitMarkdownTableRowRaw(existingLine, expectedColumns);
    const totalCols = Math.max(
      block.headers.length,
      parsedCells.length,
      colIndex + 1,
    );
    while (parsedCells.length < totalCols) {
      parsedCells.push("");
    }
    const trimmedEnd = existingLine.trimEnd();
    openSession({
      kind: "table-cell",
      sessionId: nextSessionIdRef.current++,
      block,
      rowIndex,
      colIndex,
      targetLineIndex,
      initialRowCells: parsedCells,
      hasLeadingPipe: existingLine.trimStart().startsWith("|"),
      hasTrailingPipe: trimmedEnd.endsWith("|") && !trimmedEnd.endsWith("\\|"),
      draftValue: initialText,
      modified: false,
    });
  }

  function closeInlineEdit() {
    const currentSession = activeSessionRef.current;
    if (currentSession) {
      const normalized = normalizeActiveSessionBody(
        bodyRef.current,
        currentSession,
      );
      if (normalized !== bodyRef.current) {
        commitBody(normalized);
      }
    }
    setLinkPromptOpen(false);
    setHasSelection(false);
    setActiveSession(null);
  }

  function handleContainerBlur(event: React.FocusEvent<HTMLDivElement>) {
    const nextFocused = event.relatedTarget as Node | null;
    if (nextFocused && activeContainerRef.current?.contains(nextFocused)) {
      return;
    }
    closeInlineEdit();
  }

  function applyDraftToSession(nextValue: string, coalesceKey?: string) {
    const session = activeSessionRef.current;
    if (!session || nextValue === session.draftValue) return;
    const currentBody = bodyRef.current;

    switch (session.kind) {
      case "empty-root": {
        const formatted =
          lineEnding === "\r\n"
            ? nextValue.replace(/\r?\n/gu, "\r\n")
            : nextValue.replace(/\r\n/gu, "\n");
        setActiveSession({
          ...session,
          draftValue: nextValue,
          modified: true,
        });
        commitBody(formatted, coalesceKey);
        return;
      }
      case "heading": {
        setActiveSession({
          ...session,
          draftValue: nextValue,
          modified: true,
        });
        commitBody(
          updateHeadingBlockText(currentBody, session.block, nextValue, {
            lineEnding,
            trim: false,
          }),
          coalesceKey,
        );
        return;
      }
      case "paragraph": {
        const replacementLines = nextValue.split(/\r?\n/u);
        const nextEndLine = session.startLine + replacementLines.length;
        setActiveSession({
          ...session,
          endLine: nextEndLine,
          draftValue: nextValue,
          modified: true,
        });
        commitBody(
          replaceBodyLineRange(
            currentBody,
            session.startLine,
            session.endLine,
            replacementLines,
            lineEnding,
          ),
          coalesceKey,
        );
        return;
      }
      case "blockquote": {
        const quoteLines = nextValue
          .split(/\r?\n/u)
          .map((line) => (line.length > 0 ? `> ${line}` : ">"));
        const nextEndLine = session.startLine + quoteLines.length;
        setActiveSession({
          ...session,
          endLine: nextEndLine,
          draftValue: nextValue,
          modified: true,
        });
        commitBody(
          replaceBodyLineRange(
            currentBody,
            session.startLine,
            session.endLine,
            quoteLines,
            lineEnding,
          ),
          coalesceKey,
        );
        return;
      }
      case "callout": {
        const rawLines = nextValue.split(/\r?\n/u);
        const nextEndLine = session.startLine + rawLines.length;
        setActiveSession({
          ...session,
          endLine: nextEndLine,
          draftValue: nextValue,
          modified: true,
        });
        commitBody(
          replaceBodyLineRange(
            currentBody,
            session.startLine,
            session.endLine,
            rawLines,
            lineEnding,
          ),
          coalesceKey,
        );
        return;
      }
      case "fenced-code": {
        const codeLines =
          nextValue.length === 0 ? [] : nextValue.split(/\r?\n/u);
        const nextEndLine =
          session.startLine +
          1 +
          codeLines.length +
          (session.block.closed ? 1 : 0);
        const updatedBody = updateFencedCodeBlock(
          currentBody,
          {
            ...session.block,
            startLine: session.startLine,
            endLine: session.endLine,
          },
          nextValue,
          lineEnding,
        );
        setActiveSession({
          ...session,
          endLine: nextEndLine,
          draftValue: nextValue,
          modified: true,
        });
        commitBody(updatedBody, coalesceKey);
        return;
      }
      case "list-item": {
        setActiveSession({
          ...session,
          draftValue: nextValue,
          modified: true,
        });
        commitBody(
          updateListItemTextAtLine(
            currentBody,
            session.lineIndex,
            nextValue,
            lineEnding,
          ),
          coalesceKey,
        );
        return;
      }
      case "table-cell": {
        setActiveSession({
          ...session,
          draftValue: nextValue,
          modified: true,
        });
        commitBody(
          replaceTableRowCells(
            currentBody,
            session.targetLineIndex,
            session.initialRowCells,
            session.colIndex,
            nextValue,
            session.hasLeadingPipe,
            session.hasTrailingPipe,
            { lineEnding, trim: false },
          ),
          coalesceKey,
        );
        return;
      }
    }
  }

  function handleApplyFormatToActive(kind: InlineFormatKind, linkUrl?: string) {
    const session = activeSessionRef.current;
    if (!session) return;
    const el = activeEditorRef.current;
    const currentValue = session.draftValue;
    const start = el?.selectionStart ?? 0;
    const end = el?.selectionEnd ?? currentValue.length;
    const result = applyInlineMarkdownFormat(
      currentValue,
      start,
      end,
      kind,
      linkUrl,
    );
    applyDraftToSession(result.text);
    requestAnimationFrame(() => {
      const node = activeEditorRef.current;
      if (!node) return;
      node.focus();
      node.setSelectionRange(result.selectionStart, result.selectionEnd);
      setHasSelection(result.selectionEnd > result.selectionStart);
    });
  }

  function handleInlineShortcuts(
    event: KeyboardEvent<HTMLTextAreaElement>,
    singleLine: boolean,
  ) {
    if (event.nativeEvent.isComposing || event.keyCode === 229) return;

    if (event.key === "Escape") {
      event.preventDefault();
      closeInlineEdit();
      return;
    }

    if (singleLine && event.key === "Enter" && !event.shiftKey) {
      event.preventDefault();
      closeInlineEdit();
      return;
    }

    if ((event.metaKey || event.ctrlKey) && !event.altKey && !event.shiftKey) {
      const lower = event.key.toLowerCase();
      if (lower === "b") {
        event.preventDefault();
        handleApplyFormatToActive("bold");
        return;
      }
      if (lower === "i") {
        event.preventDefault();
        handleApplyFormatToActive("italic");
        return;
      }
      if (lower === "e") {
        event.preventDefault();
        handleApplyFormatToActive("code");
        return;
      }
      if (lower === "k") {
        event.preventDefault();
        setLinkPromptOpen(true);
      }
    }
  }

  // Keep the empty-document editor stably mounted even after the first
  // character is typed, until the user blurs or presses Escape.
  if (activeSession?.kind === "empty-root") {
    return (
      <div
        aria-label={t(m.previewCanvasAria)}
        className="min-h-[240px]"
        data-testid="md-preview-body"
      >
        <div
          key={`empty-root-${activeSession.sessionId}`}
          onBlur={handleContainerBlur}
          ref={activeContainerRef}
        >
          {hasSelection || linkPromptOpen ? (
            <MarkdownInlineFormatToolbar
              linkPromptOpen={linkPromptOpen}
              onApplyFormat={handleApplyFormatToActive}
              onLinkPromptOpenChange={setLinkPromptOpen}
            />
          ) : null}
          <AutoSizeInlineTextarea
            ariaLabel={t(m.editBlockAria)}
            className="w-full resize-none rounded-md bg-muted/30 px-2 py-1.5 text-[15px] leading-[1.6] text-app-ink placeholder:text-app-placeholder focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            onChange={(next) => applyDraftToSession(next, "block:empty-root")}
            onKeyDown={(event) => handleInlineShortcuts(event, false)}
            onSelectionChange={setHasSelection}
            placeholder={t(m.emptyDocumentPlaceholder)}
            textareaRef={activeEditorRef}
            value={activeSession.draftValue}
          />
        </div>
      </div>
    );
  }

  const visibleBlocks = blocks.filter((block) => block.kind !== "blank");

  // When a block-level session (heading/paragraph/blockquote/callout/code) is
  // active, render it once at its pinned line range `[startLine, endLine)` so
  // inserting blank lines, clearing the only paragraph, or typing Markdown
  // prefixes never causes React to unmount or steal focus mid-keystroke.
  const pinnedRange =
    activeSession &&
    (activeSession.kind === "heading" ||
      activeSession.kind === "paragraph" ||
      activeSession.kind === "blockquote" ||
      activeSession.kind === "callout" ||
      activeSession.kind === "fenced-code")
      ? {
          startLine:
            activeSession.kind === "heading"
              ? activeSession.block.startLine
              : activeSession.startLine,
          endLine:
            activeSession.kind === "heading"
              ? activeSession.block.endLine
              : activeSession.endLine,
        }
      : null;

  if (visibleBlocks.length === 0 && !pinnedRange) {
    return (
      <div
        aria-label={t(m.previewCanvasAria)}
        className="min-h-[240px]"
        data-testid="md-preview-body"
      >
        <button
          className="block w-full rounded-md px-1 py-2 text-left text-[15px] text-app-placeholder transition-colors hover:bg-muted/35 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          data-testid="md-preview-empty-trigger"
          onClick={startEmptyEdit}
          type="button"
        >
          {t(m.emptyDocumentPlaceholder)}
        </button>
      </div>
    );
  }

  const renderedItems: ReactNode[] = [];
  let activeEditorInserted = false;

  const renderPinnedBlockEditor = () => {
    if (!activeSession) return null;
    if (activeSession.kind === "heading") {
      const typoClass = headingClassName(activeSession.block.level);
      return (
        <div
          className="rounded-md bg-muted/30 px-1.5 py-0.5 ring-1 ring-border"
          key={`active-session-${activeSession.sessionId}`}
          onBlur={handleContainerBlur}
          ref={activeContainerRef}
        >
          {hasSelection || linkPromptOpen ? (
            <MarkdownInlineFormatToolbar
              linkPromptOpen={linkPromptOpen}
              onApplyFormat={handleApplyFormatToActive}
              onLinkPromptOpenChange={setLinkPromptOpen}
            />
          ) : null}
          <AutoSizeInlineTextarea
            ariaLabel={t(m.editBlockAria)}
            className={`w-full resize-none bg-transparent text-app-ink focus-visible:outline-none ${typoClass} !mt-0 !mb-0`}
            onChange={(next) =>
              applyDraftToSession(next, `heading:${activeSession.block.id}`)
            }
            onKeyDown={(event) => handleInlineShortcuts(event, true)}
            onSelectionChange={setHasSelection}
            textareaRef={activeEditorRef}
            value={activeSession.draftValue}
          />
        </div>
      );
    }
    if (activeSession.kind === "paragraph") {
      return (
        <div
          className="rounded-md bg-muted/30 px-2 py-1.5 ring-1 ring-border"
          key={`active-session-${activeSession.sessionId}`}
          onBlur={handleContainerBlur}
          ref={activeContainerRef}
        >
          {hasSelection || linkPromptOpen ? (
            <MarkdownInlineFormatToolbar
              linkPromptOpen={linkPromptOpen}
              onApplyFormat={handleApplyFormatToActive}
              onLinkPromptOpenChange={setLinkPromptOpen}
            />
          ) : null}
          <AutoSizeInlineTextarea
            ariaLabel={t(m.editBlockAria)}
            className="w-full resize-none bg-transparent text-[15px] leading-[1.6] text-app-ink focus-visible:outline-none"
            onChange={(next) =>
              applyDraftToSession(next, `para:${activeSession.sessionId}`)
            }
            onKeyDown={(event) => handleInlineShortcuts(event, false)}
            onSelectionChange={setHasSelection}
            textareaRef={activeEditorRef}
            value={activeSession.draftValue}
          />
        </div>
      );
    }
    if (activeSession.kind === "blockquote") {
      return (
        <div
          className="border-l-2 border-border-hover bg-muted/30 py-1.5 pl-3.5 pr-2"
          key={`active-session-${activeSession.sessionId}`}
          onBlur={handleContainerBlur}
          ref={activeContainerRef}
        >
          {hasSelection || linkPromptOpen ? (
            <MarkdownInlineFormatToolbar
              linkPromptOpen={linkPromptOpen}
              onApplyFormat={handleApplyFormatToActive}
              onLinkPromptOpenChange={setLinkPromptOpen}
            />
          ) : null}
          <AutoSizeInlineTextarea
            ariaLabel={t(m.editBlockAria)}
            className="w-full resize-none bg-transparent text-[15px] leading-[1.6] text-muted-foreground focus-visible:outline-none"
            onChange={(next) =>
              applyDraftToSession(next, `quote:${activeSession.sessionId}`)
            }
            onKeyDown={(event) => handleInlineShortcuts(event, false)}
            onSelectionChange={setHasSelection}
            textareaRef={activeEditorRef}
            value={activeSession.draftValue}
          />
        </div>
      );
    }
    if (activeSession.kind === "callout") {
      return (
        <div
          className="rounded-lg border border-border bg-muted/35 p-3"
          key={`active-session-${activeSession.sessionId}`}
          onBlur={handleContainerBlur}
          ref={activeContainerRef}
        >
          <AutoSizeInlineTextarea
            ariaLabel={t(m.editBlockAria)}
            className="w-full resize-none bg-transparent font-mono text-xs leading-5 text-app-ink focus-visible:outline-none"
            onChange={(next) =>
              applyDraftToSession(next, `callout:${activeSession.sessionId}`)
            }
            onKeyDown={(event) => handleInlineShortcuts(event, false)}
            onSelectionChange={setHasSelection}
            textareaRef={activeEditorRef}
            value={activeSession.draftValue}
          />
        </div>
      );
    }
    if (activeSession.kind === "fenced-code") {
      return (
        <div
          className="overflow-hidden rounded-lg border border-border bg-muted/60"
          data-testid="md-preview-block-code"
          key={`active-session-${activeSession.sessionId}`}
        >
          {activeSession.block.language ? (
            <div className="flex items-center justify-between border-b border-border/70 px-3 py-1 text-[11px] font-mono text-muted-foreground">
              <span>{activeSession.block.language}</span>
            </div>
          ) : null}
          <div
            className="p-3"
            onBlur={handleContainerBlur}
            ref={activeContainerRef}
          >
            <AutoSizeInlineTextarea
              ariaLabel={t(m.editBlockAria)}
              className="w-full resize-none bg-transparent font-mono text-[13px] leading-5 text-app-ink focus-visible:outline-none"
              onChange={(next) =>
                applyDraftToSession(next, `code:${activeSession.sessionId}`)
              }
              onKeyDown={(event) => {
                if (event.key === "Tab") {
                  event.preventDefault();
                  const el = event.currentTarget;
                  const s = el.selectionStart;
                  const e = el.selectionEnd;
                  const current = activeSession.draftValue;
                  const next = `${current.slice(0, s)}  ${current.slice(e)}`;
                  applyDraftToSession(next);
                  requestAnimationFrame(() => {
                    el.setSelectionRange(s + 2, s + 2);
                  });
                  return;
                }
                handleInlineShortcuts(event, false);
              }}
              onSelectionChange={setHasSelection}
              textareaRef={activeEditorRef}
              value={activeSession.draftValue}
            />
          </div>
        </div>
      );
    }
    return null;
  };

  for (const block of visibleBlocks) {
    if (pinnedRange) {
      const overlapsPinned =
        block.startLine < pinnedRange.endLine &&
        block.endLine > pinnedRange.startLine;
      if (overlapsPinned) {
        if (!activeEditorInserted) {
          renderedItems.push(renderPinnedBlockEditor());
          activeEditorInserted = true;
        }
        continue;
      }
      if (!activeEditorInserted && block.startLine >= pinnedRange.endLine) {
        renderedItems.push(renderPinnedBlockEditor());
        activeEditorInserted = true;
      }
    }

    renderedItems.push(
      <MarkdownBlockView
        activeContainerRef={activeContainerRef}
        activeEditorRef={activeEditorRef}
        activeSession={activeSession}
        assetBaseUrl={assetBaseUrl}
        block={block}
        body={body}
        hasSelection={hasSelection}
        key={block.id}
        lineEnding={lineEnding}
        linkPromptOpen={linkPromptOpen}
        onApplyDraft={applyDraftToSession}
        onApplyFormat={handleApplyFormatToActive}
        onCommitBody={commitBody}
        onContainerBlur={handleContainerBlur}
        onInlineShortcuts={handleInlineShortcuts}
        onLinkPromptOpenChange={setLinkPromptOpen}
        onSelectionChange={setHasSelection}
        onStartBlockEdit={startBlockEdit}
        onStartListItemEdit={startListItemEdit}
        onStartTableCellEdit={startTableCellEdit}
      />,
    );
  }

  if (pinnedRange && !activeEditorInserted) {
    renderedItems.push(renderPinnedBlockEditor());
  }

  return (
    <div
      aria-label={t(m.previewCanvasAria)}
      className="space-y-3 text-[15px] leading-[1.6] text-app-ink"
      data-testid="md-preview-body"
    >
      {renderedItems}
    </div>
  );
}

function MarkdownBlockView({
  activeContainerRef,
  activeEditorRef,
  activeSession,
  assetBaseUrl,
  block,
  body,
  hasSelection,
  lineEnding,
  linkPromptOpen,
  onApplyDraft,
  onApplyFormat,
  onCommitBody,
  onContainerBlur,
  onInlineShortcuts,
  onLinkPromptOpenChange,
  onSelectionChange,
  onStartBlockEdit,
  onStartListItemEdit,
  onStartTableCellEdit,
}: {
  readonly activeContainerRef: React.RefObject<HTMLDivElement | null>;
  readonly activeEditorRef: React.RefObject<HTMLTextAreaElement | null>;
  readonly activeSession: ActiveEditSession | null;
  readonly assetBaseUrl?: string;
  readonly block: MarkdownBlock;
  readonly body: string;
  readonly hasSelection: boolean;
  readonly lineEnding: "\n" | "\r\n";
  readonly linkPromptOpen: boolean;
  readonly onApplyDraft: (nextValue: string, coalesceKey?: string) => void;
  readonly onApplyFormat: (kind: InlineFormatKind, linkUrl?: string) => void;
  readonly onCommitBody: (nextBody: string, coalesceKey?: string) => void;
  readonly onContainerBlur: (event: React.FocusEvent<HTMLDivElement>) => void;
  readonly onInlineShortcuts: (
    event: KeyboardEvent<HTMLTextAreaElement>,
    singleLine: boolean,
  ) => void;
  readonly onLinkPromptOpenChange: (open: boolean) => void;
  readonly onSelectionChange: (selected: boolean) => void;
  readonly onStartBlockEdit: (block: MarkdownBlock) => void;
  readonly onStartListItemEdit: (
    blockId: string,
    lineIndex: number,
    initialText: string,
  ) => void;
  readonly onStartTableCellEdit: (
    block: MarkdownTableBlock,
    rowIndex: number,
    colIndex: number,
    initialText: string,
  ) => void;
}) {
  const t = useT();

  switch (block.kind) {
    case "blank":
      return null;

    case "heading":
      return (
        <HeadingBlockView
          assetBaseUrl={assetBaseUrl}
          block={block}
          onStartEdit={() => onStartBlockEdit(block)}
        />
      );

    case "paragraph":
      return (
        <ParagraphBlockView
          assetBaseUrl={assetBaseUrl}
          block={block}
          onStartEdit={() => onStartBlockEdit(block)}
        />
      );

    case "list":
      return (
        <ListBlockView
          activeContainerRef={activeContainerRef}
          activeEditorRef={activeEditorRef}
          activeSession={activeSession}
          assetBaseUrl={assetBaseUrl}
          block={block}
          body={body}
          hasSelection={hasSelection}
          lineEnding={lineEnding}
          linkPromptOpen={linkPromptOpen}
          onApplyDraft={onApplyDraft}
          onApplyFormat={onApplyFormat}
          onCommitBody={onCommitBody}
          onContainerBlur={onContainerBlur}
          onInlineShortcuts={onInlineShortcuts}
          onLinkPromptOpenChange={onLinkPromptOpenChange}
          onSelectionChange={onSelectionChange}
          onStartListItemEdit={onStartListItemEdit}
        />
      );

    case "blockquote":
      return (
        <BlockquoteBlockView
          assetBaseUrl={assetBaseUrl}
          block={block}
          onStartEdit={() => onStartBlockEdit(block)}
        />
      );

    case "callout":
      return (
        <CalloutBlockView
          assetBaseUrl={assetBaseUrl}
          block={block}
          onStartEdit={() => onStartBlockEdit(block)}
        />
      );

    case "fenced-code":
      return (
        <FencedCodeBlockView
          block={block}
          onStartEdit={() => onStartBlockEdit(block)}
        />
      );

    case "table":
      return (
        <TableBlockView
          activeContainerRef={activeContainerRef}
          activeEditorRef={activeEditorRef}
          activeSession={activeSession}
          assetBaseUrl={assetBaseUrl}
          block={block}
          hasSelection={hasSelection}
          linkPromptOpen={linkPromptOpen}
          onApplyDraft={onApplyDraft}
          onApplyFormat={onApplyFormat}
          onContainerBlur={onContainerBlur}
          onInlineShortcuts={onInlineShortcuts}
          onLinkPromptOpenChange={onLinkPromptOpenChange}
          onSelectionChange={onSelectionChange}
          onStartCellEdit={onStartTableCellEdit}
        />
      );

    case "thematic-break":
      return (
        <hr
          aria-label={t(m.previewCanvasAria)}
          className="my-5 border-0 border-t border-border"
        />
      );
  }
}

function headingClassName(level: MarkdownHeadingBlock["level"]): string {
  switch (level) {
    case 1:
      return "mt-6 mb-2 text-[28px] font-semibold tracking-[-0.02em] leading-[1.25]";
    case 2:
      return "mt-6 mb-1.5 text-[22px] font-semibold tracking-[-0.015em] leading-[1.35]";
    case 3:
      return "mt-4 mb-1 text-[18px] font-semibold tracking-[-0.01em] leading-[1.4]";
    default:
      return "mt-3 mb-1 text-[16px] font-semibold tracking-[-0.01em] leading-[1.45]";
  }
}

function HeadingBlockView({
  assetBaseUrl,
  block,
  onStartEdit,
}: {
  readonly assetBaseUrl?: string;
  readonly block: MarkdownHeadingBlock;
  readonly onStartEdit: () => void;
}) {
  const typoClass = headingClassName(block.level);
  const content = (
    <button
      className="block w-full cursor-text rounded-md px-1 -mx-1 text-left transition-colors hover:bg-muted/35 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
      data-testid={`md-preview-block-h${block.level}`}
      onClick={onStartEdit}
      type="button"
    >
      <InlineMarkdownContent assetBaseUrl={assetBaseUrl} text={block.text} />
    </button>
  );

  switch (block.level) {
    case 1:
      return <h1 className={typoClass}>{content}</h1>;
    case 2:
      return <h2 className={typoClass}>{content}</h2>;
    case 3:
      return <h3 className={typoClass}>{content}</h3>;
    case 4:
      return <h4 className={typoClass}>{content}</h4>;
    case 5:
      return <h5 className={typoClass}>{content}</h5>;
    case 6:
      return <h6 className={typoClass}>{content}</h6>;
  }
}

function ParagraphBlockView({
  assetBaseUrl,
  block,
  onStartEdit,
}: {
  readonly assetBaseUrl?: string;
  readonly block: MarkdownParagraphBlock;
  readonly onStartEdit: () => void;
}) {
  return (
    <div
      className="cursor-text rounded-md px-1 -mx-1 py-0.5 [overflow-wrap:anywhere] transition-colors hover:bg-muted/35 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
      data-testid="md-preview-block-paragraph"
      onClick={(event) => {
        if (
          event.target instanceof Element &&
          event.target.closest("a[href]") &&
          (event.metaKey || event.ctrlKey)
        ) {
          return;
        }
        if (
          event.target instanceof Element &&
          event.target.closest("a[href]")
        ) {
          event.preventDefault();
        }
        onStartEdit();
      }}
      onKeyDown={(event) => {
        if (event.key === "Enter" || event.key === " ") {
          event.preventDefault();
          onStartEdit();
        }
      }}
      role="button"
      tabIndex={0}
    >
      <p>
        <InlineMarkdownContent assetBaseUrl={assetBaseUrl} text={block.text} />
      </p>
    </div>
  );
}

function ListBlockView({
  activeContainerRef,
  activeEditorRef,
  activeSession,
  assetBaseUrl,
  block,
  body,
  hasSelection,
  lineEnding,
  linkPromptOpen,
  onApplyDraft,
  onApplyFormat,
  onCommitBody,
  onContainerBlur,
  onInlineShortcuts,
  onLinkPromptOpenChange,
  onSelectionChange,
  onStartListItemEdit,
}: {
  readonly activeContainerRef: React.RefObject<HTMLDivElement | null>;
  readonly activeEditorRef: React.RefObject<HTMLTextAreaElement | null>;
  readonly activeSession: ActiveEditSession | null;
  readonly assetBaseUrl?: string;
  readonly block: MarkdownListBlock;
  readonly body: string;
  readonly hasSelection: boolean;
  readonly lineEnding: "\n" | "\r\n";
  readonly linkPromptOpen: boolean;
  readonly onApplyDraft: (nextValue: string, coalesceKey?: string) => void;
  readonly onApplyFormat: (kind: InlineFormatKind, linkUrl?: string) => void;
  readonly onCommitBody: (nextBody: string, coalesceKey?: string) => void;
  readonly onContainerBlur: (event: React.FocusEvent<HTMLDivElement>) => void;
  readonly onInlineShortcuts: (
    event: KeyboardEvent<HTMLTextAreaElement>,
    singleLine: boolean,
  ) => void;
  readonly onLinkPromptOpenChange: (open: boolean) => void;
  readonly onSelectionChange: (selected: boolean) => void;
  readonly onStartListItemEdit: (
    blockId: string,
    lineIndex: number,
    initialText: string,
  ) => void;
}) {
  const t = useT();
  return (
    <ul className="space-y-1.5" data-testid="md-preview-block-list">
      {block.items.map((item) => {
        const indentSpaces = item.indent.replaceAll("\t", "  ").length;
        const indentLevel = Math.min(4, Math.floor(indentSpaces / 2));
        const isEditingItem =
          activeSession?.kind === "list-item" &&
          activeSession.blockId === block.id &&
          activeSession.lineIndex === item.lineIndex;

        return (
          <li
            className="flex items-start gap-2"
            key={item.lineIndex}
            style={
              indentLevel > 0
                ? { paddingLeft: `${indentLevel * 1.25}rem` }
                : undefined
            }
          >
            {item.taskChecked !== undefined ? (
              <button
                aria-checked={item.taskChecked}
                aria-label={t(m.toggleTaskAria, { label: item.text || "task" })}
                className={`mt-1 inline-flex size-4 shrink-0 items-center justify-center rounded border transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring ${
                  item.taskChecked
                    ? "border-primary bg-primary text-primary-foreground"
                    : "border-border-hover bg-card hover:border-foreground/40"
                }`}
                data-testid="md-task-checkbox"
                onClick={() =>
                  onCommitBody(
                    toggleTaskCheckboxAtLine(body, item.lineIndex, lineEnding),
                  )
                }
                role="checkbox"
                type="button"
              >
                {item.taskChecked ? <Icon icon={Tick02Icon} size={11} /> : null}
              </button>
            ) : (
              <span
                aria-hidden="true"
                className="mt-0.5 w-5 shrink-0 select-none text-right text-sm text-muted-foreground tabular-nums"
              >
                {item.ordered ? item.marker : "\u2022"}
              </span>
            )}

            <div className="min-w-0 flex-1">
              {isEditingItem ? (
                <div
                  className="rounded-md bg-muted/30 px-1.5 py-0.5 ring-1 ring-border"
                  onBlur={onContainerBlur}
                  ref={activeContainerRef}
                >
                  {hasSelection || linkPromptOpen ? (
                    <MarkdownInlineFormatToolbar
                      linkPromptOpen={linkPromptOpen}
                      onApplyFormat={onApplyFormat}
                      onLinkPromptOpenChange={onLinkPromptOpenChange}
                    />
                  ) : null}
                  <AutoSizeInlineTextarea
                    ariaLabel={t(m.editBlockAria)}
                    className="w-full resize-none bg-transparent text-[15px] leading-[1.6] text-app-ink focus-visible:outline-none"
                    onChange={(next) =>
                      onApplyDraft(next, `list:${item.lineIndex}`)
                    }
                    onKeyDown={(event) => onInlineShortcuts(event, true)}
                    onSelectionChange={onSelectionChange}
                    textareaRef={activeEditorRef}
                    value={activeSession.draftValue}
                  />
                </div>
              ) : (
                <div
                  className={`cursor-text rounded-md px-1 -mx-1 [overflow-wrap:anywhere] transition-colors hover:bg-muted/35 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring ${
                    item.taskChecked ? "text-muted-foreground line-through" : ""
                  }`}
                  onClick={() =>
                    onStartListItemEdit(block.id, item.lineIndex, item.text)
                  }
                  onKeyDown={(event) => {
                    if (event.key === "Enter" || event.key === " ") {
                      event.preventDefault();
                      onStartListItemEdit(block.id, item.lineIndex, item.text);
                    }
                  }}
                  role="button"
                  tabIndex={0}
                >
                  <InlineMarkdownContent
                    assetBaseUrl={assetBaseUrl}
                    text={item.text}
                  />
                </div>
              )}
            </div>
          </li>
        );
      })}
    </ul>
  );
}

function BlockquoteBlockView({
  assetBaseUrl,
  block,
  onStartEdit,
}: {
  readonly assetBaseUrl?: string;
  readonly block: MarkdownBlockquoteBlock;
  readonly onStartEdit: () => void;
}) {
  return (
    <div
      className="cursor-text rounded-r-md border-l-2 border-border-hover py-0.5 pl-3.5 text-muted-foreground transition-colors hover:bg-muted/35 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
      data-testid="md-preview-block-blockquote"
      onClick={onStartEdit}
      onKeyDown={(event) => {
        if (event.key === "Enter" || event.key === " ") {
          event.preventDefault();
          onStartEdit();
        }
      }}
      role="button"
      tabIndex={0}
    >
      <blockquote>
        <InlineMarkdownContent assetBaseUrl={assetBaseUrl} text={block.text} />
      </blockquote>
    </div>
  );
}

function CalloutBlockView({
  assetBaseUrl,
  block,
  onStartEdit,
}: {
  readonly assetBaseUrl?: string;
  readonly block: MarkdownCalloutBlock;
  readonly onStartEdit: () => void;
}) {
  const isWarning = ["warning", "caution", "danger", "attention"].includes(
    block.calloutType,
  );
  return (
    <div
      className={`cursor-text rounded-lg border px-3.5 py-2.5 transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring ${
        isWarning
          ? "border-[var(--app-status-warning-border)] bg-[var(--app-status-warning-surface)]"
          : "border-[var(--app-card-info-border)] bg-[var(--app-card-info-surface)]"
      }`}
      data-callout-type={block.calloutType}
      data-testid="md-preview-block-callout"
      onClick={onStartEdit}
      onKeyDown={(event) => {
        if (event.key === "Enter" || event.key === " ") {
          event.preventDefault();
          onStartEdit();
        }
      }}
      role="button"
      tabIndex={0}
    >
      <div className="flex items-center gap-1.5 text-sm font-semibold text-foreground">
        <Icon
          className={isWarning ? "text-app-warning" : "text-app-info"}
          icon={isWarning ? Alert02Icon : InformationCircleIcon}
          size={15}
        />
        <span>{block.title || block.calloutType}</span>
      </div>
      {block.bodyLines.length > 0 ? (
        <div className="mt-1 text-sm leading-6 text-foreground/85">
          <InlineMarkdownContent
            assetBaseUrl={assetBaseUrl}
            text={block.bodyLines.join("\n")}
          />
        </div>
      ) : null}
    </div>
  );
}

function FencedCodeBlockView({
  block,
  onStartEdit,
}: {
  readonly block: MarkdownFencedCodeBlock;
  readonly onStartEdit: () => void;
}) {
  return (
    <div
      className="overflow-hidden rounded-lg border border-border bg-muted/60"
      data-testid="md-preview-block-code"
    >
      {block.language ? (
        <div className="flex items-center justify-between border-b border-border/70 px-3 py-1 text-[11px] font-mono text-muted-foreground">
          <span>{block.language}</span>
        </div>
      ) : null}
      <div
        className="cursor-text overflow-x-auto p-3 transition-colors hover:bg-muted/80 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
        onClick={onStartEdit}
        onKeyDown={(event) => {
          if (event.key === "Enter" || event.key === " ") {
            event.preventDefault();
            onStartEdit();
          }
        }}
        role="button"
        tabIndex={0}
      >
        <pre className="font-mono text-[13px] leading-5 text-app-ink">
          <code>{block.code}</code>
        </pre>
      </div>
    </div>
  );
}

function TableBlockView({
  activeContainerRef,
  activeEditorRef,
  activeSession,
  assetBaseUrl,
  block,
  hasSelection,
  linkPromptOpen,
  onApplyDraft,
  onApplyFormat,
  onContainerBlur,
  onInlineShortcuts,
  onLinkPromptOpenChange,
  onSelectionChange,
  onStartCellEdit,
}: {
  readonly activeContainerRef: React.RefObject<HTMLDivElement | null>;
  readonly activeEditorRef: React.RefObject<HTMLTextAreaElement | null>;
  readonly activeSession: ActiveEditSession | null;
  readonly assetBaseUrl?: string;
  readonly block: MarkdownTableBlock;
  readonly hasSelection: boolean;
  readonly linkPromptOpen: boolean;
  readonly onApplyDraft: (nextValue: string, coalesceKey?: string) => void;
  readonly onApplyFormat: (kind: InlineFormatKind, linkUrl?: string) => void;
  readonly onContainerBlur: (event: React.FocusEvent<HTMLDivElement>) => void;
  readonly onInlineShortcuts: (
    event: KeyboardEvent<HTMLTextAreaElement>,
    singleLine: boolean,
  ) => void;
  readonly onLinkPromptOpenChange: (open: boolean) => void;
  readonly onSelectionChange: (selected: boolean) => void;
  readonly onStartCellEdit: (
    block: MarkdownTableBlock,
    rowIndex: number,
    colIndex: number,
    initialText: string,
  ) => void;
}) {
  const t = useT();
  const activeCell =
    activeSession?.kind === "table-cell" &&
    activeSession.block.startLine === block.startLine
      ? activeSession
      : null;

  function renderCellContent(rowIndex: number, colIndex: number, text: string) {
    const isEditingCell =
      activeCell?.rowIndex === rowIndex && activeCell?.colIndex === colIndex;

    if (isEditingCell && activeCell) {
      return (
        <div
          className="min-w-[88px]"
          onBlur={onContainerBlur}
          ref={activeContainerRef}
        >
          {hasSelection || linkPromptOpen ? (
            <MarkdownInlineFormatToolbar
              linkPromptOpen={linkPromptOpen}
              onApplyFormat={onApplyFormat}
              onLinkPromptOpenChange={onLinkPromptOpenChange}
            />
          ) : null}
          <AutoSizeInlineTextarea
            ariaLabel={t(m.editCellAria)}
            className="w-full resize-none rounded bg-card px-1.5 py-0.5 text-xs leading-5 text-app-ink ring-1 ring-ring focus-visible:outline-none"
            onChange={(next) =>
              onApplyDraft(next, `cell:${block.id}:${rowIndex}:${colIndex}`)
            }
            onKeyDown={(event) => onInlineShortcuts(event, true)}
            onSelectionChange={onSelectionChange}
            textareaRef={activeEditorRef}
            value={activeCell.draftValue}
          />
        </div>
      );
    }

    return (
      <div
        className="cursor-text rounded px-1 -mx-1 py-0.5 transition-colors hover:bg-muted/50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
        data-testid={`md-table-cell-${rowIndex}-${colIndex}`}
        onClick={() => onStartCellEdit(block, rowIndex, colIndex, text)}
        onKeyDown={(event) => {
          if (event.key === "Enter" || event.key === " ") {
            event.preventDefault();
            onStartCellEdit(block, rowIndex, colIndex, text);
          }
        }}
        role="button"
        tabIndex={0}
      >
        <InlineMarkdownContent assetBaseUrl={assetBaseUrl} text={text} />
      </div>
    );
  }

  return (
    <div
      className="max-w-full overflow-x-auto rounded-lg border border-border"
      data-testid="md-preview-block-table"
    >
      <table className="w-full border-collapse text-left text-sm">
        <thead className="bg-muted/50">
          <tr>
            {block.headers.map((header, colIndex) => (
              <th
                className="border-b border-r border-border px-3 py-2 font-semibold text-foreground last:border-r-0"
                key={colIndex}
              >
                {renderCellContent(-1, colIndex, header)}
              </th>
            ))}
          </tr>
        </thead>
        <tbody className="divide-y divide-border/80">
          {block.rows.map((row, rowIndex) => (
            <tr key={rowIndex}>
              {block.headers.map((_, colIndex) => (
                <td
                  className="border-r border-border/80 px-3 py-2 align-top text-foreground/90 last:border-r-0"
                  key={colIndex}
                >
                  {renderCellContent(rowIndex, colIndex, row[colIndex] ?? "")}
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function AutoSizeInlineTextarea({
  ariaLabel,
  className,
  onChange,
  onKeyDown,
  onSelectionChange,
  placeholder,
  textareaRef,
  value,
}: {
  readonly ariaLabel: string;
  readonly className: string;
  readonly onChange: (next: string) => void;
  readonly onKeyDown: (event: KeyboardEvent<HTMLTextAreaElement>) => void;
  readonly onSelectionChange: (selected: boolean) => void;
  readonly placeholder?: string;
  readonly textareaRef: React.RefObject<HTMLTextAreaElement | null>;
  readonly value: string;
}) {
  useEffect(() => {
    const el = textareaRef.current;
    if (!el) return;
    el.focus();
    const len = el.value.length;
    el.setSelectionRange(len, len);

    const syncSelection = () => {
      if (document.activeElement !== el) return;
      onSelectionChange(el.selectionEnd > el.selectionStart);
    };
    el.addEventListener("select", syncSelection);
    document.addEventListener("selectionchange", syncSelection);
    return () => {
      el.removeEventListener("select", syncSelection);
      document.removeEventListener("selectionchange", syncSelection);
    };
  }, [onSelectionChange, textareaRef]);

  useLayoutEffect(() => {
    const el = textareaRef.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = `${Math.max(el.scrollHeight, 24)}px`;
  }, [textareaRef, value]);

  function reportSelection(target: HTMLTextAreaElement) {
    onSelectionChange(target.selectionEnd > target.selectionStart);
  }

  return (
    <textarea
      aria-label={ariaLabel}
      className={className}
      data-testid="md-inline-block-input"
      onChange={(event) => {
        onChange(event.target.value);
        reportSelection(event.currentTarget);
      }}
      onKeyDown={onKeyDown}
      onKeyUp={(event) => reportSelection(event.currentTarget)}
      onMouseUp={(event) => reportSelection(event.currentTarget)}
      onSelect={(event) => reportSelection(event.currentTarget)}
      placeholder={placeholder}
      ref={textareaRef}
      rows={1}
      value={value}
    />
  );
}

function InlineMarkdownContent({
  assetBaseUrl,
  text,
}: {
  readonly assetBaseUrl?: string;
  readonly text: string;
}) {
  const t = useT();
  const blockedLabel = t(m.externalImageBlocked);
  const tokens = useMemo(() => parseInlineTokens(text), [text]);
  return <>{renderInlineTokens(tokens, assetBaseUrl, blockedLabel)}</>;
}

function renderInlineTokens(
  tokens: readonly InlineToken[],
  assetBaseUrl: string | undefined,
  externalImageBlockedLabel: string,
): ReactNode[] {
  return tokens.map((token, idx) => {
    switch (token.kind) {
      case "text":
        return <Fragment key={idx}>{token.text}</Fragment>;
      case "linebreak":
        return <br key={idx} />;
      case "bold":
        return (
          <strong className="font-semibold text-foreground" key={idx}>
            {renderInlineTokens(
              token.children,
              assetBaseUrl,
              externalImageBlockedLabel,
            )}
          </strong>
        );
      case "italic":
        return (
          <em className="italic" key={idx}>
            {renderInlineTokens(
              token.children,
              assetBaseUrl,
              externalImageBlockedLabel,
            )}
          </em>
        );
      case "strike":
        return (
          <del className="text-muted-foreground line-through" key={idx}>
            {renderInlineTokens(
              token.children,
              assetBaseUrl,
              externalImageBlockedLabel,
            )}
          </del>
        );
      case "code":
        return (
          <code
            className="rounded bg-muted px-1 py-0.5 font-mono text-[0.9em] text-foreground"
            key={idx}
          >
            {token.code}
          </code>
        );
      case "wikilink":
        return (
          <span
            className="inline-flex items-baseline rounded bg-muted/80 px-1.5 py-0.5 text-[0.93em] font-medium text-app-link"
            data-wikilink-target={token.target}
            key={idx}
          >
            {token.alias ?? token.target}
          </span>
        );
      case "link": {
        const resolvedHref = resolveSafeMarkdownLinkHref(
          token.href,
          assetBaseUrl,
        );
        return resolvedHref ? (
          <a
            className="text-app-link underline decoration-app-link/40 underline-offset-2 hover:decoration-app-link"
            href={resolvedHref}
            key={idx}
            rel="noopener noreferrer"
            target="_blank"
          >
            {token.label}
          </a>
        ) : (
          <Fragment key={idx}>{token.label}</Fragment>
        );
      }
      case "image": {
        const resolved = resolveSafeMarkdownImageUrl(token.src, assetBaseUrl);
        if (!resolved) {
          if (isExternalImageUrl(token.src)) {
            return (
              <span
                className="my-1 inline-flex max-w-full items-center gap-1.5 rounded-md border border-border bg-muted/40 px-2.5 py-1 text-xs text-muted-foreground"
                data-testid="md-external-image-placeholder"
                key={idx}
              >
                <Icon className="shrink-0" icon={Image01Icon} size={13} />
                {token.alt ? (
                  <span className="truncate font-medium text-foreground">
                    {token.alt}
                  </span>
                ) : null}
                <span className="shrink-0 opacity-85">
                  {externalImageBlockedLabel}
                </span>
              </span>
            );
          }
          return (
            <span className="text-xs text-muted-foreground" key={idx}>
              {token.alt || token.src}
            </span>
          );
        }
        return (
          <img
            alt={token.alt}
            className="my-2 max-w-full rounded-md border border-border"
            key={idx}
            src={resolved}
          />
        );
      }
    }
  });
}
