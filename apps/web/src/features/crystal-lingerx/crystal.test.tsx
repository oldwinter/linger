// Inspired by yetone/alma (MIT License, Copyright (c) 2025-2026 yetone), baseline b2511c5411ecae7a0f8262b4f86868805a6c8c7c.

import {
  act,
  fireEvent,
  render,
  renderHook,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import {
  CHECKLIST_SPECS,
  THRESHOLDS,
  materialTag,
  type CrystalApi,
  type Detail,
  type Summary,
} from "@linger/service-kit/crystal-lingerx";
import { MessageComposer } from "@/features/rooms/chat/message-composer";
import { CrystalBudgetSettingsCard } from "./crystal-budget-settings-card";
import { CrystalOverviewDrawer } from "./crystal-overview-drawer";
import { CrystalConfirmDialog } from "./crystal-confirm-dialog";
import { useAtCrystalObjects } from "./use-at-crystal-objects";

const id = "cry_12345678-1234-1234-abcd-012345678901";
const seed: Summary = {
  name: "Northwind",
  id,
  origin: "seed",
  stage: "candidate",
  slot: 1,
  type: "entity",
  dormant: false,
};
const candidate: Summary = {
  ...seed,
  origin: "nucleus",
  slot: null,
  name: "Atlas",
  id: "candidate",
};
const formal: Summary = { ...candidate, stage: "formal", name: "Acorn", id };
const material = {
  kind: "note",
  refHash: "abc",
  at: 10,
  excerpt: "my note",
  source: "manual",
  crystalId: id,
} as const;
const fields = Object.fromEntries(
  CHECKLIST_SPECS.entity.map((k) => [
    k,
    { value: "fact", sources: [materialTag(material)] },
  ]),
);
const detail: Detail = {
  ...seed,
  updatedAt: 10,
  fields: { identity: { value: "my edit", sources: [materialTag(material)] } },
  related: [],
  materials: [material],
};
function bridge() {
  return {
    getConfig: vi.fn(async () => THRESHOLDS),
    putConfig: vi.fn(async (c) => c),
    overview: vi.fn(async () => ({
      contourCount: 2,
      crystals: [
        seed,
        { ...seed, id: "two", name: "Boreal", slot: 2 },
        { ...seed, id: "three", name: "Zenith", slot: 3 },
        { ...candidate, turns: 9, days: 4, preview: "Project details" },
        formal,
      ],
      bundles: [],
    })),
    setSlot: vi.fn(async () => seed),
    get: vi.fn(async () => detail),
    prefill: vi.fn(async () => ({ fields, offline: false })),
    editChecklist: vi.fn(async () => seed),
    validate: vi.fn(async () => ({
      ready: true,
      missing: [],
      conflicting: [],
    })),
    confirm: vi.fn(async () => ({ ...seed, slot: null, stage: "formal" })),
    search: vi.fn(async () => [
      candidate,
      { ...seed, name: "hidden", stage: "contour" },
      formal,
    ]),
  } as unknown as CrystalApi;
}
afterEach(() => vi.unstubAllGlobals());

it("offers a hard three-slot bar, a count without names and a return action", async () => {
  const client = bridge();
  render(<CrystalOverviewDrawer client={client} onClose={() => undefined} />);
  expect(await screen.findByText("3 of 3 active")).toBeTruthy();
  expect(screen.getByText(/2 more frequent names/)).toBeTruthy();
  expect(screen.getByText(/Return a seed before/)).toBeTruthy();
  expect(screen.getByText("Project details")).toBeTruthy();
  expect(screen.getByText("@Acorn")).toBeTruthy();
  expect(screen.queryByText("hidden")).toBeNull();
  fireEvent.click(screen.getAllByText("Return")[0]!);
  await waitFor(() =>
    expect(client.setSlot).toHaveBeenCalledWith({ id, slot: null }),
  );
});
it("keeps manual edits, requires provenance, blocks conflicts and confirms only after validation", async () => {
  const client = bridge();
  render(
    <CrystalConfirmDialog
      client={client}
      detail={detail}
      bundles={[]}
      refresh={async () => undefined}
      select={() => undefined}
      removed={() => undefined}
    />,
  );
  const confirm = () =>
    screen.getByText<HTMLButtonElement>("Confirm as an @object");
  expect(confirm().disabled).toBe(true);
  expect(
    within(screen.getByRole("group", { name: "Object type" })).getAllByRole(
      "button",
    ),
  ).toHaveLength(6);
  fireEvent.click(screen.getByText("Fill blank fields"));
  await waitFor(() => expect(confirm().disabled).toBe(false));
  expect(screen.getByLabelText<HTMLInputElement>("Identity").value).toBe(
    "my edit",
  );
  const checkbox = screen.getAllByLabelText("Conflict")[0]!;
  fireEvent.click(checkbox);
  expect(confirm().disabled).toBe(true);
  fireEvent.click(checkbox);
  const chip = screen.getAllByRole("button", { name: "Note 1" })[0]!;
  fireEvent.click(chip);
  expect(confirm().disabled).toBe(true);
  fireEvent.click(chip);
  fireEvent.click(confirm());
  await screen.findByText(/Saved as a content-only/);
  expect(client.validate).toHaveBeenCalledWith({ id });
  expect(client.confirm).toHaveBeenCalledOnce();
});
it("saves bounded settings and quietly hides Desktop controls in a browser", async () => {
  const client = bridge();
  const view = render(<CrystalBudgetSettingsCard client={null} />);
  expect(view.container.childElementCount).toBe(0);
  view.rerender(<CrystalBudgetSettingsCard client={client} />);
  fireEvent.click(
    await screen.findByRole("switch", { name: "Notice names I mention often" }),
  );
  await waitFor(() =>
    expect(client.putConfig).toHaveBeenCalledWith(
      expect.objectContaining({ passiveEnabled: false, seedSlots: 3 }),
    ),
  );
  const input = screen.getAllByLabelText("Mentions")[0]!;
  fireEvent.blur(input, { target: { value: "13" } });
  await waitFor(() =>
    expect(client.putConfig).toHaveBeenCalledWith(
      expect.objectContaining({ nucleus: { count: 13, turns: 5, spread: 2 } }),
    ),
  );
});
it("does not suggest anything outside Desktop", () => {
  const { result } = renderHook(() =>
    useAtCrystalObjects({
      client: null,
      query: { start: 0, end: 1, query: "" },
      tab: "all",
      close: vi.fn(),
      draft: {
        bodyRef: { current: "@" },
        pendingCaretRef: { current: null },
        updateBody: vi.fn(),
      },
    }),
  );
  expect(result.current.items).toEqual([]);
  expect(result.current.enabled).toBe(false);
});
it.each(["click", "keyboard"])(
  "ranks formal objects first in the real picker and inserts only a pointer via %s",
  async (mode) => {
    vi.stubGlobal("lingerDesktop", { crystal: bridge() });
    const send = vi.fn(() => false);
    render(<MessageComposer agentWorking onSend={send} />);
    const editor = screen.getByRole<HTMLTextAreaElement>("textbox");
    fireEvent.change(editor, {
      target: { value: "@A", selectionStart: 2, selectionEnd: 2 },
    });
    const first = await screen.findByRole("option", { name: /@Acorn/ });
    const items = screen.getAllByRole("option");
    expect(items[0]).toBe(first);
    expect(items).toHaveLength(2);
    expect(screen.queryByText("@hidden")).toBeNull();
    if (mode === "click") {
      fireEvent.click(screen.getByRole("tab", { name: "Objects" }));
      fireEvent.click(await screen.findByRole("option", { name: /@Acorn/ }));
    } else fireEvent.keyDown(editor, { key: "Enter" });
    expect(editor.value).toBe("@{Acorn} ");
    fireEvent.keyDown(editor, { key: "Enter" });
    await waitFor(() =>
      expect(send).toHaveBeenCalledWith(
        expect.objectContaining({ body: "@Acorn[" + id + "]" }),
      ),
    );
  },
);

it("keeps unsaved edits and prefilled values when switching objects", async () => {
  const client = bridge();
  vi.mocked(client.get).mockImplementation(async ({ id: key }) =>
    key === candidate.id ? { ...detail, ...candidate } : detail,
  );
  render(<CrystalOverviewDrawer client={client} onClose={vi.fn()} />);
  fireEvent.click(await screen.findByText("Atlas"));
  const current = () => screen.getByLabelText<HTMLInputElement>("Identity");
  fireEvent.change(await screen.findByLabelText("Identity"), {
    target: { value: "Local change" },
  });
  fireEvent.click(screen.getByText("Fill blank fields"));
  await waitFor(() =>
    expect(screen.getByLabelText<HTMLInputElement>("Time").value).toBe("fact"),
  );
  const note = () =>
    screen.getByLabelText<HTMLInputElement>("Add a note in your own words");
  fireEvent.change(note(), { target: { value: "Not yet attached" } });
  fireEvent.click(screen.getByText("Northwind"));
  await waitFor(() => expect(current().value).toBe("my edit"));
  expect(note().value).toBe("");
  fireEvent.click(screen.getByText("Atlas"));
  await waitFor(() => expect(current().value).toBe("Local change"));
  expect(note().value).toBe("Not yet attached");
  expect(screen.getByLabelText<HTMLInputElement>("Time").value).toBe("fact");
});

it("blocks raw Enter both before the debounce and while a search is pending", async () => {
  const client = bridge();
  let finish!: (items: Summary[]) => void;
  vi.mocked(client.search).mockImplementation(
    () =>
      new Promise((resolve) => {
        finish = resolve;
      }),
  );
  vi.stubGlobal("lingerDesktop", { crystal: client });
  const send = vi.fn();
  render(<MessageComposer onSend={send} />);
  const editor = screen.getByRole<HTMLTextAreaElement>("textbox");
  fireEvent.change(editor, {
    target: { value: "@Orion", selectionStart: 6, selectionEnd: 6 },
  });
  expect(fireEvent.keyDown(editor, { key: "Enter" })).toBe(false);
  expect(client.search).not.toHaveBeenCalled();
  expect(send).not.toHaveBeenCalled();
  await waitFor(() => expect(client.search).toHaveBeenCalled());
  fireEvent.keyDown(editor, { key: "Enter" });
  expect(send).not.toHaveBeenCalled();
  await act(async () => finish([]));
  expect(editor.value).toBe("@Orion");
});

it("keeps Enter in the Objects tab after an empty result", async () => {
  const client = bridge();
  vi.mocked(client.search).mockResolvedValue([]);
  vi.stubGlobal("lingerDesktop", { crystal: client });
  const send = vi.fn();
  render(<MessageComposer onSend={send} />);
  const editor = screen.getByRole<HTMLTextAreaElement>("textbox");
  fireEvent.change(editor, {
    target: { value: "@Orion", selectionStart: 6, selectionEnd: 6 },
  });
  fireEvent.click(await screen.findByRole("tab", { name: "Objects" }));
  await waitFor(() => expect(client.search).toHaveBeenCalled());
  fireEvent.keyDown(editor, { key: "Enter" });
  expect(send).not.toHaveBeenCalled();
  expect(editor.value).toBe("@Orion");
});

it("keeps a chosen id across an early render, prunes deleted tokens and refuses ambiguous names", () => {
  const client = bridge();
  const updateBody = vi.fn();
  const { result, rerender } = renderHook(
    ({ body, scope }) =>
      useAtCrystalObjects({
        scope,
        client,
        tab: "objects",
        close: vi.fn(),
        query: { query: "A", start: body.length - 2, end: body.length },
        draft: {
          body,
          bodyRef: { current: body },
          pendingCaretRef: { current: null },
          updateBody,
        },
      }),
    { initialProps: { body: "@A", scope: "first" } },
  );
  act(() => result.current.choose(formal));
  rerender({ body: "@A", scope: "first" });
  const token = "@{Acorn} ";
  expect(updateBody).toHaveBeenCalledWith(token);
  rerender({ body: token, scope: "first" });
  expect(result.current.attached.map((c) => c.id)).toEqual([id]);
  expect(result.current.resolvePointers(token)).toBe("@Acorn[" + id + "] ");
  rerender({ body: token + "@A", scope: "first" });
  act(() => result.current.choose({ ...formal, id: "legacy" }));
  rerender({ body: token + token, scope: "first" });
  expect(result.current.attached.map((c) => c.id)).toEqual([id, "legacy"]);
  expect(result.current.resolvePointers(token + token)).toBe(token + token);
  rerender({ body: "", scope: "first" });
  rerender({ body: token, scope: "first" });
  expect(result.current.resolvePointers(token)).toBe(token);
  act(() => result.current.choose(formal));
  rerender({ body: token, scope: "other" });
  expect(result.current.attached).toEqual([]);
});
