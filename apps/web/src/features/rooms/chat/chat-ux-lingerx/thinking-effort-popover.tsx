import {
  Activity01Icon,
  AiBrain01Icon,
  ArrowDown01Icon,
  Loading03Icon,
  Settings02Icon,
  Tick02Icon,
} from "@hugeicons/core-free-icons";
import { findRuntimeModelMatch } from "@linger/service-kit/local-pi-model";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  type KeyboardEvent,
  type MutableRefObject,
  type RefObject,
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { createPortal } from "react-dom";

import { Icon } from "@/components/ui/icon";
import { showToast } from "@/components/ui/toast-store";
import { localComputersQueryOptions } from "@/features/local-computer/local-computer-queries";
import { tenantLocalModelsQueryKey } from "@/features/local-models/local-models-queries";
import { teamHubData, teamHubDone } from "@/features/teamhub/teamhub-api";
import type { TeamHubClient } from "@/features/teamhub/teamhub-client";
import type {
  TeamHubAgentReasoningEffort,
  TeamHubLocalRuntimeType,
  TeamHubTenantAgent,
} from "@/features/teamhub/teamhub-types";
import { useT } from "@/i18n/use-translation";
import { cn } from "@/lib/cn";
import { triggerHistoryTick } from "@/lib/haptics-lingerx";
import { isImeComposition } from "@/lib/ime";

import {
  agentRuntimeUpdate,
  type LocalComputer,
} from "../../members/agent-move-target";
import { rememberConfirmedAgentRuntimeTransition } from "../../members/model-reasoning-effort-memory";
import { isCoarseOrNoHoverDevice } from "../../members/model-picker-ux-lingerx/model-detail-positioning";
import {
  reasoningEffortLabel,
  reasoningEffortShortLabel,
} from "../../members/use-agent-model-selection";
import {
  anotherMeQueryKey,
  tenantAgentAvailabilityQueryKey,
  tenantAgentsQueryKey,
} from "../../room-queries";
import {
  bumpModelSwitchEpoch,
  isModelSwitchInFlight,
  releaseModelSwitchLock,
  subscribeModelRecoveryTurnStore,
  tryAcquireModelSwitchLock,
} from "../model-recovery-lingerx/model-recovery-turn-store";
import { composerArbiterMessages } from "../composer-arbiter-lingerx/composer-arbiter-lingerx.messages";
import { OPEN_COMPOSER_CONTEXT_GAUGE_EVENT } from "../composer-context-gauge";
import { chatUxMessages as m } from "./chat-ux-lingerx.messages";
import {
  THINKING_EFFORT_SLIDER_MAX_STOPS,
  THINKING_EFFORT_SLIDER_MIN_STOPS,
  ThinkingEffortSlider,
} from "./thinking-effort-slider";

const POPOVER_MAX_WIDTH_PX = 240;
const POPOVER_ESTIMATED_HEIGHT_PX = 232;
const POPOVER_ESTIMATED_HEIGHT_WITH_SLIDER_PX = 268;
const VIEWPORT_MARGIN_PX = 12;
const COMPACT_VIEWPORT_MARGIN_PX = 8;
const POPOVER_GAP_PX = 6;
const MIN_POPOVER_MAX_HEIGHT_PX = 80;

export interface ThinkingEffortPopoverProps {
  readonly busy?: boolean;
  readonly client: TeamHubClient;
  readonly externalPending?: boolean;
  readonly modelSwitchLockScopeKey?: string;
  readonly onOpenFullSettings: () => void;
  readonly onPendingChange?: (pending: boolean) => void;
  readonly onUpdated?: (updated: TeamHubTenantAgent) => void;
  readonly registration: TeamHubTenantAgent;
  readonly roomId?: string;
  readonly tenantId: string;
  readonly updateInFlightRef: MutableRefObject<boolean>;
  readonly variant?: "standalone" | "capsule-segment";
}

export interface ResolvedEffortModel {
  readonly allowed: readonly TeamHubAgentReasoningEffort[];
  readonly computerId: string;
  readonly currentEffort: TeamHubAgentReasoningEffort;
  readonly defaultEffort: TeamHubAgentReasoningEffort | undefined;
  /** Preserves the registration's configured model verbatim (including logical defaults like `codex-default`). */
  readonly patchModel: string;
  readonly runtimeType: TeamHubLocalRuntimeType;
  /** Strictly bound writable workspace grant, or `null` if expired/invalid (never silently substituted). */
  readonly workspaceGrantId: string | null;
}

interface PopoverCoords {
  readonly bottom?: number;
  readonly left: number;
  readonly maxHeight: number;
  readonly placement: "above" | "below";
  readonly top?: number;
}

interface PendingOverrideState {
  readonly confirmedRevision?: number;
  readonly effort: TeamHubAgentReasoningEffort;
  readonly revisionKey: string;
  readonly seq: number;
}

interface ErrorState {
  readonly message: string;
  readonly revisionKey: string;
}

