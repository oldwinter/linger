import { Link } from "react-router";

import { Button } from "@/components/ui/button";
import { useT } from "@/i18n/use-translation";

import { ChatComposerNotice } from "../chat-notice-bar";
import { runtimeSlashMessages as m } from "./runtime-slash.messages";
import type { RuntimeSlashNotice } from "./use-room-runtime-slash-commands";

export function RuntimeSlashNoticeBanner({
  notice,
  onConfirmFreshChat,
  onDismiss,
}: {
  readonly notice: RuntimeSlashNotice;
  readonly onConfirmFreshChat: () => void;
  readonly onDismiss: () => void;
}) {
  const t = useT();

  if (notice.kind === "confirm_fresh_chat") {
    return (
      <ChatComposerNotice
        action={
          <>
            <Button
              data-testid="runtime-slash-fresh-chat-cancel"
              data-voice-close=""
              disabled={notice.pending}
              onClick={onDismiss}
              size="compact"
              tone="ghost"
              type="button"
            >
              {t(m.confirmFreshChatCancel)}
            </Button>
            <Button
              data-testid="runtime-slash-fresh-chat-confirm"
              data-voice-risk="never"
              disabled={notice.pending}
              loading={notice.pending}
              onClick={onConfirmFreshChat}
              size="compact"
              tone="primary"
              type="button"
            >
              {t(m.confirmFreshChatAction)}
            </Button>
          </>
        }
        onDismiss={notice.pending ? undefined : onDismiss}
        role="status"
        tone="warning"
      >
        <span
          className="font-medium text-app-ink"
          data-testid="runtime-slash-notice"
        >
          {t(m.confirmFreshChatTitle)}
        </span>{" "}
        <span className="text-app-muted">{t(m.confirmFreshChatBody)}</span>
      </ChatComposerNotice>
    );
  }

  return (
    <ChatComposerNotice
      action={
        notice.settingsHref ? (
          <Link
            className="inline-flex h-7 shrink-0 items-center rounded-md border border-app-border bg-app-surface px-2 text-xs font-medium text-app-ink transition-colors duration-150 hover:bg-app-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring motion-reduce:transition-none"
            data-testid="runtime-slash-open-settings"
            onClick={onDismiss}
            to={notice.settingsHref}
          >
            {t(m.layer3OpenSettingsAction)}
          </Link>
        ) : undefined
      }
      onDismiss={onDismiss}
      role="status"
      tone="neutral"
    >
      <span data-testid="runtime-slash-notice">{notice.message}</span>
    </ChatComposerNotice>
  );
}
