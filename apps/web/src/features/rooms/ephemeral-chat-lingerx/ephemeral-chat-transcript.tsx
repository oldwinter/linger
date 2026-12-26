import {
  ArrowDown02Icon,
  Copy01Icon,
  Shield01Icon,
  Tick02Icon,
} from "@hugeicons/core-free-icons";
import {
  memo,
  type ReactNode,
  type RefObject,
  useEffect,
  useRef,
  useState,
} from "react";
import Markdown from "react-markdown";
import remarkGfm from "remark-gfm";

import { Icon } from "@/components/ui/icon";
import { useT } from "@/i18n/use-translation";
import { writeClipboardText } from "@/lib/clipboard";

import type { TemporaryMessage } from "./ephemeral-chat-client";
import type { TemporaryTurn } from "./ephemeral-chat-helpers";
import { temporaryChatMessages as m } from "./ephemeral-chat-lingerx.messages";

const COPY_FEEDBACK_MS = 1500;

function AssistantCopyButton({ content }: { content: string }) {
  const t = useT();
  const [copyState, setCopyState] = useState<"copied" | "failed" | "idle">(
    "idle",
  );
  const timerRef = useRef<number | null>(null);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (timerRef.current !== null) {
        window.clearTimeout(timerRef.current);
        timerRef.current = null;
      }
    };
  }, []);

  function handleCopy() {
    if (timerRef.current !== null) {
      window.clearTimeout(timerRef.current);
      timerRef.current = null;
    }
    // Call synchronously inside onClick to preserve Safari/WebKit user activation.
    void writeClipboardText(content).then(
      () => {
        if (!mountedRef.current) {
          return;
        }
        setCopyState("copied");
        timerRef.current = window.setTimeout(() => {
          timerRef.current = null;
          if (mountedRef.current) {
            setCopyState("idle");
          }
        }, COPY_FEEDBACK_MS);
      },
      () => {
        if (!mountedRef.current) {
          return;
        }
        setCopyState("failed");
      },
    );
  }

  const copied = copyState === "copied";
  const failed = copyState === "failed";

  return (
    <div className="mt-1.5 flex items-center gap-2">
      <button
        aria-label={t(copied ? m.copiedReply : m.copyReply)}
        className="inline-flex items-center gap-1 rounded-md px-2 py-1 text-xs font-medium text-app-muted transition-colors duration-150 hover:bg-app-surface-soft hover:text-app-ink focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none motion-reduce:transition-none"
        data-copied={copied ? "true" : undefined}
        data-testid="temporary-chat-copy-button"
        onClick={handleCopy}
        type="button"
      >
        <Icon icon={copied ? Tick02Icon : Copy01Icon} size={13} />
        <span>{t(copied ? m.copied : m.copy)}</span>
      </button>
      {failed ? (
        <span className="text-xs text-app-danger" role="alert">
          {t(m.copyFailed)}
        </span>
      ) : null}
    </div>
  );
}

const MARKDOWN_COMPONENTS = {
  table: ({ children }: { children?: ReactNode }) => (
    <div className="overflow-x-auto">
      <table className="w-full text-left text-sm [&_td]:border [&_td]:border-app-border [&_td]:p-2 [&_th]:border [&_th]:border-app-border [&_th]:bg-app-surface-soft [&_th]:p-2">
        {children}
      </table>
    </div>
  ),
};

const Message = memo(function Message({
  content,
  senderRole,
  streaming = false,
}: {
  content: string;
  senderRole: TemporaryMessage["role"];
  streaming?: boolean;
}) {
  if (senderRole === "user")
    return (
      <p className="ml-auto w-fit max-w-[88%] rounded-2xl bg-app-action px-4 py-2.5 text-[15px] whitespace-pre-wrap text-app-action-foreground [overflow-wrap:anywhere]">
        {content}
      </p>
    );
  // Do not load remote images, embeds, link previews, or interactive Room content.
  return (
    <div className="min-w-0">
      <div className="message-markdown min-w-0 overflow-x-auto [overflow-wrap:anywhere]">
        <Markdown
          remarkPlugins={[remarkGfm]}
          skipHtml
          disallowedElements={["img", "a", "input"]}
          unwrapDisallowed
          components={MARKDOWN_COMPONENTS}
        >
          {content}
        </Markdown>
      </div>
      {!streaming && content.length > 0 ? (
        <AssistantCopyButton content={content} />
      ) : null}
    </div>
  );
});

export interface EphemeralChatTranscriptProps {
  readonly busy: boolean;
  readonly canShowScrollToBottom: boolean;
  readonly cleared: boolean;
  readonly locked: boolean;
  readonly messages: readonly TemporaryTurn[];
  readonly onScroll: () => void;
  readonly onScrollToBottom: () => void;
  readonly onUserScrollInteract: () => void;
  readonly pending: string | null;
  readonly transcriptRef: RefObject<HTMLDivElement | null>;
}

/**
 * Scrollable Temporary Chat transcript with per-message assistant copy and a
 * restrained Scroll-to-bottom control when the reader pauses auto-follow.
 */
export function EphemeralChatTranscript({
  busy,
  canShowScrollToBottom,
  cleared,
  locked,
  messages,
  onScroll,
  onScrollToBottom,
  onUserScrollInteract,
  pending,
  transcriptRef,
}: EphemeralChatTranscriptProps) {
  const t = useT();

  return (
    <div className="relative flex min-h-0 flex-1 flex-col">
      <div
        className="min-h-0 flex-1 overflow-y-auto"
        data-testid="temporary-chat-transcript"
        onPointerDown={onUserScrollInteract}
        onScroll={onScroll}
        onTouchStart={onUserScrollInteract}
        onWheel={onUserScrollInteract}
        ref={transcriptRef}
      >
        <div className="mx-auto flex min-h-full w-full max-w-3xl flex-col gap-5 px-4 py-6">
          {locked ? (
            messages.map((message) => (
              <Message
                key={message.id}
                senderRole={message.role}
                content={message.content}
              />
            ))
          ) : (
            <div className="m-auto max-w-sm text-center">
              <div className="mx-auto mb-4 grid size-14 place-items-center rounded-2xl border border-app-border bg-app-surface-soft">
                <Icon icon={Shield01Icon} size={26} />
              </div>
              <h2
                role="status"
                className="text-xl font-semibold tracking-tight"
              >
                {t(cleared ? m.cleared : m.empty)}
              </h2>
              <p className="mt-2 text-sm leading-6 text-app-muted">
                {t(m.hint)}
              </p>
            </div>
          )}
          {busy ? (
            pending ? (
              <Message senderRole="assistant" content={pending} streaming />
            ) : (
              <p className="text-sm text-app-muted" role="status">
                {t(m.thinking)}
              </p>
            )
          ) : null}
        </div>
      </div>
      {canShowScrollToBottom ? (
        <button
          aria-label={t(m.scrollToBottom)}
          className="absolute bottom-3 left-1/2 z-10 inline-flex -translate-x-1/2 items-center gap-1.5 rounded-full border border-app-border bg-app-surface px-3 py-1.5 text-xs font-medium text-app-ink shadow-md transition-colors duration-150 hover:bg-app-surface-soft focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none motion-reduce:transition-none"
          data-testid="temporary-chat-scroll-to-bottom"
          onClick={onScrollToBottom}
          type="button"
        >
          <Icon icon={ArrowDown02Icon} size={14} />
          <span>{t(m.scrollToBottom)}</span>
        </button>
      ) : null}
    </div>
  );
}
