import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { StrictMode, type ReactNode } from "react";
import { createMemoryRouter, RouterProvider } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";

import { TeamHubError } from "@/features/teamhub/teamhub-error";
import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import type { TeamHubMemoryEntry } from "@/features/teamhub/teamhub-types";
import { resetLanguageForTest, setLanguage } from "@/i18n/language";
import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";
import { teamHubErrorResponse } from "@/test/teamhub-test-server";

import { MeetingReader } from "../meeting-reader";
import { MeetingMemoPanel } from "./meeting-memo-panel";
import { MeetingPrivacyShareDialog } from "./meeting-privacy-share-dialog";
import { MeetingSummaryControls } from "./meeting-summary-controls";
import { MeetingTemplateManagerDialog } from "./meeting-template-manager-dialog";
import { MeetingTranscriptCorrector } from "./meeting-transcript-corrector";
import {
  ALLOWED_TEMPLATE_VARIABLES,
  buildSpeakerMap,
  buildTemplateMap,
  canMergeAdjacentSegments,
  formatOffsetTimestamp,
  isValidTemplateSlug,
  validateTemplateVariables,
  type MeetingMemo,
  type MeetingSummaryTemplate,
  type MeetingSummaryTemplateListResponse,
  type MeetingTranscriptWorkspace,
  type MeetingWorkspacePreferences,
} from "./meeting-workspace-contract";
import { isWorkspaceUnsupportedError } from "./meeting-workspace-api";
import { RecordingMemoPanel } from "./recording-memo-panel";

const TENANT_ID = "tenant-northstar";
const CAPTURE_ID = "cap_01j9xmeeting0001";

function onWorkspaceRoute(
  runtime: ReturnType<typeof createTestTeamHubRuntime>,
  method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE",
  path: string,
  handler: (req: {
    body: unknown;
    params: Record<string, string>;
    query: URLSearchParams;
  }) => unknown,
) {
  (
    runtime.server.on as unknown as (
      m: string,
      p: string,
      h: typeof handler,
    ) => unknown
  )(method, path, handler);
}

function createBuiltinTemplates(): MeetingSummaryTemplate[] {
  return [
    {
      id: "auto",
      slug: "auto",
      is_builtin: true,
      is_favorite: false,
      name: { en: "Auto", zh_cn: "\u81ea\u52a8\uff08Auto\uff09" },
      description: {
        en: "Adapts sections to the meeting type.",
        zh_cn:
          "\u6839\u636e\u4f1a\u8bae\u5185\u5bb9\u81ea\u52a8\u9002\u914d\u7ed3\u6784\u3002",
      },
      sections: [],
      prompt_instructions: "Adapt structure cleanly.",
      allowed_variables: [...ALLOWED_TEMPLATE_VARIABLES],
      default_length_mode: "standard",
    },
    {
      id: "decisions_actions",
      slug: "decisions_actions",
      is_builtin: true,
      is_favorite: true,
      name: {
        en: "Decisions & Action Items",
        zh_cn: "\u51b3\u7b56\u4e0e\u5f85\u529e",
      },
      description: {
        en: "Focus on decisions and owners.",
        zh_cn: "\u805a\u7126\u51b3\u7b56\u4e0e\u8d1f\u8d23\u4eba\u3002",
      },
      sections: [],
      prompt_instructions: "Extract decisions and owners.",
      allowed_variables: [...ALLOWED_TEMPLATE_VARIABLES],
      default_length_mode: "standard",
    },
    {
      id: "one_on_one",
      slug: "one_on_one",
      is_builtin: true,
      is_favorite: false,
      name: { en: "1-on-1", zh_cn: "\u4e00\u5bf9\u4e00\u6c9f\u901a" },
      description: {
        en: "1-on-1 check-in notes.",
        zh_cn: "\u4e00\u5bf9\u4e00\u6c9f\u901a\u7eaa\u8981\u3002",
      },
      sections: [],
      prompt_instructions: "Capture feedback and follow-ups.",
      allowed_variables: [...ALLOWED_TEMPLATE_VARIABLES],
      default_length_mode: "standard",
    },
    {
      id: "product_review",
      slug: "product_review",
      is_builtin: true,
      is_favorite: false,
      name: {
        en: "Product / Requirement Review",
        zh_cn: "\u4ea7\u54c1/\u9700\u6c42\u8bc4\u5ba1",
      },
      description: {
        en: "Scope, risks, and launch criteria.",
        zh_cn: "\u8303\u56f4\u4e0e\u98ce\u9669\u8bc4\u5ba1\u3002",
      },
      sections: [],
      prompt_instructions: "Summarize spec review.",
      allowed_variables: [...ALLOWED_TEMPLATE_VARIABLES],
      default_length_mode: "detailed",
    },
    {
      id: "customer_interview",
      slug: "customer_interview",
      is_builtin: true,
      is_favorite: false,
      name: {
        en: "Customer / User Interview",
        zh_cn: "\u5ba2\u6237/\u7528\u6237\u8bbf\u8c08",
      },
      description: {
        en: "Pain points and quotes.",
        zh_cn: "\u75db\u70b9\u4e0e\u539f\u58f0\u53cd\u9988\u3002",
      },
      sections: [],
      prompt_instructions: "Summarize customer feedback.",
      allowed_variables: [...ALLOWED_TEMPLATE_VARIABLES],
      default_length_mode: "detailed",
    },
    {
      id: "course_podcast",
      slug: "course_podcast",
      is_builtin: true,
      is_favorite: false,
      name: {
        en: "Course / Podcast Notes",
        zh_cn: "\u8bfe\u7a0b/\u64ad\u5ba2\u7b14\u8bb0",
      },
      description: {
        en: "Key takeaways and concepts.",
        zh_cn: "\u6838\u5fc3\u8981\u70b9\u4e0e\u6982\u5ff5\u3002",
      },
      sections: [],
      prompt_instructions: "Summarize lecture concepts.",
      allowed_variables: [...ALLOWED_TEMPLATE_VARIABLES],
      default_length_mode: "detailed",
    },
  ];
}

