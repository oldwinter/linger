import { useEffect, useId, useMemo, useRef, useState } from "react";

import {
  findTeamHubMessageTokenMatches,
  type TeamHubMessageSkillReference,
} from "@/features/teamhub/teamhub-message-content";
import type { TeamHubActorRef } from "@/features/teamhub/teamhub-types";
import { translate } from "@/i18n/language";
import type {
  RoomComposerDocumentContext,
  RoomComposerDocumentReference,
} from "../room-drafts";
import {
  DISCARDED_DRAFT_MIN_CHARS,
  type DiscardedDraftPayload,
} from "./draft-recovery-lingerx/draft-recovery-store";
import { composerMessages } from "./composer.messages";
import type { MessageComposerDraft } from "./message-composer-types";
import {
  activeDocumentReferences,
  editDocumentReferences,
  activeSkillReferences,
  type MessageDocumentOption,
  type MessageSkillOption,
} from "./message-composer-references";
import {
  activeMessageMentions,
  formatMentionToken,
  lookupMentionToken,
  omitDepartedMentions,
} from "./message-mentions";
import type { DraftDocumentIssue } from "./use-composer-document-options";
import type { ComposerVoiceState } from "./use-composer-voice";

export const TEAMHUB_MESSAGE_MAX_LENGTH = 50_000;

export interface ComposerDraftInput {
  admittableAgentIds?: ReadonlySet<string>;
  agentOptionsReady?: boolean;
  catalogDocumentOptions: MessageDocumentOption[];
  directAgent?: TeamHubActorRef;
  documentOptionsReady?: boolean;
  draftDocumentIssues?: ReadonlyMap<string, DraftDocumentIssue>;
  initialDocumentContexts: RoomComposerDocumentContext[];
  initialDocumentReferences: RoomComposerDocumentReference[];
  initialMentions: TeamHubActorRef[];
  initialMentionTokens?: Readonly<Record<string, string>>;
  initialSkillReferences: TeamHubMessageSkillReference[];
  initialValue: string;
  mentionOptions: TeamHubActorRef[];
  onCaptureDiscardedDraft?: (payload: DiscardedDraftPayload) => void;
  onDraftStateChange?: (draft: MessageComposerDraft) => void;
  onUserTypedNonEmpty?: () => void;
  /** Members of the room. When one of them leaves, their mention leaves the draft. */
  roomMemberIds?: ReadonlySet<string>;
  skillOptions: MessageSkillOption[];
  voice: ComposerVoiceState;
}

/**
 * Owns the draft text, its structured references, the editor refs, and the
 * submission flags every other composer hook reads.
 */
