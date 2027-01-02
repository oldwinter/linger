import {
  ArrowUpRight01Icon,
  CheckmarkCircle02Icon,
  ComputerTerminal01Icon,
  Download01Icon,
  RefreshIcon,
  Search01Icon,
} from "@hugeicons/core-free-icons";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import {
  type FormEvent,
  lazy,
  Suspense,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from "react";

import { Button } from "@/components/ui/button";
import { FormFeedback } from "@/components/ui/form-feedback";
import { Icon } from "@/components/ui/icon";
import { ModalDialog } from "@/components/ui/modal-dialog";
import { Skeleton } from "@/components/ui/skeleton";
import { useAirgap } from "@/features/airgap/airgap-context";
import { resolveLayoutPolicyFromContext } from "@/features/rooms/interface-mode/layout-policy";
import { useInterfaceMode } from "@/features/rooms/interface-mode/workspace-context";
import { settingsIaMessages as ia } from "@/features/settings/settings-ia-lingerx.messages";
import { systemTelemetryQueryOptions } from "@/features/system-monitor/system-monitor-queries";
import type { TeamHubClient } from "@/features/teamhub/teamhub-client";
import {
  TeamHubError,
  TeamHubTransportError,
} from "@/features/teamhub/teamhub-error";
import type { Translate } from "@/i18n/language";
import { useTranslation } from "@/i18n/use-translation";
import { cn } from "@/lib/cn";

import { HardwareBudgetBar } from "./hardware-budget-bar";
import {
  buildHubSearchResultKeys,
  fitBadgeClass,
  formatCompactCount,
  isCustomModelObject,
  mapHubModalityToCategory,
  matchCustomEntryForHubItem,
  normalizeHubSearchBudget,
  normalizeHubSearchResults,
  normalizeHubSearchWarnings,
  safeExternalUrl,
} from "./hub-search-normalize";
import { localModelsMessages as m } from "./local-models.messages";
import { localModelsUxMessages as ux } from "./locmodel-ux-lingerx/local-models-ux.messages";
import { formatSimpleModelName } from "./locmodel-ux-lingerx/simple-mode-copy";
import {
  localModelsHubSearchQueryOptions,
  localMultimodalStatusQueryKey,
  type HubSearchFitGrade,
  type HubSearchResult,
  type LocalModelsView,
  type LocalMultimodalStatusView,
} from "./local-models-queries";
import { formatGigabytes } from "./local-models-rules";
import { localModelsCustomHubMessages as ch } from "./multi-angle/custom-hub.messages";
import {
  installLocalCustomModel,
  localCustomModelsQueryKey,
  localCustomModelsQueryOptions,
  type LocalCustomModelView,
} from "./multi-angle/custom-models-queries";

type HubSource = "all" | "huggingface" | "modelscope";
type HubFormat = "auto" | "mlx" | "gguf" | "onnx" | "all";
type HubModalityPill =
  | "all"
  | "llm"
  | "vlm"
  | "embedding"
  | "reranker"
  | "asr"
  | "tts"
  | "ocr"
  | "image"
  | "video";

const QUICK_QUERIES = ["Qwen3", "Llama 3.3", "Gemma 3", "DeepSeek"] as const;

const LazyLocalModelCheckupSlot = lazy(async () => ({
  default: (await import("./health-checkup/checkup-global-surfaces"))
    .LocalModelCheckupSlot,
}));

function formatHubSearchError(error: unknown, t: Translate): string {
  if (error instanceof TeamHubTransportError) {
    return t(m.hubSearchErrorUpstream);
  }
  if (error instanceof TeamHubError) {
    switch (error.code) {
      case "HUB_SEARCH_AIRGAP_BLOCKED":
      case "AIRGAP_BLOCKED":
        return t(m.hubSearchErrorAirgap);
      case "HUB_SEARCH_NETWORK_BLOCKED":
        return t(m.hubSearchErrorNetworkBlocked);
      case "HUB_SEARCH_RATE_LIMITED":
      case "RATE_LIMITED":
        return t(m.hubSearchErrorRateLimited);
      case "HUB_SEARCH_TIMEOUT":
      case "LOCAL_AI_CONTROL_TIMEOUT":
      case "LOCAL_AI_CONTROL_EXPIRED":
        return t(m.hubSearchErrorTimeout);
      case "LOCAL_COMPUTER_OFFLINE":
        return t(m.hubSearchOffline);
      case "HUB_SEARCH_INVALID":
      case "INVALID_REQUEST":
        return t(m.hubSearchErrorInvalid);
      case "HUB_SEARCH_UPSTREAM_FAILED":
      case "SERVICE_UNAVAILABLE":
      case "BAD_GATEWAY":
      default:
        return t(m.hubSearchErrorUpstream);
    }
  }
  return t(m.hubSearchErrorUpstream);
}

export interface HubSearchDrawerProps {
  readonly client: TeamHubClient;
  readonly computerId: string;
  readonly open: boolean;
  readonly onClose: () => void;
  readonly tenantId: string;
}

/**
 * Community Hub Explorer Drawer (`Settings > Models`) browsing HuggingFace and
 * ModelScope repositories graded against the host's 24 GiB / unified-memory budget.
 */
export function HubSearchDrawer({
  client,
  computerId,
  onClose,
  open,
  tenantId,
}: HubSearchDrawerProps) {
  const { language, t } = useTranslation();
  const showModelEngineering =
    resolveLayoutPolicyFromContext(
      useInterfaceMode(),
    ).showModelEngineeringTelemetry;
  const queryClient = useQueryClient();
  const airgap = useAirgap();
  const [draftQuery, setDraftQuery] = useState("Qwen3");
  const [submittedQuery, setSubmittedQuery] = useState("Qwen3");
  const [hub, setHub] = useState<HubSource>("all");
  const [format, setFormat] = useState<HubFormat>("auto");
  const [modality, setModality] = useState<HubModalityPill>("all");
  const [installingRepoKey, setInstallingRepoKey] = useState<string | null>(
    null,
  );
  const [installError, setInstallError] = useState<string | null>(null);
  const installingRepoKeyRef = useRef<string | null>(null);
  const installSeqRef = useRef(0);
  const isMountedRef = useRef(true);
  const refetchInFlightRef = useRef(false);

  useEffect(() => {
    isMountedRef.current = true;
    return () => {
      isMountedRef.current = false;
      installSeqRef.current += 1;
      installingRepoKeyRef.current = null;
      refetchInFlightRef.current = false;
    };
  }, []);

  useEffect(() => {
    installSeqRef.current += 1;
    installingRepoKeyRef.current = null;
    refetchInFlightRef.current = false;
    setInstallingRepoKey(null);
    setInstallError(null);
  }, [computerId, tenantId]);

  useEffect(() => {
    if (!open) {
      installSeqRef.current += 1;
      installingRepoKeyRef.current = null;
      refetchInFlightRef.current = false;
      setInstallingRepoKey(null);
      setInstallError(null);
    }
  }, [open]);

  const searchQuery = useQuery({
    ...localModelsHubSearchQueryOptions(client, tenantId, computerId, {
      query: submittedQuery,
      hub,
      format,
      modality,
      limit: 20,
    }),
    enabled: open && Boolean(tenantId && computerId),
  });

  const customModelsQuery = useQuery({
    ...localCustomModelsQueryOptions(client, tenantId, computerId),
    enabled: open && Boolean(tenantId && computerId),
  });
  const rawCustomModels = customModelsQuery.data?.models;
  const liveCustomModels: readonly LocalCustomModelView[] = Array.isArray(
    rawCustomModels,
  )
    ? rawCustomModels.filter(isCustomModelObject)
    : [];

  if (!open) return null;

  async function handleOneClickInstall(item: HubSearchResult) {
    const repoId = item.repo_id.trim();
    if (!repoId) return;
    const repoKey = `${item.hub}:${repoId}`;
    if (
      airgap.enabled ||
      installingRepoKeyRef.current !== null ||
      installingRepoKey !== null
    ) {
      return;
    }
    const existing = matchCustomEntryForHubItem(liveCustomModels, item);
    if (existing?.state === "installed" || existing?.state === "downloading") {
      return;
    }
    const reqTenantId = tenantId;
    const reqComputerId = computerId;
    const seq = ++installSeqRef.current;
    installingRepoKeyRef.current = repoKey;
    setInstallingRepoKey(repoKey);
    setInstallError(null);
    try {
      const resp = await installLocalCustomModel(
        client,
        reqTenantId,
        reqComputerId,
        {
          mode: "remote",
          repo_id: repoId,
          source: item.hub === "modelscope" ? "modelscope" : "huggingface",
          category: mapHubModalityToCategory(item.modality, modality),
          name: item.title || undefined,
        },
      );
      if (Array.isArray(resp.models)) {
        queryClient.setQueryData(
          localCustomModelsQueryKey(reqTenantId, reqComputerId),
          {
            computer_id: reqComputerId,
            online: true,
            models: resp.models.filter(isCustomModelObject),
          },
        );
      }
      await Promise.all([
        queryClient.invalidateQueries({
          queryKey: localCustomModelsQueryKey(reqTenantId, reqComputerId),
        }),
        queryClient.invalidateQueries({
          queryKey: localMultimodalStatusQueryKey(reqTenantId, reqComputerId),
        }),
      ]);
    } catch (error) {
      if (isMountedRef.current && installSeqRef.current === seq) {
        setInstallError(formatHubSearchError(error, t));
      }
    } finally {
      if (installSeqRef.current === seq) {
        installingRepoKeyRef.current = null;
        if (isMountedRef.current) {
          setInstallingRepoKey(null);
        }
      }
    }
  }

  function handleSubmit(event: FormEvent) {
    event.preventDefault();
    const nextQuery = draftQuery.trim();
    if (nextQuery === submittedQuery) {
      if (!searchQuery.isFetching && !refetchInFlightRef.current) {
        refetchInFlightRef.current = true;
        void searchQuery.refetch().finally(() => {
          refetchInFlightRef.current = false;
        });
      }
      return;
    }
    setSubmittedQuery(nextQuery);
  }

  function applyQuickQuery(term: string) {
    setDraftQuery(term);
    setSubmittedQuery(term);
  }

  function fitLabel(fit: HubSearchFitGrade | null | undefined): string {
    switch (fit) {
      case "fits_comfortably":
        return t(m.hubSearchFitComfortable);
      case "tight_fit":
        return t(m.hubSearchFitTight);
      case "exceeds_budget":
        return t(m.hubSearchFitExceeds);
      default:
        return t(m.hubSearchFitUnknown);
    }
  }

  const data = searchQuery.data;
  const budget = normalizeHubSearchBudget(data?.memory_budget) ?? null;
  const results = normalizeHubSearchResults(data?.results);
  const resultKeys = buildHubSearchResultKeys(results);
  const warnings = normalizeHubSearchWarnings(data?.warnings);

  const sourceOptions: readonly {
    readonly id: HubSource;
    readonly label: string;
  }[] = [
    { id: "all", label: t(m.hubSearchSourceAll) },
    { id: "huggingface", label: t(m.hubSearchSourceHuggingFace) },
    { id: "modelscope", label: t(m.hubSearchSourceModelScope) },
  ];

  const formatOptions: readonly {
    readonly id: HubFormat;
    readonly label: string;
  }[] = [
    { id: "auto", label: t(m.hubSearchFormatAuto) },
    { id: "mlx", label: t(m.hubSearchFormatMlx) },
    { id: "gguf", label: t(m.hubSearchFormatGguf) },
    { id: "onnx", label: t(ch.hubFormatOnnx) },
    { id: "all", label: t(ch.hubFormatAll) },
  ];

  const modalityOptions: readonly {
    readonly id: HubModalityPill;
    readonly label: string;
  }[] = [
    { id: "all", label: t(ch.hubModalityAll) },
    { id: "llm", label: t(ch.hubModalityLlm) },
    { id: "vlm", label: t(ch.hubModalityVlm) },
    { id: "embedding", label: t(ch.hubModalityEmbedding) },
    { id: "reranker", label: t(ch.hubModalityReranker) },
    { id: "asr", label: t(ch.hubModalityAsr) },
    { id: "tts", label: t(ch.hubModalityTts) },
    { id: "ocr", label: t(ch.hubModalityOcr) },
    { id: "image", label: t(ch.hubModalityImage) },
    { id: "video", label: t(ch.hubModalityVideo) },
  ];

  return (
    <ModalDialog
      closeOnBackdrop
      description={t(m.hubSearchSubtitle)}
      onClose={onClose}
      size="xl"
      title={t(m.hubSearchTitle)}
    >
      <div className="space-y-4 px-5 py-4" data-hub-search-drawer="">
        {/* Search & Filter Toolbar */}
        <form className="space-y-2.5" onSubmit={handleSubmit}>
          <div className="flex flex-wrap items-center gap-2">
            <div className="relative min-w-[200px] flex-1">
              <Icon
                className="pointer-events-none absolute top-1/2 left-2.5 -translate-y-1/2 text-muted-foreground"
                icon={Search01Icon}
                size={14}
              />
              <input
                aria-label={t(m.hubSearchPlaceholder)}
                className="h-8 w-full rounded-lg border border-border bg-card pr-3 pl-8 text-xs text-foreground placeholder:text-app-placeholder focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                maxLength={200}
                onChange={(e) => setDraftQuery(e.target.value)}
                placeholder={t(m.hubSearchPlaceholder)}
                type="search"
                value={draftQuery}
              />
            </div>
            <Button
              loading={searchQuery.isFetching}
              size="compact"
              tone="primary"
              type="submit"
            >
              {t(m.hubSearchSubmit)}
            </Button>
          </div>

          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex flex-wrap items-center gap-2">
              <div
                aria-label={t(m.hubSearchSourceLabel)}
                className={cn(
                  "inline-flex rounded-lg border border-border",
                  "bg-muted/60 p-0.5 text-xs",
                )}
                role="group"
              >
                {sourceOptions.map((opt) => (
                  <button
                    aria-pressed={hub === opt.id}
                    className={cn(
                      "rounded-md px-2.5 py-1 font-medium transition-colors",
                      "focus-visible:outline-none focus-visible:ring-2",
                      "focus-visible:ring-ring motion-reduce:transition-none",
                      hub === opt.id
                        ? "bg-card text-foreground shadow-2xs"
                        : "text-muted-foreground hover:text-foreground",
                    )}
                    data-hub-source={opt.id}
                    key={opt.id}
                    onClick={() => setHub(opt.id)}
                    type="button"
                  >
                    {opt.label}
                  </button>
                ))}
              </div>

              {showModelEngineering ? (
                <div
                  aria-label={t(m.hubSearchFormatLabel)}
                  className={cn(
                    "inline-flex rounded-lg border border-border",
                    "bg-muted/60 p-0.5 text-xs",
                  )}
                  role="group"
                >
                  {formatOptions.map((opt) => (
                    <button
                      aria-pressed={format === opt.id}
                      className={cn(
                        "rounded-md px-2 py-1 font-medium transition-colors",
                        "focus-visible:outline-none focus-visible:ring-2",
                        "focus-visible:ring-ring motion-reduce:transition-none",
                        format === opt.id
                          ? "bg-card text-foreground shadow-2xs"
                          : "text-muted-foreground hover:text-foreground",
                      )}
                      data-hub-format={opt.id}
                      key={opt.id}
                      onClick={() => setFormat(opt.id)}
                      type="button"
                    >
                      {opt.label}
                    </button>
                  ))}
                </div>
              ) : (
                <span className="text-xs text-muted-foreground">
                  {t(ia.everydayHubFormatNote)}
                </span>
              )}
            </div>

            <div className="flex flex-wrap items-center gap-1">
              {QUICK_QUERIES.map((term) => (
                <button
                  className="rounded-md border border-border/70 bg-muted/40 px-2 py-0.5 text-[11px] text-muted-foreground transition-colors hover:bg-muted hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                  key={term}
                  onClick={() => applyQuickQuery(term)}
                  type="button"
                >
                  {term}
                </button>
              ))}
            </div>
          </div>

          {/* Multi-Modality Filter Capsules */}
          <div
            aria-label={t(ch.hubModalityLabel)}
            className="flex flex-wrap items-center gap-1.5"
            data-hub-modality-tabs=""
            role="group"
          >
            {modalityOptions.map((opt) => (
              <button
                aria-pressed={modality === opt.id}
                className={cn(
                  "rounded-full border px-2.5 py-1 text-[11px] font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring motion-reduce:transition-none",
                  modality === opt.id
                    ? "border-foreground/30 bg-foreground text-background"
                    : "border-border/70 bg-muted/35 text-muted-foreground hover:bg-muted hover:text-foreground",
                )}
                data-hub-modality={opt.id}
                key={opt.id}
                onClick={() => setModality(opt.id)}
                type="button"
              >
                {opt.label}
              </button>
            ))}
          </div>
        </form>

        {airgap.enabled ? (
          <div data-hub-airgap-notice="">
            <FormFeedback tone="warning">
              {t(ch.hubAirgapInstallHint)}
            </FormFeedback>
          </div>
        ) : null}

        {installError ? (
          <FormFeedback tone="danger">{installError}</FormFeedback>
        ) : null}

        {/* Fit thresholds for candidate models, independent of current pool use. */}
        {budget ? (
          <div
            aria-label={t(ux.budgetFitGuide)}
            className="rounded-xl border border-border bg-muted/30 px-3.5 py-2.5"
            data-hub-memory-budget=""
            role="group"
          >
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-2">
                <span className="text-xs font-medium text-foreground">
                  {t(ux.budgetFitGuide)}
                </span>
                {budget.constrained_24gb ? (
                  <span className="town-badge town-badge-warning">
                    {t(m.hubSearchBudget24GbBadge)}
                  </span>
                ) : null}
              </div>
              <div className="flex flex-wrap items-center gap-x-3 gap-y-1 font-mono text-[11px] tabular-nums text-muted-foreground">
                <span>
                  {t(ux.budgetLimit, {
                    size: formatGigabytes(budget.safe_budget_bytes, t),
                  })}
                </span>
                <span className="text-foreground">
                  {t(ux.budgetComfortable, {
                    size: formatGigabytes(budget.comfortable_bytes, t),
                  })}
                </span>
                <span>
                  {t(m.hubSearchBudgetReserve, {
                    size: formatGigabytes(budget.system_reserve_bytes, t),
                  })}
                </span>
                <span>
                  {t(m.hubSearchBudgetTotal, {
                    size: formatGigabytes(budget.total_bytes, t),
                  })}
                </span>
              </div>
            </div>
          </div>
        ) : null}

        {/* Partial Hub Warnings */}
        {warnings.length > 0 ? (
          <div className="space-y-1.5">
            {warnings.map((w, idx) => (
              <FormFeedback key={`${w.hub}-${w.code}-${idx}`} tone="warning">
                {t(m.hubSearchWarningBanner, {
                  detail: w.detail || w.code,
                  hub: w.hub,
                })}
              </FormFeedback>
            ))}
          </div>
        ) : null}

        {/* Error / Offline / Unsupported / Loading / Results */}
        {searchQuery.isError ? (
          <div data-testid="hub-search-error">
            <FormFeedback tone="danger">
              {formatHubSearchError(searchQuery.error, t)}
            </FormFeedback>
          </div>
        ) : searchQuery.isPending ? (
          <div
            aria-busy="true"
            aria-label={t(m.hubSearchLoading)}
            className="space-y-2.5"
            role="status"
          >
            <Skeleton className="h-20 w-full rounded-xl" />
            <Skeleton className="h-20 w-full rounded-xl" />
            <Skeleton className="h-20 w-full rounded-xl" />
          </div>
        ) : data && !data.online ? (
          <p className="rounded-xl border border-border bg-muted/25 p-4 text-xs text-muted-foreground">
            {t(m.hubSearchOffline)}
          </p>
        ) : data && !data.supported ? (
          <p className="rounded-xl border border-border bg-muted/25 p-4 text-xs text-muted-foreground">
            {t(m.hubSearchUnsupported)}
          </p>
        ) : results.length === 0 ? (
          <p className="rounded-xl border border-dashed border-border p-6 text-center text-xs text-muted-foreground">
            {submittedQuery ? t(m.hubSearchEmpty) : t(m.hubSearchPromptHint)}
          </p>
        ) : (
          <ul
            className="max-h-[420px] space-y-2 overflow-y-auto pr-1"
            data-hub-search-results=""
          >
            {results.map((item, idx) => {
              const href = safeExternalUrl(item.url);
              const itemKey =
                resultKeys[idx] ?? `${item.hub}:${item.repo_id}:${idx}`;
              return (
                <li
                  className="rounded-xl border border-border bg-card p-3 transition-colors hover:border-border-hover"
                  data-hub-fit={item.fit ?? "unknown"}
                  data-hub-repo={item.repo_id}
                  key={itemKey}
                >
                  <div className="flex flex-wrap items-start justify-between gap-2">
                    <div className="min-w-0 flex-1">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <span
                          className={cn(
                            "truncate text-xs font-medium text-foreground",
                            showModelEngineering && "font-mono",
                          )}
                        >
                          {showModelEngineering
                            ? item.repo_id
                            : formatSimpleModelName({
                                display_name: (
                                  item.title || item.repo_id
                                ).replace(
                                  /[\s·•:/_-]+(?:GGUF|ONNX|oMLX|MLX)\b/giu,
                                  "",
                                ),
                                id: item.repo_id,
                                name: (item.title || item.repo_id).replace(
                                  /[\s·•:/_-]+(?:GGUF|ONNX|oMLX|MLX)\b/giu,
                                  "",
                                ),
                                quant: item.quantization ?? "",
                              })}
                        </span>
                        <span className="town-badge town-badge-neutral">
                          {item.hub === "modelscope"
                            ? t(m.hubSearchSourceModelScope)
                            : t(m.hubSearchSourceHuggingFace)}
                        </span>
                        <span
                          className={fitBadgeClass(item.fit)}
                          data-hub-fit-badge={item.fit ?? "unknown"}
                        >
                          {fitLabel(item.fit)}
                        </span>
                        {item.gated ? (
                          <span className="town-badge town-badge-warning">
                            {t(m.hubSearchGatedBadge)}
                          </span>
                        ) : null}
                        {!item.compatible ? (
                          <span className="town-badge town-badge-danger">
                            {t(m.hubSearchIncompatibleBadge)}
                          </span>
                        ) : null}
                      </div>

                      <div className="mt-1.5 flex flex-wrap items-center gap-x-3 gap-y-1 text-[11px] tabular-nums text-muted-foreground">
                        {item.estimated_memory_bytes != null &&
                        item.estimated_memory_bytes > 0 ? (
                          <span className="font-mono font-medium text-foreground">
                            {t(m.hubSearchEstimatedMemory, {
                              size: formatGigabytes(
                                item.estimated_memory_bytes,
                                t,
                              ),
                            })}
                          </span>
                        ) : null}
                        {showModelEngineering && item.quantization ? (
                          <span className="rounded bg-muted px-1.5 py-0.5 font-mono text-[11px] text-foreground">
                            {item.quantization}
                          </span>
                        ) : null}
                        {showModelEngineering && item.format ? (
                          <span className="font-mono uppercase text-[11px]">
                            {item.format}
                          </span>
                        ) : null}
                        {showModelEngineering && item.suggested_engine ? (
                          <span className="rounded bg-muted px-1.5 py-0.5 font-mono text-[11px] text-foreground">
                            {t(ch.hubResultSuggestedEngine, {
                              engine: item.suggested_engine,
                            })}
                          </span>
                        ) : null}
                        {item.estimated_disk_bytes != null &&
                        item.estimated_disk_bytes > 0 ? (
                          <span>
                            {t(ch.hubResultDiskSize, {
                              size: formatGigabytes(
                                item.estimated_disk_bytes,
                                t,
                              ),
                            })}
                          </span>
                        ) : null}
                        <span>
                          {t(m.hubSearchDownloads, {
                            count: formatCompactCount(item.downloads, language),
                          })}
                        </span>
                        <span>
                          {t(m.hubSearchLikes, {
                            count: formatCompactCount(item.likes, language),
                          })}
                        </span>
                        {item.license ? (
                          <span className="truncate">{item.license}</span>
                        ) : null}
                      </div>
                    </div>

                    <div className="flex shrink-0 flex-wrap items-center gap-1.5">
                      {(() => {
                        const repoKey = `${item.hub}:${item.repo_id}`;
                        const isInstalling = installingRepoKey === repoKey;
                        const liveEntry = matchCustomEntryForHubItem(
                          liveCustomModels,
                          item,
                        );
                        const liveInstalled = liveEntry?.state === "installed";
                        const liveDownloading =
                          liveEntry?.state === "downloading";
                        const liveActive = liveInstalled || liveDownloading;
                        return (
                          <Button
                            data-hub-install-repo={item.repo_id}
                            data-hub-install-state={
                              liveInstalled
                                ? "installed"
                                : liveDownloading
                                  ? "downloading"
                                  : isInstalling
                                    ? "starting"
                                    : "available"
                            }
                            disabled={
                              airgap.enabled ||
                              liveActive ||
                              installingRepoKey !== null
                            }
                            loading={isInstalling || liveDownloading}
                            onClick={() => void handleOneClickInstall(item)}
                            size="compact"
                            tone={liveActive ? "secondary" : "primary"}
                            type="button"
                          >
                            <Icon
                              icon={
                                liveInstalled
                                  ? CheckmarkCircle02Icon
                                  : Download01Icon
                              }
                              size={12}
                            />
                            <span>
                              {liveInstalled
                                ? t(ch.hubInstalledReady)
                                : liveDownloading
                                  ? t(ch.hubDownloading)
                                  : isInstalling
                                    ? t(ch.hubInstalling)
                                    : t(ch.hubOneClickInstall)}
                            </span>
                          </Button>
                        );
                      })()}
                      {href ? (
                        <a
                          className="inline-flex shrink-0 items-center gap-1 rounded-lg border border-border bg-muted/40 px-2.5 py-1 text-xs font-medium text-foreground transition-colors hover:border-border-hover hover:bg-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                          href={href}
                          rel="noopener noreferrer"
                          target="_blank"
                        >
                          <span>{t(m.hubSearchOpenCard)}</span>
                          <Icon icon={ArrowUpRight01Icon} size={12} />
                        </a>
                      ) : null}
                    </div>
                  </div>
                </li>
              );
            })}
          </ul>
        )}
      </div>
    </ModalDialog>
  );
}

function revealEngineLogs(viewport: HTMLElement) {
  const bounds = viewport.getBoundingClientRect();
  const panel = viewport.querySelector<HTMLElement>("[data-engine-logs-panel]");
  const card = panel?.getBoundingClientRect();
  if (!panel || !card?.height || !bounds.height) return false;
  const output = panel
    .querySelector("[data-engine-logs-scroller]")
    ?.getBoundingClientRect();
  // Leave a readable preview (including the padded empty state) in place.
  const previewBottom = output
    ? Math.min(output.bottom, output.top + 96)
    : card.bottom;
  if (card.top < bounds.top || previewBottom > bounds.bottom) {
    // Reveal the whole card when it fits, keeping the title on short screens.
    const fromTop = card.top - bounds.top;
    viewport.scrollTop +=
      fromTop < 0 ? fromTop : Math.min(fromTop, card.bottom - bounds.bottom);
  }
  panel
    .querySelector<HTMLElement>("[data-engine-logs-close]")
    ?.focus({ preventScroll: true });
  return true;
}

export function LocalModelsHeaderUtilities({
  canRecheck,
  client,
  computerId,
  logsOpen = false,
  onOpenDetails,
  onRecheck,
  onToggleLogs,
  rechecking,
  tenantId,
}: {
  readonly canRecheck: boolean;
  readonly client: TeamHubClient;
  readonly computerId: string;
  readonly logsOpen?: boolean;
  readonly onOpenDetails: () => void;
  readonly onRecheck: () => void;
  readonly onToggleLogs?: () => void;
  readonly rechecking: boolean;
  readonly tenantId: string;
}) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  const logsTrigger = useRef<HTMLButtonElement | null>(null);
  const previousScrollTop = useRef(0);
  useLayoutEffect(() => {
    const trigger = logsTrigger.current;
    const viewport = trigger?.closest<HTMLElement>(
      '[data-testid="settings-content-viewport"]',
    );
    if (!trigger || !viewport) return;
    if (!logsOpen) {
      logsTrigger.current = null;
      trigger.focus({ preventScroll: true });
      const bounds = viewport.getBoundingClientRect();
      const button = trigger.getBoundingClientRect();
      if (button.top < bounds.top || button.bottom > bounds.bottom) {
        viewport.scrollTop = previousScrollTop.current;
      }
      return;
    }
    previousScrollTop.current = viewport.scrollTop;
    if (revealEngineLogs(viewport)) return;
    // A deferred Settings page can mount or acquire its height after the click.
    const observer = new ResizeObserver(() => {
      if (revealEngineLogs(viewport)) observer.disconnect();
    });
    observer.observe(viewport);
    const page = trigger.closest("main");
    if (page) observer.observe(page);
    return () => observer.disconnect();
  }, [logsOpen]);
  return (
    <>
      {canRecheck ? (
        <>
          <Button
            data-open-hub-search=""
            onClick={() => setOpen(true)}
            size="compact"
            tone="subtle"
          >
            <Icon icon={Search01Icon} size={14} />
            {t(m.hubSearchOpenButton)}
          </Button>
          <Button
            loading={rechecking}
            onClick={onRecheck}
            size="compact"
            tone="subtle"
          >
            {rechecking ? null : <Icon icon={RefreshIcon} size={14} />}
            {t(m.recheckMemory)}
          </Button>
        </>
      ) : null}
      {onToggleLogs ? (
        <Button
          aria-pressed={logsOpen}
          data-open-engine-logs=""
          onClick={(event) => {
            logsTrigger.current = event.currentTarget;
            onToggleLogs();
          }}
          size="compact"
          tone={logsOpen ? "secondary" : "subtle"}
        >
          <Icon icon={ComputerTerminal01Icon} size={14} />
          {t(ux.logsOpenButton)}
        </Button>
      ) : null}
      <Button onClick={onOpenDetails} size="compact" tone="subtle">
        {t(m.details)}
      </Button>
      <HubSearchDrawer
        client={client}
        computerId={computerId}
        onClose={() => setOpen(false)}
        open={open}
        tenantId={tenantId}
      />
    </>
  );
}

export function LiveHardwareBudgetBar({
  client,
  computerId,
  liveMultimodalStatus,
  offline,
  tenantId,
  view,
}: {
  readonly client: TeamHubClient;
  readonly computerId: string;
  readonly liveMultimodalStatus?: LocalMultimodalStatusView | null;
  readonly offline: boolean;
  readonly tenantId: string;
  readonly view: LocalModelsView;
}) {
  const telemetryQuery = useQuery({
    ...systemTelemetryQueryOptions(client, tenantId, computerId),
    enabled: Boolean(
      view.available &&
      view.viewer_is_owner &&
      !offline &&
      view.computer?.status === "online",
    ),
    staleTime: 10_000,
  });
  return (
    <>
      <HardwareBudgetBar
        computerId={computerId}
        liveMultimodalStatus={liveMultimodalStatus}
        telemetryHistory={telemetryQuery.data?.telemetry?.history}
        tenantId={tenantId}
        view={view}
      />
      <Suspense fallback={null}>
        <LazyLocalModelCheckupSlot
          client={client}
          computerId={computerId}
          offline={offline}
          tenantId={tenantId}
        />
      </Suspense>
    </>
  );
}
