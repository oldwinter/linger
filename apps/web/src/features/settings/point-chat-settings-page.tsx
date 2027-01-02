import {
  Alert02Icon,
  ArrowRight01Icon,
  BookOpen01Icon,
  LaptopIcon,
  RefreshIcon,
  Shield01Icon,
  Tick02Icon,
} from "@hugeicons/core-free-icons";
import {
  findRuntimeModelMatch,
  resolveVerifiedLocalModelMatch,
} from "@linger/service-kit/local-pi-model";
import { useCallback, useEffect, useRef, useState } from "react";
import { Link, useInRouterContext, useParams } from "react-router";

import {
  desktopPlatform,
  desktopPointChat,
  invokeBridge,
  isDesktopShell,
  type DesktopPointChatAutoCloseOnBlur,
  type DesktopPointChatReasoningEffort,
} from "@/app/desktop-shell";
import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { Select, SelectItem } from "@/components/ui/select";
import { useAirgap } from "@/features/airgap/airgap-context";
import {
  desktopPermissions,
  type DesktopPermissionOverview,
  type DesktopPermissionOverviewEntry,
} from "@/features/local-computer/desktop-computer";
import { CalmStatusDot } from "@/features/rooms/calm-status-lingerx/calm-status-dot";
import { teamHubData } from "@/features/teamhub/teamhub-api";
import {
  useOptionalTeamHubRuntime,
  type TeamHubRuntime,
} from "@/features/teamhub/teamhub-runtime";
import { useT } from "@/i18n/use-translation";
import { cn } from "@/lib/cn";

import { PointChatLivePreview } from "./point-chat-live-preview";
import { PointChatPrivacySection } from "./point-chat-privacy-section";
import { PointChatQuickActionsSection } from "./point-chat-quick-actions-section";
import { pointChatSettingsMessages as m } from "./point-chat-settings.messages";
import {
  DEFAULT_POINT_CHAT_ACCELERATOR,
  DEFAULT_POINT_CHAT_AGENT_VALUE,
  formatPointChatAccelerator,
  POINT_CHAT_MAX_OPACITY,
  POINT_CHAT_MIN_OPACITY,
  resolveStrictPointChatAgent,
  type PointChatAgentOption,
} from "./point-chat-settings-model";
import { usePointChatSettingsBridge } from "./use-point-chat-settings-bridge";
import {
  SettingRow,
  SettingsCard,
  SettingsPage,
  SettingsSection,
} from "./settings-ui";

function SwitchToggle({
  ariaLabel,
  checked,
  disabled,
  onToggle,
  testId,
}: {
  readonly ariaLabel: string;
  readonly checked: boolean;
  readonly disabled: boolean;
  readonly onToggle: () => void;
  readonly testId?: string;
}) {
  return (
    <button
      aria-checked={checked}
      aria-label={ariaLabel}
      className={cn(
        "relative inline-flex h-5 w-9 shrink-0 cursor-pointer items-center rounded-full border transition-colors",
        "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50",
        checked ? "border-primary bg-primary" : "border-border bg-muted",
      )}
      data-testid={testId}
      disabled={disabled}
      onClick={onToggle}
      role="switch"
      type="button"
    >
      <span
        aria-hidden="true"
        className={cn(
          "pointer-events-none block size-3.5 rounded-full bg-background shadow-xs transition-transform",
          checked ? "translate-x-4" : "translate-x-0.5",
        )}
      />
    </button>
  );
}

