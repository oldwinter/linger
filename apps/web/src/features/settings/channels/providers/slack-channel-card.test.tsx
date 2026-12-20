import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { describe, expect, it, vi } from "vitest";

import {
  TeamHubRuntimeProvider,
  type TeamHubRuntime,
} from "@/features/teamhub/teamhub-runtime";

import { SLACK_APP_MANIFEST, SlackChannelCard } from "./slack-channel-card";

const writeClipboardText = vi.hoisted(() => vi.fn());

vi.mock("@/lib/clipboard", () => ({ writeClipboardText }));

function renderSlackCard(api: Record<string, ReturnType<typeof vi.fn>>) {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  const runtime = {
    client: { api },
  } as unknown as TeamHubRuntime;
  return render(
    <MemoryRouter>
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <SlackChannelCard
            available
            binding={undefined}
            defaultOpen
            loading={false}
          />
        </TeamHubRuntimeProvider>
      </QueryClientProvider>
    </MemoryRouter>,
  );
}

describe("SlackChannelCard", () => {
  it("shows the three-step manifest guide, masks both tokens, and tests safely", async () => {
    const api = {
      POST: vi.fn(async () => ({
        data: {
          ok: true,
          display_label: "Mock Slack bot",
        },
      })),
      PUT: vi.fn(),
    };
    writeClipboardText.mockResolvedValue(undefined);
    renderSlackCard(api);

    expect(await screen.findByText("30-second setup guide")).toBeVisible();
    expect(
      screen.getByText("Create a Slack app from the manifest"),
    ).toBeVisible();
    expect(screen.getByText("Test and pair your owner account")).toBeVisible();

    fireEvent.click(
      screen.getByRole("button", { name: "Copy App Manifest JSON" }),
    );
    await waitFor(() =>
      expect(writeClipboardText).toHaveBeenCalledWith(SLACK_APP_MANIFEST),
    );
    expect(SLACK_APP_MANIFEST).toContain('"socket_mode_enabled": true');
    expect(SLACK_APP_MANIFEST).toContain('"message.im"');

    const appToken = screen.getByLabelText("App-Level Token (xapp-…)");
    const botToken = screen.getByLabelText("Bot Token (xoxb-…)");
    expect(appToken).toHaveAttribute("type", "password");
    expect(botToken).toHaveAttribute("type", "password");
    fireEvent.change(appToken, { target: { value: "xapp-mock-token" } });
    fireEvent.change(botToken, { target: { value: "xoxb-mock-token" } });
    fireEvent.click(screen.getByRole("button", { name: "Test connection" }));

    expect(
      await screen.findByText("Verified Slack bot Mock Slack bot"),
    ).toBeVisible();
    expect(api.POST).toHaveBeenCalledWith("/v0/channels/{provider}/test", {
      params: { path: { provider: "slack" } },
      body: {
        config: {},
        credentials: {
          app_token: "xapp-mock-token",
          bot_token: "xoxb-mock-token",
        },
      },
    });
  });

  it("shows a safe diagnostic for invalid mock credentials", async () => {
    const api = {
      POST: vi.fn(async () => ({
        data: {
          ok: false,
          error_code: "INVALID_SLACK_CREDENTIALS",
        },
      })),
      PUT: vi.fn(),
    };
    renderSlackCard(api);
    fireEvent.change(screen.getByLabelText("App-Level Token (xapp-…)"), {
      target: { value: "bad-app-token" },
    });
    fireEvent.change(screen.getByLabelText("Bot Token (xoxb-…)"), {
      target: { value: "bad-bot-token" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Test connection" }));
    expect(
      await screen.findByText(
        "Slack rejected the token. Use the current App-Level Token and Bot Token.",
      ),
    ).toBeVisible();
    expect(screen.getByLabelText("App-Level Token (xapp-…)")).toHaveAttribute(
      "type",
      "password",
    );
  });
});
