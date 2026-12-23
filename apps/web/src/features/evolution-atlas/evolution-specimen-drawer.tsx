import {
  ArrowDown01Icon,
  ArrowRight01Icon,
  ArrowUpRight01Icon,
  BeakerIcon,
  Cancel01Icon,
  CheckmarkCircle02Icon,
  ComputerTerminal01Icon,
  GitBranchIcon,
  Globe02Icon,
  LaptopIcon,
  PinIcon,
  PinOffIcon,
  PlayIcon,
  SmartPhone01Icon,
  SparklesIcon,
} from "@hugeicons/core-free-icons";
import { useMemo } from "react";

import { isDesktopShell } from "@/app/desktop-shell";
import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { ModalDialog } from "@/components/ui/modal-dialog";
import type { AtlasVideoVersionCacheStatus } from "@/features/teamhub/atlas-videos-client";
import { useT } from "@/i18n/use-translation";
import { cn } from "@/lib/cn";

import {
  pullRequestUrl,
  type NodeAwakeningStatus,
} from "./evolution-atlas-actions";
import {
  epochTitleMessage,
  evolutionAtlasMessages as m,
  getNodeMessages,
  lineageTitleMessage,
} from "./evolution-atlas.messages";
import {
  EPOCH_BY_ID,
  LINEAGE_BY_ID,
  buildLineageTrail,
  type EvolutionActionLabelKey,
  type EvolutionNodeDefinition,
  type EvolutionNodeSecondaryAction,
  type EvolutionPlatform,
  type ExperimentalFeatureId,
} from "./evolution-manifest";
import {
  formatReleaseDuration,
  resolveAtlasReleaseVideo,
  resolveAtlasReleaseVideoAvailability,
} from "./evolution-release-videos";
import {
  evolutionReleaseVideoMessages as vm,
  getReleaseVideoMessages,
} from "./evolution-release-videos.messages";

function actionLabelMessage(key: EvolutionActionLabelKey) {
  return m[key];
}

export interface EvolutionSpecimenInspectorProps {
  readonly node: EvolutionNodeDefinition | null;
  readonly awakening: NodeAwakeningStatus;
  readonly isSimpleMode: boolean;
  readonly isLabEnabled: (id: ExperimentalFeatureId) => boolean;
  readonly desktopOpen: boolean;
  readonly pinned: boolean;
  readonly releaseCacheByVersion?: Readonly<
    Record<string, AtlasVideoVersionCacheStatus>
  >;
  readonly onOpenReleaseVideo?: (version: string) => void;
  readonly onTogglePinned: () => void;
  readonly onCloseDesktop: () => void;
  readonly onSelectNode: (nodeId: string) => void;
  readonly onTriggerAction: (node: EvolutionNodeDefinition) => void;
  readonly onTriggerSecondaryAction?: (
    node: EvolutionNodeDefinition,
    action: EvolutionNodeSecondaryAction,
  ) => void;
  readonly onToggleExplored: (
    nodeId: string,
    currentlyExplored: boolean,
  ) => void;
  readonly mobileOpen?: boolean;
  readonly onCloseMobile?: () => void;
}

/**
 * Raycast-grade Specimen Inspector: starts collapsed on desktop so all 6
 * lineages breathe edge-to-edge, opens smoothly on card click or toggle,
 * supports optional pinning across visits, and closes the discovery-to-action
 * loop with calibrated primary & secondary CTAs.
 */
