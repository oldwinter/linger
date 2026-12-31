import { requestUrlText } from "@linger/service-kit";
import {
  QueryClient,
  QueryClientProvider,
  useQuery,
} from "@tanstack/react-query";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import {
  createMemoryRouter,
  MemoryRouter,
  Route,
  RouterProvider,
  Routes,
} from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  resetMeetingCoachEnabledForTest,
  setMeetingCoachEnabled,
} from "./meeting-coach-toggle";
import { clearDesktopLocalAccountSignedOut } from "@/features/auth/desktop-local-account";
import { useLogout } from "@/features/auth/use-logout";
import {
  EXPERIMENTAL_FEATURES_STORAGE_PREFIX,
  setExperimentalFeatureEnabled,
} from "@/features/labs/experimental-features-store";
import { ExperimentalFeaturesProvider } from "@/features/labs/use-labs";
import { browserRoomMessageOutbox } from "@/features/rooms/chat/room-message-outbox";
import { applyTeamHubEventSignal } from "@/features/rooms/event-sync";
import {
  anotherMeQueryKey,
  roomRoutinesQueryKey,
  routineRunsQueryKey,
  tenantRoutinesQueryKey,
} from "@/features/rooms/room-queries";
import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import type { TeamHubRoomEvent } from "@/features/teamhub/teamhub-types";
import { setWorldRadioFetchForTest } from "@/features/teamhub/world-radio-client";
import { resetWorldRadioForTest } from "@/features/world-radio/store";
import { WorldRadioPage } from "@/features/world-radio/world-radio-page";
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
import { encodeMonoPcm16Wav } from "./wav-utils";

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
  setExperimentalFeatureEnabled(undefined, "voice-companion-bot-fm", false);
  vi.restoreAllMocks();
});

