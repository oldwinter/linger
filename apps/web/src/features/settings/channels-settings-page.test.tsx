import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { MemoryRouter, Route, Routes } from "react-router";
import { describe, expect, it, vi } from "vitest";

import { InterfaceContext } from "@/features/rooms/interface-mode/workspace-context";
import { TeamHubError } from "@/features/teamhub/teamhub-error";
import {
  TeamHubRuntimeProvider,
  type TeamHubRuntime,
} from "@/features/teamhub/teamhub-runtime";

import * as clipboard from "@/lib/clipboard";

import { ChannelsSettingsPage } from "./channels-settings-page";

function renderPage(
  api: Record<string, ReturnType<typeof vi.fn>>,
  initialEntry = "/settings/channels",
  items: object[] = [],
) {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  const runtime = {
    client: { api, listTenantLocalComputers: async () => ({ items }) },
  } as unknown as TeamHubRuntime;
  return render(
    <MemoryRouter initialEntries={[initialEntry]}>
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <Routes>
            <Route
              path="/t/:tenantId/settings/channels"
              element={<ChannelsSettingsPage />}
            />
            <Route
              path="/settings/channels"
              element={<ChannelsSettingsPage />}
            />
          </Routes>
        </TeamHubRuntimeProvider>
      </QueryClientProvider>
    </MemoryRouter>,
  );
}

