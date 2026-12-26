import {
  Cancel01Icon,
  PinIcon,
  SparklesIcon,
} from "@hugeicons/core-free-icons";
import { type KeyboardEvent, useMemo, useRef, useState } from "react";

import { Icon } from "@/components/ui/icon";
import { canHandleRovingKey } from "@/lib/roving-key";
import { useT } from "@/i18n/use-translation";
import { uxA11yW1Messages as a11y } from "@/i18n/ux-a11y-w1.messages";
import { cn } from "@/lib/cn";
import { firstUnicodeChar } from "@/lib/unicode-slice";

import {
  QUICK_ACTION_ICON_MAP,
  resolveQuickActionLabel,
} from "./point-chat-icons";
import { pointChatSettingsMessages as m } from "./point-chat-settings.messages";
import {
  orderPreviewQuickActions,
  type NormalizedPointChatSettings,
  type PointChatAgentOption,
  type PreviewCaptureContext,
} from "./point-chat-settings-model";

type PreviewScenarioId = "terminal" | "web" | "region";
type PreviewStageId = "composer" | "chat";

const SCENARIO_CONTEXTS: Readonly<
  Record<PreviewScenarioId, PreviewCaptureContext>
> = {
  terminal: {
    mode: "element",
    appName: "Ghostty",
    bundleId: "com.mitchellh.ghostty",
    role: "AXTextArea",
    text: "TypeError: Cannot read properties of undefined (reading 'quickActions')",
    screenshotAttached: true,
  },
  web: {
    mode: "element",
    appName: "Safari",
    bundleId: "com.apple.Safari",
    browserUrl: "https://docs.example.dev/rfc/point-chat-v2",
    role: "AXStaticText",
    text: "A structured RFC covering local privacy layers, deterministic action ordering, and floating panel anchoring across multi-monitor setups.",
    screenshotAttached: true,
  },
  region: {
    mode: "region",
    appName: "Preview",
    bundleId: "com.apple.Preview",
    role: "AXImage",
    screenshotAttached: true,
  },
};

export interface PointChatLivePreviewProps {
  readonly settings: NormalizedPointChatSettings;
  readonly selectedAgent: PointChatAgentOption | undefined;
  readonly selectedAgentUnavailable?: boolean;
  readonly airgapEnabled: boolean;
}

