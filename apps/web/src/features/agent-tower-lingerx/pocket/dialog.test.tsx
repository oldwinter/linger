import { act, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import * as preload from "@/app/vite-preload-recovery";
import PocketDialog from "./dialog";

afterEach(() => {
  vi.restoreAllMocks();
});

function props() {
  return {
    view: "album" as const,
    guest: "band_01",
    season: "spring" as const,
    reduce: true,
    hasDesk: true,
    notify: false,
    onClose: vi.fn(),
    onPlay: vi.fn(),
  };
}

function holdImport() {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const retry = preload.withLocalPreloadRetry;
  const load = vi
    .spyOn(preload, "withLocalPreloadRetry")
    .mockImplementationOnce(async (request) => {
      const scene = await retry(request);
      await gate;
      return scene;
    });
  return {
    load,
    reveal: () =>
      act(async () => {
        release();
        await load.mock.results[0]!.value;
      }),
  };
}

const button = (name: string) => screen.getByRole("button", { name });
const photo = () => screen.getByRole("slider", { name: "Group portrait" });

it("moves from the native dialog to the photo after a cabinet tap", async () => {
  const pending = holdImport();
  render(<PocketDialog {...props()} />);
  const dialog = screen.getByRole("dialog");
  // Chromium may focus the dialog itself on the click following pointerup.
  // jsdom needs an explicit tab index to reproduce that native focus target.
  dialog.tabIndex = -1;
  dialog.focus();
  expect(dialog).toHaveFocus();
  await pending.reveal();
  expect(photo()).toHaveFocus();
});

it("does not take focus from a different open dialog when the album arrives", async () => {
  const pending = holdImport();
  render(<PocketDialog {...props()} />);
  render(<dialog open tabIndex={-1} aria-label="Another dialog" />);
  const other = screen.getByRole("dialog", { name: "Another dialog" });
  other.focus();
  await pending.reveal();
  expect(photo()).toBeVisible();
  expect(other).toHaveFocus();
});

it("keeps the selected retry or exit when the notification changes", async () => {
  vi.spyOn(preload, "withLocalPreloadRetry").mockRejectedValueOnce(
    new Error("Offline"),
  );
  const initial = props();
  const { rerender } = render(<PocketDialog {...initial} />);
  const retry = await screen.findByRole("button", { name: "Try again" });
  retry.focus();
  rerender(<PocketDialog {...initial} notify />);
  expect(retry).toHaveFocus();
  button("Close").focus();
  rerender(<PocketDialog {...initial} />);
  expect(button("Close")).toHaveFocus();
});

it("hands focus to the exit when a scene replaces the active control and on retry", async () => {
  const initial = props();
  const { rerender } = render(<PocketDialog {...initial} />);
  await screen.findByRole("slider", { name: "Group portrait" });
  button("Play with Acoustic Guitar").focus();
  let reject!: (error: Error) => void;
  const failed = new Promise<never>((_, fail) => {
    reject = fail;
  });
  vi.spyOn(preload, "withLocalPreloadRetry").mockReturnValueOnce(failed);
  rerender(<PocketDialog {...initial} view="theatre" />);
  expect(button("Close")).toHaveFocus();
  await act(async () => reject(new Error("Offline")));
  expect(button("Close")).toHaveFocus();
  const retry = button("Try again");
  retry.focus();
  fireEvent.click(retry);
  expect(button("Close")).toHaveFocus();
  fireEvent.keyDown(button("Close"), { key: "Escape" });
  expect(initial.onClose).toHaveBeenCalledOnce();
});

it("respects the notification through a reveal and restores the photo when it leaves", async () => {
  const pending = holdImport();
  const initial = props();
  const { rerender } = render(<PocketDialog {...initial} notify />);
  const back = button("Back to desk");
  back.focus();
  await pending.reveal();
  expect(back).toHaveFocus();
  rerender(<PocketDialog {...initial} />);
  expect(photo()).toHaveFocus();
  fireEvent.click(button("Roster"));
  rerender(<PocketDialog {...initial} notify />);
  button("Back to desk").focus();
  rerender(<PocketDialog {...initial} />);
  expect(screen.getByRole("combobox")).toHaveFocus();
});

it("falls back to the album exit when an enlarged still has no usable slider", async () => {
  const initial = props();
  const { rerender } = render(<PocketDialog {...initial} notify />);
  await screen.findByRole("slider", { name: "Group portrait" });
  fireEvent.click(button("Enlarge figure"));
  expect(await screen.findByText("Still portrait")).toBeVisible();
  expect(button("Show group portrait")).toBeVisible();
  button("Back to desk").focus();
  rerender(<PocketDialog {...initial} />);
  expect(button("Close album")).toHaveFocus();
  fireEvent.keyDown(button("Close album"), { key: "Escape" });
  expect(initial.onClose).toHaveBeenCalledOnce();
});

it("keeps an active notification through rejection, retry and a late reveal", async () => {
  const initial = props();
  vi.spyOn(preload, "withLocalPreloadRetry").mockRejectedValueOnce(
    new Error("Offline"),
  );
  const { rerender } = render(<PocketDialog {...initial} notify />);
  const back = button("Back to desk");
  back.focus();
  const retry = await screen.findByRole("button", { name: "Try again" });
  expect(back).toHaveFocus();
  vi.restoreAllMocks();
  const pending = holdImport();
  fireEvent.click(retry);
  expect(back).toHaveFocus();
  rerender(<PocketDialog {...initial} />);
  expect(button("Close")).toHaveFocus();
  rerender(<PocketDialog {...initial} notify />);
  button("Back to desk").focus();
  await pending.reveal();
  expect(button("Back to desk")).toHaveFocus();
});

function expectOnlyClose(name: string) {
  const dialog = screen.getByRole("dialog");
  const target = button(name);
  expect(target).toHaveAttribute("data-voice-close", "");
  // Voice Mode uses attribute presence, including on hidden controls.
  for (const control of dialog.querySelectorAll('button, [role="button"]')) {
    if (control !== target)
      expect(control).not.toHaveAttribute("data-voice-close");
  }
}

it("marks only the loading exit when a desk notification arrives", async () => {
  const pending = holdImport();
  const initial = props();
  const { rerender } = render(<PocketDialog {...initial} />);
  const close = button("Close");
  expect(close).toHaveFocus();
  rerender(<PocketDialog {...initial} notify />);
  expect(button("Back to desk")).toBeVisible();
  expectOnlyClose("Close");
  await pending.reveal();
  expect(photo()).toHaveFocus();
  expectOnlyClose("Close album");
});

it("keeps retry and notification controls distinct from the failure exit", async () => {
  vi.spyOn(preload, "withLocalPreloadRetry").mockRejectedValueOnce(
    new Error("Scene unavailable"),
  );
  const initial = props();
  render(<PocketDialog {...initial} view="theatre" notify />);
  await screen.findByRole("button", { name: "Try again" });
  expect(button("Back to desk")).toBeVisible();
  expectOnlyClose("Close");
  fireEvent.click(button("Close"));
  expect(initial.onClose).toHaveBeenCalledOnce();
});

it("keeps the album exit distinct from roster navigation, zoom and page controls", async () => {
  const initial = props();
  render(<PocketDialog {...initial} notify />);
  await screen.findByRole("slider", { name: "Group portrait" });
  expect(button("Back to desk")).toBeVisible();
  expect(button("Previous player")).toBeVisible();
  expect(button("Next player")).toBeVisible();
  expect(button("Enlarge figure")).toBeVisible();
  expectOnlyClose("Close album");
  const roster = button("Roster");
  fireEvent.click(roster);
  const search = screen.getByRole("combobox");
  expect(search).toHaveFocus();
  fireEvent.change(search, { target: { value: "beat_12" } });
  expect(button("Clear search")).toBeVisible();
  expect(button("Back")).toBe(roster);
  expectOnlyClose("Close album");
  fireEvent.keyDown(search, { key: "Escape" });
  expect(roster).toHaveFocus();
  expect(initial.onClose).not.toHaveBeenCalled();
  expectOnlyClose("Close album");
  fireEvent.click(button("Close album"));
  expect(initial.onClose).toHaveBeenCalledOnce();
});

it("reveals the album on resolution using current props and one Strict Mode request", async () => {
  const pending = holdImport();
  const initial = props();
  const { rerender } = render(<PocketDialog {...initial} />, {
    reactStrictMode: true,
  });
  expect(screen.getByRole("status")).toHaveTextContent(
    "Opening the group portrait",
  );
  expect(button("Close")).toHaveFocus();
  const onPlay = vi.fn();
  rerender(
    <PocketDialog
      {...initial}
      notify
      figure="beat_12"
      guest="note_01"
      onPlay={onPlay}
    />,
  );
  expect(button("Back to desk")).toBeEnabled();
  await pending.reveal();
  expect(pending.load).toHaveBeenCalledOnce();
  expect(photo()).toHaveFocus();
  expect(photo()).toHaveAttribute("aria-valuenow", "80");
  expect(button("Headphone Note")).toHaveAttribute("aria-pressed", "true");
  fireEvent.click(button("Play with Headphone Note"));
  expect(onPlay).toHaveBeenCalledExactlyOnceWith("note_01");
  expect(initial.onPlay).not.toHaveBeenCalled();
  fireEvent.click(button("Back to desk"));
  expect(initial.onClose).toHaveBeenCalledOnce();
});

it("leaves the opener focused if an import resolves after closing", async () => {
  const pending = holdImport();
  render(<button type="button">Open</button>);
  button("Open").focus();
  const initial = props();
  const { unmount } = render(<PocketDialog {...initial} />);
  fireEvent.click(button("Close"));
  expect(initial.onClose).toHaveBeenCalledOnce();
  unmount();
  await pending.reveal();
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(button("Open")).toHaveFocus();
});

it("ignores a late error from the previous view without moving focus", async () => {
  let fail!: (error: Error) => void;
  const late = new Promise<never>((_, reject) => {
    fail = reject;
  });
  vi.spyOn(preload, "withLocalPreloadRetry").mockReturnValueOnce(late);
  const initial = props();
  const { rerender } = render(<PocketDialog {...initial} view="theatre" />);
  expect(screen.getByRole("status")).toHaveTextContent("Opening the music box");
  rerender(<PocketDialog {...initial} />);
  await screen.findByRole("slider", { name: "Group portrait" });
  button("Roster").focus();
  await act(async () => fail(new Error("The previous scene is unavailable")));
  expect(button("Roster")).toHaveFocus();
  expect(screen.queryByRole("button", { name: "Try again" })).toBeNull();
});

it("retries a failed import locally without removing the notification or replacing the dialog", async () => {
  const load = vi
    .spyOn(preload, "withLocalPreloadRetry")
    .mockRejectedValueOnce(new Error("Scene unavailable"));
  render(<PocketDialog {...props()} notify hasDesk={false} />, {
    reactStrictMode: true,
  });
  const dialog = screen.getByRole("dialog");
  const back = button("Back to tower");
  fireEvent.click(await screen.findByRole("button", { name: "Try again" }));
  await screen.findByRole("slider", { name: "Group portrait" });
  expect(load).toHaveBeenCalledTimes(2);
  expect(screen.getByRole("dialog")).toBe(dialog);
  expect(button("Back to tower")).toBe(back);
  expect(photo()).toHaveFocus();
});
