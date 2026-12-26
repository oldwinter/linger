import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { LocalModel } from "../local-models-queries";
import type { ModelEntry } from "../local-models-rules";
import type {
  DesktopModelPresetsApi,
  LocalModelPresetCapabilities,
  LocalModelPresetView,
  LocalModelRuntimePreset,
} from "./model-presets-client";
import { ModelRuntimePresetsPanel } from "./model-runtime-presets-panel";
import { containsSimpleModeJargon } from "./simple-mode-copy";

function makeEntry(
  overrides: Partial<LocalModel> = {},
  status: "idle" | "loaded" | "loading" = "idle",
): ModelEntry {
  const model: LocalModel = {
    availability: { downloadable: true },
    context_tokens: 32768,
    description: "",
    download_bytes: 5 * 1024 ** 3,
    engine: "omlx",
    engine_label: "oMLX · Apple Silicon Metal",
    fit: "unified",
    id: "qwen3-8b:4bit",
    memory_bytes: 5 * 1024 ** 3,
    name: "Qwen3 8B",
    quant: "4bit",
    recommended: false,
    state: status,
    vision: false,
    ...overrides,
  };
  return {
    model,
    status,
    used_by: [],
  };
}

function makeOmlxCapabilities(): LocalModelPresetCapabilities {
  return {
    bounds: {
      contextLengthMax: 65536,
      contextLengthMin: 512,
      hotCacheMaxMbMax: 10240,
      hotCacheMaxMbMin: 128,
      maxTokensMax: 65536,
      maxTokensMin: 64,
      memoryGuardGbMax: 20,
      memoryGuardGbMin: 2,
      pagedSsdCacheMaxGbMax: 256,
      pagedSsdCacheMaxGbMin: 1,
      temperatureMax: 2,
      temperatureMin: 0,
    },
    engine: "omlx",
    managed: true,
    readOnly: false,
    supportsCommonParams: true,
    supportsContext: true,
    supportsHotCache: true,
    supportsMaxTokens: true,
    supportsMemoryGuard: true,
    supportsReloadApply: true,
    supportsSsdCache: true,
    supportsTemperature: true,
  };
}

function makeLlamaCapabilities(): LocalModelPresetCapabilities {
  return {
    bounds: {
      contextLengthMax: 65536,
      contextLengthMin: 512,
      maxTokensMax: 65536,
      maxTokensMin: 64,
      temperatureMax: 2,
      temperatureMin: 0,
    },
    engine: "llama.cpp",
    managed: true,
    readOnly: false,
    supportsCommonParams: true,
    supportsContext: true,
    supportsHotCache: false,
    supportsMaxTokens: true,
    supportsMemoryGuard: false,
    supportsReloadApply: true,
    supportsSsdCache: false,
    supportsTemperature: true,
  };
}

function makeReadOnlyCapabilities(
  engine = "ollama",
): LocalModelPresetCapabilities {
  return {
    bounds: {
      contextLengthMax: 65536,
      contextLengthMin: 512,
      maxTokensMax: 65536,
      maxTokensMin: 64,
      temperatureMax: 2,
      temperatureMin: 0,
    },
    engine,
    managed: false,
    readOnly: true,
    referenceConfig:
      "# Modelfile for qwen3-8b\nFROM qwen3-8b\nPARAMETER num_ctx 32768\nPARAMETER temperature 0.7\nPARAMETER num_predict 4096",
    referenceConfigHint: "Apply these parameters in Ollama.",
    supportsCommonParams: false,
    supportsContext: false,
    supportsHotCache: false,
    supportsMaxTokens: false,
    supportsMemoryGuard: false,
    supportsReloadApply: false,
    supportsSsdCache: false,
    supportsTemperature: false,
  };
}

function installDesktopPresetsBridge(api: DesktopModelPresetsApi) {
  (
    window as {
      lingerDesktop?: { localModelsUx?: DesktopModelPresetsApi };
    }
  ).lingerDesktop = { localModelsUx: api };
}

afterEach(() => {
  delete (window as { lingerDesktop?: unknown }).lingerDesktop;
  vi.restoreAllMocks();
});

