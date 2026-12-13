import { act, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { MessageComposer } from "../chat/message-composer";
import { activeDay, localDay, modeKey, readDiscovery } from "./discovery";
import { InterfaceContext } from "./workspace-context";
import { useInterfacePreferences } from "./use-interface-preferences";
import {
  Invitation,
  ModeCommands,
  PreviewBar,
  ComposerTools,
} from "./mode-controls";

const account = "mode-test";
const close = vi.fn();
const createRoom = vi.fn();
const send = vi.fn();

function Workspace({
  busy = false,
  query = "",
}: {
  busy?: boolean;
  query?: string;
}) {
  const preferences = useInterfacePreferences(account);
  return (
    <InterfaceContext
      value={{
        ...preferences,
        ComposerTools,
        Invitation,
        rooms: [],
        pending: 0,
        openSearch: close,
        openActions: close,
        openSettings: close,
        createRoom,
        direct: true,
        inChat: true,
        busy,
      }}
    >
      <ModeCommands close={close} query={query} />
      <Invitation busy={false} />
      <MessageComposer
        attachmentEnabled
        toolbarAddon={<span />}
        onSend={send}
      />
      <PreviewBar />
      <output>{preferences.request?.tool}</output>
    </InterfaceContext>
  );
}

function seedInvitation() {
  const today = localDay();
  const first = activeDay(readDiscovery(account), today - 1, "routines");
  const second = activeDay(first, today, "routines");
  localStorage.setItem(
    modeKey(account),
    JSON.stringify(activeDay(second, today, "terminals")),
  );
  vi.useFakeTimers();
  vi.spyOn(document, "hasFocus").mockReturnValue(true);
}

function idle() {
  act(() => {
    vi.advanceTimersByTime(2600);
  });
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.clearAllMocks();
  vi.useRealTimers();
  localStorage.clear();
});

describe("Conversation workspace", () => {
  it("opens a tool without counting an action or changing the default", () => {
    render(<Workspace query="TERMI" />);
    fireEvent.click(screen.getByRole("button", { name: "Terminals" }));
    expect(close).toHaveBeenCalledOnce();
    expect(screen.getByText("terminals")).toBeVisible();
    expect(screen.queryByRole("button", { name: "Routines" })).toBeNull();
    expect(readDiscovery(account)).toMatchObject({
      mode: "simple",
      actions: {},
    });
  });

  it("keeps the editor and its attachment through preview, return and manual switching", () => {
    seedInvitation();
    render(<Workspace />);
    idle();
    const editor = screen.getByLabelText("Message Room");
    const file = new File(["draft"], "meeting-notes.txt", {
      type: "text/plain",
    });
    fireEvent.change(editor, { target: { value: "Summarize these notes" } });
    fireEvent.change(screen.getByLabelText("Choose message attachments"), {
      target: { files: [file] },
    });
    for (const name of [
      "Preview Expert mode",
      "Back to Simple",
      "Expert mode",
      "Simple mode",
    ]) {
      fireEvent.click(screen.getByRole("button", { name }));
      expect(screen.getByLabelText("Message Room")).toBe(editor);
      expect(editor).toHaveValue("Summarize these notes");
      expect(screen.getByText("meeting-notes.txt")).toBeVisible();
    }
    fireEvent.click(screen.getByRole("button", { name: "Send message" }));
    expect(send).toHaveBeenCalledWith(
      expect.objectContaining({ body: "Summarize these notes", files: [file] }),
    );
  });

  it("defers the single invitation until idle and respects dismissal after restart", () => {
    seedInvitation();
    const view = render(<Workspace busy />);
    idle();
    expect(readDiscovery(account).quiet).toBe(false);
    const pending = document.createElement("span");
    pending.setAttribute("data-approval-pending", "");
    document.body.appendChild(pending);
    try {
      view.rerender(<Workspace />);
      idle();
      expect(readDiscovery(account).quiet).toBe(false);
    } finally {
      pending.remove();
    }
    fireEvent.keyDown(window, { key: "a" });
    act(() => {
      vi.advanceTimersByTime(2000);
    });
    expect(readDiscovery(account).quiet).toBe(false);
    idle();
    expect(
      screen.getByText("Keep terminals and devices beside your chat?"),
    ).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "Close" }));
    view.unmount();
    render(<Workspace />);
    idle();
    expect(screen.queryByText("Preview Expert mode")).toBeNull();
    expect(readDiscovery(account)).toMatchObject({
      mode: "simple",
      quiet: true,
    });
  });

  it("keeps group creation and on-demand tools reachable from the attachment menu", () => {
    render(<Workspace />);
    fireEvent.click(
      screen.getByRole("button", { name: "Add a file or use a tool" }),
    );
    for (const name of [
      "Attach file",
      "Routines",
      "Tasks",
      "Terminals",
      "Create a group chat",
    ]) {
      expect(screen.getByRole("menuitem", { name })).toBeVisible();
    }
    fireEvent.click(
      screen.getByRole("menuitem", { name: "Create a group chat" }),
    );
    expect(createRoom).toHaveBeenCalledOnce();
  });
});
