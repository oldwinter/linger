// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";

import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";

import { HelperArchivedDialog } from "./helper-archived-dialog";
import { HelperCreateEditDialog } from "./helper-create-edit-dialog";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe("HelperArchivedDialog layout and HelperCreateEditDialog AX label sync (#1312)", () => {
  it("renders HelperArchivedDialog at size=lg with scroll container, min-width identity block, and full-text tooltips", () => {
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const fullName = "Weekly Engineering Release Readiness Helper";
    const expectation = "Summarize open blockers every Friday afternoon";

    render(
      <QueryClientProvider client={queryClient}>
        <MemoryRouter>
          <HelperArchivedDialog
            items={[
              {
                actorId: "actor-archived-1",
                canRestore: true,
                expectation,
                name: fullName,
                purpose: "ongoing",
                roomId: "room-archived-1",
              },
            ]}
            onClose={vi.fn()}
            onRequestRestore={vi.fn()}
            onRequestReuse={vi.fn()}
            tenantId="tenant-northstar"
          />
        </MemoryRouter>
      </QueryClientProvider>,
    );

    const dialog = document.querySelector("dialog[open]");
    expect(dialog).not.toBeNull();
    expect(dialog).toHaveAttribute("data-size", "lg");

    const list = screen.getByRole("list");
    expect(list).toHaveClass("max-h-[55vh]", "overflow-y-auto");

    const nameEl = screen.getByText(fullName);
    expect(nameEl).toHaveAttribute("title", fullName);
    expect(nameEl.closest(".min-w-\\[220px\\]")).not.toBeNull();

    const subtitleEl = screen.getByText(/Summarize open blockers/i);
    expect(subtitleEl).toHaveAttribute(
      "title",
      expect.stringContaining(expectation),
    );
  });

  it("updates the dynamic follow-up input accessible name and placeholder immediately when switching helper purpose", () => {
    const runtime = createTestTeamHubRuntime();
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });

    render(
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <MemoryRouter>
            <HelperCreateEditDialog
              mode="create"
              onClose={vi.fn()}
              tenantId={runtime.seed.tenant.id}
            />
          </MemoryRouter>
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    // Default purpose is "goal".
    const goalInput = screen.getByRole("textbox", {
      name: "What counts as done?",
    });
    expect(goalInput).toHaveAttribute("data-helper-followup-purpose", "goal");

    // Switch to "ongoing" -> accessible name & placeholder update immediately.
    const ongoingBtn = document.querySelector(
      '[data-helper-purpose="ongoing"]',
    ) as HTMLButtonElement;
    fireEvent.click(ongoingBtn);

    const ongoingInput = screen.getByRole("textbox", {
      name: "When would you like reminders?",
    });
    expect(ongoingInput).toHaveAttribute(
      "data-helper-followup-purpose",
      "ongoing",
    );
    expect(
      screen.queryByRole("textbox", { name: "What counts as done?" }),
    ).toBeNull();

    // Switch to "reference" -> accessible name updates again.
    const referenceBtn = document.querySelector(
      '[data-helper-purpose="reference"]',
    ) as HTMLButtonElement;
    fireEvent.click(referenceBtn);

    const referenceInput = screen.getByRole("textbox", {
      name: "What should it check first?",
    });
    expect(referenceInput).toHaveAttribute(
      "data-helper-followup-purpose",
      "reference",
    );
  });
});
