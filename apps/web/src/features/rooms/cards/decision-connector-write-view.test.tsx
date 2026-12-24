import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
} from "@testing-library/react";
import { useState } from "react";
import { afterEach, describe, expect, it } from "vitest";

import { resetThemeForTest, setThemePreference } from "@/app/theme";

import {
  ConnectorWriteDecisionView,
  EmailDecisionView,
} from "./decision-connector-write-view";

afterEach(() => {
  cleanup();
  delete document.documentElement.dataset.theme;
  document.documentElement.style.colorScheme = "";
  resetThemeForTest();
});

describe("decision-connector-write-view HTML email preview theming", () => {
  it("renders the HTML email iframe with Town Light styles by default and switches to Town Dark when dark theme is active", () => {
    document.documentElement.dataset.theme = "light";
    render(
      <ConnectorWriteDecisionView
        view={{
          account: "alex@example.com",
          app: "gmail",
          can_remember: false,
          input: "{}",
          kind: "message",
          message: {
            body: "<p>Quarterly summary <a href='https://example.com'>link</a></p>",
            format: "html",
            subject: "Q4 update",
            to: ["team@example.com"],
          },
          title: "Send email",
          tool: "gmail.send",
        }}
      />,
    );

    const iframe = screen.getByTitle("Message body");
    expect(iframe).toHaveClass("bg-app-surface");
    expect(iframe).not.toHaveClass("bg-white");
    const lightSrcDoc = iframe.getAttribute("srcdoc") ?? "";
    expect(lightSrcDoc).toContain("color-scheme:light");
    expect(lightSrcDoc).toContain("background:#fff");
    expect(lightSrcDoc).toContain("color:#202020");

    act(() => {
      setThemePreference("dark");
    });

    const darkSrcDoc = iframe.getAttribute("srcdoc") ?? "";
    expect(darkSrcDoc).toContain("color-scheme:dark");
    expect(darkSrcDoc).toContain("background:#121316");
    expect(darkSrcDoc).toContain("color:#f5f5f7");
  });

  it("honors documentElement data-theme='dark' immediately when expanding an EmailDecisionView", () => {
    document.documentElement.dataset.theme = "dark";
    function EmailPreview() {
      const [open, setOpen] = useState(false);
      return (
        <EmailDecisionView
          appKey="gmail"
          open={open}
          onOpenChange={setOpen}
          account="alex@example.com"
          message={{
            body: "<p>Dark mode email preview</p>",
            format: "html",
            subject: "Launch checklist",
            to: ["ops@example.com"],
          }}
        />
      );
    }
    render(<EmailPreview />);

    fireEvent.click(screen.getByRole("button", { name: "Launch checklist" }));
    const iframe = screen.getByTitle("Message body");
    const srcDoc = iframe.getAttribute("srcdoc") ?? "";
    expect(srcDoc).toContain("color-scheme:dark");
    expect(srcDoc).toContain("background:#121316");
    expect(srcDoc).toContain("color:#f5f5f7");
  });
});