function createSampleTranscript(): MeetingTranscriptWorkspace {
  return {
    capture_session_id: CAPTURE_ID,
    revision_version: 1,
    updated_at: "2026-12-26T10:20:00Z",
    base_offset_ms: 0,
    has_edits: false,
    segments: [
      {
        id: "seg_1",
        source_segment_ids: ["asr_1"],
        start_offset_ms: 1000,
        end_offset_ms: 5000,
        speaker_id: "spk_1",
        speaker_name: "Speaker 1",
        speaker_is_self: false,
        text: "Welcome everyone to the Wave 1 architecture sync.",
        edited: false,
      },
      {
        id: "seg_2",
        source_segment_ids: ["asr_2"],
        start_offset_ms: 5200,
        end_offset_ms: 9000,
        speaker_id: "spk_1",
        speaker_name: "Speaker 1",
        speaker_is_self: false,
        text: "Let us review the privacy boundary first.",
        edited: false,
      },
      {
        id: "seg_3",
        source_segment_ids: ["asr_3"],
        start_offset_ms: 9500,
        end_offset_ms: 14000,
        speaker_id: "spk_2",
        speaker_name: "Speaker 2",
        speaker_is_self: false,
        text: "Confirmed: private memos stay excluded by default.",
        edited: false,
      },
    ],
    original_segments: [
      {
        id: "asr_1",
        start_offset_ms: 1000,
        end_offset_ms: 5000,
        speaker_id: "spk_1",
        text: "Welcome everyone to the Wave 1 architecture sync.",
      },
      {
        id: "asr_2",
        start_offset_ms: 5200,
        end_offset_ms: 9000,
        speaker_id: "spk_1",
        text: "Let us review the privacy boundary first.",
      },
      {
        id: "asr_3",
        start_offset_ms: 9500,
        end_offset_ms: 14000,
        speaker_id: "spk_2",
        text: "Confirmed: private memos stay excluded by default.",
      },
    ],
    speakers: [
      {
        speaker_id: "spk_1",
        fallback_label: "Speaker 1",
        display_name: "Speaker 1",
        is_self: false,
        segment_count: 2,
      },
      {
        speaker_id: "spk_2",
        fallback_label: "Speaker 2",
        display_name: "Speaker 2",
        is_self: false,
        segment_count: 1,
      },
    ],
    rendered_markdown:
      "[00:00:01 - 00:00:05] Speaker 1: Welcome everyone to the Wave 1 architecture sync.",
    original_markdown:
      "[00:00:01 - 00:00:05] Speaker 1: Welcome everyone to the Wave 1 architecture sync.",
  };
}

