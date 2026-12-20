// T029. A stale first-item latency report cannot clear a fixed-endpoint
// cooldown. Only the half-open lease's accepted terminal success can recover
// the gate and admit the next waiter.
let phase:
  | "ready"
  | "overload-observed"
  | "cooldown"
  | "queued"
  | "half-open"
  | "stale-reported"
  | "old-released"
  | "recovered" = "ready";
let now = 0;
let active = 2;
let backlog = 0;
let gate: "none" | "cooldown" | "half-open" = "none";
let oldActive = true;
let failedActive = true;
let halfOpenActive = false;
let staleReported = false;
let probeSucceeded = false;
let started = 0;

export function observeOverload() {
  if (phase !== "ready" || !failedActive) return;
  gate = "cooldown";
  phase = "overload-observed";
}

export function releaseOverloadedLease() {
  if (phase !== "overload-observed" || !failedActive || active <= 0) return;
  active -= 1;
  failedActive = false;
  phase = "cooldown";
}

export function enqueueChats() {
  if (phase !== "cooldown" || backlog !== 0) return;
  backlog = 2;
  phase = "queued";
}

export function cooldownEnds() {
  if (phase !== "queued" || gate !== "cooldown" || active >= 4 || backlog <= 0)
    return;
  now = 5000;
  gate = "half-open";
  halfOpenActive = true;
  active += 1;
  backlog -= 1;
  started += 1;
  phase = "half-open";
}

export function oldResponseReported() {
  if (
    phase !== "half-open" ||
    now < 5000 ||
    !oldActive ||
    !halfOpenActive ||
    gate !== "half-open" ||
    probeSucceeded
  )
    return;
  now = 5501;
  staleReported = true;
  phase = "stale-reported";
}

export function releaseOldResponse() {
  if (phase !== "stale-reported" || !oldActive || active <= 0) return;
  active -= 1;
  oldActive = false;
  phase = "old-released";
}

export function halfOpenProbeSucceeds() {
  if (
    !["half-open", "stale-reported", "old-released"].includes(phase) ||
    gate !== "half-open" ||
    !halfOpenActive ||
    probeSucceeded ||
    backlog !== 1
  )
    return;
  gate = "none";
  halfOpenActive = false;
  probeSucceeded = true;
  backlog = 0;
  started += 1;
  phase = "recovered";
}

export function done() {
  if (phase !== "recovered") return;
}

export const countersBounded = () =>
  active >= 0 &&
  active <= 4 &&
  backlog >= 0 &&
  backlog <= 2 &&
  started >= 0 &&
  started <= 2;
export const noStaleAdmission = () =>
  !staleReported ||
  probeSucceeded ||
  (gate === "half-open" && backlog === 1 && halfOpenActive);
export const gateRecoveryEvidence = () =>
  gate !== "none" || phase === "ready" || phase === "recovered";
export const halfOpenProbeIsUnique = () => !halfOpenActive || started === 1;
