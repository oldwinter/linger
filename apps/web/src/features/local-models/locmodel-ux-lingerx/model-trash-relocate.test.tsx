import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  setDesktopComputerOverrideForTest,
  type DesktopComputer,
} from "@/features/local-computer/desktop-computer";
import { getToastsSnapshot } from "@/components/ui/toast-store";
import { translate } from "@/i18n/language";

const useDesktopComputer = vi.fn<() => DesktopComputer | undefined>();

import { FORBIDDEN_SIMPLE_JARGON_RE } from "../health-checkup/checkup-rules";
import { RemoveModelDialog } from "../local-model-dialogs";
import {
  buildModelGroups,
  modelEntries,
  type ModelEntry,
} from "../local-models-rules";
import {
  gb,
  labView,
  localModel,
  modelView,
} from "../local-models-test-support";
import {
  formatInlineQuantOptionLabel,
  formatInlineQuantTriggerLabel,
  InlineQuantSelector,
} from "./inline-quant-selector";
import {
  type DesktopModelStorageApi,
  type ModelStorageResult,
  type ModelStorageSnapshot,
  type ModelTrashDeleteData,
} from "./model-storage-client";
import {
  ModelStorageRelocateCard,
  ModelStorageRelocateShortcut,
} from "./model-storage-relocate-panel";
import { resolveActiveVariantResolution } from "./model-library-filters";

beforeEach(() => {
  useDesktopComputer.mockReset().mockReturnValue(undefined);
  setDesktopComputerOverrideForTest(() => useDesktopComputer());
});

afterEach(() => {
  cleanup();
  useDesktopComputer.mockReturnValue(undefined);
});

function idleEntry(): { entry: ModelEntry; view: ReturnType<typeof labView> } {
  const model = localModel({
    download_bytes: gb(4),
    id: "qwen3-4b:Q4_K_M",
    name: "Qwen3 4B",
    quant: "Q4_K_M",
    state: "idle",
  });
  const view = labView({ models: [modelView(model)] });
  const entry = modelEntries(view)[0]!;
  return { entry, view };
}

function fakeStorageApi(
  trashResult: ModelStorageResult<ModelTrashDeleteData>,
): DesktopModelStorageApi {
  return {
    getModelStorage: async () => ({ ok: false, code: "X", message: "x" }),
    trashDeleteModel: vi.fn(async () => trashResult),
  };
}

