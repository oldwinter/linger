import type { LookupAddress } from "node:dns";
import type { Socket } from "node:net";
import type os from "node:os";

export const RUSTXNG_PROXY_REALM: string;

export type NetworkInterfacesProvider = () => NodeJS.Dict<
  os.NetworkInterfaceInfo[]
>;

export type HostLookupFn = (
  hostname: string,
) => Promise<readonly LookupAddress[]>;

export interface AirgapCheckOptions {
  readonly env?: Readonly<NodeJS.ProcessEnv>;
  readonly statePath?: string;
}

export interface TargetResolutionOptions extends AirgapCheckOptions {
  readonly lookup?: HostLookupFn;
  readonly hasTunFakeIpInterface?: () => boolean;
}

export type TargetResolutionResult =
  | { readonly ok: true; readonly ips: readonly string[] }
  | {
      readonly ok: false;
      readonly reason:
        | "airgap_blocked"
        | "invalid_host"
        | "dns_error"
        | "non_public_ip";
    };

export interface RustXNGTunProxyOptions {
  readonly authToken?: string;
  readonly airgapStatePath?: string;
  readonly env?: Readonly<NodeJS.ProcessEnv>;
  readonly lookup?: HostLookupFn;
  readonly networkInterfaces?: NetworkInterfacesProvider;
  readonly tunInterfaceCacheMs?: number;
  readonly allowedPorts?: ReadonlySet<number>;
  readonly connectTimeoutMs?: number;
  readonly idleTimeoutMs?: number;
  readonly maxConcurrentConnections?: number;
  readonly dial?: (options: {
    readonly host: string;
    readonly port: number;
    readonly family: 4 | 6;
    readonly timeoutMs: number;
  }) => Socket;
}

export interface RustXNGTunProxyHandle {
  readonly port: number;
  readonly authToken: string;
  readonly proxyUrl: string;
  readonly close: () => Promise<void>;
}

export interface ParsedWrapperArgs {
  readonly airgapStatePath: string;
  readonly stateFilePath: string;
  readonly executable: string;
  readonly childArgs: string[];
}

export function isTunFakeIpv4Address(rawIp: string): boolean;
export function isPublicUnicastIp(rawIp: string): boolean;
export function isValidPublicHostname(hostname: string): boolean;
export function hasActiveTunFakeIpInterface(
  getNetworkInterfaces?: NetworkInterfacesProvider,
): boolean;
export function isAirgapActiveForRustXNG(options?: AirgapCheckOptions): boolean;
export function hasConfiguredHttpProxy(
  proxyEnv: Readonly<Record<string, string>>,
): boolean;
export function resolveAllowedTargetIps(
  hostname: string,
  options?: TargetResolutionOptions,
): Promise<TargetResolutionResult>;
export function createRustXNGTunProxyServer(
  options?: RustXNGTunProxyOptions,
): Promise<RustXNGTunProxyHandle>;
export function mergeNoProxy(existing: string | undefined): string;
export function parseWrapperArgs(argv: readonly string[]): ParsedWrapperArgs;
export function signalExitCode(signal: string): number;
export function runRustXNGTunProxyWrapper(
  argv: readonly string[],
): Promise<void>;
