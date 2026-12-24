import { fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { InterfaceContext } from "@/features/rooms/interface-mode/workspace-context";
import { resetLanguageForTest, setLanguage } from "@/i18n/language";
import actionZh from "@/i18n/locales/lingerx/multimodal-actions.zh-CN.json";
import uxZh from "@/i18n/locales/lingerx/local-models-ux-lingerx.zh-CN.json";
import zhCN from "@/i18n/locales/zh-CN.json";

import { containsSimpleModeJargon } from "./locmodel-ux-lingerx/simple-mode-copy";

import type {
  LocalModelsView,
  LocalMultimodalActionRequest,
  LocalMultimodalModelView,
  LocalMultimodalStatusView,
} from "./local-models-queries";
import {
  gb,
  labView,
  localModel,
  memoryPool,
  modelView,
} from "./local-models-test-support";
import {
  computeUnifiedMultimodalBudget,
  DEFAULT_24GB_SAFE_CEILING_BYTES,
  PINNED_RETRIEVAL_BYTES,
} from "./multimodal-budget";
import { MultimodalBudgetSection } from "./multimodal-budget-section";

function mac24GbView(loadedModel?: {
  id: string;
  memoryGb: number;
  name: string;
}): LocalModelsView {
  const models = loadedModel
    ? [
        modelView(
          localModel({
            engine: "omlx",
            fit: "unified",
            id: loadedModel.id,
            memory_bytes: gb(loadedModel.memoryGb),
            name: loadedModel.name,
            pool: "unified",
            state: "loaded",
          }),
        ),
      ]
    : [];
  const holders = loadedModel
    ? [
        {
          gb: loadedModel.memoryGb,
          id: loadedModel.id,
          name: loadedModel.name,
        },
      ]
    : [];

  return {
    available: true,
    computer: {
      computer_id: "computer-m6-24gb",
      display_name: "Mac mini M6",
      host: {
        arch: "arm64",
        disk_free_bytes: gb(220),
        engine_label: "oMLX · Apple Silicon",
        gpus: [],
        os_label: "macOS 26",
        platform: "darwin",
        ram_total_bytes: gb(24),
      },
      status: "online",
    },
    models,
    observed_at: "2026-12-05T12:00:00.000Z",
    pools: [memoryPool("unified", 17.8, holders)],
    viewer_is_owner: true,
  };
}

function downloadCatalog(): LocalMultimodalStatusView {
  const model = (
    engine: LocalMultimodalModelView["engine"],
    modality: LocalMultimodalModelView["modality"],
    id: string,
    name: string,
    size: number,
  ): LocalMultimodalModelView => ({
    can_download: true,
    can_remove: false,
    disk_bytes: 0,
    engine,
    estimated_disk_bytes: size,
    estimated_peak_bytes: gb(10),
    id,
    installed: false,
    license: "Apache-2.0",
    modality,
    name,
    origin: "none",
    quantization: "4-bit MLX",
    repo_id: id,
    requires_exclusive_lease: modality === "video",
    resident: modality === "retrieval",
    role:
      modality === "retrieval"
        ? id === "qwen3-embedding-0.6b"
          ? "embedding"
          : "rerank"
        : `${modality}_generation`,
    state: "absent",
    supports_edit: false,
  });
  return {
    available: true,
    computer_id: "computer-m6-24gb",
    management_available: true,
    online: true,
    engines: (["omlx", "mflux", "mlx-video"] as const).map((id) => ({
      can_install: false,
      can_uninstall: id !== "omlx",
      id,
      installed: true,
      modality:
        id === "omlx" ? "retrieval" : id === "mflux" ? "image" : "video",
      name: id === "omlx" ? "oMLX" : id,
      origin: id === "omlx" ? "external" : "managed",
      running: false,
      state: "installed",
      supports_service_control: false,
    })),
    models: [
      model(
        "omlx",
        "retrieval",
        "qwen3-embedding-0.6b",
        "Qwen3-Embedding-0.6B",
        680_000_000,
      ),
      model(
        "omlx",
        "retrieval",
        "qwen3-reranker-0.6b",
        "Qwen3-Reranker-0.6B",
        420_000_000,
      ),
      model(
        "mflux",
        "image",
        "flux2-klein-4b",
        "FLUX.2 Klein 4B",
        4_617_089_843,
      ),
      model("mflux", "image", "z-image-turbo", "Z-Image-Turbo", 5_905_580_032),
      model(
        "mlx-video",
        "video",
        "wan2.1-t2v-1.3b",
        "Wan2.1-T2V-1.3B",
        5_153_960_755,
      ),
    ],
  };
}

describe("MultimodalBudgetSection and computeUnifiedMultimodalBudget", () => {
  afterEach(() => {
    resetLanguageForTest();
  });

  it.each(["en", "zh-CN"] as const)(
    "names every action and describes only at-risk downloads in %s",
    async (language) => {
      await setLanguage(language);
      const copy =
        language === "en"
          ? {
              multimodalActionDownloadModel: "Download",
              multimodalActionUninstallEngine: "Uninstall engine",
              multimodalActionRetry: "Retry",
            }
          : zhCN.localModels;
      const view = mac24GbView();
      view.computer.host!.disk_free_bytes = gb(2);
      const liveStatus = downloadCatalog();
      const onManageAction = vi.fn();
      const props = { view, liveStatus, onManageAction };
      const { rerender } = render(<MultimodalBudgetSection {...props} />);
      expect(screen.getAllByRole("button")).toHaveLength(7);
      for (const engine of ["mflux", "mlx-video"]) {
        const button = screen.getByRole("button", {
          name: `${copy.multimodalActionUninstallEngine} ${engine}`,
        });
        expect(button).toHaveAttribute("data-voice-risk", "confirm");
        expect(button).not.toHaveAccessibleDescription();
        fireEvent.click(button);
        expect(onManageAction).toHaveBeenLastCalledWith({
          action: "uninstall",
          target_type: "engine",
          target_id: engine,
        });
      }
      for (const model of liveStatus.models!) {
        const button = screen.getByRole("button", {
          name: `${copy.multimodalActionDownloadModel} ${model.name}`,
        });
        expect(button).toBeEnabled();
        if (model.modality === "retrieval") {
          expect(button).not.toHaveAccessibleDescription();
        } else {
          const size = {
            "flux2-klein-4b": "4.8 GB",
            "z-image-turbo": "6 GB",
            "wan2.1-t2v-1.3b": "5.3 GB",
          }[model.id]!;
          const hint =
            language === "en"
              ? `About ${size} needed with a 512 MiB reserve. Reported free space is 2 GB.`
              : actionZh.multimodalActions.checkSpace
                  .replace("{size}", size)
                  .replace("{reserve}", "512")
                  .replace("{free}", "2 GB");
          expect(screen.getByText(hint)).toBeVisible();
          expect(button).toHaveAccessibleDescription(hint);
        }
        const before = onManageAction.mock.calls.length;
        fireEvent.click(button);
        if (model.modality !== "retrieval") {
          expect(onManageAction).toHaveBeenCalledTimes(before);
          const dialog = screen.getByRole("dialog", {
            name: (title) => title.includes(model.name),
          });
          expect(dialog).toHaveTextContent("2 GB");
          fireEvent.click(
            within(dialog).getByRole("button", {
              name:
                language === "en"
                  ? "Continue download"
                  : actionZh.multimodalActions.continueDownload,
            }),
          );
        }
        expect(screen.queryByRole("dialog")).toBeNull();
        expect(onManageAction).toHaveBeenCalledTimes(before + 1);
        expect(onManageAction).toHaveBeenLastCalledWith({
          action: "download",
          target_type: "model",
          target_id: model.id,
        });
      }
      const first = liveStatus.models![0]!;
      const focused = screen.getByRole("button", {
        name: `${copy.multimodalActionDownloadModel} ${first.name}`,
      });
      focused.focus();
      const models = [...liveStatus.models!].reverse();
      models[models.indexOf(first)] = { ...first, state: "failed" };
      rerender(
        <MultimodalBudgetSection
          {...props}
          liveStatus={{ ...liveStatus, models }}
        />,
      );
      expect(focused).toHaveFocus();
      expect(focused).toHaveAccessibleName(
        `${copy.multimodalActionRetry} ${first.name}`,
      );
      fireEvent.click(focused);
      expect(onManageAction).toHaveBeenLastCalledWith({
        action: "download",
        target_type: "model",
        target_id: first.id,
      });
    },
  );

  it("uses roles, presets and service labels to distinguish names shared across engines", () => {
    const catalog = downloadCatalog();
    const onManageAction = vi.fn();
    const props = {
      view: mac24GbView(),
      onManageAction,
      liveStatus: {
        ...catalog,
        engines: catalog.engines!.map((engine) => ({
          ...engine,
          name: "Studio",
        })),
        models: catalog.models!.map((model) => ({ ...model, name: "Atlas" })),
      },
    };
    const { rerender } = render(<MultimodalBudgetSection {...props} />);
    const targets = [
      ["Download Atlas (Embeddings)", "qwen3-embedding-0.6b"],
      ["Download Atlas (Reranker)", "qwen3-reranker-0.6b"],
      ["Download Atlas (FLUX.2 Klein 4B)", "flux2-klein-4b"],
      ["Download Atlas (Z-Image-Turbo)", "z-image-turbo"],
      ["Download Atlas (Wan2.1-T2V-1.3B)", "wan2.1-t2v-1.3b"],
      ["Uninstall engine Studio (Image generation service)", "mflux"],
      ["Uninstall engine Studio (Video generation service)", "mlx-video"],
    ] as const;
    for (const [name, id] of targets) {
      fireEvent.click(screen.getByRole("button", { name }));
      expect(onManageAction).toHaveBeenLastCalledWith(
        expect.objectContaining({ target_id: id }),
      );
    }
    for (const state of [
      { offline: true },
      { readOnly: true },
      { liveStatus: { ...props.liveStatus, online: false } },
    ]) {
      rerender(<MultimodalBudgetSection {...props} {...state} />);
      expect(screen.queryByRole("button")).toBeNull();
    }
    expect(onManageAction).toHaveBeenCalledTimes(targets.length);
  });

  it("numbers identical roles by stable identity without reading IDs aloud or renumbering busy peers", () => {
    const catalog = downloadCatalog();
    const model = { ...catalog.models![0]!, name: "Atlas" };
    const first = { ...model, id: "/private/example" };
    const second = { ...model, id: "account-42" };
    const onManageAction = vi.fn();
    const section = (models: LocalMultimodalModelView[]) => (
      <MultimodalBudgetSection
        view={mac24GbView()}
        liveStatus={{ ...catalog, models }}
        onManageAction={onManageAction}
      />
    );
    const { rerender } = render(section([second, first]));
    const button = screen.getByRole("button", {
      name: "Download Atlas (Embeddings 2)",
    });
    button.focus();
    rerender(
      section([
        { ...first, state: "downloading", can_download: false },
        second,
      ]),
    );
    expect(
      screen.getByRole("button", { name: "Cancel Atlas (Embeddings 1)" }),
    ).toBeEnabled();
    rerender(section([{ ...first, can_download: false }, second]));
    expect(button).toHaveAccessibleName("Download Atlas (Embeddings 2)");
    expect(button).toHaveFocus();
    fireEvent.click(button);
    expect(onManageAction).toHaveBeenCalledWith({
      action: "download",
      target_type: "model",
      target_id: second.id,
    });
  });

  it("localizes the simple model fallback before distinguishing identical titles", async () => {
    await setLanguage("zh-CN");
    const liveStatus = downloadCatalog();
    const models = liveStatus
      .models!.slice(0, 2)
      .map((row) => ({ ...row, name: "MLX 4-bit" }));
    render(
      <InterfaceContext value={{ simple: true } as never}>
        <MultimodalBudgetSection
          view={mac24GbView()}
          liveStatus={{ ...liveStatus, models }}
          onManageAction={vi.fn()}
        />
      </InterfaceContext>,
    );
    const name = uxZh.localModelsUx.simpleFallbackModelName;
    expect(screen.getAllByText(name)).toHaveLength(2);
    const buttons = screen.getAllByRole("button", {
      name: (label) => label.includes(name),
    });
    expect(buttons).toHaveLength(2);
    expect(new Set(buttons.map((b) => b.getAttribute("aria-label"))).size).toBe(
      2,
    );
  });

  it("compares unrounded byte counts and updates a focused row when space is freed", () => {
    const liveStatus = downloadCatalog();
    const onManageAction = vi.fn();
    const section = (free: number) => {
      const view = mac24GbView();
      view.computer.host!.disk_free_bytes = free;
      return (
        <MultimodalBudgetSection
          view={view}
          liveStatus={liveStatus}
          onManageAction={onManageAction}
        />
      );
    };
    const size = 420_000_000 + 512 * 1024 ** 2;
    const { rerender } = render(section(size - 1));
    const button = screen.getByRole("button", {
      name: "Download Qwen3-Reranker-0.6B",
    });
    button.focus();
    expect(button).toHaveAccessibleDescription(
      /956,870,912 bytes.*512 MiB.*956,870,911 bytes/,
    );
    for (const free of [size, size + 1, gb(24)]) {
      rerender(section(free));
      expect(button).not.toHaveAccessibleDescription();
      expect(button).toHaveFocus();
      expect(button).toBeEnabled();
    }
    rerender(section(gb(4.5)));
    expect(
      screen.getByRole("button", { name: "Download FLUX.2 Klein 4B" }),
    ).toHaveAccessibleDescription(/4\.8 GB.*512 MiB.*4\.5 GB/);
    for (const free of [NaN, -1, Infinity, 0.5, Number.MAX_SAFE_INTEGER + 1]) {
      rerender(section(free));
      expect(screen.getByText(/Free disk space is unknown/)).toHaveClass(
        "text-muted-foreground",
      );
      expect(button).not.toHaveAccessibleDescription();
      expect(button).toBeEnabled();
    }
    rerender(section(0));
    expect(button).toHaveAccessibleDescription(/free space is 0 GB/);
    expect(onManageAction).not.toHaveBeenCalled();
  });

  it("ignores a different computer and prevents writes on unavailable or offline snapshots", () => {
    const view = mac24GbView();
    const liveStatus = downloadCatalog();
    const onManageAction = vi.fn();
    const { rerender } = render(
      <MultimodalBudgetSection
        view={view}
        liveStatus={liveStatus}
        onManageAction={onManageAction}
      />,
    );
    expect(screen.getAllByRole("button")).toHaveLength(7);
    rerender(
      <MultimodalBudgetSection
        view={view}
        liveStatus={{ ...liveStatus, computer_id: "another-computer" }}
        onManageAction={onManageAction}
      />,
    );
    expect(screen.queryByRole("button")).toBeNull();
    for (const stale of [
      { available: false },
      { viewer_is_owner: false },
      { computer: { ...view.computer, status: "offline" as const } },
    ]) {
      rerender(
        <MultimodalBudgetSection
          view={{ ...view, ...stale }}
          liveStatus={liveStatus}
          onManageAction={onManageAction}
        />,
      );
      expect(screen.queryByRole("button")).toBeNull();
    }
    expect(onManageAction).not.toHaveBeenCalled();
  });

  it("only pairs downloads and disk hints with matching nonblank IDs across computer switches", () => {
    const view = mac24GbView();
    const liveStatus = downloadCatalog();
    const onManageAction = vi.fn();
    const section = (selected?: string, reported?: string, free = gb(2)) => {
      const computer = {
        ...view.computer,
        computer_id: selected!,
        host: { ...view.computer.host!, disk_free_bytes: free },
      };
      return (
        <MultimodalBudgetSection
          view={{ ...view, computer }}
          liveStatus={{ ...liveStatus, computer_id: reported! }}
          onManageAction={onManageAction}
        />
      );
    };
    const { rerender } = render(section("first", "first"));
    const download = () =>
      screen.getByRole("button", { name: "Download FLUX.2 Klein 4B" });
    expect(download()).toHaveAccessibleDescription(/2 GB/);
    for (const [selected, reported] of [
      ["second", "first"],
      [undefined, "second"],
      ["second", undefined],
      [undefined, undefined],
      ["", ""],
      [" ", " "],
    ] as const) {
      rerender(section(selected, reported));
      expect(screen.queryByRole("button")).toBeNull();
      expect(screen.queryByText(/512 MiB reserve/)).toBeNull();
    }
    rerender(section("second", "second", gb(8)));
    expect(download()).not.toHaveAccessibleDescription();
    fireEvent.click(download());
    expect(onManageAction).toHaveBeenCalledTimes(1);
    expect(onManageAction).toHaveBeenCalledWith({
      action: "download",
      target_type: "model",
      target_id: "flux2-klein-4b",
    });
  });

  it("does not credit stale progress as reusable cache or override download permissions", () => {
    const liveStatus = downloadCatalog();
    const view = mac24GbView();
    view.computer.host!.disk_free_bytes = gb(2);
    const onManageAction = vi.fn();
    const model = liveStatus.models![2]!;
    const section = (
      fields: Partial<LocalMultimodalModelView>,
      pendingTargetKey?: string,
    ) => (
      <MultimodalBudgetSection
        view={view}
        liveStatus={{ ...liveStatus, models: [{ ...model, ...fields }] }}
        onManageAction={onManageAction}
        pendingTargetKey={pendingTargetKey}
      />
    );
    const { rerender } = render(
      section({
        state: "failed",
        disk_bytes: gb(3),
        job: {
          action: "download",
          id: "old",
          phase: "download",
          status: "failed",
          total_bytes: gb(4),
          done_bytes: gb(3),
        },
      }),
    );
    const retry = screen.getByRole("button", { name: "Retry FLUX.2 Klein 4B" });
    expect(retry).toHaveAccessibleDescription(/4\.8 GB.*512 MiB.*2 GB/);
    expect(retry).toBeEnabled();
    rerender(
      section({
        state: "failed",
        error: { code: "DISK_INSUFFICIENT", message: "Previous check" },
      }),
    );
    expect(retry).toHaveAccessibleDescription(/last download.*Previous check/);
    expect(retry).toHaveAccessibleDescription(/4\.8 GB.*2 GB/);
    fireEvent.click(retry);
    fireEvent.click(
      within(screen.getByRole("dialog")).getByRole("button", {
        name: "Cancel",
      }),
    );
    expect(onManageAction).not.toHaveBeenCalled();
    for (const size of [0, -1, NaN, Infinity, 0.5, Number.MAX_SAFE_INTEGER]) {
      rerender(section({ estimated_disk_bytes: size }));
      expect(
        screen.getByRole("button", { name: "Download FLUX.2 Klein 4B" }),
      ).not.toHaveAccessibleDescription();
      if (size !== Number.MAX_SAFE_INTEGER)
        expect(screen.getByText("Size unknown")).toBeVisible();
    }
    rerender(section({}, `model:${model.id}`));
    expect(retry).toBeDisabled();
    fireEvent.click(retry);
    rerender(section({ can_download: false }));
    expect(
      screen.queryByRole("button", { name: "Download FLUX.2 Klein 4B" }),
    ).toBeNull();
    expect(screen.queryByText(/512 MiB/)).toBeNull();
    rerender(
      section({
        state: "installed",
        installed: true,
        origin: "external",
        disk_bytes: gb(4),
        can_download: false,
      }),
    );
    expect(screen.queryByText(/512 MiB/)).toBeNull();
    expect(onManageAction).not.toHaveBeenCalled();
  });

  it("discards pending approvals when the target, host, permission, or risk changes", () => {
    const view = mac24GbView();
    view.computer.host!.disk_free_bytes = gb(2);
    const liveStatus = downloadCatalog();
    const onManageAction = vi.fn();
    const props = { view, liveStatus, onManageAction };
    const { rerender } = render(<MultimodalBudgetSection {...props} />);
    const model = liveStatus.models![2]!;
    for (const change of [
      { offline: true },
      { readOnly: true },
      { pendingTargetKey: `model:${model.id}` },
      {
        liveStatus: {
          ...liveStatus,
          models: [{ ...model, can_download: false }],
        },
      },
      {
        liveStatus: {
          ...liveStatus,
          models: [{ ...model, repo_id: "another-repo" }],
        },
      },
      { view: mac24GbView() },
      {
        view: {
          ...view,
          computer: { ...view.computer, computer_id: "second" },
        },
        liveStatus: { ...liveStatus, computer_id: "second" },
      },
    ]) {
      fireEvent.click(
        screen.getByRole("button", { name: "Download FLUX.2 Klein 4B" }),
      );
      expect(screen.getByRole("dialog")).toHaveTextContent(/different drive/);
      rerender(<MultimodalBudgetSection {...props} {...change} />);
      expect(screen.queryByRole("dialog")).toBeNull();
      rerender(<MultimodalBudgetSection {...props} />);
      expect(screen.queryByRole("dialog")).toBeNull();
    }
    expect(onManageAction).not.toHaveBeenCalled();
  });

  it("only considers rendered rows for duplicate labels and the unknown capacity note", () => {
    const view = mac24GbView();
    view.computer.host = undefined;
    const liveStatus = downloadCatalog();
    const engines = liveStatus.engines!.filter(
      (engine) => engine.id === "omlx",
    );
    const model = liveStatus.models![0]!;
    const hidden = { ...liveStatus.models![2]!, name: model.name };
    const section = (models: LocalMultimodalModelView[]) => (
      <MultimodalBudgetSection
        view={view}
        liveStatus={{ ...liveStatus, engines, models }}
        onManageAction={vi.fn()}
      />
    );
    const { rerender } = render(section([model, hidden]));
    expect(
      screen.getByRole("button", { name: `Download ${model.name}` }),
    ).toBeEnabled();
    expect(screen.getByText(/Free disk space is unknown/)).toBeVisible();
    for (const state of ["downloading", "removing"] as const) {
      rerender(section([{ ...model, state }, hidden]));
      expect(screen.queryByText(/Free disk space is unknown/)).toBeNull();
    }
  });

  it("returns null on discrete-GPU computers without a unified pool or oMLX/MLX runtime", () => {
    expect(computeUnifiedMultimodalBudget(labView())).toBeNull();
    const { container } = render(<MultimodalBudgetSection view={labView()} />);
    expect(container.firstChild).toBeNull();
  });

  it("derives 15.5 GiB / 24 GiB ceiling and Coexist vs Soft yield vs Exclusive lease with Qwen3.5-9B", () => {
    const view = mac24GbView({
      id: "qwen3.5-9b-oq4e",
      memoryGb: 7.5,
      name: "Qwen3.5-9B-oQ4e",
    });
    const budget = computeUnifiedMultimodalBudget(view);
    expect(budget).not.toBeNull();
    expect(budget?.safeCeilingBytes).toBe(DEFAULT_24GB_SAFE_CEILING_BYTES);
    expect(budget?.overSafeCeiling).toBe(false);
    expect(budget?.imagePresets[0].strategy).toBe("soft_yield"); // FLUX.2 Klein 4B (10.5 GiB)
    expect(budget?.imagePresets[1].strategy).toBe("coexist"); // Z-Image-Turbo (5.5 GiB)
    expect(budget?.videoPreset.strategy).toBe("exclusive_lease"); // Wan2.1-T2V-1.3B (6.5 GiB)

    render(<MultimodalBudgetSection view={view} />);
    expect(
      screen.getByRole("region", { name: "Unified memory multimodal budget" }),
    ).toBeVisible();
    expect(screen.getByText("Safe ceiling 15.5 GB / 24 GB")).toBeVisible();
    // Without live retrieval telemetry, active memory counts only confirmed loaded LLMs (7.5 GB),
    // never fabricating the 1.3 GB static arbiter reserve into active usage.
    expect(screen.getByText("7.5 GB / 15.5 GB active")).toBeVisible();
    expect(screen.getByText("Telemetry unavailable")).toBeVisible();
    expect(
      screen.getByText(
        "Pinned retrieval · telemetry unavailable (1.3 GB reserve)",
      ),
    ).toBeVisible();
    expect(screen.getByText("Qwen3.5-9B-oQ4e")).toBeVisible();
    expect(screen.getByText("FLUX.2 Klein 4B")).toBeVisible();
    expect(screen.getByText("Z-Image-Turbo")).toBeVisible();
    expect(screen.getByText("Wan2.1-T2V-1.3B")).toBeVisible();
    expect(screen.getByText("Soft yield")).toBeVisible();
    expect(screen.getByText("Exclusive lease")).toBeVisible();
  });

  it("switches both image presets to Soft yield when a 20B MoE LLM is loaded and Coexist when standby", () => {
    const heavyView = mac24GbView({
      id: "gpt-oss-20b-mxfp4-q8",
      memoryGb: 13.7,
      name: "gpt-oss-20b-MXFP4-Q8",
    });
    const heavyBudget = computeUnifiedMultimodalBudget(heavyView);
    expect(heavyBudget?.nearSafeCeiling).toBe(true);
    expect(heavyBudget?.imagePresets[0].strategy).toBe("soft_yield");
    expect(heavyBudget?.imagePresets[1].strategy).toBe("soft_yield");
    expect(heavyBudget?.videoPreset.strategy).toBe("exclusive_lease");

    const standbyBudget = computeUnifiedMultimodalBudget(mac24GbView());
    expect(standbyBudget?.loadedLlmBytes).toBe(0);
    expect(standbyBudget?.imagePresets[0].strategy).toBe("coexist");
    expect(standbyBudget?.imagePresets[1].strategy).toBe("coexist");
    expect(standbyBudget?.videoPreset.strategy).toBe("exclusive_lease");
  });

  it("shows over-ceiling status when loaded models exceed the 15.5 GiB safe ceiling and anchors system reserve without shrinking usage bars", () => {
    const view = mac24GbView({
      id: "qwen3.6-35b-a3b-oq3e",
      memoryGb: 16.5,
      name: "Qwen3.6-35B-A3B-oQ3e",
    });
    const { container } = render(<MultimodalBudgetSection view={view} />);
    expect(screen.getByText("Above safe ceiling")).toBeVisible();

    const reserveSegment = container.querySelector<HTMLElement>(
      '[title*="System reserve"]',
    );
    const llmSegment = container.querySelector<HTMLElement>(
      '[title*="Primary LLM"]',
    );
    expect(reserveSegment?.className).toContain("right-0");
    expect(llmSegment?.className).toContain("shrink-0");

    // Every modality grid card must carry min-w-0 so narrow viewports never overflow horizontally.
    const cards = container.querySelectorAll(
      "[data-multimodal-budget] .grid > div",
    );
    expect(cards.length).toBe(4);
    for (const card of cards) {
      expect(card.className).toContain("min-w-0");
    }
  });

  it("renders Simplified Chinese terminology cleanly", async () => {
    await setLanguage("zh-CN");
    const view = mac24GbView({
      id: "qwen3.5-9b-oq4e",
      memoryGb: 7.5,
      name: "Qwen3.5-9B-oQ4e",
    });
    render(<MultimodalBudgetSection view={view} />);
    expect(
      screen.getByRole("region", {
        name: zhCN.localModels.multimodalBudgetRegion,
      }),
    ).toBeVisible();
    expect(
      screen.getByText(
        zhCN.localModels.multimodalBudgetSafeLine
          .replace("{ceiling}", "15.5 GB")
          .replace("{total}", "24 GB"),
      ),
    ).toBeVisible();
    expect(
      screen.getByText(zhCN.localModels.multimodalStrategySoftYield),
    ).toBeVisible();
    expect(
      screen.getByText(zhCN.localModels.multimodalStrategyExclusive),
    ).toBeVisible();
  });

  it("uses calibrated status-danger-text tokens on danger pills for dark-mode WCAG AA contrast", () => {
    const view = mac24GbView({
      id: "qwen3.6-35b-a3b-oq3e",
      memoryGb: 16.5,
      name: "Qwen3.6-35B-A3B-oQ3e",
    });
    render(<MultimodalBudgetSection view={view} />);

    for (const label of ["Above safe ceiling", "Active", "Exclusive lease"]) {
      const pill = screen.getByText(label);
      expect(pill.className).toContain("text-(--app-status-danger-text)");
      expect(pill.className).not.toContain("text-app-danger");
    }
  });

  it("merges live daemon local_media_status and MemoryArbiter soft-yield / burst state when available", () => {
    const view = mac24GbView({
      id: "qwen3.5-9b-oq4e",
      memoryGb: 7.5,
      name: "Qwen3.5-9B-oQ4e",
    });
    const liveStatus: LocalMultimodalStatusView = {
      available: true,
      computer_id: "computer-m6-24gb",
      online: true,
      image: {
        active_model: "flux2-klein-4b",
        attached: false,
        idle_ttl_seconds: 60,
        installed: true,
        preset_availability: {
          "flux2-klein-4b": true,
          "z-image-turbo": true,
        },
        running: true,
      },
      video: {
        attached: false,
        installed: false,
        running: false,
      },
      arbiter: {
        active_leases: 1,
        active_multimodal_bytes: gb(10.5),
        exclusive_active: false,
        host_total_memory_bytes: gb(24),
        loaded_llm_bytes: 0,
        pinned_active_models: ["qwen3-embedding-0.6b", "qwen3-reranker-0.6b"],
        pinned_bytes: gb(1.3),
        pinned_resident_basis: "measured",
        pinned_resident_bytes: gb(1.3),
        queued_waiters: 2,
        safe_budget_bytes: DEFAULT_24GB_SAFE_CEILING_BYTES,
        yielded_models: ["Qwen3.5-9B-MLX-4bit"],
        yielded_to_modality: "image",
      },
    };

    const budget = computeUnifiedMultimodalBudget(view, liveStatus);
    expect(budget).not.toBeNull();
    expect(budget?.liveConnected).toBe(true);
    expect(budget?.loadedLlmBytes).toBe(0);
    expect(budget?.activeMultimodalBytes).toBe(gb(10.5));
    expect(budget?.activeModelBytes).toBe(gb(11.8));
    expect(budget?.yieldedToModality).toBe("image");
    expect(budget?.queuedWaiters).toBe(2);
    expect(budget?.imagePresets[0].running).toBe(true);
    expect(budget?.imagePresets[0].installed).toBe(true);
    expect(budget?.videoPreset.installed).toBe(false);

    render(<MultimodalBudgetSection liveStatus={liveStatus} view={view} />);
    expect(
      screen.getByText("Soft-yielded to image (Qwen3.5-9B-MLX-4bit)"),
    ).toBeVisible();
    expect(screen.getByText("2 queued")).toBeVisible();
    expect(screen.getByText("Running · flux2-klein-4b")).toBeVisible();
    expect(screen.getByText("Not installed")).toBeVisible();
    expect(screen.getByText("Active multimodal · 10.5 GB")).toBeVisible();
  });

  it("falls back cleanly to static derivation when live status is unavailable", () => {
    const view = mac24GbView({
      id: "qwen3.5-9b-oq4e",
      memoryGb: 7.5,
      name: "Qwen3.5-9B-oQ4e",
    });
    const budget = computeUnifiedMultimodalBudget(view, {
      available: false,
      computer_id: "computer-m6-24gb",
      online: false,
    });
    expect(budget?.liveConnected).toBe(false);
    expect(budget?.loadedLlmBytes).toBe(gb(7.5));
    expect(budget?.activeMultimodalBytes).toBe(0);
    expect(budget?.imageRuntime).toBeNull();
    expect(budget?.videoRuntime).toBeNull();
  });

  it("reports 0 GB pinned retrieval when oMLX/retrieval models are absent and triggers engine/model actions cleanly", () => {
    const view = mac24GbView();
    const onManageAction = vi.fn<(req: LocalMultimodalActionRequest) => void>();
    const liveStatus: LocalMultimodalStatusView = {
      available: true,
      computer_id: "computer-m6-24gb",
      management_available: true,
      online: true,
      platform_supported: true,
      arbiter: {
        active_leases: 0,
        active_multimodal_bytes: 0,
        exclusive_active: false,
        host_total_memory_bytes: gb(24),
        loaded_llm_bytes: 0,
        pinned_bytes: gb(1.3),
        queued_waiters: 0,
        safe_budget_bytes: DEFAULT_24GB_SAFE_CEILING_BYTES,
      },
      engines: [
        {
          can_install: false,
          can_uninstall: false,
          id: "omlx",
          installed: true,
          modality: "retrieval",
          name: "oMLX",
          origin: "external",
          running: false,
          state: "installed",
          supports_service_control: true,
        },
        {
          can_install: true,
          can_uninstall: false,
          id: "mflux",
          installed: false,
          modality: "image",
          name: "mflux",
          origin: "none",
          running: false,
          state: "absent",
          supports_service_control: false,
        },
        {
          can_install: false,
          can_uninstall: true,
          id: "mlx-video",
          installed: true,
          modality: "video",
          name: "mlx-video",
          origin: "managed",
          running: false,
          state: "installed",
          supports_service_control: false,
          version: "0.1.0",
        },
      ],
      models: [
        {
          can_download: true,
          can_remove: false,
          disk_bytes: 0,
          engine: "omlx",
          estimated_disk_bytes: 680_000_000,
          estimated_peak_bytes: 750_000_000,
          id: "qwen3-embedding-0.6b",
          installed: false,
          license: "Apache-2.0",
          modality: "retrieval",
          name: "Qwen3-Embedding-0.6B",
          origin: "none",
          quantization: "8-bit MLX",
          repo_id: "mlx-community/Qwen3-Embedding-0.6B-8bit",
          requires_exclusive_lease: false,
          resident: true,
          role: "embedding",
          state: "absent",
          supports_edit: false,
        },
        {
          can_download: false,
          can_remove: false,
          disk_bytes: 0,
          engine: "mflux",
          estimated_disk_bytes: 4_617_089_843,
          estimated_peak_bytes: gb(10.5),
          id: "flux2-klein-4b",
          installed: false,
          job: {
            action: "download",
            bytes_per_second: 12 * 1024 * 1024,
            done_bytes: 2_308_544_921,
            id: "mdl-1",
            phase: "download",
            status: "running",
            total_bytes: 4_617_089_843,
          },
          license: "Apache-2.0",
          modality: "image",
          name: "FLUX.2 Klein 4B",
          origin: "none",
          quantization: "4-bit MLX",
          repo_id: "mflux-community/flux2-klein-4b-mflux-q4",
          requires_exclusive_lease: false,
          resident: false,
          role: "image_generation",
          state: "downloading",
          supports_edit: true,
        },
        {
          can_download: false,
          can_remove: true,
          disk_bytes: gb(4.8),
          engine: "mlx-video",
          estimated_disk_bytes: gb(4.8),
          estimated_peak_bytes: gb(6.5),
          id: "wan2.1-t2v-1.3b",
          installed: true,
          license: "Apache-2.0",
          modality: "video",
          name: "Wan2.1-T2V-1.3B",
          origin: "managed",
          quantization: "4-bit/8-bit staged",
          repo_id: "Wan-AI/Wan2.1-T2V-1.3B",
          requires_exclusive_lease: true,
          resident: false,
          role: "video_generation",
          state: "installed",
          supports_edit: false,
        },
      ],
    };

    const budget = computeUnifiedMultimodalBudget(view, liveStatus);
    expect(budget?.retrievalActive).toBe(false);
    expect(budget?.pinnedBytes).toBe(0);
    expect(budget?.activeModelBytes).toBe(0);

    const { container } = render(
      <MultimodalBudgetSection
        liveStatus={liveStatus}
        onManageAction={onManageAction}
        view={view}
      />,
    );

    expect(screen.getByText("0 GB / 15.5 GB active")).toBeVisible();
    expect(screen.getByText("Downloading 50%")).toBeVisible();
    expect(screen.getByText("12.0 MB/s")).toBeVisible();

    // External oMLX shows Start, never Uninstall engine.
    const omlxBox = container.querySelector<HTMLElement>(
      '[data-multimodal-engine="omlx"]',
    )!;
    expect(within(omlxBox).getByText("Detected on host")).toBeVisible();
    expect(
      within(omlxBox).queryByRole("button", { name: /^Uninstall engine/ }),
    ).toBeNull();
    fireEvent.click(
      within(omlxBox).getByRole("button", { name: "Start oMLX" }),
    );
    expect(onManageAction).toHaveBeenCalledWith({
      action: "start",
      target_id: "omlx",
      target_type: "engine",
    });

    // Absent mflux engine offers Install engine.
    const mfluxBox = container.querySelector<HTMLElement>(
      '[data-multimodal-engine="mflux"]',
    )!;
    fireEvent.click(
      within(mfluxBox).getByRole("button", { name: "Install engine mflux" }),
    );
    expect(onManageAction).toHaveBeenCalledWith({
      action: "install",
      target_id: "mflux",
      target_type: "engine",
    });

    // Downloading FLUX.2 Klein 4B offers Cancel.
    const fluxRow = container.querySelector<HTMLElement>(
      '[data-multimodal-model="flux2-klein-4b"]',
    )!;
    fireEvent.click(
      within(fluxRow).getByRole("button", { name: "Cancel FLUX.2 Klein 4B" }),
    );
    expect(onManageAction).toHaveBeenCalledWith({
      action: "cancel",
      target_id: "flux2-klein-4b",
      target_type: "model",
    });

    // Absent Qwen3-Embedding-0.6B offers Download.
    const embedRow = container.querySelector<HTMLElement>(
      '[data-multimodal-model="qwen3-embedding-0.6b"]',
    )!;
    fireEvent.click(
      within(embedRow).getByRole("button", {
        name: "Download Qwen3-Embedding-0.6B",
      }),
    );
    expect(onManageAction).toHaveBeenCalledWith({
      action: "download",
      target_id: "qwen3-embedding-0.6b",
      target_type: "model",
    });

    // Managed Wan2.1-T2V-1.3B offers Uninstall, and managed mlx-video offers Uninstall engine.
    const wanRow = container.querySelector<HTMLElement>(
      '[data-multimodal-model="wan2.1-t2v-1.3b"]',
    )!;
    fireEvent.click(
      within(wanRow).getByRole("button", { name: "Uninstall Wan2.1-T2V-1.3B" }),
    );
    expect(onManageAction).toHaveBeenCalledWith({
      action: "remove",
      target_id: "wan2.1-t2v-1.3b",
      target_type: "model",
    });

    const videoEngineBox = container.querySelector<HTMLElement>(
      '[data-multimodal-engine="mlx-video"]',
    )!;
    fireEvent.click(
      within(videoEngineBox).getByRole("button", {
        name: "Uninstall engine mlx-video",
      }),
    );
    expect(onManageAction).toHaveBeenCalledWith({
      action: "uninstall",
      target_id: "mlx-video",
      target_type: "engine",
    });
  });

  it("distinguishes partial measured, full measured, disabled, and telemetry-unavailable retrieval states with jargon-free Simple Mode copy", async () => {
    const view = mac24GbView();

    // 1. Partial measured resident (only embedding loaded ~0.7 GB)
    const partialStatus: LocalMultimodalStatusView = {
      arbiter: {
        active_leases: 0,
        active_multimodal_bytes: 0,
        exclusive_active: false,
        host_total_memory_bytes: gb(24),
        loaded_llm_bytes: 0,
        pinned_active_models: ["qwen3-embedding-0.6b"],
        pinned_bytes: gb(1.3),
        pinned_resident_basis: "measured",
        pinned_resident_bytes: 750_000_000,
        queued_waiters: 0,
        safe_budget_bytes: DEFAULT_24GB_SAFE_CEILING_BYTES,
      },
      available: true,
      computer_id: "computer-m6-24gb",
      online: true,
    };
    const { container, rerender } = render(
      <MultimodalBudgetSection liveStatus={partialStatus} view={view} />,
    );
    expect(
      container.querySelector(
        '[data-resident-retrieval-card="measured_resident"]',
      ),
    ).toBeVisible();
    expect(screen.getByText("Partially resident")).toBeVisible();
    expect(
      screen.getByText(/Measured resident 0\.7 GB currently loaded/u),
    ).toBeVisible();

    // 2. Simple Mode disabled state must contain zero developer jargon in en & zh-CN.
    const disabledStatus: LocalMultimodalStatusView = {
      arbiter: {
        active_leases: 0,
        active_multimodal_bytes: 0,
        exclusive_active: false,
        host_total_memory_bytes: gb(24),
        loaded_llm_bytes: 0,
        pinned_active_models: [],
        pinned_bytes: gb(1.3),
        pinned_resident_basis: "measured",
        pinned_resident_bytes: 0,
        queued_waiters: 0,
        safe_budget_bytes: DEFAULT_24GB_SAFE_CEILING_BYTES,
      },
      available: true,
      computer_id: "computer-m6-24gb",
      online: true,
    };
    rerender(
      <InterfaceContext value={{ simple: true } as never}>
        <MultimodalBudgetSection liveStatus={disabledStatus} view={view} />
      </InterfaceContext>,
    );
    const simpleCardEn = container.querySelector<HTMLElement>(
      '[data-resident-retrieval-card="inactive"]',
    )!;
    expect(simpleCardEn).toBeVisible();
    expect(simpleCardEn.textContent).toContain("0 GB currently resident");
    expect(containsSimpleModeJargon(simpleCardEn.textContent ?? "")).toBe(
      false,
    );

    await setLanguage("zh-CN");
    rerender(
      <InterfaceContext value={{ simple: true } as never}>
        <MultimodalBudgetSection liveStatus={disabledStatus} view={view} />
      </InterfaceContext>,
    );
    const simpleCardZh = container.querySelector<HTMLElement>(
      '[data-resident-retrieval-card="inactive"]',
    )!;
    expect(simpleCardZh.textContent).toContain(
      zhCN.localModels.multimodalGroupResidentInactiveSimpleNote.replace(
        "{size}",
        "1.3 GB",
      ),
    );
    expect(containsSimpleModeJargon(simpleCardZh.textContent ?? "")).toBe(
      false,
    );
  });

  it("uses static reserve for capacity planning while keeping live usage honest (matches arbiter.go)", () => {
    // 4.5 GiB chat + 10.5 GiB image under 15.5 GiB safe budget with 0 live resident
    // retrieval: current usage is 4.5 GB, but arbiter.go still reserves 1.3 GiB so
    // 1.3 + 4.5 + 10.5 > 15.5 -> Soft yield (not Coexist).
    const view = mac24GbView({
      id: "qwen3-8b-q4",
      memoryGb: 4.5,
      name: "Qwen3 8B",
    });
    const disabledStatus: LocalMultimodalStatusView = {
      arbiter: {
        active_leases: 0,
        active_multimodal_bytes: 0,
        exclusive_active: false,
        host_total_memory_bytes: gb(24),
        loaded_llm_bytes: gb(4.5),
        pinned_active_models: [],
        pinned_bytes: 1_395_864_371,
        pinned_resident_basis: "measured",
        pinned_resident_bytes: 0,
        queued_waiters: 0,
        safe_budget_bytes: DEFAULT_24GB_SAFE_CEILING_BYTES,
      },
      available: true,
      computer_id: "computer-m6-24gb",
      online: true,
    };

    const budget = computeUnifiedMultimodalBudget(view, disabledStatus);
    expect(budget).not.toBeNull();
    expect(budget?.pinnedBytes).toBe(0);
    expect(budget?.activeModelBytes).toBe(gb(4.5));
    expect(budget?.imagePresets[0].strategy).toBe("soft_yield");
    expect(budget?.imagePresets[1].strategy).toBe("coexist");
  });

  it("reconciles ONNX-only retrieval + OCR and mixed oMLX + ONNX without double-counting and ignores speech-only legacy holders", () => {
    const view = mac24GbView();
    const onnxOcrBytes = 512 * 1024 ** 2;

    // 1. ONNX-only embedding (750MB) + OCR (512MiB): Retrieval card is active estimated 750MB,
    // ONNX segment keeps only 512MiB OCR, total active == 750MB + 512MiB.
    const onnxOnlyStatus: LocalMultimodalStatusView = {
      arbiter: {
        active_leases: 0,
        active_multimodal_bytes: 0,
        exclusive_active: false,
        host_total_memory_bytes: gb(24),
        loaded_llm_bytes: 0,
        onnx_active_models: ["qwen3-embedding-0.6b-onnx", "pp-ocrv6-medium"],
        onnx_resident_bytes: 750_000_000 + onnxOcrBytes,
        onnx_retrieval_resident_bytes: 750_000_000,
        pinned_active_models: ["qwen3-embedding-0.6b-onnx"],
        pinned_bytes: 1_395_864_371,
        pinned_resident_basis: "estimated",
        pinned_resident_bytes: 750_000_000,
        queued_waiters: 0,
        safe_budget_bytes: DEFAULT_24GB_SAFE_CEILING_BYTES,
      },
      available: true,
      computer_id: "computer-m6-24gb",
      online: true,
    };
    const onnxBudget = computeUnifiedMultimodalBudget(view, onnxOnlyStatus);
    expect(onnxBudget?.retrievalFootprint.kind).toBe("estimated_resident");
    expect(onnxBudget?.pinnedBytes).toBe(750_000_000);
    expect(onnxBudget?.onnxResidentBytes).toBe(onnxOcrBytes);
    expect(onnxBudget?.onnxActiveModels).toEqual(["pp-ocrv6-medium"]);
    expect(onnxBudget?.activeModelBytes).toBe(750_000_000 + onnxOcrBytes);

    // 2. Mixed oMLX reranker (645,864,371 B) + ONNX embedding (750,000,000 B) + OCR (512 MiB).
    const mixedStatus: LocalMultimodalStatusView = {
      arbiter: {
        active_leases: 0,
        active_multimodal_bytes: 0,
        exclusive_active: false,
        host_total_memory_bytes: gb(24),
        loaded_llm_bytes: 0,
        onnx_active_models: ["qwen3-embedding-0.6b-onnx", "pp-ocrv6-medium"],
        onnx_resident_bytes: 750_000_000 + onnxOcrBytes,
        onnx_retrieval_resident_bytes: 750_000_000,
        pinned_active_models: [
          "qwen3-embedding-0.6b-onnx",
          "qwen3-reranker-0.6b",
        ],
        pinned_bytes: 1_395_864_371,
        pinned_resident_basis: "estimated",
        pinned_resident_bytes: 1_395_864_371,
        queued_waiters: 0,
        safe_budget_bytes: DEFAULT_24GB_SAFE_CEILING_BYTES,
      },
      available: true,
      computer_id: "computer-m6-24gb",
      online: true,
    };
    const mixedBudget = computeUnifiedMultimodalBudget(view, mixedStatus);
    expect(mixedBudget?.pinnedBytes).toBe(1_395_864_371);
    expect(mixedBudget?.onnxResidentBytes).toBe(onnxOcrBytes);
    expect(mixedBudget?.activeModelBytes).toBe(1_395_864_371 + onnxOcrBytes);

    // 3. Speech-only 1 GiB component holder alongside 1 GiB audio_resident_bytes
    // must NOT be double-counted as 2 GiB.
    const speechView: LocalModelsView = {
      ...mac24GbView(),
      pools: [
        {
          ...memoryPool("unified", 17.8),
          holders: [
            {
              bytes: gb(1),
              id: "speech-whisper-v3",
              kind: "component",
              name: "Speech Whisper",
            },
          ],
          used_bytes: gb(1),
        },
      ],
    };
    const speechAudioStatus: LocalMultimodalStatusView = {
      arbiter: {
        active_leases: 0,
        active_multimodal_bytes: 0,
        audio_active_models: ["whisper-large-v3"],
        audio_resident_bytes: gb(1),
        exclusive_active: false,
        host_total_memory_bytes: gb(24),
        loaded_llm_bytes: 0,
        pinned_bytes: 1_395_864_371,
        queued_waiters: 0,
        safe_budget_bytes: DEFAULT_24GB_SAFE_CEILING_BYTES,
      },
      available: true,
      computer_id: "computer-m6-24gb",
      online: true,
    };
    const speechBudget = computeUnifiedMultimodalBudget(
      speechView,
      speechAudioStatus,
    );
    expect(speechBudget?.pinnedBytes).toBe(0);
    expect(speechBudget?.audioResidentBytes).toBe(gb(1));
    expect(speechBudget?.activeModelBytes).toBe(gb(1));

    // 4. Runtime null pinned_resident_basis does not crash computeUnifiedMultimodalBudget.
    const nullBasisStatus: LocalMultimodalStatusView = {
      ...speechAudioStatus,
      arbiter: {
        ...speechAudioStatus.arbiter!,
        pinned_resident_basis: null as unknown as "measured",
      },
    };
    const safeNullBudget = computeUnifiedMultimodalBudget(
      view,
      nullBasisStatus,
    );
    expect(safeNullBudget?.retrievalFootprint.kind).toBe(
      "telemetry_unavailable",
    );
  });

  it("renders zero developer jargon in Simple Mode even with populated managed engines and models (en & zh-CN)", async () => {
    const view = mac24GbView();
    const populatedStatus: LocalMultimodalStatusView = {
      arbiter: {
        active_leases: 0,
        active_multimodal_bytes: 0,
        exclusive_active: false,
        host_total_memory_bytes: gb(24),
        loaded_llm_bytes: 0,
        pinned_active_models: [],
        pinned_bytes: 1_395_864_371,
        pinned_resident_basis: "measured",
        pinned_resident_bytes: 0,
        queued_waiters: 0,
        safe_budget_bytes: DEFAULT_24GB_SAFE_CEILING_BYTES,
      },
      available: true,
      computer_id: "computer-m6-24gb",
      engines: [
        {
          can_install: false,
          can_uninstall: true,
          id: "omlx",
          installed: true,
          modality: "retrieval",
          name: "oMLX",
          origin: "managed",
          running: false,
          state: "installed",
          supports_service_control: true,
          version: "0.8.5",
        },
        {
          can_install: true,
          can_uninstall: false,
          id: "mflux",
          installed: false,
          modality: "image",
          name: "mflux",
          origin: "none",
          running: false,
          state: "absent",
          supports_service_control: false,
        },
        {
          can_install: false,
          can_uninstall: true,
          id: "mlx-video",
          installed: true,
          modality: "video",
          name: "mlx-video",
          origin: "managed",
          running: false,
          state: "installed",
          supports_service_control: false,
          version: "0.1.0",
        },
      ],
      management_available: true,
      models: [
        {
          can_download: true,
          can_remove: false,
          disk_bytes: 0,
          engine: "omlx",
          estimated_disk_bytes: 680_000_000,
          estimated_peak_bytes: 750_000_000,
          id: "qwen3-embedding-0.6b",
          installed: false,
          license: "Apache-2.0",
          modality: "retrieval",
          name: "Qwen3-Embedding-0.6B",
          origin: "none",
          quantization: "8-bit MLX",
          repo_id: "mlx-community/Qwen3-Embedding-0.6B-8bit",
          requires_exclusive_lease: false,
          resident: true,
          role: "embedding",
          state: "absent",
          supports_edit: false,
        },
        {
          can_download: true,
          can_remove: false,
          disk_bytes: 0,
          engine: "mflux",
          estimated_disk_bytes: gb(4.3),
          estimated_peak_bytes: gb(10.5),
          id: "flux2-klein-4b",
          installed: false,
          license: "Apache-2.0",
          modality: "image",
          name: "FLUX.2 Klein 4B",
          origin: "none",
          quantization: "4-bit MLX",
          repo_id: "mflux-community/flux2-klein-4b-mflux-q4",
          requires_exclusive_lease: false,
          resident: false,
          role: "image_generation",
          state: "absent",
          supports_edit: true,
        },
      ],
      online: true,
      platform_supported: true,
    };

    const { container, rerender } = render(
      <InterfaceContext value={{ simple: true } as never}>
        <MultimodalBudgetSection liveStatus={populatedStatus} view={view} />
      </InterfaceContext>,
    );
    const enText = container.textContent ?? "";
    expect(enText).not.toContain("oMLX");
    expect(enText).not.toContain("8-bit MLX");
    expect(enText).not.toContain("4-bit MLX");
    expect(containsSimpleModeJargon(enText)).toBe(false);

    await setLanguage("zh-CN");
    rerender(
      <InterfaceContext value={{ simple: true } as never}>
        <MultimodalBudgetSection liveStatus={populatedStatus} view={view} />
      </InterfaceContext>,
    );
    const zhText = container.textContent ?? "";
    expect(zhText).not.toContain("oMLX");
    expect(zhText).not.toContain("8-bit MLX");
    expect(zhText).not.toContain("4-bit MLX");
    expect(containsSimpleModeJargon(zhText)).toBe(false);
  });

  it("plans preset coexistence against validated arbiter pinned_bytes (matching Go arbiter even when live retrieval exceeds reserve or reserve is 0)", () => {
    const view = mac24GbView({
      id: "qwen3.5-4b",
      memoryGb: 3.5,
      name: "Qwen3.5-4B",
    });
    // aboveReserve: 15.5 GiB ceiling, 1.3 GiB static reserve, 3.5 GiB LLM, 10.5 GiB FLUX,
    // 2 GiB live retrieval -> 1.3 + 3.5 + 10.5 = 15.3 GiB <= 15.5 GiB -> coexist!
    const aboveReserveStatus: LocalMultimodalStatusView = {
      arbiter: {
        active_leases: 0,
        active_multimodal_bytes: 0,
        exclusive_active: false,
        host_total_memory_bytes: gb(24),
        loaded_llm_bytes: gb(3.5),
        pinned_active_models: ["qwen3-embedding-0.6b", "qwen3-reranker-0.6b"],
        pinned_bytes: PINNED_RETRIEVAL_BYTES,
        pinned_resident_basis: "measured",
        pinned_resident_bytes: gb(2),
        queued_waiters: 0,
        safe_budget_bytes: DEFAULT_24GB_SAFE_CEILING_BYTES,
      },
      available: true,
      computer_id: "computer-m6-24gb",
      management_available: true,
      online: true,
      platform_supported: true,
    };
    const aboveReserveBudget = computeUnifiedMultimodalBudget(
      view,
      aboveReserveStatus,
    );
    expect(aboveReserveBudget).not.toBeNull();
    // Live usage display reflects actual 2 GiB resident + 3.5 GiB LLM = 5.5 GiB.
    expect(aboveReserveBudget?.pinnedBytes).toBe(gb(2));
    expect(aboveReserveBudget?.activeModelBytes).toBe(gb(5.5));
    // Capacity planning uses static arbiter pinned_bytes (1.3 GiB), matching Go Acquire -> coexist.
    expect(aboveReserveBudget?.imagePresets[0].strategy).toBe("coexist");

    // Explicit pinned_bytes = 0 from arbiter: 0 + 5.0 GiB LLM + 10.5 GiB FLUX = 15.5 GiB -> coexist.
    const zeroReserveView = mac24GbView({
      id: "qwen3.5-7b",
      memoryGb: 5,
      name: "Qwen3.5-7B",
    });
    const zeroReserveStatus: LocalMultimodalStatusView = {
      ...aboveReserveStatus,
      arbiter: {
        ...aboveReserveStatus.arbiter!,
        loaded_llm_bytes: gb(5),
        pinned_bytes: 0,
        pinned_resident_bytes: gb(1),
      },
    };
    const zeroReserveBudget = computeUnifiedMultimodalBudget(
      zeroReserveView,
      zeroReserveStatus,
    );
    expect(zeroReserveBudget?.imagePresets[0].strategy).toBe("coexist");
  });

  it("hides raw engine install progress and error strings (e.g. Installing oMLX via uv) in Simple Mode in both en and zh-CN while keeping them in Expert Mode", async () => {
    const view = mac24GbView();
    const installingAndFailedStatus: LocalMultimodalStatusView = {
      arbiter: {
        active_leases: 0,
        active_multimodal_bytes: 0,
        exclusive_active: false,
        host_total_memory_bytes: gb(24),
        loaded_llm_bytes: 0,
        pinned_bytes: PINNED_RETRIEVAL_BYTES,
        pinned_resident_basis: "measured",
        pinned_resident_bytes: 0,
        queued_waiters: 0,
        safe_budget_bytes: DEFAULT_24GB_SAFE_CEILING_BYTES,
      },
      available: true,
      computer_id: "computer-m6-24gb",
      engines: [
        {
          can_install: false,
          can_uninstall: false,
          id: "omlx",
          installed: false,
          job: {
            action: "install",
            id: "job-omlx-1",
            message: "Installing oMLX via uv",
            phase: "install",
            started_at: "2026-12-22T00:00:00Z",
            status: "running",
          },
          modality: "retrieval",
          name: "oMLX",
          origin: "none",
          running: false,
          state: "installing",
          supports_service_control: true,
        },
        {
          can_install: true,
          can_uninstall: false,
          error: {
            code: "INSTALL_FAILED",
            message: "uv pip install mflux failed in Python venv",
          },
          id: "mflux",
          installed: false,
          modality: "image",
          name: "mflux",
          origin: "none",
          running: false,
          state: "failed",
          supports_service_control: false,
        },
      ],
      management_available: true,
      models: [
        {
          can_download: true,
          can_remove: false,
          disk_bytes: 0,
          engine: "omlx",
          error: {
            code: "DOWNLOAD_FAILED",
            message: "hf_hub download failed for oMLX 8-bit MLX weights",
          },
          estimated_disk_bytes: 680_000_000,
          estimated_peak_bytes: 750_000_000,
          id: "qwen3-embedding-0.6b",
          installed: false,
          license: "Apache-2.0",
          modality: "retrieval",
          name: "Qwen3-Embedding-0.6B",
          origin: "none",
          quantization: "8-bit MLX",
          repo_id: "mlx-community/Qwen3-Embedding-0.6B-8bit",
          requires_exclusive_lease: false,
          resident: true,
          role: "embedding",
          state: "failed",
          supports_edit: false,
        },
      ],
      online: true,
      platform_supported: true,
    };

    const { container, rerender } = render(
      <InterfaceContext value={{ simple: true } as never}>
        <MultimodalBudgetSection
          liveStatus={installingAndFailedStatus}
          view={view}
        />
      </InterfaceContext>,
    );
    const simpleEn = container.textContent ?? "";
    expect(simpleEn).not.toContain("Installing oMLX via uv");
    expect(simpleEn).not.toContain("uv pip install");
    expect(simpleEn).not.toContain("hf_hub");
    expect(simpleEn).not.toContain("oMLX");
    expect(simpleEn).not.toContain("8-bit MLX");
    expect(simpleEn).toContain("Installing service components");
    expect(simpleEn).toContain("Installation didn't finish. Try again.");
    expect(simpleEn).toContain("Download didn't finish. Try again.");
    expect(containsSimpleModeJargon(simpleEn)).toBe(false);

    await setLanguage("zh-CN");
    rerender(
      <InterfaceContext value={{ simple: true } as never}>
        <MultimodalBudgetSection
          liveStatus={installingAndFailedStatus}
          view={view}
        />
      </InterfaceContext>,
    );
    const simpleZh = container.textContent ?? "";
    expect(simpleZh).not.toContain("Installing oMLX via uv");
    expect(simpleZh).not.toContain("uv pip install");
    expect(simpleZh).not.toContain("hf_hub");
    expect(simpleZh).not.toContain("oMLX");
    expect(simpleZh).not.toContain("8-bit MLX");
    expect(simpleZh).toContain(
      zhCN.localModels.multimodalSimpleEnginePhaseInstalling,
    );
    expect(simpleZh).toContain(
      zhCN.localModels.multimodalSimpleEngineFailedNote,
    );
    expect(simpleZh).toContain(
      zhCN.localModels.multimodalSimpleModelFailedNote,
    );
    expect(containsSimpleModeJargon(simpleZh)).toBe(false);

    // Expert Mode retains raw diagnostic progress and error strings.
    await setLanguage("en");
    rerender(
      <InterfaceContext value={{ simple: false } as never}>
        <MultimodalBudgetSection
          liveStatus={installingAndFailedStatus}
          view={view}
        />
      </InterfaceContext>,
    );
    const expertEn = container.textContent ?? "";
    expect(expertEn).toContain("Installing oMLX via uv");
    expect(expertEn).toContain("uv pip install mflux failed in Python venv");
    expect(expertEn).toContain(
      "hf_hub download failed for oMLX 8-bit MLX weights",
    );
  });
});
