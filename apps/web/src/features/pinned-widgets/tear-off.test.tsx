import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";
import { teamHubErrorResponse } from "@/test/teamhub-test-server";
import { readBriefingMeasurements } from "./briefing-measurements";
import TearOffCard from "./tear-off-card";

describe("commute measurements", () => {
  it.each([
    ["Prepare a 3-minute briefing for the past 7 days", 7, 180],
    [
      "7 \u5929\u7684\u5de5\u4f5c\u8fdb\u5c55\u505a\u6210 3 \u5206\u949f\u901a\u52e4\u7b80\u62a5",
      7,
      180,
    ],
    ["45 seconds, past 1 day", 1, 45],
    ["31 days 5 min", 31, 300],
  ] as const)("reads units in %s", (text, days, seconds) => {
    expect(readBriefingMeasurements(text, "room")).toEqual({
      days,
      seconds,
      room_ids: ["room"],
    });
  });
  it.each([
    "script",
    "45 seconds",
    "1 day 4 hours",
    "7 days 2 minutes 45 seconds",
    "-1 day 45 seconds",
    "1.5 days 45 seconds",
    "32 days 45 seconds",
    "2 days 6 minutes",
  ])("rejects ambiguous or unsupported %s", (text) => {
    expect(readBriefingMeasurements(text, "room")).toBeNull();
  });
});

function mount(slowPreview?: Promise<string>, resume = false) {
  const runtime = createTestTeamHubRuntime();
  const tenantId = runtime.seed.tenant.id;
  const speech = vi.fn();
  const preview = vi.fn();
  const settings = { days: 7, seconds: 180, room_ids: ["r"] };
  const card = {
    id: "pw",
    tenant_id: tenantId,
    owner_actor_id: "a",
    source_room_id: "r",
    source_message_id: "m",
    title: "Commute",
    html_fragment: "<div></div>",
    summary_json: { briefing: settings },
    size_preset: "wide" as const,
    desktop_pinned: false,
    created_at: "2026-12-12T00:00:00Z",
    updated_at: "2026-12-12T00:00:00.123456Z",
  };
  runtime.server
    .on("GET", "/v0/tenants/{tenantId}/pinned-widgets", () => ({
      items: [card],
      max_widgets: 20,
      max_desktop_pinned: 3,
      desktop_pinned_count: 0,
    }))
    .on(
      "POST",
      "/v0/tenants/{tenantId}/pinned-widgets/{widgetId}/briefing",
      async ({ body }) => {
        const req = body as { audio_index?: number; preview?: typeof settings };
        if (req.audio_index !== undefined) {
          speech(req);
          if (resume && (req.audio_index === 0 || speech.mock.calls.length > 2))
            return {
              outline: ["First", "Second"],
              outline_id: "content",
              audio_base64: "AAAA",
            };
          return teamHubErrorResponse(
            503,
            "LOCAL_TTS_UNAVAILABLE",
            "Unavailable",
          );
        }
        preview(req);
        const text =
          req.preview?.seconds === 45 && slowPreview
            ? await slowPreview
            : "Finished verification";
        return {
          outline: resume ? ["First", "Second"] : [text],
          outline_id: "content",
        };
      },
    );
  const view = render(
    <QueryClientProvider
      client={
        new QueryClient({ defaultOptions: { queries: { retry: false } } })
      }
    >
      <TeamHubRuntimeProvider runtime={runtime}>
        <TearOffCard rooms={[]} source={{ tenantId, widgetId: "pw" }} />
      </TeamHubRuntimeProvider>
    </QueryClientProvider>,
  );
  return { view, speech, preview };
}

it("previews without speech and requires a save before generating from changes", async () => {
  const { preview, speech, view } = mount();
  await screen.findByText("Finished verification");
  fireEvent.click(screen.getByRole("button", { name: "45 sec" }));
  await waitFor(() =>
    expect(preview).toHaveBeenCalledWith(
      expect.objectContaining({
        preview: expect.objectContaining({ seconds: 45 }),
      }),
    ),
  );
  expect(speech).not.toHaveBeenCalled();
  expect(screen.queryByRole("button", { name: "Generate audio" })).toBeNull();
  expect(screen.getByRole("button", { name: "Save changes" })).toBeEnabled();
  view.unmount();
});

it("binds explicit speech confirmation to the outline, handles TTS failure and retries", async () => {
  const { speech, view } = mount();
  const button = await screen.findByRole("button", { name: "Generate audio" });
  fireEvent.click(button);
  fireEvent.click(button);
  await screen.findByRole("alert");
  expect(speech).toHaveBeenCalledTimes(1);
  expect(speech).toHaveBeenCalledWith({
    expected_updated_at: "2026-12-12T00:00:00.123456Z",
    audio_index: 0,
    outline_id: "content",
  });
  fireEvent.click(screen.getByRole("button", { name: "Retry" }));
  await waitFor(() => expect(speech).toHaveBeenCalledTimes(2));
  view.unmount();
});

it("keeps the latest preview when a previous request finishes late", async () => {
  let complete!: (value: string) => void;
  const slow = new Promise<string>((resolve) => {
    complete = resolve;
  });
  const { preview, speech, view } = mount(slow);
  await screen.findByText("Finished verification");
  fireEvent.click(screen.getByRole("button", { name: "45 sec" }));
  await waitFor(() => expect(preview).toHaveBeenCalledTimes(2));
  fireEvent.click(screen.getByRole("button", { name: "1 min" }));
  await screen.findByText("Finished verification");
  complete("Obsolete preview");
  await slow;
  await waitFor(() => expect(preview).toHaveBeenCalledTimes(3));
  expect(screen.queryByText("Obsolete preview")).toBeNull();
  expect(screen.getByRole("slider", { name: "Target length" })).toHaveValue(
    "60",
  );
  expect(speech).not.toHaveBeenCalled();
  view.unmount();
});

it("resumes a failed chapter without repeating successful synthesis", async () => {
  const { speech, view } = mount(undefined, true);
  fireEvent.click(
    await screen.findByRole("button", { name: "Generate audio" }),
  );
  fireEvent.click(await screen.findByRole("button", { name: "Retry" }));
  await screen.findByRole("button", { name: /Play.*1 \/ 2/ });
  expect(speech.mock.calls.map(([req]) => req.audio_index)).toEqual([0, 1, 1]);
  view.unmount();
});
