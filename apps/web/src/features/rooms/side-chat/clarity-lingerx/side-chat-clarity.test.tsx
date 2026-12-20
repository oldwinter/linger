import {
  type InfiniteData,
  QueryClient,
  QueryClientProvider,
} from "@tanstack/react-query";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { MemoryRouter, Route, Routes } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";

import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import type {
  TeamHubMessage,
  TeamHubMessagePage,
  TeamHubRoom,
  TeamHubSideChatSummary,
} from "@/features/teamhub/teamhub-types";
import { resetLanguageForTest } from "@/i18n/language";
import sideChatClarityZh from "@/i18n/locales/lingerx/side-chat-clarity.zh-CN.json";
import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";

import { InterfaceContext } from "../../interface-mode/workspace-context";
import { roomMessagesQueryKey } from "../../room-queries";
import { SideChatStrip } from "../side-chat-strip";
import { SidebarSideChatList } from "../sidebar-side-chat-tree";
import { sideChatClarityMessages } from "./side-chat-clarity.messages";
import { buildSideChatRecapPreview } from "./side-chat-recap-preview-model";
import {
  isPlaceholderSideChatTitle,
  resolveSideChatDisplayTitle,
  truncateCodePoints,
} from "./side-chat-title-model";

const tenantId = "tenant_acme";
const directRoomId = "room_direct_1";

const humanActor = {
  display_name: "Alice",
  id: "actor_human_1",
  kind: "human" as const,
  tenant_id: tenantId,
};

const agentActor = {
  display_name: "Codex",
  id: "actor_agent_1",
  kind: "agent" as const,
  tenant_id: tenantId,
};

function makeRoom(overrides: Partial<TeamHubRoom> = {}): TeamHubRoom {
  return {
    created_at: "2026-12-20T00:00:00Z",
    created_by: humanActor,
    direct_peer: agentActor,
    direct_peer_active: true,
    id: directRoomId,
    kind: "direct",
    name: "Codex",
    tenant_id: tenantId,
    updated_at: "2026-12-20T00:00:00Z",
    ...overrides,
  };
}

function makeSideChat(
  overrides: Partial<TeamHubSideChatSummary> = {},
): TeamHubSideChatSummary {
  return {
    created_at: "2026-12-20T01:00:00Z",
    id: "room_sc_1",
    run_state: "idle",
    side_chat_of_room_id: directRoomId,
    tenant_id: tenantId,
    title: "Side Chat",
    unread_message_count: 0,
    updated_at: "2026-12-20T01:05:00Z",
    ...overrides,
  };
}

function makeMessage(overrides: Partial<TeamHubMessage> = {}): TeamHubMessage {
  const raw = overrides.raw_message ?? "Default message";
  return {
    attachments: [],
    author: humanActor,
    created_at: "2026-12-20T01:01:00Z",
    id: "msg_1",
    message_kind: "conversation",
    raw_message: raw,
    room_id: "room_sc_1",
    segments: [{ content: raw, type: "text" }],
    tenant_id: tenantId,
    ...overrides,
  };
}

function makeCachedPages(
  items: TeamHubMessage[],
): InfiniteData<TeamHubMessagePage> {
  return {
    pageParams: [undefined],
    pages: [
      { items, page: { has_more: false }, snapshot_room_seq: items.length },
    ],
  };
}

function assertValidUtf16(value: string) {
  expect(() => encodeURIComponent(value)).not.toThrow();
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = value.charCodeAt(i + 1);
      expect(next).toBeGreaterThanOrEqual(0xdc00);
      expect(next).toBeLessThanOrEqual(0xdfff);
      i += 1;
    } else {
      expect(code < 0xdc00 || code > 0xdfff).toBe(true);
    }
  }
}

afterEach(() => {
  cleanup();
  resetLanguageForTest();
});

