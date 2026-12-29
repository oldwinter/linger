import { cleanup, render, screen } from "@testing-library/react";
import { StrictMode } from "react";
import { afterEach, describe, expect, it } from "vitest";

import { SettingsGroup, SettingsRow, SettingsRowText } from "./settings-group";

describe("SettingsRowText", () => {
  afterEach(() => {
    cleanup();
  });

  it("applies min-w-0 and anywhere wrapping to unbreakable descriptions in StrictMode", () => {
    const longWorkspaceId =
      "ws_prod_unbreakable_identifier_0123456789abcdefghijklmnopqrstuvwxyz";
    render(
      <StrictMode>
        <SettingsGroup label="Connectors">
          <SettingsRow>
            <SettingsRowText
              description={`Slack · ${longWorkspaceId} · Relay route: route-1`}
              title="Enterprise Workspace"
            />
            <div className="flex shrink-0 items-center gap-1.5">
              <button type="button">Disabled</button>
              <button type="button">Remove</button>
            </div>
          </SettingsRow>
        </SettingsGroup>
      </StrictMode>,
    );

    const descriptionEl = screen.getByText(
      `Slack · ${longWorkspaceId} · Relay route: route-1`,
    );
    expect(descriptionEl.className).toContain("min-w-0");
    expect(descriptionEl.className).toContain("[overflow-wrap:anywhere]");
    expect(descriptionEl.parentElement?.className).toContain("min-w-0");
    expect(descriptionEl.parentElement?.className).toContain(
      "[overflow-wrap:anywhere]",
    );
  });
});
