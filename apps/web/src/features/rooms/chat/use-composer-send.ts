import type { TeamHubMessageDeliveryMode } from "@/features/teamhub/teamhub-types";
import { translate } from "@/i18n/language";
import type { VoiceDocumentSelection } from "../room-drafts";
import { composerMessages } from "./composer.messages";
import type {
  MessageComposerProps,
  MessageComposition,
} from "./message-composer";
import { formatMentionToken } from "./message-mentions";
import type { ComposerAttachments } from "./use-composer-attachments";
import {
  type ComposerDraft,
  messageLengthError,
  unavailableMentionsError,
  TEAMHUB_MESSAGE_MAX_LENGTH,
} from "./use-composer-draft";
import type { ComposerHistory } from "./use-composer-history";
import type { ComposerPicker } from "./use-composer-picker";
import type { ComposerVoiceState } from "./use-composer-voice";
import { withVoiceMaterials } from "./voice-mode/voice-material-composition";
import type { VoiceModeTarget } from "./voice-mode/voice-mode-controls";

export interface ComposerSendInput {
  attachments: ComposerAttachments;
  deliveryMode?: TeamHubMessageDeliveryMode;
  disabled: boolean;
  draft: ComposerDraft;
  history: ComposerHistory;
  onDidSend?: (deliveryMode: TeamHubMessageDeliveryMode | undefined) => void;
  onSend: (
    composition: MessageComposition,
  ) => Promise<boolean | void> | boolean | void;
  onStageAttachment?: MessageComposerProps["onStageAttachment"];
  picker: ComposerPicker;
  resolveDocumentLink?: MessageComposerProps["resolveDocumentLink"];
  voice: ComposerVoiceState;
  voiceModeTarget?: VoiceModeTarget;
}

