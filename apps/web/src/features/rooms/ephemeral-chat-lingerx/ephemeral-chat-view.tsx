import {
  ArrowUp02Icon,
  Delete02Icon,
  Shield01Icon,
} from "@hugeicons/core-free-icons";
import { memo, useEffect, useLayoutEffect, useRef, useState } from "react";
import { flushSync } from "react-dom";
import Markdown from "react-markdown";
import { Link, useParams } from "react-router";
import remarkGfm from "remark-gfm";

import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { Select, SelectItem } from "@/components/ui/select";
import { useAirgap } from "@/features/airgap/airgap-context";
import { isLocalClient } from "@/features/teamhub/network-observation";
import { TeamHubError } from "@/features/teamhub/teamhub-error";
import { useTeamHubRuntime } from "@/features/teamhub/teamhub-runtime";
import { useT } from "@/i18n/use-translation";
import "../chat/message-markdown.css";
import {
  loadTemporaryModels,
  streamTemporaryChat,
  type TemporaryMessage,
  type TemporaryModel,
} from "./ephemeral-chat-client";
import { temporaryChatMessages as m } from "./ephemeral-chat-lingerx.messages";

export function Component() {
  const { tenantId } = useParams();
  const [session, setSession] = useState(0);
  useEffect(() => {
    // A frozen back/forward-cache document must not restore the previous transcript.
    const discard = () => flushSync(() => setSession((n) => n + 1));
    window.addEventListener("pagehide", discard);
    return () => window.removeEventListener("pagehide", discard);
  }, []);
  return tenantId ? (
    <TemporaryChat
      key={tenantId + ":" + session}
      tenantId={tenantId}
      cleared={session > 0}
      onClear={() => setSession((n) => n + 1)}
    />
  ) : null;
}

const Message = memo(function Message({ turn }: { turn: TemporaryMessage }) {
  const { role, content } = turn;
  if (role === "user")
    return (
      <p className="ml-auto w-fit max-w-[88%] rounded-2xl bg-app-action px-4 py-2.5 text-[15px] whitespace-pre-wrap text-app-action-foreground [overflow-wrap:anywhere]">
        {content}
      </p>
    );
  // Do not load remote images, embeds, link previews, or interactive Room content.
  return (
    <div className="message-markdown min-w-0 overflow-x-auto [overflow-wrap:anywhere]">
      <Markdown
        remarkPlugins={[remarkGfm]}
        skipHtml
        disallowedElements={["img", "a", "input"]}
        unwrapDisallowed
        components={{
          table: ({ children }) => (
            <div className="overflow-x-auto">
              <table className="w-full text-left text-sm [&_td]:border [&_td]:border-app-border [&_td]:p-2 [&_th]:border [&_th]:border-app-border [&_th]:bg-app-surface-soft [&_th]:p-2">
                {children}
              </table>
            </div>
          ),
        }}
      >
        {content}
      </Markdown>
    </div>
  );
});