function computePopoverCoords(
  triggerRect: DOMRect,
  showSlider: boolean,
): PopoverCoords {
  const vw =
    typeof window !== "undefined" && window.innerWidth > 0
      ? window.innerWidth
      : 1024;
  const vh =
    typeof window !== "undefined" && window.innerHeight > 0
      ? window.innerHeight
      : 768;
  const margin = vh < 260 ? COMPACT_VIEWPORT_MARGIN_PX : VIEWPORT_MARGIN_PX;
  const width = Math.min(POPOVER_MAX_WIDTH_PX, Math.max(184, vw - margin * 2));
  const left = Math.max(
    margin,
    Math.min(triggerRect.left, vw - width - margin),
  );
  const viewportBudget = Math.max(
    MIN_POPOVER_MAX_HEIGHT_PX,
    Math.floor(vh - COMPACT_VIEWPORT_MARGIN_PX * 2),
  );
  const spaceAbove = Math.max(
    0,
    Math.floor(triggerRect.top - margin - POPOVER_GAP_PX),
  );
  const spaceBelow = Math.max(
    0,
    Math.floor(vh - triggerRect.bottom - margin - POPOVER_GAP_PX),
  );

  // On ultra-short viewports where neither side fits the minimum usable menu
  // height, clamp to top = 8px with full bounded viewport height so the first
  // item can never clip above the top edge.
  if (
    spaceAbove < MIN_POPOVER_MAX_HEIGHT_PX &&
    spaceBelow < MIN_POPOVER_MAX_HEIGHT_PX
  ) {
    return {
      left,
      maxHeight: viewportBudget,
      placement: "below",
      top: COMPACT_VIEWPORT_MARGIN_PX,
    };
  }

  const estimatedHeight = showSlider
    ? POPOVER_ESTIMATED_HEIGHT_WITH_SLIDER_PX
    : POPOVER_ESTIMATED_HEIGHT_PX;
  const openAbove = spaceAbove >= estimatedHeight || spaceAbove >= spaceBelow;

  if (openAbove) {
    const maxHeight = Math.min(spaceAbove, viewportBudget);
    const bottom = Math.max(
      margin,
      Math.min(
        vh - COMPACT_VIEWPORT_MARGIN_PX - maxHeight,
        vh - triggerRect.top + POPOVER_GAP_PX,
      ),
    );
    return {
      bottom,
      left,
      maxHeight,
      placement: "above",
    };
  }

  const top = Math.max(
    COMPACT_VIEWPORT_MARGIN_PX,
    Math.min(
      triggerRect.bottom + POPOVER_GAP_PX,
      vh - COMPACT_VIEWPORT_MARGIN_PX - MIN_POPOVER_MAX_HEIGHT_PX,
    ),
  );
  const maxHeight = Math.min(
    viewportBudget,
    Math.max(MIN_POPOVER_MAX_HEIGHT_PX, Math.floor(vh - top - margin)),
  );
  return {
    left,
    maxHeight,
    placement: "below",
    top,
  };
}

export function resolveEffortModel(
  registration: TeamHubTenantAgent,
  computers: readonly LocalComputer[] | undefined,
): ResolvedEffortModel | null {
  const placement = registration.runtime?.placement;
  const computerId =
    placement?.type === "local" ? placement.computer_id : undefined;
  const runtimeType =
    placement?.type === "local" ? placement.runtime_type : undefined;
  const configuredModel = registration.runtime?.model?.trim();
  if (!computerId || !runtimeType || !configuredModel) {
    return null;
  }
  const items = Array.isArray(computers) ? computers : [];
  const computer = items.find((item) => item.computer_id === computerId);
  if (!computer || computer.upgrade_required) return null;

  const runtimes: readonly LocalComputer["runtimes"][number][] = Array.isArray(
    computer.runtimes,
  )
    ? computer.runtimes
    : [];
  const runtime = runtimes.find((item) => item.type === runtimeType);
  const runtimeModels: readonly LocalComputer["runtimes"][number]["models"][number][] =
    runtime?.status === "ready" && Array.isArray(runtime.models)
      ? runtime.models
      : [];
  if (runtimeModels.length === 0) {
    return null;
  }
  const selectedModel = findRuntimeModelMatch(
    runtimeModels,
    runtimeType,
    configuredModel,
  );
  if (!selectedModel) return null;

  const rawAllowed = Array.isArray(selectedModel.allowed_reasoning_effort)
    ? selectedModel.allowed_reasoning_effort
    : [];
  const seenAllowed = new Set<TeamHubAgentReasoningEffort>();
  const allowed: TeamHubAgentReasoningEffort[] = [];
  for (const entry of rawAllowed) {
    if (typeof entry === "string" && entry.trim() && !seenAllowed.has(entry)) {
      seenAllowed.add(entry);
      allowed.push(entry);
    }
  }
  if (allowed.length < 2) return null;

  // Strictly require the agent's original bound workspace grant to remain
  // writable; never silently fall back to an unrelated workspace grant.
  const grants: readonly LocalComputer["workspace_grants"][number][] =
    Array.isArray(computer.workspace_grants) ? computer.workspace_grants : [];
  const boundGrant = placement?.workspace_grant_id
    ? grants.find(
        (item) =>
          item.grant_id === placement.workspace_grant_id &&
          item.mode === "workspace-write",
      )
    : undefined;

  const defaultEffort =
    selectedModel.default_reasoning_effort &&
    seenAllowed.has(selectedModel.default_reasoning_effort)
      ? selectedModel.default_reasoning_effort
      : undefined;
  const savedRaw = registration.runtime.reasoning_effort;
  const currentEffort =
    savedRaw && seenAllowed.has(savedRaw)
      ? savedRaw
      : (defaultEffort ?? allowed[0]!);

  return {
    allowed,
    computerId: computer.computer_id,
    currentEffort,
    defaultEffort,
    patchModel: configuredModel,
    runtimeType,
    workspaceGrantId: boundGrant?.grant_id ?? null,
  };
}

