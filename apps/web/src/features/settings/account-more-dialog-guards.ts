import type {
  TeamHubExternalApp,
  TeamHubExternalConnection,
  TeamHubPersonalProfileGenerationSourceInput,
  TeamHubPersonalProfileSourceSelection,
} from "@/features/teamhub/teamhub-types";
import { hasUnsafeErrorDetail } from "@/lib/safe-error-detail";

import { profileSourcePolicy } from "./profile-source-policy";

export function isPlainObject(
  value: unknown,
): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

const optStr = (value: unknown): string | undefined =>
  typeof value === "string" ? value : undefined;

const RUNTIME_ERROR_NAME_RE =
  /^(?:Type|Reference|Syntax|Range|URI|Eval|Aggregate)Error$/;

export function safeDialogError(err: unknown, fallback: string): string {
  const isRuntimeErr =
    err instanceof Error && RUNTIME_ERROR_NAME_RE.test(err.name);
  const raw =
    typeof err === "string"
      ? err
      : err instanceof Error && !isRuntimeErr
        ? err.message
        : "";
  const msg = raw.trim();
  return msg && !hasUnsafeErrorDetail(msg) ? msg : fallback;
}

export function invokeLocked(
  lock: { current: boolean },
  run: () => void,
  onErr: (err: unknown) => void,
) {
  if (lock.current) return;
  lock.current = true;
  try {
    run();
  } catch (err) {
    lock.current = false;
    onErr(err);
  }
}

export function parseCreatedConnection(value: unknown) {
  if (!isPlainObject(value)) return null;
  const { id, connect_url: url, status } = value;
  if (
    typeof id !== "string" ||
    !id.trim() ||
    (url != null && typeof url !== "string")
  ) {
    return null;
  }
  const connectUrl = typeof url === "string" ? url.trim() : "";
  return connectUrl || status === "active" ? { connectUrl, id } : null;
}

export function objectEntries<T>(entries?: readonly T[] | null): T[] {
  return Array.isArray(entries)
    ? entries.filter((entry): entry is T => isPlainObject(entry))
    : [];
}

export function validConnections(
  entries?: readonly TeamHubExternalConnection[],
): TeamHubExternalConnection[] {
  return objectEntries(entries).flatMap((c): TeamHubExternalConnection[] => {
    if (
      typeof c.id !== "string" ||
      !c.id.trim() ||
      typeof c.provider !== "string" ||
      !c.provider.trim() ||
      typeof c.status !== "string" ||
      !c.status.trim()
    ) {
      return [];
    }
    return [
      {
        ...c,
        connect_expires_at: optStr(c.connect_expires_at),
        connect_url: optStr(c.connect_url),
        identity_label: optStr(c.identity_label),
        reauthorization_connect_expires_at: optStr(
          c.reauthorization_connect_expires_at,
        ),
        reauthorization_connect_url: optStr(c.reauthorization_connect_url),
        status_error_code: optStr(c.status_error_code),
      },
    ];
  });
}

export function validProfileApps(
  entries?: readonly TeamHubExternalApp[],
): TeamHubExternalApp[] {
  return objectEntries(entries).flatMap((app): TeamHubExternalApp[] => {
    if (
      !Array.isArray(app.capabilities) ||
      !app.capabilities.includes("personal_wiki_import") ||
      typeof app.key !== "string" ||
      !app.key.trim() ||
      typeof app.display_name !== "string" ||
      profileSourcePolicy(app.key).selection === "unsupported"
    ) {
      return [];
    }
    return [
      {
        ...app,
        availability:
          app.availability === "available" ? "available" : "unavailable",
        description: optStr(app.description) ?? "",
        logo_url: optStr(app.logo_url),
      },
    ];
  });
}

export function connectionSources(
  connection: TeamHubExternalConnection,
  selected: TeamHubPersonalProfileSourceSelection[],
): TeamHubPersonalProfileGenerationSourceInput[] {
  return [
    {
      kind: "connection",
      connection_id: connection.id,
      ...(selected.length ? { selections: selected } : {}),
    },
  ];
}
