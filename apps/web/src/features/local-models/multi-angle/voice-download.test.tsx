import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { createMemoryRouter, MemoryRouter, RouterProvider } from "react-router";
import { afterEach, describe, expect, it } from "vitest";

import { AirgapProvider } from "@/features/airgap/airgap-context";
import { InterfaceContext } from "@/features/rooms/interface-mode/workspace-context";
import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import { VoiceSettingsPage } from "@/features/voice-settings/voice-settings-page";
import { DEFAULT_VOICE_SETTINGS } from "@/features/voice-settings/voice-settings-queries";
import { setLanguage } from "@/i18n/language";
import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";
import { teamHubErrorResponse } from "@/test/teamhub-test-server";

import { ModelsPage } from "../local-models-page";
import type { LocalModelHost } from "../local-models-queries";
import { macView } from "../local-models-test-support";
import { VoiceModelsUnifiedSection } from "./multi-angle-sections";
import { isHostAppleSilicon } from "./voice-models-enhanced";

const root = "/v0/tenants/{tenantId}/local-computers/{computerId}/";
const tenantId = "tenant-northstar";
const asr = "lx-qwen3-asr-1.7b-8bit";
const tts = "lx-qwen3-tts-0.6b-customvoice";
const host: LocalModelHost = {
  platform: "darwin",
  arch: "arm64",
  os_label: "macOS",
  engine_label: "Metal",
  ram_total_bytes: 24 * 1024 ** 3,
  disk_free_bytes: 12 * 1024 ** 3,
  gpus: [],
};

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((ready) => {
    resolve = ready;
  });
  return { promise, resolve };
}