/** Commits the written draft, its files, and selected voice materials. */
export function useComposerSend({
  attachments: {
    attachmentIntentKeyRef,
    selectedFiles,
    setAttachmentError,
    updateSelectedFiles,
  },
  deliveryMode,
  disabled,
  draft: {
    body,
    documentContexts,
    resolveReferences,
    resolvingDocumentLinksRef,
    selectedDocumentsRef,
    selectedMentionsRef,
    selectedMentionTokensRef,
    selectedSkillsRef,
    setDocumentContexts,
    setMessageError,
    setSubmitting,
    submitting,
    updateBody,
  },
  history,
  onDidSend,
  onSend,
  onStageAttachment,
  picker: { applyMentionQuery, setSkillQuery },
  resolveDocumentLink,
  voice: { voiceMaterials, voiceMode },
  voiceModeTarget,
}: ComposerSendInput) {
  async function send(overrideDeliveryMode?: TeamHubMessageDeliveryMode) {
    const effectiveDeliveryMode = overrideDeliveryMode ?? deliveryMode;
    const normalized = body.trim();

    if (normalized.length > TEAMHUB_MESSAGE_MAX_LENGTH) {
      setMessageError(messageLengthError());
      return;
    }

    if (resolvingDocumentLinksRef.current > 0) {
      setMessageError(translate(composerMessages.documentLinkLoading));
      return;
    }

    if (
      disabled ||
      submitting ||
      voiceMode.entered ||
      selectedFiles.some((attachment) => attachment.status !== "ready") ||
      (!normalized &&
        selectedFiles.length === 0 &&
        documentContexts.length === 0)
    ) {
      return;
    }

    const {
      documentReferences,
      mentions,
      mentionTokens,
      pendingAvailability,
      selectedMentionTokens,
      skillReferences,
      unavailableMentions,
    } = resolveReferences(normalized);
    if (pendingAvailability) {
      setMessageError(translate(composerMessages.referencesLoadingRetry));
      return;
    }
    if (unavailableMentions.length) {
      setMessageError(
        unavailableMentionsError(
          unavailableMentions,
          "remove",
          selectedMentionTokens,
        ),
      );
      return;
    }

    setSubmitting(true);
    const committedAttachments = selectedFiles;
    const attachmentIdempotencyKey = attachmentIntentKeyRef.current;
    const committedDocumentContexts = documentContexts;
    const hasMentionTokens = Object.keys(mentionTokens).length > 0;
    try {
      const value: MessageComposition = {
        ...(attachmentIdempotencyKey && onStageAttachment
          ? {
              attachmentIdempotencyKey,
              attachmentInputs: committedAttachments.map(
                ({ clientId, file }) => ({ clientId, file }),
              ),
            }
          : {}),
        ...(committedDocumentContexts.length
          ? { documentContexts: committedDocumentContexts }
          : {}),
        ...(effectiveDeliveryMode
          ? { deliveryMode: effectiveDeliveryMode }
          : {}),
        body: normalized,
        files: committedAttachments.map((attachment) => attachment.file),
        mentions,
        ...(hasMentionTokens ? { mentionTokens } : {}),
        ...(documentReferences.length
          ? {
              documentReferences: documentReferences.map(
                ({ documentId, token }) => ({
                  documentId,
                  token,
                }),
              ),
            }
          : {}),
        ...(skillReferences.length ? { skillReferences } : {}),
      };
      const materials =
        voiceMaterials?.materials.map((item) => ({ ...item })) ?? [];
      if (materials.length) await authorizeVoiceMaterials(materials);
      const pending = onSend(
        withVoiceMaterials(value, materials, reservedVoiceTokens()),
      );
      const result = pending instanceof Promise ? await pending : pending;
      if (result === false) {
        return;
      }
      history.record({
        body: normalized,
        documentReferences,
        mentions,
        ...(hasMentionTokens ? { mentionTokens } : {}),
        skillReferences,
      });
      // Selected material belongs to the one message it was sent with.
      for (const material of materials) voiceMaterials?.remove(material.id);
      setDocumentContexts([]);
      updateBody("", []);
      setAttachmentError(null);
      setMessageError(null);
      updateSelectedFiles(() => []);
      attachmentIntentKeyRef.current = undefined;
      applyMentionQuery(null);
      setSkillQuery(null);
      selectedMentionsRef.current = [];
      selectedMentionTokensRef.current = {};
      selectedDocumentsRef.current = [];
      selectedSkillsRef.current = [];
      onDidSend?.(effectiveDeliveryMode);
    } catch (error) {
      setDocumentContexts(committedDocumentContexts);
      selectedMentionsRef.current = mentions;
      selectedMentionTokensRef.current = mentionTokens;
      selectedDocumentsRef.current = documentReferences;
      selectedSkillsRef.current = skillReferences;
      updateBody(normalized, committedDocumentContexts);
      setMessageError(
        error instanceof Error
          ? error.message
          : translate(composerMessages.messageNotSent),
      );
    } finally {
      setSubmitting(false);
    }
  }

  async function authorizeVoiceMaterials(
    materials: readonly VoiceDocumentSelection[],
  ) {
    // Message excerpts come from this Room and need no Document grant.
    const ids = [
      ...new Set(
        materials.flatMap((item) => (item.documentId ? [item.documentId] : [])),
      ),
    ];
    if (!ids.length) return;
    if (!voiceModeTarget || !resolveDocumentLink)
      throw new Error(
        translate(composerMessages.documentReferencesUnavailable),
      );
    await Promise.all(
      ids.map((documentId) =>
        resolveDocumentLink({
          documentId,
          tenantId: voiceModeTarget.tenantId,
          bindToRoom: true,
        }),
      ),
    );
  }

  function reservedVoiceTokens() {
    return voiceModeTarget?.recipient
      ? [formatMentionToken(voiceModeTarget.recipient)]
      : [];
  }

  return { authorizeVoiceMaterials, reservedVoiceTokens, send };
}

export type ComposerSend = ReturnType<typeof useComposerSend>;
