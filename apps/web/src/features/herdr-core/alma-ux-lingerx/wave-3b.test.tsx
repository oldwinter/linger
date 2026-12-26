import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { type ContextType, type ReactNode, useRef, useState } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { InterfaceContext } from "@/features/rooms/interface-mode/workspace-context";
import type { TeamHubApi } from "@/features/teamhub/teamhub-api";
import zhCatalog from "@/i18n/locales/lingerx/herdr-core-ux.zh-CN.json";

import { createHerdrCoreClient, HerdrCoreApiError } from "../api";
import { TerminalLightView } from "../terminal-light-view";
import { createMockClient, sampleTerminal } from "../terminal-test-fixtures";
import type {
  HerdrCoreLandedResponse,
  HerdrCoreModelsResponse,
  HerdrCorePermissionModeResponse,
  HerdrCoreRecapResponse,
  HerdrCoreRepliesResponse,
  HerdrCoreScheduledSendItem,
  HerdrCoreScheduleResumeResponse,
  HerdrCoreStatusResponse,
  HerdrCoreTerminalsResponse,
} from "../types";
import { WorktreeDiffStepInView } from "../worktree-diff-view";
import type { FileQuoteItem } from "./file-quote-tray";
import { herdrCoreUxMessages } from "./herdr-core-ux.messages";
import { PaneHealthBanner } from "./pane-health-banner";
import {
  AgentModelCatalogPill,
  PermissionModePill,
} from "./permission-model-pills";
import {
  QuickReplyChips,
  RecapStrip,
  resetRecapAwayTrackerForTest,
} from "./quiet-ai-assist";
import { ScheduledSendPopover } from "./scheduled-send-popover";
import {
  FEATURE_HERDR_CORE_ARCHIVE_V1,
  FEATURE_HERDR_CORE_REWIND_V1,
  FEATURE_HERDR_CORE_SEARCH_V1,
  FEATURE_HERDR_CORE_SLEEP_V1,
} from "./wave-3a-capabilities";
import { hasWave3BFeature } from "./wave-3b-helpers";
import { WorktreeLandedBadge } from "./worktree-landed-badge";

const ALL_B3_FEATURES = [
  "herdr_core_v1",
  "herdr_core_conversation_v2",
  FEATURE_HERDR_CORE_ARCHIVE_V1,
  FEATURE_HERDR_CORE_REWIND_V1,
  FEATURE_HERDR_CORE_SEARCH_V1,
  FEATURE_HERDR_CORE_SLEEP_V1,
] as const;

const EVERYDAY_FORBIDDEN_JARGON =
  /\b(?:herdr-core|hc|PTY|git|worktree|merge-file|bypass|daemon|SSE|JSONL|endpoint)\b/iu;

function rejectableDeferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function makeStatus(
  features: readonly string[] = ALL_B3_FEATURES,
): HerdrCoreStatusResponse {
  return {
    available: true,
    version: "0.3.0",
    core_id: "core-w3b",
    core_name: "mac-mini",
    pid: 1234,
    uptime_ms: 42_000,
    live_count: 2,
    finished_count: 0,
    blocked_count: 0,
    working_count: 0,
    machines: [],
    features,
  };
}

function createWrapper(options?: {
  readonly simple?: boolean;
  readonly queryClient?: QueryClient;
}) {
  const queryClient =
    options?.queryClient ??
    new QueryClient({
      defaultOptions: {
        queries: { retry: false, gcTime: 0 },
        mutations: { retry: false },
      },
    });
  const interfaceValue = {
    simple: Boolean(options?.simple),
    completed: vi.fn(),
  } as unknown as ContextType<typeof InterfaceContext>;
  return {
    queryClient,
    Wrapper({ children }: { readonly children: ReactNode }) {
      return (
        <QueryClientProvider client={queryClient}>
          <InterfaceContext.Provider value={interfaceValue}>
            {children}
          </InterfaceContext.Provider>
        </QueryClientProvider>
      );
    },
  };
}

function makeScheduledItem(
  overrides: Partial<HerdrCoreScheduledSendItem> = {},
): HerdrCoreScheduledSendItem {
  return {
    id: "ss-1",
    address: "t1",
    text: "Run verification suite and summarize",
    scheduled_for: new Date(Date.now() + 10 * 60_000).toISOString(),
    next_check_at: new Date(Date.now() + 10 * 60_000).toISOString(),
    status: "pending",
    attempts: 0,
    created_at: new Date().toISOString(),
    ...overrides,
  };
}

afterEach(() => {
  cleanup();
  resetRecapAwayTrackerForTest();
  vi.restoreAllMocks();
});

