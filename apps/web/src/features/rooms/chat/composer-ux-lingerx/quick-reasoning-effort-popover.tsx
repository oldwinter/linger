import { AiBrain02Icon, Tick02Icon } from "@hugeicons/core-free-icons";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  type KeyboardEvent,
  type MutableRefObject,
  type RefObject,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { createPortal } from "react-dom";

import { Icon } from "@/components/ui/icon";
import { Spinner } from "@/components/ui/spinner";
import { showToast } from "@/components/ui/toast-store";
import { localComputersQueryOptions } from "@/features/local-computer/local-computer-queries";
import { tenantLocalModelsQueryKey } from "@/features/local-models/local-models-queries";
import { teamHubData, teamHubDone } from "@/features/teamhub/teamhub-api";
import type { TeamHubClient } from "@/features/teamhub/teamhub-client";
import type {
  TeamHubAgentReasoningEffort,
  TeamHubTenantAgent,
} from "@/features/teamhub/teamhub-types";
import type { Translate } from "@/i18n/language";
import { useT } from "@/i18n/use-translation";

import { useInterfaceMode } from "../../interface-mode/workspace-context";
import { agentRuntimeUpdate } from "../../members/agent-move-target";
import {
  anotherMeQueryKey,
  tenantAgentAvailabilityQueryKey,
  tenantAgentsQueryKey,
} from "../../room-queries";
import { composerUxMessages } from "./composer-ux.messages";
import "@/app/room-chat-surface.css";
import {
  computePopoverCoords,
  formatEffortDescription,
  formatQuickEffortLabel,
  type PopoverCoords,
  type ResolvedQuickReasoningCapabilities,
  resolveQuickReasoningCapabilities,
} from "./quick-reasoning-effort-model";

export interface QuickReasoningEffortPopoverProps {
  readonly busy?: boolean;
  readonly client: TeamHubClient;
  readonly registration: TeamHubTenantAgent;
  readonly roomId?: string;
  readonly tenantId: string;
  readonly updateInFlightRef: MutableRefObject<boolean>;
}

interface OptimisticEffortState {
  readonly effort: TeamHubAgentReasoningEffort;
  readonly generation: number;
  readonly nextExpectedRevision?: number;
  readonly revisionKey: string;
}

interface InlineErrorState {
  readonly message: string;
  readonly revisionKey: string;
}

interface QuickReasoningEffortMenuProps {
  readonly activeIndex: number;
  readonly allowed: readonly TeamHubAgentReasoningEffort[];
  readonly busy: boolean;
  readonly coords: PopoverCoords;
  readonly defaultEffort?: TeamHubAgentReasoningEffort;
  readonly displayedEffort: TeamHubAgentReasoningEffort;
  readonly inlineError: string | null;
  readonly listId: string;
  readonly onHoverIndex: (index: number) => void;
  readonly onKeyDown: (event: KeyboardEvent<HTMLDivElement>) => void;
  readonly onSelect: (effort: TeamHubAgentReasoningEffort) => void;
  readonly optionRefs: MutableRefObject<Array<HTMLButtonElement | null>>;
  readonly popoverRef: RefObject<HTMLDivElement | null>;
  readonly saving: boolean;
  readonly simple: boolean;
  readonly t: Translate;
}

