import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { describe, expect, it } from "vitest";

import {
  collectVoiceElements,
  offeredVoiceElement,
  voiceRiskyTarget,
} from "@/features/rooms/chat/voice-mode/voice-ui-bridge";
import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import { commonMessages } from "@/i18n/common.messages";
import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";
import { setLanguage, translate } from "@/i18n/language";

import { WikiCurationPanel } from "./wiki-curation-panel";
import { wikiMessages as m } from "./wiki.messages";

function renderPanel(
  runtime = createTestTeamHubRuntime(),
  pageKey = "projects/lingerx",
) {
  const queryClient = new QueryClient({
    defaultOptions: { mutations: { retry: false }, queries: { retry: false } },
  });
  return {
    queryClient,
    runtime,
    ...render(
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <WikiCurationPanel pageKey={pageKey} tenantId="tenant-northstar" />
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    ),
  };
}

describe("WikiCurationPanel", () => {
  it("pins a fact, edits it, deletes it, and persists page hide/archive state to TeamHub", async () => {
    const { runtime } = renderPanel();

    fireEvent.click(
      await screen.findByRole("button", {
        name: translate(m.curationPinFactAction),
      }),
    );

    fireEvent.change(
      screen.getByPlaceholderText(translate(m.curationSectionPlaceholder)),
      { target: { value: "Overview" } },
    );
    fireEvent.change(
      screen.getByPlaceholderText(translate(m.curationPinnedFactPlaceholder)),
      { target: { value: "Runs locally on macOS Apple Silicon 24GB." } },
    );
    fireEvent.click(
      screen.getByRole("button", { name: translate(m.curationSave) }),
    );

    expect(
      await screen.findByText("Runs locally on macOS Apple Silicon 24GB.", {
        selector: "p",
      }),
    ).toBeVisible();
    expect(screen.getByText("Overview")).toBeVisible();

    fireEvent.click(
      screen.getByRole("button", { name: "Edit curation note: Overview" }),
    );
    fireEvent.change(
      screen.getByPlaceholderText(translate(m.curationPinnedFactPlaceholder)),
      {
        target: {
          value: "Runs locally on Apple Silicon 24GB with 15.5 GiB cap.",
        },
      },
    );
    fireEvent.click(
      screen.getByRole("button", { name: translate(m.curationSave) }),
    );

    expect(
      await screen.findByText(
        "Runs locally on Apple Silicon 24GB with 15.5 GiB cap.",
        { selector: "p" },
      ),
    ).toBeVisible();

    // Clicking remove opens a confirmation dialog instead of deleting immediately.
    fireEvent.click(
      screen.getByRole("button", { name: "Remove curation note: Overview" }),
    );
    const confirmDialog = screen.getByRole("dialog", {
      name: translate(m.curationDeleteConfirmTitle),
    });
    expect(confirmDialog).toHaveTextContent(
      translate(m.curationDeleteConfirmDescription),
    );
    expect(
      screen.getByText(
        "Runs locally on Apple Silicon 24GB with 15.5 GiB cap.",
        {
          selector: "p",
        },
      ),
    ).toBeVisible();

    // Cancel keeps the annotation intact.
    fireEvent.click(
      within(confirmDialog).getByRole("button", {
        name: translate(commonMessages.cancel),
      }),
    );
    expect(
      screen.queryByRole("dialog", {
        name: translate(m.curationDeleteConfirmTitle),
      }),
    ).toBeNull();
    expect(
      screen.getByText(
        "Runs locally on Apple Silicon 24GB with 15.5 GiB cap.",
        {
          selector: "p",
        },
      ),
    ).toBeVisible();

    // Confirm permanently deletes the annotation.
    fireEvent.click(
      screen.getByRole("button", { name: "Remove curation note: Overview" }),
    );
    const secondDialog = screen.getByRole("dialog", {
      name: translate(m.curationDeleteConfirmTitle),
    });
    fireEvent.click(
      within(secondDialog).getByRole("button", {
        name: translate(m.curationDeleteConfirmAction),
      }),
    );
    await waitFor(() => {
      expect(
        screen.queryByText(
          "Runs locally on Apple Silicon 24GB with 15.5 GiB cap.",
        ),
      ).toBeNull();
    });
    expect(
      screen.queryByRole("dialog", {
        name: translate(m.curationDeleteConfirmTitle),
      }),
    ).toBeNull();

    // Archive and then restore through server-backed display state API.
    const archiveButton = await screen.findByRole("button", {
      name: translate(m.archive),
    });
    await waitFor(() => expect(archiveButton).not.toBeDisabled());
    fireEvent.click(archiveButton);

    expect(await screen.findByText(translate(m.archivedBadge))).toBeVisible();
    const putCalls = runtime.server.requestsTo(
      "PUT",
      "/v0/tenants/{tenantId}/personal-wiki/display-states",
    );
    expect(putCalls.length).toBeGreaterThanOrEqual(1);

    fireEvent.click(
      await screen.findByRole("button", { name: translate(m.restore) }),
    );
    await waitFor(() => {
      expect(screen.queryByText(translate(m.archivedBadge))).toBeNull();
    });
  });

  it.each(["en", "zh-CN"] as const)(
    "offers editing a note about sending without offering removal (%s)",
    async (language) => {
      await setLanguage(language);
      const target =
        language === "en" ? "Send draft" : "\u53d1\u9001\u8349\u7a3f";
      const runtime = createTestTeamHubRuntime();
      runtime.server.on(
        "GET",
        "/v0/tenants/{tenantId}/personal-wiki/annotations",
        () => ({
          items: [
            {
              id: "note-1",
              kind: "pinned_fact",
              content: "Sample outline",
              target_section: target,
            },
          ],
        }),
      );
      renderPanel(runtime);
      const item = (await screen.findByText("Sample outline")).closest("li")!;
      const [edit, remove] = within(item).getAllByRole("button");
      for (const control of [edit!, remove!]) {
        control.getBoundingClientRect = () => new DOMRect(10, 10, 100, 30);
      }
      expect(
        collectVoiceElements().map(({ id }) => offeredVoiceElement(id)),
      ).toEqual([edit]);
      // A scoped accessible name can include the section or the note itself.
      expect(voiceRiskyTarget(edit, target)).toBe(false);
      expect(remove).toHaveAttribute("data-voice-risk", "never");
      expect(voiceRiskyTarget(remove, target)).toBe(true);
      fireEvent.click(edit!);
      expect(screen.getByDisplayValue("Sample outline")).toBeVisible();
      expect(
        screen.getByRole("button", { name: translate(m.curationSave) }),
      ).not.toHaveAttribute("data-voice-readonly");
      expect(
        runtime.server.requests.every((request) => request.method === "GET"),
      ).toBe(true);
    },
  );

  it("shows a review link when pending Agent proposals target this page", async () => {
    const runtime = createTestTeamHubRuntime();
    runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/personal-wiki/proposals",
      () => ({
        items: [
          {
            content: "Update PostgreSQL requirement.",
            created_at: "2026-12-13T01:00:00Z",
            decision_note: "",
            id: "wprop_page_1",
            kind: "correction",
            owner_actor_id: "actor_owner",
            page_key: "Projects/LingerX.md",
            proposer_actor_id: "actor_arch",
            proposer_display_name: "Architecture Bot",
            source_refs: ["PR #1115"],
            status: "pending",
            target_section: "Storage",
            tenant_id: "tenant-northstar",
            title: "PostgreSQL 17 baseline",
            updated_at: "2026-12-13T01:00:00Z",
          },
        ],
        pending_count: 1,
      }),
    );

    renderPanel(runtime, "projects/lingerx");

    expect(
      await screen.findByText("1 pending Agent proposal for this page"),
    ).toBeVisible();
    expect(
      screen.getByRole("link", { name: "Review proposals" }),
    ).toHaveAttribute("href", "/t/tenant-northstar/library/wiki?tab=wiki");
  });
});
