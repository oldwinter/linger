import { readFile, stat } from "node:fs/promises";
import path from "node:path";

import { z } from "zod";

import type { OnboardingLxInstallAuditSummary } from "../../shared/onboarding-lx.js";

export const WEB_INSTALLER_AUDIT_SCHEMA = "linger.web-installer-audit/v1";
const MAX_INSTALL_AUDIT_BYTES = 512 * 1024;

const manifestAuditSchema = z.object({
  domain: z.string().optional(),
  ed25519Verified: z.boolean().default(false),
  publicKeyFingerprint: z.string().optional(),
  version: z.string().optional(),
});

const componentAuditSchema = z.object({
  id: z.string().optional(),
  domain: z.string().optional(),
  sizeBytes: z.number().finite().nonnegative().optional(),
  sha256Verified: z.boolean().default(false),
  status: z.string().optional(),
});

const networkActivityEventSchema = z.object({
  target: z.string().optional(),
  received: z.number().finite().nonnegative().optional(),
});

const installAuditRecordSchema = z.object({
  schema: z.literal(WEB_INSTALLER_AUDIT_SCHEMA),
  installerVersion: z.string().optional(),
  completedAt: z.string().optional(),
  installMode: z.string().optional(),
  status: z.string().optional(),
  manifest: manifestAuditSchema.optional(),
  components: z.array(componentAuditSchema).default([]),
  networkEvents: z.array(networkActivityEventSchema).default([]),
});

export function defaultInstallAuditPath(lingerHomeDir: string): string {
  return path.join(lingerHomeDir, "installer", "install-audit.json");
}

/**
 * Parses `~/.lingerx/installer/install-audit.json` written by `apps/web-installer`.
 * Always fails safe to `null` when absent (e.g. direct DMG installs), oversized,
 * malformed JSON, or incompatible schema.
 */
export async function readInstallAudit(
  lingerHomeDir: string,
  explicitPath?: string,
): Promise<OnboardingLxInstallAuditSummary | null> {
  const filePath = explicitPath ?? defaultInstallAuditPath(lingerHomeDir);
  try {
    const info = await stat(filePath);
    if (
      !info.isFile() ||
      info.size <= 0 ||
      info.size > MAX_INSTALL_AUDIT_BYTES
    ) {
      return null;
    }
    const rawText = await readFile(filePath, "utf8");
    const rawJson: unknown = JSON.parse(rawText.replace(/^\uFEFF/u, ""));
    const parsed = installAuditRecordSchema.safeParse(rawJson);
    if (!parsed.success) return null;

    const record = parsed.data;
    const components = record.components;
    const verifiedComponentCount = components.filter(
      (component) => component.sha256Verified,
    ).length;
    const sha256AllVerified =
      components.length === 0
        ? true
        : verifiedComponentCount === components.length;
    const ed25519Verified = Boolean(record.manifest?.ed25519Verified);

    const networkReceived = record.networkEvents.reduce(
      (total, event) => total + (event.received ?? 0),
      0,
    );
    const componentBytes = components.reduce(
      (total, component) => total + (component.sizeBytes ?? 0),
      0,
    );
    const totalBytesReceived =
      networkReceived > 0
        ? Math.round(networkReceived)
        : Math.round(componentBytes);

    const domainSet = new Set<string>();
    const addDomain = (value: string | undefined): void => {
      const cleaned = value?.trim().toLowerCase();
      if (cleaned && cleaned.length <= 128) domainSet.add(cleaned);
    };
    addDomain(record.manifest?.domain);
    for (const component of components) addDomain(component.domain);
    for (const event of record.networkEvents) addDomain(event.target);

    const fingerprint = record.manifest?.publicKeyFingerprint?.trim();

    return {
      schema: WEB_INSTALLER_AUDIT_SCHEMA,
      verified: ed25519Verified && sha256AllVerified,
      ed25519Verified,
      sha256AllVerified,
      ...(record.installerVersion?.trim()
        ? { installerVersion: record.installerVersion.trim() }
        : {}),
      ...(record.completedAt?.trim()
        ? { completedAt: record.completedAt.trim() }
        : {}),
      ...(record.installMode?.trim()
        ? { installMode: record.installMode.trim() }
        : {}),
      componentCount: components.length,
      verifiedComponentCount,
      totalBytesReceived,
      domains: [...domainSet].slice(0, 8),
      ...(fingerprint
        ? { publicKeyFingerprint: fingerprint.slice(0, 64) }
        : {}),
    };
  } catch {
    return null;
  }
}
