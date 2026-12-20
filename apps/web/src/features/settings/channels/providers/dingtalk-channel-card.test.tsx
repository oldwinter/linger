import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { describe, expect, it, vi } from "vitest";

import {
  TeamHubRuntimeProvider,
  type TeamHubRuntime,
} from "@/features/teamhub/teamhub-runtime";

import { DingTalkChannelCard } from "./dingtalk-channel-card";

function renderDingTalkCard(
  api: Record<string, ReturnType<typeof vi.fn>>,
  binding: Parameters<typeof DingTalkChannelCard>[0]["binding"] = undefined,
) {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  const runtime = { client: { api } } as unknown as TeamHubRuntime;
  return render(
    <MemoryRouter>
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <DingTalkChannelCard
            available
            binding={binding}
            defaultOpen
            loading={false}
          />
        </TeamHubRuntimeProvider>
      </QueryClientProvider>
    </MemoryRouter>,
  );
}

describe("DingTalkChannelCard", () => {
  it("renders the Stream guide, masks the secret, and sends mock credentials safely", async () => {
    const api = {
      POST: vi.fn(async () => ({
        data: { ok: true, display_label: "Mock DingTalk bot" },
      })),
      PUT: vi.fn(),
    };
    renderDingTalkCard(api);

    expect(
      await screen.findByText("30-second Stream setup guide"),
    ).toBeVisible();
    expect(screen.getByText("Enable DingTalk Stream mode")).toBeVisible();
    expect(screen.getByText("Test and pair your owner account")).toBeVisible();

    fireEvent.change(screen.getByLabelText("Client ID / AppKey"), {
      target: { value: "ding_mock_client" },
    });
    const secret = screen.getByLabelText("Client Secret / AppSecret");
    expect(secret).toHaveAttribute("type", "password");
    fireEvent.change(secret, { target: { value: "mock-client-secret" } });
    fireEvent.change(screen.getByLabelText("Card Template ID (optional)"), {
      target: { value: "template_mock" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Test connection" }));

    expect(
      await screen.findByText("Verified DingTalk app Mock DingTalk bot"),
    ).toBeVisible();
    expect(api.POST).toHaveBeenCalledWith("/v0/channels/{provider}/test", {
      params: { path: { provider: "dingtalk" } },
      body: {
        config: { card_template_id: "template_mock" },
        credentials: {
          client_id: "ding_mock_client",
          client_secret: "mock-client-secret",
        },
      },
    });
  });

  it("maps safe connection failures to human-readable diagnostics", async () => {
    const api = {
      POST: vi.fn(async () => ({
        data: { ok: false, error_code: "DINGTALK_PERMISSION_DENIED" },
      })),
      PUT: vi.fn(),
    };
    renderDingTalkCard(api);
    fireEvent.change(screen.getByLabelText("Client ID / AppKey"), {
      target: { value: "ding_mock_client" },
    });
    fireEvent.change(screen.getByLabelText("Client Secret / AppSecret"), {
      target: { value: "mock-client-secret" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Test connection" }));
    expect(
      await screen.findByText(
        "Enable DingTalk bot and Stream permissions for this app.",
      ),
    ).toBeVisible();
  });

  it("saves a configured binding with a blank secret and keeps the card template", async () => {
    const api = {
      POST: vi.fn(),
      PUT: vi.fn(async () => ({
        data: {
          binding: {
            id: "binding-mock",
            provider: "dingtalk",
            enabled: true,
            bot_username: "ding_mock_client",
            pairing_active: true,
            pairing_expires_at: "2026-12-21T05:00:00Z",
            runtime_status: "connected",
            created_at: "2026-12-21T00:00:00Z",
            updated_at: "2026-12-21T00:00:00Z",
          },
          pairing_code: "ABC123",
          pairing_expires_at: "2026-12-21T05:00:00Z",
        },
      })),
    };
    renderDingTalkCard(api, {
      id: "binding-mock",
      provider: "dingtalk",
      enabled: true,
      bot_username: "ding_mock_client",
      remote_user_id: "owner-mock",
      runtime_status: "connected",
      created_at: "2026-12-21T00:00:00Z",
      updated_at: "2026-12-21T00:00:00Z",
    });
    fireEvent.click(screen.getByRole("button", { name: "Change credentials" }));
    expect(await screen.findByDisplayValue("ding_mock_client")).toBeVisible();
    fireEvent.change(screen.getByLabelText("Card Template ID (optional)"), {
      target: { value: "template_mock" },
    });
    fireEvent.click(
      screen.getByRole("button", { name: "Save & generate pairing code" }),
    );
    await vi.waitFor(() => expect(api.PUT).toHaveBeenCalledTimes(1));
    expect(api.PUT).toHaveBeenCalledWith("/v0/channels/{provider}/config", {
      params: { path: { provider: "dingtalk" } },
      body: {
        config: { card_template_id: "template_mock" },
        credentials: {
          client_id: "ding_mock_client",
          client_secret: "",
        },
      },
    });
  });
});
