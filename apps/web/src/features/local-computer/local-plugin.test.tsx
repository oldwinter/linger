import { render, screen } from "@testing-library/react";
import { expect, it } from "vitest";

import type { TeamHubLocalComputerPlugin } from "@/features/teamhub/teamhub-types";
import {
  canPairChannel,
  hasAcpRuntimeCapability,
  localExecutionBlocked,
  needsRuntimeSetup,
  normalizeLocalPlugins,
  pluginChoice,
  pluginModelName,
  pluginRuntimeSelection,
  pluginRuntimeStatus,
  splitPluginModelId,
} from "./local-plugin";
import { localComputersQueryOptions } from "./local-computer-queries";
import { LocalRuntimeInstallGuidance } from "./local-runtime-install-guidance";

const runtime: TeamHubLocalComputerPlugin = {
  id: "sample",
  name: "Sample",
  source: "local",
  enabled: true,
  installed: true,
  status: "ready",
  capabilities: ["runtime"],
  allowed_env: [],
  configured_env_keys: [],
  models: [],
};

it("keeps the package grant separate from the Computer execution policy", () => {
  const computer = { allow_unverified_plugins: false };
  const official = { ...runtime, allow_unverified: true };
  expect(localExecutionBlocked(computer, runtime)).toBe(true);
  expect(
    localExecutionBlocked(computer, { ...runtime, allow_unverified: false }),
  ).toBe(true);
  expect(localExecutionBlocked(computer, official)).toBe(false);
  expect(pluginRuntimeStatus({ ...official, enabled: false })).toBe("unknown");
  expect(pluginRuntimeStatus(official)).toBe("ready");
});

it("keeps provider routes opaque and filters each harness by its full ID", () => {
  const other = { ...runtime, id: "sample-2" };
  const models = [
    { id: "sample/host/model", label: "Host" },
    { id: 'sample-2/["host","model"]', label: "Other" },
  ];
  const selection = pluginRuntimeSelection({
    computer: {
      local_plugins: [
        runtime,
        other,
        { ...runtime, id: "off", enabled: false },
        { ...runtime, id: "docs", capabilities: ["skill"] },
      ],
    },
    runtime: { type: "acp", status: "ready", models },
    pluginId: other.id,
    modelId: models[0]!.id,
    models,
  });
  expect(hasAcpRuntimeCapability({})).toBe(false);
  expect(selection.enabledPlugins).toEqual([runtime, other]);
  expect(selection.modelOptions).toEqual([models[1]]);
  expect(selection.runtimeChoice(pluginChoice(other))).toEqual({
    runtimeType: "acp",
    pluginId: other.id,
  });
  expect(selection.defaultModel).toBe(models[1]);
  const removed = pluginRuntimeSelection({
    computer: { local_plugins: [runtime] },
    runtime: { type: "acp", status: "ready", models },
    pluginId: other.id,
    modelId: models[0]!.id,
    models,
  });
  expect(removed.activePlugin).toBeUndefined();
  expect(removed.modelOptions).toEqual([]);
  expect(splitPluginModelId("sample/host/model")?.rawModel).toBe("host/model");
  expect(pluginModelName('sample-2/["host","model"]')).toBe('["host","model"]');
  expect(splitPluginModelId(models[1]!.id)?.rawModel).toBe('["host","model"]');
});

it("asks for setup until a runtime has an account or a key", () => {
  const off = { ...runtime, enabled: false, status: "disabled" as const };
  const field = { key: "KEY", label: "Key", secret: true, required: true };
  const region = { ...field, key: "REGION", secret: false };
  const either = { ...off, allowed_env: [field] };
  expect(needsRuntimeSetup({ ...off, sign_in: "available" })).toBe(true);
  expect(needsRuntimeSetup({ ...off, sign_in: "signed_in" })).toBe(false);
  expect(needsRuntimeSetup({ ...either, sign_in: "available" })).toBe(true);
  expect(needsRuntimeSetup({ ...either, sign_in: "signed_in" })).toBe(false);
  expect(
    needsRuntimeSetup({
      ...either,
      configured_env_keys: ["KEY"],
      sign_in: "available",
    }),
  ).toBe(false);
  expect(
    needsRuntimeSetup({
      ...off,
      allowed_env: [field, region],
      sign_in: "signed_in",
    }),
  ).toBe(true);
});

it("uses only the selected plugin's install hint and keeps built-in commands separate", () => {
  const props = {
    computerName: "Test",
    runtimeTypes: ["acp", "codex"] as const,
    acpAppName: "Sample",
  };
  const view = render(<LocalRuntimeInstallGuidance {...props} />);
  expect(
    screen.getByText("Manage this runtime in Settings › Plugins."),
  ).toBeVisible();
  expect(
    [...view.container.querySelectorAll("code")].map((el) => el.textContent),
  ).toEqual(["npm install -g @openai/codex"]);
  view.rerender(
    <LocalRuntimeInstallGuidance
      {...props}
      acpInstallCommand="sample-install"
    />,
  );
  expect(screen.getByText("sample-install")).toBeVisible();
  expect(screen.queryByText(/Settings › Plugins/)).toBeNull();
});

