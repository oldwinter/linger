import fs from "node:fs";
import { lstat, open } from "node:fs/promises";
import path from "node:path";

import type { JsonLogger } from "@linger/service-kit/node";

import { resolveArenaOmlxDescriptorPath } from "../local-arena/omlx-runtime.js";
import {
  MAX_AVAILABILITY_EVENT_BODY_BYTES,
  parseAvailabilityPushEvent,
  type ValidatedAvailabilityPushEvent,
} from "./availability-events.js";
import { hasAsciiControlChars, sanitizeRouterErrorMessage } from "./types.js";

export const DEFAULT_AVAILABILITY_EVENT_FILENAME = "memory-arbiter-event.json";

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
 * `<100ms` while refusing symlinks and oversized or malformed payloads.
 */
export function watchAvailabilityEventFile(
  options: AvailabilityEventFileWatcherOptions,
): AvailabilityEventFileWatcherHandle {
  const resolvedFile = path.resolve(options.filePath);
  const parentDir = path.dirname(resolvedFile);
  const targetBase = path.basename(resolvedFile);

  let stopped = false;
  let reading = false;
  let rereadPending = false;
  let watcher: fs.FSWatcher | undefined;
  let activeRead: Promise<void> | undefined;

  const consumeSignalFile = async (): Promise<void> => {
    if (stopped) return;
    if (reading) {
      rereadPending = true;
      return;
    }
    reading = true;
    try {
      do {
        rereadPending = false;
        const stat = await lstat(resolvedFile).catch(() => null);
        if (
          !stat ||
          stat.isSymbolicLink() ||
          !stat.isFile() ||
          stat.size <= 0 ||
          stat.size > MAX_AVAILABILITY_EVENT_BODY_BYTES
        ) {
          continue;
        }
        const handle = await open(
          resolvedFile,
          fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0),
        ).catch(() => null);
        if (!handle) continue;
        let rawText = "";
        try {
          const fdStat = await handle.stat();
          if (
            !fdStat.isFile() ||
            fdStat.size <= 0 ||
            fdStat.size > MAX_AVAILABILITY_EVENT_BODY_BYTES
          ) {
            continue;
          }
          const buf = Buffer.allocUnsafe(fdStat.size);
          const { bytesRead } = await handle.read(buf, 0, fdStat.size, 0);
          rawText = buf.subarray(0, bytesRead).toString("utf8");
        } finally {
          await handle.close().catch(() => undefined);
        }
        let decoded: unknown;
        try {
          decoded = JSON.parse(rawText) as unknown;
        } catch {
          continue;
        }
        const parsed = parseAvailabilityPushEvent(decoded);
        if (parsed.ok && !stopped) options.onEvent(parsed.event);
      } while (rereadPending && !stopped);
    } catch (error) {
      options.logger?.log("warn", "hybrid_router.availability_watch_failed", {
        error: sanitizeRouterErrorMessage(error),
      });
    } finally {
      reading = false;
    }
  };

  const triggerRead = (): void => {
    if (!stopped) activeRead = consumeSignalFile();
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
    fs.mkdirSync(parentDir, { recursive: true });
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
