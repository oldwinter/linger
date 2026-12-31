import type { components } from "@linger/wire-contracts/teamhub-public/types";

import { TeamHubError } from "@/features/teamhub/teamhub-error";
import type { Translate } from "@/i18n/language";

import { localModelsMessages } from "../local-models.messages";
import { localModelsCustomHubMessages as m } from "./custom-hub.messages";

type Schemas = components["schemas"];
type LocalCustomModelCategory = Schemas["LocalCustomModelCategory"];
type LocalCustomModelProbeResponse = Schemas["LocalCustomModelProbeResponse"];
type LocalCustomModelView = Schemas["LocalCustomModelView"];

export const CATEGORIES: readonly LocalCustomModelCategory[] = [
  "llm",
  "vlm",
  "embedding",
  "reranker",
  "asr",
  "tts",
  "ocr",
  "image",
  "video",
  "other",
];

export function categoryLabel(
  category: LocalCustomModelCategory,
  t: Translate,
): string {
  switch (category) {
    case "llm":
      return t(m.catLlm);
    case "vlm":
      return t(m.catVlm);
    case "embedding":
      return t(m.catEmbedding);
    case "reranker":
      return t(m.catReranker);
    case "asr":
      return t(m.catAsr);
    case "tts":
      return t(m.catTts);
    case "ocr":
      return t(m.catOcr);
    case "image":
      return t(m.catImage);
    case "video":
      return t(m.catVideo);
    default:
      return t(m.catOther);
  }
}

export function customErrorCopy(error: unknown, t: Translate): string {
  if (error instanceof TeamHubError) {
    switch (error.code) {
      case "AIRGAP_BLOCKED":
      case "HUB_SEARCH_AIRGAP_BLOCKED":
        return t(m.errorAirgap);
      case "INVALID_REPO_ID":
        return t(m.errorInvalidRepo);
      case "INVALID_LOCAL_PATH":
      case "LOCAL_PATH_NOT_FOUND":
        return t(m.errorInvalidPath);
      case "BUILTIN_MODEL_PROTECTED":
        return t(m.errorBuiltinProtected);
      case "SYMLINK_FORBIDDEN":
        return t(m.errorSymlinkForbidden);
      case "NO_WEIGHT_FILES":
        return t(m.errorNoWeights);
      case "CUSTOM_MODEL_EXISTS":
        return t(m.errorModelExists);
      case "CUSTOM_REGISTRY_FULL":
      case "CUSTOM_REGISTRY_TOO_LARGE":
        return t(m.errorRegistryFull);
      case "JOB_RUNNING":
        return t(m.errorJobRunning);
      case "LOCAL_COMPUTER_OFFLINE":
        return t(m.errorOffline);
      case "LOCAL_MEDIA_TIMEOUT":
      case "LOCAL_AI_CONTROL_TIMEOUT":
      case "LOCAL_AI_CONTROL_EXPIRED":
        return t(m.errorTimeout);
      case "NETWORK_UNAVAILABLE":
        return t(m.errorNetworkUnavailable);
      case "PROBE_FAILED":
        return t(m.errorProbeFailed);
      default:
        return t(m.errorGeneric);
    }
  }
  return t(m.errorGeneric);
}

export function stateBadge(
  state: LocalCustomModelView["state"],
  t: Translate,
): { className: string; label: string } {
  switch (state) {
    case "installed":
      return {
        className:
          "bg-(--app-status-success-surface) text-(--app-status-success-text)",
        label: t(m.stateInstalled),
      };
    case "downloading":
      return {
        className:
          "bg-(--app-status-warning-surface) text-(--app-status-warning-text)",
        label: t(m.stateDownloading),
      };
    case "removing":
      return {
        className:
          "bg-(--app-status-warning-surface) text-(--app-status-warning-text)",
        label: t(m.stateRemoving),
      };
    case "missing":
      return {
        className:
          "bg-(--app-status-danger-surface) text-(--app-status-danger-text)",
        label: t(m.stateMissing),
      };
    case "failed":
      return {
        className:
          "bg-(--app-status-danger-surface) text-(--app-status-danger-text)",
        label: t(m.stateFailed),
      };
    default:
      return {
        className: "bg-muted text-muted-foreground",
        label: t(m.stateAbsent),
      };
  }
}

export function fitBadge(
  fit: LocalCustomModelProbeResponse["fit"],
  t: Translate,
): { className: string; label: string } | null {
  switch (fit) {
    case "fits_comfortably":
      return {
        className: "town-badge town-badge-success",
        label: t(localModelsMessages.hubSearchFitComfortable),
      };
    case "tight_fit":
      return {
        className: "town-badge town-badge-warning",
        label: t(localModelsMessages.hubSearchFitTight),
      };
    case "exceeds_budget":
      return {
        className: "town-badge town-badge-danger",
        label: t(localModelsMessages.hubSearchFitExceeds),
      };
    default:
      return null;
  }
}