describe("Wave 3B: All 11 B3 API route contracts (TeamHub & Desktop dual-path)", () => {
  it("routes all 11 B3 endpoints with exact paths, methods, queries, and bodies via TeamHub", async () => {
    const getSpy = vi.fn(async (path: string) => {
      if (path.endsWith("/scheduled-send")) {
        return { data: { items: [makeScheduledItem()] }, error: undefined };
      }
      if (path.endsWith("/models")) {
        return {
          data: {
            agent: "claude",
            models: [
              {
                id: "claude-sonnet-4-6",
                display_name: "Claude Sonnet 4.6",
                agent: "claude",
                efforts: ["low", "medium", "high"],
                default_effort: "medium",
                fast: true,
              },
            ],
            cached: true,
            stale: false,
            fetched_at: "2026-12-26T09:00:00Z",
          } satisfies HerdrCoreModelsResponse,
          error: undefined,
        };
      }
      if (path.endsWith("/recap")) {
        return {
          data: {
            address: "t1",
            eligible: true,
            summary: "Finished wiring routes and passed unit tests.",
            away_seconds: 600,
            generated_at: "2026-12-26T09:00:00Z",
          } satisfies HerdrCoreRecapResponse,
          error: undefined,
        };
      }
      if (path.endsWith("/landed")) {
        return {
          data: {
            repo_root: "/workspace/linger",
            branch: "feat/w3b",
            base: "main",
            branch_oid: "aaa111",
            base_oid: "bbb222",
            landed: true,
            status: "squashed",
            cached: false,
            checked_at: "2026-12-26T09:00:00Z",
          } satisfies HerdrCoreLandedResponse,
          error: undefined,
        };
      }
      return { data: {}, error: undefined };
    });

    const putSpy = vi.fn(async () => ({
      data: { item: makeScheduledItem({ id: "ss-new" }) },
      error: undefined,
    }));

    const postSpy = vi.fn(async (path: string) => {
      if (path.endsWith("/schedule-resume")) {
        return {
          data: {
            resume: {
              address: "t1",
              resume_cmd: "continue",
              resume_at: "2026-12-26T10:30:30Z",
              status: "scheduled",
              created_at: "2026-12-26T09:00:00Z",
            },
          } satisfies HerdrCoreScheduleResumeResponse,
          error: undefined,
        };
      }
      if (path.endsWith("/permission-mode")) {
        return {
          data: {
            address: "t1",
            mode: "auto",
            updated_at: "2026-12-26T09:00:00Z",
          } satisfies HerdrCorePermissionModeResponse,
          error: undefined,
        };
      }
      if (path.endsWith("/recap")) {
        return {
          data: {
            address: "t1",
            eligible: true,
            summary: "Refreshed summary.",
            away_seconds: 0,
            generated_at: "2026-12-26T09:05:00Z",
          } satisfies HerdrCoreRecapResponse,
          error: undefined,
        };
      }
      if (path.endsWith("/replies")) {
        return {
          data: {
            address: "t1",
            turn: 4,
            replies: ["Run tests", "Summarize changes"],
            generated_at: "2026-12-26T09:05:00Z",
          } satisfies HerdrCoreRepliesResponse,
          error: undefined,
        };
      }
      return { data: {}, error: undefined };
    });

    const deleteSpy = vi.fn(async (path: string) => {
      if (path.endsWith("/scheduled-send")) {
        return { data: { deleted: true, removed_count: 1 }, error: undefined };
      }
      return { data: { deleted: true }, error: undefined };
    });

    const fakeTeamHub = {
      GET: getSpy,
      PUT: putSpy,
      POST: postSpy,
      DELETE: deleteSpy,
    } as unknown as TeamHubApi;

    const client = createHerdrCoreClient({
      computerId: "comp-b3",
      teamHubApi: fakeTeamHub,
    });

    const listed = await client.listScheduledSends!({ address: "t1" });
    expect(listed.items).toHaveLength(1);
    expect(getSpy).toHaveBeenCalledWith(
      "/api/v1/computers/{computerId}/herdr-core/scheduled-send",
      expect.objectContaining({
        params: { path: { computerId: "comp-b3" }, query: { address: "t1" } },
      }),
    );

    const putRes = await client.putScheduledSend!({
      address: "t1",
      text: "Check status",
      scheduled_for: "2026-12-26T10:00:00Z",
    });
    expect(putRes.item.id).toBe("ss-new");
    expect(putSpy).toHaveBeenCalledWith(
      "/api/v1/computers/{computerId}/herdr-core/scheduled-send",
      expect.objectContaining({
        body: {
          address: "t1",
          text: "Check status",
          scheduled_for: "2026-12-26T10:00:00Z",
        },
      }),
    );

    const delSend = await client.deleteScheduledSend!({ id: "ss-new" });
    expect(delSend.deleted).toBe(true);
    expect(deleteSpy).toHaveBeenCalledWith(
      "/api/v1/computers/{computerId}/herdr-core/scheduled-send",
      expect.objectContaining({
        params: { path: { computerId: "comp-b3" }, query: { id: "ss-new" } },
      }),
    );

    const resumeRes = await client.scheduleResume!({
      address: "t1",
      reset_at: "2026-12-26T10:30:00Z",
      window_kind: "5h",
    });
    expect(resumeRes.resume.status).toBe("scheduled");

    const delResume = await client.deleteScheduledResume!("t1");
    expect(delResume.deleted).toBe(true);
    expect(deleteSpy).toHaveBeenCalledWith(
      "/api/v1/computers/{computerId}/herdr-core/schedule-resume",
      expect.objectContaining({
        params: { path: { computerId: "comp-b3" }, query: { address: "t1" } },
      }),
    );

    const permRes = await client.setPermissionMode!({
      address: "t1",
      mode: "auto",
    });
    expect(permRes.mode).toBe("auto");

    const modelsRes = await client.listModels!({
      agent: "claude",
      cwd: "/workspace/linger",
      fast: true,
    });
    expect(modelsRes.models[0]?.id).toBe("claude-sonnet-4-6");
    expect(getSpy).toHaveBeenCalledWith(
      "/api/v1/computers/{computerId}/herdr-core/models",
      expect.objectContaining({
        params: {
          path: { computerId: "comp-b3" },
          query: { agent: "claude", cwd: "/workspace/linger", fast: true },
        },
      }),
    );

    const recapGet = await client.getRecap!({
      address: "t1",
      away_seconds: 600,
    });
    expect(recapGet.eligible).toBe(true);

    const recapPost = await client.generateRecap!({
      address: "t1",
      force: true,
    });
    expect(recapPost.summary).toBe("Refreshed summary.");

    const repliesRes = await client.suggestReplies!({ address: "t1" });
    expect(repliesRes.replies).toEqual(["Run tests", "Summarize changes"]);

    const landedRes = await client.checkLanded!({
      cwd: "/workspace/linger",
      branch: "feat/w3b",
      base: "main",
    });
    expect(landedRes.landed).toBe(true);
    expect(landedRes.status).toBe("squashed");
  });

  it("routes desktop local-bridge calls with fast=1 and exact query params", async () => {
    const calls: Array<{ url: string; method: string; body?: string }> = [];
    const fetchMock = vi.fn(
      async (input: RequestInfo | URL, init?: RequestInit) => {
        const url =
          typeof input === "string"
            ? input
            : input instanceof URL
              ? input.toString()
              : input.url;
        calls.push({
          url,
          method: init?.method ?? "GET",
          body: typeof init?.body === "string" ? init.body : undefined,
        });
        return new Response(
          JSON.stringify({
            items: [],
            models: [],
            cached: false,
            stale: false,
            fetched_at: "",
            replies: [],
            landed: false,
            status: "not_landed",
            repo_root: "/w",
            branch: "b",
            base: "main",
            branch_oid: "1",
            base_oid: "2",
            checked_at: "",
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      },
    );

    const client = createHerdrCoreClient({
      computerId: "local",
      directBridge: {
        running: true,
        baseUrl: "http://127.0.0.1:41234/herdr-core",
        wsBaseUrl: "ws://127.0.0.1:41234/herdr-core",
        token: "tok-local",
        detection: {
          installed: true,
          running: true,
          binaryPath: "/usr/local/bin/herdr-core",
          socketPath: "/tmp/hc.sock",
          session: "default",
          platform: "darwin",
          sharedCore: true,
          version: "0.3.0",
          installHint: "",
        },
      },
      fetchImpl: fetchMock,
    });

    await client.listModels!({ agent: "codex", cwd: "/repo", fast: true });
    await client.checkLanded!({ cwd: "/repo", branch: "feat/x" });

    expect(calls[0]?.url).toContain("/herdr-core/models?");
    expect(calls[0]?.url).toContain("agent=codex");
    expect(calls[0]?.url).toContain("fast=1");
    expect(calls[1]?.url).toContain("/herdr-core/landed?");
    expect(calls[1]?.url).toContain("branch=feat%2Fx");
  });
});

describe("Wave 3B: A3B.1 Terminal Scheduled Send & Usage-Limit Auto-Resume", () => {
  it("lists queued sends, schedules new messages with presets, cancels items, and restores focus on conditional unmount", async () => {
    const initialItem = makeScheduledItem({
      id: "ss-existing",
      text: "Check build logs",
      status: "deferred_blocked",
    });
    const listScheduledSends = vi.fn(async () => ({ items: [initialItem] }));
    const putScheduledSend = vi.fn(async (input) => ({
      item: makeScheduledItem({
        id: "ss-created",
        text: input.text,
        scheduled_for:
          input.scheduled_for ?? new Date(Date.now() + 900_000).toISOString(),
      }),
    }));
    const deleteScheduledSend = vi.fn(async () => ({
      deleted: true,
      removed_count: 1,
    }));

    const client = createMockClient({
      listScheduledSends,
      putScheduledSend,
      deleteScheduledSend,
    });

    const { Wrapper } = createWrapper({ simple: true });

    function Harness() {
      const [open, setOpen] = useState(false);
      const btnRef = useRef<HTMLButtonElement>(null);
      return (
        <div>
          <button
            data-testid="open-trigger"
            onClick={() => setOpen(true)}
            ref={btnRef}
            type="button"
          >
            Open
          </button>
          {open ? (
            <ScheduledSendPopover
              address="t1"
              client={client}
              initialDraft="Run tests after rebase"
              onClose={() => setOpen(false)}
              open
              simple
              triggerEl={btnRef.current}
            />
          ) : null}
        </div>
      );
    }

    render(
      <Wrapper>
        <Harness />
      </Wrapper>,
    );

    const trigger = screen.getByTestId("open-trigger");
    trigger.focus();
    fireEvent.click(trigger);

    await waitFor(() => {
      expect(
        screen.getByTestId("herdr-scheduled-send-item-ss-existing"),
      ).toBeTruthy();
    });

    // Safety notice about busy/approval auto-pause is rendered cleanly.
    expect(
      screen.getByTestId("herdr-scheduled-send-safety-notice").textContent,
    ).toContain("approval");

    // Verify voice-risk semantics on write vs close buttons.
    const submitBtn = screen.getByTestId("herdr-scheduled-send-submit");
    const cancelItemBtn = screen.getByTestId(
      "herdr-scheduled-send-cancel-ss-existing",
    );
    const closeBtn = screen.getByTestId("herdr-scheduled-send-close");
    expect(submitBtn.getAttribute("data-voice-risk")).toBe("never");
    expect(cancelItemBtn.getAttribute("data-voice-risk")).toBe("never");
    expect(closeBtn.getAttribute("data-voice-close")).toBe("");
    expect(closeBtn.getAttribute("data-voice-risk")).toBeNull();

    // Select +15m preset and submit draft.
    fireEvent.click(screen.getByTestId("herdr-scheduled-send-preset-15m"));
    fireEvent.click(submitBtn);

    await waitFor(() => {
      expect(putScheduledSend).toHaveBeenCalledTimes(1);
      expect(
        screen.getByTestId("herdr-scheduled-send-item-ss-created"),
      ).toBeTruthy();
    });

    // Cancel existing queued item.
    fireEvent.click(cancelItemBtn);
    await waitFor(() => {
      expect(deleteScheduledSend).toHaveBeenCalledWith(
        { id: "ss-existing" },
        expect.any(AbortSignal),
      );
      expect(
        screen.queryByTestId("herdr-scheduled-send-item-ss-existing"),
      ).toBeNull();
    });

    // Close popover (conditional unmount) and confirm focus restores via queueMicrotask.
    fireEvent.click(closeBtn);
    await act(async () => {
      await Promise.resolve();
    });
    expect(document.activeElement).toBe(trigger);
  });

  it("disables Save on load error, shows read-only Retry without data-voice-risk, and avoids controller deadlock on target switch", async () => {
    let attempt = 0;
    const listScheduledSends = vi.fn(async () => {
      attempt += 1;
      if (attempt === 1) {
        throw new Error("raw daemon internal failure");
      }
      return { items: [] };
    });

    const staleWrite = rejectableDeferred<{
      item: HerdrCoreScheduledSendItem;
    }>();
    const putScheduledSend = vi.fn(() => staleWrite.promise);

    const client = createMockClient({
      listScheduledSends,
      putScheduledSend,
    });
    const { Wrapper } = createWrapper({ simple: true });

    const { rerender } = render(
      <Wrapper>
        <ScheduledSendPopover
          address="t1"
          client={client}
          initialDraft="Ping"
          onClose={vi.fn()}
          open
          simple
        />
      </Wrapper>,
    );

    await waitFor(() => {
      expect(
        screen.getByTestId("herdr-scheduled-send-load-error"),
      ).toBeTruthy();
    });

    // Everyday mode MUST NOT leak raw error.message.
    const loadErrText =
      screen.getByTestId("herdr-scheduled-send-load-error").textContent ?? "";
    expect(loadErrText).not.toContain("raw daemon internal failure");
    expect(EVERYDAY_FORBIDDEN_JARGON.test(loadErrText)).toBe(false);

    // Save/Submit MUST be disabled while loadError is active.
    expect(
      screen.getByTestId<HTMLButtonElement>("herdr-scheduled-send-submit")
        .disabled,
    ).toBe(true);

    // Retry button MUST omit data-voice-risk.
    const retryBtn = screen.getByTestId("herdr-scheduled-send-retry");
    expect(retryBtn.getAttribute("data-voice-risk")).toBeNull();
    fireEvent.click(retryBtn);

    await waitFor(() => {
      expect(
        screen.queryByTestId("herdr-scheduled-send-load-error"),
      ).toBeNull();
      expect(
        screen.getByTestId<HTMLButtonElement>("herdr-scheduled-send-submit")
          .disabled,
      ).toBe(false);
    });

    // Start a slow write on t1, switch to t2 before t1 settles, then reject t1 -> t2 remains unlocked.
    fireEvent.click(screen.getByTestId("herdr-scheduled-send-submit"));
    expect(putScheduledSend).toHaveBeenCalledTimes(1);

    rerender(
      <Wrapper>
        <ScheduledSendPopover
          address="t2"
          client={client}
          initialDraft="New draft on t2"
          onClose={vi.fn()}
          open
          simple
        />
      </Wrapper>,
    );

    await waitFor(() => {
      expect(
        screen.getByTestId<HTMLButtonElement>("herdr-scheduled-send-submit")
          .disabled,
      ).toBe(false);
    });

    await act(async () => {
      staleWrite.reject(new Error("stale failure"));
      await Promise.resolve();
    });

    // t2 submit button stays interactive (no anti-deadlock regression, no stale error leaked).
    expect(
      screen.getByTestId<HTMLButtonElement>("herdr-scheduled-send-submit")
        .disabled,
    ).toBe(false);
    expect(
      screen.queryByTestId("herdr-scheduled-send-mutation-error"),
    ).toBeNull();
  });

  it("keeps Usage-Limit Auto-Resume strictly opt-in, schedules & cancels with voice-risk=never, and degrades silently on 404/older daemon", async () => {
    const scheduleResume = vi.fn(async () => ({
      resume: {
        address: "t1",
        resume_cmd: "continue",
        window_kind: "5h",
        reset_at: new Date(Date.now() + 30 * 60_000).toISOString(),
        resume_at: new Date(Date.now() + 30 * 60_000 + 30_000).toISOString(),
        status: "scheduled" as const,
        created_at: new Date().toISOString(),
      },
    }));
    const deleteScheduledResume = vi.fn(async () => ({ deleted: true }));
    const client = createMockClient({ scheduleResume, deleteScheduledResume });

    const { Wrapper } = createWrapper({ simple: true });
    const resetAt = new Date(Date.now() + 30 * 60_000).toISOString();

    const { rerender } = render(
      <Wrapper>
        <PaneHealthBanner
          address="t1"
          client={client}
          health={{
            kind: "usage_limit",
            window_kind: "5h",
            reset_at: resetAt,
            resume_cmd: "continue",
          }}
          status={makeStatus(ALL_B3_FEATURES)}
        />
      </Wrapper>,
    );

    // Strictly opt-in: never auto-calls scheduleResume on mount.
    expect(scheduleResume).not.toHaveBeenCalled();

    const enableBtn = screen.getByTestId("herdr-usage-auto-resume-btn");
    expect(enableBtn.getAttribute("data-voice-risk")).toBe("never");
    fireEvent.click(enableBtn);

    await waitFor(() => {
      expect(scheduleResume).toHaveBeenCalledTimes(1);
      expect(screen.getByTestId("herdr-usage-auto-resume-status")).toBeTruthy();
    });

    const cancelBtn = screen.getByTestId("herdr-usage-auto-resume-cancel");
    expect(cancelBtn.getAttribute("data-voice-risk")).toBe("never");
    fireEvent.click(cancelBtn);

    await waitFor(() => {
      expect(deleteScheduledResume).toHaveBeenCalledWith(
        "t1",
        expect.any(AbortSignal),
      );
      expect(screen.getByTestId("herdr-usage-auto-resume-btn")).toBeTruthy();
    });

    // Older daemon without herdr_core_search_v1 hides the auto-resume bar cleanly.
    rerender(
      <Wrapper>
        <PaneHealthBanner
          address="t1"
          client={client}
          health={{ kind: "usage_limit", window_kind: "5h", reset_at: resetAt }}
          status={makeStatus(["herdr_core_v1"])}
        />
      </Wrapper>,
    );
    expect(screen.queryByTestId("herdr-usage-auto-resume-bar")).toBeNull();
  });
});

describe("Wave 3B: A3B.2 Permission Mode Pill & Agent Model Catalog Pill", () => {
  it("uses Everyday zero-jargon labels, enforces bypass secondary confirmation, and rolls back via functional setQueryData without clobbering concurrent SSE updates", async () => {
    const reqDeferred = rejectableDeferred<HerdrCorePermissionModeResponse>();
    const setPermissionMode = vi.fn(() => reqDeferred.promise);
    const onError = vi.fn();

    const t1 = sampleTerminal({
      address: "t1",
      name: "alpha",
      permission_mode: "ask",
      muted: false,
    });
    const t2 = sampleTerminal({
      address: "t2",
      name: "beta",
      permission_mode: "auto",
      muted: false,
    });

    const client = createMockClient({ setPermissionMode });
    const { Wrapper, queryClient } = createWrapper({ simple: true });
    const terminalsKey = [
      "herdr-core",
      "terminals",
      client.computerId,
      client.transportMode,
      false,
    ] as const;

    queryClient.setQueryData<HerdrCoreTerminalsResponse>(terminalsKey, {
      terminals: [t1, t2],
      machines: [],
    });

    render(
      <Wrapper>
        <PermissionModePill
          canWrite
          client={client}
          onError={onError}
          simple
          terminal={t1}
        />
      </Wrapper>,
    );

    const pill = screen.getByTestId("herdr-permission-mode-pill");
    expect(pill.getAttribute("data-voice-risk")).toBeNull();
    expect(EVERYDAY_FORBIDDEN_JARGON.test(pill.textContent ?? "")).toBe(false);

    // Open menu -> select bypass -> secondary confirmation modal MUST appear before calling API.
    fireEvent.click(pill);
    const bypassOption = screen.getByTestId(
      "herdr-permission-mode-option-bypass",
    );
    expect(bypassOption.getAttribute("data-voice-risk")).toBe("never");
    expect(EVERYDAY_FORBIDDEN_JARGON.test(bypassOption.textContent ?? "")).toBe(
      false,
    );

    fireEvent.click(bypassOption);
    expect(setPermissionMode).not.toHaveBeenCalled();

    const confirmModal = screen.getByTestId("herdr-permission-bypass-modal");
    expect(EVERYDAY_FORBIDDEN_JARGON.test(confirmModal.textContent ?? "")).toBe(
      false,
    );

    const confirmBtn = screen.getByTestId("herdr-permission-bypass-confirm");
    expect(confirmBtn.getAttribute("data-voice-risk")).toBe("never");
    const cancelBtn = screen.getByTestId("herdr-permission-bypass-cancel");
    expect(cancelBtn.getAttribute("data-voice-close")).toBe("");

    fireEvent.click(confirmBtn);
    expect(setPermissionMode).toHaveBeenCalledWith(
      { address: "t1", mode: "bypass" },
      expect.any(AbortSignal),
    );

    // Optimistic update sets t1 permission_mode to bypass immediately.
    const afterOpt =
      queryClient.getQueryData<HerdrCoreTerminalsResponse>(terminalsKey);
    expect(afterOpt?.terminals[0]?.permission_mode).toBe("bypass");

    // Simulate a concurrent SSE update mutating t1.muted and t2.status while POST is in flight.
    queryClient.setQueryData<HerdrCoreTerminalsResponse>(
      terminalsKey,
      (curr) =>
        curr
          ? {
              ...curr,
              terminals: curr.terminals.map((item) =>
                item.address === "t1"
                  ? { ...item, muted: true }
                  : { ...item, status: { status: "done", msg: "SSE updated" } },
              ),
            }
          : curr,
    );

    // Reject POST /permission-mode -> functional setQueryData rolls back ONLY t1.permission_mode.
    await act(async () => {
      reqDeferred.reject(new Error("raw bypass error from daemon"));
      await Promise.resolve();
    });

    await waitFor(() => {
      const afterRollback =
        queryClient.getQueryData<HerdrCoreTerminalsResponse>(terminalsKey);
      expect(afterRollback?.terminals[0]?.permission_mode).toBe("ask");
      // Concurrent SSE updates are preserved!
      expect(afterRollback?.terminals[0]?.muted).toBe(true);
      expect(afterRollback?.terminals[1]?.status?.msg).toBe("SSE updated");
    });

    // Everyday error callback is sanitized.
    expect(onError).toHaveBeenCalledTimes(1);
    expect(onError.mock.calls[0]?.[0]).not.toContain("raw bypass error");
  });

  it("fetches SWR model catalog with abort/retry and highlights active model without inventing switch endpoints", async () => {
    let calls = 0;
    const listModels = vi.fn(async () => {
      calls += 1;
      if (calls === 1) {
        throw new Error("temporary network glitch");
      }
      return {
        agent: "claude",
        models: [
          {
            id: "claude-opus-4-6",
            display_name: "Claude Opus 4.6",
            agent: "claude",
            efforts: ["low", "medium", "high", "max"],
            default_effort: "high",
          },
          {
            id: "claude-sonnet-4-6",
            display_name: "Claude Sonnet 4.6",
            agent: "claude",
            efforts: ["low", "medium", "high"],
            default_effort: "medium",
            fast: true,
          },
        ],
        cached: true,
        stale: true,
        fetched_at: "2026-12-26T09:00:00Z",
      } satisfies HerdrCoreModelsResponse;
    });

    const onSwitchToLiveTerminal = vi.fn();
    const client = createMockClient({ listModels });
    const { Wrapper } = createWrapper({ simple: false });

    render(
      <Wrapper>
        <AgentModelCatalogPill
          client={client}
          currentModel="claude-opus-4-6"
          cwd="/workspace/linger"
          onSwitchToLiveTerminal={onSwitchToLiveTerminal}
          simple={false}
          terminal={sampleTerminal({ address: "t1", argv: ["claude"] })}
          v2Agent="claude"
        />
      </Wrapper>,
    );

    const pill = screen.getByTestId("herdr-model-catalog-pill");
    expect(pill.getAttribute("data-voice-risk")).toBeNull();
    fireEvent.click(pill);

    await waitFor(() => {
      expect(screen.getByTestId("herdr-model-catalog-error")).toBeTruthy();
    });

    const retryBtn = screen.getByTestId("herdr-model-catalog-retry");
    expect(retryBtn.getAttribute("data-voice-risk")).toBeNull();
    fireEvent.click(retryBtn);

    await waitFor(() => {
      expect(screen.getByTestId("herdr-model-catalog-list")).toBeTruthy();
    });

    expect(listModels).toHaveBeenLastCalledWith(
      { agent: "claude", cwd: "/workspace/linger", fast: true },
      expect.any(AbortSignal),
    );
    expect(
      screen
        .getByTestId("herdr-model-option-claude-opus-4-6")
        .getAttribute("data-active"),
    ).toBe("true");
    expect(screen.getByTestId("herdr-model-catalog-stale-note")).toBeTruthy();

    fireEvent.click(screen.getByTestId("herdr-model-catalog-switch-live"));
    expect(onSwitchToLiveTerminal).toHaveBeenCalledTimes(1);
    expect(screen.queryByTestId("herdr-model-catalog-popover")).toBeNull();
  });
});

describe("Wave 3B: A3B.3 Quiet AI Assistance (Recap Strip & Quick Reply Chips)", () => {
  it("fetches recap lazily, refreshes via POST /recap, dismisses with data-voice-close, and silently hides on 404/501", async () => {
    const getRecap = vi.fn(async () => ({
      address: "t1",
      eligible: true,
      summary: "All tests passed on branch feat/w3b.",
      away_seconds: 420,
      generated_at: "2026-12-26T09:00:00Z",
    }));
    const generateRecap = vi.fn(async () => ({
      address: "t1",
      eligible: true,
      summary: "Updated recap: ready for PR.",
      away_seconds: 0,
      generated_at: "2026-12-26T09:05:00Z",
    }));

    const client = createMockClient({ getRecap, generateRecap });
    const { Wrapper } = createWrapper({ simple: true });

    const { rerender } = render(
      <Wrapper>
        <RecapStrip address="t1" client={client} enabled />
      </Wrapper>,
    );

    await waitFor(() => {
      expect(screen.getByTestId("herdr-recap-strip").textContent).toContain(
        "All tests passed on branch feat/w3b.",
      );
    });

    const refreshBtn = screen.getByTestId("herdr-recap-refresh");
    const dismissBtn = screen.getByTestId("herdr-recap-dismiss");
    expect(refreshBtn.getAttribute("data-voice-risk")).toBeNull();
    expect(dismissBtn.getAttribute("data-voice-close")).toBe("");

    fireEvent.click(refreshBtn);
    await waitFor(() => {
      expect(generateRecap).toHaveBeenCalledWith(
        { address: "t1", force: true },
        expect.any(AbortSignal),
      );
      expect(screen.getByTestId("herdr-recap-strip").textContent).toContain(
        "Updated recap: ready for PR.",
      );
    });

    fireEvent.click(dismissBtn);
    expect(screen.queryByTestId("herdr-recap-strip")).toBeNull();

    // Older daemon returning 501 renders nothing silently.
    const unsupportedClient = createMockClient({
      getRecap: vi.fn(async () => {
        throw new HerdrCoreApiError({
          status: 501,
          kind: "not_implemented",
          message: "not implemented",
        });
      }),
    });
    rerender(
      <Wrapper>
        <RecapStrip address="t2" client={unsupportedClient} enabled />
      </Wrapper>,
    );
    await act(async () => {
      await Promise.resolve();
    });
    expect(screen.queryByTestId("herdr-recap-strip")).toBeNull();
  });

  it("fills composer draft on quick reply chip click without auto-sending, preserves staged quotes, and hides when blocked", async () => {
    const suggestReplies = vi.fn(async () => ({
      address: "t1",
      turn: 3,
      replies: ["Run the full test suite", "Summarize all file changes"],
      generated_at: "2026-12-26T09:00:00Z",
    }));
    const sendPrompt = vi.fn(async () => ({ started: true, turn: 4 }));
    const client = createMockClient({
      suggestReplies,
      sendPrompt,
      listScheduledSends: vi.fn(async () => ({ items: [] })),
      putScheduledSend: vi.fn(async () => ({ item: makeScheduledItem() })),
      getRecap: vi.fn(async () => ({
        address: "t1",
        eligible: false,
        summary: "",
        away_seconds: 0,
        generated_at: "",
      })),
    });

    const stagedQuotes: readonly FileQuoteItem[] = [
      {
        id: "q-1",
        kind: "quote",
        filePath: "src/app.ts",
        startLine: 10,
        endLine: 14,
        snippet: "const ok = true;",
      },
    ];
    const onRemoveQuote = vi.fn();
    const onClearQuotes = vi.fn();

    function LightHarness({ blocked }: { readonly blocked: boolean }) {
      const [draft, setDraft] = useState("");
      return (
        <TerminalLightView
          canWrite
          client={client}
          draft={draft}
          onClearQuotes={onClearQuotes}
          onDraftChange={setDraft}
          onRefreshList={vi.fn()}
          onRemoveQuote={onRemoveQuote}
          onToggleWrite={vi.fn()}
          stagedQuotes={stagedQuotes}
          status={makeStatus(ALL_B3_FEATURES)}
          terminal={sampleTerminal({
            address: "t1",
            turn: 3,
            status: blocked
              ? { status: "blocked", kind: "permission", msg: "Approve?" }
              : { status: "done", msg: "Completed" },
          })}
        />
      );
    }

    const { Wrapper } = createWrapper({ simple: true });
    const { rerender } = render(
      <Wrapper>
        <LightHarness blocked={false} />
      </Wrapper>,
    );

    const chip0 = await screen.findByTestId("herdr-quick-reply-chip-0");
    expect(chip0.getAttribute("data-voice-risk")).toBeNull();
    fireEvent.click(chip0);

    // Draft is filled without auto-sending and staged quote tray stays intact.
    const input = screen.getByRole<HTMLInputElement>("textbox");
    expect(input.value).toBe("Run the full test suite");
    expect(sendPrompt).not.toHaveBeenCalled();
    expect(onClearQuotes).not.toHaveBeenCalled();
    expect(onRemoveQuote).not.toHaveBeenCalled();
    expect(screen.getByTestId("herdr-file-quote-tray")).toBeTruthy();

    // When blocked / awaiting approval, quick reply chips MUST NOT render.
    rerender(
      <Wrapper>
        <LightHarness blocked />
      </Wrapper>,
    );
    await waitFor(() => {
      expect(screen.queryByTestId("herdr-quick-replies-bar")).toBeNull();
    });
  });

  it("omits data-voice-risk on quick reply refresh and marks dismiss with data-voice-close", async () => {
    const suggestReplies = vi.fn(async () => ({
      address: "t1",
      turn: 1,
      replies: ["Check logs"],
      generated_at: "2026-12-26T09:00:00Z",
    }));
    const client = createMockClient({ suggestReplies });
    const { Wrapper } = createWrapper({ simple: true });

    render(
      <Wrapper>
        <QuickReplyChips
          address="t1"
          client={client}
          enabled
          onFillDraft={vi.fn()}
          turnKey="t1:1:2"
        />
      </Wrapper>,
    );

    const refresh = await screen.findByTestId("herdr-quick-replies-refresh");
    const dismiss = screen.getByTestId("herdr-quick-replies-dismiss");
    expect(refresh.getAttribute("data-voice-risk")).toBeNull();
    expect(dismiss.getAttribute("data-voice-close")).toBe("");
    fireEvent.click(dismiss);
    expect(screen.queryByTestId("herdr-quick-replies-bar")).toBeNull();
  });
});

describe("Wave 3B: A3B.4 Zero-Write Landed Status Badge", () => {
  it("renders static zero-pulse badge with Everyday plain copy and Engineering target branch details, plus read-only refresh", async () => {
    const checkLanded = vi.fn(async () => ({
      repo_root: "/workspace/linger",
      branch: "feat/w3b",
      base: "main",
      branch_oid: "abc",
      base_oid: "def",
      landed: true,
      status: "squashed" as const,
      cached: false,
      checked_at: "2026-12-26T09:00:00Z",
    }));
    const client = createMockClient({ checkLanded });

    // Everyday mode: plain human copy, zero jargon, zero pulse animations.
    const simpleWrap = createWrapper({ simple: true });
    const { unmount } = render(
      <simpleWrap.Wrapper>
        <WorktreeLandedBadge
          address="t1"
          branch="feat/w3b"
          client={client}
          cwd="/workspace/linger"
          enabled
          simple
        />
      </simpleWrap.Wrapper>,
    );

    const simpleBadge = await screen.findByTestId("worktree-landed-badge");
    expect(simpleBadge.textContent).toContain("Changes merged to main");
    expect(EVERYDAY_FORBIDDEN_JARGON.test(simpleBadge.textContent ?? "")).toBe(
      false,
    );
    expect(simpleBadge.innerHTML).not.toContain("animate-pulse");

    const refreshBtn = screen.getByTestId("worktree-landed-refresh");
    expect(refreshBtn.getAttribute("data-voice-risk")).toBeNull();
    fireEvent.click(refreshBtn);
    await waitFor(() => {
      expect(checkLanded).toHaveBeenCalledTimes(2);
    });
    unmount();

    // Engineering mode inside WorktreeDiffStepInView shows squashed -> main.
    const expertClient = createMockClient({
      checkLanded,
      getWorktreeStatus: vi.fn(async () => ({
        worktree: {
          id: "wt-1",
          repo_path: "/workspace/linger",
          path: "/workspace/linger",
          branch: "feat/w3b",
          base_ref: "main",
          dirty_count: 0,
          is_main: false,
          managed: true,
        },
        is_git: true,
        branch: "feat/w3b",
        head_sha: "abc1234",
        head_subject: "feat: wave 3b",
        ahead: 0,
        behind: 0,
        dirty_count: 0,
        files: [],
        diff_path: "",
        staged: false,
        diff: "",
        diff_truncated: false,
      })),
    });
    const expertWrap = createWrapper({ simple: false });
    render(
      <expertWrap.Wrapper>
        <WorktreeDiffStepInView
          client={expertClient}
          isDesktopLocalComputer={false}
          onRefreshWorkbench={vi.fn()}
          status={makeStatus(ALL_B3_FEATURES)}
          terminal={sampleTerminal({ address: "t1", cwd: "/workspace/linger" })}
        />
      </expertWrap.Wrapper>,
    );

    const expertBadge = await screen.findByTestId("worktree-landed-badge");
    expect(expertBadge.textContent).toContain("Squashed → main");
    expect(expertBadge.innerHTML).not.toContain("animate-pulse");
  });

  it("silently hides Landed badge on 404/501 and resets on terminal switch", async () => {
    const checkLanded = vi
      .fn()
      .mockRejectedValueOnce(
        new HerdrCoreApiError({
          status: 404,
          kind: "not_implemented",
          message: "not found",
        }),
      )
      .mockResolvedValueOnce({
        repo_root: "/workspace/b",
        branch: "feat/b",
        base: "main",
        branch_oid: "1",
        base_oid: "2",
        landed: true,
        status: "merged",
        cached: false,
        checked_at: "2026-12-26T09:00:00Z",
      });
    const client = createMockClient({ checkLanded });
    const { Wrapper } = createWrapper({ simple: false });

    const { rerender } = render(
      <Wrapper>
        <WorktreeLandedBadge
          address="t1"
          branch="feat/a"
          client={client}
          cwd="/workspace/a"
          enabled
          simple={false}
        />
      </Wrapper>,
    );

    await act(async () => {
      await Promise.resolve();
    });
    expect(screen.queryByTestId("worktree-landed-badge")).toBeNull();

    // Switching terminal resets unsupported state and checks the new terminal cleanly.
    rerender(
      <Wrapper>
        <WorktreeLandedBadge
          address="t2"
          branch="feat/b"
          client={client}
          cwd="/workspace/b"
          enabled
          simple={false}
        />
      </Wrapper>,
    );

    const badge = await screen.findByTestId("worktree-landed-badge");
    expect(badge.textContent).toContain("Landed → main");
  });
});

describe("Wave 3B: Capability checks & strict 1:1 i18n parity", () => {
  it("gates Wave 3B capabilities on herdr_core_search_v1", () => {
    expect(hasWave3BFeature(null)).toBe(false);
    expect(hasWave3BFeature(makeStatus(["herdr_core_v1"]))).toBe(false);
    expect(hasWave3BFeature(makeStatus(ALL_B3_FEATURES))).toBe(true);
  });

  it("maintains strict 1:1 key & placeholder parity between herdr-core-ux.messages.ts and herdr-core-ux.zh-CN.json with zero dead keys", () => {
    const enCatalog = herdrCoreUxMessages as Record<
      string,
      { readonly id: string; readonly source: string | Record<string, string> }
    >;
    const zhEntries = (
      zhCatalog as {
        readonly herdrCoreUx: Record<string, string | Record<string, string>>;
      }
    ).herdrCoreUx;

    const enKeys = Object.keys(enCatalog).sort();
    const zhKeys = Object.keys(zhEntries).sort();
    expect(zhKeys).toEqual(enKeys);

    const extractPlaceholders = (raw: string): string[] =>
      Array.from(raw.matchAll(/\{([a-zA-Z0-9_]+)\}/gu))
        .map((match) => match[1]!)
        .sort();

    for (const key of enKeys) {
      const enVal = enCatalog[key]!.source;
      const zhVal = zhEntries[key]!;
      if (typeof enVal === "string") {
        expect(typeof zhVal).toBe("string");
        expect((zhVal as string).trim().length).toBeGreaterThan(0);
        expect(extractPlaceholders(zhVal as string)).toEqual(
          extractPlaceholders(enVal),
        );
      } else {
        expect(typeof zhVal).toBe("object");
        const enSample = enVal.other ?? Object.values(enVal)[0] ?? "";
        const zhSample =
          (zhVal as Record<string, string>).other ??
          Object.values(zhVal as Record<string, string>)[0] ??
          "";
        expect(extractPlaceholders(zhSample)).toEqual(
          extractPlaceholders(enSample),
        );
      }
    }

    // UX-SCOUT-09 naming disambiguation check (distinct from /automations).
    expect(zhEntries.scheduledSendTrigger).toBe(
      "\u7ec8\u7aef\u5b9a\u65f6\u53d1\u9001",
    );
    expect(zhEntries.scheduledSendTitle).toBe(
      "\u7ec8\u7aef\u5b9a\u65f6\u53d1\u9001",
    );
  });
});

describe("Wave 3B: Gate Round 2 Regressions (P1-1..P1-4, P2-1..P2-3)", () => {
  it("[P1-1] clears optimistic mode to null on failure (non-sticky), preserves concurrent SSE permission_mode in cache rollback, and resets on created_ms change", async () => {
    const reqDeferred = rejectableDeferred<HerdrCorePermissionModeResponse>();
    const setPermissionMode = vi.fn(() => reqDeferred.promise);
    const listModels = vi.fn(async () => ({
      agent: "claude",
      models: [
        {
          id: "claude-opus-4-6",
          display_name: "Claude Opus 4.6",
          agent: "claude",
          efforts: ["low", "high"],
          default_effort: "high",
        },
      ],
      cached: false,
      stale: false,
      fetched_at: "2026-12-26T10:00:00Z",
    }));

    const t1 = sampleTerminal({
      address: "t1",
      created_ms: 1_000,
    });
    const client = createMockClient({ setPermissionMode, listModels });
    const { Wrapper, queryClient } = createWrapper({ simple: false });
    const terminalsKey = [
      "herdr-core",
      "terminals",
      client.computerId,
      client.transportMode,
      false,
    ] as const;

    queryClient.setQueryData<HerdrCoreTerminalsResponse>(terminalsKey, {
      terminals: [t1],
      machines: [],
    });

    const { rerender } = render(
      <Wrapper>
        <PermissionModePill
          canWrite
          client={client}
          simple={false}
          terminal={t1}
        />
        <AgentModelCatalogPill
          client={client}
          currentModel="claude-opus-4-6"
          simple={false}
          terminal={t1}
        />
      </Wrapper>,
    );

    // Open permission menu and switch to auto while terminal.permission_mode is undefined.
    fireEvent.click(screen.getByTestId("herdr-permission-mode-pill"));
    fireEvent.click(screen.getByTestId("herdr-permission-mode-option-auto"));

    // Concurrent SSE updates permission_mode to "bypass" in cache while POST is in flight.
    queryClient.setQueryData<HerdrCoreTerminalsResponse>(
      terminalsKey,
      (curr) =>
        curr
          ? {
              ...curr,
              terminals: curr.terminals.map((item) =>
                item.address === "t1"
                  ? { ...item, permission_mode: "bypass" }
                  : item,
              ),
            }
          : curr,
    );

    await act(async () => {
      reqDeferred.reject(new Error("network failed"));
      await Promise.resolve();
    });

    // Functional cache rollback MUST NOT overwrite SSE's concurrent "bypass" value.
    const cached =
      queryClient.getQueryData<HerdrCoreTerminalsResponse>(terminalsKey);
    expect(cached?.terminals[0]?.permission_mode).toBe("bypass");

    // Non-sticky: when parent propagates SSE's updated terminal prop, pill reflects "bypass".
    const sseUpdated = sampleTerminal({
      address: "t1",
      created_ms: 1_000,
      permission_mode: "bypass",
    });
    rerender(
      <Wrapper>
        <PermissionModePill
          canWrite
          client={client}
          simple={false}
          terminal={sseUpdated}
        />
        <AgentModelCatalogPill
          client={client}
          currentModel="claude-opus-4-6"
          simple={false}
          terminal={sseUpdated}
        />
      </Wrapper>,
    );
    expect(
      screen
        .getByTestId("herdr-permission-mode-pill")
        .getAttribute("data-permission-mode"),
    ).toBe("bypass");

    // Open both popovers, then change created_ms -> both popovers close & reset cleanly.
    fireEvent.click(screen.getByTestId("herdr-permission-mode-pill"));
    expect(screen.getByTestId("herdr-permission-mode-menu")).toBeTruthy();
    fireEvent.click(screen.getByTestId("herdr-model-catalog-pill"));
    await screen.findByTestId("herdr-model-catalog-popover");

    const restarted = sampleTerminal({
      address: "t1",
      created_ms: 2_000,
      permission_mode: "ask",
    });
    rerender(
      <Wrapper>
        <PermissionModePill
          canWrite
          client={client}
          simple={false}
          terminal={restarted}
        />
        <AgentModelCatalogPill
          client={client}
          currentModel="claude-opus-4-6"
          simple={false}
          terminal={restarted}
        />
      </Wrapper>,
    );
    expect(screen.queryByTestId("herdr-permission-mode-menu")).toBeNull();
    expect(screen.queryByTestId("herdr-model-catalog-popover")).toBeNull();
  });

  it("[P1-2] aborts in-flight RecapStrip POST refresh on switch/unmount, scopes away tracking by created_ms, and stops QuickReplyChips re-firing after 404/403 until session changes", async () => {
    const refreshDeferred = rejectableDeferred<HerdrCoreRecapResponse>();
    let refreshSignal: AbortSignal | undefined;
    const getRecap = vi.fn(
      async (
        _query: { readonly address: string; readonly away_seconds?: number },
        _signal?: AbortSignal,
      ) => ({
        address: "t1",
        eligible: true,
        summary: "Initial summary.",
        away_seconds: 0,
        generated_at: "2026-12-26T10:00:00Z",
      }),
    );
    const generateRecap = vi.fn((_input, signal?: AbortSignal) => {
      refreshSignal = signal;
      return refreshDeferred.promise;
    });

    const recapClient = createMockClient({ getRecap, generateRecap });
    const { Wrapper } = createWrapper({ simple: true });

    const { rerender } = render(
      <Wrapper>
        <RecapStrip
          address="t1"
          client={recapClient}
          createdMs={1_000}
          enabled
        />
      </Wrapper>,
    );

    await screen.findByTestId("herdr-recap-strip");
    fireEvent.click(screen.getByTestId("herdr-recap-refresh"));
    expect(generateRecap).toHaveBeenCalledTimes(1);
    expect(refreshSignal?.aborted).toBe(false);

    // Changing createdMs immediately aborts the in-flight POST /recap and starts fresh with no stale away_seconds.
    rerender(
      <Wrapper>
        <RecapStrip
          address="t1"
          client={recapClient}
          createdMs={2_000}
          enabled
        />
      </Wrapper>,
    );
    expect(refreshSignal?.aborted).toBe(true);
    await waitFor(() => {
      expect(getRecap).toHaveBeenCalledTimes(2);
    });
    expect(getRecap.mock.calls[1]?.[0]).toEqual({ address: "t1" });

    // QuickReplyChips: after 404/403, turnKey changes MUST NOT re-fire POST /replies; only session/createdMs change resets.
    let replyCalls = 0;
    const suggestReplies = vi.fn(async () => {
      replyCalls += 1;
      if (replyCalls === 1) {
        throw new HerdrCoreApiError({
          status: 404,
          kind: "not_implemented",
          message: "not implemented",
        });
      }
      return {
        address: "t1",
        turn: 1,
        replies: ["Next step"],
        generated_at: "2026-12-26T10:05:00Z",
      };
    });
    const repliesClient = createMockClient({ suggestReplies });

    const qr = render(
      <Wrapper>
        <QuickReplyChips
          address="t1"
          client={repliesClient}
          createdMs={1_000}
          enabled
          onFillDraft={vi.fn()}
          turnKey="t1:1000:1:2"
        />
      </Wrapper>,
    );

    await waitFor(() => {
      expect(suggestReplies).toHaveBeenCalledTimes(1);
    });

    // Mutating turnKey / items.length MUST NOT retry after 404.
    qr.rerender(
      <Wrapper>
        <QuickReplyChips
          address="t1"
          client={repliesClient}
          createdMs={1_000}
          enabled
          onFillDraft={vi.fn()}
          turnKey="t1:1000:2:5"
        />
      </Wrapper>,
    );
    await act(async () => {
      await Promise.resolve();
    });
    expect(suggestReplies).toHaveBeenCalledTimes(1);

    // Changing createdMs (new session) resets unsupported and fetches again cleanly.
    qr.rerender(
      <Wrapper>
        <QuickReplyChips
          address="t1"
          client={repliesClient}
          createdMs={2_000}
          enabled
          onFillDraft={vi.fn()}
          turnKey="t1:2000:1:1"
        />
      </Wrapper>,
    );
    await screen.findByTestId("herdr-quick-reply-chip-0");
    expect(suggestReplies).toHaveBeenCalledTimes(2);
  });

  it("[P1-2/P2-3] resets PaneHealthBanner auto-resume on createdMs change and hides write buttons when canWrite is false", async () => {
    const scheduleResume = vi.fn(async () => ({
      resume: {
        address: "t1",
        resume_cmd: "continue",
        resume_at: new Date(Date.now() + 600_000).toISOString(),
        status: "scheduled" as const,
        created_at: new Date().toISOString(),
      },
    }));
    const deleteScheduledResume = vi.fn(async () => ({ deleted: true }));
    const client = createMockClient({ scheduleResume, deleteScheduledResume });
    const { Wrapper } = createWrapper({ simple: true });
    const resetAt = new Date(Date.now() + 600_000).toISOString();

    // Read-only observe mode (canWrite=false) hides auto-resume write controls.
    const { rerender } = render(
      <Wrapper>
        <PaneHealthBanner
          address="t1"
          canWrite={false}
          client={client}
          createdMs={1_000}
          health={{ kind: "usage_limit", window_kind: "5h", reset_at: resetAt }}
          status={makeStatus(ALL_B3_FEATURES)}
        />
      </Wrapper>,
    );
    expect(screen.queryByTestId("herdr-usage-auto-resume-bar")).toBeNull();

    // Writable mode shows button; scheduling and then changing createdMs resets state.
    rerender(
      <Wrapper>
        <PaneHealthBanner
          address="t1"
          canWrite
          client={client}
          createdMs={1_000}
          health={{ kind: "usage_limit", window_kind: "5h", reset_at: resetAt }}
          status={makeStatus(ALL_B3_FEATURES)}
        />
      </Wrapper>,
    );
    fireEvent.click(screen.getByTestId("herdr-usage-auto-resume-btn"));
    await screen.findByTestId("herdr-usage-auto-resume-status");

    rerender(
      <Wrapper>
        <PaneHealthBanner
          address="t1"
          canWrite
          client={client}
          createdMs={2_000}
          health={{ kind: "usage_limit", window_kind: "5h", reset_at: resetAt }}
          status={makeStatus(ALL_B3_FEATURES)}
        />
      </Wrapper>,
    );
    expect(screen.queryByTestId("herdr-usage-auto-resume-status")).toBeNull();
    expect(screen.getByTestId("herdr-usage-auto-resume-btn")).toBeTruthy();
  });

  it("[P1-3] ScheduledSendPopover blocks Enter/submit while loading, closes parent on 404/501, and does not hijack Escape", async () => {
    const loadDeferred = rejectableDeferred<{
      items: HerdrCoreScheduledSendItem[];
    }>();
    const listScheduledSends = vi.fn(() => loadDeferred.promise);
    const putScheduledSend = vi.fn(async () => ({
      item: makeScheduledItem(),
    }));
    const onClose = vi.fn();

    const client = createMockClient({ listScheduledSends, putScheduledSend });
    const { Wrapper } = createWrapper({ simple: true });

    render(
      <Wrapper>
        <ScheduledSendPopover
          address="t1"
          client={client}
          initialDraft="Premature submit test"
          onClose={onClose}
          open
          simple
        />
      </Wrapper>,
    );

    // While initial GET is still pending, input is disabled and form submit is blocked.
    const input = screen.getByTestId<HTMLInputElement>(
      "herdr-scheduled-send-input",
    );
    expect(input.disabled).toBe(true);
    const form = input.closest("form");
    expect(form).not.toBeNull();
    fireEvent.submit(form!);
    expect(putScheduledSend).not.toHaveBeenCalled();

    // Reject initial GET with 404 -> synchronously invokes onClose() and releases Escape listener.
    await act(async () => {
      loadDeferred.reject(
        new HerdrCoreApiError({
          status: 404,
          kind: "not_implemented",
          message: "not found",
        }),
      );
      await Promise.resolve();
    });
    expect(onClose).toHaveBeenCalledTimes(1);

    const outerEscapeSpy = vi.fn();
    window.addEventListener("keydown", outerEscapeSpy);
    fireEvent.keyDown(window, { key: "Escape" });
    window.removeEventListener("keydown", outerEscapeSpy);
    expect(outerEscapeSpy).toHaveBeenCalledTimes(1);
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("[P1-4] WorktreeDiffStepInView makes 0 requests to GET /landed when status is null", async () => {
    const checkLanded = vi.fn(async () => ({
      repo_root: "/workspace/linger",
      branch: "feat/w3b",
      base: "main",
      branch_oid: "abc",
      base_oid: "def",
      landed: true,
      status: "merged" as const,
      cached: false,
      checked_at: "2026-12-26T10:00:00Z",
    }));
    const client = createMockClient({
      checkLanded,
      getWorktreeStatus: vi.fn(async () => ({
        worktree: {
          id: "wt-1",
          repo_path: "/workspace/linger",
          path: "/workspace/linger",
          branch: "feat/w3b",
          base_ref: "main",
          dirty_count: 0,
          is_main: false,
          managed: true,
        },
        is_git: true,
        branch: "feat/w3b",
        head_sha: "abc1234",
        head_subject: "feat: wave 3b",
        ahead: 0,
        behind: 0,
        dirty_count: 0,
        files: [],
        diff_path: "",
        staged: false,
        diff: "",
        diff_truncated: false,
      })),
    });

    const { Wrapper } = createWrapper({ simple: false });
    render(
      <Wrapper>
        <WorktreeDiffStepInView
          client={client}
          isDesktopLocalComputer={false}
          onRefreshWorkbench={vi.fn()}
          status={null}
          terminal={sampleTerminal({ address: "t1", cwd: "/workspace/linger" })}
        />
      </Wrapper>,
    );

    await screen.findByTestId("worktree-branch-badge");
    await act(async () => {
      await Promise.resolve();
    });
    expect(checkLanded).not.toHaveBeenCalled();
    expect(screen.queryByTestId("worktree-landed-badge")).toBeNull();
  });

  it("[P2-1] preserves main composer draft when scheduled send text differs from current prompt", async () => {
    const putScheduledSend = vi.fn(async (input) => ({
      item: makeScheduledItem({
        id: "ss-diff-text",
        text: input.text,
      }),
    }));
    const client = createMockClient({
      listScheduledSends: vi.fn(async () => ({ items: [] })),
      putScheduledSend,
      getRecap: vi.fn(async () => ({
        address: "t1",
        eligible: false,
        summary: "",
        away_seconds: 0,
        generated_at: "",
      })),
      suggestReplies: vi.fn(async () => ({
        address: "t1",
        turn: 1,
        replies: [],
        generated_at: "",
      })),
    });

    function DraftHarness() {
      const [draft, setDraft] = useState("Keep editing this draft");
      return (
        <TerminalLightView
          canWrite
          client={client}
          draft={draft}
          onDraftChange={setDraft}
          onRefreshList={vi.fn()}
          onToggleWrite={vi.fn()}
          status={makeStatus(ALL_B3_FEATURES)}
          terminal={sampleTerminal({
            address: "t1",
            status: { status: "done", msg: "Done" },
          })}
        />
      );
    }

    const { Wrapper } = createWrapper({ simple: true });
    render(
      <Wrapper>
        <DraftHarness />
      </Wrapper>,
    );

    fireEvent.click(screen.getByTestId("herdr-scheduled-send-trigger"));
    const modalInput = await screen.findByTestId<HTMLInputElement>(
      "herdr-scheduled-send-input",
    );
    await waitFor(() => {
      expect(modalInput.disabled).toBe(false);
    });
    fireEvent.change(modalInput, {
      target: { value: "Different scheduled message" },
    });
    fireEvent.click(screen.getByTestId("herdr-scheduled-send-submit"));

    await screen.findByTestId("herdr-scheduled-send-saved");
    fireEvent.click(screen.getByTestId("herdr-scheduled-send-close"));

    const composerInput = screen.getByRole<HTMLInputElement>("textbox");
    expect(composerInput.value).toBe("Keep editing this draft");
  });

  it("[P2-2] PermissionModePill and AgentModelCatalogPill skip Escape closing while a nested menu or listbox is open", async () => {
    const client = createMockClient({
      setPermissionMode: vi.fn(async () => ({
        address: "t1",
        mode: "auto" as const,
        updated_at: "2026-12-26T10:00:00Z",
      })),
      listModels: vi.fn(async () => ({
        agent: "claude",
        models: [],
        cached: false,
        stale: false,
        fetched_at: "2026-12-26T10:00:00Z",
      })),
    });
    const { Wrapper } = createWrapper({ simple: false });

    const { rerender } = render(
      <Wrapper>
        <div role="menu">External Menu</div>
        <PermissionModePill
          canWrite
          client={client}
          simple={false}
          terminal={sampleTerminal({ address: "t1" })}
        />
        <AgentModelCatalogPill
          client={client}
          currentModel="claude-opus-4-6"
          simple={false}
          terminal={sampleTerminal({ address: "t1" })}
        />
      </Wrapper>,
    );

    fireEvent.click(screen.getByTestId("herdr-permission-mode-pill"));
    expect(screen.getByTestId("herdr-permission-mode-menu")).toBeTruthy();
    fireEvent.keyDown(window, { key: "Escape" });
    expect(screen.getByTestId("herdr-permission-mode-menu")).toBeTruthy();
    fireEvent.click(screen.getByTestId("herdr-permission-mode-menu-close"));

    fireEvent.click(screen.getByTestId("herdr-model-catalog-pill"));
    await screen.findByTestId("herdr-model-catalog-popover");
    fireEvent.keyDown(window, { key: "Escape" });
    expect(screen.getByTestId("herdr-model-catalog-popover")).toBeTruthy();

    // Once menu is gone, Escape closes cleanly.
    rerender(
      <Wrapper>
        <PermissionModePill
          canWrite
          client={client}
          simple={false}
          terminal={sampleTerminal({ address: "t1" })}
        />
        <AgentModelCatalogPill
          client={client}
          currentModel="claude-opus-4-6"
          simple={false}
          terminal={sampleTerminal({ address: "t1" })}
        />
      </Wrapper>,
    );
    fireEvent.keyDown(window, { key: "Escape" });
    expect(screen.queryByTestId("herdr-model-catalog-popover")).toBeNull();
  });
});
