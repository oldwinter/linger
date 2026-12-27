import { fireEvent, render, screen } from "@testing-library/react";
import { StrictMode, useContext, useRef } from "react";
import {
  MemoryRouter,
  Route,
  Routes,
  useNavigate,
  useParams,
  useSearchParams,
} from "react-router";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import {
  RoomPanelHistory,
  RoomPanelHistoryContext,
} from "./room-panel-history";
import {
  openPanelTab,
  readPanelTabState,
} from "./task-sidebar/panel-tab-store";
import {
  useDetailPanelFocusReturn,
  useRoomPanelSidebar,
} from "./use-room-panel-sidebar";

const scope = { accountId: "a", tenantId: "t", roomId: "one" };

interface Visit {
  accountId?: string;
  tenantId?: string;
  layout?: "simple" | "preview" | "expert";
}

function Room(props: Visit) {
  const { roomId } = useParams();
  return <RoomPanel key={roomId} roomId={roomId!} {...props} />;
}

function RoomPanel({ layout, ...identity }: Visit & { roomId: string }) {
  const [searchParams, setSearchParams] = useSearchParams();
  const profileOpen = searchParams.has("profile");
  const roomSurfaceRef = useRef<HTMLElement>(null);
  const panel = useRoomPanelSidebar({
    layout,
    profileOpen,
    scope: { ...scope, ...identity },
    searchParams,
    setSearchParams,
  });
  const open = useDetailPanelFocusReturn({
    detailOpen: profileOpen || panel.panelVisible,
    openPanelTab: panel.openPanelTab,
    preventScroll: false,
    roomSurfaceRef,
  });
  return (
    <>
      <main ref={roomSurfaceRef} tabIndex={-1}>
        <button onClick={() => open({ kind: "file", documentId: "b" })}>
          Open document
        </button>
        <button onClick={() => open({ kind: "routines" })}>Open tool</button>
        <button onClick={() => setSearchParams({ profile: "member" })}>
          Profile
        </button>
      </main>
      <button onClick={panel.closePanel}>Close</button>
      <output data-explicit={panel.hasExplicitPanelIntent("a:t:one")}>
        {profileOpen ? "profile" : panel.panelVisible ? "visible" : "collapsed"}
      </output>
    </>
  );
}

function WindowRoutes(props: Visit) {
  const navigate = useNavigate();
  return (
    <RoomPanelHistory>
      <WindowControls
        navigate={navigate}
        tenantId={props.tenantId ?? scope.tenantId}
      />
      <Routes>
        <Route path="/room/:roomId" element={<Room {...props} />} />
        <Route path="/settings/*" element={null} />
        <Route path="/radio" element={null} />
      </Routes>
    </RoomPanelHistory>
  );
}

function WindowControls({
  navigate,
  tenantId,
}: {
  navigate: ReturnType<typeof useNavigate>;
  tenantId: string;
}) {
  const history = useContext(RoomPanelHistoryContext);
  return (
    <>
      <button onClick={() => void navigate("/settings/system?tab=network")}>
        Activity
      </button>
      <button onClick={() => void navigate("/settings/tools")}>Tools</button>
      <button onClick={() => void navigate("/radio")}>World Radio</button>
      <button
        onClick={() => {
          history?.armWorkspaceReturn(tenantId);
          void navigate("/room/one");
        }}
      >
        Return to room one
      </button>
      <button
        onClick={() => {
          history?.armWorkspaceReturn(tenantId);
          void navigate("/room/one?profile=member");
        }}
      >
        Return to room one profile
      </button>
      <button
        onClick={() => {
          history?.armWorkspaceReturn(tenantId);
          void navigate("/room/two");
        }}
      >
        Return to room two
      </button>
      <button onClick={() => void navigate("/room/two")}>Other room</button>
      <button onClick={() => void navigate("/room/one")}>New visit</button>
      <button onClick={() => void navigate(-1)}>Back</button>
      <button onClick={() => void navigate(1)}>Forward</button>
    </>
  );
}