export function EvolutionSpecimenInspector({
  node,
  awakening,
  isSimpleMode,
  isLabEnabled,
  desktopOpen,
  pinned,
  releaseCacheByVersion,
  onOpenReleaseVideo,
  onTogglePinned,
  onCloseDesktop,
  onSelectNode,
  onTriggerAction,
  onTriggerSecondaryAction,
  onToggleExplored,
  mobileOpen = false,
  onCloseMobile,
}: EvolutionSpecimenInspectorProps) {
  const t = useT();

  const content = node ? (
    <SpecimenInspectorBody
      awakening={awakening}
      isLabEnabled={isLabEnabled}
      isSimpleMode={isSimpleMode}
      node={node}
      onCloseDesktop={onCloseDesktop}
      onCloseMobile={onCloseMobile}
      onOpenReleaseVideo={onOpenReleaseVideo}
      onSelectNode={onSelectNode}
      onToggleExplored={onToggleExplored}
      onTogglePinned={onTogglePinned}
      onTriggerAction={onTriggerAction}
      onTriggerSecondaryAction={onTriggerSecondaryAction}
      pinned={pinned}
      releaseCacheByVersion={releaseCacheByVersion}
    />
  ) : (
    <div className="flex h-full items-center justify-center p-6 text-center text-sm text-muted-foreground">
      {t(m.inspectorEmpty)}
    </div>
  );

  return (
    <>
      {/* Collapsible & pinnable desktop right-hand inspector */}
      {desktopOpen ? (
        <aside
          aria-label={t(m.pageTitle)}
          className="hidden w-80 shrink-0 flex-col border-l border-border bg-card lg:flex xl:w-[348px]"
          data-pinned={pinned ? "true" : "false"}
          data-testid="evolution-specimen-inspector"
        >
          {content}
        </aside>
      ) : null}

      {/* Narrow-screen modal sheet */}
      {mobileOpen && node && onCloseMobile ? (
        <ModalDialog
          ariaLabel={t(getNodeMessages(node.id).title)}
          className="max-w-lg p-0"
          closeOnBackdrop
          onClose={onCloseMobile}
        >
          <div className="flex max-h-[70dvh] flex-col overflow-hidden">
            {content}
          </div>
        </ModalDialog>
      ) : null}
    </>
  );
}

