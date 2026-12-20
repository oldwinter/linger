import type { Catalog, MessageSource, PluralForms } from "./messages";

export const ZH_CN_BASE_LABEL = "apps/web/src/i18n/locales/zh-CN.json";
export const ZH_CN_SHARD_SUFFIX = ".zh-CN.json";

const RESERVED_OBJECT_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const PLURAL_FORM_KEYS = new Set([
  "zero",
  "one",
  "two",
  "few",
  "many",
  "other",
]);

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

/**
 * Matches Vite `import.meta.glob("./locales/lingerx/*.zh-CN.json")` filename
 * discovery (`dot: false` default): rejects dotfiles like `.zh-CN.json` and
 * `.hidden.zh-CN.json`.
 */
export function isZhCnShardFilename(name: string): boolean {
  return (
    !name.startsWith(".") &&
    name.endsWith(ZH_CN_SHARD_SUFFIX) &&
    name.length > ZH_CN_SHARD_SUFFIX.length
  );
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return false;
  }
  const proto: unknown = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function isNamespaceCatalogShape(value: unknown): boolean {
  if (!isPlainObject(value)) {
    return false;
  }
  const entries = Object.entries(value);
  if (entries.length === 0) {
    return true;
  }
  return entries.every(([, entryValue]) => isPlainObject(entryValue));
}

function assertSafeKey(key: string, location: string): void {
  if (RESERVED_OBJECT_KEYS.has(key)) {
    throw new Error(
      `Reserved key "${key}" is not allowed in zh-CN i18n catalog (${location}).`,
    );
  }
}

function validatePluralForms(
  rawEntry: Record<string, unknown>,
  filePath: string,
  namespace: string,
  messageKey: string,
): PluralForms {
  const pluralMap = Object.create(null) as Record<string, string>;
  for (const [formKey, formValue] of Object.entries(rawEntry)) {
    assertSafeKey(
      formKey,
      `${filePath} plural form "${namespace}.${messageKey}.${formKey}"`,
    );
    if (!PLURAL_FORM_KEYS.has(formKey) || typeof formValue !== "string") {
      throw new Error(
        `Invalid zh-CN i18n message entry "${namespace}.${messageKey}" in "${filePath}": expected a string or PluralForms object.`,
      );
    }
    pluralMap[formKey] = formValue;
  }
  const other = pluralMap.other;
  if (typeof other !== "string") {
    throw new Error(
      `Invalid zh-CN i18n message entry "${namespace}.${messageKey}" in "${filePath}": plural object must define string "other".`,
    );
  }
  const result = Object.create(null) as {
    zero?: string;
    one?: string;
    two?: string;
    few?: string;
    many?: string;
    other: string;
  };
  result.other = other;
  if (pluralMap.zero !== undefined) result.zero = pluralMap.zero;
  if (pluralMap.one !== undefined) result.one = pluralMap.one;
  if (pluralMap.two !== undefined) result.two = pluralMap.two;
  if (pluralMap.few !== undefined) result.few = pluralMap.few;
  if (pluralMap.many !== undefined) result.many = pluralMap.many;
  return result;
}

function validateAndCloneNamespace(
  rawNamespace: unknown,
  filePath: string,
  namespace: string,
): Readonly<Record<string, MessageSource>> {
  if (!isPlainObject(rawNamespace)) {
    throw new Error(
      `Invalid zh-CN i18n namespace "${namespace}" in "${filePath}": expected a plain object.`,
    );
  }
  const safeNamespace = Object.create(null) as Record<string, MessageSource>;
  for (const [messageKey, rawEntry] of Object.entries(rawNamespace)) {
    assertSafeKey(messageKey, `${filePath} key "${namespace}.${messageKey}"`);
    if (typeof rawEntry === "string") {
      safeNamespace[messageKey] = rawEntry;
    } else if (isPlainObject(rawEntry)) {
      safeNamespace[messageKey] = validatePluralForms(
        rawEntry,
        filePath,
        namespace,
        messageKey,
      );
    } else {
      throw new Error(
        `Invalid zh-CN i18n message entry "${namespace}.${messageKey}" in "${filePath}": expected a string or PluralForms object.`,
      );
    }
  }
  return safeNamespace;
}

