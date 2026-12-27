import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  act,
  fireEvent,
  render,
  renderHook,
  screen,
} from "@testing-library/react";
import { StrictMode } from "react";
import { MemoryRouter } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";

import { clearToasts, getToastsSnapshot } from "@/components/ui/toast-store";
import { TeamHubError } from "@/features/teamhub/teamhub-error";
import { resetLanguageForTest, setLanguage, translate } from "@/i18n/language";
import runtimeSlashZhCn from "@/i18n/locales/lingerx/runtime-slash.zh-CN.json";
import type { TeamHubClient } from "@/features/teamhub/teamhub-client";
import type {
  TeamHubLocalComputerPage,
  TeamHubRoom,
  TeamHubTenantAgent,
} from "@/features/teamhub/teamhub-types";

import { OPEN_COMPOSER_CONTEXT_GAUGE_EVENT } from "../composer-context-gauge";
import { MessageComposer } from "../message-composer";
import {
  findSlashCommandCandidates,
  findSlashCommandQuery,
  type ComposerSlashCommand,
} from "../message-composer-references";
import { roomMessageSender } from "../room-message-sender";
import {
  parseRuntimeSlashSubmission,
  resolveActivePrefixInlineHint,
} from "./parse-runtime-slash-submission";
import {
  buildLayer1RuntimeCatalog,
  buildSessionShortcutCommands,
  LAYER3_UNSUPPORTED_COMMANDS,
} from "./runtime-slash-catalog";
import { RuntimeSlashNoticeBanner } from "./runtime-slash-notice-banner";
import { runtimeSlashMessages } from "./runtime-slash.messages";
import {
  resolveTargetAgentRuntime,
  useRoomRuntimeSlashCommands,
} from "./use-room-runtime-slash-commands";

const FORBIDDEN_DEV_JARGON =
  /\b(?:git|worktree|project|daemon|acp|json-rpc|stop hook|tui|stdin)\b/i;

function makeAntigravityAgent(
  overrides?: Partial<TeamHubTenantAgent>,
): TeamHubTenantAgent {
  return {
    actor: {
      id: "agent-agy-1",
      kind: "agent",
      display_name: "Antigravity",
      tenant_id: "tenant-1",
    },
    agent_type: "general",
    configuration_revision: 1,
    created_at: "2026-12-26T00:00:00Z",
    created_by: {
      id: "human-1",
      kind: "human",
      display_name: "Owner",
      tenant_id: "tenant-1",
    },
    runtime: {
      model: "gemini-4-neon",
      placement: {
        computer_id: "comp-1",
        runtime_type: "antigravity",
        type: "local",
      },
    },
    status: "active",
    tenant_id: "tenant-1",
    visibility_scope: "private",
    ...overrides,
  } as TeamHubTenantAgent;
}

function makeRoom(overrides?: Partial<TeamHubRoom>): TeamHubRoom {
  return {
    created_at: "2026-12-26T00:00:00Z",
    direct_peer: {
      id: "agent-agy-1",
      kind: "agent",
      display_name: "Antigravity",
      tenant_id: "tenant-1",
    },
    id: "room-1",
    kind: "direct",
    name: "Antigravity",
    participation: "member",
    tenant_id: "tenant-1",
    updated_at: "2026-12-26T00:00:00Z",
    ...overrides,
  } as TeamHubRoom;
}

function makeComputer(
  availableCommands?: TeamHubLocalComputerPage["items"][number]["runtimes"][number]["available_commands"],
): TeamHubLocalComputerPage["items"][number] {
  return {
    computer_id: "comp-1",
    display_name: "Mac mini",
    runtimes: [
      {
        available_commands: availableCommands,
        models: [],
        status: "ready",
        type: "antigravity",
      },
    ],
    status: "online",
    upgrade_required: false,
    workspace_grants: [],
  } as unknown as TeamHubLocalComputerPage["items"][number];
}

afterEach(() => {
  clearToasts();
  resetLanguageForTest();
});

describe("runtime-slash copy & i18n discipline", () => {
  it("contains zero developer jargon in English messages and isolated zh-CN shard", () => {
    for (const [key, msg] of Object.entries(runtimeSlashMessages)) {
      const enText = translate(msg, {
        command: "voice",
        duration: "00m 42s",
        name: "custom",
      });
      expect(
        enText,
        `English message ${key} contains forbidden jargon`,
      ).not.toMatch(FORBIDDEN_DEV_JARGON);
      const zhEntry = (
        runtimeSlashZhCn.runtimeSlashLingerx as Record<string, unknown>
      )[key];
      expect(
        zhEntry,
        `Missing zh-CN shard translation for ${key}`,
      ).toBeDefined();
      expect(
        String(zhEntry),
        `Chinese message ${key} contains forbidden jargon`,
      ).not.toMatch(FORBIDDEN_DEV_JARGON);
    }
  });
});

