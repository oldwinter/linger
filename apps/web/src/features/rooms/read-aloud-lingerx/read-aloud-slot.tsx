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

import { messageBodyBlocks } from "../chat/message-body-blocks";
import {
  createDeferredComponentLoader,
  useDeferredComponent,
} from "../room-lazy-boundary";
import { readAloudMessages as m } from "./read-aloud.messages";
import type { ReadAloudBar } from "./read-aloud-bar";
import {
  getReadAloudSessionToken,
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

function DeferredReadAloudBar(props: ReadAloudBarProps) {
  const handleLoadError = useCallback(() => {
    stopReadAloud();
    showToast({
      message: translate(m.playbackFailedToast),
      tone: "neutral",
    });
  }, []);
  const { Component: LoadedReadAloudBar } = useDeferredComponent(
    readAloudBarLoader,
    { onLoadError: handleLoadError },
  );
  if (!LoadedReadAloudBar) return null;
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

  return (
    <div className="min-w-0 max-w-full" ref={slotRef}>
      <ReadAloudErrorBoundary key={getReadAloudSessionToken()}>
        <DeferredReadAloudBar session={session} variant="inline" />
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

  return (
    <div className="px-4 pb-2 md:px-6">
      <ReadAloudErrorBoundary key={getReadAloudSessionToken()}>
        <DeferredReadAloudBar
          onJumpToMessage={handleJumpToMessage}
          session={session}
          variant="dock"
        />
      </ReadAloudErrorBoundary>
    </div>
  );
});
