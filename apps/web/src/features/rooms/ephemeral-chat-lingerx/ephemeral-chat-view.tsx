import { Delete02Icon, Shield01Icon } from "@hugeicons/core-free-icons";
import {
  useEffect,
  useLayoutEffect,
  useReducer,
  useRef,
  useState,
} from "react";
import { flushSync } from "react-dom";
import { Link, useParams } from "react-router";

import { usePowerSavingMode } from "@/app/power-saving";
import { Button, buttonClassName } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { useAirgap } from "@/features/airgap/airgap-context";
import { isLocalClient } from "@/features/teamhub/network-observation";
import { TeamHubError } from "@/features/teamhub/teamhub-error";
import { useTeamHubRuntime } from "@/features/teamhub/teamhub-runtime";
import { useT } from "@/i18n/use-translation";
import { hasOpenModalDialog } from "@/lib/modal-presence";
import { useThrottledStreamingValue } from "@/lib/use-throttled-streaming-value";

import "../chat/message-markdown.css";
import { ClearTemporaryChatDialog } from "./clear-temporary-chat-dialog";
import {
  loadTemporaryModels,
  streamTemporaryChat,
  type TemporaryModel,
} from "./ephemeral-chat-client";
import { EphemeralChatComposer } from "./ephemeral-chat-composer";
import {
  chatSessionReducer,
  initialChatSessionState,
  isAbortError,
  isTranscriptNearBottom,
  type TemporaryTurn,
  toWireMessages,
} from "./ephemeral-chat-helpers";
import { temporaryChatMessages as m } from "./ephemeral-chat-lingerx.messages";
import { EphemeralChatTranscript } from "./ephemeral-chat-transcript";

const PROGRAMMATIC_SCROLL_RESET_MS = 600;

