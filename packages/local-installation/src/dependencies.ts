import { DatabaseSync } from "node:sqlite";
import path from "node:path";
import { runProcess } from "./process.js";
import { preparePrivateLockFile, privateDirectory } from "./instance.js";
import { windowsPrivatePath } from "./windows-private.js";
import type { InstallOutcome, InstallerEvent } from "./events.js";
import {
  installNativeRuntime,
  runtimeFailureCode,
  runtimeVersionFailure,
  type Dependency,
  type PreparationOptions,
  type RuntimeDependencies,
} from "./managed-runtimes.js";

export type { Dependency, PreparationOptions };
export async function prepareDependencies(
  options: PreparationOptions,
  dependencies: RuntimeDependencies = {},
): Promise<InstallOutcome> {
  options.signal.throwIfAborted();
  const run = dependencies.run ?? runProcess;
  const stage = "runtime";
  const emit = (state: InstallerEvent["state"], message: string) =>
    options.onEvent({ kind: "stage", stage, state, message });
  await privateDirectory(options.home);
  const directory = path.join(options.home, "setup");
  await privateDirectory(directory);
  const lockFile = path.join(directory, "dependencies.sqlite");
  await preparePrivateLockFile(lockFile, "Unsafe dependency lock file");
  const lock = new DatabaseSync(lockFile);
  try {
    if (process.platform === "win32")
      await windowsPrivatePath(lockFile, "file", true);
    lock.exec("PRAGMA busy_timeout=0; BEGIN EXCLUSIVE");
  } catch (error) {
    lock.close();
    if (error instanceof Error && error.message.includes("database is locked"))
      return {
        code: 4,
        state: "busy",
        message:
          "Another dependency installation is running. Retry when it finishes.",
      };
    throw error;
  }
  try {
    emit("running", `Preparing the native ${options.dependency} runtime…`);
    return await installNativeRuntime(options.dependency, options, {
      ...dependencies,
      run,
    });
  } catch (error) {
    options.signal.throwIfAborted();
    const versionFailure = runtimeVersionFailure(error);
    const message =
      versionFailure?.message ??
      (error instanceof Error
        ? error.message
        : "Dependency installation failed. Retry after checking the network.");
    emit("failed", message);
    const code =
      versionFailure?.code ??
      runtimeFailureCode(error) ??
      ((error as { code?: unknown } | null)?.code === "COMMAND_TIMEOUT"
        ? "COMMAND_TIMEOUT"
        : undefined);
    return {
      code: 5,
      state: "failed",
      message,
      ...(code
        ? {
            details: {
              code,
              stage,
            },
          }
        : {}),
    };
  } finally {
    try {
      lock.exec("ROLLBACK");
    } catch {
      // Best-effort cleanup if the transaction was already closed.
    } finally {
      lock.close();
    }
  }
}