describe("side-chat-title-model (O(n) pure auto-title, redaction & UTF-16 safety)", () => {
  it("recognizes all English and zh-CN placeholder titles without overwriting manual renames", () => {
    expect(isPlaceholderSideChatTitle("")).toBe(true);
    expect(isPlaceholderSideChatTitle("   ")).toBe(true);
    expect(isPlaceholderSideChatTitle(null)).toBe(true);
    expect(isPlaceholderSideChatTitle(undefined)).toBe(true);
    expect(isPlaceholderSideChatTitle("Side Chat")).toBe(true);
    expect(isPlaceholderSideChatTitle("  side chat ")).toBe(true);
    expect(isPlaceholderSideChatTitle("New thread")).toBe(true);
    expect(isPlaceholderSideChatTitle("\u65c1\u804a")).toBe(true);
    expect(isPlaceholderSideChatTitle("\u65b0\u65c1\u804a")).toBe(true);
    expect(isPlaceholderSideChatTitle("\u65b0\u8bdd\u9898")).toBe(true);

    expect(isPlaceholderSideChatTitle("Pricing audit")).toBe(false);
    expect(isPlaceholderSideChatTitle("Latency spike")).toBe(false);

    const manual = resolveSideChatDisplayTitle({
      defaultTitle: "Side Chat",
      latestMessageText: "New message should never overwrite manual rename",
      rawTitle: "Pricing audit",
    });
    expect(manual).toEqual({ isAutoDerived: false, title: "Pricing audit" });
  });

  it("extracts semantic titles from cached human prompt or latest_message while stripping Markdown, @mentions, and URL paths", () => {
    const fromMarkdown = resolveSideChatDisplayTitle({
      defaultTitle: "Side Chat",
      latestMessageText:
        "```ts\nconst ignored = 1;\n```\n@everyone ## **Check** [PgBouncer](https://docs.example.com/db/pool?token=leak#top)",
      rawTitle: "Side Chat",
    });
    expect(fromMarkdown.isAutoDerived).toBe(true);
    expect(fromMarkdown.title).toBe("Check PgBouncer");
    expect(fromMarkdown.title).not.toContain("token=leak");

    const fromUrlCollapse = resolveSideChatDisplayTitle({
      defaultTitle: "Side Chat",
      latestMessageText:
        "@Alpha audit https://status.example.com/v2/incidents/12345?secret=abc",
      rawTitle: "",
    });
    expect(fromUrlCollapse.title).toBe("audit status.example.com");

    const fromCache = resolveSideChatDisplayTitle({
      cachedMessages: makeCachedPages([
        makeMessage({
          card_title: "Forked from main chat",
          id: "msg_fork",
          raw_message: "Forked from main chat",
        }),
        makeMessage({
          author: humanActor,
          id: "msg_human",
          raw_message: "PgBouncer pool tuning",
        }),
        makeMessage({
          author: agentActor,
          id: "msg_agent",
          raw_message: "Use transaction mode with 40 connections.",
        }),
      ]),
      defaultTitle: "Side Chat",
      latestMessageText: "Use transaction mode with 40 connections.",
      rawTitle: "Side Chat",
    });
    expect(fromCache).toEqual({
      isAutoDerived: true,
      title: "PgBouncer pool tuning",
    });
  });

  it("redacts all credential vectors and falls back to default title when text is purely credentials", () => {
    const credentialCases: readonly string[] = [
      "Authorization: Bearer eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.sig12345",
      "Authorization: Basic dXNlcjpwYXNzMTIz",
      "Authorization: Token tok_secret_value_1234",
      "Authorization: Digest username=admin response=deadbeef",
      "Authorization: OAuth oauth_token=secret_oauth_val",
      "Authorization: ApiKey key_value_998877",
      "Authorization: AWS4-HMAC-SHA256 Credential=AKIAIOSFODNN7EXAMPLE/20261220/us-east-1/s3/aws4_request",
      "api_key: my-super-secret-value",
      "api_key = my-spaced-secret-value",
      "token: super_secret_tok_999",
      "password: hunter2_password",
      "x-api-key: xapi_secret_1234",
      "x-auth-token: xauth_secret_5678",
      "private_key: priv_secret_abcd",
      "client_secret: cli_secret_efgh",
      "sk-proj-secret1234567890",
      "ghp_abcdefghijklmnopqrstuvwxyz1234",
      "gho_abcdefghijklmnopqrstuvwxyz1234",
      "ghs_abcdefghijklmnopqrstuvwxyz1234",
      "xoxb-123456-789012-abcdef",
      "xoxp-123456-789012-abcdef",
      "whsec_abcdef1234567890",
      "AIzaSyD-1234567890abcdefghij",
      "sha256:deadbeefcafebabe0123456789",
      "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJ1c2VyIjoiYSJ9.xyz",
      "-----BEGIN RSA PRIVATE KEY-----\nMIIEowIBAAKCAQEA12345\n-----END RSA PRIVATE KEY-----",
      "https://alice:s3cr3tPass@db.internal:5432/prod",
      "postgres://admin:topsecret@pg.internal/app",
    ];

    for (const secretText of credentialCases) {
      const pure = resolveSideChatDisplayTitle({
        defaultTitle: "Side Chat",
        latestMessageText: secretText,
        rawTitle: "Side Chat",
      });
      expect(pure.title, `pure secret leaked for: ${secretText}`).toBe(
        "Side Chat",
      );
      expect(pure.isAutoDerived).toBe(false);

      const mixed = resolveSideChatDisplayTitle({
        defaultTitle: "Side Chat",
        latestMessageText: `Rotate ${secretText} now`,
        rawTitle: "Side Chat",
      });
      expect(mixed.title).not.toContain("eyJ");
      expect(mixed.title).not.toContain("s3cr3t");
      expect(mixed.title).not.toContain("topsecret");
      expect(mixed.title).not.toContain("sk-proj-");
      expect(mixed.title).not.toContain("ghp_");
      expect(mixed.title).not.toContain("gho_");
      expect(mixed.title).not.toContain("ghs_");
      expect(mixed.title).not.toContain("xoxb-");
      expect(mixed.title).not.toContain("xoxp-");
      expect(mixed.title).not.toContain("whsec_");
      expect(mixed.title).not.toContain("AIza");
      expect(mixed.title).not.toContain("AKIA");
      expect(mixed.title).not.toContain("hunter2");
      expect(mixed.title).not.toContain("deadbeef");
      expect(mixed.title).not.toContain("MIIEow");
    }
  });

  it("handles 10,000-char adversarial ReDoS inputs in well under 50ms", () => {
    const adversarial = `${"[a](b".repeat(1200)} ${"****".repeat(500)} ${"https://user:pass@".repeat(100)} ${"api_key: ".repeat(100)}`;
    expect(adversarial.length).toBeGreaterThan(10_000);
    const start = performance.now();
    const titleResult = resolveSideChatDisplayTitle({
      defaultTitle: "Side Chat",
      latestMessageText: adversarial,
      rawTitle: "Side Chat",
    });
    const previewResult = buildSideChatRecapPreview({
      draftSummary: "",
      latestMessage: {
        author: agentActor,
        created_at: "2026-12-20T01:00:00Z",
        id: "msg_adv",
        raw_message: adversarial,
        room_seq: 1,
      },
    });
    const elapsed = performance.now() - start;
    expect(elapsed).toBeLessThan(50);
    assertValidUtf16(titleResult.title);
    assertValidUtf16(previewResult.previewText);
  });

  it("truncates non-BMP emoji surrogate pairs without splitting or throwing on encodeURIComponent", () => {
    const emojiTitle =
      "Release check \uD83D\uDE80\uD83D\uDCCC\u2705\uD83D\uDEE1\uFE0F\uD83D\uDE80\uD83D\uDCCC\u2705\uD83D\uDEE1\uFE0F\uD83D\uDE80\uD83D\uDCCC\u2705\uD83D\uDEE1\uFE0F";
    const resolved = resolveSideChatDisplayTitle({
      defaultTitle: "Side Chat",
      latestMessageText: emojiTitle,
      rawTitle: "",
    });
    assertValidUtf16(resolved.title);
    expect([...resolved.title].length).toBeLessThanOrEqual(25);

    // Pre-existing lone high surrogate is stripped cleanly.
    const corrupted = `Hello \uD83D world ${"\uD83D\uDE80".repeat(30)}`;
    const truncated = truncateCodePoints(corrupted, 24);
    assertValidUtf16(truncated);
  });
});