describe("findSlashCommandQuery (single & chained leading prefix)", () => {
  it("matches single leading queries cleanly and omits precedingCommands for backward compatibility", () => {
    expect(findSlashCommandQuery("/", 1)).toEqual({
      start: 0,
      end: 1,
      query: "",
    });
    expect(findSlashCommandQuery("/go", 3)).toEqual({
      start: 0,
      end: 3,
      query: "go",
    });
  });

  it("matches chained leading slash queries while rejecting paths and mid-sentence slashes", () => {
    expect(findSlashCommandQuery("/plan /gr", 9)).toEqual({
      start: 6,
      end: 9,
      query: "gr",
      precedingCommands: ["plan"],
    });
    expect(findSlashCommandQuery("/plan /grill-me /", 17)).toEqual({
      start: 16,
      end: 17,
      query: "",
      precedingCommands: ["plan", "grill-me"],
    });

    // Negative cases: filesystem paths, URLs, mid-sentence slashes, non-command prefixes.
    expect(findSlashCommandQuery("/etc/hosts", 10)).toBeNull();
    expect(findSlashCommandQuery("check /etc/hosts", 16)).toBeNull();
    expect(findSlashCommandQuery("/plan /etc/hosts", 16)).toBeNull();
    expect(findSlashCommandQuery("hello /goal", 11)).toBeNull();
    expect(findSlashCommandQuery("/plan foo /gr", 13)).toBeNull();
    expect(findSlashCommandQuery("/a /b /c /d /e /f /g /h /i", 26)).toBeNull();
  });

  it("filters chained candidates to unused prefix-mode commands only", () => {
    const commands: readonly ComposerSlashCommand[] = [
      {
        id: "runtime:plan",
        command: "/plan",
        title: "Plan first",
        description: "Draft a plan",
        mode: "prefix",
        section: "engine",
        onSelect: vi.fn(),
      },
      {
        id: "runtime:grill-me",
        command: "/grill-me",
        title: "Clarify by questions",
        description: "Interview step by step",
        mode: "prefix",
        section: "engine",
        onSelect: vi.fn(),
      },
      {
        id: "btw",
        command: "/btw",
        title: "Side Cabin",
        description: "Private question",
        mode: "action",
        section: "room",
        onSelect: vi.fn(),
      },
    ];
    const query = findSlashCommandQuery("/plan /", 7);
    const candidates = findSlashCommandCandidates(query, commands);
    expect(candidates.map((item) => item.command)).toEqual(["/grill-me"]);
  });
});

