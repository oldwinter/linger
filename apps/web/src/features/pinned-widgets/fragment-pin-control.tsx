import { lazy, Suspense } from "react";

import { useExperimentalFeature } from "@/features/labs/experimental-features-context";
import { useOptionalTeamHubRuntime } from "@/features/teamhub/teamhub-runtime";

export interface FragmentPinContext {
  readonly tenantId: string;
  readonly sourceRoomId: string;
  readonly sourceMessageId: string;
}

const LazyConnectedFragmentPinControl = lazy(
  () => import("./fragment-pin-control-inner"),
);

/**
 * Renders the permanent lightweight pin trigger and optional Desktop pop-out
 * control for an inline chat HTML card only when the `tear-off-pinned-cards`
 * experimental feature is enabled. The heavy pin client and UI stay out of the
 * initial Room Chat closure until opted in.
 */
export function FragmentPinControl({
  html,
  pinContext,
  title,
}: {
  html: string;
  pinContext: FragmentPinContext;
  title: string;
}) {
  const enabled = useExperimentalFeature("tear-off-pinned-cards");
  const runtime = useOptionalTeamHubRuntime();
  if (!enabled || !runtime) return null;
  return (
    <Suspense fallback={null}>
      <LazyConnectedFragmentPinControl
        client={runtime.client}
        html={html}
        pinContext={pinContext}
        title={title}
      />
    </Suspense>
  );
}