function setup(
  options: {
    airgap?: boolean;
    delayed?: Promise<void>;
    delayedRefetch?: () => Promise<void> | undefined;
    engine?: "missing" | "installable";
    free?: number | null;
    refuseOnce?: boolean;
    installed?: boolean;
    busy?: boolean;
    denied?: boolean;
    platform?: string;
    arch?: string;
    page?: "voice" | "models";
    readonly?: boolean;
    simple?: boolean;
    status?: "error" | "unavailable";
    offline?: boolean;
    wrongTarget?: boolean;
    unknownHost?: boolean;
  } = {},
) {
  const runtime = createTestTeamHubRuntime();
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  const actions: unknown[] = [];
  const probes: string[] = [];
  const modelRefreshes: string[] = [];
  let repaired = false;
  const computer = {
    computer_id: "mac",
    display_name: "Studio",
    status: "online" as const,
    host,
  };
  runtime.seed.localComputers = [
    { ...runtime.seed.localComputers[0]!, ...computer },
  ];
  runtime.server
    .on("POST", `${root}local-models`, ({ params }) => {
      modelRefreshes.push(params.computerId ?? "");
      return Response.json(
        { action: "refresh", computer_id: params.computerId },
        { status: 202 },
      );
    })
    .on("GET", "/v0/tenants/{tenantId}/voice-settings", () => ({
      ...DEFAULT_VOICE_SETTINGS,
      local_computer_id: "mac",
      speech_provider: "local",
    }))
    .on("GET", `${root}local-models`, () => macView({ computer, models: [] }))
    .on("GET", `${root}model-source`, () => ({
      computer_id: "mac",
      online: true,
      viewer_is_owner: true,
    }))
    .on("GET", `${root}local-models/static-metrics`, () => ({
      computer_id: "mac",
      available: true,
      models: [],
    }))
    .on("GET", `${root}local-models/hardware-accel`, () => ({
      computer_id: "mac",
      enabled: true,
      available_providers: ["metal"],
    }))
    .on(
      "POST",
      `${root}local-models/multimodal-actions`,
      ({ body, params }) => {
        actions.push({ path: "engine", computer: params.computerId, body });
        repaired = true;
        return {
          accepted: true,
          status: {
            computer_id: params.computerId,
            available: true,
            online: true,
          },
        };
      },
    )
    .on("GET", "/v0/tenants/{tenantId}/voice-media-policy", () => ({
      local_speech_enabled: true,
      active_speech_provider: "local",
      soniox_key: { source: "none" },
      openai_key: { source: "none" },
      xai_key: { source: "none" },
    }))
    .on("GET", `${root}local-models/multimodal-status`, async ({ params }) => {
      probes.push(params.tenantId ?? "");
      if (params.tenantId === tenantId) await options.delayed;
      const refetchWait = options.delayedRefetch?.();
      if (refetchWait) await refetchWait;
      if (options.status === "error")
        return Response.json({ code: "UNAVAILABLE" }, { status: 503 });
      return {
        computer_id: options.wrongTarget ? "other" : params.computerId,
        online: true,
        available: options.status !== "unavailable",
        management_available: true,
        engines: [
          {
            id: "mlx-audio",
            state: options.engine ? "absent" : "installed",
            installed: !options.engine,
            can_install: options.engine === "installable",
            supported: true,
          },
        ],
        models: [asr, tts].map((id) => ({
          id,
          engine: "mlx-audio",
          state: options.busy
            ? "removing"
            : options.installed
              ? "installed"
              : "absent",
          installed: !!options.installed,
          can_download: !options.installed && !options.busy,
          supported: !options.denied,
        })),
      };
    });
  for (const [path, id, disk] of [
    ["local-speech", asr, 2_467_900_000],
    ["local-tts", tts, 1_973_600_000],
  ] as const) {
    runtime.server
      .on("GET", `${root}${path}`, ({ params }) => ({
        computer: {
          computer_id: params.computerId,
          display_name: "Studio",
          status: options.offline ? "offline" : "online",
          host:
            params.computerId === "unknown" || options.unknownHost
              ? undefined
              : {
                  ...host,
                  platform:
                    params.computerId === "pc"
                      ? "windows"
                      : (options.platform ?? host.platform),
                  arch: options.arch ?? host.arch,
                  disk_free_bytes:
                    options.free === null
                      ? undefined
                      : (options.free ?? host.disk_free_bytes),
                },
        },
        available: true,
        viewer_is_owner: !options.readonly,
        models: [
          {
            id,
            name: id,
            state: options.installed
              ? options.engine && !repaired
                ? "failed"
                : "idle"
              : "absent",
            error:
              options.installed && options.engine && !repaired
                ? { code: "TOOL_NOT_INSTALLED", message: "" }
                : undefined,
            engine: "mlx-audio",
            disk_size_bytes: disk,
            gpu_supported: true,
            languages: ["en"],
          },
        ],
      }))
      .on("POST", `${root}${path}/actions`, ({ body, params }) => {
        if ((body as { action: string }).action === "load")
          return Response.json(
            { action: "load", computer_id: params.computerId, model_id: id },
            { status: 202 },
          );
        actions.push({ path, computer: params.computerId, body });
        if (options.refuseOnce && actions.length === 1)
          return teamHubErrorResponse(
            409,
            path === "local-speech"
              ? "LOCAL_SPEECH_DISK_INSUFFICIENT"
              : "LOCAL_TTS_DISK_INSUFFICIENT",
          );
        return Response.json(
          { action: "download", computer_id: params.computerId, model_id: id },
          { status: 202 },
        );
      });
  }
  const router = options.page
    ? createMemoryRouter(
        [
          {
            path: "/t/:tenantId/settings/:page",
            element:
              options.page === "voice" ? (
                <VoiceSettingsPage />
              ) : (
                <ModelsPage initialTab="local" />
              ),
          },
        ],
        { initialEntries: [`/t/${tenantId}/settings/${options.page}`] },
      )
    : undefined;
  const everydayContext = options.simple
    ? ({ simple: true } as unknown as NonNullable<
        React.ContextType<typeof InterfaceContext>
      >)
    : null;
  const panels = (computerId: string, tenant = tenantId) => {
    const content = (
      <QueryClientProvider client={client}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <AirgapProvider initialState={{ enabled: options.airgap ?? false }}>
            {router ? (
              <RouterProvider router={router} />
            ) : (
              <MemoryRouter>
                {(["asr", "tts"] as const).map((mode) => (
                  <VoiceModelsUnifiedSection
                    key={mode}
                    mode={mode}
                    computerId={computerId}
                    computerName="Studio"
                    computerOffline={false}
                    tenantId={tenant}
                  />
                ))}
              </MemoryRouter>
            )}
          </AirgapProvider>
        </TeamHubRuntimeProvider>
      </QueryClientProvider>
    );
    return everydayContext ? (
      <InterfaceContext.Provider value={everydayContext}>
        {content}
      </InterfaceContext.Provider>
    ) : (
      content
    );
  };
  const { rerender } = render(panels("mac"));
  return {
    actions,
    modelRefreshes,
    probes,
    select: (id: string, tenant?: string) => rerender(panels(id, tenant)),
  };
}

