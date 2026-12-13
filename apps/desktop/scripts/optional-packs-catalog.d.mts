export type PackageProfileValue = "slim" | "offline-full";
export type OptionalPackIdValue = "voice" | "computer-use" | "windows-shell";

export interface OptionalPackCatalogEntry {
  readonly id: OptionalPackIdValue;
  readonly label: string;
  readonly description: string;
  readonly mode: "expert";
  readonly required: false;
  readonly defaultSelected: false;
  readonly extractTo: string;
  readonly platforms: readonly string[];
  readonly macosCodesignBinaries?: readonly string[];
  readonly codesignTeamId?: string;
}

export const PACKAGE_PROFILES: readonly ["slim", "offline-full"];
export const OPTIONAL_PACK_IDS: readonly [
  "voice",
  "computer-use",
  "windows-shell",
];
export const CUA_MACOS_TEAM_ID: string;
export const CUA_MACOS_CODESIGN_REQUIREMENT: string;
export const OPTIONAL_PACK_CATALOG: Readonly<
  Record<OptionalPackIdValue, OptionalPackCatalogEntry>
>;