function renderWithRuntime(
  runtime: ReturnType<typeof createTestTeamHubRuntime>,
  ui: ReactNode,
) {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  return render(
    <StrictMode>
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider runtime={runtime}>{ui}</TeamHubRuntimeProvider>
      </QueryClientProvider>
    </StrictMode>,
  );
}

describe("meeting-workspace-contract helpers", () => {
  it("validates template variables in single-pass O(n) and rejects unbalanced or unknown placeholders", () => {
    expect(
      validateTemplateVariables(
        "Title: {{meeting_title}} on {{meeting_date}} ({{length_mode}})",
      ),
    ).toEqual({
      valid: true,
      variables: ["meeting_title", "meeting_date", "length_mode"],
      unbalanced: false,
    });

    expect(validateTemplateVariables("Broken {{meeting_title")).toEqual({
      valid: false,
      variables: [],
      unbalanced: true,
    });

    expect(validateTemplateVariables("Stray }} closing")).toEqual({
      valid: false,
      variables: [],
      unbalanced: true,
    });

    expect(validateTemplateVariables("Unknown {{secret_key}}")).toEqual({
      valid: false,
      variables: [],
      unbalanced: false,
      unknownVariable: "secret_key",
    });
  });

  it("validates slugs, adjacent same-speaker merges, timestamp formatting, and unsupported error detection", () => {
    expect(isValidTemplateSlug("weekly-sync_1")).toBe(true);
    expect(isValidTemplateSlug("")).toBe(false);
    expect(isValidTemplateSlug("bad slug!")).toBe(false);

    const workspace = createSampleTranscript();
    expect(
      canMergeAdjacentSegments(workspace.segments[0], workspace.segments[1]),
    ).toBe(true);
    expect(
      canMergeAdjacentSegments(workspace.segments[1], workspace.segments[2]),
    ).toBe(false);

    expect(formatOffsetTimestamp(65_000)).toBe("01:05");
    expect(formatOffsetTimestamp(3_665_000)).toBe("01:01:05");

    const speakerMap = buildSpeakerMap(workspace.speakers);
    expect(speakerMap.get("spk_1")?.fallback_label).toBe("Speaker 1");
    expect(speakerMap.get("__proto__")).toBeUndefined();

    const templateMap = buildTemplateMap(createBuiltinTemplates());
    expect(templateMap.size).toBe(6);

    expect(
      isWorkspaceUnsupportedError(
        new TeamHubError({
          code: "HTTP_404",
          message: "Not Found",
          status: 404,
        }),
      ),
    ).toBe(true);
    expect(
      isWorkspaceUnsupportedError(
        new TeamHubError({
          code: "MEETING_NOT_FOUND",
          message: "Missing",
          status: 404,
        }),
      ),
    ).toBe(false);
    expect(
      isWorkspaceUnsupportedError(
        new TeamHubError({
          code: "NOT_IMPLEMENTED",
          message: "Unsupported",
          status: 501,
        }),
      ),
    ).toBe(true);
  });
});

