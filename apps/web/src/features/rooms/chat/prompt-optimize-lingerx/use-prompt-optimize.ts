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
import { findEveryoneMentionMatches } from "@/features/teamhub/everyone-mention";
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

export interface PromptOptimizeResolvedReferences {
  readonly documentReferences: readonly RoomComposerDocumentReference[];
  readonly selectedMentions: readonly TeamHubActorRef[];
  readonly skillReferences: readonly TeamHubMessageSkillReference[];
}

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
  readonly resolveReferences: (
    nextBody: string,
  ) => PromptOptimizeResolvedReferences;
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
  resolveReferences,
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
  const latestDraft = useRef(draft);
  const latestResolveReferences = useRef(resolveReferences);
  const selection = useRef<{
    body: string;
    end: number;
    focus?: boolean;
    start: number;
  } | null>(null);
  useLayoutEffect(() => {
    latestDraft.current = draft;
    latestResolveReferences.current = resolveReferences;
    const next = selection.current;
    if (!next || next.body !== draft.body) return;
    selection.current = null;
    const editor = getSelectionElement?.() ?? draft.textareaRef.current;
    if (!editor) return;
    const max = editor.value.length;
    const safeStart = Math.max(0, Math.min(next.start, max));
    const safeEnd = Math.max(safeStart, Math.min(next.end, max));
    if (next.focus) {
      editor.focus({ preventScroll: true });
    }
    editor.setSelectionRange(safeStart, safeEnd);
  }, [draft, getSelectionElement, resolveReferences]);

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
    selection.current = null;
    genRef.current += 1;
    sentDraftRef.current = null;
    if (abortRef.current) {
      abortRef.current.abort();
      abortRef.current = null;
    }
    setOptimizing(false);
    setLiveAnnouncement("");
  }, []);

  // Picker, history, paste and imperative resets can bypass onChange.
  useLayoutEffect(() => {
    if (
      sentDraftRef.current !== null &&
      (sentDraftRef.current !== draft.body || disabled || !canRun)
    ) {
      abortInFlight();
    }
    if (undoSnapshot && undoSnapshot.appliedBody !== draft.body) {
      setUndoSnapshot(null);
      setLiveAnnouncement("");
    }
  }, [abortInFlight, canRun, disabled, draft.body, undoSnapshot]);

  // Synchronously bind scopeKeyRef and invalidate/abort any in-flight work
  // whenever (tenantId, roomId) changes or on unmount.
  useLayoutEffect(() => {
    scopeKeyRef.current = scopeKey;
    return () => {
      selection.current = null;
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
    selection.current = null;
    if (abortRef.current || optimizing) {
      abortInFlight();
    }
    if (undoSnapshot !== null) {
      setUndoSnapshot(null);
      setLiveAnnouncement("");
    }
  }, [abortInFlight, optimizing, undoSnapshot]);

  const resetAfterSend = useCallback(() => {
    selection.current = null;
    if (abortRef.current || optimizing) {
      abortInFlight();
    }
    setUndoSnapshot(null);
    setLiveAnnouncement("");
  }, [abortInFlight, optimizing]);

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
    selection.current = {
      body: activeUndoSnapshot.body,
      end: activeUndoSnapshot.selectionEnd,
      focus: true,
      start: activeUndoSnapshot.selectionStart,
    };
    draft.updateBody(activeUndoSnapshot.body);
    setUndoSnapshot(null);
    setLiveAnnouncement(t(m.statusRestored));
  }, [activeUndoSnapshot, disabled, draft, optimizing, scopeKey, t]);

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
    const activeElement = getSelectionElement?.() ?? draft.textareaRef.current;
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
        setLiveAnnouncement("");

        // Guard against any concurrent edit or send while the request was in flight.
        if (draft.bodyRef.current !== sentDraft) {
          return;
        }

        const refined = result?.prompt ?? "";
        if (!refined.trim() || refined === sentDraft) {
          showToast({ message: t(m.noChangesToast), tone: "neutral" });
          return;
        }

        // Only the editor knows full actor names, disambiguated tokens,
        // document occurrences and which Agent each Skill belongs to.
        const current = latestDraft.current;
        const resolved = latestResolveReferences.current(refined);
        const broadcasts = findEveryoneMentionMatches(sentDraft);
        const nextBroadcasts = findEveryoneMentionMatches(refined);
        const referencesMismatch =
          resolved.selectedMentions.length !==
            capturedSnapshot.mentions.length ||
          resolved.selectedMentions.some(
            (mention, index) =>
              mention.id !== capturedSnapshot.mentions[index]?.id ||
              mention.tenant_id !== capturedSnapshot.mentions[index]?.tenant_id,
          ) ||
          resolved.documentReferences.length !==
            capturedSnapshot.documentReferences.length ||
          resolved.documentReferences.some(
            (ref, index) =>
              ref.documentId !==
                capturedSnapshot.documentReferences[index]?.documentId ||
              ref.token !== capturedSnapshot.documentReferences[index]?.token ||
              (ref.occurrence ?? 0) !==
                (capturedSnapshot.documentReferences[index]?.occurrence ?? 0),
          ) ||
          resolved.skillReferences.length !==
            capturedSnapshot.skillReferences.length ||
          resolved.skillReferences.some(
            (ref, index) =>
              ref.target !== capturedSnapshot.skillReferences[index]?.target ||
              ref.skillId !==
                capturedSnapshot.skillReferences[index]?.skillId ||
              ref.manifestVersion !==
                capturedSnapshot.skillReferences[index]?.manifestVersion ||
              ref.token !== capturedSnapshot.skillReferences[index]?.token,
          );
        if (
          referencesMismatch ||
          broadcasts.length !== nextBroadcasts.length ||
          broadcasts.some(
            (match, index) => match.token !== nextBroadcasts[index]?.token,
          )
        ) {
          showToast({ message: t(m.failedToast), tone: "neutral" });
          return;
        }

        selection.current = {
          body: refined,
          start: refined.length,
          end: refined.length,
        };
        current.updateBody(refined);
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
        setLiveAnnouncement("");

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
    canRun,
    cancel,
    disabled,
    draft,
    getSelectionElement,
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