describe("buildLayer1RuntimeCatalog (dynamic fusion, exclusions, Everyday vs Engineering)", () => {
  it("fuses advertised available_commands with static metadata, adds dynamic skills, and enforces exclusions", () => {
    const catalog = buildLayer1RuntimeCatalog({
      availableCommands: [
        { name: "goal", description: "raw daemon goal" },
        { name: "btw", description: "must never leak" },
        { name: "skills", description: "must never leak" },
        { name: "usage", description: "must never leak" },
        { name: "model", description: "layer 2 native only" },
        { name: "exit", description: "layer 3 CLI only" },
        {
          name: "deploy-staging",
          description: "Deploy staging preview build",
          input: { hint: "Branch or release tag" },
        },
        { name: "goal", description: "duplicate ignored" },
      ],
      runtimeType: "antigravity",
      simpleMode: false,
      t: translate,
    });

    expect([...catalog.allowedNames]).toEqual(["goal", "deploy-staging"]);
    expect(catalog.menuCommands.map((cmd) => cmd.command)).toEqual([
      "/goal",
      "/deploy-staging",
    ]);
    // Static copy enriches `/goal`.
    expect(catalog.menuCommands[0]?.description).toBe(
      "Keep working until the goal is verified done",
    );
    // Dynamic workspace skill carries advertised description and hint.
    expect(catalog.menuCommands[1]?.description).toBe(
      "Deploy staging preview build",
    );
    expect(catalog.menuCommands[1]?.hint).toBe("Branch or release tag");
    expect(catalog.menuCommands[1]?.mode).toBe("prefix");
    expect(catalog.menuCommands[1]?.section).toBe("engine");
  });

  it("falls back to static Antigravity catalog when available_commands is absent and hides for non-Antigravity", () => {
    const agyEveryday = buildLayer1RuntimeCatalog({
      runtimeType: "antigravity",
      simpleMode: true,
      t: translate,
    });
    expect(agyEveryday.menuCommands.map((cmd) => cmd.command)).toEqual([
      "/goal",
      "/plan",
      "/compact",
      "/browser",
    ]);

    const agyEngineering = buildLayer1RuntimeCatalog({
      runtimeType: "antigravity",
      simpleMode: false,
      t: translate,
    });
    expect(agyEngineering.menuCommands.map((cmd) => cmd.command)).toEqual([
      "/goal",
      "/plan",
      "/compact",
      "/browser",
      "/grill-me",
      "/schedule",
      "/swarm",
      "/teamwork",
      "/boost",
      "/learn",
      "/run-workflow",
      "/agy-customizations",
      "/antigravity-guide",
    ]);
    expect(
      agyEngineering.menuCommands.find((cmd) => cmd.command === "/swarm")
        ?.badge,
    ).toBe("quotaHeavy");
    expect(
      agyEngineering.menuCommands.find((cmd) => cmd.command === "/teamwork")
        ?.badge,
    ).toBe("paidPlanOnly");
    expect(
      agyEngineering.menuCommands.find((cmd) => cmd.command === "/boost")
        ?.badge,
    ).toBe("paidPlanOnly");

    const codexCatalog = buildLayer1RuntimeCatalog({
      runtimeType: "codex",
      simpleMode: false,
      t: translate,
    });
    expect(codexCatalog.menuCommands).toEqual([]);
    expect(codexCatalog.allowedNames.size).toBe(0);
  });

  it("hides Engineering-only session shortcuts in Everyday Mode and enforces Voice UI risk rules", () => {
    const noopHandlers = {
      onClear: vi.fn(),
      onCompact: vi.fn(),
      onContext: vi.fn(),
      onDiff: vi.fn(),
      onEffort: vi.fn(),
      onModel: vi.fn(),
      onNew: vi.fn(),
      onUsage: vi.fn(),
    };

    const everyday = buildSessionShortcutCommands({
      handlers: noopHandlers,
      includeCompactInSession: true,
      simpleMode: true,
      t: translate,
    });
    expect(everyday.map((c) => c.command)).toEqual(["/compact"]);

    const engineering = buildSessionShortcutCommands({
      handlers: noopHandlers,
      includeCompactInSession: true,
      simpleMode: false,
      t: translate,
    });
    const byCmd = new Map(engineering.map((c) => [c.command, c]));
    expect(byCmd.get("/clear")?.voiceRisk).toBe("never");
    expect(byCmd.get("/new")?.voiceRisk).toBe("never");
    expect(byCmd.get("/compact")?.voiceRisk).toBe("never");
    // Read-only / UI-open controls MUST omit voiceRisk="never".
    expect(byCmd.get("/context")?.voiceRisk).toBeUndefined();
    expect(byCmd.get("/model")?.voiceRisk).toBeUndefined();
    expect(byCmd.get("/effort")?.voiceRisk).toBeUndefined();
    expect(byCmd.get("/usage")?.voiceRisk).toBeUndefined();
    expect(byCmd.get("/diff")?.voiceRisk).toBeUndefined();
  });

  it("ignores malformed non-string available_commands entries without crashing under StrictMode (#2620)", async () => {
    const malformedCommands = [
      null,
      42,
      { name: 123 },
      { name: "custom-cmd", description: 12345, input: { hint: 999 } },
      {
        name: "bad-input-shape",
        description: "  Valid description  ",
        input: "not-an-object",
      },
    ] as unknown as TeamHubLocalComputerPage["items"][number]["runtimes"][number]["available_commands"];

    const catalog = buildLayer1RuntimeCatalog({
      availableCommands: malformedCommands,
      runtimeType: "antigravity",
      simpleMode: false,
      t: translate,
    });

    expect([...catalog.allowedNames]).toEqual([
      "custom-cmd",
      "bad-input-shape",
    ]);
    expect(catalog.menuCommands.map((cmd) => cmd.command)).toEqual([
      "/custom-cmd",
      "/bad-input-shape",
    ]);
    expect(catalog.menuCommands[0]?.description).toBe(
      translate(runtimeSlashMessages.dynamicCommandFallbackDescription, {
        name: "custom-cmd",
      }),
    );
    expect(catalog.menuCommands[0]?.hint).toBe(
      translate(runtimeSlashMessages.dynamicCommandFallbackHint, {
        name: "custom-cmd",
      }),
    );
    expect(catalog.menuCommands[1]?.description).toBe("Valid description");
    expect(catalog.menuCommands[1]?.hint).toBe(
      translate(runtimeSlashMessages.dynamicCommandFallbackHint, {
        name: "bad-input-shape",
      }),
    );

    render(
      <StrictMode>
        <MessageComposer
          onSend={vi.fn()}
          slashCommands={catalog.menuCommands}
        />
      </StrictMode>,
    );
    const editor = screen.getByRole<HTMLTextAreaElement>("textbox");
    fireEvent.change(editor, {
      target: { value: "/custom", selectionStart: 7 },
    });
    expect(
      await screen.findByRole("option", { name: /\/custom-cmd/i }),
    ).toBeVisible();
  });
});

