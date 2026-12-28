import "@/app/library-surface.css";
/* eslint-disable jsx-a11y/no-autofocus -- The name input is mounted only after an explicit edit action. */
import {
  ArrowDown01Icon,
  ArrowLeft01Icon,
  ArrowRight01Icon,
  Clock01Icon,
  CpuIcon,
  GridTableIcon,
  Layers01Icon,
} from "@hugeicons/core-free-icons";
import { useQuery } from "@tanstack/react-query";
import {
  lazy,
  Suspense,
  useEffect,
  useId,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { Link } from "react-router";

import { navigationScrollBehavior } from "@/app/scroll-behavior";
import { Icon } from "@/components/ui/icon";
import {
  inlineNameButtonClassName,
  inlineNameInputClassName,
} from "@/components/ui/inline-name";
import { AgentConnectors } from "@/features/apps/agent-connectors";
import { batchMessages } from "@/features/agents/batch-rows/batch-rows.messages";
import { AgentMcpServersSection } from "@/features/apps/agent-mcp-servers-section";
import { AgentExternalChannelsSection } from "@/features/external-channels/agent-external-channels-section";
import { useTeamHubRuntime } from "@/features/teamhub/teamhub-runtime";
import type { Message } from "@/i18n/messages";
import { actorDisplayName } from "@/features/teamhub/starter-agent-text";
import { useT } from "@/i18n/use-translation";
import { isImeComposition } from "@/lib/ime";
import type {
  TeamHubActor,
  TeamHubTenantAgentAvailabilitySnapshot,
} from "@/features/teamhub/teamhub-types";

import { useInterfaceMode } from "../interface-mode/workspace-context";
import {
  roomQueryOptions,
  teamHubIdentityQueryOptions,
  tenantAgentsQueryOptions,
} from "../room-queries";
import {
  AGENT_INFO_INTERACTIVE_CARD_CLASS,
  AGENT_INFO_SECTION_INSET_CLASS,
  AGENT_INFO_SUBTAB_FADE_LEFT_CLASS,
  AGENT_INFO_SUBTAB_FADE_LEFT_STYLE,
  AGENT_INFO_SUBTAB_FADE_RIGHT_CLASS,
  AGENT_INFO_SUBTAB_FADE_RIGHT_STYLE,
  AGENT_INFO_TAB_PANEL_CLASS,
  AGENT_INFO_TAB_STACK_CLASS,
  agentInfoBasicTabPanelClass,
} from "../task-sidebar/right-sidebar-layout";
import { ActorAvatar } from "./actor-avatar";
import { AvatarEditButton } from "./avatar-edit-button";
import { agentInfoMessages } from "./agent-info.messages";
import { AgentStatus } from "./agent-status";

const BatchDialog = lazy(
  () => import("@/features/agents/batch-rows/batch-dialog"),
);

const RemindersPanel = lazy(() =>
  import("../task-sidebar/reminders-panel").then((module) => ({
    default: module.RemindersPanel,
  })),
);

const AgentMemoryPanel = lazy(() =>
  import("./agent-memory-panel").then((module) => ({
    default: module.AgentMemoryPanel,
  })),
);

const AgentLookAroundSection = lazy(() =>
  import("@/features/look-around/agent-look-around-section").then((module) => ({
    default: module.AgentLookAroundSection,
  })),
);

const DirectRoomWorkItemsPanel = lazy(() =>
  import("../chat/direct-room-work-items-panel").then((module) => ({
    default: module.DirectRoomWorkItemsPanel,
  })),
);

const AgentSkillsManager = lazy(() =>
  import("@/features/skills/agent-skills-manager").then((module) => ({
    default: module.AgentSkillsManager,
  })),
);

const HelperLocalVaultsSection = lazy(() =>
  import("@/features/local-vaults/helper-local-vaults-section").then(
    (module) => ({
      default: module.HelperLocalVaultsSection,
    }),
  ),
);

const HelperStyleProfileSection = lazy(() =>
  import("@/features/style-profile/helper-style-profile-section").then(
    (module) => ({
      default: module.HelperStyleProfileSection,
    }),
  ),
);

const SoulGrowthCard = lazy(() =>
  import("@/features/soul-growth-lingerx/soul-growth-card").then((module) => ({
    default: module.SoulGrowthCard,
  })),
);

const BackgroundCard = lazy(
  () => import("@/features/helpers/background-card-lingerx/background-card"),
);

const AGENT_INFO_TABS = [
  ["basic", agentInfoMessages.tabDetails],
  ["tasks", agentInfoMessages.tabTasks],
  ["routines", agentInfoMessages.tabRoutines],
  ["look-around", agentInfoMessages.tabLookAround],
  ["connectors", agentInfoMessages.tabConnectors],
  ["skills", agentInfoMessages.tabSkills],
  ["memory", agentInfoMessages.tabMemory],
] as const satisfies readonly (readonly [string, Message<string>])[];

export type AgentInfoTab = (typeof AGENT_INFO_TABS)[number][0];

const EVERYDAY_AGENT_INFO_TABS = [
  AGENT_INFO_TABS[0],
  AGENT_INFO_TABS[1],
  AGENT_INFO_TABS[5],
  AGENT_INFO_TABS[6],
] as const satisfies readonly (readonly [AgentInfoTab, Message<string>])[];

export function AgentInfoContent({
  accountId,
  actor,
  batchAccountId,
  availability,
  canEditBackgroundCard,
  canEditIdentity = false,
  canEditName = false,
  currentActorId,
  initialTab = "basic",
  initialTabRequestId,
  nameBusy = false,
  nameError,
  onSaveName,
  details,
  detailsActions,
  dialogs,
  onEditIdentity,
  roomId,
  runtimeContextCard,
  runtimeDetails,
  soulGrowthAgentId,
  tenantId,
  workingFolderCard,
}: {
  accountId?: string;
  actor: TeamHubActor;
  batchAccountId?: string;
  tenantId: string;
  availability?: TeamHubTenantAgentAvailabilitySnapshot["availability"];
  canEditBackgroundCard?: boolean;
  canEditIdentity?: boolean;
  canEditName?: boolean;
  currentActorId?: string;
  initialTab?: AgentInfoTab;
  initialTabRequestId?: number;
  nameBusy?: boolean;
  nameError?: string;
  onSaveName?: (name: string) => Promise<unknown>;
  details: ReactNode;
  /** Basic info actions placed after the instructions, such as removing the Agent. */
  detailsActions?: ReactNode;
  dialogs?: ReactNode;
  runtimeContextCard?: ReactNode;
  runtimeDetails?: ReactNode;
  soulGrowthAgentId?: string;
  workingFolderCard?: ReactNode;
  onEditIdentity?: () => void;
  /** Routines are listed per Room, so the Routines tab needs the open Room. */
  roomId?: string;
}) {
  const t = useT();
  const { client } = useTeamHubRuntime();
  const interfaceMode = useInterfaceMode();
  const simpleMode = Boolean(interfaceMode?.simple);
  const visibleTabs = simpleMode ? EVERYDAY_AGENT_INFO_TABS : AGENT_INFO_TABS;
  const [tab, setTab] = useState<AgentInfoTab>(initialTab);
  const initialTabKey = `${initialTab}\u0000${initialTabRequestId ?? ""}`;
  const [prevInitialTabKey, setPrevInitialTabKey] =
    useState<string>(initialTabKey);
  if (prevInitialTabKey !== initialTabKey) {
    setPrevInitialTabKey(initialTabKey);
    setTab(initialTab);
  }
  const activeTab: AgentInfoTab = visibleTabs.some(([id]) => id === tab)
    ? tab
    : "basic";
  const providedAccountId = accountId ?? batchAccountId;
  const identityQuery = useQuery({
    ...teamHubIdentityQueryOptions(client),
    enabled: simpleMode && !providedAccountId,
  });
  const tenantAgentsQuery = useQuery({
    ...tenantAgentsQueryOptions(client, tenantId),
    enabled: simpleMode && canEditBackgroundCard === undefined,
  });
  const everydayAgent = simpleMode
    ? tenantAgentsQuery.data?.items.find(
        (candidate) => candidate.actor.id === actor.id,
      )
    : undefined;
  const backgroundCardAccountId =
    providedAccountId ??
    (simpleMode && everydayAgent ? identityQuery.data?.account.id : undefined);
  const roomQuery = useQuery({
    ...roomQueryOptions(client, tenantId, roomId ?? ""),
    enabled: Boolean(roomId && backgroundCardAccountId),
  });
  const showBackgroundCard = Boolean(
    backgroundCardAccountId && roomQuery.data?.participation !== "left",
  );
  const backgroundCardSponsor = Boolean(
    (canEditBackgroundCard ??
      (everydayAgent
        ? Boolean(
            currentActorId &&
            currentActorId === everydayAgent.created_by.id &&
            everydayAgent.status === "active",
          )
        : canEditIdentity)) &&
    !roomQuery.data?.archived_at &&
    !roomQuery.data?.direct_peer_archived,
  );
  const [showRuntimeDetails, setShowRuntimeDetails] = useState(false);
  const [batchOpen, setBatchOpen] = useState(false);
  const tabId = useId();
  const tablistRef = useRef<HTMLDivElement | null>(null);
  const tabRefs = useRef<
    Partial<Record<AgentInfoTab, HTMLButtonElement | null>>
  >({});
  const [tabOverflow, setTabOverflow] = useState({ left: false, right: false });

  useEffect(() => {
    const el = tablistRef.current;
    if (!el) return;
    const update = () => {
      const left = el.scrollLeft > 2;
      const right = el.scrollLeft + el.clientWidth < el.scrollWidth - 2;
      setTabOverflow((prev) =>
        prev.left === left && prev.right === right ? prev : { left, right },
      );
    };
    update();
    el.addEventListener("scroll", update, { passive: true });
    let observer: ResizeObserver | undefined;
    if (typeof ResizeObserver !== "undefined") {
      observer = new ResizeObserver(update);
      observer.observe(el);
    }
    return () => {
      el.removeEventListener("scroll", update);
      observer?.disconnect();
    };
  }, [visibleTabs.length]);

  useEffect(() => {
    tabRefs.current[activeTab]?.scrollIntoView?.({
      block: "nearest",
      inline: "nearest",
    });
  }, [activeTab]);

  return (
    <div className="agent-info-content flex h-full min-h-0 min-w-0 flex-col bg-sidebar/50">
      <AgentInfoIdentity
        actor={actor}
        availability={availability}
        canEdit={canEditIdentity}
        canEditName={canEditName}
        nameBusy={nameBusy}
        nameError={nameError}
        onSaveName={onSaveName}
        onEdit={onEditIdentity}
      />
      <div className="shrink-0 border-b border-app-border/70 px-3 pb-3">
        <div className="relative">
          {tabOverflow.left ? (
            <button
              aria-hidden="true"
              className={AGENT_INFO_SUBTAB_FADE_LEFT_CLASS}
              onClick={() =>
                tablistRef.current?.scrollBy?.({
                  left: -120,
                  behavior: navigationScrollBehavior(),
                })
              }
              style={AGENT_INFO_SUBTAB_FADE_LEFT_STYLE}
              tabIndex={-1}
              type="button"
            >
              <Icon icon={ArrowLeft01Icon} size={14} />
            </button>
          ) : null}
          <div
            ref={tablistRef}
            className="mx-auto flex w-fit max-w-full flex-nowrap items-center gap-1 overflow-x-auto py-0.5 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
            role="tablist"
            aria-label={t(agentInfoMessages.settingsTabs)}
          >
            {visibleTabs.map(([id, label], index) => (
              <button
                key={id}
                type="button"
                role="tab"
                aria-selected={activeTab === id}
                tabIndex={activeTab === id ? 0 : -1}
                ref={(node) => {
                  tabRefs.current[id] = node;
                }}
                onKeyDown={(event) => {
                  const next =
                    event.key === "ArrowRight"
                      ? (index + 1) % visibleTabs.length
                      : event.key === "ArrowLeft"
                        ? (index + visibleTabs.length - 1) % visibleTabs.length
                        : event.key === "Home"
                          ? 0
                          : event.key === "End"
                            ? visibleTabs.length - 1
                            : undefined;
                  if (next === undefined) return;
                  event.preventDefault();
                  const key = visibleTabs[next]![0];
                  setTab(key);
                  tabRefs.current[key]?.focus();
                }}
                aria-controls={`${tabId}-${id}`}
                id={`${tabId}-tab-${id}`}
                onClick={() => setTab(id)}
                className={`min-h-9 shrink-0 whitespace-nowrap rounded-full px-2.5 py-1.5 font-(family-name:--app-room-font) transition-colors duration-150 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring md:min-h-8 md:py-1 [@media(pointer:coarse)]:min-h-10 ${
                  activeTab === id
                    ? "bg-sidebar-muted text-foreground"
                    : "text-muted-foreground hover:bg-sidebar-muted/50 hover:text-foreground"
                }`}
              >
                {t(label)}
              </button>
            ))}
          </div>
          {tabOverflow.right ? (
            <button
              aria-hidden="true"
              className={AGENT_INFO_SUBTAB_FADE_RIGHT_CLASS}
              onClick={() =>
                tablistRef.current?.scrollBy?.({
                  left: 120,
                  behavior: navigationScrollBehavior(),
                })
              }
              style={AGENT_INFO_SUBTAB_FADE_RIGHT_STYLE}
              tabIndex={-1}
              type="button"
            >
              <Icon icon={ArrowRight01Icon} size={14} />
            </button>
          ) : null}
        </div>
      </div>
      <div
        hidden={activeTab !== "basic"}
        className={agentInfoBasicTabPanelClass(Boolean(detailsActions))}
        role="tabpanel"
        id={`${tabId}-basic`}
        aria-labelledby={`${tabId}-tab-basic`}
      >
        {workingFolderCard}
        {details}
        {showBackgroundCard && backgroundCardAccountId ? (
          <div className={AGENT_INFO_SECTION_INSET_CLASS}>
            <Suspense fallback={null}>
              <BackgroundCard
                key={`${backgroundCardAccountId}:${tenantId}:${actor.id}`}
                accountId={backgroundCardAccountId}
                agentId={actor.id}
                embedded
                sponsor={backgroundCardSponsor}
                tenantId={tenantId}
              />
            </Suspense>
          </div>
        ) : null}
        {batchAccountId ? (
          <div className={AGENT_INFO_SECTION_INSET_CLASS}>
            <button
              type="button"
              aria-haspopup="dialog"
              className={`flex min-h-12 w-full items-center gap-3 px-4 py-3 text-left ${AGENT_INFO_INTERACTIVE_CARD_CLASS}`}
              onClick={() => setBatchOpen(true)}
            >
              <Icon
                className="shrink-0 text-app-muted"
                icon={GridTableIcon}
                size={16}
              />
              <span className="min-w-0 flex-1">
                <span className="block text-xs font-medium text-app-ink">
                  {t(batchMessages.entry)}
                </span>
                <span className="mt-0.5 block text-xs text-app-muted">
                  {t(batchMessages.entryHint)}
                </span>
              </span>
              <Icon
                className="shrink-0 text-app-muted"
                icon={ArrowRight01Icon}
                size={16}
              />
            </button>
            {batchOpen ? (
              <Suspense fallback={null}>
                <BatchDialog
                  key={JSON.stringify([batchAccountId, tenantId, actor.id])}
                  accountId={batchAccountId}
                  tenantId={tenantId}
                  agentId={actor.id}
                  name={actorDisplayName(actor, t)}
                  onClose={() => setBatchOpen(false)}
                />
              </Suspense>
            ) : null}
          </div>
        ) : null}
        <div className={AGENT_INFO_SECTION_INSET_CLASS}>
          <button
            className={`flex min-h-12 w-full items-center justify-between gap-3 px-4 py-3 text-left ${AGENT_INFO_INTERACTIVE_CARD_CLASS}`}
            onClick={() => setTab("skills")}
            type="button"
          >
            <span className="flex min-w-0 flex-1 items-start gap-3">
              <span className="mt-0.5 shrink-0 text-app-muted">
                <Icon icon={Layers01Icon} size={16} />
              </span>
              <span className="min-w-0">
                <span className="block text-xs font-medium text-app-ink">
                  {t(agentInfoMessages.skillsAndCapabilities)}
                </span>
                <span className="mt-0.5 block text-xs text-app-muted">
                  {t(agentInfoMessages.skillsAndCapabilitiesHint)}
                </span>
              </span>
            </span>
            <Icon
              className="shrink-0 text-app-muted"
              icon={ArrowRight01Icon}
              size={16}
            />
          </button>
        </div>
        <div className={AGENT_INFO_SECTION_INSET_CLASS}>
          <Link
            className={`flex min-h-12 w-full items-center justify-between gap-3 px-4 py-3 text-left ${AGENT_INFO_INTERACTIVE_CARD_CLASS}`}
            to={`/t/${encodeURIComponent(tenantId)}/settings/recovery?agent=${encodeURIComponent(actor.id)}`}
          >
            <span className="flex min-w-0 flex-1 items-start gap-3">
              <span className="mt-0.5 shrink-0 text-app-muted">
                <Icon icon={Clock01Icon} size={16} />
              </span>
              <span className="min-w-0">
                <span className="block text-xs font-medium text-app-ink">
                  {t(agentInfoMessages.localMirrorAndRecovery)}
                </span>
                <span className="mt-0.5 block text-xs text-app-muted">
                  {t(agentInfoMessages.localMirrorAndRecoveryHint)}
                </span>
              </span>
            </span>
            <Icon
              className="shrink-0 text-app-muted"
              icon={ArrowRight01Icon}
              size={16}
            />
          </Link>
        </div>
        {runtimeContextCard}
        {runtimeDetails ? (
          <section
            aria-label={t(agentInfoMessages.modelAndRuntime)}
            className={AGENT_INFO_SECTION_INSET_CLASS}
          >
            <button
              aria-expanded={showRuntimeDetails}
              className={`flex min-h-11 w-full items-center justify-between gap-3 px-4 py-3 text-left text-xs font-medium text-app-ink ${AGENT_INFO_INTERACTIVE_CARD_CLASS}`}
              onClick={() => setShowRuntimeDetails((value) => !value)}
              type="button"
            >
              <span className="flex min-w-0 flex-1 items-center gap-3">
                <span className="shrink-0 text-app-muted">
                  <Icon icon={CpuIcon} size={16} />
                </span>
                <span className="truncate">
                  {t(agentInfoMessages.modelAndRuntime)}
                </span>
              </span>
              <Icon
                className="shrink-0 text-app-muted"
                icon={showRuntimeDetails ? ArrowDown01Icon : ArrowRight01Icon}
                size={16}
              />
            </button>
            {showRuntimeDetails ? (
              <div className="mt-2">{runtimeDetails}</div>
            ) : null}
          </section>
        ) : null}
        <Suspense fallback={null}>
          <HelperStyleProfileSection
            agentActorId={actor.id}
            canEdit={canEditIdentity}
            tenantId={tenantId}
          />
        </Suspense>
        <Suspense fallback={null}>
          <SoulGrowthCard
            agentId={soulGrowthAgentId ?? actor.id}
            compact
            context={soulGrowthAgentId === "anotherme" ? "anotherme" : "helper"}
            tenantId={tenantId}
          />
        </Suspense>
        <div className={detailsActions ? "pb-3" : undefined}>
          <Suspense fallback={null}>
            <HelperLocalVaultsSection
              agentActorId={actor.id}
              agentHandle={actor.handle}
              canEdit={canEditIdentity}
              tenantId={tenantId}
            />
          </Suspense>
        </div>
        {detailsActions}
      </div>
      {activeTab === "tasks" ? (
        <div
          className={AGENT_INFO_TAB_PANEL_CLASS}
          role="tabpanel"
          id={`${tabId}-tasks`}
          aria-labelledby={`${tabId}-tab-tasks`}
        >
          <Suspense fallback={null}>
            <DirectRoomWorkItemsPanel
              currentActorId={currentActorId}
              roomId={roomId}
              tenantId={tenantId}
            />
          </Suspense>
        </div>
      ) : null}
      {activeTab === "routines" ? (
        <div
          className="agent-settings-column flex min-h-0 flex-1 flex-col"
          role="tabpanel"
          id={`${tabId}-routines`}
          aria-labelledby={`${tabId}-tab-routines`}
        >
          <AgentRoutines actor={actor} roomId={roomId} tenantId={tenantId} />
        </div>
      ) : null}
      {activeTab === "look-around" ? (
        <div
          className={AGENT_INFO_TAB_PANEL_CLASS}
          role="tabpanel"
          id={`${tabId}-look-around`}
          aria-labelledby={`${tabId}-tab-look-around`}
        >
          <Suspense fallback={null}>
            <AgentLookAroundSection
              agentId={actor.id}
              canEdit={canEditIdentity}
              tenantId={tenantId}
            />
          </Suspense>
        </div>
      ) : null}
      {activeTab === "connectors" ? (
        <div
          className={AGENT_INFO_TAB_PANEL_CLASS}
          role="tabpanel"
          id={`${tabId}-connectors`}
          aria-labelledby={`${tabId}-tab-connectors`}
        >
          <div className={AGENT_INFO_TAB_STACK_CLASS}>
            <AgentConnectors agentActorId={actor.id} tenantId={tenantId} />
            <AgentMcpServersSection
              agentId={actor.id}
              manageAllHref={`/t/${encodeURIComponent(tenantId)}/settings/mcp?tab=agents&agent=${encodeURIComponent(actor.id)}`}
              tenantId={tenantId}
            />
            <AgentExternalChannelsSection
              agentId={actor.id}
              tenantId={tenantId}
            />
          </div>
        </div>
      ) : null}
      {activeTab === "skills" ? (
        <div
          className={AGENT_INFO_TAB_PANEL_CLASS}
          role="tabpanel"
          id={`${tabId}-skills`}
          aria-labelledby={`${tabId}-tab-skills`}
        >
          <Suspense fallback={null}>
            <AgentSkillsManager
              agentId={actor.id}
              compact
              tenantId={tenantId}
            />
          </Suspense>
        </div>
      ) : null}
      {activeTab === "memory" ? (
        <div
          className={AGENT_INFO_TAB_PANEL_CLASS}
          role="tabpanel"
          id={`${tabId}-memory`}
          aria-labelledby={`${tabId}-tab-memory`}
        >
          <Suspense fallback={null}>
            <AgentMemoryPanel
              agentActorId={actor.id}
              tenantId={tenantId}
              roomId={roomId}
            />
          </Suspense>
        </div>
      ) : null}
      {dialogs}
    </div>
  );
}

function AgentRoutines({
  actor,
  roomId,
  tenantId,
}: {
  actor: TeamHubActor;
  roomId?: string;
  tenantId: string;
}) {
  const t = useT();
  const { client } = useTeamHubRuntime();
  const roomQuery = useQuery({
    ...roomQueryOptions(client, tenantId, roomId ?? ""),
    enabled: Boolean(roomId),
  });
  if (!roomId) {
    return (
      <p
        className="px-6 py-8 text-center text-xs text-muted-foreground"
        role="status"
      >
        {t(agentInfoMessages.routinesNeedRoom)}
      </p>
    );
  }
  const isDirectRoomWithAgent =
    roomQuery.data?.kind === "direct" &&
    roomQuery.data.direct_peer?.id === actor.id;
  return (
    <Suspense fallback={null}>
      <RemindersPanel
        agentActorId={actor.id}
        includeMessageOnly={isDirectRoomWithAgent}
        mentionOptions={[actor]}
        roomArchived={
          Boolean(roomQuery.data?.archived_at) ||
          Boolean(roomQuery.data?.direct_peer_archived)
        }
        roomId={roomId}
        tenantId={tenantId}
      />
    </Suspense>
  );
}

function AgentInfoIdentity({
  actor,
  availability,
  canEdit,
  canEditName,
  nameBusy,
  nameError,
  onSaveName,
  onEdit,
}: {
  actor: TeamHubActor;
  availability?: TeamHubTenantAgentAvailabilitySnapshot["availability"];
  canEdit: boolean;
  canEditName: boolean;
  nameBusy: boolean;
  nameError?: string;
  onSaveName?: (name: string) => Promise<unknown>;
  onEdit?: () => void;
}) {
  const t = useT();
  const displayName = actorDisplayName(actor, t);
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(displayName);
  const [focusAfterError, setFocusAfterError] = useState(false);
  const saving = useRef(false);
  const editNameButton = useRef<HTMLButtonElement>(null);
  const nameInput = useRef<HTMLInputElement>(null);
  const composingRef = useRef(false);
  const restoreFocus = useRef(false);
  useEffect(() => {
    if (!editing && restoreFocus.current) {
      restoreFocus.current = false;
      editNameButton.current?.focus();
    }
  }, [editing]);
  useEffect(() => {
    if (editing && focusAfterError && !nameBusy) {
      nameInput.current?.focus();
      setFocusAfterError(false);
    }
  }, [editing, focusAfterError, nameBusy]);
  async function saveName() {
    if (saving.current) return;
    const name = draft.trim();
    if (!name || name === displayName || name === actor.display_name) {
      setDraft(displayName);
      setEditing(false);
      return;
    }
    saving.current = true;
    try {
      await onSaveName?.(name);
      setEditing(false);
    } catch {
      // Restore keyboard focus after the input is enabled again.
      if (restoreFocus.current) setFocusAfterError(true);
      restoreFocus.current = false;
    } finally {
      saving.current = false;
    }
  }
  const avatar = (
    <ActorAvatar
      actorId={actor.id}
      kind="agent"
      name={actor.display_name}
      // The edit hint replaces the native name tooltip so two never overlap.
      showTitle={!canEdit}
      size="card"
    />
  );
  return (
    <div className="mx-auto flex w-full max-w-[780px] flex-col items-center px-5 pb-4 pt-5 text-center">
      {canEdit ? (
        <AvatarEditButton
          label={t(agentInfoMessages.editAvatar)}
          onClick={onEdit}
        >
          {avatar}
        </AvatarEditButton>
      ) : (
        avatar
      )}
      {editing ? (
        <input
          aria-label={t(agentInfoMessages.agentName)}
          ref={nameInput}
          autoFocus
          className={`mt-2.5 text-center text-[15px] font-semibold leading-5 text-foreground ${inlineNameInputClassName}`}
          disabled={nameBusy}
          maxLength={120}
          onBlur={() => void saveName()}
          onChange={(event) => setDraft(event.target.value)}
          onCompositionEnd={() => {
            composingRef.current = false;
          }}
          onCompositionStart={() => {
            composingRef.current = true;
          }}
          onKeyDown={(event) => {
            if (composingRef.current || isImeComposition(event)) return;
            if (event.key === "Enter") {
              restoreFocus.current = true;
              event.currentTarget.blur();
            }
            if (event.key === "Escape") {
              event.preventDefault();
              event.stopPropagation();
              restoreFocus.current = true;
              setDraft(displayName);
              setEditing(false);
            }
          }}
          value={draft}
        />
      ) : canEditName ? (
        <h2 className="mt-2.5 max-w-full text-[15px] font-semibold leading-5 text-foreground">
          <button
            ref={editNameButton}
            aria-label={t(agentInfoMessages.editName, {
              name: displayName,
            })}
            className={inlineNameButtonClassName}
            disabled={nameBusy}
            title={displayName}
            onClick={() => {
              setDraft(displayName);
              setEditing(true);
            }}
            type="button"
          >
            {displayName}
          </button>
        </h2>
      ) : (
        <h2
          className="mt-2.5 max-w-full truncate px-2 text-[15px] font-semibold leading-5 text-foreground"
          title={displayName}
        >
          {displayName}
        </h2>
      )}
      {editing && nameError ? (
        <p className="mt-1 text-xs text-app-danger" role="alert">
          {nameError}
        </p>
      ) : null}
      {availability ? (
        <p className="mt-1 text-xs">
          <AgentStatus availability={availability} />
        </p>
      ) : null}
    </div>
  );
}
