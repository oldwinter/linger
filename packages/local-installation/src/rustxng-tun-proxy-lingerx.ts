import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { AIRGAP_STATE_FILENAME } from "@linger/service-kit/airgap";

export {
  RUSTXNG_PROXY_REALM,
  createRustXNGTunProxyServer,
  hasActiveTunFakeIpInterface,
  hasConfiguredHttpProxy,
  isAirgapActiveForRustXNG,
  isPublicUnicastIp,
  isTunFakeIpv4Address,
  isValidPublicHostname,
  mergeNoProxy,
  parseWrapperArgs,
  resolveAllowedTargetIps,
  runRustXNGTunProxyWrapper,
  signalExitCode,
  type AirgapCheckOptions,
  type HostLookupFn,
  type NetworkInterfacesProvider,
  type ParsedWrapperArgs,
  type RustXNGTunProxyHandle,
  type RustXNGTunProxyOptions,
  type TargetResolutionOptions,
  type TargetResolutionResult,
} from "./rustxng-tun-proxy-core-lingerx.mjs";

export const RUSTXNG_TUN_PROXY_WORKER_FILENAME =
  "rustxng-tun-proxy-worker-lingerx.mjs";
export const RUSTXNG_TUN_PROXY_CORE_FILENAME =
  "rustxng-tun-proxy-core-lingerx.mjs";

const workerUrl = new URL(
  `./${RUSTXNG_TUN_PROXY_WORKER_FILENAME}`,
  import.meta.url,
);

/**
 * Resolves the absolute path to the single shipped RustXNG TUN Fake-IP proxy
 * worker module co-located beside `@linger/local-installation` / `installer.js`.
 */
export function resolveRustXNGTunProxyWorkerPath(): string {
  return fileURLToPath(workerUrl);
}

/**
 * Computes a SHA-256 digest of the shipped proxy worker (and its co-located
 * core module when running unbundled from source or `dist/`) so configuration
 * changes trigger an automatic supervised restart.
 */
export function rustXNGTunProxyWorkerDigest(
  workerPath: string = resolveRustXNGTunProxyWorkerPath(),
): string {
  const hash = createHash("sha256");
  hash.update(readFileSync(workerPath));
  const siblingCorePath = path.join(
    path.dirname(workerPath),
    RUSTXNG_TUN_PROXY_CORE_FILENAME,
  );
  if (existsSync(siblingCorePath)) {
    hash.update("\0core\0");
    hash.update(readFileSync(siblingCorePath));
  }
  return hash.digest("hex");
}

/**
 * Resolves the `<LINGER_HOME>/airgap-state.json` path from an instance root
 * (`<LINGER_HOME>/instances/<name>`) or explicit `LINGER_HOME`.
 */
export function resolveAirgapStatePath(
  instanceRoot: string,
  env?: Readonly<NodeJS.ProcessEnv>,
): string {
  const configuredHome = env?.LINGER_HOME?.trim();
  if (configuredHome) {
    return path.join(path.resolve(configuredHome), AIRGAP_STATE_FILENAME);
  }
  const resolvedRoot = path.resolve(instanceRoot);
  const parentDir = path.dirname(resolvedRoot);
  const baseHome =
    path.basename(parentDir) === "instances"
      ? path.dirname(parentDir)
      : resolvedRoot;
  return path.join(baseHome, AIRGAP_STATE_FILENAME);
}
