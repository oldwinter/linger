import {
  AiBrain01Icon,
  AiChipIcon,
  BalanceScaleIcon,
  InformationCircleIcon,
  JudgeIcon,
  SparklesIcon,
} from "@hugeicons/core-free-icons";
import { skipToken, useQuery } from "@tanstack/react-query";
import { useMemo, useState } from "react";
import { Link, useInRouterContext, useSearchParams } from "react-router";

import { buttonClassName } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import {
  SegmentedTabs,
  type SegmentedTab,
} from "@/components/ui/segmented-tabs";
import { ComputerPicker } from "@/features/local-models/computer-picker";
import {
  localModelsQueryKey,
  type LocalModel,
} from "@/features/local-models/local-models-queries";
import { localSwitchTargets } from "@/features/local-models/local-models-rules";
import { useActiveComputer } from "@/features/settings/use-active-computer";
import { teamHubData } from "@/features/teamhub/teamhub-api";
import { useOptionalTeamHubRuntime } from "@/features/teamhub/teamhub-runtime";
import { useT } from "@/i18n/use-translation";

import { createModelArenaForgeClient, type ModelArenaForgeClient } from "./api";
import { BlindBattlePanel } from "./blind-battle-panel";
import { CyberDebatePanel } from "./cyber-debate-panel";
import { LoraForgePanel } from "./lora-forge-panel";
import { modelArenaForgeStrings as m } from "./model-arena-forge.messages";
import { SelfRefineQueuePanel } from "./self-refine-queue-panel";

export type ModelArenaForgeTab =
  | "cyber_debate"
  | "blind_battle"
  | "self_refine"
  | "lora_forge";

export interface ModelArenaForgePageProps {
  /** Optional TeamHub base URL override when using the default API client. */
  readonly baseUrl?: string;
  /** Optional API client override for tests or embedded hosts. */
  readonly client?: ModelArenaForgeClient;
  /** Local model IDs available on the active Computer. */
  readonly availableModels?: readonly string[];
  /** Optional initial active tab. */
  readonly initialTab?: ModelArenaForgeTab;
}

interface ModelArenaForgePageContentProps extends ModelArenaForgePageProps {
  readonly inRouter: boolean;
  readonly queryComputerId?: string;
  readonly onSelectQueryComputer?: (computerId: string) => void;
}

/**
 * Resolves the OpenAI-compatible inference model identifier for a local model.
 * Managed oMLX rows expose a sanitized wire ID (`/` replaced with `--`) in
 * `model.id`, whereas oMLX `/v1/chat/completions` expects the served ID stored
 * in `pi_model` (after the provider prefix) or `model.name`.
 */
export function resolveLocalArenaModelId(
  model: Pick<LocalModel, "id" | "name" | "pi_model" | "engine">,
): string {
  if (model.engine?.toLowerCase() === "omlx") {
    const piModel = model.pi_model?.trim() ?? "";
    const slashIndex = piModel.indexOf("/");
    if (slashIndex > 0) {
      const served = piModel.slice(slashIndex + 1).trim();
      if (served.length > 0) {
        return served;
      }
    }
    const name = model.name?.trim();
    if (name && name.length > 0) {
      return name;
    }
  }
  return model.id;
}

function RouterAwareModelArenaForgePage(props: ModelArenaForgePageProps) {
  const [searchParams, setSearchParams] = useSearchParams();
  const queryComputerId = searchParams.get("computer")?.trim() || undefined;
  return (
    <ModelArenaForgePageContent
      {...props}
      inRouter
      onSelectQueryComputer={(nextId) => {
        setSearchParams(
          (prev) => {
            const next = new URLSearchParams(prev);
            next.set("computer", nextId);
            return next;
          },
          { replace: true },
        );
      }}
      queryComputerId={queryComputerId}
    />
  );
}

/**
 * Lazy-loadable surface combining Cyber Debate, Blind Battle, Nightly
 * Self-Refine, and Personal LoRA Forge & Sandbox backed by the real installed
 * local models of the active Computer.
 */
export function ModelArenaForgePage(props: ModelArenaForgePageProps = {}) {
  const inRouter = useInRouterContext();
  if (inRouter) {
    return <RouterAwareModelArenaForgePage {...props} />;
  }
  return <ModelArenaForgePageContent {...props} inRouter={false} />;
}

