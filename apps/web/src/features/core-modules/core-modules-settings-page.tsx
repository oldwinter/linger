import "@/app/library-surface.css";
import {
  Activity01Icon,
  AlarmClockIcon,
  ArrowRight01Icon,
  BookOpen01Icon,
  Cancel01Icon,
  InformationCircleIcon,
  LaptopIcon,
  Mic01Icon,
  Search01Icon,
} from "@hugeicons/core-free-icons";
import BeakerIcon from "@hugeicons/core-free-icons/BeakerIcon";
import ComputerTerminal01Icon from "@hugeicons/core-free-icons/ComputerTerminal01Icon";
import DashboardSquare01Icon from "@hugeicons/core-free-icons/DashboardSquare01Icon";
import KanbanIcon from "@hugeicons/core-free-icons/KanbanIcon";
import KeyboardIcon from "@hugeicons/core-free-icons/KeyboardIcon";
import Layers01Icon from "@hugeicons/core-free-icons/Layers01Icon";
import Plug01Icon from "@hugeicons/core-free-icons/Plug01Icon";
import SmartPhone01Icon from "@hugeicons/core-free-icons/SmartPhone01Icon";
import { useMemo, useRef, useState } from "react";
import { Link, useParams } from "react-router";

import { Button } from "@/components/ui/button";
import { Icon, type IconSvgElement } from "@/components/ui/icon";
import { showToast } from "@/components/ui/toast-store";
import {
  SettingRow,
  SettingsCard,
  SettingsPage,
  SettingsSection,
  SettingsStatusBadge,
} from "@/features/settings/settings-ui";
import type { Message } from "@/i18n/messages";
import { useT } from "@/i18n/use-translation";
import { cn } from "@/lib/cn";
import { isImeComposition } from "@/lib/ime";

import type {
  CoreModuleCategory,
  CoreModuleDefinition,
  CoreModuleId,
  CoreModuleRuntimeStatus,
} from "./core-modules";
import { CORE_MODULES } from "./core-modules-catalog";
import { useCoreModules } from "./core-modules-context";
import {
  coreModuleLinkMessages,
  coreModulesMessages as m,
} from "./core-modules.messages";

interface ModulePresentation {
  readonly icon: IconSvgElement;
  readonly title: Message<string>;
  readonly description: Message<string>;
  readonly resource: Message<string>;
}

const MODULE_PRESENTATION: Readonly<Record<CoreModuleId, ModulePresentation>> =
  {
    "hud-island": {
      icon: Layers01Icon,
      title: m.modHudIslandTitle,
      description: m.modHudIslandDescription,
      resource: m.modHudIslandResource,
    },
    "quick-capture": {
      icon: KeyboardIcon,
      title: m.modQuickCaptureTitle,
      description: m.modQuickCaptureDescription,
      resource: m.modQuickCaptureResource,
    },
    "terminal-workspace": {
      icon: ComputerTerminal01Icon,
      title: m.modTerminalWorkspaceTitle,
      description: m.modTerminalWorkspaceDescription,
      resource: m.modTerminalWorkspaceResource,
    },
    "voice-transcription": {
      icon: Mic01Icon,
      title: m.modVoiceTranscriptionTitle,
      description: m.modVoiceTranscriptionDescription,
      resource: m.modVoiceTranscriptionResource,
    },
    "computer-automation": {
      icon: LaptopIcon,
      title: m.modComputerAutomationTitle,
      description: m.modComputerAutomationDescription,
      resource: m.modComputerAutomationResource,
    },
    "routines-proactive": {
      icon: AlarmClockIcon,
      title: m.modRoutinesProactiveTitle,
      description: m.modRoutinesProactiveDescription,
      resource: m.modRoutinesProactiveResource,
    },
    "room-deck": {
      icon: DashboardSquare01Icon,
      title: m.modRoomDeckTitle,
      description: m.modRoomDeckDescription,
      resource: m.modRoomDeckResource,
    },
    "personal-knowledge": {
      icon: BookOpen01Icon,
      title: m.modPersonalKnowledgeTitle,
      description: m.modPersonalKnowledgeDescription,
      resource: m.modPersonalKnowledgeResource,
    },
    "personal-pulse": {
      icon: Activity01Icon,
      title: m.modPersonalPulseTitle,
      description: m.modPersonalPulseDescription,
      resource: m.modPersonalPulseResource,
    },
    "work-dashboard": {
      icon: KanbanIcon,
      title: m.modWorkDashboardTitle,
      description: m.modWorkDashboardDescription,
      resource: m.modWorkDashboardResource,
    },
    "external-connectors": {
      icon: Plug01Icon,
      title: m.modExternalConnectorsTitle,
      description: m.modExternalConnectorsDescription,
      resource: m.modExternalConnectorsResource,
    },
    "companion-mesh": {
      icon: SmartPhone01Icon,
      title: m.modCompanionMeshTitle,
      description: m.modCompanionMeshDescription,
      resource: m.modCompanionMeshResource,
    },
  };