function EnrichedTenantAgentsLoader({
  airgapEnabled,
  onLoaded,
  runtime,
}: {
  readonly airgapEnabled: boolean;
  readonly onLoaded: (agents: readonly PointChatAgentOption[]) => void;
  readonly runtime: TeamHubRuntime;
}) {
  const { tenantId } = useParams();
  useEffect(() => {
    if (!tenantId) return;
    let active = true;
    void Promise.all([
      teamHubData(
        runtime.client.api.GET("/v0/tenants/{tenantId}/agents", {
          params: {
            path: { tenantId },
            query: { status: "active", limit: 100 },
          },
        }),
      ),
      teamHubData(
        runtime.client.api.GET("/v0/tenants/{tenantId}/local-computers", {
          params: { path: { tenantId } },
        }),
      ).catch(() => ({ items: [] })),
    ])
      .then(async ([agentsPage, computersPage]) => {
        if (!active) return;
        const rawAgents = Array.isArray(agentsPage.items)
          ? agentsPage.items
          : [];
        const computers = Array.isArray(computersPage.items)
          ? computersPage.items
          : [];

        const computerIds = new Set<string>();
        for (const agent of rawAgents) {
          if (agent.runtime?.placement?.computer_id) {
            computerIds.add(agent.runtime.placement.computer_id);
          }
        }
        for (const comp of computers) {
          if (comp.status === "online" && comp.computer_id) {
            computerIds.add(comp.computer_id);
          }
        }

        interface ComputerLocalModelSummary {
          readonly id: string;
          readonly name: string;
          readonly vision: boolean;
          readonly usedByAgentIds: readonly string[];
        }
        const modelsByComputer = new Map<string, ComputerLocalModelSummary[]>();

        await Promise.all(
          [...computerIds].map(async (computerId) => {
            try {
              const view = await teamHubData(
                runtime.client.api.GET(
                  "/v0/tenants/{tenantId}/local-computers/{computerId}/local-models",
                  { params: { path: { tenantId, computerId } } },
                ),
              );
              const list: ComputerLocalModelSummary[] = (view.models ?? [])
                .filter((entry) => Boolean(entry.model.id))
                .map((entry) => ({
                  id: entry.model.id,
                  name: entry.model.name || entry.model.id,
                  vision: Boolean(entry.model.vision),
                  usedByAgentIds: (entry.used_by ?? [])
                    .map((u) => u.agent_id)
                    .filter((id): id is string => Boolean(id)),
                }));
              modelsByComputer.set(computerId, list);
            } catch {
              // Optional local model catalog enrichment.
            }
          }),
        );

        if (!active) return;
        const mapped: PointChatAgentOption[] = rawAgents
          .map((item) => {
            const modelId = item.runtime?.model?.trim() || undefined;
            const computerId = item.runtime?.placement?.computer_id;
            const runtimeType = item.runtime?.placement?.runtime_type;
            const matchedRuntime = runtimeType
              ? computers
                  .find((c) => c.computer_id === computerId)
                  ?.runtimes?.find((r) => r.type === runtimeType)
              : undefined;
            const matchedRuntimeModel =
              modelId && runtimeType
                ? findRuntimeModelMatch(
                    matchedRuntime?.models,
                    runtimeType,
                    modelId,
                  )
                : undefined;
            const resolvedLocal = resolveVerifiedLocalModelMatch({
              modelId,
              ...(matchedRuntimeModel?.id
                ? { resolvedModelId: matchedRuntimeModel.id }
                : {}),
              ...(runtimeType ? { runtimeType } : {}),
              actorId: item.actor.id,
              agentManagementId: item.agent_management_id,
              localModels: computerId
                ? (modelsByComputer.get(computerId) ?? [])
                : [],
            });
            const matchedLocal = resolvedLocal.matchedLocal;
            const modelLabel =
              matchedLocal?.name ||
              matchedRuntimeModel?.label ||
              matchedRuntimeModel?.id ||
              modelId ||
              undefined;
            return {
              actorId: item.actor.id,
              displayName: item.actor.display_name,
              isAnotherMe: item.agent_type === "anotherme",
              ...(modelId ? { modelId } : {}),
              ...(modelLabel ? { modelLabel } : {}),
              isLocal: resolvedLocal.isLocal,
              supportsVision: matchedLocal
                ? matchedLocal.vision
                : ("unknown" as const),
              blockedByAirgap: airgapEnabled && !resolvedLocal.isLocal,
            };
          })
          .sort((a, b) =>
            a.isAnotherMe !== b.isAnotherMe
              ? a.isAnotherMe
                ? -1
                : 1
              : a.displayName.localeCompare(b.displayName),
          );
        onLoaded(mapped);
      })
      .catch(() => undefined);
    return () => {
      active = false;
    };
  }, [airgapEnabled, onLoaded, runtime, tenantId]);
  return null;
}

export interface PointChatSettingsPageProps {
  readonly agents?: readonly PointChatAgentOption[];
}

