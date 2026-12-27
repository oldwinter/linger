import {
  ArrowRight01Icon,
  Cancel01Icon,
  Clock01Icon,
  Delete02Icon,
  PlusSignIcon,
  Shield01Icon,
  ShieldCheckIcon,
} from "@hugeicons/core-free-icons";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type FormEvent,
  type RefObject,
} from "react";
import { createPortal } from "react-dom";
import { Link, useInRouterContext } from "react-router";

import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { showToast } from "@/components/ui/toast-store";
import { localComputersQueryOptions } from "@/features/local-computer/local-computer-queries";
import { listHelperKnowledgeSources } from "@/features/local-vaults/api";
import {
  myRulesQueryKey,
  myRulesQueryOptions,
  runMyRulesCommand,
} from "@/features/settings/my-rules-queries";
import { teamHubData } from "@/features/teamhub/teamhub-api";
import { TeamHubError } from "@/features/teamhub/teamhub-error";
import { useTeamHubRuntime } from "@/features/teamhub/teamhub-runtime";
import type {
  TeamHubHelperKnowledgeSource,
  TeamHubTenantAgent,
} from "@/features/teamhub/teamhub-types";
import { useT } from "@/i18n/use-translation";
import { cn } from "@/lib/cn";

import {
  helperKnowledgeSourcesQueryKey,
  invalidateHelperQueries,
} from "../helper-contract";
import { guardrailsLingerxMessages as m } from "./guardrails-lingerx.messages";
import {
  addNeverRedlineToInstructions,
  MAX_NEVER_REDLINE_LENGTH,
  MAX_NEVER_REDLINES,
  MAX_PERMANENT_RULES,
  removeGuardrailFromInstructions,
  summarizeActiveGuardrails,
  truncateDisplayCodePoints,
  type ActivePermanentRuleItem,
} from "./guardrails-model";
import {
  currentSandboxPlacement,
  extractSandboxPassportFromComputers,
  formatSandboxBackendName,
  formatSandboxDegradedReason,
  formatSandboxDeniedCategory,
  formatSandboxNetworkMode,
  formatSandboxScopeLabel,
} from "./sandbox-passport-model";

const POPOVER_FALLBACK_WIDTH = 352;
const POPOVER_MAX_HEIGHT = 520;
const POPOVER_COMFORTABLE_MIN_HEIGHT = 260;
const VIEWPORT_MARGIN = 12;
const ANCHOR_GAP = 6;

interface PopoverCoords {
  readonly left: number;
  readonly top: number;
  readonly maxHeight: number;
  readonly placement: "top" | "bottom";
}

