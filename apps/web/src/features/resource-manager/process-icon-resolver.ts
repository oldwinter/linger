import type {
  ResourceCategory,
  ResourceModelEntry,
  ResourceProcessNode,
  ResourceRole,
} from "./resource-manager-client";

export type ProcessIconKind =
  | "nodejs"
  | "bun"
  | "deno"
  | "python"
  | "go"
  | "rust"
  | "java"
  | "ruby"
  | "php"
  | "lingerx"
  | "antigravity"
  | "openai"
  | "claude"
  | "gemini"
  | "pi"
  | "opencode"
  | "cursor"
  | "mcp"
  | "llama"
  | "audio_model"
  | "electron"
  | "browser"
  | "terminal"
  | "git"
  | "ssh"
  | "docker"
  | "database"
  | "process";

export interface ProcessIconInput {
  readonly agentId?: string;
  readonly binaryName?: string;
  readonly category?: ResourceCategory;
  readonly commandSummary?: string;
  readonly engine?: string;
  readonly labelDetail?: string;
  readonly labelKey?: string;
  readonly modelKind?: ResourceModelEntry["kind"];
  readonly name?: string;
  readonly role?: ResourceRole;
  readonly runtimeType?: string;
  readonly source?: ResourceProcessNode["source"];
}

const WRAPPER_BINARIES = new Set([
  "env",
  "sudo",
  "nohup",
  "nice",
  "ionice",
  "time",
  "timeout",
  "stdbuf",
  "exec",
  "command",
]);

const NODE_ECOSYSTEM_BINS = new Set([
  "node",
  "nodejs",
  "npm",
  "npx",
  "pnpm",
  "pnpx",
  "yarn",
  "yarnpkg",
  "corepack",
  "tsx",
  "ts-node",
  "vite",
  "vitest",
  "esbuild",
  "next",
  "webpack",
  "rollup",
  "turbo",
  "jest",
  "mocha",
  "tsc",
  "eslint",
  "prettier",
  "playwright",
  "node-services",
]);

const PYTHON_BINS = new Set([
  "python",
  "python2",
  "python3",
  "pythonw",
  "uv",
  "uvx",
  "pip",
  "pip3",
  "pytest",
  "uvicorn",
  "gunicorn",
  "conda",
  "poetry",
  "mlx",
]);

const GO_BINS = new Set([
  "go",
  "gofmt",
  "gopls",
  "dlv",
  "local-daemon",
  "linger-computer-daemon",
  "linger-computer",
  "linger-computer-",
  "teamhub",
]);

const RUST_BINS = new Set([
  "rust",
  "rustc",
  "cargo",
  "rustup",
  "rust-analyzer",
  "clippy",
  "cargo-clippy",
]);

const JAVA_BINS = new Set([
  "java",
  "javac",
  "javaw",
  "gradle",
  "gradlew",
  "mvn",
  "mvnw",
  "kotlin",
  "kotlinc",
]);

const RUBY_BINS = new Set([
  "ruby",
  "bundle",
  "bundler",
  "rails",
  "irb",
  "rake",
  "gem",
]);

const PHP_BINS = new Set(["php", "composer", "artisan", "phpunit"]);

const SHELL_BINS = new Set([
  "sh",
  "bash",
  "zsh",
  "fish",
  "dash",
  "ash",
  "csh",
  "tcsh",
  "ksh",
  "cmd",
  "pwsh",
  "powershell",
  "tmux",
  "screen",
  "herdr",
  "pty",
  "login",
]);

const GIT_BINS = new Set(["git", "gh", "jj", "lazygit"]);

const SSH_BINS = new Set([
  "ssh",
  "sshd",
  "ssh-agent",
  "scp",
  "sftp",
  "rsync",
  "mosh",
  "mosh-client",
  "mosh-server",
]);

const DOCKER_BINS = new Set([
  "docker",
  "dockerd",
  "containerd",
  "colima",
  "orbstack",
  "podman",
  "kubectl",
  "k8s",
]);

const DATABASE_BINS = new Set([
  "postgres",
  "postgresql",
  "psql",
  "postmaster",
  "sqlite",
  "sqlite3",
  "redis",
  "redis-server",
  "redis-cli",
  "mysql",
  "mysqld",
  "mongod",
  "mongosh",
  "duckdb",
]);

const AUDIO_MODEL_MARKERS = [
  "whisper",
  "kokoro",
  "sherpa",
  "sensevoice",
  "local-speech",
  "local-tts",
  "funasr",
  "parakeet",
];