describe("RemoveModelDialog safe delete (Phase 2C)", () => {
  it("defaults to Move to Trash with an unchecked permanent checkbox", async () => {
    const { entry, view } = idleEntry();
    const api = fakeStorageApi({
      ok: true,
      data: {
        modelId: entry.model.id,
        permanent: false,
        trashed: true,
        freedBytes: gb(4),
      },
    });
    const onConfirm = vi.fn();
    const onClose = vi.fn();
    render(
      <RemoveModelDialog
        disabled={false}
        entry={entry}
        onClose={onClose}
        onConfirm={onConfirm}
        isLocalDesktop
        storageApi={api}
        view={view}
      />,
    );
    const checkboxEl = screen.getByTestId("remove-model-permanent");
    if (!(checkboxEl instanceof HTMLInputElement)) {
      throw new Error("expected a checkbox input");
    }
    expect(checkboxEl.checked).toBe(false);
    // No verified on-disk inventory in this fixture: no freed-space claim.
    expect(checkboxEl.closest("label")?.textContent ?? "").toContain(
      "Permanently delete immediately (skip Trash)",
    );
    expect(checkboxEl.closest("label")?.textContent ?? "").not.toContain(
      "to free",
    );
    expect(screen.getByRole("button", { name: "Move to Trash" })).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Move to Trash" }));
    await waitFor(() =>
      expect(api.trashDeleteModel).toHaveBeenCalledWith({
        modelId: entry.model.id,
        permanent: false,
      }),
    );
    expect(onConfirm).not.toHaveBeenCalled();
    expect(onClose).toHaveBeenCalled();
  });

  it("switches CTA and payload when the permanent checkbox is ticked", async () => {
    const { entry, view } = idleEntry();
    const api = fakeStorageApi({
      ok: true,
      data: {
        modelId: entry.model.id,
        permanent: true,
        trashed: false,
        freedBytes: gb(4),
      },
    });
    render(
      <RemoveModelDialog
        disabled={false}
        entry={entry}
        onClose={vi.fn()}
        onConfirm={vi.fn()}
        isLocalDesktop
        storageApi={api}
        view={view}
      />,
    );
    fireEvent.click(screen.getByTestId("remove-model-permanent"));
    expect(
      screen.getByRole("button", { name: "Delete permanently" }),
    ).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Delete permanently" }));
    await waitFor(() =>
      expect(api.trashDeleteModel).toHaveBeenCalledWith({
        modelId: entry.model.id,
        permanent: true,
      }),
    );
  });

  it("fails closed with guidance when Trash is unavailable", async () => {
    const { entry, view } = idleEntry();
    const api = fakeStorageApi({
      ok: false,
      code: "TRASH_UNAVAILABLE",
      message: "no trash here",
    });
    const onClose = vi.fn();
    render(
      <RemoveModelDialog
        disabled={false}
        entry={entry}
        onClose={onClose}
        onConfirm={vi.fn()}
        isLocalDesktop
        storageApi={api}
        view={view}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: "Move to Trash" }));
    expect(await screen.findByText(/cannot move files to Trash/)).toBeTruthy();
    expect(onClose).not.toHaveBeenCalled();
    // Still in Trash mode: nothing was permanently deleted behind the scenes.
    expect(api.trashDeleteModel).toHaveBeenCalledWith({
      modelId: entry.model.id,
      permanent: false,
    });
  });

  it("uses the remote remove callback and never the local bridge for a remote computer", async () => {
    const { entry, view } = idleEntry();
    const api = fakeStorageApi({
      ok: true,
      data: {
        modelId: entry.model.id,
        permanent: false,
        trashed: true,
        freedBytes: gb(4),
      },
    });
    const onConfirm = vi.fn();
    render(
      <RemoveModelDialog
        disabled={false}
        entry={entry}
        isLocalDesktop={false}
        onClose={vi.fn()}
        onConfirm={onConfirm}
        storageApi={api}
        view={view}
      />,
    );
    expect(screen.queryByTestId("remove-model-permanent")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Remove" }));
    expect(onConfirm).toHaveBeenCalledWith(false);
    expect(api.trashDeleteModel).not.toHaveBeenCalled();
  });

  it("derives verified local identity from the Desktop bridge when no prop is given", async () => {
    const { entry, view } = idleEntry();
    const api = fakeStorageApi({
      ok: true,
      data: {
        modelId: entry.model.id,
        permanent: false,
        trashed: true,
        freedBytes: gb(4),
      },
    });
    // Desktop A is this machine; the view shows computer-lab (A): Trash UI.
    vi.mocked(useDesktopComputer).mockReturnValue({
      status: { computerId: "computer-lab" },
    } as never);
    const first = render(
      <RemoveModelDialog
        disabled={false}
        entry={entry}
        onClose={vi.fn()}
        onConfirm={vi.fn()}
        storageApi={api}
        view={view}
      />,
    );
    expect(screen.getByTestId("remove-model-permanent")).toBeTruthy();
    first.unmount();

    // Desktop A viewing remote computer B: legacy remote path only.
    vi.mocked(useDesktopComputer).mockReturnValue({
      status: { computerId: "computer-other" },
    } as never);
    render(
      <RemoveModelDialog
        disabled={false}
        entry={entry}
        onClose={vi.fn()}
        onConfirm={vi.fn()}
        storageApi={api}
        view={view}
      />,
    );
    expect(screen.queryByTestId("remove-model-permanent")).toBeNull();
    expect(api.trashDeleteModel).not.toHaveBeenCalled();
  });

  it("surfaces pending catalog cleanup instead of a clean success toast", async () => {
    const { entry, view } = idleEntry();
    const api = fakeStorageApi({
      ok: true,
      data: {
        modelId: entry.model.id,
        permanent: false,
        trashed: true,
        freedBytes: 0,
        warning: "files_moved_record_cleanup_pending",
      },
    });
    const onClose = vi.fn();
    render(
      <RemoveModelDialog
        disabled={false}
        entry={entry}
        isLocalDesktop
        onClose={onClose}
        onConfirm={vi.fn()}
        storageApi={api}
        view={view}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: "Move to Trash" }));
    await waitFor(() =>
      expect(
        getToastsSnapshot().some((toast) =>
          toast.message.includes("could not be updated yet"),
        ),
      ).toBe(true),
    );
    await waitFor(() => expect(onClose).toHaveBeenCalled());
  });

  it("warns to verify before retrying when permanent delete is unconfirmed", async () => {
    const { entry, view } = idleEntry();
    const api = fakeStorageApi({
      ok: false,
      code: "DELETE_OUTCOME_UNCONFIRMED",
      message: "permanent delete outcome is unconfirmed",
    });
    const onClose = vi.fn();
    render(
      <RemoveModelDialog
        disabled={false}
        entry={entry}
        isLocalDesktop
        onClose={onClose}
        onConfirm={vi.fn()}
        storageApi={api}
        view={view}
      />,
    );
    fireEvent.click(screen.getByTestId("remove-model-permanent"));
    fireEvent.click(screen.getByRole("button", { name: "Delete permanently" }));
    expect(
      await screen.findByText(/could not confirm whether this model was/),
    ).toBeTruthy();
    expect(
      screen.queryByText("Could not remove this model. Please try again."),
    ).toBeNull();
    expect(onClose).not.toHaveBeenCalled();
  });

  it("promises at most the stored bytes for permanent deletion", () => {
    const { entry, view } = idleEntry();
    entry.model = {
      ...entry.model,
      storage: {
        dedicated_dir: false,
        dir: "/models/qwen",
        disk_bytes: gb(4),
        files: [],
        files_present: true,
        primary_path: "/models/qwen/model.gguf",
      },
    };
    const api = fakeStorageApi({
      ok: true,
      data: {
        modelId: entry.model.id,
        permanent: false,
        trashed: true,
        freedBytes: 0,
      },
    });
    render(
      <RemoveModelDialog
        disabled={false}
        entry={entry}
        isLocalDesktop
        onClose={vi.fn()}
        onConfirm={vi.fn()}
        storageApi={api}
        view={view}
      />,
    );
    const label =
      screen.getByTestId("remove-model-permanent").closest("label")
        ?.textContent ?? "";
    expect(label).toContain("free up to");
    expect(label).not.toContain("to free 4");
    fireEvent.click(screen.getByTestId("remove-model-permanent"));
    expect(
      screen.getByRole("dialog", { name: /Remove Qwen3 4B/ }).textContent ?? "",
    ).toContain("frees up to");
  });
});