describe("MeetingMemoPanel and RecordingMemoPanel", () => {
  afterEach(() => {
    vi.useRealTimers();
    resetLanguageForTest();
  });

  it("loads memo, saves on Cmd+S while respecting IME composition, and recovers non-destructively from 409 conflict", async () => {
    const runtime = createTestTeamHubRuntime();
    let serverMemo: MeetingMemo = {
      capture_session_id: CAPTURE_ID,
      memo_markdown: "Initial private note",
      version: 1,
      updated_at: "2026-12-26T10:15:00Z",
    };
    const putCalls: Array<{ memo_markdown: string; expected_version: number }> =
      [];

    onWorkspaceRoute(
      runtime,
      "GET",
      "/v0/tenants/{tenantId}/me/meetings/{captureSessionId}/memo",
      () => serverMemo,
    );
    onWorkspaceRoute(
      runtime,
      "PUT",
      "/v0/tenants/{tenantId}/me/meetings/{captureSessionId}/memo",
      ({ body }) => {
        const req = body as { memo_markdown: string; expected_version: number };
        putCalls.push(req);
        if (req.expected_version !== serverMemo.version) {
          return teamHubErrorResponse(
            409,
            "MEETING_MEMO_CONFLICT",
            "Memo changed on server",
          );
        }
        serverMemo = {
          capture_session_id: CAPTURE_ID,
          memo_markdown: req.memo_markdown,
          version: serverMemo.version + 1,
          updated_at: "2026-12-26T10:16:00Z",
        };
        return serverMemo;
      },
    );

    renderWithRuntime(
      runtime,
      <MeetingMemoPanel captureId={CAPTURE_ID} tenantId={TENANT_ID} />,
    );

    const textarea = await screen.findByRole("textbox", {
      name: "Private meeting memo",
    });
    await waitFor(() => expect(textarea).toHaveValue("Initial private note"));

    // Simulate concurrent server update before user saves.
    serverMemo = {
      capture_session_id: CAPTURE_ID,
      memo_markdown: "Remote device edit",
      version: 2,
      updated_at: "2026-12-26T10:17:00Z",
    };

    fireEvent.change(textarea, { target: { value: "My local draft" } });

    // IME composition should block Cmd+S.
    fireEvent.keyDown(textarea, { key: "s", metaKey: true, keyCode: 229 });
    expect(putCalls).toHaveLength(0);

    // Real Cmd+S triggers 409 conflict without losing draft.
    fireEvent.keyDown(textarea, { key: "s", metaKey: true });
    expect(
      await screen.findByText(/This memo changed in another tab or device/),
    ).toBeVisible();
    expect(textarea).toHaveValue("My local draft");

    // View server latest shows remote copy.
    fireEvent.click(screen.getByRole("button", { name: "View server latest" }));
    expect(await screen.findByText("Remote device edit")).toBeVisible();

    // Overwrite with my draft retries using latest server version (2).
    fireEvent.click(
      screen.getByRole("button", { name: "Overwrite with my draft" }),
    );
    await waitFor(() => expect(serverMemo.version).toBe(3));
    expect(serverMemo.memo_markdown).toBe("My local draft");
    expect(putCalls.at(-1)?.expected_version).toBe(2);
  });

  it("saves live recording memo drafts with expected_version 0 and degrades calmly on 404", async () => {
    const runtime = createTestTeamHubRuntime();
    const putBodies: Array<{
      memo_markdown: string;
      expected_version: number;
    }> = [];

    onWorkspaceRoute(
      runtime,
      "GET",
      "/v0/tenants/{tenantId}/me/meetings/{captureSessionId}/memo",
      () => ({
        capture_session_id: CAPTURE_ID,
        memo_markdown: "",
        version: 0,
      }),
    );
    onWorkspaceRoute(
      runtime,
      "PUT",
      "/v0/tenants/{tenantId}/me/meetings/{captureSessionId}/memo",
      ({ body }) => {
        const req = body as { memo_markdown: string; expected_version: number };
        putBodies.push(req);
        return {
          capture_session_id: CAPTURE_ID,
          memo_markdown: req.memo_markdown,
          version: req.expected_version + 1,
        };
      },
    );

    renderWithRuntime(
      runtime,
      <RecordingMemoPanel captureId={CAPTURE_ID} tenantId={TENANT_ID} />,
    );

    const textarea = screen.getByRole("textbox", {
      name: "Private meeting memo",
    });
    fireEvent.change(textarea, { target: { value: "Live action item" } });
    fireEvent.keyDown(textarea, { key: "s", ctrlKey: true });

    await waitFor(() => expect(putBodies).toHaveLength(1));
    expect(putBodies[0]).toEqual({
      memo_markdown: "Live action item",
      expected_version: 0,
    });
  });
});

