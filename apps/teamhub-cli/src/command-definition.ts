import type { TeamHubHttpClient } from "./http-client.js";
import type { CliTiming } from "./timing.js";
import type { HostLookupFn } from "./web-signals.js";

export interface OutputBudgetOptions {
  readonly fields?: readonly (readonly string[])[];
  readonly compact?: boolean;
  readonly maxTokens?: number;
}

export interface CommandOption {
  readonly description: string;
  readonly boolean?: boolean;
  readonly repeatable?: boolean;
  /** When true, `--flag` with no value or followed by another `--flag` is recorded as a bare flag instead of failing. */
  readonly optionalValue?: boolean;
  /** Optional value-shape predicate for `optionalValue` flags. When false and no other positional exists, the following token is preserved as a positional argument so bare flag usage before a sole positional ID still works. */
  readonly optionalValueMatches?: (value: string) => boolean;
  /**
   * When true, reject missing values or any value starting with '-' cleanly as a usage error.
   * When "separate-token", reject a separate-token value starting with '-' (e.g. `--query --hidden-only`)
   * while allowing explicitly assigned inline values (e.g. `--query=-draft`).
   * When "separate-known-flag", reject a separate-token value that matches a known option flag or `--`
   * (e.g. `--content --dry-run` or `--file --dry-run`) while preserving `-` (stdin), non-flag Markdown
   * bullets (e.g. `--content "- item"`), and inline values (e.g. `--content=--dry-run`).
   */
  readonly rejectLeadingHyphen?:
    | boolean
    | "separate-token"
    | "separate-known-flag";
  /** The input field this flag's JSON value fills; "" is the whole input. Help lists its fields. */
  readonly json?: string;
}

export interface CommandArguments {
  readonly positionals: readonly string[];
  readonly options: Readonly<Record<string, readonly string[]>>;
  readonly ordered: readonly { name: string; value: string; bare?: boolean }[];
  readonly bareFlags?: ReadonlySet<string>;
}

export interface CommandInputReader {
  readonly cwd: string;
  localPath(source: string): string;
  /** Reads a file path or - (stdin); `flag` names the source in errors. */
  text(source: string, flag?: string): Promise<string>;
  json(source: string, flag?: string): Promise<unknown>;
}

export interface CommandTarget {
  readonly type: string;
  readonly id: string;
}

export interface NormalizedCommandInput {
  readonly input: Record<string, unknown>;
  readonly target?: CommandTarget;
  readonly scope?: { readonly kind: string; readonly id: string };
  readonly toolName?: string;
  readonly warnings?: readonly string[];
}

export interface OfflineCommandContext {
  readonly cwd: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly fetch?: typeof fetch;
  readonly localPath?: (source: string, relativeTo?: string) => string;
  readonly timing?: CliTiming;
  readonly target?: CommandTarget;
  readonly stdin?: AsyncIterable<Uint8Array | string>;
  readonly stdout?: (text: string) => void | Promise<void>;
  readonly stderr?: (text: string) => void;
  readonly lookupHost?: HostLookupFn;
  readonly sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  readonly signal?: AbortSignal;
}

export interface CommandExecutionContext {
  readonly client: TeamHubHttpClient;
  readonly cwd: string;
  readonly stateRoot: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly localPath?: (source: string, relativeTo?: string) => string;
  /** Present for write commands; TeamHub deduplicates the write by it. */
  readonly operationId?: string;
  readonly timing?: CliTiming;
  readonly fetch?: typeof fetch;
  readonly target?: CommandTarget;
  /** Trusted loopback bridge config path injected by Local Computer Daemon. */
  readonly webAccessConfigPath?: string;
  /** Optional host DNS resolver override for deterministic intranet tests. */
  readonly lookupHost?: HostLookupFn;
  /** Agent identity and token from TeamHubConfig, for loopback CH4 L5 checks. */
  readonly agentIdentity?: {
    readonly tenantId: string;
    readonly agentId: string;
  };
  readonly agentToken?: string;
  readonly runId?: string;
  readonly taskId?: string;
  readonly roomId?: string;
  readonly stdout?: (text: string) => void | Promise<void>;
  readonly json?: boolean;
  readonly outputBudget?: OutputBudgetOptions;
  readonly sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  readonly signal?: AbortSignal;
}