export function PointChatLivePreview({
  settings,
  selectedAgent,
  selectedAgentUnavailable = false,
  airgapEnabled,
}: PointChatLivePreviewProps) {
  const t = useT();
  const [scenario, setScenario] = useState<PreviewScenarioId>("terminal");
  const [stage, setStage] = useState<PreviewStageId>("composer");
  const [hovered, setHovered] = useState(false);
  const scenarioRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const stageRefs = useRef<Array<HTMLButtonElement | null>>([]);

  const scenarioItems = [
    ["terminal", m.previewScenarioTerminal],
    ["web", m.previewScenarioWeb],
    ["region", m.previewScenarioRegion],
  ] as const;

  const stageItems = [
    ["composer", m.previewStageComposer],
    ["chat", m.previewStageChat],
  ] as const;

  function handleScenarioKeyDown(
    event: KeyboardEvent<HTMLButtonElement>,
    index: number,
  ) {
    if (!canHandleRovingKey(event.nativeEvent)) return;
    let nextIndex: number | null = null;
    if (event.key === "ArrowRight") {
      nextIndex = (index + 1) % scenarioItems.length;
    } else if (event.key === "ArrowLeft") {
      nextIndex = (index - 1 + scenarioItems.length) % scenarioItems.length;
    } else if (event.key === "Home") {
      nextIndex = 0;
    } else if (event.key === "End") {
      nextIndex = scenarioItems.length - 1;
    }
    if (nextIndex === null) return;
    event.preventDefault();
    const next = scenarioItems[nextIndex];
    if (!next) return;
    setScenario(next[0]);
    scenarioRefs.current[nextIndex]?.focus();
  }

  function handleStageKeyDown(
    event: KeyboardEvent<HTMLButtonElement>,
    index: number,
  ) {
    if (!canHandleRovingKey(event.nativeEvent)) return;
    let nextIndex: number | null = null;
    if (event.key === "ArrowRight") {
      nextIndex = (index + 1) % stageItems.length;
    } else if (event.key === "ArrowLeft") {
      nextIndex = (index - 1 + stageItems.length) % stageItems.length;
    } else if (event.key === "Home") {
      nextIndex = 0;
    } else if (event.key === "End") {
      nextIndex = stageItems.length - 1;
    }
    if (nextIndex === null) return;
    event.preventDefault();
    const next = stageItems[nextIndex];
    if (!next) return;
    setStage(next[0]);
    stageRefs.current[nextIndex]?.focus();
  }

  const captureContext = SCENARIO_CONTEXTS[scenario];
  const orderedActions = useMemo(
    () =>
      orderPreviewQuickActions(
        settings.quickActions,
        captureContext,
        settings.smartActionOrdering,
      ),
    [captureContext, settings.quickActions, settings.smartActionOrdering],
  );

  const effectiveOpacity =
    settings.opaqueOnHover && hovered ? 1 : settings.opacity;
  const opacityPercent = Math.round(effectiveOpacity * 100);
  const agentUnavailable = Boolean(selectedAgentUnavailable && !selectedAgent);
  const agentName =
    selectedAgent?.displayName ||
    (agentUnavailable
      ? t(m.agentBadgeUnavailable)
      : t(m.defaultAgentAnotherMe));
  const agentInitial = agentUnavailable
    ? "!"
    : firstUnicodeChar(agentName.trim()).toUpperCase() || "A";
  const textOnly = selectedAgent?.supportsVision === false;
  const showScreenshotOn = settings.includeScreenshot && !textOnly;
  const airgapBlocked =
    !agentUnavailable &&
    airgapEnabled &&
    Boolean(
      !selectedAgent || selectedAgent.blockedByAirgap || !selectedAgent.isLocal,
    );
  const savedWidth = settings.cardSize?.width ?? 448;
  const savedHeight = settings.cardSize?.height ?? 480;

  const targetTitle =
    scenario === "terminal"
      ? t(m.previewTerminalTarget)
      : scenario === "web"
        ? t(m.previewWebTarget)
        : t(m.previewRegionTarget);

  const effortLabel =
    settings.reasoningEffort === "low"
      ? t(m.effortLow)
      : settings.reasoningEffort === "medium"
        ? t(m.effortMedium)
        : settings.reasoningEffort === "high"
          ? t(m.effortHigh)
          : t(m.effortDefault);

  return (
    <div
      className="overflow-hidden rounded-2xl bg-card shadow-outline"
      data-testid="point-chat-live-preview"
    >
      {/* Top Scenario & Stage Switcher */}
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border/70 px-4 py-2.5">
        <div
          aria-label={t(a11y.previewScenarioGroupAria)}
          className="inline-flex flex-wrap items-center gap-1 rounded-lg bg-muted/70 p-0.5"
          role="group"
        >
          {scenarioItems.map(([id, msg], index) => {
            const active = scenario === id;
            return (
              <button
                aria-pressed={active}
                className={cn(
                  "rounded-md px-2.5 py-1 text-xs font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
                  active
                    ? "bg-background text-foreground shadow-xs"
                    : "text-muted-foreground hover:text-foreground",
                )}
                data-testid={`preview-scenario-${id}`}
                key={id}
                onClick={() => setScenario(id)}
                onKeyDown={(event) => handleScenarioKeyDown(event, index)}
                ref={(node) => {
                  scenarioRefs.current[index] = node;
                }}
                tabIndex={active ? 0 : -1}
                type="button"
              >
                {t(msg)}
              </button>
            );
          })}
        </div>

        <div
          aria-label={t(a11y.previewStageGroupAria)}
          className="inline-flex items-center gap-1 rounded-lg bg-muted/70 p-0.5"
          role="group"
        >
          {stageItems.map(([id, msg], index) => {
            const active = stage === id;
            return (
              <button
                aria-pressed={active}
                className={cn(
                  "rounded-md px-2 py-1 text-[11px] font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
                  active
                    ? "bg-background text-foreground shadow-xs"
                    : "text-muted-foreground hover:text-foreground",
                )}
                data-testid={`preview-stage-${id}`}
                key={id}
                onClick={() => setStage(id)}
                onKeyDown={(event) => handleStageKeyDown(event, index)}
                ref={(node) => {
                  stageRefs.current[index] = node;
                }}
                tabIndex={active ? 0 : -1}
                type="button"
              >
                {t(msg)}
              </button>
            );
          })}
        </div>
      </div>

      {/* Simulated Adaptive Desktop Backdrop */}
      <div className="relative overflow-hidden bg-app-surface px-4 py-5 sm:px-6 sm:py-6">
        {/* Background simulated content to make opacity slider immediately visible */}
        <div
          aria-hidden="true"
          className="pointer-events-none select-none rounded-xl border border-border/70 bg-background/85 p-3.5 font-mono text-[11px] leading-5 text-muted-foreground"
        >
          {scenario === "terminal" ? (
            <div className="space-y-1">
              <div className="flex items-center gap-1.5 text-[10px] text-muted-foreground/80">
                <span className="size-2 rounded-full bg-border" />
                <span className="size-2 rounded-full bg-border" />
                <span className="size-2 rounded-full bg-border" />
                <span className="ml-1">ghostty — pnpm test</span>
              </div>
              <p className="truncate text-foreground/80">
                FAIL src/main/point-chat/controller.test.ts
              </p>
              <div className="rounded-md border border-primary/50 bg-primary/5 px-2 py-1 text-foreground">
                TypeError: Cannot read properties of undefined (reading
                &apos;quickActions&apos;)
              </div>
              <p className="truncate opacity-65">
                at mergePointChatSettingsPatch (controller-helpers.ts:814:21)
              </p>
              <p className="truncate opacity-50">
                at PointChatController.updateSettings (controller.ts:352:18)
              </p>
            </div>
          ) : scenario === "web" ? (
            <div className="space-y-1.5 font-sans">
              <div className="flex items-center justify-between text-[10px] text-muted-foreground">
                <span className="truncate font-mono">
                  docs.example.dev/rfc/point-chat-v2
                </span>
                <span>RFC</span>
              </div>
              <div className="rounded-md border border-primary/50 bg-primary/5 px-2.5 py-1.5 text-xs text-foreground">
                {t(m.previewWebHeadline)}
              </div>
              <p className="line-clamp-2 text-[11px] opacity-65">
                {t(m.previewWebBody)}
              </p>
            </div>
          ) : (
            <div className="space-y-2 font-sans">
              <div className="flex items-center justify-between text-[10px] text-muted-foreground">
                <span>{t(m.previewRegionChartTitle)}</span>
                <span>420 × 260 px</span>
              </div>
              <div className="grid grid-cols-5 items-end gap-2 rounded-md border border-dashed border-primary/60 bg-primary/5 px-3 py-2.5">
                <div className="h-6 rounded-sm bg-foreground/20" />
                <div className="h-10 rounded-sm bg-foreground/30" />
                <div className="h-14 rounded-sm bg-primary/65" />
                <div className="h-9 rounded-sm bg-foreground/25" />
                <div className="h-7 rounded-sm bg-foreground/20" />
              </div>
            </div>
          )}
        </div>

        {/* Floating Simulated Point & Chat Card */}
        <div className="-mt-6 flex justify-center">
          <div
            className={cn(
              "relative w-full max-w-[440px] rounded-2xl border border-border bg-background/95 shadow-lg backdrop-blur-md transition-[opacity,transform,box-shadow] duration-150",
              !settings.enabled && "grayscale opacity-60",
            )}
            data-compact={
              stage === "composer" && settings.compactMode ? "true" : "false"
            }
            data-pinned={settings.autoPin ? "true" : "false"}
            data-testid="point-chat-preview-card"
            onMouseEnter={() => setHovered(true)}
            onMouseLeave={() => setHovered(false)}
            style={{ opacity: effectiveOpacity }}
          >
            {stage === "composer" ? (
              <>
                {/* Stage 1 Top Context Strip */}
                <div
                  className={cn(
                    "flex items-center justify-between gap-2 border-b border-border/70 px-3",
                    settings.compactMode ? "py-1.5" : "py-2",
                  )}
                >
                  <span className="inline-flex min-w-0 items-center gap-1.5 rounded-md bg-muted/80 px-2 py-0.5 text-[11px] font-medium text-foreground">
                    <span className="size-2 shrink-0 rounded-full bg-primary" />
                    <span className="truncate">{targetTitle}</span>
                  </span>

                  <div className="flex shrink-0 items-center gap-1.5">
                    {!settings.compactMode ? (
                      <>
                        <span
                          className={cn(
                            "rounded-full border px-1.5 py-0.5 text-[10px] font-medium",
                            showScreenshotOn
                              ? "border-border bg-muted/80 text-foreground"
                              : "border-border/60 text-muted-foreground line-through",
                          )}
                        >
                          {t(m.previewScreenshotPill)}{" "}
                          {showScreenshotOn ? "✓" : "×"}
                        </span>
                        <span
                          className={cn(
                            "rounded-full border px-1.5 py-0.5 text-[10px] font-medium",
                            settings.includeSurroundingContext
                              ? "border-border bg-muted/80 text-foreground"
                              : "border-border/60 text-muted-foreground line-through",
                          )}
                        >
                          {t(m.previewContextPill)}{" "}
                          {settings.includeSurroundingContext ? "✓" : "×"}
                        </span>
                      </>
                    ) : null}
                    <span
                      className={cn(
                        "inline-flex size-5 items-center justify-center rounded-md",
                        settings.autoPin
                          ? "bg-primary/15 text-primary"
                          : "text-muted-foreground/60",
                      )}
                      title={
                        settings.autoPin
                          ? t(m.previewPinnedBadge)
                          : t(m.previewUnpinnedBadge)
                      }
                    >
                      <Icon icon={PinIcon} size={11} />
                    </span>
                    <span className="inline-flex size-5 items-center justify-center text-muted-foreground/70">
                      <Icon icon={Cancel01Icon} size={11} />
                    </span>
                  </div>
                </div>

                {/* Stage 1 Composer Input + Quick Actions */}
                <div
                  className={cn(
                    "space-y-2 px-3",
                    settings.compactMode ? "py-2" : "py-2.5",
                  )}
                >
                  {agentUnavailable ? (
                    <div
                      className="rounded-lg border border-(--app-status-danger-border) bg-(--app-status-danger-surface) px-2.5 py-1 text-[11px] font-medium text-(--app-status-danger-text)"
                      data-testid="preview-agent-unavailable-banner"
                    >
                      {t(m.agentBadgeUnavailable)}
                    </div>
                  ) : airgapBlocked ? (
                    <div
                      className="rounded-lg border border-(--app-status-danger-border) bg-(--app-status-danger-surface) px-2.5 py-1 text-[11px] font-medium text-(--app-status-danger-text)"
                      data-testid="preview-airgap-blocked-banner"
                    >
                      {t(m.previewAirgapBlockedBadge)}
                    </div>
                  ) : null}

                  <div className="flex items-center gap-2">
                    <span className="inline-flex size-6 shrink-0 items-center justify-center rounded-full bg-foreground text-[11px] font-semibold text-background">
                      {agentInitial}
                    </span>
                    <span className="min-w-0 flex-1 truncate text-xs text-muted-foreground">
                      {t(m.previewAskPlaceholder)}
                    </span>
                    <span className="shrink-0 rounded-full bg-muted px-2 py-0.5 text-[10px] font-medium text-muted-foreground">
                      {effortLabel}
                    </span>
                  </div>

                  {orderedActions.length > 0 ? (
                    <div
                      className="flex flex-wrap items-center gap-1.5"
                      data-testid="preview-quick-actions"
                    >
                      {orderedActions.slice(0, 6).map((action) => {
                        const iconData =
                          QUICK_ACTION_ICON_MAP[action.icon] ?? SparklesIcon;
                        const label = resolveQuickActionLabel(action, t);
                        const isLocalTool =
                          action.kind === "local_copy" ||
                          action.kind === "local_note";
                        return (
                          <span
                            className={cn(
                              "inline-flex items-center gap-1 border text-[11px] font-medium transition-colors",
                              settings.compactMode
                                ? "size-6 justify-center rounded-md"
                                : "h-6 rounded-full px-2.5",
                              isLocalTool
                                ? "border-(--app-status-success-border) bg-(--app-status-success-surface) text-app-success"
                                : "border-border bg-muted/60 text-foreground/85",
                            )}
                            data-preview-action-id={action.id}
                            key={action.id}
                            title={label}
                          >
                            <Icon icon={iconData} size={11} />
                            {!settings.compactMode ? (
                              <span className="max-w-28 truncate">{label}</span>
                            ) : null}
                          </span>
                        );
                      })}
                    </div>
                  ) : null}
                </div>
              </>
            ) : (
              <>
                {/* Stage 2 Chat Card Preview */}
                <div className="flex items-center justify-between gap-2 border-b border-border/70 px-3 py-2">
                  <div className="flex min-w-0 items-center gap-2">
                    <span className="inline-flex size-5 shrink-0 items-center justify-center rounded-full bg-foreground text-[10px] font-semibold text-background">
                      {agentInitial}
                    </span>
                    <span className="truncate text-xs font-medium text-foreground">
                      {agentName}
                    </span>
                    <span
                      className={cn(
                        "shrink-0 rounded-full px-1.5 py-0.5 text-[10px] font-medium",
                        agentUnavailable || airgapBlocked
                          ? "bg-(--app-status-danger-surface) text-(--app-status-danger-text)"
                          : selectedAgent?.isLocal
                            ? "bg-(--app-status-success-surface) text-app-success"
                            : "bg-muted text-muted-foreground",
                      )}
                      data-testid="preview-stage2-agent-badge"
                    >
                      {agentUnavailable
                        ? t(m.agentBadgeUnavailable)
                        : airgapBlocked
                          ? t(m.previewAirgapBlockedBadge)
                          : selectedAgent?.isLocal
                            ? t(m.agentBadgeLocal)
                            : selectedAgent?.modelLabel || t(m.agentBadgeCloud)}
                    </span>
                  </div>
                  <div className="flex shrink-0 items-center gap-1.5">
                    <span
                      className={cn(
                        "inline-flex size-5 items-center justify-center rounded-md",
                        settings.autoPin
                          ? "bg-primary/15 text-primary"
                          : "text-muted-foreground/60",
                      )}
                    >
                      <Icon icon={PinIcon} size={11} />
                    </span>
                    <span className="inline-flex size-5 items-center justify-center text-muted-foreground/70">
                      <Icon icon={Cancel01Icon} size={11} />
                    </span>
                  </div>
                </div>
                <div className="space-y-2 px-3 py-2.5 text-xs">
                  <div className="rounded-lg bg-muted/60 px-2.5 py-1.5 text-foreground/90">
                    {t(m.previewChatReplySample)}
                  </div>
                  <div className="flex items-center justify-between gap-2 rounded-lg border border-border/80 bg-background px-2.5 py-1.5 text-[11px] text-muted-foreground">
                    <span>{t(m.previewFollowUpPlaceholder)}</span>
                    <span className="rounded-full bg-muted px-1.5 py-0.5 text-[10px]">
                      {effortLabel}
                    </span>
                  </div>
                </div>
                {settings.rememberWindowSize ? (
                  <span
                    aria-hidden="true"
                    className="pointer-events-none absolute right-1.5 bottom-1.5 size-2.5 border-r-2 border-b-2 border-muted-foreground/45"
                  />
                ) : null}
              </>
            )}
          </div>
        </div>

        {/* Live Telemetry & Interactive Hint Footer */}
        <div className="mt-3.5 flex flex-wrap items-center justify-between gap-2 text-[11px] text-muted-foreground">
          <div className="flex flex-wrap items-center gap-1.5">
            <span
              className="rounded-full bg-background/90 px-2 py-0.5 font-medium text-foreground shadow-outline"
              data-testid="preview-opacity-readout"
            >
              {hovered && settings.opaqueOnHover && settings.opacity < 1
                ? t(m.previewHoverSolidBadge)
                : t(m.previewOpacityBadge, { percent: opacityPercent })}
            </span>
            {settings.compactMode ? (
              <span className="rounded-full bg-background/90 px-2 py-0.5 font-medium text-foreground shadow-outline">
                {t(m.previewCompactBadge)}
              </span>
            ) : null}
            <span className="rounded-full bg-background/90 px-2 py-0.5 text-muted-foreground shadow-outline">
              {settings.autoPin
                ? t(m.previewPinnedBadge)
                : t(m.previewUnpinnedBadge)}
            </span>
            {settings.smartActionOrdering ? (
              <span className="rounded-full bg-(--app-status-success-surface) px-2 py-0.5 font-medium text-app-success">
                {t(m.previewSmartOrderBadge)}
              </span>
            ) : null}
            {stage === "chat" && settings.rememberWindowSize ? (
              <span className="rounded-full bg-background/90 px-2 py-0.5 tabular-nums text-muted-foreground shadow-outline">
                {t(m.previewResizableBadge, {
                  width: savedWidth,
                  height: savedHeight,
                })}
              </span>
            ) : null}
          </div>
          {settings.opaqueOnHover && settings.opacity < 1 ? (
            <span className="text-[11px] text-muted-foreground">
              {t(m.previewHoverHint)}
            </span>
          ) : null}
        </div>
      </div>
    </div>
  );
}
