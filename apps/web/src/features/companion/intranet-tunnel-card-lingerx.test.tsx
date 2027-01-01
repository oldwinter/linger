// Inspired by yetone/alma (MIT License, Copyright (c) 2025-2026 yetone), baseline b2511c5411ecae7a0f8262b4f86868805a6c8c7c.
// @vitest-environment jsdom
import type { IntranetTunnelSettings } from "@linger/service-kit/intranet-tunnel";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { resetLanguageForTest, setLanguage } from "@/i18n/language";
import zh from "@/i18n/locales/lingerx/intranet-tunnel.zh-CN.json";
import { defineGlobalProperty } from "@/test/global-properties";

import { companionStatusQueryKey } from "./companion-queries";
import { IntranetTunnelCard } from "./intranet-tunnel-card-lingerx";

const m = zh.intranetTunnel;
beforeEach(async () => {
  await setLanguage("zh-CN");
});
afterEach(() => {
  cleanup();
  resetLanguageForTest();
});

function mount(localClient = true, enabled = false) {
  const get = vi.fn(async () => ({
    ok: true,
    settings: { enabled, allowlist: [] },
  }));
  const set = vi.fn(async (settings: IntranetTunnelSettings) => ({
    ok: true,
    settings,
  }));
  defineGlobalProperty(window, "lingerDesktop", {
    value: { intranetTunnel: { get, set } },
  });
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  render(
    <QueryClientProvider client={client}>
      <IntranetTunnelCard
        tenantId="test"
        localClient={localClient}
        enabled={enabled}
        airGapped={false}
      />
    </QueryClientProvider>,
  );
  return {
    client,
    get,
    set,
    toggle: screen.getByRole("switch", { name: m.title }),
  };
}

describe("IntranetTunnelCard", () => {
  it("starts off and confirms both host changes", async () => {
    const { client, toggle, set } = mount();
    const statusKey = companionStatusQueryKey("test");
    client.setQueryData(statusKey, { intranet_tunnel_enabled: false });
    const unrelated = companionStatusQueryKey("other");
    client.setQueryData(unrelated, { intranet_tunnel_enabled: false });
    await screen.findByText(m.off);
    expect(toggle).not.toBeChecked();
    fireEvent.click(toggle);
    await screen.findByText(m.on);
    expect(toggle).toBeChecked();
    expect(client.getQueryState(statusKey)?.isInvalidated).toBe(true);
    expect(client.getQueryState(unrelated)?.isInvalidated).toBe(false);
    client.setQueryData(statusKey, { intranet_tunnel_enabled: true });
    fireEvent.click(toggle);
    await screen.findByText(m.off);
    expect(client.getQueryState(statusKey)?.isInvalidated).toBe(true);
    expect(set.mock.calls).toEqual([
      [{ enabled: true, allowlist: [] }],
      [{ enabled: false, allowlist: [] }],
    ]);
  });
  it("blocks unsafe input inline then adds and removes an exact address", async () => {
    const { set } = mount();
    const input = await screen.findByLabelText(m.extra);
    const add = screen.getByRole("button", { name: m.add });
    for (const [value, reason] of [
      ["192.168.1.10:22", m.unsafePort],
      ["127.0.0.1:8080", m.privateOnly],
      ["a@b:443", m.invalid],
    ] as const) {
      fireEvent.change(input, { target: { value } });
      fireEvent.click(add);
      expect(screen.getByRole("alert")).toHaveTextContent(reason);
    }
    expect(set).not.toHaveBeenCalled();
    fireEvent.change(input, { target: { value: "   " } });
    expect(add).toBeDisabled();
    fireEvent.change(input, { target: { value: "  nas.local:8443  " } });
    expect(add).toBeEnabled();
    fireEvent.click(add);
    await screen.findByText("nas.local:8443");
    expect(set).toHaveBeenCalledWith({
      enabled: false,
      allowlist: ["nas.local:8443"],
    });
    expect(screen.queryByRole("alert")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: m.remove }));
    await waitFor(() =>
      expect(screen.queryByText("nas.local:8443")).toBeNull(),
    );
    expect(set).toHaveBeenLastCalledWith({ enabled: false, allowlist: [] });
  });
  it("keeps a remote view read only even when a Desktop API exists", () => {
    const { get, set, toggle } = mount(false, true);
    expect(toggle).toBeDisabled();
    expect(toggle).toBeChecked();
    expect(screen.getByText(m.hostOnly)).toBeVisible();
    expect(screen.queryByLabelText(m.extra)).toBeNull();
    fireEvent.click(toggle);
    expect(get).not.toHaveBeenCalled();
    expect(set).not.toHaveBeenCalled();
  });
});
