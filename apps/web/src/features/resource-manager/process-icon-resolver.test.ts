import { describe, expect, it } from "vitest";

import {
  PROCESS_ICON_DISPLAY_NAMES,
  resolveProcessIcon,
  type ProcessIconKind,
} from "./process-icon-resolver";

describe("resolveProcessIcon", () => {
  it("maps JS/TS/Node ecosystem tools and Windows/macOS paths to nodejs, bun, and deno", () => {
    const nodeCases = [
      { binaryName: "node", name: "node" },
      { binaryName: "C:\\Program Files\\nodejs\\node.exe", name: "node.exe" },
      { name: "nodejs", commandSummary: "/usr/bin/nodejs server.js" },
      { name: "pnpm", commandSummary: "pnpm run dev" },
      { name: "npm", commandSummary: "npm exec vitest" },
      { name: "yarn", commandSummary: "yarn build" },
      { name: "tsx", commandSummary: "tsx scripts/seed.ts" },
      { name: "ts-node", commandSummary: "ts-node src/index.ts" },
      { name: "vite", commandSummary: "node vite --port 5173" },
      { name: "esbuild", commandSummary: "esbuild --service=0.28.0" },
      { name: "next", commandSummary: "node next start" },
      { name: "webpack", commandSummary: "node webpack --watch" },
      { name: "playwright", commandSummary: "node playwright test" },
      {
        name: "vitest",
        commandSummary: "node vitest run",
        runtimeType: "codex",
      },
      { labelKey: "core_service.node_services", name: "node-services" },
      { labelKey: "core_service.web", name: "web" },
    ];
    for (const input of nodeCases) {
      expect(resolveProcessIcon(input), JSON.stringify(input)).toBe("nodejs");
    }

    expect(resolveProcessIcon({ binaryName: "bun", name: "bun" })).toBe("bun");
    expect(resolveProcessIcon({ commandSummary: "bunx vitest" })).toBe("bun");
    expect(resolveProcessIcon({ binaryName: "deno.exe", name: "deno" })).toBe(
      "deno",
    );
  });

  it("maps Python, Go, Rust, Java, Ruby, and PHP runtimes accurately", () => {
    expect(
      resolveProcessIcon({
        binaryName: "python3.12",
        commandSummary: "python3 scripts/eval.py",
      }),
    ).toBe("python");
    expect(
      resolveProcessIcon({
        binaryName: "C:\\Python312\\python.exe",
        name: "python.exe",
      }),
    ).toBe("python");
    expect(
      resolveProcessIcon({ name: "uv", commandSummary: "uv run pytest" }),
    ).toBe("python");
    expect(
      resolveProcessIcon({ name: "pip3", commandSummary: "pip3 install mlx" }),
    ).toBe("python");
    expect(resolveProcessIcon({ name: "mlx" })).toBe("python");

    expect(
      resolveProcessIcon({ name: "go", commandSummary: "go test ./..." }),
    ).toBe("go");
    expect(
      resolveProcessIcon({
        binaryName: "linger-computer-daemon",
        name: "linger-computer-",
      }),
    ).toBe("go");
    expect(resolveProcessIcon({ name: "local-daemon" })).toBe("go");
    expect(
      resolveProcessIcon({ labelKey: "core_service.teamhub", name: "teamhub" }),
    ).toBe("go");

    expect(
      resolveProcessIcon({ name: "cargo", commandSummary: "cargo build" }),
    ).toBe("rust");
    expect(resolveProcessIcon({ binaryName: "rustc", name: "rustc" })).toBe(
      "rust",
    );

    expect(
      resolveProcessIcon({ name: "java", commandSummary: "java -jar app.jar" }),
    ).toBe("java");
    expect(resolveProcessIcon({ name: "gradle" })).toBe("java");
    expect(resolveProcessIcon({ name: "kotlinc" })).toBe("java");

    expect(
      resolveProcessIcon({ name: "ruby", commandSummary: "ruby server.rb" }),
    ).toBe("ruby");
    expect(
      resolveProcessIcon({ name: "php", commandSummary: "php artisan serve" }),
    ).toBe("php");
  });

  it("maps AI agents, providers, and MCP servers while respecting child runtime precedence", () => {
    expect(
      resolveProcessIcon({ name: "codex", commandSummary: "codex exec" }),
    ).toBe("openai");
    expect(
      resolveProcessIcon({ name: "claude", commandSummary: "claude --print" }),
    ).toBe("claude");
    expect(
      resolveProcessIcon({
        name: "antigravity",
        commandSummary: "antigravity run",
      }),
    ).toBe("antigravity");
    expect(
      resolveProcessIcon({ name: "gemini", commandSummary: "gemini-cli" }),
    ).toBe("gemini");
    expect(
      resolveProcessIcon({
        name: "node",
        commandSummary: "node pi-coding-agent --resident",
        runtimeType: "pi",
      }),
    ).toBe("pi");
    expect(resolveProcessIcon({ name: "opencode" })).toBe("opencode");
    expect(
      resolveProcessIcon({
        binaryName: "/Applications/Cursor.app/Contents/MacOS/Cursor",
        name: "Cursor",
      }),
    ).toBe("cursor");
    expect(resolveProcessIcon({ name: "anotherme" })).toBe("lingerx");
    expect(
      resolveProcessIcon({
        name: "node",
        commandSummary: "node mcp-server-git --stdio",
        runtimeType: "claude",
      }),
    ).toBe("mcp");
    expect(
      resolveProcessIcon({
        name: "npx",
        commandSummary: "npx @modelcontextprotocol/server-filesystem .",
      }),
    ).toBe("mcp");

    // Child process spawned under a Codex task MUST keep its own runtime icon.
    expect(
      resolveProcessIcon({
        binaryName: "python3",
        name: "python3",
        commandSummary: "python3 train.py",
        runtimeType: "codex",
        agentId: "Research Analyst",
      }),
    ).toBe("python");
    expect(
      resolveProcessIcon({
        binaryName: "node",
        name: "node",
        commandSummary: "node dist/worker.js",
        runtimeType: "claude",
      }),
    ).toBe("nodejs");

    // Abstract task without a concrete runtime binary falls back to runtimeType.
    expect(
      resolveProcessIcon({
        name: "worker-task",
        role: "agent",
        runtimeType: "codex",
      }),
    ).toBe("openai");
    expect(
      resolveProcessIcon({
        name: "worker-task",
        role: "agent",
        runtimeType: "antigravity",
      }),
    ).toBe("antigravity");
  });

  it("maps local inference servers, audio models, Electron, browsers, shells, and system tools", () => {
    expect(
      resolveProcessIcon({
        name: "llama-server",
        commandSummary: "llama-server --model qwen3",
      }),
    ).toBe("llama");
    expect(
      resolveProcessIcon({ name: "ollama", commandSummary: "ollama serve" }),
    ).toBe("llama");
    expect(
      resolveProcessIcon({
        name: "python3",
        commandSummary: "python3 -m mlx_lm.server --model qwen",
      }),
    ).toBe("llama");
    expect(
      resolveProcessIcon({
        name: "python3",
        commandSummary: "python3 -m vllm.entrypoints.openai.api_server",
      }),
    ).toBe("llama");
    expect(
      resolveProcessIcon({
        name: "whisper-server",
        commandSummary: "whisper-server --model base",
      }),
    ).toBe("audio_model");
    expect(resolveProcessIcon({ modelKind: "tts", name: "Kokoro TTS" })).toBe(
      "audio_model",
    );

    expect(
      resolveProcessIcon({
        labelKey: "core_service.electron_main",
        name: "electron-main-400",
        source: "electron",
      }),
    ).toBe("electron");
    expect(
      resolveProcessIcon({
        binaryName:
          "/Applications/LingerX.app/Contents/Frameworks/Electron Helper (Renderer).app/Contents/MacOS/Electron Helper (Renderer)",
        name: "Electron Helper",
      }),
    ).toBe("electron");

    expect(
      resolveProcessIcon({
        name: "playwright-orphan",
        commandSummary: "chromium --headless",
      }),
    ).toBe("browser");
    expect(
      resolveProcessIcon({
        binaryName:
          "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome Helper",
        name: "Google Chrome He",
      }),
    ).toBe("browser");

    expect(resolveProcessIcon({ name: "-zsh", commandSummary: "zsh -l" })).toBe(
      "terminal",
    );
    expect(resolveProcessIcon({ name: "bash", role: "shell" })).toBe(
      "terminal",
    );
    expect(resolveProcessIcon({ name: "pwsh.exe" })).toBe("terminal");
    expect(resolveProcessIcon({ name: "tmux" })).toBe("terminal");
    expect(resolveProcessIcon({ name: "herdr" })).toBe("terminal");

    expect(
      resolveProcessIcon({ name: "git", commandSummary: "git status" }),
    ).toBe("git");
    expect(
      resolveProcessIcon({ name: "ssh", commandSummary: "ssh prod" }),
    ).toBe("ssh");
    expect(
      resolveProcessIcon({ name: "docker", commandSummary: "docker ps" }),
    ).toBe("docker");
    expect(resolveProcessIcon({ name: "postgres" })).toBe("database");
    expect(resolveProcessIcon({ name: "redis-server" })).toBe("database");
    expect(resolveProcessIcon({ name: "sqlite3" })).toBe("database");
  });

  it("unwraps env/sudo/nice/timeout wrappers and falls back safely for unknown processes", () => {
    expect(
      resolveProcessIcon({
        commandSummary: "env NODE_ENV=test node vitest run",
        name: "env",
      }),
    ).toBe("nodejs");
    expect(
      resolveProcessIcon({
        commandSummary: "sudo nice -n 5 python3 worker.py",
        name: "sudo",
      }),
    ).toBe("python");
    expect(
      resolveProcessIcon({
        commandSummary: "timeout 30s cargo test",
        name: "timeout",
      }),
    ).toBe("rust");

    // Avoid false substring matches (pi in alpine, go in cargo/argon, sh in dashboard).
    expect(resolveProcessIcon({ name: "alpine-helper" })).toBe("process");
    expect(resolveProcessIcon({ name: "argon2-worker" })).toBe("process");
    expect(resolveProcessIcon({ name: "dashboard-sync" })).toBe("process");
    expect(resolveProcessIcon({ name: "" })).toBe("process");

    // Every ProcessIconKind has a non-empty display label.
    const kinds = Object.keys(PROCESS_ICON_DISPLAY_NAMES) as ProcessIconKind[];
    expect(kinds.length).toBeGreaterThanOrEqual(25);
    for (const kind of kinds) {
      expect(PROCESS_ICON_DISPLAY_NAMES[kind].trim().length).toBeGreaterThan(0);
    }
  });
});
