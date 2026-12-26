import { act, cleanup, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { defineGlobalProperty } from "@/test/global-properties";

import { FALLBACK_SEED_STATIONS } from "./catalog";
import { setWorldRadioPostcardHandlersForTest } from "./world-radio-postcard";
import { WorldRadioPostcardModal } from "./world-radio-postcard-modal";

const exportPostcardPngBlob = vi.fn(async () => new Blob(["png"]));

beforeEach(() => {
  exportPostcardPngBlob.mockClear();
  setWorldRadioPostcardHandlersForTest({
    exportPostcardPngBlob,
    postcardFilename: () => "postcard.png",
    renderWorldRadioPostcard: vi.fn(async () => {}),
  });
});

afterEach(() => {
  setWorldRadioPostcardHandlersForTest(null);
  cleanup();
  vi.clearAllMocks();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it.each(["Copy PNG", "Download PNG"])(
  "exports once per same-frame double click on %s",
  async (name) => {
    const write = vi.fn().mockResolvedValue(undefined);
    defineGlobalProperty(navigator, "clipboard", { value: { write } });
    vi.stubGlobal("ClipboardItem", class {});
    vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:postcard");
    const download = vi
      .spyOn(HTMLAnchorElement.prototype, "click")
      .mockImplementation(() => {});
    render(
      <WorldRadioPostcardModal
        station={FALLBACK_SEED_STATIONS[0]!}
        theme="nocturne-brass"
        exploredCountriesCount={1}
        onClose={vi.fn()}
      />,
    );
    const button = screen.getByRole("button", { name });
    act(() => {
      button.click();
      button.click();
    });
    expect(button).toBeDisabled();
    await waitFor(() => expect(button).toBeEnabled());
    expect(exportPostcardPngBlob).toHaveBeenCalledTimes(1);
    expect(download).toHaveBeenCalledTimes(name === "Download PNG" ? 1 : 0);
    expect(write).toHaveBeenCalledTimes(name === "Copy PNG" ? 1 : 0);
  },
);
