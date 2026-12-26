import { ArrowUp02Icon, StopIcon } from "@hugeicons/core-free-icons";
import {
  type KeyboardEvent,
  type RefObject,
  useEffect,
  useLayoutEffect,
  useRef,
} from "react";

import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { Select, SelectItem } from "@/components/ui/select";
import { useT } from "@/i18n/use-translation";

import {
  formatSendShortcutCompactKey,
  resolveComposerEnterAction,
  sendShortcutAriaKeyShortcuts,
  useSendShortcutMode,
} from "../chat/composer-writing-ux-lingerx/send-shortcut-preference";
import { isMacComposerPlatform } from "../chat/use-composer-queue-modifier";
import type { TemporaryModel } from "./ephemeral-chat-client";
import {
  COMPOSER_MAX_HEIGHT_PX,
  isComposerImeKeyDown,
  syncComposerTextareaHeight,
} from "./ephemeral-chat-helpers";
import { temporaryChatMessages as m } from "./ephemeral-chat-lingerx.messages";

export interface EphemeralChatComposerProps {
  readonly busy: boolean;
  readonly canSend: boolean;
  readonly draft: string;
  readonly error: "failed" | "limit" | undefined;
  readonly inputRef: RefObject<HTMLTextAreaElement | null>;
  readonly locked: boolean;
  readonly model: TemporaryModel | undefined;
  readonly models: TemporaryModel[] | undefined;
  readonly onDraftChange: (value: string) => void;
  readonly onSelectModel: (id: string) => void;
  readonly onSend: () => void;
  readonly onStop: () => void;
  readonly stoppedNotice: boolean;
}

const TEXTAREA_MAX_HEIGHT_STYLE = { maxHeight: COMPOSER_MAX_HEIGHT_PX };

/**
 * In-memory composer for Temporary Chat: aligns with the global Enter /
 * Cmd+Enter preference, protects CJK IME commits, auto-grows up to 180px, and
 * swaps the primary action into a Stop Generation button while streaming.
 */
export function EphemeralChatComposer({
  busy,
  canSend,
  draft,
  error,
  inputRef,
  locked,
  model,
  models,
  onDraftChange,
  onSelectModel,
  onSend,
  onStop,
  stoppedNotice,
}: EphemeralChatComposerProps) {
  const t = useT();
  const sendShortcutMode = useSendShortcutMode();
  const sendShortcutLabel = formatSendShortcutCompactKey(
    sendShortcutMode,
    isMacComposerPlatform(),
  );
  const isComposingRef = useRef(false);

  useLayoutEffect(() => {
    syncComposerTextareaHeight(inputRef.current);
  }, [draft, inputRef]);

  useEffect(() => {
    const textarea = inputRef.current;
    if (!textarea || typeof ResizeObserver === "undefined") {
      return;
    }
    let observedWidth: number | undefined;
    const observer = new ResizeObserver(([entry]) => {
      if (!entry || entry.contentRect.width === observedWidth) {
        return;
      }
      observedWidth = entry.contentRect.width;
      syncComposerTextareaHeight(textarea);
    });
    observer.observe(textarea);
    return () => observer.disconnect();
  }, [inputRef]);

  function handleKeyDown(event: KeyboardEvent<HTMLTextAreaElement>) {
    if (isComposingRef.current || isComposerImeKeyDown(event)) {
      return;
    }
    const action = resolveComposerEnterAction(event, sendShortcutMode, false);
    if (action === "send") {
      event.preventDefault();
      onSend();
    }
  }

  return (
    <div className="mx-auto w-full max-w-3xl shrink-0 px-4 pt-2 pb-5">
      {error ? (
        <p role="alert" className="mb-2 text-sm text-app-danger">
          {t(m[error])}
        </p>
      ) : stoppedNotice ? (
        <p
          className="mb-2 text-xs text-app-muted"
          data-testid="temporary-chat-stopped-status"
          role="status"
        >
          {t(m.stopped)}
        </p>
      ) : null}
      <div className="rounded-2xl border border-app-border bg-card p-3 shadow-sm focus-within:border-app-border-strong">
        <textarea
          ref={inputRef}
          className="block min-h-[44px] w-full resize-none bg-transparent px-1 py-1 text-[15px] leading-6 outline-none placeholder:text-app-placeholder"
          style={TEXTAREA_MAX_HEIGHT_STYLE}
          autoComplete="off"
          autoCorrect="off"
          spellCheck={false}
          aria-label={t(m.placeholder)}
          placeholder={t(m.placeholder)}
          rows={1}
          value={draft}
          readOnly={busy}
          onChange={(event) => onDraftChange(event.target.value)}
          onCompositionStart={() => {
            isComposingRef.current = true;
          }}
          onCompositionEnd={() => {
            isComposingRef.current = false;
          }}
          onKeyDown={handleKeyDown}
        />
        <div className="mt-2 flex items-center justify-between gap-3">
          <Select
            aria-label={t(m.model)}
            value={model?.id ?? ""}
            disabled={locked || !model}
            onValueChange={onSelectModel}
            className="min-w-0 max-w-[75%] text-xs"
          >
            {models?.map((option) => (
              <SelectItem key={option.id} value={option.id}>
                {t(option.local ? m.localModel : m.cloudModel, {
                  name: option.label,
                })}
              </SelectItem>
            ))}
          </Select>
          <div className="flex shrink-0 items-center gap-2">
            {!busy ? (
              <span
                aria-hidden="true"
                className="hidden font-mono text-[11px] text-app-muted select-none sm:inline"
              >
                {sendShortcutLabel}
              </span>
            ) : null}
            {busy ? (
              <Button
                aria-label={t(m.stop)}
                data-testid="temporary-chat-stop-button"
                data-voice-risk="never"
                onClick={onStop}
                size="icon"
                title={t(m.stop)}
                tone="secondary"
              >
                <Icon icon={StopIcon} size={16} />
              </Button>
            ) : (
              <Button
                aria-keyshortcuts={sendShortcutAriaKeyShortcuts(
                  sendShortcutMode,
                )}
                aria-label={t(m.send)}
                data-testid="temporary-chat-send-button"
                data-voice-risk="never"
                disabled={!canSend}
                onClick={onSend}
                size="icon"
                title={t(m.sendHint, { shortcut: sendShortcutLabel })}
                tone="primary"
              >
                <Icon icon={ArrowUp02Icon} size={18} />
              </Button>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
