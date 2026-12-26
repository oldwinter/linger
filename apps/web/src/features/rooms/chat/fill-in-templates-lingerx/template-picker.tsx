import {
  ArrowLeft01Icon,
  CheckListIcon,
  Delete02Icon,
  FileCodeIcon,
  FileEditIcon,
  Folder01Icon,
  GitCompareIcon,
  MagicWand01Icon,
  Mail01Icon,
  PlusSignIcon,
} from "@hugeicons/core-free-icons";
import {
  type FormEvent,
  type KeyboardEvent,
  useLayoutEffect,
  useRef,
  useState,
} from "react";

import { Icon } from "@/components/ui/icon";
import { useT } from "@/i18n/use-translation";
import { isImeComposition } from "@/lib/ime";

import type { ComposerDraft } from "../use-composer-draft";
import {
  type CustomTemplateIconKey,
  MAX_CUSTOM_FILL_IN_TEMPLATES,
  removeCustomFillInTemplate,
  slugifyTemplateId,
  upsertCustomFillInTemplates,
  useCustomFillInTemplates,
  validateCustomFillInTemplate,
} from "./custom-templates-store";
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

const builtinTemplates = [
  { icon: Mail01Icon, title: m.email, text: m.emailText },
  { icon: CheckListIcon, title: m.checklist, text: m.checklistText },
  { icon: GitCompareIcon, title: m.compare, text: m.compareText },
];

function resolveCustomIcon(icon: CustomTemplateIconKey) {
  switch (icon) {
    case "mail":
      return Mail01Icon;
    case "checklist":
      return CheckListIcon;
    case "compare":
      return GitCompareIcon;
    case "spark":
      return MagicWand01Icon;
    case "code":
      return FileCodeIcon;
    case "folder":
      return Folder01Icon;
    case "doc":
    default:
      return FileEditIcon;
  }
}

/**
 * Inserts a fill-in template strictly into the composer draft and selects the
 * first bracketed `【slot】`. Never triggers message send.
 */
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

