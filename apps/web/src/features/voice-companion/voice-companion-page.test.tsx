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
import { resetLanguageForTest, setLanguage } from "@/i18n/language";
import zhCN from "@/i18n/locales/zh-CN.json";
import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";

import { createVoiceCompanionClient } from "./api";
import type {
  BriefingSessionView,
  MeetingCoachStateSnapshot,
  VoiceRegistrySnapshot,
} from "./types";
import { BriefingRoutePage, VoiceCompanionPage } from "./voice-companion-page";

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
  vi.restoreAllMocks();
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
      locale: "en",
      pocketNotes: [
        expect.objectContaining({
          content: "Ship desktop pairing fix",
        }),
      ],
    });
  });

  it("hydrates server briefing-context, schedules a deduplicated morning routine, and completes interactive barge-in with receipt card", async () => {
    const runtime = createTestTeamHubRuntime();
    runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/voice-companion/briefing-context",
      () => ({
        date_label: "2026-12-05",
        listener_name: "Jenny",
        away_recap: [
          {
            room_name: "Core Platform",
            summary: "Merged PR-C0 contracts.",
            unread_count: 2,
          },
        ],
        calendar_events: [{ title: "Architecture Sync", start_time: "10:00" }],
        meeting_follow_ups: [
          {
            meeting_title: "Weekly Review",
            action: "Confirm release notes",
            status: "open",
          },
        ],
        pocket_notes: [
          { id: "pn-1", title: "Note", content: "Check Brotli bundle size" },
        ],
        highlights: [
          {
            source: "Look Around",
            summary: "Zero CI failures overnight",
            importance: "high",
          },
        ],
        counts: {
          away_recap: 1,
          calendar_events: 1,
          meeting_follow_ups: 1,
          pocket_notes: 1,
          highlights: 1,
        },
      }),
    );

    const createdRoutines: unknown[] = [];
    runtime.server.on("GET", "/v0/rooms/{roomId}/routines", () => ({
      items: createdRoutines,
      page: { has_more: false },
    }));
    runtime.server.on("POST", "/v0/rooms/{roomId}/routines", ({ body }) => {
      const record = {
        id: "routine-morning-1",
        revision: 1,
        enabled: true,
        ...(body as Record<string, unknown>),
      };
      createdRoutines.push(record);
      return record;
    });

    const bargeInPayloads: unknown[] = [];
    runtime.server.on(
      "POST",
      "/v0/tenants/{tenantId}/voice-companion/barge-in",
      ({ body }) => {
        bargeInPayloads.push(body);
        return {
          room_id: "room-another-me-1",
          message_id: "msg-barge-1",
          acknowledgement_text: "Noted. Passed to Another Me.",
          acknowledgement_audio_base64: btoa("RIFF0000WAVE"),
          content_type: "audio/wav",
        };
      },
    );

    let generatedInput: Record<string, unknown> | undefined;
    let currentBriefing: BriefingSessionView | null = null;
    const playbackCommands: unknown[] = [];

    const companionFetch = vi.fn<typeof fetch>(async (input, init) => {
      const url = new URL(requestUrlText(input));
      const method = (init?.method ?? "GET").toUpperCase();
      const body =
        typeof init?.body === "string"
          ? (JSON.parse(init.body) as Record<string, unknown>)
          : {};

      if (method === "GET" && url.pathname.endsWith("/voices")) {
        return Response.json({
          profiles: [],
          assignments: { another_me: null, podcast_host: null, co_host: null },
        });
      }
      if (method === "GET" && url.pathname.endsWith("/briefings/latest")) {
        return Response.json({ briefing: currentBriefing });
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
        generatedInput = body.input as Record<string, unknown>;
        currentBriefing = {
          manifest: {
            id: "brief_live",
            title: "Saturday Commute Briefing",
            style: "duo",
            generatedBy: "local_llm",
            createdAt: "2026-12-05T07:30:00Z",
            totalDurationMs: 120_000,
            targetDurationSec: 240,
            audioFormat: "audio/wav",
            voiceProfiles: {
              hostProfileId: null,
              coHostProfileId: null,
              anotherMeProfileId: null,
            },
            chapters: [
              {
                chapterId: "ch_1",
                index: 0,
                title: "Overnight Recap",
                speaker: "Host",
                speakerRole: "podcast_host",
                voiceProfileId: null,
                text: "Core Platform merged PR-C0 contracts.",
                startMs: 0,
                endMs: 120_000,
                durationMs: 120_000,
              },
            ],
          },
          playback: {
            kind: "playing",
            positionMs: 10_000,
            chapterIndex: 0,
            playbackRate: 1,
            startedAtMs: 1_700_000_000_000,
          },
        };
        return Response.json(currentBriefing, { status: 201 });
      }
      if (
        method === "POST" &&
        url.pathname.endsWith("/briefings/brief_live/playback")
      ) {
        playbackCommands.push(body);
        if (body.action === "barge_in") {
          const handoff = {
            handoffId: "ho_1",
            briefingId: "brief_live",
            targetVoiceProfileId: null,
            interruptedAtMs: 10_000,
            resumePositionMs: 8_000,
            chapterId: "ch_1",
            chapterIndex: 0,
            chapterTitle: "Overnight Recap",
            chapterSpeaker: "Host",
            chapterExcerpt: "Core Platform merged PR-C0 contracts.",
            userUtterance:
              typeof body.utterance === "string" ? body.utterance : "",
            createdAtMs: 1_700_000_000_000,
          };
          return Response.json({
            playback: {
              kind: "handed_off",
              positionMs: 10_000,
              chapterIndex: 0,
              playbackRate: 1,
              handoff,
            },
            handoff,
          });
        }
        return Response.json({
          playback: {
            kind: "playing",
            positionMs: 8_000,
            chapterIndex: 0,
            playbackRate: 1,
            startedAtMs: 1_700_000_000_500,
          },
        });
      }
      return new Response(null, { status: 404 });
    });

    const pauseSpy = vi
      .spyOn(HTMLMediaElement.prototype, "pause")
      .mockImplementation(() => {});
    const playSpy = vi
      .spyOn(HTMLMediaElement.prototype, "play")
      .mockResolvedValue(undefined);

    const client = createVoiceCompanionClient({
      baseOrigin: "http://127.0.0.1:4100",
      fetchImpl: companionFetch,
    });

    render(
      <QueryClientProvider client={createQueryClient()}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <MemoryRouter initialEntries={["/t/tenant-northstar/briefing"]}>
            <Routes>
              <Route
                element={<VoiceCompanionPage client={client} />}
                path="/t/:tenantId/briefing"
              />
            </Routes>
          </MemoryRouter>
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    expect(
      await screen.findByRole("heading", {
        level: 1,
        name: "Bot FM & Briefing",
      }),
    ).toBeVisible();

    const countsBox = await screen.findByTestId("briefing-context-counts");
    await waitFor(() => {
      expect(countsBox).toHaveTextContent("1 overnight threads");
      expect(countsBox).toHaveTextContent("1 schedule items");
      expect(countsBox).toHaveTextContent("1 follow-ups");
      expect(countsBox).toHaveTextContent("1 Pocket Notes");
      expect(countsBox).toHaveTextContent("1 highlights");
    });

    // 1-click morning routine creation.
    const scheduleButton = await screen.findByRole("button", {
      name: "Schedule daily 07:30 morning briefing",
    });
    fireEvent.click(scheduleButton);
    await screen.findByRole("button", {
      name: "Daily 07:30 briefing scheduled",
    });
    expect(createdRoutines).toHaveLength(1);

    // Generate briefing using hydrated briefing-context.
    fireEvent.click(screen.getByRole("button", { name: "Generate briefing" }));
    expect(
      await screen.findByText("Core Platform merged PR-C0 contracts."),
    ).toBeVisible();
    expect(generatedInput).toMatchObject({
      dateLabel: "2026-12-05",
      awayRecap: [expect.objectContaining({ roomName: "Core Platform" })],
      calendarEvents: [expect.objectContaining({ title: "Architecture Sync" })],
      highlights: [expect.objectContaining({ source: "Look Around" })],
    });

    // Interrupt & send barge-in -> verify /barge-in API, receipt card, link, and Resume (-2s).
    fireEvent.click(
      screen.getByRole("button", { name: "Interrupt & Ask Another Me" }),
    );
    fireEvent.change(screen.getByLabelText("Ask Another Me"), {
      target: { value: "Summarize PR-C0 changes for standup" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Send to Another Me" }));

    const receiptCard = await screen.findByTestId("barge-in-receipt-card");
    expect(receiptCard).toHaveTextContent("Noted. Passed to Another Me.");
    expect(bargeInPayloads).toEqual([
      expect.objectContaining({
        briefing_id: "brief_live",
        chapter_title: "Overnight Recap",
        utterance: "Summarize PR-C0 changes for standup",
        include_audio: true,
      }),
    ]);
    expect(
      screen.getByRole("link", { name: "Sent to Another Me · Open chat" }),
    ).toHaveAttribute("href", "/t/tenant-northstar/rooms/room-another-me-1");

    fireEvent.click(screen.getByRole("button", { name: "Resume (-2s)" }));
    await waitFor(() => {
      expect(playbackCommands).toContainEqual({
        action: "complete_handoff",
        resume: true,
        rewindMs: 2_000,
      });
    });

    // Bot FM tab is accessible inside the Briefing workspace.
    fireEvent.click(screen.getByRole("tab", { name: "Bot FM" }));
    expect(screen.getByText("Bot FM Three-Track Radio")).toBeVisible();

    pauseSpy.mockRestore();
    playSpy.mockRestore();
  });

  it("aligns the page heading with nav, honors ?tab=bot-fm deep links, forwards active locale + localized dateLabel, and preserves text barge-in draft on error", async () => {
    await setLanguage("zh-CN");

    const runtime = createTestTeamHubRuntime();
    runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/voice-companion/briefing-context",
      () => new Response("unavailable", { status: 501 }),
    );
    runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/me/pocket-notes",
      () => new Response("unavailable", { status: 501 }),
    );
    runtime.server.on(
      "POST",
      "/v0/tenants/{tenantId}/voice-companion/barge-in",
      () => new Response("unavailable", { status: 503 }),
    );
    runtime.server.on(
      "POST",
      "/v0/rooms/{roomId}/messages",
      () => new Response("server error", { status: 500 }),
    );

    let capturedGenerateInput: Record<string, unknown> | undefined;
    let currentBriefing: BriefingSessionView | null = null;
    const fetchMock = vi.fn<typeof fetch>(async (input, init) => {
      const url = new URL(requestUrlText(input));
      const method = (init?.method ?? "GET").toUpperCase();
      const body =
        typeof init?.body === "string"
          ? (JSON.parse(init.body) as Record<string, unknown>)
          : {};

      if (method === "GET" && url.pathname.endsWith("/voices")) {
        return Response.json({
          profiles: [],
          assignments: { another_me: null, podcast_host: null, co_host: null },
        });
      }
      if (method === "GET" && url.pathname.endsWith("/briefings/latest")) {
        return Response.json({ briefing: currentBriefing });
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
        capturedGenerateInput = body.input as Record<string, unknown>;
        currentBriefing = {
          manifest: {
            id: "brief_zh",
            title: `${zhCN.voiceCompanion.defaultDateLabel} ${zhCN.voiceCompanion.tabBriefing}`,
            style: "duo",
            generatedBy: "deterministic_fallback",
            createdAt: "2026-12-05T07:30:00Z",
            totalDurationMs: 60_000,
            targetDurationSec: 240,
            audioFormat: "script_only",
            voiceProfiles: {
              hostProfileId: null,
              coHostProfileId: null,
              anotherMeProfileId: null,
            },
            chapters: [
              {
                chapterId: "ch_1",
                index: 0,
                title: "Overnight Recap",
                speaker: zhCN.voiceCompanion.rolePodcastHost,
                speakerRole: "podcast_host",
                voiceProfileId: null,
                text: "All overnight builds succeeded cleanly.",
                startMs: 0,
                endMs: 60_000,
                durationMs: 60_000,
              },
            ],
          },
          playback: {
            kind: "paused",
            positionMs: 5_000,
            chapterIndex: 0,
            playbackRate: 1,
            reason: "user_pause",
          },
        };
        return Response.json(currentBriefing, { status: 201 });
      }
      if (
        method === "POST" &&
        url.pathname.endsWith("/briefings/brief_zh/playback")
      ) {
        const handoff = {
          handoffId: "ho_zh",
          briefingId: "brief_zh",
          targetVoiceProfileId: null,
          interruptedAtMs: 5_000,
          resumePositionMs: 3_000,
          chapterId: "ch_1",
          chapterIndex: 0,
          chapterTitle: "Overnight Recap",
          chapterSpeaker: zhCN.voiceCompanion.rolePodcastHost,
          chapterExcerpt: "All overnight builds succeeded cleanly.",
          userUtterance:
            typeof body.utterance === "string" ? body.utterance : "",
          createdAtMs: 1_700_000_000_000,
        };
        return Response.json({
          playback: {
            kind: "handed_off",
            positionMs: 5_000,
            chapterIndex: 0,
            playbackRate: 1,
            handoff,
          },
          handoff,
        });
      }
      return new Response(null, { status: 404 });
    });

    const client = createVoiceCompanionClient({
      baseOrigin: "http://127.0.0.1:4100",
      fetchImpl: fetchMock,
    });

    vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(() => {});

    render(
      <QueryClientProvider client={createQueryClient()}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <MemoryRouter
            initialEntries={["/t/tenant-northstar/briefing?tab=bot-fm"]}
          >
            <Routes>
              <Route
                element={<VoiceCompanionPage client={client} />}
                path="/t/:tenantId/briefing"
              />
            </Routes>
          </MemoryRouter>
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    // P2-2: Heading matches primary navigation in zh-CN.
    expect(
      await screen.findByRole("heading", {
        level: 1,
        name: zhCN.voiceCompanion.pageTitle,
      }),
    ).toBeVisible();

    // P2-1: Deep link ?tab=bot-fm opens directly on the Bot FM tab.
    expect(await screen.findByText(zhCN.botFm.controlsHeading)).toBeVisible();

    // Switch back to Commute Briefing tab and generate -> forwards locale: "zh" and localized dateLabel.
    fireEvent.click(
      screen.getByRole("tab", { name: zhCN.voiceCompanion.tabBriefing }),
    );
    const generateBtn = await screen.findByRole("button", {
      name: zhCN.voiceCompanion.generateBriefing,
    });
    await waitFor(() => expect(generateBtn).toBeEnabled());
    fireEvent.click(generateBtn);

    expect(
      await screen.findByText("All overnight builds succeeded cleanly."),
    ).toBeVisible();
    expect(capturedGenerateInput).toMatchObject({
      dateLabel: zhCN.voiceCompanion.defaultDateLabel,
      locale: "zh",
    });

    // P1-3: When barge-in handoff fails, user's draft text stays intact for retry.
    fireEvent.click(
      screen.getByRole("button", {
        name: zhCN.voiceCompanion.interruptAskButton,
      }),
    );
    const input = screen.getByLabelText(
      zhCN.voiceCompanion.interruptInputLabel,
    );
    fireEvent.change(input, {
      target: { value: "Confirm the release checklist" },
    });
    fireEvent.click(
      screen.getByRole("button", {
        name: zhCN.voiceCompanion.interruptSendButton,
      }),
    );

    await waitFor(() => {
      expect(screen.getByRole("alert")).toBeVisible();
    });
    expect(
      screen.getByLabelText(zhCN.voiceCompanion.interruptInputLabel),
    ).toHaveValue("Confirm the release checklist");
  });

  it("classifies 200 HTML SPA fallback responses as structured NOT_FOUND instead of JSON parse errors", async () => {
    const htmlFetch = vi.fn<typeof fetch>(async () => {
      return new Response("<!doctype html><html><body>Linger</body></html>", {
        status: 200,
        headers: { "Content-Type": "text/html; charset=utf-8" },
      });
    });
    const htmlClient = createVoiceCompanionClient({
      baseOrigin: "http://127.0.0.1:4100",
      fetchImpl: htmlFetch,
    });

    render(
      <QueryClientProvider client={createQueryClient()}>
        <VoiceCompanionPage client={htmlClient} scope="html-fallback-scope" />
      </QueryClientProvider>,
    );

    expect(await screen.findByText("Service unavailable")).toBeVisible();
    expect(
      screen.getByText(
        "Voice companion API route is not mounted on this host.",
      ),
    ).toBeVisible();
    expect(screen.queryByText(/Unexpected token/i)).toBeNull();
  });

  it("wraps the standalone /briefing route in a single scrollable main landmark without duplicating main inside Settings", async () => {
    const stubFetch = vi.fn<typeof fetch>(async (input) => {
      const url = new URL(
        typeof input === "string"
          ? input
          : input instanceof URL
            ? input.toString()
            : input.url,
      );
      if (url.pathname.endsWith("/voices")) {
        return Response.json({
          profiles: [],
          assignments: {
            another_me: null,
            podcast_host: null,
            co_host: null,
          },
        });
      }
      if (url.pathname.endsWith("/briefings/latest")) {
        return Response.json({ briefing: null });
      }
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
    });
    const client = createVoiceCompanionClient({
      baseOrigin: "http://127.0.0.1:4100",
      fetchImpl: stubFetch,
    });

    const routeView = render(
      <QueryClientProvider client={createQueryClient()}>
        <BriefingRoutePage client={client} scope="briefing-route-scope" />
      </QueryClientProvider>,
    );

    const main = await screen.findByTestId("briefing-route-main");
    expect(main.tagName).toBe("MAIN");
    expect(main.className).toContain("min-h-0");
    expect(main.className).toContain("flex-1");
    expect(main.className).toContain("overflow-y-auto");
    expect(document.querySelectorAll("main")).toHaveLength(1);
    routeView.unmount();

    // SettingsPage already wraps its outlet in <main>, so VoiceCompanionPage itself stays landmark-free.
    render(
      <QueryClientProvider client={createQueryClient()}>
        <VoiceCompanionPage client={client} scope="settings-embed-scope" />
      </QueryClientProvider>,
    );
    await screen.findByRole("heading", { level: 1, name: "Bot FM & Briefing" });
    expect(document.querySelectorAll("main")).toHaveLength(0);
  });

  it("keeps the pure Web Audio Bot FM tab usable when all local voice-companion endpoints are offline", async () => {
    const offlineFetch = vi.fn<typeof fetch>(async () => {
      return new Response(
        JSON.stringify({
          error: { code: "NOT_FOUND", message: "Not found" },
        }),
        { status: 404, headers: { "Content-Type": "application/json" } },
      );
    });
    const offlineClient = createVoiceCompanionClient({
      baseOrigin: "http://127.0.0.1:4100",
      fetchImpl: offlineFetch,
    });

    render(
      <QueryClientProvider client={createQueryClient()}>
        <VoiceCompanionPage client={offlineClient} scope="offline-botfm" />
      </QueryClientProvider>,
    );

    expect(await screen.findByText("Service unavailable")).toBeVisible();
    const botFmTab = screen.getByRole("tab", { name: "Bot FM" });
    expect(botFmTab).toBeVisible();

    fireEvent.click(botFmTab);
    expect(
      await screen.findByRole("heading", { name: "Bot FM Three-Track Radio" }),
    ).toBeVisible();
  });
});
