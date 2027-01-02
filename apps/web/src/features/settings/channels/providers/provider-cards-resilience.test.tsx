import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen } from "@testing-library/react";
import type { ReactNode } from "react";
import { MemoryRouter } from "react-router";
import { describe, expect, it, vi } from "vitest";

import {
  TeamHubRuntimeProvider,
  type TeamHubRuntime,
} from "@/features/teamhub/teamhub-runtime";

import { DingTalkChannelCard } from "./dingtalk-channel-card";
import { DiscordChannelCard } from "./discord-channel-card";
import { FeishuChannelCard } from "./feishu-channel-card";
import { MatrixChannelCard } from "./matrix-channel-card";
import { MattermostChannelCard } from "./mattermost-channel-card";
import { SlackChannelCard } from "./slack-channel-card";

function wrap(
  api: Record<string, ReturnType<typeof vi.fn>>,
  children: ReactNode,
) {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  const runtime = { client: { api } } as unknown as TeamHubRuntime;
  return render(
    <MemoryRouter>
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider runtime={runtime}>
          {children}
        </TeamHubRuntimeProvider>
      </QueryClientProvider>
    </MemoryRouter>,
  );
}

const MALFORMED_VALUES: readonly unknown[] = [
  { bad: 1 },
  { toString: null },
  Object.create(null),
  12345,
  ["arr"],
];