function isFocusInsideNodes(
  nodes: readonly (HTMLElement | null | undefined)[],
): boolean {
  if (typeof document === "undefined") return false;
  const active = document.activeElement;
  if (!active) return false;
  return nodes.some((node) => Boolean(node && node.contains(active)));
}

interface ThinkingEffortMenuProps {
  readonly activeEffort: TeamHubAgentReasoningEffort;
  readonly allowed: readonly TeamHubAgentReasoningEffort[];
  readonly busy: boolean;
  readonly coords: PopoverCoords;
  readonly defaultEffort: TeamHubAgentReasoningEffort | undefined;
  readonly errorMessage: string | null;
  readonly isPending: boolean;
  readonly menuId: string;
  readonly menuRef: RefObject<HTMLDivElement | null>;
  readonly onChooseEffort: (effort: TeamHubAgentReasoningEffort) => void;
  readonly onOpenContextUsage?: () => void;
  readonly onOpenFullSettings: () => void;
  readonly triggerRef: RefObject<HTMLButtonElement | null>;
  readonly workspaceGrantInvalid: boolean;
}

function ThinkingEffortMenu({
  activeEffort,
  allowed,
  busy,
  coords,
  defaultEffort,
  errorMessage,
  isPending,
  menuId,
  menuRef,
  onChooseEffort,
  onOpenContextUsage,
  onOpenFullSettings,
  triggerRef,
  workspaceGrantInvalid,
}: ThinkingEffortMenuProps) {
  const t = useT();
  const itemRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const [focusedEffort, setFocusedEffort] =
    useState<TeamHubAgentReasoningEffort | null>(null);
  const foundIndex = allowed.indexOf(activeEffort);
  const initialFocusIndex = foundIndex >= 0 ? foundIndex : 0;
  const initialFocusIndexRef = useRef(initialFocusIndex);
  const optionsDisabled = busy || isPending || workspaceGrantInvalid;
  const coarsePointer = isCoarseOrNoHoverDevice();
  const showSlider =
    allowed.length >= THINKING_EFFORT_SLIDER_MIN_STOPS &&
    allowed.length <= THINKING_EFFORT_SLIDER_MAX_STOPS;

  const chooseEffort = useCallback(
    (effort: TeamHubAgentReasoningEffort) => {
      setFocusedEffort(null);
      onChooseEffort(effort);
    },
    [onChooseEffort],
  );

  // Move focus into the menu on mount only if focus still belongs to the
  // trigger/body/menu — never steal focus from another input or search field.
  useEffect(() => {
    const active = document.activeElement;
    const focusOwnedByTriggerOrBody =
      !active ||
      active === document.body ||
      active === document.documentElement ||
      isFocusInsideNodes([triggerRef.current, menuRef.current]);
    if (!focusOwnedByTriggerOrBody) return;
    const target =
      itemRefs.current[initialFocusIndexRef.current] ??
      itemRefs.current[allowed.length];
    if (target && !target.disabled) {
      target.focus({ preventScroll: true });
    } else {
      menuRef.current?.focus({ preventScroll: true });
    }
  }, [allowed.length, menuRef, triggerRef]);

  function handleMenuKeyDown(event: KeyboardEvent<HTMLDivElement>) {
    if (isImeComposition(event)) return;

    const noModifier =
      !event.metaKey && !event.ctrlKey && !event.altKey && !event.shiftKey;

    if (
      noModifier &&
      !optionsDisabled &&
      event.key >= "1" &&
      event.key <= "4"
    ) {
      const slotIndex = Number(event.key) - 1;
      if (slotIndex < Math.min(4, allowed.length)) {
        const chosen = allowed[slotIndex];
        if (chosen) {
          event.preventDefault();
          chooseEffort(chosen);
          return;
        }
      }
    }

    if (
      noModifier &&
      !optionsDisabled &&
      (event.key === "ArrowLeft" || event.key === "ArrowRight")
    ) {
      const effortButtons = itemRefs.current.slice(0, allowed.length);
      const focusedIndex = effortButtons.findIndex(
        (node) => node === document.activeElement,
      );
      const currentEffortIndex =
        focusedIndex >= 0
          ? focusedIndex
          : Math.max(0, allowed.indexOf(activeEffort));
      const delta = event.key === "ArrowRight" ? 1 : -1;
      const nextEffortIndex = Math.max(
        0,
        Math.min(allowed.length - 1, currentEffortIndex + delta),
      );
      event.preventDefault();
      if (nextEffortIndex !== currentEffortIndex) {
        triggerHistoryTick(
          nextEffortIndex === 0 || nextEffortIndex === allowed.length - 1,
        );
      }
      const target = effortButtons[nextEffortIndex];
      if (target && !target.disabled) {
        setFocusedEffort(allowed[nextEffortIndex] ?? null);
        target.focus({ preventScroll: true });
      }
      return;
    }

    const focusable = itemRefs.current.filter(
      (node): node is HTMLButtonElement => node !== null && !node.disabled,
    );
    if (!focusable.length) return;
    const currentIndex = focusable.findIndex(
      (node) => node === document.activeElement,
    );
    let nextIndex: number | undefined;
    if (event.key === "ArrowDown") {
      nextIndex = currentIndex < 0 ? 0 : (currentIndex + 1) % focusable.length;
    } else if (event.key === "ArrowUp") {
      nextIndex =
        currentIndex < 0
          ? focusable.length - 1
          : (currentIndex - 1 + focusable.length) % focusable.length;
    } else if (event.key === "Home") {
      nextIndex = 0;
    } else if (event.key === "End") {
      nextIndex = focusable.length - 1;
    }
    if (nextIndex === undefined) return;
    event.preventDefault();
    focusable[nextIndex]?.focus({ preventScroll: true });
  }

  const content = (
    <div
      aria-label={t(m.thinkingPopoverHeading)}
      className="app-floating-enter fixed z-50 min-w-[11.5rem] max-w-[min(15rem,calc(100vw-2rem))] overflow-y-auto rounded-xl border border-border bg-popover p-1 text-foreground shadow-lg"
      data-composer-ux-popover="open"
      data-placement={coords.placement}
      data-testid="thinking-effort-popover"
      id={menuId}
      onKeyDown={handleMenuKeyDown}
      ref={menuRef}
      role="menu"
      style={{
        ...(coords.placement === "above"
          ? { bottom: coords.bottom }
          : { top: coords.top }),
        left: coords.left,
        maxHeight: coords.maxHeight,
        ...(showSlider ? { width: "min(236px, calc(100vw - 2rem))" } : {}),
      }}
      tabIndex={-1}
    >
      <div className="flex items-center justify-between gap-2 px-2.5 py-1.5">
        <span className="text-[11px] font-medium text-muted-foreground">
          {t(m.thinkingPopoverHeading)}
        </span>
        {isPending ? (
          <span className="inline-flex items-center gap-1 text-[11px] text-muted-foreground">
            <Icon
              aria-hidden="true"
              className="animate-spin motion-reduce:animate-none"
              icon={Loading03Icon}
              size={11}
            />
          </span>
        ) : null}
      </div>

      {showSlider ? (
        <div className="px-1.5 pt-0.5 pb-1.5">
          <ThinkingEffortSlider
            activeEffort={activeEffort}
            allowed={allowed}
            disabled={optionsDisabled}
            onChooseEffort={chooseEffort}
            previewEffort={focusedEffort}
          />
        </div>
      ) : null}

      <div className="space-y-0.5">
        {allowed.map((effort, index) => (
          <ThinkingEffortOptionRow
            buttonRef={(node) => {
              itemRefs.current[index] = node;
            }}
            effort={effort}
            isDefault={effort === defaultEffort}
            key={effort}
            onChoose={() => chooseEffort(effort)}
            onFocus={() => setFocusedEffort(effort)}
            optionsDisabled={optionsDisabled}
            selected={effort === activeEffort}
            shortcutIndex={index < 4 && !coarsePointer ? index + 1 : undefined}
          />
        ))}
      </div>

      {workspaceGrantInvalid ? (
        <p
          className="mt-1 rounded-lg border border-(--app-status-danger-border) bg-(--app-status-danger-surface) px-2.5 py-1.5 text-[11px] leading-snug text-(--app-status-danger-text)"
          role="status"
        >
          {t(m.thinkingWorkspaceGrantInvalidHint)}
        </p>
      ) : null}

      {busy && !workspaceGrantInvalid ? (
        <p
          className="px-2.5 pt-1.5 pb-1 text-[11px] leading-snug text-muted-foreground"
          role="status"
        >
          {t(m.thinkingBusyHint)}
        </p>
      ) : null}

      {errorMessage ? (
        <p
          className="mt-1 rounded-lg border border-(--app-status-danger-border) bg-(--app-status-danger-surface) px-2.5 py-1.5 text-[11px] leading-snug text-(--app-status-danger-text)"
          role="alert"
        >
          {errorMessage}
        </p>
      ) : null}

      <hr className="my-1 border-0 border-t border-border/80" />

      {onOpenContextUsage ? (
        <button
          className="flex w-full cursor-pointer items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-[12px] text-muted-foreground transition-colors duration-100 hover:bg-accent hover:text-foreground focus-visible:bg-accent focus-visible:text-foreground focus-visible:outline-none motion-reduce:transition-none"
          data-testid="thinking-effort-open-context-usage"
          onClick={onOpenContextUsage}
          onFocus={() => setFocusedEffort(null)}
          ref={(node) => {
            itemRefs.current[allowed.length] = node;
          }}
          role="menuitem"
          tabIndex={-1}
          type="button"
        >
          <Icon
            aria-hidden="true"
            className="shrink-0"
            icon={Activity01Icon}
            size={13}
          />
          <span className="truncate">
            {t(composerArbiterMessages.modelPopoverContextUsage)}
          </span>
        </button>
      ) : null}

      <button
        className="flex w-full cursor-pointer items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-[12px] text-muted-foreground transition-colors duration-100 hover:bg-accent hover:text-foreground focus-visible:bg-accent focus-visible:text-foreground focus-visible:outline-none motion-reduce:transition-none"
        data-testid="thinking-effort-open-settings"
        onClick={onOpenFullSettings}
        onFocus={() => setFocusedEffort(null)}
        ref={(node) => {
          itemRefs.current[allowed.length + (onOpenContextUsage ? 1 : 0)] =
            node;
        }}
        role="menuitem"
        tabIndex={optionsDisabled ? 0 : -1}
        type="button"
      >
        <Icon
          aria-hidden="true"
          className="shrink-0"
          icon={Settings02Icon}
          size={13}
        />
        <span className="truncate">{t(m.thinkingOpenFullSettings)}</span>
      </button>
    </div>
  );

  if (typeof document === "undefined") return content;
  return createPortal(content, document.body);
}

