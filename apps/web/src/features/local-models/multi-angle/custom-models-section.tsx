import {
  ArrowRight01Icon,
  Cancel01Icon,
  CheckmarkCircle02Icon,
  Download01Icon,
  Search01Icon,
  Shield01Icon,
} from "@hugeicons/core-free-icons";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { type FormEvent, useEffect, useRef, useState } from "react";

import { Button } from "@/components/ui/button";
import { FormFeedback } from "@/components/ui/form-feedback";
import { Icon } from "@/components/ui/icon";
import { Select, SelectItem } from "@/components/ui/select";
import { useAirgap } from "@/features/airgap/airgap-context";
import { TeamHubError } from "@/features/teamhub/teamhub-error";
import { useTeamHubRuntime } from "@/features/teamhub/teamhub-runtime";
import type { Translate } from "@/i18n/language";
import { useT } from "@/i18n/use-translation";
import { cn } from "@/lib/cn";

import { HubSearchDrawer } from "../hub-search-drawer";
import { localModelsMessages } from "../local-models.messages";
import { localMultimodalStatusQueryKey } from "../local-models-queries";
import { formatGigabytes } from "../local-models-rules";
import { localModelsCustomHubMessages as m } from "./custom-hub.messages";
import {
  installLocalCustomModel,
  localCustomModelsQueryKey,
  localCustomModelsQueryOptions,
  probeLocalCustomModel,
  removeLocalCustomModel,
  type LocalCustomModelCategory,
  type LocalCustomModelProbeResponse,
  type LocalCustomModelSource,
  type LocalCustomModelView,
} from "./custom-models-queries";

const CATEGORIES: readonly LocalCustomModelCategory[] = [
  "llm",
  "vlm",
  "embedding",
  "reranker",
  "asr",
  "tts",
  "ocr",
  "image",
  "video",
  "other",
];

function categoryLabel(
  category: LocalCustomModelCategory,
  t: Translate,
): string {
  switch (category) {
    case "llm":
      return t(m.catLlm);
    case "vlm":
      return t(m.catVlm);
    case "embedding":
      return t(m.catEmbedding);
    case "reranker":
      return t(m.catReranker);
    case "asr":
      return t(m.catAsr);
    case "tts":
      return t(m.catTts);
    case "ocr":
      return t(m.catOcr);
    case "image":
      return t(m.catImage);
    case "video":
      return t(m.catVideo);
    default:
      return t(m.catOther);
  }
}

function customErrorCopy(error: unknown, t: Translate): string {
  if (error instanceof TeamHubError) {
    switch (error.code) {
      case "AIRGAP_BLOCKED":
      case "HUB_SEARCH_AIRGAP_BLOCKED":
        return t(m.errorAirgap);
      case "INVALID_REPO_ID":
        return t(m.errorInvalidRepo);
      case "INVALID_LOCAL_PATH":
      case "LOCAL_PATH_NOT_FOUND":
        return t(m.errorInvalidPath);
      case "BUILTIN_MODEL_PROTECTED":
        return t(m.errorBuiltinProtected);
      case "SYMLINK_FORBIDDEN":
        return t(m.errorSymlinkForbidden);
      case "NO_WEIGHT_FILES":
        return t(m.errorNoWeights);
      case "CUSTOM_MODEL_EXISTS":
        return t(m.errorModelExists);
      case "CUSTOM_REGISTRY_FULL":
      case "CUSTOM_REGISTRY_TOO_LARGE":
        return t(m.errorRegistryFull);
      case "JOB_RUNNING":
        return t(m.errorJobRunning);
      case "LOCAL_COMPUTER_OFFLINE":
        return t(m.errorOffline);
      case "LOCAL_MEDIA_TIMEOUT":
      case "LOCAL_AI_CONTROL_TIMEOUT":
      case "LOCAL_AI_CONTROL_EXPIRED":
        return t(m.errorTimeout);
      case "NETWORK_UNAVAILABLE":
        return t(m.errorNetworkUnavailable);
      case "PROBE_FAILED":
        return t(m.errorProbeFailed);
      default:
        return t(m.errorGeneric);
    }
  }
  return t(m.errorGeneric);
}

