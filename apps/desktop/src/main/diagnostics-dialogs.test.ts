import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  showMessageBox: vi.fn(async () => ({ response: 0 })),
  writeText: vi.fn(),
}));

vi.mock("electron", () => ({
  dialog: { showMessageBox: mocks.showMessageBox },
  clipboard: { writeText: mocks.writeText },
}));

import { translator } from "../i18n/language.js";
import { diagnosticsDialogs } from "./diagnostics-dialogs.js";

beforeEach(() => {
  mocks.showMessageBox.mockClear();
  mocks.writeText.mockClear();
});

describe("diagnosticsDialogs", () => {
  it("passes live parent window and falls back to windowless dialog when parent is destroyed", async () => {
    let destroyed = false;
    const parent = { isDestroyed: () => destroyed };
    const prompts = diagnosticsDialogs(() => parent as never, translator("en"));

    await prompts.busy();
    expect(mocks.showMessageBox).toHaveBeenCalledWith(
      parent,
      expect.objectContaining({ type: "info" }),
    );

    mocks.showMessageBox.mockClear();
    destroyed = true;
    await prompts.sent({
      phase: "sent",
      host: "diagnostics.example.com",
      reportId: "LD-TEST1234",
    });
    expect(mocks.showMessageBox).toHaveBeenCalledWith(
      expect.objectContaining({ type: "info" }),
    );
    expect(mocks.writeText).toHaveBeenCalledWith("LD-TEST1234");
  });
});