function QuickReasoningEffortMenu({
  activeIndex,
  allowed,
  busy,
  coords,
  defaultEffort,
  displayedEffort,
  inlineError,
  listId,
  onHoverIndex,
  onKeyDown,
  onSelect,
  optionRefs,
  popoverRef,
  saving,
  simple,
  t,
}: QuickReasoningEffortMenuProps) {
  return createPortal(
    <div
      className="composer-ux-popover"
      data-composer-ux-popover="open"
      data-testid="quick-reasoning-effort-popover"
      ref={popoverRef}
      style={{
        ...(coords.bottom !== undefined
          ? { bottom: coords.bottom }
          : { top: coords.top }),
        left: coords.left,
      }}
    >
      <div className="composer-ux-popover-header">
        <span>{t(composerUxMessages.thinkingTitle)}</span>
        {saving ? <span>{t(composerUxMessages.thinkingSaving)}</span> : null}
      </div>

      <div
        aria-label={t(composerUxMessages.thinkingListAria)}
        className="composer-ux-popover-list"
        id={listId}
        onKeyDown={onKeyDown}
        role="listbox"
        tabIndex={-1}
      >
        {allowed.map((effort, index) => {
          const selected = effort === displayedEffort;
          const active = index === activeIndex;
          const label = formatQuickEffortLabel(effort, { simple, t });
          const description = formatEffortDescription(effort, t);
          const isDefault = defaultEffort === effort;
          return (
            <button
              aria-selected={selected}
              className="composer-ux-popover-option"
              data-active={active ? "true" : undefined}
              data-effort-option={effort}
              data-testid={`quick-reasoning-option-${effort}`}
              disabled={busy || saving}
              key={effort}
              onClick={() => onSelect(effort)}
              onMouseEnter={() => onHoverIndex(index)}
              ref={(node) => {
                optionRefs.current[index] = node;
              }}
              role="option"
              tabIndex={active ? 0 : -1}
              type="button"
            >
              <span className="composer-ux-popover-option-copy">
                <span className="composer-ux-popover-option-title">
                  <span>{label}</span>
                  {isDefault ? (
                    <span className="composer-ux-popover-badge">
                      {t(composerUxMessages.thinkingDefaultBadge)}
                    </span>
                  ) : null}
                </span>
                {description ? (
                  <span className="composer-ux-popover-option-desc">
                    {description}
                  </span>
                ) : null}
              </span>
              {selected ? (
                <Icon
                  aria-hidden="true"
                  className="composer-ux-popover-check"
                  icon={Tick02Icon}
                  size={14}
                />
              ) : null}
            </button>
          );
        })}
      </div>

      {busy ? (
        <p
          className="composer-ux-popover-notice"
          data-tone="muted"
          role="status"
        >
          {t(composerUxMessages.thinkingBusyHint)}
        </p>
      ) : null}

      {inlineError ? (
        <p
          className="composer-ux-popover-notice"
          data-tone="danger"
          role="alert"
        >
          {inlineError}
        </p>
      ) : null}

      {!simple ? (
        <div className="composer-ux-popover-footer">
          {t(composerUxMessages.thinkingKeyboardHint)}
        </div>
      ) : null}
    </div>,
    document.body,
  );
}

/**
 * Raycast-styled quick thinking-depth popover mounted beside the composer model
 * switch for Direct Agents whose current model supports multiple effort tiers.
 */
