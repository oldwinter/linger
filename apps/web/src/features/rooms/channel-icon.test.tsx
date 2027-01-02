import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter, Route, Routes } from "react-router";
import { describe, expect, it, vi } from "vitest";

import {
  TeamHubRuntimeProvider,
  type TeamHubRuntime,
} from "@/features/teamhub/teamhub-runtime";

import { ChannelBrandIcon } from "./channel-icon";

function renderIcon(
  channel: unknown,
  api: Record<string, ReturnType<typeof vi.fn>> = {
    GET: vi.fn(async () => ({ data: { plugins: [] } })),
  },
) {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  const runtime = { client: { api } } as unknown as TeamHubRuntime;
  return render(
    <QueryClientProvider client={queryClient}>
      <TeamHubRuntimeProvider runtime={runtime}>
        <ChannelBrandIcon channel={channel as never} size={16} />
      </TeamHubRuntimeProvider>
    </QueryClientProvider>,
  );
}

it("shows the icon that a channel plugin ships, or a generic one", async () => {
  const listTenantLocalComputers = vi.fn(async () => ({
    items: [
      { local_plugins: undefined },
      {
        local_plugins: [
          { id: "plain" },
          { id: "demo", icon_svg: "<svg><title>demo</title></svg>" },
        ],
      },
    ],
  }));
  const runtime = {
    client: { listTenantLocalComputers },
  } as unknown as TeamHubRuntime;
  const { container } = render(
    <MemoryRouter initialEntries={["/t/tenant-a/rooms"]}>
      <QueryClientProvider client={new QueryClient()}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <Routes>
            <Route
              path="/t/:tenantId/rooms"
              element={
                <>
                  <ChannelBrandIcon channel="plugin.demo.chat" />
                  <ChannelBrandIcon channel="plugin.plain.chat" />
                </>
              }
            />
          </Routes>
        </TeamHubRuntimeProvider>
      </QueryClientProvider>
    </MemoryRouter>,
  );

  await waitFor(() =>
    expect(container.querySelector("img")?.src).toContain("demo"),
  );
  expect(container.querySelectorAll("img")).toHaveLength(1);
  expect(container.querySelectorAll("span[aria-hidden=true]")).toHaveLength(1);
  expect(listTenantLocalComputers).toHaveBeenCalledOnce();
});

describe("ChannelBrandIcon malformed channel resilience", () => {
  it("falls back to generic icon without throwing for non-string, null-prototype, and object channels", () => {
    const malformedValues: readonly unknown[] = [
      { bad: 1 },
      { toString: null },
      Object.create(null),
      null,
      undefined,
      12345,
      ["wechat"],
      "",
      "   ",
    ];

    for (const value of malformedValues) {
      const api = { GET: vi.fn(async () => ({ data: { plugins: [] } })) };
      const view = renderIcon(value, api);
      expect(
        view.container.querySelector("span[aria-hidden='true']"),
      ).not.toBeNull();
      expect(view.container.textContent).not.toContain("[object Object]");
      expect(api.GET).not.toHaveBeenCalled();
      view.unmount();
    }
  });

  it("renders built-in channels, plugin.* channels, and custom server plugins safely", async () => {
    const builtinView = renderIcon("imessage");
    expect(builtinView.container.querySelector("svg")).not.toBeNull();
    builtinView.unmount();

    const pluginApi = { GET: vi.fn(async () => ({ data: { plugins: [] } })) };
    const pluginView = renderIcon("plugin.demo.chat", pluginApi);
    expect(pluginApi.GET).not.toHaveBeenCalled();
    expect(
      pluginView.container.querySelector("span[aria-hidden='true']"),
    ).not.toBeNull();
    pluginView.unmount();

    const rawSvg =
      '<svg viewBox="0 0 24 24"><rect width="24" height="24"/></svg>';
    const serverApi = {
      GET: vi.fn(async () => ({
        data: {
          plugins: [
            {
              id: "custom-im",
              icon_svg: rawSvg,
            },
          ],
        },
      })),
    };
    const serverView = renderIcon("custom-im", serverApi);
    expect(serverApi.GET).toHaveBeenCalledWith("/v0/channels");
    expect(
      await screen.findByRole("presentation", { hidden: true }),
    ).toHaveAttribute(
      "src",
      `data:image/svg+xml;utf8,${encodeURIComponent(rawSvg)}`,
    );
    serverView.unmount();
  });
});