function windowRoutes(props: Visit = {}) {
  return (
    <MemoryRouter initialEntries={["/room/one"]}>
      <WindowRoutes {...props} />
    </MemoryRouter>
  );
}

function openWindow() {
  return render(windowRoutes());
}

function click(name: string) {
  fireEvent.click(screen.getByRole("button", { name }));
}

beforeEach(() => {
  vi.stubGlobal("innerWidth", 1573);
  vi.stubGlobal("matchMedia", (query: string) => ({
    matches: query === "(max-width: 70rem)" && window.innerWidth <= 1120,
  }));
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

it("returns focus to the Room after navigation and to a manual opener that remains mounted", () => {
  openWindow();
  const opener = screen.getByRole("button", { name: "Open document" });
  opener.focus();
  click("Open document");
  click("Close");
  expect(opener).toHaveFocus();
  click("Open document");
  click("Activity");
  screen.getByRole("button", { name: "Back" }).focus();
  click("Back");
  click("Close");
  expect(screen.getByRole("main")).toHaveFocus();
});

it("restores the document entry across a profile POP without reopening a later close", () => {
  openWindow();
  click("Open document");
  click("Profile");
  click("Activity");
  click("Back");
  expect(screen.getByRole("status")).toHaveTextContent("profile");
  click("Back");
  expect(screen.getByRole("status")).toHaveTextContent("visible");
  expect(screen.getByRole("status")).toHaveAttribute("data-explicit", "true");
  click("Forward");
  expect(screen.getByRole("status")).toHaveTextContent("profile");
  click("Back");
  expect(screen.getByRole("status")).toHaveTextContent("visible");
  click("Close");
  click("Forward");
  click("Back");
  expect(screen.getByRole("status")).toHaveTextContent("collapsed");
  expect(screen.getByRole("status")).toHaveAttribute("data-explicit", "true");
});

it("does not treat a tool-only visit as a document if another window selects a file", () => {
  openWindow();
  click("Open document");
  click("Open tool");
  click("Activity");
  openPanelTab(scope, { kind: "file", documentId: "b", title: "Second" });
  click("Back");
  expect(screen.getByRole("status")).toHaveTextContent("collapsed");
});

it("gives an explicit Thread route priority over a previously active document", () => {
  render(
    <MemoryRouter initialEntries={["/room/one?thread=message"]}>
      <WindowRoutes />
    </MemoryRouter>,
  );
  click("Open document");
  expect(readPanelTabState(scope).activeTabId).toBe("file:b");
  click("Activity");
  click("Back");
  expect(readPanelTabState(scope).activeTabId).toBe("thread:message");
});

it.each([1119, 1120, 1121])(
  "respects the inclusive overlay boundary at %i px",
  (width) => {
    openWindow();
    click("Open document");
    click("Activity");
    vi.stubGlobal("innerWidth", width);
    click("Back");
    expect(screen.getByRole("status")).toHaveTextContent(
      width > 1120 ? "visible" : "collapsed",
    );
  },
);

it.each<Visit>([
  { accountId: "another-account" },
  { tenantId: "another-tenant" },
  { layout: "preview" },
])("does not carry an expert return into %o", (target) => {
  const view = openWindow();
  click("Open document");
  click("Activity");
  openPanelTab(
    { ...scope, ...target },
    { kind: "file", documentId: "b", title: "Second" },
  );
  view.rerender(windowRoutes(target));
  click("Back");
  expect(screen.getByRole("status")).toHaveTextContent("collapsed");
});

it("carries a persistent document return into Everyday Mode (layout: simple)", () => {
  const view = openWindow();
  click("Open document");
  click("Activity");
  view.rerender(windowRoutes({ layout: "simple" }));
  click("Back");
  expect(screen.getByRole("status")).toHaveTextContent("visible");
});

it("restores an expanded document sidebar on direct and multi-hop workspace return and consumes once", () => {
  openPanelTab(scope, { kind: "file", documentId: "a", title: "First" });
  openWindow();
  click("Open document");
  const original = readPanelTabState(scope);
  expect(original.activeTabId).toBe("file:b");

  // Direct hop: Room -> World Radio -> Return
  click("World Radio");
  click("Return to room one");
  expect(screen.getByRole("status")).toHaveTextContent("visible");
  expect(screen.getByRole("status")).toHaveAttribute("data-explicit", "true");
  expect(readPanelTabState(scope)).toEqual(original);

  // Multi-hop: Room -> Activity -> Tools -> World Radio -> Return
  click("Activity");
  click("Tools");
  click("World Radio");
  click("Return to room one");
  expect(screen.getByRole("status")).toHaveTextContent("visible");
  expect(readPanelTabState(scope)).toEqual(original);

  // One-shot: a later unrelated visit after closing stays collapsed.
  click("Close");
  click("Activity");
  click("New visit");
  expect(screen.getByRole("status")).toHaveTextContent("collapsed");
});

it("keeps a collapsed sidebar collapsed on workspace return", () => {
  openWindow();
  click("World Radio");
  click("Return to room one");
  expect(screen.getByRole("status")).toHaveTextContent("collapsed");

  click("Open document");
  click("Close");
  click("World Radio");
  click("Return to room one");
  expect(screen.getByRole("status")).toHaveTextContent("collapsed");
});

it("respects narrow viewports, preview layout, and profile routes on workspace return", () => {
  const view = openWindow();
  click("Open document");
  click("World Radio");
  vi.stubGlobal("innerWidth", 1030);
  click("Return to room one");
  expect(screen.getByRole("status")).toHaveTextContent("collapsed");

  vi.stubGlobal("innerWidth", 1573);
  click("Open document");
  click("World Radio");
  view.rerender(windowRoutes({ layout: "preview" }));
  click("Return to room one");
  expect(screen.getByRole("status")).toHaveTextContent("collapsed");

  view.rerender(windowRoutes({ layout: "expert" }));
  click("Open document");
  click("World Radio");
  click("Return to room one profile");
  expect(screen.getByRole("status")).toHaveTextContent("profile");
  // Consumed by the profile visit, so a subsequent fresh visit does not replay.
  click("Activity");
  click("New visit");
  expect(screen.getByRole("status")).toHaveTextContent("collapsed");
});

it("isolates workspace return across rooms, tenants, accounts, and non-document tabs", () => {
  const roomTwoScope = { ...scope, roomId: "two" };
  openPanelTab(roomTwoScope, { kind: "file", documentId: "c", title: "Other" });

  const view = openWindow();
  click("Open document");
  click("World Radio");
  // Redirecting to another room does not inherit room one's open state, and consumes the token.
  click("Return to room two");
  expect(screen.getByRole("status")).toHaveTextContent("collapsed");
  click("New visit");
  expect(screen.getByRole("status")).toHaveTextContent("collapsed");

  // Switching to a tool tab clears the active document return snapshot.
  click("Open document");
  click("Open tool");
  click("World Radio");
  openPanelTab(scope, { kind: "file", documentId: "b", title: "Second" });
  click("Return to room one");
  expect(screen.getByRole("status")).toHaveTextContent("collapsed");

  // Another tenant or account cannot inherit room one's workspace return.
  for (const target of [
    { tenantId: "another-tenant" },
    { accountId: "another-account" },
  ] as const) {
    view.rerender(windowRoutes());
    click("Open document");
    click("World Radio");
    openPanelTab(
      { ...scope, ...target },
      { kind: "file", documentId: "b", title: "Second" },
    );
    view.rerender(windowRoutes(target));
    click("Return to room one");
    expect(screen.getByRole("status")).toHaveTextContent("collapsed");
  }
});

it("preserves workspace return under React StrictMode double invocation", () => {
  render(<StrictMode>{windowRoutes()}</StrictMode>);
  click("Open document");
  click("World Radio");
  click("Return to room one");
  expect(screen.getByRole("status")).toHaveTextContent("visible");
});
