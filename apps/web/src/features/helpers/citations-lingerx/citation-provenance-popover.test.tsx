import { act, fireEvent, render, screen, within } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { AirgapProvider } from "@/features/airgap/airgap-context";
import { InterfaceContext } from "@/features/rooms/interface-mode/workspace-context";
import type { TeamHubMessage } from "@/features/teamhub/teamhub-types";

import { CitationProvenancePopover } from "./citation-provenance-popover";

type InterfaceContextValue = Parameters<
  typeof InterfaceContext.Provider
>[0]["value"];

function makeInterfaceValue(simple: boolean): InterfaceContextValue {
  return {
    ComposerTools: () => null,
    Invitation: () => null,
    busy: false,
    createRoom: () => undefined,
    direct: true,
    inChat: true,
    openActions: () => undefined,
    openSearch: () => undefined,
    openSettings: () => undefined,
    pending: 0,
    rooms: [],
    simple,
  } as unknown as InterfaceContextValue;
}

function makeMessage(overrides: Partial<TeamHubMessage> = {}): TeamHubMessage {
  return {
    attachments: [],
    author: {
      display_name: "Another Me",
      id: "actor_agent",
      kind: "agent",
      tenant_id: "tenant_1",
    },
    created_at: "2026-12-20T14:00:00Z",
    id: "msg_1",
    message_kind: "conversation",
    raw_message: [
      "Per @Q2 Upgrade Notes, follow [React 19 Guide](https://react.dev/blog/react-19) for deprecations.",
      "Build bundling notes are in [Vite Migration](https://vite.dev/guide/migration).",
      "Theme tokens follow https://tailwindcss.com/docs/upgrade-guide.",
    ].join("\n"),
    room_id: "room_1",
    segments: [
      {
        content: "@Q2 Upgrade Notes",
        document_id: "doc_q2",
        presentation: "inline",
        type: "document",
      },
    ],
    tenant_id: "tenant_1",
    ...overrides,
  };
}