describe("ChannelsSettingsPage", () => {
  it.each([
    ["", "offline", "other"],
    ["", "online", "bound"],
    ["?open=plugin.demo.chat&computer=other", "online", "other"],
  ])(
    "turns a paused channel on for %s with its Computer %s",
    async (query, status, expected) => {
      const channel = (id: string) => ({
        id,
        source: "local",
        enabled: true,
        fingerprint: id + "-fp",
        channels: [{ id: "chat", name: id, status: "pairable" }],
      });
      const api = {
        GET: vi.fn(async () => ({
          data: {
            available: true,
            supported_providers: [],
            bindings: [
              {
                id: "binding",
                provider: "plugin.demo.chat",
                computer_id: "bound",
                fingerprint: "previous-package",
                enabled: false,
                runtime_status: "disconnected",
              },
            ],
          },
        })),
        POST: vi.fn(async () => ({
          data: {
            pairing_id: "p",
            status: "failed",
            provider: "plugin.demo.chat",
          },
        })),
        PATCH: vi.fn(async () => ({ data: {} })),
      };
      renderPage(api, "/t/test/settings/channels" + query, [
        {
          computer_id: "other",
          status: "online",
          local_plugins: [channel("demo")],
        },
        { computer_id: "bound", status, local_plugins: [channel("demo")] },
        {
          computer_id: "third",
          status: "online",
          local_plugins: [channel("separate")],
        },
      ]);
      expect(
        await screen.findByRole("switch", { name: "Use separate" }),
      ).toBeEnabled();
      fireEvent.click(screen.getByRole("switch", { name: "Use demo" }));
      if (expected === "bound") {
        // The Computer decides whether an updated plugin keeps its login.
        await waitFor(() =>
          expect(api.PATCH).toHaveBeenCalledWith("/v0/channels/{provider}", {
            params: { path: { provider: "plugin.demo.chat" } },
            body: { enabled: true },
          }),
        );
        expect(api.POST).not.toHaveBeenCalled();
        return;
      }
      await waitFor(() =>
        expect(api.POST).toHaveBeenCalledWith(
          "/v0/channels/{provider}/pairings",
          expect.objectContaining({
            params: {
              path: { provider: "plugin.demo.chat" },
              query: {
                computer_id: expected,
                fingerprint: "demo-fp",
                language: "en",
              },
            },
          }),
        ),
      );
    },
  );

  it("renders the plugin view and submits only the selected opaque response", async () => {
    await import("@/components/ui/select-popup");
    vi.useFakeTimers();
    try {
      const view = (status: string, ...parts: object[]) => ({
        data: {
          pairing_id: "sample",
          provider: "sample",
          status,
          challenge: { type: "view", components: parts },
        },
      });
      const choice = {
        type: "confirm",
        label: "Continue?",
        value: "Target",
        options: [
          { label: "Use", value: "opaque-a" },
          { label: "Skip", value: "opaque-b" },
        ],
      };
      const steps = [
        view("waiting", {
          type: "notice",
          label: "Try another account",
          tone: "error",
        }),
        view("waiting_action", choice),
        view("waiting_action", {
          ...choice,
          options: [
            { label: "Use", value: "opaque-c" },
            { label: "Skip", value: "opaque-d" },
          ],
        }),
      ];
      const api = {
        GET: vi.fn(async (path: string) =>
          path.includes("/pairings/")
            ? steps.shift()
            : {
                data: {
                  available: true,
                  supported_providers: ["sample"],
                  bindings: [],
                },
              },
        ),
        POST: vi
          .fn()
          .mockResolvedValueOnce(
            view(
              "waiting",
              { type: "qr", value: "linked" },
              {
                type: "notice",
                label: "Default",
                translations: { en: "Scan here", "en-US": "Scan here" },
              },
            ),
          )
          .mockResolvedValueOnce(
            view("waiting", { type: "notice", label: "Waiting" }),
          )
          .mockResolvedValueOnce(
            view("waiting_action", {
              type: "select",
              label: "Workspace",
              options: [{ label: "Design", value: "ws-1" }],
            }),
          )
          .mockResolvedValueOnce(
            view("waiting_action", {
              type: "input",
              label: "Access token",
              secret: true,
            }),
          )
          .mockRejectedValueOnce(new Error("Offline"))
          .mockResolvedValueOnce({
            data: {
              pairing_id: "sample",
              provider: "sample",
              status: "confirmed",
            },
          }),
      };
      renderPage(api);
      const advance = (ms: number) =>
        act(async () => {
          await vi.advanceTimersByTimeAsync(ms);
        });
      const click = async (name: string) => {
        fireEvent.click(screen.getByRole("button", { name }));
        await advance(0);
      };
      await advance(0);
      fireEvent.click(screen.getByRole("switch", { name: "Use sample" }));
      await advance(0);
      expect(
        screen.getByRole("img", { name: "sample pairing QR code" }),
      ).toBeVisible();
      expect(screen.getByText("Scan here")).toBeVisible();
      await advance(1600);
      expect(screen.queryByRole("img")).toBeNull();
      expect(screen.getByText("Try another account")).toBeVisible();
      await advance(1600);
      expect(screen.getByText("Target")).toBeVisible();
      await click("Skip");
      expect(screen.getByText("Waiting")).toBeVisible();
      await advance(1600);
      await click("Use");
      fireEvent.click(screen.getByRole("combobox", { name: "Workspace" }));
      await advance(0);
      fireEvent.click(screen.getByRole("option", { name: "Design" }));
      await click("Continue");
      const input = screen.getByLabelText("Access token");
      expect(input).toHaveAttribute("type", "password");
      expect(input).toHaveValue("");
      fireEvent.change(input, { target: { value: "  local-test-input  " } });
      await click("Continue");
      expect(input).toHaveValue("  local-test-input  ");
      await click("Continue");
      expect(
        api.POST.mock.calls.slice(1).map((call) => call[1].body.verify_code),
      ).toEqual([
        "opaque-b",
        "opaque-c",
        "ws-1",
        "  local-test-input  ",
        "  local-test-input  ",
      ]);
      expect(screen.queryByLabelText("Access token")).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it("renders an unknown server plugin and its browser challenge without opening it automatically", async () => {
    const api = {
      GET: vi.fn(async () => ({
        data: {
          available: true,
          supported_providers: ["sample"],
          plugins: [
            {
              id: "sample",
              name: "Test Inbox",
              capabilities: ["text", "file"],
              max_text_chars: 1024,
            },
          ],
          bindings: [],
        },
      })),
      POST: vi.fn(async () => ({
        data: {
          pairing_id: "session",
          provider: "sample",
          status: "waiting_browser",
          challenge: { type: "url", value: "https://example.org/login" },
        },
      })),
    };
    renderPage(api);
    fireEvent.click(
      await screen.findByRole("switch", { name: "Use Test Inbox" }),
    );
    expect(
      await screen.findByRole("link", { name: /example.org/ }),
    ).toHaveAttribute("href", "https://example.org/login");
    expect(screen.queryByRole("img")).toBeNull();
    expect(screen.queryByText("WeChat")).toBeNull();
  });
  it("shows both WeChat and iMessage cards together on desktop and lets users pair WeChat via QR", async () => {
    const win = window as unknown as { lingerDesktop?: unknown };
    const previous = Object.getOwnPropertyDescriptor(win, "lingerDesktop");
    win.lingerDesktop = {
      imessage: {
        getStatus: vi.fn(async () => ({
          enabled: true,
          handles: ["me@icloud.com"],
          runtime: "ready",
          fullDisk: "granted",
          messagesAutomation: "granted",
          iMessageSignedIn: "yes",
          iMessageAccount: "mac@icloud.com",
          ready: true,
          bridge: "running",
        })),
        onStatus: vi.fn(() => () => {}),
        set: vi.fn(),
        act: vi.fn(),
      },
    };
    const api = {
      GET: vi.fn(async () => ({
        data: {
          available: true,
          supported_providers: ["wechat"],
          plugins: [
            {
              id: "wechat",
              name: "WeChat",
              capabilities: ["text"],
              max_text_chars: 3800,
            },
          ],
          bindings: [],
        },
      })),
      POST: vi.fn(async () => ({
        data: {
          pairing_id: "pair_1",
          provider: "wechat",
          status: "waiting_scan",
          qr_code_url: "https://ilinkai.weixin.qq.com/qr/test",
        },
      })),
      PATCH: vi.fn(),
      DELETE: vi.fn(),
    };
    try {
      renderPage(api);
      expect(
        await screen.findByRole("heading", { name: "Channels" }),
      ).toBeVisible();
      expect(screen.getByText("WeChat")).toBeVisible();
      expect(
        await screen.findByRole("switch", { name: "Use iMessage" }),
      ).toBeChecked();
      expect(screen.getByText("mac@icloud.com")).toBeVisible();

      const expand = screen.getAllByRole("button", {
        name: /iMessage/i,
        expanded: false,
      })[0]!;
      fireEvent.click(expand);
      expect(expand).toHaveAttribute("aria-expanded", "true");
      expect(screen.getByText("me@icloud.com")).toBeInTheDocument();

      expect(screen.queryByRole("button", { name: "Connect" })).toBeNull();
      expect(screen.queryAllByRole("button", { name: /WeChat/i })).toEqual([]);

      const weChatSwitch = screen.getByRole("switch", { name: "Use WeChat" });
      expect(weChatSwitch).not.toBeChecked();
      await waitFor(() => expect(weChatSwitch).toBeEnabled());
      fireEvent.click(weChatSwitch);
      expect(
        await screen.findByRole("dialog", { name: "Connect WeChat" }),
      ).toBeVisible();
      expect(
        await screen.findByRole("img", { name: "WeChat pairing QR code" }),
      ).toBeVisible();
    } finally {
      if (previous) Object.defineProperty(win, "lingerDesktop", previous);
      else delete win.lingerDesktop;
    }
  });

  it("shows connected WeChat details and supports toggling and disconnecting", async () => {
    let enabled = true;
    const api = {
      GET: vi.fn(async () => ({
        data: {
          available: true,
          supported_providers: ["wechat"],
          plugins: [
            {
              id: "wechat",
              name: "WeChat",
              capabilities: ["text"],
              max_text_chars: 3800,
            },
          ],
          bindings: [
            {
              id: "imc_1",
              provider: "wechat",
              enabled,
              runtime_status: enabled ? "connected" : "disconnected",
              linked_account_id: "bot_9@im.bot",
              remote_user_id: "u_123@im.wechat",
            },
          ],
        },
      })),
      POST: vi.fn(),
      PATCH: vi.fn(async () => {
        enabled = false;
        return {
          data: {
            id: "imc_1",
            provider: "wechat",
            enabled: false,
            runtime_status: "disconnected",
            remote_user_id: "u_123@im.wechat",
          },
        };
      }),
      DELETE: vi.fn(async () => ({})),
    };

    renderPage(api);
    expect(await screen.findByText("Connected")).toBeVisible();
    const toggle = screen.getByRole("switch", { name: "Use WeChat" });
    expect(toggle).toBeChecked();

    const expand = screen.getAllByRole("button", {
      name: /WeChat/i,
      expanded: false,
    })[0]!;
    fireEvent.click(expand);
    expect(expand).toHaveAttribute("aria-expanded", "true");
    expect(expand).toHaveTextContent("bot_9@im.bot");
    for (const [label, id] of [
      ["Another Me's account", "bot_9@im.bot"],
      ["Only accepts messages from", "u_123@im.wechat"],
    ])
      expect(screen.getByText(label!).nextElementSibling).toHaveTextContent(
        id!,
      );

    fireEvent.click(screen.getByRole("button", { name: "Disconnect" }));
    fireEvent.click(screen.getByRole("button", { name: "Disconnect channel" }));
    await waitFor(() =>
      expect(api.DELETE).toHaveBeenCalledWith("/v0/channels/{provider}", {
        params: { path: { provider: "wechat" } },
      }),
    );

    fireEvent.click(toggle);
    await waitFor(() =>
      expect(api.PATCH).toHaveBeenCalledWith("/v0/channels/{provider}", {
        params: { path: { provider: "wechat" } },
        body: { enabled: false },
      }),
    );
    // Paused WeChat collapses on toggle-off but keeps its expand trigger so
    // the accounts, Reconnect, and Disconnect remain accessible while paused.
    await waitFor(() =>
      expect(
        screen.getAllByRole("button", { name: /WeChat/i, expanded: false }),
      ).not.toHaveLength(0),
    );
    fireEvent.click(
      screen.getAllByRole("button", { name: /WeChat/i, expanded: false })[0]!,
    );
    expect(screen.getByRole("button", { name: "Disconnect" })).toBeVisible();
  });

  it.each(["view", "legacy"])(
    "keeps the QR, copy link and form together after an invalid code (%s)",
    async (format) => {
      const api = {
        GET: vi.fn(async () => ({
          data: {
            available: true,
            supported_providers: ["wechat"],
            plugins: [
              {
                id: "wechat",
                name: "WeChat",
                pairing_hint: "scan",
                capabilities: ["text"],
                max_text_chars: 3800,
              },
            ],
            bindings: [
              {
                id: "imc_paused",
                provider: "wechat",
                enabled: false,
                runtime_status: "disconnected",
                remote_user_id: "u_paused@im.wechat",
              },
            ],
          },
        })),
        POST: vi.fn(async () => ({
          data: {
            pairing_id: "pair_verify",
            provider: "wechat",
            status: "need_verify_code",
            qr_code_url: "https://ilinkai.weixin.qq.com/qr/verify",
            ...(format === "view"
              ? {
                  challenge: {
                    type: "view",
                    components: [
                      {
                        type: "qr",
                        value: "https://ilinkai.weixin.qq.com/qr/verify",
                      },
                      { type: "input" },
                    ],
                  },
                }
              : {}),
          },
        })),
        PATCH: vi.fn(async () => {
          throw new TeamHubError({
            code: "INTERNAL",
            message: "Failed",
            status: 500,
          });
        }),
        DELETE: vi.fn(),
      };

      renderPage(api);
      const toggle = await screen.findByRole("switch", { name: "Use WeChat" });
      await waitFor(() => expect(toggle).toBeEnabled());
      // Expand while paused to access Reconnect.
      const expand = screen.getAllByRole("button", {
        name: /WeChat/i,
        expanded: false,
      })[0]!;
      fireEvent.click(expand);
      expect(expand).toHaveAttribute("aria-expanded", "true");
      fireEvent.click(toggle);
      expect(
        await screen.findByText("Could not update channel. Try again."),
      ).toBeVisible();

      // Open Reconnect modal in need_verify_code state and submit a wrong code:
      // QR and verify-code form stay visible with inline error feedback.
      fireEvent.click(screen.getByRole("button", { name: "Reconnect" }));
      const codeInput = await screen.findByPlaceholderText("Verification code");
      expect(codeInput).toHaveAccessibleName(
        "Enter the verification code shown in WeChat:",
      );
      expect(
        screen.getByText(
          "Scan with WeChat on your phone to link to Another Me.",
        ),
      ).toBeVisible();
      const qr = screen.getByRole("img", { name: "WeChat pairing QR code" });
      expect(screen.getByRole("button", { name: "Copy link" })).toBeVisible();
      fireEvent.change(codeInput, { target: { value: "000000" } });
      api.POST.mockRejectedValueOnce(new Error("Network unavailable"));
      const verify = screen.getByRole("button", { name: "Verify" });
      fireEvent.click(verify);
      await waitFor(() => expect(verify).toBeEnabled());
      expect(codeInput).toHaveValue("000000");
      fireEvent.click(verify);
      expect(
        await screen.findByText("Invalid verification code. Try again."),
      ).toBeVisible();
      expect(screen.getByRole("img", { name: "WeChat pairing QR code" })).toBe(
        qr,
      );
      expect(screen.getByRole("button", { name: "Copy link" })).toBeVisible();
      const write = vi
        .spyOn(clipboard, "writeClipboardText")
        .mockResolvedValue(undefined);
      try {
        fireEvent.click(screen.getByRole("button", { name: "Copy link" }));
        expect(
          await screen.findByRole("button", { name: "Copied" }),
        ).toBeVisible();
        expect(write).toHaveBeenCalledWith(
          "https://ilinkai.weixin.qq.com/qr/verify",
        );
      } finally {
        write.mockRestore();
      }
      expect(codeInput).toHaveValue("");
      fireEvent.change(codeInput, { target: { value: "1" } });
      expect(
        screen.queryByText("Invalid verification code. Try again."),
      ).toBeNull();
    },
  );

  it("hides stale QR code when polling fails with 404 and stops polling", async () => {
    vi.useFakeTimers();
    try {
      let pollCalls = 0;
      const api = {
        GET: vi.fn((path: string) => {
          if (path === "/v0/channels/pairings/{pairingId}") {
            pollCalls += 1;
            return Promise.reject(
              new TeamHubError({
                code: "NOT_FOUND",
                message: "Pairing not found",
                status: 404,
              }),
            );
          }
          return Promise.resolve({
            data: {
              available: true,
              supported_providers: ["sample"],
              plugins: [
                {
                  id: "sample",
                  name: "Example",
                  pairing_hint: "scan",
                  capabilities: ["text"],
                  max_text_chars: 3800,
                },
              ],
              bindings: [],
            },
          });
        }),
        POST: vi.fn(async () => ({
          data: {
            pairing_id: "pair_live",
            provider: "sample",
            status: "waiting_scan",
            qr_code_url: "https://ilinkai.weixin.qq.com/qr/live",
          },
        })),
        PATCH: vi.fn(),
        DELETE: vi.fn(),
      };

      renderPage(api);
      await act(async () => {
        await vi.advanceTimersByTimeAsync(0);
      });
      fireEvent.click(screen.getByRole("switch", { name: "Use Example" }));
      await act(async () => {
        await vi.advanceTimersByTimeAsync(0);
      });
      expect(
        screen.getByRole("img", { name: "Example pairing QR code" }),
      ).toBeVisible();

      expect(
        screen.getByText(
          "Scan with Example on your phone to link to Another Me.",
        ),
      ).toBeVisible();
      expect(screen.queryByPlaceholderText("Verification code")).toBeNull();
      await act(async () => {
        await vi.advanceTimersByTimeAsync(1_600);
      });
      expect(pollCalls).toBe(1);
      // Dead QR code is hidden on failure so users cannot scan an expired/failed code.
      expect(
        screen.queryByRole("img", { name: "Example pairing QR code" }),
      ).toBeNull();
      expect(
        screen.getByText("Pairing failed. Refresh the QR code to try again."),
      ).toBeVisible();
      expect(
        screen.getByRole("button", { name: "Refresh QR code" }),
      ).toBeVisible();

      await act(async () => {
        await vi.advanceTimersByTimeAsync(10_000);
      });
      expect(pollCalls).toBe(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("renders safely when GET /v0/channels returns bindings: null from Go", async () => {
    const api = {
      GET: vi.fn(async () => ({
        data: {
          available: true,
          supported_providers: ["wechat"],
          bindings: null,
        },
      })),
      POST: vi.fn(),
      PATCH: vi.fn(),
      DELETE: vi.fn(),
    };

    renderPage(api);

    expect(
      await screen.findByRole("heading", { name: "Channels" }),
    ).toBeVisible();
    const weChatSwitch = screen.getByRole("switch", { name: "Use WeChat" });
    expect(weChatSwitch).not.toBeChecked();
    await waitFor(() => expect(weChatSwitch).toBeEnabled());
  });

  it("renders a fallback status badge for unknown runtime_status and locks double-click disconnect (#1447)", async () => {
    let resolveDelete!: () => void;
    const deleteFn = vi.fn(
      () =>
        new Promise<{ response: Response }>((resolve) => {
          resolveDelete = () =>
            resolve({ response: new Response(null, { status: 204 }) });
        }),
    );
    const api = {
      GET: vi.fn(async () => ({
        data: {
          available: true,
          supported_providers: ["wechat"],
          bindings: [
            {
              id: "imc_future",
              provider: "wechat",
              enabled: true,
              runtime_status: "reconnecting_backoff",
              remote_user_id: "u_future@im.wechat",
            },
          ],
        },
      })),
      POST: vi.fn(),
      PATCH: vi.fn(),
      DELETE: deleteFn,
    };

    renderPage(api);
    expect(await screen.findByText("Unknown status")).toBeVisible();

    const expand = screen.getAllByRole("button", {
      name: /WeChat/i,
      expanded: false,
    })[0]!;
    fireEvent.click(expand);
    const disconnectBtn = screen.getByRole("button", { name: "Disconnect" });
    fireEvent.click(disconnectBtn);
    const confirmDisconnectBtn = screen.getByRole("button", {
      name: "Disconnect channel",
    });
    fireEvent.click(confirmDisconnectBtn);
    fireEvent.click(confirmDisconnectBtn);
    await waitFor(() => expect(deleteFn).toHaveBeenCalledTimes(1));
    resolveDelete();
  });

  it("tucks unconnected Matrix and Mattermost behind a More channels disclosure in Everyday Mode", async () => {
    const api = {
      GET: vi.fn(async () => ({
        data: {
          available: true,
          supported_providers: ["wechat", "telegram", "matrix", "mattermost"],
          bindings: [],
        },
      })),
      POST: vi.fn(),
      PATCH: vi.fn(),
      DELETE: vi.fn(),
    };
    const everydayValue = {
      simple: true,
      mode: "simple" as const,
      choose: vi.fn(),
      ComposerTools: () => null,
      rooms: [],
      pending: 0,
      busy: false,
      openSearch: vi.fn(),
      openActions: vi.fn(),
      openSettings: vi.fn(),
      createRoom: vi.fn(),
      direct: false,
      inChat: false,
    } as unknown as NonNullable<React.ContextType<typeof InterfaceContext>>;
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const runtime = { client: { api } } as unknown as TeamHubRuntime;

    render(
      <MemoryRouter initialEntries={["/settings/channels"]}>
        <QueryClientProvider client={queryClient}>
          <TeamHubRuntimeProvider runtime={runtime}>
            <InterfaceContext.Provider value={everydayValue}>
              <ChannelsSettingsPage />
            </InterfaceContext.Provider>
          </TeamHubRuntimeProvider>
        </QueryClientProvider>
      </MemoryRouter>,
    );

    const disclosure = await screen.findByTestId<HTMLDetailsElement>(
      "channels-more-disclosure",
    );
    expect(disclosure.open).toBe(false);
    expect(disclosure.querySelector("summary")).toHaveTextContent(
      "More channels (2)",
    );
  });

  it("blocks duplicate concurrent WeChat verify-code submissions on same-tick double-click and unlocks on retry (#3000)", async () => {
    let rejectFirstVerify!: (error: Error) => void;
    let verifyPostCount = 0;
    const api = {
      GET: vi.fn(async () => ({
        data: {
          available: true,
          supported_providers: ["wechat"],
          plugins: [
            {
              id: "wechat",
              name: "WeChat",
              pairing_hint: "scan",
              capabilities: ["text"],
              max_text_chars: 3800,
            },
          ],
          bindings: [],
        },
      })),
      POST: vi.fn((path: string) => {
        if (path === "/v0/channels/{provider}/pairings") {
          return Promise.resolve({
            data: {
              pairing_id: "pair_double_click",
              provider: "wechat",
              status: "need_verify_code",
              qr_code_url: "https://ilinkai.weixin.qq.com/qr/double-click",
            },
          });
        }
        if (path === "/v0/channels/pairings/{pairingId}/verify-code") {
          verifyPostCount += 1;
          if (verifyPostCount === 1) {
            return new Promise((_, reject) => {
              rejectFirstVerify = reject;
            });
          }
          return Promise.resolve({
            data: {
              pairing_id: "pair_double_click",
              provider: "wechat",
              status: "confirmed",
            },
          });
        }
        return Promise.resolve({ data: {} });
      }),
      PATCH: vi.fn(),
      DELETE: vi.fn(),
    };

    renderPage(api, "/t/tenant-qa/settings/channels?open=wechat");
    const weChatSwitch = await screen.findByRole("switch", {
      name: "Use WeChat",
    });
    await waitFor(() => expect(weChatSwitch).toBeEnabled());
    fireEvent.click(weChatSwitch);

    const codeInput = await screen.findByPlaceholderText("Verification code");
    fireEvent.change(codeInput, { target: { value: "123456" } });
    const verifyButton = screen.getByRole("button", { name: "Verify" });

    // Same-tick double-click must send only a single verify-code POST.
    fireEvent.click(verifyButton);
    fireEvent.click(verifyButton);
    expect(verifyPostCount).toBe(1);

    // After failure, the lock releases so the user can retry cleanly.
    rejectFirstVerify(new Error("Temporary network error"));
    await waitFor(() =>
      expect(screen.getByRole("button", { name: "Verify" })).toBeEnabled(),
    );

    fireEvent.click(screen.getByRole("button", { name: "Verify" }));
    await waitFor(() => expect(verifyPostCount).toBe(2));
  });

  it("survives malformed channels and local-computers payloads without crashing", async () => {
    const api = {
      GET: vi.fn(async () => ({
        data: {
          available: true,
          supported_providers: [null, 123, "wechat", "telegram"],
          plugins: [
            null,
            {
              id: "wechat",
              name: "WeChat",
              capabilities: "text",
              max_text_chars: 3800,
            },
          ],
          bindings: [
            {},
            {
              id: "imc_tg_bad_user",
              provider: "telegram",
              enabled: true,
              bot_username: 12345,
              runtime_status: "connected",
            },
          ],
        },
      })),
    };

    const view1 = renderPage(api, "/t/ten-malformed/settings/channels", [
      null as never,
      {
        computer_id: "comp_1",
        status: "online",
        local_plugins: [null],
      },
    ]);

    expect(
      await screen.findByRole("switch", { name: "Use Telegram" }),
    ).toBeVisible();
    expect(screen.getByRole("switch", { name: "Use WeChat" })).toBeVisible();
    view1.unmount();

    const nonArrayPluginsApi = {
      GET: vi.fn(async () => ({
        data: {
          available: true,
          supported_providers: ["wechat"],
          plugins: {},
          bindings: [{}],
        },
      })),
    };
    renderPage(nonArrayPluginsApi, "/t/ten-malformed/settings/channels");
    const weChatSwitch = await screen.findByRole("switch", {
      name: "Use WeChat",
    });
    await waitFor(() => expect(weChatSwitch).toBeEnabled());
  });

  it("handles malformed ?open= params without SyntaxError and still scrolls benign targets", async () => {
    const api = {
      GET: vi.fn(async () => ({
        data: { available: true, supported_providers: ["wechat", "telegram"] },
      })),
    };
    const queries = ["wechat%0Afoo", "foo%0Abar", "foo%0Dbar", 'foo"bar\\baz'];
    for (const q of queries) {
      const view = renderPage(api, `/t/ten_1/settings/channels?open=${q}`);
      expect(
        await screen.findByRole("switch", { name: "Use Telegram" }),
      ).toBeVisible();
      view.unmount();
    }
    const scroll = vi.spyOn(HTMLElement.prototype, "scrollIntoView");
    try {
      for (const target of ["wechat", "imessage", "telegram"]) {
        scroll.mockClear();
        const view = renderPage(
          api,
          `/t/ten_1/settings/channels?open=${target}`,
        );
        if (target === "telegram") {
          expect(
            await screen.findByRole("switch", { name: "Use Telegram" }),
          ).toBeVisible();
        } else {
          await waitFor(() => expect(scroll).toHaveBeenCalledTimes(1));
        }
        view.unmount();
      }
    } finally {
      scroll.mockRestore();
    }
  });

  it("shows error and Refresh action instead of a blank dead-end modal when pairing init returns 200 {} or null", async () => {
    for (const malformedInit of [{}, null]) {
      let postCount = 0;
      const api = {
        GET: vi.fn(async () => ({
          data: {
            available: true,
            supported_providers: ["wechat"],
            plugins: [
              {
                id: "wechat",
                name: "WeChat",
                pairing_hint: "scan",
                capabilities: ["text"],
                max_text_chars: 3800,
              },
            ],
            bindings: [],
          },
        })),
        POST: vi.fn(async () => {
          postCount += 1;
          if (postCount === 1) return { data: malformedInit };
          return {
            data: {
              pairing_id: "pair_recovered",
              provider: "wechat",
              status: "waiting_scan",
              qr_code_url: "https://ilinkai.weixin.qq.com/qr/recovered",
            },
          };
        }),
      };

      const view = renderPage(api);
      const weChatSwitch = await screen.findByRole("switch", {
        name: "Use WeChat",
      });
      await waitFor(() => expect(weChatSwitch).toBeEnabled());
      fireEvent.click(weChatSwitch);

      expect(
        await screen.findByText(
          "Pairing failed. Refresh the QR code to try again.",
        ),
      ).toBeVisible();
      const refreshBtn = screen.getByRole("button", {
        name: "Refresh QR code",
      });
      expect(refreshBtn).toBeVisible();

      fireEvent.click(refreshBtn);
      expect(
        await screen.findByRole("img", { name: "WeChat pairing QR code" }),
      ).toBeVisible();
      view.unmount();
    }
  });

  it("preserves active QR code on transient 200 {} poll and fails gracefully after repeated malformed polls", async () => {
    vi.useFakeTimers();
    try {
      let pollCount = 0;
      const api = {
        GET: vi.fn(async (path: string) => {
          if (path === "/v0/channels/pairings/{pairingId}") {
            pollCount += 1;
            return { data: {} };
          }
          return {
            data: {
              available: true,
              supported_providers: ["wechat"],
              plugins: [
                {
                  id: "wechat",
                  name: "WeChat",
                  pairing_hint: "scan",
                  capabilities: ["text"],
                  max_text_chars: 3800,
                },
              ],
              bindings: [],
            },
          };
        }),
        POST: vi.fn(async () => ({
          data: {
            pairing_id: "pair_poll_guard",
            provider: "wechat",
            status: "waiting_scan",
            qr_code_url: "https://ilinkai.weixin.qq.com/qr/live",
          },
        })),
      };

      renderPage(api);
      await act(async () => {
        await vi.advanceTimersByTimeAsync(0);
      });
      fireEvent.click(screen.getByRole("switch", { name: "Use WeChat" }));
      await act(async () => {
        await vi.advanceTimersByTimeAsync(0);
      });

      const qr = screen.getByRole("img", { name: "WeChat pairing QR code" });
      expect(qr).toBeVisible();

      // First malformed poll must NOT wipe the live QR code.
      await act(async () => {
        await vi.advanceTimersByTimeAsync(1_600);
      });
      expect(pollCount).toBe(1);
      expect(
        screen.getByRole("img", { name: "WeChat pairing QR code" }),
      ).toBeVisible();

      // Repeated consecutive malformed polls transition cleanly to error + Refresh.
      for (let i = 0; i < 4; i += 1) {
        await act(async () => {
          await vi.advanceTimersByTimeAsync(3_100);
        });
      }
      expect(pollCount).toBe(5);
      expect(
        screen.getByText("Pairing failed. Refresh the QR code to try again."),
      ).toBeVisible();
      expect(
        screen.getByRole("button", { name: "Refresh QR code" }),
      ).toBeVisible();
    } finally {
      vi.useRealTimers();
    }
  });

  it("preserves verify-code form and shows error alert when verify-code returns 200 {}", async () => {
    let verifyAttempts = 0;
    const api = {
      GET: vi.fn(async () => ({
        data: {
          available: true,
          supported_providers: ["wechat"],
          plugins: [
            {
              id: "wechat",
              name: "WeChat",
              pairing_hint: "scan",
              capabilities: ["text"],
              max_text_chars: 3800,
            },
          ],
          bindings: [],
        },
      })),
      POST: vi.fn(async (path: string) => {
        if (path === "/v0/channels/{provider}/pairings") {
          return {
            data: {
              pairing_id: "pair_verify_empty",
              provider: "wechat",
              status: "need_verify_code",
              qr_code_url: "https://ilinkai.weixin.qq.com/qr/verify-empty",
            },
          };
        }
        verifyAttempts += 1;
        if (verifyAttempts === 1) {
          return { data: {} };
        }
        return {
          data: {
            pairing_id: "pair_verify_empty",
            provider: "wechat",
            status: "confirmed",
          },
        };
      }),
    };

    renderPage(api);
    const weChatSwitch = await screen.findByRole("switch", {
      name: "Use WeChat",
    });
    await waitFor(() => expect(weChatSwitch).toBeEnabled());
    fireEvent.click(weChatSwitch);

    const input = await screen.findByPlaceholderText("Verification code");
    fireEvent.change(input, { target: { value: "654321" } });
    fireEvent.click(screen.getByRole("button", { name: "Verify" }));

    expect(
      await screen.findByText("Could not update channel. Try again."),
    ).toBeVisible();
    expect(input).toBeVisible();
    expect(input).toHaveValue("654321");

    // User can retry immediately and succeed.
    fireEvent.click(screen.getByRole("button", { name: "Verify" }));
    await waitFor(() => expect(verifyAttempts).toBe(2));
  });

  it("keeps PairedChannelCard expanded and shows an alert when PATCH returns 200 {} or null", async () => {
    for (const malformedPatch of [{}, null]) {
      const api = {
        GET: vi.fn(async () => ({
          data: {
            available: true,
            supported_providers: ["wechat"],
            plugins: [
              {
                id: "wechat",
                name: "WeChat",
                pairing_hint: "scan",
                capabilities: ["text"],
                max_text_chars: 3800,
              },
            ],
            bindings: [
              {
                id: "imc_wc_patch",
                provider: "wechat",
                enabled: true,
                runtime_status: "connected",
                remote_user_id: "u_patch@im.wechat",
              },
            ],
          },
        })),
        POST: vi.fn(),
        PATCH: vi
          .fn()
          .mockResolvedValueOnce({ data: malformedPatch })
          .mockResolvedValueOnce({
            data: {
              id: "imc_wc_patch",
              provider: "wechat",
              enabled: false,
              runtime_status: "disconnected",
              remote_user_id: "u_patch@im.wechat",
            },
          }),
        DELETE: vi.fn(),
      };

      const view = renderPage(api);
      expect(await screen.findByText("Connected")).toBeVisible();
      fireEvent.click(
        screen.getAllByRole("button", { name: /WeChat/i, expanded: false })[0]!,
      );
      expect(screen.getByRole("button", { name: "Disconnect" })).toBeVisible();

      const toggle = screen.getByRole("switch", { name: "Use WeChat" });
      fireEvent.click(toggle);

      expect(await screen.findByRole("alert")).toHaveTextContent(
        "Could not update channel. Try again.",
      );
      expect(screen.getByRole("button", { name: "Disconnect" })).toBeVisible();

      // A subsequent valid PATCH collapses the card cleanly.
      fireEvent.click(toggle);
      await waitFor(() =>
        expect(
          screen.getAllByRole("button", { name: /WeChat/i, expanded: false }),
        ).not.toHaveLength(0),
      );
      view.unmount();
    }
  });

  it("shows error and Refresh instead of a blank dead-end modal when pairing init returns waiting statuses without a renderable challenge", async () => {
    const malformedInitPayloads = [
      {
        pairing_id: "p_wa_missing",
        provider: "wechat",
        status: "waiting_action",
      },
      {
        pairing_id: "p_wa_empty_view",
        provider: "wechat",
        status: "waiting_action",
        challenge: { type: "view", components: [] },
      },
      {
        pairing_id: "p_wb_null",
        provider: "wechat",
        status: "waiting_browser",
        challenge: null,
      },
      { pairing_id: "p_w_missing", provider: "wechat", status: "waiting" },
    ];

    for (const malformedInit of malformedInitPayloads) {
      let postCount = 0;
      const api = {
        GET: vi.fn(async () => ({
          data: {
            available: true,
            supported_providers: ["wechat"],
            plugins: [
              {
                id: "wechat",
                name: "WeChat",
                pairing_hint: "scan",
                capabilities: ["text"],
                max_text_chars: 3800,
              },
            ],
            bindings: [],
          },
        })),
        POST: vi.fn(async () => {
          postCount += 1;
          if (postCount === 1) return { data: malformedInit };
          return {
            data: {
              pairing_id: "pair_recovered_challenge",
              provider: "wechat",
              status: "waiting_scan",
              qr_code_url: "https://ilinkai.weixin.qq.com/qr/recovered",
            },
          };
        }),
      };

      const view = renderPage(api);
      const weChatSwitch = await screen.findByRole("switch", {
        name: "Use WeChat",
      });
      await waitFor(() => expect(weChatSwitch).toBeEnabled());
      fireEvent.click(weChatSwitch);

      expect(
        await screen.findByText(
          "Pairing failed. Refresh the QR code to try again.",
        ),
      ).toBeVisible();
      const refreshBtn = screen.getByRole("button", {
        name: "Refresh QR code",
      });
      expect(refreshBtn).toBeVisible();

      fireEvent.click(refreshBtn);
      expect(
        await screen.findByRole("img", { name: "WeChat pairing QR code" }),
      ).toBeVisible();
      view.unmount();
    }
  });

  it("preserves live QR on malformed waiting_action polls without challenge and fails after 5 consecutive malformed polls", async () => {
    vi.useFakeTimers();
    try {
      let pollCount = 0;
      const api = {
        GET: vi.fn(async (path: string) => {
          if (path === "/v0/channels/pairings/{pairingId}") {
            pollCount += 1;
            return {
              data: {
                pairing_id: "pair_poll_empty_challenge",
                provider: "wechat",
                status: "waiting_action",
              },
            };
          }
          return {
            data: {
              available: true,
              supported_providers: ["wechat"],
              plugins: [
                {
                  id: "wechat",
                  name: "WeChat",
                  pairing_hint: "scan",
                  capabilities: ["text"],
                  max_text_chars: 3800,
                },
              ],
              bindings: [],
            },
          };
        }),
        POST: vi.fn(async () => ({
          data: {
            pairing_id: "pair_poll_empty_challenge",
            provider: "wechat",
            status: "waiting_scan",
            qr_code_url: "https://ilinkai.weixin.qq.com/qr/live",
          },
        })),
      };

      renderPage(api);
      await act(async () => {
        await vi.advanceTimersByTimeAsync(0);
      });
      fireEvent.click(screen.getByRole("switch", { name: "Use WeChat" }));
      await act(async () => {
        await vi.advanceTimersByTimeAsync(0);
      });
      expect(
        screen.getByRole("img", { name: "WeChat pairing QR code" }),
      ).toBeVisible();

      // First malformed waiting_action poll keeps the live QR visible.
      await act(async () => {
        await vi.advanceTimersByTimeAsync(1_600);
      });
      expect(pollCount).toBe(1);
      expect(
        screen.getByRole("img", { name: "WeChat pairing QR code" }),
      ).toBeVisible();

      for (let i = 0; i < 4; i += 1) {
        await act(async () => {
          await vi.advanceTimersByTimeAsync(3_100);
        });
      }
      expect(pollCount).toBe(5);
      expect(
        screen.getByText("Pairing failed. Refresh the QR code to try again."),
      ).toBeVisible();
      expect(
        screen.getByRole("button", { name: "Refresh QR code" }),
      ).toBeVisible();
    } finally {
      vi.useRealTimers();
    }
  });

  it("preserves verify-code form and shows error when verify-code returns waiting_action without challenge", async () => {
    const api = {
      GET: vi.fn(async () => ({
        data: {
          available: true,
          supported_providers: ["wechat"],
          plugins: [
            {
              id: "wechat",
              name: "WeChat",
              pairing_hint: "scan",
              capabilities: ["text"],
              max_text_chars: 3800,
            },
          ],
          bindings: [],
        },
      })),
      POST: vi.fn(async (path: string) => {
        if (path === "/v0/channels/{provider}/pairings") {
          return {
            data: {
              pairing_id: "pair_verify_missing_challenge",
              provider: "wechat",
              status: "need_verify_code",
              qr_code_url: "https://ilinkai.weixin.qq.com/qr/verify",
            },
          };
        }
        return {
          data: {
            pairing_id: "pair_verify_missing_challenge",
            provider: "wechat",
            status: "waiting_action",
          },
        };
      }),
    };

    renderPage(api);
    const weChatSwitch = await screen.findByRole("switch", {
      name: "Use WeChat",
    });
    await waitFor(() => expect(weChatSwitch).toBeEnabled());
    fireEvent.click(weChatSwitch);

    const input = await screen.findByPlaceholderText("Verification code");
    fireEvent.change(input, { target: { value: "246810" } });
    fireEvent.click(screen.getByRole("button", { name: "Verify" }));

    expect(
      await screen.findByText("Could not update channel. Try again."),
    ).toBeVisible();
    expect(input).toBeVisible();
    expect(input).toHaveValue("246810");
  });

  it("keeps PairedChannelCard expanded and shows an alert when PATCH returns mismatched provider or enabled state", async () => {
    for (const mismatchedPatch of [
      {
        id: "imc_wc_mismatch",
        provider: "slack",
        enabled: false,
        runtime_status: "disconnected",
      },
      {
        id: "imc_wc_mismatch",
        provider: "wechat",
        enabled: true,
        runtime_status: "connected",
      },
    ]) {
      const api = {
        GET: vi.fn(async () => ({
          data: {
            available: true,
            supported_providers: ["wechat"],
            plugins: [
              {
                id: "wechat",
                name: "WeChat",
                pairing_hint: "scan",
                capabilities: ["text"],
                max_text_chars: 3800,
              },
            ],
            bindings: [
              {
                id: "imc_wc_mismatch",
                provider: "wechat",
                enabled: true,
                runtime_status: "connected",
                remote_user_id: "u_mismatch@im.wechat",
              },
            ],
          },
        })),
        POST: vi.fn(),
        PATCH: vi.fn().mockResolvedValueOnce({ data: mismatchedPatch }),
        DELETE: vi.fn(),
      };

      const view = renderPage(api);
      expect(await screen.findByText("Connected")).toBeVisible();
      fireEvent.click(
        screen.getAllByRole("button", { name: /WeChat/i, expanded: false })[0]!,
      );
      expect(screen.getByRole("button", { name: "Disconnect" })).toBeVisible();

      fireEvent.click(screen.getByRole("switch", { name: "Use WeChat" }));

      expect(await screen.findByRole("alert")).toHaveTextContent(
        "Could not update channel. Try again.",
      );
      expect(screen.getByRole("button", { name: "Disconnect" })).toBeVisible();
      view.unmount();
    }
  });

  it("renders first non-empty fallback translation when a pairing notice only has an unmatched locale", async () => {
    const api = {
      GET: vi.fn(async () => ({
        data: {
          available: true,
          supported_providers: ["wechat"],
          plugins: [
            {
              id: "wechat",
              name: "WeChat",
              pairing_hint: "scan",
              capabilities: ["text"],
              max_text_chars: 3800,
            },
          ],
          bindings: [],
        },
      })),
      POST: vi.fn(async () => ({
        data: {
          pairing_id: "pair_unmatched_locale",
          provider: "wechat",
          status: "waiting_action",
          challenge: {
            type: "view",
            components: [
              {
                type: "notice",
                translations: {
                  de: "   ",
                  fr: "  Confirmer sur votre appareil  ",
                },
              },
            ],
          },
        },
      })),
    };

    renderPage(api);
    const weChatSwitch = await screen.findByRole("switch", {
      name: "Use WeChat",
    });
    await waitFor(() => expect(weChatSwitch).toBeEnabled());
    fireEvent.click(weChatSwitch);

    expect(
      await screen.findByText("Confirmer sur votre appareil"),
    ).toBeVisible();
  });

  it("preserves live QR on unsafe-URL poll responses and stops polling with Refresh after 5 invalid polls (P1-A Poll)", async () => {
    vi.useFakeTimers();
    try {
      let pollCount = 0;
      const api = {
        GET: vi.fn(async (path: string) => {
          if (path === "/v0/channels/pairings/{pairingId}") {
            pollCount += 1;
            return {
              data: {
                pairing_id: "pair_p1a_poll",
                provider: "wechat",
                status: "waiting_browser",
                challenge: { type: "url", value: "javascript:alert(1)" },
              },
            };
          }
          return {
            data: {
              available: true,
              supported_providers: ["wechat"],
              plugins: [
                {
                  id: "wechat",
                  name: "WeChat",
                  pairing_hint: "scan",
                  capabilities: ["text"],
                  max_text_chars: 3800,
                },
              ],
              bindings: [],
            },
          };
        }),
        POST: vi.fn(async () => ({
          data: {
            pairing_id: "pair_p1a_poll",
            provider: "wechat",
            status: "waiting_scan",
            qr_code_url: "https://ilinkai.weixin.qq.com/qr/live-safe",
          },
        })),
      };

      renderPage(api);
      await act(async () => {
        await vi.advanceTimersByTimeAsync(0);
      });
      fireEvent.click(screen.getByRole("switch", { name: "Use WeChat" }));
      await act(async () => {
        await vi.advanceTimersByTimeAsync(0);
      });

      expect(
        screen.getByRole("img", { name: "WeChat pairing QR code" }),
      ).toBeVisible();

      // Polls #1..#4 preserve the live QR code.
      await act(async () => {
        await vi.advanceTimersByTimeAsync(1_600);
      });
      expect(pollCount).toBe(1);
      expect(
        screen.getByRole("img", { name: "WeChat pairing QR code" }),
      ).toBeVisible();

      for (let i = 2; i <= 4; i += 1) {
        await act(async () => {
          await vi.advanceTimersByTimeAsync(3_100);
        });
        expect(pollCount).toBe(i);
        expect(
          screen.getByRole("img", { name: "WeChat pairing QR code" }),
        ).toBeVisible();
      }

      // Poll #5 stops polling cleanly and exposes Refresh recovery.
      await act(async () => {
        await vi.advanceTimersByTimeAsync(3_100);
      });
      expect(pollCount).toBe(5);
      expect(
        screen.getByText("Pairing failed. Refresh the QR code to try again."),
      ).toBeVisible();
      expect(
        screen.getByRole("button", { name: "Refresh QR code" }),
      ).toBeVisible();

      // Confirm polling has stopped (no infinite polling).
      await act(async () => {
        await vi.advanceTimersByTimeAsync(10_000);
      });
      expect(pollCount).toBe(5);
    } finally {
      vi.useRealTimers();
    }
  });

  it("rejects unsafe URL init payloads with sanitized error, Refresh button, and zero links (P1-A Init)", async () => {
    const unsafeInitPayloads = [
      {
        pairing_id: "p_js",
        provider: "wechat",
        status: "waiting_browser",
        challenge: { type: "url", value: "javascript:alert(1)" },
      },
      {
        pairing_id: "p_http",
        provider: "wechat",
        status: "waiting_browser",
        challenge: { type: "url", value: "http://example.com/auth" },
      },
      {
        pairing_id: "p_data_standalone",
        provider: "wechat",
        status: "waiting_action",
        challenge: {
          type: "view",
          components: [
            {
              type: "link",
              value: "data:text/html,<script>alert(1)</script>",
            },
          ],
        },
      },
      {
        pairing_id: "p_data_with_notice",
        provider: "wechat",
        status: "waiting_action",
        challenge: {
          type: "view",
          components: [
            { type: "notice", label: "Continue in browser" },
            {
              type: "link",
              value: "data:text/html,<script>alert(1)</script>",
            },
          ],
        },
      },
    ];

    for (const payload of unsafeInitPayloads) {
      const api = {
        GET: vi.fn(async () => ({
          data: {
            available: true,
            supported_providers: ["wechat"],
            plugins: [
              {
                id: "wechat",
                name: "WeChat",
                pairing_hint: "scan",
                capabilities: ["text"],
                max_text_chars: 3800,
              },
            ],
            bindings: [],
          },
        })),
        POST: vi.fn(async () => ({ data: payload })),
      };

      const view = renderPage(api);
      const toggle = await screen.findByRole("switch", { name: "Use WeChat" });
      await waitFor(() => expect(toggle).toBeEnabled());
      fireEvent.click(toggle);

      const dialog = await screen.findByRole("dialog", {
        name: "Connect WeChat",
      });
      expect(
        await within(dialog).findByText(
          "Pairing failed. Refresh the QR code to try again.",
        ),
      ).toBeVisible();
      expect(
        within(dialog).getByRole("button", { name: "Refresh QR code" }),
      ).toBeVisible();
      expect(dialog.querySelectorAll("a[href]")).toHaveLength(0);
      view.unmount();
    }
  });

  it("rejects need_verify_code notice-only views on Init and preserves live QR on Poll (P1-B)", async () => {
    const noticeOnlyVerify = {
      pairing_id: "pair_p1b_notice",
      provider: "wechat",
      status: "need_verify_code",
      challenge: {
        type: "view",
        components: [{ type: "notice", label: "Check your device." }],
      },
    };

    const initApi = {
      GET: vi.fn(async () => ({
        data: {
          available: true,
          supported_providers: ["wechat"],
          plugins: [
            {
              id: "wechat",
              name: "WeChat",
              pairing_hint: "scan",
              capabilities: ["text"],
              max_text_chars: 3800,
            },
          ],
          bindings: [],
        },
      })),
      POST: vi.fn(async () => ({ data: noticeOnlyVerify })),
    };

    const initView = renderPage(initApi);
    const toggle = await screen.findByRole("switch", { name: "Use WeChat" });
    await waitFor(() => expect(toggle).toBeEnabled());
    fireEvent.click(toggle);

    expect(
      await screen.findByText(
        "Pairing failed. Refresh the QR code to try again.",
      ),
    ).toBeVisible();
    expect(
      screen.getByRole("button", { name: "Refresh QR code" }),
    ).toBeVisible();
    initView.unmount();

    vi.useFakeTimers();
    try {
      let pollCount = 0;
      const pollApi = {
        GET: vi.fn(async (path: string) => {
          if (path === "/v0/channels/pairings/{pairingId}") {
            pollCount += 1;
            return { data: noticeOnlyVerify };
          }
          return {
            data: {
              available: true,
              supported_providers: ["wechat"],
              plugins: [
                {
                  id: "wechat",
                  name: "WeChat",
                  pairing_hint: "scan",
                  capabilities: ["text"],
                  max_text_chars: 3800,
                },
              ],
              bindings: [],
            },
          };
        }),
        POST: vi.fn(async () => ({
          data: {
            pairing_id: "pair_p1b_notice",
            provider: "wechat",
            status: "waiting_scan",
            qr_code_url: "https://ilinkai.weixin.qq.com/qr/p1b-live",
          },
        })),
      };

      renderPage(pollApi);
      await act(async () => {
        await vi.advanceTimersByTimeAsync(0);
      });
      fireEvent.click(screen.getByRole("switch", { name: "Use WeChat" }));
      await act(async () => {
        await vi.advanceTimersByTimeAsync(0);
      });
      expect(
        screen.getByRole("img", { name: "WeChat pairing QR code" }),
      ).toBeVisible();

      await act(async () => {
        await vi.advanceTimersByTimeAsync(1_600);
      });
      expect(pollCount).toBe(1);
      expect(
        screen.getByRole("img", { name: "WeChat pairing QR code" }),
      ).toBeVisible();
    } finally {
      vi.useRealTimers();
    }
  });

  it("rejects whitespace select and unlabeled confirm options on Init and preserves live QR on Poll (P1-C)", async () => {
    const brokenChoicePayloads = [
      {
        pairing_id: "pair_p1c_select",
        provider: "wechat",
        status: "waiting_action",
        challenge: {
          type: "view",
          components: [
            {
              type: "select",
              label: "Workspace",
              options: [{ value: "   ", label: "Blank Workspace" }],
            },
          ],
        },
      },
      {
        pairing_id: "pair_p1c_confirm",
        provider: "wechat",
        status: "waiting_action",
        challenge: {
          type: "view",
          components: [
            {
              type: "confirm",
              label: "Approve login?",
              options: [{ value: "   " }],
            },
          ],
        },
      },
    ];

    for (const payload of brokenChoicePayloads) {
      const api = {
        GET: vi.fn(async () => ({
          data: {
            available: true,
            supported_providers: ["wechat"],
            plugins: [
              {
                id: "wechat",
                name: "WeChat",
                pairing_hint: "scan",
                capabilities: ["text"],
                max_text_chars: 3800,
              },
            ],
            bindings: [],
          },
        })),
        POST: vi.fn(async () => ({ data: payload })),
      };

      const view = renderPage(api);
      const toggle = await screen.findByRole("switch", { name: "Use WeChat" });
      await waitFor(() => expect(toggle).toBeEnabled());
      fireEvent.click(toggle);

      const dialog = await screen.findByRole("dialog", {
        name: "Connect WeChat",
      });
      expect(
        await within(dialog).findByText(
          "Pairing failed. Refresh the QR code to try again.",
        ),
      ).toBeVisible();
      expect(
        within(dialog).getByRole("button", { name: "Refresh QR code" }),
      ).toBeVisible();
      expect(
        within(dialog).queryByRole("button", { name: "Continue" }),
      ).toBeNull();
      view.unmount();
    }

    vi.useFakeTimers();
    try {
      let pollCount = 0;
      const pollApi = {
        GET: vi.fn(async (path: string) => {
          if (path === "/v0/channels/pairings/{pairingId}") {
            pollCount += 1;
            return { data: brokenChoicePayloads[0] };
          }
          return {
            data: {
              available: true,
              supported_providers: ["wechat"],
              plugins: [
                {
                  id: "wechat",
                  name: "WeChat",
                  pairing_hint: "scan",
                  capabilities: ["text"],
                  max_text_chars: 3800,
                },
              ],
              bindings: [],
            },
          };
        }),
        POST: vi.fn(async () => ({
          data: {
            pairing_id: "pair_p1c_select",
            provider: "wechat",
            status: "waiting_scan",
            qr_code_url: "https://ilinkai.weixin.qq.com/qr/p1c-live",
          },
        })),
      };

      renderPage(pollApi);
      await act(async () => {
        await vi.advanceTimersByTimeAsync(0);
      });
      fireEvent.click(screen.getByRole("switch", { name: "Use WeChat" }));
      await act(async () => {
        await vi.advanceTimersByTimeAsync(0);
      });
      expect(
        screen.getByRole("img", { name: "WeChat pairing QR code" }),
      ).toBeVisible();

      await act(async () => {
        await vi.advanceTimersByTimeAsync(1_600);
      });
      expect(pollCount).toBe(1);
      expect(
        screen.getByRole("img", { name: "WeChat pairing QR code" }),
      ).toBeVisible();
    } finally {
      vi.useRealTimers();
    }
  });

  it("rejects oversized 3000-byte QR payloads on Init with error and Refresh instead of a blank modal (P2-2)", async () => {
    const api = {
      GET: vi.fn(async () => ({
        data: {
          available: true,
          supported_providers: ["wechat"],
          plugins: [
            {
              id: "wechat",
              name: "WeChat",
              pairing_hint: "scan",
              capabilities: ["text"],
              max_text_chars: 3800,
            },
          ],
          bindings: [],
        },
      })),
      POST: vi.fn(async () => ({
        data: {
          pairing_id: "pair_p2_2_oversized_qr",
          provider: "wechat",
          status: "waiting_action",
          challenge: {
            type: "view",
            components: [{ type: "qr", value: "q".repeat(3000) }],
          },
        },
      })),
    };

    renderPage(api);
    const toggle = await screen.findByRole("switch", { name: "Use WeChat" });
    await waitFor(() => expect(toggle).toBeEnabled());
    fireEvent.click(toggle);

    expect(
      await screen.findByText(
        "Pairing failed. Refresh the QR code to try again.",
      ),
    ).toBeVisible();
    expect(
      screen.getByRole("button", { name: "Refresh QR code" }),
    ).toBeVisible();
  });
});
