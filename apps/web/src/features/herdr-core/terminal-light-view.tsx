import { useQuery } from "@tanstack/react-query";
import {
  Alert01Icon,
  ArrowDown01Icon,
  Attachment01Icon,
  Cancel01Icon,
  CheckmarkCircle02Icon,
  ClipboardCopyIcon,
  Delete02Icon,
  RefreshIcon,
  SentIcon,
  StopIcon,
  Tick02Icon,
} from "@hugeicons/core-free-icons";
import {
  memo,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type FormEvent,
  type KeyboardEvent,
} from "react";

import { ActionMenu } from "@/components/ui/action-menu";
import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { Select, SelectItem } from "@/components/ui/select";
import { Skeleton } from "@/components/ui/skeleton";
import { Spinner } from "@/components/ui/spinner";
import { commonMessages } from "@/i18n/common.messages";
import { useT } from "@/i18n/use-translation";
import { cn } from "@/lib/cn";

import {
  createOptimisticBubble,
  OPTIMISTIC_BUBBLE_EXPIRY_MS,
  reconcileOptimisticBubbles,
  useConversationEmptyGrace,
  type OptimisticSentBubble,
} from "./alma-ux-lingerx/conversation-stability";
import {
  FileQuoteTray,
  InteractiveSlashBridgeNotice,
  serializeFileQuotesWithDraft,
  type FileQuoteItem,
} from "./alma-ux-lingerx/file-quote-tray";
import { herdrCoreUxMessages as ux } from "./alma-ux-lingerx/herdr-core-ux.messages";
import { InteractivePromptCard } from "./alma-ux-lingerx/interactive-prompt-card";
import { PaneHealthBanner } from "./alma-ux-lingerx/pane-health-banner";
import { parsePrompt } from "./alma-ux-lingerx/prompt-parser";
import { detectInteractiveSlashCommand } from "./alma-ux-lingerx/session-health-helpers";
import { fileToBase64, HerdrCoreApiError, type HerdrCoreClient } from "./api";
import { useHerdrFullscreenPortal } from "./fullscreen-portal-context";
import { herdrCoreMessages as m } from "./herdr-core.messages";
import { TerminalConversation } from "./terminal-conversation";
import {
  reportsCodingAssistant,
  terminalDisplayName,
  terminalStatusWord,
} from "./tree";
import type { HerdrCoreConversation, HerdrCoreTerminal } from "./types";
import { useHerdrClipboard } from "./use-herdr-clipboard";

const QUICK_KEYS = [
  { label: "y", keys: ["y", "enter"] },
  { label: "n", keys: ["n", "enter"] },
  { label: "Enter", keys: ["enter"] },
  { label: "Esc", keys: ["esc"] },
  { label: "↑", keys: ["up"] },
  { label: "↓", keys: ["down"] },
  { label: "Ctrl+C", keys: ["ctrl+c"] },
] as const;

const SCROLL_PIN_THRESHOLD_PX = 28;
const MAX_READ_ERROR_BACKOFF_MS = 30_000;

function readErrorStatus(error: unknown): number | undefined {
  if (error instanceof HerdrCoreApiError) return error.status;
  if (
    error &&
    typeof error === "object" &&
    "status" in error &&
    typeof (error as { status?: unknown }).status === "number"
  ) {
    return (error as { status: number }).status;
  }
  return undefined;
}

function readRetryAfterMs(error: unknown): number | undefined {
  if (
    error &&
    typeof error === "object" &&
    "retryAfterSeconds" in error &&
    typeof (error as { retryAfterSeconds?: unknown }).retryAfterSeconds ===
      "number"
  ) {
    const seconds = (error as { retryAfterSeconds: number }).retryAfterSeconds;
    if (Number.isFinite(seconds) && seconds > 0) {
      return Math.min(seconds * 1_000, MAX_READ_ERROR_BACKOFF_MS);
    }
  }
  return undefined;
}

function getTranscriptSignature(
  conversation: HerdrCoreConversation | null,
  rawText: string | undefined,
): string | undefined {
  if (conversation) {
    const entries = Array.isArray(conversation.entries)
      ? conversation.entries
      : [];
    const parts = entries.map((entry, idx) => {
      if (!entry || typeof entry !== "object") return `null:${idx}`;
      const text = typeof entry.text === "string" ? entry.text : "";
      const result = typeof entry.result === "string" ? entry.result : "";
      return `${String(entry.id ?? idx)}:${String(entry.kind ?? "")}:${text.length}:${text.slice(-32)}:${result.length}:${result.slice(-32)}`;
    });
    return `conv:${String(conversation.agent ?? "")}:${parts.join("|")}`;
  }
  return rawText !== undefined ? `text:${rawText}` : undefined;
}

const EMPTY_STAGED_QUOTES: readonly FileQuoteItem[] = [];

interface TerminalLightViewProps {
  readonly client: HerdrCoreClient;
  readonly terminal: HerdrCoreTerminal;
  readonly canWrite: boolean;
  readonly onToggleWrite: (stayInConversation: boolean) => void;
  readonly onRefreshList: () => void;
  readonly draft?: string;
  readonly onDraftChange?: (value: string) => void;
  readonly stagedQuotes?: readonly FileQuoteItem[];
  readonly onRemoveQuote?: (id: string) => void;
  readonly onClearQuotes?: () => void;
  readonly onJumpToQuoteSource?: (item: FileQuoteItem) => void;
  readonly onSwitchToLiveTerminal?: () => void;
  readonly onReconnect?: () => void;
}

interface ActionFeedback {
  readonly tone: "success" | "warning" | "danger";
  readonly text: string;
}

