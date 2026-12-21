import {
  AiBrain01Icon,
  Loading03Icon,
  Settings02Icon,
  Tick02Icon,
} from "@hugeicons/core-free-icons";
import { findRuntimeModelMatch } from "@linger/service-kit/local-pi-model";
import { useQuery } from "@tanstack/react-query";
import {
  type KeyboardEvent,
  type RefObject,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";

import { Icon } from "@/components/ui/icon";
import { localComputersQueryOptions } from "@/features/local-computer/local-computer-queries";
import type { TeamHubClient } from "@/features/teamhub/teamhub-client";
import type {
  TeamHubAgentReasoningEffort,
  TeamHubLocalRuntimeType,
  TeamHubTenantAgent,
} from "@/features/teamhub/teamhub-types";
import { useT } from "@/i18n/use-translation";
import { cn } from "@/lib/cn";

import {
  agentRuntimeUpdate,
  findWritableGrant,
} from "../../members/agent-move-target";
import type { AgentRuntimeUpdateInput } from "../../members/edit-agent-runtime-dialog";
import { reasoningEffortLabel } from "../../members/use-agent-model-selection";
import { chatUxMessages as m } from "./chat-ux-lingerx.messages";

export interface ThinkingEffortPopoverProps {
  readonly busy?: boolean;
  readonly client: TeamHubClient;
  readonly isPending: boolean;
  readonly onOpenFullSettings: () => void;
  readonly onSelectRuntime: (
    input: AgentRuntimeUpdateInput,
    callbacks: {
      readonly onError: (message: string) => void;
      readonly onSuccess: () => void;
    },
  ) => void;
  readonly registration: TeamHubTenantAgent;
  readonly tenantId: string;
}

interface ResolvedEffortModel {
  readonly allowed: readonly TeamHubAgentReasoningEffort[];
  readonly computerId: string;
  readonly currentEffort: TeamHubAgentReasoningEffort;
  readonly defaultEffort: TeamHubAgentReasoningEffort | undefined;
  readonly modelId: string;
  readonly runtimeType: TeamHubLocalRuntimeType;
  readonly workspaceGrantId: string;
}

interface ThinkingEffortMenuProps {
  readonly activeEffort: TeamHubAgentReasoningEffort;
  readonly alignRight: boolean;
  readonly allowed: readonly TeamHubAgentReasoningEffort[];
  readonly busy: boolean;
  readonly defaultEffort: TeamHubAgentReasoningEffort | undefined;
  readonly errorMessage: string | null;
  readonly isPending: boolean;
  readonly menuId: string;
  readonly menuRef: RefObject<HTMLDivElement | null>;
  readonly onChooseEffort: (effort: TeamHubAgentReasoningEffort) => void;
  readonly onOpenFullSettings: () => void;
}

function ThinkingEffortMenu({
  activeEffort,
  alignRight,
  allowed,
  busy,
  defaultEffort,
  errorMessage,
  isPending,
  menuId,
  menuRef,
  onChooseEffort,
  onOpenFullSettings,
}: ThinkingEffortMenuProps) {
  const t = useT();
  const itemRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const foundIndex = allowed.indexOf(activeEffort);
  const initialFocusIndex = foundIndex >= 0 ? foundIndex : 0;
  const initialFocusIndexRef = useRef(initialFocusIndex);

  // Focus the initially selected effort option once when the popover opens.
  useEffect(() => {
    itemRefs.current[initialFocusIndexRef.current]?.focus();
  }, []);

  function handleMenuKeyDown(event: KeyboardEvent<HTMLDivElement>) {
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
    focusable[nextIndex]?.focus();
  }

  return (
    <div
      aria-label={t(m.thinkingPopoverHeading)}
      className={cn(
        "app-floating-enter absolute bottom-[calc(100%+6px)] z-40 min-w-[11.5rem] max-w-[min(15rem,calc(100vw-2rem))] rounded-xl border border-border bg-popover p-1 text-foreground shadow-lg",
        alignRight ? "right-0" : "left-0",
      )}
      data-testid="thinking-effort-popover"
      id={menuId}
      onKeyDown={handleMenuKeyDown}
      ref={menuRef}
      role="menu"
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

      <div className="space-y-0.5">
        {allowed.map((effort, index) => {
          const selected = effort === activeEffort;
          const isDefault = effort === defaultEffort;
          const label = reasoningEffortLabel(effort, t);
          return (
            <button
              aria-checked={selected}
              className={cn(
                "flex w-full cursor-pointer items-center justify-between gap-2 rounded-lg px-2.5 py-1.5 text-left text-[13px] transition-colors duration-100 focus-visible:bg-accent focus-visible:outline-none motion-reduce:transition-none",
                selected
                  ? "bg-accent/70 font-medium text-foreground"
                  : "text-foreground/90 hover:bg-accent",
                (busy || isPending) && "cursor-not-allowed opacity-55",
              )}
              data-effort-option={effort}
              disabled={busy || isPending}
              key={effort}
              onClick={() => onChooseEffort(effort)}
              ref={(node) => {
                itemRefs.current[index] = node;
              }}
              role="menuitemradio"
              tabIndex={selected ? 0 : -1}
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
            </button>
          );
        })}
      </div>

      {busy ? (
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

      <button
        className="flex w-full cursor-pointer items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-[12px] text-muted-foreground transition-colors duration-100 hover:bg-accent hover:text-foreground focus-visible:bg-accent focus-visible:text-foreground focus-visible:outline-none motion-reduce:transition-none"
        data-testid="thinking-effort-open-settings"
        onClick={onOpenFullSettings}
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
          icon={Settings02Icon}
          size={13}
        />
        <span className="truncate">{t(m.thinkingOpenFullSettings)}</span>
      </button>
    </div>
  );
}

/**
 * Compact one-click reasoning effort pill and upward popover placed next to
 * `DirectAgentModelSwitch`. Renders only when the current model on a ready
 * local runtime advertises at least two valid `allowed_reasoning_effort` values,
 * preventing invalid enum submissions.
 */
export function ThinkingEffortPopover({
  busy = false,
  client,
  isPending,
  onOpenFullSettings,
  onSelectRuntime,
  registration,
  tenantId,
}: ThinkingEffortPopoverProps) {
  const t = useT();
  const menuId = useId();
  const containerRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);

  const actorId = registration.actor.id;
  const [open, setOpen] = useState(false);
  const [alignRight, setAlignRight] = useState(false);
  const [pendingOverride, setPendingOverride] = useState<{
    readonly actorId: string;
    readonly effort: TeamHubAgentReasoningEffort;
  } | null>(null);
  const [errorState, setErrorState] = useState<{
    readonly actorId: string;
    readonly message: string;
  } | null>(null);

  const placement = registration.runtime?.placement;
  const computerId =
    placement?.type === "local" ? placement.computer_id : undefined;
  const runtimeType =
    placement?.type === "local" ? placement.runtime_type : undefined;

  const computers = useQuery({
    ...localComputersQueryOptions(client, tenantId),
    enabled: Boolean(computerId),
  });

  const resolved = useMemo<ResolvedEffortModel | null>(() => {
    if (!computerId || !runtimeType || !registration.runtime?.model) {
      return null;
    }
    const items = Array.isArray(computers.data?.items)
      ? computers.data.items
      : [];
    const computer = items.find((item) => item.computer_id === computerId);
    if (!computer || computer.upgrade_required) return null;

    const grants = Array.isArray(computer.workspace_grants)
      ? computer.workspace_grants
      : [];
    const grant =
      grants.find(
        (item) =>
          item.grant_id === placement?.workspace_grant_id &&
          item.mode === "workspace-write",
      ) ?? findWritableGrant(computer);
    if (!grant) return null;

    const runtimes = Array.isArray(computer.runtimes) ? computer.runtimes : [];
    const runtime = runtimes.find((item) => item.type === runtimeType);
    if (runtime?.status !== "ready" || !Array.isArray(runtime.models)) {
      return null;
    }
    const selectedModel = findRuntimeModelMatch(
      runtime.models,
      runtimeType,
      registration.runtime.model,
    );
    if (!selectedModel) return null;

    const rawAllowed = Array.isArray(selectedModel.allowed_reasoning_effort)
      ? selectedModel.allowed_reasoning_effort
      : [];
    const seenAllowed = new Set<TeamHubAgentReasoningEffort>();
    const allowed: TeamHubAgentReasoningEffort[] = [];
    for (const entry of rawAllowed) {
      if (
        typeof entry === "string" &&
        entry.trim() &&
        !seenAllowed.has(entry)
      ) {
        seenAllowed.add(entry);
        allowed.push(entry);
      }
    }
    if (allowed.length < 2) return null;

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
      modelId: selectedModel.id,
      runtimeType,
      workspaceGrantId: grant.grant_id,
    };
  }, [
    computerId,
    computers.data?.items,
    placement?.workspace_grant_id,
    registration.runtime?.model,
    registration.runtime?.reasoning_effort,
    runtimeType,
  ]);

  // Close on outside click or Escape key.
  useEffect(() => {
    if (!open) return;
    const handlePointerDown = (event: PointerEvent) => {
      if (
        containerRef.current &&
        !containerRef.current.contains(event.target as Node)
      ) {
        setOpen(false);
      }
    };
    const handleKeyDown = (event: globalThis.KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        setOpen(false);
        triggerRef.current?.focus();
      }
    };
    document.addEventListener("pointerdown", handlePointerDown);
    document.addEventListener("keydown", handleKeyDown);
    return () => {
      document.removeEventListener("pointerdown", handlePointerDown);
      document.removeEventListener("keydown", handleKeyDown);
    };
  }, [open]);

  // Flip horizontal alignment when left-aligned menu would exceed viewport edge.
  useLayoutEffect(() => {
    if (!open) return;
    const menu = menuRef.current;
    const trigger = triggerRef.current;
    if (!menu || !trigger || typeof window === "undefined") return;
    const triggerRect = trigger.getBoundingClientRect();
    const menuWidth = menu.offsetWidth || 200;
    const wouldOverflowRight =
      triggerRect.left + menuWidth > window.innerWidth - 12;
    const hasSpaceLeft = triggerRect.right - menuWidth >= 12;
    setAlignRight(wouldOverflowRight && hasSpaceLeft);
  }, [open]);

  if (!resolved) return null;

  const optimisticEffort =
    pendingOverride?.actorId === actorId ? pendingOverride.effort : null;
  const errorMessage =
    errorState?.actorId === actorId ? errorState.message : null;
  const activeEffort = optimisticEffort ?? resolved.currentEffort;
  const activeEffortLabel = reasoningEffortLabel(activeEffort, t);
  const triggerAriaLabel = t(m.thinkingQuickTriggerAria, {
    effort: activeEffortLabel,
  });
  const triggerTooltip = t(m.thinkingQuickTriggerTooltip, {
    effort: activeEffortLabel,
  });

  function handleChooseEffort(nextEffort: TeamHubAgentReasoningEffort) {
    if (!resolved || busy || isPending) return;
    setErrorState(null);
    if (nextEffort === resolved.currentEffort) {
      setOpen(false);
      triggerRef.current?.focus();
      return;
    }
    setPendingOverride({ actorId, effort: nextEffort });
    setOpen(false);
    onSelectRuntime(
      {
        runtime: agentRuntimeUpdate({
          computerId: resolved.computerId,
          model: resolved.modelId,
          reasoningEffort: nextEffort,
          runtimeType: resolved.runtimeType,
          workspaceGrantId: resolved.workspaceGrantId,
        }),
      },
      {
        onSuccess: () => {
          setPendingOverride(null);
          setErrorState(null);
        },
        onError: (message) => {
          setPendingOverride(null);
          setErrorState({
            actorId,
            message: message.trim() || t(m.thinkingSaveFailed),
          });
          setOpen(true);
        },
      },
    );
  }

  return (
    <div
      className="relative inline-flex shrink-0 items-center"
      data-testid="thinking-effort-switcher"
      ref={containerRef}
    >
      <button
        aria-busy={isPending || undefined}
        aria-controls={open ? menuId : undefined}
        aria-expanded={open}
        aria-haspopup="menu"
        aria-label={triggerAriaLabel}
        className={cn(
          "inline-flex h-7 shrink-0 cursor-pointer items-center gap-1 rounded-[9px] bg-[var(--composer-action-surface)] px-2 text-[12px] font-medium leading-none text-app-muted transition-[background-color,color,transform] duration-150 hover:bg-[var(--composer-action-hover)] hover:text-app-ink focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-app-ink active:scale-[0.97] motion-reduce:transition-none",
          open && "bg-[var(--composer-action-hover)] text-app-ink",
          errorMessage && "text-app-danger",
        )}
        data-effort={activeEffort}
        data-testid="thinking-effort-trigger"
        onClick={() => {
          setErrorState(null);
          setOpen((current) => !current);
        }}
        ref={triggerRef}
        title={triggerTooltip}
        type="button"
      >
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
      </button>

      {open ? (
        <ThinkingEffortMenu
          activeEffort={activeEffort}
          alignRight={alignRight}
          allowed={resolved.allowed}
          busy={busy}
          defaultEffort={resolved.defaultEffort}
          errorMessage={errorMessage}
          isPending={isPending}
          menuId={menuId}
          menuRef={menuRef}
          onChooseEffort={handleChooseEffort}
          onOpenFullSettings={() => {
            setOpen(false);
            onOpenFullSettings();
          }}
        />
      ) : null}
    </div>
  );
}
