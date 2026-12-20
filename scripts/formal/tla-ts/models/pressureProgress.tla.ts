// Single fixed BYOK endpoint, previous call just completed. One memory job,
// no further signals (daemon alive, resource telemetry may be absent).
// host-admission.ts:442-500. model-queue.ts:1013-1027,1105-1152,1377-1475.
let ms = 0;
let critical = false;
let halfOpen = false;
let seenResult = false;
let job = "none";
let wakeAt = 0;
function drain() {
  if (job !== "waiting") return;
  if (halfOpen && ms < 5000) {
    wakeAt = 5000;
    return;
  }
  if (!critical || ms > 60000) {
    job = "running";
    wakeAt = 0;
  }
  if (job === "waiting") wakeAt = 60001;
}
export function heartbeat(tier: "normal" | "critical") {
  if (seenResult || ms !== 0) return;
  critical = tier === "critical";
}
export function settlePrevious(overload: boolean) {
  if (seenResult || ms !== 0) return;
  seenResult = true;
  halfOpen = overload;
}
export function enqueueMemory() {
  if (!seenResult || job !== "none") return;
  job = "waiting";
  drain();
}
/** @fair */
export function advance() {
  if (!seenResult || ms >= 60001) return;
  ms = ms === 0 ? 5000 : 60001;
  if (wakeAt > 0 && wakeAt <= ms) {
    wakeAt = 0;
    drain();
  }
}
export const cooldownRespected = () =>
  !(halfOpen && ms < 5000 && job === "running");
export const criticalRespected = () =>
  !(critical && ms <= 60000 && job === "running");

// eslint-disable-next-line @typescript-eslint/no-unused-vars
const admitted = () => job === "running";
/** @leadsTo admitted */
export const waitingForStart = () => job === "waiting";
