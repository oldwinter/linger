import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { ModelSettingSelect, type ModelChoice } from "./model-setting-select";

const scope = ["account", "tenant", "computer", "grant", "codex"];
const choices = ["Current", "Atlas", "Birch", "Coral"].map((name, index) => ({
  group: index < 2 ? "Source A" : "Source B",
  name,
  label: name,
  value: "id-" + index,
  children: name,
}));
const change = vi.fn();
const picker = (options: ModelChoice[] = choices, identity = scope) => (
  <ModelSettingSelect
    disabled={false}
    onValueChange={change}
    options={options}
    scope={identity}
    value="id-0"
  />
);
const open = async () => {
  fireEvent.click(screen.getByRole("combobox"));
  await screen.findByRole("listbox");
};
const button = (name: string) => screen.getByRole("button", { name });
const row = (name: string) => screen.getByRole("option", { name });
const list = () =>
  screen.getAllByRole("option").map((node) => node.textContent);
const pin = (name: string) =>
  fireEvent.click(button("Pin " + name + " to favorites"));
const three = async () => {
  await open();
  pin("Atlas");
  pin("Birch");
  pin("Coral");
};
const drag = () => {
  const dataTransfer = { setData: vi.fn() };
  fireEvent.dragStart(row("Coral"), { dataTransfer });
  fireEvent.dragOver(row("Atlas"), { dataTransfer });
  return () => fireEvent.drop(row("Atlas"), { dataTransfer });
};
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  localStorage.clear();
  change.mockClear();
});

