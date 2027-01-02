import type { ExecutionContextRef } from "../executor/context-ref.js";

/**
 * The host's generic drain that converges feature background work on exit.
 * The ref keys lifecycle bookkeeping only; instance validity is carried by
 * the BoundFeatureContext the callbacks already received.
 */
export type TrackBackground = (
  operation: Promise<unknown>,
  ref: ExecutionContextRef,
  event: string,
) => void;
