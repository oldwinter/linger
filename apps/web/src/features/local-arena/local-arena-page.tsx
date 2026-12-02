import { Award01Icon, ServerStack01Icon } from "@hugeicons/core-free-icons";
import { useMemo, useState } from "react";

import { Icon } from "@/components/ui/icon";
import {
  SegmentedTabs,
  type SegmentedTab,
} from "@/components/ui/segmented-tabs";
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

export function LocalArenaPage({
  api,
  baseUrl,
  computerId = "",
  initialSection = "leaderboard",
  localHardware,
  onApplyConfig,
}: LocalArenaPageProps = {}) {
  const { t } = useTranslation();
  const [section, setSection] = useState<LocalArenaSection>(initialSection);
  const [offset, setOffset] = useState(0);
  const [filters, setFilters] = useState<SiliconLeaderboardFilters>({
    axis: "speed",
    hardwareClass: "",
    modelId: "",
    quant: "",
  });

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

  const recommendationQuery = useRecommendationsQuery(client, {
    agentCompositeScore: localHardware?.agentCompositeScore,
    bandwidthEfficiencyPct: localHardware?.bandwidthEfficiencyPct,
    decodeTokS: localHardware?.decodeTokS,
    gpuModel: localHardware?.gpuModel ?? "",
    hardwareClass: localHardware?.hardwareClass,
    jsonSchemaCompliancePct: localHardware?.jsonSchemaCompliancePct,
    memoryGb: localHardware?.memoryGb,
    modelId: localHardware?.modelId,
    stabilityScore: localHardware?.stabilityScore,
    thermalThrottled: localHardware?.thermalThrottled,
    toksPerWatt: localHardware?.toksPerWatt,
    toolCallFidelityPct: localHardware?.toolCallFidelityPct,
  });

  const computeMeshQuery = useComputeMeshQuery(client, computerId);
  const toggleGameModeMutation = useToggleGameModeMutation(client, computerId);

  const rigSummary: CyberRigSummary | null = useMemo(() => {
    if (!localHardware || localHardware.decodeTokS == null) {
      return null;
    }
    const rec = recommendationQuery.data;
    return {
      agentCompositeScore: localHardware.agentCompositeScore ?? 0,
      badges: rec?.badges ?? [],
      bottleneckKind: localHardware.bottleneckKind ?? "healthy",
      decodeTokS: localHardware.decodeTokS,
      engine: localHardware.engine ?? rec?.recommended_engine ?? "llama.cpp",
      gpuModel: localHardware.gpuModel,
      memoryGb: localHardware.memoryGb,
      modelId: localHardware.modelId ?? "local-model",
      percentile: rec?.percentiles?.overall ?? 50,
      quant: localHardware.quant ?? rec?.best_quant ?? "Q4_K_M",
      stabilityScore: localHardware.stabilityScore ?? 100,
      toksPerWatt: localHardware.toksPerWatt,
    };
  }, [localHardware, recommendationQuery.data]);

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

  return (
    <div
      className="mx-auto w-full max-w-6xl space-y-5 px-4 py-5"
      data-page="local-arena"
    >
      <header className="flex flex-col gap-3 sm:flex-row sm:items-end sm:justify-between">
        <div>
          <h1 className="text-lg font-semibold tracking-tight text-foreground">
            {t(m.pageTitle)}
          </h1>
          <p className="mt-0.5 text-xs text-muted-foreground">
            {t(m.pageSubtitle)}
          </p>
        </div>

        <SegmentedTabs
          items={hubTabs}
          label={t(m.hubTabAriaLabel)}
          onChange={setSection}
          value={section}
        />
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
          error={
            computeMeshQuery.error instanceof Error
              ? computeMeshQuery.error.message
              : null
          }
          loading={computeMeshQuery.isFetching}
          mesh={computeMeshQuery.data}
          onRefresh={() => {
            void computeMeshQuery.refetch();
          }}
          onToggleGameMode={
            computerId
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
