import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import type { SetupCommandRunner } from "../setup-sources.js";
import { OnboardingBackgroundResumeController } from "./resume.js";
import {
  ONBOARDING_LX_STATE_FILENAME,
  OnboardingLxStateStore,
} from "./state.js";

const tempDirs: string[] = [];

function makeUserData(): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), "lingerx-state-test-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("onboarding-lx persistence and cross-exit resume", () => {
  it("fails safe on corrupt onboarding-lx-state.json and persists milestones and patches", () => {
    const dir = makeUserData();
    writeFileSync(path.join(dir, ONBOARDING_LX_STATE_FILENAME), "{bad json");

    const store = new OnboardingLxStateStore(dir);
    expect(store.get()).toEqual({ version: 1 });

    store.applyPatch({
      completedAt: "2026-12-13T12:00:00.000Z",
      checklistDismissed: false,
      milestones: {
        first_chat: "2026-12-13T12:01:00.000Z",
        quick_panel: "2026-12-13T12:02:00.000Z",
      },
    });
    store.markMilestone("folder_grant", "2026-12-13T12:03:00.000Z");
    // Marking an already-recorded milestone keeps the original timestamp.
    store.markMilestone("folder_grant", "2026-12-13T12:59:00.000Z");

    const reloaded = new OnboardingLxStateStore(dir);
    expect(reloaded.get().completedAt).toBe("2026-12-13T12:00:00.000Z");
    expect(reloaded.get().checklistDismissed).toBe(false);
    expect(reloaded.get().milestones).toEqual({
      first_chat: "2026-12-13T12:01:00.000Z",
      quick_panel: "2026-12-13T12:02:00.000Z",
      folder_grant: "2026-12-13T12:03:00.000Z",
    });

    reloaded.applyPatch({
      checklistDismissed: true,
      milestones: { quick_panel: null },
    });
    expect(reloaded.get().checklistDismissed).toBe(true);
    expect(reloaded.get().milestones).toEqual({
      first_chat: "2026-12-13T12:01:00.000Z",
      folder_grant: "2026-12-13T12:03:00.000Z",
    });
  });

  it("persists background download across restarts and clears state on completion or cancel", async () => {
    const dir = makeUserData();
    const store1 = new OnboardingLxStateStore(dir);
    const onChange = vi.fn();

    const ctrl1 = new OnboardingBackgroundResumeController({
      store: store1,
      onChange,
    });
    ctrl1.trackBackgroundModel({
      modelId: "qwen3-4b:Q4_K_M",
      modelName: "Qwen3 4B",
      completed: 1_200_000_000,
      total: 2_600_000_000,
      state: "downloading",
    });
    await ctrl1.stop();

    const store2 = new OnboardingLxStateStore(dir);
    expect(store2.get().pendingModelDownload?.modelId).toBe("qwen3-4b:Q4_K_M");
    expect(store2.get().pendingModelDownload?.completed).toBe(1_200_000_000);

    const runCommand: SetupCommandRunner = vi.fn(async (args, opts) => {
      expect(args).toEqual(["--download-local-model", "qwen3-4b:Q4_K_M"]);
      opts.onLine({
        event: "progress",
        completed: 2_000_000_000,
        total: 2_600_000_000,
        bytesPerSecond: 25_000_000,
        phase: "download",
      });
      opts.onLine({ outcome: { state: "done" } });
      return {
        write: () => {},
        stop: () => {},
        done: Promise.resolve(0),
      };
    });

    const ctrl2 = new OnboardingBackgroundResumeController({
      store: store2,
      onChange,
      runCommand,
    });
    await ctrl2.resumeIfPending();

    expect(runCommand).toHaveBeenCalledTimes(1);
    expect(store2.get().pendingModelDownload).toBeUndefined();

    ctrl2.trackBackgroundModel({
      modelId: "qwen3-8b:Q4_K_M",
      completed: 500,
      total: 5000,
      state: "downloading",
    });
    expect(ctrl2.state()?.modelId).toBe("qwen3-8b:Q4_K_M");
    await ctrl2.cancel();
    expect(ctrl2.state()).toBeNull();
  });

  it("syncs background model progress initiated from original setup.html", () => {
    const dir = makeUserData();
    const store = new OnboardingLxStateStore(dir);
    const onChange = vi.fn();
    const ctrl = new OnboardingBackgroundResumeController({ store, onChange });

    ctrl.syncFromLocalServer({
      model: "qwen3-8b:Q4_K_M",
      state: "downloading",
      completed: 256,
      total: 1024,
      bytesPerSecond: 128,
      phase: "download",
    });
    expect(ctrl.state()).toMatchObject({
      modelId: "qwen3-8b:Q4_K_M",
      state: "downloading",
      completed: 256,
      total: 1024,
    });

    ctrl.syncFromLocalServer({
      model: "qwen3-8b:Q4_K_M",
      state: "done",
      completed: 1024,
      total: 1024,
    });
    expect(ctrl.state()).toBeNull();
  });
});
