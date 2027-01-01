import type { Language, Translate } from "@/i18n/language";

import { localModelsMessages as m } from "./local-models.messages";
import type { ByokDetectedBackend, ByokModel } from "./model-source-queries";

export function backendDisplayLabel(
  backend: ByokDetectedBackend | undefined,
  t: Translate,
): string | null {
  switch (backend) {
    case "ollama":
      return t(m.byokBackendOllama);
    case "lmstudio":
      return t(m.byokBackendLmStudio);
    case "llamacpp":
      return t(m.byokBackendLlamaCpp);
    default:
      return null;
  }
}

export function hasNativeMetadata(
  model: ByokModel | undefined,
): model is ByokModel {
  if (
    !model ||
    typeof model !== "object" ||
    typeof model.id !== "string" ||
    !model.id.trim()
  ) {
    return false;
  }
  return Boolean(
    model.detected_backend ||
    model.state ||
    model.vram_bytes ||
    model.size_bytes ||
    (typeof model.quantization === "string" && model.quantization) ||
    (typeof model.architecture === "string" && model.architecture) ||
    (typeof model.parameter_size === "string" && model.parameter_size) ||
    (typeof model.publisher === "string" && model.publisher) ||
    model.loaded_context_window ||
    model.max_context_window ||
    (Array.isArray(model.capabilities) &&
      model.capabilities.some((c) => typeof c === "string" && c.trim())) ||
    (typeof model.expires_at === "string" && model.expires_at) ||
    (typeof model.build_info === "string" && model.build_info),
  );
}

export function formatExpiryCompact(raw: string, language: Language): string {
  const date = new Date(raw);
  if (Number.isNaN(date.getTime())) return raw;
  const diffSec = Math.round((date.getTime() - Date.now()) / 1000);
  if (diffSec > 0 && diffSec < 3600) {
    const mins = Math.floor(diffSec / 60);
    const secs = diffSec % 60;
    return mins > 0 ? `${mins}m ${secs}s` : `${secs}s`;
  }
  return new Intl.DateTimeFormat(language === "zh-CN" ? "zh-CN" : "en-US", {
    hour: "2-digit",
    minute: "2-digit",
  }).format(date);
}
