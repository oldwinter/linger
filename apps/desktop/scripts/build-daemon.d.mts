export const DAEMON_TARGETS: Record<
  string,
  { goos: string; goarch: string; swiftTarget?: string }
>;
export function daemonFileName(target: string): string;
export const winLauncherFileName: string;
export const winCliShimFileName: string;
export function run(
  command: string,
  args: string[],
  options?: Record<string, unknown>,
): Promise<void>;
export function buildDaemon(targets: string[]): Promise<void>;
export function stageHapticsHelper(
  target: string,
  go?: { goos: string; goarch: string; swiftTarget?: string },
): Promise<void>;
export function buildWinLauncher(
  target: string,
  outputPath: string,
): Promise<void>;
export function buildWinCliShim(
  target: string,
  outputPath: string,
): Promise<void>;
export function buildTeamhubLauncher(
  target: string,
  outputPath: string,
): Promise<void>;