function computePopoverCoords(
  anchor: HTMLElement | null,
  measuredWidth?: number,
  measuredContentHeight?: number,
): PopoverCoords {
  if (typeof window === "undefined") {
    return {
      left: VIEWPORT_MARGIN,
      maxHeight: 416,
      placement: "bottom",
      top: 56,
    };
  }
  const viewportWidth =
    typeof window.innerWidth === "number" && window.innerWidth > 0
      ? window.innerWidth
      : 1280;
  const viewportHeight =
    typeof window.innerHeight === "number" && window.innerHeight > 0
      ? window.innerHeight
      : 800;
  const maxViewportWidth = Math.max(0, viewportWidth - VIEWPORT_MARGIN * 2);
  const width = Math.min(
    measuredWidth && measuredWidth > 0 ? measuredWidth : POPOVER_FALLBACK_WIDTH,
    maxViewportWidth,
  );
  const rect = anchor?.getBoundingClientRect();
  const hasAnchorBox = Boolean(rect && (rect.width > 0 || rect.height > 0));
  const rawLeft = hasAnchorBox
    ? rect!.right - width
    : viewportWidth - width - VIEWPORT_MARGIN;
  const left = Math.max(
    VIEWPORT_MARGIN,
    Math.min(
      Math.round(rawLeft),
      Math.floor(viewportWidth - width - VIEWPORT_MARGIN),
    ),
  );

  const maxViewportHeight = Math.max(0, viewportHeight - VIEWPORT_MARGIN * 2);
  const cappedMaxHeight = Math.min(POPOVER_MAX_HEIGHT, maxViewportHeight);
  const desiredHeight =
    measuredContentHeight && measuredContentHeight > 0
      ? Math.min(measuredContentHeight, cappedMaxHeight)
      : cappedMaxHeight;

  let top: number;
  let maxHeight: number;
  let placement: "top" | "bottom";

  if (!hasAnchorBox) {
    placement = "bottom";
    top = Math.max(
      VIEWPORT_MARGIN,
      Math.min(56, viewportHeight - VIEWPORT_MARGIN - desiredHeight),
    );
    maxHeight = Math.max(
      0,
      Math.min(cappedMaxHeight, viewportHeight - top - VIEWPORT_MARGIN),
    );
  } else {
    const belowTop = rect!.bottom + ANCHOR_GAP;
    const spaceBelow = Math.max(0, viewportHeight - belowTop - VIEWPORT_MARGIN);
    const aboveBottom = rect!.top - ANCHOR_GAP;
    const spaceAbove = Math.max(0, aboveBottom - VIEWPORT_MARGIN);
    const comfortableThreshold = Math.min(
      desiredHeight,
      POPOVER_COMFORTABLE_MIN_HEIGHT,
    );

    if (spaceBelow >= comfortableThreshold) {
      placement = "bottom";
      top = Math.max(VIEWPORT_MARGIN, belowTop);
      maxHeight = Math.max(
        0,
        Math.min(cappedMaxHeight, viewportHeight - top - VIEWPORT_MARGIN),
      );
    } else if (spaceAbove > spaceBelow && spaceAbove >= comfortableThreshold) {
      placement = "top";
      const availableAbove = Math.min(cappedMaxHeight, spaceAbove);
      const renderedHeight = Math.min(desiredHeight, availableAbove);
      top = Math.max(VIEWPORT_MARGIN, aboveBottom - renderedHeight);
      maxHeight = Math.max(
        0,
        Math.min(
          cappedMaxHeight,
          aboveBottom - top,
          viewportHeight - top - VIEWPORT_MARGIN,
        ),
      );
    } else {
      placement = spaceAbove > spaceBelow ? "top" : "bottom";
      const renderedHeight = Math.min(desiredHeight, cappedMaxHeight);
      const preferredTop =
        placement === "top" ? aboveBottom - renderedHeight : belowTop;
      top = Math.max(
        VIEWPORT_MARGIN,
        Math.min(
          preferredTop,
          viewportHeight - VIEWPORT_MARGIN - renderedHeight,
        ),
      );
      maxHeight = Math.max(
        0,
        Math.min(cappedMaxHeight, viewportHeight - top - VIEWPORT_MARGIN),
      );
    }
  }

  const roundedTop = Math.max(VIEWPORT_MARGIN, Math.round(top));
  const roundedMaxHeight = Math.max(
    0,
    Math.min(
      Math.floor(maxHeight),
      Math.floor(viewportHeight - roundedTop - VIEWPORT_MARGIN),
    ),
  );
  return {
    left,
    maxHeight: roundedMaxHeight,
    placement,
    top: roundedTop,
  };
}

interface AgentInstructionsMutationInput {
  readonly kind: "add_never" | "remove_never" | "remove_agent_rule";
  readonly instructions: string;
}

export interface GuardrailsHygienePopoverProps {
  readonly agent: TeamHubTenantAgent;
  readonly canEdit: boolean;
  readonly isSimple: boolean;
  readonly knowledgeSources?: readonly TeamHubHelperKnowledgeSource[];
  readonly onClose: (returnFocus: boolean) => void;
  readonly popoverId: string;
  readonly roomId?: string;
  readonly tenantId: string;
  readonly triggerRef: RefObject<HTMLButtonElement | null>;
}