function SpecimenInspectorBody({
  node,
  awakening,
  isSimpleMode,
  isLabEnabled,
  pinned,
  releaseCacheByVersion,
  onOpenReleaseVideo,
  onTogglePinned,
  onCloseDesktop,
  onSelectNode,
  onTriggerAction,
  onTriggerSecondaryAction,
  onToggleExplored,
  onCloseMobile,
}: {
  readonly node: EvolutionNodeDefinition;
  readonly awakening: NodeAwakeningStatus;
  readonly isSimpleMode: boolean;
  readonly isLabEnabled: (id: ExperimentalFeatureId) => boolean;
  readonly pinned: boolean;
  readonly releaseCacheByVersion?: Readonly<
    Record<string, AtlasVideoVersionCacheStatus>
  >;
  readonly onOpenReleaseVideo?: (version: string) => void;
  readonly onTogglePinned: () => void;
  readonly onCloseDesktop: () => void;
  readonly onSelectNode: (nodeId: string) => void;
  readonly onTriggerAction: (node: EvolutionNodeDefinition) => void;
  readonly onTriggerSecondaryAction?: (
    node: EvolutionNodeDefinition,
    action: EvolutionNodeSecondaryAction,
  ) => void;
  readonly onToggleExplored: (
    nodeId: string,
    currentlyExplored: boolean,
  ) => void;
  readonly onCloseMobile?: () => void;
}) {
  const t = useT();
  const lineage = LINEAGE_BY_ID[node.lineageId];
  const epoch = EPOCH_BY_ID[node.epochId];
  const nodeMessages = getNodeMessages(node.id);
  const desktopHost = isDesktopShell();
  const trail = useMemo(() => buildLineageTrail(node.id), [node.id]);
  const releaseVideo = useMemo(
    () =>
      node.status === "horizon" ? null : resolveAtlasReleaseVideo(node.version),
    [node.status, node.version],
  );
  const releaseVideoAvailability = useMemo(
    () =>
      releaseVideo
        ? resolveAtlasReleaseVideoAvailability(
            releaseVideo,
            releaseCacheByVersion,
          )
        : null,
    [releaseCacheByVersion, releaseVideo],
  );
  const releaseVideoCached = Boolean(
    releaseVideo &&
    releaseVideoAvailability === "ready" &&
    releaseCacheByVersion?.[releaseVideo.version]?.videoCached,
  );

  const statusLabel =
    node.status === "horizon"
      ? t(m.statusHorizon)
      : node.status === "on_main"
        ? t(m.statusOnMain)
        : t(m.statusReleased);

  const tierLabel = (() => {
    switch (node.tier) {
      case "core":
        return t(m.tierCore);
      case "expert":
        return t(m.tierExpert);
      case "labs":
        return t(m.tierLabs);
      case "desktop":
        return t(m.tierDesktop);
    }
  })();

  const awakeningCopy = (() => {
    switch (awakening.source) {
      case "labs":
        return t(m.awakenedLabs);
      case "activity":
        return t(m.awakenedAuto);
      case "manual":
        return t(m.awakenedManual);
      case "none":
        return t(m.awakenedUnexplored);
    }
  })();

  const ctaSpec = (() => {
    const action = node.action;
    switch (action.kind) {
      case "route":
        return {
          label: action.labelKey
            ? t(actionLabelMessage(action.labelKey))
            : t(m.actionOpenFeature),
          icon: ArrowRight01Icon,
          external: false,
        };
      case "terminal":
        return {
          label: t(m.actionOpenTerminal),
          icon: ComputerTerminal01Icon,
          external: false,
        };
      case "action-center":
        return {
          label: t(m.actionOpenActionCenter),
          icon: ArrowRight01Icon,
          external: false,
        };
      case "command-palette":
        return {
          label: t(m.actionOpenCommandPalette),
          icon: ArrowRight01Icon,
          external: false,
        };
      case "lab-route": {
        if (isSimpleMode) {
          return {
            label: t(m.actionOpenLabsInSimple),
            icon: BeakerIcon,
            external: false,
          };
        }
        return isLabEnabled(action.featureId)
          ? {
              label: t(m.actionOpenFeature),
              icon: ArrowRight01Icon,
              external: false,
            }
          : {
              label: t(m.actionEnableAndTryLab),
              icon: BeakerIcon,
              external: false,
            };
      }
      case "desktop-shortcut":
        return {
          label: t(m.actionDesktopOpenSettings),
          icon: ArrowRight01Icon,
          external: false,
        };
      case "helpers":
        return isSimpleMode
          ? {
              label: t(m.actionOpenMyHelpers),
              icon: ArrowRight01Icon,
              external: false,
            }
          : {
              label: t(m.actionCreateHelper),
              icon: SparklesIcon,
              external: false,
            };
      case "external-pr":
        return {
          label: t(m.actionViewPrOnGitHub, {
            number: String(action.prNumber),
          }),
          icon: ArrowUpRight01Icon,
          external: true,
        };
      case "info":
        return {
          label: t(m.actionOpenReferencePr, {
            number: String(action.prNumber),
          }),
          icon: ArrowUpRight01Icon,
          external: true,
        };
    }
  })();

  const showSecondaryAction = Boolean(
    node.secondaryAction &&
    onTriggerSecondaryAction &&
    !(node.action.kind === "helpers" && isSimpleMode),
  );

  return (
    <div
      className="flex h-full min-h-0 flex-col"
      data-testid="evolution-specimen-body"
    >
      {/* Scrollable Specimen Body */}
      <div className="workspace-scrollbar min-h-0 flex-1 space-y-4 overflow-y-auto p-5">
        {/* Top badges & inspector controls */}
        <div className="flex items-start justify-between gap-2">
          <div className="flex flex-wrap items-center gap-1.5">
            <span className="inline-flex items-center gap-1.5 rounded-md bg-muted px-2 py-0.5 text-[11px] font-medium text-secondary-foreground">
              <span
                aria-hidden="true"
                className="size-1.5 rounded-full"
                style={{ backgroundColor: lineage.svgStrokeVar }}
              />
              <span>{t(lineageTitleMessage(node.lineageId))}</span>
            </span>
            <span
              className={cn(
                "inline-flex items-center gap-1 rounded-md px-2 py-0.5 font-mono text-[11px] tabular-nums",
                node.status === "horizon"
                  ? "border border-dashed border-app-border-strong text-muted-foreground"
                  : "bg-muted text-secondary-foreground",
              )}
            >
              <span>{statusLabel}</span>
              {node.status !== "horizon" ? (
                <>
                  <span aria-hidden="true">·</span>
                  <span>{node.version}</span>
                </>
              ) : null}
            </span>
            {node.prominence === "anchor" ? (
              <span className="inline-flex items-center gap-1 rounded-md bg-muted px-2 py-0.5 text-[11px] text-secondary-foreground">
                <Icon icon={SparklesIcon} size={11} />
                <span>{t(m.prominenceAnchor)}</span>
              </span>
            ) : null}
          </div>

          {/* Desktop Pin & Collapse controls */}
          <div className="hidden shrink-0 items-center gap-1 lg:inline-flex">
            <button
              aria-label={
                pinned ? t(m.inspectorUnpinLabel) : t(m.inspectorPinLabel)
              }
              aria-pressed={pinned}
              className={cn(
                "inline-flex size-7 cursor-pointer items-center justify-center rounded-md transition-colors focus-visible:ring-2 focus-visible:ring-app-focus focus-visible:outline-none",
                pinned
                  ? "bg-muted text-foreground"
                  : "text-muted-foreground hover:bg-muted hover:text-foreground",
              )}
              data-testid="evolution-inspector-pin"
              onClick={onTogglePinned}
              title={pinned ? t(m.inspectorUnpinLabel) : t(m.inspectorPinLabel)}
              type="button"
            >
              <Icon icon={pinned ? PinIcon : PinOffIcon} size={13} />
            </button>
            <button
              aria-label={t(m.inspectorHideLabel)}
              className="inline-flex size-7 cursor-pointer items-center justify-center rounded-md text-muted-foreground hover:bg-muted hover:text-foreground focus-visible:ring-2 focus-visible:ring-app-focus focus-visible:outline-none"
              data-testid="evolution-inspector-close"
              data-voice-close
              onClick={onCloseDesktop}
              title={t(m.inspectorHideLabel)}
              type="button"
            >
              <Icon icon={Cancel01Icon} size={14} />
            </button>
          </div>

          {/* Mobile modal close button */}
          {onCloseMobile ? (
            <button
              aria-label={t(m.closeInspector)}
              className="inline-flex size-7 shrink-0 cursor-pointer items-center justify-center rounded-md text-muted-foreground hover:bg-muted hover:text-foreground focus-visible:ring-2 focus-visible:ring-app-focus focus-visible:outline-none lg:hidden"
              data-voice-close
              onClick={onCloseMobile}
              type="button"
            >
              <Icon icon={Cancel01Icon} size={14} />
            </button>
          ) : null}
        </div>

        {/* Epoch Coordinate & Heading */}
        <div className="space-y-1.5">
          <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-xs text-muted-foreground">
            <span className="font-slab font-semibold text-foreground">
              {epoch.numeral}
            </span>
            <span>{t(epochTitleMessage(epoch.id))}</span>
            <span aria-hidden="true">·</span>
            <span className="shrink-0 whitespace-nowrap font-mono text-[11px] tabular-nums">
              {node.dateKey ? t(m[node.dateKey]) : node.date}
            </span>
          </div>
          <h3 className="text-base leading-snug font-semibold tracking-tight text-foreground">
            {t(nodeMessages.title)}
          </h3>
          <p className="text-sm leading-relaxed text-muted-foreground">
            {t(nodeMessages.summary)}
          </p>
        </div>

        {/* Compact Release Showcase Film Card */}
        {releaseVideo && releaseVideoAvailability && onOpenReleaseVideo ? (
          <div
            className="relative overflow-hidden rounded-xl border border-border bg-background"
            data-availability={releaseVideoAvailability}
            data-testid="evolution-inspector-release-film"
            data-version={releaseVideo.version}
          >
            <span
              aria-hidden="true"
              className="absolute inset-y-0 left-0 w-[3px]"
              style={{ backgroundColor: releaseVideo.accentHex }}
            />
            <div className="space-y-2 py-2.5 pr-3 pl-3.5">
              <div className="flex items-center justify-between gap-2">
                <span className="inline-flex items-center gap-1.5 font-mono text-[10.5px] text-muted-foreground tabular-nums">
                  <span>{t(vm.inspectorCardEyebrow)}</span>
                  <span aria-hidden="true">·</span>
                  <span className="font-semibold text-foreground">
                    {releaseVideo.version}
                  </span>
                </span>
                {releaseVideoAvailability === "ready" && releaseVideoCached ? (
                  <span className="inline-flex items-center gap-1 rounded bg-muted px-1.5 py-0.5 text-[10px] font-medium text-secondary-foreground">
                    <span
                      aria-hidden="true"
                      className="size-1.5 rounded-full bg-app-success"
                    />
                    <span>{t(vm.inspectorCachedHint)}</span>
                  </span>
                ) : null}
                {releaseVideoAvailability === "daemon_update_required" ? (
                  <span
                    className="inline-flex items-center gap-1 rounded bg-muted px-1.5 py-0.5 text-[10px] font-medium text-secondary-foreground"
                    data-testid="evolution-inspector-update-required-badge"
                  >
                    <span
                      aria-hidden="true"
                      className="size-1.5 rounded-full bg-amber-500"
                    />
                    <span>{t(vm.inspectorUpdateRequiredBadge)}</span>
                  </span>
                ) : null}
              </div>

              <p className="text-xs font-medium text-foreground">
                {releaseVideoAvailability === "upcoming"
                  ? t(vm.inspectorUpcomingTitle, {
                      version: releaseVideo.version,
                    })
                  : t(getReleaseVideoMessages(releaseVideo.version).motif)}
              </p>

              {releaseVideoAvailability === "ready" ? (
                <button
                  className="inline-flex w-full cursor-pointer items-center justify-between gap-2 rounded-lg border border-border bg-card px-2.5 py-1.5 text-xs font-medium text-foreground transition-colors hover:border-app-border-strong hover:bg-muted focus-visible:ring-2 focus-visible:ring-app-focus focus-visible:outline-none"
                  data-testid="evolution-inspector-watch-film"
                  onClick={() => onOpenReleaseVideo(releaseVideo.version)}
                  type="button"
                >
                  <span className="inline-flex items-center gap-1.5 truncate">
                    <Icon icon={PlayIcon} size={12} />
                    <span className="truncate">
                      {t(vm.inspectorWatchButton, {
                        version: releaseVideo.version,
                        duration: formatReleaseDuration(
                          releaseVideo.durationSec,
                        ),
                      })}
                    </span>
                  </span>
                  <Icon
                    className="shrink-0 text-muted-foreground"
                    icon={ArrowRight01Icon}
                    size={12}
                  />
                </button>
              ) : releaseVideoAvailability === "daemon_update_required" ? (
                <p
                  className="text-[11px] leading-relaxed text-muted-foreground"
                  data-testid="evolution-inspector-update-required-hint"
                >
                  {t(vm.inspectorUpdateRequiredHint, {
                    version: releaseVideo.version,
                  })}
                </p>
              ) : (
                <p className="text-[11px] text-muted-foreground">
                  {t(vm.inspectorUpcomingHint)}
                </p>
              )}
            </div>
          </div>
        ) : null}

        {/* Before -> After Evolution Card */}
        <div
          className="overflow-hidden rounded-xl border border-border"
          data-testid="evolution-before-after"
        >
          <div className="bg-muted/50 px-3.5 py-3">
            <div className="mb-1 text-[11px] font-medium text-muted-foreground">
              {t(m.inspectorBeforeLabel)}
            </div>
            <p className="text-xs leading-relaxed text-secondary-foreground">
              {t(nodeMessages.before)}
            </p>
          </div>
          <div className="relative flex items-center justify-center border-y border-border bg-background py-0.5">
            <Icon
              className="text-muted-foreground"
              icon={ArrowDown01Icon}
              size={13}
            />
          </div>
          <div className="bg-background px-3.5 py-3">
            <div className="mb-1 flex items-center gap-1.5 text-[11px] font-medium text-foreground">
              <span
                aria-hidden="true"
                className="size-1.5 rounded-full"
                style={{ backgroundColor: lineage.svgStrokeVar }}
              />
              <span>{t(m.inspectorAfterLabel)}</span>
            </div>
            <p className="text-xs leading-relaxed text-foreground">
              {t(nodeMessages.after)}
            </p>
          </div>
        </div>

        {/* Navigable Causal Lineage Trail */}
        {trail.ancestors.length > 0 || trail.descendants.length > 0 ? (
          <div
            className="space-y-2.5 border-t border-border pt-3.5"
            data-testid="evolution-lineage-trail"
          >
            <div className="flex items-center gap-1.5 text-xs font-medium text-foreground">
              <Icon
                className="text-muted-foreground"
                icon={GitBranchIcon}
                size={13}
              />
              <span>{t(m.inspectorLineageChain)}</span>
            </div>
            {trail.ancestors.length > 0 ? (
              <div className="space-y-1">
                <span className="text-[11px] text-muted-foreground">
                  {t(m.inspectorAncestors)}
                </span>
                <div className="flex flex-wrap gap-1.5">
                  {trail.ancestors.map((ancestor) => (
                    <TrailPill
                      key={ancestor.id}
                      node={ancestor}
                      onClick={() => onSelectNode(ancestor.id)}
                    />
                  ))}
                </div>
              </div>
            ) : null}
            {trail.descendants.length > 0 ? (
              <div className="space-y-1">
                <span className="text-[11px] text-muted-foreground">
                  {t(m.inspectorDescendants)}
                </span>
                <div className="flex flex-wrap gap-1.5">
                  {trail.descendants.map((descendant) => (
                    <TrailPill
                      key={descendant.id}
                      node={descendant}
                      onClick={() => onSelectNode(descendant.id)}
                    />
                  ))}
                </div>
              </div>
            ) : null}
          </div>
        ) : null}

        {/* Verified Git & Platform Provenance */}
        <div className="space-y-2.5 border-t border-border pt-3.5">
          <div className="text-xs font-medium text-foreground">
            {t(m.inspectorProvenance)}
          </div>
          <div className="flex flex-wrap items-center gap-1.5">
            {node.prs.map((pr) => (
              <a
                className="inline-flex items-center gap-0.5 rounded-md border border-border bg-background px-1.5 py-0.5 font-mono text-[11px] text-foreground transition-colors hover:border-app-border-strong hover:bg-muted focus-visible:ring-2 focus-visible:ring-app-focus focus-visible:outline-none tabular-nums"
                href={pullRequestUrl(pr)}
                key={pr}
                rel="noopener noreferrer"
                target="_blank"
              >
                <span>#{pr}</span>
              </a>
            ))}
            {node.commits.slice(0, 2).map((sha) => (
              <span
                className="rounded-md bg-muted px-1.5 py-0.5 font-mono text-[11px] text-muted-foreground tabular-nums"
                key={sha}
              >
                {sha}
              </span>
            ))}
          </div>

          <div
            className="flex flex-wrap items-center justify-between gap-2 text-xs text-muted-foreground"
            data-testid="evolution-provenance-platforms"
          >
            <div className="flex flex-wrap items-center gap-1.5">
              {node.platforms.map((platform) => (
                <PlatformTag key={platform} platform={platform} />
              ))}
            </div>
            <span className="rounded bg-muted px-1.5 py-0.5 text-[11px] font-medium text-secondary-foreground">
              {tierLabel}
            </span>
          </div>

          {node.action.kind === "info" ? (
            <div className="rounded-lg border border-border bg-muted/40 px-2.5 py-1.5 font-mono text-[11px] text-muted-foreground">
              {node.action.repoPath}
            </div>
          ) : null}
        </div>
      </div>

      {/* Contextual Notice + Sticky Action Footer */}
      <div className="flex shrink-0 flex-col gap-2.5 border-t border-border bg-background p-4">
        {node.status === "horizon" ? (
          <p className="rounded-lg border border-dashed border-app-border-strong bg-muted/40 px-3 py-2 text-xs leading-relaxed text-muted-foreground">
            {t(m.actionHorizonNote)}
          </p>
        ) : null}

        {node.action.kind === "lab-route" && isSimpleMode ? (
          <p
            className="rounded-lg border border-border bg-muted/60 px-3 py-2 text-xs leading-relaxed text-secondary-foreground"
            data-testid="evolution-simple-lab-note"
          >
            {t(m.actionSimpleLabNote)}
          </p>
        ) : null}

        {node.action.kind === "helpers" && !isSimpleMode ? (
          <p
            className="rounded-lg border border-border bg-muted/60 px-3 py-2 text-xs leading-relaxed text-secondary-foreground"
            data-testid="evolution-expert-helpers-note"
          >
            {t(m.actionExpertHelpersNote)}
          </p>
        ) : null}

        {node.action.kind === "desktop-shortcut" && !desktopHost ? (
          <p
            className="rounded-lg border border-border bg-muted/60 px-3 py-2 text-xs leading-relaxed text-secondary-foreground"
            data-testid="evolution-desktop-only-note"
          >
            {t(m.actionDesktopOnlyWebNote, {
              shortcut: t(m[node.action.shortcutHintKey]),
            })}
          </p>
        ) : null}

        {/* Awakening status row */}
        {node.status !== "horizon" ? (
          <div className="flex items-center justify-between gap-2 text-xs">
            <span className="inline-flex items-center gap-1.5 text-muted-foreground">
              <Icon
                className={
                  awakening.awakened
                    ? "text-app-success"
                    : "text-muted-foreground/60"
                }
                icon={CheckmarkCircle02Icon}
                size={14}
              />
              <span>{awakeningCopy}</span>
            </span>
            <button
              className="cursor-pointer rounded px-1.5 py-0.5 text-xs font-medium text-muted-foreground transition-colors hover:bg-muted hover:text-foreground focus-visible:ring-2 focus-visible:ring-app-focus focus-visible:outline-none"
              data-testid="evolution-toggle-explored"
              onClick={() => onToggleExplored(node.id, awakening.awakened)}
              type="button"
            >
              {awakening.awakened ? t(m.unmarkExplored) : t(m.markExplored)}
            </button>
          </div>
        ) : null}

        {/* Primary Action CTA */}
        <Button
          className="w-full justify-center"
          data-testid="evolution-primary-cta"
          onClick={() => onTriggerAction(node)}
          tone={node.status === "horizon" ? "secondary" : "primary"}
        >
          <span>{ctaSpec.label}</span>
          <Icon icon={ctaSpec.icon} size={14} />
        </Button>

        {/* Optional Secondary Action CTA (e.g. dual-entry Vaults + Model Checkup) */}
        {showSecondaryAction && node.secondaryAction ? (
          <Button
            className="w-full justify-center"
            data-testid="evolution-secondary-cta"
            onClick={() =>
              onTriggerSecondaryAction?.(node, node.secondaryAction!)
            }
            size="compact"
            tone="secondary"
          >
            <span>{t(actionLabelMessage(node.secondaryAction.labelKey))}</span>
            <Icon
              icon={
                node.secondaryAction.kind === "terminal"
                  ? ComputerTerminal01Icon
                  : ArrowRight01Icon
              }
              size={13}
            />
          </Button>
        ) : null}
      </div>
    </div>
  );
}