interface ActiveStreamRequest {
  readonly controller: AbortController;
  readonly nextMessages: TemporaryTurn[];
  readonly priorMessages: TemporaryTurn[];
  readonly seq: number;
  readonly submittedDraft: string;
  finalized: boolean;
  partial: string;
  stopReason: "airgap" | "clear" | "user" | null;
}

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
  const powerSaving = usePowerSavingMode();
  const {
    client: { api },
  } = useTeamHubRuntime();
  const airgap = useAirgap();

  const [models, setModels] = useState<TemporaryModel[]>();
  const [reload, setReload] = useState(0);
  const [selected, setSelected] = useState("");
  const [sessionState, dispatch] = useReducer(
    chatSessionReducer,
    initialChatSessionState,
  );
  const [showScrollToBottom, setShowScrollToBottom] = useState(false);
  const [clearConfirmOpen, setClearConfirmOpen] = useState(false);

  const request = useRef<ActiveStreamRequest | null>(null);
  const requestSeq = useRef(0);
  const nextTurnId = useRef(0);
  const transcript = useRef<HTMLDivElement>(null);
  const input = useRef<HTMLTextAreaElement>(null);
  const clearButtonRef = useRef<HTMLButtonElement>(null);
  const isNearBottomRef = useRef(true);
  const programmaticScrollRef = useRef(false);
  const programmaticScrollTimerRef = useRef<number | null>(null);

  const { draft, error, messages, pending, stoppedNotice } = sessionState;
  const renderedPending = useThrottledStreamingValue(
    pending,
    powerSaving && pending !== null,
  );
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
  const hasSessionContent = locked || busy;
  const canSend = !!model && !blocked && !busy && !!draft.trim();
  const canShowScrollToBottom = showScrollToBottom && hasSessionContent;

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

  useLayoutEffect(
    () => () => {
      if (programmaticScrollTimerRef.current !== null) {
        window.clearTimeout(programmaticScrollTimerRef.current);
        programmaticScrollTimerRef.current = null;
      }
      const active = request.current;
      if (active) {
        active.stopReason = "clear";
        active.finalized = true;
        requestSeq.current += 1;
        request.current = null;
        active.controller.abort();
      }
    },
    [],
  );

  useEffect(() => {
    if (!blocked) {
      return;
    }
    const active = request.current;
    if (active) {
      active.stopReason = "airgap";
      active.controller.abort();
    }
  }, [blocked]);

  useLayoutEffect(() => {
    const el = transcript.current;
    if (el && isNearBottomRef.current) {
      el.scrollTop = el.scrollHeight;
    }
  }, [messages, renderedPending]);

  function clearProgrammaticScrollLock() {
    programmaticScrollRef.current = false;
    if (programmaticScrollTimerRef.current !== null) {
      window.clearTimeout(programmaticScrollTimerRef.current);
      programmaticScrollTimerRef.current = null;
    }
  }

  function handleTranscriptScroll() {
    const el = transcript.current;
    if (!el) {
      return;
    }
    const nearBottom = isTranscriptNearBottom(el);
    if (programmaticScrollRef.current) {
      if (nearBottom) {
        clearProgrammaticScrollLock();
        isNearBottomRef.current = true;
        setShowScrollToBottom(false);
      }
      return;
    }
    isNearBottomRef.current = nearBottom;
    setShowScrollToBottom((prev) =>
      prev === !nearBottom ? prev : !nearBottom,
    );
  }

  function scrollToBottom() {
    const el = transcript.current;
    isNearBottomRef.current = true;
    setShowScrollToBottom(false);
    if (!el) {
      return;
    }
    const reducedMotion =
      powerSaving ||
      (typeof window !== "undefined" &&
        typeof window.matchMedia === "function" &&
        window.matchMedia("(prefers-reduced-motion: reduce)").matches);
    if (!reducedMotion && typeof el.scrollTo === "function") {
      programmaticScrollRef.current = true;
      if (programmaticScrollTimerRef.current !== null) {
        window.clearTimeout(programmaticScrollTimerRef.current);
      }
      programmaticScrollTimerRef.current = window.setTimeout(() => {
        programmaticScrollTimerRef.current = null;
        programmaticScrollRef.current = false;
      }, PROGRAMMATIC_SCROLL_RESET_MS);
      el.scrollTo({ top: el.scrollHeight, behavior: "smooth" });
    } else {
      clearProgrammaticScrollLock();
      el.scrollTop = el.scrollHeight;
    }
  }

  function focusComposer() {
    // A confirmation may have opened while awaiting the stream.
    if (!hasOpenModalDialog()) input.current?.focus();
  }

  function finalizeStoppedRequest(active: ActiveStreamRequest) {
    if (active.finalized) {
      return;
    }
    active.finalized = true;
    requestSeq.current += 1;
    if (request.current === active) {
      request.current = null;
    }
    // A retry must start from complete user/assistant pairs.
    const hasReply = active.partial.trim().length > 0;
    dispatch({
      assistantTurn: hasReply
        ? {
            content: active.partial,
            id: ++nextTurnId.current,
            role: "assistant",
          }
        : null,
      draft: hasReply ? "" : active.submittedDraft,
      nextMessages: hasReply ? active.nextMessages : active.priorMessages,
      type: "stopStream",
    });
    focusComposer();
  }

  function stopGeneration() {
    const active = request.current;
    if (!active) {
      return;
    }
    active.stopReason = "user";
    finalizeStoppedRequest(active);
    active.controller.abort();
  }

  function handleConfirmClear() {
    const active = request.current;
    if (active) {
      active.stopReason = "clear";
      active.finalized = true;
      requestSeq.current += 1;
      request.current = null;
      active.controller.abort();
    }
    clearProgrammaticScrollLock();
    isNearBottomRef.current = true;
    setShowScrollToBottom(false);
    setClearConfirmOpen(false);
    onClear();
  }

  async function send() {
    if (!canSend || !model || request.current || clearConfirmOpen) return;
    const submittedDraft = draft;
    const next: TemporaryTurn[] = [
      ...messages,
      {
        content: submittedDraft.trim(),
        id: ++nextTurnId.current,
        role: "user",
      },
    ];
    const wireMessages = toWireMessages(next);
    const body = {
      local_only: model.local,
      messages: wireMessages,
      model: model.id,
    };
    const encoder = new TextEncoder();
    if (
      wireMessages.length > 63 ||
      wireMessages.some(
        (turn) => encoder.encode(turn.content).length > 65536,
      ) ||
      encoder.encode(JSON.stringify(body)).length > 256 * 1024
    ) {
      dispatch({ error: "limit", type: "setError" });
      return;
    }

    const seq = ++requestSeq.current;
    const active: ActiveStreamRequest = {
      controller: new AbortController(),
      finalized: false,
      nextMessages: next,
      partial: "",
      priorMessages: messages,
      seq,
      stopReason: null,
      submittedDraft,
    };
    request.current = active;
    clearProgrammaticScrollLock();
    isNearBottomRef.current = true;
    setShowScrollToBottom(false);
    dispatch({ nextMessages: next, type: "startStream" });

    try {
      const content = await streamTemporaryChat(
        api,
        tenantId,
        body,
        active.controller.signal,
        (delta) => {
          if (
            active.finalized ||
            active.controller.signal.aborted ||
            request.current !== active ||
            requestSeq.current !== seq
          ) {
            return;
          }
          active.partial += delta;
          dispatch({ partial: active.partial, type: "updatePending" });
        },
      );
      active.controller.signal.throwIfAborted();
      if (
        active.finalized ||
        request.current !== active ||
        requestSeq.current !== seq
      ) {
        return;
      }
      active.finalized = true;
      request.current = null;
      dispatch({
        assistantTurn: {
          content,
          id: ++nextTurnId.current,
          role: "assistant",
        },
        nextMessages: next,
        type: "finishStream",
      });
      focusComposer();
    } catch (caughtError) {
      if (active.finalized || active.stopReason === "clear") {
        return;
      }
      if (
        active.stopReason === "user" ||
        (isAbortError(caughtError) && active.stopReason !== "airgap")
      ) {
        finalizeStoppedRequest(active);
        return;
      }
      active.finalized = true;
      if (request.current === active) {
        request.current = null;
      }
      if (
        caughtError instanceof TeamHubError &&
        caughtError.code === "AIRGAP_BLOCKED"
      ) {
        void airgap.refresh();
      }
      dispatch({
        draft: submittedDraft,
        priorMessages: active.priorMessages,
        type: "failStream",
      });
      focusComposer();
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
        <button
          className={buttonClassName({ size: "compact", tone: "ghost" })}
          data-testid="temporary-chat-clear-button"
          data-voice-risk="never"
          disabled={!hasSessionContent}
          onClick={() => setClearConfirmOpen(true)}
          ref={clearButtonRef}
          type="button"
        >
          <Icon icon={Delete02Icon} size={15} />
          {t(m.clear)}
        </button>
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
      <EphemeralChatTranscript
        busy={busy}
        canShowScrollToBottom={canShowScrollToBottom}
        cleared={cleared}
        locked={locked}
        messages={messages}
        onScroll={handleTranscriptScroll}
        onScrollToBottom={scrollToBottom}
        onUserScrollInteract={clearProgrammaticScrollLock}
        pending={renderedPending}
        transcriptRef={transcript}
      />
      <EphemeralChatComposer
        busy={busy}
        canSend={canSend}
        draft={draft}
        error={error}
        inputRef={input}
        locked={locked}
        model={model}
        models={models}
        onDraftChange={(value) => dispatch({ draft: value, type: "setDraft" })}
        onSelectModel={setSelected}
        onSend={() => void send()}
        onStop={stopGeneration}
        stoppedNotice={stoppedNotice}
      />
      {clearConfirmOpen ? (
        <ClearTemporaryChatDialog
          onCancel={() => setClearConfirmOpen(false)}
          onConfirm={handleConfirmClear}
          returnFocusTo={hasSessionContent ? clearButtonRef : input}
        />
      ) : null}
    </section>
  );
}