const LLM_MODEL_MARKERS = [
  "llama-server",
  "llama-cli",
  "llama.cpp",
  "llamafile",
  "ollama",
  "omlx",
  "mlx_lm",
  "mlx-lm",
  "vllm",
  "llamacpp",
  "embedding-server",
  "rerank",
];

const BROWSER_MARKERS = [
  "chromium",
  "chrome",
  "google chrome",
  "webkit",
  "firefox",
  "safari",
  "msedge",
  "puppeteer",
  "chromedriver",
  "geckodriver",
];

function extractBaseName(raw: string): string {
  let cleaned = raw.trim().replace(/^["']|["']$/g, "");
  if (!cleaned) return "";

  // Handle macOS `.app/Contents/MacOS/<Binary>` and generic POSIX/Windows paths.
  const slashIdx = Math.max(
    cleaned.lastIndexOf("/"),
    cleaned.lastIndexOf("\\"),
  );
  if (slashIdx >= 0) {
    cleaned = cleaned.slice(slashIdx + 1);
  }
  cleaned = cleaned.trim().toLowerCase();
  // Strip login shell leading dash (e.g. `-zsh`, `-bash`).
  if (cleaned.startsWith("-") && cleaned.length > 1) {
    cleaned = cleaned.slice(1);
  }
  // Strip Windows executable suffixes & macOS .app suffix.
  cleaned = cleaned.replace(/\.(?:exe|cmd|bat|com|app)$/u, "");
  return cleaned.trim();
}

function tokenizeCommand(raw: string): string[] {
  if (!raw.trim()) return [];
  return raw
    .trim()
    .split(/\s+/u)
    .map((tok) => tok.trim())
    .filter(Boolean);
}

function isEnvAssign(tok: string): boolean {
  const eq = tok.indexOf("=");
  if (eq <= 0) return false;
  const key = tok.slice(0, eq);
  return /^[A-Za-z_][A-Za-z0-9_]*$/u.test(key);
}

function extractEffectiveTokens(commandSummary: string | undefined): string[] {
  if (!commandSummary) return [];
  const rawTokens = tokenizeCommand(commandSummary);
  let idx = 0;
  for (let step = 0; step < 6 && idx < rawTokens.length; step += 1) {
    const base = extractBaseName(rawTokens[idx]!);
    if (!WRAPPER_BINARIES.has(base)) break;
    idx += 1;
    // Skip wrapper flags and env assignments.
    while (idx < rawTokens.length) {
      const tok = rawTokens[idx]!;
      if (tok === "--") {
        idx += 1;
        break;
      }
      if (tok.startsWith("-")) {
        idx += 1;
        // Handle `-n 5` / `-u USER` numeric or option values for nice/timeout/sudo/env.
        if (
          (base === "nice" || base === "timeout") &&
          idx < rawTokens.length &&
          /^\d+[smhd]?$/u.test(rawTokens[idx]!)
        ) {
          idx += 1;
        }
        continue;
      }
      if (isEnvAssign(tok)) {
        idx += 1;
        continue;
      }
      if (base === "timeout" && /^\d+(?:\.\d+)?[smhd]?$/u.test(tok)) {
        idx += 1;
        continue;
      }
      break;
    }
  }
  return rawTokens.slice(idx);
}

function matchExactBinary(base: string): ProcessIconKind | null {
  if (!base) return null;

  // Agents & AI tools (explicit executable names).
  if (base === "antigravity" || base === "agy" || base === "orca") {
    return "antigravity";
  }
  if (base === "codex" || base === "openai" || base === "chatgpt") {
    return "openai";
  }
  if (base === "claude" || base === "claude-code" || base === "anthropic") {
    return "claude";
  }
  if (base === "gemini" || base === "gemini-cli") {
    return "gemini";
  }
  if (
    base === "pi" ||
    base === "pi-coding" ||
    base === "pi-coding-agent" ||
    base === "pi-agent" ||
    base === "pi-mono"
  ) {
    return "pi";
  }
  if (base === "opencode" || base === "open-code") {
    return "opencode";
  }
  if (base === "cursor" || base === "cursor-agent") {
    return "cursor";
  }
  if (base === "lingerx" || base === "anotherme" || base === "another-me") {
    return "lingerx";
  }
  if (
    base === "mcp" ||
    base.startsWith("mcp-server") ||
    base.startsWith("mcp_") ||
    base === "fastmcp"
  ) {
    return "mcp";
  }

  // Local inference & audio models.
  for (const marker of AUDIO_MODEL_MARKERS) {
    if (
      base === marker ||
      base.startsWith(`${marker}-`) ||
      base.includes(marker)
    ) {
      return "audio_model";
    }
  }
  for (const marker of LLM_MODEL_MARKERS) {
    if (
      base === marker ||
      base.startsWith(`${marker}-`) ||
      base.includes(marker)
    ) {
      return "llama";
    }
  }

  // Electron & browsers.
  if (base === "electron" || base.startsWith("electron")) {
    return "electron";
  }
  for (const marker of BROWSER_MARKERS) {
    if (base === marker || base.includes(marker)) {
      return "browser";
    }
  }

  // Specific JS runtimes before Node.js.
  if (base === "bun" || base === "bunx") return "bun";
  if (base === "deno") return "deno";
  if (NODE_ECOSYSTEM_BINS.has(base)) return "nodejs";

  // Other language runtimes.
  if (PYTHON_BINS.has(base) || /^python[23](?:\.\d+)?$/u.test(base)) {
    return "python";
  }
  if (GO_BINS.has(base) || base.startsWith("linger-computer-daemon")) {
    return "go";
  }
  if (RUST_BINS.has(base)) return "rust";
  if (JAVA_BINS.has(base)) return "java";
  if (RUBY_BINS.has(base)) return "ruby";
  if (PHP_BINS.has(base)) return "php";

  // Terminals & system tools.
  if (SHELL_BINS.has(base)) return "terminal";
  if (GIT_BINS.has(base) || base.startsWith("git-")) return "git";
  if (SSH_BINS.has(base)) return "ssh";
  if (DOCKER_BINS.has(base) || base.startsWith("docker-")) return "docker";
  if (DATABASE_BINS.has(base)) return "database";

  return null;
}

function matchSpecialCommandPayload(
  tokens: readonly string[],
): ProcessIconKind | null {
  if (tokens.length === 0) return null;
  const joined = tokens.join(" ").toLowerCase();

  // MCP servers launched via node/npx/uvx/python.
  if (
    /\bmcp(?:[-_ ]server)?\b/u.test(joined) ||
    joined.includes("modelcontextprotocol") ||
    joined.includes("fastmcp")
  ) {
    return "mcp";
  }

  // Audio / speech model servers launched via python or wrapper.
  for (const marker of AUDIO_MODEL_MARKERS) {
    if (joined.includes(marker)) return "audio_model";
  }

  // Local LLM / embedding / rerank servers launched via python/node/etc.
  for (const marker of LLM_MODEL_MARKERS) {
    if (joined.includes(marker)) return "llama";
  }

  // Agent CLIs launched via node/python/npx (e.g. `node /path/to/codex/cli.js`).
  const nonFlagTargets = tokens
    .slice(1)
    .filter((t) => !t.startsWith("-"))
    .map((t) => extractBaseName(t).replace(/\.(?:m?js|cjs|ts|py)$/u, ""));
  for (const target of nonFlagTargets) {
    if (target === "codex" || target.startsWith("codex-")) return "openai";
    if (target === "claude" || target === "claude-code") return "claude";
    if (target === "antigravity" || target === "agy") return "antigravity";
    if (target === "gemini" || target === "gemini-cli") return "gemini";
    if (
      target === "pi-coding" ||
      target === "pi-coding-agent" ||
      target === "pi-agent"
    ) {
      return "pi";
    }
    if (target === "opencode" || target === "open-code") return "opencode";
    if (target === "cursor" || target === "cursor-agent") return "cursor";
  }

  // Headless browser processes launched directly.
  for (const marker of BROWSER_MARKERS) {
    if (joined.includes(marker)) return "browser";
  }

  return null;
}

function matchRuntimeType(
  runtimeType: string | undefined,
): ProcessIconKind | null {
  const norm = (runtimeType ?? "").trim().toLowerCase();
  if (!norm) return null;
  if (norm.includes("antigravity") || norm === "agy" || norm === "orca") {
    return "antigravity";
  }
  if (
    norm.includes("codex") ||
    norm.includes("openai") ||
    norm.includes("gpt")
  ) {
    return "openai";
  }
  if (norm.includes("claude") || norm.includes("anthropic")) return "claude";
  if (norm.includes("gemini")) return "gemini";
  if (norm === "pi" || norm.startsWith("pi-") || norm.startsWith("pi_")) {
    return "pi";
  }
  if (norm.includes("opencode") || norm.includes("open-code"))
    return "opencode";
  if (norm.includes("cursor")) return "cursor";
  if (norm.includes("linger") || norm.includes("anotherme")) return "lingerx";
  if (norm.includes("mcp")) return "mcp";
  return null;
}

function matchLabelKey(labelKey: string | undefined): ProcessIconKind | null {
  if (!labelKey) return null;
  if (labelKey.startsWith("core_service.electron_")) return "electron";
  if (
    labelKey === "core_service.node_services" ||
    labelKey === "core_service.web"
  ) {
    return "nodejs";
  }
  if (
    labelKey === "core_service.computer_daemon" ||
    labelKey === "core_service.teamhub"
  ) {
    return "go";
  }
  if (labelKey === "core_service.postgres") return "database";
  return null;
}

/**
 * Deterministically resolves a crisp 16×16 process/runtime/agent icon kind.
 * Prioritizes the process's actual executable and command payload over inherited
 * parent task metadata so child `node`, `python3`, `git`, or `zsh` processes
 * display their true runtime icons instead of their parent agent's icon.
 */
export function resolveProcessIcon(input: ProcessIconInput): ProcessIconKind {
  // 1. Explicit LingerX core service label keys (Electron, node-services, postgres, Go daemon).
  const byLabelKey = matchLabelKey(input.labelKey);
  if (byLabelKey) return byLabelKey;

  // 2. Explicit local model catalog entries (when resolving a model row directly).
  if (input.modelKind === "stt" || input.modelKind === "tts") {
    return "audio_model";
  }
  if (input.engine) {
    const engineMatch = matchExactBinary(extractBaseName(input.engine));
    if (engineMatch) return engineMatch;
  }

  // 3. Special payload overrides (MCP server / agent CLI / model server / browser invoked via node/python).
  const effectiveTokens = extractEffectiveTokens(input.commandSummary);
  const byPayload = matchSpecialCommandPayload(effectiveTokens);
  if (byPayload) return byPayload;

  // 4. Primary executable basename from binaryName -> commandSummary[0] -> name.
  const candidates: string[] = [];
  if (input.binaryName) candidates.push(extractBaseName(input.binaryName));
  if (effectiveTokens.length > 0) {
    candidates.push(extractBaseName(effectiveTokens[0]!));
  }
  if (input.name) candidates.push(extractBaseName(input.name));

  for (const candidate of candidates) {
    const matched = matchExactBinary(candidate);
    if (matched) return matched;
  }

  // 5. Secondary script/subcommand token check (e.g. `node vitest run` where binaryName wasn't matched).
  for (const tok of effectiveTokens.slice(1)) {
    if (tok.startsWith("-")) continue;
    const matched = matchExactBinary(extractBaseName(tok));
    if (matched) return matched;
  }

  // 6. Electron source fallback (e.g. Electron main/renderer without labelKey).
  if (input.source === "electron") return "electron";

  // 7. Runtime/provider metadata fallback (for abstract tasks or generic harness names).
  const byRuntime = matchRuntimeType(input.runtimeType);
  if (byRuntime) return byRuntime;

  // 8. Role-based semantic fallbacks.
  switch (input.role) {
    case "model":
      return "llama";
    case "browser":
      return "browser";
    case "shell":
      return "terminal";
    case "agent":
    case "harness":
      return "lingerx";
    default:
      break;
  }

  if (input.modelKind === "llm" || input.modelKind === "multimodal") {
    return "llama";
  }

  return "process";
}

export const PROCESS_ICON_DISPLAY_NAMES: Readonly<
  Record<ProcessIconKind, string>
> = {
  nodejs: "Node.js",
  bun: "Bun",
  deno: "Deno",
  python: "Python",
  go: "Go",
  rust: "Rust",
  java: "Java",
  ruby: "Ruby",
  php: "PHP",
  lingerx: "LingerX",
  antigravity: "Antigravity",
  openai: "Codex / OpenAI",
  claude: "Claude",
  gemini: "Gemini",
  pi: "Pi Agent",
  opencode: "OpenCode",
  cursor: "Cursor",
  mcp: "MCP Server",
  llama: "Local Model",
  audio_model: "Speech / Audio Model",
  electron: "Electron",
  browser: "Browser",
  terminal: "Terminal / Shell",
  git: "Git",
  ssh: "SSH",
  docker: "Docker",
  database: "Database",
  process: "Process",
};
