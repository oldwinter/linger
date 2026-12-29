export type ModelsHubTab = "models" | "routing" | "gateway";

const KNOWN_MODELS_TAB_PARAMS: ReadonlySet<string> = new Set([
  "models",
  "routing",
  "gateway",
  // Legacy & inner `LocalModelsPage` `?tab=` values that stay on the `models` hub tab.
  "local",
  "self_hosted",
  "subscription",
  "byok",
]);

export function parseModelsHubTab(raw: string | null): ModelsHubTab {
  if (raw === "routing" || raw === "gateway") {
    return raw;
  }
  return "models";
}

export function isKnownModelsTabParam(raw: string | null): boolean {
  return raw === null || KNOWN_MODELS_TAB_PARAMS.has(raw);
}
