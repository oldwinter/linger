import { randomUUID } from "node:crypto";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { renameRetrying } from "@linger/local-installation/fs-retry";
import { isRecord } from "@linger/service-kit";

import type {
  InstallAuditComponent,
  InstallAuditManifest,
  InstallAuditNetworkEvent,
  InstallAuditRecord,
  OptionalPackDownloadAuditEvent,
} from "../../shared/optional-packs-api.js";

/** Matches `apps/web-installer/internal/audit/audit.go` AuditSchema. */
export const WEB_INSTALLER_AUDIT_SCHEMA = "linger.web-installer-audit/v1";
export const OPTIONAL_PACKS_AUDIT_SCHEMA = "linger.optional-packs-audit/v1";
const MAX_STORED_EVENTS = 200;

export function defaultInstallAuditPath(homeDir = os.homedir()): string {
  return path.join(homeDir, ".lingerx", "installer", "install-audit.json");
}

export function defaultOptionalPacksAuditPath(homeDir = os.homedir()): string {
  return path.join(
    homeDir,
    ".lingerx",
    "installer",
    "optional-packs-audit.json",
  );
}

function asString(value: unknown, fallback = ""): string {
  return typeof value === "string" ? value : fallback;
}

function asNumber(value: unknown, fallback = 0): number {
  return typeof value === "number" && Number.isFinite(value) ? value : fallback;
}

function asBoolean(value: unknown, fallback = false): boolean {
  return typeof value === "boolean" ? value : fallback;
}

function parseManifestAudit(raw: unknown): InstallAuditManifest {
  const obj = isRecord(raw) ? raw : {};
  return {
    url: asString(obj.url),
    signatureUrl: asString(obj.signatureUrl),
    domain: asString(obj.domain),
    schema: asNumber(obj.schema),
    version: asString(obj.version),
    channel: asString(obj.channel),
    sha256: asString(obj.sha256),
    ed25519Verified: asBoolean(obj.ed25519Verified),
    publicKeyFingerprint: asString(obj.publicKeyFingerprint),
    usesBuiltInKey: asBoolean(obj.usesBuiltInKey),
  };
}

function parseComponentAudit(raw: unknown): InstallAuditComponent | null {
  if (!isRecord(raw)) return null;
  const id = asString(raw.id);
  if (!id) return null;
  const attempts = Array.isArray(raw.attempts)
    ? raw.attempts
        .filter((item): item is Record<string, unknown> => isRecord(item))
        .map((item) => ({
          url: asString(item.url),
          domain: asString(item.domain),
          status: asString(item.status),
          bytesReceived: asNumber(item.bytesReceived),
          resumedFrom: asNumber(item.resumedFrom),
          ...(typeof item.error === "string" ? { error: item.error } : {}),
          durationMs: asNumber(item.durationMs),
        }))
    : undefined;
  return {
    id,
    label: asString(raw.label, id),
    mode: asString(raw.mode, "simple"),
    required: asBoolean(raw.required),
    version: asString(raw.version),
    url: asString(raw.url),
    domain: asString(raw.domain),
    sizeBytes: asNumber(raw.sizeBytes),
    expectedSha256: asString(raw.expectedSha256),
    actualSha256: asString(raw.actualSha256),
    sha256Verified: asBoolean(raw.sha256Verified),
    resumedBytes: asNumber(raw.resumedBytes),
    durationMs: asNumber(raw.durationMs),
    extractTo: asString(raw.extractTo, "."),
    status: asString(raw.status, "unknown"),
    ...(attempts && attempts.length > 0 ? { attempts } : {}),
  };
}

function parseNetworkEvent(raw: unknown): InstallAuditNetworkEvent | null {
  if (!isRecord(raw)) return null;
  const id = asString(raw.id);
  if (!id) return null;
  return {
    id,
    at: asNumber(raw.at),
    target: asString(raw.target),
    url: asString(raw.url),
    boundary: asString(raw.boundary, "unknown"),
    source: asString(raw.source, "web-installer"),
    kind: asString(raw.kind, "metadata"),
    state: asString(raw.state, "complete"),
    sent: asNumber(raw.sent),
    received: asNumber(raw.received),
    estimated: asBoolean(raw.estimated),
    verified: asBoolean(raw.verified),
  };
}

