import path from "node:path";

import {
  CUA_MACOS_CODESIGN_REQUIREMENT,
  CUA_MACOS_TEAM_ID,
  OPTIONAL_PACK_CATALOG,
  OPTIONAL_PACK_IDS,
  PACKAGE_PROFILES,
  type OptionalPackCatalogEntry,
} from "../../../scripts/optional-packs-catalog.mjs";
import type {
  OptionalPackId,
  PackageProfile,
} from "../../shared/optional-packs-api.js";

export {
  CUA_MACOS_CODESIGN_REQUIREMENT,
  CUA_MACOS_TEAM_ID,
  OPTIONAL_PACK_IDS,
  PACKAGE_PROFILES,
};

export type OptionalPackDefinition = OptionalPackCatalogEntry;

export const OPTIONAL_PACK_DEFINITIONS: Readonly<
  Record<OptionalPackId, OptionalPackDefinition>
> = OPTIONAL_PACK_CATALOG;

export function parsePackageProfile(
  raw: string | undefined,
  fallback: PackageProfile = "slim",
): PackageProfile {
  const normalized = raw?.trim().toLowerCase() ?? "";
  if (!normalized) return fallback;
  if (normalized === "slim") return "slim";
  if (normalized === "offline-full" || normalized === "offline_full") {
    return "offline-full";
  }
  throw new Error(
    `Invalid LINGER_PACKAGE_PROFILE "${raw}": expected "slim" or "offline-full".`,
  );
}

export function resolvePackageProfile(
  env: NodeJS.ProcessEnv = process.env,
  fallback: PackageProfile = "slim",
): PackageProfile {
  return parsePackageProfile(env.LINGER_PACKAGE_PROFILE, fallback);
}

export function resolveOptionalPacksRoot(
  defaultRoot: string,
  env: NodeJS.ProcessEnv = process.env,
): string {
  const override = env.LINGER_OPTIONAL_PACKS_DIR?.trim();
  return override ? path.resolve(override) : path.resolve(defaultRoot);
}

export function isOptionalPackId(value: string): value is OptionalPackId {
  return (OPTIONAL_PACK_IDS as readonly string[]).includes(value);
}

export function isPackSupportedOnTarget(
  packId: OptionalPackId,
  target: string,
): boolean {
  return OPTIONAL_PACK_DEFINITIONS[packId].platforms.includes(target);
}