export function QuickReasoningEffortPopover({
  busy = false,
  client,
  registration,
  roomId,
  tenantId,
  updateInFlightRef,
}: QuickReasoningEffortPopoverProps) {
  const t = useT();
  const simple = useInterfaceMode()?.simple ?? false;
  const queryClient = useQueryClient();
  const listId = useId();
  const triggerRef = useRef<HTMLButtonElement>(null);
  const popoverRef = useRef<HTMLDivElement>(null);
  const optionRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const generationRef = useRef(0);

  const [open, setOpen] = useState(false);
  const [activeIndex, setActiveIndex] = useState(0);
  const [coords, setCoords] = useState<PopoverCoords | null>(null);
  const [optimistic, setOptimistic] = useState<OptimisticEffortState | null>(
    null,
  );
  const [inlineError, setInlineError] = useState<InlineErrorState | null>(null);

  const placement = registration.runtime?.placement;
  const computerId =
    placement?.type === "local" ? placement.computer_id : undefined;
  const computers = useQuery({
    ...localComputersQueryOptions(client, tenantId),
    enabled: Boolean(computerId),
  });

  const capabilities = useMemo(
    () =>
      resolveQuickReasoningCapabilities(registration, computers.data?.items),
    [computers.data?.items, registration],
  );

  const actorId = registration.actor.id;
  const serverRevision = registration.configuration_revision;
  const revisionKey = `${actorId}:${serverRevision}`;
  const latestRevisionKeyRef = useRef(revisionKey);
  useLayoutEffect(() => {
    latestRevisionKeyRef.current = revisionKey;
  }, [revisionKey]);

  const effectiveOptimistic =
    optimistic && optimistic.revisionKey === revisionKey
      ? optimistic.effort
      : null;
  const effectiveInlineError =
    inlineError && inlineError.revisionKey === revisionKey
      ? inlineError.message
      : null;

  const displayedEffort =
    effectiveOptimistic ?? capabilities?.currentEffort ?? null;

  const updateEffort = useMutation({
    mutationFn: async (input: {
      readonly capabilities: ResolvedQuickReasoningCapabilities;
      readonly generation: number;
      readonly nextEffort: TeamHubAgentReasoningEffort;
      readonly previousConfirmedEffort: TeamHubAgentReasoningEffort;
      readonly previousConfirmedRevision: number;
      readonly revision: number;
      readonly revisionKey: string;
    }) => {
      const runtimeBody = agentRuntimeUpdate({
        computerId: input.capabilities.computerId,
        model: input.capabilities.modelId,
        reasoningEffort: input.nextEffort,
        runtimeType: input.capabilities.runtimeType,
        workspaceGrantId: input.capabilities.workspaceGrantId,
      });
      return teamHubData(
        client.api.PATCH("/v0/tenants/{tenantId}/agents/{agentId}", {
          params: { path: { agentId: actorId, tenantId } },
          body: {
            expected_configuration_revision: input.revision,
            runtime: runtimeBody,
            ...(roomId ? { source_room_id: roomId } : {}),
          },
        }),
      );
    },
    onError: (_error, variables) => {
      if (
        generationRef.current !== variables.generation ||
        latestRevisionKeyRef.current !== variables.revisionKey
      ) {
        return;
      }
      if (variables.previousConfirmedRevision !== serverRevision) {
        setOptimistic({
          effort: variables.previousConfirmedEffort,
          generation: variables.generation,
          nextExpectedRevision: variables.previousConfirmedRevision,
          revisionKey: variables.revisionKey,
        });
      } else {
        setOptimistic(null);
      }
      const serverLabel = formatQuickEffortLabel(
        variables.previousConfirmedEffort,
        { simple, t },
      );
      const message = t(composerUxMessages.thinkingUpdateFailed, {
        effort: serverLabel,
      });
      setInlineError({ message, revisionKey: variables.revisionKey });
      showToast({ message, tone: "danger" });
    },
    onSettled: () => {
      updateInFlightRef.current = false;
    },
    onSuccess: (updated, variables) => {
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
      if (generationRef.current === variables.generation) {
        const confirmedEffort =
          updated.runtime?.reasoning_effort ?? variables.nextEffort;
        // Keep displaying the server-confirmed effort until the parent passes
        // the updated registration revision so the trigger never flickers back.
        setOptimistic({
          effort: confirmedEffort,
          generation: variables.generation,
          nextExpectedRevision: updated.configuration_revision,
          revisionKey: variables.revisionKey,
        });
        setInlineError(null);
      }
    },
  });

  useLayoutEffect(() => {
    if (!open || !triggerRef.current) return;
    const syncPosition = () => {
      if (!triggerRef.current) return;
      setCoords(
        computePopoverCoords(triggerRef.current.getBoundingClientRect()),
      );
    };
    syncPosition();
    window.addEventListener("resize", syncPosition);
    window.addEventListener("scroll", syncPosition, true);
    return () => {
      window.removeEventListener("resize", syncPosition);
      window.removeEventListener("scroll", syncPosition, true);
    };
  }, [open]);

  useEffect(() => {
    if (!open) return;
    const handlePointerDown = (event: PointerEvent) => {
      const target = event.target as Node | null;
      if (
        (triggerRef.current && triggerRef.current.contains(target)) ||
        (popoverRef.current && popoverRef.current.contains(target))
      ) {
        return;
      }
      setOpen(false);
    };
    const handleKeyDown = (event: globalThis.KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        setOpen(false);
        triggerRef.current?.focus({ preventScroll: true });
      }
    };
    document.addEventListener("pointerdown", handlePointerDown);
    document.addEventListener("keydown", handleKeyDown);
    return () => {
      document.removeEventListener("pointerdown", handlePointerDown);
      document.removeEventListener("keydown", handleKeyDown);
    };
  }, [open]);

  // Move focus cleanly to the active option when opened via click or keyboard.
  useEffect(() => {
    if (!open) return;
    const frameId = window.requestAnimationFrame(() => {
      optionRefs.current[activeIndex]?.focus({ preventScroll: true });
    });
    return () => window.cancelAnimationFrame(frameId);
  }, [activeIndex, open]);

  if (!capabilities || !displayedEffort) {
    return null;
  }

  const allowed = capabilities.allowed;
  const displayedLabel = formatQuickEffortLabel(displayedEffort, { simple, t });
  const saving = updateEffort.isPending;

  function openPopover() {
    const selectedIdx = Math.max(0, allowed.indexOf(displayedEffort!));
    setActiveIndex(selectedIdx);
    setOpen(true);
  }

  function togglePopover() {
    if (open) {
      setOpen(false);
      return;
    }
    openPopover();
  }

  function selectEffort(nextEffort: TeamHubAgentReasoningEffort) {
    if (busy || saving || updateInFlightRef.current) return;
    if (!capabilities || !capabilities.allowed.includes(nextEffort)) return;
    if (nextEffort === displayedEffort) {
      setOpen(false);
      triggerRef.current?.focus({ preventScroll: true });
      return;
    }
    const effectiveExpectedRevision =
      optimistic &&
      optimistic.revisionKey === revisionKey &&
      typeof optimistic.nextExpectedRevision === "number"
        ? optimistic.nextExpectedRevision
        : serverRevision;
    const previousConfirmedEffort =
      displayedEffort ?? capabilities.currentEffort;
    const nextGeneration = generationRef.current + 1;
    generationRef.current = nextGeneration;
    updateInFlightRef.current = true;
    setInlineError(null);
    setOptimistic({
      effort: nextEffort,
      generation: nextGeneration,
      nextExpectedRevision: effectiveExpectedRevision,
      revisionKey,
    });
    setOpen(false);
    triggerRef.current?.focus({ preventScroll: true });
    updateEffort.mutate({
      capabilities,
      generation: nextGeneration,
      nextEffort,
      previousConfirmedEffort,
      previousConfirmedRevision: effectiveExpectedRevision,
      revision: effectiveExpectedRevision,
      revisionKey,
    });
  }

  function handleTriggerKeyDown(event: KeyboardEvent<HTMLButtonElement>) {
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      if (!open) openPopover();
    }
  }

  function handleListKeyDown(event: KeyboardEvent<HTMLDivElement>) {
    if (event.key === "ArrowDown") {
      event.preventDefault();
      setActiveIndex((current) => (current + 1) % allowed.length);
      return;
    }
    if (event.key === "ArrowUp") {
      event.preventDefault();
      setActiveIndex(
        (current) => (current - 1 + allowed.length) % allowed.length,
      );
      return;
    }
    if (event.key === "Home") {
      event.preventDefault();
      setActiveIndex(0);
      return;
    }
    if (event.key === "End") {
      event.preventDefault();
      setActiveIndex(allowed.length - 1);
      return;
    }
    if (event.key === "Enter" || event.key === " ") {
      event.preventDefault();
      const target = allowed[activeIndex];
      if (target) selectEffort(target);
      return;
    }
    if (event.key === "Escape") {
      event.preventDefault();
      setOpen(false);
      triggerRef.current?.focus({ preventScroll: true });
    }
  }

  return (
    <>
      <button
        aria-busy={saving || undefined}
        aria-controls={open ? listId : undefined}
        aria-expanded={open}
        aria-haspopup="listbox"
        aria-label={t(composerUxMessages.thinkingTriggerAria, {
          effort: displayedLabel,
        })}
        className="composer-ux-effort-trigger"
        data-effort={displayedEffort}
        data-saving={saving ? "true" : undefined}
        data-testid="quick-reasoning-effort-trigger"
        data-voice-risk="never"
        onClick={togglePopover}
        onKeyDown={handleTriggerKeyDown}
        ref={triggerRef}
        title={t(composerUxMessages.thinkingTriggerTooltip, {
          effort: displayedLabel,
        })}
        type="button"
      >
        {saving ? (
          <Spinner size={12} />
        ) : (
          <Icon aria-hidden="true" icon={AiBrain02Icon} size={13} />
        )}
        <span className="composer-ux-effort-trigger-label">
          {displayedLabel}
        </span>
      </button>

      {open && coords ? (
        <QuickReasoningEffortMenu
          activeIndex={activeIndex}
          allowed={allowed}
          busy={busy}
          coords={coords}
          defaultEffort={capabilities.defaultEffort}
          displayedEffort={displayedEffort}
          inlineError={effectiveInlineError}
          listId={listId}
          onHoverIndex={setActiveIndex}
          onKeyDown={handleListKeyDown}
          onSelect={selectEffort}
          optionRefs={optionRefs}
          popoverRef={popoverRef}
          saving={saving}
          simple={simple}
          t={t}
        />
      ) : null}
    </>
  );
}
