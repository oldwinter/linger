import {
  Cancel01Icon,
  LinkSquare02Icon,
  LockIcon,
  PlusSignIcon,
  Shield01Icon,
  ShieldAlertIcon,
  ShieldCheckIcon,
} from "@hugeicons/core-free-icons";
import { errorMessage } from "@linger/service-kit";
import { useQuery } from "@tanstack/react-query";
import {
  type CSSProperties,
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { Link } from "react-router";

import { Button } from "@/components/ui/button";
import { ConfirmDialog } from "@/components/ui/confirm-dialog";
import { FormFeedback } from "@/components/ui/form-feedback";
import { Icon } from "@/components/ui/icon";
import { ModalDialog } from "@/components/ui/modal-dialog";
import { Select, SelectItem } from "@/components/ui/select";
import { StatusPill } from "@/components/ui/status-pill";
import {
  enterpriseSecurityPolicyQueryOptions,
  extractEffectivePrivacyPolicyLock,
  isPrivacyModeAllowedByOrgFloor,
} from "@/features/enterprise/enterprise-discovery";
import { enterpriseMessages } from "@/features/enterprise/enterprise.messages";
import {
  fetchLocalGatewayStatus,
  localGatewayQueryKey,
} from "@/features/local-models/local-gateway-queries";
import { modelSourceQueryKey } from "@/features/local-models/model-source-queries";
import { teamHubData } from "@/features/teamhub/teamhub-api";
import {
  createPrivacyRouterClient,
  ENTITY_CATEGORIES,
  type EntityCategory,
  type GlossaryEntry,
  type PrivacyPolicyMode,
  type PrivacyRouterClient,
  type PrivacyRouterOverview,
} from "@/features/privacy-router/api";
import {
  categoryMessage,
  GLOSSARY_CATEGORIES,
  isEntityCategory,
  isPolicyDowngrade,
  policyModeBadgeMessage,
} from "@/features/privacy-router/privacy-shield-popover";
import { privacyRouterStrings as pr } from "@/features/privacy-router/privacy-router.messages";
import {
  usePrivacyRouterOverview,
  usePurgePrivacySessionMutation,
  useSubmitAirlockDecisionMutation,
  useUpdateGlossaryMutation,
  useUpdatePrivacyPolicyMutation,
} from "@/features/privacy-router/queries";
import { formatUsdAmount } from "@/features/privacy-router/savings-cockpit-card";
import { useActiveComputer } from "@/features/settings/use-active-computer";
import type { TeamHubClient } from "@/features/teamhub/teamhub-client";
import type { TeamHubTenantAgent } from "@/features/teamhub/teamhub-types";
import { commonMessages } from "@/i18n/common.messages";
import { useT } from "@/i18n/use-translation";
import { uxStateIsolationMessages as uxm } from "@/i18n/ux-state-isolation.messages";
import { cn } from "@/lib/cn";

import { BackendAirlockEventsList } from "./airlock-room-feedback";
import { localJuryMessages as m } from "./local-jury.messages";
import {
  needsGatewayStatusForChannel,
  needsModelSourceForChannel,
  resolvePrivacyChannelStatus,
  type PrivacyChannelStatus,
} from "./privacy-channel";
import { setRoomPrivacyChannelStatus } from "./room-privacy-channel-store";
import {
  previewAirlockRedaction,
  type AirlockRedactionPreview,
} from "./redaction-preview";
import {
  purgeVolatileAirlockMessages,
  recordVolatileAirlockMessage,
  useRoomVolatileAirlockMessages,
  useVolatileAirlockMessage,
  type VolatileAirlockMessageRecord,
} from "./volatile-airlock-store";

export interface ComposerPrivacyShieldStatus {
  readonly available: boolean;
  readonly attention: boolean;
  readonly hasDanger: boolean;
  readonly hasDirectDraftWarning: boolean;
  readonly isDirect: boolean;
  readonly isLocal: boolean;
  readonly isPaused: boolean;
  readonly isStrict: boolean;
  readonly labelText: string | null;
}

export interface ComposerPrivacyShieldProps {
  readonly tenantId: string;
  readonly roomId: string;
  readonly draftBody: string;
  readonly agentWorking?: boolean;
  readonly directAgentRuntime?: TeamHubTenantAgent["runtime"];
  readonly teamHubClient?: TeamHubClient;
  readonly hideTrigger?: boolean;
  readonly externalOpenNonce?: number;
  readonly onReplaceDraftBody?: (nextBody: string) => void;
  readonly onOpenJury?: (seedTopic?: string) => void;
  readonly onOverviewSync?: (
    overview: PrivacyRouterOverview | undefined,
  ) => void;
  readonly onChannelSync?: (channel: PrivacyChannelStatus) => void;
  readonly onDraftCheckerSync?: (
    checker:
      | ((
          body: string,
          channelOverride?: PrivacyChannelStatus,
        ) => AirlockRedactionPreview)
      | null,
  ) => void;
  readonly onStatusSync?: (status: ComposerPrivacyShieldStatus) => void;
  /** Optional injected client, computer ID, or channel override for tests. */
  readonly client?: PrivacyRouterClient;
  readonly computerId?: string;
  readonly channelOverride?: PrivacyChannelStatus;
}

function policyDescriptionMessage(mode: PrivacyPolicyMode) {
  switch (mode) {
    case "standard":
      return pr.policyDescStandard;
    case "strict":
      return pr.policyDescStrict;
    case "permissive":
      return pr.policyDescPermissive;
    case "off":
      return pr.policyDescOff;
  }
}

function RenderedDualViewText({
  preview,
  showOriginal,
}: {
  readonly preview: AirlockRedactionPreview;
  readonly showOriginal: boolean;
}) {
  return (
    <p className="whitespace-pre-wrap break-words font-mono text-[11px] leading-relaxed text-app-ink">
      {preview.segments.map((segment, index) => {
        if (segment.kind === "text") {
          return <span key={index}>{segment.text}</span>;
        }
        return (
          <span
            className={cn(
              "mx-0.5 inline-flex items-center rounded px-1 py-px font-medium",
              segment.blocked
                ? "bg-(--app-status-danger-surface) text-(--app-status-danger-text)"
                : showOriginal
                  ? "bg-(--app-status-warning-surface) text-(--app-status-warning-text)"
                  : "bg-(--app-status-success-surface) text-(--app-status-success-text)",
            )}
            key={index}
          >
            {showOriginal ? segment.raw : segment.placeholder}
          </span>
        );
      })}
    </p>
  );
}

/**
 * Compact dual-view draft banner mounted above the Room composer whenever the
 * unsent draft matches at least one Airlock rule or glossary term. On direct
 * channels (such as Antigravity), shows an honest amber pre-send reminder with
 * one-click in-place masking instead of pretending cloud proxy redaction exists.
 */
export function ComposerAirlockDraftBar({
  channel = { kind: "protected", via: "byok" },
  onMaskInDraft,
  onOpenShield,
  preview,
}: {
  readonly preview: AirlockRedactionPreview;
  readonly channel?: PrivacyChannelStatus;
  readonly onMaskInDraft?: (maskedText: string) => void;
  readonly onOpenShield?: () => void;
}) {
  const t = useT();
  const [pinnedOriginal, setPinnedOriginal] = useState(false);
  const [hovered, setHovered] = useState(false);

  if (channel.kind === "local" || preview.totalMasked <= 0) {
    return null;
  }
  const isDirect = channel.kind === "direct";
  if (!isDirect && preview.policyMode === "off") {
    return null;
  }

  const showOriginal = pinnedOriginal || hovered;
  const hasBlocked = !isDirect && preview.blockedCount > 0;
  const matchedCategories = ENTITY_CATEGORIES.filter(
    (cat) => (preview.entityCounts[cat] ?? 0) > 0,
  );

  return (
    <div
      className={cn(
        "mb-1.5 flex flex-col gap-1.5 rounded-xl border px-3 py-2 text-xs transition-colors",
        hasBlocked
          ? "border-(--app-status-danger-border) bg-(--app-status-danger-surface)"
          : isDirect
            ? "border-(--app-status-warning-border) bg-(--app-status-warning-surface)"
            : "border-(--app-status-success-border) bg-(--app-status-success-surface)",
      )}
      data-airlock-draft-bar="true"
      data-airlock-draft-mode={
        hasBlocked ? "blocked" : isDirect ? "direct-guard" : "protected"
      }
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex min-w-0 flex-wrap items-center gap-1.5 font-medium">
          <Icon
            className={
              hasBlocked
                ? "shrink-0 text-(--app-status-danger-text)"
                : isDirect
                  ? "shrink-0 text-(--app-status-warning-text)"
                  : "shrink-0 text-(--app-status-success-text)"
            }
            icon={hasBlocked || isDirect ? ShieldAlertIcon : ShieldCheckIcon}
            size={14}
          />
          <span
            className={cn(
              "tabular-nums",
              hasBlocked
                ? "text-(--app-status-danger-text)"
                : isDirect
                  ? "text-(--app-status-warning-text)"
                  : "text-(--app-status-success-text)",
            )}
          >
            {isDirect
              ? t(m.shieldDraftDirectWarning, {
                  count: preview.totalMasked,
                  runtime: channel.runtimeLabel,
                })
              : t(m.shieldDraftCount, { count: preview.totalMasked })}
            {hasBlocked
              ? ` · ${t(m.shieldDraftBlocked, { count: preview.blockedCount })}`
              : ""}
          </span>
          {matchedCategories.length > 0 ? (
            <span className="flex flex-wrap items-center gap-1">
              {matchedCategories.slice(0, 3).map((cat) => (
                <span
                  className="rounded-full bg-background/80 px-1.5 py-px text-[10px] font-medium text-app-ink tabular-nums"
                  key={cat}
                >
                  {t(categoryMessage(cat))} ×
                  {String(preview.entityCounts[cat] ?? 0)}
                </span>
              ))}
            </span>
          ) : null}
        </div>
        <div className="flex items-center gap-1.5">
          {isDirect && onMaskInDraft ? (
            <button
              className="rounded-full bg-foreground px-2.5 py-0.5 text-[11px] font-medium text-background transition-opacity hover:opacity-90 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              data-airlock-mask-draft="true"
              onClick={() => onMaskInDraft(preview.redactedText)}
              type="button"
            >
              {t(m.shieldDraftMaskInPlace)}
            </button>
          ) : null}
          <button
            aria-label={t(m.shieldBubbleToggleAria)}
            aria-pressed={pinnedOriginal}
            className="rounded-full border border-border bg-background/90 px-2 py-0.5 text-[11px] font-medium text-app-ink transition-colors hover:bg-background focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            data-airlock-draft-toggle="true"
            onClick={() => {
              setPinnedOriginal((prev) => !prev);
              setHovered(false);
            }}
            title={t(m.shieldHoverHint)}
            type="button"
          >
            {showOriginal ? t(m.shieldViewOriginal) : t(m.shieldViewCloud)}
          </button>
          {onOpenShield ? (
            <button
              className="text-[11px] font-medium text-app-muted underline-offset-2 hover:text-app-ink hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              onClick={onOpenShield}
              type="button"
            >
              {t(m.shieldDraftSettingsLink)}
            </button>
          ) : null}
        </div>
      </div>
      <div
        className="max-h-20 overflow-y-auto rounded-lg bg-background/80 px-2.5 py-1.5"
        data-airlock-draft-preview="true"
        onMouseEnter={() => setHovered(true)}
        onMouseLeave={() => setHovered(false)}
      >
        <RenderedDualViewText preview={preview} showOriginal={showOriginal} />
      </div>
      {preview.truncatedScan ? (
        <span className="text-[10px] text-app-muted">
          {t(m.shieldDraftTruncated)}
        </span>
      ) : null}
    </div>
  );
}

function SentRecordDualRow({
  record,
}: {
  readonly record: VolatileAirlockMessageRecord;
}) {
  const t = useT();
  const [pinnedOriginal, setPinnedOriginal] = useState(false);
  const [hovered, setHovered] = useState(false);
  const showOriginal = pinnedOriginal || hovered;

  return (
    <div className="flex flex-col gap-1 rounded-lg border border-border/80 bg-muted/30 p-2 text-[11px]">
      <div className="flex items-center justify-between gap-2">
        <span className="font-medium text-(--app-status-success-text) tabular-nums">
          {t(m.shieldBubbleBadge, { count: record.totalMasked })}
        </span>
        <button
          aria-pressed={pinnedOriginal}
          className="rounded-full border border-border bg-background px-2 py-px text-[10px] font-medium text-app-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          data-airlock-sent-toggle="true"
          onClick={() => {
            setPinnedOriginal((prev) => !prev);
            setHovered(false);
          }}
          type="button"
        >
          {showOriginal ? t(m.shieldViewOriginal) : t(m.shieldViewCloud)}
        </button>
      </div>
      <p
        className="line-clamp-3 whitespace-pre-wrap break-words font-mono text-[11px] text-app-muted"
        data-airlock-sent-preview="true"
        onMouseEnter={() => setHovered(true)}
        onMouseLeave={() => setHovered(false)}
      >
        {showOriginal ? record.originalText : record.redactedText}
      </p>
    </div>
  );
}

/**
 * Subtle hover/click badge attached to a human user's own sent bubble when the
 * volatile in-RAM store holds an Airlock redaction snapshot for that message.
 */
export function MessageAirlockDualViewBadge({
  messageId,
}: {
  readonly messageId: string;
}) {
  const record = useVolatileAirlockMessage(messageId);
  const t = useT();
  const [pinnedCloud, setPinnedCloud] = useState(false);
  const [hovered, setHovered] = useState(false);

  if (!record) return null;

  const showCloudView = hovered || pinnedCloud;

  return (
    <div
      className="mt-1 flex max-w-full flex-col items-end gap-1"
      data-airlock-message-badge={messageId}
      onMouseEnter={() => setHovered(true)}
      onMouseLeave={() => setHovered(false)}
    >
      <button
        aria-label={t(m.shieldBubbleToggleAria)}
        aria-pressed={pinnedCloud}
        className="inline-flex items-center gap-1 rounded-full border border-(--app-status-success-border) bg-(--app-status-success-surface) px-2 py-0.5 text-[10px] font-medium text-(--app-status-success-text) tabular-nums transition-colors hover:brightness-95 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
        onClick={() => setPinnedCloud((prev) => !prev)}
        title={t(m.shieldBubbleHoverPrompt)}
        type="button"
      >
        <Icon icon={ShieldCheckIcon} size={11} />
        <span>{t(m.shieldBubbleBadge, { count: record.totalMasked })}</span>
        <span className="opacity-75">
          · {showCloudView ? t(m.shieldViewCloud) : t(m.shieldViewOriginal)}
        </span>
      </button>
      {showCloudView ? (
        <div
          className="w-full max-w-md rounded-xl border border-(--app-status-success-border) bg-popover px-3 py-2 text-left text-xs text-app-ink shadow-sm"
          data-airlock-message-cloud-preview="true"
        >
          <div className="mb-1 text-[10px] font-semibold uppercase tracking-wide text-(--app-status-success-text)">
            {t(m.shieldBubbleCloudTag)}
          </div>
          <p className="whitespace-pre-wrap break-words font-mono text-[11px] leading-relaxed text-app-ink">
            {record.redactedText}
          </p>
        </div>
      ) : null}
    </div>
  );
}

/**
 * Wrapper that computes the redaction preview inside the lazy chunk so the main
 * room composer chunk does not eagerly bundle detector regexes.
 */
export function ComposerLiveAirlockBar({
  channel = { kind: "mixed" },
  draftBody,
  onMaskInDraft,
  overview,
}: {
  readonly draftBody: string;
  readonly overview: PrivacyRouterOverview;
  readonly channel?: PrivacyChannelStatus;
  readonly onMaskInDraft?: (maskedText: string) => void;
}) {
  const policyMode = overview?.policy?.mode ?? "off";
  const blockCategories = overview?.policy?.block_categories;
  const glossary = overview?.glossary;
  const forceScan = channel.kind === "direct";
  const preview = useMemo(
    () =>
      previewAirlockRedaction(draftBody, {
        policyMode,
        glossary,
        blockCategories,
        forceScan,
      }),
    [blockCategories, draftBody, forceScan, glossary, policyMode],
  );
  return (
    <ComposerAirlockDraftBar
      channel={channel}
      onMaskInDraft={onMaskInDraft}
      preview={preview}
    />
  );
}

/**
 * Records a volatile in-RAM redaction snapshot for a committed outgoing human
 * message only when the active channel actually routes through Privacy Airlock.
 */
export function recordSentAirlockPreview(input: {
  readonly messageId: string;
  readonly roomId: string;
  readonly originalText: string;
  readonly overview: PrivacyRouterOverview;
  readonly channel?: PrivacyChannelStatus;
}): void {
  const channelKind = input.channel?.kind ?? "protected";
  if (channelKind === "local" || channelKind === "direct") return;
  const policyMode = input.overview?.policy?.mode ?? "off";
  if (policyMode === "off" || !input.originalText) return;
  const preview = previewAirlockRedaction(input.originalText, {
    policyMode,
    glossary: input.overview?.glossary,
    blockCategories: input.overview?.policy?.block_categories,
  });
  recordVolatileAirlockMessage({
    messageId: input.messageId,
    roomId: input.roomId,
    originalText: input.originalText,
    preview,
  });
}

function useResolvedPrivacyChannel({
  channelOverride,
  computerId,
  directAgentRuntime,
  teamHubClient,
  tenantId,
}: {
  readonly channelOverride?: PrivacyChannelStatus;
  readonly computerId?: string;
  readonly directAgentRuntime?: TeamHubTenantAgent["runtime"];
  readonly teamHubClient?: TeamHubClient;
  readonly tenantId: string;
}): PrivacyChannelStatus {
  const effectiveComputerId =
    directAgentRuntime?.placement?.type === "local"
      ? (directAgentRuntime.placement.computer_id ?? computerId ?? "")
      : (computerId ?? "");

  const queryGateway = Boolean(
    !channelOverride &&
    teamHubClient &&
    effectiveComputerId &&
    needsGatewayStatusForChannel(directAgentRuntime),
  );
  const queryModelSource = Boolean(
    !channelOverride &&
    teamHubClient &&
    effectiveComputerId &&
    needsModelSourceForChannel(directAgentRuntime),
  );

  const gatewayQuery = useQuery({
    enabled: queryGateway,
    queryFn: ({ signal }) =>
      teamHubClient
        ? fetchLocalGatewayStatus(
            teamHubClient,
            tenantId,
            effectiveComputerId,
            {
              signal,
            },
          )
        : Promise.resolve(undefined),
    queryKey: localGatewayQueryKey(tenantId, effectiveComputerId),
    refetchOnWindowFocus: false,
    retry: false,
    staleTime: 30_000,
  });

  const modelSourceQuery = useQuery({
    enabled: queryModelSource,
    queryFn: ({ signal }) =>
      teamHubClient
        ? teamHubData(
            teamHubClient.api.GET(
              "/v0/tenants/{tenantId}/local-computers/{computerId}/model-source",
              {
                params: {
                  path: { computerId: effectiveComputerId, tenantId },
                },
                signal,
              },
            ),
          )
        : Promise.resolve(undefined),
    queryKey: modelSourceQueryKey(tenantId, effectiveComputerId),
    refetchOnWindowFocus: false,
    retry: false,
    staleTime: 60_000,
  });

  return useMemo(() => {
    if (channelOverride) return channelOverride;
    const gatewayStatus =
      gatewayQuery.data?.supported !== false
        ? gatewayQuery.data?.status
        : undefined;
    const modelSourceMode = modelSourceQuery.data?.status?.mode;
    return resolvePrivacyChannelStatus({
      directAgentRuntime,
      gatewayStatus,
      modelSourceMode,
    });
  }, [
    channelOverride,
    directAgentRuntime,
    gatewayQuery.data?.status,
    gatewayQuery.data?.supported,
    modelSourceQuery.data?.status?.mode,
  ]);
}

/**
 * Quiet, ambient composer Privacy Shield trigger and focused single-card
 * Privacy Protection popover. Stays a calm borderless icon when idle and
 * expands cleanly only when the draft contains sensitive entities, a high-risk
 * request needs review, or protection is paused on a protected channel.
 */
export function ComposerPrivacyShield({
  agentWorking = false,
  channelOverride,
  client: clientOverride,
  computerId: computerIdProp,
  directAgentRuntime,
  draftBody,
  externalOpenNonce = 0,
  hideTrigger = false,
  onChannelSync,
  onDraftCheckerSync,
  onOverviewSync,
  onReplaceDraftBody,
  onStatusSync,
  roomId,
  teamHubClient,
  tenantId,
}: ComposerPrivacyShieldProps) {
  const t = useT();
  const dialogId = useId();
  const containerRef = useRef<HTMLDivElement>(null);
  const popoverRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);

  const [open, setOpen] = useState(false);
  const lastExternalOpenNonceRef = useRef(externalOpenNonce);
  useEffect(() => {
    if (
      externalOpenNonce > 0 &&
      externalOpenNonce !== lastExternalOpenNonceRef.current
    ) {
      lastExternalOpenNonceRef.current = externalOpenNonce;
      setOpen((current) => !current);
    }
  }, [externalOpenNonce]);
  const [popoverStyle, setPopoverStyle] = useState<CSSProperties | undefined>(
    undefined,
  );
  const [draftShowOriginal, setDraftShowOriginal] = useState(false);
  const [draftHovered, setDraftHovered] = useState(false);
  const [newTerm, setNewTerm] = useState("");
  const [newCategory, setNewCategory] = useState<EntityCategory>("COMPANY");
  const [confirmPurgeOpen, setConfirmPurgeOpen] = useState(false);
  const [pendingDowngradeMode, setPendingDowngradeMode] = useState<
    "permissive" | "off" | null
  >(null);
  const [lastRemovedGlossaryEntry, setLastRemovedGlossaryEntry] =
    useState<GlossaryEntry | null>(null);
  const [mutationError, setMutationError] = useState<string | null>(null);
  const submittingDecisionIdsRef = useRef(new Set<string>());
  const purgeInFlightRef = useRef(false);

  const activeComputer = useActiveComputer({
    tenantIdOverride: tenantId,
    computerIdOverride: computerIdProp,
  });
  const computerId =
    computerIdProp ??
    activeComputer.computerId ??
    (clientOverride ? "injected" : undefined);
  const queryComputerScope = computerId ?? "";

  useEffect(() => {
    setMutationError(null);
    setLastRemovedGlossaryEntry(null);
    setPendingDowngradeMode(null);
    setConfirmPurgeOpen(false);
  }, [queryComputerScope, tenantId]);

  const enterprisePolicyQuery = useQuery({
    ...(teamHubClient && tenantId
      ? enterpriseSecurityPolicyQueryOptions(teamHubClient, tenantId)
      : {
          queryKey: [
            "enterprise",
            "disabled",
            "composer-privacy-shield",
          ] as const,
          queryFn: async () => null,
        }),
    enabled: Boolean(teamHubClient && tenantId),
    retry: false,
  });
  const enterpriseLock = useMemo(
    () => extractEffectivePrivacyPolicyLock(enterprisePolicyQuery.data),
    [enterprisePolicyQuery.data],
  );
  const orgLockedTerms = useMemo(
    () =>
      new Set(
        (enterpriseLock?.active ? enterpriseLock.orgGlossary : []).map(
          (entry) => entry.term.toLowerCase(),
        ),
      ),
    [enterpriseLock],
  );

  const client = useMemo(
    () =>
      clientOverride ??
      createPrivacyRouterClient({
        tenantId,
        computerId: queryComputerScope,
      }),
    [clientOverride, queryComputerScope, tenantId],
  );

  const channel = useResolvedPrivacyChannel({
    channelOverride,
    computerId,
    directAgentRuntime,
    teamHubClient,
    tenantId,
  });

  const overviewQuery = usePrivacyRouterOverview(
    client,
    tenantId,
    queryComputerScope,
    Boolean(computerId),
    {
      refetchInterval: agentWorking && channel.kind !== "local" ? 2_500 : false,
    },
  );
  const updatePolicy = useUpdatePrivacyPolicyMutation(
    client,
    tenantId,
    queryComputerScope,
  );
  const updateGlossary = useUpdateGlossaryMutation(
    client,
    tenantId,
    queryComputerScope,
  );
  const purgeSession = usePurgePrivacySessionMutation(
    client,
    tenantId,
    queryComputerScope,
  );
  const submitDecision = useSubmitAirlockDecisionMutation(
    client,
    tenantId,
    queryComputerScope,
  );

  const overview = overviewQuery.data;
  useEffect(() => {
    onOverviewSync?.(overview);
  }, [onOverviewSync, overview]);

  useEffect(() => {
    onChannelSync?.(channel);
  }, [channel, onChannelSync]);

  useEffect(() => {
    setRoomPrivacyChannelStatus(roomId, channel);
    return () => {
      setRoomPrivacyChannelStatus(roomId, null);
    };
  }, [channel, roomId]);

  const recentSent = useRoomVolatileAirlockMessages(roomId);

  const draftPolicyMode = overview?.policy?.mode ?? "off";
  const draftBlockCategories = overview?.policy?.block_categories;
  const checkDraft = useCallback(
    (
      body: string,
      targetChannelOverride?: PrivacyChannelStatus,
    ): AirlockRedactionPreview => {
      const activeChannel = targetChannelOverride ?? channel;
      return activeChannel.kind === "local"
        ? {
            policyMode: draftPolicyMode,
            segments: [],
            redactedText: body,
            totalMasked: 0,
            blockedCount: 0,
            entityCounts: {},
            truncatedScan: false,
          }
        : previewAirlockRedaction(body, {
            policyMode: draftPolicyMode,
            glossary: overview?.glossary,
            blockCategories: draftBlockCategories,
            forceScan: activeChannel.kind === "direct",
          });
    },
    [channel, draftBlockCategories, draftPolicyMode, overview?.glossary],
  );

  useEffect(() => {
    onDraftCheckerSync?.(checkDraft);
    return () => {
      onDraftCheckerSync?.(null);
    };
  }, [checkDraft, onDraftCheckerSync]);

  const draftPreview = useMemo(
    () => checkDraft(draftBody),
    [checkDraft, draftBody],
  );

  useEffect(() => {
    if (!onStatusSync) return;
    if (!overview) {
      onStatusSync({
        available: false,
        attention: false,
        hasDanger: false,
        hasDirectDraftWarning: false,
        isDirect: channel.kind === "direct",
        isLocal: channel.kind === "local",
        isPaused: false,
        isStrict: false,
        labelText: null,
      });
      return;
    }
    const mode = overview.policy?.mode ?? "standard";
    const pendingTotal = Array.isArray(overview.pending_decisions)
      ? overview.pending_decisions.length
      : 0;
    const off = mode === "off";
    const direct = channel.kind === "direct";
    const local = channel.kind === "local";
    const danger =
      pendingTotal > 0 ||
      (!local && !direct && !off && draftPreview.blockedCount > 0);
    const directWarning = direct && draftPreview.totalMasked > 0;
    const paused = !local && !direct && off;
    const strict = !local && !direct && mode === "strict";
    const labelText = danger
      ? pendingTotal > 0
        ? t(m.shieldTriggerPending, { count: pendingTotal })
        : t(m.shieldDraftBlocked, { count: draftPreview.blockedCount })
      : directWarning
        ? t(m.shieldTriggerDirectWarn, { count: draftPreview.totalMasked })
        : paused
          ? t(m.shieldTriggerOff)
          : null;
    onStatusSync({
      available: true,
      attention: danger || directWarning,
      hasDanger: danger,
      hasDirectDraftWarning: directWarning,
      isDirect: direct,
      isLocal: local,
      isPaused: paused,
      isStrict: strict,
      labelText,
    });
  }, [channel, draftPreview, onStatusSync, overview, t]);

  useEffect(() => {
    if (!open) return;

    function handleKeyDown(event: KeyboardEvent) {
      if (event.isComposing || event.keyCode === 229) return;
      if (document.querySelector("dialog[open]")) return;
      if (event.key === "Escape" && !event.defaultPrevented) {
        event.preventDefault();
        setOpen(false);
        triggerRef.current?.focus();
      }
    }

    function handlePointerDown(event: MouseEvent) {
      if (document.querySelector("dialog[open]")) return;
      const target = event.target;
      if (
        target instanceof Node &&
        containerRef.current &&
        !containerRef.current.contains(target) &&
        !(target instanceof Element && target.closest("[data-select-portal]"))
      ) {
        setOpen(false);
      }
    }

    document.addEventListener("keydown", handleKeyDown);
    document.addEventListener("mousedown", handlePointerDown);
    return () => {
      document.removeEventListener("keydown", handleKeyDown);
      document.removeEventListener("mousedown", handlePointerDown);
    };
  }, [open]);

  useLayoutEffect(() => {
    if (!open) {
      setPopoverStyle(undefined);
      return;
    }

    function updatePosition() {
      if (typeof window === "undefined" || window.innerWidth < 640) {
        setPopoverStyle(undefined);
        return;
      }
      const container = containerRef.current;
      const popover = popoverRef.current;
      if (!container || !popover) return;
      const containerRect = container.getBoundingClientRect();
      if (containerRect.width === 0 && containerRect.height === 0) {
        return;
      }
      const viewportMargin = 16;
      const boundaryEl = container.closest<HTMLElement>(
        ".message-composer-box, .room-chat-column",
      );
      const boundaryRect = boundaryEl?.getBoundingClientRect();
      const activeBoundary =
        boundaryRect && boundaryRect.width > 0 ? boundaryRect : undefined;
      const minLeft = activeBoundary
        ? Math.max(viewportMargin, activeBoundary.left)
        : viewportMargin;
      const maxRight = activeBoundary
        ? Math.min(window.innerWidth - viewportMargin, activeBoundary.right)
        : window.innerWidth - viewportMargin;
      const availableWidth = Math.max(240, maxRight - minLeft);
      const targetWidth = Math.min(368, availableWidth);
      const clampedLeft = Math.max(
        minLeft,
        Math.min(containerRect.left, maxRight - targetWidth),
      );
      const offsetLeft = Math.round(clampedLeft - containerRect.left);
      setPopoverStyle({
        left: `${String(offsetLeft)}px`,
        width: `${String(Math.round(targetWidth))}px`,
        maxWidth: `${String(Math.round(availableWidth))}px`,
      });
    }

    updatePosition();
    window.addEventListener("resize", updatePosition);
    return () => {
      window.removeEventListener("resize", updatePosition);
    };
  }, [open]);

  if (!computerId || !overview) {
    return null;
  }

  const pendingDecisions = Array.isArray(overview.pending_decisions)
    ? overview.pending_decisions
    : [];
  const glossary = Array.isArray(overview.glossary) ? overview.glossary : [];
  const policy = overview.policy ?? {
    mode: "standard" as const,
    block_categories: [],
    max_high_risk_before_block: 0,
    local_classifier_enabled: false,
  };
  const sessionAudit = overview.session_audit ?? {
    entity_counts: {},
    session_id: "",
    total_masked: 0,
    total_rehydrated: 0,
    total_requests: 0,
    pseudonymized_count: 0,
    blocked_count: 0,
    allowed_count: 0,
    last_activity: "",
  };
  const pendingCount = pendingDecisions.length;
  const isOff = policy.mode === "off";
  const isDirect = channel.kind === "direct";
  const isLocal = channel.kind === "local";
  const hasDanger =
    pendingCount > 0 ||
    (!isLocal && !isDirect && !isOff && draftPreview.blockedCount > 0);
  const hasDirectDraftWarning = isDirect && draftPreview.totalMasked > 0;
  const hasProtectedDraftMatch =
    !isLocal && !isDirect && !isOff && draftPreview.totalMasked > 0;
  const isPausedOnProtected = !isLocal && !isDirect && isOff;
  const hasActiveSignal =
    hasDanger || hasDirectDraftWarning || hasProtectedDraftMatch;
  const isExpanded = hasActiveSignal || isPausedOnProtected;

  if (!open && (hideTrigger || !hasActiveSignal)) {
    return null;
  }

  const effectiveDraftOriginal = draftShowOriginal || draftHovered;
  const recentBackendEvents = Array.isArray(overview.recent_events)
    ? overview.recent_events
    : [];
  const activeSessionCategories = ENTITY_CATEGORIES.filter(
    (category) => (sessionAudit.entity_counts?.[category] ?? 0) > 0,
  );
  const hasSessionHistory =
    sessionAudit.total_masked > 0 ||
    sessionAudit.total_rehydrated > 0 ||
    recentBackendEvents.length > 0 ||
    recentSent.length > 0;
  const monthSavedUsd = overview.savings?.month_saved_usd ?? 0;

  const triggerTooltip = isPausedOnProtected
    ? t(m.shieldTriggerTooltipOff)
    : isLocal
      ? t(m.shieldTriggerTooltipLocal)
      : isDirect
        ? t(m.shieldTriggerTooltipDirect, { runtime: channel.runtimeLabel })
        : channel.kind === "protected"
          ? t(m.shieldTriggerTooltipProtected)
          : t(m.shieldTriggerTooltipMixed);

  const triggerLabelText = hasDanger
    ? pendingCount > 0
      ? t(m.shieldTriggerPending, { count: pendingCount })
      : t(m.shieldDraftBlocked, { count: draftPreview.blockedCount })
    : hasDirectDraftWarning
      ? t(m.shieldTriggerDirectWarn, { count: draftPreview.totalMasked })
      : hasProtectedDraftMatch
        ? t(m.shieldTriggerMasked, { count: draftPreview.totalMasked })
        : isPausedOnProtected
          ? t(m.shieldTriggerOff)
          : null;

  const triggerIcon =
    hasDanger || hasDirectDraftWarning || isPausedOnProtected
      ? ShieldAlertIcon
      : isDirect
        ? Shield01Icon
        : ShieldCheckIcon;

  const channelBanner = isPausedOnProtected
    ? {
        tone: "danger" as const,
        icon: ShieldAlertIcon,
        title: t(m.shieldChannelOffTitle),
        body: t(m.shieldChannelOffBody),
      }
    : isLocal
      ? {
          tone: "success" as const,
          icon: ShieldCheckIcon,
          title: t(m.shieldChannelLocalTitle),
          body: t(m.shieldChannelLocalBody),
        }
      : isDirect
        ? {
            tone: "warning" as const,
            icon: ShieldAlertIcon,
            title: t(m.shieldChannelDirectTitle, {
              runtime: channel.runtimeLabel,
            }),
            body: t(m.shieldChannelDirectBody, {
              runtime: channel.runtimeLabel,
            }),
          }
        : channel.kind === "protected"
          ? {
              tone: "success" as const,
              icon: ShieldCheckIcon,
              title: t(m.shieldChannelProtectedTitle),
              body: t(m.shieldChannelProtectedBody),
            }
          : {
              tone: "success" as const,
              icon: ShieldCheckIcon,
              title: t(m.shieldChannelMixedTitle),
              body: t(m.shieldChannelMixedBody),
            };

  function isModeLockedByOrg(modeOption: PrivacyPolicyMode): boolean {
    if (!enterpriseLock?.active) return false;
    return (
      enterpriseLock.privacyAirlockLocked ||
      !isPrivacyModeAllowedByOrgFloor(modeOption, enterpriseLock.minMode)
    );
  }

  function isGlossaryTermLockedByOrg(term: string): boolean {
    return orgLockedTerms.has(term.toLowerCase());
  }

  function handleSelectPolicyMode(next: PrivacyPolicyMode) {
    if (next === policy.mode) return;
    setMutationError(null);
    if (isModeLockedByOrg(next)) {
      setMutationError(
        t(enterpriseMessages.privacyLockDowngradeBlocked, {
          floor: enterpriseLock?.minMode ?? "strict",
        }),
      );
      return;
    }
    if (isPolicyDowngrade(policy.mode, next)) {
      setPendingDowngradeMode(next);
      return;
    }
    updatePolicy.mutate(
      { mode: next },
      {
        onError: (err) =>
          setMutationError(errorMessage(err) || t(uxm.shieldMutationFailed)),
      },
    );
  }

  function handleConfirmPolicyDowngrade() {
    if (!pendingDowngradeMode) return;
    const targetMode = pendingDowngradeMode;
    setPendingDowngradeMode(null);
    setMutationError(null);
    if (isModeLockedByOrg(targetMode)) {
      setMutationError(
        t(enterpriseMessages.privacyLockDowngradeBlocked, {
          floor: enterpriseLock?.minMode ?? "strict",
        }),
      );
      return;
    }
    updatePolicy.mutate(
      { mode: targetMode },
      {
        onError: (err) =>
          setMutationError(errorMessage(err) || t(uxm.shieldMutationFailed)),
      },
    );
  }

  function handleAddGlossaryTerm() {
    const trimmed = newTerm.trim();
    if (trimmed.length < 2) return;
    setMutationError(null);
    const exists = glossary.some(
      (entry) => entry.term.toLowerCase() === trimmed.toLowerCase(),
    );
    if (exists) {
      setNewTerm("");
      return;
    }
    if (
      lastRemovedGlossaryEntry?.term.toLowerCase() === trimmed.toLowerCase()
    ) {
      setLastRemovedGlossaryEntry(null);
    }
    updateGlossary.mutate(
      [...glossary, { term: trimmed, category: newCategory, whole_word: true }],
      {
        onSuccess: () => setNewTerm(""),
        onError: (err) =>
          setMutationError(errorMessage(err) || t(uxm.shieldMutationFailed)),
      },
    );
  }

  function handleRemoveGlossaryTerm(entry: GlossaryEntry) {
    setMutationError(null);
    if (isGlossaryTermLockedByOrg(entry.term)) {
      setMutationError(t(enterpriseMessages.privacyLockGlossaryLockedHint));
      return;
    }
    updateGlossary.mutate(
      glossary.filter((current) => current.term !== entry.term),
      {
        onSuccess: () => setLastRemovedGlossaryEntry(entry),
        onError: (err) =>
          setMutationError(errorMessage(err) || t(uxm.shieldMutationFailed)),
      },
    );
  }

  function handleUndoRemoveGlossaryTerm() {
    if (!lastRemovedGlossaryEntry) return;
    const restored = lastRemovedGlossaryEntry;
    setMutationError(null);
    const alreadyPresent = glossary.some(
      (entry) => entry.term.toLowerCase() === restored.term.toLowerCase(),
    );
    if (alreadyPresent) {
      setLastRemovedGlossaryEntry(null);
      return;
    }
    updateGlossary.mutate([...glossary, restored], {
      onSuccess: () => setLastRemovedGlossaryEntry(null),
      onError: (err) =>
        setMutationError(errorMessage(err) || t(uxm.shieldMutationFailed)),
    });
  }

  function handleSubmitDecision(
    decisionId: string,
    choice: "pseudonymize_and_send" | "fallback_local" | "abort",
  ) {
    if (submittingDecisionIdsRef.current.has(decisionId)) return;
    submittingDecisionIdsRef.current.add(decisionId);
    setMutationError(null);
    submitDecision.mutate(
      { decisionId, choice },
      {
        onError: (err) =>
          setMutationError(errorMessage(err) || t(uxm.shieldDecisionFailed)),
        onSettled: () => {
          submittingDecisionIdsRef.current.delete(decisionId);
        },
      },
    );
  }

  function handleConfirmPurgeSession() {
    if (purgeInFlightRef.current || purgeSession.isPending) return;
    purgeInFlightRef.current = true;
    setMutationError(null);
    purgeSession.mutate(sessionAudit.session_id, {
      onSuccess: () => {
        purgeVolatileAirlockMessages();
        setConfirmPurgeOpen(false);
      },
      onError: (err) => {
        setConfirmPurgeOpen(false);
        setMutationError(errorMessage(err) || t(uxm.shieldPurgeFailed));
      },
      onSettled: () => {
        purgeInFlightRef.current = false;
      },
    });
  }

  const quickPolicyModes: readonly PrivacyPolicyMode[] =
    policy.mode === "permissive"
      ? ["standard", "strict", "permissive", "off"]
      : ["standard", "strict", "off"];

  return (
    <div
      className={cn(
        "relative inline-flex max-w-full shrink-0",
        hideTrigger && "size-0",
      )}
      ref={containerRef}
    >
      {!hideTrigger ? (
        <button
          aria-controls={open ? dialogId : undefined}
          aria-expanded={open}
          aria-haspopup="dialog"
          aria-label={t(m.shieldTriggerAria)}
          className={cn(
            "inline-flex h-7 max-w-full items-center justify-center rounded-full text-[11px] font-medium whitespace-nowrap transition-colors duration-150 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
            isExpanded
              ? cn(
                  "gap-1.5 border px-2",
                  hasDanger
                    ? "border-(--app-status-danger-border) bg-(--app-status-danger-surface) text-(--app-status-danger-text)"
                    : hasDirectDraftWarning
                      ? "border-(--app-status-warning-border) bg-(--app-status-warning-surface) text-(--app-status-warning-text)"
                      : isPausedOnProtected
                        ? "border-border bg-muted/60 text-app-muted hover:text-app-ink"
                        : "border-(--app-status-success-border) bg-(--app-status-success-surface) text-(--app-status-success-text)",
                )
              : cn(
                  "w-7 border-0 bg-transparent hover:bg-muted/70",
                  open && "bg-muted/80",
                  isDirect
                    ? "text-app-muted/75 hover:text-app-ink"
                    : isLocal
                      ? "text-app-muted/85 hover:text-app-ink"
                      : "text-(--app-status-success-text)/80 hover:text-(--app-status-success-text)",
                ),
          )}
          data-composer-privacy-shield-state={
            isExpanded ? "active" : isDirect ? "ambient-direct" : "ambient"
          }
          data-composer-privacy-shield-trigger="true"
          onClick={() => setOpen((current) => !current)}
          ref={triggerRef}
          title={triggerTooltip}
          type="button"
        >
          <Icon className="shrink-0" icon={triggerIcon} size={14} />
          {triggerLabelText ? (
            <span className="truncate tabular-nums">{triggerLabelText}</span>
          ) : null}
        </button>
      ) : null}

      {open ? (
        <div
          aria-label={t(m.shieldPopoverTitle)}
          className="fixed inset-x-3 bottom-20 z-40 flex max-h-[min(34rem,calc(100dvh-7rem))] flex-col gap-3 overflow-y-auto rounded-2xl border border-border bg-popover p-4 text-app-ink shadow-xl sm:absolute sm:inset-x-auto sm:bottom-[calc(100%+8px)] sm:left-0 sm:w-[min(23rem,calc(100vw-2rem))] sm:max-w-[min(23rem,calc(100vw-2rem))]"
          data-composer-privacy-shield-popover="true"
          id={dialogId}
          ref={popoverRef}
          role="dialog"
          style={popoverStyle}
        >
          {/* Header */}
          <div className="flex items-center justify-between gap-2">
            <div className="flex min-w-0 items-center gap-2">
              <Icon
                className={
                  channelBanner.tone === "danger"
                    ? "shrink-0 text-(--app-status-danger-text)"
                    : channelBanner.tone === "warning"
                      ? "shrink-0 text-(--app-status-warning-text)"
                      : "shrink-0 text-(--app-status-success-text)"
                }
                icon={channelBanner.icon}
                size={16}
              />
              <h2 className="truncate text-sm font-semibold text-app-ink">
                {t(m.shieldPopoverTitle)}
              </h2>
            </div>
            <Button
              aria-label={t(commonMessages.close)}
              data-voice-close
              onClick={() => {
                setOpen(false);
                triggerRef.current?.focus();
              }}
              size="compactIcon"
              tone="ghost"
            >
              <Icon icon={Cancel01Icon} size={14} />
            </Button>
          </div>

          {/* Honest Channel Status Banner */}
          <div
            className={cn(
              "flex items-start gap-2.5 rounded-xl border px-3 py-2.5 text-xs",
              channelBanner.tone === "danger"
                ? "border-(--app-status-danger-border) bg-(--app-status-danger-surface)"
                : channelBanner.tone === "warning"
                  ? "border-(--app-status-warning-border) bg-(--app-status-warning-surface)"
                  : "border-(--app-status-success-border) bg-(--app-status-success-surface)",
            )}
            data-privacy-channel-banner={channel.kind}
          >
            <Icon
              className={cn(
                "mt-0.5 shrink-0",
                channelBanner.tone === "danger"
                  ? "text-(--app-status-danger-text)"
                  : channelBanner.tone === "warning"
                    ? "text-(--app-status-warning-text)"
                    : "text-(--app-status-success-text)",
              )}
              icon={channelBanner.icon}
              size={15}
            />
            <div className="min-w-0 flex-1">
              <p className="font-semibold text-app-ink">
                {channelBanner.title}
              </p>
              <p className="mt-0.5 text-[11px] leading-relaxed text-app-muted">
                {channelBanner.body}
              </p>
            </div>
          </div>

          {/* Enterprise Organization Policy Lock Indicator */}
          {enterpriseLock?.active ? (
            <div
              className="flex items-start gap-2 rounded-xl border border-border bg-muted/45 px-3 py-2 text-[11px] text-app-ink"
              data-privacy-org-lock="true"
              role="status"
            >
              <Icon
                className="mt-0.5 shrink-0 text-app-muted"
                icon={LockIcon}
                size={13}
              />
              <div className="min-w-0 flex-1">
                <p className="font-semibold text-app-ink">
                  {t(enterpriseMessages.privacyLockBannerTitle)}
                </p>
                <p className="mt-0.5 text-app-muted">
                  {t(enterpriseMessages.privacyLockBannerDescription, {
                    version: enterpriseLock.policyVersion,
                  })}
                </p>
              </div>
            </div>
          ) : null}

          {mutationError ? (
            <div data-privacy-shield-error="true">
              <FormFeedback tone="danger">{mutationError}</FormFeedback>
            </div>
          ) : null}

          {/* Pending High-Risk Decisions */}
          {pendingDecisions.length > 0 ? (
            <section
              aria-label={t(pr.shieldPendingTitle)}
              className="flex flex-col gap-2 rounded-xl border border-destructive/30 bg-(--app-status-danger-surface) p-3"
              data-privacy-decision-card="true"
            >
              <div className="flex items-center gap-2">
                <Icon
                  className="shrink-0 text-destructive"
                  icon={ShieldAlertIcon}
                  size={15}
                />
                <div className="min-w-0 flex-1">
                  <p className="text-xs font-semibold text-app-ink">
                    {t(pr.shieldPendingTitle)}
                  </p>
                  <p className="text-[11px] text-app-muted">
                    {t(pr.shieldPendingDescription)}
                  </p>
                </div>
              </div>
              {pendingDecisions.map((decision) => (
                <div
                  className="flex flex-col gap-2 rounded-lg bg-app-surface p-2.5 shadow-outline"
                  key={decision.decision_id}
                >
                  <div className="flex flex-wrap items-center gap-1.5">
                    {ENTITY_CATEGORIES.filter(
                      (cat) => (decision.entity_counts?.[cat] ?? 0) > 0,
                    ).map((cat) => (
                      <StatusPill key={cat} tone="danger">
                        {t(categoryMessage(cat))} ×
                        {String(decision.entity_counts?.[cat] ?? 0)}
                      </StatusPill>
                    ))}
                  </div>
                  <div className="flex flex-wrap items-center gap-1.5">
                    <Button
                      data-voice-risk="never"
                      disabled={submitDecision.isPending}
                      onClick={() =>
                        handleSubmitDecision(
                          decision.decision_id,
                          "pseudonymize_and_send",
                        )
                      }
                      size="compact"
                      tone="primary"
                    >
                      {t(pr.decisionPseudonymizeAndSend)}
                    </Button>
                    <Button
                      data-voice-risk="confirm"
                      disabled={submitDecision.isPending}
                      onClick={() =>
                        handleSubmitDecision(
                          decision.decision_id,
                          "fallback_local",
                        )
                      }
                      size="compact"
                      tone="secondary"
                    >
                      {t(pr.decisionFallbackLocal)}
                    </Button>
                    <Button
                      data-voice-risk="never"
                      disabled={submitDecision.isPending}
                      onClick={() =>
                        handleSubmitDecision(decision.decision_id, "abort")
                      }
                      size="compact"
                      tone="danger"
                    >
                      {t(pr.decisionAbort)}
                    </Button>
                  </div>
                </div>
              ))}
            </section>
          ) : null}

          {/* Protection Level Segmented Control */}
          <section className="flex flex-col gap-1.5">
            <span className="text-xs font-medium text-app-ink">
              {t(pr.policyLevelLabel)}
            </span>
            <div
              aria-label={t(pr.shieldPolicyModeAria)}
              className="grid gap-1 rounded-xl bg-muted/70 p-1"
              role="group"
              style={{
                gridTemplateColumns: `repeat(${String(quickPolicyModes.length)}, minmax(0, 1fr))`,
              }}
            >
              {quickPolicyModes.map((modeOption) => {
                const selected = policy.mode === modeOption;
                const lockedByOrg = isModeLockedByOrg(modeOption) && !selected;
                const voiceRisk =
                  modeOption === "off"
                    ? "never"
                    : modeOption === "permissive"
                      ? "confirm"
                      : undefined;
                return (
                  <button
                    aria-pressed={selected}
                    className={cn(
                      "rounded-lg px-2 py-1.5 text-xs font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:cursor-not-allowed disabled:opacity-50",
                      selected
                        ? "bg-background text-app-ink shadow-xs"
                        : "text-app-muted hover:text-app-ink",
                    )}
                    data-policy-mode-locked={lockedByOrg ? "true" : undefined}
                    data-policy-mode-option={modeOption}
                    data-voice-risk={voiceRisk}
                    disabled={updatePolicy.isPending || lockedByOrg}
                    key={modeOption}
                    onClick={() => handleSelectPolicyMode(modeOption)}
                    title={
                      lockedByOrg
                        ? t(enterpriseMessages.privacyLockDowngradeBlocked, {
                            floor: enterpriseLock?.minMode ?? "strict",
                          })
                        : undefined
                    }
                    type="button"
                  >
                    {t(policyModeBadgeMessage(modeOption))}
                  </button>
                );
              })}
            </div>
            <p className="text-[11px] leading-relaxed text-app-muted">
              {t(policyDescriptionMessage(policy.mode))}
            </p>
            {pendingDowngradeMode ? (
              <ConfirmDialog
                confirmLabel={t(
                  pendingDowngradeMode === "off"
                    ? pr.policyDowngradeOffAction
                    : pr.policyDowngradePermissiveAction,
                )}
                confirmTone="danger"
                description={t(
                  pendingDowngradeMode === "off"
                    ? pr.policyDowngradeOffDescription
                    : pr.policyDowngradePermissiveDescription,
                )}
                onCancel={() => setPendingDowngradeMode(null)}
                onConfirm={handleConfirmPolicyDowngrade}
                pending={updatePolicy.isPending}
                title={t(
                  pendingDowngradeMode === "off"
                    ? pr.policyDowngradeOffTitle
                    : pr.policyDowngradePermissiveTitle,
                )}
                voiceRisk={pendingDowngradeMode === "off" ? "never" : "confirm"}
              />
            ) : null}
          </section>

          {/* Live Draft Preview (only when draft actually contains sensitive matches) */}
          {!isLocal && draftPreview.totalMasked > 0 ? (
            <section className="flex flex-col gap-1.5 rounded-xl border border-border/80 bg-muted/20 p-2.5">
              <div className="flex items-center justify-between gap-2">
                <span className="text-xs font-medium text-app-ink">
                  {t(m.shieldDraftPreviewTitle)}
                </span>
                <div className="flex items-center gap-1.5">
                  {isDirect && onReplaceDraftBody ? (
                    <button
                      className="rounded-full bg-foreground px-2 py-0.5 text-[10px] font-medium text-background transition-opacity hover:opacity-90 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                      onClick={() =>
                        onReplaceDraftBody(draftPreview.redactedText)
                      }
                      type="button"
                    >
                      {t(m.shieldDraftMaskInPlace)}
                    </button>
                  ) : null}
                  <button
                    aria-pressed={draftShowOriginal}
                    className="rounded-full border border-border bg-background px-2 py-0.5 text-[10px] font-medium text-app-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                    data-airlock-popover-draft-toggle="true"
                    onClick={() => {
                      setDraftShowOriginal((prev) => !prev);
                      setDraftHovered(false);
                    }}
                    title={t(m.shieldHoverHint)}
                    type="button"
                  >
                    {effectiveDraftOriginal
                      ? t(m.shieldViewOriginal)
                      : t(m.shieldViewCloud)}
                  </button>
                </div>
              </div>
              <div
                className="max-h-24 overflow-y-auto rounded-lg bg-background px-2 py-1.5"
                data-airlock-popover-draft-preview="true"
                onMouseEnter={() => setDraftHovered(true)}
                onMouseLeave={() => setDraftHovered(false)}
              >
                <RenderedDualViewText
                  preview={draftPreview}
                  showOriginal={effectiveDraftOriginal}
                />
              </div>
            </section>
          ) : null}

          {/* Session Protection Summary (only when items were actually protected) */}
          {hasSessionHistory ? (
            <section className="flex flex-col gap-2 rounded-xl border border-border/80 bg-muted/20 p-2.5">
              <div className="flex items-center justify-between gap-2">
                <span className="text-xs font-medium text-app-ink">
                  {t(pr.shieldSessionProtectedHeading)}
                </span>
                {sessionAudit.total_rehydrated > 0 ? (
                  <span className="rounded-full bg-(--app-status-success-surface) px-2 py-0.5 text-[10px] font-medium text-(--app-status-success-text) tabular-nums">
                    {t(pr.shieldRestoredBadge, {
                      count: sessionAudit.total_rehydrated,
                    })}
                  </span>
                ) : null}
              </div>
              {activeSessionCategories.length > 0 ? (
                <ul
                  className="flex flex-wrap gap-1.5"
                  data-privacy-category-list="true"
                >
                  {activeSessionCategories.map((category) => (
                    <li
                      className="inline-flex items-center gap-1 rounded-full bg-background px-2 py-0.5 text-[11px] text-app-ink shadow-xs"
                      key={category}
                    >
                      <span>{t(categoryMessage(category))}</span>
                      <span className="font-mono font-semibold tabular-nums">
                        {String(sessionAudit.entity_counts[category] ?? 0)}
                      </span>
                    </li>
                  ))}
                </ul>
              ) : null}
              {recentBackendEvents.length > 0 ? (
                <BackendAirlockEventsList events={recentBackendEvents} />
              ) : null}
              {recentSent.length > 0 ? (
                <div className="flex flex-col gap-1.5">
                  <span className="text-[11px] text-app-muted">
                    {t(m.shieldRecentSentTitle)}
                  </span>
                  {recentSent.slice(0, 3).map((record) => (
                    <SentRecordDualRow key={record.messageId} record={record} />
                  ))}
                </div>
              ) : null}
            </section>
          ) : null}

          {/* Protected Custom Terms */}
          <section className="flex flex-col gap-2">
            <div
              className="flex flex-col gap-1"
              data-privacy-glossary-header="true"
            >
              <span className="text-xs font-medium text-app-ink">
                {t(pr.glossaryHeading)}
              </span>
              <span className="text-[11px] leading-snug text-app-muted">
                {t(pr.glossaryHint)}
              </span>
            </div>
            <div
              className="flex flex-col gap-1.5"
              data-privacy-glossary-form="true"
            >
              <input
                aria-label={t(pr.glossaryTermLabel)}
                className="h-8 w-full min-w-0 rounded-lg border border-border bg-background px-2.5 text-xs text-app-ink placeholder:text-app-placeholder focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                onChange={(event) => setNewTerm(event.target.value)}
                onKeyDown={(event) => {
                  if (event.nativeEvent.isComposing || event.keyCode === 229) {
                    return;
                  }
                  if (event.key === "Enter") {
                    event.preventDefault();
                    handleAddGlossaryTerm();
                  }
                }}
                placeholder={t(pr.glossaryTermPlaceholder)}
                type="text"
                value={newTerm}
              />
              <div
                className="flex items-center gap-2"
                data-privacy-glossary-row="true"
              >
                <div className="min-w-0 flex-1">
                  <Select
                    aria-label={t(pr.glossaryCategoryAria)}
                    className="h-8 min-h-8 w-full shrink-0 rounded-lg border border-border bg-background px-2.5! text-xs! hover:bg-muted/40 focus-visible:border-ring focus-visible:ring-2 focus-visible:ring-ring aria-expanded:border-ring aria-expanded:ring-2 aria-expanded:ring-ring"
                    onValueChange={(value) => {
                      if (isEntityCategory(value)) {
                        setNewCategory(value);
                      }
                    }}
                    value={newCategory}
                    variant="field"
                  >
                    {GLOSSARY_CATEGORIES.map((cat) => (
                      <SelectItem key={cat} value={cat}>
                        {t(categoryMessage(cat))}
                      </SelectItem>
                    ))}
                  </Select>
                </div>
                <Button
                  aria-label={t(pr.glossaryAddAction)}
                  className="h-8 shrink-0 rounded-lg border border-transparent px-2.5 disabled:border-border-hover disabled:bg-muted disabled:text-muted-foreground disabled:opacity-100"
                  disabled={
                    newTerm.trim().length < 2 || updateGlossary.isPending
                  }
                  loading={updateGlossary.isPending}
                  onClick={handleAddGlossaryTerm}
                  size="compact"
                  tone="primary"
                >
                  {updateGlossary.isPending ? null : (
                    <Icon icon={PlusSignIcon} size={14} />
                  )}
                  <span>{t(pr.glossaryAddAction)}</span>
                </Button>
              </div>
            </div>
            {glossary.length > 0 ? (
              <ul
                className="flex flex-wrap gap-1.5"
                data-privacy-glossary-list="true"
              >
                {glossary.map((entry) => {
                  const orgLocked = isGlossaryTermLockedByOrg(entry.term);
                  return (
                    <li
                      className="inline-flex max-w-full items-center gap-1 rounded-full bg-muted py-0.5 pl-2.5 pr-1 text-[11px] text-app-ink"
                      data-privacy-org-locked-term={
                        orgLocked ? "true" : undefined
                      }
                      key={`${entry.category}:${entry.term}`}
                    >
                      {orgLocked ? (
                        <Icon
                          className="shrink-0 text-app-muted"
                          icon={LockIcon}
                          size={10}
                        />
                      ) : null}
                      <span className="truncate font-medium">{entry.term}</span>
                      {orgLocked ? (
                        <span className="shrink-0 rounded-full bg-background/80 px-1.5 py-px text-[10px] font-medium text-app-muted">
                          {t(uxm.shieldOrgLockedBadge)}
                        </span>
                      ) : (
                        <button
                          aria-label={t(pr.glossaryRemoveAria, {
                            term: entry.term,
                          })}
                          className="inline-flex size-5 shrink-0 items-center justify-center rounded-full text-muted-foreground transition-colors hover:bg-background hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                          data-voice-risk="never"
                          disabled={updateGlossary.isPending}
                          onClick={() => handleRemoveGlossaryTerm(entry)}
                          type="button"
                        >
                          <Icon icon={Cancel01Icon} size={11} />
                        </button>
                      )}
                    </li>
                  );
                })}
              </ul>
            ) : null}
            {lastRemovedGlossaryEntry ? (
              <div
                className="flex items-center justify-between gap-2 rounded-lg border border-border bg-muted/50 px-2.5 py-1 text-[11px] text-app-ink"
                data-privacy-glossary-undo="true"
                role="status"
              >
                <span className="truncate">
                  {t(pr.glossaryRemovedNotice, {
                    term: lastRemovedGlossaryEntry.term,
                  })}
                </span>
                <Button
                  disabled={updateGlossary.isPending}
                  onClick={handleUndoRemoveGlossaryTerm}
                  size="compact"
                  tone="ghost"
                >
                  {t(pr.glossaryUndoRemove)}
                </Button>
              </div>
            ) : null}
          </section>

          {/* Quiet Footer */}
          <div className="flex flex-col gap-2 border-t border-border/70 pt-2.5 text-[11px] text-app-muted">
            <div className="flex items-start gap-1.5">
              <Icon
                className="mt-0.5 shrink-0 text-(--app-status-success-text)"
                icon={LockIcon}
                size={12}
              />
              <span>{t(pr.shieldMemoryFooterNote)}</span>
            </div>
            <div className="flex flex-wrap items-center justify-between gap-2">
              <Link
                className="inline-flex items-center gap-1 font-medium text-app-ink transition-opacity hover:opacity-80 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                onClick={() => setOpen(false)}
                to={`/t/${encodeURIComponent(tenantId)}/settings/privacy-router?computer=${encodeURIComponent(computerId)}`}
              >
                <span>{t(m.shieldOpenFullSettings)}</span>
                {monthSavedUsd > 0 ? (
                  <span className="rounded-full bg-(--app-status-success-surface) px-1.5 py-px text-[10px] font-medium text-(--app-status-success-text) tabular-nums">
                    {t(m.shieldSavingsBadge, {
                      amount: formatUsdAmount(monthSavedUsd),
                    })}
                  </span>
                ) : null}
                <Icon icon={LinkSquare02Icon} size={12} />
              </Link>
              {hasSessionHistory ? (
                <button
                  className="text-[11px] text-app-muted underline-offset-2 hover:text-destructive hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                  data-privacy-purge-vault="true"
                  data-voice-risk="never"
                  disabled={purgeSession.isPending}
                  onClick={() => setConfirmPurgeOpen(true)}
                  type="button"
                >
                  {purgeSession.isPending
                    ? t(pr.shieldPurgingVault)
                    : t(pr.shieldClearSessionLink)}
                </button>
              ) : null}
            </div>
          </div>

          {confirmPurgeOpen ? (
            <ModalDialog
              closeDisabled={purgeSession.isPending}
              closeOnBackdrop
              description={t(pr.shieldPurgeConfirmDescription)}
              footer={
                <>
                  <Button
                    data-voice-close=""
                    disabled={purgeSession.isPending}
                    onClick={() => setConfirmPurgeOpen(false)}
                    tone="secondary"
                  >
                    {t(commonMessages.cancel)}
                  </Button>
                  <Button
                    data-voice-risk="never"
                    loading={purgeSession.isPending}
                    onClick={handleConfirmPurgeSession}
                    tone="danger"
                  >
                    {t(pr.shieldPurgeConfirmAction)}
                  </Button>
                </>
              }
              onClose={() => setConfirmPurgeOpen(false)}
              size="sm"
              title={t(pr.shieldPurgeConfirmTitle)}
            >
              {null}
            </ModalDialog>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}
