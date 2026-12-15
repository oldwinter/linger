import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  within,
} from "@testing-library/react";
import { MemoryRouter, Route, Routes } from "react-router";
import { describe, expect, it, vi } from "vitest";
import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import { translate } from "@/i18n/language";
import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";
import { WikiProfileEditor } from "./wiki-profile-editor";
import { WikiProfilePage } from "./wiki-profile-page";
import { wikiMessages as m } from "./wiki.messages";

const markdown = "# Avery\n\n## Background\n\nAvery leads research.";

function renderEditor(error?: string) {
  const onSave = vi.fn();
  const onCancel = vi.fn();
  const view = render(
    <WikiProfileEditor
      error={error}
      markdown={markdown}
      onCancel={onCancel}
      onSave={onSave}
      pending={false}
    />,
  );
  return { ...view, onCancel, onSave };
}

function dispatchBeforeUnload() {
  const event = new Event("beforeunload", { cancelable: true });
  window.dispatchEvent(event);
  return event;
}

describe("WikiProfileEditor", () => {
  it("edits the whole Profile Markdown and saves it", () => {
    const { onSave } = renderEditor();
    const text = screen.getByRole("textbox", { name: "Profile Markdown" });
    expect(text).toHaveValue(markdown);
    // Nothing to save until the Markdown changes.
    expect(screen.getByRole("button", { name: "Save" })).toBeDisabled();
    const edited = markdown.replace("research", "research and hiring");
    fireEvent.change(text, { target: { value: edited } });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    expect(onSave).toHaveBeenCalledWith(edited);
  });

  it("cancels immediately when clean and shows the save error", () => {
    const { onCancel } = renderEditor("Line 3: unknown section.");
    expect(screen.getByRole("alert")).toHaveTextContent(
      "Line 3: unknown section.",
    );
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(onCancel).toHaveBeenCalledOnce();
  });

  it("warns on beforeunload and confirms before discarding dirty edits on Cancel", () => {
    const { onCancel, unmount } = renderEditor();
    const text = screen.getByRole("textbox", { name: "Profile Markdown" });

    expect(dispatchBeforeUnload().defaultPrevented).toBe(false);

    const edited = markdown.replace("research", "platform engineering");
    fireEvent.change(text, { target: { value: edited } });
    expect(dispatchBeforeUnload().defaultPrevented).toBe(true);

    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    const dialog = screen.getByRole("dialog", {
      name: translate(m.discardUnsavedChanges),
    });
    expect(onCancel).not.toHaveBeenCalled();

    fireEvent.click(
      within(dialog).getByRole("button", { name: "Keep editing" }),
    );
    expect(
      screen.queryByRole("dialog", {
        name: translate(m.discardUnsavedChanges),
      }),
    ).toBeNull();
    expect(text).toHaveValue(edited);
    expect(onCancel).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    const reopened = screen.getByRole("dialog", {
      name: translate(m.discardUnsavedChanges),
    });
    fireEvent.click(
      within(reopened).getByRole("button", { name: "Discard changes" }),
    );
    expect(onCancel).toHaveBeenCalledOnce();

    unmount();
    expect(dispatchBeforeUnload().defaultPrevented).toBe(false);
  });

  it("deduplicates same-tick double Save clicks in WikiProfileEditor and renders WikiProfilePage with null timeline/points (#1436)", async () => {
    const { onSave } = renderEditor();
    const text = screen.getByRole("textbox", { name: "Profile Markdown" });
    fireEvent.change(text, {
      target: { value: markdown.replace("research", "research ops") },
    });
    const saveButton = screen.getByRole("button", { name: "Save" });
    fireEvent.click(saveButton);
    fireEvent.click(saveButton);
    expect(onSave).toHaveBeenCalledTimes(1);

    cleanup();

    const runtime = createTestTeamHubRuntime();
    runtime.server
      .on("GET", "/v0/tenants/{tenantId}/personal-profile", () => ({
        building_since: null,
        current: {
          created_at: "2026-12-15T00:00:00Z",
          id: "prof-rev-12",
          markdown: "# Avery\n\n## Background\n\nOverview text",
          profile: {
            background: {
              overview: "Overview text",
              points: null as never,
              timeline: null as never,
            },
            communication_style: { overview: "", points: null as never },
            preferences: { overview: "", points: null as never },
            working_style: { overview: "", points: null as never },
            writing_style: { overview: "", points: null as never },
          },
          source: "human",
        },
        sources: { selected_room_ids: [] },
      }))
      .on("GET", "/v0/tenants/{tenantId}/account-profile", () => ({
        email: "avery@example.com",
        name: "Avery",
        organization: "Northstar",
      }));

    render(
      <MemoryRouter
        initialEntries={[`/t/${runtime.seed.tenant.id}/library/wiki`]}
      >
        <QueryClientProvider
          client={
            new QueryClient({ defaultOptions: { queries: { retry: false } } })
          }
        >
          <TeamHubRuntimeProvider runtime={runtime}>
            <Routes>
              <Route
                element={<WikiProfilePage />}
                path="/t/:tenantId/library/wiki"
              />
            </Routes>
          </TeamHubRuntimeProvider>
        </QueryClientProvider>
      </MemoryRouter>,
    );

    expect(await screen.findByText("Overview text")).toBeVisible();
  });
});