export function useComposerDraft({
  admittableAgentIds,
  agentOptionsReady,
  catalogDocumentOptions,
  directAgent,
  documentOptionsReady,
  draftDocumentIssues,
  initialDocumentContexts,
  initialDocumentReferences,
  initialMentions,
  initialMentionTokens,
  initialSkillReferences,
  initialValue,
  mentionOptions,
  onCaptureDiscardedDraft,
  onDraftStateChange,
  onUserTypedNonEmpty,
  roomMemberIds,
  skillOptions,
  voice: { voiceMaterials, voiceMode, voicePrefixRef },
}: ComposerDraftInput) {
  const [body, setBody] = useState(initialValue);
  const bodyRef = useRef(initialValue);
  const visibleBody = voiceMode.entered ? voicePrefixRef.current : body;
  const [resolvedDocumentOptions, setResolvedDocumentOptions] = useState<
    MessageDocumentOption[]
  >([]);
  const documentOptions = useMemo(() => {
    if (resolvedDocumentOptions.length === 0) return catalogDocumentOptions;
    const catalogIds = new Set(
      catalogDocumentOptions.map((catalog) => catalog.documentId),
    );
    const extra = resolvedDocumentOptions.filter(
      (resolved) => !catalogIds.has(resolved.documentId),
    );
    return extra.length > 0
      ? [...catalogDocumentOptions, ...extra]
      : catalogDocumentOptions;
  }, [catalogDocumentOptions, resolvedDocumentOptions]);
  const [documentContexts, setDocumentContexts] = useState(
    initialDocumentContexts,
  );
  const lengthStatusId = useId();
  const isComposing = useRef(false);
  const [messageError, setMessageError] = useState<string | null>(null);
  const [resolvingDocumentLinks, setResolvingDocumentLinks] = useState(0);
  const resolvingDocumentLinksRef = useRef(0);
  const [submitting, setSubmitting] = useState(false);
  const selectedMentionTokensRef = useLazyRef<Record<string, string>>(() =>
    initialMentionTokens ? { ...initialMentionTokens } : {},
  );
  const selectedMentionsRef = useLazyRef(() => {
    const active = activeMessageMentions(
      initialValue,
      initialMentions,
      selectedMentionTokensRef.current,
    );
    selectedMentionTokensRef.current = filterMentionTokensForActors(
      active,
      selectedMentionTokensRef.current,
    );
    return active;
  });
  const selectedDocumentsRef = useLazyRef(() =>
    activeDocumentReferences(initialValue, initialDocumentReferences),
  );
  const selectedSkillsRef = useLazyRef(() =>
    activeSkillReferences(
      initialValue,
      initialSkillReferences,
      selectedMentionsRef.current,
      directAgent,
      selectedMentionTokensRef.current,
    ),
  );
  const highlightContentRef = useRef<HTMLDivElement>(null);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const sheetTextareaRef = useRef<HTMLTextAreaElement>(null);
  const pendingCaretRef = useRef<number | null>(null);
  const currentReferences = resolveReferences(body);
  const memberKey = roomMemberIds
    ? [...roomMemberIds].sort().join("\0")
    : undefined;
  useEffect(() => {
    if (!roomMemberIds || voiceMode.entered || submitting) return;
    const allowedIds =
      admittableAgentIds && admittableAgentIds.size > 0
        ? new Set([...roomMemberIds, ...admittableAgentIds])
        : roomMemberIds;
    const current = bodyRef.current;
    const caret =
      (sheetTextareaRef.current ?? textareaRef.current)?.selectionStart ??
      current.length;
    const next = omitDepartedMentions(
      current,
      selectedMentionsRef.current,
      allowedIds,
      caret,
      selectedMentionTokensRef.current,
    );
    if (next.body === current) return;
    pendingCaretRef.current = next.caret;
    updateBody(next.body);
    // memberKey is the membership. updateBody reads the latest draft refs.
    // eslint-disable-next-line react-hooks/exhaustive-deps -- membership is the trigger
  }, [memberKey]);

  const undoDocuments = useRef<{
    body: string;
    references: RoomComposerDocumentReference[];
  } | null>(null);
  function editBody(value: string, caret: number, inputType?: string) {
    const previousBody = bodyRef.current;
    const previous = selectedDocumentsRef.current;
    const undo = undoDocuments.current;
    const next =
      inputType === "historyUndo" && undo?.body === value
        ? undo.references
        : editDocumentReferences(body, value, caret, previous);
    if (
      value.trim().length === 0 &&
      previousBody.trim().length >= DISCARDED_DRAFT_MIN_CHARS
    ) {
      onCaptureDiscardedDraft?.({
        body: previousBody,
        documentContexts: [...documentContexts],
        documentReferences: [...previous],
        mentions: [...selectedMentionsRef.current],
        mentionTokens: { ...selectedMentionTokensRef.current },
        skillReferences: [...selectedSkillsRef.current],
      });
    } else if (value.trim().length > 0) {
      onUserTypedNonEmpty?.();
    }
    selectedDocumentsRef.current = next;
    updateBody(value);
    if (next.length < previous.length)
      undoDocuments.current = { body, references: previous };
  }

  function removeDocumentReference(reference: RoomComposerDocumentReference) {
    const start = findTeamHubMessageTokenMatches(body, [reference.token])[
      reference.occurrence ?? 0
    ]?.index;
    if (start === undefined) return;
    pendingCaretRef.current = start;
    editBody(
      body.slice(0, start) + body.slice(start + reference.token.length),
      start,
    );
  }

  function updateBody(
    nextBody: string,
    nextDocumentContexts = documentContexts,
    nextDocumentOptions = documentOptions,
  ) {
    undoDocuments.current = null;
    bodyRef.current = nextBody;
    setBody(nextBody);
    setMessageError(
      nextBody.length > TEAMHUB_MESSAGE_MAX_LENGTH
        ? messageLengthError()
        : null,
    );
    const {
      documentReferences,
      selectedMentions,
      selectedMentionTokens,
      skillReferences,
    } = resolveReferences(nextBody, nextDocumentOptions);
    // Unavailable mentions stay selected so a later send still blocks on them
    // instead of silently sending the token as plain text.
    selectedMentionsRef.current = selectedMentions;
    selectedMentionTokensRef.current = selectedMentionTokens;
    selectedDocumentsRef.current = documentReferences;
    selectedSkillsRef.current = skillReferences;
    onDraftStateChange?.({
      ...(voiceMaterials?.materials.length
        ? { voiceMaterials: voiceMaterials.materials }
        : {}),
      documentContexts: nextDocumentContexts,
      body: nextBody,
      documentReferences,
      mentions: selectedMentions,
      ...(Object.keys(selectedMentionTokens).length > 0
        ? { mentionTokens: selectedMentionTokens }
        : {}),
      skillReferences,
    });
  }

  function resolveReferences(
    nextBody: string,
    nextDocumentOptions = documentOptions,
  ) {
    return resolveAvailableComposerReferences({
      body: nextBody,
      agentOptionsReady,
      directAgent,
      documentOptions: nextDocumentOptions,
      documentOptionsReady,
      draftDocumentIssues,
      documentReferences: selectedDocumentsRef.current,
      mentionOptions,
      mentions: selectedMentionsRef.current,
      mentionTokens: selectedMentionTokensRef.current,
      skillOptions,
      skillReferences: selectedSkillsRef.current,
    });
  }

  return {
    body,
    bodyRef,
    currentReferences,
    documentContexts,
    documentOptions,
    editBody,
    removeDocumentReference,
    highlightContentRef,
    isComposing,
    lengthStatusId,
    messageError,
    pendingCaretRef,
    resolveReferences,
    resolvingDocumentLinks,
    resolvingDocumentLinksRef,
    selectedDocumentsRef,
    selectedMentionsRef,
    selectedMentionTokensRef,
    selectedSkillsRef,
    setDocumentContexts,
    setMessageError,
    setResolvedDocumentOptions,
    setResolvingDocumentLinks,
    setSubmitting,
    submitting,
    sheetTextareaRef,
    textareaRef,
    updateBody,
    visibleBody,
  };
}