function ModelArenaForgePageContent({
  availableModels: availableModelsProp,
  baseUrl,
  client,
  inRouter,
  initialTab = "cyber_debate",
  onSelectQueryComputer,
  queryComputerId,
}: ModelArenaForgePageContentProps) {
  const t = useT();
  const runtime = useOptionalTeamHubRuntime();
  const [activeTab, setActiveTab] = useState<ModelArenaForgeTab>(initialTab);
  const resolvedClient = useMemo(
    () => client ?? createModelArenaForgeClient({ baseUrl }),
    [baseUrl, client],
  );

  const activeComputer = useActiveComputer({
    queryComputerId,
    onSelectQueryComputer,
  });
  const shouldLoadInstalledModels = Boolean(
    availableModelsProp === undefined &&
    runtime &&
    activeComputer.tenantId &&
    activeComputer.computerId,
  );

  const tenantIdForModels = activeComputer.tenantId;
  const computerIdForModels = activeComputer.computerId;
  const localModelsQuery = useQuery({
    queryFn:
      shouldLoadInstalledModels &&
      runtime &&
      tenantIdForModels &&
      computerIdForModels
        ? ({ signal }) =>
            teamHubData(
              runtime.client.api.GET(
                "/v0/tenants/{tenantId}/local-computers/{computerId}/local-models",
                {
                  params: {
                    path: {
                      computerId: computerIdForModels,
                      tenantId: tenantIdForModels,
                    },
                  },
                  signal,
                },
              ),
            )
        : skipToken,
    queryKey: localModelsQueryKey(
      tenantIdForModels ?? "disabled",
      computerIdForModels ?? "disabled",
    ),
    refetchOnMount: "always",
    refetchOnWindowFocus: true,
    retry: false,
  });

  const installedModelIds = useMemo(() => {
    const view = localModelsQuery.data;
    if (!view) return [];
    const seen = new Set<string>();
    const resolved: string[] = [];
    for (const model of localSwitchTargets(view)) {
      const id = resolveLocalArenaModelId(model);
      if (id && !seen.has(id)) {
        seen.add(id);
        resolved.push(id);
      }
    }
    return resolved;
  }, [localModelsQuery.data]);

  const availableModels = availableModelsProp ?? installedModelIds;
  const modelsLoading =
    availableModelsProp === undefined &&
    (activeComputer.isLoading ||
      (shouldLoadInstalledModels && localModelsQuery.isLoading));
  const defaultModelId = availableModels[0] ?? "";

  const tabs: readonly SegmentedTab<ModelArenaForgeTab>[] = [
    {
      id: "cyber_debate",
      label: (
        <>
          <Icon icon={JudgeIcon} size={14} />
          <span>{t(m.tabCyberDebate)}</span>
        </>
      ),
    },
    {
      id: "blind_battle",
      label: (
        <>
          <Icon icon={BalanceScaleIcon} size={14} />
          <span>{t(m.tabBlindBattle)}</span>
        </>
      ),
    },
    {
      id: "self_refine",
      label: (
        <>
          <Icon icon={SparklesIcon} size={14} />
          <span>{t(m.tabSelfRefine)}</span>
        </>
      ),
    },
    {
      id: "lora_forge",
      label: (
        <>
          <Icon icon={AiChipIcon} size={14} />
          <span>{t(m.tabLoraForge)}</span>
        </>
      ),
    },
  ];

  const modelsHref =
    inRouter && activeComputer.tenantId
      ? `/t/${activeComputer.tenantId}/settings/models`
      : undefined;
  const computersHref =
    inRouter && activeComputer.tenantId
      ? `/t/${activeComputer.tenantId}/settings/computers`
      : undefined;
  const missingComputer =
    availableModelsProp === undefined &&
    !activeComputer.isLoading &&
    !activeComputer.computerId;

  return (
    <div className="mx-auto flex min-h-0 w-full max-w-5xl flex-col space-y-5 pb-6">
      <header className="space-y-3">
        <div className="flex flex-col gap-3 sm:flex-row sm:flex-wrap sm:items-start sm:justify-between">
          <div className="min-w-0 flex-1">
            <h1 className="flex items-center gap-2 text-2xl text-foreground">
              <Icon className="shrink-0" icon={AiBrain01Icon} size={22} />
              <span>{t(m.pageTitle)}</span>
            </h1>
            <p className="mt-1 text-sm text-muted-foreground">
              {t(m.pageSubtitle)}
            </p>
          </div>

          {availableModelsProp === undefined &&
          activeComputer.pickerOptions.length > 0 &&
          activeComputer.computerId ? (
            <ComputerPicker
              onSelect={activeComputer.selectComputer}
              options={activeComputer.pickerOptions}
              value={activeComputer.computerId}
            />
          ) : null}
        </div>

        <SegmentedTabs
          className="flex-wrap"
          items={tabs}
          label={t(m.tabsLabel)}
          onChange={setActiveTab}
          value={activeTab}
        />
      </header>

      {!modelsLoading && availableModels.length === 0 ? (
        <div
          className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-(--app-card-info-border) bg-(--app-card-info-surface) px-3.5 py-2.5 text-sm text-(--app-card-info-text)"
          data-arena-no-models="true"
          role="status"
        >
          <div className="flex min-w-0 flex-1 items-start gap-2">
            <Icon
              className="mt-[3px] shrink-0"
              icon={InformationCircleIcon}
              size={14}
            />
            <span className="min-w-0 [overflow-wrap:anywhere]">
              {missingComputer
                ? t(m.noComputerNotice)
                : t(m.noLocalModelsNotice)}
            </span>
          </div>
          {missingComputer && computersHref ? (
            <Link
              className={buttonClassName({
                className: "bg-app-surface",
                size: "compact",
                tone: "secondary",
              })}
              to={computersHref}
            >
              {t(m.openComputersAction)}
            </Link>
          ) : !missingComputer && modelsHref ? (
            <Link
              className={buttonClassName({
                className: "bg-app-surface",
                size: "compact",
                tone: "secondary",
              })}
              to={modelsHref}
            >
              {t(m.openModelsAction)}
            </Link>
          ) : null}
        </div>
      ) : null}

      <div role="tabpanel">
        {activeTab === "cyber_debate" ? (
          <CyberDebatePanel
            availableModels={availableModels}
            client={resolvedClient}
          />
        ) : activeTab === "blind_battle" ? (
          <BlindBattlePanel
            availableModels={availableModels}
            client={resolvedClient}
          />
        ) : activeTab === "self_refine" ? (
          <SelfRefineQueuePanel
            client={resolvedClient}
            defaultModelId={defaultModelId}
          />
        ) : (
          <LoraForgePanel
            availableModels={availableModels}
            client={resolvedClient}
          />
        )}
      </div>
    </div>
  );
}

export default ModelArenaForgePage;
