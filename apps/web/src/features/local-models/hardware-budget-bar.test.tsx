import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { afterEach, describe, expect, it } from "vitest";

import { translate } from "@/i18n/language";

import {
  buildPageStorageSegments,
  HardwareBudgetBar,
} from "./hardware-budget-bar";
import type {
  LocalModelsView,
  LocalMultimodalStatusView,
} from "./local-models-queries";
import {
  gb,
  gpuPool,
  labView,
  localModel,
  memoryPool,
  modelView,
} from "./local-models-test-support";
import { DEFAULT_24GB_SAFE_CEILING_BYTES } from "./multimodal-budget";

afterEach(cleanup);

function renderWithRouter(ui: React.ReactElement) {
  return render(<MemoryRouter>{ui}</MemoryRouter>);
}

describe("HardwareBudgetBar", () => {
  function renderUnified(loaded: number, estimated = false) {
    const external = loaded ? 1 : 15.6;
    const view = labView({
      models: [],
      pools: [
        {
          ...memoryPool(
            "unified",
            24,
            loaded ? [{ id: "demo", name: "Demo", gb: loaded }] : [],
          ),
          external_holders: [{ name: "Browser", bytes: gb(external) }],
          used_bytes: gb(external + loaded + 1),
        },
      ],
    });
    return renderWithRouter(
      <HardwareBudgetBar
        computerId="computer-lab"
        tenantId="tenant-northstar"
        view={view}
        liveMultimodalStatus={{
          available: true,
          computer_id: "computer-lab",
          online: true,
          arbiter: {
            active_leases: 0,
            active_multimodal_bytes: 0,
            exclusive_active: false,
            host_total_memory_bytes: gb(24),
            loaded_llm_bytes: gb(loaded),
            pinned_bytes: gb(1.3),
            pinned_resident_basis: estimated ? "estimated" : "measured",
            pinned_resident_bytes: gb(estimated ? 0.7 : 0),
            queued_waiters: 0,
            safe_budget_bytes: DEFAULT_24GB_SAFE_CEILING_BYTES,
          },
        }}
      />,
    );
  }

  it("keeps external apps above the model limit on an independent pool scale", () => {
    renderUnified(0);
    const models = screen
      .getByRole("img", {
        name: "Local model usage · 0 GB / 15.5 GB",
      })
      .closest("[data-segmented-bar]");
    expect(models?.querySelector("[data-external-apps-segment]")).toBeNull();
    expect(
      models?.querySelector('[data-legend-marker="safe-ceiling"]'),
    ).toHaveTextContent("Default model target · 15 GB");
    expect(
      models?.querySelector('[data-legend-marker="safe-redline"]'),
    ).toHaveTextContent("Model limit · 15.5 GB");
    expect(screen.getByText("Within model budget")).toBeVisible();
    const pool = screen
      .getByRole("img", {
        name: "Unified pool · 16.6 GB of 24 GB used · 7.4 GB estimated free",
      })
      .closest("[data-segmented-bar]");
    expect(pool?.querySelector("[data-bar-marker]")).toBeNull();
    expect(pool?.querySelector('[data-legend-id="free"]')).toHaveTextContent(
      /Est\. pool free\s*7\.4 GB/u,
    );
    expect(
      pool?.querySelector('[data-legend-id="external"]'),
    ).toHaveTextContent("15.6 GB");
    expect(
      pool?.querySelector('[data-legend-id="unaccounted"]'),
    ).toHaveTextContent("1 GB");
  });

  it.each([
    [15, "Near model limit"],
    [15.5, "Near model limit"],
    [15.6, "Over model limit"],
  ] as const)(
    "compares %s GB of models alone to the live limit",
    (loaded, status) => {
      renderUnified(loaded);
      expect(screen.getByText(status)).toBeVisible();
      expect(
        screen.getByRole("img", {
          name: `Local model usage · ${loaded} GB / 15.5 GB`,
        }),
      ).toBeVisible();
    },
  );

  it("identifies estimated resident usage in both the legend and model summary", () => {
    renderUnified(6, true);
    expect(screen.getByText("Pinned retrieval (est.)")).toBeVisible();
    expect(
      screen.getByRole("img", {
        name: "Estimated model usage · 6.7 GB / 15.5 GB",
      }),
    ).toBeVisible();
  });

  it("does not invent free pool memory or assert safety without telemetry", () => {
    renderWithRouter(
      <HardwareBudgetBar
        computerId="computer-lab"
        tenantId="tenant-northstar"
        view={labView({
          models: [
            modelView(
              localModel({
                id: "demo",
                name: "Demo",
                engine: "omlx",
                state: "idle",
              }),
            ),
          ],
          pools: [],
        })}
      />,
    );
    expect(screen.getByText("Unified pool usage unavailable")).toBeVisible();
    expect(
      screen.getByRole("img", { name: "Model usage unavailable" }),
    ).toBeVisible();
    expect(screen.getByText(/Estimated model limit/u)).toBeVisible();
    expect(screen.queryByText("Within model budget")).toBeNull();
    expect(screen.queryByText("Free headroom")).toBeNull();
  });

  it("ignores invalid model, pool and telemetry entries while keeping usable pools", () => {
    const view = labView({
      models: [null as never],
      pools: [null as never, gpuPool(0, 24, [])],
    });
    const { container } = renderWithRouter(
      <HardwareBudgetBar
        computerId="computer-lab"
        tenantId="tenant-northstar"
        view={view}
        telemetryHistory={[null as never, false as never]}
      />,
    );
    expect(
      container.querySelector('[data-hardware-budget-bar="discrete"]'),
    ).toBeVisible();
  });

  it("renders unified memory segments, Safe Ceiling/Redline markers, external holders, and System Monitor link on Apple Silicon UMA", () => {
    const view: LocalModelsView = {
      available: true,
      computer: {
        computer_id: "comp-mac-24",
        display_name: "Studio Mac",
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
      models: [
        modelView(
          localModel({
            engine: "omlx",
            fit: "unified",
            id: "qwen3-8b:4bit",
            memory_bytes: gb(6.5),
            memory_pressure_warning: { level: "soft" },
            name: "Qwen3 8B",
            pool: "unified",
            state: "loaded",
          }),
        ),
      ],
      observed_at: "2026-12-09T10:00:00Z",
      pools: [
        {
          ...memoryPool("unified", 18, [
            { gb: 6.5, id: "qwen3-8b:4bit", name: "Qwen3 8B" },
          ]),
          external_holders: [
            { bytes: gb(3.2), name: "Google Chrome" },
            { bytes: gb(1.1), name: "Docker Desktop" },
          ],
          used_bytes: gb(10.8),
        },
      ],
      viewer_is_owner: true,
    };

    const liveStatus: LocalMultimodalStatusView = {
      arbiter: {
        active_leases: 1,
        active_multimodal_bytes: gb(2.0),
        exclusive_active: false,
        host_total_memory_bytes: gb(24),
        loaded_llm_bytes: gb(6.5),
        pinned_bytes: gb(1.3),
        queued_waiters: 0,
        safe_budget_bytes: DEFAULT_24GB_SAFE_CEILING_BYTES,
      },
      available: true,
      computer_id: "comp-mac-24",
      online: true,
    };

    const { container } = renderWithRouter(
      <HardwareBudgetBar
        computerId="comp-mac-24"
        liveMultimodalStatus={liveStatus}
        tenantId="tenant-northstar"
        view={view}
      />,
    );

    expect(
      container.querySelector('[data-hardware-budget-bar="uma"]'),
    ).toBeVisible();
    expect(screen.getByText("Unified memory budget")).toBeVisible();
    expect(
      screen.getByRole("img", {
        name: "Unified pool · 10.8 GB of 18 GB used · 7.2 GB estimated free",
      }),
    ).toBeVisible();
    const engine = screen.getByText("oMLX · Apple Silicon");
    expect(engine.tagName).toBe("P");
    expect(engine.previousElementSibling).toHaveTextContent("24 GB");
    expect(
      container.querySelector('[data-bar-marker="safe-ceiling"]'),
    ).toBeVisible();
    expect(
      container.querySelector('[data-bar-marker="safe-redline"]'),
    ).toBeVisible();

    const monitorLink = screen.getByRole("link", { name: "System Monitor" });
    expect(monitorLink).toHaveAttribute(
      "href",
      "/t/tenant-northstar/settings/system?computer=comp-mac-24",
    );

    // Pressure hint highlights reclaimable memory from external holders.
    expect(
      screen.getByText(/closing external apps frees up to 4.3 GB/u),
    ).toBeVisible();

    // Clicking external apps expands the interactive external_holders[] breakdown.
    fireEvent.click(
      screen.getByRole("button", { name: /External apps · 2 apps/u }),
    );
    expect(screen.getByText("Google Chrome")).toBeVisible();
    expect(screen.getByText("Docker Desktop")).toBeVisible();
    expect(screen.getByText("3.2 GB")).toBeVisible();
  });

  it("renders Primary GPU VRAM pool, System RAM offload pool, and external holders on Discrete GPU hosts", () => {
    const gpu0 = {
      ...gpuPool(0, 24, [{ gb: 12, id: "coder", name: "Qwen3 Coder 30B" }]),
      external_holders: [
        { bytes: gb(4.5), name: "Blender" },
        { bytes: gb(1.5), name: "Chrome GPU" },
      ],
      used_bytes: gb(18),
    };
    const sysPool = memoryPool("system", 64, [
      { gb: 8, id: "coder-ram", name: "Qwen3 Coder 30B (RAM)" },
    ]);
    const view = labView({
      pools: [gpu0, sysPool],
    });

    const { container } = renderWithRouter(
      <HardwareBudgetBar
        computerId="computer-lab"
        tenantId="tenant-northstar"
        view={view}
      />,
    );

    expect(
      container.querySelector('[data-hardware-budget-bar="discrete"]'),
    ).toBeVisible();
    expect(screen.getByText("GPU and memory budget")).toBeVisible();
    expect(screen.getByText(/RTX 4090 · 24 GB VRAM/u)).toBeVisible();
    expect(screen.getByText("System RAM offload pool")).toBeVisible();

    // Clicking the GPU External apps segment reveals Blender & Chrome GPU.
    const externalSeg = container.querySelector<HTMLButtonElement>(
      '[data-external-apps-segment="gpu:0"]',
    );
    expect(externalSeg).not.toBeNull();
    fireEvent.click(externalSeg!);
    expect(screen.getByText("Blender")).toBeVisible();
    expect(screen.getByText("Chrome GPU")).toBeVisible();
  });

  it("computes page storage segments with shared-file deduplication for owners and safe fallback for non-owners", () => {
    const t = translate;

    const ownerView = labView({
      models: [
        modelView(
          localModel({
            download_bytes: gb(6),
            id: "m1",
            name: "Model 1",
            state: "loaded",
            storage: {
              dedicated_dir: false,
              dir: "/models",
              disk_bytes: gb(6),
              files: [
                {
                  path: "/models/m1.gguf",
                  present: true,
                  role: "weights",
                  shared: false,
                  size_bytes: gb(5),
                },
                {
                  path: "/models/mmproj.gguf",
                  present: true,
                  role: "mmproj",
                  shared: false,
                  size_bytes: gb(0.6),
                },
                {
                  path: "/models/shared-tok.bin",
                  present: true,
                  role: "other",
                  shared: true,
                  size_bytes: gb(0.4),
                },
              ],
              files_present: true,
              primary_path: "/models/m1.gguf",
            },
          }),
        ),
        modelView(
          localModel({
            download_bytes: gb(4),
            id: "m2",
            name: "Model 2",
            state: "idle",
            storage: {
              dedicated_dir: false,
              dir: "/models",
              disk_bytes: gb(4),
              files: [
                {
                  path: "/models/m2.gguf",
                  present: true,
                  role: "weights",
                  shared: false,
                  size_bytes: gb(3.6),
                },
                {
                  path: "/models/shared-tok.bin",
                  present: true,
                  role: "other",
                  shared: true,
                  size_bytes: gb(0.4),
                },
              ],
              files_present: true,
              primary_path: "/models/m2.gguf",
            },
          }),
        ),
      ],
      viewer_is_owner: true,
    });

    const ownerResult = buildPageStorageSegments(ownerView, null, t);
    const byId = new Map(ownerResult.segments.map((s) => [s.id, s.bytes]));
    expect(byId.get("llm_weights")).toBe(gb(8.6));
    expect(byId.get("mmproj")).toBe(gb(0.6));
    // Shared file counted only once across m1 and m2.
    expect(byId.get("other")).toBe(gb(0.4));
    expect(byId.get("free")).toBe(gb(412));

    // Non-owner has storage omitted; falls back cleanly to download_bytes.
    const nonOwnerView: LocalModelsView = {
      ...ownerView,
      models: ownerView.models.map((item) => ({
        ...item,
        model: { ...item.model, storage: undefined },
      })),
      viewer_is_owner: false,
    };
    const nonOwnerResult = buildPageStorageSegments(nonOwnerView, null, t);
    const nonOwnerById = new Map(
      nonOwnerResult.segments.map((s) => [s.id, s.bytes]),
    );
    expect(nonOwnerById.get("llm_weights")).toBe(gb(10));
    expect(nonOwnerById.get("mmproj")).toBeUndefined();
  });

  it("renders a compact 60x18 live memory-pressure and swap sparkline when telemetry history has >=2 points and omits it offline", () => {
    const view = labView({
      pools: [
        memoryPool("unified", 24, [{ gb: 6.5, id: "m1", name: "Qwen3" }]),
      ],
    });

    const { rerender } = renderWithRouter(
      <HardwareBudgetBar
        computerId="computer-lab"
        telemetryHistory={[
          {
            active_slots: 1,
            decode_tok_s: 38,
            gpu_temp_c: 55,
            gpu_util_pct: 62,
            memory_used_pct: 64,
            prefill_tok_s: 280,
            swap_used_bytes: 0,
            system_power_w: 22,
            timestamp_ms: 1_700_000_000_000,
            ttft_ms: 95,
          },
          {
            active_slots: 1,
            decode_tok_s: 42,
            gpu_temp_c: 58,
            gpu_util_pct: 68,
            memory_used_pct: 71,
            prefill_tok_s: 310,
            swap_used_bytes: 512 * 1024 * 1024,
            system_power_w: 24,
            timestamp_ms: 1_700_000_002_000,
            ttft_ms: 90,
          },
        ]}
        tenantId="tenant-northstar"
        view={view}
      />,
    );

    const spark = screen.getByTestId("hardware-budget-sparkline");
    expect(screen.getByText("Host RAM 71% used")).toBeVisible();
    expect(spark).toBeVisible();
    expect(spark).toHaveAttribute("width", "60");
    expect(spark).toHaveAttribute("height", "18");
    expect(spark.querySelector("[data-sparkline-primary]")).not.toBeNull();
    expect(spark.querySelector("[data-sparkline-secondary]")).not.toBeNull();

    // Graceful no-op when offline / no history available.
    rerender(
      <MemoryRouter>
        <HardwareBudgetBar
          computerId="computer-lab"
          tenantId="tenant-northstar"
          view={view}
        />
      </MemoryRouter>,
    );
    expect(
      screen.queryByTestId("hardware-budget-sparkline"),
    ).not.toBeInTheDocument();
  });

  it("distinguishes disabled, measured resident, estimated resident, and missing retrieval telemetry in the UMA budget bar", () => {
    const view = labView({
      models: [],
      pools: [memoryPool("unified", 24, [])],
    });

    // 1. Disabled (measured 0 resident): 0 GB active, no pinned bar segment.
    const { container, rerender } = renderWithRouter(
      <HardwareBudgetBar
        computerId="computer-lab"
        liveMultimodalStatus={{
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
          computer_id: "computer-lab",
          online: true,
        }}
        tenantId="tenant-northstar"
        view={view}
      />,
    );
    expect(
      container.querySelector('[data-retrieval-footprint-state="inactive"]'),
    ).toBeVisible();
    expect(
      screen.getByText("Local model usage · 0 GB / 15.5 GB"),
    ).toBeVisible();
    expect(
      container.querySelector('[data-memory-segment="pinned"]'),
    ).toBeNull();

    // 2. Measured resident (partial 0.7 GB): shows Pinned retrieval (measured).
    rerender(
      <MemoryRouter>
        <HardwareBudgetBar
          computerId="computer-lab"
          liveMultimodalStatus={{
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
            computer_id: "computer-lab",
            online: true,
          }}
          tenantId="tenant-northstar"
          view={view}
        />
      </MemoryRouter>,
    );
    expect(
      container.querySelector(
        '[data-retrieval-footprint-state="measured_resident"]',
      ),
    ).toBeVisible();
    expect(screen.getByText("Pinned retrieval (measured)")).toBeVisible();

    // 3. Telemetry unavailable: omits fabricated pinned bar and shows explicit notice.
    rerender(
      <MemoryRouter>
        <HardwareBudgetBar
          computerId="computer-lab"
          liveMultimodalStatus={{
            arbiter: {
              active_leases: 0,
              active_multimodal_bytes: 0,
              exclusive_active: false,
              host_total_memory_bytes: gb(24),
              loaded_llm_bytes: 0,
              pinned_bytes: gb(1.3),
              pinned_resident_basis: "unavailable",
              queued_waiters: 0,
              safe_budget_bytes: DEFAULT_24GB_SAFE_CEILING_BYTES,
            },
            available: true,
            computer_id: "computer-lab",
            online: true,
          }}
          tenantId="tenant-northstar"
          view={view}
        />
      </MemoryRouter>,
    );
    expect(
      container.querySelector(
        '[data-retrieval-footprint-state="telemetry_unavailable"]',
      ),
    ).toBeVisible();
    expect(
      screen.getByText("Known model usage · 0 GB / 15.5 GB"),
    ).toBeVisible();
    expect(screen.queryByText("Within model budget")).toBeNull();
    expect(
      container.querySelector("[data-retrieval-telemetry-notice]"),
    ).toHaveTextContent("Retrieval telemetry unavailable · ~1.3 GB reserve");
  });
});