describe("parseRuntimeSlashSubmission", () => {
  const allowed = new Set([
    "goal",
    "plan",
    "compact",
    "browser",
    "grill-me",
    "swarm",
  ]);

  it("routes single and chained Layer 1 commands to structured runtime_directives", () => {
    expect(
      parseRuntimeSlashSubmission({
        allowedLayer1Commands: allowed,
        body: "/goal Fix failing tests",
        targetRuntime: "antigravity",
      }),
    ).toEqual({
      kind: "layer1_passthrough",
      runtime: "antigravity",
      commands: ["goal"],
      promptBody: "Fix failing tests",
    });

    expect(
      parseRuntimeSlashSubmission({
        allowedLayer1Commands: allowed,
        body: "/plan /grill-me Design auth retry queue",
        targetRuntime: "antigravity",
      }),
    ).toEqual({
      kind: "layer1_passthrough",
      runtime: "antigravity",
      commands: ["plan", "grill-me"],
      promptBody: "Design auth retry queue",
    });

    // Preserves filesystem paths that follow a valid command.
    expect(
      parseRuntimeSlashSubmission({
        allowedLayer1Commands: allowed,
        body: "/plan /etc/hosts",
        targetRuntime: "antigravity",
      }),
    ).toEqual({
      kind: "layer1_passthrough",
      runtime: "antigravity",
      commands: ["plan"],
      promptBody: "/etc/hosts",
    });
  });

  it("splits /compact between Layer 2 (bare) and Layer 1 chained passthrough (with args on Antigravity)", () => {
    expect(
      parseRuntimeSlashSubmission({
        allowedLayer1Commands: allowed,
        body: "/compact",
        targetRuntime: "antigravity",
      }),
    ).toEqual({
      kind: "layer2_action",
      command: "compact",
      remainder: "",
    });

    expect(
      parseRuntimeSlashSubmission({
        allowedLayer1Commands: allowed,
        body: "  /compact   ",
        targetRuntime: "antigravity",
      }),
    ).toEqual({
      kind: "layer2_action",
      command: "compact",
      remainder: "",
    });

    expect(
      parseRuntimeSlashSubmission({
        allowedLayer1Commands: allowed,
        body: "/compact Keep API findings",
        targetRuntime: "antigravity",
      }),
    ).toEqual({
      kind: "layer1_passthrough",
      runtime: "antigravity",
      commands: ["compact"],
      promptBody: "Keep API findings",
    });

    // Chained commands starting with `/compact` preserve all valid Layer 1 commands.
    expect(
      parseRuntimeSlashSubmission({
        allowedLayer1Commands: allowed,
        body: "/compact /plan Keep API findings",
        targetRuntime: "antigravity",
      }),
    ).toEqual({
      kind: "layer1_passthrough",
      runtime: "antigravity",
      commands: ["compact", "plan"],
      promptBody: "Keep API findings",
    });

    expect(
      parseRuntimeSlashSubmission({
        allowedLayer1Commands: allowed,
        body: "/compact /plan /grill-me Design auth",
        targetRuntime: "antigravity",
      }),
    ).toEqual({
      kind: "layer1_passthrough",
      runtime: "antigravity",
      commands: ["compact", "plan", "grill-me"],
      promptBody: "Design auth",
    });

    // Deduplicates repeated `/compact` while preserving subsequent chained commands.
    expect(
      parseRuntimeSlashSubmission({
        allowedLayer1Commands: allowed,
        body: "/compact /compact /plan Design auth",
        targetRuntime: "antigravity",
      }),
    ).toEqual({
      kind: "layer1_passthrough",
      runtime: "antigravity",
      commands: ["compact", "plan"],
      promptBody: "Design auth",
    });

    // Real filesystem paths after `/compact` are preserved in promptBody.
    expect(
      parseRuntimeSlashSubmission({
        allowedLayer1Commands: allowed,
        body: "/compact /etc/hosts check file",
        targetRuntime: "antigravity",
      }),
    ).toEqual({
      kind: "layer1_passthrough",
      runtime: "antigravity",
      commands: ["compact"],
      promptBody: "/etc/hosts check file",
    });

    // Excluded commands like `/usage` are never chained into Layer 1 commands.
    expect(
      parseRuntimeSlashSubmission({
        allowedLayer1Commands: allowed,
        body: "/compact /usage foo",
        targetRuntime: "antigravity",
      }),
    ).toEqual({
      kind: "layer1_passthrough",
      runtime: "antigravity",
      commands: ["compact"],
      promptBody: "/usage foo",
    });

    // Non-Antigravity runtime without Layer 1 compact keeps `/compact ...` on Layer 2.
    expect(
      parseRuntimeSlashSubmission({
        allowedLayer1Commands: new Set(),
        body: "/compact /plan keep auth schema decisions",
        targetRuntime: "codex",
      }),
    ).toEqual({
      kind: "layer2_action",
      command: "compact",
      remainder: "/plan keep auth schema decisions",
    });
  });

  it("routes Layer 2 native actions and all 36 Layer 3 CLI-only commands without sending to LLM", () => {
    for (const cmd of [
      "model",
      "effort",
      "context",
      "usage",
      "clear",
      "new",
      "diff",
    ]) {
      expect(
        parseRuntimeSlashSubmission({
          allowedLayer1Commands: allowed,
          body: `/${cmd}`,
          targetRuntime: "antigravity",
        }),
      ).toEqual({
        kind: "layer2_action",
        command: cmd,
        remainder: "",
      });
    }

    expect(LAYER3_UNSUPPORTED_COMMANDS.size).toBe(36);
    for (const [cmd, category] of LAYER3_UNSUPPORTED_COMMANDS) {
      expect(
        parseRuntimeSlashSubmission({
          allowedLayer1Commands: allowed,
          body: `/${cmd}`,
          targetRuntime: "antigravity",
        }),
      ).toEqual({
        kind: "layer3_unsupported",
        command: cmd,
        guidanceCategory: category,
      });
    }
  });

  it("keeps plain messages and filesystem paths as plain_message", () => {
    expect(
      parseRuntimeSlashSubmission({
        allowedLayer1Commands: allowed,
        body: "/etc/hosts needs review",
        targetRuntime: "antigravity",
      }),
    ).toEqual({ kind: "plain_message" });
    expect(
      parseRuntimeSlashSubmission({
        allowedLayer1Commands: allowed,
        body: "Please check /goal later",
        targetRuntime: "antigravity",
      }),
    ).toEqual({ kind: "plain_message" });
  });
});

