// @vitest-environment jsdom
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { minNvidiaDriverForCuda } from "@linger/service-kit/nvidia-driver";
import { expect, vi } from "vitest";

import type { Language } from "../i18n/language.js";
import { localizePage } from "../i18n/page.js";
import {
  NVIDIA_DRIVER_DOWNLOAD_URL,
  NVIDIA_DRIVER_GUIDE_URL,
  type SetupCommand,
  type SetupLocalAccount,
  type SetupLocalModelsCheck,
  type SetupReason,
  type SetupRuntimeRow,
  type SetupState,
} from "../shared/setup.js";

import { setupMessages } from "./setup.messages.js";

export const shellFile = (name: string) =>
  readFileSync(
    path.join(path.dirname(fileURLToPath(import.meta.url)), name),
    "utf8",
  );
export const rawPage = shellFile("setup.html");
export const messagesRuntime = shellFile("messages.html");
export const PASSWORD = "a-private-password";

export const state = (
  phase: SetupState["localServer"]["phase"],
  account?: SetupLocalAccount,
): SetupState => ({
  platform: "linux",
  version: "1.0.0",
  serverUrl: "http://localhost:3000",
  signedIn: phase === "ready",
  enrolled: phase === "ready",
  displayName: "Desk",
  preventSleep: false,
  openAtLogin: false,
  folders: [],
  localServer: {
    available: true,
    phase,
    message: "",
    steps: ["prepare", "services", "connect", "agents"],
    step: phase === "ready" ? "agents" : "services",
    progress: phase === "ready" ? 1 : 0.5,
    attempt: 1,
    localModels: { state: "unavailable" },
    location: { path: "~/.simplexai", custom: false },
    keys: { composio: false },
    ...(account ? { account } : {}),
  },
});

// A loaded page keeps its timers, including a once-a-second render while
// installing, so a page from an earlier test would redraw its own state into
// the next test's document. Each test stops the previous page's timers first.
let stopPage = () => {};

const compiledSetupPages = new Map<
  Language,
  {
    bodyHtml: string;
    runScript: (
      setIntervalFn: (
        ...args: Parameters<typeof setInterval>
      ) => ReturnType<typeof setInterval>,
      setTimeoutFn: (
        ...args: Parameters<typeof setTimeout>
      ) => ReturnType<typeof setTimeout>,
    ) => void;
  }
>();

function getCompiledSetupPage(language: Language) {
  let cached = compiledSetupPages.get(language);
  if (!cached) {
    // The page as setup-window.ts serves it.
    const page = localizePage(
      rawPage,
      messagesRuntime,
      setupMessages,
      language,
    );
    const [, body] = /<body[^>]*>([\s\S]*)<\/body>/.exec(page)!;
    const [, script] = /<script>([\s\S]*)<\/script>/.exec(body!)!;
    const bodyHtml = body!.replace(/<script>[\s\S]*<\/script>/, "");
    const runScript = new Function("setInterval", "setTimeout", script!) as (
      setIntervalFn: (
        ...args: Parameters<typeof setInterval>
      ) => ReturnType<typeof setInterval>,
      setTimeoutFn: (
        ...args: Parameters<typeof setTimeout>
      ) => ReturnType<typeof setTimeout>,
    ) => void;
    cached = { bodyHtml, runScript };
    compiledSetupPages.set(language, cached);
  }
  return cached;
}

// Loads the setup page with a fake main process, mid-install by default.
export const openPage = async (
  initial: SetupState = state("installing"),
  step = "installing",
  language: Language = "en",
  // How long the welcome's intro plays; none unless a test watches it.
  introMs = 0,
) => {
  stopPage();
  const intervals: ReturnType<typeof setInterval>[] = [];
  const timeouts: ReturnType<typeof setTimeout>[] = [];
  stopPage = () => {
    intervals.forEach(clearInterval);
    timeouts.forEach(clearTimeout);
  };
  const { bodyHtml, runScript } = getCompiledSetupPage(language);
  document.body.innerHTML = bodyHtml;
  let listener: ((next: SetupState) => void) | undefined;
  let current = initial;
  const run = vi.fn(async (_command: SetupCommand) => current);
  // jsdom has no layout, so it has no scrollIntoView; a failed install
  // reveals its actions with it on the next frame.
  Element.prototype.scrollIntoView ??= () => {};
  Object.assign(window, {
    matchMedia: () => ({ matches: true }),
    lingerSetup: {
      introMs,
      nvidiaDriverDownloadUrl: NVIDIA_DRIVER_DOWNLOAD_URL,
      nvidiaDriverGuideUrl: NVIDIA_DRIVER_GUIDE_URL,
      minDriverForCuda: minNvidiaDriverForCuda,
      getState: async () => current,
      onState: (callback: (next: SetupState) => void) => {
        listener = callback;
        return () => {};
      },
      run,
    },
  });
  runScript(
    (...args: Parameters<typeof setInterval>) => {
      const id = setInterval(...args);
      intervals.push(id);
      return id;
    },
    (...args: Parameters<typeof setTimeout>) => {
      const id = setTimeout(...args);
      timeouts.push(id);
      return id;
    },
  );
  await vi.waitFor(() =>
    expect(
      document.querySelector(`section[data-step="${step}"].active`),
    ).not.toBeNull(),
  );
  const push = (next: SetupState) => {
    current = next;
    listener!(next);
  };
  return { run, push };
};

