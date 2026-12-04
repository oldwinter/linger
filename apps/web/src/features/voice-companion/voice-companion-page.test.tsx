import { requestUrlText } from "@linger/service-kit";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { MemoryRouter, Route, Routes } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";

import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";

import { createVoiceCompanionClient } from "./api";
import type {
  BriefingSessionView,
  MeetingCoachStateSnapshot,
  VoiceRegistrySnapshot,
} from "./types";
import { VoiceCompanionPage } from "./voice-companion-page";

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
});

describe("VoiceCompanionPage", () => {
  it("hydrates from the typed API client, switches tabs, mutates state, and never touches browser Web Storage", async () => {
    const getItemSpy = vi.spyOn(Storage.prototype, "getItem");
    const setItemSpy = vi.spyOn(Storage.prototype, "setItem");

    let voicesState: VoiceRegistrySnapshot = {
      profiles: [
        {
          id: "vp-main",
          name: "My Clone",
          role: "another_me",
          referenceAudioPath: "/local/voices/clips/vp-main.wav",
          sampleRateHz: 24_000,
          durationSec: 10,
          qualityScore: 95,
          createdAt: "2026-12-02T08:00:00.000Z",
        },
      ],
      assignments: {
        another_me: "vp-main",
        podcast_host: "vp-main",
        co_host: null,
      },
    };

    let briefingState: BriefingSessionView | null = null;
    let coachState: MeetingCoachStateSnapshot = {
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
          id: "card-1",
          category: "jargon_gloss",
          title: "ARR",
          summary: "Annual Recurring Revenue.",
          speaker: "Dana",
          sourceExcerpt: "ARR grew 30%.",
          dedupeKey: "jargon:arr",
          confidence: 0.92,
          createdAtMs: 4_000,
          pinned: false,
          origin: "deterministic",
        },
      ],
    };

    const fetchMock = vi.fn<typeof fetch>(async (input, init) => {
      const url = new URL(requestUrlText(input));
      const method = (init?.method ?? "GET").toUpperCase();
      const body =
        typeof init?.body === "string"
          ? (JSON.parse(init.body) as Record<string, unknown>)
          : {};

      if (method === "GET" && url.pathname.endsWith("/voices")) {
        return new Response(JSON.stringify(voicesState), { status: 200 });
      }
      if (method === "GET" && url.pathname.endsWith("/briefings/latest")) {
        return new Response(JSON.stringify({ briefing: briefingState }), {
          status: 200,
        });
      }
      if (method === "POST" && url.pathname.endsWith("/briefings/generate")) {
        briefingState = {
          manifest: {
            id: "brief_new",
            title: "Today Commute Briefing",
            style: body.style === "solo" ? "solo" : "duo",
            generatedBy: "deterministic_fallback",
            createdAt: "2026-12-02T09:00:00.000Z",
            totalDurationMs: 120_000,
            targetDurationSec: 240,
            audioFormat: "script_only",
            voiceProfiles: {
              hostProfileId: "vp-main",
              coHostProfileId: null,
              anotherMeProfileId: "vp-main",
            },
            chapters: [
              {
                chapterId: "ch_1",
                index: 0,
                title: "Opening Catch-Up",
                speaker: "My Clone",
                speakerRole: "podcast_host",
                voiceProfileId: "vp-main",
                text: "Good morning! Here is your commute summary.",
                startMs: 0,
                endMs: 120_000,
                durationMs: 120_000,
              },
            ],
          },
          playback: {
            kind: "idle",
            positionMs: 0,
            chapterIndex: 0,
            playbackRate: 1,
          },
        };
        return new Response(JSON.stringify(briefingState), { status: 201 });
      }
      if (method === "GET" && url.pathname.endsWith("/meeting-coach/state")) {
        return new Response(JSON.stringify(coachState), { status: 200 });
      }
      if (method === "POST" && url.pathname.endsWith("/meeting-coach/mode")) {
        coachState = { ...coachState, quietMode: Boolean(body.quietMode) };
        return new Response(
          JSON.stringify({ quietMode: coachState.quietMode }),
          {
            status: 200,
          },
        );
      }
      if (
        method === "POST" &&
        url.pathname.endsWith("/meeting-coach/cards/card-1/pin")
      ) {
        const pinned = Boolean(body.pinned);
        const updatedCard = { ...coachState.cards[0]!, pinned };
        coachState = {
          ...coachState,
          cards: [updatedCard],
          pinnedCardIds: pinned ? [updatedCard.id] : [],
        };
        return new Response(JSON.stringify({ card: updatedCard }), {
          status: 200,
        });
      }
      if (method === "DELETE" && url.pathname.endsWith("/voices/vp-main")) {
        voicesState = {
          profiles: [],
          assignments: { another_me: null, podcast_host: null, co_host: null },
        };
        return new Response(
          JSON.stringify({
            deleted: true,
            id: "vp-main",
            assignments: voicesState.assignments,
          }),
          { status: 200 },
        );
      }

      return new Response(
        JSON.stringify({
          error: {
            code: "not_found",
            message: "Route not found",
            request_id: "req-test",
          },
        }),
        { status: 404 },
      );
    });

    const client = createVoiceCompanionClient({
      baseOrigin: "http://127.0.0.1:4100",
      fetchImpl: fetchMock,
    });
    const queryClient = createQueryClient();

    render(
      <QueryClientProvider client={queryClient}>
        <VoiceCompanionPage client={client} scope="test-companion" />
      </QueryClientProvider>,
    );

    // Initial hydration renders empty briefing + live meeting coach card.
    expect(
      await screen.findByText("No commute briefing generated yet"),
    ).toBeInTheDocument();
    expect(screen.getByText("ARR")).toBeInTheDocument();

    // Generate a commute briefing and verify script view appears.
    fireEvent.click(screen.getByRole("button", { name: "Generate briefing" }));
    expect(
      await screen.findByText("Good morning! Here is your commute summary."),
    ).toBeInTheDocument();

    // Pin the meeting coach card and toggle quiet mode.
    fireEvent.click(screen.getByRole("button", { name: "Pin to notes" }));
    await waitFor(() => {
      expect(
        screen.getByRole("button", { name: "Pinned" }),
      ).toBeInTheDocument();
    });

    fireEvent.click(screen.getByRole("button", { name: "Active" }));
    await waitFor(() => {
      expect(screen.getByRole("button", { name: "Quiet" })).toBeInTheDocument();
    });

    // Switch to Voice Studio tab and verify cloned profile is listed.
    fireEvent.click(screen.getByRole("tab", { name: "Voice Studio" }));
    const profilesSection = await screen.findByRole("region", {
      name: "Saved Voice Profiles",
    });
    expect(within(profilesSection).getByText("My Clone")).toBeInTheDocument();

    // Ensure browser Web Storage was never read or written by this feature.
    expect(getItemSpy).not.toHaveBeenCalled();
    expect(setItemSpy).not.toHaveBeenCalled();
  });

  it("hides the green local-audio badge when all endpoints fail and feeds real Pocket Notes into briefing generation", async () => {
    const failingFetch = vi.fn<typeof fetch>(async () => {
      return new Response(
        JSON.stringify({
          error: { code: "NOT_FOUND", message: "Voice service offline" },
        }),
        { status: 404, headers: { "Content-Type": "application/json" } },
      );
    });
    const failingClient = createVoiceCompanionClient({
      baseOrigin: "http://127.0.0.1:4100",
      fetchImpl: failingFetch,
    });

    const first = render(
      <QueryClientProvider client={createQueryClient()}>
        <VoiceCompanionPage client={failingClient} scope="error-scope" />
      </QueryClientProvider>,
    );

    expect(await screen.findByText("Service unavailable")).toBeVisible();
    expect(screen.getByText("Voice service offline")).toBeVisible();
    expect(screen.queryByText(/100% Local Audio/i)).toBeNull();
    first.unmount();

    // When connected to TeamHub, real Pocket Notes populate briefingInput.
    const runtime = createTestTeamHubRuntime();
    runtime.server.on("GET", "/v0/tenants/{tenantId}/me/pocket-notes", () => ({
      items: [
        {
          date: "2026-12-04",
          text: "Ship desktop pairing fix",
          updated_at: "2026-12-04T09:00:00Z",
        },
      ],
      page: { has_more: false },
      today: "2026-12-04",
    }));

    let capturedBody: Record<string, unknown> | undefined;
    const okFetch = vi.fn<typeof fetch>(async (input, init) => {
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
        return Response.json({
          privacy: {
            localOnly: true,
            cloudUploadBlocked: true,
            asrEndpointHost: "127.0.0.1",
            llmEndpointHost: null,
          },
          quietMode: false,
          cards: [],
          pinnedCardIds: [],
          windowChunkCount: 0,
        });
      }
      if (method === "POST" && url.pathname.endsWith("/briefings/generate")) {
        capturedBody = JSON.parse(
          typeof init?.body === "string" ? init.body : "{}",
        ) as Record<string, unknown>;
        return Response.json(
          {
            manifest: {
              id: "brief_1",
              title: "Daily Briefing",
              style: "duo",
              generatedBy: "deterministic_fallback",
              createdAt: "2026-12-04T09:00:00Z",
              totalDurationMs: 60_000,
              targetDurationSec: 240,
              audioFormat: "script_only",
              voiceProfiles: {
                hostProfileId: null,
                coHostProfileId: null,
                anotherMeProfileId: null,
              },
              chapters: [],
            },
            playback: {
              kind: "idle",
              positionMs: 0,
              chapterIndex: 0,
              playbackRate: 1,
            },
          },
          { status: 201 },
        );
      }
      return new Response(null, { status: 404 });
    });

    const okClient = createVoiceCompanionClient({
      baseOrigin: "http://127.0.0.1:4100",
      fetchImpl: okFetch,
    });

    render(
      <QueryClientProvider client={createQueryClient()}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <MemoryRouter
            initialEntries={["/t/tenant-northstar/settings/voice-companion"]}
          >
            <Routes>
              <Route
                element={<VoiceCompanionPage client={okClient} />}
                path="/t/:tenantId/settings/voice-companion"
              />
            </Routes>
          </MemoryRouter>
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    await screen.findByText("No commute briefing generated yet");
    // Let the pocket-notes query settle before clicking Generate.
    await waitFor(() => {
      expect(
        screen.getByRole("button", { name: "Generate briefing" }),
      ).toBeEnabled();
    });
    fireEvent.click(screen.getByRole("button", { name: "Generate briefing" }));
    await waitFor(() => {
      expect(capturedBody).toBeDefined();
    });
    expect(capturedBody?.input).toMatchObject({
      dateLabel: "2026-12-04",
      pocketNotes: [
        expect.objectContaining({
          content: "Ship desktop pairing fix",
        }),
      ],
    });
  });
});
