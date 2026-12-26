import { render, screen } from "@testing-library/react";
import { MemoryRouter, Route, Routes } from "react-router";
import { afterEach, describe, expect, it } from "vitest";

import { resetLanguageForTest, setLanguage } from "@/i18n/language";

import { InterfaceContext } from "./interface-mode/workspace-context";
import { RoomEmptyPage } from "./room-empty-page";

afterEach(() => {
  resetLanguageForTest();
});

describe("RoomEmptyPage", () => {
  it("uses humanized Everyday copy without raw Room/Agent jargon in Everyday Mode (S1-17)", async () => {
    await setLanguage("zh-CN");
    const view = render(
      <MemoryRouter initialEntries={["/t/tenant-1/rooms"]}>
        <InterfaceContext
          value={
            { simple: true } as Parameters<
              typeof InterfaceContext.Provider
            >[0]["value"]
          }
        >
          <Routes>
            <Route element={<RoomEmptyPage />} path="/t/:tenantId/rooms" />
          </Routes>
        </InterfaceContext>
      </MemoryRouter>,
    );

    expect(
      screen.getByRole("heading", {
        name: "\u5f00\u59cb\u7b2c\u4e00\u6bb5\u5bf9\u8bdd",
      }),
    ).toBeVisible();
    expect(
      screen.getByRole("button", { name: "\u65b0\u5efa\u5bf9\u8bdd" }),
    ).toBeVisible();
    expect(view.container.textContent).not.toMatch(/\bRoom\b|\bAgent\b/);

    view.rerender(
      <MemoryRouter initialEntries={["/t/tenant-1/rooms"]}>
        <InterfaceContext
          value={
            { simple: false } as Parameters<
              typeof InterfaceContext.Provider
            >[0]["value"]
          }
        >
          <Routes>
            <Route element={<RoomEmptyPage />} path="/t/:tenantId/rooms" />
          </Routes>
        </InterfaceContext>
      </MemoryRouter>,
    );

    expect(screen.getByRole("heading", { name: /\bRoom\b/ })).toBeVisible();
  });
});