export const $ = (id: string) => document.getElementById(id)!;

export function resetSetupPage(): void {
  stopPage();
}

export function setStopPage(fn: () => void): void {
  stopPage = fn;
}

export const GB = 1024 ** 3;
export type CheckedLocalModels = Extract<
  SetupLocalModelsCheck,
  { state: "checked" }
>;
export const capable: CheckedLocalModels = {
  state: "checked",
  eligible: true,
  memoryBytes: 64 * GB,
  diskFreeBytes: 400 * GB,
  gpu: "RTX 4090",
  model: {
    name: "qwen3-8b",
    downloadBytes: 6 * GB,
    diskBytes: 8 * GB,
    memoryBytes: 12 * GB,
  },
  recommendation: "local-models",
};
export const small: CheckedLocalModels = {
  state: "checked",
  eligible: false,
  memoryBytes: 8 * GB,
  diskFreeBytes: 100 * GB,
  reasons: [{ code: "plan-unavailable" }],
  recommendation: "codex",
};
// The tool's own words, which the page must never show.
export const TOOL_WORDS = "GPU service owners unknown; explicit sharing";
export const reason = (fields: SetupReason): SetupReason =>
  ({ ...fields, message: TOOL_WORDS }) as SetupReason;
// The model fits the hardware, but other programs hold its memory now.
export const held: CheckedLocalModels = {
  state: "checked",
  eligible: false,
  blockedNow: true,
  memoryBytes: 16 * GB,
  diskFreeBytes: 400 * GB,
  model: {
    name: "qwen3-8b",
    downloadBytes: 6 * GB,
    diskBytes: 8 * GB,
    memoryBytes: 12 * GB,
  },
  reasons: [reason({ code: "free-memory-required" })],
  recommendation: "codex",
};
export const welcome = (
  localModels: SetupLocalModelsCheck,
  localServer: Partial<SetupState["localServer"]> = {},
): SetupState => {
  const base = state("idle");
  return {
    ...base,
    localServer: { ...base.localServer, localModels, ...localServer },
  };
};
export const installed = (run: ReturnType<typeof vi.fn>) =>
  run.mock.calls
    .map(([command]) => command as SetupCommand)
    .filter((command) => command.op === "local.start");
// What the computer has of each subscription runtime.
export const row = (
  runtime: SetupRuntimeRow["runtime"],
  fields: Partial<SetupRuntimeRow> = {},
): SetupRuntimeRow => ({
  runtime,
  installed: false,
  signedIn: false,
  state: "idle",
  ...fields,
});
export const rows = (
  claude: Partial<SetupRuntimeRow> = {},
  codex: Partial<SetupRuntimeRow> = {},
  pi: Partial<SetupRuntimeRow> = {},
  antigravity: Partial<SetupRuntimeRow> = {},
) => [
  row("claude", claude),
  row("codex", codex),
  row("pi", pi),
  row("antigravity", antigravity),
];
export const card = (value: string) =>
  document.querySelector<HTMLButtonElement>(
    `.source-card[data-value="${value}"]`,
  )!;
export const runtimeRow = (runtime: string) =>
  document.querySelector<HTMLElement>(
    `.choice.runtime[data-runtime="${runtime}"]`,
  )!;
export const inRow = (runtime: string, selector: string) =>
  runtimeRow(runtime).querySelector<HTMLElement>(selector)!;
export const stage = () =>
  document.querySelector<HTMLElement>('section[data-step="welcome"]')!.dataset
    .stage;
// Picks a source on step 1 and goes on to its settings.
export const open = (value: string) => {
  card(value).click();
  $("source-continue").click();
};
export const button = (id: string) => $(id) as HTMLButtonElement;
