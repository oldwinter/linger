import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import path from "node:path";
import { createInterface } from "node:readline";

import type { OnboardingLxBackgroundResumeState } from "../../shared/onboarding-lx.js";
import type { SetupBackgroundModel } from "../../shared/setup.js";
import {
  BackgroundModel,
  type SetupCommandProcess,
  type SetupCommandRunner,
} from "../setup-sources.js";
import type { OnboardingLxStateStore } from "./state.js";

export interface OnboardingResumeControllerOptions {
  readonly store: OnboardingLxStateStore;
  readonly onChange: () => void;
  readonly runCommand?: SetupCommandRunner;
  readonly installerScript?: string;
  readonly home?: () => string;
  readonly daemonDirectory?: string;
  readonly now?: () => number;
}

function defaultInstallerRunner(options: {
  readonly installerScript: string;
  readonly home: () => string;
  readonly daemonDirectory?: string;
}): SetupCommandRunner {
  return async (args, runOptions): Promise<SetupCommandProcess> => {
    const home = options.home();
    const fullArgs = [
      options.installerScript,
      "--home",
      home,
      ...(options.daemonDirectory
        ? ["--daemon-state-dir", path.join(options.daemonDirectory, "state")]
        : []),
      ...args,
    ];
    const child = spawn(process.execPath, fullArgs, {
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
      env: {
        ...process.env,
        ELECTRON_RUN_AS_NODE: "1",
        LINGER_HOME: home,
      },
    });
    child.stderr.resume();
    child.stdin.on("error", () => undefined);
    createInterface({ input: child.stdout }).on("line", (line) => {
      if (!line.trim()) return;
      try {
        const parsed: unknown = JSON.parse(line);
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
          runOptions.onLine(parsed as Record<string, unknown>);
        }
      } catch {
        // Ignore non-JSON installer output lines.
      }
    });
    const done = new Promise<number>((resolve) => {
      child.once("error", () => resolve(1));
      child.once("close", (code) => resolve(code ?? 1));
    });
    return {
      write: (line) => {
        if (child.stdin.writable) child.stdin.write(`${line}\n`);
      },
      stop: () => {
        if (!child.killed) child.kill("SIGTERM");
      },
      done,
    };
  };
}

/**
 * Coordinates cross-exit resumable background local model downloads.
 * Persists pending `modelId` and byte counts in `onboarding-lx-state.json`
 * so reopening LingerX automatically resumes `.part` downloads via
 * `BackgroundModel` (`--download-local-model` -> `downloadVerified`).
 */
export class OnboardingBackgroundResumeController {
  readonly #store: OnboardingLxStateStore;
  readonly #onChange: () => void;
  readonly #now: () => number;
  readonly #runner: SetupCommandRunner | undefined;
  #background: BackgroundModel | undefined;
  #currentModelName: string | undefined;