type FilterCategory = "all" | CoreModuleCategory;

const CATEGORY_ORDER: readonly CoreModuleCategory[] = [
  "desktop",
  "workspace",
  "automation",
  "connectivity",
];

function categoryMessage(category: FilterCategory): Message<string> {
  switch (category) {
    case "desktop":
      return m.categoryDesktop;
    case "workspace":
      return m.categoryWorkspace;
    case "automation":
      return m.categoryAutomation;
    case "connectivity":
      return m.categoryConnectivity;
    default:
      return m.categoryAll;
  }
}

function runtimeStatusMeta(status: CoreModuleRuntimeStatus): {
  readonly label: Message<string>;
  readonly tone: "warning" | "neutral";
  readonly running?: boolean;
} {
  switch (status) {
    case "running":
      return { label: m.statusRunning, tone: "neutral", running: true };
    case "paused_by_airgap":
      return { label: m.statusPausedByAirgap, tone: "warning" };
    case "not_installed":
      return { label: m.statusNotInstalled, tone: "warning" };
    case "unsupported_platform":
      return { label: m.statusUnsupported, tone: "neutral" };
    case "standby":
      return { label: m.statusStandby, tone: "neutral" };
    default:
      return { label: m.statusOff, tone: "neutral" };
  }
}

/** Settings › Core Modules: Raycast-style runtime control for built-in mature capabilities. */
export function CoreModulesSettingsPage() {
  const t = useT();
  const { tenantId } = useParams();
  const modules = useCoreModules();
  const searchRef = useRef<HTMLInputElement>(null);
  const searchComposingRef = useRef(false);
  const resetInFlightRef = useRef(false);
  const [resetting, setResetting] = useState(false);
  const [query, setQuery] = useState("");
  const [category, setCategory] = useState<FilterCategory>("all");

  const normalizedQuery = query.trim().toLowerCase();

  const filteredModules = useMemo(() => {
    return CORE_MODULES.filter((mod) => {
      if (category !== "all" && mod.category !== category) return false;
      if (!normalizedQuery) return true;
      const pres = MODULE_PRESENTATION[mod.id];
      const haystack = [
        mod.id,
        t(pres.title),
        t(pres.description),
        t(pres.resource),
      ]
        .join(" ")
        .toLowerCase();
      return haystack.includes(normalizedQuery);
    });
  }, [category, normalizedQuery, t]);

  const groupedSections = useMemo(() => {
    const categoriesToShow =
      category === "all" ? CATEGORY_ORDER : ([category] as const);
    return categoriesToShow
      .map((cat) => ({
        category: cat,
        items: filteredModules.filter((mod) => mod.category === cat),
      }))
      .filter((group) => group.items.length > 0);
  }, [category, filteredModules]);

  function clearSearch() {
    setQuery("");
    searchRef.current?.focus();
  }

  async function handleResetDefaults() {
    if (resetInFlightRef.current || modules.disabledCount === 0) return;
    resetInFlightRef.current = true;
    setResetting(true);
    try {
      const previous = await modules.resetDefaults();
      if (previous.length === 0) return;
      showToast({
        action: {
          label: t(m.undo),
          onClick: () => {
            void modules.restoreDisabled(previous);
          },
        },
        durationMs: 6_000,
        message:
          previous.length === 1
            ? t(m.resetToastOne)
            : t(m.resetToastMany, { count: previous.length }),
        tone: "neutral",
      });
    } finally {
      resetInFlightRef.current = false;
      setResetting(false);
    }
  }

  return (
    <SettingsPage
      actions={
        <Button
          data-testid="core-modules-reset"
          data-voice-risk="confirm"
          disabled={modules.disabledCount === 0 || resetting}
          loading={resetting}
          onClick={() => void handleResetDefaults()}
          size="compact"
          tone="secondary"
        >
          {t(m.resetDefaults)}
        </Button>
      }
      data-testid="core-modules-settings-page"
      title={t(m.pageTitle)}
    >
      <p className="-mt-3 text-sm leading-6 text-muted-foreground">
        {t(m.introDescription)}
      </p>

      <div
        className="flex items-start gap-2.5 rounded-xl border border-border bg-muted/40 px-4 py-3 text-xs leading-5 text-muted-foreground"
        data-testid="core-modules-data-safety"
        role="status"
      >
        <Icon
          className="mt-0.5 shrink-0 text-foreground/75"
          icon={InformationCircleIcon}
          size={15}
        />
        <span>{t(m.dataSafetyBanner)}</span>
      </div>

      {/* Search + Category pills + Live counter */}
      <div
        className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between"
        data-testid="core-modules-toolbar"
      >
        <div className="relative flex-1 max-w-xs">
          <Icon
            className={cn(
              "pointer-events-none absolute top-1/2 left-3",
              "-translate-y-1/2 text-muted-foreground",
            )}
            icon={Search01Icon}
            size={14}
          />
          <input
            aria-label={t(m.searchPlaceholder)}
            className="h-9 w-full rounded-lg border border-border bg-background pr-9 pl-8 text-xs text-foreground placeholder:text-app-placeholder focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring [&::-webkit-search-cancel-button]:hidden"
            data-testid="core-modules-search"
            onChange={(event) => setQuery(event.target.value)}
            onCompositionEnd={() => {
              searchComposingRef.current = false;
            }}
            onCompositionStart={() => {
              searchComposingRef.current = true;
            }}
            onKeyDown={(event) => {
              if (event.key !== "Escape" && event.code !== "Escape") return;
              if (searchComposingRef.current || isImeComposition(event)) {
                event.preventDefault();
                event.stopPropagation();
                return;
              }
              if (query) {
                event.preventDefault();
                setQuery("");
              }
            }}
            placeholder={t(m.searchPlaceholder)}
            ref={searchRef}
            type="search"
            value={query}
          />
          {query ? (
            <button
              aria-label={t(m.clearSearch)}
              className="absolute inset-y-0 right-0 inline-flex w-9 items-center justify-center rounded-lg text-muted-foreground hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              onClick={clearSearch}
              type="button"
            >
              <Icon icon={Cancel01Icon} size={14} />
            </button>
          ) : null}
        </div>

        <div className="flex flex-wrap items-center gap-1.5">
          {(["all", ...CATEGORY_ORDER] as const).map((cat) => {
            const selected = category === cat;
            return (
              <button
                aria-pressed={selected}
                className={cn(
                  "h-7 rounded-full border px-2.5 text-xs font-medium transition-colors duration-150 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
                  selected
                    ? "border-border bg-foreground text-background"
                    : "border-border bg-card text-muted-foreground hover:bg-muted hover:text-foreground",
                )}
                data-testid={`core-modules-cat-${cat}`}
                key={cat}
                onClick={() => setCategory(cat)}
                type="button"
              >
                {t(categoryMessage(cat))}
              </button>
            );
          })}
          <span
            className="ml-1 text-xs text-muted-foreground tabular-nums"
            data-testid="core-modules-summary"
          >
            {t(m.summaryCounts, {
              enabled: modules.enabledCount,
              disabled: modules.disabledCount,
            })}
          </span>
        </div>
      </div>

      {groupedSections.length === 0 ? (
        <div className="flex flex-col items-center gap-3 rounded-xl border border-dashed border-border px-6 py-10 text-center text-sm text-muted-foreground">
          <p>{t(m.emptySearch)}</p>
          <Button
            onClick={() => {
              setCategory("all");
              clearSearch();
            }}
            size="compact"
            tone="secondary"
            type="button"
          >
            {t(m.clearFilters)}
          </Button>
        </div>
      ) : (
        groupedSections.map((group) => (
          <SettingsSection
            key={group.category}
            title={t(categoryMessage(group.category))}
          >
            <SettingsCard>
              {group.items.map((mod) => (
                <CoreModuleRow
                  checked={modules.isEnabled(mod.id)}
                  key={mod.id}
                  module={mod}
                  onToggle={(next) => void modules.setEnabled(mod.id, next)}
                  status={modules.statuses[mod.id]}
                  tenantId={tenantId}
                />
              ))}
            </SettingsCard>
          </SettingsSection>
        ))
      )}

      {/* Clean cross-link to #975 Settings › Labs without overlapping Labs state */}
      {tenantId ? (
        <div
          className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-border bg-card px-4 py-3.5 sm:flex-nowrap"
          data-testid="core-modules-labs-crosslink"
        >
          <div className="flex min-w-0 flex-1 items-start gap-3">
            <span className="mt-0.5 flex size-8 shrink-0 items-center justify-center rounded-lg bg-muted/65 text-foreground/80">
              <Icon icon={BeakerIcon} size={16} />
            </span>
            <div className="min-w-0">
              <p className="text-sm font-medium text-foreground">
                {t(m.labsLinkTitle)}
              </p>
              <p className="mt-0.5 text-xs leading-5 text-muted-foreground">
                {t(m.labsLinkDescription)}
              </p>
            </div>
          </div>
          <Link
            className="inline-flex h-8 shrink-0 items-center gap-1.5 rounded-lg border border-border bg-background px-3 text-xs font-medium text-foreground transition-colors hover:bg-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            to={`/t/${encodeURIComponent(tenantId)}/settings/labs`}
          >
            <span>{t(m.labsLinkAction)}</span>
            <Icon icon={ArrowRight01Icon} size={13} />
          </Link>
        </div>
      ) : null}
    </SettingsPage>
  );
}

