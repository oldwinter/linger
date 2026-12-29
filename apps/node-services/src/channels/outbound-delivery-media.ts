import {
  channelChunks,
  channelText,
  formatPendingCard,
  formatUnsupportedCardNotice,
  isCardPlaceholderMessage,
  type DecisionCardLike,
  type PendingCardState,
} from "@linger/service-kit/channel-bridge";

import {
  extractHtmlPageAttachments,
  type HtmlPageAttachment,
} from "./html-page-attachment.js";
import {
  clearInFlightOutboundProgress,
  deliverDocument,
  isAbortedSendOutcome,
  isConfirmedNotSentOutcome,
  isPermanentSendRejection,
  isRunnerActive,
  sendMediaWithRetry,
  sendTextWithRetry,
  shouldPauseOnSendFailure,
  type AmbiguousOutboundStage,
  type OutboundDeliveryContext,
  type OutboundEventProgress,
  type OutboundRunnerState,
  type OutboundSendAuth,
  type OutboundSendFailure,
} from "./outbound-delivery-helpers.js";
import {
  clearAbortedOutboundIntent,
  clearAbortedOutboundIntentDetailed,
  type OutboundDeliveryStepWal,
  type OutboundRoomCasFields,
} from "./outbound-delivery-wal.js";
import { attachPendingCardOriginMeta } from "./pending-card-codec.js";
import {
  attachPendingApprovalReactionMeta,
  extractPendingApprovalReactionMeta,
} from "./reaction-approval-lingerx.js";
import type { InternalIMChannelOutboundEvent } from "./teamhub-client.js";

export interface ProjectedOutboundEventPayload {
  readonly chunks: readonly string[];
  readonly htmlAttachments: readonly HtmlPageAttachment[];
  readonly documents: NonNullable<InternalIMChannelOutboundEvent["documents"]>;
  readonly nextPendingCard: PendingCardState | undefined;
  readonly interactiveCardPrompt: string | undefined;
  readonly firstCardChunkIndex: number;
  readonly hasTrailingMedia: boolean;
}

/**
 * Projects a TeamHub outbound conversation event into ordered text chunks,
 * optional interactive pending-card prompt/state, and trailing HTML/document
 * attachments according to the runner adapter's capabilities.
 */
export function projectOutboundEventPayload(
  runner: OutboundRunnerState,
  event: InternalIMChannelOutboundEvent,
  eventRoomId: string,
): ProjectedOutboundEventPayload {
  const caps = runner.adapter.capabilities;
  const chunks: string[] = [];
  let htmlAttachments: readonly HtmlPageAttachment[] = [];
  let nextPendingCard: PendingCardState | undefined;
  let interactiveCardPrompt: string | undefined;
  const card = event.card as DecisionCardLike | undefined;

  if (
    event.raw_message?.trim() &&
    !(card && isCardPlaceholderMessage(event.raw_message, card))
  ) {
    let outboundText = event.raw_message;
    if (runner.adapter.sendMedia) {
      const extracted = extractHtmlPageAttachments(event.raw_message);
      if (extracted.extracted) {
        outboundText = extracted.text;
        htmlAttachments = extracted.attachments;
      }
    }
    if (outboundText.trim()) {
      chunks.push(
        ...(runner.adapter.splitText
          ? runner.adapter.splitText(outboundText)
          : runner.adapter.formatText
            ? channelChunks(
                runner.adapter.formatText(outboundText),
                caps.maxTextChars,
              )
            : channelText(outboundText, caps.maxTextChars)),
      );
    }
  }

  let firstCardChunkIndex = chunks.length;
  if (card) {
    const formatted = formatPendingCard(card, runner.humanActorId);
    if (formatted) {
      const basePending = event.message_id
        ? { ...formatted.state, messageId: event.message_id }
        : formatted.state;
      nextPendingCard = attachPendingCardOriginMeta(
        attachPendingApprovalReactionMeta(
          basePending,
          extractPendingApprovalReactionMeta(event.card),
        ),
        {
          ...(eventRoomId ? { roomId: eventRoomId } : {}),
          roomSeq: event.room_seq,
        },
      );
      firstCardChunkIndex = chunks.length;
      if (runner.adapter.sendCard) {
        const cardChunks = runner.adapter.splitPlainText
          ? runner.adapter.splitPlainText(formatted.text)
          : runner.adapter.splitText
            ? runner.adapter.splitText(formatted.text)
            : channelText(formatted.text, caps.maxTextChars);
        if (cardChunks.length > 1) {
          chunks.push(...cardChunks.slice(0, -1));
          interactiveCardPrompt = cardChunks[cardChunks.length - 1];
        } else {
          interactiveCardPrompt = cardChunks[0] ?? formatted.text;
        }
      } else {
        chunks.push(...channelText(formatted.text, caps.maxTextChars));
      }
    } else {
      const notice = formatUnsupportedCardNotice(card, undefined);
      if (notice) {
        chunks.push(...channelText(notice, caps.maxTextChars));
      }
    }
  }

  const documents = event.documents ?? [];
  const hasTrailingMedia = documents.length > 0 || htmlAttachments.length > 0;
  if (
    chunks.length === 0 &&
    !interactiveCardPrompt &&
    !hasTrailingMedia &&
    event.has_html_fragment
  ) {
    chunks.push("Interactive content is available in Linger.");
  }

  return {
    chunks,
    htmlAttachments,
    documents,
    nextPendingCard,
    interactiveCardPrompt,
    firstCardChunkIndex,
    hasTrailingMedia,
  };
}

