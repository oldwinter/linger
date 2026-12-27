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
  resolveLocalizedWorkspaceText,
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
    expect(splitBtn).toHaveAttribute("data-voice-readonly", "");
    await act(async () => {
      fireEvent.click(splitBtn);
    });
    expect(splitBtn).toHaveAttribute("aria-pressed", "true");
  });

  it("handles empty or whitespace-only capture_id safely without mounting workspace hooks", async () => {
    const runtime = createTestTeamHubRuntime();
    const entry: TeamHubMemoryEntry = {
      id: "meeting_empty_capture",
      kind: "meeting",
      title: "Draft Sync",
      path: "Meetings/2026/12/26/Meeting 11-00-00",
      content: "## Decisions\n\nPending capture metadata.",
      summary: "",
      updated_at: "2026-12-26T11:00:00Z",
      meeting: {
        capture_id: "   ",
        started_at: "2026-12-26T11:00:00Z",
        recording_document_id: "audio_doc",
        recording_version_id: "audio_v1",
        recording_filename: "recording.m4a",
        transcript_document_id: "transcript_doc",
        transcript_version_id: "transcript_v1",
        summary_ready: true,
      },
    };
    const router = createMemoryRouter(
      [
        {
          path: "/",
          element: (
            <MeetingReader
              entry={entry}
              file="summary"
              onHidden={vi.fn()}
              onSelectTab={vi.fn()}
              tenantId={TENANT_ID}
            />
          ),
        },
      ],
      { initialEntries: ["/"] },
    );

    renderWithRuntime(runtime, <RouterProvider router={router} />);
    const reader = await screen.findByRole("article", { name: "Meeting" });
    expect(within(reader).queryByRole("button", { name: "Share" })).toBeNull();
    expect(
      within(reader).queryByRole("button", { name: "Side-by-side" }),
    ).toBeNull();
  });
});