describe("VoiceCompanionPage", () => {
  it("hydrates the 3-tab workspace with Voice Studio, gates Meeting Coach behind inline toggle, and never touches browser Web Storage", async () => {
    const getItemSpy = vi.spyOn(Storage.prototype, "getItem");
    const setItemSpy = vi.spyOn(Storage.prototype, "setItem");

    let briefingState: BriefingSessionView | null = null;
    let voiceRegistryState: VoiceRegistrySnapshot = {
      profiles: [],
      assignments: {
        another_me: null,
        podcast_host: null,
        co_host: null,
      },
    };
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
        return new Response(JSON.stringify(voiceRegistryState), {
          status: 200,
        });
      }
      if (method === "POST" && url.pathname.endsWith("/voices")) {
        const profile = {
          id: "vp_studio_1",
          name: typeof body.name === "string" ? body.name : "Custom Host",
          role:
            (body.role as "another_me" | "podcast_host" | "co_host") ??
            "another_me",
          referenceAudioPath: "/local/voice-companion/clips/vp_studio_1.wav",
          sampleRateHz: 16_000,
          durationSec: 10,
          qualityScore: 95,
          createdAt: "2026-12-13T09:00:00.000Z",
        };
        voiceRegistryState = {
          profiles: [...voiceRegistryState.profiles, profile],
          assignments: {
            ...voiceRegistryState.assignments,
            [profile.role]: profile.id,
          },
        };
        return new Response(
          JSON.stringify({
            profile,
            assignments: voiceRegistryState.assignments,
          }),
          { status: 201 },
        );
      }
      if (method === "DELETE" && url.pathname.endsWith("/voices/vp_studio_1")) {
        voiceRegistryState = {
          profiles: voiceRegistryState.profiles.filter(
            (item) => item.id !== "vp_studio_1",
          ),
          assignments: {
            another_me: null,
            podcast_host: null,
            co_host: null,
          },
        };
        return new Response(
          JSON.stringify({
            deleted: true,
            id: "vp_studio_1",
            assignments: voiceRegistryState.assignments,
          }),
          { status: 200 },
        );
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
              hostProfileId: null,
              coHostProfileId: null,
              anotherMeProfileId: null,
            },
            chapters: [
              {
                chapterId: "ch_1",
                index: 0,
                title: "Opening Catch-Up",
                speaker: "Another Me",
                speakerRole: "podcast_host",
                voiceProfileId: null,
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
        <MemoryRouter initialEntries={["/t/tenant-a/briefing?tab=studio"]}>
          <Routes>
            <Route
              element={
                <VoiceCompanionPage client={client} scope="test-companion" />
              }
              path="/t/:tenantId/briefing"
            />
          </Routes>
        </MemoryRouter>
      </QueryClientProvider>,
    );

    // ?tab=studio opens the mounted Local Voice Cloning Studio directly, and Meeting Coach stays hidden by default.
    expect(
      await screen.findByText("Local Voice Cloning Studio"),
    ).toBeInTheDocument();
    expect(screen.getByRole("tab", { name: "Voice Studio" })).toHaveAttribute(
      "aria-selected",
      "true",
    );
    expect(screen.queryByText("Live Meeting Coach")).toBeNull();
    // Renders exactly one local-audio privacy badge in the header without raw 127.0.0.1 jargon.
    expect(screen.getAllByTestId("local-only-privacy-badge")).toHaveLength(1);
    expect(screen.queryByText(/127\.0\.0\.1/)).toBeNull();

    // Register and delete a local cloned voice profile right from the mounted studio.
    const sampleRate = 16_000;
    const totalSamples = sampleRate * 10;
    const samples = new Float32Array(totalSamples);
    for (let i = 0; i < totalSamples; i += 1) {
      samples[i] =
        i % 12_800 < 8_800
          ? 0.35 * Math.sin((2 * Math.PI * 220 * i) / sampleRate)
          : 0;
    }
    const wavBytes = encodeMonoPcm16Wav(samples, sampleRate);
    const wavFile = new File([wavBytes], "commute-voice.wav", {
      type: "audio/wav",
    });
    Object.defineProperty(wavFile, "arrayBuffer", {
      value: async () =>
        wavBytes.buffer.slice(
          wavBytes.byteOffset,
          wavBytes.byteOffset + wavBytes.byteLength,
        ),
    });
    fireEvent.change(screen.getByTestId("voice-clone-wav-input"), {
      target: { files: [wavFile] },
    });
    await screen.findByTestId("clip-quality-meter");
    fireEvent.click(screen.getByRole("button", { name: "Save voice profile" }));
    expect(
      (await screen.findAllByText("commute-voice")).length,
    ).toBeGreaterThanOrEqual(1);

    fireEvent.click(
      screen.getByRole("button", { name: "Delete commute-voice" }),
    );
    fireEvent.click(screen.getByRole("button", { name: "Delete voice" }));
    await waitFor(() => {
      expect(screen.queryAllByText("commute-voice")).toHaveLength(0);
    });

    // Switch back to Commute Briefing tab and verify script_only briefing + Voice settings link.
    fireEvent.click(screen.getByRole("tab", { name: "Commute Briefing" }));
    expect(
      await screen.findByText("No commute briefing generated yet"),
    ).toBeInTheDocument();

    // Generate a script_only briefing and verify transcript + Voice settings setup link appear.
    fireEvent.click(screen.getByRole("button", { name: "Generate briefing" }));
    expect(
      await screen.findByText("Good morning! Here is your commute summary."),
    ).toBeInTheDocument();
    const fallbackNotice = screen.getByTestId("briefing-script-only-notice");
    expect(fallbackNotice).toBeVisible();
    const voiceSettingsLink = screen.getByRole("link", {
      name: "Open Voice settings",
    });
    expect(voiceSettingsLink).toHaveAttribute(
      "href",
      "/t/tenant-a/settings/voice",
    );

    // Ensure briefing/coach data never reads or writes browser Web Storage during render
    // (only the read-only Labs feature gate may inspect its own prefix).
    for (const [key] of getItemSpy.mock.calls) {
      expect(key.startsWith(EXPERIMENTAL_FEATURES_STORAGE_PREFIX)).toBe(true);
    }
    expect(setItemSpy).not.toHaveBeenCalled();

    // Toggling Meeting Coach inline surfaces the Live Meeting Coach sidebar and lets cards be pinned/muted.
    fireEvent.click(screen.getByRole("button", { name: "Meeting Coach" }));
    expect(await screen.findByText("ARR")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Pin ARR to notes" }));
    await waitFor(() => {
      expect(
        screen.getByRole("button", { name: "Unpin ARR from notes" }),
      ).toBeInTheDocument();
    });

    fireEvent.click(screen.getByRole("button", { name: "Active" }));
    await waitFor(() => {
      expect(screen.getByRole("button", { name: "Quiet" })).toBeInTheDocument();
    });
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
      expect(countsBox).toHaveTextContent("1 overnight thread");
      expect(countsBox).toHaveTextContent("1 schedule item");
      expect(countsBox).toHaveTextContent("1 follow-up");
      expect(countsBox).toHaveTextContent("1 Pocket Note");
      expect(countsBox).toHaveTextContent("1 highlight");
    });

    // 1-click morning routine creation.
    const scheduleButton = await screen.findByRole("button", {
      name: "Schedule daily 07:30 morning briefing",
    });
    act(() => {
      scheduleButton.click();
      scheduleButton.click();
    });
    await screen.findByRole("button", {
      name: "Daily 07:30 briefing scheduled",
    });
    expect(createdRoutines).toHaveLength(1);

    // Generate briefing using hydrated briefing-context.
    const generate = screen.getByRole("button", { name: "Generate briefing" });
    act(() => {
      generate.click();
      generate.click();
    });
    expect(
      await screen.findByText("Core Platform merged PR-C0 contracts."),
    ).toBeVisible();
    expect(
      companionFetch.mock.calls.filter(([input]) =>
        requestUrlText(input).endsWith("/briefings/generate"),
      ),
    ).toHaveLength(1);
    expect(generatedInput).toMatchObject({
      dateLabel: "2026-12-05",
      awayRecap: [expect.objectContaining({ roomName: "Core Platform" })],
      calendarEvents: [expect.objectContaining({ title: "Architecture Sync" })],
      highlights: [expect.objectContaining({ source: "Look Around" })],
    });

    // Interrupt & send barge-in -> verify /barge-in API, receipt card, link, and Resume (-2s).
    const interruptButton = screen.getByRole("button", {
      name: "Interrupt & Ask Another Me",
    });
    expect(interruptButton).toHaveClass("bg-primary");
    expect(interruptButton).not.toHaveClass("bg-app-info");
    fireEvent.click(interruptButton);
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
                speaker: "Another Me",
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
          chapterSpeaker: "Another Me",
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

  it("handles HTTP 500 mutation failures without leaking unhandled promise rejections and keeps privacy badge wrap-safe", async () => {
    setMeetingCoachEnabled(true);
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => {
      unhandled.push(reason);
    };
    process.on("unhandledRejection", onUnhandled);

    const mockFetch = vi.fn<typeof fetch>(async (input, init) => {
      const url =
        typeof input === "string"
          ? input
          : input instanceof URL
            ? input.toString()
            : input.url;
      const method = (init?.method ?? "GET").toUpperCase();
      if (url.endsWith("/voices") && method === "GET") {
        return new Response(
          JSON.stringify({
            profiles: [
              {
                id: "voice_1",
                name: "Host Voice",
                role: "podcast_host",
                durationSec: 10,
                sampleRate: 16_000,
                qualityScore: 92,
                snrDb: 28,
                createdAt: "2026-12-01T00:00:00Z",
              },
            ],
            assignments: {
              another_me: null,
              podcast_host: "voice_1",
              co_host: null,
            },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (url.endsWith("/briefings/latest") && method === "GET") {
        return new Response(
          JSON.stringify({
            briefing: {
              manifest: {
                id: "brief_err",
                dateLabel: "Today",
                style: "duo",
                title: "Morning Commute Briefing",
                totalDurationMs: 120_000,
                generatedBy: "fallback",
                chapters: [
                  {
                    index: 0,
                    chapterId: "ch_0",
                    title: "Top Priority",
                    summary: "Check launch readiness.",
                    startMs: 0,
                    durationMs: 120_000,
                    segments: [],
                  },
                ],
              },
              playback: {
                kind: "paused",
                positionMs: 0,
                chapterIndex: 0,
                playbackRate: 1,
                startedAtMs: 0,
              },
            },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (url.endsWith("/meeting-coach/state") && method === "GET") {
        return new Response(
          JSON.stringify({
            privacy: {
              localOnly: true,
              cloudUploadBlocked: true,
              asrEndpointHost: "127.0.0.1:8765",
              llmEndpointHost: "127.0.0.1:11434",
            },
            quietMode: false,
            pinnedCardIds: [],
            windowChunkCount: 1,
            cards: [
              {
                id: "card_1",
                category: "jargon_gloss",
                title: "ARR",
                summary: "Annual Recurring Revenue.",
                speaker: "Alex",
                sourceExcerpt: "ARR grew 20%.",
                dedupeKey: "jargon:arr",
                confidence: 0.9,
                createdAtMs: 1_000,
                pinned: false,
                origin: "deterministic",
              },
            ],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      return new Response(
        JSON.stringify({
          error: { code: "INTERNAL_ERROR", message: "Simulated 500" },
        }),
        { status: 500, headers: { "Content-Type": "application/json" } },
      );
    });

    try {
      const client = createVoiceCompanionClient({
        baseOrigin: "http://127.0.0.1:4100",
        fetchImpl: mockFetch,
      });

      render(
        <QueryClientProvider client={createQueryClient()}>
          <VoiceCompanionPage client={client} scope="error-handling-scope" />
        </QueryClientProvider>,
      );

      expect(
        await screen.findByRole("button", { name: "Regenerate" }),
      ).toBeVisible();

      // Top privacy badge wraps between badge text and loopback host instead of breaking a single char.
      const privacyBadgeText = screen.getAllByText(
        "100% Local Audio — Zero Cloud Upload",
      )[0]!;
      expect(privacyBadgeText.parentElement?.className).toContain(
        "whitespace-nowrap",
      );

      // Trigger generate, playback control, coach quiet mode, and pin card 500 failures.
      fireEvent.click(screen.getByRole("button", { name: "Regenerate" }));
      fireEvent.click(screen.getByRole("button", { name: "1.25x" }));
      fireEvent.click(screen.getByRole("button", { name: "Active" }));
      fireEvent.click(screen.getByRole("button", { name: "Pin ARR to notes" }));

      expect(
        await screen.findAllByText(
          "Unable to connect to the local Voice Companion service.",
        ),
      ).not.toHaveLength(0);
      expect(screen.queryByText("Simulated 500")).toBeNull();
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(unhandled).toEqual([]);
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  });

  it("gates the World Radio 3D globe tab on /briefing strictly behind Labs and renders it cleanly on click", async () => {
    const stubFetch = vi.fn<typeof fetch>(async () => {
      return new Response(
        JSON.stringify({
          error: { code: "NOT_FOUND", message: "Offline in test" },
        }),
        { status: 404, headers: { "Content-Type": "application/json" } },
      );
    });
    const client = createVoiceCompanionClient({
      baseOrigin: "http://127.0.0.1:4100",
      fetchImpl: stubFetch,
    });

    // When Labs is OFF, World Radio tab stays hidden and ?tab=world-radio does not leak.
    const offView = render(
      <QueryClientProvider client={createQueryClient()}>
        <ExperimentalFeaturesProvider accountId="acc_radio_gate">
          <MemoryRouter
            initialEntries={["/t/tenant-a/briefing?tab=world-radio"]}
          >
            <Routes>
              <Route
                element={
                  <BriefingRoutePage
                    client={client}
                    scope="briefing-world-radio-off"
                  />
                }
                path="/t/:tenantId/briefing"
              />
            </Routes>
          </MemoryRouter>
        </ExperimentalFeaturesProvider>
      </QueryClientProvider>,
    );
    await screen.findByRole("tab", { name: "Commute Briefing" });
    expect(screen.queryByRole("tab", { name: "World Radio" })).toBeNull();
    expect(screen.queryByTestId("world-radio-stage")).toBeNull();
    offView.unmount();

    // When Labs voice-companion-bot-fm is ON, the World Radio tab appears and opens the 3D globe stage.
    setExperimentalFeatureEnabled(
      "acc_radio_gate",
      "voice-companion-bot-fm",
      true,
    );
    try {
      await setLanguage("zh-CN");
      const runtime = createTestTeamHubRuntime();
      render(
        <QueryClientProvider client={createQueryClient()}>
          <TeamHubRuntimeProvider runtime={runtime}>
            <ExperimentalFeaturesProvider accountId="acc_radio_gate">
              <MemoryRouter initialEntries={["/t/tenant-a/briefing"]}>
                <Routes>
                  <Route
                    element={
                      <BriefingRoutePage
                        client={client}
                        scope="briefing-world-radio-on"
                      />
                    }
                    path="/t/:tenantId/briefing"
                  />
                </Routes>
              </MemoryRouter>
            </ExperimentalFeaturesProvider>
          </TeamHubRuntimeProvider>
        </QueryClientProvider>,
      );

      const radioTab = await screen.findByRole("tab", {
        name: zhCN.voiceCompanion.tabWorldRadio,
      });
      expect(radioTab).toBeVisible();
      fireEvent.click(radioTab);

      expect(await screen.findByTestId("world-radio-stage")).toBeVisible();
      expect(screen.getByTestId("world-radio-stage-globe")).toBeInTheDocument();
      expect(screen.getByTestId("world-radio-open-fullscreen")).toHaveAttribute(
        "href",
        "/t/tenant-a/radio?break=5",
      );
      // Embedded stage renders as <section> so BriefingRoutePage keeps a single <main> landmark.
      expect(document.querySelectorAll("main")).toHaveLength(1);
    } finally {
      setExperimentalFeatureEnabled(
        "acc_radio_gate",
        "voice-companion-bot-fm",
        false,
      );
    }
  });

  it("populates the shared room routines cache in canonical paginated shape so room chat consumers do not crash", async () => {
    const runtime = createTestTeamHubRuntime();
    runtime.server.on("GET", "/v0/tenants/{tenantId}/another-me", () => ({
      agent_actor_id: "actor-another-me-1",
      room_id: "room-another-me-1",
    }));
    runtime.server.on("GET", "/v0/rooms/{roomId}/routines", () => ({
      items: [],
      page: { has_more: false },
    }));

    const companionFetch = vi.fn<typeof fetch>(async (input) => {
      const url = new URL(requestUrlText(input));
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
      if (url.pathname.endsWith("/meeting-coach/state")) {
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
      return Response.json({ ok: true });
    });

    const client = createVoiceCompanionClient({
      baseOrigin: "http://127.0.0.1:4100",
      fetchImpl: companionFetch,
    });
    const queryClient = createQueryClient();

    render(
      <QueryClientProvider client={queryClient}>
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

    await waitFor(() => {
      expect(
        queryClient.getQueryData(
          roomRoutinesQueryKey("tenant-northstar", "room-another-me-1"),
        ),
      ).toEqual({
        items: [],
        page: { has_more: false },
      });
    });
    expect(
      queryClient.getQueryData(anotherMeQueryKey("tenant-northstar")),
    ).toEqual({
      agent_actor_id: "actor-another-me-1",
      room_id: "room-another-me-1",
    });
  });

  it("performs a fresh post-click routines fetch so a stale in-flight GET on Client B never creates a duplicate morning routine", async () => {
    const serverRoutines: Array<Record<string, unknown>> = [];
    let postCount = 0;

    function createCompanionClient() {
      const companionFetch = vi.fn<typeof fetch>(async (input) => {
        const url = new URL(requestUrlText(input));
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
        if (url.pathname.endsWith("/meeting-coach/state")) {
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
        return Response.json({ ok: true });
      });
      return createVoiceCompanionClient({
        baseOrigin: "http://127.0.0.1:4100",
        fetchImpl: companionFetch,
      });
    }

    const runtimeA = createTestTeamHubRuntime();
    runtimeA.server.on("GET", "/v0/tenants/{tenantId}/another-me", () => ({
      agent_actor_id: "actor-another-me-1",
      room_id: "room-another-me-1",
    }));
    runtimeA.server.on("GET", "/v0/rooms/{roomId}/routines", () => ({
      items: [...serverRoutines],
      page: { has_more: false },
    }));
    runtimeA.server.on("POST", "/v0/rooms/{roomId}/routines", ({ body }) => {
      postCount += 1;
      const record = {
        id: `routine-morning-${postCount}`,
        revision: 1,
        enabled: true,
        ...(body as Record<string, unknown>),
      };
      serverRoutines.push(record);
      return record;
    });

    let clientBGetCount = 0;
    let clientBInitialGetCompleted = false;
    let releaseClientBInitialGet!: () => void;
    const clientBInitialGetGate = new Promise<void>((resolve) => {
      releaseClientBInitialGet = resolve;
    });

    const runtimeB = createTestTeamHubRuntime();
    runtimeB.server.on("GET", "/v0/tenants/{tenantId}/another-me", () => ({
      agent_actor_id: "actor-another-me-1",
      room_id: "room-another-me-1",
    }));
    runtimeB.server.on("GET", "/v0/rooms/{roomId}/routines", async () => {
      clientBGetCount += 1;
      if (clientBGetCount === 1) {
        // Hold Client B's initial pre-click empty snapshot in flight.
        await clientBInitialGetGate;
        clientBInitialGetCompleted = true;
        return {
          items: [],
          page: { has_more: false },
        };
      }
      return {
        items: [...serverRoutines],
        page: { has_more: false },
      };
    });
    runtimeB.server.on("POST", "/v0/rooms/{roomId}/routines", ({ body }) => {
      postCount += 1;
      const record = {
        id: `routine-morning-${postCount}`,
        revision: 1,
        enabled: true,
        ...(body as Record<string, unknown>),
      };
      serverRoutines.push(record);
      return record;
    });

    const queryClientA = createQueryClient();
    const queryClientB = createQueryClient();

    render(
      <>
        <div data-testid="client-a">
          <QueryClientProvider client={queryClientA}>
            <TeamHubRuntimeProvider runtime={runtimeA}>
              <MemoryRouter initialEntries={["/t/tenant-northstar/briefing"]}>
                <Routes>
                  <Route
                    element={
                      <VoiceCompanionPage
                        client={createCompanionClient()}
                        scope="client-a"
                      />
                    }
                    path="/t/:tenantId/briefing"
                  />
                </Routes>
              </MemoryRouter>
            </TeamHubRuntimeProvider>
          </QueryClientProvider>
        </div>
        <div data-testid="client-b">
          <QueryClientProvider client={queryClientB}>
            <TeamHubRuntimeProvider runtime={runtimeB}>
              <MemoryRouter initialEntries={["/t/tenant-northstar/briefing"]}>
                <Routes>
                  <Route
                    element={
                      <VoiceCompanionPage
                        client={createCompanionClient()}
                        scope="client-b"
                      />
                    }
                    path="/t/:tenantId/briefing"
                  />
                </Routes>
              </MemoryRouter>
            </TeamHubRuntimeProvider>
          </QueryClientProvider>
        </div>
      </>,
    );

    const clientARegion = screen.getByTestId("client-a");
    const clientBRegion = screen.getByTestId("client-b");

    // Wait until Client B has started its hanging initial GET and both clients rendered the schedule button.
    await waitFor(() => {
      expect(clientBGetCount).toBe(1);
    });
    const scheduleButtonA = await within(clientARegion).findByRole("button", {
      name: "Schedule daily 07:30 morning briefing",
    });
    const scheduleButtonB = await within(clientBRegion).findByRole("button", {
      name: "Schedule daily 07:30 morning briefing",
    });

    // Client A schedules first and creates the single morning routine on the server.
    fireEvent.click(scheduleButtonA);
    await within(clientARegion).findByRole("button", {
      name: "Daily 07:30 briefing scheduled",
    });
    expect(postCount).toBe(1);
    expect(serverRoutines).toHaveLength(1);

    // Client B clicks schedule while its initial empty GET is still pending.
    fireEvent.click(scheduleButtonB);

    // Client B must fire a brand-new post-click GET instead of coalescing onto its hanging GET.
    await waitFor(() => {
      expect(clientBGetCount).toBe(2);
    });

    // Release Client B's stale initial empty GET after the click and wait for it to settle.
    releaseClientBInitialGet();
    await waitFor(() => {
      expect(clientBInitialGetCompleted).toBe(true);
    });
    await act(async () => {
      await Promise.resolve();
    });

    await within(clientBRegion).findByRole("button", {
      name: "Daily 07:30 briefing scheduled",
    });

    expect(postCount).toBe(1);
    expect(serverRoutines).toHaveLength(1);
    expect(
      queryClientB.getQueryData(
        roomRoutinesQueryKey("tenant-northstar", "room-another-me-1"),
      ),
    ).toEqual({
      items: [serverRoutines[0]],
      page: { has_more: false },
    });
  });

  it("scopes routine invalidation to the target routineId on create and resume, and skips bulk invalidation when already enabled", async () => {
    function ActiveQueryObserver({
      queryKey,
      onFetch,
    }: {
      queryKey: readonly unknown[];
      onFetch: () => void;
    }) {
      useQuery({
        queryKey,
        queryFn: async () => {
          onFetch();
          return { items: [], page: { has_more: false } };
        },
        staleTime: 60_000,
      });
      return null;
    }

    function createCompanionClient() {
      const companionFetch = vi.fn<typeof fetch>(async (input) => {
        const url = new URL(requestUrlText(input));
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
        if (url.pathname.endsWith("/meeting-coach/state")) {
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
        return Response.json({ ok: true });
      });
      return createVoiceCompanionClient({
        baseOrigin: "http://127.0.0.1:4100",
        fetchImpl: companionFetch,
      });
    }

    const tenantId = "tenant-northstar";
    const roomId = "room-another-me-1";
    const unrelatedRoutineId = "routine-unrelated-other";

    // 1. Create path: invalidates only the created routine's runs, never unrelated routine runs.
    {
      const serverRoutines: Array<Record<string, unknown>> = [];
      const runtime = createTestTeamHubRuntime();
      runtime.server.on("GET", "/v0/tenants/{tenantId}/another-me", () => ({
        agent_actor_id: "actor-another-me-1",
        room_id: roomId,
      }));
      runtime.server.on("GET", "/v0/rooms/{roomId}/routines", () => ({
        items: [...serverRoutines],
        page: { has_more: false },
      }));
      runtime.server.on("POST", "/v0/rooms/{roomId}/routines", ({ body }) => {
        const record = {
          id: "routine-morning-created",
          revision: 1,
          enabled: true,
          ...(body as Record<string, unknown>),
        };
        serverRoutines.push(record);
        return record;
      });

      const queryClient = createQueryClient();
      const unrelatedKey = routineRunsQueryKey(tenantId, unrelatedRoutineId);
      const targetKey = routineRunsQueryKey(
        tenantId,
        "routine-morning-created",
      );
      queryClient.setQueryData(unrelatedKey, {
        items: [],
        page: { has_more: false },
      });
      queryClient.setQueryData(targetKey, {
        items: [],
        page: { has_more: false },
      });

      let unrelatedFetches = 0;
      let targetFetches = 0;
      const view = render(
        <QueryClientProvider client={queryClient}>
          <TeamHubRuntimeProvider runtime={runtime}>
            <ActiveQueryObserver
              onFetch={() => {
                unrelatedFetches += 1;
              }}
              queryKey={unrelatedKey}
            />
            <ActiveQueryObserver
              onFetch={() => {
                targetFetches += 1;
              }}
              queryKey={targetKey}
            />
            <MemoryRouter initialEntries={[`/t/${tenantId}/briefing`]}>
              <Routes>
                <Route
                  element={
                    <VoiceCompanionPage
                      client={createCompanionClient()}
                      scope="invalidation-create"
                    />
                  }
                  path="/t/:tenantId/briefing"
                />
              </Routes>
            </MemoryRouter>
          </TeamHubRuntimeProvider>
        </QueryClientProvider>,
      );

      const scheduleButton = await screen.findByRole("button", {
        name: "Schedule daily 07:30 morning briefing",
      });
      fireEvent.click(scheduleButton);
      await screen.findByRole("button", {
        name: "Daily 07:30 briefing scheduled",
      });
      await waitFor(() => {
        expect(targetFetches).toBe(1);
      });
      expect(unrelatedFetches).toBe(0);
      view.unmount();
    }

    // 2. Resume path: invalidates only the resumed routine's runs, never unrelated routine runs.
    {
      const pausedRoutine = {
        id: "routine-morning-paused",
        revision: 2,
        enabled: false,
        name: "Morning Commute Briefing",
        instruction: "Deliver morning briefing.",
        cadence: { kind: "daily", timezone: "UTC", hour: 7, minute: 30 },
        mention_actor_id: "actor-another-me-1",
      };
      const serverRoutines: Array<Record<string, unknown>> = [pausedRoutine];
      const runtime = createTestTeamHubRuntime();
      runtime.server.on("GET", "/v0/tenants/{tenantId}/another-me", () => ({
        agent_actor_id: "actor-another-me-1",
        room_id: roomId,
      }));
      runtime.server.on("GET", "/v0/rooms/{roomId}/routines", () => ({
        items: [...serverRoutines],
        page: { has_more: false },
      }));
      runtime.server.on("PATCH", "/v0/routines/{routineId}", ({ params }) => {
        const updated = {
          ...pausedRoutine,
          id: params.routineId ?? pausedRoutine.id,
          revision: 3,
          enabled: true,
        };
        serverRoutines[0] = updated;
        return updated;
      });

      const queryClient = createQueryClient();
      const unrelatedKey = routineRunsQueryKey(tenantId, unrelatedRoutineId);
      const targetKey = routineRunsQueryKey(tenantId, pausedRoutine.id);
      queryClient.setQueryData(unrelatedKey, {
        items: [],
        page: { has_more: false },
      });
      queryClient.setQueryData(targetKey, {
        items: [],
        page: { has_more: false },
      });

      let unrelatedFetches = 0;
      let targetFetches = 0;
      const view = render(
        <QueryClientProvider client={queryClient}>
          <TeamHubRuntimeProvider runtime={runtime}>
            <ActiveQueryObserver
              onFetch={() => {
                unrelatedFetches += 1;
              }}
              queryKey={unrelatedKey}
            />
            <ActiveQueryObserver
              onFetch={() => {
                targetFetches += 1;
              }}
              queryKey={targetKey}
            />
            <MemoryRouter initialEntries={[`/t/${tenantId}/briefing`]}>
              <Routes>
                <Route
                  element={
                    <VoiceCompanionPage
                      client={createCompanionClient()}
                      scope="invalidation-resume"
                    />
                  }
                  path="/t/:tenantId/briefing"
                />
              </Routes>
            </MemoryRouter>
          </TeamHubRuntimeProvider>
        </QueryClientProvider>,
      );

      const scheduleButton = await screen.findByRole("button", {
        name: "Schedule daily 07:30 morning briefing",
      });
      fireEvent.click(scheduleButton);
      await screen.findByRole("button", {
        name: "Daily 07:30 briefing scheduled",
      });
      await waitFor(() => {
        expect(targetFetches).toBe(1);
      });
      expect(unrelatedFetches).toBe(0);
      view.unmount();
    }

    // 3. Already-enabled no-op path: skips bulk invalidation and syncs canonical room routines cache.
    {
      const activeRoutine = {
        id: "routine-morning-active",
        revision: 4,
        enabled: true,
        name: "Morning Commute Briefing",
        instruction: "Deliver morning briefing.",
        cadence: { kind: "daily", timezone: "UTC", hour: 7, minute: 30 },
        mention_actor_id: "actor-another-me-1",
      };
      let getCount = 0;
      let writeCount = 0;
      const runtime = createTestTeamHubRuntime();
      runtime.server.on("GET", "/v0/tenants/{tenantId}/another-me", () => ({
        agent_actor_id: "actor-another-me-1",
        room_id: roomId,
      }));
      runtime.server.on("GET", "/v0/rooms/{roomId}/routines", () => {
        getCount += 1;
        return {
          items: getCount === 1 ? [] : [activeRoutine],
          page: { has_more: false },
        };
      });
      runtime.server.on("POST", "/v0/rooms/{roomId}/routines", () => {
        writeCount += 1;
        return activeRoutine;
      });
      runtime.server.on("PATCH", "/v0/routines/{routineId}", () => {
        writeCount += 1;
        return activeRoutine;
      });

      const queryClient = createQueryClient();
      const unrelatedKey = routineRunsQueryKey(tenantId, unrelatedRoutineId);
      const targetKey = routineRunsQueryKey(tenantId, activeRoutine.id);
      const tenantRoutinesKey = tenantRoutinesQueryKey(tenantId);
      queryClient.setQueryData(unrelatedKey, {
        items: [],
        page: { has_more: false },
      });
      queryClient.setQueryData(targetKey, {
        items: [],
        page: { has_more: false },
      });
      queryClient.setQueryData(tenantRoutinesKey, {
        items: [],
        page: { has_more: false },
      });

      let unrelatedFetches = 0;
      let targetFetches = 0;
      let tenantRoutinesFetches = 0;
      const view = render(
        <QueryClientProvider client={queryClient}>
          <TeamHubRuntimeProvider runtime={runtime}>
            <ActiveQueryObserver
              onFetch={() => {
                unrelatedFetches += 1;
              }}
              queryKey={unrelatedKey}
            />
            <ActiveQueryObserver
              onFetch={() => {
                targetFetches += 1;
              }}
              queryKey={targetKey}
            />
            <ActiveQueryObserver
              onFetch={() => {
                tenantRoutinesFetches += 1;
              }}
              queryKey={tenantRoutinesKey}
            />
            <MemoryRouter initialEntries={[`/t/${tenantId}/briefing`]}>
              <Routes>
                <Route
                  element={
                    <VoiceCompanionPage
                      client={createCompanionClient()}
                      scope="invalidation-noop"
                    />
                  }
                  path="/t/:tenantId/briefing"
                />
              </Routes>
            </MemoryRouter>
          </TeamHubRuntimeProvider>
        </QueryClientProvider>,
      );

      // Wait for initial empty GET so the button starts unscheduled before the remote routine appears.
      const scheduleButton = await screen.findByRole("button", {
        name: "Schedule daily 07:30 morning briefing",
      });
      await waitFor(() => {
        expect(getCount).toBe(1);
      });

      fireEvent.click(scheduleButton);
      await screen.findByRole("button", {
        name: "Daily 07:30 briefing scheduled",
      });

      expect(writeCount).toBe(0);
      expect(unrelatedFetches).toBe(0);
      expect(targetFetches).toBe(0);
      expect(tenantRoutinesFetches).toBe(0);
      expect(
        queryClient.getQueryData(roomRoutinesQueryKey(tenantId, roomId)),
      ).toEqual({
        items: [activeRoutine],
        page: { has_more: false },
      });
      view.unmount();
    }
  });

  it("aborts in-flight morning routine scheduling on real useLogout without repopulating QueryCache or sending post-logout writes", async () => {
    function LogoutButton() {
      const { confirmLogout } = useLogout();
      return (
        <button onClick={confirmLogout} type="button">
          Sign out now
        </button>
      );
    }

    function createCompanionClient() {
      const companionFetch = vi.fn<typeof fetch>(async (input) => {
        const url = new URL(requestUrlText(input));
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
        if (url.pathname.endsWith("/meeting-coach/state")) {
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
        return Response.json({ ok: true });
      });
      return createVoiceCompanionClient({
        baseOrigin: "http://127.0.0.1:4100",
        fetchImpl: companionFetch,
      });
    }

    const tenantId = "tenant-northstar";
    const roomId = "room-another-me-1";
    const baseRoutine = {
      id: "routine-morning-logout-race",
      revision: 1,
      name: "Morning Commute Briefing",
      instruction: "Deliver morning briefing.",
      cadence: { kind: "daily", timezone: "UTC", hour: 7, minute: 30 },
      mention_actor_id: "actor-another-me-1",
    };

    const scenarios: Array<{
      name: "enabled" | "empty" | "paused";
      items: Array<Record<string, unknown>>;
    }> = [
      { name: "enabled", items: [{ ...baseRoutine, enabled: true }] },
      { name: "empty", items: [] },
      { name: "paused", items: [{ ...baseRoutine, enabled: false }] },
    ];

    for (const scenario of scenarios) {
      let getCount = 0;
      let postCount = 0;
      let patchCount = 0;
      let postClickGetCompleted = false;
      let releasePostClickGet!: () => void;
      const postClickGetGate = new Promise<void>((resolve) => {
        releasePostClickGet = resolve;
      });

      const outboxSpy = vi
        .spyOn(browserRoomMessageOutbox, "clearAccount")
        .mockResolvedValue();
      const runtime = createTestTeamHubRuntime();
      runtime.server.on("POST", "/v0/auth/logout", () => undefined);
      runtime.server.on("GET", "/v0/tenants/{tenantId}/another-me", () => ({
        agent_actor_id: "actor-another-me-1",
        room_id: roomId,
      }));
      runtime.server.on("GET", "/v0/rooms/{roomId}/routines", async () => {
        getCount += 1;
        if (getCount === 1) {
          return { items: [], page: { has_more: false } };
        }
        await postClickGetGate;
        postClickGetCompleted = true;
        return { items: scenario.items, page: { has_more: false } };
      });
      runtime.server.on("POST", "/v0/rooms/{roomId}/routines", ({ body }) => {
        postCount += 1;
        return {
          id: "routine-should-not-create",
          revision: 1,
          enabled: true,
          ...(body as Record<string, unknown>),
        };
      });
      runtime.server.on("PATCH", "/v0/routines/{routineId}", () => {
        patchCount += 1;
        return { ...baseRoutine, enabled: true, revision: 2 };
      });

      const queryClient = createQueryClient();
      const view = render(
        <QueryClientProvider client={queryClient}>
          <TeamHubRuntimeProvider runtime={runtime}>
            <MemoryRouter initialEntries={[`/t/${tenantId}/briefing`]}>
              <Routes>
                <Route
                  element={
                    <>
                      <LogoutButton />
                      <VoiceCompanionPage
                        client={createCompanionClient()}
                        scope={`logout-race-${scenario.name}`}
                      />
                    </>
                  }
                  path="/t/:tenantId/briefing"
                />
                <Route
                  element={<div data-testid="login-screen">Signed out</div>}
                  path="/login"
                />
              </Routes>
            </MemoryRouter>
          </TeamHubRuntimeProvider>
        </QueryClientProvider>,
      );

      try {
        const scheduleButton = await screen.findByRole("button", {
          name: "Schedule daily 07:30 morning briefing",
        });
        await waitFor(() => {
          expect(getCount).toBe(1);
        });

        fireEvent.click(scheduleButton);
        await waitFor(() => {
          expect(getCount).toBe(2);
        });

        // Trigger real useLogout while the post-click GET is still in flight.
        fireEvent.click(screen.getByRole("button", { name: "Sign out now" }));
        expect(await screen.findByTestId("login-screen")).toBeVisible();
        await waitFor(() => {
          expect(queryClient.getQueryCache().getAll()).toHaveLength(0);
        });

        // Release the stale in-flight GET after logout has cleared QueryCache.
        releasePostClickGet();
        await waitFor(() => {
          expect(postClickGetCompleted).toBe(true);
        });
        await act(async () => {
          await new Promise<void>((resolve) => window.setTimeout(resolve, 0));
        });

        expect(queryClient.getQueryCache().getAll()).toHaveLength(0);
        expect(postCount).toBe(0);
        expect(patchCount).toBe(0);
      } finally {
        outboxSpy.mockRestore();
        view.unmount();
        queryClient.clear();
        clearDesktopLocalAccountSignedOut();
      }
    }
  }, 15_000);

  it("converges cache and UI to paused rev2 across concurrent room event refresh orderings without overwriting rev2 with stale rev1", async () => {
    function createCompanionClient() {
      const companionFetch = vi.fn<typeof fetch>(async (input) => {
        const url = new URL(requestUrlText(input));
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
        if (url.pathname.endsWith("/meeting-coach/state")) {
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
        return Response.json({ ok: true });
      });
      return createVoiceCompanionClient({
        baseOrigin: "http://127.0.0.1:4100",
        fetchImpl: companionFetch,
      });
    }

    const tenantId = "tenant-northstar";
    const roomId = "room-another-me-1";
    const rev1Enabled = {
      id: "routine-morning-race",
      revision: 1,
      enabled: true,
      name: "Morning Commute Briefing",
      instruction: "Deliver morning briefing.",
      cadence: { kind: "daily", timezone: "UTC", hour: 7, minute: 30 },
      mention_actor_id: "actor-another-me-1",
    };
    const rev2Paused = {
      ...rev1Enabled,
      revision: 2,
      enabled: false,
    };

    const orderings: Array<"get3-before-get2" | "get2-while-get3-in-flight"> = [
      "get3-before-get2",
      "get2-while-get3-in-flight",
    ];

    for (const ordering of orderings) {
      let getCount = 0;
      let postCount = 0;
      let patchCount = 0;
      let serverRoutine: Record<string, unknown> = rev1Enabled;
      let get2Completed = false;
      let get3Completed = false;
      let releaseGet2!: () => void;
      let releaseGet3!: () => void;
      const get2Gate = new Promise<void>((resolve) => {
        releaseGet2 = resolve;
      });
      const get3Gate = new Promise<void>((resolve) => {
        releaseGet3 = resolve;
      });

      const runtime = createTestTeamHubRuntime();
      runtime.server.on("GET", "/v0/tenants/{tenantId}/another-me", () => ({
        agent_actor_id: "actor-another-me-1",
        room_id: roomId,
      }));
      runtime.server.on("GET", "/v0/rooms/{roomId}/routines", async () => {
        getCount += 1;
        if (getCount === 1) {
          return { items: [], page: { has_more: false } };
        }
        if (getCount === 2) {
          // Post-click GET2 captures enabled rev1 and waits in flight.
          const snapshot = { ...serverRoutine };
          await get2Gate;
          get2Completed = true;
          return { items: [snapshot], page: { has_more: false } };
        }
        // Event-triggered GET3 captures paused rev2.
        await get3Gate;
        get3Completed = true;
        return { items: [{ ...serverRoutine }], page: { has_more: false } };
      });
      runtime.server.on("POST", "/v0/rooms/{roomId}/routines", () => {
        postCount += 1;
        return rev1Enabled;
      });
      runtime.server.on("PATCH", "/v0/routines/{routineId}", () => {
        patchCount += 1;
        serverRoutine = rev2Paused;
        return rev2Paused;
      });

      const queryClient = createQueryClient();
      const view = render(
        <QueryClientProvider client={queryClient}>
          <TeamHubRuntimeProvider runtime={runtime}>
            <MemoryRouter initialEntries={[`/t/${tenantId}/briefing`]}>
              <Routes>
                <Route
                  element={
                    <VoiceCompanionPage
                      client={createCompanionClient()}
                      scope={`event-order-${ordering}`}
                    />
                  }
                  path="/t/:tenantId/briefing"
                />
              </Routes>
            </MemoryRouter>
          </TeamHubRuntimeProvider>
        </QueryClientProvider>,
      );

      try {
        const scheduleButton = await screen.findByRole("button", {
          name: "Schedule daily 07:30 morning briefing",
        });
        await waitFor(() => {
          expect(getCount).toBe(1);
        });

        // Click Schedule -> starts GET2 (holding enabled rev1).
        fireEvent.click(scheduleButton);
        await waitFor(() => {
          expect(getCount).toBe(2);
        });

        // Server pauses routine to rev2 via PATCH and emits a real routine.changed room event.
        await runtime.client.api.PATCH("/v0/routines/{routineId}", {
          params: { path: { routineId: rev1Enabled.id } },
          body: {
            expected_revision: 1,
            name: rev1Enabled.name,
            instruction: rev1Enabled.instruction,
            cadence: {
              kind: "daily",
              timezone: "UTC",
              hour: 7,
              minute: 30,
            },
            mention_actor_id: rev1Enabled.mention_actor_id,
            enabled: false,
          },
        });
        expect(patchCount).toBe(1);

        await applyTeamHubEventSignal(queryClient, {
          event: {
            event_id: `evt-routine-changed-${ordering}`,
            event_type: "routine.changed",
            occurred_at: "2026-12-22T08:00:00Z",
            payload: { kind: "routine.changed", routine_id: rev1Enabled.id },
            room_id: roomId,
            room_seq: 9,
            tenant_id: tenantId,
          } as TeamHubRoomEvent,
          type: "room.event",
        });

        if (ordering === "get3-before-get2") {
          // Unlock GET3 first (would complete before GET2 if GET2 bypassed React Query),
          // then release GET2 and confirm final state converges to paused rev2.
          releaseGet3();
          await Promise.resolve();
          releaseGet2();
          await waitFor(() => {
            expect(get2Completed).toBe(true);
            expect(getCount).toBe(3);
            expect(get3Completed).toBe(true);
          });
        } else {
          // Release GET2 while GET3 is still gated, verify GET3 runs without being cancelled,
          // then release GET3 and confirm final state converges to paused rev2.
          releaseGet2();
          await waitFor(() => {
            expect(get2Completed).toBe(true);
            expect(getCount).toBe(3);
          });
          releaseGet3();
          await waitFor(() => {
            expect(get3Completed).toBe(true);
          });
        }

        await act(async () => {
          await new Promise<void>((resolve) => window.setTimeout(resolve, 0));
        });

        expect(postCount).toBe(0);
        expect(patchCount).toBe(1);
        expect(
          queryClient.getQueryData(roomRoutinesQueryKey(tenantId, roomId)),
        ).toEqual({
          items: [rev2Paused],
          page: { has_more: false },
        });
        const finalButton = screen.getByRole("button", {
          name: "Schedule daily 07:30 morning briefing",
        });
        expect(finalButton).toBeEnabled();
        expect(
          screen.queryByRole("button", {
            name: "Daily 07:30 briefing scheduled",
          }),
        ).toBeNull();
      } finally {
        view.unmount();
        queryClient.clear();
      }
    }
  });

  it("does not duplicate POST when remounting /briefing via /radio while a prior scheduling fetch is pending (existing server routine)", async () => {
    function createCompanionClient() {
      const companionFetch = vi.fn<typeof fetch>(async (input) => {
        const url = new URL(requestUrlText(input));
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
        if (url.pathname.endsWith("/meeting-coach/state")) {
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
        return Response.json({ ok: true });
      });
      return createVoiceCompanionClient({
        baseOrigin: "http://127.0.0.1:4100",
        fetchImpl: companionFetch,
      });
    }

    const tenantId = "tenant-northstar";
    const roomId = "room-another-me-1";
    const existingRoutine = {
      id: "routine-morning-existing",
      revision: 1,
      enabled: true,
      name: "Morning Commute Briefing",
      instruction: "Deliver morning briefing.",
      cadence: { kind: "daily", timezone: "UTC", hour: 7, minute: 30 },
      mention_actor_id: "actor-another-me-1",
    };

    const serverRoutines: Array<Record<string, unknown>> = [existingRoutine];
    let getCount = 0;
    let postCount = 0;
    let get2Completed = false;
    let releaseGet2!: () => void;
    const get2Gate = new Promise<void>((resolve) => {
      releaseGet2 = resolve;
    });

    setWorldRadioFetchForTest(async () =>
      Response.json({ stations: [], version: 1 }),
    );
    const runtime = createTestTeamHubRuntime();
    runtime.server.on("GET", "/v0/tenants/{tenantId}/another-me", () => ({
      agent_actor_id: "actor-another-me-1",
      room_id: roomId,
    }));
    runtime.server.on("GET", "/v0/rooms/{roomId}/routines", async () => {
      getCount += 1;
      if (getCount === 1) {
        // Initial cached snapshot is empty so the schedule button is clickable.
        return { items: [], page: { has_more: false } };
      }
      if (getCount === 2) {
        // First click GET2 stays pending across /briefing -> /radio -> /briefing remount.
        await get2Gate;
        get2Completed = true;
        return { items: [...serverRoutines], page: { has_more: false } };
      }
      // Second click GET3 resolves quickly with the existing server routine before GET2 settles.
      return { items: [...serverRoutines], page: { has_more: false } };
    });
    runtime.server.on("POST", "/v0/rooms/{roomId}/routines", ({ body }) => {
      postCount += 1;
      const created = {
        id: `routine-morning-dup-${postCount}`,
        revision: 1,
        enabled: true,
        ...(body as Record<string, unknown>),
      };
      serverRoutines.push(created);
      return created;
    });

    const queryClient = createQueryClient();
    const router = createMemoryRouter(
      [
        {
          element: (
            <BriefingRoutePage
              client={createCompanionClient()}
              scope="remount-existing-routine"
            />
          ),
          path: "/t/:tenantId/briefing",
        },
        {
          element: <WorldRadioPage />,
          path: "/t/:tenantId/radio",
        },
      ],
      { initialEntries: [`/t/${tenantId}/briefing`] },
    );

    const view = render(
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <RouterProvider router={router} />
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    try {
      const firstButton = await screen.findByRole("button", {
        name: "Schedule daily 07:30 morning briefing",
      });
      await waitFor(() => {
        expect(getCount).toBe(1);
      });

      // Click 1 starts GET2 (held pending).
      fireEvent.click(firstButton);
      await waitFor(() => {
        expect(getCount).toBe(2);
      });

      // Navigate to standalone /radio so /briefing unmounts, then return to /briefing.
      await router.navigate(`/t/${tenantId}/radio`);
      const stage = await screen.findByTestId("world-radio-stage");
      expect(stage).toBeVisible();
      expect(stage.tagName).toBe("MAIN");
      expect(
        screen.queryByRole("heading", { level: 1, name: "Bot FM & Briefing" }),
      ).toBeNull();

      await router.navigate(`/t/${tenantId}/briefing`);
      expect(
        await screen.findByRole("heading", {
          level: 1,
          name: "Bot FM & Briefing",
        }),
      ).toBeVisible();

      // Click 2 on the remounted page issues GET3 and settles before GET2 is released.
      const remountedButton = await screen.findByRole("button", {
        name: "Schedule daily 07:30 morning briefing",
      });
      fireEvent.click(remountedButton);
      await screen.findByRole("button", {
        name: "Daily 07:30 briefing scheduled",
      });
      expect(getCount).toBeGreaterThanOrEqual(3);

      // Release stale GET2 and flush microtasks to ensure it cannot trigger a late POST.
      releaseGet2();
      await waitFor(() => {
        expect(get2Completed).toBe(true);
      });
      await act(async () => {
        await new Promise<void>((resolve) => window.setTimeout(resolve, 0));
      });

      expect(postCount).toBe(0);
      expect(serverRoutines).toHaveLength(1);
      expect(
        queryClient.getQueryData(roomRoutinesQueryKey(tenantId, roomId)),
      ).toEqual({
        items: [existingRoutine],
        page: { has_more: false },
      });
    } finally {
      router.dispose();
      view.unmount();
      queryClient.clear();
      setWorldRadioFetchForTest(null);
      resetWorldRadioForTest();
    }
  });

  it("sends at most one POST when remounting /briefing via /radio while a prior scheduling fetch is pending (empty server)", async () => {
    function PersistentRoomRoutinesObserver({
      tenantId,
      roomId,
    }: {
      tenantId: string;
      roomId: string;
    }) {
      useQuery({
        enabled: false,
        queryFn: async () => ({ items: [], page: { has_more: false } }),
        queryKey: roomRoutinesQueryKey(tenantId, roomId),
      });
      return null;
    }

    function createCompanionClient() {
      const companionFetch = vi.fn<typeof fetch>(async (input) => {
        const url = new URL(requestUrlText(input));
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
        if (url.pathname.endsWith("/meeting-coach/state")) {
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
        return Response.json({ ok: true });
      });
      return createVoiceCompanionClient({
        baseOrigin: "http://127.0.0.1:4100",
        fetchImpl: companionFetch,
      });
    }

    const tenantId = "tenant-northstar";
    const roomId = "room-another-me-1";

    for (const keepSiblingObserver of [false, true]) {
      const serverRoutines: Array<Record<string, unknown>> = [];
      let getCount = 0;
      let postCount = 0;
      let get2Completed = false;
      let releaseGet2!: () => void;
      const get2Gate = new Promise<void>((resolve) => {
        releaseGet2 = resolve;
      });

      setWorldRadioFetchForTest(async () =>
        Response.json({ stations: [], version: 1 }),
      );
      const runtime = createTestTeamHubRuntime();
      runtime.server.on("GET", "/v0/tenants/{tenantId}/another-me", () => ({
        agent_actor_id: "actor-another-me-1",
        room_id: roomId,
      }));
      runtime.server.on("GET", "/v0/rooms/{roomId}/routines", async () => {
        getCount += 1;
        if (getCount === 1) {
          return { items: [], page: { has_more: false } };
        }
        if (getCount === 2) {
          // Click 1 GET2 stays hanging across remount and resolves with empty list.
          await get2Gate;
          get2Completed = true;
          return { items: [], page: { has_more: false } };
        }
        return { items: [...serverRoutines], page: { has_more: false } };
      });
      runtime.server.on("POST", "/v0/rooms/{roomId}/routines", ({ body }) => {
        postCount += 1;
        const created = {
          id: `routine-morning-created-${postCount}`,
          revision: 1,
          enabled: true,
          ...(body as Record<string, unknown>),
        };
        serverRoutines.push(created);
        return created;
      });

      const queryClient = createQueryClient();
      const router = createMemoryRouter(
        [
          {
            element: (
              <BriefingRoutePage
                client={createCompanionClient()}
                scope={`remount-empty-${String(keepSiblingObserver)}`}
              />
            ),
            path: "/t/:tenantId/briefing",
          },
          {
            element: <WorldRadioPage />,
            path: "/t/:tenantId/radio",
          },
        ],
        { initialEntries: [`/t/${tenantId}/briefing`] },
      );

      const view = render(
        <QueryClientProvider client={queryClient}>
          <TeamHubRuntimeProvider runtime={runtime}>
            {keepSiblingObserver ? (
              <PersistentRoomRoutinesObserver
                roomId={roomId}
                tenantId={tenantId}
              />
            ) : null}
            <RouterProvider router={router} />
          </TeamHubRuntimeProvider>
        </QueryClientProvider>,
      );

      try {
        const firstButton = await screen.findByRole("button", {
          name: "Schedule daily 07:30 morning briefing",
        });
        await waitFor(() => {
          expect(getCount).toBe(1);
        });

        // Click 1 starts GET2 (pending).
        fireEvent.click(firstButton);
        await waitFor(() => {
          expect(getCount).toBe(2);
        });

        // Navigate away to standalone /radio so /briefing unmounts, then return.
        await router.navigate(`/t/${tenantId}/radio`);
        const stage = await screen.findByTestId("world-radio-stage");
        expect(stage).toBeVisible();
        expect(stage.tagName).toBe("MAIN");
        expect(
          screen.queryByRole("heading", {
            level: 1,
            name: "Bot FM & Briefing",
          }),
        ).toBeNull();

        await router.navigate(`/t/${tenantId}/briefing`);
        const remountedButton = await screen.findByRole("button", {
          name: "Schedule daily 07:30 morning briefing",
        });

        // Click 2 cancels GET2 (revert: true when sibling observer kept it alive),
        // runs GET3 (empty), and creates exactly 1 morning routine.
        fireEvent.click(remountedButton);
        await screen.findByRole("button", {
          name: "Daily 07:30 briefing scheduled",
        });

        // Release stale GET2 afterward and flush timers.
        releaseGet2();
        await waitFor(() => {
          expect(get2Completed).toBe(true);
        });
        await act(async () => {
          await new Promise<void>((resolve) => window.setTimeout(resolve, 0));
        });

        expect(postCount).toBe(1);
        expect(serverRoutines).toHaveLength(1);
        expect(
          queryClient.getQueryData(roomRoutinesQueryKey(tenantId, roomId)),
        ).toEqual({
          items: [serverRoutines[0]],
          page: { has_more: false },
        });
      } finally {
        router.dispose();
        view.unmount();
        queryClient.clear();
        setWorldRadioFetchForTest(null);
        resetWorldRadioForTest();
      }
    }
  }, 15_000);

  it("aborts cleanly with zero POST when external cancelQueries (default revert: true) cancels an in-flight pre-check, then allows a retry to succeed", async () => {
    function createCompanionClient() {
      const companionFetch = vi.fn<typeof fetch>(async (input) => {
        const url = new URL(requestUrlText(input));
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
        if (url.pathname.endsWith("/meeting-coach/state")) {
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
        return Response.json({ ok: true });
      });
      return createVoiceCompanionClient({
        baseOrigin: "http://127.0.0.1:4100",
        fetchImpl: companionFetch,
      });
    }

    const tenantId = "tenant-northstar";
    const roomId = "room-another-me-1";
    const serverRoutines: Array<Record<string, unknown>> = [];
    let getCount = 0;
    let postCount = 0;
    let get2Completed = false;
    let releaseGet2!: () => void;
    const get2Gate = new Promise<void>((resolve) => {
      releaseGet2 = resolve;
    });

    const runtime = createTestTeamHubRuntime();
    runtime.server.on("GET", "/v0/tenants/{tenantId}/another-me", () => ({
      agent_actor_id: "actor-another-me-1",
      room_id: roomId,
    }));
    runtime.server.on("GET", "/v0/rooms/{roomId}/routines", async () => {
      getCount += 1;
      if (getCount === 1) {
        return { items: [], page: { has_more: false } };
      }
      if (getCount === 2) {
        await get2Gate;
        get2Completed = true;
        return { items: [], page: { has_more: false } };
      }
      return { items: [...serverRoutines], page: { has_more: false } };
    });
    runtime.server.on("POST", "/v0/rooms/{roomId}/routines", ({ body }) => {
      postCount += 1;
      const created = {
        id: `routine-morning-retry-${postCount}`,
        revision: 1,
        enabled: true,
        ...(body as Record<string, unknown>),
      };
      serverRoutines.push(created);
      return created;
    });

    const queryClient = createQueryClient();
    const view = render(
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <MemoryRouter initialEntries={[`/t/${tenantId}/briefing`]}>
            <Routes>
              <Route
                element={
                  <VoiceCompanionPage
                    client={createCompanionClient()}
                    scope="external-cancel-revert"
                  />
                }
                path="/t/:tenantId/briefing"
              />
            </Routes>
          </MemoryRouter>
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    try {
      const scheduleButton = await screen.findByRole("button", {
        name: "Schedule daily 07:30 morning briefing",
      });
      await waitFor(() => {
        expect(getCount).toBe(1);
      });

      // Click 1 starts GET2 (pending while cached empty list is already present).
      fireEvent.click(scheduleButton);
      await waitFor(() => {
        expect(getCount).toBe(2);
      });

      // External cancelQueries uses default revert: true, which resolves fetchQuery
      // with the reverted empty cache instead of throwing CancelledError.
      await queryClient.cancelQueries({
        exact: true,
        queryKey: roomRoutinesQueryKey(tenantId, roomId),
      });

      releaseGet2();
      await waitFor(() => {
        expect(get2Completed).toBe(true);
      });
      await act(async () => {
        await new Promise<void>((resolve) => window.setTimeout(resolve, 0));
      });

      expect(postCount).toBe(0);
      expect(serverRoutines).toHaveLength(0);

      // Retry click must proceed normally and create the single morning routine.
      const retryButton = await screen.findByRole("button", {
        name: "Schedule daily 07:30 morning briefing",
      });
      expect(retryButton).toBeEnabled();
      fireEvent.click(retryButton);
      await screen.findByRole("button", {
        name: "Daily 07:30 briefing scheduled",
      });

      expect(postCount).toBe(1);
      expect(serverRoutines).toHaveLength(1);
      expect(
        queryClient.getQueryData(roomRoutinesQueryKey(tenantId, roomId)),
      ).toEqual({
        items: [serverRoutines[0]],
        page: { has_more: false },
      });
    } finally {
      view.unmount();
      queryClient.clear();
    }
  });

  it("never mounts BriefingActionHomeBar above workspace tabs or on non-briefing tabs", async () => {
    const runtime = createTestTeamHubRuntime();
    runtime.server.on("GET", "/v0/tenants/{tenantId}/action-home", () => ({
      counts: {
        connector_alert: 0,
        due_followup: 0,
        look_around: 0,
        muted: 0,
        needs_you: 1,
        total: 1,
      },
      generated_at: "2026-12-20T09:00:00Z",
      items: [
        {
          can_mute: false,
          category: "decision_email",
          created_at: "2026-12-20T09:00:00Z",
          fact: "Approve Q4 release summary",
          id: "decision:dec-briefing-1",
          priority: "urgent",
          source: "needs_you",
          verb_kind: "review",
        },
      ],
      muted_rules: [],
    }));

    const okFetch = vi.fn<typeof fetch>(async (input) => {
      const url = new URL(requestUrlText(input));
      if (url.pathname.endsWith("/voices")) {
        return Response.json({
          profiles: [],
          assignments: { another_me: null, podcast_host: null, co_host: null },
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
      fetchImpl: okFetch,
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

    const tablist = await screen.findByRole("tablist");
    const actionSection = await screen.findByTestId("action-home-section");
    // Workspace tabs must precede the compact Action Home strip in DOM order.
    expect(
      tablist.compareDocumentPosition(actionSection) &
        Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();

    // Switching to Bot FM or Voice Studio unmounts Action Home completely.
    fireEvent.click(screen.getByRole("tab", { name: "Bot FM" }));
    expect(screen.queryByTestId("action-home-section")).toBeNull();
    fireEvent.click(screen.getByRole("tab", { name: "Voice Studio" }));
    expect(screen.queryByTestId("action-home-section")).toBeNull();
  });
});