/**
 * Delivers trailing HTML page attachments and TeamHub document attachments for
 * an outbound event with per-step intent barriers, 409 stop-write protection,
 * and clean post-2xx checkpointing.
 */
export async function deliverOutboundTrailingMedia(params: {
  readonly runner: OutboundRunnerState;
  readonly event: InternalIMChannelOutboundEvent;
  readonly ctx: OutboundDeliveryContext;
  readonly eventRoomId: string;
  readonly htmlAttachments: readonly HtmlPageAttachment[];
  readonly documents: NonNullable<InternalIMChannelOutboundEvent["documents"]>;
  readonly sendAuth: OutboundSendAuth;
  readonly stepWal: OutboundDeliveryStepWal;
  readonly getProgress: () => OutboundEventProgress | undefined;
  readonly setProgress: (next: OutboundEventProgress | undefined) => void;
  readonly getAdapterStatePatch: () => Record<string, unknown> | undefined;
  readonly mergeAdapterStatePatch: (
    patch: Record<string, unknown> | undefined,
  ) => void;
  readonly roomCas: () => OutboundRoomCasFields;
  readonly onSentOutbound: () => void;
  readonly reportFailureAndPause: (
    failure: OutboundSendFailure,
    ambiguousStep?: {
      readonly stage: AmbiguousOutboundStage;
      readonly index: number;
    },
  ) => Promise<false>;
}): Promise<boolean> {
  const {
    runner,
    event,
    ctx,
    eventRoomId,
    htmlAttachments,
    documents,
    sendAuth,
    stepWal,
    getProgress,
    setProgress,
    getAdapterStatePatch,
    mergeAdapterStatePatch,
    roomCas,
    onSentOutbound,
    reportFailureAndPause,
  } = params;
  const {
    makeStepBarrier,
    checkpointCompletedStep,
    getActiveArmedIntent,
    clearActiveArmedIntent,
  } = stepWal;

  const startHtml = getProgress()?.sentHtmlAttachments ?? 0;
  for (let i = startHtml; i < htmlAttachments.length; i += 1) {
    const attachment = htmlAttachments[i]!;
    const hasMoreAfterHtml =
      i + 1 < htmlAttachments.length || documents.length > 0;
    const htmlBarrier = makeStepBarrier("html_attachment", i);
    const outcome = await sendMediaWithRetry(
      runner,
      {
        filename: attachment.filename,
        mediaType: attachment.mediaType,
        bytes: attachment.bytes,
        roomSeq: event.room_seq,
        ...(event.message_id ? { teamHubMessageId: event.message_id } : {}),
      },
      sendAuth,
      htmlBarrier.beforePhysicalSend,
      htmlBarrier.disarmPhysicalSend,
    );
    if (outcome.ok) {
      onSentOutbound();
      mergeAdapterStatePatch(outcome.adapterStatePatch);
      const cur = getProgress();
      if (cur) {
        const completedIntent = cur.inFlightIntent ?? getActiveArmedIntent();
        const next = clearInFlightOutboundProgress({
          ...cur,
          sentHtmlAttachments: i + 1,
        });
        setProgress(next);
        runner.outboundProgress = next;
        if (
          !(await checkpointCompletedStep(hasMoreAfterHtml, completedIntent))
        ) {
          return false;
        }
      }
      continue;
    }
    if (outcome.intentCasConflict) {
      clearActiveArmedIntent();
      return false;
    }
    if (isAbortedSendOutcome(outcome)) {
      setProgress(
        await clearAbortedOutboundIntent(
          runner,
          ctx,
          eventRoomId,
          getProgress(),
          isConfirmedNotSentOutcome(outcome),
          getAdapterStatePatch(),
          roomCas(),
        ),
      );
      clearActiveArmedIntent();
      return false;
    }
    if (!isRunnerActive(runner, eventRoomId)) {
      const cur = getProgress();
      if (cur?.inFlightIntent && isConfirmedNotSentOutcome(outcome)) {
        await clearAbortedOutboundIntent(
          runner,
          ctx,
          eventRoomId,
          cur,
          true,
          getAdapterStatePatch(),
          roomCas(),
        );
        clearActiveArmedIntent();
      }
      return false;
    }
    ctx.logger.log("warn", "channels.outbound_html_attachment_send_failed", {
      binding_id: runner.bindingId,
      filename: attachment.filename,
      error_code: outcome.errorCode,
    });
    if (shouldPauseOnSendFailure(outcome)) {
      return reportFailureAndPause(outcome, {
        stage: "html_attachment",
        index: i,
      });
    }
    const curBeforeFallback = getProgress();
    if (
      curBeforeFallback?.inFlightIntent &&
      isConfirmedNotSentOutcome(outcome)
    ) {
      const clearRes = await clearAbortedOutboundIntentDetailed(
        runner,
        ctx,
        eventRoomId,
        curBeforeFallback,
        true,
        getAdapterStatePatch(),
        roomCas(),
      );
      setProgress(clearRes.progress);
      clearActiveArmedIntent();
      if (!clearRes.revoked || clearRes.conflicted) {
        return false;
      }
    }
    const htmlFallbackBarrier = makeStepBarrier("html_fallback", i);
    const fallback = await sendTextWithRetry(
      runner,
      `Open Linger to view HTML page: ${attachment.filename}`,
      event.room_seq,
      event.message_id,
      sendAuth,
      htmlFallbackBarrier.beforePhysicalSend,
      htmlFallbackBarrier.disarmPhysicalSend,
    );
    if (fallback.ok) {
      onSentOutbound();
      mergeAdapterStatePatch(fallback.adapterStatePatch);
      const cur = getProgress();
      if (cur) {
        const completedIntent = cur.inFlightIntent ?? getActiveArmedIntent();
        const next = clearInFlightOutboundProgress({
          ...cur,
          sentHtmlAttachments: i + 1,
        });
        setProgress(next);
        runner.outboundProgress = next;
        if (
          !(await checkpointCompletedStep(hasMoreAfterHtml, completedIntent))
        ) {
          return false;
        }
      }
    } else if (fallback.intentCasConflict) {
      clearActiveArmedIntent();
      return false;
    } else if (isAbortedSendOutcome(fallback)) {
      setProgress(
        await clearAbortedOutboundIntent(
          runner,
          ctx,
          eventRoomId,
          getProgress(),
          isConfirmedNotSentOutcome(fallback),
          getAdapterStatePatch(),
          roomCas(),
        ),
      );
      clearActiveArmedIntent();
      return false;
    } else if (isPermanentSendRejection(fallback)) {
      ctx.logger.log("warn", "channels.outbound_html_fallback_rejected", {
        binding_id: runner.bindingId,
        room_seq: event.room_seq,
        filename: attachment.filename,
        error_code: fallback.errorCode,
      });
      const cur = getProgress();
      if (cur) {
        const completedIntent = cur.inFlightIntent ?? getActiveArmedIntent();
        const next = clearInFlightOutboundProgress({
          ...cur,
          sentHtmlAttachments: i + 1,
        });
        setProgress(next);
        runner.outboundProgress = next;
        if (
          !(await checkpointCompletedStep(hasMoreAfterHtml, completedIntent))
        ) {
          return false;
        }
      }
    } else {
      return reportFailureAndPause(fallback, {
        stage: "html_fallback",
        index: i,
      });
    }
  }

  const startDoc = getProgress()?.sentDocuments ?? 0;
  for (let i = startDoc; i < documents.length; i += 1) {
    const doc = documents[i]!;
    const hasMoreAfterDoc = i + 1 < documents.length;
    const docBarrier = makeStepBarrier("document", i);
    const delivery = await deliverDocument(
      runner,
      ctx,
      eventRoomId,
      doc.document_id,
      doc.filename,
      doc.media_type,
      event.room_seq,
      event.message_id,
      docBarrier.beforePhysicalSend,
      docBarrier.disarmPhysicalSend,
    );
    mergeAdapterStatePatch(delivery.adapterStatePatch);
    if (delivery.intentCasConflict) {
      clearActiveArmedIntent();
      return false;
    }
    if (
      delivery.aborted ||
      (!delivery.delivered && !isRunnerActive(runner, eventRoomId))
    ) {
      if (delivery.aborted) {
        setProgress(
          await clearAbortedOutboundIntent(
            runner,
            ctx,
            eventRoomId,
            getProgress(),
            Boolean(delivery.confirmedNotSent),
            getAdapterStatePatch(),
            roomCas(),
          ),
        );
        clearActiveArmedIntent();
      }
      return false;
    }
    if (delivery.fatalFailure) {
      return reportFailureAndPause(delivery.fatalFailure, {
        stage: "document",
        index: i,
      });
    }
    if (delivery.delivered) {
      onSentOutbound();
    }
    if (!delivery.delivered) {
      const curBeforeFallback = getProgress();
      if (curBeforeFallback?.inFlightIntent) {
        const clearRes = await clearAbortedOutboundIntentDetailed(
          runner,
          ctx,
          eventRoomId,
          curBeforeFallback,
          true,
          getAdapterStatePatch(),
          roomCas(),
        );
        setProgress(clearRes.progress);
        clearActiveArmedIntent();
        if (!clearRes.revoked || clearRes.conflicted) {
          return false;
        }
      }
      const docFallbackBarrier = makeStepBarrier("document_fallback", i);
      const fallback = await sendTextWithRetry(
        runner,
        `Open Linger to view document: ${doc.filename}`,
        event.room_seq,
        event.message_id,
        sendAuth,
        docFallbackBarrier.beforePhysicalSend,
        docFallbackBarrier.disarmPhysicalSend,
        "fallback:" + doc.document_id,
      );
      if (fallback.ok) {
        onSentOutbound();
        mergeAdapterStatePatch(fallback.adapterStatePatch);
      } else if (fallback.intentCasConflict) {
        clearActiveArmedIntent();
        return false;
      } else if (isAbortedSendOutcome(fallback)) {
        setProgress(
          await clearAbortedOutboundIntent(
            runner,
            ctx,
            eventRoomId,
            getProgress(),
            isConfirmedNotSentOutcome(fallback),
            getAdapterStatePatch(),
            roomCas(),
          ),
        );
        clearActiveArmedIntent();
        return false;
      } else if (isPermanentSendRejection(fallback)) {
        ctx.logger.log("warn", "channels.outbound_document_fallback_rejected", {
          binding_id: runner.bindingId,
          room_seq: event.room_seq,
          document_id: doc.document_id,
          filename: doc.filename,
          error_code: fallback.errorCode,
        });
      } else {
        return reportFailureAndPause(fallback, {
          stage: "document_fallback",
          index: i,
        });
      }
    }
    const cur = getProgress();
    if (cur) {
      const completedIntent = cur.inFlightIntent ?? getActiveArmedIntent();
      const next = clearInFlightOutboundProgress({
        ...cur,
        sentDocuments: i + 1,
      });
      setProgress(next);
      runner.outboundProgress = next;
      if (!(await checkpointCompletedStep(hasMoreAfterDoc, completedIntent))) {
        return false;
      }
    }
  }

  return true;
}