/**
 * Safely parses `~/.lingerx/installer/install-audit.json` written by the Wave 3
 * online bootstrapper (`linger.web-installer-audit/v1`). Returns `null` when
 * missing, unreadable, or of an unrecognized schema.
 */
export async function readInstallAuditRecord(
  filePath = defaultInstallAuditPath(),
): Promise<InstallAuditRecord | null> {
  let rawText: string;
  try {
    rawText = await readFile(filePath, "utf8");
  } catch {
    return null;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch {
    return null;
  }
  if (!isRecord(parsed) || parsed.schema !== WEB_INSTALLER_AUDIT_SCHEMA) {
    return null;
  }
  const components = Array.isArray(parsed.components)
    ? parsed.components
        .map(parseComponentAudit)
        .filter((item): item is InstallAuditComponent => item !== null)
    : [];
  const networkEvents = Array.isArray(parsed.networkEvents)
    ? parsed.networkEvents
        .map(parseNetworkEvent)
        .filter((item): item is InstallAuditNetworkEvent => item !== null)
    : [];
  return {
    schema: WEB_INSTALLER_AUDIT_SCHEMA,
    installerVersion: asString(parsed.installerVersion),
    startedAt: asString(parsed.startedAt),
    completedAt: asString(parsed.completedAt),
    platform: asString(parsed.platform),
    installMode: asString(parsed.installMode, "simple"),
    mirrorMode: asString(parsed.mirrorMode, "auto"),
    installDir: asString(parsed.installDir),
    status: asString(parsed.status, "unknown"),
    ...(typeof parsed.error === "string" ? { error: parsed.error } : {}),
    manifest: parseManifestAudit(parsed.manifest),
    components,
    networkEvents,
  };
}

interface PersistedPackAuditFile {
  schema: string;
  events: OptionalPackDownloadAuditEvent[];
}

export class OptionalPackAuditStore {
  readonly #filePath: string;
  readonly #platform: NodeJS.Platform;

  constructor(
    filePath = defaultOptionalPacksAuditPath(),
    platform: NodeJS.Platform = process.platform,
  ) {
    this.#filePath = filePath;
    this.#platform = platform;
  }

  get filePath(): string {
    return this.#filePath;
  }

  async readHistory(): Promise<OptionalPackDownloadAuditEvent[]> {
    let raw: string;
    try {
      raw = await readFile(this.#filePath, "utf8");
    } catch {
      return [];
    }
    try {
      const parsed = JSON.parse(raw) as Partial<PersistedPackAuditFile>;
      if (
        parsed?.schema !== OPTIONAL_PACKS_AUDIT_SCHEMA ||
        !Array.isArray(parsed.events)
      ) {
        return [];
      }
      return parsed.events.slice(-MAX_STORED_EVENTS);
    } catch {
      return [];
    }
  }

  async append(event: OptionalPackDownloadAuditEvent): Promise<void> {
    const existing = await this.readHistory();
    const next = [...existing, event].slice(-MAX_STORED_EVENTS);
    const payload: PersistedPackAuditFile = {
      schema: OPTIONAL_PACKS_AUDIT_SCHEMA,
      events: next,
    };
    await mkdir(path.dirname(this.#filePath), { recursive: true, mode: 0o700 });
    const tmpFile = `${this.#filePath}.tmp.${randomUUID()}`;
    try {
      await writeFile(tmpFile, `${JSON.stringify(payload, null, 2)}\n`, {
        mode: 0o600,
      });
      await renameRetrying(tmpFile, this.#filePath, {
        platform: this.#platform,
      });
    } catch (error) {
      await rm(tmpFile, { force: true }).catch(() => undefined);
      throw error;
    }
  }
}
