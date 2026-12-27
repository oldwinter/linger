export type VerificationMode = "skip" | "quick" | "full";

export const MODES: readonly VerificationMode[];

export const EVOLUTION_ATLAS_SKIP_PATHS: ReadonlySet<string>;
export const FULL_PROTECTED_EXACT_PATHS: ReadonlySet<string>;
export const FULL_PROTECTED_PREFIXES: readonly string[];

export interface FileClassification {
  readonly file: string;
  readonly mode: VerificationMode;
  readonly category: string;
}

export interface VerificationClassification {
  readonly mode: VerificationMode;
  readonly eventName: string;
  readonly filesCount: number;
  readonly categories: string[];
  readonly triggers: string[];
  readonly reason: string;
}

export interface ClassifyVerificationRunInput {
  readonly eventName?: string;
  readonly files?: readonly string[] | null;
  readonly diffError?: unknown;
}

export interface ListChangedFilesOptions {
  readonly base: string;
  readonly head?: string;
  readonly cwd?: string;
  readonly git?: (args: readonly string[], cwd: string) => string;
}

export interface ParsedClassifyCliArgs {
  readonly eventName: string;
  readonly base: string;
  readonly head: string;
  readonly format: string;
  readonly nullDelimited: boolean;
  readonly filesFrom: string | undefined;
  readonly githubOutput: string | undefined;
  readonly stepSummary: string | undefined;
  readonly repoRoot: string;
}

export declare function classifyFile(rawPath: string): FileClassification;

export declare function classifyVerificationRun(
  input?: ClassifyVerificationRunInput,
): VerificationClassification;

export declare function listChangedFilesFromGit(
  options: ListChangedFilesOptions,
): string[];

export declare function parseFileListInput(
  text: string,
  options?: { readonly nullDelimited?: boolean },
): string[];

export declare function formatStepSummary(
  result: VerificationClassification,
): string;

export declare function formatGithubOutputs(
  result: VerificationClassification,
): string;

export declare function parseCliArgs(
  argv: readonly string[],
): ParsedClassifyCliArgs;
