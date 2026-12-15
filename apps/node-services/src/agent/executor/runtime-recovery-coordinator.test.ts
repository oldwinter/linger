import { describe, expect, it, vi } from "vitest";

import {
  ContextRuntimeCleanupError,
  type ActivatedContextRuntime,
} from "./activation.js";
import { RuntimeRecoveryCoordinator } from "./runtime-recovery-coordinator.js";

function makeRuntime(name = "claude"): ActivatedContextRuntime {
  return { runtimeName: name } as unknown as ActivatedContextRuntime;
}

describe("RuntimeRecoveryCoordinator (#1361)", () => {
  it("fails queued runs and resets recovery state when beginActivation throws ContextRuntimeCleanupError", async () => {
    const cleanupError = new ContextRuntimeCleanupError([
      new Error("previous process did not exit"),
    ]);
    const failQueuedRun = vi.fn(async () => undefined);
    const log = vi.fn();
    const onActivityChanged = vi.fn();
    const runtime = makeRuntime();

    const coordinator = new RuntimeRecoveryCoordinator({
      isActiveTarget: (candidate) => candidate === runtime,
      canContinue: () => true,
      isActivationCancelled: () => false,
      deactivate: vi.fn(async () => undefined),
      resolveActivationMode: vi.fn(async () => "resume" as const),
      beginActivation: vi.fn(async () => {
        throw cleanupError;
      }),
      failQueuedRun,
      log,
      onActivityChanged,
    });

    const beforeSeq = coordinator.terminalFailureSequence;
    coordinator.enqueue({ kind: "replace", runtime });
    await coordinator.waitForIdle();

    expect(failQueuedRun).toHaveBeenCalledTimes(1);
    expect(failQueuedRun).toHaveBeenCalledWith(cleanupError);
    expect(coordinator.terminalFailureSequence).toBe(beforeSeq + 1);
    expect(() => coordinator.assertNotTerminatedSince(beforeSeq)).toThrow(
      cleanupError,
    );
    expect(onActivityChanged).toHaveBeenCalled();
  });

  it("fails queued runs, records terminal failure, and resets state when resolveActivationMode throws", async () => {
    const dbError = new Error("transient state DB error");
    const failQueuedRun = vi.fn(async () => undefined);
    const beginActivation = vi.fn(async () => undefined);
    const log = vi.fn();
    const onActivityChanged = vi.fn();
    const runtime = makeRuntime();

    const coordinator = new RuntimeRecoveryCoordinator({
      isActiveTarget: (candidate) => candidate === runtime,
      canContinue: () => true,
      isActivationCancelled: () => false,
      deactivate: vi.fn(async () => undefined),
      resolveActivationMode: vi.fn(async () => {
        throw dbError;
      }),
      beginActivation,
      failQueuedRun,
      log,
      onActivityChanged,
    });

    const beforeSeq = coordinator.terminalFailureSequence;
    coordinator.enqueue({ kind: "replace", runtime });
    await coordinator.waitForIdle();

    expect(beginActivation).not.toHaveBeenCalled();
    expect(failQueuedRun).toHaveBeenCalledTimes(1);
    expect(failQueuedRun).toHaveBeenCalledWith(dbError);
    expect(coordinator.terminalFailureSequence).toBe(beforeSeq + 1);
    expect(() => coordinator.assertNotTerminatedSince(beforeSeq)).toThrow(
      dbError,
    );
    expect(log).toHaveBeenCalledWith(
      "error",
      "runtime.recovery.resolve_mode_failed",
      { error: dbError },
    );
    expect(onActivityChanged).toHaveBeenCalled();
  });
});
