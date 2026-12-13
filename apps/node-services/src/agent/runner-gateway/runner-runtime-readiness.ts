import type { RunnerHello } from "@linger/wire-contracts/runner-gateway/types";

export const compatibleRuntimeTypes = (
  diagnostics: RunnerHello["runtime_diagnostics"],
): RunnerHello["runtimes"] =>
  diagnostics
    .filter(
      ({ status }) =>
        status === "ready" || status === "authentication_required",
    )
    .map(({ type }) => type);

export const sameRuntimeTypes = (
  left: RunnerHello["runtimes"],
  right: RunnerHello["runtimes"],
): boolean =>
  left.length === right.length &&
  left.every((runtime) => right.includes(runtime));

/**
 * True when a runtime diagnostics update makes at least one Runtime newly
 * ready (e.g. transitioning from not_installed or authentication_required to
 * ready, or populating a previously empty model catalog).
 */
export const runtimeDiagnosticsExpandedReadiness = (
  previous: RunnerHello["runtime_diagnostics"],
  next: RunnerHello["runtime_diagnostics"],
): boolean =>
  next.some((diagnostic) => {
    if (diagnostic.status !== "ready") return false;
    const prior = previous.find(({ type }) => type === diagnostic.type);
    if (!prior || prior.status !== "ready") return true;
    return (
      (prior.models?.length ?? 0) === 0 && (diagnostic.models?.length ?? 0) > 0
    );
  });
