import {
  Alert02Icon,
  InformationCircleIcon,
  Tick02Icon,
} from "@hugeicons/core-free-icons";
import {
  Fragment,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
  type ReactNode,
} from "react";

import { Icon } from "@/components/ui/icon";
import { useT } from "@/i18n/use-translation";

import {
  applyInlineMarkdownFormat,
  parseInlineTokens,
  parseMarkdownBlocks,
  replaceBodyLineRange,
  resolveSafeMarkdownImageUrl,
  resolveSafeMarkdownLinkHref,
  toggleTaskCheckboxAtLine,
  updateBlockquoteBlockText,
  updateFencedCodeBlock,
  updateHeadingBlockText,
  updateListItemTextAtLine,
  updateMarkdownTableCell,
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

type ActiveEditTarget =
  | { readonly kind: "block"; readonly blockId: string }
  | {
      readonly kind: "list-item";
      readonly blockId: string;
      readonly lineIndex: number;
    }
  | {
      readonly kind: "table-cell";
      readonly blockId: string;
      readonly rowIndex: number;
      readonly colIndex: number;
    };

interface MarkdownPreviewBodyProps {
  readonly assetBaseUrl?: string;
  readonly body: string;
  readonly onChangeBody: (nextBody: string, coalesceKey?: string) => void;
}

/**
 * Direct-editing Markdown preview body. Renders rich Town typography and
 * surgically edits only the clicked block, list item, task checkbox, or table
 * cell so untouched blocks, `[[wikilink]]`, code indentation, and callouts stay
 * 100% lossless.
 */
export function MarkdownPreviewBody({
  assetBaseUrl,
  body,
  onChangeBody,
}: MarkdownPreviewBodyProps) {
  const t = useT();
  const blocks = useMemo(() => parseMarkdownBlocks(body), [body]);
  const [activeTarget, setActiveTarget] = useState<ActiveEditTarget | null>(
    null,
  );
  const [hasSelection, setHasSelection] = useState(false);
  const [linkPromptOpen, setLinkPromptOpen] = useState(false);
  const activeEditorRef = useRef<HTMLTextAreaElement | null>(null);
  const activeContainerRef = useRef<HTMLDivElement | null>(null);

  function startBlockEdit(blockId: string) {
    setLinkPromptOpen(false);
    setHasSelection(false);
    setActiveTarget({ kind: "block", blockId });
  }

  function startListItemEdit(blockId: string, lineIndex: number) {
    setLinkPromptOpen(false);
    setHasSelection(false);
    setActiveTarget({ kind: "list-item", blockId, lineIndex });
  }

  function startTableCellEdit(
    blockId: string,
    rowIndex: number,
    colIndex: number,
  ) {
    setLinkPromptOpen(false);
    setHasSelection(false);
    setActiveTarget({ kind: "table-cell", blockId, rowIndex, colIndex });
  }

  function closeInlineEdit() {
    setLinkPromptOpen(false);
    setHasSelection(false);
    setActiveTarget(null);
  }

  function handleContainerBlur(event: React.FocusEvent<HTMLDivElement>) {
    const nextFocused = event.relatedTarget as Node | null;
    if (nextFocused && activeContainerRef.current?.contains(nextFocused)) {
      return;
    }
    closeInlineEdit();
  }

  function handleApplyFormatToActive(
    currentValue: string,
    onCommit: (nextValue: string) => void,
    kind: InlineFormatKind,
    linkUrl?: string,
  ) {
    const el = activeEditorRef.current;
    const start = el?.selectionStart ?? 0;
    const end = el?.selectionEnd ?? currentValue.length;
    const result = applyInlineMarkdownFormat(
      currentValue,
      start,
      end,
      kind,
      linkUrl,
    );
    onCommit(result.text);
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
    currentValue: string,
    onCommit: (nextValue: string) => void,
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
        handleApplyFormatToActive(currentValue, onCommit, "bold");
        return;
      }
      if (lower === "i") {
        event.preventDefault();
        handleApplyFormatToActive(currentValue, onCommit, "italic");
        return;
      }
      if (lower === "e") {
        event.preventDefault();
        handleApplyFormatToActive(currentValue, onCommit, "code");
        return;
      }
      if (lower === "k") {
        event.preventDefault();
        setLinkPromptOpen(true);
      }
    }
  }

  const visibleBlocks = blocks.filter((block) => block.kind !== "blank");

  if (visibleBlocks.length === 0) {
    const editingEmpty =
      activeTarget?.kind === "block" && activeTarget.blockId === "empty-root";
    return (
      <div
        aria-label={t(m.previewCanvasAria)}
        className="min-h-[240px]"
        data-testid="md-preview-body"
      >
        {editingEmpty ? (
          <div onBlur={handleContainerBlur} ref={activeContainerRef}>
            {hasSelection || linkPromptOpen ? (
              <MarkdownInlineFormatToolbar
                linkPromptOpen={linkPromptOpen}
                onApplyFormat={(kind, url) =>
                  handleApplyFormatToActive(
                    body,
                    (next) => onChangeBody(next),
                    kind,
                    url,
                  )
                }
                onLinkPromptOpenChange={setLinkPromptOpen}
              />
            ) : null}
            <AutoSizeInlineTextarea
              ariaLabel={t(m.editBlockAria)}
              className="w-full resize-none rounded-md bg-muted/30 px-2 py-1.5 text-[15px] leading-[1.6] text-app-ink placeholder:text-app-placeholder focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              onChange={(next) => onChangeBody(next, "block:empty-root")}
              onKeyDown={(event) =>
                handleInlineShortcuts(
                  event,
                  body,
                  (next) => onChangeBody(next),
                  false,
                )
              }
              onSelectionChange={setHasSelection}
              placeholder={t(m.emptyDocumentPlaceholder)}
              textareaRef={activeEditorRef}
              value={body}
            />
          </div>
        ) : (
          <button
            className="block w-full rounded-md px-1 py-2 text-left text-[15px] text-app-placeholder transition-colors hover:bg-muted/35 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            data-testid="md-preview-empty-trigger"
            onClick={() => startBlockEdit("empty-root")}
            type="button"
          >
            {t(m.emptyDocumentPlaceholder)}
          </button>
        )}
      </div>
    );
  }

  return (
    <div
      aria-label={t(m.previewCanvasAria)}
      className="space-y-3 text-[15px] leading-[1.6] text-app-ink"
      data-testid="md-preview-body"
    >
      {visibleBlocks.map((block) => (
        <MarkdownBlockView
          activeContainerRef={activeContainerRef}
          activeEditorRef={activeEditorRef}
          activeTarget={activeTarget}
          assetBaseUrl={assetBaseUrl}
          block={block}
          body={body}
          hasSelection={hasSelection}
          key={block.id}
          linkPromptOpen={linkPromptOpen}
          onApplyFormat={handleApplyFormatToActive}
          onChangeBody={onChangeBody}
          onContainerBlur={handleContainerBlur}
          onInlineShortcuts={handleInlineShortcuts}
          onLinkPromptOpenChange={setLinkPromptOpen}
          onSelectionChange={setHasSelection}
          onStartBlockEdit={startBlockEdit}
          onStartListItemEdit={startListItemEdit}
          onStartTableCellEdit={startTableCellEdit}
        />
      ))}
    </div>
  );
}