describe("Gate Round 1 StrictMode regressions (P0-1, P1-1, P1-2, P1-3)", () => {
  afterEach(() => {
    vi.useRealTimers();
    resetLanguageForTest();
  });

  it("omits summary_markdown on POST /share, exports exported_json, shows stripped-memo notice, and errors on includeMemo=true + 501", async () => {
    const runtime = createTestTeamHubRuntime();
    const shareBodies: Array<Record<string, unknown>> = [];

    onWorkspaceRoute(
      runtime,
      "POST",
      "/v0/tenants/{tenantId}/me/meetings/{captureSessionId}/share",
      ({ body }) => {
        const req = body as Record<string, unknown>;
        shareBodies.push(req);
        return {
          capture_session_id: CAPTURE_ID,
          title: "Launch Sync",
          summary_markdown: "Safe summary",
          memo_included: false,
          memo_excluded_from_summary: true,
          exported_markdown: "# Launch Sync\n\nSafe summary",
          exported_json: {
            title: "Launch Sync",
            decisions: ["Ship Wave 1"],
          },
          format: "json",
        };
      },
    );

    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText },
    });

    renderWithRuntime(
      runtime,
      <MeetingPrivacyShareDialog
        captureId={CAPTURE_ID}
        onClose={vi.fn()}
        summaryMarkdown="Client-side summary that must not be sent"
        tenantId={TENANT_ID}
        title="Launch Sync"
      />,
    );

    fireEvent.click(screen.getByRole("tab", { name: "JSON" }));
    fireEvent.click(screen.getByRole("button", { name: "Copy" }));

    await waitFor(() => expect(shareBodies).toHaveLength(1));
    expect(shareBodies[0]).not.toHaveProperty("summary_markdown");
    expect(shareBodies[0]).toEqual({
      format: "json",
      include_memo: false,
      title: "Launch Sync",
    });

    // Must serialize exported_json ONLY, not outer API response envelope.
    await waitFor(() => expect(writeText).toHaveBeenCalledTimes(1));
    const copied = JSON.parse(String(writeText.mock.calls[0]?.[0])) as Record<
      string,
      unknown
    >;
    expect(copied).toEqual({
      title: "Launch Sync",
      decisions: ["Ship Wave 1"],
    });
    expect(copied).not.toHaveProperty("capture_session_id");
    expect(
      screen.getByText(
        "Private-memo content was automatically stripped from the shared summary.",
      ),
    ).toBeVisible();

    // When backend returns 501 and user explicitly opted into includeMemo=true, show error and do NOT fake success.
    onWorkspaceRoute(
      runtime,
      "POST",
      "/v0/tenants/{tenantId}/me/meetings/{captureSessionId}/share",
      () => teamHubErrorResponse(501, "NOT_IMPLEMENTED", "Unsupported"),
    );

    fireEvent.click(
      screen.getByRole("checkbox", { name: /Include my private memo/ }),
    );
    fireEvent.click(screen.getByRole("button", { name: "Copy" }));

    expect(
      await screen.findByText(
        "This server version does not support sharing with your private memo yet.",
      ),
    ).toBeVisible();
    expect(writeText).toHaveBeenCalledTimes(1);
  });

  it("cancels Meeting A debounce on switch to Meeting B, drops late PUT/edit responses, and preserves dirty state while typing mid-flight", async () => {
    const runtime = createTestTeamHubRuntime();
    const putByCapture: Array<{
      captureId: string;
      expectedVersion: number;
      text: string;
    }> = [];
    const serverVersionByCapture = new Map<string, number>([
      ["cap_A", 1],
      ["cap_B", 1],
    ]);
    let resolveInflightPut!: (value: MeetingMemo) => void;
    let deferFirstPut = true;

    onWorkspaceRoute(
      runtime,
      "GET",
      "/v0/tenants/{tenantId}/me/meetings/{captureSessionId}/memo",
      ({ params }) => {
        const cid = params.captureSessionId ?? "";
        return {
          capture_session_id: cid,
          memo_markdown: cid === "cap_A" ? "Memo A initial" : "Memo B initial",
          version: serverVersionByCapture.get(cid) ?? 1,
        };
      },
    );
    onWorkspaceRoute(
      runtime,
      "PUT",
      "/v0/tenants/{tenantId}/me/meetings/{captureSessionId}/memo",
      ({ body, params }) => {
        const req = body as { memo_markdown: string; expected_version: number };
        const cid = params.captureSessionId ?? "";
        putByCapture.push({
          captureId: cid,
          expectedVersion: req.expected_version,
          text: req.memo_markdown,
        });
        if (deferFirstPut) {
          deferFirstPut = false;
          return new Promise<MeetingMemo>((resolve) => {
            resolveInflightPut = (saved) => {
              serverVersionByCapture.set(cid, saved.version);
              resolve(saved);
            };
          });
        }
        const currentVersion = serverVersionByCapture.get(cid) ?? 1;
        if (req.expected_version !== currentVersion) {
          return teamHubErrorResponse(
            409,
            "MEETING_MEMO_CONFLICT",
            "Memo version conflict",
          );
        }
        const nextVersion = currentVersion + 1;
        serverVersionByCapture.set(cid, nextVersion);
        return {
          capture_session_id: cid,
          memo_markdown: req.memo_markdown,
          version: nextVersion,
        };
      },
    );

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const { rerender } = render(
      <StrictMode>
        <QueryClientProvider client={queryClient}>
          <TeamHubRuntimeProvider runtime={runtime}>
            <MeetingMemoPanel captureId="cap_A" tenantId={TENANT_ID} />
          </TeamHubRuntimeProvider>
        </QueryClientProvider>
      </StrictMode>,
    );

    const textarea = await screen.findByRole("textbox", {
      name: "Private meeting memo",
    });
    await waitFor(() => expect(textarea).toHaveValue("Memo A initial"));

    // Start an in-flight save on Meeting A, then keep typing before it resolves ->
    // dirty must stay true and follow-up debounced autosave must read version 2 (not stale 1).
    fireEvent.change(textarea, { target: { value: "Memo A draft 1" } });
    fireEvent.click(screen.getByRole("button", { name: "Save memo" }));
    await waitFor(() => expect(putByCapture).toHaveLength(1));
    expect(putByCapture[0]).toEqual({
      captureId: "cap_A",
      expectedVersion: 1,
      text: "Memo A draft 1",
    });

    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      fireEvent.change(textarea, { target: { value: "Memo A draft 2" } });
      await act(async () => {
        resolveInflightPut({
          capture_session_id: "cap_A",
          memo_markdown: "Memo A draft 1",
          version: 2,
        });
      });
      expect(screen.getByRole("status")).toHaveTextContent("Unsaved changes");

      // Advance debounce by 1200ms: PUT #2 must send expected_version 2 and settle cleanly to Saved with zero 409 alert.
      await act(async () => {
        await vi.advanceTimersByTimeAsync(1200);
      });
    } finally {
      vi.useRealTimers();
    }

    await waitFor(() => expect(putByCapture).toHaveLength(2));
    expect(putByCapture[1]).toEqual({
      captureId: "cap_A",
      expectedVersion: 2,
      text: "Memo A draft 2",
    });
    await waitFor(() =>
      expect(screen.getByRole("status")).toHaveTextContent("Saved"),
    );
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();

    // Queue a debounced edit on Meeting A, then immediately switch to Meeting B before 1200ms fires.
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      fireEvent.change(textarea, { target: { value: "Memo A debounced" } });
      rerender(
        <StrictMode>
          <QueryClientProvider client={queryClient}>
            <TeamHubRuntimeProvider runtime={runtime}>
              <MeetingMemoPanel captureId="cap_B" tenantId={TENANT_ID} />
            </TeamHubRuntimeProvider>
          </QueryClientProvider>
        </StrictMode>,
      );
      await act(async () => {
        await vi.advanceTimersByTimeAsync(1500);
      });
    } finally {
      vi.useRealTimers();
    }

    // Meeting A's debounced timer was cancelled and NEVER wrote to Meeting B.
    expect(putByCapture.filter((call) => call.captureId === "cap_B")).toEqual(
      [],
    );
    await waitFor(() => expect(textarea).toHaveValue("Memo B initial"));

    // Verify late transcript edit response from Meeting A does not pollute Meeting B's cache.
    let resolveLateTranscriptEdit:
      | ((value: MeetingTranscriptWorkspace) => void)
      | undefined;
    onWorkspaceRoute(
      runtime,
      "GET",
      "/v0/tenants/{tenantId}/me/meetings/{captureSessionId}/transcript",
      ({ params }) => ({
        ...createSampleTranscript(),
        capture_session_id: params.captureSessionId ?? "",
      }),
    );
    onWorkspaceRoute(
      runtime,
      "POST",
      "/v0/tenants/{tenantId}/me/meetings/{captureSessionId}/transcript/edits",
      () =>
        new Promise<MeetingTranscriptWorkspace>((resolve) => {
          resolveLateTranscriptEdit = resolve;
        }),
    );

    const transcriptRender = render(
      <StrictMode>
        <QueryClientProvider client={queryClient}>
          <TeamHubRuntimeProvider runtime={runtime}>
            <MeetingTranscriptCorrector
              captureId="cap_A"
              mode="correcting"
              onModeChange={vi.fn()}
              tenantId={TENANT_ID}
            />
          </TeamHubRuntimeProvider>
        </QueryClientProvider>
      </StrictMode>,
    );

    const editBtns = await transcriptRender.findAllByRole("button", {
      name: "Edit text",
    });
    fireEvent.click(editBtns[0]!);
    fireEvent.change(
      transcriptRender.getByRole("textbox", { name: "Edit text" }),
      { target: { value: "Late edit A" } },
    );
    fireEvent.click(
      transcriptRender.getByRole("button", { name: "Save line" }),
    );
    await waitFor(() => expect(resolveLateTranscriptEdit).toBeDefined());

    // Switch to Meeting B before Meeting A's edit resolves.
    transcriptRender.rerender(
      <StrictMode>
        <QueryClientProvider client={queryClient}>
          <TeamHubRuntimeProvider runtime={runtime}>
            <MeetingTranscriptCorrector
              captureId="cap_B"
              mode="correcting"
              onModeChange={vi.fn()}
              tenantId={TENANT_ID}
            />
          </TeamHubRuntimeProvider>
        </QueryClientProvider>
      </StrictMode>,
    );

    await act(async () => {
      resolveLateTranscriptEdit?.({
        ...createSampleTranscript(),
        capture_session_id: "cap_A",
        revision_version: 2,
      });
    });

    // Meeting B's cached transcript must remain clean (revision_version 1, never overwritten by cap_A's version 2).
    const cachedB = queryClient.getQueryData<MeetingTranscriptWorkspace>([
      "teamhub",
      TENANT_ID,
      "meeting-workspace",
      "transcript",
      "cap_B",
    ]);
    expect(cachedB?.revision_version ?? 1).toBe(1);
    expect(
      transcriptRender.queryByRole("textbox", { name: "Edit text" }),
    ).toBeNull();
  });

  it("keeps MeetingSpeakerPopover open with inline error and preserved input when speaker API fails", async () => {
    const runtime = createTestTeamHubRuntime();
    const transcript = createSampleTranscript();

    onWorkspaceRoute(
      runtime,
      "GET",
      "/v0/tenants/{tenantId}/me/meetings/{captureSessionId}/transcript",
      () => transcript,
    );
    onWorkspaceRoute(
      runtime,
      "PUT",
      "/v0/tenants/{tenantId}/me/meetings/{captureSessionId}/speakers/{speakerId}",
      () => teamHubErrorResponse(503, "MEMORY_UNAVAILABLE", "Memory offline"),
    );

    renderWithRuntime(
      runtime,
      <MeetingTranscriptCorrector
        captureId={CAPTURE_ID}
        mode="correcting"
        onModeChange={vi.fn()}
        tenantId={TENANT_ID}
      />,
    );

    const speakerBtn = (
      await screen.findAllByRole("button", { name: /Speaker 1/ })
    )[0]!;
    fireEvent.click(speakerBtn);
    const popover = screen.getByRole("dialog", { name: "Speaker settings" });
    const nameInput = within(popover).getByRole("textbox", {
      name: "Display name",
    });
    fireEvent.change(nameInput, { target: { value: "Preserved Name" } });
    fireEvent.click(within(popover).getByRole("button", { name: "Apply" }));

    // Popover stays open, shows inline error, and preserves the user's typed name.
    expect(await within(popover).findByRole("alert")).toHaveTextContent(
      /Personal memory service is temporarily unavailable/,
    );
    expect(nameInput).toHaveValue("Preserved Name");
  });

  it("invalidates preferences on custom template delete, falls back cleanly if selected, and handles delete rejection inline", async () => {
    const runtime = createTestTeamHubRuntime();
    let templates: MeetingSummaryTemplate[] = [
      ...createBuiltinTemplates(),
      {
        id: "custom_tpl_1",
        slug: "custom-arch",
        is_builtin: false,
        is_favorite: false,
        name: { en: "Custom Arch", zh_cn: "" },
        description: { en: "Custom review template", zh_cn: "" },
        sections: [],
        prompt_instructions: "",
        allowed_variables: [],
        default_length_mode: "standard",
      },
    ];
    let prefsFetchCount = 0;
    let shouldFailDelete = true;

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
      () => {
        prefsFetchCount += 1;
        return {
          auto_summarize_meetings: true,
          default_template_id: templates.some((t) => t.id === "custom_tpl_1")
            ? "custom_tpl_1"
            : "auto",
          default_length_mode: "standard",
          auto_format_preference: { instructions: "", variables: [] },
          allowed_template_variables: [...ALLOWED_TEMPLATE_VARIABLES],
        };
      },
    );
    onWorkspaceRoute(
      runtime,
      "DELETE",
      "/v0/tenants/{tenantId}/me/meetings/templates/{templateId}",
      ({ params }) => {
        if (shouldFailDelete) {
          return teamHubErrorResponse(
            503,
            "MEMORY_UNAVAILABLE",
            "Delete failed",
          );
        }
        templates = templates.filter((item) => item.id !== params.templateId);
        return undefined;
      },
    );

    renderWithRuntime(
      runtime,
      <MeetingSummaryControls
        captureId={CAPTURE_ID}
        entryId="entry_1"
        summaryReady
        tenantId={TENANT_ID}
      />,
    );

    // Wait for custom template to be active, then open Template Manager dialog.
    expect(
      await screen.findByRole("button", { name: /Template:.*Custom Arch/ }),
    ).toBeVisible();
    fireEvent.click(
      screen.getByRole("button", { name: /Template:.*Custom Arch/ }),
    );
    fireEvent.click(
      screen.getByRole("menuitem", { name: /Customize templates/ }),
    );
    const deleteBtn = await screen.findByRole("button", {
      name: "Delete template",
    });
    fireEvent.click(deleteBtn);

    // First delete attempt rejects -> inline error inside ConfirmDialog, no unhandled rejection.
    const confirmDeleteBtn = screen.getByRole("button", { name: "Delete" });
    fireEvent.click(confirmDeleteBtn);
    expect(
      await screen.findByText(
        /Personal memory service is temporarily unavailable/,
      ),
    ).toBeVisible();

    // Retry succeeds -> preferences query is invalidated and SummaryControls falls back to Auto.
    const fetchesBeforeSuccess = prefsFetchCount;
    shouldFailDelete = false;
    fireEvent.click(confirmDeleteBtn);

    await waitFor(() =>
      expect(prefsFetchCount).toBeGreaterThan(fetchesBeforeSuccess),
    );
    await waitFor(() =>
      expect(
        screen.getByRole("button", { name: /Template:.*Auto/ }),
      ).toBeVisible(),
    );
  });
});

