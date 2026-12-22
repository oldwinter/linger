import {
  Cancel01Icon,
  CodeIcon,
  Link01Icon,
  TextBoldIcon,
  TextItalicIcon,
  TextStrikethroughIcon,
  Tick02Icon,
} from "@hugeicons/core-free-icons";
import { useEffect, useRef, useState } from "react";

import { Icon } from "@/components/ui/icon";
import { useT } from "@/i18n/use-translation";

import {
  isAllowedInsertLinkUrl,
  type InlineFormatKind,
} from "./markdown-block-codec";
import { markdownPreviewEditorMessages as m } from "./markdown-preview-editor-lingerx.messages";

interface MarkdownInlineFormatToolbarProps {
  readonly linkPromptOpen: boolean;
  readonly onApplyFormat: (kind: InlineFormatKind, linkUrl?: string) => void;
  readonly onLinkPromptOpenChange: (open: boolean) => void;
}

/**
 * Compact Town-style floating formatting bar rendered above an active text
 * selection inside the inline preview editor. Uses `onMouseDown` prevention so
 * toolbar clicks keep the active text selection intact, and validates link
 * URLs against a strict protocol allowlist before writing Markdown.
 */
export function MarkdownInlineFormatToolbar({
  linkPromptOpen,
  onApplyFormat,
  onLinkPromptOpenChange,
}: MarkdownInlineFormatToolbarProps) {
  const t = useT();
  const [urlDraft, setUrlDraft] = useState("https://");
  const [urlError, setUrlError] = useState<string | null>(null);
  const urlInputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (!linkPromptOpen) {
      setUrlError(null);
      return;
    }
    setUrlDraft("https://");
    setUrlError(null);
    const frame = requestAnimationFrame(() => {
      urlInputRef.current?.focus();
      urlInputRef.current?.select();
    });
    return () => cancelAnimationFrame(frame);
  }, [linkPromptOpen]);

  function submitLink() {
    const trimmed = urlDraft.trim();
    if (!trimmed) {
      setUrlError(null);
      onLinkPromptOpenChange(false);
      return;
    }
    if (!isAllowedInsertLinkUrl(trimmed)) {
      setUrlError(t(m.invalidLinkUrlError));
      return;
    }
    setUrlError(null);
    onApplyFormat("link", trimmed);
    onLinkPromptOpenChange(false);
  }

  return (
    <div
      aria-label={t(m.formatToolbarAria)}
      className="mb-1.5 inline-flex max-w-full flex-col gap-1 rounded-lg border border-border bg-popover p-1 text-foreground shadow-md"
      data-testid="md-inline-format-toolbar"
      role="toolbar"
    >
      {linkPromptOpen ? (
        <div className="flex max-w-full flex-col gap-1 px-1">
          <div className="flex max-w-full items-center gap-1">
            <input
              aria-invalid={urlError !== null || undefined}
              aria-label={t(m.formatLink)}
              className="h-7 w-44 max-w-full rounded-md border border-input bg-card px-2 text-xs text-foreground placeholder:text-app-placeholder focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring sm:w-56"
              data-local-text-input="true"
              data-testid="md-format-link-input"
              onChange={(event) => {
                setUrlDraft(event.target.value);
                if (urlError) setUrlError(null);
              }}
              onKeyDown={(event) => {
                if (event.nativeEvent.isComposing || event.keyCode === 229) {
                  return;
                }
                if (event.key === "Enter") {
                  event.preventDefault();
                  event.stopPropagation();
                  submitLink();
                } else if (event.key === "Escape") {
                  event.preventDefault();
                  event.stopPropagation();
                  setUrlError(null);
                  onLinkPromptOpenChange(false);
                }
              }}
              placeholder={t(m.linkUrlPlaceholder)}
              ref={urlInputRef}
              type="url"
              value={urlDraft}
            />
            <button
              aria-label={t(m.applyLink)}
              className="inline-flex h-7 items-center gap-1 rounded-md bg-primary px-2 text-xs font-medium text-primary-foreground transition-colors hover:bg-primary/90 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              data-testid="md-format-link-apply"
              onClick={submitLink}
              type="button"
            >
              <Icon icon={Tick02Icon} size={13} />
              <span>{t(m.applyLink)}</span>
            </button>
            <button
              aria-label={t(m.cancel)}
              className="inline-flex size-7 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-accent hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              onClick={() => {
                setUrlError(null);
                onLinkPromptOpenChange(false);
              }}
              type="button"
            >
              <Icon icon={Cancel01Icon} size={13} />
            </button>
          </div>
          {urlError ? (
            <p
              className="text-[11px] text-app-danger"
              data-testid="md-format-link-error"
              role="alert"
            >
              {urlError}
            </p>
          ) : null}
        </div>
      ) : (
        <div className="inline-flex max-w-full flex-wrap items-center gap-0.5">
          <FormatToolbarButton
            icon={TextBoldIcon}
            label={t(m.formatBold)}
            onClick={() => onApplyFormat("bold")}
            shortcut="B"
            testId="md-format-bold"
          />
          <FormatToolbarButton
            icon={TextItalicIcon}
            label={t(m.formatItalic)}
            onClick={() => onApplyFormat("italic")}
            shortcut="I"
            testId="md-format-italic"
          />
          <FormatToolbarButton
            icon={CodeIcon}
            label={t(m.formatCode)}
            onClick={() => onApplyFormat("code")}
            shortcut="E"
            testId="md-format-code"
          />
          <FormatToolbarButton
            icon={TextStrikethroughIcon}
            label={t(m.formatStrike)}
            onClick={() => onApplyFormat("strike")}
            testId="md-format-strike"
          />
          <span aria-hidden="true" className="mx-0.5 h-4 w-px bg-border" />
          <FormatToolbarButton
            icon={Link01Icon}
            label={t(m.formatLink)}
            onClick={() => onLinkPromptOpenChange(true)}
            shortcut="K"
            testId="md-format-link"
          />
        </div>
      )}
    </div>
  );
}

function FormatToolbarButton({
  icon,
  label,
  onClick,
  shortcut,
  testId,
}: {
  readonly icon: typeof TextBoldIcon;
  readonly label: string;
  readonly onClick: () => void;
  readonly shortcut?: string;
  readonly testId: string;
}) {
  const isMac =
    typeof navigator !== "undefined" &&
    /mac/iu.test(navigator.platform || navigator.userAgent);
  const title = shortcut
    ? `${label} (${isMac ? "\u2318" : "Ctrl+"}${shortcut})`
    : label;

  return (
    <button
      aria-label={label}
      className="inline-flex h-7 items-center gap-1 rounded-md px-2 text-xs font-medium text-muted-foreground transition-colors hover:bg-accent hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
      data-testid={testId}
      onClick={onClick}
      onMouseDown={(event) => {
        // Keep active text selection inside the inline input intact.
        event.preventDefault();
      }}
      title={title}
      type="button"
    >
      <Icon icon={icon} size={14} />
      <span className="hidden sm:inline">{label}</span>
    </button>
  );
}
