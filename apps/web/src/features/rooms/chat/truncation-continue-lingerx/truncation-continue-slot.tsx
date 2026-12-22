import { lazy, memo, Suspense } from "react";

import type { TeamHubMessage } from "@/features/teamhub/teamhub-types";

import {
  mergeReplyTelemetry,
  useMessageReplyTelemetry,
  useRunTargetReplyTelemetry,
  useRunTelemetrySuperseded,
} from "../reply-telemetry-lingerx/reply-telemetry-store";

const TruncationContinueBanner = lazy(async () => ({
  default: (await import("./truncation-continue-banner"))
    .TruncationContinueBanner,
}));

/**
 * Lightweight slot rendered beneath Assistant conversation replies.
 * Subscribes strictly to this message's own telemetry entry (matching
 * `MessageReplyTelemetrySlot`) and lazy-loads the notice + Continue button
 * chunk only when `truncated_reason === "max_tokens"` is present, keeping
 * normal historical rows at 0 extra re-renders and Room Chat static JS flat.
 */
export const MessageTruncationContinueSlot = memo(
  function MessageTruncationContinueSlot({
    message,
  }: {
    readonly message: TeamHubMessage;
  }) {
    const liveTelemetry = useMessageReplyTelemetry(message.id);
    const runBoundTelemetry = useRunTargetReplyTelemetry(
      message.room_id,
      message.id,
      message.reply_telemetry?.run_id,
      message.reply_telemetry,
    );
    const supersededByRun = useRunTelemetrySuperseded(
      message.room_id,
      message.id,
      message.reply_telemetry?.run_id,
      message.room_seq,
    );

    if (message.continues || message.card) {
      return null;
    }

    const effectivePersisted = supersededByRun
      ? undefined
      : message.reply_telemetry;
    const effectiveLive = mergeReplyTelemetry(runBoundTelemetry, liveTelemetry);
    const telemetry = mergeReplyTelemetry(effectivePersisted, effectiveLive);

    if (telemetry?.truncated_reason !== "max_tokens") {
      return null;
    }

    return (
      <Suspense fallback={null}>
        <TruncationContinueBanner message={message} telemetry={telemetry} />
      </Suspense>
    );
  },
);
