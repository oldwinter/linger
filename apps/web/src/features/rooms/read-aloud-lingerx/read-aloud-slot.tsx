import {
  Component,
  type ComponentProps,
  type ComponentType,
  memo,
  type ReactNode,
  useCallback,
  useEffect,
  useId,
  useRef,
} from "react";

import { navigationScrollBehavior } from "@/app/scroll-behavior";
import { showToast } from "@/components/ui/toast-store";
import type { TeamHubMessage } from "@/features/teamhub/teamhub-types";
import { translate } from "@/i18n/language";
import { useT } from "@/i18n/use-translation";
import { cn } from "@/lib/cn";

import { messageBodyBlocks } from "../chat/message-body-blocks";
import {
  createDeferredComponentLoader,
  useDeferredComponent,
} from "../room-lazy-boundary";
import { readAloudMessages as m } from "./read-aloud.messages";
import type { ReadAloudBar } from "./read-aloud-bar";
import {
  getReadAloudSessionToken,
  isReadAloudTokenCurrent,
  registerReadAloudMessageHost,
  registerReadAloudRoomDock,
  setReadAloudInlineBarVisible,
  stopReadAloud,
  useMessageReadAloudPrimaryState,
  useReadAloudSession,
} from "./read-aloud-store";

type ReadAloudBarProps = ComponentProps<typeof ReadAloudBar>;

const readAloudBarLoader = createDeferredComponentLoader<ReadAloudBarProps>(
  async () => (await import("./read-aloud-bar")).ReadAloudBar,
);

export function setReadAloudBarLoaderForTest(
  loader: (() => Promise<ComponentType<ReadAloudBarProps>>) | null,
): void {
  readAloudBarLoader.setLoaderForTest(loader);
}

function DeferredReadAloudBar({
  sessionToken,
  ...props
}: ReadAloudBarProps & { readonly sessionToken: number }) {
  const t = useT();
  const handleLoadError = useCallback(() => {
    if (!isReadAloudTokenCurrent(sessionToken)) return;
    stopReadAloud();
    showToast({
      message: translate(m.playbackFailedToast),
      tone: "neutral",
    });
  }, [sessionToken]);
  const { Component: LoadedReadAloudBar, failed } = useDeferredComponent(
    readAloudBarLoader,
    { onLoadError: handleLoadError },
  );
  if (failed) return null;
  if (!LoadedReadAloudBar) {
    return (
      <div
        aria-label={t(m.controlsRegionAria)}
        className={cn(
          "flex max-w-full min-w-0 flex-wrap items-center gap-x-2 gap-y-1.5 rounded-xl border border-app-border bg-app-surface px-2.5 py-1.5 text-xs text-app-ink",
          props.variant === "inline"
            ? "mt-1.5 w-fit shadow-outline"
            : "mx-auto w-full max-w-[min(100%,var(--room-readable-width,48rem))] shadow-sm",
          props.className,
        )}
        data-engine={props.session.engine ?? "pending"}
        data-loading-controls="true"
        data-status={props.session.status}
        data-testid={
          props.variant === "inline"
            ? "read-aloud-bar-pending"
            : "read-aloud-dock-pending"
        }
        data-variant={props.variant}
        role="region"
      >
        <button
          aria-label={t(m.stopAction)}
          className="inline-flex size-7 items-center justify-center rounded-lg text-app-muted transition-colors hover:bg-app-hover hover:text-app-ink focus-visible:outline-2 focus-visible:outline-app-focus"
          data-testid="read-aloud-stop-button"
          onClick={stopReadAloud}
          title={t(m.stopAction)}
          type="button"
        >
          <span
            aria-hidden="true"
            className="size-2.5 rounded-[2px] bg-current"
          />
        </button>
        <span className="text-[11px] leading-4 text-app-muted">
          {t(m.preparingLabel)}
        </span>
      </div>
    );
  }
  return <LoadedReadAloudBar {...props} />;
}

export interface ResolveReadableAssistantTextOptions {
  readonly hasCardPayload?: boolean;
  readonly hasProfileDelivery?: boolean;
  readonly message: TeamHubMessage;
  readonly openingGreeting?: string;
}

/**
 * Resolves the actual visible Assistant prose for a conversation message so
 * menu visibility (More menu + right-click menu) and spoken content share a
 * single source of truth:
 * - excludes non-agent, non-conversation, and typed card messages
 * - excludes non-profile delivery cards (`card_title` set) whose raw text body
 *   is intentionally hidden by `MessageCard`
 * - uses the localized visible `openingGreeting` when rendered in place of
 *   the stored English `raw_message`
 */
export function resolveReadableAssistantText({
  hasCardPayload = false,
  hasProfileDelivery = false,
  message,
  openingGreeting,
}: ResolveReadableAssistantTextOptions): string {
  if (message.author.kind !== "agent") return "";
  if (message.message_kind !== "conversation") return "";
  if (hasCardPayload || message.card !== undefined) return "";
  if (Boolean(message.card_title) && !hasProfileDelivery) return "";

  if (openingGreeting !== undefined) {
    return openingGreeting.trim().length > 0 ? openingGreeting : "";
  }

  if (Array.isArray(message.segments)) {
    const safeSegments = message.segments.filter(Boolean);
    const blocks = messageBodyBlocks(safeSegments);
    const textParts: string[] = [];
    for (const block of blocks) {
      if (block.kind === "text" && block.body.trim().length > 0) {
        textParts.push(block.body);
      }
    }
    return textParts.join("\n\n");
  }

  return typeof message.raw_message === "string" &&
    message.raw_message.trim().length > 0
    ? message.raw_message
    : "";
}

