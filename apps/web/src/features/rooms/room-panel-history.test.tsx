import { fireEvent, render, screen } from "@testing-library/react";
import {
  MemoryRouter,
  Route,
  Routes,
  useNavigate,
  useParams,
  useSearchParams,
} from "react-router";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { RoomPanelHistory } from "./room-panel-history";
import {
  openPanelTab,
  readPanelTabState,
} from "./task-sidebar/panel-tab-store";
import { useRoomPanelSidebar } from "./use-room-panel-sidebar";

const scope = { accountId: "a", tenantId: "t", roomId: "one" };

function Room() {
  const { roomId } = useParams();
  return <RoomPanel key={roomId} roomId={roomId!} />;
}

function RoomPanel({ roomId }: { roomId: string }) {
  const [searchParams, setSearchParams] = useSearchParams();
  const panel = useRoomPanelSidebar({
    profileOpen: false,
    scope: { ...scope, roomId },
    searchParams,
    setSearchParams,
  });
  return (
    <>
      <button
        onClick={() => panel.openPanelTab({ kind: "file", documentId: "b" })}
      >
        Open document
      </button>
      <button onClick={panel.closePanel}>Close</button>
      <output>{panel.panelVisible ? "visible" : "collapsed"}</output>
    </>
  );
}

function WindowRoutes() {
  const navigate = useNavigate();
  return (
    <RoomPanelHistory>
      <button onClick={() => void navigate("/settings/system?tab=network")}>
        Activity
      </button>
      <button onClick={() => void navigate("/settings/tools")}>Tools</button>
      <button onClick={() => void navigate("/room/two")}>Other room</button>
      <button onClick={() => void navigate("/room/one")}>New visit</button>
      <button onClick={() => void navigate(-1)}>Back</button>
      <Routes>
        <Route path="/room/:roomId" element={<Room />} />
        <Route path="/settings/*" element={null} />
      </Routes>
    </RoomPanelHistory>
  );
}

function openWindow() {
  return render(
    <MemoryRouter initialEntries={["/room/one"]}>
      <WindowRoutes />
    </MemoryRouter>,
  );
}

function click(name: string) {
  fireEvent.click(screen.getByRole("button", { name }));
}

beforeEach(() => {
  vi.stubGlobal("innerWidth", 1573);
});
afterEach(() => {
  vi.unstubAllGlobals();
  localStorage.clear();
});

it("restores the document panel on direct and nested Back until explicitly closed", () => {
  openPanelTab(scope, { kind: "file", documentId: "a", title: "First" });
  openWindow();
  click("Open document");
  const original = readPanelTabState(scope);
  expect(original.activeTabId).toBe("file:b");
  click("Activity");
  click("Back");
  expect(screen.getByRole("status")).toHaveTextContent("visible");
  click("Activity");
  click("Tools");
  click("Back");
  click("Back");
  expect(screen.getByRole("status")).toHaveTextContent("visible");
  expect(readPanelTabState(scope)).toEqual(original);
  click("Close");
  click("Activity");
  click("Back");
  expect(screen.getByRole("status")).toHaveTextContent("collapsed");
});

it("leaves a collapsed panel alone and never overlays chat on a narrow return", () => {
  openWindow();
  click("Activity");
  click("Back");
  expect(screen.getByRole("status")).toHaveTextContent("collapsed");
  click("Open document");
  click("Activity");
  vi.stubGlobal("innerWidth", 1030);
  click("Back");
  expect(screen.getByRole("status")).toHaveTextContent("collapsed");
});

it("isolates history entries, rooms and windows even with the same saved tabs", () => {
  const first = openWindow();
  click("Open document");
  click("Other room");
  expect(screen.getByRole("status")).toHaveTextContent("collapsed");
  click("New visit");
  expect(screen.getByRole("status")).toHaveTextContent("collapsed");
  click("Back");
  click("Back");
  expect(screen.getByRole("status")).toHaveTextContent("visible");
  first.unmount();
  openWindow();
  expect(screen.getByRole("status")).toHaveTextContent("collapsed");
});

it("does not reopen a different tool when the document is no longer active", () => {
  openWindow();
  click("Open document");
  click("Activity");
  openPanelTab(scope, { kind: "terminals", title: "Terminals" });
  click("Back");
  expect(screen.getByRole("status")).toHaveTextContent("collapsed");
});
