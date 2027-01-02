import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";

import { SettingRow, SettingsPage, SETTINGS_PAGE_WIDTHS } from "./settings-ui";

afterEach(cleanup);

describe("SettingsPage two-tier width & embedded mode", () => {
  it("defaults to 832px wide width for untouched pages and supports opt-in 680px reading width via width='reading'", () => {
    expect(SETTINGS_PAGE_WIDTHS).toEqual({ reading: 680, wide: 832 });
    const { rerender } = render(
      <SettingsPage title="Channels">Body</SettingsPage>,
    );
    const main = screen.getByRole("main");
    expect(main).toHaveAttribute("data-settings-width", "wide");
    expect(main).toHaveClass("settings-page-wide");

    rerender(
      <SettingsPage title="General" width="reading">
        Body
      </SettingsPage>,
    );
    expect(screen.getByRole("main")).toHaveAttribute(
      "data-settings-width",
      "reading",
    );
    expect(screen.getByRole("main")).toHaveClass("settings-page-reading");
  });

  it("renders a div without duplicating main or h1 when embedded inside a hub", () => {
    render(
      <SettingsPage embedded title="MCP" width="wide">
        <p>MCP body</p>
      </SettingsPage>,
    );
    expect(screen.queryByRole("main")).toBeNull();
    expect(screen.queryByRole("heading", { level: 1 })).toBeNull();
    expect(screen.getByText("MCP body")).toBeVisible();
  });
});

describe("SettingRow mobile HIG layout", () => {
  it("keeps compact controls inline on narrow mobile viewports without asymmetric selector justification", () => {
    const { container } = render(
      <SettingRow
        description="Keep all chats and files on this device."
        label="Local-only lock"
        selector={<input aria-label="Select item" type="checkbox" />}
      >
        <input
          aria-label="Toggle local-only lock"
          role="switch"
          type="checkbox"
        />
      </SettingRow>,
    );

    const layout = container.querySelector<HTMLElement>(
      '[data-setting-row-layout="auto"]',
    );
    expect(layout).not.toBeNull();
    expect(layout).toHaveClass(
      "flex-wrap",
      "items-center",
      "justify-between",
      "sm:flex-nowrap",
    );
    expect(layout).not.toHaveClass("flex-col");
    const switchEl = screen.getByRole("switch", {
      name: "Toggle local-only lock",
    });
    expect(switchEl.parentElement).not.toHaveClass("max-sm:justify-end");
  });

  it("supports explicit stacked layout when requested for wide controls", () => {
    const { container } = render(
      <SettingRow controlLayout="stacked" label="Account">
        <button type="button">Copy</button>
        <button type="button">Change account</button>
      </SettingRow>,
    );

    const layout = container.querySelector<HTMLElement>(
      '[data-setting-row-layout="stacked"]',
    );
    expect(layout).not.toBeNull();
    expect(layout).toHaveClass(
      "flex-col",
      "sm:flex-row",
      "sm:items-center",
      "sm:justify-between",
    );
  });
});