export type ComposerDraft = ReturnType<typeof useComposerDraft>;

export type ComposerReferences = ReturnType<
  typeof resolveAvailableComposerReferences
>;

export function messageLengthError() {
  return translate(composerMessages.messageTooLong, {
    limit: TEAMHUB_MESSAGE_MAX_LENGTH,
  });
}

/** Names unavailable mentions; `nextStep` tells the user how to proceed. */
export function unavailableMentionsError(
  mentions: TeamHubActorRef[],
  nextStep: "remove" | "review",
  mentionTokens?: Readonly<Record<string, string>>,
) {
  return translate(
    nextStep === "remove"
      ? composerMessages.unavailableMentionsRemove
      : composerMessages.unavailableMentionsReview,
    {
      count: mentions.length,
      names: mentions
        .map((actor) => lookupMentionToken(actor, mentionTokens))
        .join(translate(composerMessages.listSeparator)),
    },
  );
}

export function findDocumentOption(
  reference: RoomComposerDocumentReference,
  documentOptions: MessageDocumentOption[],
) {
  return documentOptions.find(
    (option) => option.documentId === reference.documentId,
  );
}

function useLazyRef<T>(initialize: () => T) {
  // A state initializer runs exactly once without mutating a ref during render,
  // which keeps the deferred construction this hook exists for.
  const [ref] = useState(() => ({ current: initialize() }));
  return ref;
}

