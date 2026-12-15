// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { MemoryRouter, Route, Routes } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";

import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import { resetLanguageForTest, setLanguage } from "@/i18n/language";
import zhCN from "@/i18n/locales/zh-CN.json";
import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";
import { DEFAULT_VOICE_SETTINGS } from "@/features/voice-settings/voice-settings-queries";

import { VoicePackInstallDialog } from "./voice-pack-install-dialog";
import {
  buildVoiceCallLivePageHtml,
  buildVoiceCallSummaryRecord,
  formatVoiceCallDuration,
} from "./voice-call-summary";
import {
  clearAllVoiceCallSummaries,
  getRoomVoiceCallSummaries,
  recordVoiceCallSummary,
  reloadVoiceCallSummariesFromStorage,
  VOICE_CALL_SUMMARY_STORAGE_KEY,
} from "./voice-call-summary-store";
import { VoiceCallSummaryCard } from "./voice-call-summary-card";
import {
  clearAllMeetingCompanionRecaps,
  getTenantMeetingCompanionRecaps,
  MEETING_COMPANION_RECAP_STORAGE_KEY,
  reloadMeetingCompanionRecapsFromStorage,
} from "@/features/voice-companion/meeting-companion-recap-store";
import { MeetingCompanionRecapCard } from "@/features/voice-companion/meeting-companion-recap-card";
import { VoiceCallAudioPopover } from "./voice-call-audio-popover";

afterEach(() => {
  cleanup();
  clearAllVoiceCallSummaries();
  resetLanguageForTest();
  delete (window as { lingerDesktop?: unknown }).lingerDesktop;
  vi.restoreAllMocks();
});

