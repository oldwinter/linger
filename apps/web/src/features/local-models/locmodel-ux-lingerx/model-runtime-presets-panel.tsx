import {
  ArrowDown01Icon,
  Copy01Icon,
  RotateLeft01Icon,
  SlidersHorizontalIcon,
  Tick02Icon,
} from "@hugeicons/core-free-icons";
import { useEffect, useId, useRef, useState } from "react";

import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { StatusPill } from "@/components/ui/status-pill";
import { commonMessages } from "@/i18n/common.messages";
import { useT } from "@/i18n/use-translation";
import { writeClipboardText } from "@/lib/clipboard";
import { cn } from "@/lib/cn";

import type { ModelEntry } from "../local-models-rules";
import {
  getDesktopModelPresetsApi,
  hasDesktopModelPresetsApi,
  inferModelPresetEngineHint,
  type LocalModelPresetView,
  type LocalModelRuntimePreset,
} from "./model-presets-client";
import { modelRuntimePresetsMessages as pm } from "./model-runtime-presets.messages";

const CONTEXT_QUICK_PICKS = [8192, 16384, 32768, 65536] as const;
const MAX_TOKENS_QUICK_PICKS = [2048, 4096, 8192] as const;
const TEMPERATURE_QUICK_PICKS = [0.2, 0.7, 1.0] as const;
const HOT_CACHE_QUICK_PICKS = ["512MB", "1GB", "2GB", "4GB"] as const;
const SSD_CACHE_QUICK_PICKS = ["8GB", "16GB", "32GB", "64GB"] as const;

interface PresetDraft {
  readonly contextLength: string;
  readonly temperature: string;
  readonly maxTokens: string;
  readonly memoryGuardGb: string;
  readonly hotCacheMaxSize: string;
  readonly pagedSsdCacheMaxSize: string;
}

interface StatusFeedback {
  readonly tone: "danger" | "info" | "success";
  readonly text: string;
}

function draftFromPreset(preset: LocalModelRuntimePreset): PresetDraft {
  return {
    contextLength:
      preset.contextLength !== undefined ? String(preset.contextLength) : "",
    hotCacheMaxSize: preset.hotCacheMaxSize ?? "",
    maxTokens: preset.maxTokens !== undefined ? String(preset.maxTokens) : "",
    memoryGuardGb:
      preset.memoryGuardGb !== undefined ? String(preset.memoryGuardGb) : "",
    pagedSsdCacheMaxSize: preset.pagedSsdCacheMaxSize ?? "",
    temperature:
      preset.temperature !== undefined ? String(preset.temperature) : "",
  };
}

function draftsEqual(a: PresetDraft, b: PresetDraft): boolean {
  return (
    a.contextLength.trim() === b.contextLength.trim() &&
    a.temperature.trim() === b.temperature.trim() &&
    a.maxTokens.trim() === b.maxTokens.trim() &&
    a.memoryGuardGb.trim() === b.memoryGuardGb.trim() &&
    a.hotCacheMaxSize.trim().toUpperCase() ===
      b.hotCacheMaxSize.trim().toUpperCase() &&
    a.pagedSsdCacheMaxSize.trim().toUpperCase() ===
      b.pagedSsdCacheMaxSize.trim().toUpperCase()
  );
}

function parseOptionalInt(raw: string): number | undefined {
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  const parsed = Number(trimmed);
  if (!Number.isFinite(parsed)) return undefined;
  return Math.trunc(parsed);
}

function parseOptionalFloat(raw: string): number | undefined {
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  const parsed = Number(trimmed);
  if (!Number.isFinite(parsed)) return undefined;
  return parsed;
}

function buildPresetPayload(
  draft: PresetDraft,
  showOmlxMemoryControls: boolean,
): LocalModelRuntimePreset {
  const contextLength = parseOptionalInt(draft.contextLength);
  const temperature = parseOptionalFloat(draft.temperature);
  const maxTokens = parseOptionalInt(draft.maxTokens);
  const memoryGuardGb = showOmlxMemoryControls
    ? parseOptionalInt(draft.memoryGuardGb)
    : undefined;
  const hotCacheMaxSize = showOmlxMemoryControls
    ? draft.hotCacheMaxSize.trim() || undefined
    : undefined;
  const pagedSsdCacheMaxSize = showOmlxMemoryControls
    ? draft.pagedSsdCacheMaxSize.trim() || undefined
    : undefined;

  return {
    ...(contextLength !== undefined ? { contextLength } : {}),
    ...(temperature !== undefined ? { temperature } : {}),
    ...(maxTokens !== undefined ? { maxTokens } : {}),
    ...(memoryGuardGb !== undefined ? { memoryGuardGb } : {}),
    ...(hotCacheMaxSize ? { hotCacheMaxSize } : {}),
    ...(pagedSsdCacheMaxSize ? { pagedSsdCacheMaxSize } : {}),
  };
}

