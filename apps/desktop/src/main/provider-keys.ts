import fs from "node:fs";
import path from "node:path";
import { parseEnv } from "node:util";

import { openConfinedRegularFileSync } from "./companion/workspace-path-guard.js";
import {
  readBoundedRegularFile,
  readOnlyNoFollowFlags,
} from "./diagnostics-fs.js";
import { normalizePlatformPath } from "./local-models-storage.js";

const MAX_USER_ENV_BYTES = 64 * 1024;

// The personal provider keys the setup page takes, by the names the services
// read. The installer keeps them in the instance's user.env, which a person
// can also edit by hand; voice keys are saved in the app instead.
export const PROVIDER_KEYS = {
  composio: "COMPOSIO_API_KEY",
} as const;
export type KeyProvider = keyof typeof PROVIDER_KEYS;

// Edits from the setup page: a key replaces the saved one, "" removes it
// and an absent provider keeps it.
export type ProviderKeyChanges = Partial<Record<KeyProvider, string>>;

export const userEnvironmentFile = (home: string, instance: string): string =>
  path.join(home, "instances", instance, "user.env");

// Voice keys a person may still write into user.env by hand; the page does
// not take them, but diagnostics must redact them.
const HAND_EDITED_KEYS = [
  "SONIOX_API_KEY",
  "XAI_API_KEY",
  "OPENAI_LIVE_API_KEY",
];

function isSafeInstanceSegment(instance: string): boolean {
  return (
    instance.length > 0 &&
    instance !== "." &&
    instance !== ".." &&
    !instance.includes("/") &&
    !instance.includes("\\") &&
    !instance.includes("\0")
  );
}

function resolveConfinedUserEnvSync(
  home: string,
  instance: string,
): { readonly rootReal: string; readonly expectedFile: string } | undefined {
  if (!home || !isSafeInstanceSegment(instance)) return undefined;
  const resolvedHome = path.resolve(home);
  const targetPath = path.resolve(userEnvironmentFile(resolvedHome, instance));
  const rel = path.relative(resolvedHome, targetPath);
  if (
    !rel ||
    rel === "." ||
    rel === ".." ||
    rel.startsWith(`..${path.sep}`) ||
    path.isAbsolute(rel)
  ) {
    return undefined;
  }
  const homeInfo = fs.lstatSync(resolvedHome, { bigint: true });
  if (homeInfo.isSymbolicLink() || !homeInfo.isDirectory()) {
    return undefined;
  }
  const segments = rel.split(path.sep).filter(Boolean);
  let cursor = resolvedHome;
  for (let i = 0; i < segments.length; i += 1) {
    cursor = path.join(cursor, segments[i]!);
    const info = fs.lstatSync(cursor, { bigint: true });
    if (info.isSymbolicLink()) return undefined;
    if (i < segments.length - 1 && !info.isDirectory()) return undefined;
  }
  const rootReal = normalizePlatformPath(
    fs.realpathSync.native(resolvedHome),
    process.platform,
  );
  return {
    rootReal,
    expectedFile: path.join(rootReal, rel),
  };
}

// user.env in `home`; unreadable, symlinked, hardlinked, non-regular, or
// oversized files count as empty without blocking the main event loop.
function readUserEnvironment(
  home: string,
  instance: string,
): Record<string, string | undefined> {
  try {
    const confined = resolveConfinedUserEnvSync(home, instance);
    if (!confined) return {};
    const opened = openConfinedRegularFileSync(
      confined.rootReal,
      confined.expectedFile,
      {
        enforceWorkspaceSensitivity: false,
        openFlags: readOnlyNoFollowFlags(),
      },
    );
    if (!opened.ok) return {};
    try {
      if (opened.sizeBytes === 0 || opened.sizeBytes > MAX_USER_ENV_BYTES) {
        return {};
      }
      const buffer = Buffer.alloc(opened.sizeBytes);
      let offset = 0;
      while (offset < buffer.length) {
        const bytesRead = fs.readSync(
          opened.fd,
          buffer,
          offset,
          buffer.length - offset,
          offset,
        );
        if (bytesRead <= 0) break;
        offset += bytesRead;
      }
      return parseEnv(buffer.subarray(0, offset).toString("utf8"));
    } finally {
      try {
        fs.closeSync(opened.fd);
      } catch {
        // Ignore close errors.
      }
    }
  } catch {
    return {};
  }
}

async function readUserEnvironmentAsync(
  home: string,
  instance: string,
): Promise<Record<string, string | undefined>> {
  try {
    if (!home || !isSafeInstanceSegment(instance)) return {};
    const resolvedHome = path.resolve(home);
    const raw = await readBoundedRegularFile(
      userEnvironmentFile(resolvedHome, instance),
      MAX_USER_ENV_BYTES,
      resolvedHome,
    );
    return raw ? parseEnv(raw) : {};
  } catch {
    return {};
  }
}

function extractSecretValues(
  saved: Record<string, string | undefined>,
): string[] {
  const explicitKeys = new Set<string>([
    ...Object.values(PROVIDER_KEYS),
    ...HAND_EDITED_KEYS,
  ]);
  const values = new Set<string>();
  for (const [name, raw] of Object.entries(saved)) {
    const trimmed = raw?.trim();
    if (!trimmed) continue;
    if (explicitKeys.has(name)) {
      values.add(trimmed);
    } else if (trimmed.length >= 4 && SECRET_ENV_NAME_RE.test(name)) {
      values.add(trimmed);
    }
  }
  return [...values];
}

// The keys saved in `home`, by provider.
export function savedProviderKeys(
  home: string,
  instance: string,
): Partial<Record<KeyProvider, string>> {
  const saved = readUserEnvironment(home, instance);
  const keys: Partial<Record<KeyProvider, string>> = {};
  for (const [provider, name] of Object.entries(PROVIDER_KEYS))
    if (saved[name]?.trim()) keys[provider as KeyProvider] = saved[name].trim();
  return keys;
}

const SECRET_ENV_NAME_RE =
  /(?:^|_)(?:API_?KEY|TOKEN|SECRET|PASSWORD|PASSWD|PASSPHRASE|CREDENTIAL|PRIVATE_?KEY|ACCESS_?KEY|SIGNING_?KEY|AUTH_?KEY)$/i;

// Every key value user.env in `home` holds, for redaction.
export function savedSecretValues(home: string, instance: string): string[] {
  return extractSecretValues(readUserEnvironment(home, instance));
}

// Async variant of savedSecretValues avoiding main-thread sync disk I/O.
export async function savedSecretValuesAsync(
  home: string,
  instance: string,
): Promise<string[]> {
  return extractSecretValues(await readUserEnvironmentAsync(home, instance));
}

// The installer's own input for the same edits.
export const installerKeyChanges = (
  changes: ProviderKeyChanges,
): Record<string, string> =>
  Object.fromEntries(
    Object.entries(changes).map(([provider, key]) => [
      PROVIDER_KEYS[provider as KeyProvider],
      key,
    ]),
  );
