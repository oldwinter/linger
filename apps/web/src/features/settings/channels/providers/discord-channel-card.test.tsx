import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { describe, expect, it, vi } from "vitest";

import { AirgapProvider } from "@/features/airgap/airgap-context";
import {
  TeamHubRuntimeProvider,
  type TeamHubRuntime,
} from "@/features/teamhub/teamhub-runtime";
import zhCN from "@/i18n/locales/zh-CN.json";

import { ChannelsSettingsPage } from "../../channels-settings-page";
import { DiscordChannelCard } from "./discord-channel-card";
import { discordChannelMessages } from "./discord.messages";

function renderDiscordChannelsPage(
  api: Record<string, ReturnType<typeof vi.fn>>,
  options: {
    readonly initialEntry?: string;
    readonly airgapEnabled?: boolean;
  } = {},
) {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  const runtime = {
    client: { api },
  } as unknown as TeamHubRuntime;
  const view = render(
    <MemoryRouter
      initialEntries={[options.initialEntry ?? "/settings/channels"]}
    >
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <AirgapProvider
            initialState={{
              enabled: Boolean(options.airgapEnabled),
              blockedCount: 0,
              enforcement: {
                desktop: "inactive",
                daemon: "inactive",
                teamhub: "inactive",
                nodeServices: "inactive",
              },
            }}
          >
            <ChannelsSettingsPage />
          </AirgapProvider>
        </TeamHubRuntimeProvider>
      </QueryClientProvider>
    </MemoryRouter>,
  );
  return { ...view, queryClient };
}