describe("Hands-Free Local Voice Chat experience", () => {
  it("installs the optional local Voice Pack on demand on Slim builds and triggers onInstalled", async () => {
    const previewInstall = vi.fn(async () => ({
      id: "voice" as const,
      sizeBytes: 94_000_000,
      sha256: "abc123",
    }));
    const install = vi.fn(async () => ({
      id: "voice" as const,
      state: "installed" as const,
      supported: true,
    }));
    (window as { lingerDesktop?: unknown }).lingerDesktop = {
      optionalPacks: {
        getSnapshot: vi.fn(async () => ({
          profile: "slim",
          packs: [{ id: "voice", state: "not-installed", supported: true }],
        })),
        previewInstall,
        install,
        cancel: vi.fn(async () => true),
      },
    };

    const onClose = vi.fn();
    const onInstalled = vi.fn();

    render(
      <MemoryRouter>
        <VoicePackInstallDialog
          onClose={onClose}
          onInstalled={onInstalled}
          tenantId="tenant-1"
        />
      </MemoryRouter>,
    );

    expect(
      await screen.findByTestId("voice-pack-install-dialog"),
    ).toBeVisible();
    await waitFor(() => {
      expect(previewInstall).toHaveBeenCalledWith("voice");
    });

    fireEvent.click(screen.getByTestId("voice-pack-install-confirm"));
    await waitFor(() => {
      expect(install).toHaveBeenCalledWith("voice", true);
    });

    const startCallButton = await screen.findByTestId(
      "voice-pack-start-call-button",
    );
    fireEvent.click(startCallButton);
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(onInstalled).toHaveBeenCalledTimes(1);
  });

  it("updates speaking speed mid-call from the VoiceCallAudioPopover", async () => {
    const runtime = createTestTeamHubRuntime();
    const putSpy = vi.spyOn(runtime.client.api, "PUT").mockResolvedValue({
      data: { ...DEFAULT_VOICE_SETTINGS, tts_speed: 1.2 },
      error: undefined,
      response: new Response(null, { status: 200 }),
    });
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });

    render(
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <MemoryRouter>
            <VoiceCallAudioPopover tenantId="tenant-northstar" />
          </MemoryRouter>
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    fireEvent.click(screen.getByTestId("voice-call-audio-settings-trigger"));
    expect(await screen.findByTestId("voice-call-audio-popover")).toBeVisible();

    fireEvent.click(screen.getByTestId("voice-call-speed-1.2"));
    await waitFor(() => {
      expect(putSpy).toHaveBeenCalledWith(
        "/v0/tenants/{tenantId}/voice-settings",
        expect.objectContaining({
          body: { tts_speed: 1.2 },
        }),
      );
    });
  });

  it("builds a structured post-call summary, renders interactive action items, transcript, follow-up, and Live Page export", async () => {
    const summary = buildVoiceCallSummaryRecord({
      callId: "call-42",
      tenantId: "tenant-northstar",
      roomId: "room-another-me",
      roomName: "Another Me",
      assistantName: "Another Me",
      mode: "live",
      startedAt: "2026-12-15T09:00:00.000Z",
      endedAt: "2026-12-15T09:03:25.000Z",
      transcript: [
        {
          id: "t1",
          speaker: "user",
          speakerName: "You",
          text: "Summarize the release checklist for today.",
          timestampMs: 1_000,
        },
        {
          id: "t2",
          speaker: "assistant",
          speakerName: "Another Me",
          text: "Here are the two steps:\n- [ ] Verify local voice pack checksums\n- [ ] Cut v0.8.0 desktop build",
          timestampMs: 2_000,
        },
      ],
    });

    expect(summary).not.toBeNull();
    expect(formatVoiceCallDuration(summary!.durationMs)).toBe("03:25");
    expect(summary!.actionItems.map((item) => item.text)).toEqual([
      "Verify local voice pack checksums",
      "Cut v0.8.0 desktop build",
    ]);

    const liveHtml = buildVoiceCallLivePageHtml(summary!);
    expect(liveHtml).toContain("<!doctype html>");
    expect(liveHtml).toContain("Verify local voice pack checksums");
    expect(liveHtml).toContain("03:25");

    recordVoiceCallSummary(summary!);
    expect(
      getRoomVoiceCallSummaries("tenant-northstar", "room-another-me"),
    ).toHaveLength(1);

    const runtime = createTestTeamHubRuntime();
    const uploadSpy = vi
      .spyOn(runtime.client, "uploadPersonalWikiDocument")
      .mockResolvedValue({
        id: "doc-live-call-42",
      } as Awaited<
        ReturnType<typeof runtime.client.uploadPersonalWikiDocument>
      >);
    const onFollowUp = vi.fn();

    render(
      <TeamHubRuntimeProvider runtime={runtime}>
        <MemoryRouter
          initialEntries={["/t/tenant-northstar/rooms/room-another-me/chat"]}
        >
          <Routes>
            <Route
              element={
                <VoiceCallSummaryCard
                  onFollowUp={onFollowUp}
                  summary={summary!}
                />
              }
              path="/t/:tenantId/rooms/:roomId/chat"
            />
          </Routes>
        </MemoryRouter>
      </TeamHubRuntimeProvider>,
    );

    expect(screen.getByTestId("voice-call-summary-card")).toBeVisible();
    expect(screen.getByText(/03:25/)).toBeVisible();

    // Per-item follow-up action fills the composer prompt cleanly.
    fireEvent.click(screen.getByTestId("voice-call-followup-act-1"));
    expect(onFollowUp).toHaveBeenCalledWith(
      expect.stringContaining("Verify local voice pack checksums"),
    );

    // Expand full transcript.
    fireEvent.click(screen.getByTestId("voice-call-transcript-toggle"));
    expect(screen.getByTestId("voice-call-transcript-list")).toHaveTextContent(
      "Summarize the release checklist for today.",
    );

    // Save as Live Page via TeamHub Personal Wiki upload.
    fireEvent.click(screen.getByTestId("voice-call-save-live-page"));
    await waitFor(() => {
      expect(uploadSpy).toHaveBeenCalledWith(
        "tenant-northstar",
        expect.objectContaining({ representationFormat: "html" }),
        expect.any(String),
      );
    });
  });

  it("hydrates and renders Voice Call & Meeting Companion recaps with null localStorage arrays without crashing (#1521)", () => {
    localStorage.setItem(
      VOICE_CALL_SUMMARY_STORAGE_KEY,
      JSON.stringify([
        {
          callId: "call-null-1",
          tenantId: "tenant-northstar",
          roomId: "room-another-me",
          roomName: "Another Me",
          assistantName: "Another Me",
          mode: "live",
          startedAt: "2026-12-15T09:00:00Z",
          endedAt: "2026-12-15T09:02:00Z",
          durationMs: 120_000,
          transcript: [null],
          actionItems: null,
        },
      ]),
    );
    reloadVoiceCallSummariesFromStorage();
    const voiceSummaries = getRoomVoiceCallSummaries(
      "tenant-northstar",
      "room-another-me",
    );
    expect(voiceSummaries).toHaveLength(1);
    expect(voiceSummaries[0]!.actionItems).toEqual([]);

    localStorage.setItem(
      MEETING_COMPANION_RECAP_STORAGE_KEY,
      JSON.stringify([
        {
          recapId: "recap-null-1",
          captureId: "cap-null-1",
          tenantId: "tenant-northstar",
          title: "Weekly Sync",
          startedAt: "2026-12-15T09:00:00Z",
          endedAt: "2026-12-15T09:30:00Z",
          durationMs: 1_800_000,
          audioSourceMode: "mic-only",
          participants: null,
          keyPoints: null,
          risksAndQuestions: null,
          actionItems: null,
          transcript: null,
          markdown: null,
        },
      ]),
    );
    reloadMeetingCompanionRecapsFromStorage();
    const meetingRecaps = getTenantMeetingCompanionRecaps("tenant-northstar");
    expect(meetingRecaps).toHaveLength(1);
    expect(meetingRecaps[0]!.participants).toEqual([]);
    expect(meetingRecaps[0]!.actionItems).toEqual([]);

    render(
      <MemoryRouter>
        <VoiceCallSummaryCard
          summary={{
            ...voiceSummaries[0]!,
            actionItems:
              null as unknown as (typeof voiceSummaries)[number]["actionItems"],
            transcript:
              null as unknown as (typeof voiceSummaries)[number]["transcript"],
          }}
        />
        <MeetingCompanionRecapCard
          recap={{
            ...meetingRecaps[0]!,
            participants:
              null as unknown as (typeof meetingRecaps)[number]["participants"],
            actionItems:
              null as unknown as (typeof meetingRecaps)[number]["actionItems"],
            keyPoints:
              null as unknown as (typeof meetingRecaps)[number]["keyPoints"],
            risksAndQuestions:
              null as unknown as (typeof meetingRecaps)[number]["risksAndQuestions"],
          }}
        />
      </MemoryRouter>,
    );

    expect(screen.getByTestId("voice-call-summary-card")).toBeVisible();
    expect(screen.getByTestId("meeting-companion-recap-card")).toBeVisible();
    clearAllMeetingCompanionRecaps();
  });

  it("localizes generated voice recap HTML in zh-CN, locks duplicate Live Page/pack/speed writes, and guards audio popover IME Escape (#1528)", async () => {
    await setLanguage("zh-CN");
    const summary = buildVoiceCallSummaryRecord({
      assistantName: "Assistant",
      callId: "call-zh-1",
      endedAt: "2026-12-15T10:10:00.000Z",
      mode: "live",
      roomId: "room-1",
      roomName: "Another Me",
      startedAt: "2026-12-15T10:00:00.000Z",
      tenantId: "tenant-northstar",
      transcript: [
        {
          id: "t1",
          speaker: "user",
          speakerName: "You",
          text: "- [ ] Confirm release schedule",
          timestampMs: 1_000,
        },
      ],
    })!;
    const zhHtml = buildVoiceCallLivePageHtml(summary);
    expect(zhHtml).toContain(
      zhCN.voiceCallExperience.livePageActionItemsHeading,
    );
    expect(zhHtml).toContain(
      zhCN.voiceCallExperience.livePageFullTranscriptHeading,
    );
    expect(zhHtml).not.toContain("Action Items");
    expect(zhHtml).not.toContain("Full Transcript");
    resetLanguageForTest();

    const runtime = createTestTeamHubRuntime();
    let voiceSettingsPuts = 0;
    const putGate: { resolve?: () => void } = {};
    runtime.server
      .on("GET", "/v0/tenants/{tenantId}/voice-settings", () => ({
        ...DEFAULT_VOICE_SETTINGS,
      }))
      .on("PUT", "/v0/tenants/{tenantId}/voice-settings", async () => {
        voiceSettingsPuts += 1;
        await new Promise<void>((resolve) => {
          putGate.resolve = resolve;
        });
        return { ...DEFAULT_VOICE_SETTINGS, tts_speed: 1.2 };
      });
    const uploadSpy = vi
      .spyOn(runtime.client, "uploadPersonalWikiDocument")
      .mockImplementation(
        () =>
          new Promise(() => {
            // keep pending to test sync lock
          }),
      );
    const installPack = vi.fn(() => new Promise(() => {}));
    (window as { lingerDesktop?: unknown }).lingerDesktop = {
      optionalPacks: {
        getSnapshot: async () => ({ packs: [] }),
        install: installPack,
        previewInstall: async () => ({ sizeBytes: 1024 }),
      },
    };

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    render(
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <MemoryRouter>
            <VoiceCallSummaryCard summary={summary} />
            <VoicePackInstallDialog
              onClose={vi.fn()}
              tenantId="tenant-northstar"
            />
            <VoiceCallAudioPopover tenantId="tenant-northstar" />
          </MemoryRouter>
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    const savePageBtn = screen.getByTestId("voice-call-save-live-page");
    fireEvent.click(savePageBtn);
    fireEvent.click(savePageBtn);
    expect(uploadSpy).toHaveBeenCalledTimes(1);

    const installBtn = await screen.findByTestId("voice-pack-install-confirm");
    fireEvent.click(installBtn);
    fireEvent.click(installBtn);
    expect(installPack).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByTestId("voice-call-audio-settings-trigger"));
    expect(screen.getByTestId("voice-call-audio-popover")).toBeVisible();
    document.dispatchEvent(
      new KeyboardEvent("keydown", {
        bubbles: true,
        isComposing: true,
        key: "Escape",
      }),
    );
    expect(screen.getByTestId("voice-call-audio-popover")).toBeVisible();

    const speedBtn = screen.getByTestId("voice-call-speed-1.2");
    fireEvent.click(speedBtn);
    fireEvent.click(speedBtn);
    await waitFor(() => expect(voiceSettingsPuts).toBe(1));
    putGate.resolve?.();
  });
});
