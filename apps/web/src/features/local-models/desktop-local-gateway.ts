import { desktopPlatform } from "@/app/desktop-shell";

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

export interface DesktopLocalGatewayDisclosure {
  readonly id: MagpieInstallDisclosureId;
  readonly title: string;
  readonly summary: string;
}

export interface DesktopLocalGatewayInstallSpec {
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
  readonly disclosures: readonly DesktopLocalGatewayDisclosure[];
}

export interface DesktopLocalGatewayInstallRequest {
  readonly method: "homebrew_cask" | "open_releases";
  readonly sponsorConfirmed: boolean;
  readonly acknowledgedDisclosures: readonly string[];
}

export interface DesktopLocalGatewayInstallResult {
  readonly ok: boolean;
  readonly method: "homebrew_cask" | "open_releases";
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

export interface DesktopLocalGatewayApi {
  getInstallSpec(): Promise<DesktopLocalGatewayInstallSpec>;
  installMagpie(
    request: DesktopLocalGatewayInstallRequest,
  ): Promise<DesktopLocalGatewayInstallResult>;
}

/**
 * Returns the hardcoded, shell-pipe-free Magpie install specification used when
 * running in a browser or before the Desktop preload bridge responds.
 */
export function getDefaultMagpieInstallSpec(): DesktopLocalGatewayInstallSpec {
  return {
    disclosures: [
      {
        id: "posthog_telemetry",
        summary:
          "Magpie enables anonymous PostHog usage telemetry by default; you can disable it in Magpie settings.",
        title: "Default anonymous telemetry",
      },
      {
        id: "macos_keychain_discovery",
        summary:
          "Magpie may request macOS Keychain access to detect existing local CLI subscription credentials.",
        title: "macOS Keychain subscription discovery",
      },
      {
        id: "auto_update",
        summary:
          "Magpie includes automatic update checks and downloads for new releases.",
        title: "Automatic application updates",
      },
    ],
    homebrewCask: MAGPIE_HOMEBREW_CASK,
    homebrewCommand: MAGPIE_HOMEBREW_COMMAND,
    releasesUrl: MAGPIE_RELEASES_URL,
    shellPipeAllowed: false,
    sponsorConfirmationRequired: true,
  };
}

/** Verifies that an external download URL strictly matches the official Magpie Releases page. */
export function isAllowedMagpieReleasesUrl(
  url: string | null | undefined,
): url is typeof MAGPIE_RELEASES_URL {
  return url === MAGPIE_RELEASES_URL;
}

/** Verifies that a displayed Homebrew argv strictly matches the fixed Magpie cask command. */
export function isAllowedMagpieHomebrewCommand(
  command: readonly string[] | null | undefined,
): command is typeof MAGPIE_HOMEBREW_COMMAND {
  return (
    Array.isArray(command) &&
    command.length === MAGPIE_HOMEBREW_COMMAND.length &&
    command.every((arg, index) => arg === MAGPIE_HOMEBREW_COMMAND[index])
  );
}

/**
 * Typed bridge to `window.lingerDesktop.localGateway`.
 *
 * Security guard: only returns the local Desktop install bridge when the
 * Settings page is viewing *this* local Desktop Computer (`isLocalDesktop`), so
 * inspecting a remote owned Computer never triggers local Homebrew installation
 * on the viewer's machine.
 */
export function getDesktopLocalGatewayApi({
  isLocalDesktop,
}: {
  readonly isLocalDesktop: boolean;
}): DesktopLocalGatewayApi | undefined {
  if (!isLocalDesktop || typeof window === "undefined") {
    return undefined;
  }
  const candidate = (
    window as { lingerDesktop?: { localGateway?: DesktopLocalGatewayApi } }
  ).lingerDesktop?.localGateway;
  if (
    typeof candidate?.getInstallSpec === "function" &&
    typeof candidate?.installMagpie === "function"
  ) {
    return candidate;
  }
  return undefined;
}

/** True only when viewing this local macOS Desktop Computer with the install gate preload exposed. */
export function canUseDesktopHomebrewInstall({
  isLocalDesktop,
}: {
  readonly isLocalDesktop: boolean;
}): boolean {
  return (
    isLocalDesktop &&
    desktopPlatform() === "darwin" &&
    getDesktopLocalGatewayApi({ isLocalDesktop }) !== undefined
  );
}
