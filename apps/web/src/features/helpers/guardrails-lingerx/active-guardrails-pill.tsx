import { Shield01Icon, ShieldCheckIcon } from "@hugeicons/core-free-icons";
import { skipToken, useQuery } from "@tanstack/react-query";
import {
  lazy,
  Suspense,
  useCallback,
  useId,
  useMemo,
  useRef,
  useState,
} from "react";

import { Icon } from "@/components/ui/icon";
import { localComputersQueryKey } from "@/features/local-computer/local-computer-queries";
import { useInterfaceMode } from "@/features/rooms/interface-mode/workspace-context";
import type {
  TeamHubHelperKnowledgeSource,
  TeamHubLocalComputerPage,
  TeamHubProactiveRuleBook,
  TeamHubTenantAgent,
} from "@/features/teamhub/teamhub-types";
import { useT } from "@/i18n/use-translation";
import { cn } from "@/lib/cn";

import { guardrailsLingerxMessages as m } from "./guardrails-lingerx.messages";
import {
  summarizeActiveGuardrails,
  type GuardrailKnowledgeSourceLike,
} from "./guardrails-model";
import { extractSandboxPassportFromComputers } from "./sandbox-passport-model";

const LazyGuardrailsHygienePopover = lazy(
  () => import("./guardrails-hygiene-popover"),
);

type CachedKnowledgeSources =
  | readonly GuardrailKnowledgeSourceLike[]
  | { readonly items?: readonly GuardrailKnowledgeSourceLike[] };

export interface ActiveGuardrailsPillProps {
  readonly agent: TeamHubTenantAgent;
  readonly canEdit: boolean;
  readonly embeddedInWorkspaceBar: boolean;
  readonly knowledgeSources?: readonly TeamHubHelperKnowledgeSource[];
  readonly roomId?: string;
  readonly tenantId: string;
}

/**
 * Compact inline guardrails summary pill for Direct Helper and Agent Rooms.
 * Parses `agent.instructions` synchronously and reads existing React Query
 * caches with zero initial-load network requests; the full quick-hygiene
 * popover is code-split behind `React.lazy()`.
 */
