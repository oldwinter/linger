// Inspired by yetone/alma (MIT License, Copyright (c) 2025-2026 yetone, commit b2511c5411ecae7a0f8262b4f86868805a6c8c7c)
import {
  useCallback,
  useLayoutEffect,
  useRef,
  useState,
  type MutableRefObject,
  type RefObject,
} from "react";

import { showToast } from "@/components/ui/toast-store";
import { useAirgap } from "@/features/airgap/airgap-context";
import { useRoomPrivacyChannelStatus } from "@/features/local-jury/room-privacy-channel-store";
import type { TeamHubMessageSkillReference } from "@/features/teamhub/teamhub-message-content";
import { useOptionalTeamHubRuntime } from "@/features/teamhub/teamhub-runtime";
import type { TeamHubActorRef } from "@/features/teamhub/teamhub-types";
import { useT } from "@/i18n/use-translation";
import type { RoomComposerDocumentReference } from "../../room-drafts";
import {
  isLocalModelUnavailableError,
  isPromptOptimizeAbortError,
  optimizeComposerPrompt,
  PROMPT_OPTIMIZE_MAX_CHARS,
  type PromptOptimizeRequest,
  type PromptOptimizeRunner,
} from "./prompt-optimize-client";
import { promptOptimizeMessages as m } from "./prompt-optimize-lingerx.messages";

export interface PromptOptimizeDraftTarget {
  readonly body: string;
  readonly bodyRef: RefObject<string>;
  readonly pendingCaretRef: MutableRefObject<number | null>;
  readonly selectedDocumentsRef: MutableRefObject<
    RoomComposerDocumentReference[]
  >;
  readonly selectedMentionsRef: MutableRefObject<TeamHubActorRef[]>;
  readonly selectedMentionTokensRef: MutableRefObject<Record<string, string>>;
  readonly selectedSkillsRef: MutableRefObject<TeamHubMessageSkillReference[]>;
  readonly textareaRef: RefObject<HTMLTextAreaElement | null>;
  readonly updateBody: (nextBody: string) => void;
}

export interface PromptOptimizeUndoSnapshot {
  readonly appliedBody: string;
  readonly body: string;
  readonly documentReferences: readonly RoomComposerDocumentReference[];
  readonly mentions: readonly TeamHubActorRef[];
  readonly mentionTokens: Readonly<Record<string, string>>;
  readonly scopeKey: string;
  readonly selectionEnd: number;
  readonly selectionStart: number;
  readonly skillReferences: readonly TeamHubMessageSkillReference[];
}

function buildPromptOptimizeScopeKey(
  tenantId: string | undefined,
  roomId: string | undefined,
): string {
  return `${tenantId ?? ""}\0${roomId ?? ""}`;
}

export interface UsePromptOptimizeInput {
  readonly disabled: boolean;
  readonly draft: PromptOptimizeDraftTarget;
  readonly enabled: boolean;
  readonly getSelectionElement?: () => HTMLTextAreaElement | null;
  readonly mode?: PromptOptimizeRequest["mode"];
  readonly roomId?: string;
  /** Optional runner override for isolated tests and visual stories. */
  readonly runner?: PromptOptimizeRunner;
  readonly tenantId?: string;
}

export interface PromptOptimizeState {
  readonly available: boolean;
  readonly canUndo: boolean;
  readonly cancel: () => void;
  readonly disabled: boolean;
  readonly handleDraftEdited: () => void;
  readonly hasDraft: boolean;
  readonly liveAnnouncement: string;
  readonly localOnlyForced: boolean;
  readonly optimize: () => void;
  readonly optimizing: boolean;
  readonly resetAfterSend: () => void;
  readonly undo: () => void;
}

/**
 * Stateless composer prompt-refinement state machine:
 * - Monotonic generation guard (`gen`) discards late/stale responses;
 * - Second click while in-flight immediately aborts;
 * - In-flight user edits or sends prevent overwriting the current draft;
 * - 1-click Undo restores original draft text, mentions, document/skill
 *   references, and caret/selection range;
 * - Automatically clears Undo when the user manually edits or sends.
 */
