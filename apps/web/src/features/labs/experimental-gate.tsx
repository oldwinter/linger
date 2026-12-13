import type { ReactNode } from "react";

import type { ExperimentalFeatureId } from "./experimental-features";
import { useExperimentalFeature } from "./experimental-features-context";

/** Conditionally renders children only when the experimental feature is active. */
export function ExperimentalGate({
  children,
  fallback = null,
  id,
}: {
  readonly children: ReactNode;
  readonly fallback?: ReactNode;
  readonly id: ExperimentalFeatureId;
}) {
  const enabled = useExperimentalFeature(id);
  return enabled ? children : fallback;
}