function TemporaryChat({
  tenantId,
  cleared,
  onClear,
}: {
  tenantId: string;
  cleared: boolean;
  onClear: () => void;
}) {
  const t = useT();
  const {
    client: { api },
  } = useTeamHubRuntime();
  const airgap = useAirgap();
  const [models, setModels] = useState<TemporaryModel[]>();
  const [reload, setReload] = useState(0);
  const [selected, setSelected] = useState("");
  const [messages, setMessages] = useState<TemporaryMessage[]>([]);
  const [draft, setDraft] = useState("");
  const [pending, setPending] = useState<string | null>(null);
  const [error, setError] = useState<"failed" | "limit">();
  const request = useRef<AbortController | null>(null);
  const transcript = useRef<HTMLDivElement>(null);
  const input = useRef<HTMLTextAreaElement>(null);
  const local = models?.find((option) => option.local);
  const model =
    models?.find((option) => option.id === selected) ?? local ?? models?.[0];
  const blocked = Boolean(
    model &&
    !model.local &&
    (airgap.enabled || airgap.orgPolicyLocked || airgap.busy),
  );
  const localNotice = isLocalClient(api) ? m.local : m.remoteLocal;
  const busy = pending !== null;
  const locked = messages.length > 0;
  const canSend = !!model && !blocked && !busy && !!draft.trim();

  useEffect(() => {
    const controller = new AbortController();
    void loadTemporaryModels(api, tenantId, controller.signal).then(
      (items) => {
        if (!controller.signal.aborted) setModels(items);
      },
      () => {
        if (!controller.signal.aborted) setModels([]);
      },
    );
    return () => controller.abort();
  }, [api, tenantId, reload]);
  useLayoutEffect(() => () => request.current?.abort(), []);
  useEffect(() => {
    if (blocked) request.current?.abort();
  }, [blocked]);
  useLayoutEffect(() => {
    const el = transcript.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [messages, pending]);

  async function send() {
    if (!canSend || !model || request.current) return;
    const next: TemporaryMessage[] = [
      ...messages,
      { role: "user", content: draft.trim() },
    ];
    const body = { messages: next, model: model.id, local_only: model.local };
    const encoder = new TextEncoder();
    if (
      next.length > 63 ||
      next.some((turn) => encoder.encode(turn.content).length > 65536) ||
      encoder.encode(JSON.stringify(body)).length > 256 * 1024
    ) {
      setError("limit");
      return;
    }
    const controller = new AbortController();
    request.current = controller;
    setError(undefined);
    setDraft("");
    setMessages(next);
    setPending("");
    try {
      const content = await streamTemporaryChat(
        api,
        tenantId,
        body,
        controller.signal,
        (delta) => {
          if (!controller.signal.aborted)
            setPending((previous) => (previous ?? "") + delta);
        },
      );
      controller.signal.throwIfAborted();
      setMessages([...next, { role: "assistant", content }]);
    } catch (error) {
      if (error instanceof TeamHubError && error.code === "AIRGAP_BLOCKED")
        void airgap.refresh();
      setMessages(messages);
      setDraft(draft);
      setError("failed");
    } finally {
      request.current = null;
      setPending(null);
      input.current?.focus();
    }
  }

  const setup = (
    <Link
      className="shrink-0 font-medium underline underline-offset-4"
      to={`/t/${encodeURIComponent(tenantId)}/settings/models`}
    >
      {t(m.setup)}
    </Link>
  );

  return (
    <section
      className="flex min-h-0 min-w-0 flex-1 flex-col text-app-ink"
      aria-label={t(m.title)}
      data-desktop-no-drag=""
    >
      <header className="flex shrink-0 items-center justify-between gap-2 border-b border-app-border px-4 py-3 md:px-6">
        <h1 className="flex items-center gap-2 text-sm font-semibold">
          <Icon icon={Shield01Icon} size={18} />
          {t(m.title)}
        </h1>
        <Button
          tone="ghost"
          size="compact"
          onClick={onClear}
          data-voice-risk="never"
        >
          <Icon icon={Delete02Icon} size={15} />
          {t(m.clear)}
        </Button>
      </header>
      <div className="mx-auto flex w-full max-w-3xl flex-wrap items-center gap-x-3 gap-y-1.5 px-4 pt-4 text-xs leading-5">
        {model ? (
          <>
            <p
              role="status"
              className={blocked ? "text-app-danger" : "text-app-muted"}
            >
              {t(blocked ? m.blocked : model.local ? localNotice : m.cloud)}
            </p>
            {!model.local && !locked ? (
              local ? (
                <Button
                  size="compact"
                  tone="secondary"
                  onClick={() => setSelected(local.id)}
                >
                  {t(m.switchLocal)}
                </Button>
              ) : (
                setup
              )
            ) : null}
            {locked && models && models.length > 1 ? (
              <p className="text-app-muted">{t(m.locked)}</p>
            ) : null}
          </>
        ) : models ? (
          <>
            <p role="alert">{t(m.unavailable)}</p>
            {setup}
            <Button
              size="compact"
              onClick={() => {
                setModels(undefined);
                setReload((n) => n + 1);
              }}
            >
              {t(m.retry)}
            </Button>
          </>
        ) : (
          <p role="status">{t(m.loading)}</p>
        )}
      </div>
      <div className="min-h-0 flex-1 overflow-y-auto" ref={transcript}>
        <div className="mx-auto flex min-h-full w-full max-w-3xl flex-col gap-5 px-4 py-6">
          {locked ? (
            messages.map((message, index) => (
              <Message key={index} turn={message} />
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
              <Message turn={{ role: "assistant", content: pending }} />
            ) : (
              <p className="text-sm text-app-muted" role="status">
                {t(m.thinking)}
              </p>
            )
          ) : null}
        </div>
      </div>
      <div className="mx-auto w-full max-w-3xl shrink-0 px-4 pb-5 pt-2">
        {error ? (
          <p role="alert" className="mb-2 text-sm text-app-danger">
            {t(m[error])}
          </p>
        ) : null}
        <div className="rounded-2xl border border-app-border bg-card p-3 shadow-sm focus-within:border-app-border-strong">
          <textarea
            ref={input}
            className="block w-full resize-none bg-transparent px-1 text-[15px] leading-6 outline-none placeholder:text-app-placeholder"
            autoComplete="off"
            autoCorrect="off"
            spellCheck={false}
            aria-label={t(m.placeholder)}
            placeholder={t(m.placeholder)}
            rows={2}
            value={draft}
            readOnly={busy}
            onChange={(event) => {
              setDraft(event.target.value);
              setError(undefined);
            }}
            onKeyDown={(event) => {
              if (
                event.key === "Enter" &&
                !event.shiftKey &&
                !event.nativeEvent.isComposing
              ) {
                event.preventDefault();
                void send();
              }
            }}
          />
          <div className="mt-2 flex items-center justify-between gap-3">
            <Select
              aria-label={t(m.model)}
              value={model?.id ?? ""}
              disabled={locked || !model}
              onValueChange={setSelected}
              className="max-w-[75%] text-xs"
            >
              {models?.map((option) => (
                <SelectItem key={option.id} value={option.id}>
                  {t(option.local ? m.localModel : m.cloudModel, {
                    name: option.label,
                  })}
                </SelectItem>
              ))}
            </Select>
            <Button
              size="icon"
              tone="primary"
              disabled={!canSend}
              data-voice-risk="never"
              onClick={() => void send()}
              aria-label={t(m.send)}
            >
              <Icon icon={ArrowUp02Icon} size={18} />
            </Button>
          </div>
        </div>
      </div>
    </section>
  );
}
