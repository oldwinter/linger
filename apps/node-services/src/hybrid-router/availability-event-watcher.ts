import fs from "node:fs";
import path from "node:path";

import type { JsonLogger } from "@linger/service-kit/node";

import {
  ConfinedFileConcurrentReplaceError,
  ensureConfinedParentDirSync,
  readConfinedRegularFile,
  type PinnedParentDir,
} from "../confined-file-io.js";
import { resolveArenaOmlxDescriptorPath } from "../local-arena/omlx-runtime.js";
import {
  MAX_AVAILABILITY_EVENT_BODY_BYTES,
  parseAvailabilityPushEvent,
  type ValidatedAvailabilityPushEvent,
} from "./availability-events.js";
import { hasAsciiControlChars, sanitizeRouterErrorMessage } from "./types.js";

export const DEFAULT_AVAILABILITY_EVENT_FILENAME = "memory-arbiter-event.json";

const MAX_CONCURRENT_REPLACE_RETRIES = 1;

/**
 * Resolves the atomic daemon availability-event signal file path from explicit
 * options or existing documented local-inference environment variables
 * (`LINGER_OMLX_DESCRIPTOR_FILE`, `MEMORY_LOCAL_OMLX_DESCRIPTOR_FILE`,
 * `OMLX_RUNTIME_DESCRIPTOR_FILE`, `LINGER_COMPUTER_STATE_DIR`,
 * `LOCALMODELS_STATE_DIR`) without introducing new env inventory keys.
 */
export function resolveAvailabilityEventFilePath(options: {
  readonly availabilityEventFile?: string | null;
  readonly descriptorFile?: string;
  readonly environment?: NodeJS.ProcessEnv;
}): string | undefined {
  if (
    options.availabilityEventFile === null ||
    options.availabilityEventFile === ""
  ) {
    return undefined;
  }
  const explicit = options.availabilityEventFile?.trim();
  if (explicit && !hasAsciiControlChars(explicit)) {
    return path.resolve(explicit);
  }
  const env = options.environment ?? process.env;
  const descriptorPath = resolveArenaOmlxDescriptorPath({
    ...(options.descriptorFile
      ? { descriptorFile: options.descriptorFile }
      : {}),
    environment: env,
  });
  if (descriptorPath) {
    return path.join(
      path.dirname(path.resolve(descriptorPath)),
      DEFAULT_AVAILABILITY_EVENT_FILENAME,
    );
  }
  const localModelsDir = env.LOCALMODELS_STATE_DIR?.trim();
  if (localModelsDir && !hasAsciiControlChars(localModelsDir)) {
    return path.join(
      path.resolve(localModelsDir),
      DEFAULT_AVAILABILITY_EVENT_FILENAME,
    );
  }
  return undefined;
}

export interface AvailabilityEventFileWatcherOptions {
  readonly filePath: string;
  readonly onEvent: (event: ValidatedAvailabilityPushEvent) => void;
  readonly logger?: JsonLogger;
  readonly signal?: AbortSignal;
}

export interface AvailabilityEventFileWatcherHandle {
  stop(): Promise<void>;
}

/**
 * Watches an atomic daemon availability-event signal file (`fs.watch` on the
 * parent directory) so local-daemon filesystem notifications propagate in
 * `<100ms` while confining ancestor directories, rejecting symlinks,
 * hardlinks, and FIFOs without blocking libuv, and refusing oversized or
 * malformed payloads.
 */
export function watchAvailabilityEventFile(
  options: AvailabilityEventFileWatcherOptions,
): AvailabilityEventFileWatcherHandle {
  const resolvedFile = path.resolve(options.filePath);
  const parentDir = path.dirname(resolvedFile);
  const targetBase = path.basename(resolvedFile);

  let stopped = false;
  let rereadPending = false;
  let watcher: fs.FSWatcher | undefined;
  let activeRead: Promise<void> | undefined;
  let pinnedParent: PinnedParentDir | undefined;

  const readSignalFileOnce = async (): Promise<void> => {
    if (stopped || !pinnedParent) return;

    for (
      let attempt = 0;
      attempt <= MAX_CONCURRENT_REPLACE_RETRIES;
      attempt += 1
    ) {
      if (stopped) return;
      let rawText: string;
      try {
        const readResult = await readConfinedRegularFile(resolvedFile, {
          maxBytes: MAX_AVAILABILITY_EVENT_BODY_BYTES,
          allowEmpty: false,
          label: "Availability event",
          pinnedParent,
        });
        rawText = readResult.content;
      } catch (error) {
        if (
          error instanceof ConfinedFileConcurrentReplaceError &&
          attempt < MAX_CONCURRENT_REPLACE_RETRIES &&
          !stopped
        ) {
          continue;
        }
        return;
      }
      if (stopped) return;

      let decoded: unknown;
      try {
        decoded = JSON.parse(rawText) as unknown;
      } catch {
        return;
      }
      const parsed = parseAvailabilityPushEvent(decoded);
      if (parsed.ok && !stopped) options.onEvent(parsed.event);
      return;
    }
  };

  const consumeSignalFile = async (): Promise<void> => {
    try {
      do {
        rereadPending = false;
        await readSignalFileOnce();
      } while (rereadPending && !stopped);
    } catch (error) {
      options.logger?.log("warn", "hybrid_router.availability_watch_failed", {
        error: sanitizeRouterErrorMessage(error),
      });
    } finally {
      activeRead = undefined;
      if (rereadPending && !stopped) {
        triggerRead();
      }
    }
  };

  const triggerRead = (): void => {
    if (stopped) return;
    // Never overwrite activeRead while a read loop is already in flight; mark
    // rereadPending so the active loop drains it and stop() awaits the real run.
    if (activeRead !== undefined) {
      rereadPending = true;
      return;
    }
    activeRead = consumeSignalFile();
  };

  const stop = async (): Promise<void> => {
    if (stopped) {
      await activeRead?.catch(() => undefined);
      return;
    }
    stopped = true;
    options.signal?.removeEventListener("abort", onAbort);
    watcher?.close();
    watcher = undefined;
    await activeRead?.catch(() => undefined);
  };

  const onAbort = (): void => {
    void stop();
  };

  if (options.signal?.aborted) {
    stopped = true;
    return { stop };
  }
  options.signal?.addEventListener("abort", onAbort, { once: true });

  try {
    if (!targetBase || targetBase === "." || targetBase === "..") {
      throw new Error("Availability event filePath must name a file");
    }
    pinnedParent = ensureConfinedParentDirSync(
      parentDir,
      "Availability event",
      0o700,
    );

    watcher = fs.watch(parentDir, (_eventType, filename) => {
      if (!filename || filename === targetBase) triggerRead();
    });
    watcher.on("error", (error) => {
      options.logger?.log("warn", "hybrid_router.availability_watcher_error", {
        error: sanitizeRouterErrorMessage(error),
      });
    });
    watcher.unref?.();
    triggerRead();
  } catch (error) {
    options.logger?.log(
      "warn",
      "hybrid_router.availability_watcher_init_failed",
      {
        error: sanitizeRouterErrorMessage(error),
      },
    );
  }

  return { stop };
}