function CustomTemplateCreatorForm({
  onCancel,
  onSaved,
}: {
  readonly onCancel: () => void;
  readonly onSaved: () => void;
}) {
  const t = useT();
  const [draftTitle, setDraftTitle] = useState("");
  const [draftBody, setDraftBody] = useState("");
  const [formError, setFormError] = useState<string | null>(null);

  function handleSaveCustom(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const checked = validateCustomFillInTemplate({
      body: draftBody,
      icon: "doc",
      id: slugifyTemplateId(draftTitle),
      title: draftTitle,
    });
    if (!checked.ok) {
      setFormError(
        checked.reason === "invalid_title"
          ? t(m.addTitleError)
          : t(m.addSlotError),
      );
      return;
    }
    upsertCustomFillInTemplates([checked.template]);
    onSaved();
  }

  function handleFieldKeyDown(
    event: KeyboardEvent<HTMLInputElement | HTMLTextAreaElement>,
  ) {
    if (event.key === "Escape" && !isImeComposition(event)) {
      event.preventDefault();
      event.stopPropagation();
      onCancel();
    }
  }

  return (
    <form
      className="space-y-2 border-b border-border/60 bg-muted/25 p-2.5 text-xs"
      data-testid="template-picker-add-form"
      onSubmit={handleSaveCustom}
    >
      <input
        aria-label={t(m.addTitleAria)}
        className="w-full rounded-md border border-border bg-background px-2.5 py-1.5 text-xs text-app-ink placeholder:text-app-placeholder focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
        data-testid="template-picker-add-title"
        maxLength={80}
        onChange={(event) => {
          setDraftTitle(event.target.value);
          if (formError) setFormError(null);
        }}
        onKeyDown={handleFieldKeyDown}
        placeholder={t(m.addTitlePlaceholder)}
        type="text"
        value={draftTitle}
      />
      <textarea
        aria-label={t(m.addBodyAria)}
        className="min-h-16 w-full resize-none rounded-md border border-border bg-background px-2.5 py-1.5 text-xs text-app-ink placeholder:text-app-placeholder focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
        data-testid="template-picker-add-body"
        maxLength={4096}
        onChange={(event) => {
          setDraftBody(event.target.value);
          if (formError) setFormError(null);
        }}
        onKeyDown={handleFieldKeyDown}
        placeholder={t(m.addBodyPlaceholder)}
        rows={2}
        value={draftBody}
      />
      {formError ? (
        <p
          className="text-[11px] text-[var(--app-status-danger-text)]"
          role="alert"
        >
          {formError}
        </p>
      ) : null}
      <div className="flex items-center justify-end gap-1.5">
        <button
          className="rounded-md px-2.5 py-1 text-[11px] font-medium text-app-muted hover:bg-app-hover hover:text-app-ink"
          onClick={onCancel}
          type="button"
        >
          {t(m.addCancelAction)}
        </button>
        <button
          className="rounded-md bg-primary px-2.5 py-1 text-[11px] font-medium text-primary-foreground hover:bg-primary/90"
          data-testid="template-picker-add-save"
          type="submit"
        >
          {t(m.addSaveAction)}
        </button>
      </div>
    </form>
  );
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
  const customTemplates = useCustomFillInTemplates();
  const [creating, setCreating] = useState(false);

  useLayoutEffect(() => {
    if (creating) return;
    (
      list.current?.querySelector<HTMLButtonElement>(
        'button[data-template-row="true"]:enabled',
      ) ?? list.current?.parentElement?.querySelector("button")
    )?.focus();
  }, [creating]);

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
      if (creating) {
        setCreating(false);
        return;
      }
      back();
    }
    if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
    event.preventDefault();
    const buttons = list.current?.querySelectorAll<HTMLButtonElement>(
      'button[data-template-row="true"]:enabled',
    );
    if (!buttons?.length) return;
    const next =
      Array.from(buttons).indexOf(event.currentTarget) +
      (event.key === "ArrowUp" ? -1 : 1);
    buttons[(next + buttons.length) % buttons.length]?.focus();
  }

  const canAddMore = customTemplates.length < MAX_CUSTOM_FILL_IN_TEMPLATES;

  return (
    <div
      className="absolute bottom-[calc(100%+8px)] left-0 z-30 flex max-h-[min(26rem,calc(100dvh-7rem))] w-[min(28rem,100%,calc(100vw-1.5rem))] flex-col overflow-hidden border border-border/80 bg-popover shadow-md [border-radius:var(--app-panel-radius)]"
      data-composer-slash-menu="true"
      onBlur={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget))
          target.setOpen(false);
      }}
    >
      <div className="flex shrink-0 items-center justify-between gap-2 border-b border-border/60 px-2 py-1">
        <div className="flex min-w-0 items-center gap-2">
          <button
            aria-label={t(m.back)}
            className="grid size-8 shrink-0 place-items-center rounded-md text-app-muted hover:bg-app-hover focus-visible:ring-2 focus-visible:ring-ring [@media(pointer:coarse)]:size-11"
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
          <span className="truncate text-xs text-app-muted">{t(m.hint)}</span>
        </div>
        {canAddMore && !creating ? (
          <button
            className="inline-flex min-h-7 shrink-0 items-center gap-1 rounded-md px-2 py-1 text-[11px] font-medium text-app-muted hover:bg-app-hover hover:text-app-ink focus-visible:ring-2 focus-visible:ring-ring"
            data-testid="template-picker-add-toggle"
            onClick={() => setCreating(true)}
            onMouseDown={(event) => event.preventDefault()}
            type="button"
          >
            <Icon icon={PlusSignIcon} size={12} />
            <span>{t(m.addTemplateAction)}</span>
          </button>
        ) : null}
      </div>

      {creating ? (
        <CustomTemplateCreatorForm
          onCancel={() => setCreating(false)}
          onSaved={() => setCreating(false)}
        />
      ) : null}

      <div
        aria-label={t(m.templates)}
        className="workspace-scrollbar overflow-y-auto p-1.5"
        id={listId}
        ref={list}
        role="group"
      >
        {builtinTemplates.map(({ icon, title, text }, index) => {
          const body = t(text);
          return (
            <button
              aria-label={t(title)}
              aria-describedby={listId + "-preview-" + index}
              className="flex min-h-11 w-full items-center gap-2.5 rounded-md px-2.5 py-2 text-left text-app-ink hover:bg-app-hover focus:bg-app-selected focus:outline-none disabled:opacity-50"
              data-template-row="true"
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

        {customTemplates.length > 0 ? (
          <div className="mt-1 border-t border-border/60 pt-1">
            <p className="px-2.5 py-1 text-[10px] font-semibold uppercase tracking-wide text-app-muted">
              {t(m.customSectionLabel)}
            </p>
            {customTemplates.map((item, idx) => (
              <div
                className="flex items-center gap-1"
                data-testid={`custom-template-item-${item.id}`}
                key={item.id}
              >
                <button
                  aria-label={item.title}
                  aria-describedby={`${listId}-custom-preview-${idx}`}
                  className="flex min-h-11 min-w-0 flex-1 items-center gap-2.5 rounded-md px-2.5 py-2 text-left text-app-ink hover:bg-app-hover focus:bg-app-selected focus:outline-none disabled:opacity-50"
                  data-template-row="true"
                  disabled={item.body.length > target.remaining}
                  onClick={() => insertTemplate(target, item.body)}
                  onMouseDown={(event) => event.preventDefault()}
                  onKeyDown={handleKey}
                  type="button"
                >
                  <span className="grid size-7 shrink-0 place-items-center rounded-md bg-app-surface-soft">
                    <Icon icon={resolveCustomIcon(item.icon)} size={16} />
                  </span>
                  <span className="min-w-0 flex-1">
                    <span className="flex items-center gap-1.5">
                      <span className="truncate text-[13px] font-medium">
                        {item.title}
                      </span>
                      <span className="shrink-0 rounded-full bg-muted px-1.5 py-0.5 text-[10px] font-medium text-app-muted">
                        {item.sourcePackName ?? t(m.customBadge)}
                      </span>
                    </span>
                    <span
                      className="mt-0.5 block truncate text-xs text-app-muted"
                      id={`${listId}-custom-preview-${idx}`}
                    >
                      {item.body}
                    </span>
                  </span>
                </button>
                <button
                  aria-label={t(m.removeTemplateAria, { title: item.title })}
                  className="grid size-8 shrink-0 place-items-center rounded-md text-app-muted hover:bg-app-hover hover:text-[var(--app-status-danger-text)] focus-visible:ring-2 focus-visible:ring-ring"
                  data-testid={`custom-template-remove-${item.id}`}
                  data-voice-risk="never"
                  onClick={() => removeCustomFillInTemplate(item.id)}
                  onMouseDown={(event) => event.preventDefault()}
                  type="button"
                >
                  <Icon icon={Delete02Icon} size={14} />
                </button>
              </div>
            ))}
          </div>
        ) : null}
      </div>
    </div>
  );
}