function stateBadge(
  state: LocalCustomModelView["state"],
  t: Translate,
): { className: string; label: string } {
  switch (state) {
    case "installed":
      return {
        className:
          "bg-(--app-status-success-surface) text-(--app-status-success-text)",
        label: t(m.stateInstalled),
      };
    case "downloading":
      return {
        className:
          "bg-(--app-status-warning-surface) text-(--app-status-warning-text)",
        label: t(m.stateDownloading),
      };
    case "removing":
      return {
        className:
          "bg-(--app-status-warning-surface) text-(--app-status-warning-text)",
        label: t(m.stateRemoving),
      };
    case "missing":
      return {
        className:
          "bg-(--app-status-danger-surface) text-(--app-status-danger-text)",
        label: t(m.stateMissing),
      };
    case "failed":
      return {
        className:
          "bg-(--app-status-danger-surface) text-(--app-status-danger-text)",
        label: t(m.stateFailed),
      };
    default:
      return {
        className: "bg-muted text-muted-foreground",
        label: t(m.stateAbsent),
      };
  }
}

function fitBadge(
  fit: LocalCustomModelProbeResponse["fit"],
  t: Translate,
): { className: string; label: string } | null {
  switch (fit) {
    case "fits_comfortably":
      return {
        className: "town-badge town-badge-success",
        label: t(localModelsMessages.hubSearchFitComfortable),
      };
    case "tight_fit":
      return {
        className: "town-badge town-badge-warning",
        label: t(localModelsMessages.hubSearchFitTight),
      };
    case "exceeds_budget":
      return {
        className: "town-badge town-badge-danger",
        label: t(localModelsMessages.hubSearchFitExceeds),
      };
    default:
      return null;
  }
}

export interface CustomModelsSectionProps {
  readonly computerId: string;
  readonly offline?: boolean;
  readonly onSwitchToByok?: () => void;
  readonly readOnly: boolean;
  readonly tenantId: string;
}

/**
 * Open custom local models manager (`Settings > Local Models > Custom`):
 * - Entry A: One-click install from any HuggingFace or ModelScope repository with live probe.
 * - Entry B: Non-destructive read-only local directory import.
 * - Live list of registered custom models with download progress, cancel, and remove/unregister.
 */
