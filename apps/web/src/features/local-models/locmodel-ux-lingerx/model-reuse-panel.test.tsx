import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { setLanguage, translate } from "@/i18n/language";
import { loadZhCnCatalog } from "@/i18n/zh-cn-shards";

import type { ReuseApi, ReuseView, VisionReceipt } from "./model-reuse-client";
import { ModelReusePanel, VisionLoadChoice } from "./model-reuse-panel";
import { modelReuseMessages as m } from "./model-reuse.messages";

const receipt: VisionReceipt = {
  model: "Qwen-VL-Demo",
  code: "vision_memory",
  token: "one-use",
  released: true,
};
const initial: ReuseView = {
  directories: [
    { id: "A", name: "Shared" },
    { id: "B", name: "Alias" },
  ],
  models: [
    {
      id: "r",
      source: "A",
      name: "Qwen-VL-Demo.gguf",
      format: "GGUF",
      bytes: 2400,
    },
  ],
  duplicates: 1,
};

function mount() {
  let view: ReuseView = initial;
  let pending = [receipt];
  const api = vi.fn<ReuseApi>(async (request) => {
    if (request.action === "remove")
      view = { ...initial, directories: [], models: [], duplicates: 0 };
    if (request.action === "add") view = initial;
    if (request.action === "cancel" || request.action === "confirm")
      pending = [];
    return { ok: true, data: { ...view, pending } };
  });
  vi.stubGlobal("lingerDesktop", { localModelsUx: { reuseModels: api } });
  const client = new QueryClient();
  render(
    <QueryClientProvider client={client}>
      <ModelReusePanel scope="owner" />
    </QueryClientProvider>,
  );
  return api;
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("read-only model folders and text-only confirmation", () => {
  it("loads the complete Chinese catalog without namespace collisions and renders one primary source", async () => {
    const catalog = await loadZhCnCatalog();
    expect(catalog.modelReuseLocal?.confirm).toBeTruthy();
    await setLanguage("zh-CN");
    const api = mount();
    expect(await screen.findAllByText("Qwen-VL-Demo.gguf")).toHaveLength(1);
    expect(
      screen.getByText(translate(m.bytes, { size: "2,400" })),
    ).toBeTruthy();
    expect(
      screen.getByText(translate(m.duplicates, { count: 1 })),
    ).toBeTruthy();
    fireEvent.click(
      screen.getAllByRole("button", { name: translate(m.remove) })[0]!,
    );
    await waitFor(() => expect(screen.queryByText("Shared")).toBeNull());
    expect(api).toHaveBeenCalledWith({ action: "remove", id: "A" });
    fireEvent.click(screen.getByRole("button", { name: translate(m.add) }));
    expect(await screen.findByText("Shared")).toBeTruthy();
    expect(api).toHaveBeenCalledWith({ action: "add" });
  });
  it("rejects a pending or forged release", () => {
    const choose = vi.fn();
    const ui = render(
      <VisionLoadChoice
        receipt={{ ...receipt, released: false }}
        busy={false}
        onChoose={choose}
      />,
    );
    expect(ui.container.childElementCount).toBe(0);
    expect(choose).not.toHaveBeenCalled();
  });
  it.each(["cancel", "confirm"] as const)(
    "only forwards the explicit %s choice once, without any image or cloud request",
    async (action) => {
      const cloud = vi.fn();
      vi.stubGlobal("fetch", cloud);
      const api = mount();
      const button = await screen.findByRole("button", {
        name: translate(action === "cancel" ? m.cancel : m.confirm),
      });
      expect(api.mock.calls.map(([req]) => req.action).sort()).toEqual([
        "list",
        "pending",
      ]);
      fireEvent.click(button);
      fireEvent.click(button);
      expect(
        await screen.findByText(
          translate(action === "cancel" ? m.cancelled : m.ready),
        ),
      ).toBeTruthy();
      expect(api.mock.calls.slice(2)).toEqual([
        [{ action, token: receipt.token }],
      ]);
      expect(cloud).not.toHaveBeenCalled();
      expect(
        screen.queryByRole("button", { name: translate(m.confirm) }),
      ).toBeNull();
    },
  );
  it("hides the controls on older desktops", () => {
    const ui = render(<ModelReusePanel scope="browser" />);
    expect(ui.container.childElementCount).toBe(0);
  });
});
