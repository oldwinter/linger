import {
  Cancel01Icon,
  PinIcon,
  Search01Icon,
} from "@hugeicons/core-free-icons";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  type UIEvent,
  useEffect,
  useEffectEvent,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { createPortal } from "react-dom";

import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { HighlightedText } from "@/features/search/search-highlight";
import { markdownPlainText } from "@/features/teamhub/markdown-plain-text";
import type { TeamHubMessagePinList } from "@/features/teamhub/teamhub-types";
import { useTeamHubRuntime } from "@/features/teamhub/teamhub-runtime";
import { useT } from "@/i18n/use-translation";

import { roomSurfaceMessages as m } from "../../room-surface.messages";
import { truncateCodePointsSafe } from "../followup-lingerx/followup-extractor";
import { uxCoreChatW8bMessages as ux } from "../ux-core-chat-w8b.messages";

import { roomPinsQueryOptions } from "../../room-queries";
import { PinnedMessageLinkCopy } from "./pinned-message-link-copy";
import { searchPinnedMessages } from "./pinned-message-search";
import { PinnedMessagesCopyAction } from "./pinned-messages-copy";
import { useMessagePinToggle } from "./use-message-pin-toggle";

type MessagePin = TeamHubMessagePinList["items"][number];

interface PinnedMessagesControlProps {
  externalOpenNonce?: number;
  hideTrigger?: boolean;
  onJump: (messageId: string) => void;
  onPinnedCountChange?: (count: number) => void;
  roomId: string;
  roomName: string;
  tenantId: string;
}

/** The panel, filter and scroll position belong to one visit to a Room. */
export function PinnedMessagesControl(props: PinnedMessagesControlProps) {
  return <RoomPins key={`${props.tenantId}/${props.roomId}`} {...props} />;
}

