import { QueryClientContext } from "@tanstack/react-query";
import { useContext, useEffect } from "react";
import { useInRouterContext } from "react-router";

import { useOptionalTeamHubRuntime } from "@/features/teamhub/teamhub-runtime";
import type { TeamHubClient } from "@/features/teamhub/teamhub-client";

import { ActionHomeFeed } from "./action-home-feed";
import { useActionHomeController } from "./action-home-queries";
import type { ActionHomeItem, ActionHomeVariant } from "./types";

function ActionHomeHostInner({
  className,
  client,
  limit,
  onHasItemsChange,
  onNavigate,
  onReviewItem,
  tenantId,
  variant,
}: {
  readonly className?: string;
  readonly client: TeamHubClient;
  readonly limit?: number;
  readonly onHasItemsChange?: (hasItems: boolean) => void;
  readonly onNavigate?: () => void;
  readonly onReviewItem?: (item: ActionHomeItem) => boolean;
  readonly tenantId: string;
  readonly variant: ActionHomeVariant;
}) {
  const controller = useActionHomeController({
    client,
    limit,
    onNavigate,
    onReviewItem,
    tenantId,
  });
  const hasActiveContent =
    controller.items.length > 0 || Boolean(controller.receipt);
  useEffect(() => {
    onHasItemsChange?.(hasActiveContent);
    return () => onHasItemsChange?.(false);
  }, [hasActiveContent, onHasItemsChange]);
  return (
    <ActionHomeFeed
      className={className}
      controller={controller}
      onNavigate={onNavigate}
      tenantId={tenantId}
      variant={variant}
    />
  );
}

function ActionHomeConnectedGuard({
  className,
  limit,
  onHasItemsChange,
  onNavigate,
  onReviewItem,
  tenantId,
  variant,
}: {
  readonly className?: string;
  readonly limit?: number;
  readonly onHasItemsChange?: (hasItems: boolean) => void;
  readonly onNavigate?: () => void;
  readonly onReviewItem?: (item: ActionHomeItem) => boolean;
  readonly tenantId: string;
  readonly variant: ActionHomeVariant;
}) {
  const runtime = useOptionalTeamHubRuntime();
  const queryClient = useContext(QueryClientContext);
  const inRouter = useInRouterContext();
  if (
    !tenantId ||
    !runtime ||
    !queryClient ||
    !inRouter ||
    typeof runtime.client?.api?.GET !== "function"
  ) {
    return null;
  }
  return (
    <ActionHomeHostInner
      className={className}
      client={runtime.client}
      limit={limit}
      onHasItemsChange={onHasItemsChange}
      onNavigate={onNavigate}
      onReviewItem={onReviewItem}
      tenantId={tenantId}
      variant={variant}
    />
  );
}

import type { ReactNode } from "react";

interface ActionHomeHostsTestOverride {
  readonly SimpleHomeActionDesk?: (props: {
    readonly tenantId: string;
  }) => ReactNode;
  readonly SimpleChatActionStrip?: (props: {
    readonly tenantId: string;
  }) => ReactNode;
}

let actionHomeHostsForTest: ActionHomeHostsTestOverride | null = null;

export function setActionHomeHostsForTest(
  override: ActionHomeHostsTestOverride | null,
) {
  actionHomeHostsForTest = override;
}

if (import.meta.env.MODE === "test") {
  const key = Symbol.for("linger.test.resetRegistry");
  const g = globalThis as Record<symbol, Set<() => void> | undefined>;
  (g[key] ??= new Set()).add(() => {
    actionHomeHostsForTest = null;
  });
}

/** Simple Mode home desk rendered on the landing home surface. */
export function SimpleHomeActionDesk({
  tenantId,
}: {
  readonly tenantId: string;
}) {
  if (
    import.meta.env.MODE === "test" &&
    actionHomeHostsForTest?.SimpleHomeActionDesk
  ) {
    return actionHomeHostsForTest.SimpleHomeActionDesk({ tenantId });
  }
  return (
    <ActionHomeConnectedGuard
      className="mt-3"
      limit={12}
      tenantId={tenantId}
      variant="home"
    />
  );
}

/** Compact top strip rendered inside active Simple Mode direct Agent chats. */
export function SimpleChatActionStrip({
  tenantId,
}: {
  readonly tenantId: string;
}) {
  if (
    import.meta.env.MODE === "test" &&
    actionHomeHostsForTest?.SimpleChatActionStrip
  ) {
    return actionHomeHostsForTest.SimpleChatActionStrip({ tenantId });
  }
  return (
    <ActionHomeConnectedGuard
      limit={8}
      tenantId={tenantId}
      variant="chat-strip"
    />
  );
}

/** Today's Action Desk mounted at the top of the Briefing workspace. */
export function BriefingActionHomeBar({
  tenantId,
}: {
  readonly tenantId: string;
}) {
  return (
    <ActionHomeConnectedGuard
      limit={12}
      tenantId={tenantId}
      variant="briefing"
    />
  );
}

/** Compact Action Desk section mounted at the top of the Live Center feed. */
export function LiveCenterActionHomeStrip({
  onHasItemsChange,
  onNavigate,
  onReviewItem,
  tenantId,
}: {
  readonly onHasItemsChange?: (hasItems: boolean) => void;
  readonly onNavigate?: () => void;
  readonly onReviewItem?: (item: ActionHomeItem) => boolean;
  readonly tenantId: string;
}) {
  return (
    <ActionHomeConnectedGuard
      limit={8}
      onHasItemsChange={onHasItemsChange}
      onNavigate={onNavigate}
      onReviewItem={onReviewItem}
      tenantId={tenantId}
      variant="live-center"
    />
  );
}