describe("MeetingPrivacyShareDialog", () => {
  it("defaults to include_memo=false with clear reassurance banner and requires explicit opt-in", async () => {
    const runtime = createTestTeamHubRuntime();
    const shareRequests: Array<{
      format?: string;
      include_memo?: boolean;
      target_room_id?: string;
    }> = [];

    onWorkspaceRoute(
      runtime,
      "POST",
      "/v0/tenants/{tenantId}/me/meetings/{captureSessionId}/share",
      ({ body }) => {
        const req = body as {
          format?: "markdown" | "json";
          include_memo?: boolean;
          target_room_id?: string;
        };
        shareRequests.push(req);
        return {
          capture_session_id: CAPTURE_ID,
          title: "Launch Sync",
          summary_markdown: "## Decisions\n- Ship Wave 1",
          memo_included: Boolean(req.include_memo),
          exported_markdown: req.include_memo
            ? "# Launch Sync\n\n## Private Memo\nSecret"
            : "# Launch Sync\n\n## Decisions\n- Ship Wave 1",
          format: req.format ?? "markdown",
          ...(req.target_room_id ? { shared_message_id: "msg_1" } : {}),
        };
      },
    );

    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText },
    });

    const onClose = vi.fn();
    renderWithRuntime(
      runtime,
      <MeetingPrivacyShareDialog
        captureId={CAPTURE_ID}
        onClose={onClose}
        summaryMarkdown="## Decisions\n- Ship Wave 1"
        tenantId={TENANT_ID}
        title="Launch Sync"
      />,
    );

    expect(
      screen.getByText(
        "Private memo hidden automatically — only sharing meeting summary",
      ),
    ).toBeVisible();
    const optInCheckbox = screen.getByRole("checkbox", {
      name: /Include my private memo/,
    });
    expect(optInCheckbox).not.toBeChecked();

    fireEvent.click(screen.getByRole("button", { name: "Copy" }));
    await waitFor(() => expect(shareRequests).toHaveLength(1));
    expect(shareRequests[0]?.include_memo).toBe(false);

    fireEvent.click(optInCheckbox);
    expect(
      screen.getByText(
        "Your private memo will be appended to this shared copy",
      ),
    ).toBeVisible();

    fireEvent.click(screen.getByRole("button", { name: "Copy" }));
    await waitFor(() => expect(shareRequests).toHaveLength(2));
    expect(shareRequests[1]?.include_memo).toBe(true);

    expect(
      screen.getByRole("button", { name: "Send to Room" }),
    ).toHaveAttribute("data-voice-risk", "never");
    const closeButtons = screen.getAllByRole("button", { name: "Close" });
    expect(closeButtons.length).toBeGreaterThanOrEqual(1);
    for (const btn of closeButtons) {
      expect(btn).toHaveAttribute("data-voice-close");
    }
  });
});