export const TerminalLightView = memo(function TerminalLightView({
  client,
  terminal,
  onRefreshList,
  canWrite,
  onToggleWrite,
  draft,
  onDraftChange,
  stagedQuotes = EMPTY_STAGED_QUOTES,
  onRemoveQuote,
  onClearQuotes,
  onJumpToQuoteSource,
  onSwitchToLiveTerminal,
  onReconnect,
}: TerminalLightViewProps) {
  const t = useT();
  const { active: portalActive, portalContainer } = useHerdrFullscreenPortal();
  const [actionsMenuOpen, setActionsMenuOpen] = useState(false);
  useEffect(() => {
    if (!portalActive) setActionsMenuOpen(false);
  }, [portalActive]);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const rootRef = useRef<HTMLDivElement>(null);
  const transcriptRef = useRef<HTMLDivElement>(null);
  const isPinnedToBottomRef = useRef(true);
  const hasInitialScrollRef = useRef(false);
  const prevTranscriptSignatureRef = useRef<string | undefined>(undefined);
  const prevLayoutStateRef = useRef({ canWrite, isBlocked: false });
  const consecutiveReadErrorsRef = useRef(0);
  const promptDetailsRef = useRef<HTMLDetailsElement>(null);
  const replyRef = useRef<HTMLInputElement>(null);
  const [answered, setAnswered] = useState<string | null>(null);
  const feedbackTimerRef = useRef<number | null>(null);
  const busyActionRef = useRef<string | null>(null);

  const [lines, setLines] = useState(120);
  const [autoRefresh, setAutoRefresh] = useState(true);
  const [internalPrompt, setInternalPrompt] = useState("");
  const prompt = draft ?? internalPrompt;
  const setPrompt = (next: string | ((prev: string) => string)) => {
    const resolved = typeof next === "function" ? next(prompt) : next;
    if (onDraftChange) {
      onDraftChange(resolved);
    } else {
      setInternalPrompt(resolved);
    }
  };
  const [bypassTurnCheck, setBypassTurnCheck] = useState(false);
  const [busyAction, setBusyAction] = useState<string | null>(null);
  const [feedback, setFeedback] = useState<ActionFeedback | null>(null);
  const [landedPath, setLandedPath] = useState<string | null>(null);
  const pathCopy = useHerdrClipboard();
  const [confirmingKill, setConfirmingKill] = useState(false);
  const [showJumpToLatest, setShowJumpToLatest] = useState(false);
  const [optimisticBubbles, setOptimisticBubbles] = useState<
    readonly OptimisticSentBubble[]
  >([]);

  const isLive = terminal.state === "live";
  const statusWord = isLive ? terminalStatusWord(terminal) : null;
  const isBlocked = isLive && statusWord === "blocked";
  const isWorking = isLive && statusWord === "working";
  const sessionKey = `${terminal.address}:${terminal.created_ms ?? ""}`;
  const displayName = terminalDisplayName(terminal);
  const blockedIdentity = JSON.stringify([
    terminal.created_ms,
    terminal.turn,
    terminal.status_ms,
    terminal.status?.kind,
  ]);
  const alreadyAnswered = answered === blockedIdentity;
  // Suppress double submits, but let the user try again if the CLI stays
  // blocked (for example, Esc can dismiss just a submenu).
  useEffect(() => {
    if (answered === null) return;
    const timer = window.setTimeout(() => setAnswered(null), 1_500);
    return () => window.clearTimeout(timer);
  }, [answered]);
  const promptCheck = useRef<AbortSignal | null>(null);
  useLayoutEffect(() => {
    const controller = new AbortController();
    promptCheck.current = controller.signal;
    return () => controller.abort();
  }, [
    canWrite,
    client.computerId,
    client.transportMode,
    terminal.address,
    terminal.pid,
    isBlocked,
    blockedIdentity,
  ]);

  const assistant = reportsCodingAssistant(terminal);
  // Older relays omit the foreground hint. Keep discovery available for them.
  const conversationFor =
    terminal.address.includes("/") ||
    (!assistant &&
      (terminal.coding_assistant === false ||
        /^(?:bash|zsh|sh|fish|cmd|pwsh|powershell)(?:\.exe)?$/iu.test(
          terminal.foreground?.name ?? "",
        )))
      ? undefined
      : terminal.created_ms;
  const readQuery = useQuery({
    queryKey: [
      "herdr-core",
      "read",
      client.computerId,
      client.transportMode,
      terminal.address,
      terminal.created_ms,
      terminal.pid,
      conversationFor,
      lines,
    ],
    queryFn: async ({ signal }) => {
      try {
        const res = await client.readTerminal(
          terminal.address,
          lines,
          signal,
          conversationFor,
        );
        consecutiveReadErrorsRef.current = 0;
        return res;
      } catch (error) {
        if (!(error instanceof Error && error.name === "AbortError")) {
          consecutiveReadErrorsRef.current += 1;
        }
        throw error;
      }
    },
    refetchInterval: (query) => {
      if (!autoRefresh || !isLive) return false;
      if (query.state.status === "error") {
        const status = readErrorStatus(query.state.error);
        // Pause automatic polling on HTTP 429 rate limits and non-retryable
        // auth/not-found errors; manual Refresh / Retry still works immediately.
        if (
          status === 429 ||
          status === 401 ||
          status === 403 ||
          status === 404
        ) {
          return false;
        }
        const retryAfterMs = readRetryAfterMs(query.state.error);
        if (retryAfterMs !== undefined) return retryAfterMs;
        const step = Math.min(Math.max(consecutiveReadErrorsRef.current, 1), 4);
        return Math.min(MAX_READ_ERROR_BACKOFF_MS, 2_500 * 2 ** step);
      }
      // Codex resolution can spawn lsof. Space out background probes instead
      // of trusting a cached PID-to-file mapping after a session switch.
      return query.state.data?.conversation?.agent === "codex" && !isBlocked
        ? 5_000
        : 2_500;
    },
    retry: false,
  });

  useEffect(() => {
    consecutiveReadErrorsRef.current = 0;
  }, [
    client.computerId,
    client.transportMode,
    terminal.address,
    terminal.created_ms,
    terminal.pid,
    lines,
  ]);

  useEffect(() => {
    setOptimisticBubbles([]);
  }, [sessionKey]);

  useEffect(() => {
    return () => {
      if (feedbackTimerRef.current !== null) {
        window.clearTimeout(feedbackTimerRef.current);
      }
    };
  }, []);

  // Preserve scroll position during live refresh: auto-follow only when pinned
  // to the bottom, and never pull the user down while reading earlier output
  // or expanded tool cards.
  const incomingConversation =
    Array.isArray(readQuery.data?.conversation?.entries) &&
    readQuery.data.conversation.entries.length > 0
      ? readQuery.data.conversation
      : null;
  const hasExplicitPlainTranscript = Boolean(
    readQuery.data &&
    readQuery.data.conversation === undefined &&
    typeof readQuery.data.text === "string" &&
    readQuery.data.text.trim().length > 0,
  );
  const { conversation, isRetainingEmptyGrace } = useConversationEmptyGrace({
    sessionKey,
    incomingConversation,
    hasExplicitPlainTranscript,
    isTransientError: readQuery.isError,
  });
  const conversationEntries = conversation?.entries;

  useEffect(() => {
    if (!conversationEntries || conversationEntries.length === 0) return;
    setOptimisticBubbles((prev) => {
      if (prev.length === 0) return prev;
      const next = reconcileOptimisticBubbles(prev, conversationEntries);
      return next.length === prev.length ? prev : next;
    });
  }, [conversationEntries]);

  useEffect(() => {
    if (optimisticBubbles.length === 0) return;
    const earliest = optimisticBubbles[0]!.createdAtMs;
    const remaining = Math.max(
      0,
      OPTIMISTIC_BUBBLE_EXPIRY_MS - (Date.now() - earliest),
    );
    const timer = window.setTimeout(() => {
      setOptimisticBubbles((prev) =>
        reconcileOptimisticBubbles(prev, conversationEntries ?? []),
      );
    }, remaining + 25);
    return () => window.clearTimeout(timer);
  }, [conversationEntries, optimisticBubbles]);

  const parsedScreenPrompt = useMemo(
    () => (readQuery.data?.text ? parsePrompt(readQuery.data.text) : null),
    [readQuery.data?.text],
  );
  const hasStructuredPrompt = Boolean(parsedScreenPrompt && isLive);
  const hasConversation = Boolean(conversation);
  const assistantPrompt =
    isBlocked &&
    (conversation || assistant) &&
    (terminal.status?.kind === "question" ||
      terminal.status?.kind === "permission");
  const replyLocked = Boolean(
    (conversation || assistantPrompt) && isBlocked && alreadyAnswered,
  );
  const replyPlaceholder = conversation
    ? t(m.conversationReply)
    : isBlocked
      ? t(m.replyBlockedPlaceholder, { target: displayName })
      : t(m.promptPlaceholder, { target: displayName });
  const transcriptSignature = getTranscriptSignature(
    conversation,
    readQuery.data?.text,
  );
  useLayoutEffect(() => {
    const el = transcriptRef.current;
    if (!el || transcriptSignature === undefined) return;

    const contentChanged =
      prevTranscriptSignatureRef.current !== transcriptSignature;
    const layoutChanged =
      prevLayoutStateRef.current.canWrite !== canWrite ||
      prevLayoutStateRef.current.isBlocked !== isBlocked;
    prevTranscriptSignatureRef.current = transcriptSignature;
    prevLayoutStateRef.current = { canWrite, isBlocked };

    if (!contentChanged && !layoutChanged) return;

    if (!hasInitialScrollRef.current || isPinnedToBottomRef.current) {
      el.scrollTop = el.scrollHeight;
      hasInitialScrollRef.current = true;
      setShowJumpToLatest(false);
    } else if (contentChanged) {
      setShowJumpToLatest(true);
    }
  }, [transcriptSignature, canWrite, isBlocked]);

  function handleTranscriptScroll() {
    const el = transcriptRef.current;
    if (!el) return;
    const distanceFromBottom = el.scrollHeight - el.scrollTop - el.clientHeight;
    const pinned = distanceFromBottom <= SCROLL_PIN_THRESHOLD_PX;
    isPinnedToBottomRef.current = pinned;
    if (pinned) {
      setShowJumpToLatest(false);
    }
  }

  const hasTranscriptElement = !readQuery.isPending && !readQuery.isError;
  useEffect(() => {
    const el = transcriptRef.current;
    if (!el || !hasTranscriptElement) return;
    const syncPinned = () => {
      const container = transcriptRef.current;
      if (!container) return;
      const distanceFromBottom =
        container.scrollHeight - container.scrollTop - container.clientHeight;
      const pinned = distanceFromBottom <= SCROLL_PIN_THRESHOLD_PX;
      isPinnedToBottomRef.current = pinned;
      if (pinned) {
        setShowJumpToLatest(false);
      }
    };
    const handleSummaryClick = (event: MouseEvent) => {
      const target = event.target;
      if (target instanceof Element && target.closest("summary")) {
        queueMicrotask(syncPinned);
      }
    };
    el.addEventListener("toggle", syncPinned, true);
    el.addEventListener("click", handleSummaryClick);
    const contentChild = el.firstElementChild;
    let observer: ResizeObserver | undefined;
    if (typeof ResizeObserver === "function" && contentChild) {
      observer = new ResizeObserver(syncPinned);
      observer.observe(contentChild);
    }
    return () => {
      el.removeEventListener("toggle", syncPinned, true);
      el.removeEventListener("click", handleSummaryClick);
      observer?.disconnect();
    };
  }, [hasTranscriptElement, hasConversation]);

  function jumpToLatest() {
    const el = transcriptRef.current;
    if (!el) return;
    el.scrollTop = el.scrollHeight;
    isPinnedToBottomRef.current = true;
    setShowJumpToLatest(false);
  }

  function showTransientFeedback(next: ActionFeedback, autoClearMs?: number) {
    if (feedbackTimerRef.current !== null) {
      window.clearTimeout(feedbackTimerRef.current);
      feedbackTimerRef.current = null;
    }
    setFeedback(next);
    if (autoClearMs) {
      feedbackTimerRef.current = window.setTimeout(() => {
        setFeedback((curr) => (curr === next ? null : curr));
        feedbackTimerRef.current = null;
      }, autoClearMs);
    }
  }

  async function runAction(
    label: string,
    fn: () => Promise<void>,
    options?: { readonly successText?: string },
  ) {
    if (busyActionRef.current !== null || busyAction !== null) return;
    busyActionRef.current = label;
    setBusyAction(label);
    setFeedback(null);
    try {
      await fn();
      if (options?.successText) {
        showTransientFeedback(
          { tone: "success", text: options.successText },
          3_000,
        );
      }
      await readQuery.refetch();
      onRefreshList();
    } catch (error) {
      if (
        error instanceof HerdrCoreApiError &&
        (error.kind === "conflict" || error.kind === "blocked")
      ) {
        if (error.kind === "conflict") onRefreshList();
        showTransientFeedback({
          tone: "warning",
          text:
            error.kind === "conflict" ? t(m.staleTurnConflict) : error.message,
        });
      } else {
        showTransientFeedback({
          tone: "danger",
          text: error instanceof Error ? error.message : String(error),
        });
      }
    } finally {
      busyActionRef.current = null;
      setBusyAction(null);
    }
  }

  async function verifyPrompt() {
    if (!conversation && !assistantPrompt) return;
    // A second prompt can appear in the same turn. Recheck here even
    // when a mixed-version bridge may not understand the full guard.
    const signal = promptCheck.current;
    const stale = new HerdrCoreApiError({
      status: 409,
      kind: "conflict",
      message: t(m.staleTurnConflict),
    });
    if (!signal || signal.aborted) throw stale;
    let current: HerdrCoreTerminal | null | undefined;
    try {
      const response = await client.getTerminal(terminal.address, signal);
      current = response?.terminal;
    } catch (error) {
      if (
        signal.aborted ||
        (error instanceof Error && error.name === "AbortError")
      )
        throw stale;
      throw error;
    }
    if (
      signal.aborted ||
      !current ||
      typeof current !== "object" ||
      current.state !== "live" ||
      terminalStatusWord(current) !== "blocked" ||
      current.address !== terminal.address ||
      current.created_ms !== terminal.created_ms ||
      current.pid !== terminal.pid ||
      current.turn !== terminal.turn ||
      current.status_ms !== terminal.status_ms ||
      current.status?.kind !== terminal.status?.kind
    )
      throw stale;
    if (
      typeof terminal.status_ms !== "number" ||
      terminal.status_ms <= 0 ||
      typeof terminal.turn !== "number"
    ) {
      onRefreshList();
      throw new HerdrCoreApiError({
        status: 409,
        kind: "blocked",
        message: t(m.conversationUnverified),
      });
    }
    return {
      created_ms: terminal.created_ms,
      turn: terminal.turn,
      status_ms: terminal.status_ms,
    };
  }

  function selectChoice(key: "up" | "down" | "enter" | "esc") {
    if (!canWrite || !assistantPrompt || alreadyAnswered) return;
    if ((key === "up" || key === "down") && promptDetailsRef.current)
      promptDetailsRef.current.open = true;
    const final = key === "enter" || key === "esc";
    void runAction(
      "choice",
      async () => {
        const blocked = await verifyPrompt();
        await client.sendKeys({
          address: terminal.address,
          keys: [key],
          blocked,
        });
        if (final) setAnswered(blockedIdentity);
      },
      final
        ? { successText: t(m.sentFeedback, { target: displayName }) }
        : undefined,
    );
  }

  async function answerBlocked(text: string) {
    const blocked = await verifyPrompt();
    await client.sendPrompt({
      address: terminal.address,
      text,
      if: "blocked",
      blocked,
      ...(typeof terminal.turn === "number" ? { turn: terminal.turn } : {}),
    });
    if (conversation || assistantPrompt) setAnswered(blockedIdentity);
  }

  function handleSend(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const outgoingText = serializeFileQuotesWithDraft(stagedQuotes, prompt);
    if (
      !canWrite ||
      !outgoingText ||
      !isLive ||
      replyLocked ||
      busyActionRef.current !== null ||
      busyAction !== null
    ) {
      return;
    }
    const optimistic =
      conversation || assistant
        ? createOptimisticBubble(outgoingText, conversation?.entries ?? [])
        : null;
    if (optimistic) {
      setOptimisticBubbles((prev) => [...prev, optimistic]);
    }
    void runAction(
      "send",
      async () => {
        try {
          if (isBlocked) {
            if (!conversation && !assistantPrompt && bypassTurnCheck) {
              await client.sendPrompt({
                address: terminal.address,
                text: outgoingText,
                force: true,
              });
            } else {
              await answerBlocked(outgoingText);
            }
          } else {
            await client.sendPrompt({
              address: terminal.address,
              text: outgoingText,
            });
          }
          setPrompt("");
          onClearQuotes?.();
        } catch (error) {
          if (optimistic) {
            setOptimisticBubbles((prev) =>
              prev.filter((item) => item.id !== optimistic.id),
            );
          }
          throw error;
        }
      },
      { successText: t(m.sentFeedback, { target: displayName }) },
    );
  }

  function handleSlashSwitchAndSend() {
    const commandText = prompt.trim();
    if (
      !canWrite ||
      !commandText ||
      !isLive ||
      replyLocked ||
      !onSwitchToLiveTerminal ||
      busyActionRef.current !== null ||
      busyAction !== null
    ) {
      return;
    }
    void runAction("send", async () => {
      await client.sendPrompt({
        address: terminal.address,
        text: commandText,
      });
      setPrompt("");
      onSwitchToLiveTerminal();
    });
  }

  const detectedSlashCommand =
    isLive && (hasConversation || assistant)
      ? detectInteractiveSlashCommand(prompt)
      : null;
  const canSendComposer = Boolean(
    serializeFileQuotesWithDraft(stagedQuotes, prompt),
  );

  function handleReplyKeyDown(event: KeyboardEvent<HTMLInputElement>) {
    const isComposing = event.nativeEvent.isComposing || event.keyCode === 229;
    if (isComposing) {
      if (event.key === "Enter" || event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
      }
      return;
    }
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      event.currentTarget.blur();
    }
  }

  function interrupt() {
    void runAction("interrupt", async () => {
      await client.interruptTerminal({ address: terminal.address });
    });
  }

  function handleUpload(file: File) {
    void runAction("put", async () => {
      const dataBase64 = await fileToBase64(file);
      const res = await client.putFile({
        address: terminal.address,
        name: file.name,
        data_base64: dataBase64,
      });
      setLandedPath(res.path);
    });
  }

  function copyLandedPath() {
    if (!landedPath) return;
    pathCopy.copy(landedPath);
  }

  const copiedPath = Boolean(
    landedPath &&
    pathCopy.state.status === "copied" &&
    pathCopy.state.target === landedPath,
  );
  const copyPathFailed = Boolean(
    landedPath &&
    pathCopy.state.status === "failed" &&
    pathCopy.state.target === landedPath,
  );

  const blockedKindLabel = (() => {
    switch (terminal.status?.kind) {
      case "permission":
        return t(m.blockedKindPermission);
      case "question":
        return t(m.blockedKindQuestion);
      case "auth":
        return t(m.blockedKindAuth);
      default:
        return t(m.blockedBannerTitle);
    }
  })();

  useEffect(() => {
    const rootEl = rootRef.current;
    if (!rootEl) return;
    const onKeyDown = (event: globalThis.KeyboardEvent) => {
      if (event.isComposing || event.keyCode === 229) return;
      if (event.key !== "Escape") return;
      if (
        event.target instanceof HTMLInputElement ||
        event.target instanceof HTMLTextAreaElement
      ) {
        return;
      }
      if (confirmingKill) {
        event.preventDefault();
        event.stopPropagation();
        setConfirmingKill(false);
        return;
      }
      if (actionsMenuOpen) {
        event.preventDefault();
        event.stopPropagation();
        setActionsMenuOpen(false);
        return;
      }
      const selection = window.getSelection?.();
      if (selection && !selection.isCollapsed) {
        event.preventDefault();
        event.stopPropagation();
        selection.removeAllRanges();
      }
      // Leave unhandled Escape bubbling so inner React 18 controls (Select,
      // ActionMenu, popovers) can close cleanly; outer terminal modals stay
      // protected by `isInsideProtectedTerminalSurface` in the cancel handler.
    };
    rootEl.addEventListener("keydown", onKeyDown);
    return () => rootEl.removeEventListener("keydown", onKeyDown);
  }, [actionsMenuOpen, confirmingKill]);

  return (
    <div
      className="flex min-h-0 min-w-0 flex-1 flex-col gap-2"
      data-testid="herdr-light-view"
      ref={rootRef}
    >
      {/* Toolbar */}
      <div className="flex flex-wrap items-center justify-between gap-1.5">
        <div className="flex flex-wrap items-center gap-1.5">
          {!conversation ? (
            <Select
              aria-label={t(m.transcriptTitle)}
              className="min-h-0 h-7 shrink-0 rounded-lg border border-input px-2 py-0 text-xs hover:border-border-hover focus-visible:border-foreground/70 aria-expanded:border-foreground/70"
              disabled={!portalActive}
              onValueChange={(next) => setLines(Number(next))}
              value={String(lines)}
              variant="field"
            >
              {[60, 120, 300].map((count) => (
                <SelectItem key={count} value={String(count)}>
                  {t(m.linesLabel, { count })}
                </SelectItem>
              ))}
            </Select>
          ) : null}

          <button
            aria-pressed={autoRefresh}
            className={cn(
              "inline-flex h-7 items-center gap-1.5 rounded-lg border px-2 text-xs font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
              autoRefresh
                ? "border-[var(--app-status-success-border)] bg-[var(--app-status-success-surface)] text-[var(--app-status-success-text)]"
                : "border-border bg-card text-muted-foreground hover:text-foreground",
            )}
            onClick={() => setAutoRefresh((v) => !v)}
            title={t(m.autoRefreshToggleTitle)}
            type="button"
          >
            <span
              aria-hidden="true"
              className={cn(
                "size-1.5 rounded-full",
                autoRefresh
                  ? "bg-[var(--app-status-success-text)]"
                  : "bg-muted-foreground/50",
              )}
            />
            <span>
              {autoRefresh ? t(m.autoRefreshOn) : t(m.autoRefreshOff)}
            </span>
          </button>

          <Button
            aria-label={t(m.refresh)}
            loading={readQuery.isFetching}
            onClick={() => void readQuery.refetch()}
            size="compactIcon"
            title={t(m.refresh)}
            tone="secondary"
          >
            <Icon icon={RefreshIcon} size={13} />
          </Button>
        </div>

        <div className="flex flex-wrap items-center gap-1.5">
          <Button
            data-voice-risk="confirm"
            onClick={() =>
              onToggleWrite(
                Boolean(conversation || assistantPrompt || assistant),
              )
            }
            size="compact"
            tone={canWrite ? "secondary" : "primary"}
          >
            {canWrite ? t(m.returnObserveAction) : t(m.takeOverAction)}
          </Button>
          {!canWrite ? null : isLive ? (
            <>
              <input
                aria-label={t(m.uploadFileAction)}
                className="hidden"
                onChange={(event) => {
                  const file = event.target.files?.[0];
                  if (file) handleUpload(file);
                  event.target.value = "";
                }}
                ref={fileInputRef}
                type="file"
              />
              {conversation && !confirmingKill ? (
                <ActionMenu
                  label={t(m.conversationActions)}
                  onOpenChange={setActionsMenuOpen}
                  open={portalActive && actionsMenuOpen}
                  portalContainer={portalContainer}
                  sections={[
                    {
                      items: [
                        {
                          label: t(m.uploadFileAction),
                          disabled: busyAction !== null,
                          icon: <Icon icon={Attachment01Icon} size={14} />,
                          onSelect: () => fileInputRef.current?.click(),
                        },
                        {
                          label: t(m.interruptAction),
                          disabled: busyAction !== null,
                          voiceRisk: "confirm",
                          icon: <Icon icon={StopIcon} size={14} />,
                          onSelect: interrupt,
                        },
                      ],
                    },
                    {
                      danger: true,
                      items: [
                        {
                          danger: true,
                          description: t(m.terminateProcessDescription),
                          disabled: busyAction !== null,
                          icon: <Icon icon={Delete02Icon} size={14} />,
                          id: "light-view-terminate-process",
                          label: t(m.terminateProcessAction),
                          onSelect: () => setConfirmingKill(true),
                          voiceRisk: "never",
                        },
                      ],
                    },
                  ]}
                />
              ) : null}
              {!conversation ? (
                <>
                  <Button
                    disabled={busyAction !== null && busyAction !== "put"}
                    loading={busyAction === "put"}
                    onClick={() => fileInputRef.current?.click()}
                    size="compact"
                    tone="secondary"
                  >
                    <Icon icon={Attachment01Icon} size={13} />
                    <span>{t(m.uploadFileAction)}</span>
                  </Button>
                  <Button
                    data-voice-risk="confirm"
                    disabled={busyAction !== null && busyAction !== "interrupt"}
                    loading={busyAction === "interrupt"}
                    onClick={interrupt}
                    size="compact"
                    tone="secondary"
                  >
                    <Icon icon={StopIcon} size={13} />
                    <span>{t(m.interruptAction)}</span>
                  </Button>
                </>
              ) : null}
              {confirmingKill ? (
                <div className="inline-flex items-center gap-1">
                  <Button
                    data-voice-risk="never"
                    loading={busyAction === "kill"}
                    onClick={() =>
                      void runAction("kill", async () => {
                        await client.killTerminal(terminal.address);
                        setConfirmingKill(false);
                      })
                    }
                    size="compact"
                    tone="danger"
                  >
                    <Icon icon={Delete02Icon} size={13} />
                    <span>{t(m.confirmKillAction)}</span>
                  </Button>
                  <Button
                    data-voice-close
                    onClick={() => setConfirmingKill(false)}
                    size="compact"
                    tone="ghost"
                  >
                    {t(m.launchCancel)}
                  </Button>
                </div>
              ) : conversation ? null : (
                <Button
                  data-voice-risk="never"
                  disabled={busyAction !== null}
                  onClick={() => setConfirmingKill(true)}
                  size="compact"
                  tone="danger"
                >
                  <Icon icon={Delete02Icon} size={13} />
                  <span>{t(m.killAction)}</span>
                </Button>
              )}
            </>
          ) : (
            <Button
              data-voice-risk="never"
              disabled={busyAction !== null && busyAction !== "remove"}
              loading={busyAction === "remove"}
              onClick={() =>
                void runAction("remove", async () => {
                  await client.removeTerminal(terminal.address);
                })
              }
              size="compact"
              tone="danger"
            >
              <Icon icon={Delete02Icon} size={13} />
              <span>{t(m.removeAction)}</span>
            </Button>
          )}
        </div>
      </div>

      {/* Pane health banner (disconnected / usage_limit) */}
      {isLive ? (
        <PaneHealthBanner
          health={terminal.health}
          onReconnect={
            onReconnect ??
            onSwitchToLiveTerminal ??
            (() => {
              void readQuery.refetch();
              onRefreshList();
            })
          }
        />
      ) : null}

      {/* Incomplete screen notice */}
      {!conversation &&
      readQuery.data &&
      !readQuery.data.complete &&
      readQuery.data.why ? (
        <p className="rounded-lg bg-muted px-2.5 py-1 text-[11px] text-muted-foreground">
          {t(m.transcriptIncomplete, { why: readQuery.data.why })}
        </p>
      ) : null}

      {/* Transcript container with scroll preservation */}
      <div
        className={cn(
          "relative flex min-h-[120px] flex-1 flex-col overflow-hidden rounded-xl border border-border",
          conversation ? "bg-background" : "bg-muted/35",
        )}
      >
        {readQuery.isPending && !conversation ? (
          <div
            aria-busy="true"
            aria-label={t(m.loadingTranscript)}
            className="flex flex-1 flex-col gap-2 p-3"
            role="status"
          >
            <Skeleton className="h-3.5 w-3/4 rounded" />
            <Skeleton className="h-3.5 w-1/2 rounded" />
            <Skeleton className="h-3.5 w-5/6 rounded" />
            <Skeleton className="h-3.5 w-2/3 rounded" />
          </div>
        ) : readQuery.isError && !isRetainingEmptyGrace ? (
          <div
            className="m-2.5 flex flex-1 flex-col items-center justify-center gap-2 rounded-lg border border-[var(--app-status-danger-border)] bg-[var(--app-status-danger-surface)] p-4 text-center text-xs text-[var(--app-status-danger-text)]"
            data-testid="herdr-transcript-error"
            role="alert"
          >
            <div className="flex items-center gap-1.5 font-medium">
              <Icon className="shrink-0" icon={Alert01Icon} size={14} />
              <span>{t(m.ptyErrorStatus)}</span>
            </div>
            <p className="max-w-sm break-words opacity-90">
              {readQuery.error instanceof Error && readQuery.error.message
                ? readQuery.error.message
                : t(m.unreachablePane)}
            </p>
            <Button
              loading={readQuery.isFetching}
              onClick={() => void readQuery.refetch()}
              size="compact"
              tone="secondary"
              type="button"
            >
              <Icon icon={RefreshIcon} size={12} />
              <span>{t(commonMessages.retry)}</span>
            </Button>
          </div>
        ) : (
          <div
            aria-label={t(
              conversation ? m.conversationTitle : m.transcriptTitle,
            )}
            className={cn(
              "workspace-scrollbar min-w-0 flex-1 overflow-auto p-3 text-foreground",
              !conversation && "font-mono text-xs leading-relaxed",
            )}
            data-testid="herdr-transcript"
            onScroll={handleTranscriptScroll}
            ref={transcriptRef}
          >
            {conversation ? (
              <TerminalConversation
                conversation={conversation}
                fallbackTimestampMs={terminal.status_ms ?? terminal.created_ms}
                optimisticBubbles={optimisticBubbles}
              />
            ) : readQuery.data?.text?.trim() ? (
              <pre className="m-0 whitespace-pre-wrap break-words">
                {readQuery.data.text}
              </pre>
            ) : isWorking ? (
              <div
                className="flex h-full min-h-24 items-center justify-center gap-2 text-xs text-muted-foreground"
                data-testid="herdr-conversation-working-empty"
                role="status"
              >
                <Spinner size={13} />
                <span>{t(ux.conversationWorkingQuiet)}</span>
              </div>
            ) : (
              <pre className="m-0 whitespace-pre-wrap break-words">
                {t(m.transcriptEmpty)}
              </pre>
            )}
          </div>
        )}

        {showJumpToLatest && !readQuery.isError ? (
          <div className="pointer-events-none absolute inset-x-0 bottom-2 flex justify-center">
            <button
              className="pointer-events-auto inline-flex items-center gap-1 rounded-full border border-border bg-card/95 px-2.5 py-1 text-[11px] font-medium text-foreground shadow-sm transition-colors hover:bg-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              onClick={jumpToLatest}
              type="button"
            >
              <Icon icon={ArrowDown01Icon} size={12} />
              <span>{t(m.jumpToLatest)}</span>
            </button>
          </div>
        ) : null}
      </div>

      {/* Structured Interactive Prompt / Approval Card (A1.2) or fallback Blocked Attention Banner */}
      {hasStructuredPrompt ? (
        <InteractivePromptCard
          canWrite={canWrite}
          client={client}
          onRefresh={() => {
            void readQuery.refetch();
            onRefreshList();
          }}
          onSent={(text) => {
            showTransientFeedback({ tone: "success", text }, 3_000);
          }}
          onTakeOver={
            !canWrite
              ? () =>
                  onToggleWrite(
                    Boolean(conversation || assistantPrompt || assistant),
                  )
              : undefined
          }
          screenText={readQuery.data?.text}
          terminal={terminal}
        />
      ) : isBlocked ? (
        <div
          className="flex max-h-36 shrink flex-col gap-1 overflow-y-auto rounded-lg border border-[var(--app-status-warning-border)] bg-[var(--app-status-warning-surface)] px-3 py-2 text-xs sm:max-h-[40%]"
          data-testid="herdr-blocked-banner"
        >
          <div className="flex items-center gap-1.5 font-semibold text-[var(--app-status-warning-text)]">
            <Icon icon={Alert01Icon} size={13} />
            <span>{blockedKindLabel}</span>
          </div>
          {terminal.status?.msg ? (
            <p className="text-xs leading-snug text-foreground [overflow-wrap:anywhere]">
              {terminal.status.msg}
            </p>
          ) : null}
          {assistantPrompt && readQuery.data?.text ? (
            <details
              className="min-w-0"
              key={blockedIdentity}
              ref={promptDetailsRef}
              onToggle={(event) => {
                const preview = event.currentTarget.querySelector("pre");
                if (event.currentTarget.open && preview)
                  preview.scrollTop = preview.scrollHeight;
              }}
            >
              <summary className="cursor-pointer rounded-sm py-1 font-medium text-muted-foreground hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring">
                {t(m.conversationPrompt)}
              </summary>
              <pre className="max-h-24 overflow-auto whitespace-pre-wrap rounded-md bg-card p-2 font-mono leading-relaxed [overflow-wrap:anywhere]">
                {readQuery.data.text.trimEnd()}
              </pre>
            </details>
          ) : null}
          {assistantPrompt && canWrite ? (
            <div className="mt-1 flex flex-wrap items-center gap-1.5">
              {terminal.status?.kind === "question" ? (
                <Button
                  disabled={busyAction !== null || alreadyAnswered}
                  onClick={() => replyRef.current?.focus()}
                  size="compact"
                  tone="secondary"
                  type="button"
                >
                  {t(m.conversationAnswer)}
                </Button>
              ) : null}
              {(["up", "down", "enter", "esc"] as const).map((key) => {
                const label = t(
                  {
                    up: m.conversationUp,
                    down: m.conversationDown,
                    enter: m.conversationConfirm,
                    esc: m.conversationCancel,
                  }[key],
                );
                // OSC 7501 exposes no option IDs to read back for voice
                // confirmation. Require a direct gesture on the visible prompt.
                return (
                  <Button
                    aria-label={label}
                    title={label}
                    data-voice-risk="never"
                    disabled={busyAction !== null || alreadyAnswered}
                    key={key}
                    onClick={() => selectChoice(key)}
                    size={
                      key === "up" || key === "down" ? "compactIcon" : "compact"
                    }
                    tone={key === "enter" ? "primary" : "secondary"}
                    type="button"
                  >
                    {key === "up" || key === "down" ? (
                      <Icon
                        className={key === "up" ? "rotate-180" : undefined}
                        icon={ArrowDown01Icon}
                        size={15}
                      />
                    ) : (
                      label
                    )}
                  </Button>
                );
              })}
            </div>
          ) : null}
        </div>
      ) : null}

      {/* Action delivery feedback / stale turn conflict / error */}
      {feedback ? (
        <div
          className={cn(
            "flex items-center justify-between gap-2 rounded-lg border px-2.5 py-1.5 text-xs",
            feedback.tone === "success"
              ? "border-[var(--app-status-success-border)] bg-[var(--app-status-success-surface)] text-[var(--app-status-success-text)]"
              : feedback.tone === "warning"
                ? "border-[var(--app-status-warning-border)] bg-[var(--app-status-warning-surface)] text-[var(--app-status-warning-text)]"
                : "border-[var(--app-status-danger-border)] bg-[var(--app-status-danger-surface)] text-[var(--app-status-danger-text)]",
          )}
          data-testid="herdr-action-feedback"
          role={feedback.tone === "danger" ? "alert" : "status"}
        >
          <span className="flex min-w-0 items-center gap-1.5">
            <Icon
              className="shrink-0"
              icon={
                feedback.tone === "success"
                  ? CheckmarkCircle02Icon
                  : Alert01Icon
              }
              size={13}
            />
            <span className="min-w-0 break-words">{feedback.text}</span>
          </span>
          <button
            aria-label={t(m.dismissNotice)}
            className="shrink-0 rounded p-0.5 opacity-70 hover:opacity-100"
            data-voice-close
            onClick={() => setFeedback(null)}
            type="button"
          >
            <Icon icon={Cancel01Icon} size={12} />
          </button>
        </div>
      ) : null}

      {landedPath ? (
        <div
          className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-[var(--app-status-success-border)] bg-[var(--app-status-success-surface)] px-2.5 py-1.5 text-xs text-[var(--app-status-success-text)]"
          role="status"
        >
          <span className="min-w-0 flex-1 truncate font-mono">
            {t(m.fileLanded, { path: landedPath })}
          </span>
          <div className="flex items-center gap-1">
            <Button onClick={copyLandedPath} size="compact" tone="secondary">
              <Icon
                icon={copiedPath ? Tick02Icon : ClipboardCopyIcon}
                size={12}
              />
              <span>{copiedPath ? t(m.copied) : t(m.copyPath)}</span>
            </Button>
            <Button
              onClick={() =>
                setPrompt((prev) =>
                  prev ? `${prev} ${landedPath}` : landedPath,
                )
              }
              size="compact"
              tone="primary"
            >
              {t(m.pastePath)}
            </Button>
          </div>
        </div>
      ) : null}

      {copyPathFailed ? (
        <p className="text-xs text-app-danger" role="alert">
          {t(commonMessages.copyFailed)}
        </p>
      ) : null}

      {/* Staged multi-file quote tray (visible whenever quotes are staged) */}
      {isLive && stagedQuotes.length > 0 && onRemoveQuote ? (
        <FileQuoteTray
          items={stagedQuotes}
          onJumpToSource={onJumpToQuoteSource}
          onRemove={onRemoveQuote}
        />
      ) : null}

      {/* Quick approval key bar + prompt/reply sender */}
      {canWrite && isLive ? (
        <div className="flex shrink-0 flex-col gap-2">
          {!conversation && !assistantPrompt && !hasStructuredPrompt ? (
            <div
              aria-label={t(m.quickKeysLabel)}
              className="flex flex-wrap items-center gap-1"
              role="group"
            >
              {QUICK_KEYS.map((item) => (
                <Button
                  data-voice-risk="never"
                  disabled={busyAction !== null}
                  key={item.label}
                  loading={busyAction === `key:${item.label}`}
                  onClick={() =>
                    void runAction(
                      `key:${item.label}`,
                      async () => {
                        await client.sendKeys({
                          address: terminal.address,
                          keys: [...item.keys],
                        });
                      },
                      {
                        successText: t(m.sentFeedback, { target: displayName }),
                      },
                    )
                  }
                  size="compact"
                  tone={
                    isBlocked && item.label === "y" ? "primary" : "secondary"
                  }
                >
                  <span className="font-mono">{item.label}</span>
                </Button>
              ))}
            </div>
          ) : null}

          <form className="flex flex-col gap-1.5" onSubmit={handleSend}>
            {detectedSlashCommand && onSwitchToLiveTerminal ? (
              <InteractiveSlashBridgeNotice
                canWrite={canWrite}
                command={detectedSlashCommand}
                onSwitchAndSend={handleSlashSwitchAndSend}
                onSwitchToLiveTerminal={onSwitchToLiveTerminal}
                sendDisabled={replyLocked}
                sending={busyAction === "send"}
              />
            ) : null}
            <div className="flex items-center gap-1.5">
              <input
                ref={replyRef}
                aria-label={replyPlaceholder}
                className="h-9 min-w-0 flex-1 rounded-lg border border-border bg-card px-2.5 text-xs text-foreground placeholder:text-app-placeholder focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                disabled={busyAction !== null || replyLocked}
                onChange={(event) => setPrompt(event.target.value)}
                onKeyDown={handleReplyKeyDown}
                placeholder={replyPlaceholder}
                type="text"
                value={prompt}
              />
              <Button
                data-voice-risk="never"
                disabled={
                  !canSendComposer || busyAction !== null || replyLocked
                }
                loading={busyAction === "send"}
                tone="primary"
                type="submit"
              >
                <Icon icon={SentIcon} size={14} />
                <span>{isBlocked ? t(m.sendReply) : t(m.sendPrompt)}</span>
              </Button>
            </div>
            {conversation || assistantPrompt ? (
              <p className="px-0.5 text-[11px] text-muted-foreground">
                {t(m.conversationScope)}
              </p>
            ) : isBlocked ? (
              <label className="flex cursor-pointer items-center gap-1.5 text-[11px] text-muted-foreground">
                <input
                  checked={bypassTurnCheck}
                  className="size-3 rounded border-border"
                  onChange={(event) => setBypassTurnCheck(event.target.checked)}
                  type="checkbox"
                />
                <span>{t(m.forceWhenBlocked)}</span>
              </label>
            ) : null}
          </form>
        </div>
      ) : null}
    </div>
  );
});
