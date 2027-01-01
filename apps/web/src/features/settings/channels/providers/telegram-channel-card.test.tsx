import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { MemoryRouter, Route, Routes } from "react-router";
import { describe, expect, it, vi } from "vitest";

import { InterfaceContext } from "@/features/rooms/interface-mode/workspace-context";
import {
  TeamHubRuntimeProvider,
  type TeamHubRuntime,
} from "@/features/teamhub/teamhub-runtime";

import { ChannelsSettingsPage } from "../../channels-settings-page";
import { SettingsLayout } from "../../settings-page";
import { TelegramChannelCard } from "./telegram-channel-card";

function renderChannelsPage(
  api: Record<string, ReturnType<typeof vi.fn>>,
  initialEntry = "/settings/channels",
) {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  const runtime = {
    client: { api },
  } as unknown as TeamHubRuntime;
  const view = render(
    <MemoryRouter initialEntries={[initialEntry]}>
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <ChannelsSettingsPage />
        </TeamHubRuntimeProvider>
      </QueryClientProvider>
    </MemoryRouter>,
  );
  return { ...view, queryClient };
}

describe("TelegramChannelCard on ChannelsSettingsPage", () => {
  it.each(["telegram", "wechat"])(
    "drops the %s disconnect confirmation when its binding changes",
    async (provider) => {
      const data = (id: string) => ({
        available: true,
        supported_providers: [provider],
        bindings: [
          {
            id,
            provider,
            enabled: true,
            remote_user_id: id,
            runtime_status: "connected",
          },
        ],
      });
      const api = {
        GET: vi.fn(async () => ({ data: data("initial") })),
        DELETE: vi.fn(),
      };
      const { queryClient } = renderChannelsPage(
        api,
        `/settings/channels?open=${provider}`,
      );
      fireEvent.click(
        await screen.findByRole("button", { name: "Disconnect" }),
      );
      expect(screen.getByRole("dialog")).toBeVisible();
      const update = (id: string) =>
        queryClient.setQueryData(["teamhub", "im-channels"], data(id));
      update("replacement");
      await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
      update("initial");
      await screen.findAllByText("initial");
      expect(screen.queryByRole("dialog")).toBeNull();
      expect(api.DELETE).not.toHaveBeenCalled();
    },
  );

  it("guides setup in 3 steps, tests Bot Token, saves and shows 6-char pairing code with countdown", async () => {
    let savedBinding: Record<string, unknown> | undefined;
    const expiresAt = new Date(Date.now() + 9 * 60_000 + 30_000).toISOString();

    const api = {
      GET: vi.fn(async () => ({
        data: {
          available: true,
          supported_providers: ["wechat", "telegram"],
          bindings: savedBinding ? [savedBinding] : [],
        },
      })),
      POST: vi.fn(async (path: string) => {
        if (path === "/v0/channels/{provider}/test") {
          return {
            data: {
              ok: true,
              bot_id: "123456",
              bot_username: "my_lingerx_bot",
              display_label: "My LingerX Bot",
            },
          };
        }
        return { data: {} };
      }),
      PUT: vi.fn(async (path: string) => {
        if (path === "/v0/channels/{provider}/config") {
          savedBinding = {
            id: "imc_tg_1",
            provider: "telegram",
            enabled: true,
            bot_username: "my_lingerx_bot",
            display_label: "My LingerX Bot",
            pairing_active: true,
            pairing_expires_at: expiresAt,
            pairing_attempts_remaining: 5,
            runtime_status: "connected",
          };
          return {
            data: {
              binding: savedBinding,
              pairing_code: "KLM789",
              pairing_expires_at: expiresAt,
            },
          };
        }
        return { data: {} };
      }),
      PATCH: vi.fn(),
      DELETE: vi.fn(),
    };

    const { queryClient } = renderChannelsPage(
      api,
      "/settings/channels?open=telegram",
    );

    // 3-step beginner guide visible.
    expect(await screen.findByText("30-second setup guide")).toBeVisible();
    expect(screen.getByText("Open @BotFather in Telegram")).toBeVisible();
    expect(
      screen.getByRole("link", { name: /Open @BotFather/i }),
    ).toHaveAttribute("href", "https://t.me/BotFather");

    const tokenInput = screen.getByLabelText("Bot Token");
    expect(tokenInput).toHaveAttribute("type", "password");
    await waitFor(() => expect(tokenInput).toBeEnabled());

    // Toggle visibility button works.
    fireEvent.click(screen.getByRole("button", { name: "Show Bot Token" }));
    expect(tokenInput).toHaveAttribute("type", "text");

    fireEvent.change(tokenInput, {
      target: { value: "123456:AAH_test_bot_token_12345" },
    });

    // Click Test connection.
    fireEvent.click(screen.getByRole("button", { name: "Test connection" }));
    expect(
      await screen.findByText("Verified bot @my_lingerx_bot"),
    ).toBeVisible();
    expect(api.POST).toHaveBeenCalledWith("/v0/channels/{provider}/test", {
      params: { path: { provider: "telegram" } },
      body: { credentials: { bot_token: "123456:AAH_test_bot_token_12345" } },
    });

    // Save & generate pairing code -> wipes token and displays 6-char code + countdown.
    fireEvent.click(
      screen.getByRole("button", { name: "Save & generate pairing code" }),
    );
    expect(
      await screen.findByTestId("telegram-pairing-code"),
    ).toHaveTextContent("KLM 789");
    expect(
      screen.getByRole("link", { name: /Open @my_lingerx_bot in Telegram/i }),
    ).toHaveAttribute("href", "https://t.me/my_lingerx_bot");
    expect(screen.getByText(/Expires in \d+:\d{2}/)).toBeVisible();

    // P1-9: Plaintext Bot Token MUST NEVER be cached in TanStack Query MutationCache variables or data.
    const serializedMutations = JSON.stringify(
      queryClient
        .getMutationCache()
        .getAll()
        .map((m) => ({
          variables: m.state.variables,
          data: m.state.data,
        })),
    );
    expect(serializedMutations).not.toContain(
      "123456:AAH_test_bot_token_12345",
    );
  });

  it("displays paired owner state and supports re-pair, pause toggle, and disconnect", async () => {
    let binding: Record<string, unknown> | undefined = {
      id: "imc_tg_paired",
      provider: "telegram",
      enabled: true,
      bot_username: "my_lingerx_bot",
      display_label: "My LingerX Bot",
      remote_user_id: "777001",
      remote_display_name: "@alice",
      runtime_status: "connected",
    };

    const api = {
      GET: vi.fn(async () => ({
        data: {
          available: true,
          supported_providers: ["wechat", "telegram"],
          bindings: binding ? [binding] : [],
        },
      })),
      POST: vi.fn(async (path: string) => {
        if (path === "/v0/channels/{provider}/pairing-code") {
          const expiresAt = new Date(Date.now() + 600_000).toISOString();
          binding = {
            id: "imc_tg_rotated",
            provider: "telegram",
            enabled: true,
            bot_username: "my_lingerx_bot",
            pairing_active: true,
            pairing_expires_at: expiresAt,
            pairing_attempts_remaining: 5,
            runtime_status: "starting",
          };
          return {
            data: {
              binding,
              pairing_code: "PQR456",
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

    renderChannelsPage(api, "/settings/channels?open=telegram");

    expect(await screen.findByText("@alice (777001)")).toBeVisible();
    const toggle = screen.getByRole("switch", { name: "Use Telegram" });
    expect(toggle).toBeChecked();

    // Pause toggle calls PATCH.
    fireEvent.click(toggle);
    await waitFor(() =>
      expect(api.PATCH).toHaveBeenCalledWith("/v0/channels/{provider}", {
        params: { path: { provider: "telegram" } },
        body: { enabled: false },
      }),
    );

    // Re-expand and trigger Re-pair -> rotates binding and shows new pairing code.
    fireEvent.click(
      screen.getAllByRole("button", { name: /Telegram/i, expanded: false })[0]!,
    );
    fireEvent.click(screen.getByRole("button", { name: "Re-pair" }));
    expect(
      await screen.findByTestId("telegram-pairing-code"),
    ).toHaveTextContent("PQR 456");

    // Disconnect clears binding after two-step confirmation.
    fireEvent.click(screen.getByRole("button", { name: "Disconnect" }));
    fireEvent.click(screen.getByRole("button", { name: "Disconnect channel" }));
    await waitFor(() =>
      expect(api.DELETE).toHaveBeenCalledWith("/v0/channels/{provider}", {
        params: { path: { provider: "telegram" } },
      }),
    );
  });

  it("exposes Channels directly in Simple Mode essential settings navigation", () => {
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const api = {
      GET: vi.fn(async () => ({ data: { items: [] } })),
    };
    const runtime = {
      client: { api },
    } as unknown as TeamHubRuntime;

    render(
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <MemoryRouter initialEntries={["/t/ten_1/settings/channels"]}>
            <InterfaceContext
              value={
                {
                  simple: true,
                  setSimple: vi.fn(),
                  expertMode: false,
                  setExpertMode: vi.fn(),
                  rooms: [],
                  tenantId: "ten_1",
                } as never
              }
            >
              <Routes>
                <Route
                  path="/t/:tenantId/settings"
                  element={<SettingsLayout />}
                >
                  <Route
                    path="channels"
                    element={<p>Channels route ready</p>}
                  />
                </Route>
              </Routes>
            </InterfaceContext>
          </MemoryRouter>
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    expect(screen.getByTestId("everyday-settings-nav")).toBeVisible();
    expect(
      screen.getByRole("link", { name: "Phone & Channels" }),
    ).toBeVisible();
    expect(screen.getByText("Channels route ready")).toBeVisible();
  });

  it("gates provider cards strictly by supported_providers even when existing bindings are present (P2-4)", async () => {
    const weChatOnlyApi = {
      GET: vi.fn(async () => ({
        data: {
          available: true,
          supported_providers: ["wechat"],
          bindings: [
            {
              id: "imc_tg_legacy",
              provider: "telegram",
              enabled: true,
              bot_username: "legacy_bot",
              remote_user_id: "777001",
              runtime_status: "connected",
            },
          ],
        },
      })),
    };

    const view1 = renderChannelsPage(
      weChatOnlyApi,
      "/settings/channels?open=telegram",
    );
    expect(
      await screen.findByRole("switch", { name: "Use WeChat" }),
    ).toBeVisible();
    expect(
      screen.queryByRole("switch", { name: "Use Telegram" }),
    ).not.toBeInTheDocument();
    expect(screen.queryByText("@legacy_bot")).not.toBeInTheDocument();
    view1.unmount();

    const telegramOnlyApi = {
      GET: vi.fn(async () => ({
        data: {
          available: true,
          supported_providers: ["telegram"],
          bindings: [
            {
              id: "imc_wx_legacy",
              provider: "wechat",
              enabled: true,
              remote_user_id: "legacy@im.wechat",
              runtime_status: "connected",
            },
          ],
        },
      })),
    };

    renderChannelsPage(telegramOnlyApi, "/settings/channels?open=wechat");
    expect(
      await screen.findByRole("switch", { name: "Use Telegram" }),
    ).toBeVisible();
    expect(
      screen.queryByRole("switch", { name: "Use WeChat" }),
    ).not.toBeInTheDocument();
    expect(screen.queryByText("legacy@im.wechat")).not.toBeInTheDocument();
  });

  it("clears the pairing countdown interval once expired and prompts for a new code when unclaimed without active challenge (P2-3, P1-3)", async () => {
    vi.useFakeTimers();
    try {
      const baseNow = new Date("2026-12-15T10:00:00.000Z").getTime();
      vi.setSystemTime(baseNow);
      const expiresAt = new Date(baseNow + 2_000).toISOString();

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

      const { rerender, unmount } = render(
        <MemoryRouter>
          <QueryClientProvider client={queryClient}>
            <TeamHubRuntimeProvider runtime={runtime}>
              <TelegramChannelCard
                available
                binding={{
                  id: "imc_tg_timer",
                  provider: "telegram",
                  enabled: true,
                  bot_username: "timer_bot",
                  pairing_active: true,
                  pairing_expires_at: expiresAt,
                  pairing_attempts_remaining: 5,
                  runtime_status: "connected",
                  created_at: new Date(baseNow).toISOString(),
                  updated_at: new Date(baseNow).toISOString(),
                }}
                defaultOpen
                loading={false}
              />
            </TeamHubRuntimeProvider>
          </QueryClientProvider>
        </MemoryRouter>,
      );

      expect(screen.getByTestId("telegram-pairing-panel")).toBeVisible();
      // Exactly 1 active countdown interval while code has remaining time.
      expect(vi.getTimerCount()).toBe(1);

      // Advance past expiry -> countdown interval MUST be cleared (0 active timers!).
      await act(async () => {
        await vi.advanceTimersByTimeAsync(3_000);
      });
      expect(
        screen.getByText("Pairing code expired. Generate a new code to pair."),
      ).toBeVisible();
      expect(vi.getTimerCount()).toBe(0);

      // Unclaimed binding after pause/re-enable (pairing_active=false, no expiry) shows clear codeNeeded prompt.
      rerender(
        <MemoryRouter>
          <QueryClientProvider client={queryClient}>
            <TeamHubRuntimeProvider runtime={runtime}>
              <TelegramChannelCard
                available
                binding={{
                  id: "imc_tg_rotated_unclaimed",
                  provider: "telegram",
                  enabled: true,
                  bot_username: "timer_bot",
                  pairing_active: false,
                  runtime_status: "starting",
                  created_at: new Date(baseNow).toISOString(),
                  updated_at: new Date(baseNow).toISOString(),
                }}
                defaultOpen
                loading={false}
              />
            </TeamHubRuntimeProvider>
          </QueryClientProvider>
        </MemoryRouter>,
      );
      expect(screen.getByText("Needs pairing code")).toBeVisible();
      expect(
        screen.getByText(
          "No active pairing code. Generate a new code to pair your Telegram account.",
        ),
      ).toBeVisible();
      expect(vi.getTimerCount()).toBe(0);
      unmount();
    } finally {
      vi.useRealTimers();
    }
  });

  it("renders safely when bot_username is a non-string value", async () => {
    const api = {
      GET: vi.fn(async () => ({
        data: {
          available: true,
          supported_providers: ["telegram"],
          bindings: [
            {
              id: "imc_tg_num_user",
              provider: "telegram",
              enabled: true,
              bot_username: 12345,
              pairing_active: false,
              runtime_status: "connected",
            },
          ],
        },
      })),
    };

    renderChannelsPage(api, "/settings/channels?open=telegram");
    expect(
      await screen.findByRole("switch", { name: "Use Telegram" }),
    ).toBeVisible();
    expect(screen.queryByRole("link", { name: /Open @12345/i })).toBeNull();
  });
});
