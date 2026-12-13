import { existsSync } from "node:fs";
import os from "node:os";
import path from "node:path";

import type { OptionalPackId } from "../../shared/optional-packs-api.js";
import { observeDesktop } from "../network-activity.js";
import {
  OptionalPackManager,
  type OptionalPackManagerOptions,
} from "./manager.js";

export interface DesktopOptionalPackHostOptions {
  readonly homeDir: string;
  readonly resourcesPath: string;
  readonly isPackaged: boolean;
  readonly fetch: typeof fetch;
  readonly env?: NodeJS.ProcessEnv;
}

export interface DesktopOptionalPacksHost {
  readonly manager: OptionalPackManager;
}

function detectBundledPackDirs(
  resourcesPath: string,
  isPackaged: boolean,
): Partial<Record<OptionalPackId, string>> {
  if (!isPackaged) return {};
  const bundled: Partial<Record<OptionalPackId, string>> = {};
  const cuaPath = path.join(resourcesPath, "cli", "computer-tools", "cua");
  if (existsSync(cuaPath)) {
    bundled["computer-use"] = path.join(resourcesPath, "cli", "computer-tools");
  }
  const pwshPath = path.join(resourcesPath, "runtime", "pwsh", "pwsh.exe");
  const gitBashPath = path.join(
    resourcesPath,
    "runtime",
    "git-bash",
    "bin",
    "bash.exe",
  );
  if (existsSync(pwshPath) || existsSync(gitBashPath)) {
    bundled["windows-shell"] = path.join(resourcesPath, "runtime");
  }
  return bundled;
}

/**
 * Instantiates the Desktop main-process `OptionalPackManager` wired to the
 * observed download transport and local `~/.lingerx/installer/install-audit.json`.
 */
export function createDesktopOptionalPackManager(
  options: DesktopOptionalPackHostOptions,
): OptionalPackManager {
  const managerOptions: OptionalPackManagerOptions = {
    homeDir: options.homeDir,
    bundledDirs: detectBundledPackDirs(
      options.resourcesPath,
      options.isPackaged,
    ),
    fetch: observeDesktop(options.fetch, "download"),
    env: options.env ?? process.env,
  };
  return new OptionalPackManager(managerOptions);
}

export function createDesktopOptionalPacks(
  isPackaged: boolean,
  outboundFetch: typeof fetch,
  homeDir = os.homedir(),
  resourcesPath = process.resourcesPath ?? "",
): DesktopOptionalPacksHost {
  const manager = createDesktopOptionalPackManager({
    homeDir,
    resourcesPath,
    isPackaged,
    fetch: outboundFetch,
  });
  return { manager };
}