describe("MessageComposer prefix insertion, chained completion & inline hint", () => {
  it("inserts prefix commands losslessly, preserves chained commands & trailing text, and renders inline hint", async () => {
    const agyCatalog = buildLayer1RuntimeCatalog({
      runtimeType: "antigravity",
      simpleMode: false,
      t: translate,
    });
    const sessionShortcuts = buildSessionShortcutCommands({
      handlers: {
        onClear: vi.fn(),
        onCompact: vi.fn(),
        onContext: vi.fn(),
        onDiff: vi.fn(),
        onEffort: vi.fn(),
        onModel: vi.fn(),
        onNew: vi.fn(),
        onUsage: vi.fn(),
      },
      includeCompactInSession: false,
      simpleMode: false,
      t: translate,
    });
    const slashCommands = [...agyCatalog.menuCommands, ...sessionShortcuts];

    render(<MessageComposer onSend={vi.fn()} slashCommands={slashCommands} />);
    const editor = screen.getByRole<HTMLTextAreaElement>("textbox");

    // 1. Typing `/go` opens grouped palette; prefix option omits data-voice-risk="never".
    fireEvent.change(editor, { target: { value: "/go", selectionStart: 3 } });
    const goalOption = await screen.findByRole("option", { name: /\/goal/i });
    expect(goalOption).not.toHaveAttribute("data-voice-risk");
    fireEvent.click(goalOption);
    expect(editor).toHaveValue("/goal ");
    expect(document.activeElement).toBe(editor);
    expect(screen.getByTestId("composer-prefix-inline-hint")).toHaveTextContent(
      "Describe your final goal and acceptance criteria",
    );

    // 2. Chained prefix: `/plan /gr` -> selects `/grill-me` -> `/plan /grill-me `.
    fireEvent.change(editor, {
      target: { value: "/plan /gr", selectionStart: 9 },
    });
    const grillOption = await screen.findByRole("option", {
      name: /\/grill-me/i,
    });
    expect(grillOption).toBeVisible();
    expect(screen.queryByRole("option", { name: /\/plan/i })).toBeNull();
    expect(screen.queryByRole("option", { name: /\/model/i })).toBeNull();
    fireEvent.keyDown(editor, { key: "Enter" });
    expect(editor).toHaveValue("/plan /grill-me ");
    expect(screen.getByTestId("composer-prefix-inline-hint")).toHaveTextContent(
      "Topic to clarify with questions",
    );

    // 3. Lossless splice with existing trailing text (no double space, no wipe).
    fireEvent.change(editor, {
      target: { value: "/go Fix failing tests", selectionStart: 3 },
    });
    const goalAgain = await screen.findByRole("option", { name: /\/goal/i });
    fireEvent.click(goalAgain);
    expect(editor).toHaveValue("/goal Fix failing tests");

    // 4. Verify `/clear` carries data-voice-risk="never" while `/model` omits it.
    fireEvent.change(editor, { target: { value: "/", selectionStart: 1 } });
    const clearOption = await screen.findByRole("option", { name: /\/clear/i });
    const modelOption = screen.getByRole("option", { name: /\/model/i });
    expect(clearOption).toHaveAttribute("data-voice-risk", "never");
    expect(modelOption).not.toHaveAttribute("data-voice-risk");
  });

  it("localizes slash menu sections, Everyday Mode labels, and Layer 3 guidance in zh-CN from isolated shard", async () => {
    await setLanguage("zh-CN");
    const agyCatalog = buildLayer1RuntimeCatalog({
      runtimeType: "antigravity",
      simpleMode: true,
      t: translate,
    });
    render(
      <MessageComposer
        onSend={vi.fn()}
        slashCommands={agyCatalog.menuCommands}
      />,
    );
    const zh = runtimeSlashZhCn.runtimeSlashLingerx;
    const editor = screen.getByRole<HTMLTextAreaElement>("textbox");
    fireEvent.change(editor, { target: { value: "/", selectionStart: 1 } });
    expect(
      (await screen.findAllByText(zh.sectionEngineModes)).length,
    ).toBeGreaterThanOrEqual(1);
    expect(screen.getByRole("option", { name: /\/goal/i })).toHaveTextContent(
      zh.cmdGoalTitle,
    );
    expect(
      screen.getByRole("option", { name: /\/browser/i }),
    ).toHaveTextContent(zh.cmdBrowserTitle);
    expect(
      resolveActivePrefixInlineHint("/goal ", agyCatalog.menuCommands),
    ).toBe(zh.cmdGoalHint);
  });
});

