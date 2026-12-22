import { lazy, memo, Suspense } from "react";

import type { TeamHubMessage } from "@/features/teamhub/teamhub-types";

import {
  shouldShowReplyTelemetry,
  useReplyTelemetryVisibility,
} from "./reply-telemetry-preference";
import {
  hasRenderableReplyTelemetry,
  mergeReplyTelemetry,
  useMessageReplyTelemetry,
  useRunTargetReplyTelemetry,
  useRunTelemetrySuperseded,
} from "./reply-telemetry-store";

const ReplyTelemetryFooter = lazy(async () => ({
  default: (await import("./reply-telemetry-footer")).ReplyTelemetryFooter,
}));

/**
 * Lightweight slot rendered beneath completed Assistant conversation replies.
 * Subscribes only to its own `message.id` (and its persisted `run_id`, if any,
 * so a newer reply from the same Run suppresses an older persisted copy
 * without double-rendering) and lazy-loads the footer + popover chunk only
 * when renderable metrics exist under the current display preference.
 */
export const MessageReplyTelemetrySlot = memo(
  function MessageReplyTelemetrySlot({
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
    const visibility = useReplyTelemetryVisibility();

    if (message.continues || message.card) {
      return null;
    }

    const effectivePersisted = supersededByRun
      ? undefined
      : message.reply_telemetry;
    const effectiveLive = mergeReplyTelemetry(runBoundTelemetry, liveTelemetry);
    const telemetry = mergeReplyTelemetry(effectivePersisted, effectiveLive);
    if (
      !hasRenderableReplyTelemetry(telemetry) ||
      !shouldShowReplyTelemetry(telemetry, visibility)
    ) {
      return null;
    }

    return (
      <Suspense fallback={null}>
        <ReplyTelemetryFooter
          message={message}
          telemetry={telemetry}
          visibility={visibility}
        />
      </Suspense>
    );
  },
);