export function PointChatSettingsPage({
  agents: agentsProp,
}: PointChatSettingsPageProps = {}) {
  const t = useT();
  const inDesktop = isDesktopShell();
  const bridge = desktopPointChat();
  const permissionsBridge = desktopPermissions();
  const runtime = useOptionalTeamHubRuntime();
  const inRouter = useInRouterContext();
  const params = useParams();
  const tenantId = params.tenantId;
  const { enabled: airgapEnabled } = useAirgap();
  const platform = desktopPlatform();

  const {
    settingsState,
    loadError,
    saving,
    error,
    setError,
    recording,
    setRecording,
    loadSettings,
    applyPatch,
    mountedRef,
  } = usePointChatSettingsBridge(inDesktop, bridge);
  const [loadedAgents, setLoadedAgents] = useState<
    readonly PointChatAgentOption[]
  >([]);
  const [loadedAgentsReady, setLoadedAgentsReady] = useState(false);
  const [starting, setStarting] = useState(false);
  const [guideOpen, setGuideOpen] = useState(false);
  const [permOverview, setPermOverview] =
    useState<DesktopPermissionOverview | null>(null);
  const [permBusy, setPermBusy] = useState(false);
  const startingRef = useRef(false);

  const agents = agentsProp ?? loadedAgents;
  const agentsLoaded = agentsProp !== undefined || loadedAgentsReady;
  const handleAgentsLoaded = useCallback(
    (next: readonly PointChatAgentOption[]) => {
      setLoadedAgents(next);
      setLoadedAgentsReady(true);
    },
    [],
  );

  useEffect(() => {
    setLoadedAgents([]);
    setLoadedAgentsReady(false);
    setError(null);
  }, [setError, tenantId]);

  const refreshPermissions = useCallback(async () => {
    const getOverview = permissionsBridge?.getOverview;
    if (!getOverview) return;
    setPermBusy(true);
    try {
      const overview = await invokeBridge(() =>
        getOverview.call(permissionsBridge),
      );
      if (mountedRef.current && overview && typeof overview === "object") {
        setPermOverview(overview);
      }
    } catch {
      // Keep last known permission state on transient failure.
    } finally {
      if (mountedRef.current) setPermBusy(false);
    }
  }, [mountedRef, permissionsBridge]);

  useEffect(() => {
    if (inDesktop && bridge && permissionsBridge?.getOverview) {
      void refreshPermissions();
    }
  }, [bridge, inDesktop, permissionsBridge, refreshPermissions]);

  const settingsBasePath = tenantId ? `/t/${tenantId}/settings` : "/settings";

  // Graceful fallback when visited directly in a browser
  if (!inDesktop || !bridge) {
    return (
      <SettingsPage data-testid="point-chat-desktop-only" title={t(m.title)}>
        <SettingsCard className="p-6" divided={false}>
          <div className="flex items-start gap-3">
            <span className="flex size-10 shrink-0 items-center justify-center rounded-xl bg-muted text-foreground/80">
              <Icon icon={LaptopIcon} size={20} />
            </span>
            <div className="min-w-0 flex-1 space-y-2">
              <h2 className="text-base font-medium text-foreground">
                {t(m.desktopOnlyTitle)}
              </h2>
              <p className="text-sm text-muted-foreground">
                {t(m.desktopOnlyDescription)}
              </p>
              {inRouter ? (
                <div className="pt-1">
                  <Link
                    className="inline-flex items-center gap-1.5 rounded-lg border border-border bg-background px-3 py-1.5 text-xs font-medium text-foreground hover:bg-accent"
                    to={`${settingsBasePath}/shortcuts`}
                  >
                    <span>{t(m.desktopOnlyBackToShortcuts)}</span>
                    <Icon icon={ArrowRight01Icon} size={13} />
                  </Link>
                </div>
              ) : null}
            </div>
          </div>
        </SettingsCard>
      </SettingsPage>
    );
  }

  if (!settingsState) {
    if (loadError) {
      return (
        <SettingsPage
          data-testid="point-chat-settings-load-error"
          title={t(m.title)}
        >
          <SettingsCard className="p-6" divided={false}>
            <div className="flex items-start gap-3">
              <span className="flex size-9 shrink-0 items-center justify-center rounded-xl bg-(--app-status-danger-surface) text-(--app-status-danger-text)">
                <Icon icon={Alert02Icon} size={18} />
              </span>
              <div className="min-w-0 flex-1 space-y-2">
                <h2 className="text-sm font-medium text-foreground">
                  {t(m.loadFailedTitle)}
                </h2>
                <p className="text-xs text-muted-foreground">
                  {t(m.loadFailedDescription)}
                </p>
                <div className="pt-1">
                  <Button
                    data-testid="point-chat-settings-retry"
                    onClick={loadSettings}
                    size="compact"
                    tone="secondary"
                  >
                    <Icon icon={RefreshIcon} size={13} />
                    <span>{t(m.loadFailedRetry)}</span>
                  </Button>
                </div>
              </div>
            </div>
          </SettingsCard>
        </SettingsPage>
      );
    }
    return (
      <SettingsPage
        aria-busy="true"
        data-testid="point-chat-settings-loading"
        title={t(m.title)}
      >
        <SettingsCard
          className="flex h-44 items-center justify-center bg-app-surface-soft/60"
          divided={false}
        >
          <CalmStatusDot size="sm" tone="queued" />
        </SettingsCard>
      </SettingsPage>
    );
  }

  const {
    settings: normalized,
    shortcutRegistered,
    shortcutError,
    coreModuleSuspended,
  } = settingsState;
  const activeAccel = normalized.shortcut || DEFAULT_POINT_CHAT_ACCELERATOR;
  const formattedAccel = formatPointChatAccelerator(activeAccel);
  const isCustomAccel =
    !normalized.enabled || activeAccel !== DEFAULT_POINT_CHAT_ACCELERATOR;
  const hasShortcutConflict =
    normalized.enabled &&
    !coreModuleSuspended &&
    (!shortcutRegistered || Boolean(shortcutError));

  const anotherMeAgent = agents.find((agent) => agent.isAnotherMe);
  const otherAgents = agents.filter((agent) => !agent.isAnotherMe);
  const selectedAgentValue =
    !normalized.defaultAgentActorId ||
    normalized.defaultAgentActorId === DEFAULT_POINT_CHAT_AGENT_VALUE ||
    (anotherMeAgent &&
      normalized.defaultAgentActorId === anotherMeAgent.actorId)
      ? DEFAULT_POINT_CHAT_AGENT_VALUE
      : normalized.defaultAgentActorId;
  const resolvedSelectedAgent = resolveStrictPointChatAgent(
    agents,
    selectedAgentValue,
  );
  const selectedAgentUnavailable = agentsLoaded && !resolvedSelectedAgent;

  const permissionEntries = Array.isArray(permOverview?.permissions)
    ? permOverview.permissions
    : [];
  const accessibilityPerm = permissionEntries.find(
    (entry) => entry.id === "accessibility",
  );
  const screenRecPerm = permissionEntries.find(
    (entry) => entry.id === "screen_recording",
  );

  async function handleTryNow() {
    if (!bridge?.startSession || startingRef.current) return;
    startingRef.current = true;
    setStarting(true);
    setError(null);
    try {
      const result = await invokeBridge(() => bridge.startSession!());
      if (
        mountedRef.current &&
        result &&
        typeof result === "object" &&
        result.ok === false
      ) {
        setError(t(m.startFailed));
      }
    } catch {
      if (mountedRef.current) setError(t(m.startFailed));
    } finally {
      startingRef.current = false;
      if (mountedRef.current) setStarting(false);
    }
  }

  async function handlePermissionAction(entry: DesktopPermissionOverviewEntry) {
    if (!permissionsBridge) return;
    setPermBusy(true);
    setError(null);
    try {
      const action = entry.relaunch_required
        ? ({ action: "relaunch", subject: "linger" } as const)
        : entry.prompt === "available" &&
            (entry.id === "accessibility" || entry.id === "screen_recording")
          ? ({
              action: "prompt",
              subject: "linger",
              permission: entry.id,
            } as const)
          : ({
              action: "open_settings",
              subject: "linger",
              permission: entry.id,
            } as const);
      await invokeBridge(() => permissionsBridge.act(action));
    } catch {
      if (mountedRef.current) setError(t(m.permissionActionFailed));
    } finally {
      try {
        await refreshPermissions();
      } finally {
        if (mountedRef.current) setPermBusy(false);
      }
    }
  }

  const renderPermissionRow = (
    entry: DesktopPermissionOverviewEntry | undefined,
    title: string,
    hint: string,
    permissionId: "accessibility" | "screen_recording",
  ) => {
    const resolved: DesktopPermissionOverviewEntry = entry ?? {
      id: permissionId,
      state: "not_determined",
      prompt: "settings_only",
      relaunch_required: false,
    };
    const isGranted =
      resolved.state === "granted" && !resolved.relaunch_required;
    return (
      <SettingRow
        description={hint}
        key={permissionId}
        label={
          <span className="inline-flex flex-wrap items-center gap-2">
            <span>{title}</span>
            {isGranted ? (
              <span className="inline-flex items-center gap-1 rounded-full bg-(--app-status-success-surface) px-2 py-0.5 text-[11px] font-medium text-app-success">
                <Icon icon={Tick02Icon} size={11} />
                {t(m.permissionGranted)}
              </span>
            ) : resolved.relaunch_required ? (
              <span className="inline-flex items-center rounded-full border border-(--app-status-warning-border) bg-(--app-status-warning-surface) px-2 py-0.5 text-[11px] font-medium text-foreground">
                {t(m.permissionRelaunchNeeded)}
              </span>
            ) : (
              <span className="inline-flex items-center rounded-full border border-border bg-muted px-2 py-0.5 text-[11px] font-medium text-muted-foreground">
                {t(m.permissionNotGranted)}
              </span>
            )}
          </span>
        }
      >
        {!isGranted ? (
          <Button
            data-voice-risk="confirm"
            disabled={permBusy}
            onClick={() => void handlePermissionAction(resolved)}
            size="compact"
            tone="secondary"
          >
            {resolved.relaunch_required
              ? t(m.permissionRelaunch)
              : resolved.prompt === "available"
                ? t(m.permissionGrant)
                : t(m.permissionOpenSettings)}
          </Button>
        ) : null}
      </SettingRow>
    );
  };

  return (
    <SettingsPage
      actions={
        <>
          <Button
            aria-expanded={guideOpen}
            data-testid="point-chat-usage-guide-btn"
            onClick={() => setGuideOpen((prev) => !prev)}
            size="compact"
            tone="ghost"
          >
            <Icon icon={BookOpen01Icon} size={14} />
            <span>{t(m.usageGuideButton)}</span>
          </Button>
          {typeof bridge.startSession === "function" ? (
            <Button
              data-testid="point-chat-try-now-btn"
              disabled={
                !normalized.enabled || coreModuleSuspended || starting || saving
              }
              onClick={() => void handleTryNow()}
              size="compact"
              tone="primary"
            >
              {starting ? t(m.startingSession) : t(m.tryNow)}
            </Button>
          ) : null}
        </>
      }
      data-testid="point-chat-settings-page"
      title={t(m.title)}
    >
      {!agentsProp && inRouter && runtime ? (
        <EnrichedTenantAgentsLoader
          airgapEnabled={airgapEnabled}
          onLoaded={handleAgentsLoaded}
          runtime={runtime}
        />
      ) : null}

      {/* Core Module Suspended Banner */}
      {coreModuleSuspended ? (
        <div
          className="flex flex-wrap items-center justify-between gap-3 rounded-2xl border border-(--app-status-warning-border) bg-(--app-status-warning-surface) px-4 py-3"
          data-testid="point-chat-core-module-suspended-banner"
          role="alert"
        >
          <div className="flex min-w-0 flex-1 items-start gap-2.5">
            <Icon
              className="mt-0.5 shrink-0 text-app-warning"
              icon={Alert02Icon}
              size={16}
            />
            <div className="min-w-0">
              <p className="text-sm font-medium text-foreground">
                {t(m.coreModuleSuspendedTitle)}
              </p>
              <p className="mt-0.5 text-xs text-muted-foreground">
                {t(m.coreModuleSuspendedDescription)}
              </p>
            </div>
          </div>
          {inRouter ? (
            <Link
              className="inline-flex shrink-0 items-center gap-1 rounded-lg border border-border bg-background px-3 py-1.5 text-xs font-medium text-foreground hover:bg-accent"
              data-testid="point-chat-open-modules-link"
              to={`${settingsBasePath}/modules`}
            >
              <span>{t(m.coreModuleSuspendedAction)}</span>
              <Icon icon={ArrowRight01Icon} size={13} />
            </Link>
          ) : null}
        </div>
      ) : null}

      {/* Collapsible Usage Guide */}
      {guideOpen ? (
        <SettingsCard
          className="p-4"
          data-testid="point-chat-usage-guide-panel"
          divided={false}
        >
          <div className="flex items-center justify-between gap-2">
            <h2 className="text-sm font-medium text-foreground">
              {t(m.usageGuideTitle)}
            </h2>
            <Button
              data-voice-close
              onClick={() => setGuideOpen(false)}
              size="compact"
              tone="ghost"
            >
              {t(m.usageGuideClose)}
            </Button>
          </div>
          <ol className="mt-3 grid gap-2.5 text-xs leading-relaxed text-muted-foreground sm:grid-cols-3">
            {[m.usageGuideStep1, m.usageGuideStep2, m.usageGuideStep3].map(
              (stepMsg, idx) => (
                <li className="rounded-xl bg-muted/45 p-3" key={idx}>
                  <span className="mb-1 inline-flex size-5 items-center justify-center rounded-full bg-foreground text-[11px] font-semibold text-background">
                    {idx + 1}
                  </span>
                  <p className="mt-1">{t(stepMsg)}</p>
                </li>
              ),
            )}
          </ol>
        </SettingsCard>
      ) : null}

      {/* Master Switch, Global Shortcut & WYSIWYG Live Preview */}
      <SettingsSection
        hint={t(m.previewSectionHint)}
        title={t(m.previewSectionTitle)}
      >
        <SettingsCard>
          <SettingRow
            description={t(m.enableDescription)}
            label={t(m.enableLabel)}
          >
            <SwitchToggle
              ariaLabel={t(m.enableLabel)}
              checked={normalized.enabled}
              disabled={saving}
              onToggle={() => {
                setRecording(false);
                void applyPatch({ enabled: !normalized.enabled });
              }}
              testId="point-chat-enable-toggle"
            />
          </SettingRow>

          <SettingRow
            footer={
              <>
                {recording ? (
                  <p
                    className="mt-2 text-xs text-muted-foreground"
                    role="status"
                  >
                    {t(m.shortcutRecordPrompt)}
                  </p>
                ) : null}
                {hasShortcutConflict ? (
                  <p
                    className="mt-2 rounded-lg border border-(--app-status-warning-border) bg-(--app-status-warning-surface) px-3 py-2 text-xs text-foreground"
                    role="alert"
                  >
                    {shortcutError || t(m.shortcutConflict)}
                  </p>
                ) : null}
              </>
            }
            label={t(m.shortcutLabel)}
          >
            <div className="flex flex-wrap items-center gap-2">
              {normalized.enabled ? (
                <kbd className="inline-flex items-center rounded-md border border-border bg-muted px-2 py-0.5 font-mono text-xs text-foreground">
                  {formattedAccel}
                </kbd>
              ) : (
                <span className="text-xs text-muted-foreground">
                  {t(m.shortcutDisabled)}
                </span>
              )}
              <Button
                disabled={saving}
                onClick={() => {
                  setError(null);
                  setRecording((prev) => !prev);
                }}
                size="compact"
                tone="secondary"
              >
                {recording ? t(m.shortcutCancel) : t(m.shortcutChange)}
              </Button>
              {isCustomAccel ? (
                <Button
                  data-voice-risk="confirm"
                  disabled={saving}
                  onClick={() => {
                    setRecording(false);
                    void applyPatch({
                      shortcut: DEFAULT_POINT_CHAT_ACCELERATOR,
                      enabled: true,
                    });
                  }}
                  size="compact"
                  tone="ghost"
                >
                  {t(m.shortcutReset)}
                </Button>
              ) : null}
            </div>
          </SettingRow>
        </SettingsCard>

        <PointChatLivePreview
          airgapEnabled={airgapEnabled}
          selectedAgent={resolvedSelectedAgent}
          selectedAgentUnavailable={selectedAgentUnavailable}
          settings={normalized}
        />
      </SettingsSection>

      {/* Floating Window & Toolbar */}
      <SettingsSection
        hint={t(m.windowSectionHint)}
        title={t(m.windowSectionTitle)}
      >
        <SettingsCard>
          <SettingRow
            description={t(m.compactModeDescription)}
            label={t(m.compactModeLabel)}
          >
            <SwitchToggle
              ariaLabel={t(m.compactModeLabel)}
              checked={normalized.compactMode}
              disabled={saving}
              onToggle={() =>
                void applyPatch({ compactMode: !normalized.compactMode })
              }
              testId="point-chat-compact-toggle"
            />
          </SettingRow>

          <SettingRow
            description={t(m.rememberSizeDescription)}
            footer={
              normalized.rememberWindowSize && normalized.cardSize ? (
                <div className="mt-2 flex flex-wrap items-center justify-between gap-2 text-xs text-muted-foreground">
                  <span className="tabular-nums">
                    {t(m.rememberSizeSaved, {
                      width: normalized.cardSize.width,
                      height: normalized.cardSize.height,
                    })}
                  </span>
                  <Button
                    data-voice-risk="confirm"
                    disabled={saving}
                    onClick={() => void applyPatch({ cardSize: null })}
                    size="compact"
                    tone="ghost"
                  >
                    {t(m.rememberSizeReset)}
                  </Button>
                </div>
              ) : null
            }
            label={t(m.rememberSizeLabel)}
          >
            <SwitchToggle
              ariaLabel={t(m.rememberSizeLabel)}
              checked={normalized.rememberWindowSize}
              disabled={saving}
              onToggle={() =>
                void applyPatch({
                  rememberWindowSize: !normalized.rememberWindowSize,
                })
              }
              testId="point-chat-remember-size-toggle"
            />
          </SettingRow>

          <SettingRow
            description={t(m.autoPinDescription)}
            label={t(m.autoPinLabel)}
          >
            <SwitchToggle
              ariaLabel={t(m.autoPinLabel)}
              checked={normalized.autoPin}
              disabled={saving}
              onToggle={() => void applyPatch({ autoPin: !normalized.autoPin })}
              testId="point-chat-auto-pin-toggle"
            />
          </SettingRow>

          <SettingRow
            description={t(m.autoCloseDescription)}
            label={t(m.autoCloseLabel)}
          >
            <Select
              aria-label={t(m.autoCloseLabel)}
              className="h-9 shrink-0 rounded-lg border border-input bg-background px-2.5 text-sm sm:min-w-48"
              disabled={saving}
              onValueChange={(next) =>
                void applyPatch({
                  autoCloseOnBlur: next as DesktopPointChatAutoCloseOnBlur,
                })
              }
              value={normalized.autoCloseOnBlur}
              variant="field"
            >
              <SelectItem value="off">{t(m.autoCloseOff)}</SelectItem>
              <SelectItem value="idle-stage1">
                {t(m.autoCloseIdleStage1)}
              </SelectItem>
              <SelectItem value="idle-all">{t(m.autoCloseIdleAll)}</SelectItem>
            </Select>
          </SettingRow>

          <SettingRow
            description={t(m.opacityDescription)}
            footer={
              platform === "linux" ? (
                <p className="mt-2 text-xs text-muted-foreground">
                  {t(m.opacityLinuxNote)}
                </p>
              ) : null
            }
            label={t(m.opacityLabel)}
          >
            <div className="flex items-center gap-3">
              <input
                aria-label={t(m.opacityLabel)}
                className="h-1.5 w-32 cursor-pointer accent-primary sm:w-40"
                data-testid="point-chat-opacity-slider"
                disabled={saving}
                max={Math.round(POINT_CHAT_MAX_OPACITY * 100)}
                min={Math.round(POINT_CHAT_MIN_OPACITY * 100)}
                onChange={(ev) => {
                  const pct = Number(ev.target.value);
                  if (Number.isFinite(pct)) {
                    void applyPatch({ opacity: Math.round(pct) / 100 });
                  }
                }}
                step={5}
                type="range"
                value={Math.round(normalized.opacity * 100)}
              />
              <span
                className="w-10 text-right font-mono text-xs font-medium tabular-nums text-foreground"
                data-testid="point-chat-opacity-value"
              >
                {Math.round(normalized.opacity * 100)}%
              </span>
            </div>
          </SettingRow>

          <SettingRow
            description={t(m.opaqueOnHoverDescription)}
            label={t(m.opaqueOnHoverLabel)}
          >
            <SwitchToggle
              ariaLabel={t(m.opaqueOnHoverLabel)}
              checked={normalized.opaqueOnHover}
              disabled={saving}
              onToggle={() =>
                void applyPatch({ opaqueOnHover: !normalized.opaqueOnHover })
              }
              testId="point-chat-opaque-hover-toggle"
            />
          </SettingRow>
        </SettingsCard>
      </SettingsSection>

      {/* Context, Default Agent & Fast Thinking Effort */}
      <SettingsSection
        hint={t(m.contextAgentSectionHint)}
        title={t(m.contextAgentSectionTitle)}
      >
        <SettingsCard>
          <SettingRow
            description={t(m.includeScreenshotDescription)}
            label={t(m.includeScreenshotLabel)}
          >
            <SwitchToggle
              ariaLabel={t(m.includeScreenshotLabel)}
              checked={normalized.includeScreenshot}
              disabled={saving}
              onToggle={() =>
                void applyPatch({
                  includeScreenshot: !normalized.includeScreenshot,
                })
              }
            />
          </SettingRow>

          <SettingRow
            description={t(m.includeSurroundingDescription)}
            label={t(m.includeSurroundingLabel)}
          >
            <SwitchToggle
              ariaLabel={t(m.includeSurroundingLabel)}
              checked={normalized.includeSurroundingContext}
              disabled={saving}
              onToggle={() =>
                void applyPatch({
                  includeSurroundingContext:
                    !normalized.includeSurroundingContext,
                })
              }
            />
          </SettingRow>

          <SettingRow
            description={t(m.defaultAgentDescription)}
            footer={
              <div
                className="mt-2.5 flex flex-wrap items-center justify-between gap-2 rounded-xl bg-muted/40 px-3 py-2 text-xs"
                data-testid="point-chat-default-agent-meta"
              >
                <div className="flex flex-wrap items-center gap-1.5">
                  {selectedAgentUnavailable ? (
                    <span
                      className="rounded-full bg-(--app-status-danger-surface) px-2 py-0.5 text-[11px] font-medium text-app-danger"
                      data-testid="point-chat-default-agent-unavailable"
                    >
                      {t(m.agentBadgeUnavailable)}
                    </span>
                  ) : (
                    <>
                      {resolvedSelectedAgent?.modelLabel ? (
                        <span className="font-mono text-foreground">
                          {resolvedSelectedAgent.modelLabel}
                        </span>
                      ) : null}
                      {resolvedSelectedAgent?.blockedByAirgap ? (
                        <span className="rounded-full bg-(--app-status-danger-surface) px-2 py-0.5 text-[11px] font-medium text-app-danger">
                          {t(m.agentBadgeAirgapBlocked)}
                        </span>
                      ) : resolvedSelectedAgent?.isLocal ? (
                        <span className="rounded-full bg-(--app-status-success-surface) px-2 py-0.5 text-[11px] font-medium text-app-success">
                          {t(m.agentBadgeLocal)}
                        </span>
                      ) : resolvedSelectedAgent ? (
                        <span className="rounded-full bg-muted px-2 py-0.5 text-[11px] font-medium text-muted-foreground">
                          {t(m.agentBadgeCloud)}
                        </span>
                      ) : null}
                      {resolvedSelectedAgent?.supportsVision === true ? (
                        <span className="rounded-full border border-border bg-background px-2 py-0.5 text-[11px] text-foreground">
                          {t(m.agentBadgeVision)}
                        </span>
                      ) : resolvedSelectedAgent?.supportsVision === false ? (
                        <span className="rounded-full border border-border bg-background px-2 py-0.5 text-[11px] text-muted-foreground">
                          {t(m.agentBadgeTextOnly)}
                        </span>
                      ) : null}
                    </>
                  )}
                </div>
                {inRouter ? (
                  <Link
                    className="inline-flex items-center gap-1 font-medium text-foreground hover:underline"
                    data-testid="point-chat-open-models-link"
                    to={`${settingsBasePath}/models`}
                  >
                    <span>{t(m.openModelSettings)}</span>
                    <Icon icon={ArrowRight01Icon} size={13} />
                  </Link>
                ) : null}
              </div>
            }
            label={t(m.defaultAgentLabel)}
          >
            <Select
              aria-label={t(m.defaultAgentLabel)}
              className="h-9 shrink-0 rounded-lg border border-input bg-background px-2.5 text-sm sm:min-w-44"
              disabled={saving}
              onValueChange={(next) => {
                setRecording(false);
                void applyPatch({ defaultAgentActorId: next });
              }}
              value={selectedAgentValue}
              variant="field"
            >
              <SelectItem value={DEFAULT_POINT_CHAT_AGENT_VALUE}>
                {t(m.defaultAgentAnotherMe)}
              </SelectItem>
              {selectedAgentValue !== DEFAULT_POINT_CHAT_AGENT_VALUE &&
              !resolvedSelectedAgent ? (
                <SelectItem value={selectedAgentValue}>
                  {t(m.agentBadgeUnavailable)}
                </SelectItem>
              ) : null}
              {otherAgents.map((agent) => (
                <SelectItem key={agent.actorId} value={agent.actorId}>
                  {agent.displayName}
                </SelectItem>
              ))}
            </Select>
          </SettingRow>

          <SettingRow
            description={t(m.reasoningEffortDescription)}
            label={t(m.reasoningEffortLabel)}
          >
            <Select
              aria-label={t(m.reasoningEffortLabel)}
              className="h-9 shrink-0 rounded-lg border border-input bg-background px-2.5 text-sm sm:min-w-44"
              disabled={saving}
              onValueChange={(next) =>
                void applyPatch({
                  reasoningEffort: next as DesktopPointChatReasoningEffort,
                })
              }
              value={normalized.reasoningEffort}
              variant="field"
            >
              <SelectItem value="low">{t(m.effortLow)}</SelectItem>
              <SelectItem value="default">{t(m.effortDefault)}</SelectItem>
              <SelectItem value="medium">{t(m.effortMedium)}</SelectItem>
              <SelectItem value="high">{t(m.effortHigh)}</SelectItem>
            </Select>
          </SettingRow>
        </SettingsCard>
      </SettingsSection>

      {/* Quick Actions Customization */}
      <PointChatQuickActionsSection
        actions={normalized.quickActions}
        agents={agents}
        agentsLoaded={agentsLoaded}
        onToggleSmartOrdering={(next) =>
          void applyPatch({ smartActionOrdering: next })
        }
        onUpdateActions={(next) => applyPatch({ quickActions: next })}
        saving={saving}
        smartOrdering={normalized.smartActionOrdering}
      />

      {/* Built-in 4-Layer Privacy Shield & Custom App Exclusions */}
      <PointChatPrivacySection
        airgapEnabled={airgapEnabled}
        exclusions={normalized.privacyExclusions}
        onUpdateExclusions={(next) => applyPatch({ privacyExclusions: next })}
        privacyAirlockHref={
          inRouter ? `${settingsBasePath}/privacy-router` : undefined
        }
        saving={saving}
      />

      {/* macOS System Permissions */}
      {permissionsBridge?.getOverview ? (
        <SettingsSection
          actions={
            <Button
              disabled={permBusy}
              onClick={() => void refreshPermissions()}
              size="compact"
              tone="ghost"
            >
              <Icon icon={RefreshIcon} size={12} />
              <span>{t(m.permissionsRefresh)}</span>
            </Button>
          }
          data-testid="point-chat-permissions-strip"
          meta={<Icon icon={Shield01Icon} size={13} />}
          title={t(m.permissionsHeading)}
        >
          <SettingsCard>
            {renderPermissionRow(
              accessibilityPerm,
              t(m.permissionAccessibility),
              t(m.permissionAccessibilityHint),
              "accessibility",
            )}
            {renderPermissionRow(
              screenRecPerm,
              t(m.permissionScreenRecording),
              t(m.permissionScreenRecordingHint),
              "screen_recording",
            )}
          </SettingsCard>
        </SettingsSection>
      ) : null}

      {error ? (
        <p
          className="break-words text-xs text-(--app-status-danger-text)"
          role="alert"
        >
          {error}
        </p>
      ) : null}
    </SettingsPage>
  );
}
