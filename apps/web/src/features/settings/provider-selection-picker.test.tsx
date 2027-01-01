import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";

import {
  ProviderSelectionPicker,
  type SelectionPickerProvider,
} from "./provider-selection-picker";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

function renderPicker(
  runtime: ReturnType<typeof createTestTeamHubRuntime>,
  provider: SelectionPickerProvider,
) {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  return render(
    <QueryClientProvider client={queryClient}>
      <ProviderSelectionPicker
        client={runtime.client}
        connectionId="conn-test-1"
        onChange={vi.fn()}
        provider={provider}
        selections={[]}
      />
    </QueryClientProvider>,
  );
}

describe("ProviderSelectionPicker resilience", () => {
  it.each([
    ["notion", "listNotionResources", "Notion pages and databases"],
    ["slack", "listSlackConversations", "Slack channels"],
    ["github", "listGitHubRepositories", "GitHub repositories"],
    ["google_calendar", "listGoogleCalendars", "Google calendars"],
    ["discord", "listDiscordChannels", "Discord channels"],
  ] as const)(
    "handles 200 OK {} and 200 OK null cleanly for %s",
    async (provider, method, heading) => {
      for (const payload of [{}, null]) {
        const runtime = createTestTeamHubRuntime();
        vi.spyOn(runtime.client, method).mockResolvedValue(payload as never);
        renderPicker(runtime, provider);
        expect(await screen.findByText(heading)).toBeVisible();
        if (provider === "notion") {
          expect(
            await screen.findByText(
              "Share pages or databases with the Notion integration first.",
            ),
          ).toBeVisible();
        }
        cleanup();
      }
    },
  );

  it("filters null/malformed items, falls back non-string labels to id, and deduplicates remote_id", async () => {
    const runtime = createTestTeamHubRuntime();
    vi.spyOn(runtime.client, "listNotionResources").mockResolvedValue({
      resources: [
        null,
        "bad",
        { id: null, kind: "notion_page", title: "Missing ID" },
        { id: "page-1", kind: "notion_page", title: { bad: true } },
        { id: "page-1", kind: "notion_page", title: "Duplicate ID" },
        { id: "db-2", kind: "notion_database", title: "Engineering Wiki" },
      ],
    } as never);

    renderPicker(runtime, "notion");

    expect(
      await screen.findByRole("checkbox", { name: "page-1" }),
    ).toBeVisible();
    expect(
      screen.getByRole("checkbox", { name: "Engineering Wiki" }),
    ).toBeVisible();
    expect(screen.getAllByRole("checkbox")).toHaveLength(2);
  });

  it("sanitizes unsafe errno/socket and TypeError query alerts while preserving domain errors", async () => {
    const runtime1 = createTestTeamHubRuntime();
    vi.spyOn(runtime1.client, "listSlackConversations").mockRejectedValue(
      new Error("ENOENT: open /var/run/secret.sock"),
    );
    renderPicker(runtime1, "slack");
    const alert1 = await screen.findByRole("alert");
    expect(alert1).toHaveTextContent("Connection action failed.");
    expect(alert1.textContent).not.toMatch(/ENOENT|secret\.sock/i);
    cleanup();

    const runtime2 = createTestTeamHubRuntime();
    vi.spyOn(runtime2.client, "listGitHubRepositories").mockRejectedValue(
      new TypeError("Cannot read properties of null (reading 'repositories')"),
    );
    renderPicker(runtime2, "github");
    const alert2 = await screen.findByRole("alert");
    expect(alert2).toHaveTextContent("Connection action failed.");
    expect(alert2.textContent).not.toMatch(/TypeError|Cannot read/i);
    cleanup();

    const runtime3 = createTestTeamHubRuntime();
    vi.spyOn(runtime3.client, "listGoogleCalendars").mockRejectedValue(
      new Error("Google Calendar permission was revoked."),
    );
    renderPicker(runtime3, "google_calendar");
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Google Calendar permission was revoked.",
    );
  });
});
