import type { AboutPanelOptionsOptions } from "electron";

/**
 * Upstream Linger copyright and license metadata for LingerX Desktop native
 * About panels and allowlisted external links (Modified Apache License 2.0
 * Section 1(b)).
 */
export const UPSTREAM_LINGER_COPYRIGHT =
  "\u00a9 2026 SIMPLEX AI TECHNOLOGIES PTE. LTD.";
export const UPSTREAM_LINGER_ATTRIBUTION_COPYRIGHT =
  "Based on Linger \u00b7 \u00a9 2026 SIMPLEX AI TECHNOLOGIES PTE. LTD.";
export const UPSTREAM_LINGER_CREDITS =
  "LingerX is built on open-source Linger (https://github.com/simplexai-labs/linger) under the Modified Apache License 2.0.";
export const UPSTREAM_LINGER_REPO_URL =
  "https://github.com/simplexai-labs/linger";
export const UPSTREAM_LINGER_LICENSE_URL =
  "https://github.com/oldwinter/linger/blob/main/LICENSE";
export const UPSTREAM_LINGER_NOTICE_URL =
  "https://github.com/oldwinter/linger/blob/main/NOTICE";

export function buildDesktopAboutPanelOptions(
  version: string,
): AboutPanelOptionsOptions {
  return {
    applicationName: "LingerX",
    applicationVersion: version,
    copyright: UPSTREAM_LINGER_ATTRIBUTION_COPYRIGHT,
    credits: UPSTREAM_LINGER_CREDITS,
    website: "https://github.com/oldwinter/linger",
  };
}