function ThinkingEffortOptionRow({
  buttonRef,
  effort,
  isDefault,
  onChoose,
  onFocus,
  optionsDisabled,
  selected,
  shortcutIndex,
}: {
  readonly buttonRef: (node: HTMLButtonElement | null) => void;
  readonly effort: TeamHubAgentReasoningEffort;
  readonly isDefault: boolean;
  readonly onChoose: () => void;
  readonly onFocus: () => void;
  readonly optionsDisabled: boolean;
  readonly selected: boolean;
  readonly shortcutIndex: number | undefined;
}) {
  const t = useT();
  const label = reasoningEffortShortLabel(effort, t);
  return (
    <button
      aria-checked={selected}
      className={cn(
        "flex w-full cursor-pointer items-center justify-between gap-2 rounded-lg px-2.5 py-1.5 text-left text-[13px] transition-colors duration-100 focus-visible:bg-accent focus-visible:outline-none motion-reduce:transition-none",
        selected
          ? "bg-accent/70 font-medium text-foreground"
          : "text-foreground/90 hover:bg-accent",
        optionsDisabled && "cursor-not-allowed opacity-55",
      )}
      data-effort-option={effort}
      data-voice-risk="never"
      disabled={optionsDisabled}
      onClick={onChoose}
      onFocus={onFocus}
      ref={buttonRef}
      role="menuitemradio"
      tabIndex={selected && !optionsDisabled ? 0 : -1}
      type="button"
    >
      <span className="flex min-w-0 items-center gap-1.5">
        <span className="truncate">{label}</span>
        {isDefault ? (
          <span className="shrink-0 rounded-md bg-muted px-1.5 py-0.5 text-[10px] font-medium leading-none text-muted-foreground">
            {t(m.thinkingDefaultBadge)}
          </span>
        ) : null}
      </span>
      <span className="inline-flex shrink-0 items-center gap-1.5">
        {shortcutIndex !== undefined ? (
          <kbd
            aria-hidden="true"
            className="pointer-events-none inline-flex size-4 shrink-0 items-center justify-center rounded border border-border bg-muted/60 font-mono text-[10px] font-medium leading-none text-muted-foreground tabular-nums"
            data-effort-shortcut={shortcutIndex}
          >
            {shortcutIndex}
          </kbd>
        ) : null}
        <span className="inline-flex size-4 shrink-0 items-center justify-center">
          {selected ? (
            <Icon
              aria-hidden="true"
              className="text-foreground"
              icon={Tick02Icon}
              size={13}
            />
          ) : null}
        </span>
      </span>
    </button>
  );
}

