import "@/app/room-chat-surface.css";
import type { TeamHubMessageDeliveryMode } from "@/features/teamhub/teamhub-types";
import { commonMessages } from "@/i18n/common.messages";
import type { Translate } from "@/i18n/language";
import type { Message } from "@/i18n/messages";
import { useT } from "@/i18n/use-translation";
import {
  AlertCircleIcon,
  Cancel01Icon,
  Doc02Icon,
  File01Icon,
  FileAudioIcon,
  FileCodeIcon,
  FileLockedIcon,
  FileSpreadsheetIcon,
  FileVideoIcon,
  FileZipIcon,
  Image01Icon,
  LinkSquare02Icon,
  Loading03Icon,
  Pdf02Icon,
  PencilEdit02Icon,
  Ppt02Icon,
} from "@hugeicons/core-free-icons";
import {
  type ChangeEvent,
  type ForwardedRef,
  type MouseEvent,
  type RefObject,
  type ReactNode,
  forwardRef,
  Suspense,
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { Icon } from "@/components/ui/icon";
import { createPortal } from "react-dom";

import { Button } from "@/components/ui/button";
import { cn } from "@/lib/cn";
import type { TeamHubCompositionAttachmentInput } from "@/features/teamhub/teamhub-runtime";
import {
  findEveryoneMentionMatches,
  hasEveryoneMentionToken,
} from "@/features/teamhub/everyone-mention";
import { markdownPlainText } from "@/features/teamhub/markdown-plain-text";
import {
  documentReferenceKey,
  findTeamHubMessageTokenMatches,
  teamHubActorMentionTokens,
} from "@/features/teamhub/teamhub-message-content";
import type { TeamHubActorRef } from "@/features/teamhub/teamhub-types";
import type { TeamHubMessage } from "@/features/teamhub/teamhub-types";
import type { TeamHubMessageSkillReference } from "@/features/teamhub/teamhub-message-content";
import {
  flushPendingRoomDrafts,
  readRoomComposerDraftMeta,
  subscribeRoomComposerDrafts,
  type DraftPersistenceState,
  type RoomComposerDocumentContext,
  type RoomComposerDocumentReference,
  type RoomDraftScope,
  type VoiceDocumentSelection,
} from "../room-drafts";
import type { ComposerAttachment } from "./composer-attachment-drafts";
import { ComposerAttachButton } from "./composer-attach-button";
import { ComposerDeliveryControls } from "./composer-delivery-controls";
import { composerMessages } from "./composer.messages";
import { useVoiceMediaPolicy } from "@/features/rooms/voice-control/use-voice-media-policy";
import type {
  VoiceModePresentation,
  VoiceModeTarget,
} from "./voice-mode/voice-mode-controls";

import {
  useOptionalVoiceModeSession,
  VoiceModeSessionProvider,
} from "./voice-mode/voice-mode-session";
import { useVoicePackAvailability } from "./voice-mode/use-voice-pack-availability";
import { ActiveRunVoiceSteer } from "./voice-mode/active-run-voice-steer";

import { VoiceMaterialsPreview } from "./voice-mode/voice-materials-preview";
import {
  LazyAtRearviewList as AtRearviewList,
  LazyComposerResizeHandle as ComposerResizeHandle,
  LazyComposerSlashMenu as ComposerSlashMenu,
  LazyDraftRecoveryStrip,
  LazyImageAttachmentDialog,
  LazyRearviewComposerChips as RearviewComposerChips,
  LazyVoiceModeControls as VoiceModeControls,
} from "./message-composer-lazy";
import {
  captureDiscardedDraft,
  clearDiscardedDraft,
  DISCARDED_DRAFT_TTL_MS,
  draftRecoveryScopeKey,
  getDiscardedDraft,
  subscribeDiscardedDraft,
  type DiscardedDraftPayload,
} from "./draft-recovery-lingerx/draft-recovery-store";
import type { DraftRecoveryNoticeKind } from "./draft-recovery-lingerx/draft-recovery-strip";

import { ActorAvatar } from "../members/actor-avatar";
import { useOptionalMediaAnnotationHost } from "../media-annotation-lingerx/media-annotation-context";
import { mediaAnnotationEntryMessages } from "../media-annotation-lingerx/media-annotation-entry.messages";
import type { AgentComputerIdentity } from "../agent-computer-identity";
import { MentionOption } from "./composer-mention-option";
import {
  ComposerAgentPeek,
  useComposerPeek,
  type ComposerPeekAgent,
} from "./composer-agent-peek";
import { buildMentionTokenMap } from "./message-mentions";
import {
  composerSkillHighlights,
  findMessageSkillQuery,
  type ComposerSlashCommand,
  type MessageDocumentOption,
  type MessageSkillOption,
} from "./message-composer-references";
import { useAgentMentionStyle } from "./agent-mention-style";
import { useComposerAttachments } from "./use-composer-attachments";
import type { DraftDocumentIssue } from "./use-composer-document-options";
import { useComposerDocumentPaste } from "./use-composer-document-paste";
import {
  findDocumentOption,
  TEAMHUB_MESSAGE_MAX_LENGTH,
  useComposerDraft,
} from "./use-composer-draft";
import { useComposerHistory } from "./use-composer-history";
import { useComposerKeyDown } from "./use-composer-keydown";
import { useComposerQueueModifier } from "./use-composer-queue-modifier";
import {
  adjacentMentionTab,
  type AtPickerItem,
  type MentionTab,
  useComposerPicker,
} from "./use-composer-picker";
import type { StagedQuoteReply } from "./quote-reply";
import { BlockQuotePreview } from "./block-quote-preview";
import {
  useComposerQuoteReply,
  useComposerBlockQuote,
  type BlockQuoteOptions,
} from "./use-composer-quote-reply";
import type { RoomBlockQuote } from "../room-drafts";
import { useComposerReferenceInsertion } from "./use-composer-reference-insertion";
import { useComposerSend } from "./use-composer-send";
import {
  syncComposerHighlightScroll,
  useComposerTextarea,
} from "./use-composer-textarea";
import {
  useComposerVoiceState,
  useComposerVoiceTurn,
} from "./use-composer-voice";
import { useComposerResizeViewport } from "./chat-ux-lingerx/use-composer-resize";
import { AtAppDiscoveryList, atAppTab } from "./at-app-discovery-lingerx";
import { LazyComposerFocusSheet } from "./composer-writing-ux-lingerx/lazy-composer-focus-sheet";
import {
  type FocusSheetSelection,
  hasOpenForegroundModal,
  useSendShortcutMode,
} from "./composer-writing-ux-lingerx/send-shortcut-preference";
import { ComposerExpandWritingButton } from "./composer-writing-ux-lingerx/send-shortcut-selector";
import type { PromptOptimizeRunner } from "./prompt-optimize-lingerx/prompt-optimize-client";
import { PromptOptimizeControls } from "./prompt-optimize-lingerx/prompt-optimize-controls";
import { usePromptOptimize } from "./prompt-optimize-lingerx/use-prompt-optimize";
import { resolveActivePrefixInlineHint } from "./runtime-slash-lingerx/parse-runtime-slash-submission";
import type { MessageComposition } from "./message-composition";
export type { MessageComposition } from "./message-composition";

/**
 * Whether the composer should say that this draft wakes no Agent. A Direct
 * Room wakes its peer without a mention; Voice Mode owns its own send path.
 */
export function showsNoAgentMentionHint(input: {
  documentContextCount: number;
  everyoneMentionEnabled?: boolean;
  fileCount: number;
  hasAgentMembers?: boolean;
  body: string;
  mentions: readonly { kind: string }[];
  voiceModeEntered: boolean;
}): boolean {
  return (
    Boolean(input.hasAgentMembers) &&
    !input.voiceModeEntered &&
    (input.body.trim() !== "" ||
      input.fileCount > 0 ||
      input.documentContextCount > 0) &&
    !input.mentions.some((mention) => mention.kind === "agent") &&
    !(input.everyoneMentionEnabled && hasEveryoneMentionToken(input.body))
  );
}

export interface MessageComposerDraft {
  voiceMaterials?: VoiceDocumentSelection[];
  documentContexts: RoomComposerDocumentContext[];
  body: string;
  documentReferences: RoomComposerDocumentReference[];
  mentions: TeamHubActorRef[];
  mentionTokens?: Record<string, string>;
  skillReferences: TeamHubMessageSkillReference[];
}

export interface MessageComposerHandle {
  addFiles: (files: File[]) => boolean;
  canAcceptFiles: () => boolean;
  clearCommittedBody: (body: string) => void;
  clearDraft: () => void;
  submitDraft?: () => Promise<void>;
  insertEveryoneMention: (options?: { focus?: boolean }) => void;
  insertMention: (actor: TeamHubActorRef) => void;
  /** Places a mention without moving focus into the composer. */
  insertMentionQuietly: (actor: TeamHubActorRef) => void;
  focus: (options?: FocusOptions) => void;
  replaceAttachment: (clientId: string, file: File) => boolean;
  replaceBody: (body: string) => void;
  restoreDraft: (draft: {
    body: string;
    mentions?: TeamHubActorRef[];
    mentionTokens?: Readonly<Record<string, string>>;
  }) => void;
  stageQuoteReply: (reply: StagedQuoteReply) => void;
  stageBlockQuote?: (quote: RoomBlockQuote) => void;
  confirmBlockQuote?: () => boolean;
}

export interface MessageComposerProps {
  blockQuotes?: BlockQuoteOptions;
  voiceModeTarget?: VoiceModeTarget;
  isVoiceDraftCurrent?: (expectedText: string) => boolean;
  ariaLabel?: string;
  /** Non-member eligible Agents that TeamHub admits automatically when mentioned. */
  admittableAgentIds?: ReadonlySet<string>;
  agentOptionsReady?: boolean;
  /** Enables Steer (default) / Queue follow-up controls while an Agent runs. */
  agentWorking?: boolean;
  attachmentEnabled?: boolean;
  autoFocus?: boolean;
  /** Direct Room Agent peer; lets `/` open Skills and resolve skill references without a typed `@Agent`. */
  directAgent?: TeamHubActorRef;
  disabled?: boolean;
  sendBlocked?: boolean;
  documentMentionsEnabled?: boolean;
  documentOptions?: MessageDocumentOption[];
  documentOptionsReady?: boolean;
  draftDocumentIssues?: ReadonlyMap<string, DraftDocumentIssue>;
  /** Enables `@everyone` broadcast option and highlight in Group Rooms / Group Threads. */
  everyoneMentionEnabled?: boolean;
  /** Number of active Agents in the Group Room notified by `@everyone`. */
  everyoneMentionAgentCount?: number;
  /** Where sent messages are kept for ArrowUp and ArrowDown to bring back. */
  historyScope?: RoomDraftScope;
  /** A collaboration Room with Agents; warns before sending without one. */
  hasAgentMembers?: boolean;
  initialDocumentReferences?: RoomComposerDocumentReference[];
  initialDocumentContexts?: RoomComposerDocumentContext[];
  initialMentions?: TeamHubActorRef[];
  initialMentionTokens?: Readonly<Record<string, string>>;
  initialSkillReferences?: TeamHubMessageSkillReference[];
  initialValue?: string;
  mentionOptions?: TeamHubActorRef[];
  /** Resolved host computer identities keyed by Agent actor ID when multi-computer disambiguation applies. */
  mentionComputerIdentities?: ReadonlyMap<string, AgentComputerIdentity>;
  /** Fallback plain host computer display names keyed by Agent actor ID. */
  mentionComputerLabels?: ReadonlyMap<string, string>;
  onHasFilesChange?: (hasFiles: boolean) => void;
  onDraftStateChange?: (draft: MessageComposerDraft) => void;
  /** Current room members. A mention of someone who leaves is lifted out. */
  roomMemberIds?: ReadonlySet<string>;
  onVoiceModePresentation?: (presentation: VoiceModePresentation) => void;
  /**
   * Keeps selected attachments and their uploads alive across remounts, so
   * leaving and reopening the Room does not drop them.
   */
  attachmentDraftKey?: string;
  onCancelAttachment?: (input: {
    attachmentClientId: string;
    idempotencyKey: string;
  }) => Promise<void>;
  /** Reports the open Document mention query so the owner can search the catalog. */
  onDocumentQueryChange?: (query: string | null) => void;
  /** Asks the owner for more Documents once the `@` list is scrolled to its end. */
  onLoadMoreDocuments?: () => void;
  onOpenDocument?: (document: MessageDocumentOption) => void;
  onOpenDocumentContext?: (context: RoomComposerDocumentContext) => void;
  onOpenProfile?: (actorId: string) => void;
  onRemoveContextMessage?: (messageId: string) => void;
  onCancel?: () => void;
  onSend: (
    composition: MessageComposition,
  ) => Promise<boolean | void> | boolean | void;
  onStageAttachment?: (input: {
    attachment: TeamHubCompositionAttachmentInput;
    idempotencyKey: string;
    onProgress?: (progress: number) => void;
    signal?: AbortSignal;
  }) => Promise<void>;
  placeholder?: string;
  resolveDocumentLink?: (link: {
    bindToRoom?: boolean;
    documentId: string;
    tenantId: string;
  }) => Promise<MessageDocumentOption>;
  selectedContextMessages?: TeamHubMessage[];
  skillOptions?: MessageSkillOption[];
  /** Recently selected Skill keys surfaced at the top of the `/` palette. */
  recentSkillKeys?: readonly string[];
  /** Called when a user selects a Skill from the `/` palette. */
  onSkillSelected?: (skill: MessageSkillOption) => void;
  /** Opens the Skills management view from the `/` palette footer. */
  onManageSkills?: (scopedAgent?: TeamHubActorRef | null) => void;
  /** Replaces the icon send control with a labelled confirm button. */
  submitLabel?: string;
  /**
   * Agents that peek over the composer while someone writes to them: the
   * direct chat's Agent, or else the Agents mentioned in the draft. Busy
   * Agents stay down.
   */
  agentPeek?: {
    busyAgentIds: readonly string[];
    directAgent?: ComposerPeekAgent;
    suppressed?: boolean;
  };
  /** Direct Agent chats render model and thinking-effort controls here. */
  modelSwitch?: ReactNode;
  /** Shows quiet empty-state `/` and `@` discovery keycaps inside the editor. */
  commandHints?: boolean;
  /** Optional room-level `/` slash commands displayed in their own layered section. */
  slashCommands?: readonly ComposerSlashCommand[];
  /** Accessible header label for the room-level slash command section. */
  slashSectionLabel?: string;
  /** Compact inline strip rendered directly above the composer box (e.g. Airlock draft view). */
  composerHeaderAddon?: ReactNode;
  /** Extra lightweight toolbar control placed next to the attach/model controls. */
  toolbarAddon?: ReactNode;
  /** Optional prompt-optimization runner override for isolated tests and visual proofs. */
  promptOptimizeRunner?: PromptOptimizeRunner;
}

export const MessageComposer = forwardRef<
  MessageComposerHandle,
  MessageComposerProps
>(function MessageComposer(props, ref) {
  const session = useOptionalVoiceModeSession();
  // Scope the native textarea undo stack and any open picker to this draft.
  const scope = props.historyScope;
  const content = (
    <MessageComposerContent
      {...props}
      key={
        scope &&
        JSON.stringify([
          scope.accountId,
          scope.tenantId,
          scope.roomId,
          scope.threadId,
        ])
      }
      ref={ref}
    />
  );
  // The app shell owns Voice Mode across Rooms; a composer rendered on its
  // own keeps a session scoped to itself, as before.
  return props.voiceModeTarget && !session ? (
    <VoiceModeSessionProvider>{content}</VoiceModeSessionProvider>
  ) : (
    content
  );
});

const MessageComposerContent = forwardRef<
  MessageComposerHandle,
  MessageComposerProps
>(function MessageComposerContent(props, ref) {
  return (
    <MessageComposerView
      agentPeek={props.agentPeek}
      composerHeaderAddon={props.composerHeaderAddon}
      controller={useMessageComposer(props, ref)}
      hasAgentMembers={props.hasAgentMembers}
      modelSwitch={props.modelSwitch}
      slashSectionLabel={props.slashSectionLabel}
      toolbarAddon={props.toolbarAddon}
    />
  );
});

const EMPTY_CATALOG_DOCUMENT_OPTIONS: MessageDocumentOption[] = [];
const EMPTY_DOCUMENT_CONTEXTS: RoomComposerDocumentContext[] = [];
const EMPTY_DOCUMENT_REFERENCES: RoomComposerDocumentReference[] = [];
const EMPTY_MENTION_OPTIONS: TeamHubActorRef[] = [];
const EMPTY_SKILL_OPTIONS: MessageSkillOption[] = [];
const EMPTY_SKILL_REFERENCES: TeamHubMessageSkillReference[] = [];
const EMPTY_CONTEXT_MESSAGES: TeamHubMessage[] = [];
const RESTORED_DRAFT_MIN_CHARS = 80;
const RESTORED_DRAFT_MIN_AGE_MS = 10_000;

function useDraftPersistenceState(
  scope: RoomDraftScope | undefined,
): DraftPersistenceState {
  const hasScope = Boolean(scope);
  const accountId = scope?.accountId ?? "";
  const tenantId = scope?.tenantId ?? "";
  const roomId = scope?.roomId ?? "";
  const threadId = scope?.threadId;
  const subscribe = useCallback(
    (listener: () => void) =>
      hasScope ? subscribeRoomComposerDrafts(listener) : () => {},
    [hasScope],
  );
  const getSnapshot = useCallback(
    () =>
      hasScope
        ? readRoomComposerDraftMeta({ accountId, roomId, tenantId, threadId })
            .persistenceState
        : "persisted",
    [accountId, hasScope, roomId, tenantId, threadId],
  );
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}

function useMessageComposer(
  {
    admittableAgentIds,
    agentOptionsReady,
    agentWorking = false,
    ariaLabel,
    attachmentDraftKey,
    attachmentEnabled = false,
    autoFocus = false,
    blockQuotes,
    commandHints = false,
    directAgent,
    disabled = false,
    sendBlocked = false,
    documentMentionsEnabled = true,
    documentOptions: catalogDocumentOptions = EMPTY_CATALOG_DOCUMENT_OPTIONS,
    documentOptionsReady,
    draftDocumentIssues,
    everyoneMentionAgentCount = 0,
    everyoneMentionEnabled = false,
    historyScope,
    initialDocumentReferences = EMPTY_DOCUMENT_REFERENCES,
    initialDocumentContexts = EMPTY_DOCUMENT_CONTEXTS,
    initialMentions = EMPTY_MENTION_OPTIONS,
    initialMentionTokens,
    initialSkillReferences = EMPTY_SKILL_REFERENCES,
    initialValue = "",
    mentionComputerIdentities,
    mentionComputerLabels,
    mentionOptions = EMPTY_MENTION_OPTIONS,
    onCancelAttachment,
    roomMemberIds,
    onDocumentQueryChange,
    onHasFilesChange,
    onDraftStateChange,
    onLoadMoreDocuments,
    onManageSkills,
    onSkillSelected,
    onVoiceModePresentation,
    onOpenDocumentContext,
    onCancel,
    onRemoveContextMessage,
    onSend,
    onStageAttachment,
    placeholder,
    promptOptimizeRunner,
    recentSkillKeys,
    resolveDocumentLink,
    selectedContextMessages = EMPTY_CONTEXT_MESSAGES,
    skillOptions = EMPTY_SKILL_OPTIONS,
    slashCommands,
    submitLabel,
    voiceModeTarget,
    isVoiceDraftCurrent,
  }: MessageComposerProps,
  ref: ForwardedRef<MessageComposerHandle>,
) {
  const t = useT();
  const fallbackRecoveryScopeKey = useId();
  const recoveryScopeKey = historyScope
    ? draftRecoveryScopeKey(historyScope)
    : `ephemeral:${fallbackRecoveryScopeKey}`;
  const isEphemeralRecoveryScope = !historyScope;
  useEffect(() => {
    if (!isEphemeralRecoveryScope) return;
    return () => {
      clearDiscardedDraft(recoveryScopeKey);
    };
  }, [isEphemeralRecoveryScope, recoveryScopeKey]);
  const draftPersistenceState = useDraftPersistenceState(historyScope);
  const [memoryOnlyDismissed, setMemoryOnlyDismissed] = useState(false);
  const [prevPersistenceState, setPrevPersistenceState] = useState(
    draftPersistenceState,
  );
  if (draftPersistenceState !== prevPersistenceState) {
    setPrevPersistenceState(draftPersistenceState);
    if (draftPersistenceState === "persisted" && memoryOnlyDismissed) {
      setMemoryOnlyDismissed(false);
    }
  }
  const [restoredDraftNoticeOpen, setRestoredDraftNoticeOpen] = useState(() => {
    if (
      !historyScope ||
      initialValue.trim().length < RESTORED_DRAFT_MIN_CHARS
    ) {
      return false;
    }
    const meta = readRoomComposerDraftMeta(historyScope);
    return (
      meta.savedAt !== undefined &&
      Date.now() - meta.savedAt >= RESTORED_DRAFT_MIN_AGE_MS
    );
  });
  const subscribeScopeDiscarded = useCallback(
    (listener: () => void) =>
      subscribeDiscardedDraft(recoveryScopeKey, listener),
    [recoveryScopeKey],
  );
  const getScopeDiscarded = useCallback(
    () => getDiscardedDraft(recoveryScopeKey),
    [recoveryScopeKey],
  );
  const discardedDraft = useSyncExternalStore(
    subscribeScopeDiscarded,
    getScopeDiscarded,
    getScopeDiscarded,
  );
  useEffect(() => {
    if (!discardedDraft) return;
    const remaining = Math.max(
      0,
      DISCARDED_DRAFT_TTL_MS - (Date.now() - discardedDraft.discardedAt),
    );
    const timer = window.setTimeout(() => {
      clearDiscardedDraft(recoveryScopeKey);
    }, remaining);
    return () => window.clearTimeout(timer);
  }, [discardedDraft, recoveryScopeKey]);
  const dirtyDraftRef = useRef(false);
  const handleCaptureDiscardedDraft = useCallback(
    (payload: DiscardedDraftPayload) => {
      captureDiscardedDraft(recoveryScopeKey, payload);
    },
    [recoveryScopeKey],
  );
  const handleUserTypedNonEmpty = useCallback(() => {
    dirtyDraftRef.current = true;
    clearDiscardedDraft(recoveryScopeKey);
    setRestoredDraftNoticeOpen(false);
  }, [recoveryScopeKey]);
  const wrappedOnDraftStateChange = useCallback(
    (nextDraft: MessageComposerDraft) => {
      dirtyDraftRef.current = true;
      onDraftStateChange?.(nextDraft);
    },
    [onDraftStateChange],
  );
  const mentionQualifiers = useMemo(() => {
    if (!mentionComputerIdentities?.size && !mentionComputerLabels?.size) {
      return undefined;
    }
    const qualifiers = new Map<string, string>();
    if (mentionComputerLabels) {
      for (const [actorId, label] of mentionComputerLabels) {
        if (label) qualifiers.set(actorId, label);
      }
    }
    if (mentionComputerIdentities) {
      for (const [actorId, identity] of mentionComputerIdentities) {
        const { computer } = identity;
        const qualifier =
          computer.isRemoteTeammate &&
          computer.ownerLabel &&
          computer.ownerLabel.toLowerCase() !==
            computer.shortLabel.toLowerCase()
            ? `${computer.ownerLabel} · ${computer.shortLabel}`
            : computer.shortLabel;
        qualifiers.set(actorId, qualifier);
      }
    }
    return qualifiers.size > 0 ? qualifiers : undefined;
  }, [mentionComputerIdentities, mentionComputerLabels]);
  const mentionTokenMap = useMemo(
    () => buildMentionTokenMap(mentionOptions, mentionQualifiers),
    [mentionOptions, mentionQualifiers],
  );
  // Sub-hooks run in this order so their effects keep the order the composer
  // relies on: material sync, attachment cleanup, handle and layout, then the
  // Voice Mode session binding.
  const voice = useComposerVoiceState(voiceModeTarget);
  const effectiveDirectAgent =
    directAgent ??
    (voiceModeTarget?.recipient?.kind === "agent"
      ? voiceModeTarget.recipient
      : undefined);
  const draft = useComposerDraft({
    admittableAgentIds,
    agentOptionsReady,
    catalogDocumentOptions,
    directAgent: effectiveDirectAgent,
    documentOptionsReady,
    draftDocumentIssues,
    initialDocumentContexts,
    initialDocumentReferences,
    initialMentions,
    initialMentionTokens,
    initialSkillReferences,
    initialValue,
    mentionOptions,
    onCaptureDiscardedDraft: handleCaptureDiscardedDraft,
    onDraftStateChange: wrappedOnDraftStateChange,
    onUserTypedNonEmpty: handleUserTypedNonEmpty,
    roomMemberIds,
    skillOptions,
    voice,
  });
  const attachments = useComposerAttachments({
    attachmentDraftKey,
    attachmentEnabled,
    disabled,
    onCancelAttachment,
    onStageAttachment,
    submitting: draft.submitting,
    voiceModeEntered: voice.voiceMode.entered,
  });
  const hasFiles = attachments.selectedFiles.length > 0;
  useEffect(() => {
    onHasFilesChange?.(hasFiles);
  }, [hasFiles, onHasFilesChange]);

  const picker = useComposerPicker({
    directAgent: effectiveDirectAgent,
    documentMentionsEnabled,
    draft,
    everyoneMentionAgentCount,
    everyoneMentionEnabled,
    historyScope,
    mentionComputerIdentities,
    mentionComputerLabels,
    mentionOptions,
    mentionTokenMap,
    onDocumentQueryChange,
    recentSkillKeys,
    skillOptions,
    slashCommands,
  });
  const insertion = useComposerReferenceInsertion({
    draft,
    mentionTokenMap,
    onSkillSelected,
    picker,
    resolveDocumentLink,
    skillOptions,
  });
  const { handlePaste } = useComposerDocumentPaste({
    attachments,
    disabled,
    documentOptionsReady,
    draft,
    picker,
    resolveDocumentLink,
  });
  const history = useComposerHistory({ draft, scope: historyScope });
  const sendShortcutMode = useSendShortcutMode();
  const canFollowUp = agentWorking && !submitLabel && !voice.voiceMode.entered;
  const [manualDeliveryMode, setManualDeliveryMode] =
    useState<TeamHubMessageDeliveryMode>("steer");
  const queueModifierHeld = useComposerQueueModifier(
    canFollowUp && sendShortcutMode === "enter",
  );
  useEffect(() => {
    if (!canFollowUp && manualDeliveryMode !== "steer") {
      setManualDeliveryMode("steer");
    }
  }, [canFollowUp, manualDeliveryMode]);
  const activeDeliveryMode: TeamHubMessageDeliveryMode | undefined = canFollowUp
    ? queueModifierHeld
      ? "queue"
      : manualDeliveryMode
    : undefined;
  const chatComposer = ariaLabel === undefined;
  const focusSheetEnabled = !submitLabel && !voice.voiceMode.entered;
  const [focusSheetState, setFocusSheetState] = useState<{
    opener: HTMLElement | null;
    selection: FocusSheetSelection;
  } | null>(null);
  const focusSheetAllowed = focusSheetEnabled && !disabled;
  if (!focusSheetAllowed && focusSheetState !== null) {
    setFocusSheetState(null);
  }
  const activeFocusSheetState = focusSheetAllowed ? focusSheetState : null;
  const pendingFocusSheetSelectionRef = useRef<FocusSheetSelection | null>(
    null,
  );
  const focusSheetTextareaRef = useRef<HTMLTextAreaElement | null>(null);
  const handleFocusSheetTextareaElement = useCallback(
    (element: HTMLTextAreaElement | null) => {
      focusSheetTextareaRef.current = element;
    },
    [],
  );
  const promptOptimizeTenantId =
    historyScope?.tenantId ?? voiceModeTarget?.tenantId;
  const promptOptimizeRoomId = historyScope?.roomId ?? voiceModeTarget?.roomId;
  const getPromptOptimizeSelectionElement = useCallback(
    () => focusSheetTextareaRef.current ?? draft.textareaRef.current,
    [draft.textareaRef],
  );
  const promptOptimize = usePromptOptimize({
    disabled: disabled || draft.submitting || voice.voiceMode.entered,
    draft,
    enabled: focusSheetEnabled,
    getSelectionElement: getPromptOptimizeSelectionElement,
    resolveReferences: draft.resolveReferences,
    roomId: promptOptimizeRoomId,
    runner: promptOptimizeRunner,
    tenantId: promptOptimizeTenantId,
  });
  const handleEditBody = useCallback(
    (value: string, caret: number, inputType?: string) => {
      promptOptimize.handleDraftEdited();
      draft.editBody(value, caret, inputType);
    },
    [draft, promptOptimize],
  );
  useLayoutEffect(() => {
    if (activeFocusSheetState !== null) return;
    const selection = pendingFocusSheetSelectionRef.current;
    if (!selection) return;
    pendingFocusSheetSelectionRef.current = null;
    const textarea = draft.textareaRef.current;
    if (!textarea) return;
    const maxPos = textarea.value.length;
    const start = Math.max(0, Math.min(selection.start, maxPos));
    const end = Math.max(start, Math.min(selection.end, maxPos));
    textarea.setSelectionRange(start, end);
  }, [activeFocusSheetState, draft.textareaRef]);
  const openFocusSheet = useCallback(() => {
    if (
      !focusSheetEnabled ||
      disabled ||
      draft.submitting ||
      hasOpenForegroundModal()
    ) {
      return;
    }
    const opener =
      document.activeElement instanceof HTMLElement &&
      document.activeElement !== document.body &&
      document.activeElement !== document.documentElement
        ? document.activeElement
        : null;
    const textarea = draft.textareaRef.current;
    const fallbackPos = draft.bodyRef.current.length;
    const selection: FocusSheetSelection = {
      start: textarea?.selectionStart ?? fallbackPos,
      end: textarea?.selectionEnd ?? fallbackPos,
    };
    picker.closePicker();
    setFocusSheetState({ opener, selection });
  }, [
    disabled,
    draft.bodyRef,
    draft.submitting,
    draft.textareaRef,
    focusSheetEnabled,
    picker,
  ]);
  const closeFocusSheet = useCallback((selection: FocusSheetSelection) => {
    pendingFocusSheetSelectionRef.current = selection;
    setFocusSheetState(null);
  }, []);
  const restoreFocusAfterSendRef = useRef(false);
  const quoteReply = useComposerQuoteReply({ draft });
  const blockQuote = useComposerBlockQuote({
    options: blockQuotes,
    draft,
    directAgent: effectiveDirectAgent,
    disabled: disabled || voice.voiceMode.entered,
    stagedSourceId: quoteReply.stagedQuoteReply?.sourceMessageId,
    conflict:
      selectedContextMessages.length > 0 ||
      Boolean(voice.voiceMaterials?.materials.length),
  });
  const sending = useComposerSend({
    blockQuote,
    attachments,
    deliveryMode: activeDeliveryMode,
    disabled: disabled || sendBlocked,
    draft,
    history,
    onDidSend: (sentMode) => {
      if (sentMode === "queue") {
        setManualDeliveryMode("steer");
      }
      dirtyDraftRef.current = false;
      clearDiscardedDraft(recoveryScopeKey);
      setRestoredDraftNoticeOpen(false);
      promptOptimize.resetAfterSend();
      setFocusSheetState(null);
      restoreFocusAfterSendRef.current = true;
    },
    onSend,
    onStageAttachment,
    picker,
    resolveDocumentLink,
    skillOptions,
    voice,
    voiceModeTarget,
  });
  useEffect(() => {
    if (draft.submitting || !restoreFocusAfterSendRef.current) return;
    restoreFocusAfterSendRef.current = false;
    if (chatComposer && !disabled && !voice.voiceMode.entered && !submitLabel) {
      void import("./chat-ux-lingerx/composer-focus-guard").then((mod) => {
        mod.restoreComposerFocusIfSafe(draft.textareaRef.current, {
          reason: "post_send",
        });
      });
    }
  }, [
    chatComposer,
    disabled,
    draft.submitting,
    draft.textareaRef,
    submitLabel,
    voice.voiceMode.entered,
  ]);
  const focusScopeKey = historyScope
    ? `${historyScope.accountId}:${historyScope.tenantId}:${historyScope.roomId}:${historyScope.threadId ?? ""}`
    : "";
  const slashQuery = picker.skillQuery ?? picker.slashCommandQuery;
  const [templateQuery, setTemplateQuery] = useState<typeof slashQuery>(null);
  const templateTarget =
    chatComposer &&
    !submitLabel &&
    !disabled &&
    !draft.submitting &&
    !voice.voiceMode.entered &&
    slashQuery &&
    !picker.skillQuery?.explicitAgent
      ? {
          query: slashQuery,
          open: templateQuery === slashQuery,
          setOpen: (open: boolean) =>
            setTemplateQuery(open ? slashQuery : null),
          remaining:
            TEAMHUB_MESSAGE_MAX_LENGTH -
            draft.body.length +
            slashQuery.end -
            slashQuery.start,
          body: draft.body,
          textareaRef: draft.textareaRef,
          isComposing: draft.isComposing,
          editBody: draft.editBody,
          close: picker.closePicker,
        }
      : null;
  const slashPickerOpen = picker.slashPickerOpen || Boolean(templateTarget);

  // The regular picker skips Skill queries entirely without a catalog. Keep
  // a bare slash available mid-draft too, without adding a selectable command.
  function updateMentionQuery(value: string, cursor: number) {
    picker.updateMentionQuery(value, cursor);
    if (
      chatComposer &&
      !submitLabel &&
      !skillOptions.length &&
      value[cursor - 1] === "/" &&
      (!slashCommands?.length || value.slice(0, cursor - 1).trim())
    ) {
      const query = findMessageSkillQuery(
        value,
        cursor,
        draft.selectedMentionsRef.current,
        {
          allowUnscoped: true,
          mentionTokens: draft.selectedMentionTokensRef.current,
        },
      );
      if (query && !query.explicitAgent) picker.setSkillQuery(query);
    }
  }
  const prevReplyFocusStateRef = useRef({
    scopeKey: focusScopeKey,
    working: agentWorking,
  });
  useEffect(() => {
    const prev = prevReplyFocusStateRef.current;
    prevReplyFocusStateRef.current = {
      scopeKey: focusScopeKey,
      working: agentWorking,
    };
    if (
      prev.scopeKey === focusScopeKey &&
      prev.working &&
      !agentWorking &&
      chatComposer &&
      !disabled &&
      !draft.submitting &&
      !voice.voiceMode.entered &&
      !submitLabel
    ) {
      void import("./chat-ux-lingerx/composer-focus-guard").then((mod) => {
        mod.restoreComposerFocusIfSafe(draft.textareaRef.current, {
          reason: "reply_finished",
        });
      });
    }
  }, [
    agentWorking,
    chatComposer,
    disabled,
    draft.submitting,
    draft.textareaRef,
    focusScopeKey,
    submitLabel,
    voice.voiceMode.entered,
  ]);
  const clearReplyContext =
    selectedContextMessages.length > 0 && onRemoveContextMessage
      ? () => {
          for (const message of selectedContextMessages) {
            onRemoveContextMessage(message.id);
          }
        }
      : undefined;
  function selectSlashCommand(command: ComposerSlashCommand) {
    const query = picker.slashCommandQuery;
    if (command.mode === "prefix") {
      if (query) {
        const before = draft.body.slice(0, query.start);
        const after = draft.body.slice(query.end);
        const needsSpace = !after.startsWith(" ");
        const inserted = `${command.command}${needsSpace ? " " : ""}`;
        const nextBody = `${before}${inserted}${after}`;
        const nextCaret = Math.min(
          before.length + command.command.length + 1,
          nextBody.length,
        );
        draft.pendingCaretRef.current = nextCaret;
        draft.updateBody(nextBody);
      } else {
        const inserted = `${command.command} `;
        draft.pendingCaretRef.current = inserted.length;
        draft.updateBody(inserted);
      }
      picker.closePicker();
      draft.textareaRef.current?.focus();
      return;
    }
    const remainder = query ? draft.body.slice(query.end).trim() : "";
    draft.updateBody("");
    picker.closePicker();
    command.onSelect(remainder);
  }
  function triggerCommandPrefix(prefix: "/" | "@") {
    if (disabled || draft.submitting || voice.voiceMode.entered) return;
    draft.pendingCaretRef.current = prefix.length;
    draft.updateBody(prefix);
    updateMentionQuery(prefix, prefix.length);
    draft.textareaRef.current?.focus();
  }
  const { handleKeyDown } = useComposerKeyDown({
    agentWorking: canFollowUp,
    clearReplyContext,
    draft,
    history,
    insertion: picker.wrapInsertion(insertion),
    onOpenFocusSheet:
      focusSheetEnabled && !disabled && !draft.submitting
        ? openFocusSheet
        : undefined,
    onSelectSlashCommand: selectSlashCommand,
    picker: { ...picker, slashPickerOpen },
    quoteReply,
    sendShortcutMode,
    sending,
  });
  const resizeEnabled =
    chatComposer && !submitLabel && !disabled && !voice.voiceMode.entered;
  const syncHighlightScroll = useCallback(
    () =>
      syncComposerHighlightScroll(
        draft.textareaRef.current,
        draft.highlightContentRef.current,
      ),
    [draft.highlightContentRef, draft.textareaRef],
  );
  const resize = useComposerResizeViewport(resizeEnabled, draft.textareaRef);
  useComposerTextarea({
    blockQuote,
    submitDraft: sending.send,
    attachments,
    customHeight: resize.customHeight,
    draft,
    insertion,
    onCaptureDiscardedDraft: handleCaptureDiscardedDraft,
    picker,
    quoteReply,
    ref,
    voiceModeEntered: voice.voiceMode.entered,
  });
  const onDraftStateChangeRef = useRef(onDraftStateChange);
  const draftStateSnapshotRef = useRef({
    documentContexts: draft.documentContexts,
    resolveReferences: draft.resolveReferences,
    voiceMaterials: voice.voiceMaterials?.materials,
  });
  useLayoutEffect(() => {
    onDraftStateChangeRef.current = onDraftStateChange;
    draftStateSnapshotRef.current = {
      documentContexts: draft.documentContexts,
      resolveReferences: draft.resolveReferences,
      voiceMaterials: voice.voiceMaterials?.materials,
    };
  }, [
    draft.documentContexts,
    draft.resolveReferences,
    onDraftStateChange,
    voice.voiceMaterials?.materials,
  ]);
  useEffect(() => {
    if (!focusScopeKey) return;
    const flushDraft = () => {
      if (dirtyDraftRef.current) {
        dirtyDraftRef.current = false;
        const currentBody = draft.bodyRef.current;
        const snapshot = draftStateSnapshotRef.current;
        const resolved = snapshot.resolveReferences(currentBody);
        onDraftStateChangeRef.current?.({
          ...(snapshot.voiceMaterials?.length
            ? { voiceMaterials: snapshot.voiceMaterials }
            : {}),
          body: currentBody,
          documentContexts: snapshot.documentContexts,
          documentReferences: resolved.documentReferences,
          mentions: resolved.selectedMentions,
          ...(Object.keys(resolved.selectedMentionTokens).length > 0
            ? { mentionTokens: resolved.selectedMentionTokens }
            : {}),
          skillReferences: resolved.skillReferences,
        });
      }
      flushPendingRoomDrafts();
    };
    const handleVisibilityChange = () => {
      if (document.visibilityState === "hidden") {
        flushDraft();
      }
    };
    window.addEventListener("pagehide", flushDraft);
    document.addEventListener("visibilitychange", handleVisibilityChange);
    return () => {
      window.removeEventListener("pagehide", flushDraft);
      document.removeEventListener("visibilitychange", handleVisibilityChange);
    };
  }, [draft.bodyRef, focusScopeKey]);
  const recoveryNotice: DraftRecoveryNoticeKind | null =
    voice.voiceMode.entered || Boolean(submitLabel)
      ? null
      : draftPersistenceState === "memory_only" &&
          draft.body.trim().length > 0 &&
          !memoryOnlyDismissed
        ? "memory_only"
        : discardedDraft &&
            (draft.body.trim().length === 0 ||
              (discardedDraft.replacedBody !== undefined &&
                draft.body === discardedDraft.replacedBody))
          ? "discarded"
          : restoredDraftNoticeOpen && draft.body.trim().length > 0
            ? "restored"
            : null;
  const clearRestoredDraft = useCallback(() => {
    setRestoredDraftNoticeOpen(false);
    handleCaptureDiscardedDraft({
      body: draft.bodyRef.current,
      documentContexts: [...draft.documentContexts],
      documentReferences: [...draft.selectedDocumentsRef.current],
      mentions: [...draft.selectedMentionsRef.current],
      mentionTokens: { ...draft.selectedMentionTokensRef.current },
      skillReferences: [...draft.selectedSkillsRef.current],
    });
    blockQuote.remove();
    picker.rearviewComposer.clearAttachedEntries();
    draft.setDocumentContexts([]);
    draft.updateBody("", []);
    attachments.setAttachmentError(null);
    draft.setMessageError(null);
    attachments.updateSelectedFiles(() => []);
    attachments.attachmentIntentKeyRef.current = undefined;
    picker.closePicker();
    draft.selectedMentionsRef.current = [];
    draft.selectedMentionTokensRef.current = {};
    draft.selectedDocumentsRef.current = [];
    draft.selectedSkillsRef.current = [];
  }, [attachments, blockQuote, draft, handleCaptureDiscardedDraft, picker]);
  const restoreDiscardedDraft = useCallback(() => {
    const snapshot = getDiscardedDraft(recoveryScopeKey);
    if (!snapshot) return;
    clearDiscardedDraft(recoveryScopeKey);
    draft.selectedMentionsRef.current = [...snapshot.mentions];
    draft.selectedMentionTokensRef.current = snapshot.mentionTokens
      ? { ...snapshot.mentionTokens }
      : {};
    draft.selectedDocumentsRef.current = [...snapshot.documentReferences];
    draft.selectedSkillsRef.current = [...snapshot.skillReferences];
    const nextContexts = [...snapshot.documentContexts];
    draft.setDocumentContexts(nextContexts);
    draft.pendingCaretRef.current = snapshot.body.length;
    draft.updateBody(snapshot.body, nextContexts);
    const textarea = draft.textareaRef.current;
    if (textarea) {
      textarea.focus();
      textarea.setSelectionRange(snapshot.body.length, snapshot.body.length);
    }
  }, [draft, recoveryScopeKey]);
  const dismissRecoveryNotice = useCallback(() => {
    if (recoveryNotice === "memory_only") {
      setMemoryOnlyDismissed(true);
    } else if (recoveryNotice === "discarded") {
      clearDiscardedDraft(recoveryScopeKey);
    } else if (recoveryNotice === "restored") {
      setRestoredDraftNoticeOpen(false);
    }
  }, [recoveryNotice, recoveryScopeKey]);
  const voiceTurn = useComposerVoiceTurn({
    agentWorking,
    disabled,
    sendBlocked,
    submitting: draft.submitting,
    draft,
    isVoiceDraftCurrent,
    onSend,
    onVoiceModePresentation,
    selectedContextMessages,
    selectedFileCount: attachments.selectedFiles.length,
    sending,
    voice,
    voiceModeTarget,
  });

  const { body, currentReferences, updateBody } = draft;
  return {
    ...voiceTurn,
    blockQuote,
    activeMentionIndex: picker.activeMentionIndex,
    activePickerLength: templateTarget?.open ? 0 : picker.activePickerLength,
    appDiscovery: picker.appDiscovery,
    rearviewComposer: picker.rearviewComposer,
    rearviewMentions: picker.rearviewMentions,
    availableMentionTabs: picker.availableMentionTabs,
    availableSkillSources: picker.availableSkillSources,
    ariaLabel: ariaLabel ?? t(composerMessages.messageRoom),
    // Voice Mode finds the chat composer by this marker, not by its label,
    // which follows the language.
    chatComposer,
    closeFocusSheet,
    focusSheetEnabled,
    focusSheetState: activeFocusSheetState,
    handleFocusSheetTextareaElement,
    openFocusSheet,
    promptOptimize,
    clearRestoredDraft,
    dismissRecoveryNotice,
    recoveryNotice,
    restoreDiscardedDraft,
    resize,
    resizeEnabled,
    syncHighlightScroll,
    attachmentEnabled,
    attachmentError: attachments.attachmentError,
    directAgent: effectiveDirectAgent,
    documentContexts: draft.documentContexts,
    atPickerItems: picker.atPickerItems,
    autoFocus,
    body,
    closePicker: picker.closePicker,
    commandHints,
    deliveryMode: activeDeliveryMode,
    disabled,
    documentMentionsEnabled,
    sendBlocked,
    documentOptions: draft.documentOptions,
    documentReferences: currentReferences.documentReferences,
    everyoneMentionEnabled,
    unresolvedDocuments: currentReferences.unresolvedDocuments,
    removeDocumentReference: draft.removeDocumentReference,
    dismissQuoteReply: quoteReply.dismissQuoteReply,
    effectiveSkillSourceFilter: picker.effectiveSkillSourceFilter,
    fileInputRef: attachments.fileInputRef,
    handleFiles: attachments.handleFiles,
    handleKeyDown,
    handlePaste,
    highlightContentRef: draft.highlightContentRef,
    sheetTextareaRef: draft.sheetTextareaRef,
    historyPosition: history.position,
    insertAtPickerItem: insertion.insertAtPickerItem,
    insertSkill: insertion.insertSkill,
    isComposing: draft.isComposing,
    lengthStatusId: draft.lengthStatusId,
    admittableAgentIds,
    matchingSkills: picker.matchingSkills,
    matchingSlashCommands: picker.matchingSlashCommands,
    mentionComputerIdentities,
    mentionComputerLabels,
    mentionListId: picker.mentionListId,
    mentionOptionsCount: mentionOptions.length,
    mentionQuery: picker.mentionQuery,
    mentionTab: picker.mentionTab,
    mentionTokenMap,
    mentions: currentReferences.mentions,
    mentionTokens: currentReferences.mentionTokens,
    messageError: draft.messageError,
    onLoadMoreDocuments,
    onManageSkills,
    onOpenDocumentContext,
    onCancel,
    onRemoveContextMessage,
    placeholder: placeholder ?? t(composerMessages.messageThisRoom),
    queueModifierHeld,
    resolvingDocumentLinks: draft.resolvingDocumentLinks,
    removeAttachment: attachments.removeAttachment,
    retryAttachment: attachments.retryAttachment,
    selectedContextMessages,
    selectedFiles: attachments.selectedFiles,
    send: sending.send,
    setDeliveryMode: setManualDeliveryMode,
    setMentionSelection: picker.setMentionSelection,
    setMentionTab: picker.setMentionTab,
    setSkillSourceFilter: picker.setSkillSourceFilter,
    submitLabel,
    setDocumentContexts: (next: RoomComposerDocumentContext[]) => {
      draft.setDocumentContexts(next);
      updateBody(body, next);
    },
    selectSlashCommand,
    skillQuery: picker.skillQuery,
    skillOptions,
    skillReferences: currentReferences.skillReferences,
    skillTokenMap: picker.skillTokenMap,
    slashCommandQuery: picker.slashCommandQuery,
    slashCommands,
    slashPickerItems: picker.slashPickerItems,
    slashPickerOpen,
    templateTarget,
    stagedQuoteReply: quoteReply.stagedQuoteReply,
    submitting: draft.submitting,
    textareaRef: draft.textareaRef,
    triggerCommandPrefix,
    editBody: handleEditBody,
    updateMentionQuery,
    voiceMode: voice.voiceMode,
    visibleBody: draft.visibleBody,
    voiceModeTarget,
  };
}

type MessageComposerController = ReturnType<typeof useMessageComposer>;

function MessageComposerView({
  agentPeek,
  composerHeaderAddon,
  hasAgentMembers,
  modelSwitch,
  slashSectionLabel,
  toolbarAddon,
  controller,
}: {
  agentPeek?: MessageComposerProps["agentPeek"];
  composerHeaderAddon?: ReactNode;
  controller: MessageComposerController;
  hasAgentMembers?: boolean;
  modelSwitch?: ReactNode;
  slashSectionLabel?: string;
  toolbarAddon?: ReactNode;
}) {
  const {
    attachmentEnabled,
    attachmentError,
    documentContexts,
    body,
    dismissQuoteReply,
    historyPosition,
    lengthStatusId,
    mentions,
    messageError,
    onOpenDocumentContext,
    onRemoveContextMessage,
    removeAttachment,
    retryAttachment,
    selectedContextMessages,
    selectedFiles,
    setDocumentContexts,
    stagedQuoteReply,
    submitting,
    textareaRef,
    voiceMode,
    visibleBody,
    voiceModeTarget,
    voiceMaterialRows,
  } = controller;
  const t = useT();
  const peek = useComposerPeek();
  const { submitted: peekSubmitted } = peek;
  useEffect(() => {
    if (submitting) peekSubmitted();
  }, [peekSubmitted, submitting]);
  const peekAgents = agentPeek
    ? (agentPeek.directAgent
        ? [agentPeek.directAgent]
        : mentions.filter(
            (mention, index) =>
              mention.kind === "agent" &&
              mentions.findIndex((other) => other.id === mention.id) === index,
          )
      ).filter((agent) => !agentPeek.busyAgentIds.includes(agent.id))
    : [];
  const rearview = controller.rearviewComposer.attachedEntries.length
    ? {
        entries: controller.rearviewComposer.attachedEntries,
        onRemove: controller.rearviewComposer.removeAttachedEntry,
      }
    : undefined;
  const effectiveAttachmentError =
    attachmentError ?? failedUploadMessage(selectedFiles, t);
  const compact =
    !controller.blockQuote.quote &&
    documentContexts.length === 0 &&
    !rearview &&
    controller.unresolvedDocuments.length === 0 &&
    selectedContextMessages.length === 0 &&
    selectedFiles.length === 0 &&
    !attachmentError &&
    !messageError &&
    !voiceMaterialRows &&
    !voiceMode.entered;

  return (
    <div className="room-readable relative">
      <ComposerAgentPeek
        agents={peekAgents}
        blink={peek.blink}
        onDismiss={peek.dismiss}
        onReturnFocus={() => textareaRef.current?.focus()}
        suppressed={agentPeek?.suppressed}
        visible={peek.visible}
      />
      <ComposerPickerMenus
        controller={controller}
        slashSectionLabel={slashSectionLabel}
      />
      {!voiceMode.entered ? composerHeaderAddon : null}
      {controller.recoveryNotice !== null &&
      !voiceMode.entered &&
      !controller.submitLabel ? (
        <Suspense fallback={null}>
          <LazyDraftRecoveryStrip
            body={body}
            notice={controller.recoveryNotice}
            onClearRestored={controller.clearRestoredDraft}
            onDismiss={controller.dismissRecoveryNotice}
            onUndoDiscard={controller.restoreDiscardedDraft}
          />
        </Suspense>
      ) : null}

      <div
        className="message-composer-box relative"
        data-voice-mode={voiceMode.entered || undefined}
        data-voice-prefix={(voiceMode.entered && visibleBody) || undefined}
        data-attachment-enabled={attachmentEnabled || undefined}
        data-compact={compact || undefined}
      >
        {controller.resize.canResize ? (
          <Suspense fallback={null}>
            <ComposerResizeHandle
              onSyncHighlightScroll={controller.syncHighlightScroll}
              textareaRef={controller.textareaRef}
              viewport={controller.resize}
            />
          </Suspense>
        ) : null}
        {voiceModeTarget && voiceMaterialRows ? (
          <VoiceMaterialsPreview />
        ) : null}
        {controller.activeRunVoiceDraft ? (
          <ActiveRunVoiceSteer
            disabled={
              controller.disabled ||
              controller.sendBlocked ||
              controller.submitting
            }
            draft={controller.activeRunVoiceDraft}
            onCancel={controller.cancelActiveRunVoiceDraft}
            onChange={controller.updateActiveRunVoiceDraft}
            onSend={controller.confirmActiveRunVoiceDraft}
          />
        ) : null}
        {controller.unresolvedDocuments.map(({ reference, issue }) => (
          <div
            className="flex flex-wrap items-center gap-1 px-2 py-1 text-xs text-app-muted"
            key={documentReferenceKey(reference)}
            role={issue.kind === "loading" ? "status" : "alert"}
          >
            <span className="max-w-full truncate font-medium text-app-ink">
              {reference.token}
            </span>
            <span className="flex-1">
              {t(
                issue.kind === "loading"
                  ? composerMessages.referencesLoadingRetry
                  : issue.kind === "failed"
                    ? composerMessages.documentsOutsideRoomFailed
                    : composerMessages.documentReferencesUnavailable,
              )}
            </span>
            {issue.kind === "failed" ? (
              <Button size="compact" onClick={issue.retry}>
                {t(commonMessages.retry)}
              </Button>
            ) : null}
            <Button
              size="compact"
              tone="ghost"
              data-voice-risk="never"
              aria-label={t(composerMessages.removeFile, {
                name: reference.token,
              })}
              onClick={() => controller.removeDocumentReference(reference)}
            >
              {t(commonMessages.remove)}
            </Button>
          </div>
        ))}
        <DocumentContextChips
          contexts={documentContexts}
          onOpen={onOpenDocumentContext}
          onRemove={(context) =>
            setDocumentContexts(
              documentContexts.filter(
                (candidate) =>
                  candidate.documentVersionId !== context.documentVersionId,
              ),
            )
          }
        />
        {rearview && !controller.focusSheetState ? (
          <Suspense fallback={null}>
            <RearviewComposerChips
              {...rearview}
              editorRef={textareaRef}
              onJumpToRoom={controller.rearviewComposer.jumpToSourceRoom}
              onRegisterNavigate={controller.rearviewComposer.registerNavigate}
            />
          </Suspense>
        ) : null}
        <ReplyContextPreview
          messages={selectedContextMessages}
          onRemove={onRemoveContextMessage}
        />
        <StagedQuoteStrip
          onDismiss={dismissQuoteReply}
          reply={stagedQuoteReply}
        />
        <BlockQuotePreview
          {...controller.blockQuote}
          disabled={
            controller.disabled || voiceMode.entered || controller.submitting
          }
        />
        <AttachmentError
          message={effectiveAttachmentError}
          source={attachmentError ? "validation" : "failed-upload"}
        />
        <AttachmentPreviews
          attachments={selectedFiles}
          onRemove={removeAttachment}
          onRetry={retryAttachment}
        />
        {historyPosition ? (
          <p className="message-composer-history px-2 text-[12px] leading-4 tabular-nums text-app-placeholder">
            {t(composerMessages.historyPosition, historyPosition)}
          </p>
        ) : null}
        <ComposerEditor controller={controller} peek={peek} />
        {showsNoAgentMentionHint({
          body:
            controller.slashCommands &&
            controller.slashCommands.some((cmd) => {
              if (cmd.mode === "prefix") return false;
              const trimmed = body.trimStart().toLocaleLowerCase();
              const token = cmd.command.toLocaleLowerCase();
              return trimmed === token || trimmed.startsWith(`${token} `);
            })
              ? ""
              : body,
          documentContextCount: documentContexts.length,
          everyoneMentionEnabled: controller.everyoneMentionEnabled,
          fileCount: selectedFiles.length,
          hasAgentMembers,
          mentions,
          voiceModeEntered: voiceMode.entered,
        }) ? (
          <p
            className="message-composer-agent-hint px-2 text-[12px] leading-4 text-app-muted"
            role="status"
          >
            {t(composerMessages.noAgentMentioned)}
          </p>
        ) : null}
        <MessageLengthStatus
          bodyLength={body.length}
          error={messageError}
          id={lengthStatusId}
        />
        <ComposerSendControls
          controller={controller}
          modelSwitch={modelSwitch}
          toolbarAddon={toolbarAddon}
        />
      </div>
      {controller.focusSheetState ? (
        <Suspense fallback={null}>
          <LazyComposerFocusSheet
            attachmentError={
              attachmentError ?? failedUploadMessage(selectedFiles, t)
            }
            blockQuoteNode={
              controller.blockQuote.quote ? (
                <BlockQuotePreview
                  {...controller.blockQuote}
                  disabled={controller.disabled || submitting}
                />
              ) : undefined
            }
            body={body}
            deliveryMode={controller.deliveryMode}
            disabled={controller.disabled}
            documentContexts={documentContexts}
            fallbackReturnFocus={() => textareaRef.current}
            sheetTextareaRef={controller.sheetTextareaRef}
            initialOpener={controller.focusSheetState.opener}
            initialSelection={controller.focusSheetState.selection}
            maxLength={TEAMHUB_MESSAGE_MAX_LENGTH}
            messageError={messageError}
            rearview={rearview}
            onClose={controller.closeFocusSheet}
            onDismissQuoteReply={dismissQuoteReply}
            onEditBody={controller.editBody}
            onPaste={controller.handlePaste}
            onRemoveAttachment={removeAttachment}
            onRemoveContextMessage={onRemoveContextMessage}
            onRemoveDocumentContext={(context) =>
              setDocumentContexts(
                documentContexts.filter(
                  (candidate) =>
                    candidate.documentVersionId !== context.documentVersionId,
                ),
              )
            }
            onRetryAttachment={retryAttachment}
            onSend={(overrideDeliveryMode) => {
              void controller.send(overrideDeliveryMode);
            }}
            onTextareaElement={controller.handleFocusSheetTextareaElement}
            placeholder={controller.placeholder}
            promptOptimizeControls={
              controller.promptOptimize.available ? (
                <PromptOptimizeControls
                  canUndo={controller.promptOptimize.canUndo}
                  disabled={controller.promptOptimize.disabled}
                  hasDraft={controller.promptOptimize.hasDraft}
                  liveAnnouncement={controller.promptOptimize.liveAnnouncement}
                  onOptimize={controller.promptOptimize.optimize}
                  onUndo={controller.promptOptimize.undo}
                  optimizing={controller.promptOptimize.optimizing}
                  testIdPrefix="focus-sheet-prompt-optimize"
                />
              ) : undefined
            }
            selectedContextMessages={selectedContextMessages}
            selectedFiles={selectedFiles}
            sendDisabled={
              controller.disabled ||
              controller.sendBlocked ||
              submitting ||
              controller.resolvingDocumentLinks > 0 ||
              controller.unresolvedDocuments.length > 0 ||
              body.trim().length > TEAMHUB_MESSAGE_MAX_LENGTH ||
              selectedFiles.some(
                (attachment) => attachment.status !== "ready",
              ) ||
              (!body.trim() &&
                !controller.blockQuote.quote &&
                selectedFiles.length === 0 &&
                documentContexts.length === 0 &&
                !rearview)
            }
            stagedQuoteReply={stagedQuoteReply}
            submitting={submitting}
          />
        </Suspense>
      ) : null}
    </div>
  );
}

/** The `@` mention and `/` Skill menus that float above the editor. */
function ComposerPickerMenus({
  controller: {
    activeMentionIndex,
    admittableAgentIds,
    appDiscovery,
    atPickerItems,
    rearviewMentions,
    availableMentionTabs,
    availableSkillSources,
    closePicker,
    effectiveSkillSourceFilter,
    insertAtPickerItem,
    insertSkill,
    mentionComputerIdentities,
    mentionComputerLabels,
    mentionListId,
    mentionQuery,
    mentionTab,
    mentionTokenMap,
    onLoadMoreDocuments,
    onManageSkills,
    selectSlashCommand,
    setMentionSelection,
    setMentionTab,
    setSkillSourceFilter,
    skillQuery,
    skillTokenMap,
    slashPickerItems,
    slashPickerOpen,
    templateTarget,
  },
  slashSectionLabel,
}: {
  controller: MessageComposerController;
  slashSectionLabel?: string;
}) {
  return (
    <>
      {mentionQuery ? (
        <MentionMenu
          activeIndex={activeMentionIndex}
          admittableAgentIds={admittableAgentIds}
          appDiscovery={appDiscovery}
          rearviewMentions={rearviewMentions}
          computerIdentities={mentionComputerIdentities}
          computerLabels={mentionComputerLabels}
          items={atPickerItems}
          listId={mentionListId}
          mentionTokenMap={mentionTokenMap}
          onReachEnd={
            mentionTab === "people" || mentionTab === "apps"
              ? undefined
              : onLoadMoreDocuments
          }
          onSelect={insertAtPickerItem}
          onSelectionChange={setMentionSelection}
          onTabChange={(tab) => {
            setMentionTab(tab);
            setMentionSelection(0);
          }}
          queryKey={`${mentionTab}:${mentionQuery.query}`}
          tab={mentionTab}
          tabs={availableMentionTabs}
        />
      ) : null}
      {slashPickerOpen ? (
        <Suspense fallback={null}>
          <ComposerSlashMenu
            activeIndex={activeMentionIndex}
            availableSources={availableSkillSources}
            items={slashPickerItems}
            listId={mentionListId}
            onManageSkills={
              onManageSkills
                ? (scopedAgent) => {
                    closePicker();
                    onManageSkills(scopedAgent);
                  }
                : undefined
            }
            onSelectCommand={selectSlashCommand}
            onSelectSkill={insertSkill}
            onSelectionChange={setMentionSelection}
            onSourceFilterChange={setSkillSourceFilter}
            sectionLabel={slashSectionLabel}
            skillQuery={skillQuery}
            sourceFilter={effectiveSkillSourceFilter}
            templateTarget={templateTarget}
            tokenMap={skillTokenMap}
          />
        </Suspense>
      ) : null}
    </>
  );
}

/** The textarea with its structured-token highlight layer underneath. */
function ComposerEditor({
  controller: {
    activeMentionIndex,
    activePickerLength,
    ariaLabel,
    autoFocus,
    body,
    chatComposer,
    closePicker,
    commandHints,
    directAgent,
    disabled,
    documentMentionsEnabled,
    documentOptions,
    documentReferences,
    everyoneMentionEnabled,
    handleKeyDown,
    handlePaste,
    highlightContentRef,
    isComposing,
    lengthStatusId,
    mentionListId,
    mentionOptionsCount,
    mentionQuery,
    mentions,
    mentionTokens,
    messageError,
    placeholder,
    skillOptions,
    skillReferences,
    slashCommands,
    slashPickerOpen,
    submitting,
    textareaRef,
    triggerCommandPrefix,
    editBody,
    updateMentionQuery,
    visibleBody,
    voiceMode,
  },
  peek,
}: {
  controller: MessageComposerController;
  peek: ReturnType<typeof useComposerPeek>;
}) {
  // The overlay keeps drawing mentions while an input method composes; it
  // underlines the uncommitted text itself, as the hidden textarea would.
  const [composition, setComposition] = useState<ComposerComposition | null>(
    null,
  );
  // An input method may recompose text already in the draft, as Android
  // keyboards do when the caret backs into a word, so the composed range is
  // read from the caret after each input, never from where composition began.
  const composedLength = useRef(0);
  const showSlashHint = Boolean(
    commandHints && (slashCommands?.length || skillOptions.length > 0),
  );
  const showMentionHint = Boolean(
    commandHints && (mentionOptionsCount > 0 || documentMentionsEnabled),
  );
  const showCommandHints =
    (showSlashHint || showMentionHint) &&
    !visibleBody &&
    !composition &&
    !disabled &&
    !submitting &&
    !voiceMode.entered &&
    !mentionQuery &&
    !slashPickerOpen;
  const inlinePrefixHint =
    !slashPickerOpen &&
    !mentionQuery &&
    !composition &&
    !disabled &&
    !submitting &&
    !voiceMode.entered
      ? resolveActivePrefixInlineHint(visibleBody, slashCommands)
      : null;
  return (
    <div className="message-composer-editor group/editor relative">
      <textarea
        aria-label={ariaLabel}
        // eslint-disable-next-line jsx-a11y/no-autofocus -- the field is focused on purpose because the user just opened this dialog or inline editor
        autoFocus={autoFocus}
        aria-describedby={
          messageError || body.length >= TEAMHUB_MESSAGE_MAX_LENGTH * 0.9
            ? lengthStatusId
            : undefined
        }
        aria-activedescendant={
          activePickerLength
            ? `${mentionListId}-${activeMentionIndex}`
            : undefined
        }
        aria-autocomplete="list"
        aria-controls={
          mentionQuery || slashPickerOpen ? mentionListId : undefined
        }
        data-chat-composer={chatComposer ? "" : undefined}
        data-command-hints={showCommandHints ? "true" : undefined}
        className="message-composer-input relative z-[1] block w-full resize-none bg-transparent outline-none"
        maxLength={TEAMHUB_MESSAGE_MAX_LENGTH}
        onChange={(event) => {
          peek.typed(event.target.value.length);
          editBody(
            event.target.value,
            event.target.selectionStart,
            (event.nativeEvent as InputEvent).inputType,
          );
          updateMentionQuery(
            event.target.value,
            event.target.selectionStart ?? event.target.value.length,
          );
        }}
        onCompositionEnd={(event) => {
          isComposing.current = false;
          setComposition(null);
          updateMentionQuery(
            event.currentTarget.value,
            event.currentTarget.selectionStart ??
              event.currentTarget.value.length,
          );
        }}
        onCompositionStart={() => {
          isComposing.current = true;
          composedLength.current = 0;
          setComposition(null);
        }}
        // Input-method candidates count as typing before they commit.
        onCompositionUpdate={(event) => {
          peek.typed(event.currentTarget.value.length);
          composedLength.current = event.data.length;
        }}
        // Every composition step fires input, even one that leaves the value
        // as it was, which change skips.
        onInput={(event) => {
          if (!isComposing.current) return;
          const end =
            event.currentTarget.selectionStart ??
            event.currentTarget.value.length;
          setComposition({
            start: Math.max(0, end - composedLength.current),
            end,
          });
        }}
        onKeyDown={handleKeyDown}
        onPaste={(event) => {
          peek.pasted();
          handlePaste(event);
        }}
        onClick={closePicker}
        onScroll={(event) =>
          syncComposerHighlightScroll(
            event.currentTarget,
            highlightContentRef.current,
          )
        }
        placeholder={placeholder}
        disabled={disabled}
        readOnly={submitting || voiceMode.entered}
        ref={textareaRef}
        rows={1}
        value={visibleBody}
      />
      <ComposerHighlight
        body={visibleBody}
        composition={composition}
        directAgent={directAgent}
        documentOptions={documentOptions}
        documentReferences={documentReferences}
        everyoneMentionEnabled={everyoneMentionEnabled}
        highlightContentRef={highlightContentRef}
        inlinePrefixHint={inlinePrefixHint}
        mentions={mentions}
        mentionTokens={mentionTokens}
        skillOptions={skillOptions}
        skillReferences={skillReferences}
      />
      {showCommandHints ? (
        <ComposerCommandHints
          onTrigger={triggerCommandPrefix}
          showMention={showMentionHint}
          showSlash={showSlashHint}
          slashCommands={slashCommands}
        />
      ) : null}
    </div>
  );
}

/** Quiet empty-state `/` and `@` discovery triggers aligned to the first editor line. */
function ComposerCommandHints({
  onTrigger,
  showMention,
  showSlash,
  slashCommands,
}: {
  onTrigger: (prefix: "/" | "@") => void;
  showMention: boolean;
  showSlash: boolean;
  slashCommands?: readonly ComposerSlashCommand[];
}) {
  const t = useT();
  const slashCommandsSummary = slashCommands
    ?.map((item) => item.command)
    .join(" · ");
  const slashTooltip = slashCommandsSummary
    ? t(composerMessages.commandHintSlashTooltip, {
        commands: slashCommandsSummary,
      })
    : t(composerMessages.commandHintSlashAria);
  return (
    <div
      className="composer-command-hints invisible group-focus-within/editor:visible pointer-events-none absolute right-1.5 top-[4px] z-[2] flex items-center gap-1 select-none"
      data-composer-command-hints="true"
    >
      {showSlash ? (
        <button
          aria-label={t(composerMessages.commandHintSlashAria)}
          className="group/hint pointer-events-auto inline-flex h-7 items-center gap-1.5 rounded-lg px-1.5 text-[12px] leading-none text-app-placeholder transition-colors duration-150 motion-reduce:transition-none hover:bg-app-hover/70 hover:text-app-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          data-testid="composer-slash-hint"
          data-voice-risk="never"
          onClick={() => onTrigger("/")}
          onMouseDown={(event) => event.preventDefault()}
          title={slashTooltip}
          type="button"
        >
          <kbd className="inline-flex h-5 min-w-5 items-center justify-center rounded-[5px] border border-app-border/80 bg-app-surface-soft/75 px-1 font-mono text-[11px] font-medium leading-none text-app-muted transition-colors duration-150 motion-reduce:transition-none group-hover/hint:border-app-border-strong group-hover/hint:bg-app-surface group-hover/hint:text-app-ink">
            /
          </kbd>
          <span className="composer-command-hint-label">
            {t(composerMessages.commandHintSlashLabel)}
          </span>
        </button>
      ) : null}
      {showMention ? (
        <button
          aria-label={t(composerMessages.commandHintMentionAria)}
          className="group/hint pointer-events-auto inline-flex h-7 items-center gap-1.5 rounded-lg px-1.5 text-[12px] leading-none text-app-placeholder transition-colors duration-150 motion-reduce:transition-none hover:bg-app-hover/70 hover:text-app-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          data-testid="composer-mention-hint"
          data-voice-risk="never"
          onClick={() => onTrigger("@")}
          onMouseDown={(event) => event.preventDefault()}
          title={t(composerMessages.commandHintMentionTooltip)}
          type="button"
        >
          <kbd className="inline-flex h-5 min-w-5 items-center justify-center rounded-[5px] border border-app-border/80 bg-app-surface-soft/75 px-1 font-mono text-[11px] font-medium leading-none text-app-muted transition-colors duration-150 motion-reduce:transition-none group-hover/hint:border-app-border-strong group-hover/hint:bg-app-surface group-hover/hint:text-app-ink">
            @
          </kbd>
          <span className="composer-command-hint-label">
            {t(composerMessages.commandHintMentionLabel)}
          </span>
        </button>
      ) : null}
    </div>
  );
}

const COMPOSER_EXPAND_WRITING_MIN_CHARS = 120;

/** The toolbar with send, attachments, and the lazy Voice Mode controls. */
function ComposerSendControls({
  controller: {
    attachmentEnabled,
    blockQuote,
    body,
    deliveryMode,
    disabled,
    sendBlocked,
    documentContexts,
    draftHasMentions,
    unresolvedDocuments,
    fileInputRef,
    focusSheetEnabled,
    focusSheetState,
    handleFiles,
    onCancel,
    openFocusSheet,
    promptOptimize,
    queueModifierHeld,
    rearviewComposer,
    resolvingDocumentLinks,
    selectedFiles,
    send,
    setDeliveryMode,
    submitLabel,
    submitting,
    voiceHasMaterials,
    voiceMode,
    voiceModeEmpty,
    voiceModeTarget,
    voicePrefix,
    voiceSessionActiveHere,
  },
  modelSwitch,
  toolbarAddon,
}: {
  controller: MessageComposerController;
  modelSwitch?: ReactNode;
  toolbarAddon?: ReactNode;
}) {
  const voicePolicy = useVoiceMediaPolicy(
    voiceModeTarget?.tenantId ?? "",
    Boolean(voiceModeTarget),
  );
  // A deployment that cannot run voice has no Voice Mode, so the empty
  // composer keeps its send button; one that can shows Voice Mode even before
  // a key exists, and the button asks for the key. Older servers without
  // `voice_available` offer it only once Soniox or xAI is configured. Until
  // the policy answers the voice entry keeps the slot, so a deployment with
  // voice never flashes the send button first.
  const voiceOff =
    voicePolicy !== undefined &&
    !(
      voicePolicy.voice_available ??
      (voicePolicy.voice_media_supported || voicePolicy.live_supported === true)
    );
  const voicePackAvailability = useVoicePackAvailability(
    Boolean(voiceModeTarget && voiceOff),
  );
  const slimVoicePackInstallable =
    voiceOff && voicePackAvailability.installableOnSlim;
  const hasDraftPayload = Boolean(
    body.trim() ||
    blockQuote.quote ||
    selectedFiles.length > 0 ||
    documentContexts.length > 0 ||
    rearviewComposer.attachedEntries.length > 0,
  );
  const showDeliveryToggle = Boolean(
    deliveryMode !== undefined && hasDraftPayload,
  );
  const showExpandWritingButton = Boolean(
    focusSheetEnabled &&
    (focusSheetState !== null ||
      body.includes("\n") ||
      body.length >= COMPOSER_EXPAND_WRITING_MIN_CHARS),
  );
  const showPromptOptimizeControls = Boolean(
    promptOptimize.available &&
    (body.trim().length > 0 ||
      promptOptimize.optimizing ||
      promptOptimize.canUndo),
  );
  return (
    <ComposerToolbar
      attachmentEnabled={attachmentEnabled}
      deliveryMode={deliveryMode}
      disabled={disabled || submitting || voiceMode.entered}
      fileInputRef={fileInputRef}
      focusSheetEnabled={showExpandWritingButton}
      onDeliveryModeChange={setDeliveryMode}
      onExpandWriting={openFocusSheet}
      onFilesChange={handleFiles}
      onCancel={onCancel}
      onSend={(event) => {
        const queueClick =
          deliveryMode !== undefined &&
          Boolean(
            event && (event.metaKey || event.ctrlKey || queueModifierHeld),
          );
        void send(queueClick ? "queue" : undefined);
      }}
      promptOptimizeControls={
        showPromptOptimizeControls ? (
          <PromptOptimizeControls
            canUndo={promptOptimize.canUndo}
            disabled={promptOptimize.disabled}
            hasDraft={promptOptimize.hasDraft}
            liveAnnouncement={promptOptimize.liveAnnouncement}
            onOptimize={promptOptimize.optimize}
            onUndo={promptOptimize.undo}
            optimizing={promptOptimize.optimizing}
          />
        ) : undefined
      }
      queueModifierHeld={queueModifierHeld}
      showDeliveryToggle={showDeliveryToggle}
      submitLabel={submitLabel}
      voiceModeControls={
        voiceModeTarget &&
        (!voiceOff || slimVoicePackInstallable) &&
        ((voiceModeEmpty && !draftHasMentions && !blockQuote.quote) ||
          voiceMode.entered ||
          voiceSessionActiveHere) ? (
          <>
            <Suspense fallback={null}>
              <VoiceModeControls
                key={voiceModeTarget.roomId}
                target={voiceModeTarget}
                disabled={disabled || submitting}
                empty={voiceModeEmpty}
                prefix={voicePrefix}
                policy={voicePolicy}
                slimVoicePackInstallable={slimVoicePackInstallable}
              />
            </Suspense>
          </>
        ) : undefined
      }
      modelSwitch={modelSwitch}
      toolbarAddon={toolbarAddon}
      voiceModeEntered={voiceMode.entered}
      keepSendWithVoice={voiceHasMaterials && !voiceMode.entered}
      sendDisabled={
        disabled ||
        sendBlocked ||
        submitting ||
        resolvingDocumentLinks > 0 ||
        unresolvedDocuments.length > 0 ||
        body.trim().length > TEAMHUB_MESSAGE_MAX_LENGTH ||
        selectedFiles.some((attachment) => attachment.status !== "ready") ||
        !hasDraftPayload
      }
    />
  );
}

function DocumentContextChips({
  contexts,
  onOpen,
  onRemove,
}: {
  contexts: RoomComposerDocumentContext[];
  onOpen?: (context: RoomComposerDocumentContext) => void;
  onRemove: (context: RoomComposerDocumentContext) => void;
}) {
  const t = useT();
  if (contexts.length === 0) return null;
  return (
    <div
      aria-label={t(composerMessages.artifactContexts)}
      className="mb-2 flex flex-wrap gap-2"
    >
      {contexts.map((context) => (
        <div
          className="flex min-w-0 max-w-full items-center gap-1 rounded-md border border-app-border-strong bg-app-surface-soft p-1"
          key={context.documentVersionId}
        >
          <button
            aria-label={t(composerMessages.openContextVersion, {
              filename: context.filename,
              version: String(context.versionNumber),
            })}
            className="flex min-w-0 items-center gap-2 rounded px-1.5 py-1 text-left focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-app-focus"
            disabled={!onOpen}
            onClick={() => onOpen?.(context)}
            type="button"
          >
            <Icon
              icon={FileLockedIcon}
              className="shrink-0 text-app-accent"
              size={16}
            />
            <span className="min-w-0">
              <span className="block truncate text-xs font-semibold text-app-body">
                {context.filename}
              </span>
              <span className="block truncate text-[12px] text-app-subtle">
                {t(composerMessages.contextVersion, {
                  room: context.sourceRoomName,
                  version: String(context.versionNumber),
                })}
              </span>
            </span>
            {onOpen ? (
              <Icon
                icon={LinkSquare02Icon}
                className="shrink-0 text-app-subtle"
                size={12}
              />
            ) : null}
          </button>
          <Button
            data-voice-risk="never"
            aria-label={t(composerMessages.removeContextVersion, {
              filename: context.filename,
              version: String(context.versionNumber),
            })}
            onClick={() => onRemove(context)}
            size="compactIcon"
            title={t(composerMessages.removeContext)}
            tone="ghost"
          >
            <Icon icon={Cancel01Icon} size={14} />
          </Button>
        </div>
      ))}
    </div>
  );
}

type ComposerReferenceMatch = { start: number; end: number; token: string } & (
  | { kind: "everyone" }
  | { kind: "actor"; actor: TeamHubActorRef }
  | { kind: "document"; document: MessageDocumentOption }
  | { kind: "skill"; skill: MessageSkillOption }
);

interface ComposerComposition {
  start: number;
  end: number;
}

function ComposerHighlight({
  body,
  composition,
  directAgent,
  documentOptions,
  documentReferences,
  everyoneMentionEnabled,
  highlightContentRef,
  inlinePrefixHint,
  mentions,
  mentionTokens,
  skillOptions,
  skillReferences,
}: {
  body: string;
  composition: ComposerComposition | null;
  directAgent?: TeamHubActorRef;
  documentOptions: MessageDocumentOption[];
  documentReferences: RoomComposerDocumentReference[];
  everyoneMentionEnabled?: boolean;
  highlightContentRef: RefObject<HTMLDivElement | null>;
  inlinePrefixHint?: string | null;
  mentions: TeamHubActorRef[];
  mentionTokens?: Readonly<Record<string, string>>;
  skillOptions: MessageSkillOption[];
  skillReferences: TeamHubMessageSkillReference[];
}) {
  const references = findComposerReferenceMatches(
    body,
    mentions,
    mentionTokens,
    documentReferences,
    documentOptions,
    skillReferences,
    skillOptions,
    directAgent,
    everyoneMentionEnabled,
  );
  const content = [];
  let cursor = 0;
  const pushText = (start: number, end: number) => {
    const marked =
      composition && composition.end > composition.start
        ? {
            start: Math.max(start, composition.start),
            end: Math.min(end, composition.end),
          }
        : null;
    if (!marked || marked.start >= marked.end) {
      content.push(
        <span aria-hidden="true" key={`text-${start}`}>
          {body.slice(start, end)}
        </span>,
      );
      return;
    }
    content.push(
      <span aria-hidden="true" key={`text-${start}`}>
        {body.slice(start, marked.start)}
        <span className="message-composer-composition">
          {body.slice(marked.start, marked.end)}
        </span>
        {body.slice(marked.end, end)}
      </span>,
    );
  };

  for (const reference of references) {
    if (reference.start > cursor) pushText(cursor, reference.start);
    if (reference.kind === "skill") {
      content.push(
        <SkillReferenceToken
          key={`skill-${reference.start}`}
          skill={reference.skill}
          token={reference.token}
        />,
      );
      cursor = reference.end;
      continue;
    }
    if (reference.kind === "everyone") {
      content.push(
        <span
          className="message-composer-reference"
          data-reference-kind="everyone"
          key={`everyone-${reference.start}`}
        >
          {reference.token}
        </span>,
      );
      cursor = reference.end;
      continue;
    }
    // An Agent reads as its avatar and name; the "@" keeps its width so the
    // overlay stays aligned with the caret in the textarea below it.
    const agent =
      reference.kind === "actor" &&
      reference.actor.kind === "agent" &&
      reference.token.startsWith("@");
    const display =
      agent && reference.kind === "actor" ? (
        <ComposerAgentMention
          actorId={reference.actor.id}
          name={reference.actor.display_name}
          token={reference.token}
        />
      ) : (
        reference.token
      );
    content.push(
      <span
        className="message-composer-reference"
        data-agent={agent || undefined}
        data-reference-id={
          reference.kind === "actor"
            ? reference.actor.id
            : reference.document.documentId
        }
        data-reference-kind={reference.kind}
        data-reference-name={
          reference.kind === "actor"
            ? reference.actor.display_name
            : reference.document.name
        }
        key={`${reference.kind}-${reference.start}`}
      >
        {display}
      </span>,
    );
    cursor = reference.end;
  }

  if (cursor < body.length) pushText(cursor, body.length);

  return (
    <div
      aria-hidden="true"
      className="message-composer-highlight-layer absolute inset-0 overflow-hidden"
      data-composer-references=""
    >
      <div
        className="message-composer-highlight-content whitespace-pre-wrap text-app-ink"
        ref={highlightContentRef}
      >
        {content}
        {inlinePrefixHint ? (
          <span
            className="pointer-events-none select-none font-normal text-app-placeholder"
            data-testid="composer-prefix-inline-hint"
          >
            {inlinePrefixHint}
          </span>
        ) : null}
      </div>
    </div>
  );
}

function findComposerReferenceMatches(
  body: string,
  mentions: TeamHubActorRef[],
  mentionTokens: Readonly<Record<string, string>> | undefined,
  documentReferences: RoomComposerDocumentReference[],
  documentOptions: MessageDocumentOption[],
  skillReferences: TeamHubMessageSkillReference[],
  skillOptions: MessageSkillOption[],
  directAgent?: TeamHubActorRef,
  everyoneMentionEnabled = false,
) {
  const hasLocalSkillOptions = skillOptions.some(
    (option) => option.structured === false,
  );
  const everyoneMatches = everyoneMentionEnabled
    ? findEveryoneMentionMatches(body)
    : [];
  if (
    mentions.length === 0 &&
    documentReferences.length === 0 &&
    skillReferences.length === 0 &&
    !(directAgent?.kind === "agent" && hasLocalSkillOptions) &&
    everyoneMatches.length === 0
  ) {
    return [];
  }
  const actorsByToken = new Map(
    mentions.flatMap((actor) =>
      teamHubActorMentionTokens(actor, mentionTokens).map(
        (token) => [token, actor] as const,
      ),
    ),
  );
  const documentsByOccurrence = new Map<string, MessageDocumentOption>();
  for (const reference of documentReferences) {
    const document = findDocumentOption(reference, documentOptions);
    if (document)
      documentsByOccurrence.set(documentReferenceKey(reference), document);
  }
  const { skillsByTargetAndToken, localSkillTokens } = composerSkillHighlights(
    skillReferences,
    skillOptions,
  );
  const matches: ComposerReferenceMatch[] = [];
  let activeAgentId: string | null =
    directAgent?.kind === "agent" ? directAgent.id : null;
  const tokens = new Set([
    ...actorsByToken.keys(),
    ...documentReferences.map((ref) => ref.token),
    ...skillReferences.map((reference) => reference.token),
    ...localSkillTokens,
  ]);
  for (const match of findTeamHubMessageTokenMatches(body, tokens)) {
    const position = {
      start: match.index,
      end: match.index + match.token.length,
      token: match.token,
    };
    const actor = actorsByToken.get(match.token);
    if (actor) {
      activeAgentId = actor.kind === "agent" ? actor.id : null;
      matches.push({ ...position, kind: "actor", actor });
      continue;
    }
    const skill = activeAgentId
      ? skillsByTargetAndToken.get(`${activeAgentId}\u0000${match.token}`)
      : undefined;
    if (skill) {
      matches.push({ ...position, kind: "skill", skill });
      continue;
    }
    const document = documentsByOccurrence.get(documentReferenceKey(match));
    if (document) {
      matches.push({ ...position, kind: "document", document });
    }
  }
  if (everyoneMatches.length > 0) {
    for (const everyoneMatch of everyoneMatches) {
      const overlaps = matches.some(
        (existing) =>
          everyoneMatch.start < existing.end &&
          everyoneMatch.end > existing.start,
      );
      if (!overlaps) {
        matches.push({ ...everyoneMatch, kind: "everyone" });
      }
    }
    matches.sort((first, second) => first.start - second.start);
  }
  return matches;
}

function SkillReferenceToken({
  skill,
  token,
}: {
  skill: MessageSkillOption;
  token: string;
}) {
  const t = useT();
  const description =
    skill.description?.trim() || t(composerMessages.noDescription);
  const tooltipId = useId();
  const [tooltipPosition, setTooltipPosition] = useState<{
    left: number;
    top: number;
  }>();

  function showTooltip(target: HTMLElement) {
    const bounds = target.getBoundingClientRect();
    setTooltipPosition({
      left: Math.max(12, Math.min(bounds.left, window.innerWidth - 332)),
      top: bounds.top - 8,
    });
  }

  return (
    <>
      <span
        aria-describedby={tooltipPosition ? tooltipId : undefined}
        aria-label={t(composerMessages.skillToken, { token })}
        className="message-composer-reference"
        data-reference-kind="skill"
        onMouseEnter={(event) => showTooltip(event.currentTarget)}
        onMouseLeave={() => setTooltipPosition(undefined)}
      >
        {token}
      </span>
      {tooltipPosition
        ? createPortal(
            <div
              className="app-floating-enter fixed z-50 w-80 max-w-[calc(100vw-24px)] rounded-lg bg-popover px-3 py-2 text-left text-xs leading-5 text-app-body shadow-md"
              id={tooltipId}
              role="tooltip"
              style={{
                left: tooltipPosition.left,
                top: tooltipPosition.top,
                transform: "translateY(-100%)",
              }}
            >
              <p className="line-clamp-6">{description}</p>
              <p className="mt-1 text-[12px] font-medium text-app-subtle">
                {t(composerMessages.skill)}
              </p>
            </div>,
            document.body,
          )
        : null}
    </>
  );
}

/** The quoted Message a reply answers, named above the text it added. */
function StagedQuoteStrip({
  onDismiss,
  reply,
}: {
  onDismiss: () => void;
  reply: StagedQuoteReply | null;
}) {
  const t = useT();
  if (!reply) return null;
  return (
    <div
      aria-label={t(composerMessages.quotedReply)}
      className="mb-2 flex min-h-8 items-center gap-2 border-l-2 border-app-accent-border bg-app-surface-soft px-2 py-1 text-xs"
    >
      <span className="shrink-0 font-semibold">{reply.authorName}</span>
      <span className="min-w-0 flex-1 truncate text-app-muted">
        {reply.preview}
      </span>
      <Button
        data-voice-risk="never"
        aria-label={t(composerMessages.removeQuoteOf, {
          name: reply.authorName,
        })}
        onClick={onDismiss}
        size="compactIcon"
        title={t(composerMessages.removeQuote)}
        tone="ghost"
      >
        <Icon icon={Cancel01Icon} size={14} />
      </Button>
    </div>
  );
}

function ReplyContextPreview({
  messages,
  onRemove,
}: {
  messages: TeamHubMessage[];
  onRemove?: (messageId: string) => void;
}) {
  const t = useT();
  if (!messages.length) return null;
  return (
    <div
      aria-label={t(composerMessages.replyContext)}
      className="mb-2 max-h-36 space-y-1 overflow-y-auto pb-2 pr-1"
    >
      {messages.map((message) => (
        <div
          className="flex min-h-8 items-center gap-2 border-l-2 border-app-accent-border bg-app-surface-soft px-2 py-1 text-xs"
          key={message.id}
        >
          <span className="shrink-0 font-semibold">
            {message.author.display_name}
          </span>
          <span className="min-w-0 flex-1 truncate text-app-muted">
            {markdownPlainText(message.raw_message)}
          </span>
          <Button
            data-voice-risk="never"
            aria-label={t(composerMessages.removeFromReplyContext, {
              name: message.author.display_name,
            })}
            onClick={() => onRemove?.(message.id)}
            size="compactIcon"
            title={t(composerMessages.removeReplyContext)}
            tone="ghost"
          >
            <Icon icon={Cancel01Icon} size={14} />
          </Button>
        </div>
      ))}
    </div>
  );
}

// A failed chip only shows an icon, so name the failure where it can be read.
function failedUploadMessage(
  attachments: readonly ComposerAttachment[],
  t: Translate,
) {
  const failed = attachments.find(
    (attachment) => attachment.status === "failed",
  );
  if (!failed) return null;
  return t(composerMessages.fileError, {
    error: failed.error ?? t(composerMessages.uploadFailed),
    name: failed.file.name,
  });
}

function AttachmentError({
  message,
  source = "failed-upload",
}: {
  message: string | null;
  source?: "failed-upload" | "validation";
}) {
  if (!message) return null;
  return (
    <p
      className="mb-2 border border-[var(--app-card-feedback-border)] bg-[var(--app-card-feedback-surface)] px-2.5 py-2 text-xs text-app-danger [overflow-wrap:anywhere] [border-radius:var(--app-control-radius-large)]"
      data-attachment-error-source={source}
      data-composer-attachment-error="true"
      role="alert"
    >
      {message}
    </p>
  );
}

function MessageLengthStatus({
  bodyLength,
  error,
  id,
}: {
  bodyLength: number;
  error: string | null;
  id: string;
}) {
  const t = useT();
  if (!error && bodyLength < TEAMHUB_MESSAGE_MAX_LENGTH * 0.9) return null;
  return (
    <p
      className={`pb-1 text-right text-[12px] tabular-nums ${
        error ? "text-app-danger" : "text-app-muted"
      }`}
      id={id}
      role={error ? "alert" : "status"}
    >
      {error ??
        t(composerMessages.lengthCount, {
          count: bodyLength,
          limit: TEAMHUB_MESSAGE_MAX_LENGTH,
        })}
    </p>
  );
}

function ComposerToolbar({
  attachmentEnabled,
  deliveryMode,
  disabled,
  fileInputRef,
  focusSheetEnabled,
  onCancel,
  onDeliveryModeChange,
  onExpandWriting,
  onFilesChange,
  modelSwitch,
  toolbarAddon,
  onSend,
  promptOptimizeControls,
  queueModifierHeld,
  sendDisabled,
  showDeliveryToggle,
  submitLabel,
  voiceModeControls,
  voiceModeEntered,
  keepSendWithVoice,
}: {
  attachmentEnabled: boolean;
  deliveryMode?: TeamHubMessageDeliveryMode;
  disabled: boolean;
  fileInputRef: RefObject<HTMLInputElement | null>;
  focusSheetEnabled?: boolean;
  onCancel?: () => void;
  onDeliveryModeChange?: (mode: TeamHubMessageDeliveryMode) => void;
  onExpandWriting?: () => void;
  onFilesChange: (event: ChangeEvent<HTMLInputElement>) => void;
  modelSwitch?: ReactNode;
  toolbarAddon?: ReactNode;
  onSend: (event?: MouseEvent<HTMLButtonElement>) => void;
  promptOptimizeControls?: ReactNode;
  queueModifierHeld?: boolean;
  sendDisabled: boolean;
  showDeliveryToggle?: boolean;
  submitLabel?: string;
  voiceModeControls?: ReactNode;
  voiceModeEntered?: boolean;
  keepSendWithVoice?: boolean;
}) {
  const t = useT();
  const showAttach = attachmentEnabled && !voiceModeEntered;
  const showTools =
    !submitLabel && !voiceModeEntered && Boolean(modelSwitch || toolbarAddon);
  const hasLeftTools = showAttach || showTools;
  const leftToolbarFlexClass =
    showTools && modelSwitch && toolbarAddon
      ? "min-w-0 flex-1 basis-[min(100%,14rem)] sm:basis-auto sm:min-w-[min(100%,14rem)]"
      : showTools && modelSwitch
        ? "min-w-0 flex-1 basis-[min(100%,9.5rem)] sm:basis-auto sm:min-w-[min(100%,9.5rem)]"
        : "min-w-0 max-w-full";
  return (
    <div className="message-composer-toolbar mt-1.5 flex min-h-7 flex-wrap items-center justify-between gap-x-2 gap-y-2">
      {hasLeftTools ? (
        <div
          className={cn(
            "message-composer-toolbar-left flex flex-wrap items-center gap-x-1.5 gap-y-2 sm:gap-x-2",
            leftToolbarFlexClass,
          )}
        >
          {showAttach ? (
            <>
              <ComposerAttachButton
                attach={() => fileInputRef.current?.click()}
                disabled={disabled}
                tools={Boolean(toolbarAddon)}
              />
              <input
                aria-hidden="true"
                aria-label={t(composerMessages.chooseAttachments)}
                className="sr-only"
                disabled={disabled}
                multiple
                onChange={onFilesChange}
                ref={fileInputRef}
                tabIndex={-1}
                type="file"
              />
            </>
          ) : null}
          {showTools ? modelSwitch : null}
          {showTools ? toolbarAddon : null}
        </div>
      ) : null}
      <div
        className={`message-composer-toolbar-right ml-auto flex max-w-full flex-wrap items-center justify-end gap-1.5 ${voiceModeEntered ? "min-w-0 flex-1" : "shrink-0"}`}
      >
        {submitLabel ? (
          <>
            {onCancel ? (
              <Button onClick={onCancel} size="compact" tone="ghost">
                {t(commonMessages.cancel)}
              </Button>
            ) : null}
            <Button
              className="message-composer-confirm"
              disabled={sendDisabled}
              onClick={onSend}
              size="compact"
              tone="primary"
            >
              {submitLabel}
            </Button>
          </>
        ) : (
          <>
            {focusSheetEnabled && onExpandWriting ? (
              <ComposerExpandWritingButton
                disabled={disabled}
                onExpand={onExpandWriting}
              />
            ) : null}
            {promptOptimizeControls}
            <ComposerDeliveryControls
              betweenControls={voiceModeControls}
              deliveryMode={deliveryMode}
              disabled={disabled}
              onDeliveryModeChange={onDeliveryModeChange}
              onSend={onSend}
              queueModifierHeld={queueModifierHeld}
              sendDisabled={sendDisabled}
              showDeliveryToggle={showDeliveryToggle}
              showSendButton={!voiceModeControls || Boolean(keepSendWithVoice)}
            />
          </>
        )}
      </div>
    </div>
  );
}

function AttachmentPreviews({
  attachments,
  onRemove,
  onRetry,
}: {
  attachments: ComposerAttachment[];
  onRemove: (attachment: ComposerAttachment) => void;
  onRetry: (attachment: ComposerAttachment) => void;
}) {
  const t = useT();
  if (!attachments.length) {
    return null;
  }

  return (
    <div
      aria-label={t(composerMessages.pendingAttachments)}
      className="workspace-scrollbar mb-2 flex min-w-0 items-center gap-2 overflow-x-auto px-1"
      role="region"
    >
      {attachments.map((attachment) => (
        <AttachmentPreview
          attachment={attachment}
          key={attachment.clientId}
          onRemove={() => onRemove(attachment)}
          onRetry={() => onRetry(attachment)}
        />
      ))}
    </div>
  );
}

function AttachmentPreview({
  attachment,
  onRemove,
  onRetry,
}: {
  attachment: ComposerAttachment;
  onRemove: () => void;
  onRetry: () => void;
}) {
  const t = useT();
  const failedErrorId = useId();
  const mediaAnnotation = useOptionalMediaAnnotationHost();
  const { file } = attachment;
  const failedErrorText =
    attachment.status === "failed"
      ? t(composerMessages.fileError, {
          error: attachment.error ?? t(composerMessages.uploadFailed),
          name: file.name,
        })
      : undefined;
  const [previewOpen, setPreviewOpen] = useState(false);
  const [objectUrl, setObjectUrl] = useState<string>();
  const isImage = file.type.startsWith("image/");
  const isAudio = file.type.startsWith("audio/");
  const isVideo = file.type.startsWith("video/");
  const fileIcon = isAudio
    ? FileAudioIcon
    : isVideo
      ? FileVideoIcon
      : isImage
        ? Image01Icon
        : File01Icon;
  const token = attachmentTokenPresentation(file);

  useEffect(() => {
    const nextUrl = URL.createObjectURL(file);
    setObjectUrl(nextUrl);
    return () => URL.revokeObjectURL(nextUrl);
  }, [file]);

  function download() {
    if (!objectUrl) return;
    const link = document.createElement("a");
    link.download = file.name;
    link.href = objectUrl;
    link.click();
  }

  if (isImage && objectUrl && attachment.status === "ready") {
    const handleAnnotatePending = mediaAnnotation?.canAnnotate
      ? () => {
          mediaAnnotation.openImageAnnotation({
            filename: file.name,
            replaceAttachmentClientId: attachment.clientId,
            src: objectUrl,
          });
        }
      : undefined;
    return (
      <div className="group flex h-10 shrink-0 items-stretch [@media(pointer:coarse)]:h-11">
        <button
          aria-label={t(composerMessages.previewFile, { name: file.name })}
          className="block h-full overflow-hidden rounded-md border border-border focus-visible:outline-2 focus-visible:outline-app-focus"
          onClick={() => setPreviewOpen(true)}
          type="button"
        >
          {/* A portrait photo is far narrower than the remove control at this
              row height, so the control keeps a slot of its own and the
              thumbnail never grows narrower than one tappable square. */}
          <img
            alt=""
            className="h-full w-auto min-w-10 max-w-none object-cover [@media(pointer:coarse)]:min-w-11"
            src={objectUrl}
          />
        </button>
        {handleAnnotatePending ? (
          <button
            aria-label={t(mediaAnnotationEntryMessages.annotateFile, {
              name: file.name,
            })}
            className="ml-0.5 flex w-8 shrink-0 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-muted hover:text-foreground focus-visible:outline-2 focus-visible:outline-app-focus [@media(pointer:coarse)]:w-11"
            data-testid="composer-pending-image-annotate"
            data-voice-risk="never"
            onClick={handleAnnotatePending}
            title={t(mediaAnnotationEntryMessages.annotate)}
            type="button"
          >
            <Icon icon={PencilEdit02Icon} size={14} />
          </button>
        ) : null}
        <button
          data-voice-risk="never"
          aria-label={t(composerMessages.removeFile, { name: file.name })}
          className="pointer-events-none ml-0.5 flex w-8 shrink-0 items-center justify-center rounded-md text-muted-foreground opacity-0 transition-opacity hover:bg-muted hover:text-foreground group-hover:pointer-events-auto group-hover:bg-muted/60 group-hover:opacity-100 group-focus-within:pointer-events-auto group-focus-within:bg-muted/60 group-focus-within:opacity-100 focus-visible:pointer-events-auto focus-visible:opacity-100 focus-visible:outline-2 focus-visible:outline-app-focus [@media(hover:none)]:pointer-events-auto [@media(hover:none)]:bg-muted/60 [@media(hover:none)]:opacity-100 [@media(pointer:coarse)]:w-11"
          onClick={onRemove}
          type="button"
        >
          <Icon icon={Cancel01Icon} size={14} />
        </button>
        {previewOpen ? (
          <Suspense fallback={null}>
            <LazyImageAttachmentDialog
              file={file}
              objectUrl={objectUrl}
              onAnnotate={handleAnnotatePending}
              onClose={() => setPreviewOpen(false)}
            />
          </Suspense>
        ) : null}
      </div>
    );
  }

  return (
    <div
      className={`flex min-h-7 max-w-44 shrink-0 items-center overflow-hidden rounded-md pl-1.5 pr-0.5 py-0.5 font-(family-name:--app-header-font) text-[11px] font-medium leading-4 [@media(pointer:coarse)]:min-h-8 ${token.surface}`}
      data-attachment-failed={
        attachment.status === "failed" ? "true" : undefined
      }
      style={{
        WebkitBackdropFilter: "blur(6px)",
        backdropFilter: "blur(6px)",
      }}
    >
      {attachment.status === "uploading" ? (
        <span
          aria-label={t(composerMessages.uploadingFile, { name: file.name })}
          className="inline-flex size-4 shrink-0 animate-spin motion-reduce:animate-none"
          role="status"
        >
          <Icon icon={Loading03Icon} size={16} />
        </span>
      ) : attachment.status === "failed" ? (
        <Icon
          icon={AlertCircleIcon}
          className="size-4 shrink-0 text-app-danger"
        />
      ) : (
        <Icon
          className={`size-4 shrink-0 ${token.text}`}
          icon={token.icon ?? fileIcon}
        />
      )}
      {attachment.status === "uploading" ? (
        <div className={`flex min-w-0 flex-1 items-center px-1 ${token.text}`}>
          <span className="sr-only">
            {t(composerMessages.uploadingPercent, {
              percent: Math.round(attachment.progress * 100),
            })}
          </span>
          <span className="min-w-0 flex-1 truncate">{file.name}</span>
          <span className="shrink-0 tabular-nums">
            {Math.round(attachment.progress * 100)}%
          </span>
        </div>
      ) : attachment.status === "failed" ? (
        <>
          <button
            aria-describedby={failedErrorId}
            aria-label={t(composerMessages.retryUpload, { name: file.name })}
            className="min-w-0 flex-1 truncate px-1 text-left text-app-danger focus-visible:outline-2 focus-visible:outline-app-focus"
            onClick={onRetry}
            title={failedErrorText}
            type="button"
          >
            <span>{file.name}</span>
            <span
              data-attachment-inline-error="true"
              style={{ display: "none" }}
            >
              {` · ${attachment.error ?? t(composerMessages.uploadFailed)}`}
            </span>
          </button>
          <span className="sr-only" id={failedErrorId}>
            {failedErrorText}
          </span>
        </>
      ) : (
        <button
          aria-label={t(composerMessages.downloadFile, { name: file.name })}
          className={`min-w-0 flex-1 truncate px-1 text-left focus-visible:outline-2 focus-visible:outline-app-focus ${token.text}`}
          onClick={download}
          type="button"
        >
          {file.name}
        </button>
      )}
      <button
        data-voice-risk="never"
        aria-label={t(composerMessages.removeFile, { name: file.name })}
        className="flex size-8 shrink-0 items-center justify-center rounded text-muted-foreground/70 hover:text-muted-foreground focus-visible:outline-2 focus-visible:outline-app-focus [@media(pointer:coarse)]:size-8"
        onClick={onRemove}
        type="button"
      >
        <Icon icon={Cancel01Icon} size={14} />
      </button>
    </div>
  );
}

function attachmentTokenPresentation(file: File) {
  const extension = file.name.split(".").pop()?.toLowerCase();
  if (file.type === "application/pdf" || extension === "pdf") {
    return {
      icon: Pdf02Icon,
      surface: "bg-[var(--composer-attachment-pdf-surface)]",
      text: "text-[var(--composer-attachment-pdf-text)]",
    };
  }
  if (
    file.type.includes("javascript") ||
    file.type.includes("json") ||
    ["css", "html", "js", "jsx", "json", "md", "ts", "tsx"].includes(
      extension ?? "",
    )
  ) {
    return {
      icon: FileCodeIcon,
      surface: "bg-[var(--composer-attachment-code-surface)]",
      text: "text-[var(--composer-attachment-code-text)]",
    };
  }
  if (["key", "ppt", "pptx"].includes(extension ?? "")) {
    return {
      icon: Ppt02Icon,
      surface: "bg-[var(--composer-attachment-presentation-surface)]",
      text: "text-[var(--composer-attachment-presentation-text)]",
    };
  }
  if (["doc", "docx", "rtf", "txt"].includes(extension ?? "")) {
    return {
      icon: Doc02Icon,
      surface: "bg-[var(--composer-attachment-document-surface)]",
      text: "text-[var(--composer-attachment-document-text)]",
    };
  }
  if (["csv", "xls", "xlsx"].includes(extension ?? "")) {
    return {
      icon: FileSpreadsheetIcon,
      surface: "bg-[var(--composer-attachment-sheet-surface)]",
      text: "text-[var(--composer-attachment-sheet-text)]",
    };
  }
  if (["7z", "gz", "rar", "tar", "zip"].includes(extension ?? "")) {
    return {
      icon: FileZipIcon,
      surface: "bg-[var(--composer-attachment-compressed-surface)]",
      text: "text-[var(--composer-attachment-compressed-text)]",
    };
  }
  return {
    icon: undefined,
    surface: "bg-[var(--composer-attachment-universal-surface)]",
    text: "text-[var(--composer-attachment-universal-text)]",
  };
}

/** Starts the next Docs page about two rows before the list runs out. */
const MENTION_LIST_LOAD_MORE_THRESHOLD_PX = 96;
/** Fixed pixel row height matching `h-[44px]` for virtualized mention lists. */
const MENTION_OPTION_ROW_HEIGHT_PX = 44;
/** Fixed pixel listbox vertical padding matching `p-[6px]`. */
const MENTION_LIST_PADDING_PX = 6;
/** Lists above this count mount only the visible slice + overscan rows. */
const MENTION_VIRTUALIZE_THRESHOLD = 40;
const MENTION_OVERSCAN_ROWS = 8;
const MENTION_DEFAULT_VIEWPORT_HEIGHT_PX = 360;

const mentionTabMessages = {
  all: composerMessages.mentionTabAll,
  apps: atAppTab,
  docs: composerMessages.mentionTabDocs,
  people: composerMessages.mentionTabPeople,
} satisfies Record<MentionTab, Message>;

function computeMentionWindow({
  itemCount,
  scrollStart,
  visibleRows,
}: {
  itemCount: number;
  scrollStart: number;
  visibleRows: number;
}) {
  const windowSize = visibleRows + MENTION_OVERSCAN_ROWS * 2;
  const maxStart = Math.max(0, itemCount - windowSize);
  const start = Math.min(
    maxStart,
    Math.max(0, scrollStart - MENTION_OVERSCAN_ROWS),
  );
  const end = Math.min(itemCount, start + windowSize);
  return { end, start };
}

function MentionMenu({
  activeIndex,
  admittableAgentIds,
  appDiscovery,
  rearviewMentions,
  computerIdentities,
  computerLabels,
  items,
  listId,
  mentionTokenMap,
  onReachEnd,
  onSelect,
  onSelectionChange,
  onTabChange,
  queryKey,
  tab,
  tabs,
}: {
  activeIndex: number;
  admittableAgentIds?: ReadonlySet<string>;
  appDiscovery?: ReturnType<typeof useComposerPicker>["appDiscovery"];
  rearviewMentions?: ReturnType<typeof useComposerPicker>["rearviewMentions"];
  computerIdentities?: ReadonlyMap<string, AgentComputerIdentity>;
  computerLabels?: ReadonlyMap<string, string>;
  items: AtPickerItem[];
  listId: string;
  mentionTokenMap?: ReadonlyMap<string, string>;
  /** Called when the list is scrolled near its end. */
  onReachEnd?: () => void;
  onSelect: (item: AtPickerItem) => void;
  onSelectionChange: (index: number) => void;
  onTabChange: (tab: MentionTab) => void;
  queryKey: string;
  tab: MentionTab;
  tabs: readonly MentionTab[];
}) {
  const t = useT();
  const listRef = useRef<HTMLDivElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const tabRefs = useRef<Partial<Record<MentionTab, HTMLButtonElement>>>({});
  const onSelectRef = useRef(onSelect);
  const prevActiveIndexRef = useRef(activeIndex);
  const prevQueryKeyRef = useRef(queryKey);
  const [scrollWindow, setScrollWindow] = useState({
    start: 0,
    visibleRows: Math.ceil(
      MENTION_DEFAULT_VIEWPORT_HEIGHT_PX / MENTION_OPTION_ROW_HEIGHT_PX,
    ),
  });
  const [syncedActiveIndex, setSyncedActiveIndex] = useState(activeIndex);
  const [syncedQueryKey, setSyncedQueryKey] = useState(queryKey);
  const virtualized = items.length > MENTION_VIRTUALIZE_THRESHOLD;

  if (queryKey !== syncedQueryKey) {
    setSyncedQueryKey(queryKey);
    setSyncedActiveIndex(activeIndex);
    if (scrollWindow.start !== 0) {
      setScrollWindow((current) => ({ ...current, start: 0 }));
    }
  } else if (activeIndex !== syncedActiveIndex) {
    setSyncedActiveIndex(activeIndex);
    if (
      activeIndex < scrollWindow.start ||
      activeIndex >= scrollWindow.start + scrollWindow.visibleRows
    ) {
      const nextStart =
        activeIndex < scrollWindow.start
          ? activeIndex
          : Math.max(0, activeIndex - scrollWindow.visibleRows + 1);
      setScrollWindow((current) =>
        current.start === nextStart
          ? current
          : { ...current, start: nextStart },
      );
    }
  }

  useLayoutEffect(() => {
    onSelectRef.current = onSelect;
  }, [onSelect]);

  const handleOptionSelect = useCallback((item: AtPickerItem) => {
    onSelectRef.current(item);
  }, []);

  useLayoutEffect(() => {
    const menu = menuRef.current;
    const anchor = menu?.parentElement;
    if (!menu || !anchor) return;

    const fitToVisibleArea = () => {
      let top = 0;
      let bottom = window.innerHeight;
      // The viewport alone is not the visible area: document/tool panels have
      // scrolling ancestors below a fixed header that also clip this popup.
      for (
        let parent = anchor.parentElement;
        parent;
        parent = parent.parentElement
      ) {
        if (!/auto|scroll|hidden|clip/.test(getComputedStyle(parent).overflowY))
          continue;
        const rect = parent.getBoundingClientRect();
        top = Math.max(top, rect.top + parent.clientTop);
        bottom = Math.min(
          bottom,
          rect.top + parent.clientTop + parent.clientHeight,
        );
      }
      const rect = anchor.getBoundingClientRect();
      const above = Math.max(0, rect.top - top - 16);
      const below = Math.max(0, bottom - rect.bottom - 16);
      const opensBelow = above < 160 && below > above;
      menu.style.top = opensBelow ? "calc(100% + 8px)" : "auto";
      menu.style.bottom = opensBelow ? "auto" : "calc(100% + 8px)";
      menu.style.maxHeight = `min(26rem, ${opensBelow ? below : above}px)`;
    };
    fitToVisibleArea();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const scheduleFit = () => {
      if (timer !== undefined) return;
      timer = setTimeout(() => {
        timer = undefined;
        fitToVisibleArea();
      }, 16);
    };
    window.addEventListener("resize", scheduleFit);
    window.addEventListener("scroll", scheduleFit, true);
    const observer =
      typeof ResizeObserver === "function"
        ? new ResizeObserver(fitToVisibleArea)
        : undefined;
    observer?.observe(anchor);
    return () => {
      observer?.disconnect();
      clearTimeout(timer);
      window.removeEventListener("resize", scheduleFit);
      window.removeEventListener("scroll", scheduleFit, true);
    };
  }, []);

  useLayoutEffect(() => {
    const list = listRef.current;
    const queryChanged = prevQueryKeyRef.current !== queryKey;
    const activeChanged = prevActiveIndexRef.current !== activeIndex;
    prevQueryKeyRef.current = queryKey;
    prevActiveIndexRef.current = activeIndex;
    if (!list) return;
    if (queryChanged) {
      list.scrollTop = 0;
      return;
    }
    if (!activeChanged || items.length === 0 || activeIndex >= items.length)
      return;
    if (virtualized) {
      const clientHeight = list.clientHeight;
      if (clientHeight <= 0) return;
      const itemTop =
        MENTION_LIST_PADDING_PX + activeIndex * MENTION_OPTION_ROW_HEIGHT_PX;
      const itemBottom = itemTop + MENTION_OPTION_ROW_HEIGHT_PX;
      if (itemTop < list.scrollTop + MENTION_LIST_PADDING_PX) {
        list.scrollTop = Math.max(0, itemTop - MENTION_LIST_PADDING_PX);
      } else if (
        itemBottom >
        list.scrollTop + clientHeight - MENTION_LIST_PADDING_PX
      ) {
        list.scrollTop = itemBottom - clientHeight + MENTION_LIST_PADDING_PX;
      }
      return;
    }
    const option = list.children.item(activeIndex) as HTMLElement | null;
    if (!option) return;
    const bounds = list.getBoundingClientRect();
    const selected = option.getBoundingClientRect();
    // Only scroll the choices; scrollIntoView also moves the document/panel.
    if (selected.top < bounds.top) list.scrollTop += selected.top - bounds.top;
    else if (selected.bottom > bounds.bottom)
      list.scrollTop += selected.bottom - bounds.bottom;
  }, [activeIndex, items.length, queryKey, virtualized]);

  const { end: renderEnd, start: renderStart } = virtualized
    ? computeMentionWindow({
        itemCount: items.length,
        scrollStart: scrollWindow.start,
        visibleRows: scrollWindow.visibleRows,
      })
    : { end: items.length, start: 0 };

  const renderedIndices = virtualized ? ([] as number[]) : null;
  if (renderedIndices) {
    if (
      activeIndex >= 0 &&
      activeIndex < renderStart &&
      activeIndex < items.length
    ) {
      renderedIndices.push(activeIndex);
    }
    for (let index = renderStart; index < renderEnd; index += 1) {
      renderedIndices.push(index);
    }
    if (activeIndex >= renderEnd && activeIndex < items.length) {
      renderedIndices.push(activeIndex);
    }
  }

  return (
    <div
      aria-label={t(composerMessages.mentionPicker)}
      className="app-floating-enter message-mention-menu absolute bottom-[calc(100%+8px)] left-0 z-30 flex max-h-[min(26rem,calc(100dvh-7rem))] w-[min(24rem,100%,calc(100vw-2rem))] max-w-full flex-col overflow-hidden bg-popover shadow-md [border-radius:var(--app-panel-radius)]"
      ref={menuRef}
    >
      <div
        className="sticky top-0 z-10 flex shrink-0 gap-1 bg-app-surface px-2 pt-2"
        role="tablist"
      >
        {tabs.map((value) => (
          <button
            aria-controls={`${listId}-panel`}
            aria-selected={tab === value}
            className={`min-h-9 border-b-2 px-2.5 text-xs font-medium capitalize ${
              tab === value
                ? "border-app-accent text-app-ink"
                : "border-transparent text-app-muted hover:text-app-ink"
            }`}
            id={`${listId}-tab-${value}`}
            key={value}
            onClick={() => onTabChange(value)}
            onKeyDown={(event) => {
              let nextTab: MentionTab | null = null;
              if (event.key === "ArrowLeft" || event.key === "ArrowRight") {
                nextTab = adjacentMentionTab(
                  tab,
                  event.key === "ArrowRight" ? 1 : -1,
                  tabs,
                );
              } else if (event.key === "Home") {
                nextTab = "all";
              } else if (event.key === "End") {
                nextTab = tabs.at(-1) ?? "all";
              }
              if (!nextTab) return;
              event.preventDefault();
              onTabChange(nextTab);
              tabRefs.current[nextTab]?.focus();
            }}
            onMouseDown={(event) => event.preventDefault()}
            ref={(node) => {
              tabRefs.current[value] = node ?? undefined;
            }}
            role="tab"
            tabIndex={tab === value ? 0 : -1}
            type="button"
          >
            {t(mentionTabMessages[value])}
          </button>
        ))}
      </div>
      <div
        aria-labelledby={`${listId}-tab-${tab}`}
        className="flex min-h-0 flex-1"
        id={`${listId}-panel`}
        role="tabpanel"
      >
        <div
          aria-label={t(composerMessages.mentionPicker)}
          className="workspace-scrollbar min-h-0 flex-1 overflow-y-auto p-[6px]"
          id={listId}
          onScroll={(event) => {
            const list = event.currentTarget;
            // Always track scrollWindow even before crossing the virtualization
            // threshold so appending items from <=40 to >40 never blanks out
            // the already-scrolled viewport.
            const nextStart = Math.max(
              0,
              Math.floor(
                Math.max(0, list.scrollTop - MENTION_LIST_PADDING_PX) /
                  MENTION_OPTION_ROW_HEIGHT_PX,
              ),
            );
            const nextVisibleRows = Math.max(
              1,
              Math.ceil(
                (list.clientHeight || MENTION_DEFAULT_VIEWPORT_HEIGHT_PX) /
                  MENTION_OPTION_ROW_HEIGHT_PX,
              ),
            );
            setScrollWindow((current) =>
              current.start === nextStart &&
              current.visibleRows === nextVisibleRows
                ? current
                : { start: nextStart, visibleRows: nextVisibleRows },
            );
            if (
              list.scrollTop + list.clientHeight >=
              list.scrollHeight - MENTION_LIST_LOAD_MORE_THRESHOLD_PX
            )
              onReachEnd?.();
          }}
          ref={listRef}
          role="listbox"
        >
          {items.length ? (
            virtualized && renderedIndices ? (
              <div
                className="relative"
                role="presentation"
                style={{
                  height: items.length * MENTION_OPTION_ROW_HEIGHT_PX,
                }}
              >
                {renderedIndices.map((index) => {
                  const item = items[index]!;
                  return (
                    <MentionOption
                      active={index === activeIndex}
                      computerIdentity={
                        item.kind === "actor"
                          ? computerIdentities?.get(item.actor.id)
                          : undefined
                      }
                      computerLabel={
                        item.kind === "actor"
                          ? computerLabels?.get(item.actor.id)
                          : undefined
                      }
                      id={`${listId}-${index}`}
                      index={index}
                      item={item}
                      joinsRoom={
                        item.kind === "actor" &&
                        Boolean(admittableAgentIds?.has(item.actor.id))
                      }
                      key={
                        item.kind === "everyone"
                          ? "everyone"
                          : item.kind === "actor"
                            ? `actor-${item.actor.id}`
                            : `document-${item.document.documentId}`
                      }
                      mentionToken={
                        item.kind === "actor"
                          ? mentionTokenMap?.get(item.actor.id)
                          : undefined
                      }
                      onSelect={handleOptionSelect}
                      onSelectionChange={onSelectionChange}
                      posInSet={index + 1}
                      setSize={items.length}
                      virtualizedTop={index * MENTION_OPTION_ROW_HEIGHT_PX}
                    />
                  );
                })}
              </div>
            ) : (
              items.map((item, index) => (
                <MentionOption
                  active={index === activeIndex}
                  computerIdentity={
                    item.kind === "actor"
                      ? computerIdentities?.get(item.actor.id)
                      : undefined
                  }
                  computerLabel={
                    item.kind === "actor"
                      ? computerLabels?.get(item.actor.id)
                      : undefined
                  }
                  id={`${listId}-${index}`}
                  index={index}
                  item={item}
                  joinsRoom={
                    item.kind === "actor" &&
                    Boolean(admittableAgentIds?.has(item.actor.id))
                  }
                  key={
                    item.kind === "everyone"
                      ? "everyone"
                      : item.kind === "actor"
                        ? `actor-${item.actor.id}`
                        : `document-${item.document.documentId}`
                  }
                  mentionToken={
                    item.kind === "actor"
                      ? mentionTokenMap?.get(item.actor.id)
                      : undefined
                  }
                  onSelect={handleOptionSelect}
                  onSelectionChange={onSelectionChange}
                />
              ))
            )
          ) : appDiscovery?.hasContent ||
            rearviewMentions?.hasContent ? null : (
            <p className="px-3 py-5 text-center text-xs text-app-muted">
              {t(
                tab === "docs"
                  ? composerMessages.noMatchingDocuments
                  : tab === "people"
                    ? composerMessages.noMatchingPeople
                    : composerMessages.noMatchingResults,
              )}
            </p>
          )}
          {appDiscovery && <AtAppDiscoveryList state={appDiscovery} />}
          {rearviewMentions ? (
            <Suspense fallback={null}>
              <AtRearviewList state={rearviewMentions} />
            </Suspense>
          ) : null}
        </div>
      </div>
    </div>
  );
}

/** The composer's Agent mention: avatar over the "@", name in its colour. */
function ComposerAgentMention({
  actorId,
  name,
  token,
}: {
  actorId: string;
  name: string;
  token: string;
}) {
  const style = useAgentMentionStyle(actorId, name);
  return (
    <span className="composer-agent-mention" style={style}>
      <span className="composer-agent-mention-at">
        @
        <span aria-hidden="true" className="composer-agent-mention-avatar">
          <ActorAvatar
            actorId={actorId}
            kind="agent"
            name={name}
            showTitle={false}
            size="micro"
          />
        </span>
      </span>
      {token.slice(1)}
    </span>
  );
}
