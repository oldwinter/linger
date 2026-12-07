import { execFile } from "node:child_process";

import { redactDiagnostics } from "./diagnostics-redaction.js";
import { sanitizeXdgEnv } from "./open-url.js";

export const MAGPIE_HOMEBREW_CASK = "homebrew/cask/magpie" as const;
export const MAGPIE_HOMEBREW_COMMAND = [
  "brew",
  "install",
  "--cask",
  MAGPIE_HOMEBREW_CASK,
] as const;
export const MAGPIE_RELEASES_URL =
  "https://github.com/yetone/magpie-releases" as const;

export const REQUIRED_MAGPIE_DISCLOSURE_IDS = [
  "posthog_telemetry",
  "macos_keychain_discovery",
  "auto_update",
] as const;

export type MagpieInstallDisclosureId =
  (typeof REQUIRED_MAGPIE_DISCLOSURE_IDS)[number];

export interface MagpieInstallDisclosure {
  readonly id: MagpieInstallDisclosureId;
  readonly title: string;
  readonly summary: string;
}

export interface MagpieInstallSpec {
  readonly sponsorConfirmationRequired: true;
  readonly homebrewCask: typeof MAGPIE_HOMEBREW_CASK;
  readonly homebrewCommand: readonly [
    "brew",
    "install",
    "--cask",
    "homebrew/cask/magpie",
  ];
  readonly releasesUrl: typeof MAGPIE_RELEASES_URL;
  readonly shellPipeAllowed: false;
  readonly disclosures: readonly MagpieInstallDisclosure[];
}

export type MagpieInstallMethod = "homebrew_cask" | "open_releases";

export interface MagpieInstallRequest {
  readonly method: MagpieInstallMethod;
  readonly sponsorConfirmed: boolean;
  readonly acknowledgedDisclosures: readonly string[];
}

export interface MagpieInstallResult {
  readonly ok: boolean;
  readonly method: MagpieInstallMethod;
  readonly status:
    | "installed"
    | "opened_releases"
    | "cancelled"
    | "rejected"
    | "unsupported_platform"
    | "failed";
  readonly code?: string;
  readonly message: string;
  readonly releasesUrl: typeof MAGPIE_RELEASES_URL;
}

export interface MagpieInstallDeps {
  readonly platform?: NodeJS.Platform;
  readonly confirmWithSponsor?: (spec: MagpieInstallSpec) => Promise<boolean>;
  readonly runBrewInstall?: (
    command: "brew",
    args: readonly ["install", "--cask", "homebrew/cask/magpie"],
  ) => Promise<{ exitCode: number; output: string }>;
  readonly openReleasesUrl?: (url: typeof MAGPIE_RELEASES_URL) => Promise<void>;
}

const DEFAULT_BREW_INSTALL_TIMEOUT_MS = 180_000;
const MAX_INSTALL_OUTPUT_CHARS = 512;

const BREW_STRIPPED_ENV_KEYS = new Set([
  "HOMEBREW_CASK_OPTS",
  "HOMEBREW_API_DOMAIN",
]);

let brewInstallInFlight = false;

// Strips Electron/LingerX secrets, dynamic loader hooks, and Homebrew override
// variables that could redirect cask arguments or package feeds before spawning
// `brew`.
export function sanitizeBrewInstallEnv(
  sourceEnv: NodeJS.ProcessEnv = process.env,
): NodeJS.ProcessEnv {
  const clean = sanitizeXdgEnv(sourceEnv);
  for (const key of Object.keys(clean)) {
    if (BREW_STRIPPED_ENV_KEYS.has(key.toUpperCase())) {
      delete clean[key];
    }
  }
  return clean;
}

export function getMagpieInstallSpec(): MagpieInstallSpec {
  return {
    sponsorConfirmationRequired: true,
    homebrewCask: MAGPIE_HOMEBREW_CASK,
    homebrewCommand: MAGPIE_HOMEBREW_COMMAND,
    releasesUrl: MAGPIE_RELEASES_URL,
    shellPipeAllowed: false,
    disclosures: [
      {
        id: "posthog_telemetry",
        title: "Default anonymous telemetry",
        summary:
          "Magpie enables anonymous PostHog usage telemetry by default; you can disable it in Magpie settings.",
      },
      {
        id: "macos_keychain_discovery",
        title: "macOS Keychain subscription discovery",
        summary:
          "Magpie may request macOS Keychain access to detect existing local CLI subscription credentials.",
      },
      {
        id: "auto_update",
        title: "Automatic application updates",
        summary:
          "Magpie includes automatic update checks and downloads for new releases.",
      },
    ],
  };
}

export function validateMagpieInstallRequest(
  raw: unknown,
):
  | { readonly ok: true; readonly request: MagpieInstallRequest }
  | { readonly ok: false; readonly code: string; readonly message: string } {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return {
      ok: false,
      code: "INSTALL_INVALID_REQUEST",
      message: "Install request must be an object.",
    };
  }
  const obj = raw as Record<string, unknown>;
  const method = obj.method;
  if (method !== "homebrew_cask" && method !== "open_releases") {
    return {
      ok: false,
      code: "INSTALL_METHOD_FORBIDDEN",
      message:
        "Only hardcoded Homebrew cask installation or opening official Magpie releases is permitted.",
    };
  }
  if (obj.sponsorConfirmed !== true) {
    return {
      ok: false,
      code: "SPONSOR_CONFIRMATION_REQUIRED",
      message:
        "Explicit local Sponsor confirmation is required before installing Magpie.",
    };
  }
  if (!Array.isArray(obj.acknowledgedDisclosures)) {
    return {
      ok: false,
      code: "DISCLOSURES_REQUIRED",
      message:
        "All privacy, Keychain, and auto-update disclosures must be acknowledged.",
    };
  }
  const acked = new Set<string>();
  for (const item of obj.acknowledgedDisclosures) {
    if (typeof item === "string") {
      acked.add(item.trim());
    }
  }
  const missing = REQUIRED_MAGPIE_DISCLOSURE_IDS.filter((id) => !acked.has(id));
  if (missing.length > 0) {
    return {
      ok: false,
      code: "DISCLOSURES_INCOMPLETE",
      message: `Missing required pre-install disclosure acknowledgements: ${missing.join(", ")}.`,
    };
  }
  return {
    ok: true,
    request: {
      method,
      sponsorConfirmed: true,
      acknowledgedDisclosures: [...REQUIRED_MAGPIE_DISCLOSURE_IDS],
    },
  };
}