function copyValidatedCatalogInto(
  target: Record<string, Readonly<Record<string, MessageSource>>>,
  owners: Map<string, string>,
  rawCatalog: unknown,
  filePath: string,
): void {
  if (!isPlainObject(rawCatalog)) {
    throw new Error(
      `Invalid zh-CN i18n catalog root in "${filePath}": expected a plain object.`,
    );
  }
  for (const [namespace, rawMessages] of Object.entries(rawCatalog)) {
    assertSafeKey(namespace, `${filePath} namespace "${namespace}"`);
    const existingOwner = owners.get(namespace);
    if (existingOwner !== undefined) {
      throw new Error(
        `Duplicate zh-CN i18n top-level namespace "${namespace}" in "${filePath}" (already defined in "${existingOwner}").`,
      );
    }
    const safeNamespace = validateAndCloneNamespace(
      rawMessages,
      filePath,
      namespace,
    );
    owners.set(namespace, filePath);
    target[namespace] = safeNamespace;
  }
}

/**
 * Unwraps ESM/Vite/Vitest module wrappers without misidentifying a direct
 * catalog that contains a top-level `"default"` namespace.
 */
export function unwrapZhCnCatalogModule(mod: ZhCnShardModule): Catalog {
  const raw: unknown = mod;
  if (typeof raw !== "object" || raw === null) {
    return mod as Catalog;
  }
  const record = raw as Record<PropertyKey, unknown>;
  if (!Object.prototype.hasOwnProperty.call(record, "default")) {
    return mod as Catalog;
  }

  // Native ESM / Vite / Vitest module namespace object.
  if (record[Symbol.toStringTag] === "Module") {
    return record.default as Catalog;
  }

  const ownKeys = Object.keys(record);

  // Transpiled CJS/ESM interop wrapper (`{ __esModule: true, default }`).
  if (
    record.__esModule === true &&
    ownKeys.every((key) => key === "default" || key === "__esModule")
  ) {
    return record.default as Catalog;
  }

  // Plain `{ default: catalog }` wrapper whose only own key is `"default"` and
  // whose value is namespace-shaped rather than a single namespace of strings.
  if (
    ownKeys.length === 1 &&
    ownKeys[0] === "default" &&
    isNamespaceCatalogShape(record.default)
  ) {
    return record.default as Catalog;
  }

  return mod as Catalog;
}

/**
 * Merges fork-only zh-CN locale shards onto the base catalog in deterministic
 * ASCII path order into a null-prototype object without mutating `base`. Fails
 * fast on duplicate top-level namespaces, reserved prototype keys, or invalid
 * catalog entry shapes.
 */
export function mergeZhCnCatalogShards(
  base: Catalog,
  shards: readonly NamedZhCnShard[],
  baseLabel: string = ZH_CN_BASE_LABEL,
): Catalog {
  const merged = Object.create(null) as Record<
    string,
    Readonly<Record<string, MessageSource>>
  >;
  const owners = new Map<string, string>();

  copyValidatedCatalogInto(merged, owners, base, baseLabel);

  const sortedShards = [...shards].sort((a, b) =>
    compareShardPaths(a.path, b.path),
  );
  for (const shard of sortedShards) {
    copyValidatedCatalogInto(merged, owners, shard.catalog, shard.path);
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
    return mergeZhCnCatalogShards(
      unwrapZhCnCatalogModule(await loadBase()),
      [],
      baseLabel,
    );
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

/**
 * Dynamically loads base `zh-CN.json` and any fork-only shards under
 * `./locales/lingerx/*.zh-CN.json`. Keeps `import.meta.glob` strictly non-eager
 * inside this lazy chunk so neither the shard manifest nor shard payloads enter
 * the English initial bundle or Room Chat static JavaScript closure.
 */
export function loadZhCnCatalog(): Promise<Catalog> {
  const shardLoaders = import.meta.glob<ZhCnShardModule>(
    "./locales/lingerx/*.zh-CN.json",
  );
  return loadZhCnCatalogWithShards(
    () => import("./locales/zh-CN.json"),
    shardLoaders,
  );
}