describe("channel provider cards malformed field resilience", () => {
  it("sanitizes Discord test-connection bot_username and display_label across object and null-prototype payloads", async () => {
    for (const badValue of MALFORMED_VALUES) {
      const api = {
        POST: vi.fn(async () => ({
          data: {
            ok: true,
            bot_username: badValue,
            display_label: badValue,
          },
        })),
      };
      const view = wrap(
        api,
        <DiscordChannelCard
          available
          binding={undefined}
          defaultOpen
          loading={false}
        />,
      );
      fireEvent.change(screen.getByLabelText("Bot Token"), {
        target: { value: "discord-token-test" },
      });
      fireEvent.click(screen.getByRole("button", { name: "Test connection" }));
      expect(await screen.findByText("Verified bot Discord")).toBeVisible();
      expect(view.container.textContent).not.toContain("[object Object]");
      view.unmount();
    }

    // Falls back to valid display_label when bot_username is malformed.
    const fallbackApi = {
      POST: vi.fn(async () => ({
        data: {
          ok: true,
          bot_username: { toString: null },
          display_label: "  Clean Bot  ",
        },
      })),
    };
    const view = wrap(
      fallbackApi,
      <DiscordChannelCard
        available
        binding={undefined}
        defaultOpen
        loading={false}
      />,
    );
    fireEvent.change(screen.getByLabelText("Bot Token"), {
      target: { value: "discord-token-test" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Test connection" }));
    expect(await screen.findByText("Verified bot Clean Bot")).toBeVisible();
    view.unmount();
  });

  it("sanitizes Discord pairing instructions when binding bot_username is malformed", async () => {
    const expiresAt = new Date(Date.now() + 600_000).toISOString();
    const binding = {
      id: "imc_dc_bad_user",
      provider: "discord",
      enabled: true,
      bot_username: { toString: null },
      pairing_active: true,
      pairing_expires_at: expiresAt,
      runtime_status: "starting",
      created_at: "2026-01-01T00:00:00Z",
      updated_at: "2026-01-01T00:00:00Z",
    };
    const api = {
      POST: vi.fn(async () => ({
        data: {
          binding,
          pairing_code: "ABC123",
          pairing_expires_at: expiresAt,
        },
      })),
    };
    const view = wrap(
      api,
      <DiscordChannelCard
        available
        binding={binding as never}
        defaultOpen
        loading={false}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: "Generate new code" }));
    expect(await screen.findByTestId("discord-pairing-code")).toHaveTextContent(
      "ABC 123",
    );
    expect(
      screen.getByText(
        "Send this 6-character code to your Discord bot in a Direct Message to lock ownership to your account.",
      ),
    ).toBeVisible();
    expect(view.container.textContent).not.toContain("[object Object]");
  });

  it("sanitizes Feishu, Slack, DingTalk, Matrix, and Mattermost test-connection display_label values", async () => {
    const cases: ReadonlyArray<{
      readonly name: string;
      readonly tokenLabel: string;
      readonly expectedFallback: string;
      readonly renderCard: (
        api: Record<string, ReturnType<typeof vi.fn>>,
      ) => ReturnType<typeof render>;
    }> = [
      {
        name: "feishu",
        tokenLabel: "App Secret",
        expectedFallback: "Verified bot Feishu / Lark on feishu.cn",
        renderCard: (api) =>
          wrap(
            api,
            <FeishuChannelCard
              available
              binding={undefined}
              defaultOpen
              loading={false}
            />,
          ),
      },
      {
        name: "slack",
        tokenLabel: "Bot Token (xoxb-\u2026)",
        expectedFallback: "Verified Slack bot Slack",
        renderCard: (api) =>
          wrap(
            api,
            <SlackChannelCard
              available
              binding={undefined}
              defaultOpen
              loading={false}
            />,
          ),
      },
      {
        name: "dingtalk",
        tokenLabel: "Client Secret / AppSecret",
        expectedFallback: "Verified DingTalk app DingTalk",
        renderCard: (api) =>
          wrap(
            api,
            <DingTalkChannelCard
              available
              binding={undefined}
              defaultOpen
              loading={false}
            />,
          ),
      },
      {
        name: "matrix",
        tokenLabel: "Access token",
        expectedFallback: "Verified Matrix account Matrix",
        renderCard: (api) =>
          wrap(
            api,
            <MatrixChannelCard
              available
              binding={undefined}
              defaultOpen
              loading={false}
            />,
          ),
      },
      {
        name: "mattermost",
        tokenLabel: "Bot access token",
        expectedFallback: "Verified Mattermost account Mattermost",
        renderCard: (api) =>
          wrap(
            api,
            <MattermostChannelCard
              available
              binding={undefined}
              defaultOpen
              loading={false}
            />,
          ),
      },
    ];

    for (const entry of cases) {
      for (const badValue of [{ bad: 1 }, { toString: null }]) {
        const api = {
          POST: vi.fn(async () => ({
            data: { ok: true, display_label: badValue },
          })),
        };
        const view = entry.renderCard(api);
        fireEvent.change(screen.getByLabelText(entry.tokenLabel), {
          target: { value: `${entry.name}-test-secret` },
        });
        fireEvent.click(
          screen.getByRole("button", { name: "Test connection" }),
        );
        expect(await screen.findByText(entry.expectedFallback)).toBeVisible();
        expect(view.container.textContent).not.toContain("[object Object]");
        view.unmount();
      }
    }
  });

  it("sanitizes DingTalk binding.bot_username when opening credential edit mode", async () => {
    for (const badUsername of MALFORMED_VALUES) {
      const view = wrap(
        { POST: vi.fn(), PUT: vi.fn() },
        <DingTalkChannelCard
          available
          binding={
            {
              id: "binding-dt-bad",
              provider: "dingtalk",
              enabled: true,
              bot_username: badUsername,
              remote_user_id: "owner-1",
              runtime_status: "connected",
              created_at: "2026-01-01T00:00:00Z",
              updated_at: "2026-01-01T00:00:00Z",
            } as never
          }
          defaultOpen
          loading={false}
        />,
      );
      fireEvent.click(
        screen.getByRole("button", { name: "Change credentials" }),
      );
      expect(screen.getByLabelText("Client ID / AppKey")).toHaveValue("");
      expect(view.container.textContent).not.toContain("[object Object]");
      view.unmount();
    }
  });
});