function formatContextChip(tokens: number): string {
  return `${Math.round(tokens / 1024)}K`;
}

export interface ModelPresetAppliedEvent {
  readonly appliedMode: "next_load" | "reloaded";
}

export interface ModelRuntimePresetsPanelProps {
  readonly disabled?: boolean;
  readonly entry: ModelEntry;
  readonly isLocalDesktop?: boolean;
  readonly isSimpleMode?: boolean;
  readonly onPresetApplied?: (event: ModelPresetAppliedEvent) => void;
  readonly readOnly?: boolean;
}

function formatClampedFieldLabel(
  field: string,
  isSimpleMode: boolean,
  t: ReturnType<typeof useT>,
): string {
  switch (field) {
    case "context_length":
      return t(isSimpleMode ? pm.simpleContextLabel : pm.contextLabel);
    case "temperature":
      return t(isSimpleMode ? pm.simpleTemperatureLabel : pm.temperatureLabel);
    case "max_tokens":
      return t(isSimpleMode ? pm.simpleMaxTokensLabel : pm.maxTokensLabel);
    case "memory_guard_gb":
      return t(isSimpleMode ? pm.simpleMemoryGuardLabel : pm.memoryGuardLabel);
    case "hot_cache_max_size":
      return t(isSimpleMode ? pm.simpleHotCacheLabel : pm.hotCacheLabel);
    case "paged_ssd_cache_max_size":
      return t(isSimpleMode ? pm.simpleSsdCacheLabel : pm.ssdCacheLabel);
    default:
      return t(pm.clampedFieldFallback);
  }
}