function RoomPins({
  externalOpenNonce = 0,
  hideTrigger = false,
  onJump,
  onPinnedCountChange,
  roomId,
  roomName,
  tenantId,
}: PinnedMessagesControlProps) {
  const t = useT();
  const { client } = useTeamHubRuntime();
  const queryClient = useQueryClient();
  const [opened, setOpened] = useState(false);
  const [open, setOpen] = useState(false);
  const rootRef = useRef<HTMLDivElement>(null);
  const panelRef = useRef<HTMLDivElement>(null);
  const previousFocusRef = useRef<HTMLElement | null>(null);
  const { data, isError, isPending, refetch } = useQuery(
    roomPinsQueryOptions(client, tenantId, roomId),
  );
  const togglePin = useMessagePinToggle({
    client,
    queryClient,
    roomId,
    tenantId,
  });
  // The toggle rereads the Pinned list in its finally, so a success removes the
  // entry and the header's list follows without a reload, while a failure
  // leaves the authoritative pin in place.
  const unpinningIdsRef = useRef<Set<string>>(new Set());
  const unpin = useMutation({
    mutationFn: (pin: MessagePin) => togglePin(pin.message, true),
    onSettled: (_data, _error, pin) => {
      unpinningIdsRef.current.delete(pin.message.id);
    },
  });

  const searchInputRef = useRef<HTMLInputElement>(null);
  const pins = Array.isArray(data?.items)
    ? data.items.filter((pin): pin is MessagePin => Boolean(pin?.message?.id))
    : [];
  const lastExternalOpenNonceRef = useRef(externalOpenNonce);
  useEffect(() => {
    onPinnedCountChange?.(pins.length);
  }, [onPinnedCountChange, pins.length]);
  useEffect(() => {
    if (
      externalOpenNonce > 0 &&
      externalOpenNonce !== lastExternalOpenNonceRef.current
    ) {
      lastExternalOpenNonceRef.current = externalOpenNonce;
      previousFocusRef.current =
        document.activeElement instanceof HTMLElement
          ? document.activeElement
          : null;
      setOpened(true);
      setQuery("");
      scrollRef.current = 0;
      restoreScroll.current = false;
      setOpen(true);
    }
  }, [externalOpenNonce]);
  const [query, setQuery] = useState("");
  const listRef = useRef<HTMLDivElement>(null);
  const scrollRef = useRef(0);
  const restoreScroll = useRef(false);
  const onEscape = useEffectEvent((event: KeyboardEvent) => {
    if (
      event.key !== "Escape" ||
      event.defaultPrevented ||
      event.isComposing ||
      event.keyCode === 229 ||
      document.querySelector("dialog[open]")
    ) {
      return;
    }
    event.preventDefault();
    if (
      searchInputRef.current &&
      (event.target === searchInputRef.current ||
        document.activeElement === searchInputRef.current) &&
      query.length > 0
    ) {
      changeQuery("");
      return;
    }
    closePanel();
  });

  useLayoutEffect(() => {
    if (!open || !rootRef.current || !panelRef.current) return;
    const anchor = rootRef.current;
    const panel = panelRef.current;
    function positionPanel() {
      const gap = 8;
      const rawBounds = anchor.getBoundingClientRect();
      const fallbackAnchor =
        hideTrigger && rawBounds.height === 0
          ? (anchor.closest("[data-testid='room-header-right-controls']") ??
            anchor.closest("header"))
          : null;
      const anchorBounds = fallbackAnchor
        ? fallbackAnchor.getBoundingClientRect()
        : rawBounds;
      const spaceBelow = window.innerHeight - anchorBounds.bottom - gap * 2;
      const spaceAbove = anchorBounds.top - gap * 2;
      panel.style.maxWidth = `${Math.max(0, window.innerWidth - gap * 2)}px`;
      panel.style.maxHeight = `${Math.max(0, Math.min(384, Math.max(spaceBelow, spaceAbove)))}px`;
      const { width, height } = panel.getBoundingClientRect();
      panel.style.left = `${Math.max(gap, Math.min(anchorBounds.right - width, window.innerWidth - width - gap))}px`;
      panel.style.top = `${Math.max(
        gap,
        Math.min(
          height <= spaceBelow
            ? anchorBounds.bottom + gap
            : anchorBounds.top - height - gap,
          window.innerHeight - height - gap,
        ),
      )}px`;
    }
    positionPanel();
    panel.focus({ preventScroll: true });
    const observer = new ResizeObserver(positionPanel);
    observer.observe(anchor);
    observer.observe(panel);
    const header = anchor.closest("header");
    if (header) observer.observe(header);
    window.addEventListener("resize", positionPanel);
    window.addEventListener("scroll", positionPanel, true);
    return () => {
      observer.disconnect();
      window.removeEventListener("resize", positionPanel);
      window.removeEventListener("scroll", positionPanel, true);
    };
  }, [hideTrigger, open]);

  useEffect(() => {
    if (!open) return;
    function onPointerDown(event: PointerEvent) {
      if (
        rootRef.current &&
        event.target instanceof Node &&
        !rootRef.current.contains(event.target) &&
        !panelRef.current?.contains(event.target)
      ) {
        setOpen(false);
        setQuery("");
        scrollRef.current = 0;
        restoreScroll.current = false;
      }
    }
    function onKeyDown(event: KeyboardEvent) {
      onEscape(event);
    }
    document.addEventListener("pointerdown", onPointerDown);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [open]);
  useLayoutEffect(() => {
    if (!restoreScroll.current) return;
    restoreScroll.current = false;
    if (listRef.current) listRef.current.scrollTop = scrollRef.current;
  }, [query]);
  const filtering = query.trim().length > 0;
  const search = searchPinnedMessages(pins, query);
  function closePanel() {
    setOpen(false);
    setQuery("");
    scrollRef.current = 0;
    restoreScroll.current = false;
    const directTrigger =
      rootRef.current?.querySelector<HTMLButtonElement>(":scope > button");
    if (directTrigger) {
      directTrigger.focus();
      return;
    }
    const previous = previousFocusRef.current;
    if (previous?.isConnected) {
      previous.focus();
      return;
    }
    rootRef.current
      ?.closest("header")
      ?.querySelector<HTMLElement>("[aria-haspopup='menu']")
      ?.focus();
  }
  function changeQuery(next: string) {
    // Clearing returns the list the person had scrolled through before.
    if (!next.trim() && filtering) restoreScroll.current = true;
    setQuery(next);
  }
  function rememberScroll(event: UIEvent<HTMLDivElement>) {
    if (!filtering) scrollRef.current = event.currentTarget.scrollTop;
  }
  const pinnedCount = pins.length;
  if (hideTrigger && !open) {
    return (
      <div
        aria-hidden="true"
        className="pointer-events-none size-0 overflow-hidden"
        ref={rootRef}
      />
    );
  }
  if (!open && !opened && !isPending && !isError && !pins.length) return null;
  return (
    <div className={hideTrigger ? "relative size-0" : "relative"} ref={rootRef}>
      {!hideTrigger ? (
        <Button
          aria-expanded={open}
          aria-haspopup="dialog"
          aria-label={t(m.pinnedMessages)}
          className="!rounded-lg border-0 text-app-muted"
          onClick={() => {
            setOpened(true);
            setQuery("");
            scrollRef.current = 0;
            restoreScroll.current = false;
            setOpen((current) => !current);
          }}
          size="compactIcon"
          title={
            pinnedCount > 0
              ? t(m.pinnedMessagesCount, { count: pinnedCount })
              : t(m.pinnedMessages)
          }
          tone="ghost"
        >
          <Icon icon={PinIcon} size={16} />
          {pinnedCount > 0 ? (
            <span
              aria-hidden="true"
              className="pointer-events-none absolute -top-0.5 -right-0.5 flex h-4 min-w-4 items-center justify-center rounded-full bg-muted px-1 text-[10px] leading-none font-medium text-foreground ring-1 ring-app-surface tabular-nums"
              data-testid="pinned-messages-count"
            >
              {pinnedCount > 99 ? "99+" : pinnedCount}
            </span>
          ) : null}
        </Button>
      ) : null}
      {open
        ? createPortal(
            <div
              aria-label={t(m.pinnedMessages)}
              className="app-popover-card fixed z-50 flex w-80 flex-col p-2 outline-none"
              ref={panelRef}
              role="dialog"
              tabIndex={-1}
            >
              <div className="flex shrink-0 items-center justify-between px-1 pb-1">
                <div className="flex items-baseline gap-1.5">
                  <h2 className="text-sm font-medium text-foreground">
                    {t(m.pinnedHeading)}
                  </h2>
                  {filtering ? (
                    <span
                      aria-live="polite"
                      className="text-2xs text-app-subtle tabular-nums"
                    >
                      {t(m.pinnedCountOf, {
                        shown: search.count,
                        total: pins.length,
                      })}
                    </span>
                  ) : null}
                </div>
                <div className="flex items-center gap-1">
                  <PinnedMessagesCopyAction
                    origin={window.location.origin}
                    pins={search.items}
                    roomName={roomName}
                    tenantId={tenantId}
                  />
                  <Button
                    aria-label={t(m.closePinnedMessages)}
                    className="!rounded-lg border-0 text-app-muted"
                    data-voice-close=""
                    onClick={closePanel}
                    size="compactIcon"
                    title={t(m.closePinnedMessages)}
                    tone="ghost"
                  >
                    <Icon icon={Cancel01Icon} size={14} />
                  </Button>
                </div>
              </div>
              {!isPending && !isError && pins.length > 0 ? (
                <label className="mb-1 flex h-9 shrink-0 items-center gap-2 rounded-lg border border-app-border bg-app-surface px-2.5 text-app-muted transition-colors hover:border-app-border-strong focus-within:border-foreground focus-within:ring-2 focus-within:ring-app-focus/40">
                  <Icon icon={Search01Icon} size={14} />
                  <input
                    aria-label={t(m.searchPinnedMessages)}
                    className="min-w-0 flex-1 bg-transparent text-xs text-foreground outline-none placeholder:text-app-placeholder"
                    onChange={(event) => changeQuery(event.target.value)}
                    placeholder={t(m.searchPinnedMessages)}
                    ref={searchInputRef}
                    role="searchbox"
                    type="text"
                    value={query}
                  />
                  {query ? (
                    <button
                      aria-label={t(m.clearPinnedSearch)}
                      className="flex size-8 shrink-0 items-center justify-center rounded-full hover:bg-app-hover hover:text-app-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-app-focus"
                      onClick={() => changeQuery("")}
                      type="button"
                    >
                      <Icon icon={Cancel01Icon} size={12} />
                    </button>
                  ) : null}
                </label>
              ) : null}
              {isPending ? (
                <p className="px-1 py-2 text-xs text-app-subtle">
                  {t(m.loadingPinnedMessages)}
                </p>
              ) : isError ? (
                <Button
                  className="mx-1 my-2 justify-start"
                  onClick={() => void refetch()}
                  size="compact"
                  tone="secondary"
                >
                  {t(m.retryPinnedMessages)}
                </Button>
              ) : pins.length === 0 ? (
                <p className="px-1 py-2 text-xs text-app-subtle">
                  {t(m.noPinnedMessages)}
                </p>
              ) : (
                // The scroller stays mounted so clearing the filter can put the
                // list back where the person left it.
                <div
                  className="workspace-scrollbar flex min-h-0 flex-col gap-1 overflow-y-auto"
                  onScroll={rememberScroll}
                  ref={listRef}
                >
                  {filtering && search.count === 0 ? (
                    <div className="flex flex-col items-center gap-2 px-2 py-6 text-center">
                      <p className="text-xs text-app-muted">
                        {t(m.noPinnedMatch, { query: query.trim() })}
                      </p>
                      <Button
                        onClick={() => changeQuery("")}
                        size="compact"
                        tone="secondary"
                      >
                        {t(m.clearSearch)}
                      </Button>
                    </div>
                  ) : (
                    <ul className="flex flex-col gap-1">
                      {search.items.map((pin) => {
                        const unpinning =
                          unpin.isPending &&
                          unpin.variables?.message.id === pin.message.id;
                        const unpinFailed =
                          unpin.isError &&
                          unpin.variables?.message.id === pin.message.id;
                        const plainText =
                          markdownPlainText(pin.message.raw_message) ||
                          (typeof pin.message.raw_message === "string"
                            ? pin.message.raw_message
                            : "");
                        const targetPreview = truncateCodePointsSafe(
                          plainText.trim() ||
                            pin.message.author?.display_name?.trim() ||
                            pin.message.id,
                          48,
                        );
                        return (
                          <li
                            className="rounded-md p-2 hover:bg-accent"
                            key={pin.message.id}
                          >
                            <p className="truncate text-2xs font-medium text-app-subtle">
                              <HighlightedText
                                query={query}
                                text={pin.message.author?.display_name ?? ""}
                              />
                            </p>
                            <p className="line-clamp-2 text-xs text-app-ink [overflow-wrap:anywhere]">
                              <HighlightedText query={query} text={plainText} />
                            </p>
                            <div className="mt-1 flex items-center gap-1">
                              <Button
                                aria-label={t(ux.goToPinnedMessageTarget, {
                                  preview: targetPreview,
                                })}
                                className="justify-start"
                                onClick={() => {
                                  onJump(pin.message.id);
                                  setOpen(false);
                                  setQuery("");
                                }}
                                size="compact"
                                tone="ghost"
                              >
                                {t(m.goToMessage)}
                              </Button>
                              <Button
                                aria-label={t(ux.unpinMessageTarget, {
                                  preview: targetPreview,
                                })}
                                data-voice-risk="never"
                                disabled={unpinning}
                                onClick={() => {
                                  if (
                                    unpinning ||
                                    unpinningIdsRef.current.has(pin.message.id)
                                  ) {
                                    return;
                                  }
                                  unpinningIdsRef.current.add(pin.message.id);
                                  unpin.mutate(pin);
                                }}
                                size="compact"
                                tone="ghost"
                              >
                                {t(m.unpin)}
                              </Button>
                              <PinnedMessageLinkCopy
                                message={pin.message}
                                tenantId={tenantId}
                              />
                            </div>
                            {unpinFailed ? (
                              <p
                                className="mt-1 text-xs text-app-danger"
                                role="alert"
                              >
                                {t(m.couldNotUnpinPinned)}
                              </p>
                            ) : null}
                          </li>
                        );
                      })}
                    </ul>
                  )}
                </div>
              )}
            </div>,
            rootRef.current?.closest("dialog[open]") ?? document.body,
          )
        : null}
    </div>
  );
}
