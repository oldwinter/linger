import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { afterEach, describe, expect, it } from "vitest";

import { AirgapProvider } from "@/features/airgap/airgap-context";
import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";

import type { LocalModelHost } from "../local-models-queries";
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
    engine?: "missing" | "installable";
    free?: number;
    offline?: boolean;
    wrongTarget?: boolean;
  } = {},
) {
  const runtime = createTestTeamHubRuntime();
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  const actions: unknown[] = [];
  runtime.server
    .on("GET", "/v0/tenants/{tenantId}/voice-media-policy", () => ({
      local_speech_enabled: true,
      active_speech_provider: "local",
    }))
    .on("GET", `${root}local-models/multimodal-status`, async ({ params }) => {
      await options.delayed;
      return {
        computer_id: options.wrongTarget ? "other" : params.computerId,
        online: true,
        available: true,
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
          can_download: true,
          supported: true,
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
            params.computerId === "unknown"
              ? undefined
              : {
                  ...host,
                  platform:
                    params.computerId === "pc" ? "windows" : host.platform,
                  disk_free_bytes: options.free ?? host.disk_free_bytes,
                },
        },
        available: true,
        viewer_is_owner: true,
        models: [
          {
            id,
            name: id,
            state: "absent",
            engine: "mlx-audio",
            disk_size_bytes: disk,
            gpu_supported: true,
            languages: ["en"],
          },
        ],
      }))
      .on("POST", `${root}${path}/actions`, ({ body, params }) => {
        actions.push({ path, computer: params.computerId, body });
        return Response.json(
          { action: "download", computer_id: params.computerId, model_id: id },
          { status: 202 },
        );
      });
  }
  const panels = (computerId: string) => (
    <MemoryRouter>
      <QueryClientProvider client={client}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <AirgapProvider initialState={{ enabled: options.airgap ?? false }}>
            {(["asr", "tts"] as const).map((mode) => (
              <VoiceModelsUnifiedSection
                key={mode}
                mode={mode}
                computerId={computerId}
                computerName="Studio"
                computerOffline={false}
                tenantId={tenantId}
              />
            ))}
          </AirgapProvider>
        </TeamHubRuntimeProvider>
      </QueryClientProvider>
    </MemoryRouter>
  );
  const { rerender } = render(panels("mac"));
  return { actions, select: (id: string) => rerender(panels(id)) };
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
    [{ free: 2_467_900_000 }, /free space/],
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
});
