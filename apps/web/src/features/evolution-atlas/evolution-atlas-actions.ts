import { isDesktopShell } from "@/app/desktop-shell";
import type { ModuleActivityMap } from "@/features/desktop-update/release-unbox-model";
import { openTerminal } from "@/features/herdr-core/terminal-navigation";
import {
  OPEN_ACTION_CENTER_EVENT,
  type OpenActionCenterEventDetail,
} from "@/features/rooms/action-center/action-center-events";

import type {
  EvolutionNodeDefinition,
  EvolutionNodeSecondaryAction,
  ExperimentalFeatureId,
} from "./evolution-manifest";
import type { ExploredNodeState } from "./evolution-atlas-storage";

const FORK_PULL_BASE_URL = "https://github.com/oldwinter/linger/pull/";

export type AwakeningSource = "labs" | "activity" | "manual" | "none";

export interface NodeAwakeningStatus {
  readonly awakened: boolean;
  readonly source: AwakeningSource;
}

export interface AtlasActionContext {
  readonly tenantId: string;
  readonly navigate: (to: string) => void;
  readonly onRecordExplored: (nodeId: string) => void;
  readonly labs: {
    readonly isSimpleMode: boolean;
    readonly isRawEnabled: (id: ExperimentalFeatureId) => boolean;
    readonly setEnabled: (id: ExperimentalFeatureId, enabled: boolean) => void;
  };
  readonly openExternalUrl?: (url: string) => void;
}

export function resolveNodeAwakening(
  node: EvolutionNodeDefinition,
  signals: {
    readonly exploredState: ExploredNodeState;
    readonly moduleActivity: ModuleActivityMap;
    readonly isLabEnabled: (id: ExperimentalFeatureId) => boolean;
  },
): NodeAwakeningStatus {
  if (node.status === "horizon") {
    return { awakened: false, source: "none" };
  }
  if (signals.exploredState.dismissed.has(node.id)) {
    return { awakened: false, source: "none" };
  }
  if (node.labFeatureId && signals.isLabEnabled(node.labFeatureId)) {
    return { awakened: true, source: "labs" };
  }
  if (signals.exploredState.manual.has(node.id)) {
    return { awakened: true, source: "manual" };
  }
  if (
    node.activityModule &&
    (signals.moduleActivity[node.activityModule]?.count ?? 0) > 0
  ) {
    return { awakened: true, source: "activity" };
  }
  return { awakened: false, source: "none" };
}

export function pullRequestUrl(prNumber: number): string {
  return `${FORK_PULL_BASE_URL}${prNumber}`;
}

export function openExternalSafely(url: string): void {
  if (typeof window === "undefined") return;
  window.open(url, "_blank", "noopener,noreferrer");
}

/**
 * Executes the primary interactive CTA for a selected Evolution Atlas node,
 * closing the discovery-to-experience loop without leaving any dead controls.
 */
export function executeAtlasAction(
  node: EvolutionNodeDefinition,
  ctx: AtlasActionContext,
): void {
  const encodedTenant = encodeURIComponent(ctx.tenantId);
  const openExternal = ctx.openExternalUrl ?? openExternalSafely;

  switch (node.action.kind) {
    case "route": {
      ctx.onRecordExplored(node.id);
      ctx.navigate(`/t/${encodedTenant}${node.action.pathSuffix}`);
      return;
    }
    case "terminal": {
      ctx.onRecordExplored(node.id);
      openTerminal();
      return;
    }
    case "action-center": {
      ctx.onRecordExplored(node.id);
      if (typeof window !== "undefined") {
        const detail: OpenActionCenterEventDetail = {
          ...(node.action.tab ? { tab: node.action.tab } : {}),
          presentation: "overlay",
        };
        window.dispatchEvent(
          new CustomEvent(OPEN_ACTION_CENTER_EVENT, { detail }),
        );
      }
      return;
    }
    case "command-palette": {
      ctx.onRecordExplored(node.id);
      ctx.navigate(`/t/${encodedTenant}/jump`);
      return;
    }
    case "lab-route": {
      ctx.onRecordExplored(node.id);
      const { featureId, pathSuffix } = node.action;
      if (ctx.labs.isSimpleMode) {
        ctx.navigate(`/t/${encodedTenant}/settings/labs`);
        return;
      }
      if (!ctx.labs.isRawEnabled(featureId)) {
        ctx.labs.setEnabled(featureId, true);
      }
      ctx.navigate(`/t/${encodedTenant}${pathSuffix}`);
      return;
    }
    case "desktop-shortcut": {
      ctx.onRecordExplored(node.id);
      if (isDesktopShell() && node.action.fallbackPathSuffix) {
        ctx.navigate(`/t/${encodedTenant}${node.action.fallbackPathSuffix}`);
        return;
      }
      if (node.action.fallbackPathSuffix) {
        ctx.navigate(`/t/${encodedTenant}${node.action.fallbackPathSuffix}`);
      }
      return;
    }
    case "helpers": {
      ctx.onRecordExplored(node.id);
      if (ctx.labs.isSimpleMode) {
        ctx.navigate(`/t/${encodedTenant}/rooms`);
        return;
      }
      if (typeof window !== "undefined") {
        window.dispatchEvent(new CustomEvent("linger:new-helper"));
      }
      return;
    }
    case "external-pr": {
      openExternal(pullRequestUrl(node.action.prNumber));
      return;
    }
    case "info": {
      ctx.onRecordExplored(node.id);
      openExternal(pullRequestUrl(node.action.prNumber));
      return;
    }
  }
}

/**
 * Executes an optional secondary destination CTA on dual-entry milestones
 * (e.g., opening Local Model Checkup alongside Knowledge Vaults).
 */
export function executeAtlasSecondaryAction(
  node: EvolutionNodeDefinition,
  action: EvolutionNodeSecondaryAction,
  ctx: AtlasActionContext,
): void {
  const encodedTenant = encodeURIComponent(ctx.tenantId);
  ctx.onRecordExplored(node.id);
  switch (action.kind) {
    case "route": {
      ctx.navigate(`/t/${encodedTenant}${action.pathSuffix}`);
      return;
    }
    case "terminal": {
      openTerminal();
      return;
    }
  }
}