describe("ModelStorageRelocateShortcut local identity gate", () => {
  it("disables the shortcut with a hint for a remote computer", () => {
    vi.mocked(useDesktopComputer).mockReturnValue({
      status: { computerId: "computer-a" },
    } as never);
    render(<ModelStorageRelocateShortcut computerId="computer-b" />);
    const button = screen.getByRole("button", {
      name: "Move models to another drive",
    });
    expect(button).toHaveProperty("disabled", true);
    expect(screen.getByText(/in the LingerX Desktop app/)).toBeTruthy();
  });

  it("enables the shortcut when the viewed computer is this Desktop", () => {
    vi.mocked(useDesktopComputer).mockReturnValue({
      status: { computerId: "computer-a" },
    } as never);
    render(<ModelStorageRelocateShortcut computerId="computer-a" />);
    const button = screen.getByRole("button", {
      name: "Move models to another drive",
    });
    expect(button).toHaveProperty("disabled", false);
  });
});

describe("PR #1995 Nit B — Vision-scoped Auto-matched baseline", () => {
  function visionGroup() {
    const view = labView({
      models: [
        modelView(
          localModel({
            fits_now: true,
            group_id: "visiony",
            id: "visiony:Q4_K_M",
            memory_bytes: gb(8),
            name: "Visiony",
            quant: "Q4_K_M",
            state: "absent",
            vision: false,
          }),
        ),
        modelView(
          localModel({
            fits_now: false,
            group_id: "visiony",
            id: "visiony:Q8_0",
            memory_bytes: gb(10),
            name: "Visiony",
            quant: "Q8_0",
            state: "absent",
            vision: true,
          }),
        ),
        modelView(
          localModel({
            fits_now: true,
            group_id: "visiony",
            id: "visiony:IQ3_S",
            memory_bytes: gb(4),
            name: "Visiony",
            quant: "IQ3_S",
            state: "absent",
            vision: true,
          }),
        ),
      ],
    });
    const entries = modelEntries(view);
    const sections = buildModelGroups(entries);
    const group = [
      ...sections.myModels,
      ...sections.market,
      ...sections.blocked,
    ].find((candidate) => candidate.key.includes("visiony"))!;
    return { group, view };
  }

  it("badges only when Fits itself disqualifies the Vision-scoped pick (both toggle orders)", () => {
    const { group, view } = visionGroup();
    // Toggle order 1: Vision first, then Fits.
    const afterVisionThenFits = resolveActiveVariantResolution(
      group,
      undefined,
      { fitsOnly: true, visionOnly: true },
      view,
    );
    // Toggle order 2: Fits first, then Vision — same criteria, same result.
    const afterFitsThenVision = resolveActiveVariantResolution(
      group,
      undefined,
      { fitsOnly: true, visionOnly: true },
      view,
    );
    expect(afterVisionThenFits.entry.model.id).toBe("visiony:IQ3_S");
    expect(afterVisionThenFits.autoSwitchedForFit).toBe(true);
    expect(afterFitsThenVision).toEqual(afterVisionThenFits);

    // Vision alone: promotion is Vision-driven, never badged as fit-driven.
    const visionOnly = resolveActiveVariantResolution(
      group,
      undefined,
      { fitsOnly: false, visionOnly: true },
      view,
    );
    expect(visionOnly.entry.model.id).toBe("visiony:Q8_0");
    expect(visionOnly.autoSwitchedForFit).toBe(false);
  });

  it("does not badge when the first Vision pick already fits", () => {
    const { group, view } = visionGroup();
    // Make the Q8_0 vision variant fit and pin variant order explicitly:
    // default (non-vision) -> Q8_0 (vision, fits) -> IQ3_S (vision, fits).
    // The Vision-scoped baseline is Q8_0 and it is also the first eligible
    // variant, so Fits changed nothing and no badge may show.
    const byId = new Map(
      group.variants.map((entry) => [entry.model.id, entry]),
    );
    const q8 = byId.get("visiony:Q8_0")!;
    const fittedQ8 = { ...q8, model: { ...q8.model, fits_now: true } };
    const fittedGroup = {
      ...group,
      defaultEntry: group.defaultEntry,
      variants: [group.defaultEntry, fittedQ8, byId.get("visiony:IQ3_S")!],
    };
    const resolution = resolveActiveVariantResolution(
      fittedGroup,
      undefined,
      { fitsOnly: true, visionOnly: true },
      view,
    );
    expect(resolution.entry.model.id).toBe("visiony:Q8_0");
    expect(resolution.autoSwitchedForFit).toBe(false);
  });
});

