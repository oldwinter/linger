import { fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { CoreModulesProvider } from "@/features/core-modules/core-modules-context";
import { MessageComposer } from "../chat/message-composer";
import { modeKey, readDiscovery, silence } from "./discovery";
import { ComposerTools, ModeCommands } from "./mode-controls";
import { useInterfacePreferences } from "./use-interface-preferences";
import { InterfaceContext } from "./workspace-context";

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
      <MessageComposer
        attachmentEnabled
        toolbarAddon={<span />}
        onSend={send}
      />
      <output>{preferences.request?.tool}</output>
    </InterfaceContext>
  );
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.clearAllMocks();
  localStorage.clear();
});

describe("Conversation workspace", () => {
  it("opens an allowed Everyday tool without changing the active layout mode", () => {
    render(<Workspace query="Task" />);
    fireEvent.click(screen.getByRole("button", { name: "Tasks" }));
    expect(close).toHaveBeenCalledOnce();
    expect(screen.getByText("agentTasks")).toBeVisible();
    expect(screen.queryByRole("button", { name: "Terminals" })).toBeNull();
    expect(readDiscovery(account)).toMatchObject({
      mode: "simple",
    });
  });

  it("exposes Terminals in Engineering Mode ModeCommands and ComposerTools", () => {
    localStorage.setItem(modeKey(account), JSON.stringify(silence("expert")));
    render(<Workspace query="TERMI" />);
    fireEvent.click(screen.getByRole("button", { name: "Terminals" }));
    expect(close).toHaveBeenCalledOnce();
    expect(screen.getByText("terminals")).toBeVisible();
  });

  it("keeps the editor draft and its attachment intact through symmetric Everyday <-> Engineering hot-switching", () => {
    render(<Workspace />);
    const editor = screen.getByLabelText("Message Room");
    const file = new File(["draft"], "meeting-notes.txt", {
      type: "text/plain",
    });
    fireEvent.change(editor, { target: { value: "Summarize these notes" } });
    fireEvent.change(screen.getByLabelText("Choose message attachments"), {
      target: { files: [file] },
    });
    for (const name of [
      "Switch to Engineering Mode",
      "Switch to Everyday Mode",
      "Switch to Engineering Mode",
      "Switch to Everyday Mode",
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

  it("keeps Everyday tools reachable from the attachment menu while hiding Terminals", () => {
    render(<Workspace />);
    fireEvent.click(
      screen.getByRole("button", { name: "Add a file or use a tool" }),
    );
    for (const name of [
      "Attach file",
      "Automations",
      "Tasks",
      "Create a group chat",
    ]) {
      expect(screen.getByRole("menuitem", { name })).toBeVisible();
    }
    expect(screen.queryByRole("menuitem", { name: "Terminals" })).toBeNull();
    fireEvent.click(
      screen.getByRole("menuitem", { name: "Create a group chat" }),
    );
    expect(createRoom).toHaveBeenCalledOnce();
  });

  it("hides Terminals and Automations in Everyday Mode ComposerTools and ModeCommands when their Core Modules are disabled (#1205)", () => {
    render(
      <CoreModulesProvider
        accountId={account}
        initialOverride={{
          disabledIds: ["terminal-workspace", "routines-proactive"],
        }}
      >
        <Workspace />
      </CoreModulesProvider>,
    );

    expect(screen.queryByRole("button", { name: "Terminals" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Automations" })).toBeNull();
    expect(screen.getByRole("button", { name: "Tasks" })).toBeVisible();

    fireEvent.click(
      screen.getByRole("button", { name: "Add a file or use a tool" }),
    );
    expect(screen.queryByRole("menuitem", { name: "Terminals" })).toBeNull();
    expect(screen.queryByRole("menuitem", { name: "Automations" })).toBeNull();
    expect(screen.getByRole("menuitem", { name: "Tasks" })).toBeVisible();
    expect(screen.getByRole("menuitem", { name: "Attach file" })).toBeVisible();
  });
});
