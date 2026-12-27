import { act, fireEvent, render, screen } from "@testing-library/react";
import { GLTFLoader } from "three/examples/jsm/loaders/GLTFLoader.js";
import { afterEach, expect, it, vi } from "vitest";
import * as preload from "@/app/vite-preload-recovery";
import { loadFigure } from "../figure-model";
import PocketAlbum from "./album";

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function rejectOptionalImport() {
  return vi
    .spyOn(preload, "withLocalPreloadRetry")
    .mockRejectedValueOnce(new Error("Optional chunk unavailable"));
}

const button = (name: string) => screen.getByRole("button", { name });

function openAlbum() {
  const onPlay = vi.fn();
  render(
    <PocketAlbum
      figure="beat_12"
      guest="note_01"
      onPlay={onPlay}
      onClose={vi.fn()}
    />,
  );
  return onPlay;
}

it("keeps the selected player, paper portrait and guest when the turntable fails", async () => {
  vi.stubGlobal("WebGL2RenderingContext", class {});
  const load = rejectOptionalImport();
  const play = openAlbum();
  expect(load).toHaveBeenCalledOnce();
  expect(await screen.findByText("Still portrait")).toBeVisible();
  fireEvent.click(button("Next player"));
  fireEvent.click(button("Find me"));
  expect(screen.getByRole("heading", { name: "Sunshine" })).toBeVisible();
  expect(screen.getByText("My figure")).toBeVisible();
  fireEvent.click(button("Play with Headphone Note"));
  expect(play).toHaveBeenCalledExactlyOnceWith("note_01");
  expect(load).toHaveBeenCalledOnce();
});

it("keeps the roster searchable by seat, name and ID without alternate names", async () => {
  const load = rejectOptionalImport();
  openAlbum();
  expect(load).not.toHaveBeenCalled();
  const roster = button("Roster");
  await act(async () => {
    fireEvent.click(roster);
  });
  expect(load).toHaveBeenCalledOnce();
  const input = screen.getByRole("combobox");
  for (const value of ["80", "Sunshine", "beat_12"]) {
    fireEvent.change(input, { target: { value } });
    expect(screen.getByRole("option")).toHaveTextContent("Sunshine");
  }
  fireEvent.change(input, { target: { value: "note_02" } });
  fireEvent.keyDown(input, { key: "Enter" });
  expect(roster).toHaveFocus();
  expect(screen.getByRole("heading", { name: "Double Flag" })).toBeVisible();
  expect(load).toHaveBeenCalledOnce();
});

it("isolates the optional decoder from the three original lead models", async () => {
  const load = rejectOptionalImport();
  const model = vi
    .spyOn(GLTFLoader.prototype, "loadAsync")
    .mockRejectedValue(new Error("Model requested"));
  await expect(loadFigure("note_02")).rejects.toThrow(
    "Optional chunk unavailable",
  );
  expect(model).not.toHaveBeenCalled();
  for (const id of ["band_01", "beat_12", "note_01"]) {
    await expect(loadFigure(id)).rejects.toThrow("Model requested");
  }
  expect(load).toHaveBeenCalledOnce();
  expect(model).toHaveBeenCalledTimes(3);
});
