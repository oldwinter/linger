import { requestUrlText } from "@linger/service-kit";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { resetLanguageForTest } from "@/i18n/language";

import { createVoiceCompanionClient, VoiceCompanionApiError } from "./api";
import { MeetingCoachSidebar } from "./meeting-coach-sidebar";
import {
  resetMeetingCoachEnabledForTest,
  setMeetingCoachEnabled,
} from "./meeting-coach-toggle";
import type { MeetingCoachStateSnapshot } from "./types";
import { VoiceCompanionPage } from "./voice-companion-page";

const LEAKED_SOCKET_STACK =
  "ENOENT: no such file or directory, open '/var/folders/xx/synthetic-sandbox/daemon.sock' at connectLocalSocket (/app/internal/ipc.js:142:11)";

function makeCoachState(
  overrides: Partial<MeetingCoachStateSnapshot> = {},
): MeetingCoachStateSnapshot {
  return {
    privacy: {
      localOnly: true,
      cloudUploadBlocked: true,
      asrEndpointHost: "127.0.0.1:8765",
      llmEndpointHost: null,
    },
    quietMode: false,
    pinnedCardIds: [],
    windowChunkCount: 2,
    cards: [
      {
        id: "card-a",
        category: "jargon_gloss",
        title: "NRR",
        summary: "Net Revenue Retention.",
        speaker: "Elena",
        sourceExcerpt: "Our NRR is 118%.",
        dedupeKey: "jargon:nrr",
        confidence: 0.92,
        createdAtMs: 12_000,
        pinned: false,
        origin: "deterministic",
      },
      {
        id: "card-b",
        category: "key_figure",
        title: "ARR Target",
        summary: "Annual recurring target $2M.",
        speaker: "Marcus",
        sourceExcerpt: "Targeting $2M ARR.",
        dedupeKey: "figure:arr",
        confidence: 0.95,
        createdAtMs: 24_000,
        pinned: false,
        origin: "deterministic",
      },
    ],
    ...overrides,
  };
}

function createQueryClient(): QueryClient {
  return new QueryClient({
    defaultOptions: {
      queries: { retry: false },
      mutations: { retry: false },
    },
  });
}

afterEach(() => {
  cleanup();
  resetLanguageForTest();
  setMeetingCoachEnabled(false);
  resetMeetingCoachEnabledForTest();
  vi.restoreAllMocks();
});

describe("voice-companion API error redaction", () => {
  it("masks 500 and 502 error messages so backend paths, sockets, and stacks never leak", async () => {
    for (const [status, code] of [
      [500, "INTERNAL_ERROR"],
      [502, "UPSTREAM_UNAVAILABLE"],
    ] as const) {
      const client = createVoiceCompanionClient({
        baseOrigin: "http://127.0.0.1:4100",
        fetchImpl: async () =>
          Response.json(
            {
              error: {
                code,
                message: LEAKED_SOCKET_STACK,
                request_id: "req-vc-5xx",
              },
            },
            { status },
          ),
      });

      let caught: unknown;
      try {
        await client.resetMeetingCoach();
      } catch (error) {
        caught = error;
      }

      expect(caught).toBeInstanceOf(VoiceCompanionApiError);
      const apiErr = caught as VoiceCompanionApiError;
      expect(apiErr.status).toBe(status);
      expect(apiErr.code).toBe(code);
      expect(apiErr.message).toBe(`Voice companion request failed (${status})`);
      expect(apiErr.message).not.toContain("daemon.sock");
      expect(apiErr.message).not.toContain("ipc.js");
      expect(apiErr.message).not.toContain("ENOENT");
    }
  });

  it("preserves clean 4xx domain messages while redacting unsafe 4xx details and network errors", async () => {
    const cleanClient = createVoiceCompanionClient({
      baseOrigin: "http://127.0.0.1:4100",
      fetchImpl: async () =>
        Response.json(
          {
            error: {
              code: "INVALID_REQUEST",
              message: "Voice clip must be under 30 seconds.",
            },
          },
          { status: 400 },
        ),
    });
    await expect(cleanClient.listVoices()).rejects.toMatchObject({
      message: "Voice clip must be under 30 seconds.",
      status: 400,
    });

    const leaky4xxClient = createVoiceCompanionClient({
      baseOrigin: "http://127.0.0.1:4100",
      fetchImpl: async () =>
        Response.json(
          {
            error: {
              code: "INVALID_REQUEST",
              message: LEAKED_SOCKET_STACK,
            },
          },
          { status: 400 },
        ),
    });
    await expect(leaky4xxClient.listVoices()).rejects.toMatchObject({
      message: "Voice companion request failed (400)",
      status: 400,
    });

    const networkClient = createVoiceCompanionClient({
      baseOrigin: "http://127.0.0.1:4100",
      fetchImpl: async () => {
        throw new Error(LEAKED_SOCKET_STACK);
      },
    });
    await expect(networkClient.listVoices()).rejects.toMatchObject({
      code: "network_error",
      message: "Unable to reach local voice companion service.",
      status: 0,
    });
  });
});