function resolveAvailableComposerReferences({
  agentOptionsReady,
  body,
  directAgent,
  documentOptions,
  documentOptionsReady,
  draftDocumentIssues,
  documentReferences,
  mentionOptions,
  mentions,
  mentionTokens,
  skillOptions,
  skillReferences,
}: {
  agentOptionsReady?: boolean;
  body: string;
  directAgent?: TeamHubActorRef;
  documentOptions: MessageDocumentOption[];
  documentOptionsReady?: boolean;
  draftDocumentIssues?: ReadonlyMap<string, DraftDocumentIssue>;
  documentReferences: RoomComposerDocumentReference[];
  mentionOptions: TeamHubActorRef[];
  mentions: TeamHubActorRef[];
  mentionTokens?: Readonly<Record<string, string>>;
  skillOptions: MessageSkillOption[];
  skillReferences: TeamHubMessageSkillReference[];
}) {
  let pendingAvailability = false;
  const activeMentions = activeMessageMentions(body, mentions, mentionTokens);
  const selectedMentionTokens = filterMentionTokensForActors(
    activeMentions,
    mentionTokens,
  );
  const unavailableMentions: TeamHubActorRef[] = [];
  const availableMentions = activeMentions.filter((mention) => {
    // Identity is the actor, not its display name: a rename after the pick
    // keeps the selected mention, whose token is the one in the body.
    const current = mentionOptions.some(
      (option) =>
        option.id === mention.id && option.tenant_id === mention.tenant_id,
    );
    if (current) return true;
    if (agentOptionsReady === false) pendingAvailability = true;
    if (agentOptionsReady === true) unavailableMentions.push(mention);
    return agentOptionsReady !== true;
  });
  const availableMentionTokens = filterMentionTokensForActors(
    availableMentions,
    selectedMentionTokens,
  );

  const activeDocuments = activeDocumentReferences(body, documentReferences);
  const unresolvedDocuments: {
    reference: RoomComposerDocumentReference;
    issue: DraftDocumentIssue;
  }[] = [];
  for (const reference of activeDocuments) {
    const issue = draftDocumentIssues?.get(reference.documentId);
    if (issue) {
      unresolvedDocuments.push({ reference, issue });
    } else if (
      !findDocumentOption(reference, documentOptions) &&
      documentOptionsReady !== undefined
    ) {
      unresolvedDocuments.push({
        reference,
        issue: { kind: documentOptionsReady ? "unavailable" : "loading" },
      });
    }
  }
  if (unresolvedDocuments.length) pendingAvailability = true;

  const activeSkills = activeSkillReferences(
    body,
    skillReferences,
    availableMentions,
    directAgent,
    availableMentionTokens,
  );
  const availableSkills = activeSkills.filter((reference) => {
    const current = skillOptions.some(
      (option) =>
        option.structured !== false &&
        option.agent.id === reference.target &&
        option.manifestVersion === reference.manifestVersion &&
        option.skillId === reference.skillId,
    );
    if (current) return true;
    if (agentOptionsReady === false) pendingAvailability = true;
    return agentOptionsReady !== true;
  });

  return {
    documentReferences: activeDocuments,
    unresolvedDocuments,
    mentions: availableMentions,
    mentionTokens: availableMentionTokens,
    pendingAvailability,
    selectedMentions: activeMentions,
    selectedMentionTokens,
    skillReferences: availableSkills,
    unavailableMentions,
  };
}

function filterMentionTokensForActors(
  actors: readonly TeamHubActorRef[],
  mentionTokens?: Readonly<Record<string, string>>,
): Record<string, string> {
  if (!mentionTokens || actors.length === 0) return {};
  const filtered: Record<string, string> = {};
  for (const actor of actors) {
    const token = mentionTokens[actor.id]?.trim();
    if (token && token !== formatMentionToken(actor)) {
      filtered[actor.id] = token;
    }
  }
  return filtered;
}
