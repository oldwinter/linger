import {
  ArrowLeft01Icon,
  CheckListIcon,
  GitCompareIcon,
  Mail01Icon,
} from "@hugeicons/core-free-icons";
import { type KeyboardEvent, useLayoutEffect, useRef } from "react";

import { Icon } from "@/components/ui/icon";
import { useT } from "@/i18n/use-translation";
import { isImeComposition } from "@/lib/ime";
import type { ComposerDraft } from "../use-composer-draft";
import { templateMessages as m } from "./templates.messages";

export type TemplateTarget = Pick<
  ComposerDraft,
  "body" | "editBody" | "isComposing" | "textareaRef"
> & {
  query: { start: number; end: number; query: string };
  remaining: number;
  open: boolean;
  setOpen: (open: boolean) => void;
  close: () => void;
};

const templates = [
  { icon: Mail01Icon, title: m.email, text: m.emailText },
  { icon: CheckListIcon, title: m.checklist, text: m.checklistText },
  { icon: GitCompareIcon, title: m.compare, text: m.compareText },
];

function insertTemplate(target: TemplateTarget, text: string) {
  const { start, end, query } = target.query;
  const input = target.textareaRef.current;
  const slot = /\u3010[^\u3011]+\u3011/u.exec(text);
  if (!input || !slot || target.isComposing.current) return;
  if (
    input.disabled ||
    input.readOnly ||
    input.value !== target.body ||
    input.selectionStart !== end ||
    input.selectionEnd !== end ||
    input.value.slice(start, end) !== "/" + query
  ) {
    target.close();
    return;
  }

  input.focus();
  if (input.ownerDocument.activeElement !== input) return;
  input.setSelectionRange(start, end);
  // A native edit keeps the replacement in the browser's undo stack and
  // flows through the same input handler as typing.
  if (!input.ownerDocument.execCommand?.("insertText", false, text)) {
    input.setRangeText(text, start, end, "end");
    target.editBody(input.value, input.selectionEnd);
  }
  const first = start + slot.index;
  input.setSelectionRange(first, first + slot[0].length);
  target.close();
}

export function TemplatePicker({
  listId,
  target,
}: {
  listId: string;
  target: TemplateTarget;
}) {
  const t = useT();
  const list = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    (
      list.current?.querySelector<HTMLButtonElement>("button:enabled") ??
      list.current?.parentElement?.querySelector("button")
    )?.focus();
  }, []);

  function back() {
    target.setOpen(false);
    target.textareaRef.current?.focus();
  }

  function handleKey(event: KeyboardEvent<HTMLButtonElement>) {
    if (target.isComposing.current || isImeComposition(event)) {
      event.preventDefault();
      return;
    }
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      back();
    }
    if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
    event.preventDefault();
    const buttons =
      list.current?.querySelectorAll<HTMLButtonElement>("button:enabled");
    if (!buttons?.length) return;
    const next =
      Array.from(buttons).indexOf(event.currentTarget) +
      (event.key === "ArrowUp" ? -1 : 1);
    buttons[(next + buttons.length) % buttons.length]?.focus();
  }

  return (
    <div
      className="absolute bottom-[calc(100%+8px)] left-0 z-30 flex max-h-[min(22rem,calc(100dvh-7rem))] w-[min(28rem,100%,calc(100vw-1.5rem))] flex-col overflow-hidden border border-border/80 bg-popover shadow-md [border-radius:var(--app-panel-radius)]"
      data-composer-slash-menu="true"
      onBlur={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget))
          target.setOpen(false);
      }}
    >
      <div className="flex shrink-0 items-center gap-2 border-b border-border/60 px-2 py-1">
        <button
          aria-label={t(m.back)}
          className="grid size-8 place-items-center rounded-md text-app-muted hover:bg-app-hover focus-visible:ring-2 focus-visible:ring-ring [@media(pointer:coarse)]:size-11"
          onClick={back}
          onMouseDown={(event) => event.preventDefault()}
          onKeyDown={handleKey}
          type="button"
        >
          <Icon icon={ArrowLeft01Icon} size={16} />
        </button>
        <span className="shrink-0 text-xs font-medium text-app-ink">
          {t(m.templates)}
        </span>
        <span className="text-xs text-app-muted">{t(m.hint)}</span>
      </div>
      <div
        aria-label={t(m.templates)}
        className="workspace-scrollbar overflow-y-auto p-1.5"
        id={listId}
        ref={list}
        role="group"
      >
        {templates.map(({ icon, title, text }, index) => {
          const body = t(text);
          return (
            <button
              aria-label={t(title)}
              aria-describedby={listId + "-preview-" + index}
              className="flex min-h-11 w-full items-center gap-2.5 rounded-md px-2.5 py-2 text-left text-app-ink hover:bg-app-hover focus:bg-app-selected focus:outline-none disabled:opacity-50"
              disabled={body.length > target.remaining}
              key={title.id}
              onClick={() => insertTemplate(target, body)}
              onMouseDown={(event) => event.preventDefault()}
              onKeyDown={handleKey}
              type="button"
            >
              <span className="grid size-7 shrink-0 place-items-center rounded-md bg-app-surface-soft">
                <Icon icon={icon} size={16} />
              </span>
              <span className="min-w-0">
                <span className="block text-[13px] font-medium">
                  {t(title)}
                </span>
                <span
                  className="mt-0.5 block text-xs text-app-muted"
                  id={listId + "-preview-" + index}
                >
                  {body}
                </span>
              </span>
            </button>
          );
        })}
      </div>
    </div>
  );
}