describe("Meeting Coach synchronous useRef double-submit locks", () => {
  it("deduplicates same-tick Reset, Quiet mode, and same-card Pin clicks while allowing distinct cards and post-error retries", async () => {
    setMeetingCoachEnabled(true);

    let coachState = makeCoachState();
    let resetCalls = 0;
    let modeCalls = 0;
    const pinCalls: string[] = [];

    let releaseReset!: (fail?: boolean) => void;
    let releaseMode!: (fail?: boolean) => void;
    const pinGates = new Map<string, (fail?: boolean) => void>();

    const fetchMock = vi.fn<typeof fetch>(async (input, init) => {
      const url = new URL(requestUrlText(input));
      const method = (init?.method ?? "GET").toUpperCase();

      if (method === "GET" && url.pathname.endsWith("/voices")) {
        return Response.json({
          profiles: [],
          assignments: { another_me: null, podcast_host: null, co_host: null },
        });
      }
      if (method === "GET" && url.pathname.endsWith("/briefings/latest")) {
        return Response.json({ briefing: null });
      }
      if (method === "GET" && url.pathname.endsWith("/meeting-coach/state")) {
        return Response.json(coachState);
      }

      if (method === "POST" && url.pathname.endsWith("/meeting-coach/reset")) {
        resetCalls += 1;
        const fail = await new Promise<boolean>((resolve) => {
          releaseReset = (shouldFail = false) => resolve(shouldFail);
        });
        if (fail) {
          return Response.json(
            {
              error: {
                code: "INTERNAL_ERROR",
                message: LEAKED_SOCKET_STACK,
              },
            },
            { status: 500 },
          );
        }
        return Response.json(coachState);
      }

      if (method === "POST" && url.pathname.endsWith("/meeting-coach/mode")) {
        modeCalls += 1;
        const body = JSON.parse(
          typeof init?.body === "string" ? init.body : "{}",
        ) as {
          quietMode: boolean;
        };
        const fail = await new Promise<boolean>((resolve) => {
          releaseMode = (shouldFail = false) => resolve(shouldFail);
        });
        if (fail) {
          return Response.json(
            { error: { code: "INTERNAL_ERROR", message: LEAKED_SOCKET_STACK } },
            { status: 500 },
          );
        }
        coachState = { ...coachState, quietMode: body.quietMode };
        return Response.json({ quietMode: body.quietMode });
      }

      const pinMatch = url.pathname.match(
        /\/meeting-coach\/cards\/([^/]+)\/pin$/,
      );
      if (method === "POST" && pinMatch?.[1]) {
        const cardId = decodeURIComponent(pinMatch[1]);
        pinCalls.push(cardId);
        const body = JSON.parse(
          typeof init?.body === "string" ? init.body : "{}",
        ) as {
          pinned: boolean;
        };
        const fail = await new Promise<boolean>((resolve) => {
          pinGates.set(`${cardId}#${pinCalls.length}`, (shouldFail = false) =>
            resolve(shouldFail),
          );
        });
        if (fail) {
          return Response.json(
            { error: { code: "INTERNAL_ERROR", message: LEAKED_SOCKET_STACK } },
            { status: 500 },
          );
        }
        const target = coachState.cards.find((card) => card.id === cardId)!;
        const updatedCard = { ...target, pinned: body.pinned };
        coachState = {
          ...coachState,
          cards: coachState.cards.map((card) =>
            card.id === cardId ? updatedCard : card,
          ),
        };
        return Response.json({ card: updatedCard });
      }

      return Response.json({}, { status: 404 });
    });

    const client = createVoiceCompanionClient({
      baseOrigin: "http://127.0.0.1:4100",
      fetchImpl: fetchMock,
    });

    render(
      <QueryClientProvider client={createQueryClient()}>
        <VoiceCompanionPage client={client} scope="coach-lock-scope" />
      </QueryClientProvider>,
    );

    const resetBtn = await screen.findByRole("button", {
      name: "Clear meeting coach cards",
    });
    const modeBtn = screen.getByRole("button", { name: "Active" });
    const pinABtn = screen.getByRole("button", { name: "Pin NRR to notes" });
    const pinBBtn = screen.getByRole("button", {
      name: "Pin ARR Target to notes",
    });

    // 1. Same-tick double-click on Reset -> strictly 1 POST; error unlocks retry.
    fireEvent.click(resetBtn);
    fireEvent.click(resetBtn);
    await waitFor(() => expect(resetCalls).toBe(1));
    releaseReset(true);
    expect(
      await screen.findByText(
        "Unable to connect to the local Voice Companion service.",
      ),
    ).toBeVisible();
    expect(screen.queryByText(/daemon\.sock/)).toBeNull();

    // Retry Reset succeeds once unlocked.
    fireEvent.click(
      screen.getByRole("button", { name: "Clear meeting coach cards" }),
    );
    await waitFor(() => expect(resetCalls).toBe(2));
    releaseReset(false);
    await waitFor(() =>
      expect(
        screen.getByRole("button", { name: "Clear meeting coach cards" }),
      ).toBeEnabled(),
    );

    // 2. Same-tick double-click on Quiet mode -> strictly 1 POST; error unlocks retry.
    fireEvent.click(modeBtn);
    fireEvent.click(modeBtn);
    await waitFor(() => expect(modeCalls).toBe(1));
    releaseMode(true);
    await waitFor(() => expect(modeBtn).toBeEnabled());

    fireEvent.click(modeBtn);
    await waitFor(() => expect(modeCalls).toBe(2));
    releaseMode(false);
    expect(await screen.findByRole("button", { name: "Quiet" })).toBeVisible();

    // 3. Same-tick double-click on Card A -> 1 POST for Card A, while Card B is allowed concurrently.
    fireEvent.click(pinABtn);
    fireEvent.click(pinABtn);
    fireEvent.click(pinBBtn);
    fireEvent.click(pinBBtn);
    await waitFor(() => expect(pinCalls).toEqual(["card-a", "card-b"]));

    // Fail Card A and resolve Card B -> Card A unlocks cleanly for retry.
    pinGates.get("card-a#1")?.(true);
    pinGates.get("card-b#2")?.(false);
    await waitFor(() =>
      expect(
        screen.getByRole("button", { name: "Pin NRR to notes" }),
      ).toBeEnabled(),
    );

    fireEvent.click(screen.getByRole("button", { name: "Pin NRR to notes" }));
    await waitFor(() =>
      expect(pinCalls).toEqual(["card-a", "card-b", "card-a"]),
    );
    pinGates.get("card-a#3")?.(false);
    await waitFor(() =>
      expect(
        screen.getByRole("button", { name: "Unpin NRR from notes" }),
      ).toBeVisible(),
    );
  });

  it("guards async callbacks inside MeetingCoachSidebar itself without blocking distinct cards", async () => {
    let resolvePinA!: () => void;
    let resolvePinB!: () => void;
    let resolveQuiet!: () => void;
    let resolveReset!: () => void;

    const onTogglePinCard = vi.fn((cardId: string) => {
      return new Promise<void>((resolve) => {
        if (cardId === "card-a") resolvePinA = resolve;
        else resolvePinB = resolve;
      });
    });
    const onToggleQuietMode = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          resolveQuiet = resolve;
        }),
    );
    const onReset = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          resolveReset = resolve;
        }),
    );

    render(
      <MeetingCoachSidebar
        onReset={onReset}
        onTogglePinCard={onTogglePinCard}
        onToggleQuietMode={onToggleQuietMode}
        state={makeCoachState()}
      />,
    );

    const resetBtn = screen.getByRole("button", {
      name: "Clear meeting coach cards",
    });
    const modeBtn = screen.getByRole("button", { name: "Active" });
    const pinABtn = screen.getByRole("button", { name: "Pin NRR to notes" });
    const pinBBtn = screen.getByRole("button", {
      name: "Pin ARR Target to notes",
    });

    fireEvent.click(resetBtn);
    fireEvent.click(resetBtn);
    expect(onReset).toHaveBeenCalledTimes(1);

    fireEvent.click(modeBtn);
    fireEvent.click(modeBtn);
    expect(onToggleQuietMode).toHaveBeenCalledTimes(1);

    fireEvent.click(pinABtn);
    fireEvent.click(pinABtn);
    fireEvent.click(pinBBtn);
    fireEvent.click(pinBBtn);
    expect(onTogglePinCard).toHaveBeenCalledTimes(2);
    expect(onTogglePinCard).toHaveBeenNthCalledWith(1, "card-a", true);
    expect(onTogglePinCard).toHaveBeenNthCalledWith(2, "card-b", true);

    resolveReset();
    resolveQuiet();
    resolvePinA();
    resolvePinB();

    await waitFor(() => {
      fireEvent.click(pinABtn);
      expect(onTogglePinCard).toHaveBeenCalledTimes(3);
    });
  });

  it("releases MeetingCoachSidebar locks after a rejected reset, quiet toggle, or pin without an unhandled rejection", async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => {
      unhandled.push(reason);
    };
    process.on("unhandledRejection", onUnhandled);
    try {
      const onReset = vi.fn(() => Promise.reject(new Error("reset failed")));
      const onToggleQuietMode = vi.fn(() =>
        Promise.reject(new Error("quiet failed")),
      );
      const onTogglePinCard = vi.fn(() =>
        Promise.reject(new Error("pin failed")),
      );

      render(
        <MeetingCoachSidebar
          onReset={onReset}
          onTogglePinCard={onTogglePinCard}
          onToggleQuietMode={onToggleQuietMode}
          state={makeCoachState()}
        />,
      );

      fireEvent.click(
        screen.getByRole("button", { name: "Clear meeting coach cards" }),
      );
      fireEvent.click(screen.getByRole("button", { name: "Active" }));
      fireEvent.click(screen.getByRole("button", { name: "Pin NRR to notes" }));

      await waitFor(() => {
        fireEvent.click(
          screen.getByRole("button", { name: "Clear meeting coach cards" }),
        );
        expect(onReset).toHaveBeenCalledTimes(2);
      });
      fireEvent.click(screen.getByRole("button", { name: "Active" }));
      fireEvent.click(screen.getByRole("button", { name: "Pin NRR to notes" }));
      expect(onToggleQuietMode).toHaveBeenCalledTimes(2);
      expect(onTogglePinCard).toHaveBeenCalledTimes(2);
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(unhandled).toEqual([]);
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  });
});