  constructor(options: OnboardingResumeControllerOptions) {
    this.#store = options.store;
    this.#onChange = options.onChange;
    this.#now = options.now ?? (() => Date.now());
    if (options.runCommand) {
      this.#runner = options.runCommand;
    } else if (
      options.installerScript &&
      options.home &&
      existsSync(options.installerScript)
    ) {
      this.#runner = defaultInstallerRunner({
        installerScript: options.installerScript,
        home: options.home,
        ...(options.daemonDirectory
          ? { daemonDirectory: options.daemonDirectory }
          : {}),
      });
    }
  }

  state(): OnboardingLxBackgroundResumeState | null {
    return this.#store.get().pendingModelDownload ?? null;
  }

  /**
   * Records a model switched to background downloading during onboarding so
   * if the user quits before completion, the next launch resumes automatically.
   */
  trackBackgroundModel(input: {
    readonly modelId: string;
    readonly modelName?: string;
    readonly completed?: number;
    readonly total?: number;
    readonly bytesPerSecond?: number;
    readonly state?: OnboardingLxBackgroundResumeState["state"];
    readonly message?: string;
  }): OnboardingLxBackgroundResumeState {
    const existing = this.#store.get().pendingModelDownload;
    const modelName = input.modelName ?? existing?.modelName;
    this.#currentModelName = modelName;
    const next: OnboardingLxBackgroundResumeState = {
      modelId: input.modelId,
      ...(modelName ? { modelName } : {}),
      state: input.state ?? "downloading",
      completed: Math.max(
        0,
        Math.round(input.completed ?? existing?.completed ?? 0),
      ),
      ...((input.total ?? existing?.total)
        ? { total: Math.round((input.total ?? existing?.total)!) }
        : {}),
      ...(input.bytesPerSecond !== undefined
        ? { bytesPerSecond: Math.round(input.bytesPerSecond) }
        : {}),
      updatedAt: new Date(this.#now()).toISOString(),
      ...(input.message ? { message: input.message } : {}),
    };
    this.#store.update({ pendingModelDownload: next });
    this.#onChange();
    return next;
  }

  /**
   * Mirrors live progress from `LocalServerModule.status().backgroundModel`.
   * Automatically clears persisted resume state once download completes.
   */
  syncFromLocalServer(model: SetupBackgroundModel | undefined): void {
    if (!model) return;
    if (model.state === "done") {
      if (this.#store.get().pendingModelDownload) {
        this.#store.update({ pendingModelDownload: undefined });
        this.#onChange();
      }
      return;
    }
    this.trackBackgroundModel({
      modelId: model.model,
      state:
        model.state === "failed"
          ? "failed"
          : model.phase === "verify"
            ? "verifying"
            : "downloading",
      completed: model.completed,
      ...(model.total !== undefined ? { total: model.total } : {}),
      ...(model.bytesPerSecond !== undefined
        ? { bytesPerSecond: model.bytesPerSecond }
        : {}),
      ...(model.message ? { message: model.message } : {}),
    });
  }

  /**
   * On app startup, automatically resumes any unfinished onboarding background
   * model download using `.part` range resume via `BackgroundModel`.
   */
  resumeIfPending(): Promise<void> {
    const pending = this.#store.get().pendingModelDownload;
    if (
      !pending ||
      pending.state === "done" ||
      pending.state === "cancelled" ||
      !this.#runner
    ) {
      return Promise.resolve();
    }
    return this.#startDownload(pending.modelId, pending.modelName, {
      completed: pending.completed,
      ...(pending.total !== undefined ? { total: pending.total } : {}),
    });
  }

  /**
   * Starts a resumable background download directly (for example when the user
   * skips blocking install and wants a local model downloaded silently).
   */
  startBackgroundDownload(
    modelId: string,
    modelName?: string,
    seed?: { readonly completed: number; readonly total?: number },
  ): Promise<void> {
    this.trackBackgroundModel({
      modelId,
      ...(modelName ? { modelName } : {}),
      state: this.#runner ? "downloading" : "pending",
      completed: seed?.completed ?? 0,
      ...(seed?.total !== undefined ? { total: seed.total } : {}),
    });
    if (!this.#runner) return Promise.resolve();
    return this.#startDownload(modelId, modelName, seed);
  }

  async cancel(): Promise<void> {
    const active = this.#background;
    this.#background = undefined;
    if (active) {
      await active.stopAndWait(1500);
    }
    if (this.#store.get().pendingModelDownload) {
      this.#store.update({ pendingModelDownload: undefined });
      this.#onChange();
    }
  }

  async stop(): Promise<void> {
    const active = this.#background;
    this.#background = undefined;
    if (active) {
      // Keep pendingModelDownload persisted so the next launch resumes from .part.
      await active.stopAndWait(2000);
    }
  }

  #startDownload(
    modelId: string,
    modelName: string | undefined,
    seed?: { readonly completed: number; readonly total?: number },
  ): Promise<void> {
    const runner = this.#runner;
    if (!runner) return Promise.resolve();
    this.#currentModelName = modelName;
    const bg = new BackgroundModel({
      run: runner,
      changed: () => this.#handleBackgroundProgress(bg),
    });
    this.#background = bg;
    return bg.start(modelId, seed);
  }

  #handleBackgroundProgress(bg: BackgroundModel): void {
    if (this.#background !== bg) return;
    const state = bg.state();
    if (!state) return;
    if (state.state === "done") {
      this.#background = undefined;
      this.#store.update({ pendingModelDownload: undefined });
      this.#onChange();
      return;
    }
    this.trackBackgroundModel({
      modelId: state.model,
      ...(this.#currentModelName ? { modelName: this.#currentModelName } : {}),
      state:
        state.state === "failed"
          ? "failed"
          : state.phase === "verify"
            ? "verifying"
            : "downloading",
      completed: state.completed,
      ...(state.total !== undefined ? { total: state.total } : {}),
      ...(state.bytesPerSecond !== undefined
        ? { bytesPerSecond: state.bytesPerSecond }
        : {}),
      ...(state.message ? { message: state.message } : {}),
    });
  }
}