function MarkdownBlockView({
  activeContainerRef,
  activeEditorRef,
  activeTarget,
  assetBaseUrl,
  block,
  body,
  hasSelection,
  linkPromptOpen,
  onApplyFormat,
  onChangeBody,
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
  readonly activeTarget: ActiveEditTarget | null;
  readonly assetBaseUrl?: string;
  readonly block: MarkdownBlock;
  readonly body: string;
  readonly hasSelection: boolean;
  readonly linkPromptOpen: boolean;
  readonly onApplyFormat: (
    currentValue: string,
    onCommit: (nextValue: string) => void,
    kind: InlineFormatKind,
    linkUrl?: string,
  ) => void;
  readonly onChangeBody: (nextBody: string, coalesceKey?: string) => void;
  readonly onContainerBlur: (event: React.FocusEvent<HTMLDivElement>) => void;
  readonly onInlineShortcuts: (
    event: KeyboardEvent<HTMLTextAreaElement>,
    currentValue: string,
    onCommit: (nextValue: string) => void,
    singleLine: boolean,
  ) => void;
  readonly onLinkPromptOpenChange: (open: boolean) => void;
  readonly onSelectionChange: (selected: boolean) => void;
  readonly onStartBlockEdit: (blockId: string) => void;
  readonly onStartListItemEdit: (blockId: string, lineIndex: number) => void;
  readonly onStartTableCellEdit: (
    blockId: string,
    rowIndex: number,
    colIndex: number,
  ) => void;
}) {
  const t = useT();
  const isEditingThisBlock =
    activeTarget?.kind === "block" && activeTarget.blockId === block.id;

  switch (block.kind) {
    case "blank":
      return null;

    case "heading":
      return (
        <HeadingBlockView
          activeContainerRef={activeContainerRef}
          activeEditorRef={activeEditorRef}
          assetBaseUrl={assetBaseUrl}
          block={block}
          body={body}
          hasSelection={hasSelection}
          isEditing={isEditingThisBlock}
          linkPromptOpen={linkPromptOpen}
          onApplyFormat={onApplyFormat}
          onChangeBody={onChangeBody}
          onContainerBlur={onContainerBlur}
          onInlineShortcuts={onInlineShortcuts}
          onLinkPromptOpenChange={onLinkPromptOpenChange}
          onSelectionChange={onSelectionChange}
          onStartEdit={() => onStartBlockEdit(block.id)}
        />
      );

    case "paragraph":
      return (
        <ParagraphBlockView
          activeContainerRef={activeContainerRef}
          activeEditorRef={activeEditorRef}
          assetBaseUrl={assetBaseUrl}
          block={block}
          body={body}
          hasSelection={hasSelection}
          isEditing={isEditingThisBlock}
          linkPromptOpen={linkPromptOpen}
          onApplyFormat={onApplyFormat}
          onChangeBody={onChangeBody}
          onContainerBlur={onContainerBlur}
          onInlineShortcuts={onInlineShortcuts}
          onLinkPromptOpenChange={onLinkPromptOpenChange}
          onSelectionChange={onSelectionChange}
          onStartEdit={() => onStartBlockEdit(block.id)}
        />
      );

    case "list":
      return (
        <ListBlockView
          activeContainerRef={activeContainerRef}
          activeEditorRef={activeEditorRef}
          activeTarget={activeTarget}
          assetBaseUrl={assetBaseUrl}
          block={block}
          body={body}
          hasSelection={hasSelection}
          linkPromptOpen={linkPromptOpen}
          onApplyFormat={onApplyFormat}
          onChangeBody={onChangeBody}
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
          activeContainerRef={activeContainerRef}
          activeEditorRef={activeEditorRef}
          assetBaseUrl={assetBaseUrl}
          block={block}
          body={body}
          hasSelection={hasSelection}
          isEditing={isEditingThisBlock}
          linkPromptOpen={linkPromptOpen}
          onApplyFormat={onApplyFormat}
          onChangeBody={onChangeBody}
          onContainerBlur={onContainerBlur}
          onInlineShortcuts={onInlineShortcuts}
          onLinkPromptOpenChange={onLinkPromptOpenChange}
          onSelectionChange={onSelectionChange}
          onStartEdit={() => onStartBlockEdit(block.id)}
        />
      );

    case "callout":
      return (
        <CalloutBlockView
          activeContainerRef={activeContainerRef}
          activeEditorRef={activeEditorRef}
          assetBaseUrl={assetBaseUrl}
          block={block}
          body={body}
          isEditing={isEditingThisBlock}
          onChangeBody={onChangeBody}
          onContainerBlur={onContainerBlur}
          onInlineShortcuts={onInlineShortcuts}
          onSelectionChange={onSelectionChange}
          onStartEdit={() => onStartBlockEdit(block.id)}
        />
      );

    case "fenced-code":
      return (
        <FencedCodeBlockView
          activeContainerRef={activeContainerRef}
          activeEditorRef={activeEditorRef}
          block={block}
          body={body}
          isEditing={isEditingThisBlock}
          onChangeBody={onChangeBody}
          onContainerBlur={onContainerBlur}
          onInlineShortcuts={onInlineShortcuts}
          onSelectionChange={onSelectionChange}
          onStartEdit={() => onStartBlockEdit(block.id)}
        />
      );

    case "table":
      return (
        <TableBlockView
          activeContainerRef={activeContainerRef}
          activeEditorRef={activeEditorRef}
          activeTarget={activeTarget}
          assetBaseUrl={assetBaseUrl}
          block={block}
          body={body}
          hasSelection={hasSelection}
          linkPromptOpen={linkPromptOpen}
          onApplyFormat={onApplyFormat}
          onChangeBody={onChangeBody}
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
  activeContainerRef,
  activeEditorRef,
  assetBaseUrl,
  block,
  body,
  hasSelection,
  isEditing,
  linkPromptOpen,
  onApplyFormat,
  onChangeBody,
  onContainerBlur,
  onInlineShortcuts,
  onLinkPromptOpenChange,
  onSelectionChange,
  onStartEdit,
}: {
  readonly activeContainerRef: React.RefObject<HTMLDivElement | null>;
  readonly activeEditorRef: React.RefObject<HTMLTextAreaElement | null>;
  readonly assetBaseUrl?: string;
  readonly block: MarkdownHeadingBlock;
  readonly body: string;
  readonly hasSelection: boolean;
  readonly isEditing: boolean;
  readonly linkPromptOpen: boolean;
  readonly onApplyFormat: (
    currentValue: string,
    onCommit: (nextValue: string) => void,
    kind: InlineFormatKind,
    linkUrl?: string,
  ) => void;
  readonly onChangeBody: (nextBody: string, coalesceKey?: string) => void;
  readonly onContainerBlur: (event: React.FocusEvent<HTMLDivElement>) => void;
  readonly onInlineShortcuts: (
    event: KeyboardEvent<HTMLTextAreaElement>,
    currentValue: string,
    onCommit: (nextValue: string) => void,
    singleLine: boolean,
  ) => void;
  readonly onLinkPromptOpenChange: (open: boolean) => void;
  readonly onSelectionChange: (selected: boolean) => void;
  readonly onStartEdit: () => void;
}) {
  const t = useT();
  const typoClass = headingClassName(block.level);
  const commit = (nextText: string, coalesce?: string) =>
    onChangeBody(updateHeadingBlockText(body, block, nextText), coalesce);

  if (isEditing) {
    return (
      <div
        className="rounded-md bg-muted/30 px-1.5 py-0.5 ring-1 ring-border"
        onBlur={onContainerBlur}
        ref={activeContainerRef}
      >
        {hasSelection || linkPromptOpen ? (
          <MarkdownInlineFormatToolbar
            linkPromptOpen={linkPromptOpen}
            onApplyFormat={(kind, url) =>
              onApplyFormat(block.text, (next) => commit(next), kind, url)
            }
            onLinkPromptOpenChange={onLinkPromptOpenChange}
          />
        ) : null}
        <AutoSizeInlineTextarea
          ariaLabel={t(m.editBlockAria)}
          className={`w-full resize-none bg-transparent text-app-ink focus-visible:outline-none ${typoClass} !mt-0 !mb-0`}
          onChange={(next) => commit(next, `heading:${block.id}`)}
          onKeyDown={(event) =>
            onInlineShortcuts(event, block.text, (next) => commit(next), true)
          }
          onSelectionChange={onSelectionChange}
          textareaRef={activeEditorRef}
          value={block.text}
        />
      </div>
    );
  }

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
  activeContainerRef,
  activeEditorRef,
  assetBaseUrl,
  block,
  body,
  hasSelection,
  isEditing,
  linkPromptOpen,
  onApplyFormat,
  onChangeBody,
  onContainerBlur,
  onInlineShortcuts,
  onLinkPromptOpenChange,
  onSelectionChange,
  onStartEdit,
}: {
  readonly activeContainerRef: React.RefObject<HTMLDivElement | null>;
  readonly activeEditorRef: React.RefObject<HTMLTextAreaElement | null>;
  readonly assetBaseUrl?: string;
  readonly block: MarkdownParagraphBlock;
  readonly body: string;
  readonly hasSelection: boolean;
  readonly isEditing: boolean;
  readonly linkPromptOpen: boolean;
  readonly onApplyFormat: (
    currentValue: string,
    onCommit: (nextValue: string) => void,
    kind: InlineFormatKind,
    linkUrl?: string,
  ) => void;
  readonly onChangeBody: (nextBody: string, coalesceKey?: string) => void;
  readonly onContainerBlur: (event: React.FocusEvent<HTMLDivElement>) => void;
  readonly onInlineShortcuts: (
    event: KeyboardEvent<HTMLTextAreaElement>,
    currentValue: string,
    onCommit: (nextValue: string) => void,
    singleLine: boolean,
  ) => void;
  readonly onLinkPromptOpenChange: (open: boolean) => void;
  readonly onSelectionChange: (selected: boolean) => void;
  readonly onStartEdit: () => void;
}) {
  const t = useT();
  const commit = (nextText: string, coalesce?: string) =>
    onChangeBody(
      replaceBodyLineRange(
        body,
        block.startLine,
        block.endLine,
        nextText.split(/\r?\n/u),
      ),
      coalesce,
    );

  if (isEditing) {
    return (
      <div
        className="rounded-md bg-muted/30 px-2 py-1.5 ring-1 ring-border"
        onBlur={onContainerBlur}
        ref={activeContainerRef}
      >
        {hasSelection || linkPromptOpen ? (
          <MarkdownInlineFormatToolbar
            linkPromptOpen={linkPromptOpen}
            onApplyFormat={(kind, url) =>
              onApplyFormat(block.text, (next) => commit(next), kind, url)
            }
            onLinkPromptOpenChange={onLinkPromptOpenChange}
          />
        ) : null}
        <AutoSizeInlineTextarea
          ariaLabel={t(m.editBlockAria)}
          className="w-full resize-none bg-transparent text-[15px] leading-[1.6] text-app-ink focus-visible:outline-none"
          onChange={(next) => commit(next, `para:${block.id}`)}
          onKeyDown={(event) =>
            onInlineShortcuts(event, block.text, (next) => commit(next), false)
          }
          onSelectionChange={onSelectionChange}
          textareaRef={activeEditorRef}
          value={block.text}
        />
      </div>
    );
  }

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
  activeTarget,
  assetBaseUrl,
  block,
  body,
  hasSelection,
  linkPromptOpen,
  onApplyFormat,
  onChangeBody,
  onContainerBlur,
  onInlineShortcuts,
  onLinkPromptOpenChange,
  onSelectionChange,
  onStartListItemEdit,
}: {
  readonly activeContainerRef: React.RefObject<HTMLDivElement | null>;
  readonly activeEditorRef: React.RefObject<HTMLTextAreaElement | null>;
  readonly activeTarget: ActiveEditTarget | null;
  readonly assetBaseUrl?: string;
  readonly block: MarkdownListBlock;
  readonly body: string;
  readonly hasSelection: boolean;
  readonly linkPromptOpen: boolean;
  readonly onApplyFormat: (
    currentValue: string,
    onCommit: (nextValue: string) => void,
    kind: InlineFormatKind,
    linkUrl?: string,
  ) => void;
  readonly onChangeBody: (nextBody: string, coalesceKey?: string) => void;
  readonly onContainerBlur: (event: React.FocusEvent<HTMLDivElement>) => void;
  readonly onInlineShortcuts: (
    event: KeyboardEvent<HTMLTextAreaElement>,
    currentValue: string,
    onCommit: (nextValue: string) => void,
    singleLine: boolean,
  ) => void;
  readonly onLinkPromptOpenChange: (open: boolean) => void;
  readonly onSelectionChange: (selected: boolean) => void;
  readonly onStartListItemEdit: (blockId: string, lineIndex: number) => void;
}) {
  const t = useT();
  return (
    <ul className="space-y-1.5" data-testid="md-preview-block-list">
      {block.items.map((item) => {
        const indentSpaces = item.indent.replaceAll("\t", "  ").length;
        const indentLevel = Math.min(4, Math.floor(indentSpaces / 2));
        const isEditingItem =
          activeTarget?.kind === "list-item" &&
          activeTarget.blockId === block.id &&
          activeTarget.lineIndex === item.lineIndex;
        const commitItem = (nextText: string, coalesce?: string) =>
          onChangeBody(
            updateListItemTextAtLine(body, item.lineIndex, nextText),
            coalesce,
          );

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
                  onChangeBody(toggleTaskCheckboxAtLine(body, item.lineIndex))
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
                      onApplyFormat={(kind, url) =>
                        onApplyFormat(
                          item.text,
                          (next) => commitItem(next),
                          kind,
                          url,
                        )
                      }
                      onLinkPromptOpenChange={onLinkPromptOpenChange}
                    />
                  ) : null}
                  <AutoSizeInlineTextarea
                    ariaLabel={t(m.editBlockAria)}
                    className="w-full resize-none bg-transparent text-[15px] leading-[1.6] text-app-ink focus-visible:outline-none"
                    onChange={(next) =>
                      commitItem(next, `list:${item.lineIndex}`)
                    }
                    onKeyDown={(event) =>
                      onInlineShortcuts(
                        event,
                        item.text,
                        (next) => commitItem(next),
                        true,
                      )
                    }
                    onSelectionChange={onSelectionChange}
                    textareaRef={activeEditorRef}
                    value={item.text}
                  />
                </div>
              ) : (
                <div
                  className={`cursor-text rounded-md px-1 -mx-1 [overflow-wrap:anywhere] transition-colors hover:bg-muted/35 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring ${
                    item.taskChecked ? "text-muted-foreground line-through" : ""
                  }`}
                  onClick={() => onStartListItemEdit(block.id, item.lineIndex)}
                  onKeyDown={(event) => {
                    if (event.key === "Enter" || event.key === " ") {
                      event.preventDefault();
                      onStartListItemEdit(block.id, item.lineIndex);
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
  activeContainerRef,
  activeEditorRef,
  assetBaseUrl,
  block,
  body,
  hasSelection,
  isEditing,
  linkPromptOpen,
  onApplyFormat,
  onChangeBody,
  onContainerBlur,
  onInlineShortcuts,
  onLinkPromptOpenChange,
  onSelectionChange,
  onStartEdit,
}: {
  readonly activeContainerRef: React.RefObject<HTMLDivElement | null>;
  readonly activeEditorRef: React.RefObject<HTMLTextAreaElement | null>;
  readonly assetBaseUrl?: string;
  readonly block: MarkdownBlockquoteBlock;
  readonly body: string;
  readonly hasSelection: boolean;
  readonly isEditing: boolean;
  readonly linkPromptOpen: boolean;
  readonly onApplyFormat: (
    currentValue: string,
    onCommit: (nextValue: string) => void,
    kind: InlineFormatKind,
    linkUrl?: string,
  ) => void;
  readonly onChangeBody: (nextBody: string, coalesceKey?: string) => void;
  readonly onContainerBlur: (event: React.FocusEvent<HTMLDivElement>) => void;
  readonly onInlineShortcuts: (
    event: KeyboardEvent<HTMLTextAreaElement>,
    currentValue: string,
    onCommit: (nextValue: string) => void,
    singleLine: boolean,
  ) => void;
  readonly onLinkPromptOpenChange: (open: boolean) => void;
  readonly onSelectionChange: (selected: boolean) => void;
  readonly onStartEdit: () => void;
}) {
  const t = useT();
  const commit = (nextText: string, coalesce?: string) =>
    onChangeBody(updateBlockquoteBlockText(body, block, nextText), coalesce);

  if (isEditing) {
    return (
      <div
        className="border-l-2 border-border-hover bg-muted/30 py-1.5 pl-3.5 pr-2"
        onBlur={onContainerBlur}
        ref={activeContainerRef}
      >
        {hasSelection || linkPromptOpen ? (
          <MarkdownInlineFormatToolbar
            linkPromptOpen={linkPromptOpen}
            onApplyFormat={(kind, url) =>
              onApplyFormat(block.text, (next) => commit(next), kind, url)
            }
            onLinkPromptOpenChange={onLinkPromptOpenChange}
          />
        ) : null}
        <AutoSizeInlineTextarea
          ariaLabel={t(m.editBlockAria)}
          className="w-full resize-none bg-transparent text-[15px] leading-[1.6] text-muted-foreground focus-visible:outline-none"
          onChange={(next) => commit(next, `quote:${block.id}`)}
          onKeyDown={(event) =>
            onInlineShortcuts(event, block.text, (next) => commit(next), false)
          }
          onSelectionChange={onSelectionChange}
          textareaRef={activeEditorRef}
          value={block.text}
        />
      </div>
    );
  }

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
  activeContainerRef,
  activeEditorRef,
  assetBaseUrl,
  block,
  body,
  isEditing,
  onChangeBody,
  onContainerBlur,
  onInlineShortcuts,
  onSelectionChange,
  onStartEdit,
}: {
  readonly activeContainerRef: React.RefObject<HTMLDivElement | null>;
  readonly activeEditorRef: React.RefObject<HTMLTextAreaElement | null>;
  readonly assetBaseUrl?: string;
  readonly block: MarkdownCalloutBlock;
  readonly body: string;
  readonly isEditing: boolean;
  readonly onChangeBody: (nextBody: string, coalesceKey?: string) => void;
  readonly onContainerBlur: (event: React.FocusEvent<HTMLDivElement>) => void;
  readonly onInlineShortcuts: (
    event: KeyboardEvent<HTMLTextAreaElement>,
    currentValue: string,
    onCommit: (nextValue: string) => void,
    singleLine: boolean,
  ) => void;
  readonly onSelectionChange: (selected: boolean) => void;
  readonly onStartEdit: () => void;
}) {
  const t = useT();
  const isWarning = ["warning", "caution", "danger", "attention"].includes(
    block.calloutType,
  );
  const rawJoined = block.rawLines.join("\n");

  if (isEditing) {
    return (
      <div
        className="rounded-lg border border-border bg-muted/35 p-3"
        onBlur={onContainerBlur}
        ref={activeContainerRef}
      >
        <AutoSizeInlineTextarea
          ariaLabel={t(m.editBlockAria)}
          className="w-full resize-none bg-transparent font-mono text-xs leading-5 text-app-ink focus-visible:outline-none"
          onChange={(next) =>
            onChangeBody(
              replaceBodyLineRange(
                body,
                block.startLine,
                block.endLine,
                next.split(/\r?\n/u),
              ),
              `callout:${block.id}`,
            )
          }
          onKeyDown={(event) =>
            onInlineShortcuts(
              event,
              rawJoined,
              (next) =>
                onChangeBody(
                  replaceBodyLineRange(
                    body,
                    block.startLine,
                    block.endLine,
                    next.split(/\r?\n/u),
                  ),
                ),
              false,
            )
          }
          onSelectionChange={onSelectionChange}
          textareaRef={activeEditorRef}
          value={rawJoined}
        />
      </div>
    );
  }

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
  activeContainerRef,
  activeEditorRef,
  block,
  body,
  isEditing,
  onChangeBody,
  onContainerBlur,
  onInlineShortcuts,
  onSelectionChange,
  onStartEdit,
}: {
  readonly activeContainerRef: React.RefObject<HTMLDivElement | null>;
  readonly activeEditorRef: React.RefObject<HTMLTextAreaElement | null>;
  readonly block: MarkdownFencedCodeBlock;
  readonly body: string;
  readonly isEditing: boolean;
  readonly onChangeBody: (nextBody: string, coalesceKey?: string) => void;
  readonly onContainerBlur: (event: React.FocusEvent<HTMLDivElement>) => void;
  readonly onInlineShortcuts: (
    event: KeyboardEvent<HTMLTextAreaElement>,
    currentValue: string,
    onCommit: (nextValue: string) => void,
    singleLine: boolean,
  ) => void;
  readonly onSelectionChange: (selected: boolean) => void;
  readonly onStartEdit: () => void;
}) {
  const t = useT();
  const commit = (nextCode: string, coalesce?: string) =>
    onChangeBody(updateFencedCodeBlock(body, block, nextCode), coalesce);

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
      {isEditing ? (
        <div className="p-3" onBlur={onContainerBlur} ref={activeContainerRef}>
          <AutoSizeInlineTextarea
            ariaLabel={t(m.editBlockAria)}
            className="w-full resize-none bg-transparent font-mono text-[13px] leading-5 text-app-ink focus-visible:outline-none"
            onChange={(next) => commit(next, `code:${block.id}`)}
            onKeyDown={(event) => {
              if (event.key === "Tab") {
                event.preventDefault();
                const el = event.currentTarget;
                const s = el.selectionStart;
                const e = el.selectionEnd;
                const next = `${block.code.slice(0, s)}  ${block.code.slice(e)}`;
                commit(next);
                requestAnimationFrame(() => {
                  el.setSelectionRange(s + 2, s + 2);
                });
                return;
              }
              onInlineShortcuts(
                event,
                block.code,
                (next) => commit(next),
                false,
              );
            }}
            onSelectionChange={onSelectionChange}
            textareaRef={activeEditorRef}
            value={block.code}
          />
        </div>
      ) : (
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
      )}
    </div>
  );
}

function TableBlockView({
  activeContainerRef,
  activeEditorRef,
  activeTarget,
  assetBaseUrl,
  block,
  body,
  hasSelection,
  linkPromptOpen,
  onApplyFormat,
  onChangeBody,
  onContainerBlur,
  onInlineShortcuts,
  onLinkPromptOpenChange,
  onSelectionChange,
  onStartCellEdit,
}: {
  readonly activeContainerRef: React.RefObject<HTMLDivElement | null>;
  readonly activeEditorRef: React.RefObject<HTMLTextAreaElement | null>;
  readonly activeTarget: ActiveEditTarget | null;
  readonly assetBaseUrl?: string;
  readonly block: MarkdownTableBlock;
  readonly body: string;
  readonly hasSelection: boolean;
  readonly linkPromptOpen: boolean;
  readonly onApplyFormat: (
    currentValue: string,
    onCommit: (nextValue: string) => void,
    kind: InlineFormatKind,
    linkUrl?: string,
  ) => void;
  readonly onChangeBody: (nextBody: string, coalesceKey?: string) => void;
  readonly onContainerBlur: (event: React.FocusEvent<HTMLDivElement>) => void;
  readonly onInlineShortcuts: (
    event: KeyboardEvent<HTMLTextAreaElement>,
    currentValue: string,
    onCommit: (nextValue: string) => void,
    singleLine: boolean,
  ) => void;
  readonly onLinkPromptOpenChange: (open: boolean) => void;
  readonly onSelectionChange: (selected: boolean) => void;
  readonly onStartCellEdit: (
    blockId: string,
    rowIndex: number,
    colIndex: number,
  ) => void;
}) {
  const t = useT();
  const activeCell =
    activeTarget?.kind === "table-cell" && activeTarget.blockId === block.id
      ? activeTarget
      : null;

  function renderCellContent(rowIndex: number, colIndex: number, text: string) {
    const isEditingCell =
      activeCell?.rowIndex === rowIndex && activeCell?.colIndex === colIndex;
    const commitCell = (nextText: string, coalesce?: string) =>
      onChangeBody(
        updateMarkdownTableCell(body, block, rowIndex, colIndex, nextText),
        coalesce,
      );

    if (isEditingCell) {
      return (
        <div
          className="min-w-[88px]"
          onBlur={onContainerBlur}
          ref={activeContainerRef}
        >
          {hasSelection || linkPromptOpen ? (
            <MarkdownInlineFormatToolbar
              linkPromptOpen={linkPromptOpen}
              onApplyFormat={(kind, url) =>
                onApplyFormat(text, (next) => commitCell(next), kind, url)
              }
              onLinkPromptOpenChange={onLinkPromptOpenChange}
            />
          ) : null}
          <AutoSizeInlineTextarea
            ariaLabel={t(m.editCellAria)}
            className="w-full resize-none rounded bg-card px-1.5 py-0.5 text-xs leading-5 text-app-ink ring-1 ring-ring focus-visible:outline-none"
            onChange={(next) =>
              commitCell(next, `cell:${block.id}:${rowIndex}:${colIndex}`)
            }
            onKeyDown={(event) =>
              onInlineShortcuts(event, text, (next) => commitCell(next), true)
            }
            onSelectionChange={onSelectionChange}
            textareaRef={activeEditorRef}
            value={text}
          />
        </div>
      );
    }

    return (
      <div
        className="cursor-text rounded px-1 -mx-1 py-0.5 transition-colors hover:bg-muted/50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
        data-testid={`md-table-cell-${rowIndex}-${colIndex}`}
        onClick={() => onStartCellEdit(block.id, rowIndex, colIndex)}
        onKeyDown={(event) => {
          if (event.key === "Enter" || event.key === " ") {
            event.preventDefault();
            onStartCellEdit(block.id, rowIndex, colIndex);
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
  const tokens = useMemo(() => parseInlineTokens(text), [text]);
  return <>{renderInlineTokens(tokens, assetBaseUrl)}</>;
}

function renderInlineTokens(
  tokens: readonly InlineToken[],
  assetBaseUrl: string | undefined,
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
            {renderInlineTokens(token.children, assetBaseUrl)}
          </strong>
        );
      case "italic":
        return (
          <em className="italic" key={idx}>
            {renderInlineTokens(token.children, assetBaseUrl)}
          </em>
        );
      case "strike":
        return (
          <del className="text-muted-foreground line-through" key={idx}>
            {renderInlineTokens(token.children, assetBaseUrl)}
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
