import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { describe, expect, it, vi } from "vitest";

import {
  TeamHubRuntimeProvider,
  type TeamHubRuntime,
} from "@/features/teamhub/teamhub-runtime";

import { MattermostChannelCard } from "./mattermost-channel-card";

function renderCard(
  api: Record<string, ReturnType<typeof vi.fn>>,
  binding?: Record<string, unknown>,
) {
  const runtime = { client: { api } } as unknown as TeamHubRuntime;
  return render(
    <MemoryRouter>
      <QueryClientProvider
        client={
          new QueryClient({ defaultOptions: { queries: { retry: false } } })
        }
      >
        <TeamHubRuntimeProvider runtime={runtime}>
          <MattermostChannelCard
            available
            binding={binding as never}
            defaultOpen
            loading={false}
          />
        </TeamHubRuntimeProvider>
      </QueryClientProvider>
    </MemoryRouter>,
  );
}

describe("MattermostChannelCard", () => {
  it("renders the self-hosted safety warning and tests a mock account", async () => {
    const api = {
      POST: vi.fn(async () => ({
        data: { ok: true, display_label: "Mock Mattermost bot" },
      })),
      PUT: vi.fn(async () => ({ data: {} })),
    };
    renderCard(api);
    expect(await screen.findByText("30-second setup guide")).toBeVisible();
    expect(screen.getByLabelText("Server URL")).toBeVisible();
    expect(
      screen.getByText(/Cloud metadata addresses remain blocked/),
    ).toBeVisible();
    fireEvent.change(screen.getByLabelText("Bot access token"), {
      target: { value: "mattermost-token-mock" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Test connection" }));
    expect(
      await screen.findByText(
        "Verified Mattermost account Mock Mattermost bot",
      ),
    ).toBeVisible();
  });

  it("sends an explicit private-network toggle", async () => {
    const put = vi.fn<
      (
        path: string,
        request: { body?: { config?: unknown } },
      ) => Promise<{ data: Record<string, never> }>
    >(async () => ({ data: {} }));
    const api = {
      POST: vi.fn(async () => ({ data: { ok: true } })),
      PUT: put,
    };
    renderCard(api);
    fireEvent.change(screen.getByLabelText("Server URL"), {
      target: { value: "https://mattermost.example.test" },
    });
    fireEvent.change(screen.getByLabelText("Bot access token"), {
      target: { value: "mattermost-token-mock" },
    });
    fireEvent.click(
      screen.getByRole("checkbox", {
        name: /Allow private or local self-hosted addresses/,
      }),
    );
    fireEvent.click(
      screen.getByRole("button", { name: "Save & generate pairing code" }),
    );
    await waitFor(() => expect(put).toHaveBeenCalled());
    const request = put.mock.calls[0]?.[1];
    expect(request).toBeDefined();
    expect(request!.body?.config).toEqual({ allow_private_network: true });
  });

  it("preserves the existing private-network setting when editing with an empty token", async () => {
    const put = vi.fn<
      (
        path: string,
        request: { body?: { config?: Record<string, unknown> } },
      ) => Promise<{ data: Record<string, never> }>
    >(async () => ({ data: {} }));
    renderCard(
      { POST: vi.fn(async () => ({ data: { ok: true } })), PUT: put },
      {
        id: "binding-mattermost",
        provider: "mattermost",
        enabled: true,
        runtime_status: "connected",
        created_at: "2026-01-01T00:00:00Z",
        updated_at: "2026-01-01T00:00:00Z",
      },
    );
    fireEvent.click(screen.getByRole("button", { name: "Change credentials" }));
    fireEvent.change(screen.getByLabelText("Server URL"), {
      target: { value: "" },
    });
    fireEvent.click(
      screen.getByRole("button", { name: "Save & generate pairing code" }),
    );
    await waitFor(() => expect(put).toHaveBeenCalled());
    const request = put.mock.calls[0]?.[1] as {
      body?: { config?: Record<string, unknown> };
    };
    expect(request.body?.config?.allow_private_network).toBeUndefined();
  });
});