it("uses per-channel preflight independently from other plugin capabilities", () => {
  const channel = { id: "chat", name: "Chat" };
  const plugin = {
    ...runtime,
    fingerprint: "a".repeat(64),
    channels: [channel],
  };
  expect(canPairChannel(plugin, channel)).toBe(false);
  expect(canPairChannel({ ...plugin, installed: false }, channel)).toBe(false);
  expect(
    canPairChannel(
      { ...plugin, status: "error" },
      { ...channel, status: "pairable" },
    ),
  ).toBe(true);
  for (const status of [
    "not_installed",
    "blocked",
    "authentication_required",
    "disabled",
    "error",
  ] as const)
    expect(canPairChannel(plugin, { ...channel, status })).toBe(false);
});

it("normalizes malformed local_plugins and guards needsRuntimeSetup and refetchInterval", () => {
  expect(normalizeLocalPlugins(undefined)).toBeUndefined();
  expect(normalizeLocalPlugins(null)).toBeUndefined();
  expect(normalizeLocalPlugins([])).toEqual([]);

  const normalized = normalizeLocalPlugins([
    null,
    "invalid",
    {
      id: "broken",
      name: "Broken",
      source: "local",
      enabled: false,
      installed: true,
      status: "authentication_required",
      capabilities: ["runtime", null],
      allowed_env: null,
      configured_env_keys: null,
      models: null,
      channels: [null],
      connectors: [
        null,
        {
          id: "future",
          name: "Future",
          transport: "http",
          status: "ready",
          tool_count: 1,
          authorization: "future_state_v2",
          authorization_attempt: "unknown_attempt",
        },
        {
          id: "proto",
          name: "Proto",
          transport: "http",
          status: "ready",
          tool_count: 1,
          authorization: "toString",
        },
        {
          id: "obj",
          name: "Obj",
          transport: "http",
          status: "ready",
          tool_count: 1,
          authorization: {},
        },
        {
          id: "valid",
          name: "Valid",
          transport: "http",
          status: "ready",
          tool_count: 1,
          authorization: "ready",
          authorization_attempt: "pending",
        },
      ],
      skills: [null],
    },
  ]);
  expect(normalized).toHaveLength(1);
  expect(normalized?.[0]).toMatchObject({
    id: "broken",
    allowed_env: [],
    configured_env_keys: [],
    capabilities: ["runtime"],
    models: [],
    channels: [],
    skills: [],
  });
  expect(normalized?.[0]?.connectors).toHaveLength(4);
  expect(normalized?.[0]?.connectors?.[0]?.authorization).toBeUndefined();
  expect(
    normalized?.[0]?.connectors?.[0]?.authorization_attempt,
  ).toBeUndefined();
  expect(normalized?.[0]?.connectors?.[1]?.authorization).toBeUndefined();
  expect(normalized?.[0]?.connectors?.[2]?.authorization).toBeUndefined();
  expect(normalized?.[0]?.connectors?.[3]?.authorization).toBe("ready");
  expect(normalized?.[0]?.connectors?.[3]?.authorization_attempt).toBe(
    "pending",
  );

  expect(needsRuntimeSetup(null)).toBe(false);
  expect(
    needsRuntimeSetup({
      ...runtime,
      enabled: false,
      status: "disabled",
      allowed_env: null as never,
      configured_env_keys: null as never,
      channels: [null as never],
    }),
  ).toBe(false);
  expect(
    needsRuntimeSetup({
      ...runtime,
      enabled: false,
      status: "disabled",
      allowed_env: [
        null as never,
        { key: "API_KEY", label: "API key", required: true, secret: true },
      ],
      configured_env_keys: null as never,
    }),
  ).toBe(true);

  const options = localComputersQueryOptions(
    { listTenantLocalComputers: async () => ({ items: [] }) } as never,
    "tenant-1",
  );
  const refetchInterval = options.refetchInterval as (query: {
    state: { data?: { items?: unknown[] } };
  }) => number | false;

  expect(
    refetchInterval({
      state: {
        data: {
          items: [
            null,
            {
              status: "online",
              local_plugins: [null, { enabled: true, connectors: [null] }],
            },
          ],
        },
      },
    }),
  ).toBe(false);
  expect(
    refetchInterval({
      state: {
        data: {
          items: [
            {
              status: "online",
              local_plugins: [
                null,
                {
                  enabled: true,
                  connectors: [null, { authorization_attempt: "pending" }],
                },
              ],
            },
          ],
        },
      },
    }),
  ).toBe(2500);
});