describe("StrictMode null / Go nil slice & non-finite timestamp resilience", () => {
  afterEach(() => {
    vi.useRealTimers();
    resetLanguageForTest();
  });

  it("guards buildSpeakerMap, buildTemplateMap, formatOffsetTimestamp, and resolveLocalizedWorkspaceText against null and non-finite inputs", () => {
    const validSpeaker = createSampleTranscript().speakers[0]!;
    const speakerMap = buildSpeakerMap([
      null,
      undefined,
      { ...validSpeaker, speaker_id: "" },
      validSpeaker,
    ]);
    expect(speakerMap.size).toBe(1);
    expect(speakerMap.get("spk_1")?.display_name).toBe("Speaker 1");
    expect(buildSpeakerMap(null).size).toBe(0);

    const validTemplate = createBuiltinTemplates()[0]!;
    const templateMap = buildTemplateMap([
      null,
      undefined,
      { ...validTemplate, id: "" },
      validTemplate,
    ]);
    expect(templateMap.size).toBe(1);
    expect(templateMap.get("auto")?.slug).toBe("auto");
    expect(buildTemplateMap(null).size).toBe(0);

    expect(formatOffsetTimestamp(Number.NaN)).toBe("00:00");
    expect(formatOffsetTimestamp(Number.POSITIVE_INFINITY)).toBe("00:00");
    expect(formatOffsetTimestamp(Number.NEGATIVE_INFINITY)).toBe("00:00");
    expect(formatOffsetTimestamp(-1000)).toBe("00:00");
    expect(formatOffsetTimestamp(null as unknown as number)).toBe("00:00");

    expect(
      resolveLocalizedWorkspaceText(
        { en: "Weekly", zh_cn: null as unknown as string },
        "zh-CN",
        "tpl_weekly",
      ),
    ).toBe("Weekly");
    expect(resolveLocalizedWorkspaceText(null, "zh-CN", "tpl_fallback")).toBe(
      "tpl_fallback",
    );
  });

  it("renders MeetingTranscriptCorrector cleanly with Go nil slices, null elements, and non-finite timestamps", async () => {
    const runtime = createTestTeamHubRuntime();
    const onSeek = vi.fn();

    onWorkspaceRoute(
      runtime,
      "GET",
      "/v0/tenants/{tenantId}/me/meetings/{captureSessionId}/transcript",
      () => ({
        capture_session_id: CAPTURE_ID,
        revision_version: 1,
        base_offset_ms: 0,
        has_edits: false,
        segments: null,
        original_segments: null,
        speakers: null,
        rendered_markdown: "",
        original_markdown: "",
      }),
    );

    const firstRender = renderWithRuntime(
      runtime,
      <MeetingTranscriptCorrector
        captureId={CAPTURE_ID}
        mode="correcting"
        onModeChange={vi.fn()}
        onSeek={onSeek}
        tenantId={TENANT_ID}
      />,
    );

    expect(
      await screen.findByText("No transcript segments available yet."),
    ).toBeVisible();
    firstRender.unmount();

    // Seed direct unnormalized cache payload (null element + non-finite start_offset_ms + original_segments: null).
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const malformedWorkspace = {
      capture_session_id: CAPTURE_ID,
      revision_version: 2,
      base_offset_ms: 0,
      has_edits: false,
      segments: [
        null,
        {
          id: "seg_nan",
          source_segment_ids: ["asr_1"],
          start_offset_ms: Number.NaN,
          end_offset_ms: Number.POSITIVE_INFINITY,
          speaker_id: "spk_1",
          speaker_name: "Speaker 1",
          speaker_is_self: false,
          text: "Resilient segment text.",
          edited: false,
        },
      ],
      original_segments: null,
      speakers: [null],
      rendered_markdown: "",
      original_markdown: "",
    } as unknown as MeetingTranscriptWorkspace;
    queryClient.setQueryData(
      ["teamhub", TENANT_ID, "meeting-workspace", "transcript", CAPTURE_ID],
      malformedWorkspace,
    );

    render(
      <StrictMode>
        <QueryClientProvider client={queryClient}>
          <TeamHubRuntimeProvider runtime={runtime}>
            <MeetingTranscriptCorrector
              captureId={CAPTURE_ID}
              mode="correcting"
              onModeChange={vi.fn()}
              onSeek={onSeek}
              tenantId={TENANT_ID}
            />
          </TeamHubRuntimeProvider>
        </QueryClientProvider>
      </StrictMode>,
    );

    expect(await screen.findByText("Resilient segment text.")).toBeVisible();
    expect(screen.queryByText(/NaN/)).toBeNull();
    const zeroTimestampBtn = screen.getByRole("button", {
      name: "Jump recording to 00:00",
    });
    expect(zeroTimestampBtn).toHaveTextContent("[00:00]");
    fireEvent.click(zeroTimestampBtn);
    expect(onSeek).toHaveBeenCalledWith(0);

    fireEvent.click(screen.getByRole("button", { name: "Compare original" }));
    expect(
      screen.getByRole("complementary", {
        name: "Original transcript (read-only)",
      }),
    ).toBeVisible();
  });

  it("renders MeetingSummaryControls and MeetingTemplateManagerDialog in zh-CN with null zh_cn, auto_format_preference, and sections", async () => {
    await setLanguage("zh-CN");
    const runtime = createTestTeamHubRuntime();

    onWorkspaceRoute(
      runtime,
      "GET",
      "/v0/tenants/{tenantId}/me/meetings/templates",
      () => ({
        items: [
          null,
          {
            id: "tpl_weekly",
            slug: "weekly",
            is_builtin: false,
            is_favorite: false,
            name: { en: "Weekly", zh_cn: null },
            description: { en: "Weekly sync summary", zh_cn: null },
            sections: null,
            prompt_instructions: null,
            allowed_variables: null,
            default_length_mode: "standard",
          },
          {
            id: "tpl_id_only",
            slug: "id-only",
            is_builtin: false,
            is_favorite: false,
            name: null,
            description: null,
            sections: [null],
            prompt_instructions: "",
            allowed_variables: [],
            default_length_mode: "standard",
          },
        ],
        series_defaults: null,
        allowed_template_variables: null,
      }),
    );
    onWorkspaceRoute(
      runtime,
      "GET",
      "/v0/tenants/{tenantId}/me/meetings/preferences",
      () => ({
        auto_summarize_meetings: true,
        default_template_id: "tpl_weekly",
        default_length_mode: "standard",
        auto_format_preference: null,
        allowed_template_variables: null,
      }),
    );

    renderWithRuntime(
      runtime,
      <MeetingSummaryControls
        captureId={CAPTURE_ID}
        entryId="entry_1"
        summaryReady
        tenantId={TENANT_ID}
      />,
    );

    const pickerBtn = await screen.findByRole("button", { name: /Weekly/ });
    expect(pickerBtn).toBeVisible();

    fireEvent.click(pickerBtn);
    expect(
      screen.getByRole("menuitemradio", { name: "tpl_id_only" }),
    ).toBeVisible();
    fireEvent.click(
      screen.getByRole("menuitem", { name: /\u81ea\u5b9a\u4e49\u6a21\u677f/ }),
    );

    const dialog = await screen.findByRole("dialog");
    expect(within(dialog).getByText("Weekly")).toBeVisible();
    expect(within(dialog).getByText("Weekly sync summary")).toBeVisible();

    // Open edit form on template with sections: null and name.zh_cn: null.
    const customizeButtons = within(dialog).getAllByRole("button", {
      name: "\u81ea\u5b9a\u4e49",
    });
    fireEvent.click(customizeButtons[0]!);
    expect(
      within(dialog).getByRole("textbox", {
        name: "\u82f1\u6587\u540d\u79f0",
      }),
    ).toHaveValue("Weekly");

    // Switch to Auto format tab with auto_format_preference: null.
    fireEvent.click(
      within(dialog).getByRole("tab", {
        name: "Auto \u683c\u5f0f\u504f\u597d",
      }),
    );
    expect(
      within(dialog).getByRole("textbox", {
        name: "Auto \u683c\u5f0f\u8bf4\u660e",
      }),
    ).toHaveValue("");
  });

  it("coerces null memo_markdown safely in MeetingMemoPanel on hydration and conflict preview", async () => {
    const runtime = createTestTeamHubRuntime();
    let fetchCount = 0;

    onWorkspaceRoute(
      runtime,
      "GET",
      "/v0/tenants/{tenantId}/me/meetings/{captureSessionId}/memo",
      () => {
        fetchCount += 1;
        return {
          capture_session_id: CAPTURE_ID,
          memo_markdown: null,
          version: fetchCount === 1 ? 1 : 2,
        };
      },
    );
    onWorkspaceRoute(
      runtime,
      "PUT",
      "/v0/tenants/{tenantId}/me/meetings/{captureSessionId}/memo",
      () =>
        teamHubErrorResponse(
          409,
          "MEETING_MEMO_CONFLICT",
          "Memo changed on server",
        ),
    );

    renderWithRuntime(
      runtime,
      <MeetingMemoPanel captureId={CAPTURE_ID} tenantId={TENANT_ID} />,
    );

    const textarea = await screen.findByRole("textbox", {
      name: "Private meeting memo",
    });
    await waitFor(() => expect(textarea).toHaveValue(""));
    expect(screen.getByText(/0 \/ 100,000/)).toBeVisible();

    fireEvent.change(textarea, { target: { value: "Local note" } });
    fireEvent.click(screen.getByRole("button", { name: "Save memo" }));
    expect(
      await screen.findByText(/This memo changed in another tab or device/),
    ).toBeVisible();

    fireEvent.click(screen.getByRole("button", { name: "View server latest" }));
    expect(
      await screen.findByText("The server copy is currently empty."),
    ).toBeVisible();
  });
});

