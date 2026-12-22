import type { TeamHubLocalRuntimeType } from "@/features/teamhub/teamhub-types";
import type { Translate } from "@/i18n/language";

import { appNames } from "./runtime-app-names";
import { localRuntimeMessageMessages as m } from "./local-runtime-message.messages";
import { formatEmptyCatalogDiagnostic } from "./runtime-diagnostics-lingerx";

export type ResolvedLocalRuntimeMessage =
  | {
      readonly kind: "coded";
      readonly text: string;
    }
  | {
      readonly kind: "empty_model_catalog";
      readonly rawDiagnostic: string | undefined;
      readonly text: string;
    }
  | {
      readonly kind: "raw";
      readonly text: string;
    };

/**
 * Resolves the user-facing sentence for a local Runtime status along with any
 * preserved raw diagnostic text when a generic diagnostic code (such as an
 * empty model catalog) is localized on the client.
 */
export function resolveLocalRuntimeMessage(
  status: {
    readonly error_code?: string;
    readonly message?: string;
    readonly status?: string;
  },
  runtimeType: TeamHubLocalRuntimeType,
  computer: string,
  t: Translate,
): ResolvedLocalRuntimeMessage | undefined {
  const app = appNames[runtimeType];
  switch (status.error_code) {
    case "RUNTIME_NOT_INSTALLED":
      return { kind: "coded", text: t(m.notInstalled, { app, computer }) };
    case "RUNTIME_AUTHENTICATION_REQUIRED":
      return {
        kind: "coded",
        text:
          runtimeType === "pi"
            ? t(m.piModelNeeded, { computer })
            : t(m.signInRequired, { app, computer }),
      };
    case "RUNTIME_INCOMPATIBLE":
      return { kind: "coded", text: t(m.needsUpdate, { app, computer }) };
    case "LOCAL_COMPUTER_UPGRADE_REQUIRED":
      return {
        kind: "coded",
        text: t(m.computerNeedsUpdate, { computer }),
      };
    case "LOCAL_COMPUTER_OFFLINE":
      return { kind: "coded", text: t(m.computerOffline, { computer }) };
    default: {
      const emptyCatalog = formatEmptyCatalogDiagnostic(
        {
          errorCode: status.error_code,
          message: status.message,
          runtimeStatus: status.status,
          runtimeType,
        },
        t,
      );
      if (emptyCatalog) {
        return {
          kind: "empty_model_catalog",
          rawDiagnostic: emptyCatalog.rawDiagnostic,
          text: emptyCatalog.message,
        };
      }
      return status.message ? { kind: "raw", text: status.message } : undefined;
    }
  }
}

/**
 * The sentence for a local Runtime status: worded by its error code, localized
 * for recognized empty-model-catalog diagnostics, or the English message
 * TeamHub sent when the code is unknown or missing.
 */
export function localRuntimeMessage(
  status: {
    readonly error_code?: string;
    readonly message?: string;
    readonly status?: string;
  },
  runtimeType: TeamHubLocalRuntimeType,
  computer: string,
  t: Translate,
): string | undefined {
  return resolveLocalRuntimeMessage(status, runtimeType, computer, t)?.text;
}
