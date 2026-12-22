import {
  ArrowUp02Icon,
  Cancel01Icon,
  File01Icon,
  PlusSignIcon,
  RefreshIcon,
} from "@hugeicons/core-free-icons";
import {
  type ChangeEvent,
  type ClipboardEvent,
  type DragEvent,
  type FormEvent,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";

import { Icon } from "@/components/ui/icon";
import {
  type TeamHubCompositionAttachmentInput,
  useOptionalTeamHubRuntime,
} from "@/features/teamhub/teamhub-runtime";
import type { TeamHubMessageDeliveryMode } from "@/features/teamhub/teamhub-types";
import { useTranslation } from "@/i18n/use-translation";
import { cn } from "@/lib/cn";
import { isImeComposition } from "@/lib/ime";

import {
  type ComposerAttachment,
  composerAttachmentStore,
} from "../../chat/composer-attachment-drafts";
import { roomMessageSender } from "../../chat/room-message-sender";
import {
  filesFromClipboard,
  useComposerAttachments,
} from "../../chat/use-composer-attachments";
import { releaseLocalImage } from "../../files/local-message-images";
import { useInterfaceMode } from "../../interface-mode/workspace-context";
import {
  type ActivityPopoverDraft,
  type ActivityPopoverDraftTarget,
  activityPopoverAttachmentKey,
  beginActivityPopoverSubmit,
  buildActivityPopoverRequestFingerprint,
  bumpActivityPopoverDraftVersion,
  clearActivityPopoverDraftIfUnchanged,
  deleteActivityPopoverAttachmentRoom,
  endActivityPopoverSubmit,
  getActivityPopoverAttachmentRoom,
  getActivityPopoverDraft,
  isActivityPopoverSubmitting,
  pruneActivityPopoverDraftIfEmpty,
  resolveActivityPopoverIdempotencyKey,
  setActivityPopoverAttachmentRoom,
  setActivityPopoverDraft,
  useActivityPopoverDraft,
} from "./activity-popover-drafts";
import { formatPopoverError } from "./activity-popover-types";
import { activityPopoverMessages as pm } from "./activity-popover.messages";
import {
  PopoverDictationMicButton,
  PopoverDictationStatusStrip,
} from "./popover-dictation-bar";
import {
  appendDictationText,
  usePopoverDictation,
} from "./use-popover-dictation";

export interface ActivityPopoverFinalRequestPayload {
  readonly attachmentIds?: readonly string[];
  readonly body: string;
  readonly contextMessageIds?: readonly string[];
  readonly deliveryMode?: TeamHubMessageDeliveryMode;
  readonly kind: "room_message" | "suggestion_comment" | "work_item_comment";
  readonly mentionIds?: readonly string[];
  readonly targetId: string;
}

export interface ActivityPopoverComposerSubmitPayload {
  readonly attachments: TeamHubCompositionAttachmentInput[];
  readonly body: string;
  readonly deliveryMode: TeamHubMessageDeliveryMode;
  readonly idempotencyKey: string;
  readonly noteOnly: boolean;
  readonly resolveIdempotencyKey: (
    finalRequest: ActivityPopoverFinalRequestPayload,
  ) => string;
  readonly targetRoomId?: string;
}

export interface ActivityPopoverComposerProps {
  readonly attachmentRoomId?: string;
  readonly canSendToRoom?: boolean;
  readonly dictationRoomId?: string;
  readonly disabled?: boolean;
  readonly helperHint?: string;
  readonly itemKey: string;
  readonly lockDraftTarget?: boolean;
  readonly noteOnlyHelperHint?: string;
  readonly onSubmit: (
    payload: ActivityPopoverComposerSubmitPayload,
  ) => Promise<void>;
  readonly placeholder: string;
  readonly placeholderNoteOnly?: string;
  readonly showDeliveryModeToggle?: boolean;
  readonly showNoteOnlyToggle?: boolean;
  readonly submitLabel?: string;
  readonly targetRoomId?: string;
  readonly tenantId?: string;
}

function computeLiveComposerState(params: {
  readonly attachmentRoomId?: string;
  readonly canSendToRoom: boolean;
  readonly canUploadClient: boolean;
  readonly disabled: boolean;
  readonly draft: ActivityPopoverDraft;
  readonly itemKey: string;
  readonly lockDraftTarget: boolean;
  readonly selectedFiles: readonly ComposerAttachment[];
  readonly showNoteOnlyToggle: boolean;
  readonly submitting: boolean;
  readonly targetRoomId?: string;
}) {
  const resolvedDefaultRoomId = params.targetRoomId ?? params.attachmentRoomId;
  const lockedTarget = params.lockDraftTarget
    ? params.draft.lockedTarget
    : undefined;

  // If the user started typing while forced into Note only (e.g. before
  // origin_room_id loaded), preserve Note only even after canSendToRoom flips
  // to true until the user explicitly toggles the switch.
  const effectiveNoteOnly = params.showNoteOnlyToggle
    ? lockedTarget?.mode === "note"
      ? true
      : lockedTarget?.mode === "room"
        ? false
        : !params.canSendToRoom || params.draft.noteOnly
    : false;

  // Independent persistent origin room lock: never overwritten by toggling
  // "Note only" on/off or deleting attachments while draft content remains.
  const persistentLockedRoomId = params.lockDraftTarget
    ? (params.draft.originLockedRoomId ??
      (lockedTarget?.mode === "room" ? lockedTarget.roomId : undefined))
    : undefined;

  const hasRoomTargetChanged = Boolean(
    params.lockDraftTarget &&
    !effectiveNoteOnly &&
    persistentLockedRoomId &&
    persistentLockedRoomId !== resolvedDefaultRoomId,
  );

  const effectiveTargetRoomId = effectiveNoteOnly
    ? undefined
    : hasRoomTargetChanged
      ? persistentLockedRoomId
      : resolvedDefaultRoomId;

  const canUploadForCurrentTarget = Boolean(
    !effectiveNoteOnly &&
    !hasRoomTargetChanged &&
    !params.disabled &&
    !params.submitting &&
    params.canSendToRoom &&
    params.attachmentRoomId &&
    effectiveTargetRoomId === params.attachmentRoomId &&
    params.canUploadClient,
  );

  const crossRoomAttachments = params.selectedFiles.filter((file) => {
    const stagedRoomId = getActivityPopoverAttachmentRoom(
      params.itemKey,
      file.clientId,
    );
    if (!stagedRoomId) return false;
    if (effectiveTargetRoomId && stagedRoomId !== effectiveTargetRoomId) {
      return true;
    }
    if (
      !effectiveNoteOnly &&
      resolvedDefaultRoomId &&
      stagedRoomId !== resolvedDefaultRoomId
    ) {
      return true;
    }
    return false;
  });

  const hasCrossRoomAttachments =
    !effectiveNoteOnly && crossRoomAttachments.length > 0;
  const targetConflictActive = hasRoomTargetChanged || hasCrossRoomAttachments;
  const attachmentEnabled =
    canUploadForCurrentTarget && !hasCrossRoomAttachments;

  const hasUploadingAttachment = params.selectedFiles.some(
    (file) => file.status === "uploading",
  );
  const hasFailedAttachment = params.selectedFiles.some(
    (file) => file.status === "failed",
  );
  const hasUnsupportedAttachments =
    params.selectedFiles.length > 0 &&
    (effectiveNoteOnly || !params.canSendToRoom || !params.attachmentRoomId);

  const readyAttachments: TeamHubCompositionAttachmentInput[] = [];
  if (
    !effectiveNoteOnly &&
    !hasUnsupportedAttachments &&
    !hasCrossRoomAttachments
  ) {
    for (const file of params.selectedFiles) {
      if (file.status === "ready") {
        readyAttachments.push({ clientId: file.clientId, file: file.file });
      }
    }
  }

  const canSubmit =
    !params.disabled &&
    !params.submitting &&
    !targetConflictActive &&
    !hasUnsupportedAttachments &&
    !hasUploadingAttachment &&
    !hasFailedAttachment &&
    (params.draft.text.trim().length > 0 || readyAttachments.length > 0);

  return {
    attachmentEnabled,
    canSubmit,
    canUploadForCurrentTarget,
    crossRoomAttachments,
    effectiveNoteOnly,
    effectiveTargetRoomId,
    hasCrossRoomAttachments,
    hasFailedAttachment,
    hasRoomTargetChanged,
    hasUnsupportedAttachments,
    hasUploadingAttachment,
    persistentLockedRoomId,
    readyAttachments,
    resolvedDefaultRoomId,
    targetConflictActive,
  };
}

/**
 * Orca-style persistent bottom composer for the Activity Popover.
 * Derives every upload and submit guard synchronously from the authoritative
 * draft/attachment stores (eliminating same-tick stale-closure/stale-ref
 * windows without any render-phase ref mutation), binds Idempotency-Keys to
 * the final outgoing payload, freezes mutations while submitting, and redacts
 * errors dynamically at render time.
 */
export function ActivityPopoverComposer({
  attachmentRoomId,
  canSendToRoom = true,
  dictationRoomId,
  disabled = false,
  helperHint,
  itemKey,
  lockDraftTarget = true,
  noteOnlyHelperHint,
  onSubmit,
  placeholder,
  placeholderNoteOnly,
  showDeliveryModeToggle = false,
  showNoteOnlyToggle = false,
  submitLabel,
  targetRoomId,
  tenantId,
}: ActivityPopoverComposerProps) {
  const { t } = useTranslation();
  const runtime = useOptionalTeamHubRuntime();
  const interfaceMode = useInterfaceMode();
  const isSimpleMode = Boolean(interfaceMode?.simple);
  const { draft, submitting, update } = useActivityPopoverDraft(itemKey);
  const [submitErrorCause, setSubmitErrorCause] = useState<unknown>(null);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const micButtonRef = useRef<HTMLButtonElement>(null);
  // Monotonic human-edit generation: incremented on every manual text edit or
  // clear so active dictation is cancelled and late voice callbacks never
  // backfill cleared or manually rewritten text.
  const userEditGenerationRef = useRef(0);
  // Frozen target route snapshot captured synchronously when dictation starts
  // so empty-draft dictation started in work room W can NEVER silently lock to
  // origin room O if an SSE task completion switches the default room mid-run.
  const dictationFrozenTargetRef = useRef<{
    readonly canSendToRoom: boolean;
    readonly editGeneration: number;
    readonly itemKey: string;
    readonly mode: "chat" | "note";
    readonly resolvedDefaultRoomId: string | undefined;
    readonly targetRoomId: string | undefined;
  } | null>(null);

  const sender = useMemo(
    () => (runtime?.client ? roomMessageSender(runtime.client) : null),
    [runtime?.client],
  );
  const canUploadClient = Boolean(
    runtime?.client &&
    typeof runtime.client.uploadMessageAttachment === "function",
  );
  const attachmentDraftKey = activityPopoverAttachmentKey(itemKey);

  // Authoritative synchronous store snapshot used at the front of EVERY event
  // handler and upload callback so same-tick native DOM events (e.g. toggling
  // "Note only" immediately followed by Send or Paste) NEVER observe stale
  // render closures or deferred effect refs.
  const readLive = () => {
    const liveDraft = getActivityPopoverDraft(itemKey);
    const liveSubmitting = isActivityPopoverSubmitting(itemKey);
    const liveFiles =
      composerAttachmentStore(attachmentDraftKey).attachments.current;
    const state = computeLiveComposerState({
      attachmentRoomId,
      canSendToRoom,
      canUploadClient,
      disabled,
      draft: liveDraft,
      itemKey,
      lockDraftTarget,
      selectedFiles: liveFiles,
      showNoteOnlyToggle,
      submitting: liveSubmitting,
      targetRoomId,
    });
    return {
      draft: liveDraft,
      files: liveFiles,
      state,
      submitting: liveSubmitting,
    };
  };

  // Initial pass for render-time hook wiring (selectedFiles comes from the
  // store immediately below and feeds the full derived UI state).
  const initialState = computeLiveComposerState({
    attachmentRoomId,
    canSendToRoom,
    canUploadClient,
    disabled,
    draft,
    itemKey,
    lockDraftTarget,
    selectedFiles: [],
    showNoteOnlyToggle,
    submitting,
    targetRoomId,
  });

  const attachments = useComposerAttachments({
    attachmentDraftKey,
    attachmentEnabled: initialState.canUploadForCurrentTarget,
    disabled: disabled || submitting || initialState.hasRoomTargetChanged,
    onCancelAttachment: sender
      ? ({ attachmentClientId, idempotencyKey }) => {
          const originRoomId =
            getActivityPopoverAttachmentRoom(itemKey, attachmentClientId) ??
            readLive().state.effectiveTargetRoomId;
          if (!originRoomId) return Promise.resolve();
          return sender.cancelAttachment({
            attachmentClientId,
            idempotencyKey,
            roomId: originRoomId,
          });
        }
      : undefined,
    onStageAttachment: sender
      ? ({ attachment, idempotencyKey, onProgress, signal }) => {
          const live = readLive();
          const liveTargetRoomId = live.state.effectiveTargetRoomId;
          const stagedRoomId = getActivityPopoverAttachmentRoom(
            itemKey,
            attachment.clientId,
          );
          if (
            !live.state.attachmentEnabled ||
            live.state.targetConflictActive ||
            !liveTargetRoomId ||
            (stagedRoomId && stagedRoomId !== liveTargetRoomId)
          ) {
            return Promise.reject(
              new Error(t(pm.attachmentUploadFailedSimple)),
            );
          }
          setActivityPopoverAttachmentRoom(
            itemKey,
            attachment.clientId,
            liveTargetRoomId,
          );
          return sender.stageAttachment({
            attachment,
            idempotencyKey,
            onProgress,
            roomId: liveTargetRoomId,
            signal,
          });
        }
      : undefined,
    submitting,
    voiceModeEntered: false,
  });

  const viewState = computeLiveComposerState({
    attachmentRoomId,
    canSendToRoom,
    canUploadClient,
    disabled,
    draft,
    itemKey,
    lockDraftTarget,
    selectedFiles: attachments.selectedFiles,
    showNoteOnlyToggle,
    submitting,
    targetRoomId,
  });

  const {
    attachmentEnabled,
    canSubmit,
    effectiveNoteOnly,
    effectiveTargetRoomId,
    hasCrossRoomAttachments,
    hasRoomTargetChanged,
    hasUnsupportedAttachments,
    resolvedDefaultRoomId,
    targetConflictActive,
  } = viewState;

  const resolvedDictationRoomId =
    dictationRoomId ?? targetRoomId ?? attachmentRoomId;
  // Scope dictation lifecycle to item, note/chat mode, room eligibility, AND
  // resolved target rooms so any W -> O target drift aborts immediately.
  const dictationContextKey = `${itemKey}::${effectiveNoteOnly ? "note" : "chat"}::${canSendToRoom ? "1" : "0"}::${effectiveTargetRoomId ?? ""}::${resolvedDefaultRoomId ?? ""}`;
  const dictationDisabled = disabled || submitting || targetConflictActive;

  const returnFocusToComposer = useCallback(() => {
    const textarea = textareaRef.current;
    if (textarea?.isConnected && !textarea.disabled) {
      textarea.focus({ preventScroll: true });
      return;
    }
    const mic = micButtonRef.current;
    if (mic?.isConnected && !mic.disabled) {
      mic.focus({ preventScroll: true });
    }
  }, []);

  const dictation = usePopoverDictation({
    contextKey: dictationContextKey,
    disabled: dictationDisabled,
    getEditGeneration: () => userEditGenerationRef.current,
    isSimpleMode,
    onAppendText: (spoken) => {
      const live = readLive();
      const frozen = dictationFrozenTargetRef.current;
      if (
        live.submitting ||
        disabled ||
        live.state.targetConflictActive ||
        !frozen ||
        frozen.itemKey !== itemKey ||
        frozen.editGeneration !== userEditGenerationRef.current ||
        frozen.mode !== (live.state.effectiveNoteOnly ? "note" : "chat") ||
        frozen.canSendToRoom !== canSendToRoom ||
        frozen.targetRoomId !== live.state.effectiveTargetRoomId ||
        frozen.resolvedDefaultRoomId !== live.state.resolvedDefaultRoomId
      ) {
        dictationFrozenTargetRef.current = null;
        dictation.cancelIfActive();
        return;
      }
      const nextText = appendDictationText(live.draft.text, spoken);
      if (nextText === live.draft.text) return;
      applyDictatedText(nextText, frozen);
    },
    onRunStart: () => {
      const live = readLive();
      dictationFrozenTargetRef.current = {
        canSendToRoom,
        editGeneration: userEditGenerationRef.current,
        itemKey,
        mode: live.state.effectiveNoteOnly ? "note" : "chat",
        resolvedDefaultRoomId: live.state.resolvedDefaultRoomId,
        targetRoomId: live.state.effectiveTargetRoomId,
      };
    },
    roomId: resolvedDictationRoomId,
    tenantId,
  });

  // Clear frozen dictation snapshot whenever contextKey changes or dictation
  // becomes blocked so a drifted session can never reuse an old target lock.
  useEffect(() => {
    return () => {
      dictationFrozenTargetRef.current = null;
    };
  }, [dictationContextKey, dictationDisabled]);

  // Backfill origin room metadata for any attachment staged before room
  // tracking (e.g. seeded tests) only while the target has not drifted.
  useEffect(() => {
    if (!effectiveTargetRoomId || hasRoomTargetChanged || effectiveNoteOnly) {
      return;
    }
    for (const file of attachments.selectedFiles) {
      if (!getActivityPopoverAttachmentRoom(itemKey, file.clientId)) {
        setActivityPopoverAttachmentRoom(
          itemKey,
          file.clientId,
          effectiveTargetRoomId,
        );
      }
    }
  }, [
    attachments.selectedFiles,
    effectiveNoteOnly,
    effectiveTargetRoomId,
    hasRoomTargetChanged,
    itemKey,
  ]);

  const hasDraftContent =
    draft.text.trim().length > 0 || attachments.selectedFiles.length > 0;

  // Track attachment mutations so draft version advances whenever files are
  // added or removed outside an active submission, preventing a late callback
  // from wiping newly attached files.
  const prevAttachmentSigRef = useRef<string | null>(null);
  const currentAttachmentSig = attachments.selectedFiles
    .map((file) => `${file.clientId}:${file.status}`)
    .join("|");
  useEffect(() => {
    if (
      !submitting &&
      prevAttachmentSigRef.current !== null &&
      prevAttachmentSigRef.current !== currentAttachmentSig
    ) {
      bumpActivityPopoverDraftVersion(itemKey);
    }
    prevAttachmentSigRef.current = currentAttachmentSig;
  }, [currentAttachmentSig, itemKey, submitting]);

  // Reset attachment signature tracking when switching items so switching items
  // doesn't falsely bump the newly selected item's draft version.
  useEffect(() => {
    prevAttachmentSigRef.current = null;
    setSubmitErrorCause(null);
  }, [itemKey]);

  // Clear stale target locks ONLY once the user empties both text and attachments.
  useEffect(() => {
    if (
      !submitting &&
      !hasDraftContent &&
      (draft.lockedTarget !== undefined ||
        draft.originLockedRoomId !== undefined)
    ) {
      update({ lockedTarget: undefined, originLockedRoomId: undefined });
    }
  }, [
    draft.lockedTarget,
    draft.originLockedRoomId,
    hasDraftContent,
    submitting,
    update,
  ]);

  const resizeTextarea = useCallback(() => {
    const el = textareaRef.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = `${Math.min(el.scrollHeight, 140)}px`;
  }, []);

  useEffect(() => {
    resizeTextarea();
  }, [draft.text, itemKey, resizeTextarea]);

  const buildCurrentTargetLock = (
    noteOnly: boolean,
    defaultRoomId: string | undefined,
  ): ActivityPopoverDraftTarget | undefined => {
    if (!lockDraftTarget) return undefined;
    if (noteOnly) return { mode: "note" };
    return defaultRoomId
      ? { mode: "room", roomId: defaultRoomId }
      : { mode: "note" };
  };

  const handleRemoveAttachment = (file: ComposerAttachment) => {
    const live = readLive();
    if (live.submitting) return;
    const prevIntentKey = attachments.attachmentIntentKeyRef.current;
    attachments.removeAttachment(file);
    releaseLocalImage(file.file);
    deleteActivityPopoverAttachmentRoom(itemKey, file.clientId);
    pruneActivityPopoverDraftIfEmpty(itemKey, prevIntentKey);
  };

  const handleRemoveAllAttachments = () => {
    const live = readLive();
    if (live.submitting) return;
    const prevIntentKey = attachments.attachmentIntentKeyRef.current;
    for (const file of [...live.files]) {
      attachments.removeAttachment(file);
      releaseLocalImage(file.file);
      deleteActivityPopoverAttachmentRoom(itemKey, file.clientId);
    }
    attachments.setAttachmentError(null);
    pruneActivityPopoverDraftIfEmpty(itemKey, prevIntentKey);
  };

  const handleRetryAttachment = (file: ComposerAttachment) => {
    const live = readLive();
    if (
      !live.state.attachmentEnabled ||
      disabled ||
      live.submitting ||
      live.state.targetConflictActive
    ) {
      return;
    }
    const stagedRoomId = getActivityPopoverAttachmentRoom(
      itemKey,
      file.clientId,
    );
    if (
      stagedRoomId &&
      live.state.effectiveTargetRoomId &&
      stagedRoomId !== live.state.effectiveTargetRoomId
    ) {
      return;
    }
    attachments.retryAttachment(file);
  };

  const applyDictatedText = (
    nextText: string,
    frozen: {
      readonly mode: "chat" | "note";
      readonly resolvedDefaultRoomId: string | undefined;
    },
  ) => {
    const live = readLive();
    if (live.submitting) return;
    if (dictation.errorMessage) {
      dictation.clearError();
    }
    const frozenNoteOnly = frozen.mode === "note";
    const nextHasContent = nextText.trim().length > 0 || live.files.length > 0;
    const nextLockedTarget = !nextHasContent
      ? undefined
      : (live.draft.lockedTarget ??
        buildCurrentTargetLock(frozenNoteOnly, frozen.resolvedDefaultRoomId));
    const nextOriginLockedRoomId = !nextHasContent
      ? undefined
      : lockDraftTarget
        ? (live.draft.originLockedRoomId ??
          (!frozenNoteOnly ? frozen.resolvedDefaultRoomId : undefined))
        : undefined;
    setActivityPopoverDraft(itemKey, {
      ...(!nextHasContent ? { idempotencyBinding: undefined } : {}),
      lockedTarget: nextLockedTarget,
      originLockedRoomId: nextOriginLockedRoomId,
      ...(frozenNoteOnly && !live.draft.noteOnly && nextHasContent
        ? { noteOnly: true }
        : {}),
      text: nextText,
    });
  };

  const handleManualTextChange = (nextText: string) => {
    const live = readLive();
    if (live.submitting) return;
    userEditGenerationRef.current += 1;
    dictationFrozenTargetRef.current = null;
    dictation.cancelIfActive();
    if (dictation.errorMessage) {
      dictation.clearError();
    }
    if (dictation.noticeMessage) {
      dictation.clearNotice();
    }
    const nextHasContent = nextText.trim().length > 0 || live.files.length > 0;
    const nextLockedTarget = !nextHasContent
      ? undefined
      : (live.draft.lockedTarget ??
        buildCurrentTargetLock(
          live.state.effectiveNoteOnly,
          live.state.resolvedDefaultRoomId,
        ));
    const nextOriginLockedRoomId = !nextHasContent
      ? undefined
      : lockDraftTarget
        ? (live.draft.originLockedRoomId ??
          (!live.state.effectiveNoteOnly
            ? live.state.resolvedDefaultRoomId
            : undefined))
        : undefined;
    setActivityPopoverDraft(itemKey, {
      ...(!nextHasContent ? { idempotencyBinding: undefined } : {}),
      lockedTarget: nextLockedTarget,
      originLockedRoomId: nextOriginLockedRoomId,
      ...(live.state.effectiveNoteOnly && !live.draft.noteOnly && nextHasContent
        ? { noteOnly: true }
        : {}),
      text: nextText,
    });
  };

  const handleDeliveryModeChange = (mode: TeamHubMessageDeliveryMode) => {
    const live = readLive();
    if (live.submitting || disabled || live.draft.deliveryMode === mode) return;
    setActivityPopoverDraft(itemKey, { deliveryMode: mode });
  };

  const handleToggleNoteOnly = () => {
    const live = readLive();
    if (live.submitting || disabled || !canSendToRoom) return;
    userEditGenerationRef.current += 1;
    dictationFrozenTargetRef.current = null;
    dictation.cancelIfActive();
    const nextNoteOnly = !live.state.effectiveNoteOnly;
    const liveHasContent =
      live.draft.text.trim().length > 0 || live.files.length > 0;
    // Never overwrite `draft.originLockedRoomId` here: toggling Note only on
    // and back off must preserve any original room lock (e.g. work room W) so
    // the user still has to confirm explicitly before sending W content to O.
    const preservedOriginRoomId = liveHasContent
      ? (live.draft.originLockedRoomId ??
        (!nextNoteOnly ? live.state.resolvedDefaultRoomId : undefined))
      : undefined;
    const nextLockedTarget: ActivityPopoverDraftTarget | undefined =
      !liveHasContent
        ? undefined
        : nextNoteOnly
          ? { mode: "note" }
          : preservedOriginRoomId
            ? { mode: "room", roomId: preservedOriginRoomId }
            : buildCurrentTargetLock(false, live.state.resolvedDefaultRoomId);
    setActivityPopoverDraft(itemKey, {
      lockedTarget: nextLockedTarget,
      noteOnly: nextNoteOnly,
      originLockedRoomId: preservedOriginRoomId,
    });
  };

  const handleConfirmSwitchToCurrentChat = () => {
    const live = readLive();
    const target = live.state.resolvedDefaultRoomId;
    if (live.submitting || !target) return;
    userEditGenerationRef.current += 1;
    dictationFrozenTargetRef.current = null;
    dictation.cancelIfActive();
    // Always cancel & purge attachments staged for another room before switching
    // the draft target so stale upload IDs can never cross rooms.
    if (live.files.length > 0) {
      const prevIntentKey = attachments.attachmentIntentKeyRef.current;
      for (const file of [...live.files]) {
        const stagedRoomId = getActivityPopoverAttachmentRoom(
          itemKey,
          file.clientId,
        );
        if (!stagedRoomId || stagedRoomId !== target) {
          attachments.removeAttachment(file);
          releaseLocalImage(file.file);
          deleteActivityPopoverAttachmentRoom(itemKey, file.clientId);
        }
      }
      attachments.setAttachmentError(null);
      pruneActivityPopoverDraftIfEmpty(itemKey, prevIntentKey);
    }
    setActivityPopoverDraft(itemKey, {
      lockedTarget: { mode: "room", roomId: target },
      noteOnly: false,
      originLockedRoomId: target,
    });
  };

  const handleConfirmSaveAsNote = () => {
    const live = readLive();
    if (live.submitting) return;
    userEditGenerationRef.current += 1;
    dictationFrozenTargetRef.current = null;
    dictation.cancelIfActive();
    // Preserve `originLockedRoomId` even when switching to Note only so
    // toggling back off later still enforces explicit retarget confirmation.
    setActivityPopoverDraft(itemKey, {
      lockedTarget: { mode: "note" },
      noteOnly: true,
    });
  };

  const addFilesWithLock = (files: File[]) => {
    const live = readLive();
    if (
      !live.state.attachmentEnabled ||
      disabled ||
      live.submitting ||
      live.state.targetConflictActive ||
      files.length === 0
    ) {
      return;
    }
    if (!live.draft.lockedTarget || !live.draft.originLockedRoomId) {
      setActivityPopoverDraft(itemKey, {
        lockedTarget:
          live.draft.lockedTarget ??
          buildCurrentTargetLock(false, live.state.resolvedDefaultRoomId),
        originLockedRoomId:
          live.draft.originLockedRoomId ??
          (lockDraftTarget ? live.state.resolvedDefaultRoomId : undefined),
      });
    }
    attachments.addFiles(files);
  };

  const handleFileInputChange = (event: ChangeEvent<HTMLInputElement>) => {
    const live = readLive();
    if (
      !live.state.attachmentEnabled ||
      disabled ||
      live.submitting ||
      live.state.targetConflictActive
    ) {
      event.target.value = "";
      return;
    }
    if (
      event.target.files?.length &&
      (!live.draft.lockedTarget || !live.draft.originLockedRoomId)
    ) {
      setActivityPopoverDraft(itemKey, {
        lockedTarget:
          live.draft.lockedTarget ??
          buildCurrentTargetLock(false, live.state.resolvedDefaultRoomId),
        originLockedRoomId:
          live.draft.originLockedRoomId ??
          (lockDraftTarget ? live.state.resolvedDefaultRoomId : undefined),
      });
    }
    attachments.handleFiles(event);
  };

  const handleDrop = (event: DragEvent<HTMLFormElement>) => {
    if (!event.dataTransfer?.files?.length) return;
    event.preventDefault();
    addFilesWithLock(Array.from(event.dataTransfer.files));
  };

  const isMac =
    typeof navigator !== "undefined" &&
    /mac/i.test(navigator.platform || navigator.userAgent);
  const sendShortcut = isMac ? "⌘↵" : "Ctrl+Enter";

  async function handleFormSubmit(event?: FormEvent<HTMLFormElement>) {
    event?.preventDefault();
    if (dictation.active) return;
    const live = readLive();
    if (!live.state.canSubmit) return;
    if (!beginActivityPopoverSubmit(itemKey)) return;

    const submittedVersion = live.draft.version;
    const submittedAttachmentIds = new Set(
      live.files.map((file) => file.clientId),
    );
    const submittedBody = live.draft.text.trim();
    const submittedDeliveryMode = live.draft.deliveryMode;
    const submittedNoteOnly = live.state.effectiveNoteOnly;
    const submittedTargetRoomId = live.state.effectiveTargetRoomId;
    const submittedReadyAttachments = live.state.readyAttachments;
    const attachmentIntentKey = attachments.attachmentIntentKeyRef.current;

    const resolveIdempotencyKey = (
      finalRequest: ActivityPopoverFinalRequestPayload,
    ): string => {
      const fingerprint = buildActivityPopoverRequestFingerprint(finalRequest);
      return resolveActivityPopoverIdempotencyKey(
        itemKey,
        fingerprint,
        finalRequest.attachmentIds && finalRequest.attachmentIds.length > 0
          ? attachmentIntentKey
          : undefined,
      );
    };

    let cachedDefaultKey: string | undefined;
    const payload: ActivityPopoverComposerSubmitPayload = {
      attachments: submittedReadyAttachments,
      body: submittedBody,
      deliveryMode: submittedDeliveryMode,
      get idempotencyKey() {
        if (!cachedDefaultKey) {
          cachedDefaultKey = resolveIdempotencyKey({
            attachmentIds: submittedReadyAttachments.map(
              (file) => file.clientId,
            ),
            body: submittedBody,
            deliveryMode: showDeliveryModeToggle
              ? submittedDeliveryMode
              : undefined,
            kind: submittedNoteOnly ? "work_item_comment" : "room_message",
            targetId: submittedNoteOnly
              ? itemKey
              : (submittedTargetRoomId ?? itemKey),
          });
        }
        return cachedDefaultKey;
      },
      noteOnly: submittedNoteOnly,
      resolveIdempotencyKey,
      targetRoomId: submittedTargetRoomId,
    };

    setSubmitErrorCause(null);
    try {
      await onSubmit(payload);
      const cleared = clearActivityPopoverDraftIfUnchanged(
        itemKey,
        submittedVersion,
        submittedAttachmentIds,
      );
      if (cleared) {
        attachments.setAttachmentError(null);
      }
    } catch (error) {
      setSubmitErrorCause(error ?? new Error(t(pm.sendFailed)));
    } finally {
      endActivityPopoverSubmit(itemKey);
    }
  }

  function handlePaste(event: ClipboardEvent<HTMLTextAreaElement>) {
    const live = readLive();
    if (
      !live.state.attachmentEnabled ||
      disabled ||
      live.submitting ||
      live.state.targetConflictActive ||
      !event.clipboardData
    ) {
      return;
    }
    const pasted = filesFromClipboard(event.clipboardData);
    if (pasted.length > 0) {
      event.preventDefault();
      addFilesWithLock(pasted);
    }
  }

  const activeHint = effectiveNoteOnly ? noteOnlyHelperHint : helperHint;
  const activePlaceholder =
    effectiveNoteOnly && placeholderNoteOnly
      ? placeholderNoteOnly
      : placeholder;
  // Format errors dynamically at render time so switching into Simple Mode
  // while a request is in flight or after an error immediately redacts raw
  // backend details and run IDs.
  const shownError =
    submitErrorCause !== null
      ? formatPopoverError(submitErrorCause, t(pm.sendFailed), isSimpleMode)
      : attachments.attachmentError
        ? isSimpleMode
          ? t(pm.attachmentUploadFailedSimple)
          : attachments.attachmentError
        : null;

  return (
    <form
      className="shrink-0 border-t border-border/75 bg-card/90 px-4 py-3"
      data-testid="activity-popover-composer"
      onDragOver={(event) => {
        if (event.dataTransfer?.types.includes("Files")) {
          event.preventDefault();
        }
      }}
      onDrop={handleDrop}
      onSubmit={(event) => void handleFormSubmit(event)}
    >
      {showNoteOnlyToggle || showDeliveryModeToggle || activeHint ? (
        <div className="mb-2 flex flex-wrap items-center justify-between gap-2 text-[11px] text-muted-foreground">
          <span className="min-w-0 truncate">{activeHint}</span>

          <div className="flex shrink-0 items-center gap-1.5">
            {showDeliveryModeToggle ? (
              <div
                aria-label={t(pm.deliveryModeTooltip)}
                className="inline-flex items-center rounded-md border border-border/80 bg-app-surface-soft p-0.5"
                role="group"
                title={t(pm.deliveryModeTooltip)}
              >
                <button
                  aria-pressed={draft.deliveryMode === "queue"}
                  className={cn(
                    "rounded px-2 py-0.5 text-[11px] font-medium transition-colors disabled:opacity-50",
                    draft.deliveryMode === "queue"
                      ? "bg-card text-foreground shadow-xs"
                      : "text-muted-foreground hover:text-foreground",
                  )}
                  data-testid="activity-popover-mode-queue"
                  disabled={disabled || submitting}
                  onClick={() => handleDeliveryModeChange("queue")}
                  type="button"
                >
                  {t(pm.deliveryModeQueue)}
                </button>
                <button
                  aria-pressed={draft.deliveryMode === "steer"}
                  className={cn(
                    "rounded px-2 py-0.5 text-[11px] font-medium transition-colors disabled:opacity-50",
                    draft.deliveryMode === "steer"
                      ? "bg-card text-foreground shadow-xs"
                      : "text-muted-foreground hover:text-foreground",
                  )}
                  data-testid="activity-popover-mode-steer"
                  disabled={disabled || submitting}
                  onClick={() => handleDeliveryModeChange("steer")}
                  type="button"
                >
                  {t(pm.deliveryModeSteer)}
                </button>
              </div>
            ) : null}

            {showNoteOnlyToggle ? (
              <button
                aria-checked={effectiveNoteOnly}
                className={cn(
                  "inline-flex items-center gap-1.5 rounded-full border px-2 py-0.5 text-[11px] font-medium transition-colors focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring disabled:opacity-60",
                  effectiveNoteOnly
                    ? "border-foreground/25 bg-accent text-foreground"
                    : "border-border/80 bg-app-surface-soft/75 text-muted-foreground hover:text-foreground",
                )}
                data-testid="activity-popover-note-only-toggle"
                disabled={!canSendToRoom || disabled || submitting}
                onClick={handleToggleNoteOnly}
                role="switch"
                type="button"
              >
                <span
                  aria-hidden="true"
                  className={cn(
                    "size-1.5 rounded-full transition-colors",
                    effectiveNoteOnly
                      ? "bg-foreground"
                      : "bg-muted-foreground/45",
                  )}
                />
                <span>{t(pm.composerNoteOnlyLabel)}</span>
              </button>
            ) : null}
          </div>
        </div>
      ) : null}

      {targetConflictActive ? (
        <div
          className="mb-2 flex flex-col gap-2 rounded-lg border border-app-warning/40 bg-(--app-status-warning-surface) px-2.5 py-2 text-xs text-(--app-status-warning-text)"
          data-testid="activity-popover-target-changed-banner"
          role="alert"
        >
          <p className="leading-4">
            {hasCrossRoomAttachments && !hasRoomTargetChanged
              ? t(pm.crossRoomAttachmentsHint)
              : t(pm.draftTargetChangedHint)}
          </p>
          <div className="flex flex-wrap items-center gap-1.5">
            {resolvedDefaultRoomId && canSendToRoom ? (
              <button
                className="inline-flex h-6 items-center rounded-md bg-foreground px-2 text-[11px] font-medium text-background transition-opacity hover:opacity-90 disabled:opacity-50"
                data-testid="activity-popover-confirm-retarget-chat"
                disabled={submitting}
                onClick={handleConfirmSwitchToCurrentChat}
                type="button"
              >
                {t(pm.draftSwitchToCurrentChat)}
              </button>
            ) : null}
            {showNoteOnlyToggle ? (
              <button
                className="inline-flex h-6 items-center rounded-md border border-border bg-card px-2 text-[11px] font-medium text-foreground transition-colors hover:bg-accent disabled:opacity-50"
                data-testid="activity-popover-confirm-retarget-note"
                disabled={submitting}
                onClick={handleConfirmSaveAsNote}
                type="button"
              >
                {t(pm.draftSaveAsNoteInstead)}
              </button>
            ) : null}
          </div>
        </div>
      ) : null}

      {hasUnsupportedAttachments ? (
        <div
          className="mb-2 flex flex-wrap items-center justify-between gap-2 rounded-lg border border-app-warning/40 bg-(--app-status-warning-surface) px-2.5 py-1.5 text-xs text-(--app-status-warning-text)"
          data-testid="activity-popover-attachment-conflict"
          role="alert"
        >
          <span className="min-w-0 flex-1 leading-4">
            {t(pm.attachmentsUnsupportedInNoteMode)}
          </span>
          <button
            className="inline-flex h-6 shrink-0 items-center rounded-md border border-border bg-card px-2 text-[11px] font-medium text-foreground transition-colors hover:bg-accent disabled:opacity-50"
            data-testid="activity-popover-remove-all-attachments"
            data-voice-risk="never"
            disabled={submitting}
            onClick={handleRemoveAllAttachments}
            type="button"
          >
            {t(pm.removeAllAttachments)}
          </button>
        </div>
      ) : null}

      {attachments.selectedFiles.length > 0 ? (
        <div
          className="mb-2 flex flex-wrap gap-1.5"
          data-testid="activity-popover-attachments"
        >
          {attachments.selectedFiles.map((file) => {
            const canRetryFile =
              file.status === "failed" &&
              attachmentEnabled &&
              !disabled &&
              !submitting &&
              !targetConflictActive &&
              !hasUnsupportedAttachments;
            return (
              <div
                className={cn(
                  "inline-flex max-w-full items-center gap-1.5 rounded-lg border px-2 py-1 text-[11px]",
                  file.status === "failed" ||
                    hasUnsupportedAttachments ||
                    hasCrossRoomAttachments
                    ? "border-(--app-status-danger-border) bg-(--app-status-danger-surface) text-(--app-status-danger-text)"
                    : "border-border bg-app-surface-soft text-foreground",
                )}
                key={file.clientId}
              >
                <Icon
                  className="shrink-0 text-muted-foreground"
                  icon={File01Icon}
                  size={12}
                />
                <span className="max-w-36 truncate">{file.file.name}</span>
                {file.status === "uploading" ? (
                  <span className="shrink-0 tabular-nums text-muted-foreground">
                    {file.progress > 0 && file.progress < 1
                      ? `${Math.round(file.progress * 100)}%`
                      : t(pm.uploadingAttachment)}
                  </span>
                ) : null}
                {file.status === "failed" && !hasUnsupportedAttachments ? (
                  <button
                    className="inline-flex items-center gap-0.5 font-medium underline disabled:cursor-not-allowed disabled:opacity-45"
                    data-testid={`activity-popover-retry-attachment-${file.clientId}`}
                    disabled={!canRetryFile}
                    onClick={() => handleRetryAttachment(file)}
                    type="button"
                  >
                    <Icon icon={RefreshIcon} size={10} />
                    <span>{t(pm.retryUpload)}</span>
                  </button>
                ) : null}
                <button
                  aria-label={t(pm.removeAttachment, { name: file.file.name })}
                  className="inline-flex size-4 shrink-0 items-center justify-center rounded hover:bg-accent disabled:opacity-40"
                  data-voice-risk="never"
                  disabled={submitting}
                  onClick={() => handleRemoveAttachment(file)}
                  type="button"
                >
                  <Icon icon={Cancel01Icon} size={10} />
                </button>
              </div>
            );
          })}
        </div>
      ) : null}

      {shownError ? (
        <p
          className="mb-2 min-w-0 break-words rounded-lg border border-(--app-status-danger-border) bg-(--app-status-danger-surface) px-2.5 py-1.5 text-xs text-(--app-status-danger-text) [overflow-wrap:anywhere]"
          data-testid="activity-popover-composer-error"
          role="alert"
        >
          {shownError}
        </p>
      ) : null}

      <PopoverDictationStatusStrip
        dictation={dictation}
        onReturnFocus={returnFocusToComposer}
      />

      <div className="flex items-end gap-1.5 rounded-xl border border-border bg-background px-2.5 py-2 transition-colors focus-within:border-ring focus-within:ring-1 focus-within:ring-ring sm:gap-2">
        {attachmentEnabled ||
        (submitting &&
          !effectiveNoteOnly &&
          canSendToRoom &&
          Boolean(attachmentRoomId) &&
          !targetConflictActive) ? (
          <>
            <input
              aria-hidden="true"
              className="hidden"
              disabled={!attachmentEnabled}
              multiple
              onChange={handleFileInputChange}
              ref={attachments.fileInputRef}
              tabIndex={-1}
              type="file"
            />
            <button
              aria-label={t(pm.attachFile)}
              className="inline-flex size-7 shrink-0 items-center justify-center rounded-lg text-muted-foreground transition-colors hover:bg-accent hover:text-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring disabled:opacity-40"
              data-testid="activity-popover-attach"
              disabled={
                !attachmentEnabled ||
                disabled ||
                submitting ||
                targetConflictActive
              }
              onClick={() => {
                const live = readLive();
                if (
                  !live.state.attachmentEnabled ||
                  disabled ||
                  live.submitting ||
                  live.state.targetConflictActive
                ) {
                  return;
                }
                attachments.fileInputRef.current?.click();
              }}
              title={t(pm.attachFile)}
              type="button"
            >
              <Icon icon={PlusSignIcon} size={15} />
            </button>
          </>
        ) : null}

        <textarea
          aria-label={activePlaceholder}
          className="max-h-36 min-h-[28px] min-w-0 flex-1 resize-none bg-transparent py-1 text-[13px] leading-5 text-foreground placeholder:text-app-placeholder focus:outline-none"
          data-testid="activity-popover-input"
          disabled={disabled || submitting}
          onChange={(event) => handleManualTextChange(event.target.value)}
          onKeyDown={(event) => {
            if (isImeComposition(event)) return;
            if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) {
              event.preventDefault();
              void handleFormSubmit();
            }
          }}
          onPaste={handlePaste}
          placeholder={activePlaceholder}
          ref={textareaRef}
          rows={1}
          value={draft.text}
        />

        <PopoverDictationMicButton
          buttonRef={micButtonRef}
          dictation={dictation}
          disabled={dictationDisabled}
          onReturnFocus={returnFocusToComposer}
        />

        <button
          aria-label={
            submitLabel ?? t(pm.composerSendHint, { shortcut: sendShortcut })
          }
          className="inline-flex size-7.5 shrink-0 items-center justify-center rounded-lg bg-foreground text-background transition-opacity hover:opacity-90 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-35"
          data-testid="activity-popover-send"
          data-voice-risk="never"
          disabled={!canSubmit || dictation.active}
          title={
            submitLabel ?? t(pm.composerSendHint, { shortcut: sendShortcut })
          }
          type="submit"
        >
          <Icon
            className={cn(submitting && "motion-safe:animate-spin")}
            icon={submitting ? RefreshIcon : ArrowUp02Icon}
            size={15}
          />
        </button>
      </div>
    </form>
  );
}