describe("side-chat-recap-preview-model (WYSIWYG preview mirroring backend)", () => {
  it("skips Forked from main chat, prefers latest agent reply, falls back to 3 turns then latest_message", () => {
    const agentReply = buildSideChatRecapPreview({
      cachedMessages: [
        makeMessage({
          card_title: "Forked from main chat",
          id: "m0",
          raw_message: "Forked from main chat",
        }),
        makeMessage({
          author: humanActor,
          id: "m1",
          raw_message: "Should we switch PgBouncer mode?",
        }),
        makeMessage({
          author: agentActor,
          id: "m2",
          raw_message:
            "Switch to transaction mode with default_pool_size=40. Disable prepared statements. Monitor P95 latency for 24h. Extra fourth sentence omitted from concise preview.",
        }),
      ],
      draftSummary: "",
    });
    expect(agentReply.mode).toBe("auto");
    expect(agentReply.sourceKind).toBe("agent_reply");
    expect(agentReply.previewText).toContain("Switch to transaction mode");
    expect(agentReply.previewText).not.toContain("Extra fourth sentence");
    expect(agentReply.prefillDraft).toContain("Extra fourth sentence");

    const turnsOnly = buildSideChatRecapPreview({
      cachedMessages: [
        makeMessage({
          author: humanActor,
          id: "m1",
          raw_message: "First note",
        }),
        makeMessage({
          author: humanActor,
          id: "m2",
          raw_message: "Second note",
        }),
        makeMessage({
          author: humanActor,
          id: "m3",
          raw_message: "Third note",
        }),
        makeMessage({
          author: humanActor,
          id: "m4",
          raw_message: "Fourth note",
        }),
      ],
      draftSummary: "",
    });
    expect(turnsOnly.mode).toBe("auto");
    expect(turnsOnly.sourceKind).toBe("recent_turns");
    expect(turnsOnly.previewText).not.toContain("First note");
    expect(turnsOnly.previewText).toContain("Second note");
    expect(turnsOnly.previewText).toContain("Fourth note");

    const fromLatest = buildSideChatRecapPreview({
      cachedMessages: [],
      draftSummary: "",
      latestMessage: {
        author: agentActor,
        created_at: "2026-12-20T01:02:00Z",
        id: "m_latest",
        raw_message: "Latest cached summary fallback.",
        room_seq: 1,
      },
    });
    expect(fromLatest.mode).toBe("auto");
    expect(fromLatest.sourceKind).toBe("latest_message");
    expect(fromLatest.previewText).toBe("Latest cached summary fallback.");

    const empty = buildSideChatRecapPreview({
      cachedMessages: [],
      draftSummary: "",
      latestMessage: null,
    });
    expect(empty.mode).toBe("empty");
    expect(empty.sourceKind).toBe("none");
  });

  it("switches to custom preview mode and redacts secrets when user edits draft", () => {
    const custom = buildSideChatRecapPreview({
      draftSummary:
        "Use pool_size=40 without leaking api_key: sk-proj-topsecret9999.",
    });
    expect(custom.mode).toBe("custom");
    expect(custom.previewText).toContain("Use pool_size=40");
    expect(custom.previewText).not.toContain("sk-proj-topsecret9999");
  });
});

