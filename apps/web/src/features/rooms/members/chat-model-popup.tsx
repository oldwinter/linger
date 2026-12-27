import {
  ArrowDown01Icon,
  ArrowTurnBackwardIcon,
  ArrowUp01Icon,
  DragDropVerticalIcon,
  PinIcon,
  PinOffIcon,
  Search01Icon,
} from "@hugeicons/core-free-icons";
import {
  type DragEvent,
  Fragment,
  type KeyboardEvent,
  type RefObject,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { createPortal } from "react-dom";

import {
  DropdownOption,
  DropdownOptions,
} from "@/components/ui/dropdown-options";
import { Icon } from "@/components/ui/icon";
import { useAnchoredSelectPopup } from "@/components/ui/select-popup";
import { b14aModelCalmExportMessages as b14a } from "@/i18n/b14a-model-calm-export.messages";
import { useT } from "@/i18n/use-translation";
import { isImeComposition } from "@/lib/ime";

import { agentRuntimeMessages } from "./agent-runtime.messages";
import { chatModelPinsMessages as m } from "./chat-model-pins.messages";
import { ModelDetailHoverCard } from "./model-picker-ux-lingerx/model-detail-hover-card";
import { isCoarseOrNoHoverDevice } from "./model-picker-ux-lingerx/model-detail-positioning";
import {
  modelPinKey,
  modelPinScope,
  movePinnedModel,
  readModelPins,
  writeModelPins,
} from "./model-pin-order";
import type { ModelChoice } from "./model-setting-select";

interface Props {
  defaultModelName?: string;
  defaultModelValue?: string;
  id: string;
  scope: string[];
  options: ModelChoice[];
  value: string;
  onClose: (restore?: boolean) => void;
  onChoose: (value: string) => void;
  triggerRef: RefObject<HTMLButtonElement | null>;
}

export default function ChatModelPopup({
  defaultModelName,
  defaultModelValue,
  id,
  scope,
  options,
  value,
  onClose,
  onChoose,
  triggerRef,
}: Props) {
  const t = useT();
  const [storageKey] = useState(() => modelPinScope(scope));
  const [order, setOrder] = useState(() =>
    storageKey ? readModelPins(storageKey) : [],
  );
  const [query, setQuery] = useState("");
  const [menu, setMenu] = useState<string>();
  const [announcement, setAnnouncement] = useState<string>();
  const [failed, setFailed] = useState(false);
  const [drop, setDrop] = useState<{ key: string; edge: "before" | "after" }>();
  const [dragging, setDragging] = useState(false);
  const [activeDetail, setActiveDetail] = useState<{
    anchorEl: HTMLElement | null;
    key: string;
    seq: number;
  } | null>(null);
  const detailSeq = useRef(0);
  const listRef = useRef<HTMLDivElement>(null);
  const programmaticScrollActiveRef = useRef(false);
  const programmaticScrollRafRef = useRef<number | null>(null);
  const drag = useRef<string | null>(null);
  const trailingClick = useRef<number | undefined>(undefined);
  const rows = useRef(new Map<string, HTMLButtonElement>());
  const restore = useRef<string | null>(null);
  const search = useRef<HTMLInputElement>(null);
  const filter = query.trim().toLowerCase();
  const catalog = useMemo(
    () =>
      options.map((option) => ({
        ...option,
        key: modelPinKey(option.value),
        searchable: [option.name, option.label, option.value]
          .join(" ")
          .toLowerCase(),
      })),
    [options],
  );
  type Row = (typeof catalog)[number];
  const available = new Map<string, Row>();
  for (const row of catalog) {
    if (!row.disabled && row.value.trim()) available.set(row.key, row);
  }
  const pins = (order ?? []).filter((key) => available.has(key));
  const pinned = new Map(pins.map((key, index) => [key, index]));
  const visible = filter
    ? catalog.filter((row) => row.searchable.includes(filter))
    : [
        ...pins.map((key) => available.get(key)!),
        ...catalog.filter((row) => !pinned.has(row.key)),
      ];
  const sortable = !filter && pins.length > 1;
  const enabled = visible.filter((row) => !row.disabled);
  const selected = enabled.find((row) => row.value === value);
  const defaultRow = defaultModelValue
    ? available.get(modelPinKey(defaultModelValue))
    : undefined;
  const showResetToDefault = Boolean(
    defaultRow && defaultRow.value !== value && defaultModelValue,
  );
  const resolvedDefaultName = defaultModelName || defaultRow?.name || "";
  const pinSignature = JSON.stringify(pins);

  const clearTrailingClick = useCallback(() => {
    window.clearTimeout(trailingClick.current);
    trailingClick.current = undefined;
  }, []);
  useEffect(() => clearTrailingClick, [clearTrailingClick]);

  const cancelDrag = useCallback(() => {
    if (!drag.current) return;
    drag.current = null;
    setDragging(false);
    setDrop(undefined);
    // A browser may dispatch a pointer click immediately after drop/dragend.
    // Expire it even when the browser sends no click or pointerdown at all.
    clearTrailingClick();
    trailingClick.current = window.setTimeout(clearTrailingClick, 0);
  }, [clearTrailingClick]);
  const clearProgrammaticScrollGuard = useCallback(() => {
    programmaticScrollActiveRef.current = false;
    if (programmaticScrollRafRef.current !== null) {
      window.cancelAnimationFrame(programmaticScrollRafRef.current);
      programmaticScrollRafRef.current = null;
    }
  }, []);
  useEffect(() => clearProgrammaticScrollGuard, [clearProgrammaticScrollGuard]);

  function focus(key: string) {
    const row = rows.current.get(key);
    if (!row) return;
    programmaticScrollActiveRef.current = true;
    if (programmaticScrollRafRef.current !== null) {
      window.cancelAnimationFrame(programmaticScrollRafRef.current);
    }
    programmaticScrollRafRef.current = window.requestAnimationFrame(() => {
      programmaticScrollActiveRef.current = false;
      programmaticScrollRafRef.current = null;
    });
    row.scrollIntoView?.({ block: "nearest" });
    row.focus({ preventScroll: true });
  }
  const { popupRef, portalRoot, position, style, supportsPopover } =
    useAnchoredSelectPopup({
      layoutKey:
        visible.length * 8 +
        Number(Boolean(menu)) * 4 +
        Number(Boolean(pins.length)) * 2 +
        Number(failed),
      triggerRef,
      fixedWidth: true,
      resolveWidth: ({ triggerWidth, viewportWidth }) =>
        Math.min(viewportWidth - 16, Math.max(340, triggerWidth)),
      onClose(escape) {
        if (escape && drag.current) {
          focus(drag.current);
          cancelDrag();
          return;
        }
        if (escape && menu) {
          focus(menu);
          setMenu(undefined);
          return;
        }
        onClose(escape);
      },
    });
  useLayoutEffect(() => {
    cancelDrag();
    setMenu(undefined);
  }, [cancelDrag, pinSignature, filter]);
  useLayoutEffect(() => {
    if (menu)
      popupRef.current
        ?.querySelector(".chat-model-moves")
        ?.scrollIntoView?.({ block: "nearest" });
  }, [menu, popupRef]);
  useLayoutEffect(() => {
    const target = restore.current;
    restore.current = null;
    if (target && rows.current.has(target)) focus(target);
    else if (!popupRef.current?.contains(document.activeElement)) {
      const first = selected ?? enabled[0];
      if (first) focus(first.key);
      else search.current?.focus();
    }
  });
  useEffect(() => {
    if (!storageKey) return;
    const sync = (event: StorageEvent) => {
      if (event.key === storageKey || event.key === null) {
        setOrder(readModelPins(storageKey));
        setAnnouncement(undefined);
      }
    };
    window.addEventListener("storage", sync);
    return () => window.removeEventListener("storage", sync);
  }, [storageKey]);
  useEffect(() => {
    if (!failed) return;
    const timer = window.setTimeout(() => setFailed(false), 3000);
    return () => window.clearTimeout(timer);
  }, [failed]);
  useEffect(() => {
    if (!activeDetail) return;
    const handleScroll = (event: Event) => {
      if (
        event.target === listRef.current &&
        programmaticScrollActiveRef.current
      ) {
        detailSeq.current += 1;
        setActiveDetail((current) =>
          current ? { ...current, seq: detailSeq.current } : null,
        );
        return;
      }
      setActiveDetail(null);
    };
    window.addEventListener("scroll", handleScroll, true);
    return () => window.removeEventListener("scroll", handleScroll, true);
  }, [activeDetail]);

  // A drop is the only drag event that commits. Keep the previous projection
  // until storage accepts the entire order, including currently missing pins.
  function commit(row: Row, next: string[]) {
    setMenu(undefined);
    setAnnouncement(undefined);
    if (!storageKey || !order || !writeModelPins(storageKey, next)) {
      restore.current = null;
      setFailed(true);
      focus(row.key);
      return;
    }
    restore.current = row.key;
    setFailed(false);
    setOrder(next);
    setAnnouncement(row.key);
  }
  function toggle(row: Row) {
    if (!available.has(row.key) || !storageKey) return;
    commit(
      row,
      pinned.has(row.key)
        ? (order ?? []).filter((key) => key !== row.key)
        : [...(order ?? []), row.key],
    );
  }
  function move(from: string, to?: string) {
    const row = available.get(from);
    if (!row || !to || !order || !sortable) return;
    const next = movePinnedModel(order, pins, from, to);
    if (next !== order) commit(row, next);
  }
  function keyDown(event: KeyboardEvent<HTMLDivElement>) {
    if (isImeComposition(event)) return;
    clearTrailingClick();
    const input = event.target === search.current;
    if (
      event.key >= "1" &&
      event.key <= "4" &&
      !event.metaKey &&
      !event.ctrlKey &&
      !event.altKey &&
      !event.shiftKey &&
      !input &&
      query.trim() === "" &&
      !drag.current &&
      !menu
    ) {
      const slotIndex = Number(event.key) - 1;
      const pinnedKey = pins[slotIndex];
      const targetRow = pinnedKey ? available.get(pinnedKey) : undefined;
      if (targetRow && !targetRow.disabled) {
        event.preventDefault();
        onChoose(targetRow.value);
        return;
      }
    }
    const step =
      event.key === "ArrowUp" ? -1 : event.key === "ArrowDown" ? 1 : 0;
    const index = enabled.findIndex((row) =>
      rows.current.get(row.key)?.parentElement?.contains(event.target as Node),
    );
    const current = enabled[index];
    if (input && event.key === "Enter") {
      event.preventDefault();
      if (enabled[0]) focus(enabled[0].key);
      return;
    }
    if (
      event.key === "Tab" ||
      (!input && (event.key === "ArrowRight" || event.key === "ArrowLeft"))
    ) {
      const back = event.shiftKey || event.key === "ArrowLeft";
      if (input && !event.shiftKey && enabled[0]) {
        event.preventDefault();
        focus(enabled[0].key);
        return;
      }
      if (current) {
        const buttons = Array.from(
          rows.current
            .get(current.key)
            ?.parentElement?.querySelectorAll<HTMLButtonElement>(
              "button:enabled",
            ) ?? [],
        );
        const destination =
          buttons[
            buttons.indexOf(event.target as HTMLButtonElement) + (back ? -1 : 1)
          ];
        if (destination || back) {
          event.preventDefault();
          (destination ?? search.current)?.focus();
          return;
        }
      }
      if (event.key === "Tab") onClose(true);
      return;
    }
    if (!step && (input || !["Home", "End"].includes(event.key))) return;
    event.preventDefault();
    if (event.altKey && current && step) {
      const at = pins.indexOf(current.key);
      if (at >= 0) move(current.key, pins[at + step]);
      return;
    }
    if (menu && step) {
      popupRef.current
        ?.querySelector<HTMLButtonElement>(
          step < 0 ? "[data-up]:enabled" : "[data-down]:enabled",
        )
        ?.focus();
      return;
    }
    const next =
      event.key === "Home"
        ? enabled[0]
        : event.key === "End"
          ? enabled.at(-1)
          : enabled[
              (index < 0
                ? step < 0
                  ? enabled.length - 1
                  : 0
                : index + step + enabled.length) % enabled.length
            ];
    if (next) focus(next.key);
  }
  function start(event: DragEvent, key: string) {
    if (!sortable || !pinned.has(key)) {
      event.preventDefault();
      return;
    }
    event.dataTransfer.effectAllowed = "move";
    event.dataTransfer.setData("application/x-linger-model-pin", "move");
    drag.current = key;
    setDragging(true);
    setActiveDetail(null);
    clearTrailingClick();
    setMenu(undefined);
    setDrop(undefined);
  }
  const coarsePointer = isCoarseOrNoHoverDevice();
  const activeDetailRow =
    !dragging && !menu && activeDetail
      ? visible.find((row) => row.key === activeDetail.key)
      : undefined;
  const announced = announcement && available.get(announcement);
  return (
    <>
      {createPortal(
        <DropdownOptions
          className="runtime-model-select-popup chat-model-popup z-[100] m-0 text-app-ink"
          data-select-portal=""
          data-side={position.side}
          ref={popupRef}
          style={style}
          popover={supportsPopover ? "manual" : undefined}
          onBlur={(event) => {
            const next = event.relatedTarget;
            if (
              !(next instanceof Node) ||
              !event.currentTarget.contains(next)
            ) {
              setActiveDetail(null);
            }
          }}
          onMouseLeave={() => setActiveDetail(null)}
          onKeyDown={keyDown}
          onPointerDownCapture={clearTrailingClick}
          onClickCapture={(event) => {
            // Keyboard and assistive activations have zero click count.
            const trailing =
              trailingClick.current !== undefined && event.detail > 0;
            clearTrailingClick();
            if (drag.current || trailing) {
              event.stopPropagation();
              event.preventDefault();
            }
          }}
          listProps={{
            role: "listbox",
            id,
            "aria-label": t(agentRuntimeMessages.modelLabel),
            ref: listRef,
            onPointerDown: clearProgrammaticScrollGuard,
            onTouchStart: clearProgrammaticScrollGuard,
            onWheel: clearProgrammaticScrollGuard,
          }}
          header={
            <>
              <label className="flex items-center gap-2 border-b border-border px-2.5 py-2 text-muted-foreground">
                <Icon icon={Search01Icon} size={15} />
                <input
                  ref={search}
                  type="search"
                  autoComplete="off"
                  aria-label={t(m.filterModels)}
                  placeholder={t(m.filterModels)}
                  className="min-w-0 flex-1 bg-transparent text-sm text-foreground outline-none placeholder:text-app-placeholder"
                  onChange={(event) => setQuery(event.target.value)}
                  onFocus={() => setActiveDetail(null)}
                  value={query}
                />
              </label>
              {showResetToDefault && defaultModelValue ? (
                <div className="border-b border-border px-1.5 py-1">
                  <button
                    aria-label={
                      resolvedDefaultName
                        ? t(b14a.resetToDefaultModelAria, {
                            name: resolvedDefaultName,
                          })
                        : t(b14a.resetToDefaultModel)
                    }
                    className="flex w-full items-center gap-1.5 rounded-md px-2 py-1 text-left text-xs font-medium text-muted-foreground transition-colors duration-150 hover:bg-accent hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring motion-reduce:transition-none"
                    data-testid="chat-model-reset-default"
                    data-voice-risk="confirm"
                    onClick={() => onChoose(defaultModelValue)}
                    type="button"
                  >
                    <Icon
                      aria-hidden="true"
                      className="shrink-0"
                      icon={ArrowTurnBackwardIcon}
                      size={13}
                    />
                    <span className="truncate">
                      {resolvedDefaultName
                        ? t(b14a.resetToDefaultModelWithName, {
                            name: resolvedDefaultName,
                          })
                        : t(b14a.resetToDefaultModel)}
                    </span>
                  </button>
                </div>
              ) : null}
              {sortable ? (
                <span className="sr-only" id={id + "-hint"}>
                  {t(m.moveHintKeys)}
                </span>
              ) : null}
              {/* Keep the row buttons outside the listbox in the accessibility tree. */}
              {storageKey ? (
                <div
                  role="group"
                  aria-label={t(agentRuntimeMessages.modelLabel)}
                  aria-owns={
                    visible
                      .flatMap((row, index) =>
                        available.has(row.key)
                          ? [id + "-actions-" + index]
                          : [],
                      )
                      .concat(menu ? [id + "-moves"] : [])
                      .join(" ") || undefined
                  }
                />
              ) : null}
              <span className="sr-only" role="status" aria-atomic="true">
                {announced
                  ? pinned.has(announced.key)
                    ? t(m.pinPosition, {
                        name: announced.name,
                        position: pins.indexOf(announced.key) + 1,
                        count: pins.length,
                      })
                    : t(m.unpinnedModel, { name: announced.name })
                  : null}
              </span>
              {failed ? (
                <p role="alert" className="px-2.5 py-1 text-xs text-app-danger">
                  {t(m.pinFailure)}
                </p>
              ) : null}
            </>
          }
        >
          {!visible.length ? (
            <div
              className="px-2.5 py-3 text-sm text-muted-foreground"
              role="presentation"
            >
              {t(m.noMatchingModels)}
            </div>
          ) : null}
          {visible.map((row, index) => {
            const isPin = pinned.has(row.key);
            const at = pinned.get(row.key) ?? -1;
            const canMove = isPin && sortable;
            const group =
              filter || !pins.length
                ? row.group
                : isPin
                  ? t(m.favorites)
                  : (row.group ?? t(m.otherModels));
            const showGroup =
              group &&
              (index === 0 ||
                (!filter && index === pins.length) ||
                ((!isPin || filter) &&
                  row.group !== visible[index - 1]?.group));
            const action = t(isPin ? m.unpinModel : m.pinModel, {
              name: row.name,
            });
            const moving = menu === row.key && canMove;
            return (
              <Fragment key={row.key}>
                {showGroup ? (
                  <div
                    className="px-2.5 pb-1 pt-2 text-[11px] font-medium text-muted-foreground"
                    data-select-group=""
                    role="presentation"
                  >
                    {group}
                  </div>
                ) : null}
                <div
                  className="chat-model-row"
                  role="presentation"
                  data-pinned={isPin || undefined}
                  data-drop={drop?.key === row.key ? drop.edge : undefined}
                  onMouseEnter={(event) => {
                    if (drag.current || menu || !row.detail) return;
                    detailSeq.current += 1;
                    setActiveDetail({
                      anchorEl: event.currentTarget,
                      key: row.key,
                      seq: detailSeq.current,
                    });
                  }}
                  onPointerEnter={(event) => {
                    if (
                      event.pointerType === "touch" ||
                      drag.current ||
                      menu ||
                      !row.detail
                    ) {
                      return;
                    }
                    detailSeq.current += 1;
                    setActiveDetail({
                      anchorEl: event.currentTarget,
                      key: row.key,
                      seq: detailSeq.current,
                    });
                  }}
                  onDragLeave={(event) => {
                    if (drop?.key !== row.key) return;
                    const next = event.relatedTarget;
                    if (
                      next instanceof Node &&
                      event.currentTarget.contains(next)
                    )
                      return;
                    setDrop(undefined);
                  }}
                  onDragOver={(event) => {
                    if (!drag.current) return;
                    if (!canMove) {
                      setDrop(undefined);
                      return;
                    }
                    event.preventDefault();
                    event.dataTransfer.dropEffect = "move";
                    if (row.key === drag.current) setDrop(undefined);
                    else if (drop?.key !== row.key)
                      setDrop({
                        key: row.key,
                        edge:
                          (pinned.get(drag.current) ?? -1) > at
                            ? "before"
                            : "after",
                      });
                  }}
                  onDrop={(event) => {
                    if (!drag.current) return;
                    event.preventDefault();
                    const source = drag.current;
                    cancelDrag();
                    if (canMove) move(source, row.key);
                  }}
                  onDragEnd={cancelDrag}
                >
                  <DropdownOption
                    ref={(node) => {
                      if (node) rows.current.set(row.key, node);
                      else rows.current.delete(row.key);
                    }}
                    aria-selected={row.value === value}
                    aria-describedby={canMove ? id + "-hint" : undefined}
                    aria-keyshortcuts={
                      canMove ? "Alt+ArrowUp Alt+ArrowDown" : undefined
                    }
                    disabled={row.disabled}
                    draggable={canMove}
                    onDragStart={(event) => start(event, row.key)}
                    onClick={() => {
                      if (!drag.current) onChoose(row.value);
                    }}
                    onFocus={(event) => {
                      if (drag.current || menu || !row.detail) return;
                      detailSeq.current += 1;
                      setActiveDetail({
                        anchorEl: event.currentTarget.parentElement,
                        key: row.key,
                        seq: detailSeq.current,
                      });
                    }}
                    role="option"
                    tabIndex={-1}
                  >
                    {row.children}
                  </DropdownOption>
                  {isPin && at >= 0 && at < 4 && !filter && !coarsePointer ? (
                    <kbd
                      aria-hidden="true"
                      className="pointer-events-none mr-1 inline-flex size-4 shrink-0 items-center justify-center rounded border border-border bg-muted/60 font-mono text-[10px] font-medium leading-none text-muted-foreground tabular-nums"
                      data-pin-shortcut={at + 1}
                    >
                      {at + 1}
                    </kbd>
                  ) : null}
                  {storageKey && available.has(row.key) ? (
                    <div
                      className="chat-model-actions"
                      id={id + "-actions-" + index}
                    >
                      <button
                        data-pin=""
                        type="button"
                        tabIndex={-1}
                        aria-label={action}
                        title={action}
                        onClick={() => toggle(row)}
                      >
                        <Icon icon={isPin ? PinOffIcon : PinIcon} size={15} />
                      </button>
                      {canMove ? (
                        <button
                          type="button"
                          aria-label={t(m.moveModel, { name: row.name })}
                          title={t(m.moveHintKeys)}
                          aria-expanded={moving}
                          aria-controls={moving ? id + "-moves" : undefined}
                          draggable
                          onDragStart={(event) => start(event, row.key)}
                          tabIndex={-1}
                          onClick={() => setMenu(moving ? undefined : row.key)}
                        >
                          <Icon icon={DragDropVerticalIcon} size={16} />
                        </button>
                      ) : null}
                    </div>
                  ) : null}
                  {moving ? (
                    <div
                      className="chat-model-moves"
                      id={id + "-moves"}
                      role="group"
                      aria-label={t(m.moveModel, { name: row.name })}
                    >
                      <button
                        data-up=""
                        type="button"
                        disabled={!at}
                        onClick={() => move(row.key, pins[at - 1])}
                      >
                        <Icon icon={ArrowUp01Icon} size={14} />
                        {t(m.moveUp)}
                      </button>
                      <button
                        data-down=""
                        type="button"
                        disabled={at === pins.length - 1}
                        onClick={() => move(row.key, pins[at + 1])}
                      >
                        <Icon icon={ArrowDown01Icon} size={14} />
                        {t(m.moveDown)}
                      </button>
                    </div>
                  ) : null}
                </div>
              </Fragment>
            );
          })}
        </DropdownOptions>,
        portalRoot,
      )}
      <ModelDetailHoverCard
        anchorEl={activeDetail?.anchorEl ?? null}
        detail={activeDetailRow?.detail ?? null}
        layoutKey={`${position.left}:${position.top}:${position.width}:${position.side}:${pinSignature}:${filter}:${activeDetail?.seq ?? 0}`}
        popupRef={popupRef}
        portalRoot={portalRoot}
        supportsPopover={supportsPopover}
      />
    </>
  );
}
