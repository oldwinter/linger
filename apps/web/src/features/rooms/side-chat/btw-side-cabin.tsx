import {
  ArrowTurnBackwardIcon,
  Cancel01Icon,
  Download01Icon,
  RefreshIcon,
  SentIcon,
  Tick02Icon,
} from "@hugeicons/core-free-icons";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  type CSSProperties,
  type FormEvent,
  type KeyboardEvent,
  useEffect,
  useEffectEvent,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";

import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { Select, SelectItem } from "@/components/ui/select";
import { idempotencyHeader, teamHubData } from "@/features/teamhub/teamhub-api";
import type { TeamHubClient } from "@/features/teamhub/teamhub-client";
import { TeamHubError } from "@/features/teamhub/teamhub-error";
import { teamHubErrorText } from "@/features/teamhub/teamhub-error-text";
import type {
  TeamHubAgentReasoningEffort,
  TeamHubMessage,
} from "@/features/teamhub/teamhub-types";
import { b14aModelCalmExportMessages as b14a } from "@/i18n/b14a-model-calm-export.messages";
import { useT } from "@/i18n/use-translation";
import { uxA11yW2Messages as uxa } from "@/i18n/ux-a11y-w2.messages";
import { compactAriaTarget } from "@/lib/aria-target";
import { cn } from "@/lib/cn";
import { formatSafeUiError } from "@/lib/safe-error-detail";

import { reasoningEffortLabel } from "../members/use-agent-model-selection";
import type { MainRunSteerableInfo } from "../room-connectivity";
import { roomMessagesQueryKey } from "../room-queries";
import {
  clearBtwCabinSession,
  readBtwCabinSession,
  writeBtwCabinSession,
} from "./btw-side-cabin-drafts";
import { btwSideCabinMessages as m } from "./btw-side-cabin.messages";
import { exportSideChatToMarkdown } from "./side-chat-markdown-export";
import {
  createRoomSideChat,
  deleteRoomSideChat,
  recapRoomSideChat,
  roomSideChatsQueryOptions,
} from "./side-chat-queries";

export interface BtwCabinAgentOption {
  readonly displayName: string;
  readonly id: string;
}

export interface BtwSideCabinProps {
  accountId: string;
  agentMembers: readonly BtwCabinAgentOption[];
  client: TeamHubClient;
  directPeer?: BtwCabinAgentOption;
  initialPrompt?: string;
  initialTargetAgentActorId?: string;
  insertComposerDraft: (text: string) => boolean;
  mainRunSteerable: MainRunSteerableInfo | null;
  onClose: () => void;
  /** Render as a right-edge overlay instead of taking inline flex width. */
  overlay?: boolean;
  parentRoomId: string;
  tenantId: string;
}

const EMPTY_MESSAGES: readonly TeamHubMessage[] = [];