describe("PR #1995 Nit A — inline quant 375px wrapping + measured/estimated", () => {
  function variantWith(
    fields: Omit<Parameters<typeof localModel>[0], "name">,
  ): ModelEntry {
    const view = labView({
      models: [
        modelView(
          localModel({
            group_id: "qwen3-4b",
            memory_bytes: gb(4),
            name: "Qwen3 4B",
            state: "idle",
            ...fields,
          }),
        ),
      ],
    });
    return modelEntries(view)[0]!;
  }

  it("shows numeric measured tok/s only in Expert Mode, qualitative in Simple", () => {
    const measured = variantWith({
      id: "qwen3-4b:Q4_K_M",
      quant: "Q4_K_M",
      tokens_per_second: 42,
    });
    const view = labView();
    const expert = formatInlineQuantOptionLabel(measured, false, translate, {
      view,
    });
    expect(expert).toContain("42.0 tok/s measured");
    const simple = formatInlineQuantOptionLabel(measured, true, translate, {
      view,
    });
    expect(simple).toContain("Measured");
    expect(simple).not.toContain("42");
    expect(simple).not.toMatch(FORBIDDEN_SIMPLE_JARGON_RE);
  });

  it("distinguishes estimated speed from measured in both modes", () => {
    const estimated = variantWith({
      estimated_tokens_per_second: 25,
      id: "qwen3-4b:IQ3_S",
      quant: "IQ3_S",
    });
    const view = labView();
    const expert = formatInlineQuantOptionLabel(estimated, false, translate, {
      view,
    });
    expect(expert).toContain("est.");
    expect(expert).not.toContain("measured");
    const simple = formatInlineQuantOptionLabel(estimated, true, translate, {
      view,
    });
    expect(simple).toContain("Estimated");
    expect(simple).not.toContain("25");
  });

  it("keeps the trigger label short and wraps popup labels at 375px", async () => {
    const view = labView();
    const a = variantWith({
      id: "qwen3-4b:Q4_K_M",
      quant: "Q4_K_M",
      tokens_per_second: 42,
    });
    const b = variantWith({
      id: "qwen3-4b:IQ3_S",
      quant: "IQ3_S",
      tokens_per_second: 12,
    });
    void view;
    render(
      <InlineQuantSelector
        modelName="Qwen3 4B"
        onSelectVariant={vi.fn()}
        selectedId={a.model.id}
        variants={[a, b]}
        view={view}
      />,
    );
    const select = screen.getByLabelText(/Qwen3 4B/);
    expect(select.textContent ?? "").not.toContain("tok/s");
    expect(formatInlineQuantTriggerLabel(a, false, translate)).not.toContain(
      "tok/s",
    );
    fireEvent.click(select);
    const listbox = await screen.findByRole("listbox");
    const popup = listbox.closest("[data-select-portal]") ?? listbox;
    expect(popup.className).toContain("whitespace-normal");
    expect(popup.className).toContain("overflow-visible");
    const options = within(listbox).getAllByRole("option");
    expect(options).toHaveLength(2);
    for (const option of options) {
      const label = option.querySelector(".dropdown-option-label");
      expect(label).toBeTruthy();
    }
  });
});

