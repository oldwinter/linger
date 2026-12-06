import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { describe, expect, it } from "vitest";

import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";
import { translate } from "@/i18n/language";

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
      screen.getByRole("button", { name: translate(m.curationEditItem) }),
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

    fireEvent.click(
      screen.getByRole("button", { name: translate(m.curationRemoveItem) }),
    );
    await waitFor(() => {
      expect(
        screen.queryByText(
          "Runs locally on Apple Silicon 24GB with 15.5 GiB cap.",
        ),
      ).toBeNull();
    });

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
});
