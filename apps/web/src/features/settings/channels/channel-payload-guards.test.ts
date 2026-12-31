import { describe, expect, it } from "vitest";

import {
  buildPairedChannelTargets,
  normalizeCapabilities,
  normalizeChannelBindings,
  normalizeChannelPlugins,
  normalizeSupportedProviders,
} from "./channel-payload-guards";

describe("channel-payload-guards", () => {
  it("normalizes capabilities only from arrays of non-empty strings", () => {
    expect(normalizeCapabilities(["text", "", null, 42, "image"])).toEqual([
      "text",
      "image",
    ]);
    expect(normalizeCapabilities("text")).toBeUndefined();
    expect(normalizeCapabilities({})).toBeUndefined();
    expect(normalizeCapabilities(null)).toBeUndefined();
  });

  it("filters non-string supported providers", () => {
    expect(
      normalizeSupportedProviders([null, 123, "", "  ", "wechat", "telegram"]),
    ).toEqual(["wechat", "telegram"]);
    expect(normalizeSupportedProviders({})).toEqual([]);
  });

  it("filters malformed plugins and normalizes non-array capabilities", () => {
    expect(normalizeChannelPlugins({})).toEqual([]);
    expect(
      normalizeChannelPlugins([
        null,
        123,
        {},
        { id: "wechat", name: "WeChat", capabilities: "text" },
        { id: "sample", capabilities: ["text", null, "file"] },
      ]),
    ).toEqual([
      { id: "wechat", name: "WeChat", capabilities: undefined },
      { id: "sample", name: "sample", capabilities: ["text", "file"] },
    ]);
  });

  it("filters malformed bindings lacking a string provider", () => {
    expect(normalizeChannelBindings({})).toEqual([]);
    expect(
      normalizeChannelBindings([
        null,
        {},
        { provider: 123 },
        { id: "b1", provider: "wechat", enabled: true },
      ]),
    ).toEqual([{ id: "b1", provider: "wechat", enabled: true }]);
  });

  it("builds targets without throwing on null computers, plugins, or channels", () => {
    const targets = buildPairedChannelTargets({
      dataPresent: true,
      isPending: false,
      supportedProviders: ["wechat"],
      plugins: [{ id: "wechat", name: "WeChat", capabilities: undefined }],
      bindings: [
        {
          id: "b_offline",
          provider: "plugin.local.offline",
          enabled: false,
          runtime_status: "disconnected",
          created_at: "2026-01-01T00:00:00Z",
          updated_at: "2026-01-01T00:00:00Z",
        },
      ],
      computers: [
        null,
        "bad",
        {
          computer_id: "comp_1",
          status: "online",
          local_plugins: [
            null,
            { id: "p_bad", fingerprint: "fp1", enabled: true, channels: "bad" },
            {
              id: "p_ok",
              fingerprint: "fp2",
              enabled: true,
              channels: [
                null,
                {
                  id: "chat",
                  name: "Demo Chat",
                  status: "pairable",
                  capabilities: "text",
                },
              ],
            },
          ],
        },
      ],
      dedicatedProviders: new Set(["telegram"]),
      openParam: undefined,
      pinnedComputerId: null,
      resolveChannelName: (_provider, fallback) => fallback,
      canPairLocalChannel: (_plugin, channel) => channel.status === "pairable",
    });

    expect(Array.from(targets.keys())).toEqual([
      "wechat",
      "plugin.p_ok.chat",
      "plugin.local.offline",
    ]);
    expect(targets.get("plugin.p_ok.chat")?.capabilities).toEqual(["text"]);
  });
});