export default function GuardrailsHygienePopover({
  agent,
  canEdit,
  isSimple,
  knowledgeSources,
  onClose,
  popoverId,
  roomId,
  tenantId,
  triggerRef,
}: GuardrailsHygienePopoverProps) {
  const t = useT();
  const { client } = useTeamHubRuntime();
  const queryClient = useQueryClient();
  const inRouter = useInRouterContext();

  const popoverRef = useRef<HTMLDivElement | null>(null);
  const scrollBodyRef = useRef<HTMLDivElement | null>(null);
  const closeButtonRef = useRef<HTMLButtonElement | null>(null);
  const addInputRef = useRef<HTMLInputElement | null>(null);
  const inFlightRef = useRef(false);

  const [addFormOpen, setAddFormOpen] = useState(false);
  const [redlineDraft, setRedlineDraft] = useState("");
  const [confirmRemoveKey, setConfirmRemoveKey] = useState<string | null>(null);
  const [inlineNotice, setInlineNotice] = useState<{
    readonly tone: "alert" | "hint";
    readonly text: string;
  } | null>(null);
  const [coords, setCoords] = useState<PopoverCoords>(() =>
    computePopoverCoords(triggerRef.current),
  );

  // On-demand queries: run only while this lazy popover is open.
  const myRulesQuery = useQuery({
    ...myRulesQueryOptions(client, tenantId),
    enabled: Boolean(tenantId) && typeof client.api?.GET === "function",
    retry: false,
    staleTime: 30_000,
  });

  const knowledgeSourcesQuery = useQuery({
    enabled:
      knowledgeSources === undefined &&
      Boolean(tenantId && agent.actor.id) &&
      typeof client.api?.GET === "function",
    queryFn: ({ signal }) =>
      listHelperKnowledgeSources({
        agentId: agent.actor.id,
        client: client.api,
        signal,
        tenantId,
      }),
    queryKey: helperKnowledgeSourcesQueryKey(tenantId, agent.actor.id),
    retry: false,
    staleTime: 15_000,
  });

  const placement = currentSandboxPlacement(tenantId, agent);
  const localComputersQuery = useQuery({
    ...localComputersQueryOptions(client, tenantId),
    enabled:
      Boolean(tenantId) &&
      Boolean(placement) &&
      typeof client.listTenantLocalComputers === "function",
    retry: false,
    staleTime: 30_000,
  });

  const sandboxPassport = useMemo(
    () =>
      extractSandboxPassportFromComputers(
        localComputersQuery.data?.items,
        placement,
      ),
    [placement, localComputersQuery.data?.items],
  );
  const sandboxDegraded = sandboxPassport !== null && !sandboxPassport.enforced;

  const resolvedKnowledgeSources =
    knowledgeSources !== undefined
      ? knowledgeSources
      : knowledgeSourcesQuery.data;

  const summary = useMemo(
    () =>
      summarizeActiveGuardrails({
        globalRules: myRulesQuery.data?.rules,
        instructions: agent.instructions,
        knowledgeSources: resolvedKnowledgeSources,
      }),
    [agent.instructions, myRulesQuery.data?.rules, resolvedKnowledgeSources],
  );

  useLayoutEffect(() => {
    const updatePosition = () => {
      const popoverEl = popoverRef.current;
      const scrollBodyEl = scrollBodyRef.current;
      const measuredContentHeight =
        popoverEl && scrollBodyEl
          ? Math.max(0, popoverEl.offsetHeight - scrollBodyEl.clientHeight) +
            scrollBodyEl.scrollHeight
          : popoverEl?.offsetHeight;
      const next = computePopoverCoords(
        triggerRef.current,
        popoverEl?.offsetWidth,
        measuredContentHeight,
      );
      setCoords((prev) =>
        prev.left === next.left &&
        prev.top === next.top &&
        prev.maxHeight === next.maxHeight &&
        prev.placement === next.placement
          ? prev
          : next,
      );
    };
    updatePosition();
    window.addEventListener("resize", updatePosition);
    window.addEventListener("scroll", updatePosition, true);
    const observer =
      typeof ResizeObserver === "function"
        ? new ResizeObserver(updatePosition)
        : undefined;
    if (popoverRef.current) observer?.observe(popoverRef.current);
    return () => {
      window.removeEventListener("resize", updatePosition);
      window.removeEventListener("scroll", updatePosition, true);
      observer?.disconnect();
    };
  }, [
    addFormOpen,
    confirmRemoveKey,
    inlineNotice,
    sandboxPassport,
    summary.totalCount,
    triggerRef,
  ]);

  // Move focus into the popover on mount so keyboard users start inside it.
  useEffect(() => {
    closeButtonRef.current?.focus({ preventScroll: true });
  }, []);

  useEffect(() => {
    if (addFormOpen) {
      addInputRef.current?.focus({ preventScroll: true });
    }
  }, [addFormOpen]);

  // Layered Escape (first cancels inline delete confirmation, second closes
  // popover and returns focus to the trigger pill) + outside pointer close.
  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent) => {
      if (
        event.key !== "Escape" ||
        event.isComposing ||
        event.keyCode === 229
      ) {
        return;
      }
      if (confirmRemoveKey !== null) {
        event.preventDefault();
        event.stopPropagation();
        setConfirmRemoveKey(null);
        return;
      }
      event.preventDefault();
      event.stopPropagation();
      onClose(true);
    };

    const handlePointerDown = (event: PointerEvent) => {
      const target = event.target as Node | null;
      if (!target) return;
      if (
        popoverRef.current?.contains(target) ||
        triggerRef.current?.contains(target)
      ) {
        return;
      }
      onClose(false);
    };

    document.addEventListener("keydown", handleKeyDown, true);
    document.addEventListener("pointerdown", handlePointerDown);
    return () => {
      document.removeEventListener("keydown", handleKeyDown, true);
      document.removeEventListener("pointerdown", handlePointerDown);
    };
  }, [confirmRemoveKey, onClose, triggerRef]);

  const agentPatchMutation = useMutation({
    mutationFn: async (input: AgentInstructionsMutationInput) => {
      return await teamHubData(
        client.api.PATCH("/v0/tenants/{tenantId}/agents/{agentId}", {
          body: {
            expected_configuration_revision: agent.configuration_revision,
            instructions: input.instructions,
          },
          params: {
            path: {
              agentId: agent.actor.id,
              tenantId,
            },
          },
        }),
      );
    },
    onError: (error: unknown) => {
      if (error instanceof TeamHubError && error.status === 409) {
        void invalidateHelperQueries(
          queryClient,
          tenantId,
          roomId,
          agent.actor.id,
        );
        setInlineNotice({
          text: t(m.conflictRefreshedError),
          tone: "alert",
        });
        return;
      }
      setInlineNotice({
        text: t(m.mutationFailedError),
        tone: "alert",
      });
    },
    onSettled: () => {
      inFlightRef.current = false;
    },
    onSuccess: (_data, variables) => {
      setInlineNotice(null);
      setConfirmRemoveKey(null);
      if (variables.kind === "add_never") {
        setRedlineDraft("");
        setAddFormOpen(false);
        showToast({
          message: t(m.toastRedlineSaved),
          tone: "success",
        });
      } else if (variables.kind === "remove_never") {
        showToast({
          message: t(m.toastRedlineRemoved),
          tone: "neutral",
        });
      } else {
        showToast({
          message: t(m.toastRuleRemoved),
          tone: "neutral",
        });
      }
      void invalidateHelperQueries(
        queryClient,
        tenantId,
        roomId,
        agent.actor.id,
      );
    },
  });

  const deleteGlobalRuleMutation = useMutation({
    mutationFn: async (ruleId: string) =>
      await runMyRulesCommand(client, tenantId, {
        kind: "delete",
        ruleId,
      }),
    onError: () => {
      setInlineNotice({
        text: t(m.mutationFailedError),
        tone: "alert",
      });
    },
    onSettled: () => {
      inFlightRef.current = false;
    },
    onSuccess: (updatedBook) => {
      setInlineNotice(null);
      setConfirmRemoveKey(null);
      queryClient.setQueryData(myRulesQueryKey(tenantId), updatedBook);
      void queryClient.invalidateQueries({
        queryKey: ["vault-mirror", tenantId],
      });
      showToast({
        message: t(m.toastRuleRemoved),
        tone: "neutral",
      });
    },
  });

  const isBusy =
    agentPatchMutation.isPending || deleteGlobalRuleMutation.isPending;
  const isAtNeverLimit = summary.neverRedlines.length >= MAX_NEVER_REDLINES;
  const isLoading =
    (myRulesQuery.isLoading ||
      (knowledgeSources === undefined && knowledgeSourcesQuery.isLoading)) &&
    summary.totalCount === 0;

  function handleSubmitRedline(event: FormEvent<HTMLFormElement>): void {
    event.preventDefault();
    if (!canEdit || inFlightRef.current || isBusy) return;
    const outcome = addNeverRedlineToInstructions(
      agent.instructions ?? "",
      redlineDraft,
    );
    if (outcome.status === "empty") return;
    if (outcome.status === "duplicate") {
      setInlineNotice({ text: t(m.duplicateHint), tone: "hint" });
      return;
    }
    if (outcome.status === "full") {
      setInlineNotice({
        text: t(m.limitReachedHint, { limit: MAX_NEVER_REDLINES }),
        tone: "hint",
      });
      return;
    }
    inFlightRef.current = true;
    setInlineNotice(null);
    agentPatchMutation.mutate({
      instructions: outcome.instructions,
      kind: "add_never",
    });
  }

  function handleConfirmRemoveNever(redlineText: string): void {
    if (!canEdit || inFlightRef.current || isBusy) return;
    const outcome = removeGuardrailFromInstructions(
      agent.instructions ?? "",
      "never",
      redlineText,
    );
    if (!outcome.removed) {
      setConfirmRemoveKey(null);
      return;
    }
    inFlightRef.current = true;
    setInlineNotice(null);
    agentPatchMutation.mutate({
      instructions: outcome.instructions,
      kind: "remove_never",
    });
  }

  function handleConfirmRemoveRule(rule: ActivePermanentRuleItem): void {
    if (!canEdit || inFlightRef.current || isBusy) return;
    if (rule.source === "global" && rule.globalRuleId) {
      inFlightRef.current = true;
      setInlineNotice(null);
      deleteGlobalRuleMutation.mutate(rule.globalRuleId);
      return;
    }
    const outcome = removeGuardrailFromInstructions(
      agent.instructions ?? "",
      "permanent",
      rule.text,
    );
    if (!outcome.removed) {
      setConfirmRemoveKey(null);
      return;
    }
    inFlightRef.current = true;
    setInlineNotice(null);
    agentPatchMutation.mutate({
      instructions: outcome.instructions,
      kind: "remove_agent_rule",
    });
  }

  const manageRulesHref = `/t/${encodeURIComponent(tenantId)}/settings/my-rules`;
  const recoveryHref = `/t/${encodeURIComponent(tenantId)}/settings/recovery?tab=snapshots`;

  const portalTarget =
    triggerRef.current?.closest("dialog[open]") ??
    (typeof document !== "undefined" ? document.body : null);

  const footerLinkClass =
    "inline-flex min-h-7 items-center gap-1 rounded-md px-2 py-1 text-[11px] font-medium text-app-muted transition-colors duration-150 hover:bg-app-surface-soft hover:text-app-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring motion-reduce:transition-none";

  const popoverNode = (
    <div
      aria-label={t(m.popoverAria)}
      aria-modal="false"
      className="fixed z-[100] flex w-[min(22rem,calc(100vw-24px))] flex-col overflow-hidden rounded-xl border border-border bg-popover text-foreground shadow-lg"
      data-desktop-no-drag=""
      data-placement={coords.placement}
      data-testid="guardrails-hygiene-popover"
      id={popoverId}
      ref={popoverRef}
      role="dialog"
      style={{
        left: `${coords.left}px`,
        maxHeight: `${coords.maxHeight}px`,
        top: `${coords.top}px`,
      }}
    >
      {/* Header */}
      <div className="flex shrink-0 items-start justify-between gap-2 border-b border-border/75 px-3.5 py-2.5">
        <div className="flex min-w-0 items-start gap-2">
          <span
            aria-hidden="true"
            className={cn(
              "mt-0.5 inline-flex size-6 shrink-0 items-center justify-center rounded-md",
              summary.neverRedlines.length > 0
                ? "bg-(--app-status-warning-surface) text-(--app-status-warning-text)"
                : sandboxDegraded
                  ? "bg-muted text-app-muted"
                  : "bg-(--app-status-success-surface) text-(--app-status-success-text)",
            )}
          >
            <Icon
              icon={sandboxDegraded ? Shield01Icon : ShieldCheckIcon}
              size={13}
            />
          </span>
          <div className="min-w-0">
            <p className="truncate text-xs font-semibold text-foreground">
              {t(m.popoverTitle)}
            </p>
            <p className="mt-0.5 text-[11px] leading-4 text-app-muted">
              {t(m.popoverSubtitle)}
            </p>
          </div>
        </div>
        <button
          aria-label={t(m.closePopoverAria)}
          className="inline-flex min-h-7 min-w-7 shrink-0 items-center justify-center rounded-md text-app-muted transition-colors duration-150 hover:bg-app-surface-soft hover:text-app-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring motion-reduce:transition-none"
          data-testid="guardrails-close-button"
          data-voice-close=""
          onClick={() => onClose(true)}
          ref={closeButtonRef}
          type="button"
        >
          <Icon icon={Cancel01Icon} size={13} />
        </button>
      </div>

      {/* Scrollable Body */}
      <div
        className="workspace-scrollbar flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto px-3.5 py-3 text-xs"
        ref={scrollBodyRef}
      >
        {inlineNotice ? (
          <div
            className={cn(
              "rounded-lg border px-2.5 py-2 text-[11px] leading-4 [overflow-wrap:anywhere]",
              inlineNotice.tone === "alert"
                ? "border-(--app-status-danger-border) bg-(--app-status-danger-surface) text-(--app-status-danger-text)"
                : "border-(--app-status-warning-border) bg-(--app-status-warning-surface) text-(--app-status-warning-text)",
            )}
            role={inlineNotice.tone === "alert" ? "alert" : "status"}
          >
            {inlineNotice.text}
          </div>
        ) : null}

        {!canEdit ? (
          <p className="rounded-lg border border-border/70 bg-muted/40 px-2.5 py-1.5 text-[11px] leading-4 text-app-muted">
            {t(m.readOnlyNotice)}
          </p>
        ) : null}

        {isLoading ? (
          <p className="text-[11px] text-app-muted">{t(m.loadingDetails)}</p>
        ) : null}

        {/* Section 1: Hard Redlines (## Never) */}
        <section aria-label={t(m.sectionNeverTitle)} className="space-y-1.5">
          <div className="flex items-center justify-between gap-2">
            <div className="flex min-w-0 items-center gap-1.5">
              <span className="text-[11px] font-semibold text-foreground">
                {t(m.sectionNeverTitle)}
              </span>
              {!isSimple ? (
                <span className="rounded-full bg-(--app-status-warning-surface) px-1.5 py-0.5 text-[10px] font-medium tabular-nums text-(--app-status-warning-text)">
                  {summary.neverRedlines.length}/{MAX_NEVER_REDLINES}
                </span>
              ) : null}
            </div>
            {canEdit && !addFormOpen && !isAtNeverLimit ? (
              <button
                className="inline-flex min-h-7 items-center gap-1 rounded-md px-1.5 py-0.5 text-[11px] font-medium text-app-muted transition-colors duration-150 hover:bg-app-surface-soft hover:text-app-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring motion-reduce:transition-none"
                data-testid="guardrails-add-redline-toggle"
                disabled={isBusy}
                onClick={() => {
                  setInlineNotice(null);
                  setConfirmRemoveKey(null);
                  setAddFormOpen(true);
                }}
                type="button"
              >
                <Icon icon={PlusSignIcon} size={12} />
                <span>{t(m.addRedlineAction)}</span>
              </button>
            ) : null}
          </div>

          {canEdit && isAtNeverLimit ? (
            <p className="text-[11px] leading-4 text-app-muted">
              {t(m.limitReachedHint, { limit: MAX_NEVER_REDLINES })}
            </p>
          ) : null}

          {canEdit && addFormOpen ? (
            <form
              className="space-y-2 rounded-lg border border-border bg-muted/35 p-2"
              onSubmit={handleSubmitRedline}
            >
              <input
                aria-label={t(m.addRedlineInputAria)}
                className="w-full rounded-md border border-border bg-background px-2.5 py-1.5 text-xs text-foreground placeholder:text-app-placeholder focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                data-testid="guardrails-add-redline-input"
                disabled={isBusy}
                maxLength={MAX_NEVER_REDLINE_LENGTH}
                onChange={(event) => {
                  setRedlineDraft(event.target.value);
                  if (inlineNotice?.tone === "hint") setInlineNotice(null);
                }}
                placeholder={t(m.addRedlinePlaceholder)}
                ref={addInputRef}
                type="text"
                value={redlineDraft}
              />
              <div className="flex items-center justify-end gap-1.5">
                <Button
                  disabled={isBusy}
                  onClick={() => {
                    setAddFormOpen(false);
                    setInlineNotice(null);
                  }}
                  size="compact"
                  tone="ghost"
                  type="button"
                >
                  {t(m.cancelAction)}
                </Button>
                <Button
                  data-testid="guardrails-save-redline-button"
                  data-voice-risk="never"
                  disabled={isBusy || !redlineDraft.trim() || isAtNeverLimit}
                  size="compact"
                  tone="primary"
                  type="submit"
                >
                  {t(m.saveRedlineAction)}
                </Button>
              </div>
            </form>
          ) : null}

          {summary.neverRedlines.length === 0 ? (
            <p className="rounded-lg bg-muted/35 px-2.5 py-2 text-[11px] text-app-muted">
              {t(m.sectionNeverEmpty)}
            </p>
          ) : (
            <ul className="space-y-1">
              {summary.neverRedlines.map((redline) => {
                const itemKey = `never:${redline.toLowerCase()}`;
                const confirming = confirmRemoveKey === itemKey;
                return (
                  <li
                    className="flex items-start justify-between gap-2 rounded-lg border border-border/75 bg-card/70 px-2.5 py-1.5"
                    key={itemKey}
                  >
                    <span className="min-w-0 flex-1 text-xs leading-4 text-foreground [overflow-wrap:anywhere]">
                      {redline}
                    </span>
                    {canEdit ? (
                      confirming ? (
                        <div className="flex shrink-0 items-center gap-1">
                          <Button
                            disabled={isBusy}
                            onClick={() => setConfirmRemoveKey(null)}
                            size="compact"
                            tone="ghost"
                            type="button"
                          >
                            {t(m.cancelAction)}
                          </Button>
                          <Button
                            data-testid="guardrails-confirm-remove-button"
                            data-voice-risk="never"
                            disabled={isBusy}
                            onClick={() => handleConfirmRemoveNever(redline)}
                            size="compact"
                            tone="danger"
                            type="button"
                          >
                            {t(m.confirmRemoveAction)}
                          </Button>
                        </div>
                      ) : (
                        <button
                          aria-label={t(m.removeActionAria, {
                            text: truncateDisplayCodePoints(redline, 48),
                          })}
                          className="inline-flex min-h-7 min-w-7 shrink-0 items-center justify-center rounded-md text-app-muted transition-colors duration-150 hover:bg-app-surface-soft hover:text-app-danger focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring motion-reduce:transition-none"
                          data-testid="guardrails-remove-trigger"
                          data-voice-risk="never"
                          disabled={isBusy}
                          onClick={() => setConfirmRemoveKey(itemKey)}
                          type="button"
                        >
                          <Icon icon={Delete02Icon} size={13} />
                        </button>
                      )
                    ) : null}
                  </li>
                );
              })}
            </ul>
          )}
        </section>

        {/* Section 2: Permanent Rules */}
        <section aria-label={t(m.sectionRulesTitle)} className="space-y-1.5">
          <div className="flex items-center justify-between gap-2">
            <div className="flex min-w-0 items-center gap-1.5">
              <span className="text-[11px] font-semibold text-foreground">
                {t(m.sectionRulesTitle)}
              </span>
              {!isSimple ? (
                <span className="rounded-full bg-muted px-1.5 py-0.5 text-[10px] font-medium tabular-nums text-app-muted">
                  {summary.permanentRules.length}/{MAX_PERMANENT_RULES}
                </span>
              ) : null}
            </div>
          </div>

          {summary.permanentRules.length === 0 ? (
            <p className="rounded-lg bg-muted/35 px-2.5 py-2 text-[11px] text-app-muted">
              {t(m.sectionRulesEmpty)}
            </p>
          ) : (
            <ul className="space-y-1">
              {summary.permanentRules.map((rule) => {
                const itemKey = `rule:${rule.id}`;
                const confirming = confirmRemoveKey === itemKey;
                return (
                  <li
                    className="flex items-start justify-between gap-2 rounded-lg border border-border/75 bg-card/70 px-2.5 py-1.5"
                    key={itemKey}
                  >
                    <div className="min-w-0 flex-1 space-y-1">
                      <p className="text-xs leading-4 text-foreground [overflow-wrap:anywhere]">
                        {rule.text}
                      </p>
                      {!isSimple ? (
                        <span className="inline-flex items-center rounded bg-muted px-1.5 py-0.5 text-[10px] font-medium text-app-muted">
                          {t(
                            rule.source === "global"
                              ? m.sourceGlobalBadge
                              : m.sourceAgentBadge,
                          )}
                        </span>
                      ) : null}
                    </div>
                    {canEdit ? (
                      confirming ? (
                        <div className="flex shrink-0 items-center gap-1">
                          <Button
                            disabled={isBusy}
                            onClick={() => setConfirmRemoveKey(null)}
                            size="compact"
                            tone="ghost"
                            type="button"
                          >
                            {t(m.cancelAction)}
                          </Button>
                          <Button
                            data-testid="guardrails-confirm-remove-button"
                            data-voice-risk="never"
                            disabled={isBusy}
                            onClick={() => handleConfirmRemoveRule(rule)}
                            size="compact"
                            tone="danger"
                            type="button"
                          >
                            {t(m.confirmRemoveAction)}
                          </Button>
                        </div>
                      ) : (
                        <button
                          aria-label={t(m.removeActionAria, {
                            text: truncateDisplayCodePoints(rule.text, 48),
                          })}
                          className="inline-flex min-h-7 min-w-7 shrink-0 items-center justify-center rounded-md text-app-muted transition-colors duration-150 hover:bg-app-surface-soft hover:text-app-danger focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring motion-reduce:transition-none"
                          data-testid="guardrails-remove-trigger"
                          data-voice-risk="never"
                          disabled={isBusy}
                          onClick={() => setConfirmRemoveKey(itemKey)}
                          type="button"
                        >
                          <Icon icon={Delete02Icon} size={13} />
                        </button>
                      )
                    ) : null}
                  </li>
                );
              })}
            </ul>
          )}
        </section>

        {/* Section 3: Writing Style Profile */}
        <section aria-label={t(m.sectionStyleTitle)} className="space-y-1.5">
          <div className="flex items-center justify-between gap-2 rounded-lg border border-border/70 bg-muted/25 px-2.5 py-2">
            <span className="text-[11px] font-semibold text-foreground">
              {t(m.sectionStyleTitle)}
            </span>
            <span
              className={cn(
                "inline-flex shrink-0 items-center rounded-full px-2 py-0.5 text-[10px] font-medium",
                summary.mountedStyle
                  ? "bg-(--app-status-success-surface) text-(--app-status-success-text)"
                  : "bg-muted text-app-muted",
              )}
            >
              {t(
                summary.mountedStyle
                  ? m.styleMountedStatus
                  : m.styleNotMountedStatus,
              )}
            </span>
          </div>
        </section>

        {/* Section 4: Read-only OS Kernel Sandbox Passport */}
        {sandboxPassport ? (
          <section
            aria-label={t(m.sectionSandboxTitle)}
            className="space-y-2 rounded-lg border border-border/75 bg-muted/25 px-2.5 py-2"
            data-passport-backend={sandboxPassport.backend}
            data-passport-enforced={String(sandboxPassport.enforced)}
            data-testid="guardrails-sandbox-passport"
          >
            <div className="flex flex-wrap items-center justify-between gap-1.5">
              <span className="text-[11px] font-semibold text-foreground">
                {t(m.sectionSandboxTitle)}
              </span>
              <span
                className={cn(
                  "inline-flex shrink-0 items-center gap-1 rounded-full px-2 py-0.5 text-[10px] font-medium",
                  sandboxPassport.enforced
                    ? "bg-(--app-status-success-surface) text-(--app-status-success-text)"
                    : "bg-muted text-app-muted",
                )}
                data-passport-enforced={String(sandboxPassport.enforced)}
                data-testid="guardrails-sandbox-passport-status"
              >
                <Icon
                  className="shrink-0"
                  icon={
                    sandboxPassport.enforced ? ShieldCheckIcon : Shield01Icon
                  }
                  size={11}
                />
                <span>
                  {sandboxPassport.enforced
                    ? t(m.sandboxEnforcedStatus, {
                        backend: formatSandboxBackendName(
                          sandboxPassport.backend,
                          t,
                        ),
                      })
                    : sandboxPassport.degradedReason ===
                        "enforcement_unverified"
                      ? t(m.sandboxUnverifiedStatus)
                      : t(m.sandboxDegradedStatus)}
                </span>
              </span>
            </div>

            {!sandboxPassport.enforced && sandboxPassport.degradedReason ? (
              <p
                className="text-[11px] leading-4 text-app-muted [overflow-wrap:anywhere]"
                data-testid="guardrails-sandbox-degraded-reason"
              >
                {formatSandboxDegradedReason(sandboxPassport.degradedReason, t)}
              </p>
            ) : null}

            {sandboxPassport.enforced ? (
              <>
                <div className="flex flex-wrap items-center gap-1">
                  <span className="inline-flex items-center rounded bg-card px-1.5 py-0.5 text-[10px] font-medium text-app-muted">
                    {formatSandboxNetworkMode(sandboxPassport.networkMode, t)}
                  </span>
                  {sandboxPassport.readOnlySweep ? (
                    <span className="inline-flex items-center rounded bg-card px-1.5 py-0.5 text-[10px] font-medium text-app-muted">
                      {t(m.sandboxReadOnlySweepBadge)}
                    </span>
                  ) : null}
                </div>

                {sandboxPassport.writableScopeLabels.length > 0 ? (
                  <div className="space-y-1">
                    <p className="text-[10px] font-medium text-app-muted">
                      {t(m.sandboxWritableLabel)}
                    </p>
                    <div className="flex flex-wrap gap-1">
                      {sandboxPassport.writableScopeLabels.map((scope) => (
                        <span
                          className="inline-flex items-center rounded bg-card px-1.5 py-0.5 text-[10px] text-foreground [overflow-wrap:anywhere]"
                          key={scope}
                        >
                          {formatSandboxScopeLabel(scope, t)}
                        </span>
                      ))}
                    </div>
                  </div>
                ) : null}

                {sandboxPassport.deniedCategories.length > 0 ? (
                  <div className="space-y-1">
                    <p className="text-[10px] font-medium text-app-muted">
                      {t(m.sandboxDeniedLabel)}
                    </p>
                    <div className="flex flex-wrap gap-1">
                      {sandboxPassport.deniedCategories.map((category) => (
                        <span
                          className="inline-flex items-center rounded bg-card px-1.5 py-0.5 text-[10px] text-app-muted [overflow-wrap:anywhere]"
                          key={category}
                        >
                          {formatSandboxDeniedCategory(category, t)}
                        </span>
                      ))}
                    </div>
                  </div>
                ) : null}

                {sandboxPassport.gitGatewayRepos.length > 0 ? (
                  <div className="space-y-1">
                    <p className="text-[10px] font-medium text-app-muted">
                      {t(m.sandboxGitReposLabel)}
                    </p>
                    <div className="flex flex-wrap gap-1">
                      {sandboxPassport.gitGatewayRepos.map((repo) => (
                        <span
                          className="inline-flex items-center rounded bg-card px-1.5 py-0.5 font-mono text-[10px] text-foreground [overflow-wrap:anywhere]"
                          key={repo}
                        >
                          {repo}
                        </span>
                      ))}
                    </div>
                  </div>
                ) : null}
              </>
            ) : null}
          </section>
        ) : null}
      </div>

      {/* Footer Navigation Links */}
      <div className="flex shrink-0 flex-wrap items-center justify-between gap-1.5 border-t border-border/75 bg-muted/20 px-2.5 py-2">
        {inRouter ? (
          <Link
            className={footerLinkClass}
            onClick={() => onClose(false)}
            to={manageRulesHref}
          >
            <span>{t(m.manageAllRulesLink)}</span>
            <Icon icon={ArrowRight01Icon} size={12} />
          </Link>
        ) : (
          <a
            className={footerLinkClass}
            href={manageRulesHref}
            onClick={() => onClose(false)}
          >
            <span>{t(m.manageAllRulesLink)}</span>
            <Icon icon={ArrowRight01Icon} size={12} />
          </a>
        )}
        {!isSimple ? (
          inRouter ? (
            <Link
              className={footerLinkClass}
              onClick={() => onClose(false)}
              to={recoveryHref}
            >
              <Icon icon={Clock01Icon} size={12} />
              <span>{t(m.openRecoveryLink)}</span>
            </Link>
          ) : (
            <a
              className={footerLinkClass}
              href={recoveryHref}
              onClick={() => onClose(false)}
            >
              <Icon icon={Clock01Icon} size={12} />
              <span>{t(m.openRecoveryLink)}</span>
            </a>
          )
        ) : null}
      </div>
    </div>
  );

  return portalTarget ? createPortal(popoverNode, portalTarget) : popoverNode;
}