export function usePromptOptimize({
  disabled,
  draft,
  enabled,
  getSelectionElement,
  mode = "chat",
  roomId,
  runner,
  tenantId,
}: UsePromptOptimizeInput): PromptOptimizeState {
  const t = useT();
  const runtime = useOptionalTeamHubRuntime();
  const airgap = useAirgap();
  const privacyChannel = useRoomPrivacyChannelStatus(roomId);

  const scopeKey = buildPromptOptimizeScopeKey(tenantId, roomId);
  const [prevScopeKey, setPrevScopeKey] = useState(scopeKey);
  const [optimizing, setOptimizing] = useState(false);
  const [undoSnapshot, setUndoSnapshot] =
    useState<PromptOptimizeUndoSnapshot | null>(null);
  const [liveAnnouncement, setLiveAnnouncement] = useState("");

  // Synchronously drop previous room/tenant undo and in-flight UI state during
  // render so Room A's snapshot can never surface or restore inside Room B.
  if (prevScopeKey !== scopeKey) {
    setPrevScopeKey(scopeKey);
    setUndoSnapshot(null);
    setOptimizing(false);
    setLiveAnnouncement("");
  }

  const genRef = useRef(0);
  const scopeKeyRef = useRef(scopeKey);
  const abortRef = useRef<AbortController | null>(null);
  const sentDraftRef = useRef<string | null>(null);
  const getSelectionElementRef = useRef(getSelectionElement);
  useLayoutEffect(() => {
    getSelectionElementRef.current = getSelectionElement;
  }, [getSelectionElement]);

  const canRun = Boolean(
    enabled && (runner || (runtime?.client.api && tenantId)),
  );
  const localOnlyForced = Boolean(
    airgap.enabled || privacyChannel?.kind === "local",
  );
  const hasDraft = draft.body.trim().length > 0;
  const activeUndoSnapshot =
    undoSnapshot &&
    undoSnapshot.scopeKey === scopeKey &&
    undoSnapshot.appliedBody === draft.body
      ? undoSnapshot
      : null;

  const abortInFlight = useCallback(() => {
    genRef.current += 1;
    sentDraftRef.current = null;
    if (abortRef.current) {
      abortRef.current.abort();
      abortRef.current = null;
    }
    setOptimizing(false);
  }, []);

  // Synchronously bind scopeKeyRef and invalidate/abort any in-flight work
  // whenever (tenantId, roomId) changes or on unmount.
  useLayoutEffect(() => {
    scopeKeyRef.current = scopeKey;
    return () => {
      genRef.current += 1;
      sentDraftRef.current = null;
      abortRef.current?.abort();
      abortRef.current = null;
    };
  }, [scopeKey]);

  const cancel = useCallback(() => {
    if (!abortRef.current && !optimizing) return;
    abortInFlight();
    setLiveAnnouncement(t(m.statusCanceled));
  }, [abortInFlight, optimizing, t]);

  const handleDraftEdited = useCallback(() => {
    if (abortRef.current || optimizing) {
      abortInFlight();
    }
    if (undoSnapshot !== null) {
      setUndoSnapshot(null);
    }
  }, [abortInFlight, optimizing, undoSnapshot]);

  const resetAfterSend = useCallback(() => {
    if (abortRef.current || optimizing) {
      abortInFlight();
    }
    setUndoSnapshot(null);
  }, [abortInFlight, optimizing]);

  const applySelectionAfterRender = useCallback(
    (start: number, end: number) => {
      queueMicrotask(() => {
        const element =
          getSelectionElementRef.current?.() ?? draft.textareaRef.current;
        if (!element) return;
        const max = element.value.length;
        const safeStart = Math.max(0, Math.min(start, max));
        const safeEnd = Math.max(safeStart, Math.min(end, max));
        element.setSelectionRange(safeStart, safeEnd);
      });
    },
    [draft.textareaRef],
  );

  const undo = useCallback(() => {
    if (
      !activeUndoSnapshot ||
      activeUndoSnapshot.scopeKey !== scopeKey ||
      activeUndoSnapshot.scopeKey !== scopeKeyRef.current ||
      optimizing ||
      disabled
    ) {
      return;
    }
    draft.selectedMentionsRef.current = [...activeUndoSnapshot.mentions];
    draft.selectedMentionTokensRef.current = {
      ...activeUndoSnapshot.mentionTokens,
    };
    draft.selectedDocumentsRef.current =
      activeUndoSnapshot.documentReferences.map((ref) => ({ ...ref }));
    draft.selectedSkillsRef.current = activeUndoSnapshot.skillReferences.map(
      (ref) => ({ ...ref }),
    );
    draft.pendingCaretRef.current = activeUndoSnapshot.selectionEnd;
    draft.updateBody(activeUndoSnapshot.body);
    applySelectionAfterRender(
      activeUndoSnapshot.selectionStart,
      activeUndoSnapshot.selectionEnd,
    );
    setUndoSnapshot(null);
    setLiveAnnouncement(t(m.statusRestored));
  }, [
    activeUndoSnapshot,
    applySelectionAfterRender,
    disabled,
    draft,
    optimizing,
    scopeKey,
    t,
  ]);

  const optimize = useCallback(() => {
    if (optimizing) {
      cancel();
      return;
    }
    if (!canRun || disabled) return;
    const sentDraft = draft.bodyRef.current;
    if (!sentDraft.trim()) return;
    if (sentDraft.length > PROMPT_OPTIMIZE_MAX_CHARS) {
      showToast({
        message: t(m.promptTooLongToast, {
          limit: PROMPT_OPTIMIZE_MAX_CHARS.toLocaleString(),
        }),
        tone: "neutral",
      });
      return;
    }

    const requestScopeKey = scopeKey;
    const activeElement =
      getSelectionElementRef.current?.() ?? draft.textareaRef.current;
    const selectionStart = activeElement?.selectionStart ?? sentDraft.length;
    const selectionEnd = activeElement?.selectionEnd ?? sentDraft.length;
    const capturedSnapshot: Omit<PromptOptimizeUndoSnapshot, "appliedBody"> = {
      body: sentDraft,
      mentions: [...draft.selectedMentionsRef.current],
      mentionTokens: { ...draft.selectedMentionTokensRef.current },
      documentReferences: draft.selectedDocumentsRef.current.map((ref) => ({
        ...ref,
      })),
      scopeKey: requestScopeKey,
      skillReferences: draft.selectedSkillsRef.current.map((ref) => ({
        ...ref,
      })),
      selectionStart,
      selectionEnd,
    };

    const controller = new AbortController();
    const gen = ++genRef.current;
    abortRef.current = controller;
    sentDraftRef.current = sentDraft;
    setUndoSnapshot(null);
    setOptimizing(true);
    setLiveAnnouncement(t(m.statusRefining));

    const payload: PromptOptimizeRequest = {
      prompt: sentDraft,
      ...(roomId ? { room_id: roomId } : {}),
      mode,
      ...(localOnlyForced ? { local_only: true } : {}),
    };

    const execute = runner
      ? runner(payload, controller.signal)
      : optimizeComposerPrompt(
          runtime!.client.api,
          tenantId!,
          payload,
          controller.signal,
        );

    void execute.then(
      (result) => {
        if (gen !== genRef.current || scopeKeyRef.current !== requestScopeKey) {
          return;
        }
        abortRef.current = null;
        sentDraftRef.current = null;
        setOptimizing(false);

        // Guard against any concurrent edit or send while the request was in flight.
        if (draft.bodyRef.current !== sentDraft) {
          return;
        }

        const refined = result?.prompt ?? "";
        if (!refined.trim() || refined === sentDraft) {
          showToast({ message: t(m.noChangesToast), tone: "neutral" });
          return;
        }

        // Keep structured references attached before applying the refined body so
        // highlights and reference payloads remain intact without losing metadata.
        draft.selectedMentionsRef.current = [...capturedSnapshot.mentions];
        draft.selectedMentionTokensRef.current = {
          ...capturedSnapshot.mentionTokens,
        };
        draft.selectedDocumentsRef.current =
          capturedSnapshot.documentReferences.map((ref) => ({ ...ref }));
        draft.selectedSkillsRef.current = capturedSnapshot.skillReferences.map(
          (ref) => ({ ...ref }),
        );
        draft.pendingCaretRef.current = refined.length;
        draft.updateBody(refined);
        applySelectionAfterRender(refined.length, refined.length);
        setUndoSnapshot({
          ...capturedSnapshot,
          appliedBody: refined,
        });
        setLiveAnnouncement(t(m.statusRefined));
      },
      (error: unknown) => {
        if (gen !== genRef.current || scopeKeyRef.current !== requestScopeKey) {
          return;
        }
        abortRef.current = null;
        sentDraftRef.current = null;
        setOptimizing(false);

        if (controller.signal.aborted || isPromptOptimizeAbortError(error)) {
          return;
        }
        if (isLocalModelUnavailableError(error)) {
          showToast({
            message: t(
              airgap.enabled
                ? m.localModelRequiredToast
                : m.privacyLocalModelRequiredToast,
            ),
            tone: "neutral",
          });
          return;
        }
        showToast({ message: t(m.failedToast), tone: "danger" });
      },
    );
  }, [
    airgap.enabled,
    applySelectionAfterRender,
    canRun,
    cancel,
    disabled,
    draft,
    localOnlyForced,
    mode,
    optimizing,
    roomId,
    runner,
    runtime,
    scopeKey,
    t,
    tenantId,
  ]);

  return {
    available: canRun,
    canUndo: Boolean(activeUndoSnapshot) && !optimizing,
    cancel,
    disabled,
    handleDraftEdited,
    hasDraft,
    liveAnnouncement,
    localOnlyForced,
    optimize,
    optimizing,
    resetAfterSend,
    undo,
  };
}