function CoreModuleRow({
  checked,
  module: mod,
  onToggle,
  status,
  tenantId,
}: {
  readonly checked: boolean;
  readonly module: CoreModuleDefinition;
  readonly onToggle: (next: boolean) => void;
  readonly status: CoreModuleRuntimeStatus;
  readonly tenantId?: string;
}) {
  const t = useT();
  const pres = MODULE_PRESENTATION[mod.id];
  const title = t(pres.title);
  const statusMeta = runtimeStatusMeta(status);
  const openPath =
    checked && mod.routeSuffix && tenantId
      ? `/t/${encodeURIComponent(tenantId)}${mod.routeSuffix}`
      : null;

  return (
    <SettingRow
      data-testid={`core-module-row-${mod.id}`}
      description={
        <span className="flex flex-col gap-0.5">
          <span>{t(pres.description)}</span>
          <span className="text-[11px] text-muted-foreground/80">
            {t(pres.resource)}
          </span>
        </span>
      }
      label={
        <span className="flex flex-wrap items-center gap-1.5">
          <span>{title}</span>
          <SettingsStatusBadge
            className={cn(
              "h-5 px-2 text-[11px]",
              statusMeta.running && "border-[var(--app-status-success-border)]",
              statusMeta.running && "bg-[var(--app-status-success-surface)]",
              statusMeta.running && "text-[var(--app-status-success-text)]",
            )}
            tone={statusMeta.tone}
          >
            {t(statusMeta.label)}
          </SettingsStatusBadge>
        </span>
      }
      leading={
        <span className="flex size-8 shrink-0 items-center justify-center rounded-lg bg-muted/65 text-foreground/80">
          <Icon icon={pres.icon} size={16} />
        </span>
      }
    >
      {openPath ? (
        <Link
          aria-label={t(coreModuleLinkMessages.open, { module: title })}
          className={cn(
            "inline-flex h-7 items-center gap-1 rounded-md px-2 text-xs font-medium",
            "text-muted-foreground transition-colors hover:bg-muted hover:text-foreground",
            "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
          )}
          to={openPath}
        >
          <span>{t(m.openModule)}</span>
          <Icon icon={ArrowRight01Icon} size={13} />
        </Link>
      ) : null}
      <input
        aria-label={title}
        checked={checked}
        className="agent-connector-switch"
        data-testid={`core-module-toggle-${mod.id}`}
        disabled={
          status === "not_installed" || status === "unsupported_platform"
        }
        onChange={(event) => onToggle(event.target.checked)}
        role="switch"
        type="checkbox"
      />
    </SettingRow>
  );
}