function createClientIdempotencyKey(): string {
  if (
    typeof crypto !== "undefined" &&
    typeof crypto.randomUUID === "function"
  ) {
    return `btw-${crypto.randomUUID()}`;
  }
  return `btw-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
}

function selectLatestDistillableMessage(
  messages: readonly TeamHubMessage[],
): TeamHubMessage | undefined {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const candidate = messages[index];
    if (
      candidate &&
      candidate.author?.kind === "agent" &&
      typeof candidate.raw_message === "string" &&
      candidate.raw_message.trim()
    ) {
      return candidate;
    }
  }
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const candidate = messages[index];
    if (
      candidate &&
      typeof candidate.raw_message === "string" &&
      candidate.raw_message.trim()
    ) {
      return candidate;
    }
  }
  return undefined;
}

/**
 * In-place lazy-loaded stealth /btw Side Cabin.
 * Never navigates away from the parent Room, never interrupts the main Turn,
 * persists unsent drafts across closes, and cleans up empty server cabins.
 */
export function BtwSideCabin({
  accountId,
  agentMembers,
  client,
  directPeer,
  initialPrompt,
  initialTargetAgentActorId,
  insertComposerDraft,
  mainRunSteerable,
  onClose,
  overlay = false,
  parentRoomId,
  tenantId,
}: BtwSideCabinProps) {
  const t = useT();
  const queryClient = useQueryClient();
  const scope = useMemo(
    () => ({ accountId, parentRoomId, tenantId }),
    [accountId, parentRoomId, tenantId],
  );

  const restored = useMemo(() => readBtwCabinSession(scope), [scope]);
  const [cabinId, setCabinId] = useState<string | null>(restored.cabinId);
  const [createdEffortOverride, setCreatedEffortOverride] = useState<
    TeamHubAgentReasoningEffort | undefined
  >(undefined);
  const [createdMemoryExcluded, setCreatedMemoryExcluded] = useState<
    boolean | undefined
  >(undefined);
  const [draft, setDraft] = useState<string>(() => {
    const trimmedPrompt = initialPrompt?.trim();
    if (trimmedPrompt) return trimmedPrompt;
    return restored.draft;
  });
  const [selectedAgentId, setSelectedAgentId] = useState<string>(() => {
    if (directPeer?.id) return directPeer.id;
    if (initialTargetAgentActorId) return initialTargetAgentActorId;
    if (restored.targetAgentActorId) return restored.targetAgentActorId;
    if (mainRunSteerable?.agentId) return mainRunSteerable.agentId;
    return agentMembers[0]?.id ?? "";
  });
  const [feedback, setFeedback] = useState<{
    readonly text: string;
    readonly tone: "neutral" | "success" | "danger";
  } | null>(null);
  const [recapReviewOpen, setRecapReviewOpen] = useState(false);
  const [recapSummary, setRecapSummary] = useState("");

  const cabinRef = useRef<HTMLElement>(null);
  const exportAbortRef = useRef<AbortController | null>(null);
  const currentScopeRef = useRef({ parentRoomId, tenantId });
  const mountedRef = useRef(true);
  const composingRef = useRef(false);
  const recapComposingRef = useRef(false);
  const sendInFlightRef = useRef(false);
  const recapInFlightRef = useRef(false);
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const messagesEndRef = useRef<HTMLDivElement>(null);

  useLayoutEffect(() => {
    currentScopeRef.current = { parentRoomId, tenantId };
  });

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      exportAbortRef.current?.abort();
      exportAbortRef.current = null;
    };
  }, []);

  useEffect(() => {
    const trimmed = initialPrompt?.trim();
    if (trimmed) {
      setDraft(trimmed);
      inputRef.current?.focus();
    }
  }, [initialPrompt]);

  useEffect(() => {
    writeBtwCabinSession(scope, {
      cabinId,
      draft,
      targetAgentActorId: selectedAgentId || null,
    });
  }, [cabinId, draft, scope, selectedAgentId]);

  const btwCabinsQuery = useQuery({
    ...roomSideChatsQueryOptions(client, tenantId, parentRoomId, false, "btw"),
    enabled: Boolean(cabinId && typeof client.api?.GET === "function"),
    retry: false,
  });
  const activeCabinSummary = useMemo(
    () =>
      cabinId && Array.isArray(btwCabinsQuery.data?.items)
        ? btwCabinsQuery.data.items.find((item) => item?.id === cabinId)
        : undefined,
    [btwCabinsQuery.data?.items, cabinId],
  );
  const memoryExcluded =
    activeCabinSummary?.memory_excluded ?? createdMemoryExcluded ?? true;
  const reasoningEffortOverride =
    activeCabinSummary?.reasoning_effort_override ?? createdEffortOverride;

  const messagesQuery = useQuery({
    queryKey: ["teamhub", tenantId, "btw-cabin", cabinId, "messages"] as const,
    enabled: Boolean(cabinId),
    queryFn: async ({ signal }) => {
      if (!cabinId) return { items: [] as TeamHubMessage[] };
      return teamHubData(
        client.api.GET("/v0/rooms/{roomId}/messages", {
          params: { path: { roomId: cabinId }, query: { limit: 50 } },
          signal,
        }),
      );
    },
    refetchInterval: cabinId ? 2_500 : false,
    refetchIntervalInBackground: false,
    staleTime: 1_000,
    retry: (failureCount, error) => {
      if (error instanceof TeamHubError && error.status === 404) {
        return false;
      }
      return failureCount < 1;
    },
  });

  useEffect(() => {
    if (
      cabinId &&
      messagesQuery.error instanceof TeamHubError &&
      messagesQuery.error.status === 404
    ) {
      setCabinId(null);
    }
  }, [cabinId, messagesQuery.error]);

  const messages = useMemo(() => {
    const items = Array.isArray(messagesQuery.data?.items)
      ? messagesQuery.data.items
      : EMPTY_MESSAGES;
    return [...items]
      .filter(
        (item) =>
          item &&
          (!item.message_kind || item.message_kind === "conversation") &&
          typeof item.raw_message === "string",
      )
      .sort((a, b) => (a.room_seq ?? 0) - (b.room_seq ?? 0));
  }, [messagesQuery.data?.items]);

  useEffect(() => {
    messagesEndRef.current?.scrollIntoView({
      behavior: "auto",
      block: "end",
    });
  }, [messages.length]);

  const lastMessage = messages[messages.length - 1];
  const waitingForAgent =
    Boolean(cabinId) &&
    messages.length > 0 &&
    lastMessage?.author?.kind === "human";

  const sendMutation = useMutation({
    mutationFn: async (text: string) => {
      const trimmed = text.trim();
      if (!trimmed) return null;
      if (!cabinId) {
        const created = await createRoomSideChat(client, parentRoomId, {
          kind: "btw",
          initial_prompt: trimmed,
          ...(selectedAgentId
            ? { target_agent_actor_id: selectedAgentId }
            : {}),
        });
        return {
          createdId: created.id,
          memoryExcluded: created.memory_excluded,
          reasoningEffortOverride: created.reasoning_effort_override,
        };
      }
      await teamHubData(
        client.api.POST("/v0/rooms/{roomId}/messages", {
          params: {
            path: { roomId: cabinId },
            header: idempotencyHeader(createClientIdempotencyKey()),
          },
          body: {
            raw_message: trimmed,
            segments: [{ type: "text", content: trimmed }],
          },
        }),
      );
      return {
        createdId: cabinId,
        memoryExcluded: undefined,
        reasoningEffortOverride: undefined,
      };
    },
    onSuccess: (result) => {
      if (!result) return;
      if (result.createdId && result.createdId !== cabinId) {
        setCabinId(result.createdId);
      }
      if (result.memoryExcluded !== undefined) {
        setCreatedMemoryExcluded(result.memoryExcluded);
      }
      if (result.reasoningEffortOverride !== undefined) {
        setCreatedEffortOverride(result.reasoningEffortOverride);
      }
      setDraft("");
      setFeedback(null);
      void queryClient.invalidateQueries({
        queryKey: [
          "teamhub",
          tenantId,
          "btw-cabin",
          result.createdId,
          "messages",
        ],
      });
    },
    onError: (cause) => {
      setFeedback({
        text:
          cause instanceof TeamHubError
            ? formatSafeUiError(cause, teamHubErrorText(cause, t))
            : formatSafeUiError(cause, t(m.sendFailed)),
        tone: "danger",
      });
    },
    onSettled: () => {
      sendInFlightRef.current = false;
    },
  });

  const recapMutation = useMutation({
    mutationFn: async ({
      activeCabinId,
      summary,
    }: {
      activeCabinId: string;
      summary: string;
    }) =>
      recapRoomSideChat(client, parentRoomId, activeCabinId, {
        archive: false,
        steer: true,
        summary,
      }),
    onSuccess: (result) => {
      setRecapReviewOpen(false);
      setRecapSummary("");
      void queryClient.invalidateQueries({
        queryKey: roomMessagesQueryKey(tenantId, parentRoomId),
      });
      if (result.steered) {
        setFeedback({
          text: t(m.recapSteeredNotice),
          tone: "success",
        });
      } else {
        setFeedback({
          text: t(m.recapQueuedNotice),
          tone: "neutral",
        });
      }
    },
    onError: (cause) => {
      if (cause instanceof TeamHubError && cause.code === "SIDE_CHAT_EMPTY") {
        setFeedback({ text: t(m.recapEmptyError), tone: "danger" });
        return;
      }
      setFeedback({
        text:
          cause instanceof TeamHubError
            ? formatSafeUiError(cause, teamHubErrorText(cause, t))
            : formatSafeUiError(cause, t(m.recapFailed)),
        tone: "danger",
      });
    },
    onSettled: () => {
      recapInFlightRef.current = false;
    },
  });

  const sourceMessage = useMemo(
    () => selectLatestDistillableMessage(messages),
    [messages],
  );
  const distillableText = sourceMessage?.raw_message.trim() ?? draft.trim();
  const replyAuthor =
    sourceMessage?.author?.kind === "agent"
      ? compactAriaTarget(sourceMessage.author.display_name)
      : "";

  function handleSendSubmit(event?: FormEvent<HTMLFormElement>) {
    event?.preventDefault();
    if (
      composingRef.current ||
      sendInFlightRef.current ||
      sendMutation.isPending
    ) {
      return;
    }
    const trimmed = draft.trim();
    if (!trimmed) return;
    sendInFlightRef.current = true;
    try {
      sendMutation.mutate(trimmed);
    } catch (cause) {
      sendInFlightRef.current = false;
      throw cause;
    }
  }

  function handleDraftKeyDown(event: KeyboardEvent<HTMLTextAreaElement>) {
    if (
      composingRef.current ||
      event.nativeEvent.isComposing ||
      event.keyCode === 229 ||
      event.nativeEvent.keyCode === 229
    ) {
      return;
    }
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      handleClose();
      return;
    }
    if (event.key === "Enter" && !event.shiftKey) {
      event.preventDefault();
      handleSendSubmit();
    }
  }

  function handleRecapKeyDown(event: KeyboardEvent<HTMLTextAreaElement>) {
    if (
      recapComposingRef.current ||
      event.nativeEvent.isComposing ||
      event.keyCode === 229 ||
      event.nativeEvent.keyCode === 229
    ) {
      return;
    }
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      setRecapReviewOpen(false);
    }
  }

  function handleSendToComposer(explicitText?: string) {
    const candidate = (explicitText ?? distillableText).trim();
    if (!candidate) {
      setFeedback({ text: t(m.recapEmptyError), tone: "danger" });
      return;
    }
    insertComposerDraft(candidate);
    setFeedback({ text: t(m.insertedToComposerNotice), tone: "success" });
  }

  function handleOpenRecapReview(explicitText?: string) {
    const seed = (explicitText ?? distillableText).trim();
    setRecapSummary(seed);
    setRecapReviewOpen(true);
    setFeedback(null);
  }

  function handleSubmitRecap(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (
      recapComposingRef.current ||
      recapInFlightRef.current ||
      recapMutation.isPending
    ) {
      return;
    }
    const trimmed = recapSummary.trim();
    if (!trimmed) {
      setFeedback({ text: t(m.recapEmptyError), tone: "danger" });
      return;
    }
    // When the main line is idle (or no server cabin was created yet), calmly
    // degrade to filling the parent Room composer instead of auto-sending.
    if (!mainRunSteerable || !cabinId) {
      insertComposerDraft(trimmed);
      setRecapReviewOpen(false);
      setRecapSummary("");
      setFeedback({ text: t(m.recapIdleDegradedNotice), tone: "neutral" });
      return;
    }
    recapInFlightRef.current = true;
    try {
      recapMutation.mutate({ activeCabinId: cabinId, summary: trimmed });
    } catch (cause) {
      recapInFlightRef.current = false;
      throw cause;
    }
  }

  interface BtwExportVariables {
    readonly activeCabinId: string;
    readonly controller: AbortController;
    readonly parentRoomId: string;
    readonly tenantId: string;
  }

  function isBtwExportCurrent(variables: BtwExportVariables): boolean {
    return (
      mountedRef.current &&
      !variables.controller.signal.aborted &&
      exportAbortRef.current === variables.controller &&
      currentScopeRef.current.tenantId === variables.tenantId &&
      currentScopeRef.current.parentRoomId === variables.parentRoomId
    );
  }

  const exportMutation = useMutation({
    mutationFn: async (variables: BtwExportVariables) =>
      exportSideChatToMarkdown({
        client,
        fallbackStem: "btw-side-cabin",
        sideChatId: variables.activeCabinId,
        signal: variables.controller.signal,
        t,
        tenantId: variables.tenantId,
        title: t(b14a.exportMarkdownDefaultBtwTitle),
      }),
    onSuccess: (result, variables) => {
      if (!isBtwExportCurrent(variables)) return;
      if (result.status === "empty") {
        setFeedback({
          text: t(b14a.exportMarkdownEmptyNotice),
          tone: "neutral",
        });
      } else {
        setFeedback({
          text: t(b14a.exportMarkdownSuccessNotice, {
            filename: result.filename,
          }),
          tone: "success",
        });
      }
    },
    onError: (error, variables) => {
      if (
        !isBtwExportCurrent(variables) ||
        (error instanceof DOMException && error.name === "AbortError")
      ) {
        return;
      }
      setFeedback({
        text: t(b14a.exportMarkdownFailedNotice),
        tone: "danger",
      });
    },
    onSettled: (_data, _error, variables) => {
      if (exportAbortRef.current === variables.controller) {
        exportAbortRef.current = null;
      }
    },
  });

  const resetExportMutation = exportMutation.reset;
  useEffect(() => {
    return () => {
      exportAbortRef.current?.abort();
      exportAbortRef.current = null;
      resetExportMutation();
    };
  }, [tenantId, parentRoomId, resetExportMutation]);

  function handleStartFresh() {
    exportAbortRef.current?.abort();
    exportAbortRef.current = null;
    exportMutation.reset();
    const previousCabinId = cabinId;
    const shouldDeleteEmpty =
      Boolean(previousCabinId) &&
      messagesQuery.isSuccess &&
      messages.length === 0;
    setCabinId(null);
    setCreatedEffortOverride(undefined);
    setCreatedMemoryExcluded(undefined);
    setDraft("");
    setRecapReviewOpen(false);
    setRecapSummary("");
    setFeedback(null);
    clearBtwCabinSession(scope);
    if (shouldDeleteEmpty && previousCabinId) {
      void deleteRoomSideChat(client, parentRoomId, previousCabinId).catch(
        () => undefined,
      );
    }
  }

  function handleExportMarkdown() {
    if (exportAbortRef.current && !exportAbortRef.current.signal.aborted) {
      return;
    }
    if (!cabinId) {
      setFeedback({
        text: t(b14a.exportMarkdownEmptyNotice),
        tone: "neutral",
      });
      return;
    }
    const controller = new AbortController();
    exportAbortRef.current = controller;
    exportMutation.mutate({
      activeCabinId: cabinId,
      controller,
      parentRoomId,
      tenantId,
    });
  }

  function handleClose() {
    const currentCabinId = cabinId;
    const isEmptyServerCabin =
      Boolean(currentCabinId) &&
      messagesQuery.isSuccess &&
      messages.length === 0;
    if (isEmptyServerCabin && currentCabinId) {
      setCabinId(null);
      writeBtwCabinSession(scope, {
        cabinId: null,
        draft,
        targetAgentActorId: selectedAgentId || null,
      });
      void deleteRoomSideChat(client, parentRoomId, currentCabinId).catch(
        () => undefined,
      );
    } else {
      writeBtwCabinSession(scope, {
        cabinId: currentCabinId,
        draft,
        targetAgentActorId: selectedAgentId || null,
      });
    }
    onClose();
  }

  const handleCabinKeyDown = useEffectEvent(
    (event: globalThis.KeyboardEvent) => {
      if (
        event.defaultPrevented ||
        composingRef.current ||
        recapComposingRef.current ||
        event.isComposing ||
        event.keyCode === 229
      ) {
        return;
      }
      if (event.key === "Escape") {
        event.preventDefault();
        if (recapReviewOpen) {
          setRecapReviewOpen(false);
        } else {
          handleClose();
        }
      }
    },
  );

  useEffect(() => {
    const cabin = cabinRef.current;
    if (!cabin) return;
    cabin.addEventListener("keydown", handleCabinKeyDown);
    return () => cabin.removeEventListener("keydown", handleCabinKeyDown);
  }, []);

  const showAgentSelector = !directPeer && agentMembers.length > 1 && !cabinId;

  return (
    <aside
      aria-label={t(m.regionLabel)}
      className={cn(
        "fixed inset-0 z-[47] flex h-full min-h-0 w-full max-w-full flex-col border-l border-border bg-app-surface-soft text-foreground md:w-[360px] lg:w-[400px]",
        overlay
          ? "md:absolute md:inset-y-0 md:left-auto md:right-0 md:z-30 md:shadow-xl"
          : "md:static md:inset-auto md:z-auto md:shrink-0",
      )}
      data-messages-loaded={messagesQuery.isSuccess ? "true" : "false"}
      data-overlay={overlay ? "true" : undefined}
      data-testid="btw-side-cabin"
      ref={cabinRef}
    >
      <header className="shrink-0 border-b border-border px-3.5 py-2.5">
        <div className="flex items-center justify-between gap-2">
          <div className="min-w-0">
            <h2 className="truncate text-sm font-semibold text-foreground">
              {t(m.title)}
            </h2>
            <p
              className="mt-0.5 truncate text-2xs text-app-muted"
              data-testid="btw-side-cabin-stealth-line"
            >
              {t(m.stealthLine)}
            </p>
            <div className="mt-1.5 flex flex-wrap items-center gap-1.5">
              {memoryExcluded ? (
                <span
                  className="town-badge town-badge-neutral h-5 px-1.5 text-[10px] text-secondary-foreground"
                  data-testid="btw-stealth-badge"
                >
                  <span>{t(m.stealthBadge)}</span>
                </span>
              ) : null}
              {reasoningEffortOverride ? (
                <span
                  className="town-badge h-5 px-1.5 text-[10px] text-secondary-foreground"
                  data-testid="btw-effort-badge"
                  style={
                    {
                      "--town-badge-dot": "var(--telemetry-compute)",
                    } as CSSProperties
                  }
                >
                  <span>
                    {t(m.effortOverrideBadge, {
                      effort: reasoningEffortLabel(reasoningEffortOverride, t),
                    })}
                  </span>
                </span>
              ) : null}
            </div>
          </div>
          <div className="flex shrink-0 items-center gap-1">
            <Button
              aria-label={t(
                exportMutation.isPending
                  ? b14a.exportMarkdownExporting
                  : b14a.exportBtwMarkdownAria,
              )}
              className="min-h-11 min-w-11 !rounded-lg border-0 text-app-muted md:min-h-8 md:min-w-8"
              data-testid="btw-side-cabin-export"
              data-voice-readonly=""
              disabled={exportMutation.isPending}
              onClick={handleExportMarkdown}
              size="compactIcon"
              title={t(
                exportMutation.isPending
                  ? b14a.exportMarkdownExporting
                  : b14a.exportMarkdownAction,
              )}
              tone="ghost"
            >
              <Icon icon={Download01Icon} size={15} />
            </Button>
            {cabinId ? (
              <Button
                aria-label={t(m.newSessionAction)}
                className="min-h-11 min-w-11 !rounded-lg border-0 text-app-muted md:min-h-8 md:min-w-8"
                data-testid="btw-side-cabin-fresh"
                data-voice-risk="never"
                onClick={handleStartFresh}
                size="compactIcon"
                title={t(m.newSessionAction)}
                tone="ghost"
              >
                <Icon icon={RefreshIcon} size={15} />
              </Button>
            ) : null}
            <Button
              aria-label={t(m.closeAria)}
              className="min-h-11 min-w-11 !rounded-lg border-0 text-app-muted md:min-h-8 md:min-w-8"
              data-testid="btw-side-cabin-close"
              data-voice-close
              onClick={handleClose}
              size="compactIcon"
              tone="ghost"
            >
              <Icon icon={Cancel01Icon} size={16} />
            </Button>
          </div>
        </div>
        {showAgentSelector ? (
          <div className="mt-2 flex items-center gap-2">
            <label
              className="shrink-0 text-2xs text-app-muted"
              htmlFor="btw-target-agent-select"
            >
              {t(m.targetAgentLabel)}
            </label>
            <Select
              aria-label={t(m.targetAgentLabel)}
              className="min-h-9 min-w-0 flex-1 rounded-lg border border-border bg-card px-2 text-xs text-foreground focus-visible:border-app-field-focus focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring md:min-h-7"
              data-testid="btw-side-cabin-agent-select"
              id="btw-target-agent-select"
              onValueChange={setSelectedAgentId}
              value={selectedAgentId}
              variant="field"
            >
              {agentMembers.map((agent) => (
                <SelectItem key={agent.id} value={agent.id}>
                  {agent.displayName}
                </SelectItem>
              ))}
            </Select>
          </div>
        ) : null}
      </header>

      <div className="min-h-0 flex-1 overflow-y-auto px-3.5 py-3">
        {messages.length === 0 ? (
          <div
            className="rounded-xl border border-border bg-card/70 p-3.5"
            data-testid="btw-side-cabin-empty"
          >
            <p className="text-xs font-medium text-foreground">
              {t(m.emptyTitle)}
            </p>
            <p className="mt-1 text-xs leading-5 text-app-muted">
              {t(m.emptyDescription)}
            </p>
          </div>
        ) : (
          <ul className="space-y-2.5" data-testid="btw-side-cabin-messages">
            {messages.map((message) => {
              const isHuman = message.author?.kind === "human";
              const authorName = isHuman
                ? t(m.youAuthor)
                : typeof message.author?.display_name === "string" &&
                    message.author.display_name
                  ? message.author.display_name
                  : t(m.targetAgentFallback);
              return (
                <li
                  className={cn(
                    "rounded-xl border border-border px-3 py-2 text-xs leading-5",
                    isHuman
                      ? "ml-6 bg-app-surface text-foreground"
                      : "mr-4 bg-card text-foreground",
                  )}
                  key={message.id}
                >
                  <div className="mb-1 flex items-center justify-between gap-2">
                    <span className="truncate text-2xs font-medium text-app-muted">
                      {authorName}
                    </span>
                    {!isHuman && message.raw_message.trim() ? (
                      <button
                        aria-label={
                          compactAriaTarget(message.raw_message) ||
                          compactAriaTarget(authorName)
                            ? t(uxa.useSideCabinMessageTarget, {
                                target:
                                  compactAriaTarget(message.raw_message) ||
                                  compactAriaTarget(authorName),
                              })
                            : undefined
                        }
                        className="rounded px-1.5 py-0.5 text-2xs text-app-muted transition-colors duration-150 motion-reduce:transition-none hover:bg-app-hover hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                        onClick={() =>
                          handleSendToComposer(message.raw_message)
                        }
                        type="button"
                      >
                        {t(m.useInDraftAction)}
                      </button>
                    ) : null}
                  </div>
                  <p className="whitespace-pre-wrap break-words">
                    {message.raw_message}
                  </p>
                </li>
              );
            })}
          </ul>
        )}
        {waitingForAgent ? (
          <p className="mt-2.5 text-2xs text-app-muted" role="status">
            {t(m.waitingReply)}
          </p>
        ) : null}
        {messagesQuery.isError &&
        !(
          messagesQuery.error instanceof TeamHubError &&
          messagesQuery.error.status === 404
        ) ? (
          <p className="mt-2.5 text-xs text-app-danger" role="alert">
            {t(m.loadFailed)}
          </p>
        ) : null}
        <div ref={messagesEndRef} />
      </div>

      {recapReviewOpen ? (
        <form
          className="shrink-0 space-y-2 border-t border-border bg-app-surface px-3.5 py-2.5"
          data-testid="btw-side-cabin-recap-form"
          onSubmit={handleSubmitRecap}
        >
          <label
            className="block text-2xs font-medium text-app-muted"
            htmlFor="btw-recap-summary-input"
          >
            {t(m.recapReviewLabel)}
          </label>
          <textarea
            className="min-h-20 w-full resize-none rounded-lg border border-border bg-card px-2.5 py-2 text-xs text-foreground placeholder:text-app-placeholder focus-visible:border-app-field-focus focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            data-testid="btw-side-cabin-recap-input"
            disabled={recapMutation.isPending}
            id="btw-recap-summary-input"
            onChange={(event) => setRecapSummary(event.target.value)}
            onCompositionEnd={() => {
              recapComposingRef.current = false;
            }}
            onCompositionStart={() => {
              recapComposingRef.current = true;
            }}
            onKeyDown={handleRecapKeyDown}
            placeholder={t(m.recapReviewPlaceholder)}
            rows={3}
            value={recapSummary}
          />
          <div className="flex items-center justify-end gap-1.5">
            <Button
              className="min-h-11 md:min-h-8"
              data-voice-close=""
              disabled={recapMutation.isPending}
              onClick={() => setRecapReviewOpen(false)}
              size="compact"
              tone="ghost"
              type="button"
            >
              {t(m.recapCancelAction)}
            </Button>
            <Button
              className="min-h-11 md:min-h-8"
              data-testid="btw-side-cabin-recap-submit"
              data-voice-risk="never"
              disabled={recapMutation.isPending || !recapSummary.trim()}
              size="compact"
              tone="primary"
              type="submit"
            >
              {t(
                mainRunSteerable && cabinId
                  ? m.recapSubmitSteer
                  : m.recapSubmitToComposer,
              )}
            </Button>
          </div>
        </form>
      ) : null}

      <div className="shrink-0 border-t border-border bg-app-surface-soft px-3.5 py-2.5">
        {feedback ? (
          <p
            className={cn(
              "mb-2 flex items-center gap-1 text-xs",
              feedback.tone === "danger"
                ? "text-app-danger"
                : feedback.tone === "success"
                  ? "text-app-status-success-text"
                  : "text-app-muted",
            )}
            data-testid="btw-side-cabin-feedback"
            role={feedback.tone === "danger" ? "alert" : "status"}
          >
            {feedback.tone === "success" ? (
              <Icon icon={Tick02Icon} size={13} />
            ) : null}
            <span>{feedback.text}</span>
          </p>
        ) : null}

        <div className="mb-2 flex flex-wrap items-center gap-1.5">
          <Button
            aria-label={
              replyAuthor
                ? t(uxa.sendSideCabinToComposerTarget, {
                    agent: replyAuthor,
                  })
                : undefined
            }
            className="min-h-11 md:min-h-8"
            data-testid="btw-send-to-composer"
            data-voice-risk="never"
            disabled={!distillableText}
            onClick={() => handleSendToComposer()}
            size="compact"
            tone="secondary"
            type="button"
          >
            <Icon icon={ArrowTurnBackwardIcon} size={13} />
            <span>{t(m.sendToComposerAction)}</span>
          </Button>
          <Button
            aria-label={
              replyAuthor
                ? t(uxa.recapSideCabinTarget, {
                    agent: replyAuthor,
                  })
                : undefined
            }
            className="min-h-11 md:min-h-8"
            data-testid="btw-recap-and-steer"
            data-voice-risk="never"
            disabled={!distillableText && !cabinId}
            onClick={() => handleOpenRecapReview()}
            size="compact"
            tone="secondary"
            type="button"
          >
            <Icon icon={SentIcon} size={13} />
            <span>{t(m.recapAndSteerAction)}</span>
          </Button>
        </div>

        <form
          className="flex items-end gap-1.5"
          data-testid="btw-side-cabin-form"
          onSubmit={handleSendSubmit}
        >
          <textarea
            aria-label={t(m.inputLabel)}
            className="min-h-11 max-h-32 min-w-0 flex-1 resize-none rounded-xl border border-border bg-card px-3 py-2 text-xs text-foreground placeholder:text-app-placeholder focus-visible:border-app-field-focus focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            data-testid="btw-side-cabin-input"
            disabled={sendMutation.isPending}
            onChange={(event) => {
              setDraft(event.target.value);
              if (feedback) setFeedback(null);
            }}
            onCompositionEnd={() => {
              composingRef.current = false;
            }}
            onCompositionStart={() => {
              composingRef.current = true;
            }}
            onKeyDown={handleDraftKeyDown}
            placeholder={t(m.inputPlaceholder)}
            ref={inputRef}
            rows={2}
            value={draft}
          />
          <Button
            className="min-h-11 shrink-0 md:min-h-9"
            data-testid="btw-side-cabin-send"
            data-voice-risk="never"
            disabled={sendMutation.isPending || draft.trim().length === 0}
            size="compact"
            tone="primary"
            type="submit"
          >
            <Icon icon={SentIcon} size={14} />
            <span>
              {t(sendMutation.isPending ? m.sendingAction : m.sendAction)}
            </span>
          </Button>
        </form>
      </div>
    </aside>
  );
}