describe("ModelRuntimePresetsPanel", () => {
  it("edits, saves, persists across remount, and restores defaults for an unloaded managed oMLX model offline", async () => {
    const defaults: LocalModelRuntimePreset = {
      contextLength: 32768,
      hotCacheMaxSize: "1GB",
      maxTokens: 4096,
      memoryGuardGb: 15,
      pagedSsdCacheMaxSize: "32GB",
      temperature: 0.7,
    };
    let saved: LocalModelRuntimePreset | undefined;
    const caps = makeOmlxCapabilities();
    const api: DesktopModelPresetsApi = {
      deleteModelPreset: vi.fn(async () => {
        saved = undefined;
        return {
          data: {
            appliedMode: "next_load" as const,
            capabilities: caps,
            defaults,
            deleted: true,
            modelId: "qwen3-8b:4bit",
            restartedOmlx: false,
          },
          ok: true as const,
        };
      }),
      getModelPreset: vi.fn(async () => ({
        data: {
          capabilities: caps,
          defaults,
          effective: saved ? { ...defaults, ...saved } : defaults,
          hasCustomPreset: Boolean(saved),
          modelId: "qwen3-8b:4bit",
          modelState: "idle",
          ...(saved ? { preset: saved } : {}),
        } satisfies LocalModelPresetView,
        ok: true as const,
      })),
      saveModelPreset: vi.fn(async ({ preset }) => {
        saved = preset;
        return {
          data: {
            appliedMode: "next_load" as const,
            capabilities: caps,
            defaults,
            effective: { ...defaults, ...preset },
            hasCustomPreset: true,
            modelId: "qwen3-8b:4bit",
            modelState: "idle",
            preset,
            restartedOmlx: false,
          },
          ok: true as const,
        };
      }),
    };
    installDesktopPresetsBridge(api);

    // Offline (disabled=true from TeamHub offline) must still allow editing on local Desktop.
    const { unmount } = render(
      <ModelRuntimePresetsPanel
        disabled
        entry={makeEntry({}, "idle")}
        isLocalDesktop
      />,
    );

    const memInput = await screen.findByLabelText(/Memory guard limit/i);
    expect(screen.getByLabelText(/RAM KV cache limit/i)).toBeInTheDocument();
    expect(screen.getByLabelText(/SSD KV cache limit/i)).toBeInTheDocument();

    fireEvent.change(memInput, { target: { value: "12" } });
    fireEvent.change(screen.getByLabelText(/Context length/i), {
      target: { value: "16384" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Save preset" }));

    await waitFor(() => {
      expect(api.saveModelPreset).toHaveBeenCalledWith(
        expect.objectContaining({
          applyNow: false,
          modelId: "qwen3-8b:4bit",
          preset: {
            contextLength: 16384,
            memoryGuardGb: 12,
          },
        }),
      );
    });
    expect(await screen.findByText(/Custom preset/i)).toBeInTheDocument();

    // Unmount and remount to prove persistence across refreshes.
    unmount();
    render(
      <ModelRuntimePresetsPanel
        disabled
        entry={makeEntry({}, "idle")}
        isLocalDesktop
      />,
    );

    const reloadedMem =
      await screen.findByLabelText<HTMLInputElement>(/Memory guard limit/i);
    await waitFor(() => {
      expect(reloadedMem.value).toBe("12");
    });

    fireEvent.click(screen.getByRole("button", { name: /Restore defaults/i }));
    await waitFor(() => {
      expect(api.deleteModelPreset).toHaveBeenCalled();
      expect(reloadedMem.value).toBe("");
      expect(reloadedMem.placeholder).toBe("15");
    });
  });

  it("distinguishes Save for next load vs Apply now & reload when model is loaded", async () => {
    const defaults: LocalModelRuntimePreset = {
      contextLength: 32768,
      hotCacheMaxSize: "1GB",
      maxTokens: 4096,
      memoryGuardGb: 15,
      pagedSsdCacheMaxSize: "32GB",
      temperature: 0.7,
    };
    const caps = makeOmlxCapabilities();
    const saveModelPreset = vi.fn(async ({ applyNow, preset }) => ({
      data: {
        appliedMode: applyNow ? ("reloaded" as const) : ("next_load" as const),
        capabilities: caps,
        defaults,
        effective: { ...defaults, ...preset },
        hasCustomPreset: true,
        modelId: "qwen3-8b:4bit",
        modelState: "loaded",
        preset,
        reloadedModelId: applyNow ? "qwen3-8b:4bit" : undefined,
        restartedOmlx: Boolean(applyNow),
      },
      ok: true as const,
    }));
    installDesktopPresetsBridge({
      deleteModelPreset: vi.fn(),
      getModelPreset: vi.fn(async () => ({
        data: {
          capabilities: caps,
          defaults,
          effective: defaults,
          hasCustomPreset: false,
          modelId: "qwen3-8b:4bit",
          modelState: "loaded",
        },
        ok: true as const,
      })),
      saveModelPreset,
    });

    render(
      <ModelRuntimePresetsPanel
        entry={makeEntry({}, "loaded")}
        isLocalDesktop
      />,
    );

    const tempInput = await screen.findByLabelText(/Temperature/i);
    fireEvent.change(tempInput, { target: { value: "0.4" } });

    const nextLoadBtn = screen.getByRole("button", {
      name: "Save for next load",
    });
    const applyReloadBtn = screen.getByRole("button", {
      name: "Apply now & reload",
    });
    expect(nextLoadBtn).toBeEnabled();
    expect(applyReloadBtn).toBeEnabled();

    fireEvent.click(applyReloadBtn);
    await waitFor(() => {
      expect(saveModelPreset).toHaveBeenCalledWith(
        expect.objectContaining({ applyNow: true }),
      );
    });
    expect(
      await screen.findByText(/engine restarted with new memory limits/i),
    ).toBeInTheDocument();
  });

  it("hides memory/KV cache controls for managed llama.cpp models", async () => {
    const caps = makeLlamaCapabilities();
    const defaults: LocalModelRuntimePreset = {
      contextLength: 32768,
      maxTokens: 4096,
      temperature: 0.7,
    };
    installDesktopPresetsBridge({
      deleteModelPreset: vi.fn(),
      getModelPreset: vi.fn(async () => ({
        data: {
          capabilities: caps,
          defaults,
          effective: defaults,
          hasCustomPreset: false,
          modelId: "qwen3-4b:Q4_K_M",
          modelState: "idle",
        },
        ok: true as const,
      })),
      saveModelPreset: vi.fn(),
    });

    render(
      <ModelRuntimePresetsPanel
        entry={makeEntry(
          {
            engine: "llama.cpp",
            engine_label: "llama.cpp · Metal",
            id: "qwen3-4b:Q4_K_M",
          },
          "idle",
        )}
        isLocalDesktop
      />,
    );

    expect(await screen.findByLabelText(/Context length/i)).toBeInTheDocument();
    expect(screen.queryByLabelText(/Memory guard limit/i)).toBeNull();
    expect(screen.queryByLabelText(/RAM KV cache limit/i)).toBeNull();
    expect(
      screen.getByText(/managed automatically for this engine/i),
    ).toBeInTheDocument();
  });

  it("renders read-only notice and copyable reference config for external engines", async () => {
    const caps = makeReadOnlyCapabilities("ollama");
    const defaults: LocalModelRuntimePreset = {
      contextLength: 32768,
      maxTokens: 4096,
      temperature: 0.7,
    };
    installDesktopPresetsBridge({
      deleteModelPreset: vi.fn(),
      getModelPreset: vi.fn(async () => ({
        data: {
          capabilities: caps,
          defaults,
          effective: defaults,
          hasCustomPreset: false,
          modelId: "qwen3-8b",
          modelState: "idle",
        },
        ok: true as const,
      })),
      saveModelPreset: vi.fn(),
    });

    render(
      <ModelRuntimePresetsPanel
        entry={makeEntry(
          {
            engine: undefined,
            engine_label: "Ollama (external)",
            id: "qwen3-8b",
          },
          "idle",
        )}
        isLocalDesktop
      />,
    );

    expect(
      await screen.findByText(/LingerX will not modify or restart it/i),
    ).toBeInTheDocument();
    expect(screen.getByText(/PARAMETER num_ctx 32768/)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Save preset" })).toBeNull();
    expect(
      screen.getByRole("button", { name: /Copy configuration/i }),
    ).toBeInTheDocument();
  });

  it("starts collapsed in Simple Mode and renders zero developer jargon when expanded", async () => {
    const caps = makeOmlxCapabilities();
    const defaults: LocalModelRuntimePreset = {
      contextLength: 32768,
      hotCacheMaxSize: "1GB",
      maxTokens: 4096,
      memoryGuardGb: 15,
      pagedSsdCacheMaxSize: "32GB",
      temperature: 0.7,
    };
    installDesktopPresetsBridge({
      deleteModelPreset: vi.fn(),
      getModelPreset: vi.fn(async () => ({
        data: {
          capabilities: caps,
          defaults,
          effective: defaults,
          hasCustomPreset: false,
          modelId: "qwen3-8b:4bit",
          modelState: "idle",
        },
        ok: true as const,
      })),
      saveModelPreset: vi.fn(),
    });

    const { container } = render(
      <ModelRuntimePresetsPanel
        entry={makeEntry({}, "idle")}
        isLocalDesktop
        isSimpleMode
      />,
    );

    const toggle = screen.getByRole("button", {
      name: /Adjust/i,
    });
    expect(toggle).toHaveAttribute("aria-expanded", "false");
    expect(screen.queryByLabelText(/Conversation memory length/i)).toBeNull();

    fireEvent.click(toggle);
    expect(toggle).toHaveAttribute("aria-expanded", "true");
    await screen.findByLabelText(/Conversation memory length/i);

    const renderedText = container.textContent ?? "";
    expect(containsSimpleModeJargon(renderedText)).toBe(false);
  });

  it("clears previous model draft and disables save when switching models and GET fails (P2 #9)", async () => {
    const caps = makeOmlxCapabilities();
    const defaults: LocalModelRuntimePreset = {
      contextLength: 32768,
      hotCacheMaxSize: "1GB",
      maxTokens: 4096,
      memoryGuardGb: 15,
      pagedSsdCacheMaxSize: "32GB",
      temperature: 0.7,
    };
    const saveModelPreset = vi.fn();
    installDesktopPresetsBridge({
      deleteModelPreset: vi.fn(),
      getModelPreset: vi.fn(async ({ modelId }) => {
        if (modelId === "model-a:4bit") {
          return {
            data: {
              capabilities: caps,
              defaults,
              effective: defaults,
              hasCustomPreset: false,
              modelId,
              modelState: "idle",
            },
            ok: true as const,
          };
        }
        return {
          code: "DAEMON_UNAVAILABLE",
          message: "Failed to read model B",
          ok: false as const,
        };
      }),
      saveModelPreset,
    });

    const { rerender } = render(
      <ModelRuntimePresetsPanel
        entry={makeEntry({ id: "model-a:4bit", name: "Model A" }, "idle")}
        isLocalDesktop
      />,
    );
    const ctxInput =
      await screen.findByLabelText<HTMLInputElement>(/Context length/i);
    fireEvent.change(ctxInput, { target: { value: "8192" } });
    expect(ctxInput.value).toBe("8192");

    // Switch to model B whose GET fails.
    rerender(
      <ModelRuntimePresetsPanel
        entry={makeEntry({ id: "model-b:4bit", name: "Model B" }, "idle")}
        isLocalDesktop
      />,
    );

    await screen.findByText(/Failed to read model B/i);
    const currentCtxInput =
      screen.getByLabelText<HTMLInputElement>(/Context length/i);
    expect(currentCtxInput.value).toBe("");
    const saveBtn = screen.getByRole("button", { name: "Save preset" });
    expect(saveBtn).toBeDisabled();
    fireEvent.click(saveBtn);
    expect(saveModelPreset).not.toHaveBeenCalled();
  });

  it("does not leak CLI flags or raw snake_case field names in Simple Mode (P2 #12) and reports next_load appliedMode (P2 #10)", async () => {
    const omlxCaps = makeOmlxCapabilities();
    const defaults: LocalModelRuntimePreset = {
      contextLength: 32768,
      hotCacheMaxSize: "1GB",
      maxTokens: 4096,
      memoryGuardGb: 15,
      pagedSsdCacheMaxSize: "32GB",
      temperature: 0.7,
    };
    const onPresetApplied = vi.fn();
    installDesktopPresetsBridge({
      deleteModelPreset: vi.fn(),
      getModelPreset: vi.fn(async ({ modelId }) => {
        if (modelId === "ext-omlx") {
          return {
            data: {
              capabilities: {
                ...makeReadOnlyCapabilities("omlx"),
                referenceConfig:
                  "omlx serve --memory-guard-gb 15 --hot-cache-max-size 1GB --paged-ssd-cache-max-size 32GB",
              },
              defaults,
              effective: defaults,
              hasCustomPreset: false,
              modelId,
              modelState: "idle",
            },
            ok: true as const,
          };
        }
        return {
          data: {
            capabilities: omlxCaps,
            defaults,
            effective: defaults,
            hasCustomPreset: false,
            modelId,
            modelState: "idle",
          },
          ok: true as const,
        };
      }),
      saveModelPreset: vi.fn(async ({ preset }) => ({
        data: {
          appliedMode: "next_load" as const,
          capabilities: omlxCaps,
          clampedFields: ["memory_guard_gb", "hot_cache_max_size"],
          defaults,
          effective: { ...defaults, ...preset },
          hasCustomPreset: true,
          modelId: "qwen3-8b:4bit",
          modelState: "idle",
          preset,
          restartedOmlx: false,
        },
        ok: true as const,
      })),
    });

    // 1. Simple Mode clamped notice must translate field names (no memory_guard_gb).
    const { container, rerender } = render(
      <ModelRuntimePresetsPanel
        entry={makeEntry({ id: "qwen3-8b:4bit" }, "idle")}
        isLocalDesktop
        isSimpleMode
        onPresetApplied={onPresetApplied}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: /Adjust/i }));
    const memInput = await screen.findByLabelText(/Maximum memory limit/i);
    fireEvent.change(memInput, { target: { value: "99" } });
    fireEvent.click(screen.getByRole("button", { name: "Save preset" }));

    const feedback = await screen.findByRole("status");
    expect(feedback.textContent).not.toMatch(
      /memory_guard_gb|hot_cache_max_size/i,
    );
    expect(containsSimpleModeJargon(container.textContent ?? "")).toBe(false);
    expect(onPresetApplied).toHaveBeenCalledWith({ appliedMode: "next_load" });

    // 2. Simple Mode external read-only engine keeps Copy button but hides raw CLI snippet.
    rerender(
      <ModelRuntimePresetsPanel
        entry={makeEntry({ engine: undefined, id: "ext-omlx" }, "idle")}
        isLocalDesktop
        isSimpleMode
      />,
    );
    await screen.findByRole("button", { name: /Copy configuration/i });
    expect(container.textContent ?? "").not.toMatch(
      /omlx serve|--memory-guard-gb/i,
    );
    expect(containsSimpleModeJargon(container.textContent ?? "")).toBe(false);
  });

  it("submits only explicitly overridden fields so changing temperature never submits native 131072 context (P1-9)", async () => {
    const caps: LocalModelPresetCapabilities = {
      ...makeOmlxCapabilities(),
      bounds: {
        ...makeOmlxCapabilities().bounds,
        contextLengthMax: 131072,
        maxTokensMax: 131072,
      },
    };
    const defaults: LocalModelRuntimePreset = {
      contextLength: 32768,
      hotCacheMaxSize: "1GB",
      maxTokens: 4096,
      memoryGuardGb: 15,
      pagedSsdCacheMaxSize: "32GB",
      temperature: 0.7,
    };
    const saveModelPreset = vi.fn(async ({ applyNow, preset }) => ({
      data: {
        appliedMode: applyNow ? ("reloaded" as const) : ("next_load" as const),
        capabilities: caps,
        defaults,
        effective: { ...defaults, ...preset },
        hasCustomPreset: Object.keys(preset).length > 0,
        modelId: "qwen3-8b:4bit",
        modelState: "idle",
        ...(Object.keys(preset).length > 0 ? { preset } : {}),
        restartedOmlx: false,
      },
      ok: true as const,
    }));
    installDesktopPresetsBridge({
      deleteModelPreset: vi.fn(),
      getModelPreset: vi.fn(async () => ({
        data: {
          capabilities: caps,
          defaults,
          effective: defaults,
          hasCustomPreset: false,
          modelId: "qwen3-8b:4bit",
          modelState: "idle",
        },
        ok: true as const,
      })),
      saveModelPreset,
    });

    render(
      <ModelRuntimePresetsPanel
        entry={makeEntry({ context_tokens: 32768 }, "idle")}
        isLocalDesktop
      />,
    );

    const ctxInput =
      await screen.findByLabelText<HTMLInputElement>(/Context length/i);
    // Unset field shows automatic safe default 32768 in placeholder/label, NOT 131072.
    expect(ctxInput.value).toBe("");
    expect(ctxInput.placeholder).toBe("32768");
    expect(
      screen.getByText(/Auto default 32,768 · Max 131,072/i),
    ).toBeInTheDocument();

    // User changes ONLY temperature and saves -> payload must contain ONLY temperature.
    const tempInput = screen.getByLabelText<HTMLInputElement>(/Temperature/i);
    fireEvent.change(tempInput, { target: { value: "0.4" } });
    fireEvent.click(screen.getByRole("button", { name: "Save preset" }));

    await waitFor(() => {
      expect(saveModelPreset).toHaveBeenCalledTimes(1);
    });
    expect(saveModelPreset).toHaveBeenCalledWith({
      applyNow: false,
      engine: "omlx",
      modelId: "qwen3-8b:4bit",
      preset: { temperature: 0.4 },
    });

    // Clicking "Use auto" on temperature clears only temperature back to auto default.
    fireEvent.click(screen.getByRole("button", { name: /Use auto/i }));
    expect(tempInput.value).toBe("");
    fireEvent.click(screen.getByRole("button", { name: "Save preset" }));
    await waitFor(() => {
      expect(saveModelPreset).toHaveBeenLastCalledWith({
        applyNow: false,
        engine: "omlx",
        modelId: "qwen3-8b:4bit",
        preset: {},
      });
    });
  });
});