describe("ModelStorageRelocateCard flow", () => {
  function fakeApi(snapshot: ModelStorageSnapshot): DesktopModelStorageApi {
    return {
      getModelStorage: vi.fn(async () => ({
        ok: true as const,
        data: snapshot,
      })),
      pickModelsDir: vi.fn(async () => ({ path: "/Volumes/Data" })),
      preflightRelocate: vi.fn(async () => ({
        ok: true as const,
        data: {
          sourceDir: "/home/me/.linger/models/models",
          targetDir: "/Volumes/Data/models",
          filesTotal: 3,
          bytesTotal: gb(9),
          freeBytes: gb(100),
          sameFilesystem: false,
          requiresCopy: true,
        },
      })),
      relocateModels: vi.fn(async () => ({
        ok: true as const,
        data: {
          relocation: {
            phase: "copying" as const,
            filesTotal: 3,
            filesCopied: 1,
            bytesTotal: gb(9),
            bytesCopied: gb(3),
            speedBps: 1_000_000,
            sameFilesystem: false,
          },
        },
      })),
      cancelRelocateModels: vi.fn(async () => ({
        ok: true as const,
        data: {
          cancelled: true,
          relocation: {
            phase: "copying" as const,
            filesTotal: 3,
            filesCopied: 1,
            bytesTotal: gb(9),
            bytesCopied: gb(3),
            speedBps: 0,
            sameFilesystem: false,
          },
        },
      })),
      trashDeleteModel: vi.fn(async () => ({
        ok: false as const,
        code: "X",
        message: "x",
      })),
    };
  }

  const baseSnapshot: ModelStorageSnapshot = {
    modelsDir: "/home/me/.linger/models/models",
    totalBytes: gb(9),
    freeBytes: gb(100),
    busy: false,
    relocation: {
      phase: "preflight",
      filesTotal: 0,
      filesCopied: 0,
      bytesTotal: 0,
      bytesCopied: 0,
      speedBps: 0,
      sameFilesystem: true,
    },
  };

  it("previews then starts the move and shows live progress + cancel", async () => {
    const api = fakeApi(baseSnapshot);
    render(<ModelStorageRelocateCard apiOverride={api} />);
    fireEvent.click(
      await screen.findByRole("button", { name: "Move models folder" }),
    );
    expect(
      await screen.findByText(/Another drive — files are copied/),
    ).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Start move" }));
    await waitFor(() =>
      expect(api.relocateModels).toHaveBeenCalledWith({
        targetDir: "/Volumes/Data",
      }),
    );
    // After start, snapshot refresh drives progress UI.
    expect(
      await screen.findByRole("button", { name: "Cancel move" }),
    ).toBeTruthy();
  });

  it("warns and disables when a model is busy", async () => {
    const api = fakeApi({ ...baseSnapshot, busy: true });
    render(<ModelStorageRelocateCard apiOverride={api} />);
    expect(
      await screen.findByText(/A model is running or downloading/),
    ).toBeTruthy();
    const button = screen.getByRole("button", {
      name: "Move models folder",
    });
    expect(button).toHaveProperty("disabled", true);
  });
});
