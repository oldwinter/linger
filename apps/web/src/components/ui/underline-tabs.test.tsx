import { act, fireEvent, render, screen } from "@testing-library/react";
import { useState } from "react";
import { expect, it, vi } from "vitest";

import { UnderlineTabs } from "./underline-tabs";

function Tabs() {
  const [value, setValue] = useState("active");
  return (
    <UnderlineTabs
      items={[
        { id: "active", label: "In progress" },
        { id: "archived", label: "Archived" },
        { id: "all", label: "All" },
      ]}
      label="Goals"
      onChange={setValue}
      value={value}
    />
  );
}

it("fades only the edges with more tabs as the row scrolls and resizes", () => {
  const callbacks = new Set<() => void>();
  vi.stubGlobal(
    "ResizeObserver",
    class {
      #callback: () => void;
      constructor(callback: () => void) {
        this.#callback = callback;
      }
      observe() {
        callbacks.add(this.#callback);
      }
      disconnect() {
        callbacks.delete(this.#callback);
      }
    },
  );
  const { unmount } = render(<Tabs />);
  const row = screen.getByRole("tablist", { name: "Goals" });
  const resize = (width: number) => {
    Object.defineProperty(row, "clientWidth", {
      configurable: true,
      value: width,
    });
    act(() => callbacks.forEach((callback) => callback()));
  };
  Object.defineProperty(row, "scrollWidth", { value: 400 });
  resize(400);
  expect(row.style.maskImage).toBe("");
  resize(300);
  expect(row.style.maskImage).toMatch(
    /linear-gradient\(to right, black.*transparent\)$/,
  );
  fireEvent.scroll(row, { target: { scrollLeft: 50 } });
  expect(row.style.maskImage).toMatch(/transparent.*black.*transparent/);
  fireEvent.scroll(row, { target: { scrollLeft: 99.5 } });
  expect(row.style.maskImage).toMatch(/transparent.*black\)$/);
  fireEvent.scroll(row, { target: { scrollLeft: 0 } });
  resize(420);
  expect(row.style.maskImage).toBe("");
  unmount();
  expect(callbacks.size).toBe(0);
});

it("keeps roving focus, selection and scrolling without ResizeObserver", () => {
  vi.stubGlobal("ResizeObserver", undefined);
  render(<Tabs />);
  const row = screen.getByRole("tablist");
  Object.defineProperty(row, "scrollWidth", { value: 400 });
  Object.defineProperty(row, "clientWidth", { value: 300 });
  fireEvent.scroll(row, { target: { scrollLeft: 40 } });
  expect(row.style.maskImage).toContain("linear-gradient");
  const first = screen.getByRole("tab", {
    name: "In progress",
    selected: true,
  });
  fireEvent.keyDown(first, { key: "End" });
  const last = screen.getByRole("tab", { name: "All", selected: true });
  expect(last).toHaveFocus();
  expect(first).toHaveAttribute("tabindex", "-1");
  fireEvent.keyDown(last, { key: "ArrowRight" });
  expect(first).toHaveFocus();
  expect(first).toHaveAttribute("aria-selected", "true");
});