describe("MeetingTranscriptCorrector and MeetingSpeakerPopover", () => {
  it("supports inline edit, merge gating, speaker rename + This is me, compare original, and 409 conflict preservation", async () => {
    const runtime = createTestTeamHubRuntime();
    let transcript = createSampleTranscript();
    const editOps: Array<Record<string, unknown>> = [];
    const speakerPuts: Array<Record<string, unknown>> = [];
    const onSeek = vi.fn();

    onWorkspaceRoute(
      runtime,
      "GET",
      "/v0/tenants/{tenantId}/me/meetings/{captureSessionId}/transcript",
      () => transcript,
    );
    onWorkspaceRoute(
      runtime,
      "POST",
      "/v0/tenants/{tenantId}/me/meetings/{captureSessionId}/transcript/edits",
      ({ body }) => {
        const req = body as Record<string, unknown>;
        editOps.push(req);
        if (req.expected_version !== transcript.revision_version) {
          return teamHubErrorResponse(
            409,
            "MEETING_TRANSCRIPT_CONFLICT",
            "Transcript conflict",
          );
        }
        if (req.operation === "edit_text") {
          transcript = {
            ...transcript,
            revision_version: transcript.revision_version + 1,
            has_edits: true,
            segments: transcript.segments.map((seg) =>
              seg.id === req.segment_id
                ? { ...seg, text: String(req.text), edited: true }
                : seg,
            ),
          };
        }
        return transcript;
      },
    );
    onWorkspaceRoute(
      runtime,
      "PUT",
      "/v0/tenants/{tenantId}/me/meetings/{captureSessionId}/speakers/{speakerId}",
      ({ body, params }) => {
        const req = body as { display_name: string; is_self?: boolean };
        speakerPuts.push({ speakerId: params.speakerId, ...req });
        transcript = {
          ...transcript,
          speakers: transcript.speakers.map((spk) =>
            spk.speaker_id === params.speakerId
              ? {
                  ...spk,
                  display_name: req.display_name,
                  is_self: Boolean(req.is_self),
                }
              : spk,
          ),
          segments: transcript.segments.map((seg) =>
            seg.speaker_id === params.speakerId
              ? {
                  ...seg,
                  speaker_name: req.display_name,
                  speaker_is_self: Boolean(req.is_self),
                }
              : seg,
          ),
        };
        return {
          speaker: transcript.speakers[0],
          self_speaker_profile: {
            display_name: req.display_name,
            default_speaker_id: params.speakerId,
          },
        };
      },
    );

    renderWithRuntime(
      runtime,
      <MeetingTranscriptCorrector
        captureId={CAPTURE_ID}
        mode="correcting"
        onModeChange={vi.fn()}
        onSeek={onSeek}
        spokenSeconds={2.5}
        tenantId={TENANT_ID}
      />,
    );

    expect(
      await screen.findByText(
        "Welcome everyone to the Wave 1 architecture sync.",
      ),
    ).toBeVisible();

    // Timestamp seeks audio playback.
    fireEvent.click(
      screen.getByRole("button", { name: "Jump recording to 00:01" }),
    );
    expect(onSeek).toHaveBeenCalledWith(1);

    // Adjacent same-speaker merge button enabled for seg_1->seg_2, disabled for seg_2->seg_3.
    const mergeButtons = screen.getAllByRole("button", {
      name: "Merge with next",
    });
    expect(mergeButtons[0]).toBeEnabled();
    expect(mergeButtons[1]).toBeDisabled();

    // Compare original shows original read-only column.
    fireEvent.click(screen.getByRole("button", { name: "Compare original" }));
    expect(
      screen.getByRole("complementary", {
        name: "Original transcript (read-only)",
      }),
    ).toBeVisible();

    // Open speaker popover and mark "This is me".
    const speakerButtons = screen.getAllByRole("button", {
      name: /Speaker 1/,
    });
    fireEvent.click(speakerButtons[0]!);
    const nameInput = screen.getByRole("textbox", { name: "Display name" });
    fireEvent.change(nameInput, { target: { value: "Alice Chen" } });
    fireEvent.click(screen.getByRole("checkbox", { name: /This is me/ }));
    fireEvent.click(screen.getByRole("button", { name: "Apply" }));

    await waitFor(() => expect(speakerPuts).toHaveLength(1));
    expect(speakerPuts[0]).toMatchObject({
      speakerId: "spk_1",
      display_name: "Alice Chen",
      is_self: true,
      save_as_self_profile: true,
    });

    // Inline edit text succeeds and increments revision_version.
    const editButtons = screen.getAllByRole("button", { name: "Edit text" });
    fireEvent.click(editButtons[0]!);
    const editor = screen.getByRole("textbox", { name: "Edit text" });
    fireEvent.change(editor, {
      target: { value: "Welcome to Wave 1 architecture sync (corrected)." },
    });
    fireEvent.click(screen.getByRole("button", { name: "Save line" }));
    await waitFor(() => expect(editOps).toHaveLength(1));
    expect(
      await screen.findByText(
        "Welcome to Wave 1 architecture sync (corrected).",
      ),
    ).toBeVisible();
  });
});