interface UpdateEffortInput {
  readonly computerId: string;
  readonly expectedRevision: number;
  readonly model: string;
  readonly nextEffort: TeamHubAgentReasoningEffort;
  readonly runtimeType: TeamHubLocalRuntimeType;
  readonly workspaceGrantId: string;
}

function useThinkingEffortMutation({
  actorId,
  client,
  roomId,
  tenantId,
}: {
  readonly actorId: string;
  readonly client: TeamHubClient;
  readonly roomId?: string;
  readonly tenantId: string;
}) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (input: UpdateEffortInput) =>
      teamHubData(
        client.api.PATCH("/v0/tenants/{tenantId}/agents/{agentId}", {
          params: { path: { agentId: actorId, tenantId } },
          body: {
            expected_configuration_revision: input.expectedRevision,
            runtime: agentRuntimeUpdate({
              computerId: input.computerId,
              model: input.model,
              reasoningEffort: input.nextEffort,
              runtimeType: input.runtimeType,
              workspaceGrantId: input.workspaceGrantId,
            }),
            ...(roomId ? { source_room_id: roomId } : {}),
          },
        }),
      ),
    onSuccess: (updated) => {
      queryClient.setQueryData(
        tenantAgentsQueryKey(tenantId),
        (current: { items: TeamHubTenantAgent[] } | undefined) =>
          current
            ? {
                ...current,
                items: current.items.map((item) =>
                  item.actor.id === updated.actor.id
                    ? { ...item, ...updated }
                    : item,
                ),
              }
            : current,
      );
      void Promise.all([
        queryClient.invalidateQueries({
          queryKey: tenantAgentsQueryKey(tenantId),
        }),
        queryClient.invalidateQueries({
          queryKey: tenantAgentAvailabilityQueryKey(tenantId),
        }),
        queryClient.invalidateQueries({
          queryKey: anotherMeQueryKey(tenantId),
        }),
        queryClient.invalidateQueries({
          queryKey: tenantLocalModelsQueryKey(tenantId),
        }),
      ]);
      if (roomId) {
        void teamHubDone(
          client.api.POST("/v0/rooms/{roomId}/presence", {
            params: { path: { roomId } },
          }),
        ).catch(() => {});
      }
    },
  });
}