function defaultRunBrewInstall(
  command: "brew",
  args: readonly ["install", "--cask", "homebrew/cask/magpie"],
): Promise<{ exitCode: number; output: string }> {
  return new Promise((resolve) => {
    execFile(
      command,
      [...args],
      {
        shell: false,
        windowsHide: true,
        timeout: DEFAULT_BREW_INSTALL_TIMEOUT_MS,
        maxBuffer: 2 * 1024 * 1024,
        env: sanitizeBrewInstallEnv(process.env),
      },
      (error, stdout, stderr) => {
        const combined = `${stdout ?? ""}\n${stderr ?? ""}`.trim();
        if (!error) {
          resolve({ exitCode: 0, output: combined });
          return;
        }
        const numericCode =
          typeof error.code === "number" && Number.isInteger(error.code)
            ? error.code
            : 1;
        resolve({
          exitCode: numericCode,
          output: combined || error.message || "Homebrew installation failed.",
        });
      },
    );
  });
}

function sanitizeInstallSummary(raw: string): string {
  const redacted = redactDiagnostics(raw).replace(/\s+/g, " ").trim();
  if (redacted.length <= MAX_INSTALL_OUTPUT_CHARS) {
    return redacted;
  }
  return `${redacted.slice(0, MAX_INSTALL_OUTPUT_CHARS)}...`;
}

// Executes a strictly hardcoded, shell-free Magpie install action only after
// both payload validation (all 3 disclosures + sponsorConfirmed=true) and a
// native main-process Sponsor confirmation prompt succeed. Never runs curl|sh.
export async function executeMagpieInstall(
  rawRequest: unknown,
  deps: MagpieInstallDeps = {},
): Promise<MagpieInstallResult> {
  const validated = validateMagpieInstallRequest(rawRequest);
  if (!validated.ok) {
    return {
      ok: false,
      method: "homebrew_cask",
      status: "rejected",
      code: validated.code,
      message: validated.message,
      releasesUrl: MAGPIE_RELEASES_URL,
    };
  }
  const { request } = validated;
  const spec = getMagpieInstallSpec();

  if (request.method === "open_releases") {
    if (!deps.openReleasesUrl) {
      return {
        ok: false,
        method: request.method,
        status: "failed",
        code: "RELEASES_OPENER_UNAVAILABLE",
        message: "External browser opener is unavailable.",
        releasesUrl: MAGPIE_RELEASES_URL,
      };
    }
    await deps.openReleasesUrl(MAGPIE_RELEASES_URL);
    return {
      ok: true,
      method: request.method,
      status: "opened_releases",
      message: "Opened official Magpie releases page.",
      releasesUrl: MAGPIE_RELEASES_URL,
    };
  }

  const platform = deps.platform ?? process.platform;
  if (platform !== "darwin") {
    return {
      ok: false,
      method: request.method,
      status: "unsupported_platform",
      code: "HOMEBREW_DARWIN_ONLY",
      message:
        "Homebrew cask installation is supported on macOS only; download from the official Magpie releases page instead.",
      releasesUrl: MAGPIE_RELEASES_URL,
    };
  }

  if (!deps.confirmWithSponsor) {
    return {
      ok: false,
      method: request.method,
      status: "rejected",
      code: "NATIVE_SPONSOR_DIALOG_REQUIRED",
      message:
        "Native Sponsor confirmation dialog is required before running Homebrew install.",
      releasesUrl: MAGPIE_RELEASES_URL,
    };
  }
  if (brewInstallInFlight) {
    return {
      ok: false,
      method: request.method,
      status: "rejected",
      code: "INSTALL_ALREADY_IN_PROGRESS",
      message: "A Magpie installation is already in progress.",
      releasesUrl: MAGPIE_RELEASES_URL,
    };
  }
  brewInstallInFlight = true;
  try {
    const approved = await deps.confirmWithSponsor(spec);
    if (!approved) {
      return {
        ok: false,
        method: request.method,
        status: "cancelled",
        code: "SPONSOR_CANCELLED",
        message: "Magpie installation was cancelled by the Sponsor.",
        releasesUrl: MAGPIE_RELEASES_URL,
      };
    }

    const runner = deps.runBrewInstall ?? defaultRunBrewInstall;
    const outcome = await runner("brew", [
      "install",
      "--cask",
      MAGPIE_HOMEBREW_CASK,
    ]);
    if (outcome.exitCode !== 0) {
      return {
        ok: false,
        method: request.method,
        status: "failed",
        code: "HOMEBREW_INSTALL_FAILED",
        message:
          sanitizeInstallSummary(outcome.output) ||
          "Homebrew failed to install Magpie.",
        releasesUrl: MAGPIE_RELEASES_URL,
      };
    }
    return {
      ok: true,
      method: request.method,
      status: "installed",
      message: "Magpie was installed via Homebrew cask.",
      releasesUrl: MAGPIE_RELEASES_URL,
    };
  } finally {
    brewInstallInFlight = false;
  }
}
