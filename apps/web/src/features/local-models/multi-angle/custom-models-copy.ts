import type { components } from "@linger/wire-contracts/teamhub-public/types";

import {
  TeamHubError,
  TeamHubTransportError,
} from "@/features/teamhub/teamhub-error";
import { teamHubErrorMessages } from "@/features/teamhub/teamhub-error.messages";
import type { Translate } from "@/i18n/language";

import { localModelsMessages } from "../local-models.messages";
import { localModelsCustomHubMessages as m } from "./custom-hub.messages";
import { localModelsMultiAngleMessages as ma } from "./multi-angle.messages";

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

function normalizedErrorCode(error: TeamHubError): string {
  return typeof error.code === "string" ? error.code.trim().toUpperCase() : "";
}

export function multimodalActionErrorCopy(
  error: unknown,
  t: Translate,
): string {
  if (error instanceof TeamHubTransportError) {
    return t(teamHubErrorMessages.unreachable);
  }
  if (error instanceof TeamHubError) {
    switch (normalizedErrorCode(error)) {
      case "UNAUTHENTICATED":
        return t(teamHubErrorMessages.unauthenticated);
      case "FORBIDDEN":
      case "COMPUTER_NOT_OWNED":
      case "LOCAL_AI_FORBIDDEN":
        return t(localModelsMessages.refusalForbidden);
      case "RATE_LIMITED":
        return t(teamHubErrorMessages.rateLimited);
      case "AIRGAP_BLOCKED":
      case "HUB_SEARCH_AIRGAP_BLOCKED":
        return t(m.errorAirgap);
      case "BUILTIN_MODEL_PROTECTED":
        return t(m.errorBuiltinProtected);
      case "LOCAL_COMPUTER_OFFLINE":
      case "COMPUTER_OFFLINE":
        return t(localModelsMessages.refusalOffline);
      case "COMPUTER_NOT_FOUND":
      case "LOCAL_COMPUTER_NOT_FOUND":
        return t(localModelsMessages.refusalComputerNotFound);
      case "DISK_INSUFFICIENT":
      case "LOCAL_MODELS_DISK_INSUFFICIENT":
        return t(localModelsMessages.refusalDiskInsufficient);
      case "MEMORY_INSUFFICIENT":
      case "LOCAL_MODELS_MEMORY_INSUFFICIENT":
        return t(localModelsMessages.refusalMemoryInsufficient);
      case "JOB_RUNNING":
      case "LOCAL_MODELS_JOB_RUNNING":
      case "CONFLICT_IN_PROGRESS":
        return t(localModelsMessages.refusalJobRunning);
      case "INVALID_STATE":
      case "LOCAL_MODELS_INVALID_STATE":
        return t(localModelsMessages.refusalInvalidState);
      case "PLATFORM_UNSUPPORTED":
      case "LOCAL_MODELS_PLATFORM_UNSUPPORTED":
      case "LOCAL_MULTIMODAL_MANAGE_UNSUPPORTED":
        return t(localModelsMessages.refusalPlatformUnsupported);
      case "MODEL_UNKNOWN":
      case "TARGET_UNKNOWN":
      case "NOT_FOUND":
        return t(localModelsMessages.refusalModelUnknown);
      case "NETWORK_UNAVAILABLE":
        return t(m.errorNetworkUnavailable);
      case "LOCAL_MEDIA_TIMEOUT":
      case "LOCAL_AI_CONTROL_TIMEOUT":
      case "LOCAL_AI_CONTROL_EXPIRED":
      case "GATEWAY_TIMEOUT":
        return t(m.errorTimeout);
      case "BAD_GATEWAY":
      case "SERVICE_UNAVAILABLE":
      case "DAEMON_UNAVAILABLE":
      case "UPSTREAM_UNAVAILABLE":
      case "LOCAL_MEDIA_UNAVAILABLE":
        return t(localModelsMessages.refusalServiceUnavailable);
      default:
        return t(localModelsMessages.multimodalManageFallbackError);
    }
  }
  return t(localModelsMessages.multimodalManageFallbackError);
}

export function ocrActionErrorCopy(error: unknown, t: Translate): string {
  if (error instanceof TeamHubTransportError) {
    return t(teamHubErrorMessages.unreachable);
  }
  if (error instanceof TeamHubError) {
    switch (normalizedErrorCode(error)) {
      case "UNAUTHENTICATED":
        return t(teamHubErrorMessages.unauthenticated);
      case "FORBIDDEN":
      case "COMPUTER_NOT_OWNED":
      case "LOCAL_AI_FORBIDDEN":
        return t(ma.ocrTesterReadOnlyHint);
      case "RATE_LIMITED":
        return t(teamHubErrorMessages.rateLimited);
      case "AIRGAP_BLOCKED":
      case "HUB_SEARCH_AIRGAP_BLOCKED":
        return t(m.errorAirgap);
      case "LOCAL_COMPUTER_OFFLINE":
      case "COMPUTER_OFFLINE":
        return t(localModelsMessages.refusalOffline);
      case "COMPUTER_NOT_FOUND":
      case "LOCAL_COMPUTER_NOT_FOUND":
        return t(localModelsMessages.refusalComputerNotFound);
      case "PAYLOAD_TOO_LARGE":
      case "FILE_TOO_LARGE":
      case "IMAGE_TOO_LARGE":
      case "HTTP_413":
        return t(ma.ocrTesterFileTooLarge);
      case "UNSUPPORTED_FILE_TYPE":
      case "UNSUPPORTED_MEDIA_TYPE":
      case "UNSUPPORTED_MIME_TYPE":
      case "INVALID_IMAGE_FORMAT":
        return t(ma.ocrTesterUnsupportedType);
      case "EMPTY_FILE":
      case "EMPTY_IMAGE":
        return t(ma.ocrTesterEmptyFile);
      case "NETWORK_UNAVAILABLE":
        return t(m.errorNetworkUnavailable);
      case "LOCAL_MEDIA_TIMEOUT":
      case "LOCAL_AI_CONTROL_TIMEOUT":
      case "LOCAL_AI_CONTROL_EXPIRED":
      case "OCR_TIMEOUT":
      case "GATEWAY_TIMEOUT":
        return t(m.errorTimeout);
      case "BAD_GATEWAY":
      case "SERVICE_UNAVAILABLE":
      case "DAEMON_UNAVAILABLE":
      case "UPSTREAM_UNAVAILABLE":
      case "LOCAL_MEDIA_UNAVAILABLE":
        return t(localModelsMessages.refusalServiceUnavailable);
      case "LOCAL_OCR_UNSUPPORTED":
      case "PLATFORM_UNSUPPORTED":
        return t(localModelsMessages.refusalPlatformUnsupported);
      default:
        return t(ma.ocrTesterRunFailed);
    }
  }
  return t(ma.ocrTesterRunFailed);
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