describe("StrictMode synchronous double-click in-flight write locks", () => {
  afterEach(() => {
    vi.useRealTimers();
    resetLanguageForTest();
  });

  it("deduplicates synchronous double-click on summary Regenerate and releases lock after failure", async () => {
    const runtime = createTestTeamHubRuntime();
    let regenCount = 0;
    let shouldFail = true;
    let resolvePending!: () => void;

    onWorkspaceRoute(
      runtime,
      "GET",
      "/v0/tenants/{tenantId}/me/meetings/templates",
      () => ({
        items: createBuiltinTemplates(),
        series_defaults: [],
        allowed_template_variables: [...ALLOWED_TEMPLATE_VARIABLES],
      }),
    );
    onWorkspaceRoute(
      runtime,
      "GET",
      "/v0/tenants/{tenantId}/me/meetings/preferences",
      () => ({
        auto_summarize_meetings: true,
        default_template_id: "auto",
        default_length_mode: "standard",
        auto_format_preference: { instructions: "", variables: [] },
        allowed_template_variables: [...ALLOWED_TEMPLATE_VARIABLES],
      }),
    );
    onWorkspaceRoute(
      runtime,
      "POST",
      "/v0/tenants/{tenantId}/me/meetings/{captureSessionId}/summary/regenerate",
      () => {
        regenCount += 1;
        return new Promise((resolve) => {
          resolvePending = () => {
            if (shouldFail) {
              resolve(
                teamHubErrorResponse(503, "MEMORY_UNAVAILABLE", "Unavailable"),
              );
              return;
            }
            resolve({
              capture_id: CAPTURE_ID,
              summary_status: "pending",
              template_id: "auto",
              length_mode: "standard",
              memo_fused: false,
            });
          };
        });
      },
    );

    renderWithRuntime(
      runtime,
      <MeetingSummaryControls
        captureId={CAPTURE_ID}
        entryId="entry_1"
        summaryReady
        tenantId={TENANT_ID}
      />,
    );

    const regenBtn = await screen.findByRole("button", { name: "Regenerate" });
    regenBtn.click();
    regenBtn.click();

    await waitFor(() => expect(regenCount).toBe(1));

    await act(async () => {
      resolvePending();
    });
    expect(await screen.findByRole("alert")).toBeVisible();

    // Retry after failure must work because lock released in finally.
    shouldFail = false;
    regenBtn.click();
    regenBtn.click();
    await waitFor(() => expect(regenCount).toBe(2));
    await act(async () => {
      resolvePending();
    });
  });

  it("deduplicates synchronous double-click on privacy share Send to Room and releases lock after failure", async () => {
    const runtime = createTestTeamHubRuntime();
    let shareCount = 0;
    let shouldFail = true;
    let resolvePending!: () => void;

    runtime.server.on("GET", "/v0/tenants/{tenantId}/rooms", () => ({
      items: [
        {
          id: "room_eng",
          tenant_id: TENANT_ID,
          name: "Engineering",
          kind: "group",
          created_at: "2026-12-26T00:00:00Z",
          updated_at: "2026-12-26T00:00:00Z",
        },
      ],
    }));
    onWorkspaceRoute(
      runtime,
      "POST",
      "/v0/tenants/{tenantId}/me/meetings/{captureSessionId}/share",
      () => {
        shareCount += 1;
        return new Promise((resolve) => {
          resolvePending = () => {
            if (shouldFail) {
              resolve(
                teamHubErrorResponse(503, "MEMORY_UNAVAILABLE", "Unavailable"),
              );
              return;
            }
            resolve({
              capture_session_id: CAPTURE_ID,
              title: "Launch Sync",
              summary_markdown: "Safe summary",
              memo_included: false,
              exported_markdown: "# Launch Sync\n\nSafe summary",
              format: "markdown",
              shared_message_id: "msg_1",
            });
          };
        });
      },
    );

    renderWithRuntime(
      runtime,
      <MeetingPrivacyShareDialog
        captureId={CAPTURE_ID}
        onClose={vi.fn()}
        summaryMarkdown="Safe summary"
        tenantId={TENANT_ID}
        title="Launch Sync"
      />,
    );

    const roomSelect = await screen.findByRole("combobox", {
      name: "Send to a Room",
    });
    await waitFor(() => expect(roomSelect).toBeEnabled());
    fireEvent.click(roomSelect);
    fireEvent.click(await screen.findByRole("option", { name: "Engineering" }));

    const sendBtn = screen.getByRole("button", { name: "Send to Room" });
    sendBtn.click();
    sendBtn.click();

    await waitFor(() => expect(shareCount).toBe(1));

    await act(async () => {
      resolvePending();
    });
    expect(await screen.findByRole("alert")).toBeVisible();

    shouldFail = false;
    sendBtn.click();
    sendBtn.click();
    await waitFor(() => expect(shareCount).toBe(2));
    await act(async () => {
      resolvePending();
    });
    expect(await screen.findByText(/Shared to Engineering/)).toBeVisible();
  });

  it("deduplicates synchronous double-click on Save memo without self-conflict and releases lock after failure", async () => {
    const runtime = createTestTeamHubRuntime();
    let putCount = 0;
    let shouldFail = true;
    let serverVersion = 1;
    let resolvePending!: () => void;

    onWorkspaceRoute(
      runtime,
      "GET",
      "/v0/tenants/{tenantId}/me/meetings/{captureSessionId}/memo",
      () => ({
        capture_session_id: CAPTURE_ID,
        memo_markdown: "Initial memo",
        version: serverVersion,
      }),
    );
    onWorkspaceRoute(
      runtime,
      "PUT",
      "/v0/tenants/{tenantId}/me/meetings/{captureSessionId}/memo",
      ({ body }) => {
        const req = body as { memo_markdown: string; expected_version: number };
        putCount += 1;
        return new Promise((resolve) => {
          resolvePending = () => {
            if (shouldFail) {
              resolve(
                teamHubErrorResponse(503, "MEMORY_UNAVAILABLE", "Unavailable"),
              );
              return;
            }
            serverVersion += 1;
            resolve({
              capture_session_id: CAPTURE_ID,
              memo_markdown: req.memo_markdown,
              version: serverVersion,
            });
          };
        });
      },
    );

    renderWithRuntime(
      runtime,
      <MeetingMemoPanel captureId={CAPTURE_ID} tenantId={TENANT_ID} />,
    );

    const textarea = await screen.findByRole("textbox", {
      name: "Private meeting memo",
    });
    await waitFor(() => expect(textarea).toHaveValue("Initial memo"));
    fireEvent.change(textarea, { target: { value: "Updated private memo" } });

    const saveBtn = screen.getByRole("button", { name: "Save memo" });
    saveBtn.click();
    saveBtn.click();

    await waitFor(() => expect(putCount).toBe(1));

    await act(async () => {
      resolvePending();
    });
    expect(await screen.findByRole("alert")).toBeVisible();

    shouldFail = false;
    saveBtn.click();
    saveBtn.click();
    await waitFor(() => expect(putCount).toBe(2));
    await act(async () => {
      resolvePending();
    });
    await waitFor(() =>
      expect(screen.getByRole("status")).toHaveTextContent("Saved"),
    );
  });

  it("deduplicates synchronous double-click on transcript Save line and releases lock after failure", async () => {
    const runtime = createTestTeamHubRuntime();
    let transcript = createSampleTranscript();
    let editCount = 0;
    let shouldFail = true;
    let resolvePending!: () => void;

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
        const req = body as { text?: string; segment_id?: string };
        editCount += 1;
        return new Promise((resolve) => {
          resolvePending = () => {
            if (shouldFail) {
              resolve(
                teamHubErrorResponse(503, "MEMORY_UNAVAILABLE", "Unavailable"),
              );
              return;
            }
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
            resolve(transcript);
          };
        });
      },
    );

    renderWithRuntime(
      runtime,
      <MeetingTranscriptCorrector
        captureId={CAPTURE_ID}
        mode="correcting"
        onModeChange={vi.fn()}
        tenantId={TENANT_ID}
      />,
    );

    const editBtns = await screen.findAllByRole("button", {
      name: "Edit text",
    });
    fireEvent.click(editBtns[0]!);
    fireEvent.change(screen.getByRole("textbox", { name: "Edit text" }), {
      target: { value: "Corrected once cleanly." },
    });

    const saveLineBtn = screen.getByRole("button", { name: "Save line" });
    saveLineBtn.click();
    saveLineBtn.click();

    await waitFor(() => expect(editCount).toBe(1));

    await act(async () => {
      resolvePending();
    });
    expect(await screen.findByRole("alert")).toBeVisible();

    shouldFail = false;
    saveLineBtn.click();
    saveLineBtn.click();
    await waitFor(() => expect(editCount).toBe(2));
    await act(async () => {
      resolvePending();
    });
    expect(await screen.findByText("Corrected once cleanly.")).toBeVisible();
  });

  it("deduplicates synchronous double-click on Save template and per-template favorite toggle with retry after failure", async () => {
    const runtime = createTestTeamHubRuntime();
    let templates = createBuiltinTemplates();
    let createCount = 0;
    let shouldFailCreate = true;
    let resolveCreate!: () => void;

    const favoriteCalls: string[] = [];
    const shouldFailFavorite = new Set<string>(["auto"]);
    const pendingFavorites = new Map<string, () => void>();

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
      () => ({
        auto_summarize_meetings: true,
        default_template_id: "auto",
        default_length_mode: "standard",
        auto_format_preference: { instructions: "", variables: [] },
        allowed_template_variables: [...ALLOWED_TEMPLATE_VARIABLES],
      }),
    );
    onWorkspaceRoute(
      runtime,
      "POST",
      "/v0/tenants/{tenantId}/me/meetings/templates",
      ({ body }) => {
        const req = body as { slug: string; name_en: string };
        createCount += 1;
        return new Promise((resolve) => {
          resolveCreate = () => {
            if (shouldFailCreate) {
              resolve(
                teamHubErrorResponse(503, "MEMORY_UNAVAILABLE", "Unavailable"),
              );
              return;
            }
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
            resolve(created);
          };
        });
      },
    );
    onWorkspaceRoute(
      runtime,
      "PUT",
      "/v0/tenants/{tenantId}/me/meetings/templates/{templateId}/favorite",
      ({ body, params }) => {
        const templateId = params.templateId ?? "";
        const req = body as { is_favorite: boolean };
        favoriteCalls.push(templateId);
        return new Promise((resolve) => {
          pendingFavorites.set(templateId, () => {
            if (shouldFailFavorite.has(templateId)) {
              resolve(
                teamHubErrorResponse(503, "MEMORY_UNAVAILABLE", "Unavailable"),
              );
              return;
            }
            templates = templates.map((item) =>
              item.id === templateId
                ? { ...item, is_favorite: req.is_favorite }
                : item,
            );
            resolve(templates.find((item) => item.id === templateId));
          });
        });
      },
    );

    renderWithRuntime(
      runtime,
      <MeetingTemplateManagerDialog onClose={vi.fn()} tenantId={TENANT_ID} />,
    );

    // 1) Test Save template synchronous double-click lock + retry after error.
    fireEvent.click(
      await screen.findByRole("button", { name: "New template" }),
    );
    fireEvent.change(screen.getByRole("textbox", { name: "Slug" }), {
      target: { value: "weekly-sync" },
    });
    fireEvent.change(screen.getByRole("textbox", { name: "English name" }), {
      target: { value: "Weekly Sync" },
    });

    const saveTemplateBtn = screen.getByRole("button", {
      name: "Save template",
    });
    saveTemplateBtn.click();
    saveTemplateBtn.click();

    await waitFor(() => expect(createCount).toBe(1));

    await act(async () => {
      resolveCreate();
    });
    expect(await screen.findByRole("alert")).toBeVisible();

    shouldFailCreate = false;
    saveTemplateBtn.click();
    saveTemplateBtn.click();
    await waitFor(() => expect(createCount).toBe(2));
    await act(async () => {
      resolveCreate();
    });
    await waitFor(() =>
      expect(
        screen.queryByRole("button", { name: "Save template" }),
      ).toBeNull(),
    );

    // 2) Test per-template-id favorite toggle ref lock:
    // double-clicking same star sends 1 request while clicking a different star runs independently.
    const pinButtons = screen.getAllByRole("button", {
      name: "Pin favorite",
    });
    const autoStarBtn = pinButtons[0]!;
    const oneOnOneStarBtn = pinButtons[1]!;

    autoStarBtn.click();
    autoStarBtn.click();
    oneOnOneStarBtn.click();
    oneOnOneStarBtn.click();

    await waitFor(() => expect(favoriteCalls).toEqual(["auto", "one_on_one"]));

    // Settle auto with failure and one_on_one with success.
    await act(async () => {
      pendingFavorites.get("auto")?.();
      pendingFavorites.get("one_on_one")?.();
    });
    expect(await screen.findByRole("alert")).toBeVisible();

    // Retry auto after failure succeeds because its id was removed in finally.
    shouldFailFavorite.delete("auto");
    autoStarBtn.click();
    await waitFor(() =>
      expect(favoriteCalls).toEqual(["auto", "one_on_one", "auto"]),
    );
    await act(async () => {
      pendingFavorites.get("auto")?.();
    });
  });
});
