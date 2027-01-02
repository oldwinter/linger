import { isRecord } from "@linger/service-kit";
import type {
  CatalogPlugin,
  Marketplace,
  MarketplaceState,
  PackageReceipt,
  PackageReview,
} from "@linger/service-kit/plugin-marketplace";

import {
  isPluginCapability,
  normalizeStringList,
} from "@/features/local-computer/local-plugin";

function text(value: unknown): string {
  return typeof value === "string" ? value : "";
}

function records<T>(values: T[]): T[] {
  return Array.isArray(values) ? values.filter(isRecord) : [];
}

function review(value: PackageReview): PackageReview {
  return {
    capabilities: normalizeStringList(value.capabilities).filter(
      isPluginCapability,
    ),
    requirements: normalizeStringList(value.requirements),
    npm_packages: normalizeStringList(value.npm_packages),
    connector_urls: normalizeStringList(value.connector_urls),
    runs_local_code: value.runs_local_code === true,
  };
}

export function normalizeReceipt(receipt: PackageReceipt): PackageReceipt {
  return {
    id: text(receipt.id),
    repo: text(receipt.repo),
    version: text(receipt.version),
    sha256: text(receipt.sha256),
    review: receipt.review ? review(receipt.review) : undefined,
  };
}

function catalogPlugin(plugin: CatalogPlugin): CatalogPlugin {
  const id = text(plugin.id);
  return {
    ...plugin,
    ...review(plugin),
    id,
    name: text(plugin.name) || id,
    description: text(plugin.description),
    version: text(plugin.version),
    sha256: text(plugin.sha256),
    asset: text(plugin.asset),
    icon_sha256: text(plugin.icon_sha256),
    platforms: normalizeStringList(plugin.platforms),
  };
}

function normalizeSource({
  repo,
  catalog,
  icons,
  failed,
}: Marketplace): Marketplace {
  const source = { repo, icons, failed: failed === true };
  if (!isRecord(catalog)) return source;
  return {
    ...source,
    catalog: {
      name: text(catalog.name) || repo,
      release: text(catalog.release),
      plugins: records(catalog.plugins)
        .map(catalogPlugin)
        .filter((plugin) => plugin.id),
      withdrawn: records(catalog.withdrawn).map((entry) => ({
        id: text(entry.id),
        reason: text(entry.reason),
        versions: normalizeStringList(entry.versions),
      })),
    },
  };
}

export function normalizeMarketplaceState(
  state: MarketplaceState,
): MarketplaceState {
  return {
    platform: text(state?.platform),
    installed: records(state?.installed)
      .map(normalizeReceipt)
      .filter((item) => item.id),
    sources: records(state?.sources)
      .filter(({ repo }) => typeof repo === "string" && repo.trim())
      .map(normalizeSource),
  };
}