/**
 * How hosts approve a call. allow: run it. confirm: run it; TeamHub itself
 * asks the sponsor through a confirmation card before a write that needs
 * approval (connector writes, Agent changes). judge: the host's permission
 * reviewer decides.
 */
export type CommandApproval = "allow" | "confirm" | "judge";

/**
 * Security tier for Agent-Native CLI parity:
 * - "A": read-only or bounded self-contained inspection.
 * - "B": reversible state mutation (Wave 0/1: AnotherMe + audit).
 * - "C": high-risk or destructive mutation requiring Sponsor confirmation card.
 */
export type CommandTier = "A" | "B" | "C";

/** CLI syntax and presentation; TeamHub remains the business authority. */
export interface CommandDefinition {
  readonly command: readonly string[];
  readonly toolName: string;
  readonly description: string;
  readonly readOnly: boolean;
  /** Defaults to allow, except judge for the generic app tool call. */
  readonly approval?: CommandApproval;
  /** Optional CLI flags whose presence forces host permission review ("judge"). */
  readonly judgeFlags?: readonly string[];
  /** Marks a backward-compatible alias command so capability search prefers the primary name. */
  readonly compatibilityAlias?: boolean;
  /** Explicit parity security tier; defaults from readOnly/approval when omitted. */
  readonly tier?: CommandTier;
  /** True for commands that run locally before reading TeamHub config or credentials. */
  readonly offline?: boolean;
  /** True for commands that stream lines directly to stdout during execute(). */
  readonly streaming?: boolean;
  /** English capability discovery keywords indexed by `capabilities search`. */
  readonly discoveryTags?: readonly string[];
  /** English intent phrases indexed by `capabilities search`. */
  readonly discoveryAliases?: readonly string[];
  readonly usage: readonly string[];
  readonly options: Readonly<Record<string, CommandOption>>;
  readonly arguments?: readonly string[];
  readonly examples?: readonly string[];
  readonly notes?: readonly string[];
  readonly outputDescription?: string;
  readonly operationId?: boolean;
  /** False for writes a connected application performs: TeamHub cannot
   * deduplicate them, so an unknown outcome is never retried. */
  readonly allowUnknownReplay?: boolean;
  readonly schema?: boolean;
  readonly fileRoute?: string;
  readonly defaultTarget?: "room" | "room-or-task" | "task";
  /** Fails with this message, before any request, in a configured Task Context. */
  readonly unavailableInTask?: string;
  readonly inputSchema?: object;
  readonly outputSchema?: object;
  normalize(
    args: CommandArguments,
    reader: CommandInputReader,
  ): Promise<NormalizedCommandInput>;
  prepare?(
    input: Record<string, unknown>,
    context: CommandExecutionContext,
  ): Promise<Record<string, unknown>>;
  execute?(
    input: Record<string, unknown>,
    context: CommandExecutionContext,
  ): Promise<Record<string, unknown>>;
  /** Runs locally before loadConfig() when `offline: true`. */
  offlineExecute?(
    input: Record<string, unknown>,
    context: OfflineCommandContext,
  ): Promise<Record<string, unknown>>;
  project?(result: Record<string, unknown>): Record<string, unknown>;
  render?(
    result: Record<string, unknown>,
    input?: Record<string, unknown>,
  ): string;
}

// A Task's AlterEgo reports through its final reply. TeamHub
// refuses these commands too; refusing first names the alternative.
export const reportInFinalReply =
  "In a Task you don't send messages or create Documents, Rooms, or Tasks. Put what the Meta needs in your final reply and write files under ./playground/<task-id>/.";