describe("SideChatStrip & SidebarSideChatList integration (CalmStatusDot, sync, recap preview, voice markers & race isolation)", () => {
  it("replaces all animate-pulse/ping indicators with CalmStatusDot and syncs auto-titles across strip and sidebar tree", async () => {
    const scRunning = makeSideChat({
      id: "room_sc_run",
      latest_message: {
        author: humanActor,
        created_at: "2026-12-20T01:05:00Z",
        id: "m_run",
        raw_message: "@everyone Investigate PgBouncer pool limit",
        room_seq: 1,
      },
      run_state: "running",
      title: "Side Chat",
    });
    const scIdle = makeSideChat({
      id: "room_sc_idle",
      latest_message: {
        author: humanActor,
        created_at: "2026-12-20T01:04:00Z",
        id: "m_idle",
        raw_message: "Rotate Authorization: Bearer eyJhbGciOiJIUzI1NiJ9.a.b",
        room_seq: 1,
      },
      run_state: "idle",
      title: "",
    });
    const scNull = makeSideChat({
      id: "room_sc_null",
      latest_message: null as unknown as undefined,
      title: null as unknown as string,
    });

    const runtime = createTestTeamHubRuntime();
    runtime.server.on("GET", "/v0/rooms/{roomId}/side-chats", () => ({
      items: [scRunning, scIdle, scNull],
    }));
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    queryClient.setQueryData(
      roomMessagesQueryKey(tenantId, scRunning.id),
      makeCachedPages([
        makeMessage({
          author: humanActor,
          id: "m_cached_human",
          raw_message: "PgBouncer pool tuning plan",
          room_id: scRunning.id,
        }),
        makeMessage({
          author: agentActor,
          id: "m_cached_agent",
          raw_message: "Use transaction mode with default_pool_size=40.",
          room_id: scRunning.id,
        }),
      ]),
    );

    render(
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <MemoryRouter
            initialEntries={[`/t/${tenantId}/rooms/${directRoomId}/chat`]}
          >
            <SideChatStrip
              canCreate
              creating={false}
              currentRoom={makeRoom()}
              directRoomId={directRoomId}
              mainChatLabel="Codex"
              onCreateSideChat={vi.fn()}
              runningRoomIds={[directRoomId]}
              tenantId={tenantId}
            />
            <SidebarSideChatList
              failedRoomIds={new Set()}
              listId="sidebar-sc-list"
              onArchive={vi.fn()}
              onNavigate={vi.fn()}
              parentName="Codex"
              parentRoomId={directRoomId}
              relativeNow={Date.parse("2026-12-20T01:10:00Z")}
              runningRoomIds={new Set(["room_sc_run"])}
              sideChats={[scRunning, scIdle, scNull]}
              tenantId={tenantId}
            />
          </MemoryRouter>
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    const strip = await screen.findByTestId("side-chat-strip");
    expect(strip.querySelectorAll('[class*="animate-pulse"]').length).toBe(0);
    expect(strip.querySelectorAll('[class*="animate-ping"]').length).toBe(0);

    const runningDots = strip.querySelectorAll('[data-calm-status="running"]');
    const idleDots = strip.querySelectorAll('[data-calm-status="idle"]');
    expect(runningDots.length).toBe(2);
    expect(idleDots.length).toBe(2);
    expect(runningDots[0]?.getAttribute("role")).toBe("img");
    expect(runningDots[0]?.getAttribute("aria-label")).toBe("Running");

    const runningTab = screen.getByTestId("side-chat-tab-room_sc_run");
    expect(runningTab.textContent).toContain("PgBouncer pool tuning pl\u2026");

    const sidebarRow = screen.getByTestId("sidebar-side-chat-row-room_sc_run");
    expect(sidebarRow.textContent).toContain("PgBouncer pool tuning pl\u2026");

    // Secret never leaked into DOM text or title attribute
    const idleTab = screen.getByTestId("side-chat-tab-room_sc_idle");
    expect(idleTab.textContent).toContain("Rotate");
    expect(idleTab.getAttribute("title")).not.toContain("eyJ");

    // Go null fallback renders default title safely
    expect(
      screen.getByTestId("sidebar-side-chat-row-room_sc_null").textContent,
    ).toContain("Side Chat");
  });

  it("renders lazy WYSIWYG recap preview, prefills draft with 0 POST calls, respects Simple vs Expert mode, and sets exact voice markers", async () => {
    const sc1 = makeSideChat({ id: "room_sc_1", title: "Side Chat" });
    const recapSpy = vi.fn();
    const runtime = createTestTeamHubRuntime();
    runtime.server.on("GET", "/v0/rooms/{roomId}/side-chats", () => ({
      items: [sc1],
    }));
    runtime.server.on(
      "POST",
      "/v0/rooms/{roomId}/side-chats/{sideChatId}/recap",
      ({ body }) => {
        recapSpy(body);
        return { message: makeMessage(), side_chat: sc1 };
      },
    );
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    queryClient.setQueryData(
      roomMessagesQueryKey(tenantId, sc1.id),
      makeCachedPages([
        makeMessage({
          card_title: "Forked from main chat",
          id: "m_fork",
          raw_message: "Forked from main chat",
        }),
        makeMessage({
          author: agentActor,
          id: "m_agent",
          raw_message: "Enable transaction pooling with pool size 40.",
        }),
      ]),
    );

    const scRoom = makeRoom({
      id: sc1.id,
      name: "Side Chat",
      side_chat_of_room_id: directRoomId,
    });

    const { rerender } = render(
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <InterfaceContext.Provider
            value={{ simple: false } as unknown as never}
          >
            <MemoryRouter
              initialEntries={[`/t/${tenantId}/rooms/${sc1.id}/chat`]}
            >
              <SideChatStrip
                canCreate
                creating={false}
                currentRoom={scRoom}
                directRoomId={directRoomId}
                mainChatLabel="Codex"
                onCreateSideChat={vi.fn()}
                runningRoomIds={[]}
                tenantId={tenantId}
              />
            </MemoryRouter>
          </InterfaceContext.Provider>
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    fireEvent.click(await screen.findByTestId("side-chat-recap-button"));
    const preview = await screen.findByTestId("side-chat-recap-preview");
    expect(preview.getAttribute("data-preview-mode")).toBe("auto");
    expect(screen.getByTestId("side-chat-recap-preview-text").textContent).toBe(
      "Enable transaction pooling with pool size 40.",
    );
    // Expert mode shows subtle source label.
    expect(
      screen.getByTestId("side-chat-recap-preview-source").textContent,
    ).toContain("From latest reply");

    // Exact data-voice-risk and data-voice-close contracts
    const submitBtn = screen.getByTestId("side-chat-recap-submit");
    expect(submitBtn.getAttribute("data-voice-risk")).toBe("never");

    const prefillBtn = screen.getByTestId("side-chat-recap-prefill");
    expect(prefillBtn.hasAttribute("data-voice-risk")).toBe(false);

    const cancelBtn = screen.getByRole("button", { name: "Cancel" });
    expect(cancelBtn.hasAttribute("data-voice-risk")).toBe(false);
    expect(cancelBtn.getAttribute("data-voice-close")).toBe("");

    // Simple mode hides source label
    rerender(
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <InterfaceContext.Provider
            value={{ simple: true } as unknown as never}
          >
            <MemoryRouter
              initialEntries={[`/t/${tenantId}/rooms/${sc1.id}/chat`]}
            >
              <SideChatStrip
                canCreate
                creating={false}
                currentRoom={scRoom}
                directRoomId={directRoomId}
                mainChatLabel="Codex"
                onCreateSideChat={vi.fn()}
                runningRoomIds={[]}
                tenantId={tenantId}
              />
            </MemoryRouter>
          </InterfaceContext.Provider>
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );
    expect(
      screen.queryByTestId("side-chat-recap-preview-source"),
    ).not.toBeInTheDocument();

    // Clicking "Use as draft" populates textarea with ZERO network calls
    fireEvent.click(screen.getByTestId("side-chat-recap-prefill"));
    expect(recapSpy).not.toHaveBeenCalled();
    const textarea = screen.getByTestId("side-chat-recap-textarea");
    expect(textarea).toHaveValue(
      "Enable transaction pooling with pool size 40.",
    );
    expect(
      screen
        .getByTestId("side-chat-recap-preview")
        .getAttribute("data-preview-mode"),
    ).toBe("custom");

    // Live edit reflects immediately in preview
    fireEvent.change(textarea, {
      target: { value: "Roll out Friday morning." },
    });
    expect(screen.getByTestId("side-chat-recap-preview-text").textContent).toBe(
      "Roll out Friday morning.",
    );
  });

  it("isolates recap draft across side-chat switches and blocks late success/error responses from polluting another side chat", async () => {
    const sc1 = makeSideChat({ id: "room_sc_1", title: "Thread One" });
    const sc2 = makeSideChat({ id: "room_sc_2", title: "Thread Two" });

    let resolveSc1Success!: (value: unknown) => void;
    let rejectSc1Error!: (reason?: unknown) => void;
    let callCount = 0;

    const runtime = createTestTeamHubRuntime();
    runtime.server.on("GET", "/v0/rooms/{roomId}/side-chats", () => ({
      items: [sc1, sc2],
    }));
    runtime.server.on(
      "POST",
      "/v0/rooms/{roomId}/side-chats/{sideChatId}/recap",
      ({ params }) => {
        callCount += 1;
        if (callCount === 1 && params.sideChatId === sc1.id) {
          return new Promise((resolve) => {
            resolveSc1Success = resolve;
          });
        }
        return new Promise((_resolve, reject) => {
          rejectSc1Error = reject;
        });
      },
    );

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });

    const roomSc1 = makeRoom({
      id: sc1.id,
      name: sc1.title,
      side_chat_of_room_id: directRoomId,
    });
    const roomSc2 = makeRoom({
      id: sc2.id,
      name: sc2.title,
      side_chat_of_room_id: directRoomId,
    });

    const renderWithRoom = (room: TeamHubRoom) => (
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <MemoryRouter
            initialEntries={[`/t/${tenantId}/rooms/${room.id}/chat`]}
          >
            <Routes>
              <Route
                element={
                  <SideChatStrip
                    canCreate
                    creating={false}
                    currentRoom={room}
                    directRoomId={directRoomId}
                    mainChatLabel="Codex"
                    onCreateSideChat={vi.fn()}
                    runningRoomIds={[]}
                    tenantId={tenantId}
                  />
                }
                path="/t/:tenantId/rooms/:roomId/chat"
              />
            </Routes>
          </MemoryRouter>
        </TeamHubRuntimeProvider>
      </QueryClientProvider>
    );

    // 1. Cross-switch isolation: draft in sc1 clears on switch to sc2 and does not resurrect on return
    const { rerender } = render(renderWithRoom(roomSc1));
    fireEvent.click(await screen.findByTestId("side-chat-recap-button"));
    fireEvent.change(screen.getByTestId("side-chat-recap-textarea"), {
      target: { value: "Stale draft in sc1" },
    });

    rerender(renderWithRoom(roomSc2));
    expect(
      screen.queryByTestId("side-chat-recap-textarea"),
    ).not.toBeInTheDocument();

    rerender(renderWithRoom(roomSc1));
    fireEvent.click(screen.getByTestId("side-chat-recap-button"));
    expect(screen.getByTestId("side-chat-recap-textarea")).toHaveValue("");

    // 2. Late-success race: submit sc1, switch to sc2 & open sc2 recap -> sc1 resolves -> sc2 modal remains untouched!
    fireEvent.change(screen.getByTestId("side-chat-recap-textarea"), {
      target: { value: "Summary from sc1" },
    });
    fireEvent.click(screen.getByTestId("side-chat-recap-submit"));
    await waitFor(() => {
      expect(typeof resolveSc1Success).toBe("function");
    });

    rerender(renderWithRoom(roomSc2));
    fireEvent.click(screen.getByTestId("side-chat-recap-button"));
    fireEvent.change(screen.getByTestId("side-chat-recap-textarea"), {
      target: { value: "Keep sc2 draft intact" },
    });

    await act(async () => {
      resolveSc1Success({
        message: makeMessage({ id: "m_recap_sc1", room_id: directRoomId }),
        side_chat: { ...sc1, archived_at: "2026-12-20T02:00:00Z" },
      });
    });

    expect(screen.getByTestId("side-chat-recap-target").textContent).toBe(
      "Thread Two",
    );
    expect(screen.getByTestId("side-chat-recap-textarea")).toHaveValue(
      "Keep sc2 draft intact",
    );

    // 3. Late-error race: submit sc1 (fails later), switch to sc2 & open sc2 recap -> sc1 rejects -> sc2 shows ZERO error!
    rerender(renderWithRoom(roomSc1));
    fireEvent.click(screen.getByTestId("side-chat-recap-button"));
    fireEvent.click(screen.getByTestId("side-chat-recap-submit"));
    await waitFor(() => {
      expect(typeof rejectSc1Error).toBe("function");
    });

    rerender(renderWithRoom(roomSc2));
    fireEvent.click(screen.getByTestId("side-chat-recap-button"));

    await act(async () => {
      rejectSc1Error(new Error("Late sc1 failure"));
    });

    await waitFor(() => {
      expect(screen.getByTestId("side-chat-recap-target").textContent).toBe(
        "Thread Two",
      );
      expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    });
  });

  it("keeps zh-CN shard keys in sync with sideChatClarityMessages", () => {
    const zhCatalog = sideChatClarityZh.sideChatClarity as Record<
      string,
      string
    >;
    for (const key of Object.keys(sideChatClarityMessages)) {
      expect(typeof zhCatalog[key]).toBe("string");
      expect(zhCatalog[key]!.trim().length).toBeGreaterThan(0);
    }
  });
});