describe("DiscordChannelCard on ChannelsSettingsPage", () => {
  it("guides setup with highlighted Message Content Intent step, tests Bot Token, saves without leaking token to MutationCache/localStorage, and displays pairing code", async () => {
    let savedBinding: Record<string, unknown> | undefined;
    const expiresAt = new Date(Date.now() + 9 * 60_000 + 30_000).toISOString();
    const secretToken = [
      "synthetic-bot-id-token",
      "test-ts",
      "SecretDiscordBotTokenForTest999",
    ].join(".");

    const api = {
      GET: vi.fn(async () => ({
        data: {
          available: true,
          supported_providers: ["wechat", "telegram", "discord"],
          bindings: savedBinding ? [savedBinding] : [],
        },
      })),
      POST: vi.fn(async (path: string) => {
        if (path === "/v0/channels/{provider}/test") {
          return {
            data: {
              ok: true,
              bot_id: "123456789012345678",
              bot_username: "lingerx_discord_bot",
              display_label: "LingerX Discord",
            },
          };
        }
        return { data: {} };
      }),
      PUT: vi.fn(async (path: string) => {
        if (path === "/v0/channels/{provider}/config") {
          savedBinding = {
            id: "imc_dc_1",
            provider: "discord",
            enabled: true,
            bot_username: "lingerx_discord_bot",
            display_label: "LingerX Discord",
            pairing_active: true,
            pairing_expires_at: expiresAt,
            pairing_attempts_remaining: 5,
            runtime_status: "connected",
          };
          return {
            data: {
              binding: savedBinding,
              pairing_code: "XYZ789",
              pairing_expires_at: expiresAt,
            },
          };
        }
        return { data: {} };
      }),
      PATCH: vi.fn(),
      DELETE: vi.fn(),
    };

    const { queryClient } = renderDiscordChannelsPage(api, {
      initialEntry: "/settings/channels?open=discord",
    });

    // 3-step guide with Discord Developer Portal link and highlighted Message Content Intent step.
    expect(
      await screen.findByText("Create a bot & copy Bot Token"),
    ).toBeVisible();
    expect(screen.getByText("Enable Message Content Intent")).toBeVisible();
    expect(screen.getByText("Required")).toBeVisible();
    expect(
      screen.getByRole("link", { name: /Open Discord Developer Portal/i }),
    ).toHaveAttribute("href", "https://discord.com/developers/applications");

    const discordForm = within(await screen.findByTestId("discord-token-form"));
    const tokenInput = discordForm.getByLabelText("Bot Token");
    expect(tokenInput).toHaveAttribute("type", "password");
    await waitFor(() => expect(tokenInput).toBeEnabled());

    fireEvent.click(
      discordForm.getByRole("button", { name: "Show Bot Token" }),
    );
    expect(tokenInput).toHaveAttribute("type", "text");

    fireEvent.change(tokenInput, { target: { value: secretToken } });
    fireEvent.click(
      discordForm.getByRole("button", { name: "Test connection" }),
    );
    expect(
      await discordForm.findByText("Verified bot @lingerx_discord_bot"),
    ).toBeVisible();
    expect(api.POST).toHaveBeenCalledWith("/v0/channels/{provider}/test", {
      params: { path: { provider: "discord" } },
      body: { credentials: { bot_token: secretToken } },
    });

    fireEvent.click(
      discordForm.getByRole("button", { name: "Save & generate pairing code" }),
    );
    expect(await screen.findByTestId("discord-pairing-code")).toHaveTextContent(
      "XYZ 789",
    );
    expect(screen.getByText(/Expires in \d+:\d{2}/)).toBeVisible();

    // Plaintext Bot Token MUST NEVER leak into TanStack MutationCache or localStorage.
    const serializedMutations = JSON.stringify(
      queryClient
        .getMutationCache()
        .getAll()
        .map((m) => ({ variables: m.state.variables, data: m.state.data })),
    );
    expect(serializedMutations).not.toContain(secretToken);
    const localStorageDump = Object.keys(window.localStorage ?? {})
      .map((k) => `${k}=${String(window.localStorage?.getItem?.(k) ?? "")}`)
      .join("\n");
    expect(localStorageDump).not.toContain(secretToken);
  });

  it("surfaces dedicated 4014 Message Content Intent diagnostic even before pairing and Air-Gapped Mode paused status", async () => {
    const nowIso = new Date().toISOString();
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const runtime = {
      client: {
        api: {
          GET: vi.fn(),
          POST: vi.fn(),
          PUT: vi.fn(),
          PATCH: vi.fn(),
          DELETE: vi.fn(),
        },
      },
    } as unknown as TeamHubRuntime;

    const { unmount } = render(
      <MemoryRouter>
        <QueryClientProvider client={queryClient}>
          <TeamHubRuntimeProvider runtime={runtime}>
            <AirgapProvider
              initialState={{
                enabled: false,
                blockedCount: 0,
                enforcement: {
                  desktop: "inactive",
                  daemon: "inactive",
                  teamhub: "inactive",
                  nodeServices: "inactive",
                },
              }}
            >
              <DiscordChannelCard
                available
                binding={{
                  id: "imc_dc_4014",
                  provider: "discord",
                  enabled: true,
                  bot_username: "intent_bot",
                  pairing_active: true,
                  runtime_status: "error",
                  runtime_error_code: "DISCORD_DISALLOWED_INTENTS",
                  created_at: nowIso,
                  updated_at: nowIso,
                }}
                defaultOpen
                loading={false}
              />
            </AirgapProvider>
          </TeamHubRuntimeProvider>
        </QueryClientProvider>
      </MemoryRouter>,
    );

    expect(screen.getByText("Error")).toBeVisible();
    expect(
      screen.getByText(
        /Message Content Intent is disabled \(close code 4014\)/,
      ),
    ).toBeVisible();
    unmount();

    // When Air-Gapped Mode turns ON, status badge clearly reports Paused (Air-Gapped).
    render(
      <MemoryRouter>
        <QueryClientProvider client={queryClient}>
          <TeamHubRuntimeProvider runtime={runtime}>
            <AirgapProvider
              initialState={{
                enabled: true,
                blockedCount: 1,
                enforcement: {
                  desktop: "active",
                  daemon: "active",
                  teamhub: "active",
                  nodeServices: "active",
                },
              }}
            >
              <DiscordChannelCard
                available
                binding={{
                  id: "imc_dc_airgap",
                  provider: "discord",
                  enabled: true,
                  bot_username: "intent_bot",
                  remote_user_id: "222333444555666777",
                  runtime_status: "connected",
                  created_at: nowIso,
                  updated_at: nowIso,
                }}
                defaultOpen
                loading={false}
              />
            </AirgapProvider>
          </TeamHubRuntimeProvider>
        </QueryClientProvider>
      </MemoryRouter>,
    );

    expect(screen.getByText("Paused (Air-Gapped)")).toBeVisible();
    expect(
      screen.getByText(/Air-Gapped Mode is active.*Discord/i),
    ).toBeVisible();
  });

  it("supports paired owner management (pause, re-pair, disconnect) and gates visibility by supported_providers", async () => {
    let binding: Record<string, unknown> | undefined = {
      id: "imc_dc_paired",
      provider: "discord",
      enabled: true,
      bot_username: "lingerx_discord_bot",
      remote_user_id: "222333444555666777",
      remote_display_name: "@owner_dc",
      runtime_status: "connected",
    };

    const api = {
      GET: vi.fn(async () => ({
        data: {
          available: true,
          supported_providers: ["discord"],
          bindings: binding ? [binding] : [],
        },
      })),
      POST: vi.fn(async (path: string) => {
        if (path === "/v0/channels/{provider}/pairing-code") {
          const expiresAt = new Date(Date.now() + 600_000).toISOString();
          binding = {
            id: "imc_dc_rotated",
            provider: "discord",
            enabled: true,
            bot_username: "lingerx_discord_bot",
            pairing_active: true,
            pairing_expires_at: expiresAt,
            pairing_attempts_remaining: 5,
            runtime_status: "starting",
          };
          return {
            data: {
              binding,
              pairing_code: "DEF456",
              pairing_expires_at: expiresAt,
            },
          };
        }
        return { data: {} };
      }),
      PUT: vi.fn(),
      PATCH: vi.fn(async () => {
        binding = {
          ...binding!,
          enabled: false,
          runtime_status: "disconnected",
        };
        return { data: binding };
      }),
      DELETE: vi.fn(async () => {
        binding = undefined;
        return {};
      }),
    };

    renderDiscordChannelsPage(api, {
      initialEntry: "/settings/channels?open=discord",
    });

    expect(
      await screen.findByText("@owner_dc (222333444555666777)"),
    ).toBeVisible();
    expect(
      screen.queryByRole("switch", { name: "Use Telegram" }),
    ).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole("switch", { name: "Use Discord" }));
    await waitFor(() =>
      expect(api.PATCH).toHaveBeenCalledWith("/v0/channels/{provider}", {
        params: { path: { provider: "discord" } },
        body: { enabled: false },
      }),
    );

    fireEvent.click(
      screen.getAllByRole("button", { name: /Discord/i, expanded: false })[0]!,
    );
    fireEvent.click(screen.getByRole("button", { name: "Re-pair" }));
    expect(await screen.findByTestId("discord-pairing-code")).toHaveTextContent(
      "DEF 456",
    );

    fireEvent.click(screen.getByRole("button", { name: "Disconnect" }));
    fireEvent.click(screen.getByRole("button", { name: "Disconnect channel" }));
    await waitFor(() =>
      expect(api.DELETE).toHaveBeenCalledWith("/v0/channels/{provider}", {
        params: { path: { provider: "discord" } },
      }),
    );
  });

  it("provides complete zh-CN translations for every discordChannel message key", () => {
    const zhSection: Record<string, string> = zhCN.discordChannel;
    expect(zhSection).toBeDefined();
    for (const key of Object.keys(discordChannelMessages)) {
      expect(
        zhSection[key]?.trim(),
        `missing zh-CN key discordChannel.${key}`,
      ).toBeTruthy();
    }
    expect(zhSection.errorDisallowedIntents).toContain("4014");
    expect(zhSection.guideStep2Description).toContain("Message Content Intent");
  });
});
