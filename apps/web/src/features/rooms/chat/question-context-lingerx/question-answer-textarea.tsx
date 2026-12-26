import { useLayoutEffect, type RefObject } from "react";

import { questionFolderUxLingerxMessages as qm } from "@/i18n/question-folder-ux-lingerx.messages";
import { useT } from "@/i18n/use-translation";

import {
  formatSubmitShortcutLabel,
  isQuestionTextareaSubmitShortcut,
} from "./question-sticky-context";

/**
 * Multi-line custom-answer textarea for Question/Decision cards.
 * Plain `Enter` inserts a newline; macOS `⌘+Enter` and Win/Linux `Ctrl+Enter`
 * submit (strictly guarded against IME composition).
 */
export function QuestionAnswerTextarea({
  ariaLabel,
  disabled,
  maxLength,
  onChange,
  onConfirm,
  placeholder,
  textareaRef,
  value,
}: {
  readonly ariaLabel: string;
  readonly disabled?: boolean;
  readonly maxLength: number;
  readonly onChange: (text: string) => void;
  readonly onConfirm: () => void;
  readonly placeholder: string;
  readonly textareaRef: RefObject<HTMLTextAreaElement | null>;
  readonly value: string;
}) {
  const t = useT();
  const shortcutLabel = formatSubmitShortcutLabel();

  useLayoutEffect(() => {
    const el = textareaRef.current;
    if (!el) return;
    el.style.height = "auto";
    const nextHeight = Math.max(60, Math.min(el.scrollHeight, 128));
    el.style.height = `${nextHeight}px`;
  }, [textareaRef, value]);

  return (
    <div className="flex min-w-0 flex-1 flex-col gap-1">
      <textarea
        aria-label={ariaLabel}
        className="w-full min-w-0 resize-none bg-transparent text-sm leading-5 text-app-ink outline-none placeholder:text-app-placeholder"
        data-testid="question-other-textarea"
        disabled={disabled}
        maxLength={maxLength}
        onChange={(event) => onChange(event.target.value)}
        onKeyDown={(event) => {
          if (disabled) return;
          if (!isQuestionTextareaSubmitShortcut(event)) return;
          event.preventDefault();
          onConfirm();
        }}
        placeholder={placeholder}
        ref={textareaRef}
        rows={3}
        style={{ maxHeight: "128px", minHeight: "60px" }}
        value={value}
      />
      <span
        className="text-2xs leading-4 text-app-muted select-none"
        data-testid="question-submit-shortcut-hint"
      >
        {t(qm.submitShortcutHint, { shortcut: shortcutLabel })}
      </span>
    </div>
  );
}