function usePopoverDismiss({
  containerRef,
  isOpen,
  menuRef,
  onClose,
  triggerRef,
}: {
  readonly containerRef: RefObject<HTMLDivElement | null>;
  readonly isOpen: boolean;
  readonly menuRef: RefObject<HTMLDivElement | null>;
  readonly onClose: () => void;
  readonly triggerRef: RefObject<HTMLButtonElement | null>;
}) {
  useLayoutEffect(() => {
    if (!isOpen) return;
    const handlePointerDown = (event: PointerEvent) => {
      const target = event.target as Node | null;
      if (
        (containerRef.current && containerRef.current.contains(target)) ||
        (menuRef.current && menuRef.current.contains(target))
      ) {
        return;
      }
      onClose();
    };
    const handleKeyDown = (event: globalThis.KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        const shouldRestoreTrigger = isFocusInsideNodes([
          containerRef.current,
          menuRef.current,
        ]);
        onClose();
        if (shouldRestoreTrigger) {
          triggerRef.current?.focus({ preventScroll: true });
        }
      }
    };
    document.addEventListener("pointerdown", handlePointerDown);
    document.addEventListener("keydown", handleKeyDown);
    return () => {
      document.removeEventListener("pointerdown", handlePointerDown);
      document.removeEventListener("keydown", handleKeyDown);
    };
  }, [containerRef, isOpen, menuRef, onClose, triggerRef]);
}

/**
 * Compact one-click reasoning effort pill and portal-positioned popover placed
 * next to `DirectAgentModelSwitch`. Preserves the agent's original configured
 * model and bound workspace grant verbatim, and owns an independent mutation so
 * opening the full runtime dialog can never drop an in-flight failure rollback.
 */
