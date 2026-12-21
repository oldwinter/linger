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
} from "./reply-telemetry-store";

const ReplyTelemetryFooter = lazy(async () => ({
  default: (await import("./reply-telemetry-footer")).ReplyTelemetryFooter,
}));

/**
 * Lightweight slot rendered beneath completed Assistant conversation replies.
 * Subscribes only to its own `message.id` in the volatile live store and
 * lazy-loads the footer + popover chunk only when renderable metrics exist
 * under the current display preference.
 */
export const MessageReplyTelemetrySlot = memo(
  function MessageReplyTelemetrySlot({
    message,
  }: {
    readonly message: TeamHubMessage;
  }) {
    const liveTelemetry = useMessageReplyTelemetry(message.id);
    const visibility = useReplyTelemetryVisibility();

    if (message.continues || message.card) {
      return null;
    }

    const telemetry = mergeReplyTelemetry(
      message.reply_telemetry,
      liveTelemetry,
    );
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
