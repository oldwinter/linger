import { readFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { parseEnv } from "node:util";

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

// user.env in `home`; unreadable counts as empty.
function readUserEnvironment(
  home: string,
  instance: string,
): Record<string, string | undefined> {
  try {
    return parseEnv(readFileSync(userEnvironmentFile(home, instance), "utf8"));
  } catch {
    return {};
  }
}

async function readUserEnvironmentAsync(
  home: string,
  instance: string,
): Promise<Record<string, string | undefined>> {
  try {
    return parseEnv(
      await readFile(userEnvironmentFile(home, instance), "utf8"),
    );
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