export function ThinkingEffortPopover({
  busy = false,
  client,
  externalPending = false,
  modelSwitchLockScopeKey,
  onOpenFullSettings,
  onPendingChange,
  onUpdated,
  registration,
  roomId,
  tenantId,
  updateInFlightRef,
  variant = "standalone",
}: ThinkingEffortPopoverProps) {
  const t = useT();
  const menuId = useId();
  const containerRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const requestSeqRef = useRef(0);

  const actorId = registration.actor.id;
  const serverRevision = registration.configuration_revision;
  const revisionKey = `${actorId}:${serverRevision}`;
  const latestRevisionKeyRef = useRef(revisionKey);
  useLayoutEffect(() => {
    latestRevisionKeyRef.current = revisionKey;
  }, [revisionKey]);

  const [open, setOpen] = useState(false);
  const [coords, setCoords] = useState<PopoverCoords | null>(null);
  const [pendingOverride, setPendingOverride] =
    useState<PendingOverrideState | null>(null);
  const [errorState, setErrorState] = useState<ErrorState | null>(null);

  const placement = registration.runtime?.placement;
  const computerId =
    placement?.type === "local" ? placement.computer_id : undefined;

  const computers = useQuery({
    ...localComputersQueryOptions(client, tenantId),
    enabled: Boolean(computerId),
  });

  const resolved = useMemo<ResolvedEffortModel | null>(
    () => resolveEffortModel(registration, computers.data?.items),
    [computers.data?.items, registration],
  );
  const available = resolved !== null;
  const [prevAvailable, setPrevAvailable] = useState(available);
  if (available !== prevAvailable) {
    setPrevAvailable(available);
    if (!available && open) {
      setOpen(false);
      setCoords(null);
    }
  }
  const isOpen = open && available;

  const updateEffort = useThinkingEffortMutation({
    actorId,
    client,
    roomId,
    tenantId,
  });

  const showSlider = Boolean(
    resolved &&
    resolved.allowed.length >= THINKING_EFFORT_SLIDER_MIN_STOPS &&
    resolved.allowed.length <= THINKING_EFFORT_SLIDER_MAX_STOPS,
  );

  // Sync portal coordinates on open, window resize, and ancestor scroll.
  useLayoutEffect(() => {
    if (!isOpen || !triggerRef.current) return;
    const syncCoords = () => {
      if (!triggerRef.current) return;
      setCoords(
        computePopoverCoords(
          triggerRef.current.getBoundingClientRect(),
          showSlider,
        ),
      );
    };
    syncCoords();
    window.addEventListener("resize", syncCoords);
    window.addEventListener("scroll", syncCoords, true);
    return () => {
      window.removeEventListener("resize", syncCoords);
      window.removeEventListener("scroll", syncCoords, true);
    };
  }, [isOpen, showSlider]);

  const closePopover = useCallback(() => setOpen(false), []);
  usePopoverDismiss({
    containerRef,
    isOpen,
    menuRef,
    onClose: closePopover,
    triggerRef,
  });

  const getScopeSwitchInFlight = useCallback(
    () =>
      modelSwitchLockScopeKey
        ? isModelSwitchInFlight(modelSwitchLockScopeKey)
        : false,
    [modelSwitchLockScopeKey],
  );
  const scopeSwitchInFlight = useSyncExternalStore(
    subscribeModelRecoveryTurnStore,
    getScopeSwitchInFlight,
    getScopeSwitchInFlight,
  );

  if (!resolved) return null;

  const isPending =
    updateEffort.isPending || externalPending || scopeSwitchInFlight;
  const optimisticEffort =
    pendingOverride?.revisionKey === revisionKey
      ? pendingOverride.effort
      : null;
  const errorMessage =
    errorState?.revisionKey === revisionKey ? errorState.message : null;
  const activeEffort = optimisticEffort ?? resolved.currentEffort;
  const activeEffortLabel = reasoningEffortShortLabel(activeEffort, t);
  const triggerAriaLabel = t(m.thinkingQuickTriggerAria, {
    effort: activeEffortLabel,
  });
  const triggerTooltip = t(m.thinkingQuickTriggerTooltip, {
    effort: activeEffortLabel,
  });
  const workspaceGrantInvalid = resolved.workspaceGrantId === null;
  const isCapsuleSegment = variant === "capsule-segment";

  async function handleChooseEffort(nextEffort: TeamHubAgentReasoningEffort) {
    if (
      !resolved ||
      !resolved.workspaceGrantId ||
      busy ||
      isPending ||
      updateInFlightRef.current
    ) {
      return;
    }
    setErrorState(null);
    if (nextEffort === activeEffort) {
      const shouldRestoreTrigger = isFocusInsideNodes([
        containerRef.current,
        menuRef.current,
      ]);
      setOpen(false);
      if (shouldRestoreTrigger) {
        triggerRef.current?.focus({ preventScroll: true });
      }
      return;
    }

    const previousConfirmedEffort = activeEffort;
    const previousConfirmedRevision =
      pendingOverride?.revisionKey === revisionKey &&
      typeof pendingOverride.confirmedRevision === "number"
        ? pendingOverride.confirmedRevision
        : serverRevision;
    const lockScopeKey = modelSwitchLockScopeKey;
    const lockToken = lockScopeKey
      ? tryAcquireModelSwitchLock(lockScopeKey)
      : null;
    if (lockScopeKey && !lockToken) return;

    const seq = requestSeqRef.current + 1;
    requestSeqRef.current = seq;
    const capturedRevisionKey = revisionKey;

    updateInFlightRef.current = true;
    onPendingChange?.(true);
    setPendingOverride({
      confirmedRevision: previousConfirmedRevision,
      effort: nextEffort,
      revisionKey: capturedRevisionKey,
      seq,
    });
    const shouldRestoreTrigger = isFocusInsideNodes([
      containerRef.current,
      menuRef.current,
    ]);
    setOpen(false);
    if (shouldRestoreTrigger) {
      triggerRef.current?.focus({ preventScroll: true });
    }

    try {
      const updated = await updateEffort.mutateAsync({
        computerId: resolved.computerId,
        expectedRevision: previousConfirmedRevision,
        model: resolved.patchModel,
        nextEffort,
        runtimeType: resolved.runtimeType,
        workspaceGrantId: resolved.workspaceGrantId,
      });

      if (lockScopeKey) bumpModelSwitchEpoch(lockScopeKey);
      rememberConfirmedAgentRuntimeTransition({
        computers: computers.data?.items,
        previousRegistration: registration,
        tenantId,
        updated,
      });
      onUpdated?.(updated);

      if (
        requestSeqRef.current === seq &&
        latestRevisionKeyRef.current === capturedRevisionKey
      ) {
        const confirmedEffort = updated.runtime?.reasoning_effort ?? nextEffort;
        setPendingOverride({
          confirmedRevision: updated.configuration_revision,
          effort: confirmedEffort,
          revisionKey: capturedRevisionKey,
          seq,
        });
        setErrorState(null);
      }
    } catch (err) {
      if (
        requestSeqRef.current === seq &&
        latestRevisionKeyRef.current === capturedRevisionKey
      ) {
        if (previousConfirmedRevision !== serverRevision) {
          setPendingOverride({
            confirmedRevision: previousConfirmedRevision,
            effort: previousConfirmedEffort,
            revisionKey: capturedRevisionKey,
            seq,
          });
        } else {
          setPendingOverride(null);
        }
        const restoredLabel = reasoningEffortLabel(previousConfirmedEffort, t);
        const rawMessage = err instanceof Error ? err.message.trim() : "";
        const message =
          rawMessage ||
          t(m.thinkingUpdateFailedRestored, { effort: restoredLabel });
        setErrorState({ message, revisionKey: capturedRevisionKey });
        // Surface failure non-intrusively via toast and inline popover alert;
        // never auto-reopen the popover or steal focus from the user's current control.
        showToast({ message, tone: "danger" });
      }
    } finally {
      const releasedLock =
        lockScopeKey && lockToken
          ? releaseModelSwitchLock(lockScopeKey, lockToken)
          : true;
      if (requestSeqRef.current === seq) {
        if (releasedLock || !lockScopeKey) {
          updateInFlightRef.current = false;
        }
        onPendingChange?.(false);
      }
    }
  }

  return (
    <div
      className={cn(
        "relative inline-flex shrink-0 items-center",
        isCapsuleSegment && "h-full",
      )}
      data-testid="thinking-effort-switcher"
      ref={containerRef}
    >
      <button
        aria-busy={isPending || undefined}
        aria-controls={isOpen ? menuId : undefined}
        aria-expanded={isOpen}
        aria-haspopup="menu"
        aria-label={triggerAriaLabel}
        className={
          isCapsuleSegment
            ? cn(
                "inline-flex h-full shrink-0 cursor-pointer items-center gap-1 rounded-r-lg py-0 pr-2 pl-1 text-[12px] font-medium leading-none text-app-muted transition-colors duration-150 hover:bg-[var(--composer-action-hover)] hover:text-app-ink focus-visible:outline-2 focus-visible:outline-app-ink motion-reduce:transition-none",
                isOpen && "bg-[var(--composer-action-hover)] text-app-ink",
                (errorMessage || workspaceGrantInvalid) && "text-app-danger",
              )
            : cn(
                "inline-flex h-7 shrink-0 cursor-pointer items-center gap-1 rounded-[9px] bg-[var(--composer-action-surface)] px-2 text-[12px] font-medium leading-none text-app-muted transition-[background-color,color,transform] duration-150 hover:bg-[var(--composer-action-hover)] hover:text-app-ink focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-app-ink active:scale-[0.97] motion-reduce:transition-none",
                isOpen && "bg-[var(--composer-action-hover)] text-app-ink",
                (errorMessage || workspaceGrantInvalid) && "text-app-danger",
              )
        }
        data-effort={activeEffort}
        data-testid="thinking-effort-trigger"
        onClick={() => {
          setOpen((current) => !current);
        }}
        ref={triggerRef}
        title={triggerTooltip}
        type="button"
      >
        {isCapsuleSegment ? (
          <>
            <span className="whitespace-nowrap text-[12px] font-medium">
              {activeEffortLabel}
            </span>
            <Icon
              aria-hidden="true"
              className={cn(
                "shrink-0 text-app-muted/80",
                isPending && "animate-spin motion-reduce:animate-none",
              )}
              icon={isPending ? Loading03Icon : ArrowDown01Icon}
              size={12}
            />
          </>
        ) : (
          <>
            <Icon
              aria-hidden="true"
              className={cn(
                "shrink-0 opacity-80",
                isPending && "animate-spin motion-reduce:animate-none",
              )}
              icon={isPending ? Loading03Icon : AiBrain01Icon}
              size={13}
            />
            <span className="whitespace-nowrap">{activeEffortLabel}</span>
          </>
        )}
      </button>

      {isOpen && coords ? (
        <ThinkingEffortMenu
          activeEffort={activeEffort}
          allowed={resolved.allowed}
          busy={busy}
          coords={coords}
          defaultEffort={resolved.defaultEffort}
          errorMessage={errorMessage}
          isPending={isPending}
          menuId={menuId}
          menuRef={menuRef}
          onChooseEffort={(effort) => {
            void handleChooseEffort(effort);
          }}
          onOpenContextUsage={
            roomId
              ? () => {
                  setOpen(false);
                  if (typeof window !== "undefined") {
                    window.dispatchEvent(
                      new CustomEvent(OPEN_COMPOSER_CONTEXT_GAUGE_EVENT, {
                        detail: { roomId },
                      }),
                    );
                  }
                }
              : undefined
          }
          onOpenFullSettings={() => {
            setOpen(false);
            onOpenFullSettings();
          }}
          triggerRef={triggerRef}
          workspaceGrantInvalid={workspaceGrantInvalid}
        />
      ) : null}
    </div>
  );
}