function renderWithProviders(
  ui: ReactNode,
  options: { readonly simple?: boolean; readonly airgap?: boolean } = {},
) {
  return render(
    <AirgapProvider
      initialState={{ available: true, enabled: options.airgap ?? false }}
    >
      <InterfaceContext.Provider
        value={makeInterfaceValue(options.simple ?? false)}
      >
        {ui}
      </InterfaceContext.Provider>
    </AirgapProvider>,
  );
}

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("CitationProvenancePopover", () => {
  it("renders nothing when a message has no document or web citations", () => {
    const emptyMessage = makeMessage({
      raw_message: "Plain answer without links or referenced documents.",
      segments: [{ content: "Plain answer", type: "text" }],
    });
    const { container } = renderWithProviders(
      <CitationProvenancePopover message={emptyMessage} />,
    );
    expect(container.firstChild).toBeNull();
  });

  it("renders a single quiet pill in Simple mode and expands with single primary actions", () => {
    renderWithProviders(<CitationProvenancePopover message={makeMessage()} />, {
      simple: true,
    });

    const togglePill = screen.getByTestId("citations-toggle-pill");
    expect(togglePill).toHaveAttribute("aria-expanded", "false");
    expect(togglePill).toHaveAttribute("data-voice-risk", "never");
    expect(togglePill).toHaveTextContent("4 sources");
    expect(togglePill).toHaveTextContent("Q2 Upgrade Notes");

    // Simple mode hides inline quick chips and overflow badge when collapsed.
    expect(screen.queryByTestId("citations-overflow-pill")).toBeNull();
    expect(document.querySelectorAll("[data-citation-chip-id]")).toHaveLength(
      0,
    );

    fireEvent.click(togglePill);
    expect(togglePill).toHaveAttribute("aria-expanded", "true");
    const panel = screen.getByTestId("citations-provenance-panel");
    expect(panel).toHaveAttribute("role", "region");
    expect(togglePill).toHaveAttribute("aria-controls", panel.id);

    // Simple mode omits secondary Copy link buttons when online.
    expect(
      within(panel).queryByRole("button", { name: "Copy link" }),
    ).toBeNull();
    expect(
      within(panel).getAllByRole("button", { name: "Open link" }),
    ).toHaveLength(3);
    // Zero remote favicon <img> elements.
    expect(panel.querySelectorAll("img")).toHaveLength(0);
  });

  it("renders quick chips, overflow badge, monospace path, and copy link in Expert mode", () => {
    const onOpenMessageFile = vi.fn();
    const onOpenUrl = vi.fn();
    renderWithProviders(
      <CitationProvenancePopover
        message={makeMessage()}
        onOpenMessageFile={onOpenMessageFile}
        onOpenUrl={onOpenUrl}
      />,
      { simple: false },
    );

    // Collapsed Expert mode: 2 inline chips + "+2" overflow badge.
    const chips = document.querySelectorAll("[data-citation-chip-id]");
    expect(chips).toHaveLength(2);
    expect(chips[0]).toHaveAttribute("data-voice-risk", "never");
    expect(chips[1]).not.toHaveAttribute("data-voice-risk");
    expect(screen.getByTestId("citations-overflow-pill")).toHaveTextContent(
      "+2",
    );

    // Click document chip -> onOpenMessageFile
    fireEvent.click(chips[0]!);
    expect(onOpenMessageFile).toHaveBeenCalledWith({
      content: "Q2 Upgrade Notes",
      document_id: "doc_q2",
      type: "document",
    });

    // Click web chip -> onOpenUrl
    fireEvent.click(chips[1]!);
    expect(onOpenUrl).toHaveBeenCalledWith("https://react.dev/blog/react-19");

    // Expand via overflow badge
    fireEvent.click(screen.getByTestId("citations-overflow-pill"));
    const panel = screen.getByTestId("citations-provenance-panel");
    expect(within(panel).getByText("react.dev/blog/react-19")).toBeTruthy();
    expect(
      within(panel).getAllByRole("button", { name: "Copy link" }),
    ).toHaveLength(3);
  });

  it("closes on Escape and returns focus to the toggle pill", () => {
    renderWithProviders(<CitationProvenancePopover message={makeMessage()} />, {
      simple: false,
    });

    const togglePill = screen.getByTestId("citations-toggle-pill");
    fireEvent.click(togglePill);
    const closeBtn = screen.getByTestId("citations-close-button");
    expect(closeBtn).toHaveAttribute("data-voice-close", "");
    expect(closeBtn).toHaveAttribute("data-voice-risk", "never");

    closeBtn.focus();
    fireEvent.keyDown(closeBtn, { key: "Escape" });

    expect(screen.queryByTestId("citations-provenance-panel")).toBeNull();
    expect(togglePill).toHaveAttribute("aria-expanded", "false");
    expect(document.activeElement).toBe(togglePill);
  });

  it("hard-blocks external link opening in Flight Mode, shows offline banner, and keeps Copy link working", async () => {
    const onOpenUrl = vi.fn();
    const windowOpenSpy = vi
      .spyOn(window, "open")
      .mockImplementation(() => null);
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText },
    });

    renderWithProviders(
      <CitationProvenancePopover
        message={makeMessage()}
        onOpenUrl={onOpenUrl}
      />,
      { airgap: true, simple: false },
    );

    // Click the inline web chip while in Flight Mode -> must NOT open external URL;
    // instead expands the provenance card highlighting that web item.
    const chips = document.querySelectorAll("[data-citation-chip-id]");
    expect(chips[1]).toHaveAttribute("data-voice-risk", "never");
    fireEvent.click(chips[1]!);

    expect(onOpenUrl).not.toHaveBeenCalled();
    expect(windowOpenSpy).not.toHaveBeenCalled();

    const panel = screen.getByTestId("citations-provenance-panel");
    expect(
      screen.getByTestId("citations-flight-mode-banner"),
    ).toHaveTextContent("Flight Mode is on.");
    expect(
      within(panel).queryByRole("button", { name: "Open link" }),
    ).toBeNull();

    const activeRow = panel.querySelector('[data-active="true"]');
    expect(activeRow?.getAttribute("data-citation-id")).toBe(
      "web:https://react.dev/blog/react-19",
    );

    // Copy link still works in Flight Mode.
    const copyButtons = within(panel).getAllByRole("button", {
      name: "Copy link",
    });
    await act(async () => {
      fireEvent.click(copyButtons[0]!);
    });
    expect(writeText).toHaveBeenCalledWith("https://react.dev/blog/react-19");
    expect(within(panel).getByRole("button", { name: "Copied" })).toBeTruthy();
  });

  it("resets Copied feedback after 1500 ms and cleans up timers on unmount or message change", async () => {
    vi.useFakeTimers();
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText },
    });

    const { rerender, unmount } = renderWithProviders(
      <CitationProvenancePopover message={makeMessage()} />,
      { simple: false },
    );

    fireEvent.click(screen.getByTestId("citations-toggle-pill"));
    const panel = screen.getByTestId("citations-provenance-panel");
    const copyBtn = within(panel).getAllByRole("button", {
      name: "Copy link",
    })[0]!;

    await act(async () => {
      fireEvent.click(copyBtn);
    });
    expect(within(panel).getByRole("button", { name: "Copied" })).toBeTruthy();

    act(() => {
      vi.advanceTimersByTime(1500);
    });
    expect(within(panel).queryByRole("button", { name: "Copied" })).toBeNull();

    // Trigger copy again then switch message -> copied state clears immediately.
    await act(async () => {
      fireEvent.click(
        within(panel).getAllByRole("button", { name: "Copy link" })[0]!,
      );
    });
    expect(within(panel).getByRole("button", { name: "Copied" })).toBeTruthy();

    rerender(
      <AirgapProvider initialState={{ available: true, enabled: false }}>
        <InterfaceContext.Provider value={makeInterfaceValue(false)}>
          <CitationProvenancePopover message={makeMessage({ id: "msg_2" })} />
        </InterfaceContext.Provider>
      </AirgapProvider>,
    );
    expect(
      within(screen.getByTestId("citations-provenance-panel")).queryByRole(
        "button",
        { name: "Copied" },
      ),
    ).toBeNull();

    // Unmount with an active timer should not throw.
    await act(async () => {
      fireEvent.click(
        within(screen.getByTestId("citations-provenance-panel")).getAllByRole(
          "button",
          { name: "Copy link" },
        )[0]!,
      );
    });
    unmount();
    expect(() => {
      vi.advanceTimersByTime(2000);
    }).not.toThrow();
  });
});