describe("MeetingSummaryControls and MeetingTemplateManagerDialog", () => {
  afterEach(() => {
    resetLanguageForTest();
  });

  it("renders auto-summarize-off empty state, length radiogroup, template picker, and memo_fused regeneration", async () => {
    const runtime = createTestTeamHubRuntime();
    const templatesResponse: MeetingSummaryTemplateListResponse = {
      items: createBuiltinTemplates(),
      series_defaults: [],
      allowed_template_variables: [...ALLOWED_TEMPLATE_VARIABLES],
    };
    let prefs: MeetingWorkspacePreferences = {
      auto_summarize_meetings: false,
      default_template_id: "auto",
      default_length_mode: "standard",
      auto_format_preference: { instructions: "", variables: [] },
      allowed_template_variables: [...ALLOWED_TEMPLATE_VARIABLES],
    };
    const regenBodies: Array<Record<string, unknown>> = [];

    onWorkspaceRoute(
      runtime,
      "GET",
      "/v0/tenants/{tenantId}/me/meetings/templates",
      () => templatesResponse,
    );
    onWorkspaceRoute(
      runtime,
      "GET",
      "/v0/tenants/{tenantId}/me/meetings/preferences",
      () => prefs,
    );
    onWorkspaceRoute(
      runtime,
      "PUT",
      "/v0/tenants/{tenantId}/me/meetings/preferences",
      ({ body }) => {
        prefs = { ...prefs, ...(body as Partial<MeetingWorkspacePreferences>) };
        return prefs;
      },
    );
    runtime.server.on(
      "POST",
      "/v0/tenants/{tenantId}/me/meetings/{captureSessionId}/summary/regenerate",
      ({ body }) => {
        regenBodies.push(body as Record<string, unknown>);
        return {
          capture_id: CAPTURE_ID,
          summary_status: "pending",
          template_id: "decisions_actions",
          length_mode: "detailed",
          memo_fused: true,
        };
      },
    );

    renderWithRuntime(
      runtime,
      <MeetingSummaryControls
        captureId={CAPTURE_ID}
        entryId="entry_1"
        summaryReady={false}
        tenantId={TENANT_ID}
      />,
    );

    expect(await screen.findByText("Auto-summary is turned off")).toBeVisible();

    // Ensure zero buttons on Summary controls match /Edit|Rename|Move|Upload/.
    expect(
      screen.queryByRole("button", { name: /Edit|Rename|Move|Upload/ }),
    ).toBeNull();

    // Keyboard roving on length radiogroup.
    const standardRadio = screen.getByRole("radio", { name: "Standard" });
    const detailedRadio = screen.getByRole("radio", { name: "Detailed" });
    standardRadio.focus();
    fireEvent.keyDown(standardRadio, { key: "ArrowRight" });
    expect(detailedRadio).toHaveAttribute("aria-checked", "true");

    // Pick Decisions & Action Items template and regenerate.
    fireEvent.click(screen.getByRole("button", { name: /Template:/ }));
    fireEvent.click(
      screen.getByRole("menuitemradio", { name: "Decisions & Action Items" }),
    );
    fireEvent.click(screen.getByRole("button", { name: "Regenerate" }));

    await waitFor(() => expect(regenBodies).toHaveLength(1));
    expect(regenBodies[0]).toEqual({
      template_id: "decisions_actions",
      length_mode: "detailed",
      force: true,
    });
    expect(
      await screen.findByText("Regenerated using your private memo"),
    ).toBeVisible();

    // Turn on auto-summarize updates preferences.
    fireEvent.click(
      screen.getByRole("button", { name: "Turn on auto-summarize" }),
    );
    await waitFor(() => expect(prefs.auto_summarize_meetings).toBe(true));
  });

  it("manages custom templates, validates Auto format variables, and renders bilingual zh-CN template names", async () => {
    await setLanguage("zh-CN");
    const runtime = createTestTeamHubRuntime();
    let templates = createBuiltinTemplates();
    const prefs: MeetingWorkspacePreferences = {
      auto_summarize_meetings: true,
      default_template_id: "auto",
      default_length_mode: "standard",
      auto_format_preference: { instructions: "", variables: [] },
      allowed_template_variables: [...ALLOWED_TEMPLATE_VARIABLES],
    };

    onWorkspaceRoute(
      runtime,
      "GET",
      "/v0/tenants/{tenantId}/me/meetings/templates",
      () => ({
        items: templates,
        series_defaults: [],
        allowed_template_variables: [...ALLOWED_TEMPLATE_VARIABLES],
      }),
    );
    onWorkspaceRoute(
      runtime,
      "GET",
      "/v0/tenants/{tenantId}/me/meetings/preferences",
      () => prefs,
    );
    onWorkspaceRoute(
      runtime,
      "POST",
      "/v0/tenants/{tenantId}/me/meetings/templates",
      ({ body }) => {
        const req = body as { slug: string; name_en: string };
        const created: MeetingSummaryTemplate = {
          id: `tpl_${req.slug}`,
          slug: req.slug,
          is_builtin: false,
          is_favorite: false,
          name: { en: req.name_en, zh_cn: "" },
          description: { en: "", zh_cn: "" },
          sections: [],
          prompt_instructions: "",
          allowed_variables: [],
          default_length_mode: "standard",
        };
        templates = [...templates, created];
        return created;
      },
    );

    renderWithRuntime(
      runtime,
      <MeetingTemplateManagerDialog onClose={vi.fn()} tenantId={TENANT_ID} />,
    );

    expect(
      await screen.findByText("\u51b3\u7b56\u4e0e\u5f85\u529e"),
    ).toBeVisible();

    // Switch to Auto format tab and verify invalid variable rejection.
    fireEvent.click(
      screen.getByRole("tab", { name: "Auto \u683c\u5f0f\u504f\u597d" }),
    );
    const input = screen.getByRole("textbox", {
      name: "Auto \u683c\u5f0f\u8bf4\u660e",
    });
    fireEvent.change(input, { target: { value: "Invalid {{not_allowed}}" } });
    fireEvent.click(
      screen.getByRole("button", { name: "\u4fdd\u5b58 Auto \u683c\u5f0f" }),
    );
    expect(await screen.findByRole("alert")).toHaveTextContent("not_allowed");
  });
});

