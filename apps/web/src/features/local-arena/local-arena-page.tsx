import { Award01Icon, ServerStack01Icon } from "@hugeicons/core-free-icons";
import { errorMessage } from "@linger/service-kit";
import { useMemo, useState } from "react";
import { useInRouterContext, useSearchParams } from "react-router";

import { Icon } from "@/components/ui/icon";
import {
  SegmentedTabs,
  type SegmentedTab,
} from "@/components/ui/segmented-tabs";
import { ComputerPicker } from "@/features/local-models/computer-picker";
import { useActiveComputer } from "@/features/settings/use-active-computer";
import { useTranslation } from "@/i18n/use-translation";

import { createLocalArenaApi, type LocalArenaApi } from "./api";
import { ComputeMeshPanel } from "./compute-mesh-panel";
import { localArenaStrings as m } from "./local-arena.messages";
import {
  useComputeMeshQuery,
  useLeaderboardQuery,
  useRecommendationsQuery,
  useToggleGameModeMutation,
} from "./queries";
import {
  SiliconLeaderboardPanel,
  type SiliconLeaderboardFilters,
} from "./silicon-leaderboard-panel";
import type {
  BottleneckKind,
  CyberRigSummary,
  HardwareClass,
  PeerRecommendationResponse,
} from "./types";

export type LocalArenaSection = "leaderboard" | "mesh";

export interface LocalArenaPageProps {
  /** Optional injected API client (defaults to TeamHub origin client). */
  readonly api?: LocalArenaApi;
  /** Optional TeamHub base URL override when using the default API client. */
  readonly baseUrl?: string;
  /** Active computer ID for Compute Mesh & Game-Mode controls. */
  readonly computerId?: string;
  /** Optional user hardware descriptor to power "Copy My Config" & Cyber Rig Card. */
  readonly localHardware?: {
    readonly gpuModel: string;
    readonly memoryGb: number;
    readonly hardwareClass?: HardwareClass;
    readonly modelId?: string;
    readonly quant?: string;
    readonly engine?: string;
    readonly decodeTokS?: number;
    readonly toksPerWatt?: number;
    readonly bandwidthEfficiencyPct?: number;
    readonly stabilityScore?: number;
    readonly thermalThrottled?: boolean;
    readonly jsonSchemaCompliancePct?: number;
    readonly toolCallFidelityPct?: number;
    readonly agentCompositeScore?: number;
    readonly bottleneckKind?: BottleneckKind;
  };
  /** Initial hub tab ("leaderboard" or "mesh"). */
  readonly initialSection?: LocalArenaSection;
  /** Optional callback when the user clicks "Apply Locally" on a peer recommendation. */
  readonly onApplyConfig?: (recommendation: PeerRecommendationResponse) => void;
}

const DEFAULT_PAGE_LIMIT = 20;

interface LocalArenaPageContentProps extends LocalArenaPageProps {
  readonly inRouter: boolean;
  readonly queryComputerId?: string;
  readonly onSelectQueryComputer?: (computerId: string) => void;
}