export function ActiveGuardrailsPill({
  agent,
  canEdit,
  embeddedInWorkspaceBar,
  knowledgeSources,
  roomId,
  tenantId,
}: ActiveGuardrailsPillProps) {
  const t = useT();
  const interfaceMode = useInterfaceMode();
  const isSimple = interfaceMode?.simple !== false;

  const [open, setOpen] = useState(false);
  const popoverId = useId();
  const triggerRef = useRef<HTMLButtonElement | null>(null);

  // Passive cache subscribers: zero network requests on initial render; they
  // react immediately when the lazy popover fetches or mutates either cache.
  const cachedMyRules = useQuery<TeamHubProactiveRuleBook>({
    queryFn: skipToken,
    queryKey: ["teamhub", "proactive-rules", tenantId],
  });
  const cachedKnowledgeSources = useQuery<CachedKnowledgeSources>({
    queryFn: skipToken,
    queryKey: [
      "teamhub",
      tenantId,
      "agent",
      agent.actor.id,
      "knowledge-sources",
    ],
  });
  const cachedComputers = useQuery<TeamHubLocalComputerPage>({
    queryFn: skipToken,
    queryKey: localComputersQueryKey(tenantId),
  });

  const sandboxPassport = useMemo(
    () =>
      extractSandboxPassportFromComputers(
        cachedComputers.data?.items,
        agent.runtime?.placement,
      ),
    [agent.runtime?.placement, cachedComputers.data?.items],
  );

  const resolvedKnowledgeSources = useMemo(() => {
    if (knowledgeSources !== undefined) return knowledgeSources;
    const raw = cachedKnowledgeSources.data;
    if (Array.isArray(raw)) return raw;
    if (
      raw &&
      typeof raw === "object" &&
      "items" in raw &&
      Array.isArray(raw.items)
    ) {
      return raw.items;
    }
    return undefined;
  }, [cachedKnowledgeSources.data, knowledgeSources]);

  const summary = useMemo(
    () =>
      summarizeActiveGuardrails({
        globalRules: cachedMyRules.data?.rules,
        instructions: agent.instructions,
        knowledgeSources: resolvedKnowledgeSources,
      }),
    [agent.instructions, cachedMyRules.data?.rules, resolvedKnowledgeSources],
  );

  const handleClose = useCallback((returnFocus: boolean) => {
    setOpen(false);
    if (returnFocus) {
      triggerRef.current?.focus({ preventScroll: true });
    }
  }, []);

  const showEmptyExpertEntry =
    summary.totalCount === 0 && !isSimple && embeddedInWorkspaceBar && canEdit;

  // Zero-noise hiding: unclassified chats with 0 guardrails and Simple mode
  // helpers with 0 guardrails render zero DOM nodes.
  if (summary.totalCount === 0 && !showEmptyExpertEntry) {
    return null;
  }

  const expertParts: string[] = [];
  if (!isSimple && summary.totalCount > 0) {
    if (summary.neverRedlines.length > 0) {
      expertParts.push(
        t(m.pillExpertNever, { count: summary.neverRedlines.length }),
      );
    }
    if (summary.permanentRules.length > 0) {
      expertParts.push(
        t(m.pillExpertRules, { count: summary.permanentRules.length }),
      );
    }
    if (summary.mountedStyle) {
      expertParts.push(t(m.pillExpertStyleMounted));
    }
  }

  const label =
    summary.totalCount === 0
      ? t(m.pillAddEntry)
      : isSimple
        ? t(m.pillSimpleSummary, { count: summary.totalCount })
        : expertParts.join(" \u00b7 ");

  const hasNever = summary.neverRedlines.length > 0;
  const sandboxDegraded = sandboxPassport !== null && !sandboxPassport.enforced;
  // Never render a green shield when OS kernel sandboxing is degraded.
  const iconToneClass =
    summary.totalCount === 0
      ? "text-app-muted"
      : sandboxDegraded
        ? hasNever
          ? "text-(--app-status-warning-text)"
          : "text-app-muted"
        : hasNever
          ? "text-(--app-status-warning-text)"
          : "text-(--app-status-success-text)";

  const triggerButton = (
    <>
      <button
        aria-controls={open ? popoverId : undefined}
        aria-expanded={open}
        aria-haspopup="dialog"
        aria-label={t(m.pillAria, { name: agent.actor.display_name })}
        className={cn(
          "inline-flex min-h-7 max-w-full items-center gap-1.5 rounded-full border px-2.5 py-0.5 text-[11px] font-medium leading-4 tabular-nums transition-colors duration-150 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring sm:min-h-[26px] motion-reduce:transition-none",
          showEmptyExpertEntry
            ? "border-transparent bg-transparent text-app-muted hover:border-app-border/75 hover:bg-app-surface-soft/65 hover:text-app-ink"
            : open
              ? "border-app-border-strong bg-app-surface-soft text-app-ink"
              : "border-app-border/75 bg-app-surface-soft/65 text-app-muted hover:border-app-border-strong hover:bg-app-surface-soft hover:text-app-ink",
        )}
        data-sandbox-enforced={
          sandboxPassport ? String(sandboxPassport.enforced) : undefined
        }
        data-testid="active-guardrails-pill"
        data-voice-close={open ? "" : undefined}
        onClick={() => setOpen((current) => !current)}
        ref={triggerRef}
        type="button"
      >
        <Icon
          className={cn("shrink-0", iconToneClass)}
          icon={sandboxDegraded ? Shield01Icon : ShieldCheckIcon}
          size={12}
        />
        <span className="min-w-0 truncate">{label}</span>
      </button>

      {open ? (
        <Suspense fallback={null}>
          <LazyGuardrailsHygienePopover
            agent={agent}
            canEdit={canEdit}
            isSimple={isSimple}
            knowledgeSources={knowledgeSources}
            onClose={handleClose}
            popoverId={popoverId}
            roomId={roomId}
            tenantId={tenantId}
            triggerRef={triggerRef}
          />
        </Suspense>
      ) : null}
    </>
  );

  if (embeddedInWorkspaceBar) {
    return triggerButton;
  }

  return (
    <div
      className="mx-3 mt-2 flex items-center"
      data-testid="active-guardrails-standalone"
    >
      {triggerButton}
    </div>
  );
}
