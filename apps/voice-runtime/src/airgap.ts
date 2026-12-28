import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import {
  isAirgapEnvEnabled,
  isAirgapPermittedUrl,
} from "@linger/service-kit/airgap";
import {
  airgapStatePathForHome,
  readAirgapStateFileSync,
} from "@linger/service-kit/airgap-state";

let airgapEnvOverrideForTest: NodeJS.ProcessEnv | undefined;

interface ClosableSocket {
  terminate?: () => void;
  close: () => void;
  once?: (event: string, listener: () => void) => void;
  off?: (event: string, listener: () => void) => void;
  removeListener?: (event: string, listener: () => void) => void;
}

const activeCloudSockets = new Map<ClosableSocket, string>();
let stateWatcher: fs.FSWatcher | undefined;
let statePollTimer: ReturnType<typeof setInterval> | undefined;

/** Test-only override to avoid mutating `process.env` at runtime. */
export function setVoiceAirgapEnvOverrideForTest(
  env: NodeJS.ProcessEnv | undefined,
): void {
  airgapEnvOverrideForTest = env;
}

function resolveStatePath(
  env: NodeJS.ProcessEnv = airgapEnvOverrideForTest ?? process.env,
): string | undefined {
  const home = env.LINGER_HOME?.trim() || path.join(os.homedir(), ".linger");
  return airgapStatePathForHome(home);
}

/**
 * Checks whether Air-Gapped Mode is currently enabled via environment variable
 * or the atomic `<LINGER_HOME>/airgap-state.json` state file. Reading the tiny
 * state file on new cloud session opens ensures zero-restart enforcement in
 * isolated voice worker child processes.
 */
export function isVoiceAirgapEnabled(
  env: NodeJS.ProcessEnv = airgapEnvOverrideForTest ?? process.env,
): boolean {
  if (isAirgapEnvEnabled(env)) {
    return true;
  }
  const statePath = resolveStatePath(env);
  const disk = readAirgapStateFileSync(statePath);
  return disk?.enabled === true;
}

/**
 * Returns true when Air-Gapped Mode is active and `rawUrl` targets a
 * non-loopback destination.
 */
export function isVoiceAirgapBlockedUrl(
  rawUrl: string,
  env: NodeJS.ProcessEnv = airgapEnvOverrideForTest ?? process.env,
): boolean {
  if (!isVoiceAirgapEnabled(env)) {
    return false;
  }
  return !isAirgapPermittedUrl(rawUrl);
}

/**
 * Checks every tracked cloud voice WebSocket against current Air-Gapped state
 * and terminates any non-loopback socket immediately when Air-Gap turns ON.
 */
export function enforceVoiceAirgapOnActiveSockets(): void {
  if (!isVoiceAirgapEnabled()) {
    return;
  }
  for (const [socket, url] of [...activeCloudSockets.entries()]) {
    if (!isAirgapPermittedUrl(url)) {
      activeCloudSockets.delete(socket);
      try {
        if (typeof socket.terminate === "function") {
          socket.terminate();
        } else {
          socket.close();
        }
      } catch {
        // Best-effort termination.
      }
    }
  }
  if (activeCloudSockets.size === 0) {
    stopVoiceAirgapWatcher();
  }
}

function stopVoiceAirgapWatcher(): void {
  if (stateWatcher) {
    try {
      stateWatcher.close();
    } catch {
      // Ignore close errors.
    }
    stateWatcher = undefined;
  }
  if (statePollTimer) {
    clearInterval(statePollTimer);
    statePollTimer = undefined;
  }
}

function ensureVoiceAirgapWatcher(): void {
  if (!stateWatcher) {
    const statePath = resolveStatePath();
    if (statePath) {
      try {
        const dir = path.dirname(statePath);
        if (fs.existsSync(dir)) {
          const watcher = fs.watch(dir, (_event, filename) => {
            if (!filename || String(filename).includes("airgap-state")) {
              enforceVoiceAirgapOnActiveSockets();
            }
          });
          stateWatcher = watcher;
          watcher.on("error", () => {
            // Keep the polling fallback alive when the OS rejects or later
            // invalidates the watcher (for example at the descriptor limit).
            if (stateWatcher !== watcher) return;
            try {
              watcher.close();
            } catch {
              // Best-effort cleanup after a watcher error.
            }
            stateWatcher = undefined;
          });
          watcher.unref?.();
        }
      } catch {
        // Fallback polling timer still enforces termination.
      }
    }
  }
  if (!statePollTimer) {
    statePollTimer = setInterval(enforceVoiceAirgapOnActiveSockets, 1_000);
    statePollTimer.unref?.();
  }
}

/**
 * Tracks an active cloud voice WebSocket so enabling Air-Gapped Mode closes it
 * immediately without waiting for the current voice session to finish.
 */
export function watchVoiceCloudSocket(
  socket: ClosableSocket,
  rawUrl: string,
): () => void {
  if (isAirgapPermittedUrl(rawUrl)) {
    return () => undefined;
  }
  activeCloudSockets.set(socket, rawUrl);
  ensureVoiceAirgapWatcher();
  const cleanup = () => {
    if (typeof socket.off === "function") {
      socket.off("close", cleanup);
    } else if (typeof socket.removeListener === "function") {
      socket.removeListener("close", cleanup);
    }
    activeCloudSockets.delete(socket);
    if (activeCloudSockets.size === 0) {
      stopVoiceAirgapWatcher();
    }
  };
  socket.once?.("close", cleanup);
  if (isVoiceAirgapEnabled()) {
    enforceVoiceAirgapOnActiveSockets();
  }
  return cleanup;
}