function TrailPill({
  node,
  onClick,
}: {
  readonly node: EvolutionNodeDefinition;
  readonly onClick: () => void;
}) {
  const t = useT();
  const lineage = LINEAGE_BY_ID[node.lineageId];
  return (
    <button
      className={cn(
        "inline-flex max-w-full cursor-pointer items-center gap-1.5 rounded-lg border px-2 py-1 text-left text-[11px] transition-colors hover:border-app-border-strong hover:bg-muted focus-visible:ring-2 focus-visible:ring-app-focus focus-visible:outline-none",
        node.status === "horizon"
          ? "border-dashed border-app-border-strong bg-card"
          : "border-border bg-background",
      )}
      data-testid={`evolution-trail-pill-${node.id}`}
      onClick={onClick}
      type="button"
    >
      <span
        aria-hidden="true"
        className="size-1.5 shrink-0 rounded-full"
        style={{ backgroundColor: lineage.svgStrokeVar }}
      />
      <span className="truncate font-medium text-foreground">
        {t(getNodeMessages(node.id).title)}
      </span>
      <span className="shrink-0 font-mono text-[10px] text-muted-foreground tabular-nums">
        {node.version}
      </span>
    </button>
  );
}

function PlatformTag({ platform }: { readonly platform: EvolutionPlatform }) {
  const t = useT();
  const spec =
    platform === "desktop"
      ? { icon: LaptopIcon, label: t(m.platformDesktop) }
      : platform === "android"
        ? { icon: SmartPhone01Icon, label: t(m.platformAndroid) }
        : platform === "ios"
          ? { icon: SmartPhone01Icon, label: t(m.platformIos) }
          : { icon: Globe02Icon, label: t(m.platformWeb) };
  return (
    <span className="inline-flex items-center gap-1 rounded bg-muted px-1.5 py-0.5 text-[11px] text-secondary-foreground">
      <Icon icon={spec.icon} size={11} />
      <span>{spec.label}</span>
    </span>
  );
}