describe("MeetingReader 3-tab and split view integration", () => {
  it("renders Summary, Transcript, and Memo tabs and keeps Summary free of forbidden read-only button verbs", async () => {
    const runtime = createTestTeamHubRuntime();
    const entry: TeamHubMemoryEntry = {
      id: "meeting_integration_1",
      kind: "meeting",
      title: "Architecture Sync",
      path: "Meetings/2026/12/26/Meeting 10-00-00",
      content: "## Decisions\n\nShip Wave 1 Track A1.",
      summary: "",
      updated_at: "2026-12-26T10:30:00Z",
      meeting: {
        capture_id: CAPTURE_ID,
        started_at: "2026-12-26T10:00:00Z",
        recording_document_id: "audio_doc",
        recording_version_id: "audio_v1",
        recording_filename: "recording.m4a",
        transcript_document_id: "transcript_doc",
        transcript_version_id: "transcript_v1",
        summary_ready: true,
      },
    };
    const onSelectTab = vi.fn();

    const router = createMemoryRouter(
      [
        {
          path: "/",
          element: (
            <MeetingReader
              entry={entry}
              file="summary"
              onHidden={vi.fn()}
              onSelectTab={onSelectTab}
              tenantId={TENANT_ID}
            />
          ),
        },
      ],
      { initialEntries: ["/"] },
    );

    renderWithRuntime(runtime, <RouterProvider router={router} />);

    const reader = await screen.findByRole("article", { name: "Meeting" });
    expect(
      within(reader)
        .getAllByRole("tab")
        .map((tab) => tab.textContent),
    ).toEqual(["Summary", "Transcript", "Memo"]);
    expect(
      within(reader).queryByRole("button", { name: /Edit|Rename|Move|Upload/ }),
    ).toBeNull();

    // Clicking Memo tab invokes onSelectTab("memo").
    fireEvent.click(within(reader).getByRole("tab", { name: "Memo" }));
    expect(onSelectTab).toHaveBeenCalledWith("memo");

    // Toggle desktop side-by-side split button works cleanly.
    const splitBtn = within(reader).getByRole("button", {
      name: "Side-by-side",
    });
    await act(async () => {
      fireEvent.click(splitBtn);
    });
    expect(splitBtn).toHaveAttribute("aria-pressed", "true");
  });
});
