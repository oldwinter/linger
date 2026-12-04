import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { describe, expect, it } from "vitest";

import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";

import { AgentExternalChannelsSection } from "./agent-external-channels-section";

function renderSection(runtime = createTestTeamHubRuntime()) {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  render(
    <QueryClientProvider client={queryClient}>
      <TeamHubRuntimeProvider runtime={runtime}>
        <AgentExternalChannelsSection
          agentId="agent-codex"
          tenantId="tenant-northstar"
        />
      </TeamHubRuntimeProvider>
    </QueryClientProvider>,
  );
  return { runtime };
}

describe("AgentExternalChannelsSection", () => {
  it("grants and revokes an external asker in Who can ask", async () => {
    renderSection();

    expect(
      await screen.findByText(/Only you can trigger this Agent externally/),
    ).toBeVisible();

    fireEvent.click(screen.getByRole("button", { name: "Allow person" }));
    fireEvent.change(screen.getByLabelText("Workspace or repository ID"), {
      target: { value: "T012345" },
    });
    fireEvent.change(screen.getByLabelText("External user ID or handle"), {
      target: { value: "U99999" },
    });
    fireEvent.change(screen.getByLabelText("Display name (optional)"), {
      target: { value: "Alice Smith" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Grant access" }));

    expect(await screen.findByText("Alice Smith")).toBeVisible();
    expect(screen.getByText("1 / 200 active")).toBeVisible();

    fireEvent.click(
      screen.getByRole("button", { name: "Revoke access for Alice Smith" }),
    );
    await waitFor(() =>
      expect(screen.queryByText("Alice Smith")).not.toBeInTheDocument(),
    );
  });

  it("connects, toggles, and disconnects an external channel binding without displaying plaintext secret", async () => {
    renderSection();

    expect(
      await screen.findByText(/No external channels connected yet/),
    ).toBeVisible();

    const syntheticSecret = "sig_" + "test_secret_9876543210";

    fireEvent.click(screen.getByRole("button", { name: "Connect channel" }));
    fireEvent.change(screen.getByLabelText("Provider"), {
      target: { value: "github" },
    });
    fireEvent.change(screen.getByLabelText("Workspace / repo / org ID"), {
      target: { value: "acme/core" },
    });
    fireEvent.change(screen.getByLabelText("Display label (optional)"), {
      target: { value: "Acme Core" },
    });
    fireEvent.change(
      screen.getByLabelText("Webhook signing secret (optional, write-only)"),
      { target: { value: syntheticSecret } },
    );
    fireEvent.click(screen.getByRole("button", { name: "Save connection" }));

    expect(await screen.findByText("Acme Core")).toBeVisible();
    expect(screen.getByText(/Signing secret saved/)).toBeVisible();
    expect(screen.queryByText(syntheticSecret)).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "Disable Acme Core" }));
    expect(
      await screen.findByRole("button", { name: "Enable Acme Core" }),
    ).toBeVisible();

    fireEvent.click(
      screen.getByRole("button", { name: "Disconnect Acme Core" }),
    );
    await waitFor(() =>
      expect(screen.queryByText("Acme Core")).not.toBeInTheDocument(),
    );
  });

  it("surfaces load errors with retry and mutation errors instead of masking them as empty states", async () => {
    const runtime = createTestTeamHubRuntime();
    let failLoad = true;
    runtime.server
      .on(
        "GET",
        "/v0/tenants/{tenantId}/agents/{agentId}/external-askers",
        () => {
          if (failLoad) {
            return new Response(JSON.stringify({ message: "askers down" }), {
              status: 500,
              headers: { "content-type": "application/json" },
            });
          }
          return { items: [], active_count: 0, max_active: 200 };
        },
      )
      .on(
        "POST",
        "/v0/tenants/{tenantId}/agents/{agentId}/external-askers",
        () =>
          new Response(
            JSON.stringify({
              error: { code: "CONFLICT", message: "Already allowlisted" },
            }),
            {
              status: 409,
              headers: { "content-type": "application/json" },
            },
          ),
      );

    renderSection(runtime);

    expect(
      await screen.findByText("Could not load allowed askers."),
    ).toBeVisible();
    expect(
      screen.queryByText(/Only you can trigger this Agent externally/),
    ).toBeNull();

    failLoad = false;
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    expect(
      await screen.findByText(/Only you can trigger this Agent externally/),
    ).toBeVisible();

    const addButton = screen.getByRole("button", { name: "Allow person" });
    expect(addButton).toHaveAttribute("aria-expanded", "false");
    fireEvent.click(addButton);
    expect(screen.getByRole("button", { name: "Cancel" })).toHaveAttribute(
      "aria-expanded",
      "true",
    );

    fireEvent.change(screen.getByLabelText("Workspace or repository ID"), {
      target: { value: "T012345" },
    });
    fireEvent.change(screen.getByLabelText("External user ID or handle"), {
      target: { value: "U99999" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Grant access" }));

    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Already allowlisted",
    );
  });
});
