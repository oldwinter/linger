import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import PocketTheatre from "./theatre";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

const button = (name: string) => screen.getByRole("button", { name });

async function openFallback(reduce = false) {
  vi.spyOn(document, "hasFocus").mockReturnValue(true);
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(null);
  const load = vi
    .spyOn(HTMLMediaElement.prototype, "load")
    .mockImplementation(() => {});
  const play = vi
    .spyOn(HTMLMediaElement.prototype, "play")
    .mockResolvedValue(undefined);
  vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(() => {});
  render(
    <PocketTheatre
      guest="beat_12"
      season="spring"
      reduce={reduce}
      onClose={vi.fn()}
    />,
  );
  const surface = await screen.findByRole("button", {
    name: /3D is unavailable/,
  });
  return { load, play, surface };
}

it.each([
  ["Play film", false],
  ["Play audio", true],
] as const)("labels the idle fallback alongside %s", async (go, reduce) => {
  const { load, play, surface } = await openFallback(reduce);
  expect(button(go)).toBeVisible();
  const reload = button("Reload & play");
  expect(reload).toHaveAttribute("title", "Reload & play");
  expect(reload).toHaveAttribute("aria-keyshortcuts", "T");
  expect(load).not.toHaveBeenCalled();
  expect(play).not.toHaveBeenCalled();
  fireEvent.click(reload);
  expect(load).toHaveBeenCalledOnce();
  expect(play).toHaveBeenCalledOnce();
  expect(button("Restore sound")).toBe(reload);
  fireEvent.click(button("Pause"));
  expect(button("Reload & play")).toBe(reload);
  fireEvent.keyDown(surface, { code: "KeyT" });
  expect(load).toHaveBeenCalledTimes(2);
  expect(play).toHaveBeenCalledTimes(2);
});

it("keeps a muted fallback quiet and distinguishes the unmute action", async () => {
  const { load, play, surface } = await openFallback();
  fireEvent.keyDown(surface, { code: "KeyM" });
  try {
    const muted = button("Muted");
    expect(button("Unmute")).not.toBe(muted);
    fireEvent.click(muted);
    expect(screen.getByRole("status")).toHaveTextContent(
      "Unmute to hear the music.",
    );
    fireEvent.keyDown(surface, { code: "KeyT" });
    expect(load).not.toHaveBeenCalled();
    expect(play).not.toHaveBeenCalled();
  } finally {
    fireEvent.click(button("Unmute"));
  }
  expect(button("Reload & play")).toBeVisible();
});

it("offers recovery after media failure but not after focus loss", async () => {
  const { play, surface } = await openFallback();
  vi.mocked(document.hasFocus).mockReturnValue(false);
  fireEvent.keyDown(surface, { code: "KeyT" });
  expect(screen.getByRole("status")).toHaveTextContent(
    "Return to this window to play.",
  );
  expect(button("Reload & play")).toBeVisible();
  expect(play).not.toHaveBeenCalled();
  vi.mocked(document.hasFocus).mockReturnValue(true);
  play.mockRejectedValueOnce(new Error("Media unavailable"));
  fireEvent.click(button("Play film"));
  await screen.findByText("Playback failed. Try restoring sound.");
  fireEvent.click(button("Restore sound"));
  expect(play).toHaveBeenCalledTimes(2);
  expect(button("Pause")).toBeVisible();
});

it.each([
  ["Play film", false],
  ["Play audio", true],
] as const)(
  "keeps the sound helper muted during and after %s",
  async (go, reduce) => {
    const { load, play, surface } = await openFallback(reduce);
    const video = surface.querySelector("video")!;
    function checkMuted(label: string) {
      const helper = button(label);
      fireEvent.click(button("Mute"));
      try {
        expect(button("Muted")).toBe(helper);
        expect(helper).toHaveAttribute("title", "Muted");
        expect(helper).toHaveAttribute("aria-keyshortcuts", "T");
        expect(button("Unmute")).toHaveAttribute("aria-keyshortcuts", "M");
        play.mockClear();
        fireEvent.click(helper);
        expect(screen.getByRole("status")).toHaveTextContent(
          "Unmute to hear the music.",
        );
        expect(video.muted).toBe(true);
        fireEvent.keyDown(surface, { code: "KeyT" });
        expect(video.muted).toBe(true);
        expect(load).not.toHaveBeenCalled();
        expect(play).not.toHaveBeenCalled();
      } finally {
        fireEvent.keyDown(surface, { code: "KeyM" });
      }
      expect(video.muted).toBe(false);
      expect(button(label)).toBe(helper);
    }
    fireEvent.click(button(go));
    checkMuted("Restore sound");
    fireEvent.click(button("Pause"));
    checkMuted("Reload & play");
  },
);

it("keeps a media error visible without offering to unmute through recovery", async () => {
  const { play } = await openFallback();
  fireEvent.click(button("Mute"));
  try {
    play.mockRejectedValueOnce(new Error("Media unavailable"));
    fireEvent.click(button("Play film"));
    await screen.findByText("Playback failed. Try restoring sound.");
    expect(button("Muted")).toBeVisible();
  } finally {
    fireEvent.click(button("Unmute"));
  }
});