export function ModelRuntimePresetsPanel({
  disabled = false,
  entry,
  isLocalDesktop,
  isSimpleMode = false,
  onPresetApplied,
  readOnly = false,
}: ModelRuntimePresetsPanelProps) {
  const t = useT();
  const contentId = useId();
  const { model, status } = entry;
  const api = getDesktopModelPresetsApi();
  const bridgeAvailable =
    hasDesktopModelPresetsApi(api) && isLocalDesktop !== false;

  const [open, setOpen] = useState(!isSimpleMode);
  const [loading, setLoading] = useState(false);
  const [savingMode, setSavingMode] = useState<
    null | "delete" | "next_load" | "reload"
  >(null);
  const [presetView, setPresetView] = useState<LocalModelPresetView | null>(
    null,
  );
  const [draft, setDraft] = useState<PresetDraft>(() =>
    draftFromPreset({
      contextLength: model.context_tokens || 32768,
      maxTokens: 4096,
      temperature: 0.7,
    }),
  );
  const [baselineDraft, setBaselineDraft] = useState<PresetDraft>(() =>
    draftFromPreset({
      contextLength: model.context_tokens || 32768,
      maxTokens: 4096,
      temperature: 0.7,
    }),
  );
  const [feedback, setFeedback] = useState<StatusFeedback | null>(null);
  const [copyState, setCopyState] = useState<"copied" | "failed" | "idle">(
    "idle",
  );
  const copyTimerRef = useRef<number | undefined>(undefined);

  useEffect(() => {
    setOpen(!isSimpleMode);
  }, [isSimpleMode]);

  useEffect(
    () => () => {
      window.clearTimeout(copyTimerRef.current);
    },
    [],
  );

  const engineHint = inferModelPresetEngineHint(model);
  const hintEngine = engineHint.engine;

  useEffect(() => {
    // Always clear previous model state immediately so a read failure for a
    // newly selected model can never expose or submit an older model's draft.
    const emptyDraft = draftFromPreset({});
    setPresetView(null);
    setDraft(emptyDraft);
    setBaselineDraft(emptyDraft);
    setFeedback(null);
    setCopyState("idle");

    if (!bridgeAvailable || !api?.getModelPreset) {
      setLoading(false);
      return;
    }
    let cancelled = false;
    setLoading(true);
    void api
      .getModelPreset({
        modelId: model.id,
        ...(hintEngine ? { engine: hintEngine } : {}),
      })
      .then((res) => {
        if (cancelled) return;
        if (res.ok) {
          setPresetView(res.data);
          const nextDraft = draftFromPreset(res.data.effective);
          setDraft(nextDraft);
          setBaselineDraft(nextDraft);
        } else {
          setFeedback({
            text: t(pm.errorLoadFailed, { reason: res.message }),
            tone: "danger",
          });
        }
      })
      .catch((error: unknown) => {
        if (cancelled) return;
        const reason =
          error instanceof Error && error.message
            ? error.message
            : "Unknown error";
        setFeedback({
          text: t(pm.errorLoadFailed, { reason }),
          tone: "danger",
        });
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [api, bridgeAvailable, hintEngine, model.id, t]);

  const readyForCurrentModel =
    presetView !== null && presetView.modelId === model.id;
  const capabilities = readyForCurrentModel
    ? presetView.capabilities
    : undefined;
  const isEngineReadOnly = Boolean(capabilities?.readOnly);
  const showOmlxMemoryControls = Boolean(
    capabilities &&
    capabilities.engine === "omlx" &&
    capabilities.managed &&
    (capabilities.supportsMemoryGuard ||
      capabilities.supportsHotCache ||
      capabilities.supportsSsdCache),
  );
  const isLoaded = status === "loaded";
  const isLoading = status === "loading";
  const dirty = readyForCurrentModel && !draftsEqual(draft, baselineDraft);
  const hasCustomPreset =
    readyForCurrentModel && presetView.hasCustomPreset === true;
  const isBusy = savingMode !== null;
  const controlsDisabled =
    readOnly ||
    isBusy ||
    loading ||
    !bridgeAvailable ||
    !readyForCurrentModel ||
    isEngineReadOnly;
  const reloadDisabled = controlsDisabled || disabled || isLoading;

  async function handleSave(applyNow: boolean) {
    if (!bridgeAvailable || !api?.saveModelPreset || controlsDisabled) return;
    setSavingMode(applyNow ? "reload" : "next_load");
    setFeedback(null);
    try {
      const payload = buildPresetPayload(draft, showOmlxMemoryControls);
      const res = await api.saveModelPreset({
        applyNow,
        modelId: model.id,
        preset: payload,
        ...(hintEngine ? { engine: hintEngine } : {}),
      });
      if (!res.ok) {
        setFeedback({
          text: t(pm.errorGeneric, { reason: res.message }),
          tone: "danger",
        });
        return;
      }
      setPresetView(res.data);
      const syncedDraft = draftFromPreset(res.data.effective);
      setDraft(syncedDraft);
      setBaselineDraft(syncedDraft);
      const clampedFields = res.data.clampedFields ?? [];
      if (clampedFields.length > 0) {
        const readableFields = clampedFields
          .map((field) => formatClampedFieldLabel(field, isSimpleMode, t))
          .join(", ");
        setFeedback({
          text: t(pm.clampedNotice, { fields: readableFields }),
          tone: "info",
        });
      } else if (res.data.appliedMode === "reloaded") {
        setFeedback({
          text: res.data.restartedOmlx
            ? t(pm.savedReloadedRestartedNotice)
            : t(pm.savedReloadedNotice),
          tone: "success",
        });
      } else {
        setFeedback({
          text: t(pm.savedNextLoadNotice),
          tone: "success",
        });
      }
      onPresetApplied?.({ appliedMode: res.data.appliedMode });
    } catch (error) {
      const reason =
        error instanceof Error && error.message
          ? error.message
          : "Unknown error";
      setFeedback({
        text: t(pm.errorGeneric, { reason }),
        tone: "danger",
      });
    } finally {
      setSavingMode(null);
    }
  }

  async function handleRestoreDefaults() {
    if (!bridgeAvailable || !api?.deleteModelPreset || controlsDisabled) return;
    setSavingMode("delete");
    setFeedback(null);
    try {
      const res = await api.deleteModelPreset({
        applyNow: isLoaded && !disabled && !isLoading,
        modelId: model.id,
        ...(hintEngine ? { engine: hintEngine } : {}),
      });
      if (!res.ok) {
        setFeedback({
          text: t(pm.errorGeneric, { reason: res.message }),
          tone: "danger",
        });
        return;
      }
      const nextDefaultsDraft = draftFromPreset(res.data.defaults);
      setDraft(nextDefaultsDraft);
      setBaselineDraft(nextDefaultsDraft);
      setPresetView((prev) => ({
        capabilities: res.data.capabilities,
        defaults: res.data.defaults,
        effective: res.data.defaults,
        hasCustomPreset: false,
        modelId: model.id,
        modelState: prev?.modelState ?? status,
      }));
      setFeedback({
        text:
          res.data.appliedMode === "reloaded"
            ? t(pm.restoredReloadedNotice)
            : t(pm.restoredNextLoadNotice),
        tone: "success",
      });
      onPresetApplied?.({ appliedMode: res.data.appliedMode });
    } catch (error) {
      const reason =
        error instanceof Error && error.message
          ? error.message
          : "Unknown error";
      setFeedback({
        text: t(pm.errorGeneric, { reason }),
        tone: "danger",
      });
    } finally {
      setSavingMode(null);
    }
  }

  function handleCopyReferenceConfig() {
    const snippet = capabilities?.referenceConfig;
    if (!snippet) return;
    window.clearTimeout(copyTimerRef.current);
    void writeClipboardText(snippet)
      .then(() => {
        setCopyState("copied");
      })
      .catch(() => {
        setCopyState("failed");
      })
      .finally(() => {
        copyTimerRef.current = window.setTimeout(
          () => setCopyState("idle"),
          1_800,
        );
      });
  }

  const bounds = capabilities?.bounds;
  const ctxMin = bounds?.contextLengthMin ?? 512;
  const ctxMax = bounds?.contextLengthMax ?? 262_144;
  const tempMin = bounds?.temperatureMin ?? 0;
  const tempMax = bounds?.temperatureMax ?? 2;
  const maxTokMin = bounds?.maxTokensMin ?? 64;
  const maxTokMax = bounds?.maxTokensMax ?? 131_072;
  const memGuardMin = bounds?.memoryGuardGbMin ?? 2;
  const memGuardMax = bounds?.memoryGuardGbMax ?? 192;
  const hotCacheMinMb = bounds?.hotCacheMaxMbMin ?? 128;
  const hotCacheMaxMb = bounds?.hotCacheMaxMbMax ?? 32_768;
  const ssdCacheMinGb = bounds?.pagedSsdCacheMaxGbMin ?? 1;
  const ssdCacheMaxGb = bounds?.pagedSsdCacheMaxGbMax ?? 256;

  const availableContextPicks = CONTEXT_QUICK_PICKS.filter(
    (tokens) => tokens >= ctxMin && tokens <= ctxMax,
  );
  const availableMaxTokenPicks = MAX_TOKENS_QUICK_PICKS.filter(
    (tokens) => tokens >= maxTokMin && tokens <= maxTokMax,
  );

  return (
    <section
      className="rounded-xl border border-border/70 bg-card/70"
      data-model-presets-engine={capabilities?.engine ?? hintEngine ?? ""}
      data-model-presets-panel=""
      data-model-presets-readonly={isEngineReadOnly ? "true" : "false"}
    >
      <div className="flex w-full items-center justify-between gap-2 px-3.5 py-2.5">
        <div className="flex min-w-0 items-center gap-2">
          <Icon
            className="shrink-0 text-muted-foreground"
            icon={SlidersHorizontalIcon}
            size={14}
          />
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-1.5">
              <span className="text-xs font-medium text-foreground">
                {t(isSimpleMode ? pm.headingSimple : pm.headingExpert)}
              </span>
              {isEngineReadOnly ? (
                <StatusPill tone="neutral">{t(pm.badgeReadOnly)}</StatusPill>
              ) : hasCustomPreset ? (
                <StatusPill tone="info">{t(pm.badgeCustomSaved)}</StatusPill>
              ) : (
                <span className="town-badge town-badge-neutral">
                  {t(pm.badgeUsingDefaults)}
                </span>
              )}
            </div>
            <p className="mt-0.5 text-[11px] text-muted-foreground">
              {t(isSimpleMode ? pm.subtitleSimple : pm.subtitleExpert)}
            </p>
          </div>
        </div>
        <button
          aria-controls={contentId}
          aria-expanded={open}
          className="inline-flex shrink-0 items-center gap-1 rounded-md px-2 py-1 text-[11px] font-medium text-muted-foreground transition-colors hover:bg-muted/60 hover:text-foreground"
          data-presets-toggle=""
          onClick={() => setOpen((current) => !current)}
          type="button"
        >
          <span>{t(open ? pm.actionCollapse : pm.actionExpand)}</span>
          <Icon
            className={cn(
              "transition-transform duration-150 motion-reduce:transition-none",
              !open && "-rotate-90",
            )}
            icon={ArrowDown01Icon}
            size={13}
          />
        </button>
      </div>

      {open ? (
        <div
          className="space-y-3 border-t border-border/60 px-3.5 py-3 text-xs"
          id={contentId}
        >
          {!bridgeAvailable ? (
            <p
              className="text-[11px] text-muted-foreground"
              data-presets-desktop-only=""
            >
              {t(pm.desktopOnlyNotice)}
            </p>
          ) : loading && !presetView ? (
            <p className="text-[11px] text-muted-foreground">
              {t(pm.loadingStateHint)}
            </p>
          ) : isEngineReadOnly ? (
            <div className="space-y-2.5" data-presets-readonly-panel="">
              <p className="text-[11px] leading-relaxed text-muted-foreground">
                {t(isSimpleMode ? pm.readOnlyBodySimple : pm.readOnlyBody)}
              </p>
              {capabilities?.referenceConfig ? (
                <div className="space-y-1.5">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <span className="text-[11px] font-medium text-foreground">
                      {t(pm.readOnlyReferenceLabel)}
                    </span>
                    <Button
                      data-presets-copy-config=""
                      onClick={handleCopyReferenceConfig}
                      size="compact"
                      tone="subtle"
                    >
                      <Icon
                        icon={copyState === "copied" ? Tick02Icon : Copy01Icon}
                        size={12}
                      />
                      <span>
                        {copyState === "copied"
                          ? t(commonMessages.copied)
                          : t(pm.actionCopyConfig)}
                      </span>
                    </Button>
                  </div>
                  {!isSimpleMode ? (
                    <pre
                      className="overflow-x-auto rounded-lg border border-border/70 bg-muted/50 p-2.5 font-mono text-[11px] leading-relaxed text-foreground"
                      data-presets-reference-config=""
                    >
                      <code>{capabilities.referenceConfig}</code>
                    </pre>
                  ) : null}
                  {copyState === "copied" ? (
                    <p className="text-[11px] text-app-success" role="status">
                      {t(pm.configCopiedNotice)}
                    </p>
                  ) : copyState === "failed" ? (
                    <p className="text-[11px] text-app-danger" role="alert">
                      {t(pm.configCopyFailedNotice)}
                    </p>
                  ) : null}
                </div>
              ) : null}
            </div>
          ) : (
            <>
              <p
                className="rounded-lg bg-muted/45 px-2.5 py-2 text-[11px] leading-relaxed text-muted-foreground"
                data-presets-state-hint={isLoaded ? "loaded" : "unloaded"}
              >
                {t(
                  isLoaded
                    ? isSimpleMode
                      ? pm.loadedStateHintSimple
                      : pm.loadedStateHint
                    : isSimpleMode
                      ? pm.unloadedStateHintSimple
                      : pm.unloadedStateHint,
                )}
              </p>

              <div className="grid gap-3 sm:grid-cols-3">
                <div className="space-y-1.5">
                  <label
                    className="block text-[11px] font-medium text-foreground"
                    htmlFor={`${contentId}-context`}
                  >
                    {t(isSimpleMode ? pm.simpleContextLabel : pm.contextLabel)}
                  </label>
                  <input
                    className="w-full rounded-lg border border-border/80 bg-background px-2.5 py-1.5 text-xs tabular-nums text-foreground outline-none focus:border-ring"
                    data-preset-input="context_length"
                    disabled={controlsDisabled}
                    id={`${contentId}-context`}
                    max={ctxMax}
                    min={ctxMin}
                    onChange={(event) =>
                      setDraft((prev) => ({
                        ...prev,
                        contextLength: event.target.value,
                      }))
                    }
                    step={512}
                    type="number"
                    value={draft.contextLength}
                  />
                  <div className="flex flex-wrap gap-1">
                    {availableContextPicks.map((tokens) => {
                      const active = Number(draft.contextLength) === tokens;
                      const simpleLabel =
                        tokens <= 8192
                          ? t(pm.simpleContextOptionShort)
                          : tokens <= 16384
                            ? t(pm.simpleContextOptionStandard)
                            : tokens <= 32768
                              ? t(pm.simpleContextOptionLong)
                              : t(pm.simpleContextOptionMax);
                      return (
                        <button
                          className={cn(
                            "rounded-md border px-1.5 py-0.5 text-[10px] font-medium transition-colors",
                            active
                              ? "border-foreground/40 bg-foreground/10 text-foreground"
                              : "border-border/70 bg-background/70 text-muted-foreground hover:text-foreground",
                          )}
                          disabled={controlsDisabled}
                          key={tokens}
                          onClick={() =>
                            setDraft((prev) => ({
                              ...prev,
                              contextLength: String(tokens),
                            }))
                          }
                          type="button"
                        >
                          {isSimpleMode
                            ? simpleLabel
                            : formatContextChip(tokens)}
                        </button>
                      );
                    })}
                  </div>
                  {!isSimpleMode ? (
                    <span className="block text-[10px] tabular-nums text-muted-foreground">
                      {t(pm.contextRangeHint, {
                        max: ctxMax.toLocaleString(),
                        min: ctxMin.toLocaleString(),
                      })}
                    </span>
                  ) : null}
                </div>

                <div className="space-y-1.5">
                  <label
                    className="block text-[11px] font-medium text-foreground"
                    htmlFor={`${contentId}-temperature`}
                  >
                    {t(
                      isSimpleMode
                        ? pm.simpleTemperatureLabel
                        : pm.temperatureLabel,
                    )}
                  </label>
                  <input
                    className="w-full rounded-lg border border-border/80 bg-background px-2.5 py-1.5 text-xs tabular-nums text-foreground outline-none focus:border-ring"
                    data-preset-input="temperature"
                    disabled={controlsDisabled}
                    id={`${contentId}-temperature`}
                    max={tempMax}
                    min={tempMin}
                    onChange={(event) =>
                      setDraft((prev) => ({
                        ...prev,
                        temperature: event.target.value,
                      }))
                    }
                    step={0.1}
                    type="number"
                    value={draft.temperature}
                  />
                  <div className="flex flex-wrap gap-1">
                    {TEMPERATURE_QUICK_PICKS.map((val) => {
                      const active =
                        Math.abs(Number(draft.temperature) - val) < 0.001;
                      const simpleLabel =
                        val <= 0.3
                          ? t(pm.simpleTemperatureOptionFocused)
                          : val <= 0.8
                            ? t(pm.simpleTemperatureOptionBalanced)
                            : t(pm.simpleTemperatureOptionCreative);
                      return (
                        <button
                          className={cn(
                            "rounded-md border px-1.5 py-0.5 text-[10px] font-medium transition-colors",
                            active
                              ? "border-foreground/40 bg-foreground/10 text-foreground"
                              : "border-border/70 bg-background/70 text-muted-foreground hover:text-foreground",
                          )}
                          disabled={controlsDisabled}
                          key={val}
                          onClick={() =>
                            setDraft((prev) => ({
                              ...prev,
                              temperature: String(val),
                            }))
                          }
                          type="button"
                        >
                          {isSimpleMode ? simpleLabel : String(val)}
                        </button>
                      );
                    })}
                  </div>
                  {!isSimpleMode ? (
                    <span className="block text-[10px] tabular-nums text-muted-foreground">
                      {t(pm.temperatureRangeHint, {
                        max: String(tempMax),
                        min: String(tempMin),
                      })}
                    </span>
                  ) : null}
                </div>

                <div className="space-y-1.5">
                  <label
                    className="block text-[11px] font-medium text-foreground"
                    htmlFor={`${contentId}-max-tokens`}
                  >
                    {t(
                      isSimpleMode
                        ? pm.simpleMaxTokensLabel
                        : pm.maxTokensLabel,
                    )}
                  </label>
                  <input
                    className="w-full rounded-lg border border-border/80 bg-background px-2.5 py-1.5 text-xs tabular-nums text-foreground outline-none focus:border-ring"
                    data-preset-input="max_tokens"
                    disabled={controlsDisabled}
                    id={`${contentId}-max-tokens`}
                    max={maxTokMax}
                    min={maxTokMin}
                    onChange={(event) =>
                      setDraft((prev) => ({
                        ...prev,
                        maxTokens: event.target.value,
                      }))
                    }
                    step={256}
                    type="number"
                    value={draft.maxTokens}
                  />
                  <div className="flex flex-wrap gap-1">
                    {availableMaxTokenPicks.map((tokens) => {
                      const active = Number(draft.maxTokens) === tokens;
                      return (
                        <button
                          className={cn(
                            "rounded-md border px-1.5 py-0.5 text-[10px] font-medium transition-colors",
                            active
                              ? "border-foreground/40 bg-foreground/10 text-foreground"
                              : "border-border/70 bg-background/70 text-muted-foreground hover:text-foreground",
                          )}
                          disabled={controlsDisabled}
                          key={tokens}
                          onClick={() =>
                            setDraft((prev) => ({
                              ...prev,
                              maxTokens: String(tokens),
                            }))
                          }
                          type="button"
                        >
                          {formatContextChip(tokens)}
                        </button>
                      );
                    })}
                  </div>
                  {!isSimpleMode ? (
                    <span className="block text-[10px] tabular-nums text-muted-foreground">
                      {t(pm.maxTokensRangeHint, {
                        max: maxTokMax.toLocaleString(),
                        min: maxTokMin.toLocaleString(),
                      })}
                    </span>
                  ) : null}
                </div>
              </div>

              {showOmlxMemoryControls ? (
                <div
                  className="space-y-2.5 rounded-lg border border-border/60 bg-background/55 p-3"
                  data-presets-memory-kv-section=""
                >
                  <span className="block text-[11px] font-medium text-foreground">
                    {t(
                      isSimpleMode
                        ? pm.memorySectionHeadingSimple
                        : pm.memorySectionHeading,
                    )}
                  </span>
                  <div className="grid gap-3 sm:grid-cols-3">
                    {capabilities?.supportsMemoryGuard ? (
                      <div className="space-y-1.5">
                        <label
                          className="block text-[11px] font-medium text-foreground"
                          htmlFor={`${contentId}-memory-guard`}
                        >
                          {t(
                            isSimpleMode
                              ? pm.simpleMemoryGuardLabel
                              : pm.memoryGuardLabel,
                          )}
                        </label>
                        <input
                          className="w-full rounded-lg border border-border/80 bg-background px-2.5 py-1.5 text-xs tabular-nums text-foreground outline-none focus:border-ring"
                          data-preset-input="memory_guard_gb"
                          disabled={controlsDisabled}
                          id={`${contentId}-memory-guard`}
                          max={memGuardMax}
                          min={memGuardMin}
                          onChange={(event) =>
                            setDraft((prev) => ({
                              ...prev,
                              memoryGuardGb: event.target.value,
                            }))
                          }
                          step={1}
                          type="number"
                          value={draft.memoryGuardGb}
                        />
                        <span className="block text-[10px] tabular-nums text-muted-foreground">
                          {t(pm.memoryGuardRangeHint, {
                            max: String(memGuardMax),
                            min: String(memGuardMin),
                          })}
                        </span>
                      </div>
                    ) : null}

                    {capabilities?.supportsHotCache ? (
                      <div className="space-y-1.5">
                        <label
                          className="block text-[11px] font-medium text-foreground"
                          htmlFor={`${contentId}-hot-cache`}
                        >
                          {t(
                            isSimpleMode
                              ? pm.simpleHotCacheLabel
                              : pm.hotCacheLabel,
                          )}
                        </label>
                        <input
                          className="w-full rounded-lg border border-border/80 bg-background px-2.5 py-1.5 text-xs tabular-nums text-foreground outline-none focus:border-ring"
                          data-preset-input="hot_cache_max_size"
                          disabled={controlsDisabled}
                          id={`${contentId}-hot-cache`}
                          onChange={(event) =>
                            setDraft((prev) => ({
                              ...prev,
                              hotCacheMaxSize: event.target.value,
                            }))
                          }
                          placeholder="1GB"
                          type="text"
                          value={draft.hotCacheMaxSize}
                        />
                        <div className="flex flex-wrap gap-1">
                          {HOT_CACHE_QUICK_PICKS.map((size) => {
                            const active =
                              draft.hotCacheMaxSize.trim().toUpperCase() ===
                              size;
                            return (
                              <button
                                className={cn(
                                  "rounded-md border px-1.5 py-0.5 text-[10px] font-medium transition-colors",
                                  active
                                    ? "border-foreground/40 bg-foreground/10 text-foreground"
                                    : "border-border/70 bg-background/70 text-muted-foreground hover:text-foreground",
                                )}
                                disabled={controlsDisabled}
                                key={size}
                                onClick={() =>
                                  setDraft((prev) => ({
                                    ...prev,
                                    hotCacheMaxSize: size,
                                  }))
                                }
                                type="button"
                              >
                                {size}
                              </button>
                            );
                          })}
                        </div>
                        {!isSimpleMode ? (
                          <span className="block text-[10px] tabular-nums text-muted-foreground">
                            {t(pm.hotCacheRangeHint, {
                              max: String(hotCacheMaxMb),
                              min: String(hotCacheMinMb),
                            })}
                          </span>
                        ) : null}
                      </div>
                    ) : null}

                    {capabilities?.supportsSsdCache ? (
                      <div className="space-y-1.5">
                        <label
                          className="block text-[11px] font-medium text-foreground"
                          htmlFor={`${contentId}-ssd-cache`}
                        >
                          {t(
                            isSimpleMode
                              ? pm.simpleSsdCacheLabel
                              : pm.ssdCacheLabel,
                          )}
                        </label>
                        <input
                          className="w-full rounded-lg border border-border/80 bg-background px-2.5 py-1.5 text-xs tabular-nums text-foreground outline-none focus:border-ring"
                          data-preset-input="paged_ssd_cache_max_size"
                          disabled={controlsDisabled}
                          id={`${contentId}-ssd-cache`}
                          onChange={(event) =>
                            setDraft((prev) => ({
                              ...prev,
                              pagedSsdCacheMaxSize: event.target.value,
                            }))
                          }
                          placeholder="32GB"
                          type="text"
                          value={draft.pagedSsdCacheMaxSize}
                        />
                        <div className="flex flex-wrap gap-1">
                          {SSD_CACHE_QUICK_PICKS.map((size) => {
                            const active =
                              draft.pagedSsdCacheMaxSize
                                .trim()
                                .toUpperCase() === size;
                            return (
                              <button
                                className={cn(
                                  "rounded-md border px-1.5 py-0.5 text-[10px] font-medium transition-colors",
                                  active
                                    ? "border-foreground/40 bg-foreground/10 text-foreground"
                                    : "border-border/70 bg-background/70 text-muted-foreground hover:text-foreground",
                                )}
                                disabled={controlsDisabled}
                                key={size}
                                onClick={() =>
                                  setDraft((prev) => ({
                                    ...prev,
                                    pagedSsdCacheMaxSize: size,
                                  }))
                                }
                                type="button"
                              >
                                {size}
                              </button>
                            );
                          })}
                        </div>
                        {!isSimpleMode ? (
                          <span className="block text-[10px] tabular-nums text-muted-foreground">
                            {t(pm.ssdCacheRangeHint, {
                              max: String(ssdCacheMaxGb),
                              min: String(ssdCacheMinGb),
                            })}
                          </span>
                        ) : null}
                      </div>
                    ) : null}
                  </div>
                </div>
              ) : (
                <p
                  className="text-[11px] text-muted-foreground"
                  data-presets-non-omlx-hint=""
                >
                  {t(
                    isSimpleMode
                      ? pm.nonOmlxMemoryHintSimple
                      : pm.nonOmlxMemoryHint,
                  )}
                </p>
              )}

              {feedback ? (
                <p
                  className={cn(
                    "rounded-lg px-2.5 py-1.5 text-[11px]",
                    feedback.tone === "danger"
                      ? "bg-[var(--app-status-danger-surface)] text-app-danger"
                      : feedback.tone === "success"
                        ? "bg-[var(--app-status-success-surface)] text-app-success"
                        : "bg-muted/60 text-foreground",
                  )}
                  data-presets-feedback={feedback.tone}
                  role={feedback.tone === "danger" ? "alert" : "status"}
                >
                  {feedback.text}
                </p>
              ) : null}

              <div className="flex flex-wrap items-center justify-between gap-2 border-t border-border/50 pt-2.5">
                <Button
                  data-presets-restore-defaults=""
                  data-voice-risk="confirm"
                  disabled={controlsDisabled || (!hasCustomPreset && !dirty)}
                  loading={savingMode === "delete"}
                  onClick={() => void handleRestoreDefaults()}
                  size="compact"
                  tone="ghost"
                >
                  {savingMode === "delete" ? null : (
                    <Icon icon={RotateLeft01Icon} size={12} />
                  )}
                  <span>
                    {savingMode === "delete"
                      ? t(pm.actionRestoringDefaults)
                      : t(pm.actionRestoreDefaults)}
                  </span>
                </Button>

                <div className="flex flex-wrap items-center gap-2">
                  {isLoaded ? (
                    <>
                      <Button
                        data-presets-save-next-load=""
                        data-voice-risk="confirm"
                        disabled={controlsDisabled || !dirty}
                        loading={savingMode === "next_load"}
                        onClick={() => void handleSave(false)}
                        size="compact"
                        tone="secondary"
                      >
                        {savingMode === "next_load"
                          ? t(pm.actionSaving)
                          : t(pm.actionSaveNextLoad)}
                      </Button>
                      <Button
                        data-presets-apply-reload=""
                        data-voice-risk="confirm"
                        disabled={
                          reloadDisabled || (!dirty && !hasCustomPreset)
                        }
                        loading={savingMode === "reload"}
                        onClick={() => void handleSave(true)}
                        size="compact"
                        tone="primary"
                      >
                        {savingMode === "reload"
                          ? t(pm.actionApplyingReload)
                          : t(pm.actionApplyReload)}
                      </Button>
                    </>
                  ) : (
                    <Button
                      data-presets-save=""
                      data-voice-risk="confirm"
                      disabled={controlsDisabled || !dirty}
                      loading={savingMode === "next_load"}
                      onClick={() => void handleSave(false)}
                      size="compact"
                      tone="primary"
                    >
                      {savingMode === "next_load"
                        ? t(pm.actionSaving)
                        : t(pm.actionSavePreset)}
                    </Button>
                  )}
                </div>
              </div>
            </>
          )}
        </div>
      ) : null}
    </section>
  );
}