describe("useRoomRuntimeSlashCommands & RoomMessageSender wire integration", () => {
  it("resolves target agent runtime, handles Layer 2 actions, confirmation banner, and Layer 3 guidance", () => {
    const queryClient = new QueryClient();
    const agyAgent = makeAntigravityAgent();
    const room = makeRoom();
    const openModelSwitcher = vi.fn();
    const openContextSpy = vi.fn();
    window.addEventListener(OPEN_COMPOSER_CONTEXT_GAUGE_EVENT, openContextSpy);

    const postMock = vi.fn().mockResolvedValue({
      data: { id: "side-chat-1" },
      error: undefined,
    });
    const client = {
      api: { POST: postMock },
    } as unknown as TeamHubClient;

    const wrapper = ({ children }: { children: React.ReactNode }) => (
      <QueryClientProvider client={queryClient}>
        <MemoryRouter>{children}</MemoryRouter>
      </QueryClientProvider>
    );

    const { result } = renderHook(
      () =>
        useRoomRuntimeSlashCommands({
          activeSteerableAgentId: null,
          agentRegistrations: new Map([[agyAgent.actor.id, agyAgent]]),
          agentWorking: false,
          client,
          currentActorId: "human-1",
          directAgentRegistration: agyAgent,
          focusComposer: vi.fn(),
          localComputers: [makeComputer()],
          localJuryEnabled: false,
          navigate: vi.fn(),
          openJuryDialog: vi.fn(),
          openManageSkills: vi.fn(),
          openModelSwitcher,
          queryClient,
          room,
          roomId: "room-1",
          roomMembers: [{ actor: agyAgent.actor }],
          simpleMode: false,
          tenantId: "tenant-1",
        }),
      { wrapper },
    );

    // `/model` opens DirectAgentModelSwitch cleanly.
    act(() => {
      result.current.executeLayer2Action("model", "");
    });
    expect(openModelSwitcher).toHaveBeenCalledTimes(1);

    // `/context` dispatches OPEN_COMPOSER_CONTEXT_GAUGE_EVENT.
    act(() => {
      result.current.executeLayer2Action("context", "");
    });
    expect(openContextSpy).toHaveBeenCalledTimes(1);

    // `/clear` asks for confirmation instead of silently resetting context.
    act(() => {
      result.current.executeLayer2Action("clear", "");
    });
    expect(result.current.notice).toEqual({
      kind: "confirm_fresh_chat",
      pending: false,
    });

    // Render confirmation banner and verify Voice UI Bridge markers.
    const { unmount } = render(
      <MemoryRouter>
        <RuntimeSlashNoticeBanner
          notice={result.current.notice!}
          onConfirmFreshChat={result.current.confirmFreshChat}
          onDismiss={result.current.dismissNotice}
        />
      </MemoryRouter>,
    );
    expect(
      screen.getByTestId("runtime-slash-fresh-chat-confirm"),
    ).toHaveAttribute("data-voice-risk", "never");
    expect(
      screen.getByTestId("runtime-slash-fresh-chat-cancel"),
    ).toHaveAttribute("data-voice-close", "");
    unmount();

    // Layer 3 `/voice` shows gentle guidance notice without sending to LLM.
    act(() => {
      result.current.showLayer3Guidance("voice", "voice");
    });
    expect(result.current.notice).toEqual({
      kind: "info",
      message:
        "/voice is not needed here — use the microphone button in the composer to start voice input.",
    });

    window.removeEventListener(
      OPEN_COMPOSER_CONTEXT_GAUGE_EVENT,
      openContextSpy,
    );
  });

  it("emits runtime_directives on POST /v0/rooms/{roomId}/messages only when directives are present", async () => {
    const postSpy = vi.fn().mockResolvedValue({
      data: {
        author: {
          display_name: "Owner",
          id: "human-1",
          kind: "human",
          tenant_id: "tenant-1",
        },
        created_at: "2026-12-26T00:00:00Z",
        id: "msg-1",
        raw_message: "/goal Fix tests",
        room_id: "room-1",
        segments: [{ content: "/goal Fix tests", type: "text" }],
        seq: 1,
        tenant_id: "tenant-1",
      },
      error: undefined,
    });
    const fakeClient = {
      api: {
        DELETE: vi.fn(),
        POST: postSpy,
      },
      uploadMessageAttachment: vi.fn(),
    } as unknown as TeamHubClient;

    const sender = roomMessageSender(fakeClient);
    await sender.createMessage({
      attachments: [],
      body: "/plan /grill-me Design auth retry queue",
      idempotencyKey: "idem-1",
      mentions: [],
      roomId: "room-1",
      runtimeDirectives: {
        commands: ["plan", "grill-me"],
        prompt_body: "Design auth retry queue",
        runtime: "antigravity",
      },
    });

    expect(postSpy).toHaveBeenCalledWith(
      "/v0/rooms/{roomId}/messages",
      expect.objectContaining({
        body: expect.objectContaining({
          runtime_directives: {
            commands: ["plan", "grill-me"],
            prompt_body: "Design auth retry queue",
            runtime: "antigravity",
          },
        }),
      }),
    );

    // Plain messages omit `runtime_directives` completely.
    await sender.createMessage({
      attachments: [],
      body: "Hello world",
      idempotencyKey: "idem-2",
      mentions: [],
      roomId: "room-1",
    });
    const secondCallBody = postSpy.mock.calls[1]?.[1]?.body as Record<
      string,
      unknown
    >;
    expect(secondCallBody).not.toHaveProperty("runtime_directives");
  });

  it("resolves target agent runtime in a group room when an Antigravity agent is mentioned", () => {
    const agyAgent = makeAntigravityAgent();
    const codexAgent = makeAntigravityAgent({
      actor: {
        created_at: "2026-12-26T00:00:00Z",
        display_name: "Codex",
        id: "agent-codex-1",
        kind: "agent",
        tenant_id: "tenant-1",
      },
      runtime: {
        model: "gpt-5",
        placement: {
          computer_id: "comp-1",
          runtime_type: "codex",
          type: "local",
        },
      },
    });

    const resolved = resolveTargetAgentRuntime({
      agentRegistrations: new Map([
        [agyAgent.actor.id, agyAgent],
        [codexAgent.actor.id, codexAgent],
      ]),
      localComputers: [makeComputer([{ name: "goal" }, { name: "plan" }])],
      mentionedAgents: [agyAgent.actor],
      roomMembers: [{ actor: agyAgent.actor }, { actor: codexAgent.actor }],
    });
    expect(resolved.runtimeType).toBe("antigravity");
    expect(resolved.availableCommands).toEqual([
      { name: "goal" },
      { name: "plan" },
    ]);
  });

  it("clears notices and pending confirmation when tenantId changes even with the same roomId", () => {
    const queryClient = new QueryClient();
    const agyAgent = makeAntigravityAgent();
    const room = makeRoom();
    const client = {
      api: { POST: vi.fn() },
    } as unknown as TeamHubClient;
    const wrapper = ({ children }: { children: React.ReactNode }) => (
      <QueryClientProvider client={queryClient}>
        <MemoryRouter>{children}</MemoryRouter>
      </QueryClientProvider>
    );

    const { result, rerender } = renderHook(
      ({ roomId, tenantId }: { roomId: string; tenantId: string }) =>
        useRoomRuntimeSlashCommands({
          activeSteerableAgentId: null,
          agentRegistrations: new Map([[agyAgent.actor.id, agyAgent]]),
          agentWorking: false,
          client,
          currentActorId: "human-1",
          directAgentRegistration: agyAgent,
          focusComposer: vi.fn(),
          localComputers: [makeComputer()],
          localJuryEnabled: false,
          navigate: vi.fn(),
          openJuryDialog: vi.fn(),
          openManageSkills: vi.fn(),
          openModelSwitcher: vi.fn(),
          queryClient,
          room: { ...room, id: roomId, tenant_id: tenantId },
          roomId,
          roomMembers: [{ actor: agyAgent.actor }],
          simpleMode: false,
          tenantId,
        }),
      {
        initialProps: { roomId: "room-shared", tenantId: "tenant-1" },
        wrapper,
      },
    );

    act(() => {
      result.current.executeLayer2Action("clear", "");
    });
    expect(result.current.notice).toEqual({
      kind: "confirm_fresh_chat",
      pending: false,
    });

    // Switch tenant with the same roomId -> clears pending fresh-chat confirmation.
    rerender({ roomId: "room-shared", tenantId: "tenant-2" });
    expect(result.current.notice).toBeNull();

    // Also clears Layer 3 info notices on tenant switch.
    act(() => {
      result.current.showLayer3Guidance("config", "settings");
    });
    expect(result.current.notice?.kind).toBe("info");
    rerender({ roomId: "room-shared", tenantId: "tenant-3" });
    expect(result.current.notice).toBeNull();
  });

  it("suppresses stale confirmFreshChat navigation and error notices across room/tenant switches and unmount", async () => {
    const queryClient = new QueryClient();
    const agyAgent = makeAntigravityAgent();
    const room = makeRoom();
    const navigate = vi.fn();

    let resolveFirst!: (val: {
      data: { id: string };
      error: undefined;
    }) => void;
    let rejectSecond!: (err: unknown) => void;
    let resolveThird!: (val: {
      data: { id: string };
      error: undefined;
    }) => void;

    const postMock = vi
      .fn()
      .mockImplementationOnce(
        () =>
          new Promise<{ data: { id: string }; error: undefined }>((resolve) => {
            resolveFirst = resolve;
          }),
      )
      .mockImplementationOnce(
        () =>
          new Promise((_, reject) => {
            rejectSecond = reject;
          }),
      )
      .mockImplementationOnce(
        () =>
          new Promise<{ data: { id: string }; error: undefined }>((resolve) => {
            resolveThird = resolve;
          }),
      );

    const client = {
      api: { POST: postMock },
    } as unknown as TeamHubClient;
    const wrapper = ({ children }: { children: React.ReactNode }) => (
      <QueryClientProvider client={queryClient}>
        <MemoryRouter>{children}</MemoryRouter>
      </QueryClientProvider>
    );

    const { result, rerender, unmount } = renderHook(
      ({ roomId, tenantId }: { roomId: string; tenantId: string }) =>
        useRoomRuntimeSlashCommands({
          activeSteerableAgentId: null,
          agentRegistrations: new Map([[agyAgent.actor.id, agyAgent]]),
          agentWorking: false,
          client,
          currentActorId: "human-1",
          directAgentRegistration: agyAgent,
          focusComposer: vi.fn(),
          localComputers: [makeComputer()],
          localJuryEnabled: false,
          navigate,
          openJuryDialog: vi.fn(),
          openManageSkills: vi.fn(),
          openModelSwitcher: vi.fn(),
          queryClient,
          room: { ...room, id: roomId, tenant_id: tenantId },
          roomId,
          roomMembers: [{ actor: agyAgent.actor }],
          simpleMode: false,
          tenantId,
        }),
      {
        initialProps: { roomId: "room-a", tenantId: "tenant-1" },
        wrapper,
      },
    );

    // 1. Start fresh chat in Room A, switch to Room B before resolve -> no navigate hijack.
    act(() => {
      result.current.confirmFreshChat();
    });
    expect(result.current.notice).toEqual({
      kind: "confirm_fresh_chat",
      pending: true,
    });
    rerender({ roomId: "room-b", tenantId: "tenant-1" });
    expect(result.current.notice).toBeNull();

    await act(async () => {
      resolveFirst({ data: { id: "side-chat-a" }, error: undefined });
      await Promise.resolve();
    });
    expect(navigate).not.toHaveBeenCalled();
    expect(result.current.notice).toBeNull();

    // 2. Start fresh chat in Tenant 1, switch to Tenant 2 before reject -> no error bleed.
    act(() => {
      result.current.confirmFreshChat();
    });
    rerender({ roomId: "room-b", tenantId: "tenant-2" });
    await act(async () => {
      rejectSecond(new Error("boom"));
      await Promise.resolve();
    });
    expect(navigate).not.toHaveBeenCalled();
    expect(result.current.notice).toBeNull();

    // 3. Start fresh chat then unmount before resolve -> no navigate call after unmount.
    act(() => {
      result.current.confirmFreshChat();
    });
    unmount();
    await act(async () => {
      resolveThird({ data: { id: "side-chat-unmounted" }, error: undefined });
      await Promise.resolve();
    });
    expect(navigate).not.toHaveBeenCalled();
  });

  it("suppresses stale handleCompact notices and completion toasts across room/tenant switches", async () => {
    const queryClient = new QueryClient();
    const agyAgent = makeAntigravityAgent();
    const room = makeRoom();

    let resolveFirst!: (val: {
      data: { status: "compacted" };
      error: undefined;
    }) => void;
    let rejectSecond!: (err: unknown) => void;
    let resolveThird!: (val: {
      data: { status: "nothing_to_compact" };
      error: undefined;
    }) => void;

    const postMock = vi
      .fn()
      .mockImplementationOnce(
        () =>
          new Promise<{ data: { status: "compacted" }; error: undefined }>(
            (resolve) => {
              resolveFirst = resolve;
            },
          ),
      )
      .mockImplementationOnce(
        () =>
          new Promise((_, reject) => {
            rejectSecond = reject;
          }),
      )
      .mockImplementationOnce(
        () =>
          new Promise<{
            data: { status: "nothing_to_compact" };
            error: undefined;
          }>((resolve) => {
            resolveThird = resolve;
          }),
      );

    const client = {
      api: { POST: postMock },
    } as unknown as TeamHubClient;
    const wrapper = ({ children }: { children: React.ReactNode }) => (
      <QueryClientProvider client={queryClient}>
        <MemoryRouter>{children}</MemoryRouter>
      </QueryClientProvider>
    );

    const { result, rerender } = renderHook(
      ({ roomId, tenantId }: { roomId: string; tenantId: string }) =>
        useRoomRuntimeSlashCommands({
          activeSteerableAgentId: null,
          agentRegistrations: new Map([[agyAgent.actor.id, agyAgent]]),
          agentWorking: false,
          client,
          currentActorId: "human-1",
          directAgentRegistration: agyAgent,
          focusComposer: vi.fn(),
          localComputers: [makeComputer()],
          localJuryEnabled: false,
          navigate: vi.fn(),
          openJuryDialog: vi.fn(),
          openManageSkills: vi.fn(),
          openModelSwitcher: vi.fn(),
          queryClient,
          room: { ...room, id: roomId, tenant_id: tenantId },
          roomId,
          roomMembers: [{ actor: agyAgent.actor }],
          simpleMode: false,
          tenantId,
        }),
      {
        initialProps: { roomId: "room-a", tenantId: "tenant-1" },
        wrapper,
      },
    );

    // 1. Compact in Room A, switch to Room B before resolve -> no stale completion toast.
    act(() => {
      result.current.executeLayer2Action("compact", "");
    });
    clearToasts();
    rerender({ roomId: "room-b", tenantId: "tenant-1" });

    await act(async () => {
      resolveFirst({ data: { status: "compacted" }, error: undefined });
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(result.current.notice).toBeNull();
    expect(getToastsSnapshot()).toEqual([]);

    // 2. Compact in Tenant 1, switch to Tenant 2 before reject -> no raw error bleed.
    act(() => {
      result.current.executeLayer2Action("compact", "");
    });
    rerender({ roomId: "room-b", tenantId: "tenant-2" });

    await act(async () => {
      rejectSecond(
        new TeamHubError({
          code: "COMPACT_FAILED",
          message: "Room A private error",
          status: 500,
        }),
      );
      await Promise.resolve();
    });
    expect(result.current.notice).toBeNull();

    // 3. Compact in Room B, switch to Room C before nothing_to_compact -> no notice bleed.
    act(() => {
      result.current.executeLayer2Action("compact", "");
    });
    rerender({ roomId: "room-c", tenantId: "tenant-2" });

    await act(async () => {
      resolveThird({
        data: { status: "nothing_to_compact" },
        error: undefined,
      });
      await Promise.resolve();
    });
    expect(result.current.notice).toBeNull();
  });
});