export function CustomModelsSection({
  computerId,
  offline = false,
  onSwitchToByok,
  readOnly,
  tenantId,
}: CustomModelsSectionProps) {
  const t = useT();
  const { client } = useTeamHubRuntime();
  const queryClient = useQueryClient();
  const airgap = useAirgap();

  const [drawerOpen, setDrawerOpen] = useState(false);

  const buildRemoteSelectionKey = (
    tId: string,
    cId: string,
    src: LocalCustomModelSource,
    repo: string,
  ) => `${tId}\u0000${cId}\u0000${src}\u0000${repo.trim()}`;

  // Remote repository form state
  const [repoId, setRepoId] = useState("");
  const [source, setSource] = useState<LocalCustomModelSource>("auto");
  const [remoteCategory, setRemoteCategory] =
    useState<LocalCustomModelCategory>("other");
  const [remoteCategoryDirty, setRemoteCategoryDirty] = useState(false);
  const [remoteName, setRemoteName] = useState("");
  const [remoteNameDirty, setRemoteNameDirty] = useState(false);
  const [probing, setProbing] = useState(false);
  const [probeResult, setProbeResult] =
    useState<LocalCustomModelProbeResponse | null>(null);
  const [probeSelectionKey, setProbeSelectionKey] = useState<string | null>(
    null,
  );
  const [remoteError, setRemoteError] = useState<string | null>(null);
  const [remoteNotice, setRemoteNotice] = useState<string | null>(null);
  const probeAbortRef = useRef<AbortController | null>(null);
  const probeSeqRef = useRef(0);
  const currentSelectionKey = buildRemoteSelectionKey(
    tenantId,
    computerId,
    source,
    repoId,
  );
  const currentSelectionKeyRef = useRef(currentSelectionKey);
  const remoteCategoryDirtyRef = useRef(remoteCategoryDirty);
  const remoteNameDirtyRef = useRef(remoteNameDirty);

  useEffect(() => {
    currentSelectionKeyRef.current = currentSelectionKey;
  }, [currentSelectionKey]);

  function cancelPendingProbe(clearAutoFilled = true) {
    probeSeqRef.current += 1;
    probeAbortRef.current?.abort();
    probeAbortRef.current = null;
    setProbing(false);
    setProbeResult(null);
    setProbeSelectionKey(null);
    if (clearAutoFilled) {
      if (!remoteNameDirtyRef.current) {
        setRemoteName("");
      }
      if (!remoteCategoryDirtyRef.current) {
        setRemoteCategory("other");
      }
    }
  }

  // Local directory import form state
  const [localPath, setLocalPath] = useState("");
  const [localCategory, setLocalCategory] =
    useState<LocalCustomModelCategory>("other");
  const [localName, setLocalName] = useState("");
  const [localError, setLocalError] = useState<string | null>(null);
  const [localNotice, setLocalNotice] = useState<string | null>(null);

  // List mutation state (keyed by modelId to prevent cross-item interference)
  const [busyModelId, setBusyModelId] = useState<string | null>(null);
  const [listFeedback, setListFeedback] = useState<{
    readonly text: string;
    readonly tone: "danger" | "success";
  } | null>(null);

  useEffect(() => {
    cancelPendingProbe();
    setRemoteError(null);
    setRemoteNotice(null);
    setListFeedback(null);
    return () => {
      probeAbortRef.current?.abort();
    };
  }, [computerId, tenantId]);

  const customQuery = useQuery({
    ...localCustomModelsQueryOptions(client, tenantId, computerId),
    enabled: Boolean(tenantId && computerId),
  });

  const models = customQuery.data?.models ?? [];
  const computerOffline = offline || customQuery.data?.online === false;
  const canMutate = !readOnly && !computerOffline;
  const remoteDisabled = !canMutate || airgap.enabled;

  async function refreshCustomCaches() {
    await Promise.all([
      queryClient.invalidateQueries({
        queryKey: localCustomModelsQueryKey(tenantId, computerId),
      }),
      queryClient.invalidateQueries({
        queryKey: localMultimodalStatusQueryKey(tenantId, computerId),
      }),
    ]);
  }

  async function handleProbe() {
    const trimmed = repoId.trim();
    const reqSource = source;
    if (!trimmed || remoteDisabled) return;
    const reqSelectionKey = buildRemoteSelectionKey(
      tenantId,
      computerId,
      reqSource,
      trimmed,
    );
    probeAbortRef.current?.abort();
    const controller = new AbortController();
    probeAbortRef.current = controller;
    const seq = ++probeSeqRef.current;

    setProbing(true);
    setRemoteError(null);
    setRemoteNotice(null);
    try {
      const result = await probeLocalCustomModel(
        client,
        tenantId,
        computerId,
        { repo_id: trimmed, source: reqSource },
        controller.signal,
      );
      if (
        controller.signal.aborted ||
        seq !== probeSeqRef.current ||
        currentSelectionKeyRef.current !== reqSelectionKey
      ) {
        return;
      }
      setProbeResult(result);
      setProbeSelectionKey(reqSelectionKey);
      if (!remoteCategoryDirtyRef.current && result.suggested_category) {
        setRemoteCategory(result.suggested_category);
      }
      if (!remoteNameDirtyRef.current && result.suggested_name) {
        setRemoteName(result.suggested_name);
      }
    } catch (error) {
      if (controller.signal.aborted || seq !== probeSeqRef.current) return;
      setProbeResult(null);
      setProbeSelectionKey(null);
      setRemoteError(customErrorCopy(error, t));
    } finally {
      if (seq === probeSeqRef.current) {
        setProbing(false);
      }
    }
  }

  const remoteInstallMutation = useMutation({
    mutationFn: async () => {
      const trimmed = repoId.trim();
      const submitSelectionKey = buildRemoteSelectionKey(
        tenantId,
        computerId,
        source,
        trimmed,
      );
      const matchesProbedSelection = probeSelectionKey === submitSelectionKey;
      const effectiveCategory: LocalCustomModelCategory = remoteCategoryDirty
        ? remoteCategory
        : matchesProbedSelection
          ? remoteCategory
          : "other";
      const effectiveName = remoteNameDirty
        ? remoteName.trim()
        : matchesProbedSelection
          ? remoteName.trim()
          : "";
      return await installLocalCustomModel(client, tenantId, computerId, {
        mode: "remote",
        repo_id: trimmed,
        source,
        category: effectiveCategory,
        ...(effectiveName ? { name: effectiveName } : {}),
      });
    },
    onMutate: () => {
      setRemoteError(null);
      setRemoteNotice(null);
    },
    onSuccess: async (resp) => {
      const label = resp.model?.name || repoId.trim();
      currentSelectionKeyRef.current = buildRemoteSelectionKey(
        tenantId,
        computerId,
        source,
        "",
      );
      remoteNameDirtyRef.current = false;
      remoteCategoryDirtyRef.current = false;
      cancelPendingProbe(false);
      setRemoteNotice(t(m.remoteInstallSuccess, { name: label }));
      setRepoId("");
      setRemoteName("");
      setRemoteNameDirty(false);
      setRemoteCategory("other");
      setRemoteCategoryDirty(false);
      if (Array.isArray(resp.models)) {
        queryClient.setQueryData(
          localCustomModelsQueryKey(tenantId, computerId),
          {
            computer_id: computerId,
            online: true,
            models: resp.models,
          },
        );
      }
      await refreshCustomCaches();
    },
    onError: (error) => {
      setRemoteError(customErrorCopy(error, t));
    },
  });

  const localImportMutation = useMutation({
    mutationFn: async () => {
      const trimmed = localPath.trim();
      return await installLocalCustomModel(client, tenantId, computerId, {
        mode: "local_import",
        local_path: trimmed,
        category: localCategory,
        ...(localName.trim() ? { name: localName.trim() } : {}),
      });
    },
    onMutate: () => {
      setLocalError(null);
      setLocalNotice(null);
    },
    onSuccess: async (resp) => {
      const label = resp.model?.name || localPath.trim();
      setLocalNotice(t(m.localImportSuccess, { name: label }));
      setLocalPath("");
      setLocalName("");
      if (Array.isArray(resp.models)) {
        queryClient.setQueryData(
          localCustomModelsQueryKey(tenantId, computerId),
          {
            computer_id: computerId,
            online: true,
            models: resp.models,
          },
        );
      }
      await refreshCustomCaches();
    },
    onError: (error) => {
      setLocalError(customErrorCopy(error, t));
    },
  });

  async function handleRemoveOrCancel(
    model: LocalCustomModelView,
    cancel: boolean,
  ) {
    if (!canMutate || busyModelId !== null) return;
    setBusyModelId(model.id);
    setListFeedback(null);
    try {
      const resp = await removeLocalCustomModel(
        client,
        tenantId,
        computerId,
        model.id,
        cancel,
      );
      if (Array.isArray(resp.models)) {
        queryClient.setQueryData(
          localCustomModelsQueryKey(tenantId, computerId),
          {
            computer_id: computerId,
            online: true,
            models: resp.models,
          },
        );
      }
      const feedbackText = cancel
        ? resp.cancelled === true
          ? t(m.cancelSuccess, { name: model.name })
          : resp.already_installed === true
            ? t(m.cancelAlreadyInstalled, { name: model.name })
            : t(m.cancelNoActiveDownload, { name: model.name })
        : model.origin === "local_import"
          ? t(m.removeSuccessLocal, { name: model.name })
          : t(m.removeSuccessRemote, { name: model.name });
      setListFeedback({
        tone: "success",
        text: feedbackText,
      });
      await refreshCustomCaches();
    } catch (error) {
      setListFeedback({
        tone: "danger",
        text: customErrorCopy(error, t),
      });
    } finally {
      setBusyModelId(null);
    }
  }

  function handleRemoteSubmit(event: FormEvent) {
    event.preventDefault();
    if (remoteDisabled || !repoId.trim() || remoteInstallMutation.isPending) {
      return;
    }
    remoteInstallMutation.mutate();
  }

  function handleLocalSubmit(event: FormEvent) {
    event.preventDefault();
    if (!canMutate || !localPath.trim() || localImportMutation.isPending) {
      return;
    }
    localImportMutation.mutate();
  }

  const probeFit = probeResult ? fitBadge(probeResult.fit, t) : null;

  return (
    <div className="mt-4 space-y-4" data-custom-models-panel="">
      {/* Header bar with Community Hub Explorer & BYOK quick links */}
      <section
        aria-label={t(m.customSectionHeader)}
        className="rounded-2xl border border-border bg-card px-4 py-4"
      >
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="min-w-0 flex-1">
            <h2 className="text-sm font-medium text-foreground">
              {t(m.customSectionHeader)}
            </h2>
            <p className="mt-0.5 text-xs leading-relaxed text-muted-foreground">
              {t(m.customSectionSubtitle)}
            </p>
          </div>
          <div className="flex shrink-0 flex-wrap items-center gap-2">
            <Button
              data-custom-open-hub=""
              onClick={() => setDrawerOpen(true)}
              size="compact"
              tone="primary"
            >
              <Icon icon={Search01Icon} size={14} />
              <span>{t(m.customOpenHubButton)}</span>
            </Button>
            {onSwitchToByok && !readOnly ? (
              <Button onClick={onSwitchToByok} size="compact" tone="secondary">
                <span>{t(m.customOpenByokButton)}</span>
                <Icon icon={ArrowRight01Icon} size={14} />
              </Button>
            ) : null}
          </div>
        </div>

        {airgap.enabled ? (
          <div className="mt-3" data-custom-airgap-banner="">
            <FormFeedback tone="warning">
              {t(m.customAirgapBanner)}
            </FormFeedback>
          </div>
        ) : null}
        {computerOffline ? (
          <div className="mt-3">
            <FormFeedback tone="warning">
              {t(m.customOfflineBanner)}
            </FormFeedback>
          </div>
        ) : null}
        {readOnly ? (
          <div className="mt-3">
            <FormFeedback tone="info">{t(m.customReadOnlyBanner)}</FormFeedback>
          </div>
        ) : null}

        {/* Two intuitive entry cards */}
        <div className="mt-4 grid gap-3 lg:grid-cols-2">
          {/* Card A: Remote Repository One-Click Install */}
          <form
            className="flex flex-col justify-between gap-3 rounded-xl border border-border/80 bg-muted/20 p-3.5"
            data-custom-remote-card=""
            onSubmit={handleRemoteSubmit}
          >
            <div className="space-y-3">
              <div>
                <h3 className="text-xs font-semibold text-foreground">
                  {t(m.remoteCardTitle)}
                </h3>
                <p className="mt-0.5 text-[11px] leading-relaxed text-muted-foreground">
                  {t(m.remoteCardDesc)}
                </p>
              </div>

              <div className="space-y-2">
                <label className="block space-y-1">
                  <span className="text-[11px] font-medium text-foreground/85">
                    {t(m.remoteRepoLabel)}
                  </span>
                  <div className="flex gap-1.5">
                    <input
                      aria-label={t(m.remoteRepoLabel)}
                      className="h-8 min-w-0 flex-1 rounded-lg border border-border bg-card px-2.5 font-mono text-xs text-foreground placeholder:font-sans placeholder:text-app-placeholder focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                      data-custom-repo-input=""
                      disabled={remoteDisabled}
                      maxLength={256}
                      onChange={(e) => {
                        const nextRepo = e.target.value;
                        currentSelectionKeyRef.current =
                          buildRemoteSelectionKey(
                            tenantId,
                            computerId,
                            source,
                            nextRepo,
                          );
                        cancelPendingProbe();
                        setRepoId(nextRepo);
                        setRemoteError(null);
                      }}
                      placeholder={t(m.remoteRepoPlaceholder)}
                      type="text"
                      value={repoId}
                    />
                    <Button
                      data-custom-probe-btn=""
                      disabled={remoteDisabled || !repoId.trim() || probing}
                      loading={probing}
                      onClick={() => void handleProbe()}
                      size="compact"
                      tone="secondary"
                      type="button"
                    >
                      {probing
                        ? t(m.remoteProbingButton)
                        : t(m.remoteProbeButton)}
                    </Button>
                  </div>
                </label>

                <div className="grid gap-2 sm:grid-cols-2">
                  <div className="block space-y-1">
                    <span className="block text-[11px] font-medium text-foreground/85">
                      {t(m.remoteSourceLabel)}
                    </span>
                    <Select
                      aria-label={t(m.remoteSourceLabel)}
                      className="h-8 w-full text-xs"
                      disabled={remoteDisabled}
                      onValueChange={(next) => {
                        const nextSource = next as LocalCustomModelSource;
                        currentSelectionKeyRef.current =
                          buildRemoteSelectionKey(
                            tenantId,
                            computerId,
                            nextSource,
                            repoId,
                          );
                        cancelPendingProbe();
                        setSource(nextSource);
                        setRemoteError(null);
                      }}
                      value={source}
                    >
                      <SelectItem value="auto">
                        {t(m.remoteSourceAuto)}
                      </SelectItem>
                      <SelectItem value="huggingface">
                        {t(m.remoteSourceHf)}
                      </SelectItem>
                      <SelectItem value="modelscope">
                        {t(m.remoteSourceMs)}
                      </SelectItem>
                    </Select>
                  </div>

                  <div className="block space-y-1">
                    <span className="block text-[11px] font-medium text-foreground/85">
                      {t(m.remoteCategoryLabel)}
                    </span>
                    <Select
                      aria-label={t(m.remoteCategoryLabel)}
                      className="h-8 w-full text-xs"
                      disabled={remoteDisabled}
                      onValueChange={(next) => {
                        setRemoteCategory(next as LocalCustomModelCategory);
                        remoteCategoryDirtyRef.current = true;
                        setRemoteCategoryDirty(true);
                      }}
                      value={remoteCategory}
                    >
                      {CATEGORIES.map((cat) => (
                        <SelectItem key={cat} value={cat}>
                          {categoryLabel(cat, t)}
                        </SelectItem>
                      ))}
                    </Select>
                  </div>
                </div>

                <label className="block space-y-1">
                  <span className="text-[11px] font-medium text-foreground/85">
                    {t(m.remoteNameLabel)}
                  </span>
                  <input
                    aria-label={t(m.remoteNameLabel)}
                    className="h-8 w-full rounded-lg border border-border bg-card px-2.5 text-xs text-foreground placeholder:text-app-placeholder focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                    disabled={remoteDisabled}
                    maxLength={128}
                    onChange={(e) => {
                      const next = e.target.value;
                      const dirty = next.trim().length > 0;
                      setRemoteName(next);
                      remoteNameDirtyRef.current = dirty;
                      setRemoteNameDirty(dirty);
                    }}
                    placeholder={t(m.remoteNamePlaceholder)}
                    type="text"
                    value={remoteName}
                  />
                </label>
              </div>

              {probeResult ? (
                <div
                  className="rounded-lg border border-border bg-card px-3 py-2.5 text-xs"
                  data-custom-probe-result=""
                >
                  <div className="flex flex-wrap items-center justify-between gap-1.5">
                    <span className="inline-flex items-center gap-1.5 font-medium text-foreground">
                      <Icon
                        className="text-(--app-status-success-text)"
                        icon={CheckmarkCircle02Icon}
                        size={14}
                      />
                      <span>{t(m.remoteProbeReadyTitle)}</span>
                    </span>
                    <div className="flex flex-wrap items-center gap-1">
                      <span className="town-badge town-badge-neutral">
                        {categoryLabel(probeResult.suggested_category, t)}
                      </span>
                      {probeFit ? (
                        <span className={probeFit.className}>
                          {probeFit.label}
                        </span>
                      ) : null}
                    </div>
                  </div>
                  <p className="mt-1 font-mono text-[11px] tabular-nums text-muted-foreground">
                    {t(m.remoteProbeSummary, {
                      engine: probeResult.suggested_engine,
                      files: probeResult.file_count,
                      format: probeResult.detected_format.toUpperCase(),
                      size: formatGigabytes(
                        probeResult.estimated_disk_bytes,
                        t,
                      ),
                    })}
                  </p>
                  {!probeResult.has_weights ? (
                    <p className="mt-1 text-[11px] text-(--app-status-warning-text)">
                      {t(m.remoteProbeNoWeightsWarning)}
                    </p>
                  ) : null}
                </div>
              ) : null}

              {remoteError ? (
                <FormFeedback tone="danger">{remoteError}</FormFeedback>
              ) : null}
              {remoteNotice ? (
                <FormFeedback tone="success">{remoteNotice}</FormFeedback>
              ) : null}
            </div>

            <div className="pt-1">
              <Button
                data-custom-install-remote-btn=""
                disabled={
                  remoteDisabled ||
                  !repoId.trim() ||
                  remoteInstallMutation.isPending
                }
                loading={remoteInstallMutation.isPending}
                size="compact"
                tone="primary"
                type="submit"
              >
                <Icon icon={Download01Icon} size={14} />
                <span>
                  {remoteInstallMutation.isPending
                    ? t(m.remoteInstallingButton)
                    : t(m.remoteInstallButton)}
                </span>
              </Button>
            </div>
          </form>

          {/* Card B: Non-Destructive Local Directory Import */}
          <form
            className="flex flex-col justify-between gap-3 rounded-xl border border-border/80 bg-muted/20 p-3.5"
            data-custom-local-import-card=""
            onSubmit={handleLocalSubmit}
          >
            <div className="space-y-3">
              <div>
                <h3 className="text-xs font-semibold text-foreground">
                  {t(m.localCardTitle)}
                </h3>
                <p className="mt-0.5 text-[11px] leading-relaxed text-muted-foreground">
                  {t(m.localCardDesc)}
                </p>
              </div>

              <div className="space-y-2">
                <label className="block space-y-1">
                  <span className="text-[11px] font-medium text-foreground/85">
                    {t(m.localPathLabel)}
                  </span>
                  <input
                    aria-label={t(m.localPathLabel)}
                    className="h-8 w-full rounded-lg border border-border bg-card px-2.5 font-mono text-xs text-foreground placeholder:font-sans placeholder:text-app-placeholder focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                    data-custom-local-path-input=""
                    disabled={!canMutate}
                    maxLength={4096}
                    onChange={(e) => {
                      setLocalPath(e.target.value);
                      setLocalError(null);
                    }}
                    placeholder={t(m.localPathPlaceholder)}
                    type="text"
                    value={localPath}
                  />
                </label>

                <div className="grid gap-2 sm:grid-cols-2">
                  <div className="block space-y-1">
                    <span className="block text-[11px] font-medium text-foreground/85">
                      {t(m.localCategoryLabel)}
                    </span>
                    <Select
                      aria-label={t(m.localCategoryLabel)}
                      className="h-8 w-full text-xs"
                      disabled={!canMutate}
                      onValueChange={(next) =>
                        setLocalCategory(next as LocalCustomModelCategory)
                      }
                      value={localCategory}
                    >
                      {CATEGORIES.map((cat) => (
                        <SelectItem key={cat} value={cat}>
                          {categoryLabel(cat, t)}
                        </SelectItem>
                      ))}
                    </Select>
                  </div>

                  <label className="block space-y-1">
                    <span className="text-[11px] font-medium text-foreground/85">
                      {t(m.localNameLabel)}
                    </span>
                    <input
                      aria-label={t(m.localNameLabel)}
                      className="h-8 w-full rounded-lg border border-border bg-card px-2.5 text-xs text-foreground placeholder:text-app-placeholder focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                      disabled={!canMutate}
                      maxLength={128}
                      onChange={(e) => setLocalName(e.target.value)}
                      placeholder={t(m.localNamePlaceholder)}
                      type="text"
                      value={localName}
                    />
                  </label>
                </div>
              </div>

              <div className="flex items-start gap-2 rounded-lg border border-border/70 bg-card/70 px-2.5 py-2 text-[11px] leading-relaxed text-muted-foreground">
                <Icon
                  className="mt-0.5 shrink-0 text-(--app-status-success-text)"
                  icon={Shield01Icon}
                  size={14}
                />
                <span>{t(m.localNonDestructiveNote)}</span>
              </div>

              {localError ? (
                <FormFeedback tone="danger">{localError}</FormFeedback>
              ) : null}
              {localNotice ? (
                <FormFeedback tone="success">{localNotice}</FormFeedback>
              ) : null}
            </div>

            <div className="pt-1">
              <Button
                data-custom-import-local-btn=""
                disabled={
                  !canMutate ||
                  !localPath.trim() ||
                  localImportMutation.isPending
                }
                loading={localImportMutation.isPending}
                size="compact"
                tone="secondary"
                type="submit"
              >
                {localImportMutation.isPending
                  ? t(m.localImportingButton)
                  : t(m.localImportButton)}
              </Button>
            </div>
          </form>
        </div>
      </section>

      {/* Registered Custom Models List */}
      <section
        aria-label={t(m.listTitle, { count: models.length })}
        className="rounded-2xl border border-border bg-card px-4 py-4"
        data-custom-models-list=""
      >
        <div className="flex items-center justify-between gap-2">
          <h3 className="text-sm font-medium text-foreground">
            {t(m.listTitle, { count: models.length })}
          </h3>
        </div>

        {listFeedback ? (
          <div className="mt-2.5">
            <FormFeedback tone={listFeedback.tone}>
              {listFeedback.text}
            </FormFeedback>
          </div>
        ) : null}

        {models.length === 0 ? (
          <div className="mt-3 rounded-xl border border-dashed border-border px-4 py-6 text-center">
            <p className="text-xs font-medium text-foreground">
              {t(m.listEmptyTitle)}
            </p>
            <p className="mx-auto mt-1 max-w-md text-[11px] leading-relaxed text-muted-foreground">
              {t(m.listEmptyBody)}
            </p>
          </div>
        ) : (
          <ul className="mt-3 space-y-2.5">
            {models.map((model) => {
              const badge = stateBadge(model.state, t);
              const isBusy = busyModelId === model.id;
              const isDownloading = model.state === "downloading";
              const job = model.job;
              const pct =
                job?.total_bytes &&
                job.total_bytes > 0 &&
                job.done_bytes != null
                  ? Math.min(
                      100,
                      Math.round((job.done_bytes / job.total_bytes) * 100),
                    )
                  : null;

              return (
                <li
                  className="rounded-xl border border-border/80 bg-muted/20 px-3.5 py-3"
                  data-custom-model-id={model.id}
                  data-custom-model-origin={model.origin}
                  key={model.id}
                >
                  <div className="flex flex-wrap items-start justify-between gap-2.5">
                    <div className="min-w-0 flex-1">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <span className="truncate text-xs font-medium text-foreground">
                          {model.name}
                        </span>
                        <span className="town-badge town-badge-neutral">
                          {model.origin === "local_import"
                            ? t(m.originLocalBadge)
                            : t(m.originRemoteBadge)}
                        </span>
                        <span className="town-badge town-badge-neutral">
                          {categoryLabel(model.category, t)}
                        </span>
                        <span
                          className={cn(
                            "inline-flex items-center rounded-md px-1.5 py-0.5 text-[11px] font-medium",
                            badge.className,
                          )}
                        >
                          {badge.label}
                        </span>
                      </div>

                      <div className="mt-1.5 flex flex-wrap items-center gap-x-3 gap-y-1 font-mono text-[11px] tabular-nums text-muted-foreground">
                        <span>{model.format.toUpperCase()}</span>
                        <span>{model.engine}</span>
                        <span>
                          {formatGigabytes(
                            model.disk_bytes > 0
                              ? model.disk_bytes
                              : model.estimated_disk_bytes,
                            t,
                          )}
                        </span>
                        {model.repo_id ? (
                          <span className="truncate">{model.repo_id}</span>
                        ) : null}
                        {model.local_path ? (
                          <span className="truncate">{model.local_path}</span>
                        ) : null}
                      </div>

                      {model.origin === "local_import" ? (
                        <p className="mt-1 text-[11px] text-muted-foreground">
                          {t(m.localKeepFilesHint)}
                        </p>
                      ) : null}

                      {isDownloading && job ? (
                        <div className="mt-2 space-y-1">
                          <div className="h-1.5 w-full overflow-hidden rounded-full bg-muted">
                            <div
                              className="h-full rounded-full bg-primary transition-[width] duration-200"
                              style={{ width: `${pct ?? 20}%` }}
                            />
                          </div>
                          <p className="font-mono text-[10px] tabular-nums text-muted-foreground">
                            {job.phase}
                            {pct !== null ? ` · ${pct}%` : ""}
                            {job.bytes_per_second && job.bytes_per_second > 0
                              ? ` · ${(job.bytes_per_second / (1024 * 1024)).toFixed(1)} MB/s`
                              : ""}
                          </p>
                        </div>
                      ) : null}

                      {model.error ? (
                        <p className="mt-1.5 text-[11px] text-(--app-status-danger-text)">
                          {model.error.message || model.error.code}
                        </p>
                      ) : null}
                    </div>

                    {canMutate ? (
                      <div className="flex shrink-0 items-center gap-1.5">
                        {isDownloading ? (
                          <Button
                            data-custom-cancel-btn={model.id}
                            disabled={busyModelId !== null}
                            loading={isBusy}
                            onClick={() =>
                              void handleRemoveOrCancel(model, true)
                            }
                            size="compact"
                            tone="subtle"
                          >
                            <Icon icon={Cancel01Icon} size={13} />
                            <span>{t(m.cancelDownloadButton)}</span>
                          </Button>
                        ) : null}
                        {model.can_remove && !isDownloading ? (
                          <Button
                            data-custom-remove-btn={model.id}
                            data-voice-risk="never"
                            disabled={busyModelId !== null}
                            loading={isBusy}
                            onClick={() =>
                              void handleRemoveOrCancel(model, false)
                            }
                            size="compact"
                            tone="subtle"
                          >
                            {model.origin === "local_import"
                              ? t(m.unregisterLocalButton)
                              : t(m.removeRemoteButton)}
                          </Button>
                        ) : null}
                      </div>
                    ) : null}
                  </div>
                </li>
              );
            })}
          </ul>
        )}
      </section>

      <HubSearchDrawer
        client={client}
        computerId={computerId}
        onClose={() => setDrawerOpen(false)}
        open={drawerOpen}
        tenantId={tenantId}
      />
    </div>
  );
}
