export const DEFAULT_LOCAL_MAX_WORKERS: 2;

export interface LocalMaxWorkersOptions {
  readonly env?: Record<string, string | undefined>;
  readonly cliMaxWorkers?: number | string | undefined;
  readonly ciDefault?: number | undefined;
  readonly localDefault?: number | undefined;
  readonly cpuCount?: number | undefined;
}

export interface LocalMaxWorkersResult {
  readonly workers: number | undefined;
  readonly source: "ci" | "cli" | "env" | "default";
  readonly isCi: boolean;
}

export interface VitestMaxWorkersOptions {
  readonly env?: Record<string, string | undefined>;
  readonly localDefault?: number | undefined;
  readonly cpuCount?: number | undefined;
}

export function isCiEnvironment(
  env?: Record<string, string | undefined>,
): boolean;

export function parseBoundedWorkerOverride(
  rawValue: unknown,
  maxCap: number,
): number | null;

export function resolveLocalMaxWorkers(
  options?: LocalMaxWorkersOptions,
): LocalMaxWorkersResult;

export function resolveVitestMaxWorkers(
  ciMaxWorkers: number | undefined,
  options?: VitestMaxWorkersOptions,
): number | undefined;