describe("chat model picker", () => {
  it("reaches pin, move and restore actions without a pointer", async () => {
    render(picker());
    await open();
    expect(row("Current")).toHaveFocus();
    fireEvent.keyDown(row("Current"), { key: "ArrowDown" });
    expect(row("Atlas")).toHaveFocus();
    fireEvent.keyDown(row("Atlas"), { key: "Tab" });
    expect(button("Pin Atlas to favorites")).toHaveFocus();
    pin("Atlas");
    pin("Birch");
    fireEvent.keyDown(row("Birch"), { key: "ArrowRight" });
    fireEvent.keyDown(button("Unpin Birch"), { key: "ArrowRight" });
    expect(button("Move Birch")).toHaveFocus();
    fireEvent.click(button("Move Birch"));
    fireEvent.keyDown(button("Move Birch"), { key: "ArrowUp" });
    expect(button("Move up")).toHaveFocus();
    fireEvent.click(button("Move up"));
    expect(row("Birch")).toHaveFocus();
    expect(change).not.toHaveBeenCalled();
  });
  it("commits on drop, restores focus and selection across reopening, and lets the keyboard reverse the move", async () => {
    const view = render(picker());
    await three();
    const before = list();
    const cancel = drag();
    expect(list()).toEqual(before);
    fireEvent.keyDown(document, { key: "Escape" });
    cancel();
    expect(list()).toEqual(before);
    drag()();
    expect(list()).toEqual(["Coral", "Atlas", "Birch", "Current"]);
    expect(row("Coral")).toHaveFocus();
    expect(screen.getByRole("status")).toHaveTextContent(
      "Coral, favorite 1 of 3",
    );
    fireEvent.click(row("Coral"));
    expect(change).not.toHaveBeenCalled();
    const stale = drag();
    view.unmount();
    render(picker());
    await open();
    stale();
    expect(list()).toEqual(["Coral", "Atlas", "Birch", "Current"]);
    expect(row("Current")).toHaveAttribute("aria-selected", "true");
    for (let step = 0; step < 2; step++)
      fireEvent.keyDown(row("Coral"), { key: "ArrowDown", altKey: true });
    expect(list()).toEqual(before);
    expect(row("Coral")).toHaveFocus();
    fireEvent.click(button("Move Birch"));
    fireEvent.click(button("Move down"));
    expect(row("Birch")).toHaveFocus();
    expect(list()).toEqual(["Atlas", "Coral", "Birch", "Current"]);
    for (const name of ["Atlas", "Coral", "Birch"])
      fireEvent.click(button("Unpin " + name));
    expect(screen.queryByText("Favorites")).toBeNull();
    expect(list()).toEqual(choices.map((c) => c.name));
    expect(localStorage.length).toBe(0);
    fireEvent.click(row("Current"));
    expect(change).not.toHaveBeenCalled();
    await open();
    fireEvent.click(row("Coral"));
    expect(change).toHaveBeenCalledExactlyOnceWith("id-3");
  });

  it("filters in the original order and never reintroduces hidden or disabled entries after catalog refresh", async () => {
    const view = render(picker());
    await three();
    drag()();
    const search = screen.getByRole("searchbox");
    fireEvent.change(search, { target: { value: "id-" } });
    expect(list()).toEqual(choices.map((c) => c.name));
    expect(screen.queryByRole("button", { name: "Move Coral" })).toBeNull();
    expect(row("Coral")).toHaveAttribute("draggable", "false");
    fireEvent.keyDown(row("Coral"), { key: "ArrowUp", altKey: true });
    fireEvent.change(search, { target: { value: "atL" } });
    expect(list()).toEqual(["Atlas"]);
    fireEvent.change(search, { target: { value: "" } });
    expect(list()).toEqual(["Coral", "Atlas", "Birch", "Current"]);
    view.rerender(picker(choices.filter((c) => c.name !== "Coral")));
    expect(screen.queryByText(/Coral/)).toBeNull();
    expect(list()).toEqual(["Atlas", "Birch", "Current"]);
    view.rerender(
      picker(choices.map((c) => ({ ...c, disabled: c.name === "Coral" }))),
    );
    expect(row("Coral")).toBeDisabled();
    expect(screen.queryByRole("button", { name: "Unpin Coral" })).toBeNull();
    fireEvent.keyDown(row("Birch"), { key: "ArrowUp", altKey: true });
    view.rerender(picker());
    expect(list()).toEqual(["Coral", "Birch", "Atlas", "Current"]);
    expect(change).not.toHaveBeenCalled();
  });

  it("rolls back failed reorders, removals and additions and closes the menu on Escape", async () => {
    render(picker());
    await three();
    const before = list();
    fireEvent.click(button("Move Atlas"));
    fireEvent.keyDown(document, { key: "Escape" });
    expect(screen.queryByText("Move down")).toBeNull();
    expect(row("Atlas")).toHaveFocus();
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new Error("quota");
    });
    drag()();
    expect(list()).toEqual(before);
    expect(screen.getByRole("alert")).toHaveTextContent(
      "Couldn’t save favorites",
    );
    expect(row("Coral")).toHaveFocus();
    fireEvent.click(button("Unpin Birch"));
    pin("Current");
    expect(list()).toEqual(before);
    expect(button("Unpin Birch")).toBeVisible();
    expect(change).not.toHaveBeenCalled();
  });

  it("isolates identical names by source and closes stale views on account, workspace or runtime changes", async () => {
    const options = ["one", "two"].map((source) => ({
      value: source + "/x",
      name: "Same",
      label: "Same",
      children: source,
    }));
    const view = render(picker(options));
    await open();
    fireEvent.click(
      screen.getAllByRole("button", { name: "Pin Same to favorites" })[1]!,
    );
    expect(list()).toEqual(["two", "one"]);
    for (const field of scope.keys()) {
      const next = [...scope];
      next[field] = "other";
      view.rerender(picker(options, next));
      expect(screen.queryByRole("listbox")).toBeNull();
      await open();
      expect(list()).toEqual(["one", "two"]);
    }
    view.rerender(picker(options, ["", "tenant", "computer", "grant", "pi"]));
    await open();
    expect(screen.queryByRole("button", { name: /Pin/ })).toBeNull();
    expect(localStorage.length).toBe(1);
  });
});
