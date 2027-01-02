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

  it("enforces synchronous ref write lock on same-frame triple clicks for Add, toggle, and Remove (#3688 P1-8)", async () => {
    let resolveSet!: (value: {
      ok: true;
      settings: IntranetTunnelSettings;
    }) => void;
    const get = vi.fn(async () => ({
      ok: true,
      settings: { enabled: false, allowlist: ["router.local:443"] },
    }));
    const set = vi.fn(
      (settings: IntranetTunnelSettings) =>
        new Promise<{ ok: true; settings: IntranetTunnelSettings }>(
          (resolve) => {
            resolveSet = () => resolve({ ok: true, settings });
          },
        ),
    );
    defineGlobalProperty(window, "lingerDesktop", {
      value: { intranetTunnel: { get, set } },
    });
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    render(
      <QueryClientProvider client={client}>
        <IntranetTunnelCard
          tenantId="test-lock"
          localClient
          enabled={false}
          airGapped={false}
        />
      </QueryClientProvider>,
    );

    const input = await screen.findByLabelText(m.extra);
    const addButton = screen.getByRole("button", { name: m.add });
    fireEvent.change(input, { target: { value: "nas.local:8443" } });

    // Same-frame triple click on Add fires strictly 1x bridge.set
    fireEvent.click(addButton);
    fireEvent.click(addButton);
    fireEvent.click(addButton);
    await waitFor(() => expect(set).toHaveBeenCalledTimes(1));

    resolveSet({
      ok: true,
      settings: {
        enabled: false,
        allowlist: ["router.local:443", "nas.local:8443"],
      },
    });
    await screen.findByText("nas.local:8443");

    // Same-frame triple click on Remove fires strictly 1x bridge.set (keep data-voice-risk="never")
    const removeButtons = screen.getAllByRole("button", { name: m.remove });
    expect(removeButtons[0]).toHaveAttribute("data-voice-risk", "never");
    fireEvent.click(removeButtons[0]!);
    fireEvent.click(removeButtons[0]!);
    fireEvent.click(removeButtons[0]!);
    await waitFor(() => expect(set).toHaveBeenCalledTimes(2));

    resolveSet({
      ok: true,
      settings: { enabled: false, allowlist: ["nas.local:8443"] },
    });
    await waitFor(() =>
      expect(screen.queryByText("router.local:443")).toBeNull(),
    );

    // Same-frame triple click on switch fires strictly 1x bridge.set
    const toggle = screen.getByRole("switch", { name: m.title });
    fireEvent.click(toggle);
    fireEvent.click(toggle);
    fireEvent.click(toggle);
    await waitFor(() => expect(set).toHaveBeenCalledTimes(3));

    resolveSet({
      ok: true,
      settings: { enabled: true, allowlist: ["nas.local:8443"] },
    });
    await screen.findByText(m.on);
  });

  it.each(["toString", "constructor", "__proto__", "unknownCode"])(
    "maps prototype-key and unknown failure reason %j to unavailable fallback without crashing (#3688 P1-8)",
    async (badReason) => {
      const get = vi.fn(async () => ({
        ok: false,
        reason: badReason,
      }));
      const set = vi.fn();
      defineGlobalProperty(window, "lingerDesktop", {
        value: { intranetTunnel: { get, set } },
      });
      const client = new QueryClient({
        defaultOptions: { queries: { retry: false } },
      });
      render(
        <QueryClientProvider client={client}>
          <IntranetTunnelCard
            tenantId="test-proto"
            localClient
            enabled={false}
            airGapped={false}
          />
        </QueryClientProvider>,
      );

      const alert = await screen.findByRole("alert");
      expect(alert).toHaveTextContent(m.unavailable);
      expect(screen.queryByText(m.hostOnly)).toBeNull();
    },
  );

  it("falls back to read-only mode when desktop intranetTunnel bridge lacks callable get/set methods (#3760 P2/P3 #3)", () => {
    defineGlobalProperty(window, "lingerDesktop", {
      value: { intranetTunnel: { get: "not-a-fn", set: null } },
    });
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    render(
      <QueryClientProvider client={client}>
        <IntranetTunnelCard
          tenantId="test-bad-bridge"
          localClient
          enabled={false}
          airGapped={false}
        />
      </QueryClientProvider>,
    );
    expect(screen.getByText(m.hostOnly)).toBeVisible();
    expect(screen.getByRole("switch", { name: m.title })).toBeDisabled();
  });
});