async function downloads() {
  return Promise.all(
    [/Download Qwen3-ASR/, /Download Qwen3-TTS/].map((name) =>
      screen.findByRole("button", { name }),
    ),
  );
}

describe("Voice downloads on the selected computer", () => {
  afterEach(cleanup);

  it("uses the public host platform even if a conflicting probe or Metal label is present", () => {
    expect(isHostAppleSilicon(host)).toBe(true);
    expect(
      isHostAppleSilicon({ ...host, platform: "linux", os: "darwin" }),
    ).toBe(false);
    expect(isHostAppleSilicon({ ...host, arch: "x86_64" })).toBe(false);
    expect(isHostAppleSilicon({ ...host, arch: undefined })).toBe(false);
    expect(
      isHostAppleSilicon({ platform: " ", os: "darwin", arch: "arm64" }),
    ).toBe(true);
  });

  it("waits for capabilities then sends one targeted action per model, including automatic engine setup", async () => {
    const pending = deferred();
    const { actions } = setup({
      delayed: pending.promise,
      engine: "installable",
    });
    const buttons = await downloads();
    for (const button of buttons) {
      expect(button).toBeDisabled();
      expect(button).toHaveAccessibleDescription(/Checking/);
      fireEvent.click(button);
    }
    expect(actions).toEqual([]);
    await act(async () => pending.resolve());
    for (const button of buttons) {
      await waitFor(() => expect(button).toBeEnabled());
      expect(button).toHaveAccessibleDescription(/installed with the model/);
      fireEvent.click(button);
    }
    await waitFor(() =>
      expect(actions).toEqual([
        {
          computer: "mac",
          path: "local-speech",
          body: { action: "download", model_id: asr, include_gpu_engine: true },
        },
        {
          computer: "mac",
          path: "local-tts",
          body: { action: "download", model_id: tts, include_gpu_engine: true },
        },
      ]),
    );
  });

  it("ignores a late Mac response after switching targets and distinguishes unknown from incompatible", async () => {
    const pending = deferred();
    const { actions, select } = setup({ delayed: pending.promise });
    await downloads();
    select("pc");
    await screen.findByText(/Use FunASR Nano/);
    await act(async () => pending.resolve());
    for (const button of await downloads()) {
      expect(button).toBeDisabled();
      expect(button).toHaveAccessibleDescription(/Requires Apple Silicon/);
    }
    select("unknown");
    for (const button of await downloads()) {
      expect(button).toBeDisabled();
      expect(button).toHaveAccessibleDescription(/reported its chip/);
    }
    expect(actions).toEqual([]);
  });

  it.each([
    [{ engine: "missing" }, /can’t be installed/],
    [{ wrongTarget: true }, /confirm voice support/],
    [{ airgap: true }, /Air-Gapped Mode/],
    [{ offline: true }, /offline/],
  ] as const)("explains the download block for %j", async (options, reason) => {
    const { actions } = setup(options);
    for (const button of await downloads()) {
      await waitFor(() => expect(button).toHaveAccessibleDescription(reason));
      expect(button).toBeDisabled();
      fireEvent.click(button);
    }
    expect(actions).toEqual([]);
  });

  it.each([2_467_900_000, null, 2_467_900_000 + 512 * 1024 ** 2 - 1])(
    "warns without locking the destination check on a cached space value of %s",
    async (free) => {
      const { actions } = setup({ free });
      const [button] = await downloads();
      await waitFor(() => expect(button).toBeEnabled());
      expect(button).toHaveAccessibleDescription(
        free === null
          ? /check.*space/i
          : free === 2_467_900_000
            ? /free space/
            : /less than 0.1 GB/,
      );
      fireEvent.click(button!);
      await waitFor(() => expect(actions).toHaveLength(1));
    },
  );

  it.each([
    { platform: "windows", offline: true },
    { platform: "win32", airgap: true },
    { platform: "linux", readonly: true },
  ])("prioritizes incompatible targets for %j", async (options) => {
    const { probes, actions } = setup(options);
    for (const button of await downloads()) {
      expect(button).toBeDisabled();
      expect(button).toHaveAccessibleDescription(
        /Requires Apple Silicon.*(Kokoro|FunASR)/,
      );
      fireEvent.click(button);
    }
    expect(probes).toEqual([]);
    expect(actions).toEqual([]);
  });

  it.each([
    { busy: true },
    { denied: true },
    { readonly: true },
    { airgap: true },
    { offline: true },
  ])("does not repair through a block for %j", async (guard) => {
    const { actions } = setup({
      installed: true,
      engine: "installable",
      ...guard,
    });
    for (const button of await screen.findAllByRole("button", {
      name: /Retry Qwen3/,
    })) {
      await waitFor(() =>
        expect(button).not.toHaveAccessibleDescription(/Checking/),
      );
      expect(button).toBeDisabled();
      fireEvent.click(button);
    }
    expect(actions).toEqual([]);
  });

  it.each(["error", "unavailable"] as const)(
    "recovers from a capability %s without reopening the page",
    async (status) => {
      const config: { status?: typeof status } = { status };
      const { probes } = setup(config);
      const buttons = await downloads();
      const check = await screen.findByRole("button", {
        name: /Check again.*Qwen3-ASR/,
      });
      expect(probes).toHaveLength(1);
      expect(buttons[0]).toBeDisabled();
      delete config.status;
      fireEvent.click(check);
      await waitFor(() => expect(buttons[1]).toBeEnabled());
      expect(probes).toHaveLength(2);
    },
  );

  it("keeps an old tenant response out of the new tenant, including a blank tenant", async () => {
    const pending = deferred();
    const { select, probes } = setup({ delayed: pending.promise });
    await downloads();
    select("mac", "");
    await act(async () => pending.resolve());
    expect(probes).toEqual([tenantId]);
    select("mac", "tenant-other");
    await waitFor(() => expect(probes).toEqual([tenantId, "tenant-other"]));
  });

  it.each(["models", "voice"] as const)(
    "can retry after a live refusal on the %s page even with an unchanged estimate",
    async (page) => {
      const { actions } = setup({ page, free: 1, refuseOnce: true });
      if (page === "models")
        await waitFor(() =>
          fireEvent.click(document.querySelector('[data-angle-tab="asr"]')!),
        );
      const button = await screen.findByRole("button", {
        name: /Download Qwen3-ASR/,
      });
      await waitFor(() => expect(button).toBeEnabled());
      fireEvent.click(button);
      const error = await screen.findByText(/Not enough free disk space/);
      expect(button).toBeEnabled();
      fireEvent.click(button);
      await waitFor(() => expect(error).not.toBeInTheDocument());
      expect(actions).toHaveLength(2);
      expect(actions[1]).toEqual(actions[0]);
    },
  );

  it.each([
    ["models", "zh-CN"],
    ["models", "en"],
    ["voice", "zh-CN"],
    ["voice", "en"],
  ] as const)(
    "repairs only the missing engine from the %s page in %s",
    async (page, lang) => {
      await setLanguage(lang);
      try {
        const { actions } = setup({
          page,
          installed: true,
          engine: "installable",
          free: 0,
        });
        if (page === "models")
          await waitFor(() =>
            fireEvent.click(document.querySelector('[data-angle-tab="tts"]')!),
          );
        const button = await screen.findByRole("button", {
          name: new RegExp(
            `${lang === "en" ? "Retry" : "\u91cd\u8bd5"} Qwen3-${page === "voice" ? "ASR" : "TTS"}`,
          ),
        });
        await waitFor(() => expect(button).toBeEnabled());
        fireEvent.click(button);
        await waitFor(() =>
          expect(actions).toEqual([
            {
              computer: "mac",
              path: "engine",
              body: {
                action: "install",
                target_type: "engine",
                target_id: "mlx-audio",
              },
            },
          ]),
        );
        await waitFor(() =>
          expect(
            screen.getByRole("radio", {
              name: page === "voice" ? /Qwen3-ASR/ : /Qwen3-TTS/,
            }),
          ).toBeEnabled(),
        );
        expect(actions).toHaveLength(1);
      } finally {
        await setLanguage("en");
      }
    },
  );

  it.each(["en", "zh-CN"] as const)(
    "keeps platform reason, aria-describedby target, and Check again visible in Everyday Mode (%s) without leaking engineering badges",
    async (lang) => {
      await setLanguage(lang);
      try {
        const incompatible = setup({
          page: "voice",
          platform: "windows",
          simple: true,
        });
        const expectedPlatform =
          lang === "en"
            ? /Requires Apple Silicon/
            : /\u9700\u8981 Apple \u82af\u7247 Mac/;
        for (const pattern of [/Qwen3-ASR/, /Qwen3-TTS/]) {
          const button = await screen.findByRole("button", { name: pattern });
          expect(button).toBeDisabled();
          const describedBy = button.getAttribute("aria-describedby");
          expect(describedBy).toBeTruthy();
          const target = document.getElementById(describedBy!);
          expect(target).not.toBeNull();
          expect(target).toBeVisible();
          expect(button).toHaveAccessibleDescription(expectedPlatform);
        }
        expect(document.querySelector("[data-voice-engine-badge]")).toBeNull();
        expect(incompatible.probes).toEqual([]);

        cleanup();

        const config: {
          page: "voice";
          simple: true;
          status?: "error";
        } = { page: "voice", simple: true, status: "error" };
        setup(config);
        const asrButton = await screen.findByRole("button", {
          name: /Qwen3-ASR/,
        });
        await waitFor(() => expect(asrButton).toBeDisabled());
        const describedBy = asrButton.getAttribute("aria-describedby");
        expect(describedBy).toBeTruthy();
        expect(document.getElementById(describedBy!)).toBeVisible();
        const checkAgain = await screen.findByRole("button", {
          name:
            lang === "en"
              ? /Check again.*Qwen3-ASR/
              : /\u91cd\u65b0\u68c0\u67e5.*Qwen3-ASR/,
        });
        delete config.status;
        fireEvent.click(checkAgain);
        await waitFor(() => expect(asrButton).toBeEnabled());
        expect(asrButton.getAttribute("aria-describedby")).toBeNull();
        expect(document.querySelector("[data-voice-engine-badge]")).toBeNull();
      } finally {
        await setLanguage("en");
      }
    },
  );

  it("shows airgap block and Intel Mac incompatibility with valid aria-describedby in Everyday Mode", async () => {
    setup({
      page: "voice",
      simple: true,
      airgap: true,
    });
    for (const button of await downloads()) {
      expect(button).toBeDisabled();
      const describedBy = button.getAttribute("aria-describedby");
      expect(describedBy).toBeTruthy();
      expect(document.getElementById(describedBy!)).toBeVisible();
      expect(button).toHaveAccessibleDescription(/Air-Gapped Mode/);
    }
    cleanup();

    setup({
      page: "voice",
      simple: true,
      platform: "darwin",
      arch: "x86_64",
    });
    for (const button of await downloads()) {
      expect(button).toBeDisabled();
      const describedBy = button.getAttribute("aria-describedby");
      expect(describedBy).toBeTruthy();
      expect(document.getElementById(describedBy!)).toBeVisible();
      expect(button).toHaveAccessibleDescription(/Requires Apple Silicon/);
    }
  });

  it("shows low-disk warning without platform mismatch in Everyday Mode on Apple Silicon", async () => {
    setup({
      page: "voice",
      simple: true,
      free: 2_300_000_000,
    });
    const asrButton = await screen.findByRole("button", {
      name: /Download Qwen3-ASR/,
    });
    await waitFor(() => expect(asrButton).toBeEnabled());
    const describedBy = asrButton.getAttribute("aria-describedby");
    expect(describedBy).toBeTruthy();
    const target = document.getElementById(describedBy!);
    expect(target).toBeVisible();
    expect(asrButton).toHaveAccessibleDescription(/short by about/);
    expect(asrButton).not.toHaveAccessibleDescription(/Requires Apple Silicon/);
  });

  it("provides Check again recovery when computer.host is initially unknown and enables download once Apple Silicon arrives", async () => {
    const config: {
      unknownHost: boolean;
      platform?: string;
    } = { unknownHost: true };
    const { probes, modelRefreshes } = setup(config);
    const buttons = await downloads();
    for (const button of buttons) {
      expect(button).toBeDisabled();
      expect(button).toHaveAccessibleDescription(/reported its chip/);
    }
    expect(probes).toEqual([]);
    const checkAgain = await screen.findByRole("button", {
      name: /Check again.*Qwen3-ASR/,
    });
    config.unknownHost = false;
    fireEvent.click(checkAgain);
    await waitFor(() => expect(modelRefreshes).toEqual(["mac"]));
    for (const button of buttons) {
      await waitFor(() => expect(button).toBeEnabled());
    }
    expect(probes).toEqual([tenantId]);
  });

  it("updates unknown host to platform-unsupported without probing capabilities when recheck returns Windows", async () => {
    const config: {
      unknownHost: boolean;
      platform?: string;
    } = { unknownHost: true };
    const { probes } = setup(config);
    const buttons = await downloads();
    const checkAgain = await screen.findByRole("button", {
      name: /Check again.*Qwen3-ASR/,
    });
    config.unknownHost = false;
    config.platform = "windows";
    fireEvent.click(checkAgain);
    for (const button of buttons) {
      await waitFor(() =>
        expect(button).toHaveAccessibleDescription(/Requires Apple Silicon/),
      );
      expect(button).toBeDisabled();
    }
    expect(
      screen.queryByRole("button", { name: /Check again.*Qwen3-ASR/ }),
    ).toBeNull();
    expect(probes).toEqual([]);
  });

  it.each(["error", "unavailable"] as const)(
    "shows checking state while refetching capabilities after %s",
    async (initialStatus) => {
      const refetchGate: { current?: ReturnType<typeof deferred> } = {};
      const config: {
        status?: "error" | "unavailable";
        delayedRefetch?: () => Promise<void> | undefined;
      } = {
        status: initialStatus,
        delayedRefetch: () => refetchGate.current?.promise,
      };
      setup(config);
      const buttons = await downloads();
      const checkAgain = await screen.findByRole("button", {
        name: /Check again.*Qwen3-ASR/,
      });
      expect(buttons[0]).toHaveAccessibleDescription(/confirm voice support/);
      const nextRequest = deferred();
      refetchGate.current = nextRequest;
      delete config.status;
      fireEvent.click(checkAgain);
      await waitFor(() =>
        expect(buttons[0]).toHaveAccessibleDescription(/Checking/),
      );
      expect(
        screen.queryByRole("button", { name: /Check again.*Qwen3-ASR/ }),
      ).toBeNull();
      await act(async () => nextRequest.resolve());
      for (const button of buttons) {
        await waitFor(() => expect(button).toBeEnabled());
      }
    },
  );
});
