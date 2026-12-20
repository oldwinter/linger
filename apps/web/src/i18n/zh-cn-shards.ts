import type { Catalog, MessageSource } from "./messages";

export const ZH_CN_BASE_LABEL = "apps/web/src/i18n/locales/zh-CN.json";
export const ZH_CN_SHARD_SUFFIX = ".zh-CN.json";

export interface ZhCnShardModuleExport {
  readonly default: Catalog;
}

export type ZhCnShardModule = Catalog | ZhCnShardModuleExport;

export type ZhCnShardLoader = () => Promise<ZhCnShardModule>;

export interface NamedZhCnShard {
  readonly path: string;
  readonly catalog: Catalog;
}

export function compareShardPaths(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function isDefaultCatalogModule(
  mod: ZhCnShardModule,
): mod is ZhCnShardModuleExport {
  return "default" in mod && mod.default !== undefined;
}

export function unwrapZhCnCatalogModule(mod: ZhCnShardModule): Catalog {
  return isDefaultCatalogModule(mod) ? mod.default : mod;
}

/**
 * Merges fork-only zh-CN locale shards onto the base catalog in deterministic
 * ASCII path order without mutating `base`. Fails fast if any shard redefines a
 * top-level namespace from `base` or an earlier shard.
 */
export function mergeZhCnCatalogShards(
  base: Catalog,
  shards: readonly NamedZhCnShard[],
  baseLabel: string = ZH_CN_BASE_LABEL,
): Catalog {
  if (shards.length === 0) {
    return base;
  }

  const sortedShards = [...shards].sort((a, b) =>
    compareShardPaths(a.path, b.path),
  );
  const merged: Record<string, Readonly<Record<string, MessageSource>>> = {
    ...base,
  };
  const owners = new Map<string, string>();
  for (const namespace of Object.keys(base)) {
    owners.set(namespace, baseLabel);
  }

  for (const shard of sortedShards) {
    for (const [namespace, messages] of Object.entries(shard.catalog)) {
      const existingOwner = owners.get(namespace);
      if (existingOwner !== undefined) {
        throw new Error(
          `Duplicate zh-CN i18n top-level namespace "${namespace}" in "${shard.path}" (already defined in "${existingOwner}").`,
        );
      }
      owners.set(namespace, shard.path);
      merged[namespace] = messages;
    }
  }

  return merged;
}

export async function loadZhCnCatalogWithShards(
  loadBase: () => Promise<ZhCnShardModule>,
  shardLoaders: Readonly<Record<string, ZhCnShardLoader>>,
  baseLabel: string = ZH_CN_BASE_LABEL,
): Promise<Catalog> {
  const sortedEntries = Object.entries(shardLoaders).sort(([a], [b]) =>
    compareShardPaths(a, b),
  );
  if (sortedEntries.length === 0) {
    return unwrapZhCnCatalogModule(await loadBase());
  }

  const [baseModule, ...shardModules] = await Promise.all([
    loadBase(),
    ...sortedEntries.map(([, load]) => load()),
  ]);

  const shards: NamedZhCnShard[] = sortedEntries.map(([shardPath], index) => ({
    path: shardPath,
    catalog: unwrapZhCnCatalogModule(shardModules[index]!),
  }));

  return mergeZhCnCatalogShards(
    unwrapZhCnCatalogModule(baseModule),
    shards,
    baseLabel,
  );
}