function RouterAwareLocalArenaPage(props: LocalArenaPageProps) {
  const [searchParams, setSearchParams] = useSearchParams();
  const queryComputerId = searchParams.get("computer")?.trim() || undefined;
  return (
    <LocalArenaPageContent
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

export function LocalArenaPage(props: LocalArenaPageProps = {}) {
  const inRouter = useInRouterContext();
  if (inRouter) {
    return <RouterAwareLocalArenaPage {...props} />;
  }
  const fallbackQueryComputer =
    typeof window !== "undefined"
      ? new URLSearchParams(window.location.search).get("computer")?.trim() ||
        undefined
      : undefined;
  return (
    <LocalArenaPageContent
      {...props}
      inRouter={false}
      queryComputerId={fallbackQueryComputer}
    />
  );
}

function LocalArenaPageContent({
  api,
  baseUrl,
  computerId,
  inRouter,
  initialSection = "leaderboard",
  localHardware,
  onApplyConfig,
  onSelectQueryComputer,
  queryComputerId,
}: LocalArenaPageContentProps) {
  const { t } = useTranslation();
  const [section, setSection] = useState<LocalArenaSection>(initialSection);
  const [offset, setOffset] = useState(0);
  const [filters, setFilters] = useState<SiliconLeaderboardFilters>({
    axis: "speed",
    hardwareClass: "",
    modelId: "",
    quant: "",
  });

  const activeComputer = useActiveComputer({
    computerIdOverride: computerId,
    queryComputerId,
    onSelectQueryComputer,
  });
  const resolvedComputerId = activeComputer.computerId ?? "";

  const client = useMemo(
    () => api ?? createLocalArenaApi({ baseUrl }),
    [api, baseUrl],
  );

  const leaderboardQuery = useLeaderboardQuery(client, {
    axis: filters.axis,
    hardwareClass: filters.hardwareClass,
    limit: DEFAULT_PAGE_LIMIT,
    modelId: filters.modelId,
    offset,
    quant: filters.quant,
  });

  const computeMeshQuery = useComputeMeshQuery(client, resolvedComputerId);
  const toggleGameModeMutation = useToggleGameModeMutation(
    client,
    resolvedComputerId,
  );

  // Only render a Cyber Rig Card and peer recommendations from real local
  // benchmark hardware — never impersonate another community entry's GPU.
  const effectiveHardware = localHardware;

  const recommendationQuery = useRecommendationsQuery(client, {
    agentCompositeScore: effectiveHardware?.agentCompositeScore,
    bandwidthEfficiencyPct: effectiveHardware?.bandwidthEfficiencyPct,
    decodeTokS: effectiveHardware?.decodeTokS,
    gpuModel: effectiveHardware?.gpuModel ?? "",
    hardwareClass: effectiveHardware?.hardwareClass,
    jsonSchemaCompliancePct: effectiveHardware?.jsonSchemaCompliancePct,
    memoryGb: effectiveHardware?.memoryGb,
    modelId: effectiveHardware?.modelId,
    stabilityScore: effectiveHardware?.stabilityScore,
    thermalThrottled: effectiveHardware?.thermalThrottled,
    toksPerWatt: effectiveHardware?.toksPerWatt,
    toolCallFidelityPct: effectiveHardware?.toolCallFidelityPct,
  });

  const rigSummary: CyberRigSummary | null = useMemo(() => {
    if (!effectiveHardware || effectiveHardware.decodeTokS == null) {
      return null;
    }
    const rec = recommendationQuery.data;
    return {
      agentCompositeScore: effectiveHardware.agentCompositeScore ?? 0,
      badges: rec?.badges ?? [],
      bottleneckKind: effectiveHardware.bottleneckKind ?? "healthy",
      decodeTokS: effectiveHardware.decodeTokS,
      engine:
        effectiveHardware.engine ?? rec?.recommended_engine ?? "llama.cpp",
      gpuModel: effectiveHardware.gpuModel,
      memoryGb: effectiveHardware.memoryGb,
      modelId: effectiveHardware.modelId ?? "local-model",
      percentile: rec?.percentiles?.overall ?? 50,
      quant: effectiveHardware.quant ?? rec?.best_quant ?? "Q4_K_M",
      stabilityScore: effectiveHardware.stabilityScore ?? 100,
      toksPerWatt: effectiveHardware.toksPerWatt,
    };
  }, [effectiveHardware, recommendationQuery.data]);

  const hubTabs: readonly SegmentedTab<LocalArenaSection>[] = [
    {
      id: "leaderboard",
      label: (
        <>
          <Icon icon={Award01Icon} size={14} />
          <span>{t(m.hubTabLeaderboard)}</span>
        </>
      ),
    },
    {
      id: "mesh",
      label: (
        <>
          <Icon icon={ServerStack01Icon} size={14} />
          <span>{t(m.hubTabMesh)}</span>
        </>
      ),
    },
  ];

  function handleFiltersChange(next: SiliconLeaderboardFilters) {
    setOffset(0);
    setFilters(next);
  }

  const computersHref =
    inRouter && activeComputer.tenantId
      ? `/t/${activeComputer.tenantId}/settings/computers`
      : undefined;

  const meshError =
    activeComputer.isError && !resolvedComputerId
      ? errorMessage(activeComputer.error)
      : computeMeshQuery.error
        ? errorMessage(computeMeshQuery.error)
        : null;

  return (
    <div
      className="mx-auto w-full max-w-6xl space-y-5 px-4 py-5"
      data-page="local-arena"
    >
      <header className="flex flex-wrap items-end justify-between gap-3">
        <div className="min-w-0 flex-1 basis-72">
          <h1 className="text-lg font-semibold tracking-tight text-foreground">
            {t(m.pageTitle)}
          </h1>
          <p className="mt-0.5 text-xs text-muted-foreground">
            {t(m.pageSubtitle)}
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          {activeComputer.pickerOptions.length > 0 && resolvedComputerId ? (
            <ComputerPicker
              onSelect={(nextId) => {
                toggleGameModeMutation.reset();
                activeComputer.selectComputer(nextId);
              }}
              options={activeComputer.pickerOptions}
              value={resolvedComputerId}
            />
          ) : null}

          <SegmentedTabs
            items={hubTabs}
            label={t(m.hubTabAriaLabel)}
            onChange={setSection}
            value={section}
          />
        </div>
      </header>

      {section === "leaderboard" ? (
        <SiliconLeaderboardPanel
          filters={filters}
          leaderboard={leaderboardQuery.data}
          leaderboardError={
            leaderboardQuery.error instanceof Error
              ? leaderboardQuery.error.message
              : null
          }
          leaderboardLoading={leaderboardQuery.isFetching}
          onApplyConfig={onApplyConfig}
          onFiltersChange={handleFiltersChange}
          onPageChange={setOffset}
          onRefresh={() => {
            void leaderboardQuery.refetch();
          }}
          recommendation={recommendationQuery.data}
          recommendationLoading={recommendationQuery.isFetching}
          rigSummary={rigSummary}
        />
      ) : (
        <ComputeMeshPanel
          computersHref={computersHref}
          error={meshError}
          gameModeError={
            toggleGameModeMutation.error
              ? errorMessage(toggleGameModeMutation.error)
              : null
          }
          loading={computeMeshQuery.isFetching || activeComputer.isLoading}
          mesh={computeMeshQuery.data}
          noComputer={!activeComputer.isLoading && !resolvedComputerId}
          onRefresh={() => {
            if (!resolvedComputerId) {
              activeComputer.refetch();
              return;
            }
            void computeMeshQuery.refetch();
          }}
          onToggleGameMode={
            resolvedComputerId
              ? (enabled) => {
                  toggleGameModeMutation.mutate(enabled);
                }
              : undefined
          }
          togglingGameMode={toggleGameModeMutation.isPending}
        />
      )}
    </div>
  );
}

export default LocalArenaPage;