/**
 * Whether an Assistant reply exposes the Read Aloud / Stop Reading actions.
 */
export function canReadAloudMessage(
  message: TeamHubMessage,
  hasCardPayload: boolean,
  options?: {
    readonly hasProfileDelivery?: boolean;
    readonly openingGreeting?: string;
  },
): boolean {
  return (
    resolveReadableAssistantText({
      hasCardPayload,
      hasProfileDelivery: options?.hasProfileDelivery,
      message,
      openingGreeting: options?.openingGreeting,
    }).length > 0
  );
}

interface ReadAloudErrorBoundaryProps {
  readonly children: ReactNode;
  readonly sessionToken?: number;
}

interface ReadAloudErrorBoundaryState {
  readonly hasError: boolean;
}

/**
 * Local error boundary isolating playback bar rendering failures so a single
 * playback control error never disrupts the surrounding chat timeline.
 */
export class ReadAloudErrorBoundary extends Component<
  ReadAloudErrorBoundaryProps,
  ReadAloudErrorBoundaryState
> {
  override state: ReadAloudErrorBoundaryState = { hasError: false };

  static getDerivedStateFromError(): ReadAloudErrorBoundaryState {
    return { hasError: true };
  }

  override componentDidCatch(): void {
    const token = this.props.sessionToken;
    if (token !== undefined && !isReadAloudTokenCurrent(token)) return;
    stopReadAloud();
    showToast({
      message: translate(m.playbackFailedToast),
      tone: "neutral",
    });
  }

  override render(): ReactNode {
    if (this.state.hasError) return null;
    return this.props.children;
  }
}

/**
 * Lightweight slot mounted beneath Assistant conversation replies.
 * Renders nothing (`null`) when idle, enforces a single active host when a
 * message appears in both the main timeline and a Thread panel, survives React
 * StrictMode remounts, and isolates render failures behind a local ErrorBoundary.
 */
export const MessageReadAloudSlot = memo(function MessageReadAloudSlot({
  messageId,
}: {
  readonly messageId: string;
}) {
  const hostId = useId();
  const session = useMessageReadAloudPrimaryState(messageId, hostId);
  const slotRef = useRef<HTMLDivElement | null>(null);
  const isActive = session !== null;

  useEffect(() => {
    return registerReadAloudMessageHost(messageId, hostId);
  }, [hostId, messageId]);

  useEffect(() => {
    if (!isActive) return;
    const node = slotRef.current;
    if (!node || typeof IntersectionObserver === "undefined") {
      setReadAloudInlineBarVisible(messageId, true, hostId);
      return;
    }
    const scrollRoot = node.closest(".room-timeline");
    const observer = new IntersectionObserver(
      (entries) => {
        const entry = entries[0];
        if (!entry) return;
        setReadAloudInlineBarVisible(messageId, entry.isIntersecting, hostId);
      },
      {
        root: scrollRoot instanceof Element ? scrollRoot : null,
        threshold: 0.1,
      },
    );
    observer.observe(node);
    return () => {
      observer.disconnect();
      setReadAloudInlineBarVisible(messageId, true, hostId);
    };
  }, [hostId, isActive, messageId]);

  if (!session) return null;

  const sessionToken = getReadAloudSessionToken();
  return (
    <div className="min-w-0 max-w-full" ref={slotRef}>
      <ReadAloudErrorBoundary key={sessionToken} sessionToken={sessionToken}>
        <DeferredReadAloudBar
          session={session}
          sessionToken={sessionToken}
          variant="inline"
        />
      </ReadAloudErrorBoundary>
    </div>
  );
});

/**
 * Room-level lifecycle guard and optional sticky playback bar anchored gently
 * above the composer when the actively reading message scrolls out of view.
 * Stops playback automatically when switching Rooms or leaving the Room page.
 */
export const ReadAloudRoomDock = memo(function ReadAloudRoomDock({
  roomId,
  tenantId,
}: {
  readonly roomId: string;
  readonly tenantId: string;
}) {
  const dockId = useId();
  const session = useReadAloudSession();

  useEffect(() => {
    return registerReadAloudRoomDock(roomId, dockId);
  }, [dockId, roomId]);

  const showDockedBar =
    session.status !== "idle" &&
    session.roomId === roomId &&
    session.tenantId === tenantId &&
    !session.inlineBarVisible;

  if (!showDockedBar) return null;

  const handleJumpToMessage = () => {
    if (!session.messageId || typeof document === "undefined") return;
    const rows = document.querySelectorAll<HTMLElement>("[data-message-id]");
    for (const row of rows) {
      if (row.dataset.messageId === session.messageId) {
        row.scrollIntoView({
          behavior: navigationScrollBehavior(),
          block: "center",
        });
        break;
      }
    }
  };

  const sessionToken = getReadAloudSessionToken();
  return (
    <div className="px-4 pb-2 md:px-6">
      <ReadAloudErrorBoundary key={sessionToken} sessionToken={sessionToken}>
        <DeferredReadAloudBar
          onJumpToMessage={handleJumpToMessage}
          session={session}
          sessionToken={sessionToken}
          variant="dock"
        />
      </ReadAloudErrorBoundary>
    </div>
  );
});
